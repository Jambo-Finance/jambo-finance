import 'server-only';

import { randomUUID } from 'node:crypto';
import { and, desc, eq, exists, gt, isNull, notExists, or, sql } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { workspaceMembership } from '../../database/staff-workspace';
import { preparationAction, preparationCase, preparationPickup, preparationWorker } from '../../database/tax-filing-case-preparation';
import { taxFilingCase } from '../../database/tax-filing-cases';
import { databaseNow, hasRetainedFounderEvidence, withWorkspaceActor, type WorkspaceContext, type WorkspaceTransaction } from '../staff-workspace/access';
import { accessDenied, accountId, changed, inputObject, lockTaxFilingCase, uuid } from './transactions';

export const preparationOperations = ['pickup', 'approve', 'decline', 'withdraw', 'activateBackup'] as const;
export type PreparationOperation = typeof preparationOperations[number];
type Pickup = typeof preparationPickup.$inferSelect;
type Policy = typeof preparationCase.$inferSelect;
const hour = 60 * 60 * 1000;
const pageSize = 25;

function availableCase() {
  return and(eq(taxFilingCase.workflowState, 'READY_FOR_STAFF'), eq(preparationCase.readinessCurrent, true),
    eq(preparationCase.consentCurrent, true))!;
}

function eligibleRequester(transaction: WorkspaceTransaction) {
  return exists(transaction.select({ id: preparationWorker.userId }).from(preparationWorker)
    .innerJoin(workspaceMembership, eq(workspaceMembership.userId, preparationWorker.userId))
    .where(and(eq(preparationWorker.userId, preparationPickup.workerId),
      eq(preparationWorker.scopeKey, preparationCase.scopeKey), isNull(preparationWorker.revokedAt),
      eq(preparationWorker.membershipRevision, preparationPickup.workerRevision),
      eq(workspaceMembership.revision, preparationPickup.workerRevision),
      eq(workspaceMembership.state, 'active'))));
}

function pending(transaction: WorkspaceTransaction, now: Date) {
  return and(eq(preparationPickup.state, 'pending'), gt(preparationPickup.expiresAt, now),
    availableCase(), eligibleRequester(transaction))!;
}

function caseParticipants(policy: Policy): string[] {
  return [policy.primaryApproverId, policy.backupApproverId, policy.operationsUserId];
}

async function currentWorker(context: WorkspaceContext) {
  const { binding, membership, transaction } = context;
  if (membership?.state !== 'active') return undefined;
  // The local pilot's existing Workspace guard admits Admins only with
  // retained founder evidence. Admins can take synthetic work as seniors.
  if (membership.role === 'admin') {
    return { level: 'senior' as const, membershipRevision: membership.revision, scopeKey: null };
  }
  const [worker] = await transaction.select().from(preparationWorker).where(and(eq(preparationWorker.userId, binding.userId),
    eq(preparationWorker.membershipRevision, membership.revision), isNull(preparationWorker.revokedAt))).for('share');
  return worker;
}

export function readPreparationQueue(headers: Headers) {
  return withWorkspaceActor(headers, {}, async context => {
    const { binding, transaction, membership } = context;
    const worker = await currentWorker(context);
    if (!worker) accessDenied();
    const admin = membership?.role === 'admin';
    const workerScope = worker.scopeKey === null ? undefined : eq(preparationCase.scopeKey, worker.scopeKey);
    await context.assertLive();
    const now = await databaseNow(transaction);
    const currentHold = pending(transaction, now);
    const active = or(eq(preparationPickup.state, 'assigned'), currentHold)!;
    const activeForCase = transaction.select({ id: preparationPickup.id }).from(preparationPickup)
      .where(and(eq(preparationPickup.caseId, preparationCase.caseId), active));
    const activeForViewer = transaction.select({ id: preparationPickup.id }).from(preparationPickup)
      .innerJoin(preparationCase, eq(preparationCase.caseId, preparationPickup.caseId))
      .innerJoin(taxFilingCase, eq(taxFilingCase.id, preparationPickup.caseId))
      .where(and(eq(preparationPickup.workerId, binding.userId), active));
    const available = await transaction.select({ caseId: preparationCase.caseId, taxYear: taxFilingCase.taxYear })
      .from(preparationCase).innerJoin(taxFilingCase, eq(taxFilingCase.id, preparationCase.caseId))
      .where(and(workerScope, availableCase(), notExists(activeForCase), notExists(activeForViewer)))
      .orderBy(preparationCase.caseId).limit(pageSize);
    const queue = transaction.select({
      id: preparationPickup.id, caseId: preparationPickup.caseId, taxYear: taxFilingCase.taxYear,
      requesterName: user.name, state: preparationPickup.state, requestedAt: preparationPickup.requestedAt,
      expiresAt: preparationPickup.expiresAt, approverId: preparationPickup.approverId,
      primaryApproverId: preparationCase.primaryApproverId, backupApproverId: preparationCase.backupApproverId,
      workerId: preparationPickup.workerId, live: sql<boolean>`coalesce(${currentHold},false)`,
    }).from(preparationPickup).innerJoin(preparationCase, eq(preparationCase.caseId, preparationPickup.caseId))
      .innerJoin(taxFilingCase, eq(taxFilingCase.id, preparationPickup.caseId))
      .innerJoin(user, eq(user.id, preparationPickup.workerId)).$dynamic();
    const list = (scope: Parameters<typeof queue.where>[0]) => queue.where(scope)
      .orderBy(desc(preparationPickup.requestedAt), preparationPickup.id).limit(pageSize);
    const mine = await list(and(eq(preparationPickup.workerId, binding.userId),
      eq(preparationPickup.workerRevision, worker.membershipRevision), workerScope));
    const approvals = admin ? await list(and(eq(preparationPickup.approverId, binding.userId),
      sql`${preparationPickup.workerId} <> ${binding.userId}`, currentHold)) : [];
    const operations = admin ? await list(and(eq(preparationCase.operationsUserId, binding.userId), currentHold)) : [];
    function project(row: typeof mine[number], forOperations = false) {
      const { approverId, primaryApproverId, backupApproverId, workerId, requestedAt, expiresAt, live, ...fields } = row;
      const state = fields.state !== 'pending' || live ? fields.state
        : expiresAt && expiresAt <= now ? 'expired' : 'ineligible';
      return { ...fields, state, requestedAt: requestedAt.toISOString(), expiresAt: expiresAt?.toISOString() ?? null,
        flaggedForOperations: forOperations && live && now.getTime() - requestedAt.getTime() >= 4 * hour,
        canActivateBackup: forOperations && live && approverId === primaryApproverId && backupApproverId !== workerId };
    }
    await context.assertLive();
    return { viewer: { userId: binding.userId, sessionId: binding.sessionId },
      available: available.map(row => ({ ...row, level: worker.level })), mine: mine.map(row => project(row)),
      approvals: approvals.map(row => project(row)), operations: operations.map(row => project(row, true)) };
  });
}

async function retireClosedHolds(transaction: WorkspaceTransaction, workerId: string, caseId: string, now: Date) {
  const active = pending(transaction, now);
  const stale = await transaction.select({ id: preparationPickup.id, expiresAt: preparationPickup.expiresAt })
    .from(preparationPickup).innerJoin(preparationCase, eq(preparationCase.caseId, preparationPickup.caseId))
    .innerJoin(taxFilingCase, eq(taxFilingCase.id, preparationPickup.caseId))
    .where(and(eq(preparationPickup.state, 'pending'),
      or(eq(preparationPickup.workerId, workerId), eq(preparationPickup.caseId, caseId)),
      sql`NOT coalesce(${active}, false)`));
  for (const row of stale) {
    await transaction.update(preparationPickup).set({
      state: row.expiresAt && row.expiresAt <= now ? 'expired' : 'ineligible', decidedAt: now,
    }).where(eq(preparationPickup.id, row.id));
  }
}

async function validApprover(transaction: WorkspaceTransaction, userId: string) {
  const [member] = await transaction.select({ id: workspaceMembership.userId }).from(workspaceMembership)
    .where(and(eq(workspaceMembership.userId, userId), eq(workspaceMembership.state, 'active'),
      eq(workspaceMembership.role, 'admin'))).for('share');
  return Boolean(member && await hasRetainedFounderEvidence(transaction, userId));
}

async function effectivePickupState(transaction: WorkspaceTransaction, pickup: Pickup, now: Date): Promise<Pickup['state']> {
  if (pickup.state !== 'pending') return pickup.state;
  if (!pickup.expiresAt || pickup.expiresAt <= now) return 'expired';
  const [eligible] = await transaction.select({ id: preparationPickup.id }).from(preparationPickup)
    .innerJoin(preparationCase, eq(preparationCase.caseId, preparationPickup.caseId))
    .innerJoin(taxFilingCase, eq(taxFilingCase.id, preparationPickup.caseId))
    .where(and(eq(preparationPickup.id, pickup.id), pending(transaction, now)));
  return eligible ? 'pending' : 'ineligible';
}

export async function mutatePreparationPickup(headers: Headers, operation: PreparationOperation, value: unknown) {
  const pick = operation === 'pickup';
  const input = inputObject(value, [pick ? 'caseId' : 'id', 'requestId', 'expectedViewerUserId', 'expectedViewerSessionId']);
  const inputId = uuid(pick ? input.caseId : input.id);
  const requestId = uuid(input.requestId);
  const expectedViewer = { userId: accountId(input.expectedViewerUserId), sessionId: accountId(input.expectedViewerSessionId) };
  let discovered: { caseId: string; users: string[]; workerId?: string } | undefined;
  const outcome = await withWorkspaceActor(headers, {
    expectedViewer,
    async discoverUsers(transaction) {
      let caseId = inputId;
      let workerId: string | undefined;
      if (!pick) {
        const [row] = await transaction.select({ caseId: preparationPickup.caseId, workerId: preparationPickup.workerId })
          .from(preparationPickup).where(eq(preparationPickup.id, inputId));
        if (!row) return [];
        ({ caseId, workerId } = row);
      }
      const [policy] = await transaction.select().from(preparationCase).where(eq(preparationCase.caseId, caseId));
      if (!policy) return [];
      const users = [...caseParticipants(policy), ...(workerId ? [workerId] : [])];
      discovered = { caseId, users, workerId };
      return users;
    },
  }, async context => {
    if (!discovered) accessDenied();
    const { transaction, binding, membership } = context;
    const { userId, sessionId } = binding;
    const viewer = { userId, sessionId };
    // This small pilot serializes preparation changes across cases, including
    // stale holds using the worker's one slot. Conversation writes do not take it.
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended('jambo-finance.preparation-pickup.v1', 0))`);
    const worker = pick ? await currentWorker(context) : undefined;
    if (discovered.workerId && (operation === 'approve' || operation === 'activateBackup')) {
      // The requester's account was locked by discovery before the Staff
      // guard. Also retain the preparation approval while we wait on the Case.
      await transaction.select({ userId: preparationWorker.userId }).from(preparationWorker)
        .where(eq(preparationWorker.userId, discovered.workerId)).for('share');
    }
    const filing = await lockTaxFilingCase(transaction, discovered.caseId, true);
    const [policy] = await transaction.select().from(preparationCase)
      .where(eq(preparationCase.caseId, filing.id)).for('share');
    if (!policy || caseParticipants(policy).some(id => !discovered!.users.includes(id))) changed();
    const [pickup] = pick ? [] : await transaction.select().from(preparationPickup).where(eq(preparationPickup.id, inputId));
    if (pick ? !worker || (worker.scopeKey !== null && worker.scopeKey !== policy.scopeKey)
      : !pickup || pickup.caseId !== filing.id || pickup.workerId !== discovered.workerId || (operation === 'withdraw' ? pickup.workerId !== userId
        : membership?.role !== 'admin' || (operation === 'activateBackup' ? policy.operationsUserId !== userId
          : pickup.workerId === userId || pickup.approverId !== userId
            || ![policy.primaryApproverId, policy.backupApproverId].includes(userId)))) accessDenied();
    await context.assertLive();
    const now = await databaseNow(transaction);
    const [previous] = await transaction.select().from(preparationAction).where(and(
      eq(preparationAction.actorUserId, userId), eq(preparationAction.requestId, requestId)));
    if (previous) {
      if (previous.operation !== operation || previous.inputId !== inputId) changed();
      const [receipt] = await transaction.select().from(preparationPickup).where(eq(preparationPickup.id, previous.pickupId));
      if (!receipt || receipt.caseId !== filing.id) changed();
      const state = await effectivePickupState(transaction, receipt, now);
      return { ...pickupReceipt(receipt), state, viewer };
    }

    let result: Pickup;
    if (pick && worker) {
      if (filing.workflowState !== 'READY_FOR_STAFF' || !policy.readinessCurrent || !policy.consentCurrent) changed();
      await retireClosedHolds(transaction, userId, filing.id, now);
      const occupied = await transaction.select({ id: preparationPickup.id }).from(preparationPickup)
        .where(and(or(eq(preparationPickup.workerId, userId), eq(preparationPickup.caseId, filing.id)),
          or(eq(preparationPickup.state, 'pending'), eq(preparationPickup.state, 'assigned')))).limit(1);
      if (occupied.length) changed();
      const junior = worker.level === 'junior';
      if (junior && (policy.primaryApproverId === userId || !await validApprover(transaction, policy.primaryApproverId))) changed();
      [result] = await transaction.insert(preparationPickup).values({
        id: randomUUID(), caseId: filing.id, workerId: userId, workerRevision: worker.membershipRevision,
        state: junior ? 'pending' : 'assigned', approverId: junior ? policy.primaryApproverId : null,
        requestedAt: now, expiresAt: junior ? new Date(now.getTime() + 24 * hour) : null, decidedAt: junior ? null : now,
      }).returning();
    } else {
      if (!pickup || pickup.state !== 'pending') changed();
      const state = await effectivePickupState(transaction, pickup, now);
      if (state === 'expired' || state === 'ineligible') {
        await transaction.update(preparationPickup).set({ state, decidedAt: now })
          .where(eq(preparationPickup.id, pickup.id));
        await context.assertLive();
        return null;
      }
      const stillPending = and(eq(preparationPickup.id, pickup.id), eq(preparationPickup.state, 'pending'),
        sql`${preparationPickup.expiresAt} > clock_timestamp()`);
      if (operation === 'activateBackup') {
        if (pickup.approverId !== policy.primaryApproverId || policy.backupApproverId === pickup.workerId
          || !await validApprover(transaction, policy.backupApproverId)) changed();
        [result] = await transaction.update(preparationPickup).set({ approverId: policy.backupApproverId })
          .where(stillPending).returning();
      } else {
        [result] = await transaction.update(preparationPickup)
          .set({ state: operation === 'approve' ? 'assigned' : operation === 'decline' ? 'declined' : 'withdrawn',
            decidedAt: sql`clock_timestamp()` }).where(stillPending).returning();
      }
    }
    if (!result) changed();
    await transaction.insert(preparationAction).values({
      actorUserId: userId, actorSessionId: sessionId, requestId, operation, inputId, pickupId: result.id, occurredAt: now,
    });
    await context.assertLive();
    return { ...pickupReceipt(result), viewer };
  });
  if (!outcome) changed();
  return outcome;
}

function pickupReceipt({ id, caseId, state }: Pickup) {
  return { id, caseId, state };
}
