import 'server-only';

import { randomUUID } from 'node:crypto';
import { and, desc, eq, exists, gt, inArray, isNotNull, isNull, ne, notExists, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { user } from '../../database/authentication';
import { workspaceMembership } from '../../database/staff-workspace';
import { preparationAccessReview, preparationAction, preparationCase, preparationContributor, preparationPickup, preparationWorker } from '../../database/tax-filing-case-preparation';
import { taxFilingCase } from '../../database/tax-filing-cases';
import { readGeneralSupportCapabilities } from '../general-support/capabilities';
import { databaseNow, hasRetainedFounderEvidence, withWorkspaceActor, type Membership, type WorkspaceContext, type WorkspaceTransaction } from '../staff-workspace/access';
import { fail } from '../staff-workspace/validation';
import { accessDenied, accountId, changed, inputObject, lockTaxFilingCase, uuid } from './transactions';

export const preparationOperations = ['pickup', 'approve', 'decline', 'withdraw', 'activateBackup', 'join', 'takeOver', 'reassign'] as const;
export type PreparationOperation = typeof preparationOperations[number];
type AssignmentOperation = Extract<PreparationOperation, 'join' | 'takeOver' | 'reassign'>;
type Pickup = typeof preparationPickup.$inferSelect;
type Policy = typeof preparationCase.$inferSelect;
const hour = 60 * 60 * 1000;
const pageSize = 25;
const assignedWorkflowStates = ['READY_FOR_STAFF', 'STAFF_REVIEW', 'READY_FOR_MANUAL_PREP', 'PREP_IN_PROGRESS'] as const;
const preparationLock = sql`select pg_advisory_xact_lock(hashtextextended('jambo-finance.preparation-pickup.v1', 0))`;
const sourceAssignment = alias(preparationPickup, 'source_assignment');
const sourcePreparer = alias(user, 'source_preparer');
const transferApprover = alias(user, 'transfer_approver');

function activeAssignment() {
  return and(eq(preparationPickup.state, 'assigned'), isNull(preparationPickup.endedAt))!;
}

function availableCase() {
  return and(eq(taxFilingCase.workflowState, 'READY_FOR_STAFF'), eq(preparationCase.readinessCurrent, true),
    eq(preparationCase.consentCurrent, true))!;
}

function assignedCase() {
  return and(inArray(taxFilingCase.workflowState, assignedWorkflowStates), eq(preparationCase.readinessCurrent, true),
    eq(preparationCase.consentCurrent, true))!;
}

function eligibleRequester(transaction: WorkspaceTransaction) {
  // The held request retains its original approval requirement if its recipient
  // becomes a senior. Active same-scope eligibility still has to hold.
  return exists(transaction.select({ id: preparationWorker.userId }).from(preparationWorker)
    .innerJoin(workspaceMembership, eq(workspaceMembership.userId, preparationWorker.userId))
    .where(and(eq(preparationWorker.userId, preparationPickup.workerId),
      eq(preparationWorker.scopeKey, preparationCase.scopeKey), isNull(preparationWorker.revokedAt),
      eq(preparationWorker.membershipRevision, preparationPickup.workerRevision),
      eq(workspaceMembership.revision, preparationPickup.workerRevision),
      eq(workspaceMembership.state, 'active'))));
}

function pending(transaction: WorkspaceTransaction, now: Date | SQL) {
  const activeSource = exists(transaction.select({ id: sourceAssignment.id }).from(sourceAssignment)
    .where(and(eq(sourceAssignment.id, preparationPickup.sourceAssignmentId), eq(sourceAssignment.caseId, preparationPickup.caseId),
      eq(sourceAssignment.state, 'assigned'), isNull(sourceAssignment.endedAt))));
  return and(eq(preparationPickup.state, 'pending'), gt(preparationPickup.expiresAt, now),
    or(and(isNull(preparationPickup.sourceAssignmentId), availableCase()), and(activeSource, assignedCase())),
    eligibleRequester(transaction))!;
}

type Enrollment = Pick<typeof preparationWorker.$inferSelect, 'level' | 'scopeKey'>;

function memberAccessInput(value: unknown, approve: boolean) {
  const input = inputObject(value, ['targetUserId', 'expectedViewerUserId', 'expectedViewerSessionId',
    ...(approve ? ['reviewId', 'requestId'] : [])]);
  const targetUserId = accountId(input.targetUserId);
  const expectedViewer = { userId: accountId(input.expectedViewerUserId), sessionId: accountId(input.expectedViewerSessionId) };
  return { input, targetUserId, options: { admin: true, expectedViewer, discoverUsers: async () => [targetUserId] } };
}

async function memberEnrollment(transaction: WorkspaceTransaction, targetUserId: string, update = false) {
  const [member] = await transaction.select().from(workspaceMembership)
    .where(eq(workspaceMembership.userId, targetUserId)).for('share');
  if (!member) fail('WORKSPACE_CHANGED', 'CONFLICT');
  const query = transaction.select({ level: preparationWorker.level, scopeKey: preparationWorker.scopeKey }).from(preparationWorker)
    .where(and(eq(preparationWorker.userId, targetUserId), eq(preparationWorker.membershipRevision, member.revision),
      isNull(preparationWorker.revokedAt)));
  const [enrollment] = member.state === 'active' ? await (update ? query.for('update') : query.for('share')) : [];
  return { member, enrollment: enrollment ?? null };
}

async function projectMemberAccess(context: WorkspaceContext, member: Membership, preparation: Enrollment | null) {
  const { transaction, binding: { userId, sessionId } } = context;
  const targetUserId = member.userId;
  const admin = member.role === 'admin';
  const adminEligible = admin && member.state === 'active' && await hasRetainedFounderEvidence(transaction, targetUserId);
  const generalSupport = admin ? adminEligible : (await readGeneralSupportCapabilities(transaction, member)).generalSupport;
  const effectivePreparation = admin ? adminEligible ? { level: 'senior' as const, scopeKey: null } : null : preparation;
  const [review] = preparation && member.role === 'staff' ? await transaction.select({ id: preparationAccessReview.id,
    reference: preparationAccessReview.reference, worksite: preparationAccessReview.worksite,
    expiresAt: preparationAccessReview.expiresAt, approvedAt: preparationAccessReview.approvedAt }).from(preparationAccessReview)
    .where(and(eq(preparationAccessReview.userId, targetUserId), eq(preparationAccessReview.membershipRevision, member.revision),
      eq(preparationAccessReview.scopeKey, preparation.scopeKey), preparation.level === 'junior'
        ? and(isNull(preparationAccessReview.approvedAt), gt(preparationAccessReview.expiresAt, sql`clock_timestamp()`))
        : isNotNull(preparationAccessReview.approvedAt))) : [];
  // Preserve the preparation queue's visibility: only the case's Operations
  // Admin and the designated approver can see another person's pending transfer.
  const [transfer] = effectivePreparation ? await transaction.select({ caseId: preparationPickup.caseId, taxYear: taxFilingCase.taxYear,
    responsiblePreparerName: sourcePreparer.name, approverName: transferApprover.name, expiresAt: preparationPickup.expiresAt })
    .from(preparationPickup).innerJoin(preparationCase, eq(preparationCase.caseId, preparationPickup.caseId))
    .innerJoin(taxFilingCase, eq(taxFilingCase.id, preparationPickup.caseId))
    .innerJoin(sourceAssignment, eq(sourceAssignment.id, preparationPickup.sourceAssignmentId))
    .innerJoin(sourcePreparer, eq(sourcePreparer.id, sourceAssignment.workerId))
    .innerJoin(transferApprover, eq(transferApprover.id, preparationPickup.approverId))
    .where(and(eq(preparationPickup.workerId, targetUserId), pending(transaction, sql`clock_timestamp()`),
      or(eq(preparationCase.operationsUserId, userId), eq(preparationPickup.approverId, userId)))).limit(1) : [];
  await context.assertLive();
  return { viewer: { userId, sessionId }, targetUserId, generalSupport, preparation: effectivePreparation,
    review: review ? { ...review, expiresAt: review.expiresAt.toISOString(), approvedAt: review.approvedAt?.toISOString() ?? null } : null,
    pendingTransfer: transfer?.expiresAt ? { ...transfer, expiresAt: transfer.expiresAt.toISOString() } : null };
}

export function readPreparationMemberAccess(headers: Headers, value: unknown) {
  const { targetUserId, options } = memberAccessInput(value, false);
  return withWorkspaceActor(headers, options, async context => {
    const { member, enrollment } = await memberEnrollment(context.transaction, targetUserId);
    return projectMemberAccess(context, member, enrollment);
  });
}

export function approvePreparationMemberAccess(headers: Headers, value: unknown) {
  const { input, targetUserId, options } = memberAccessInput(value, true);
  const reviewId = uuid(input.reviewId), requestId = uuid(input.requestId);
  return withWorkspaceActor(headers, options, async context => {
    const { transaction, binding: { userId, sessionId } } = context;
    await transaction.execute(preparationLock);
    const { member, enrollment } = await memberEnrollment(transaction, targetUserId, true);
    if (targetUserId === userId || member.role !== 'staff' || !enrollment) fail('WORKSPACE_CHANGED', 'CONFLICT');
    const [previous] = await transaction.select().from(preparationAccessReview).where(and(
      eq(preparationAccessReview.approvedByUserId, userId), eq(preparationAccessReview.approvalRequestId, requestId)));
    if (previous) {
      if (previous.id !== reviewId || previous.userId !== targetUserId || previous.approvedBySessionId !== sessionId) {
        fail('REQUEST_KEY_REUSED', 'CONFLICT');
      }
      if (previous.membershipRevision !== member.revision || previous.scopeKey !== enrollment.scopeKey
        || enrollment.level !== 'senior') fail('WORKSPACE_CHANGED', 'CONFLICT');
      return projectMemberAccess(context, member, enrollment);
    }
    if (enrollment.level !== 'junior') fail('WORKSPACE_CHANGED', 'CONFLICT');
    await context.assertLive();
    const now = await databaseNow(transaction);
    const [review] = await transaction.update(preparationAccessReview).set({
      approvedAt: now, approvedByUserId: userId, approvedBySessionId: sessionId, approvalRequestId: requestId,
    }).where(and(eq(preparationAccessReview.id, reviewId), eq(preparationAccessReview.userId, targetUserId),
      eq(preparationAccessReview.membershipRevision, member.revision), eq(preparationAccessReview.scopeKey, enrollment.scopeKey),
      isNull(preparationAccessReview.approvedAt), gt(preparationAccessReview.expiresAt, sql`clock_timestamp()`)))
      .returning({ id: preparationAccessReview.id });
    if (!review) fail('WORKSPACE_CHANGED', 'CONFLICT');
    const [preparation] = await transaction.update(preparationWorker).set({ level: 'senior' }).where(and(
      eq(preparationWorker.userId, targetUserId), eq(preparationWorker.membershipRevision, member.revision),
      eq(preparationWorker.scopeKey, enrollment.scopeKey), eq(preparationWorker.level, 'junior'), isNull(preparationWorker.revokedAt)))
      .returning({ level: preparationWorker.level, scopeKey: preparationWorker.scopeKey });
    if (!preparation) fail('WORKSPACE_CHANGED', 'CONFLICT');
    return projectMemberAccess(context, member, preparation);
  });
}

function workerCommitment(transaction: WorkspaceTransaction, workerId: string | typeof preparationWorker.userId, now: Date, exceptPickupId?: string) {
  return transaction.select({ id: preparationPickup.id }).from(preparationPickup)
    .innerJoin(preparationCase, eq(preparationCase.caseId, preparationPickup.caseId))
    .innerJoin(taxFilingCase, eq(taxFilingCase.id, preparationPickup.caseId))
    .where(and(eq(preparationPickup.workerId, workerId), exceptPickupId ? ne(preparationPickup.id, exceptPickupId) : undefined,
      or(activeAssignment(), pending(transaction, now))));
}

function preparationEnrollments(transaction: WorkspaceTransaction) {
  return transaction.select({ userId: preparationWorker.userId, fullName: user.name, role: workspaceMembership.role,
    revision: preparationWorker.membershipRevision, scopeKey: preparationWorker.scopeKey, level: preparationWorker.level }).from(preparationWorker)
    .innerJoin(user, eq(user.id, preparationWorker.userId))
    .innerJoin(workspaceMembership, and(eq(workspaceMembership.userId, preparationWorker.userId),
      eq(workspaceMembership.state, 'active'), eq(workspaceMembership.revision, preparationWorker.membershipRevision)));
}

function transfersForAssignment(transaction: WorkspaceTransaction, assignmentId: string, now: Date) {
  return transaction.select({ id: preparationPickup.id }).from(preparationPickup)
    .innerJoin(preparationCase, eq(preparationCase.caseId, preparationPickup.caseId))
    .innerJoin(taxFilingCase, eq(taxFilingCase.id, preparationPickup.caseId))
    .where(and(eq(preparationPickup.sourceAssignmentId, assignmentId), pending(transaction, now)));
}

async function endAssignment(transaction: WorkspaceTransaction, assignmentId: string, caseId: string, now: Date) {
  const [ended] = await transaction.update(preparationPickup).set({ endedAt: now }).where(and(
    eq(preparationPickup.id, assignmentId), eq(preparationPickup.caseId, caseId), activeAssignment()))
    .returning({ id: preparationPickup.id });
  if (!ended) changed();
}

async function readAssignedPreparation(transaction: WorkspaceTransaction, userId: string, now: Date) {
  const [ownEnrollment] = await preparationEnrollments(transaction)
    .where(and(eq(preparationWorker.userId, userId), isNull(preparationWorker.revokedAt)));
  const rows = await transaction.select({ assignmentId: preparationPickup.id, caseId: preparationPickup.caseId,
    taxYear: taxFilingCase.taxYear, scopeKey: preparationCase.scopeKey, operationsUserId: preparationCase.operationsUserId,
    responsiblePreparer: { userId: user.id, fullName: user.name } }).from(preparationPickup)
    .innerJoin(preparationCase, eq(preparationCase.caseId, preparationPickup.caseId))
    .innerJoin(taxFilingCase, eq(taxFilingCase.id, preparationPickup.caseId))
    .innerJoin(user, eq(user.id, preparationPickup.workerId))
    .where(and(activeAssignment(), assignedCase(), or(eq(preparationPickup.workerId, userId),
      eq(preparationCase.operationsUserId, userId), ownEnrollment && eq(preparationCase.scopeKey, ownEnrollment.scopeKey))))
    .orderBy(preparationPickup.caseId).limit(pageSize);
  if (!rows.length) return [];
  const occupied = ownEnrollment?.level === 'senior' ? (await workerCommitment(transaction, userId, now).limit(1)).length > 0 : true;
  const pendingTransfers = await transaction.select({ sourceAssignmentId: preparationPickup.sourceAssignmentId,
    id: preparationPickup.id, fullName: user.name, expiresAt: preparationPickup.expiresAt,
    approverId: preparationPickup.approverId }).from(preparationPickup)
    .innerJoin(preparationCase, eq(preparationCase.caseId, preparationPickup.caseId))
    .innerJoin(taxFilingCase, eq(taxFilingCase.id, preparationPickup.caseId))
    .innerJoin(user, eq(user.id, preparationPickup.workerId))
    .where(and(inArray(preparationPickup.sourceAssignmentId, rows.map(row => row.assignmentId)), pending(transaction, now)));
  const people = await transaction.select({ caseId: preparationContributor.caseId, userId: user.id, fullName: user.name })
    .from(preparationContributor).innerJoin(user, eq(user.id, preparationContributor.userId))
    .innerJoin(preparationCase, eq(preparationCase.caseId, preparationContributor.caseId))
    .innerJoin(preparationWorker, and(eq(preparationWorker.userId, preparationContributor.userId),
      eq(preparationWorker.scopeKey, preparationCase.scopeKey), isNull(preparationWorker.revokedAt),
      eq(preparationWorker.membershipRevision, preparationContributor.membershipRevision)))
    .innerJoin(workspaceMembership, and(eq(workspaceMembership.userId, preparationContributor.userId),
      eq(workspaceMembership.state, 'active'), eq(workspaceMembership.role, 'admin'),
      eq(workspaceMembership.revision, preparationContributor.membershipRevision)))
    .where(inArray(preparationContributor.caseId, rows.map(row => row.caseId)))
    .orderBy(user.name, user.id);
  return rows.map(({ scopeKey, operationsUserId, ...row }) => {
    const ownAssignment = row.responsiblePreparer.userId === userId;
    const inScope = ownEnrollment?.scopeKey === scopeKey;
    const transfer = pendingTransfers.find(item => item.sourceAssignmentId === row.assignmentId);
    const pendingTransfer = transfer?.expiresAt && (operationsUserId === userId || transfer.approverId === userId)
      ? { id: transfer.id, fullName: transfer.fullName, expiresAt: transfer.expiresAt.toISOString() } : null;
    const contributors = people.filter(person => person.caseId === row.caseId && person.userId !== row.responsiblePreparer.userId)
      .map(({ userId, fullName }) => ({ userId, fullName }));
    return { ...row, contributors, pendingTransfer, canJoin: inScope && !ownAssignment && !contributors.some(person => person.userId === userId),
      canTakeOver: inScope && !ownAssignment && !occupied && !transfer, canReassign: operationsUserId === userId && !transfer };
  });
}

function caseParticipants(policy: Policy): string[] {
  return [policy.primaryApproverId, policy.backupApproverId, policy.operationsUserId].filter((id): id is string => id !== null);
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
    const active = or(activeAssignment(), currentHold)!;
    const activeForCase = transaction.select({ id: preparationPickup.id }).from(preparationPickup)
      .where(and(eq(preparationPickup.caseId, preparationCase.caseId), active));
    const activeForViewer = workerCommitment(transaction, binding.userId, now);
    const available = await transaction.select({ caseId: preparationCase.caseId, taxYear: taxFilingCase.taxYear })
      .from(preparationCase).innerJoin(taxFilingCase, eq(taxFilingCase.id, preparationCase.caseId))
      .where(and(workerScope, availableCase(), notExists(activeForCase), notExists(activeForViewer)))
      .orderBy(preparationCase.caseId).limit(pageSize);
    const queue = transaction.select({
      id: preparationPickup.id, caseId: preparationPickup.caseId, taxYear: taxFilingCase.taxYear,
      requesterName: user.name, state: preparationPickup.state, endedAt: preparationPickup.endedAt, requestedAt: preparationPickup.requestedAt,
      expiresAt: preparationPickup.expiresAt, sourceAssignmentId: preparationPickup.sourceAssignmentId, approverId: preparationPickup.approverId,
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
      const { approverId, primaryApproverId, backupApproverId, workerId, requestedAt, expiresAt, endedAt, live, ...fields } = row;
      const state = endedAt ? 'transferred' : fields.state !== 'pending' || live ? fields.state
        : expiresAt && expiresAt <= now ? 'expired' : 'ineligible';
      return { ...fields, state, requestedAt: requestedAt.toISOString(), expiresAt: expiresAt?.toISOString() ?? null,
        flaggedForOperations: forOperations && live && now.getTime() - requestedAt.getTime() >= 4 * hour,
        canActivateBackup: forOperations && live && approverId === primaryApproverId && backupApproverId !== workerId };
    }
    const assigned = admin ? await readAssignedPreparation(transaction, binding.userId, now) : [];
    await context.assertLive();
    return { viewer: { userId: binding.userId, sessionId: binding.sessionId },
      available: available.map(row => ({ ...row, level: worker.level })), mine: mine.map(row => project(row)),
      approvals: approvals.map(row => project(row)), operations: operations.map(row => project(row, true)), assigned };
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

async function effectivePickupState(transaction: WorkspaceTransaction, pickup: Pickup, now: Date): Promise<Pickup['state'] | 'transferred'> {
  if (pickup.endedAt) return 'transferred';
  if (pickup.state !== 'pending') return pickup.state;
  if (!pickup.expiresAt || pickup.expiresAt <= now) return 'expired';
  const [eligible] = await transaction.select({ id: preparationPickup.id }).from(preparationPickup)
    .innerJoin(preparationCase, eq(preparationCase.caseId, preparationPickup.caseId))
    .innerJoin(taxFilingCase, eq(taxFilingCase.id, preparationPickup.caseId))
    .where(and(eq(preparationPickup.id, pickup.id), pending(transaction, now)));
  return eligible ? 'pending' : 'ineligible';
}

export async function readPreparationTransferCandidates(headers: Headers, value: unknown) {
  const input = inputObject(value, ['assignmentId', 'expectedViewerUserId', 'expectedViewerSessionId']);
  const assignmentId = uuid(input.assignmentId);
  const expectedViewer = { userId: accountId(input.expectedViewerUserId), sessionId: accountId(input.expectedViewerSessionId) };
  return withWorkspaceActor(headers, { admin: true, expectedViewer }, async context => {
    const { transaction, binding: { userId, sessionId } } = context;
    const [assignment] = await transaction.select({ workerId: preparationPickup.workerId, scopeKey: preparationCase.scopeKey,
      primaryApproverId: preparationCase.primaryApproverId,
      current: sql<boolean>`(${activeAssignment()} AND ${assignedCase()})` })
      .from(preparationPickup).innerJoin(preparationCase, eq(preparationCase.caseId, preparationPickup.caseId))
      .innerJoin(taxFilingCase, eq(taxFilingCase.id, preparationPickup.caseId))
      .where(and(eq(preparationPickup.id, assignmentId), eq(preparationCase.operationsUserId, userId)));
    if (!assignment) accessDenied();
    if (!assignment.current) changed();
    const now = await databaseNow(transaction);
    if ((await transfersForAssignment(transaction, assignmentId, now).limit(1)).length) changed();
    const rows = await preparationEnrollments(transaction).where(and(isNull(preparationWorker.revokedAt),
      eq(preparationWorker.scopeKey, assignment.scopeKey),
      ne(preparationWorker.userId, assignment.workerId), ne(preparationWorker.userId, userId),
      or(eq(preparationWorker.level, 'senior'), ne(preparationWorker.userId, assignment.primaryApproverId)),
      notExists(workerCommitment(transaction, preparationWorker.userId, now))))
      .orderBy(user.name, user.id).limit(pageSize);
    const candidates: { userId: string; fullName: string; level: typeof preparationWorker.$inferSelect.level }[] = [];
    for (const row of rows) {
      if (row.role === 'staff' || await hasRetainedFounderEvidence(transaction, row.userId)) {
        candidates.push({ userId: row.userId, fullName: row.fullName, level: row.level });
      }
    }
    await context.assertLive();
    return { viewer: { userId, sessionId }, assignmentId, candidates };
  });
}

async function mutateAssignedPreparation(headers: Headers, operation: AssignmentOperation, value: unknown) {
  const input = inputObject(value, ['assignmentId', 'requestId', 'expectedViewerUserId', 'expectedViewerSessionId',
    ...(operation === 'reassign' ? ['targetUserId'] : [])]);
  const assignmentId = uuid(input.assignmentId);
  const requestId = uuid(input.requestId);
  const namedTarget = operation === 'reassign' ? accountId(input.targetUserId) : null;
  const expectedViewer = { userId: accountId(input.expectedViewerUserId), sessionId: accountId(input.expectedViewerSessionId) };
  let source: Pick<Pickup, 'caseId' | 'workerId'> & Pick<Policy, 'primaryApproverId'> | undefined;
  return withWorkspaceActor(headers, {
    admin: true, expectedViewer,
    async discoverUsers(transaction) {
      [source] = await transaction.select({ caseId: preparationPickup.caseId, workerId: preparationPickup.workerId,
        primaryApproverId: preparationCase.primaryApproverId }).from(preparationPickup)
        .innerJoin(preparationCase, eq(preparationCase.caseId, preparationPickup.caseId)).where(eq(preparationPickup.id, assignmentId));
      return [...(source ? [source.workerId] : []), ...(namedTarget ? [namedTarget, ...(source ? [source.primaryApproverId] : [])] : [])];
    },
  }, async context => {
    if (!source || !context.membership) changed();
    const { transaction, binding: { userId, sessionId } } = context;
    const viewer = { userId, sessionId };
    const targetUserId = operation === 'takeOver' ? userId : namedTarget;
    const enrollmentUserId = operation === 'join' ? userId : targetUserId;
    await transaction.execute(preparationLock);
    // The existing guard locks the actor and discovered users in ID order.
    // Keep the contributor or recipient enrollment stable before the Case lock.
    const [enrollment] = enrollmentUserId ? await preparationEnrollments(transaction).where(and(
      eq(preparationWorker.userId, enrollmentUserId), isNull(preparationWorker.revokedAt))).for('share') : [];
    const filing = await lockTaxFilingCase(transaction, source.caseId, true);
    const [policy] = await transaction.select().from(preparationCase).where(eq(preparationCase.caseId, filing.id)).for('share');
    if (!policy || !assignedWorkflowStates.some(state => state === filing.workflowState)
      || !policy.readinessCurrent || !policy.consentCurrent) changed();
    if ((operation === 'reassign' && policy.operationsUserId !== userId)
      || (operation === 'join' && enrollment?.scopeKey !== policy.scopeKey)) accessDenied();
    await context.assertLive();
    const now = await databaseNow(transaction);
    const [previous] = await transaction.select().from(preparationAction).where(and(
      eq(preparationAction.actorUserId, userId), eq(preparationAction.requestId, requestId)));
    if (previous) {
      if (previous.operation !== operation || previous.inputId !== assignmentId || previous.targetUserId !== targetUserId
        || previous.actorSessionId !== sessionId) changed();
      const [saved] = await transaction.select().from(preparationPickup).where(eq(preparationPickup.id, previous.pickupId));
      if (!saved || saved.caseId !== filing.id) changed();
      return { ...pickupReceipt(saved), state: await effectivePickupState(transaction, saved, now), viewer };
    }

    const [assignment] = await transaction.select().from(preparationPickup)
      .where(and(eq(preparationPickup.id, assignmentId), eq(preparationPickup.caseId, filing.id), activeAssignment()));
    if (!assignment || assignment.workerId !== source.workerId) changed();
    let result = assignment;
    if (operation === 'join') {
      if (assignment.workerId === userId) changed();
      const [joined] = await transaction.insert(preparationContributor).values({ caseId: filing.id, userId,
        membershipRevision: context.membership.revision, joinedAt: now }).onConflictDoUpdate({
        target: [preparationContributor.caseId, preparationContributor.userId],
        set: { membershipRevision: context.membership.revision, joinedAt: now },
        setWhere: ne(preparationContributor.membershipRevision, context.membership.revision),
      }).returning({ caseId: preparationContributor.caseId });
      if (!joined) changed();
    } else {
      if (!targetUserId || targetUserId === assignment.workerId || (operation === 'reassign' && targetUserId === userId)
        || !enrollment || enrollment.scopeKey !== policy.scopeKey || (operation === 'takeOver' && enrollment.level !== 'senior')
        || (enrollment.role === 'admin' && !await hasRetainedFounderEvidence(transaction, targetUserId))) changed();
      await retireClosedHolds(transaction, targetUserId, filing.id, now);
      if ((await transfersForAssignment(transaction, assignment.id, now).limit(1)).length) changed();
      const [occupied] = await workerCommitment(transaction, targetUserId, now).limit(1);
      if (occupied) changed();
      const needsApproval = enrollment.level === 'junior';
      if (needsApproval) {
        if (policy.primaryApproverId !== source.primaryApproverId || policy.primaryApproverId === targetUserId
          || !await validApprover(transaction, policy.primaryApproverId)) changed();
      } else {
        await endAssignment(transaction, assignment.id, filing.id, now);
      }
      [result] = await transaction.insert(preparationPickup).values({ id: randomUUID(), caseId: filing.id,
        workerId: targetUserId, workerRevision: enrollment.revision, requestedAt: now,
        state: needsApproval ? 'pending' : 'assigned', sourceAssignmentId: needsApproval ? assignment.id : null,
        approverId: needsApproval ? policy.primaryApproverId : null,
        expiresAt: needsApproval ? new Date(now.getTime() + 24 * hour) : null, decidedAt: needsApproval ? null : now }).returning();
    }
    await transaction.insert(preparationAction).values({ actorUserId: userId, actorSessionId: sessionId,
      requestId, operation, inputId: assignmentId, pickupId: result.id, targetUserId, occurredAt: now });
    await context.assertLive();
    return { ...pickupReceipt(result), viewer };
  });
}

export async function mutatePreparationPickup(headers: Headers, operation: PreparationOperation, value: unknown) {
  if (operation === 'join' || operation === 'takeOver' || operation === 'reassign') {
    return mutateAssignedPreparation(headers, operation, value);
  }
  const pick = operation === 'pickup';
  const input = inputObject(value, [pick ? 'caseId' : 'id', 'requestId', 'expectedViewerUserId', 'expectedViewerSessionId']);
  const inputId = uuid(pick ? input.caseId : input.id);
  const requestId = uuid(input.requestId);
  const expectedViewer = { userId: accountId(input.expectedViewerUserId), sessionId: accountId(input.expectedViewerSessionId) };
  let discovered: { caseId: string; users: string[]; workerId?: string; sourceAssignmentId?: string | null } | undefined;
  const outcome = await withWorkspaceActor(headers, {
    expectedViewer,
    async discoverUsers(transaction) {
      let caseId = inputId;
      let workerId: string | undefined;
      let sourceAssignmentId: string | null | undefined;
      let sourceWorkerId: string | null | undefined;
      if (!pick) {
        const [row] = await transaction.select({ caseId: preparationPickup.caseId, workerId: preparationPickup.workerId,
          sourceAssignmentId: preparationPickup.sourceAssignmentId, sourceWorkerId: sourceAssignment.workerId })
          .from(preparationPickup).leftJoin(sourceAssignment, eq(preparationPickup.sourceAssignmentId, sourceAssignment.id))
          .where(eq(preparationPickup.id, inputId));
        if (!row) return [];
        ({ caseId, workerId, sourceAssignmentId, sourceWorkerId } = row);
      }
      const [policy] = await transaction.select().from(preparationCase).where(eq(preparationCase.caseId, caseId));
      if (!policy) return [];
      const users = [...caseParticipants(policy), ...(workerId ? [workerId] : []), ...(sourceWorkerId ? [sourceWorkerId] : [])];
      discovered = { caseId, users, workerId, sourceAssignmentId };
      return users;
    },
  }, async context => {
    if (!discovered) accessDenied();
    const { transaction, binding, membership } = context;
    const { userId, sessionId } = binding;
    const viewer = { userId, sessionId };
    // This small pilot serializes preparation changes across cases, including
    // stale holds using the worker's one slot. Conversation writes do not take it.
    await transaction.execute(preparationLock);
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
      : !pickup || pickup.caseId !== filing.id || pickup.workerId !== discovered.workerId
        || pickup.sourceAssignmentId !== discovered.sourceAssignmentId || (operation === 'withdraw' ? pickup.workerId !== userId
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
          or(eq(preparationPickup.state, 'pending'), activeAssignment()))).limit(1);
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
        if (policy.reviewMode !== 'delegated' || policy.backupApproverId === null
          || pickup.approverId !== policy.primaryApproverId || policy.backupApproverId === pickup.workerId
          || !await validApprover(transaction, policy.backupApproverId)) changed();
        [result] = await transaction.update(preparationPickup).set({ approverId: policy.backupApproverId })
          .where(stillPending).returning();
      } else {
        if (operation === 'approve' && pickup.sourceAssignmentId) {
          const [occupied] = await workerCommitment(transaction, pickup.workerId, now, pickup.id).limit(1);
          if (occupied) changed();
          await endAssignment(transaction, pickup.sourceAssignmentId, filing.id, now);
        }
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
