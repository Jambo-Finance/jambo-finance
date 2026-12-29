import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { APIError } from 'better-auth/api';
import { and, asc, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { taxFilingCase } from '../../database/tax-filing-cases';
import { taxFilingCaseIntake } from '../../database/tax-filing-case-intake';
import { taxFilingCaseIntakeReviewGrant } from '../../database/tax-filing-case-intake-submissions';
import { taxFilingCaseIntakeSpousePermission as permission } from '../../database/tax-filing-case-intake-spouse-permissions';
import type { IntakeRecord } from '../../features/client-account/intake-contracts';
import { getGuidedDocumentRequirements, getJointSpouseBinding } from '../../features/client-account/intake-review-model';
import { withWorkspaceActor, type WorkspaceContext } from '../staff-workspace/access';
import { object, revision, text, uuid } from '../staff-workspace/validation';
import { withOwnIntakeRead, type IntakePolicy } from './intake';
import type { DevelopmentDraft } from './intake-spouse-invitations';
import { readGuidedIntake } from './intake-guided';
import { assertIntakeReviewGrant } from './intake-submissions';
import { lockTaxFilingCase, type TaxFilingCaseTransaction } from './transactions';

export type MockSpousePermissionPolicy = Readonly<{ mockCaseIds: readonly string[] }>;
type PermissionRow = typeof permission.$inferSelect;
export type MockSpousePermission = Readonly<{ id: string; decision: 'grant' | 'revoke'; sequence: number;
  active: boolean; createdAt: string; reason: string }>;
export type MockSpousePermissionRequest = Readonly<{ taxFilingCaseId: string; intakeRevision: number;
  spousePersonId: string; spouseName: string; personBindingHash: string;
  permission: MockSpousePermission | null; mode: 'mock-development' }>;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
function forbidden(): never { throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' }); }
function changed(): never { throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' }); }
function invalid(): never { throw new APIError('BAD_REQUEST', { code: 'INVALID_REQUEST' }); }

export function mockSpousePersonBinding(intake: IntakeRecord) {
  const current = getJointSpouseBinding(intake);
  return current ? { spousePersonId: current.spousePersonId, personBindingHash: digest(current.personBindingValue) } : null;
}
function primaryChannel(intake: IntakeRecord): boolean {
  const joint = intake.answers.guided?.joint;
  return intake.answers.filingStatus === 'marriedFilingJointly' && joint?.agreement === 'yes' && joint.uploadChoice === 'primary';
}
function chain(taxFilingCaseId: string, spousePersonId: string, granteeUserId: string) {
  return and(eq(permission.taxFilingCaseId, taxFilingCaseId), eq(permission.spousePersonId, spousePersonId),
    eq(permission.granteeUserId, granteeUserId));
}
async function latest(transaction: TaxFilingCaseTransaction, taxFilingCaseId: string, spousePersonId: string, granteeUserId: string) {
  const [row] = await transaction.select().from(permission).where(chain(taxFilingCaseId, spousePersonId, granteeUserId))
    .orderBy(desc(permission.sequence)).limit(1);
  return row;
}
function project(row: PermissionRow | undefined, binding: NonNullable<ReturnType<typeof mockSpousePersonBinding>>, channel: boolean): MockSpousePermission | null {
  return row ? { id: row.id, decision: row.decision, sequence: row.sequence,
    active: channel && row.decision === 'grant' && row.personBindingHash === binding.personBindingHash,
    createdAt: row.createdAt.toISOString(), reason: row.reason } : null;
}

/** Call only with the owning case row locked. Append/revoke writers take its
 * UPDATE lock, so a current SHARE/UPDATE read remains valid through completion. */
export async function hasMockSpouseUploadPermission(transaction: TaxFilingCaseTransaction, intake: IntakeRecord, userId: string,
  target?: DevelopmentDraft): Promise<boolean> {
  return (await readMockSpouseUploadAuthority(transaction, intake, userId, target)) !== null;
}
/** Captures one current append-only authority revision for a protected read.
 * A revoked/replaced grant cannot be silently adopted after an off-transaction wait. */
export async function readMockSpouseUploadAuthority(transaction: TaxFilingCaseTransaction, intake: IntakeRecord, userId: string,
  target?: DevelopmentDraft) {
  const binding = mockSpousePersonBinding(intake);
  if (!binding || !primaryChannel(intake)) return null; // v1/v2 never need the new table.
  const row = await latest(transaction, intake.taxFilingCaseId, binding.spousePersonId, userId);
  if (target?.taxFilingCaseId === intake.taxFilingCaseId) {
    if (userId !== target.primaryUserId || row && !project(row, binding, true)?.active) return null;
    const { developmentDocumentAccess } = await import('./intake-spouse-invitations');
    try {
      const access = await developmentDocumentAccess(transaction, target, 'primary');
      return access.personBindingHash === binding.personBindingHash ? access : null;
    } catch (error) {
      if (error instanceof APIError && error.statusCode === 403) return null;
      throw error;
    }
  }
  if (!row || project(row, binding, true)?.active !== true) return null;
  return { id: row.id, sequence: row.sequence, personBindingHash: binding.personBindingHash,
    predicate: sql<boolean>`EXISTS (SELECT 1 FROM ${permission} WHERE ${permission.id} = ${row.id}
      AND ${permission.taxFilingCaseId} = ${intake.taxFilingCaseId} AND ${permission.spousePersonId} = ${binding.spousePersonId}
      AND ${permission.granteeUserId} = ${userId} AND ${permission.personBindingHash} = ${binding.personBindingHash}
      AND ${permission.decision} = 'grant' AND ${permission.sequence} = ${row.sequence}
      AND NOT EXISTS (SELECT 1 FROM tax_filing_case_intake_spouse_permission newer
        WHERE newer.tax_filing_case_id = ${intake.taxFilingCaseId} AND newer.spouse_person_id = ${binding.spousePersonId}
          AND newer.grantee_user_id = ${userId} AND newer.sequence > ${row.sequence}))` };
}
export async function assertMockSpouseUploadPermission(transaction: TaxFilingCaseTransaction, intake: IntakeRecord, userId: string,
  stored: { spousePersonId: string; personBindingHash?: string }, target?: DevelopmentDraft): Promise<void> {
  const binding = mockSpousePersonBinding(intake);
  if (!binding || stored.spousePersonId !== binding.spousePersonId
    || stored.personBindingHash !== undefined && stored.personBindingHash !== binding.personBindingHash
    || !await hasMockSpouseUploadPermission(transaction, intake, userId, target)) forbidden();
}
export function readOwnMockSpousePermission(headers: Headers, taxFilingCaseId: string, policy: IntakePolicy) {
  return withOwnIntakeRead(headers, taxFilingCaseId, policy, async ({ transaction, intake, userId }) => {
    const binding = mockSpousePersonBinding(intake);
    return { viewerUserId: userId, intake, binding,
      onBehalfAllowed: binding ? await hasMockSpouseUploadPermission(transaction, intake, userId, policy.developmentDraft) : false };
  });
}

function configured(policy: MockSpousePermissionPolicy): readonly string[] {
  if (!policy || !Array.isArray(policy.mockCaseIds) || policy.mockCaseIds.length < 1 || policy.mockCaseIds.length > 10) forbidden();
  const ids = policy.mockCaseIds.map(uuid);
  if (new Set(ids).size !== ids.length) forbidden();
  return ids;
}
async function readLockedRequest(context: WorkspaceContext, taxFilingCaseId: string) {
  const [row] = await context.transaction.select({ ownerId: taxFilingCase.createdByUserId,
    ownerEmail: user.email, ownerVerified: user.emailVerified, intake: taxFilingCaseIntake })
    .from(taxFilingCase).innerJoin(taxFilingCaseIntake, eq(taxFilingCaseIntake.taxFilingCaseId, taxFilingCase.id))
    .innerJoin(user, eq(user.id, taxFilingCase.createdByUserId)).where(eq(taxFilingCase.id, taxFilingCaseId));
  if (!row || !row.ownerVerified || row.ownerEmail.toLowerCase() !== 'codex+user1@placeq.com') forbidden();
  const intake = await readGuidedIntake(context.transaction, { taxFilingCaseId, taxYear: 2026,
    revision: row.intake.revision, updatedAt: row.intake.updatedAt.toISOString(), answers: {
      filingStatus: row.intake.filingStatus, residenceState: row.intake.residenceState, dependentCount: row.intake.dependentCount,
    } });
  const binding = mockSpousePersonBinding(intake);
  if (!binding || !primaryChannel(intake)
    || !getGuidedDocumentRequirements(intake.answers).some(requirement => requirement.source.personId !== undefined)) forbidden();
  const last = await latest(context.transaction, taxFilingCaseId, binding.spousePersonId, row.ownerId);
  const request: MockSpousePermissionRequest = { taxFilingCaseId, intakeRevision: intake.revision,
    ...binding, spouseName: intake.answers.guided!.joint!.spouseName!.trim(),
    permission: project(last, binding, true), mode: 'mock-development' };
  return { intake, binding, ownerId: row.ownerId, last, request };
}
const viewer = (context: WorkspaceContext) => ({ userId: context.binding.userId, sessionId: context.binding.sessionId });

export function listMockSpousePermissionRequests(headers: Headers, value: unknown, policy: MockSpousePermissionPolicy) {
  const input = object(value, []);
  if (Object.keys(input).length) invalid();
  const caseIds = configured(policy);
  return readSpousePermissionPage(headers, caseIds, 10, undefined, false)
    .then(({ viewer, requests }) => ({ viewer, requests }));
}

export function listMockSpousePermissionRequestsPage(headers: Headers, value: unknown, policy: MockSpousePermissionPolicy) {
  const input = object(value ?? {}, ['cursor', 'limit']);
  const limit = input.limit ?? 10;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 10) invalid();
  const cursor = input.cursor === undefined ? undefined : uuid(object(input.cursor, ['id']).id);
  return readSpousePermissionPage(headers, configured(policy), limit, cursor, true);
}

function readSpousePermissionPage(headers: Headers, caseIds: readonly string[], limit: number,
  cursor: string | undefined, paged: boolean) {
  return withWorkspaceActor(headers, { admin: true }, async context => {
    const candidates = await context.transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
      .innerJoin(taxFilingCaseIntakeReviewGrant, and(eq(taxFilingCaseIntakeReviewGrant.taxFilingCaseId, taxFilingCase.id),
        eq(taxFilingCaseIntakeReviewGrant.reviewerUserId, context.binding.userId),
        eq(taxFilingCaseIntakeReviewGrant.membershipRevision, context.membership!.revision),
        isNull(taxFilingCaseIntakeReviewGrant.revokedAt)))
      .where(and(inArray(taxFilingCase.id, [...caseIds]), eq(taxFilingCase.taxYear, 2026),
        eq(taxFilingCase.workflowState, 'DRAFT'), cursor ? gt(taxFilingCase.id, cursor) : undefined))
      .orderBy(asc(taxFilingCase.id)).limit(10);
    const requests: MockSpousePermissionRequest[] = [];
    const checkedIds: string[] = [];
    for (const candidate of candidates) {
      const filing = await lockTaxFilingCase(context.transaction, candidate.id, false);
      checkedIds.push(candidate.id);
      if (filing.taxYear !== 2026 || filing.workflowState !== 'DRAFT') continue;
      await context.assertLive();
      await assertIntakeReviewGrant(context, [candidate.id]);
      try { requests.push((await readLockedRequest(context, candidate.id)).request); }
      catch (error) { if (!(error instanceof APIError) || error.statusCode !== 403) throw error; }
      if (paged && requests.length > limit) break;
    }
    await context.assertLive();
    if (checkedIds.length) await assertIntakeReviewGrant(context, checkedIds);
    const last = requests[limit - 1];
    return { viewer: viewer(context), requests: requests.slice(0, limit),
      nextCursor: paged && requests.length > limit && last ? { id: last.taxFilingCaseId } : null };
  });
}
export function readMockSpousePermissionRequest(headers: Headers, value: unknown, policy: MockSpousePermissionPolicy) {
  const input = object(value, ['taxFilingCaseId']), taxFilingCaseId = uuid(input.taxFilingCaseId);
  if (Object.keys(input).length !== 1 || !configured(policy).includes(taxFilingCaseId)) forbidden();
  return withWorkspaceActor(headers, { admin: true }, async context => {
    const filing = await lockTaxFilingCase(context.transaction, taxFilingCaseId, false);
    if (filing.taxYear !== 2026 || filing.workflowState !== 'DRAFT') forbidden();
    await context.assertLive(); await assertIntakeReviewGrant(context, [taxFilingCaseId]);
    const current = await readLockedRequest(context, taxFilingCaseId);
    await context.assertLive(); await assertIntakeReviewGrant(context, [taxFilingCaseId]);
    return { viewer: viewer(context), request: current.request };
  });
}
export function recordMockSpousePermission(headers: Headers, value: unknown, policy: MockSpousePermissionPolicy) {
  const keys = ['taxFilingCaseId', 'spousePersonId', 'personBindingHash', 'expectedIntakeRevision', 'expectedPermissionId', 'decision', 'reason', 'requestId'];
  const input = object(value, keys);
  if (Object.keys(input).length !== keys.length) invalid();
  const taxFilingCaseId = uuid(input.taxFilingCaseId), spousePersonId = uuid(input.spousePersonId), requestId = uuid(input.requestId);
  if (!configured(policy).includes(taxFilingCaseId) || !['grant', 'revoke'].includes(input.decision as string)) forbidden();
  if (typeof input.personBindingHash !== 'string' || !/^[0-9a-f]{64}$/.test(input.personBindingHash)) invalid();
  const personBindingHash = input.personBindingHash, expectedRevision = revision(input.expectedIntakeRevision);
  const expectedPermissionId = input.expectedPermissionId === null ? null : uuid(input.expectedPermissionId);
  const decision = input.decision as 'grant' | 'revoke', reason = text(input.reason, 512);
  if (/\p{Cc}/u.test(reason)) invalid();
  const payloadHash = digest(JSON.stringify([taxFilingCaseId, spousePersonId, personBindingHash, expectedRevision,
    expectedPermissionId, decision, reason, 'mock-development']));
  return withWorkspaceActor(headers, { admin: true, write: true,
    discoverUsers: async transaction => (await transaction.select({ id: taxFilingCase.createdByUserId })
      .from(taxFilingCase).where(eq(taxFilingCase.id, taxFilingCaseId))).map(row => row.id),
  }, async context => {
    const filing = await lockTaxFilingCase(context.transaction, taxFilingCaseId, true);
    if (filing.taxYear !== 2026 || filing.workflowState !== 'DRAFT') forbidden();
    await context.assertLive(); await assertIntakeReviewGrant(context, [taxFilingCaseId]);
    const current = await readLockedRequest(context, taxFilingCaseId);
    if (current.binding.spousePersonId !== spousePersonId || current.binding.personBindingHash !== personBindingHash) changed();
    const [replayed] = await context.transaction.select().from(permission)
      .where(and(eq(permission.actorUserId, context.binding.userId), eq(permission.requestId, requestId)));
    let saved = replayed;
    if (replayed) {
      if (replayed.taxFilingCaseId !== taxFilingCaseId || replayed.payloadHash !== payloadHash) changed();
    } else {
      if (current.intake.revision !== expectedRevision || (current.last?.id ?? null) !== expectedPermissionId
        || current.last?.sequence === 2147483647) changed();
      [saved] = await context.transaction.insert(permission).values({ id: randomUUID(), taxFilingCaseId, spousePersonId,
        granteeUserId: current.ownerId, personBindingHash, decision, sequence: (current.last?.sequence ?? 0) + 1,
        previousId: current.last?.id ?? null, intakeRevision: expectedRevision, actorUserId: context.binding.userId,
        actorSessionId: context.binding.sessionId, requestId, payloadHash, mode: 'mock-development', reason }).returning();
    }
    if (!saved) changed();
    await context.assertLive(); await assertIntakeReviewGrant(context, [taxFilingCaseId]);
    const final = await readLockedRequest(context, taxFilingCaseId);
    return { viewer: viewer(context), request: final.request, receipt: { id: saved.id, decision: saved.decision,
      sequence: saved.sequence, requestId: saved.requestId, createdAt: saved.createdAt.toISOString(), mode: 'mock-development' as const } };
  });
}
