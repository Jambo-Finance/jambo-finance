import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { APIError, isAPIError } from 'better-auth/api';
import { and, asc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { auditEvent } from '../../database/audit-events';
import { user } from '../../database/authentication';
import { taxFilingCaseIntake, taxFilingCaseIntakeCommand } from '../../database/tax-filing-case-intake';
import { taxFilingCase, taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import type { FilingStatus, IntakeAnswers, IntakeDraftSummary, IntakeErrorCode, IntakeListResult, IntakeOpenInput, IntakeOpenResult, IntakeRecord, IntakeResult } from '../../features/client-account/intake-contracts';
import { selectAccountSessionPolicy } from '../authentication/account-session-policy';
import { resolveCurrentSession } from '../authentication/current-session';
import type { CurrentSessionBinding } from '../authentication/current-session';
import { lockDashboardSessionAccess, recheckSessionAccess } from '../authentication/session-access';
import { getDatabase } from '../database';
import { lockActor } from './transactions';
import type { ActorContext, TaxFilingCaseOperationPolicy, TaxFilingCaseTransaction } from './transactions';

const taxYear = 2026 as const;
const maximumRevision = 2_147_483_647;
const filingStatuses: readonly FilingStatus[] = ['single', 'marriedFilingJointly', 'marriedFilingSeparately', 'headOfHousehold', 'qualifyingSurvivingSpouse'];
const stateCodes = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' '));
const emptyAnswers: IntakeAnswers = { filingStatus: null, residenceState: null, dependentCount: null };
type IntakeRow = typeof taxFilingCaseIntake.$inferSelect;
type CommandRow = typeof taxFilingCaseIntakeCommand.$inferSelect;
type FilingRow = Pick<typeof taxFilingCase.$inferSelect, 'id' | 'updatedAt'>;
type IntakeActor = ActorContext & { assertCurrentDraftAccess?: (check: SQL<boolean>) => Promise<unknown> };
type IntakeContext = IntakeActor & { filing: FilingRow };

function fail(code: IntakeErrorCode, status: 'BAD_REQUEST' | 'FORBIDDEN' | 'CONFLICT' | 'SERVICE_UNAVAILABLE'): never {
  throw new APIError(status, { code });
}
function invalid(): never { return fail('INVALID_REQUEST', 'BAD_REQUEST'); }
function forbidden(): never { return fail('FORBIDDEN', 'FORBIDDEN'); }
function changed(): never { return fail('INTAKE_CHANGED', 'CONFLICT'); }

function fields(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== names.length || names.some(name => !Object.hasOwn(record, name))) invalid();
  return record;
}
function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) invalid();
  return value.toLowerCase();
}
function answers(value: unknown): IntakeAnswers {
  const input = fields(value, ['filingStatus', 'residenceState', 'dependentCount']);
  if (input.filingStatus !== null && !filingStatuses.includes(input.filingStatus as FilingStatus)) invalid();
  if (input.residenceState !== null && (typeof input.residenceState !== 'string' || !stateCodes.has(input.residenceState))) invalid();
  if (input.dependentCount !== null && (typeof input.dependentCount !== 'number' || !Number.isInteger(input.dependentCount)
    || input.dependentCount < 0 || input.dependentCount > 99)) invalid();
  return { filingStatus: input.filingStatus as FilingStatus | null, residenceState: input.residenceState as string | null,
    dependentCount: input.dependentCount as number | null };
}
function instant(value: Date): string {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  return value.toISOString();
}
function record(filing: FilingRow, intake: IntakeRow | undefined): IntakeRecord {
  return { taxFilingCaseId: filing.id, taxYear, revision: intake?.revision ?? 0,
    updatedAt: instant(intake?.updatedAt ?? filing.updatedAt), answers: intake ? {
      filingStatus: intake.filingStatus, residenceState: intake.residenceState, dependentCount: intake.dependentCount,
    } : { ...emptyAnswers } };
}
function frozenRecord(command: CommandRow): IntakeRecord {
  return { taxFilingCaseId: command.taxFilingCaseId, taxYear, revision: command.resultRevision,
    updatedAt: instant(command.resultUpdatedAt), answers: { filingStatus: command.resultFilingStatus,
      residenceState: command.resultResidenceState, dependentCount: command.resultDependentCount } };
}
function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

async function assertIntakeSessionAccess(transaction: TaxFilingCaseTransaction, binding: CurrentSessionBinding) {
  // Workspace members retain stricter timing even without case-support eligibility.
  const policy = await selectAccountSessionPolicy(transaction, binding.userId);
  await recheckSessionAccess(transaction, binding, { policy, action: 'resource' });
}

/** Account mutations take their final user lock before native session/factor locks. */
export async function lockIntakeAccount(transaction: TaxFilingCaseTransaction, binding: CurrentSessionBinding, write: boolean) {
  await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`);
  const [account] = await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId))
    .for(write ? 'no key update' : 'share');
  if (!account) forbidden();
}

async function intakeActor(transaction: TaxFilingCaseTransaction, binding: CurrentSessionBinding,
  write: boolean, policy: TaxFilingCaseOperationPolicy): Promise<IntakeActor> {
  await lockIntakeAccount(transaction, binding, write);
  const recheckResourceAccess = policy.recheckResourceAccess;
  if (recheckResourceAccess) {
    // A caller hook can change facts on this connection. Keep the full checks
    // at every boundary for that contract.
    return lockActor(transaction, binding, [], { recheckResourceAccess: async (connection, current) => {
      await assertIntakeSessionAccess(connection, current);
      await recheckResourceAccess(connection, current);
    } });
  }
  // This Auth guard captures the same Account policy under the user lock and
  // retains the native session, sign-in policy and factor locks until commit.
  const { assertCurrent } = await lockDashboardSessionAccess(transaction, binding);
  if (!assertCurrent) forbidden();
  return { transaction, actor: binding, assertCurrentDraftAccess: assertCurrent,
    async assertSessionAccess() { await assertCurrent(); } };
}

function ownDraftPredicate(userId: string) {
  return and(eq(taxFilingCase.createdByUserId, userId), eq(taxFilingCase.taxYear, taxYear),
    eq(taxFilingCase.serviceCode, 'individual_return'), eq(taxFilingCase.workflowState, 'DRAFT'),
    sql`EXISTS (SELECT 1 FROM ${taxFilingCaseClientAccess}
      WHERE ${taxFilingCaseClientAccess.taxFilingCaseId} = ${taxFilingCase.id}
        AND ${taxFilingCaseClientAccess.userId} = ${userId}
        AND ${taxFilingCaseClientAccess.revokedAt} IS NULL)`);
}

async function assertOwnDraftScope(context: IntakeContext): Promise<void> {
  const [allowed] = await context.transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
    .where(and(eq(taxFilingCase.id, context.filing.id), ownDraftPredicate(context.actor.userId)));
  if (!allowed) forbidden();
}

function ownDraftAccess(userId: string, taxFilingCaseId: string) {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${taxFilingCase}
    WHERE ${and(eq(taxFilingCase.id, taxFilingCaseId), ownDraftPredicate(userId))})`;
}

/** Re-read predicates after waiting for case locks. A staff grant cannot
 * substitute for the creator's own active client membership. */
async function assertOwnDraft(context: IntakeContext): Promise<void> {
  if (context.assertCurrentDraftAccess) {
    await context.assertCurrentDraftAccess(ownDraftAccess(context.actor.userId, context.filing.id));
    return;
  }
  await context.assertSessionAccess();
  await assertOwnDraftScope(context);
}
async function lockOwnDraft(actor: IntakeActor, taxFilingCaseId: string, write: boolean): Promise<IntakeContext> {
  const [filing] = await actor.transaction.select().from(taxFilingCase).where(eq(taxFilingCase.id, taxFilingCaseId))
    .for(write ? 'update' : 'share');
  return checkLockedDraft(actor, filing);
}

async function checkLockedDraft(actor: IntakeActor, filing: FilingRow | null | undefined): Promise<IntakeContext> {
  if (!filing) {
    await actor.assertSessionAccess();
    forbidden();
  }
  // Membership policy writers lock the relevant user first, then this case,
  // before changing membership/revision (the existing case-service protocol).
  // Its case lock protects this read; runtime intentionally cannot UPDATE or
  // take a row-locking SELECT on the membership table.
  const context = { ...actor, filing };
  await assertOwnDraft(context);
  return context;
}
async function readIntake(context: IntakeContext, write: boolean): Promise<IntakeRecord> {
  const [intake] = await context.transaction.select().from(taxFilingCaseIntake)
    .where(eq(taxFilingCaseIntake.taxFilingCaseId, context.filing.id)).for(write ? 'update' : 'share');
  await assertOwnDraft(context);
  return record(context.filing, intake);
}

async function run<Result>(headers: Headers, write: boolean, policy: TaxFilingCaseOperationPolicy,
  work: (actor: IntakeActor) => Promise<Result>,
  beforeCommit = (actor: IntakeActor) => actor.assertSessionAccess()): Promise<Result> {
  try {
    // Better Auth may clean expired rows. Resolve it before opening our locks.
    const binding = await resolveCurrentSession(new Headers(headers));
    return await getDatabase().transaction(async transaction => {
      const actor = await intakeActor(transaction, binding, write, policy);
      const result = await work(actor);
      await beforeCommit(actor);
      return result;
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    if (isAPIError(error)) {
      if (error.statusCode === 401) throw new APIError('UNAUTHORIZED', { code: 'UNAUTHORIZED' });
      if (error.statusCode === 403) forbidden();
      if (['INVALID_REQUEST', 'INTAKE_SELECTION_REQUIRED', 'INTAKE_CHANGED', 'REQUEST_KEY_REUSED'].includes(error.body?.code ?? '')) throw error;
    }
    const code = (error as { cause?: { code?: string }; code?: string })?.cause?.code ?? (error as { code?: string })?.code;
    if (code && ['40001', '40P01', '55P03'].includes(code)) changed();
    fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  }
}

async function findOwnDrafts(actor: Pick<ActorContext, 'transaction' | 'actor'>) {
  const candidates = await actor.transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
    .where(ownDraftPredicate(actor.actor.userId)).orderBy(asc(taxFilingCase.createdAt), asc(taxFilingCase.id)).limit(51);
  // This contract has no pagination. Fail explicitly instead of omitting an
  // eligible draft from the client's bounded selection list.
  if (candidates.length > 50) fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  return candidates;
}

async function summarizeDrafts(actor: IntakeActor, candidates: Awaited<ReturnType<typeof findOwnDrafts>>,
  includeProgress: boolean): Promise<IntakeListResult> {
  const byId = new Map<string, IntakeDraftSummary>();
  // Stable domain lock order preserves compatibility with other case readers.
  const contexts: IntakeContext[] = [];
  for (const id of candidates.map(row => row.id).sort()) contexts.push(await lockOwnDraft(actor, id, false));
  for (const context of contexts) {
    const intake = await readIntake(context, false);
    const { taxFilingCaseId, taxYear, revision, updatedAt, answers } = intake;
    const summary: IntakeDraftSummary = { taxFilingCaseId, taxYear, revision, updatedAt };
    if (includeProgress) summary.answeredCount = Object.values(answers).filter(answer => answer !== null).length;
    byId.set(taxFilingCaseId, summary);
  }
  for (const context of contexts) await assertOwnDraft(context);
  return { viewerUserId: actor.actor.userId, drafts: candidates.map(row => byId.get(row.id)!) };
}

export async function listOwnIntakeDrafts(headers: Headers, value: unknown,
  policy: TaxFilingCaseOperationPolicy = {}): Promise<IntakeListResult> {
  const includeProgress = Boolean(value && typeof value === 'object' && Object.hasOwn(value, 'includeProgress'));
  const input = fields(value, includeProgress ? ['includeProgress'] : []);
  if (includeProgress && input.includeProgress !== true) invalid();
  return run(headers, false, policy, async actor => summarizeDrafts(actor, await findOwnDrafts(actor), includeProgress));
}

/** The Dashboard passes a savepoint of the transaction that set the timeouts,
 * locked this user and admitted the exact session. Its bound guard still checks
 * current access after lock waits and before the summary leaves this connection. */
export async function listOwnDashboardDrafts(transaction: TaxFilingCaseTransaction,
  binding: CurrentSessionBinding,
  assertAccess?: (check?: SQL<boolean>) => Promise<unknown>): Promise<IntakeListResult> {
  if (!assertAccess) {
    const actor = await intakeActor(transaction, binding, false, {});
    assertAccess = async check => {
      await actor.assertSessionAccess();
      if (check !== undefined) {
        const result = await transaction.execute<{ allowed: boolean }>(sql`SELECT (${check}) AS allowed`);
        if (result.rows[0]?.allowed !== true) forbidden();
      }
    };
  }
  await assertAccess();
  const candidates = await findOwnDrafts({ transaction, actor: binding });
  if (!candidates.length) {
    await assertAccess();
    return { viewerUserId: binding.userId, drafts: [] };
  }

  return summarizeLockedDrafts(transaction, binding, candidates, assertAccess, true);
}

async function summarizeLockedDrafts(transaction: TaxFilingCaseTransaction, binding: CurrentSessionBinding,
  candidates: readonly { id: string }[], assertAccess: (check: SQL<boolean>) => Promise<unknown>,
  includeProgress: boolean, lockedCases?: readonly FilingRow[]): Promise<IntakeListResult> {
  const ids = candidates.map(row => row.id);
  const caseIds = inArray(taxFilingCase.id, ids);
  const ownsAllDrafts = sql<boolean>`(SELECT count(*) FROM ${taxFilingCase}
    WHERE ${and(caseIds, ownDraftPredicate(binding.userId))}) = ${ids.length}`;

  // Acquire case locks first in ID order. Check ownership on a fresh snapshot
  // after the wait because the candidate query may have seen an older grant.
  const cases = lockedCases ?? await transaction.select({ id: taxFilingCase.id, updatedAt: taxFilingCase.updatedAt })
    .from(taxFilingCase).where(caseIds).orderBy(asc(taxFilingCase.id)).for('share');
  await assertAccess(ownsAllDrafts);
  if (cases.length !== ids.length) forbidden();

  const intakes = await transaction.select({
    id: taxFilingCaseIntake.taxFilingCaseId, revision: taxFilingCaseIntake.revision,
    updatedAt: taxFilingCaseIntake.updatedAt,
    answeredCount: sql<number>`num_nonnulls(${taxFilingCaseIntake.filingStatus}, ${taxFilingCaseIntake.residenceState}, ${taxFilingCaseIntake.dependentCount})`,
  }).from(taxFilingCaseIntake).where(inArray(taxFilingCaseIntake.taxFilingCaseId, ids))
    .orderBy(asc(taxFilingCaseIntake.taxFilingCaseId)).for('share');
  await assertAccess(ownsAllDrafts);

  const caseById = new Map(cases.map(row => [row.id, row]));
  const intakeById = new Map(intakes.map(row => [row.id, row]));
  return { viewerUserId: binding.userId, drafts: ids.map(taxFilingCaseId => {
    const intake = intakeById.get(taxFilingCaseId);
    return { taxFilingCaseId, taxYear, revision: intake?.revision ?? 0,
      updatedAt: instant(intake?.updatedAt ?? caseById.get(taxFilingCaseId)!.updatedAt),
      ...(includeProgress ? { answeredCount: intake?.answeredCount ?? 0 } : {}) };
  }) };
}

async function readSelectedDraft(actor: IntakeActor, taxFilingCaseId: string): Promise<IntakeResult> {
  const context = await lockOwnDraft(actor, taxFilingCaseId, false);
  const intake = await readIntake(context, false);
  return { viewerUserId: actor.actor.userId, intake };
}

export function parseIntakeOpenInput(value: unknown): IntakeOpenInput {
  if (!value || typeof value !== 'object') invalid();
  const exact = Object.hasOwn(value, 'exactTaxFilingCaseId');
  const preferred = Object.hasOwn(value, 'preferredTaxFilingCaseId');
  const input = fields(value, exact ? ['exactTaxFilingCaseId'] : preferred ? ['preferredTaxFilingCaseId'] : []);
  if (exact) return { exactTaxFilingCaseId: identifier(input.exactTaxFilingCaseId) };
  if (preferred) return { preferredTaxFilingCaseId: identifier(input.preferredTaxFilingCaseId) };
  return {};
}

/** Take the selected lock or the retained guard's ordered chooser locks. */
async function lockIntakeCandidates(actor: IntakeActor, preferredId: string | undefined) {
  const { transaction } = actor;
  const candidates = transaction.$with('intake_candidate_ids').as(transaction
    .select({ id: taxFilingCase.id, createdAt: taxFilingCase.createdAt }).from(taxFilingCase)
    .where(ownDraftPredicate(actor.actor.userId)).orderBy(asc(taxFilingCase.createdAt), asc(taxFilingCase.id)).limit(51));
  const selection = transaction.$with('intake_candidate_selection').as(transaction.select({
    selectedId: sql<string | null>`CASE
      WHEN count(*) = 1 THEN (array_agg(${candidates.id}))[1]
      WHEN count(*) <= 50 THEN (array_agg(${candidates.id}) FILTER (WHERE ${candidates.id} = ${preferredId ?? null}::uuid))[1]
      END`.as('selected_id'),
    boundedChooser: sql<boolean>`count(*) BETWEEN 2 AND 50`.as('bounded_chooser'),
  }).from(candidates));
  const chooserCase = actor.assertCurrentDraftAccess
    ? and(isNull(selection.selectedId), selection.boundedChooser)
    : undefined;
  const locked = transaction.$with('intake_locked_candidate').as(transaction
    .select({ id: taxFilingCase.id, updatedAt: taxFilingCase.updatedAt }).from(taxFilingCase)
    .innerJoin(candidates, eq(candidates.id, taxFilingCase.id))
    .crossJoin(selection).where(or(eq(taxFilingCase.id, selection.selectedId), chooserCase))
    .orderBy(asc(taxFilingCase.id)).for('share', { of: taxFilingCase }));
  const rows = await transaction.with(candidates, selection, locked)
    .select({ id: candidates.id, createdAt: candidates.createdAt, filing: { id: locked.id, updatedAt: locked.updatedAt } })
    .from(candidates).leftJoin(locked, eq(locked.id, candidates.id))
    .orderBy(asc(candidates.createdAt), asc(candidates.id));
  if (rows.length > 50) fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  return rows;
}

export async function openIntakeInTransaction(actor: IntakeActor, input: IntakeOpenInput): Promise<IntakeOpenResult> {
  if (input.exactTaxFilingCaseId) return { kind: 'selected', ...await readSelectedDraft(actor, input.exactTaxFilingCaseId) };
  const drafts = await lockIntakeCandidates(actor, input.preferredTaxFilingCaseId);
  const selected = drafts.find(draft => draft.id === input.preferredTaxFilingCaseId) ?? (drafts.length === 1 ? drafts[0] : undefined);
  if (selected) {
    // Selection does not grant access. Use a fresh snapshot after the lock
    // wait and never substitute another draft if the selected one changed.
    const context = await checkLockedDraft(actor, selected.filing);
    return { kind: 'selected', viewerUserId: actor.actor.userId, intake: await readIntake(context, false) };
  }
  const summaries = drafts.length && actor.assertCurrentDraftAccess
    ? await summarizeLockedDrafts(actor.transaction, actor.actor, drafts, actor.assertCurrentDraftAccess, false,
      drafts.flatMap(draft => draft.filing ? [draft.filing] : []))
    : await summarizeDrafts(actor, drafts, false);
  return { kind: 'chooser', ...summaries };
}

export async function openOwnIntake(headers: Headers, value: unknown,
  policy: TaxFilingCaseOperationPolicy = {}): Promise<IntakeOpenResult> {
  const input = parseIntakeOpenInput(value);
  return run(headers, false, policy, actor => openIntakeInTransaction(actor, input));
}

export async function readOwnIntake(headers: Headers, value: unknown,
  policy: TaxFilingCaseOperationPolicy = {}): Promise<IntakeResult> {
  const input = fields(value, ['taxFilingCaseId']);
  const taxFilingCaseId = identifier(input.taxFilingCaseId);
  return run(headers, false, policy, actor => readSelectedDraft(actor, taxFilingCaseId));
}

async function replay(actor: IntakeActor, requestId: string, operation: CommandRow['operation'], payloadHash: string): Promise<IntakeResult | undefined> {
  const [command] = await actor.transaction.select().from(taxFilingCaseIntakeCommand)
    .where(and(eq(taxFilingCaseIntakeCommand.actorUserId, actor.actor.userId), eq(taxFilingCaseIntakeCommand.requestId, requestId)));
  if (!command) return;
  const context = await lockOwnDraft(actor, command.taxFilingCaseId, true);
  // Current authority precedes both exact replay and payload mismatch disclosure.
  await assertOwnDraft(context);
  if (command.operation !== operation || command.payloadHash !== payloadHash) fail('REQUEST_KEY_REUSED', 'CONFLICT');
  return { viewerUserId: actor.actor.userId, intake: frozenRecord(command) };
}
async function receipt(context: IntakeContext, requestId: string, operation: CommandRow['operation'], payloadHash: string, intake: IntakeRecord) {
  await context.transaction.insert(taxFilingCaseIntakeCommand).values({ actorUserId: context.actor.userId, requestId,
    operation, payloadHash, taxFilingCaseId: intake.taxFilingCaseId, resultRevision: intake.revision,
    resultFilingStatus: intake.answers.filingStatus, resultResidenceState: intake.answers.residenceState,
    resultDependentCount: intake.answers.dependentCount, resultUpdatedAt: new Date(intake.updatedAt) });
}

export async function createOrResumeOwnIntake(headers: Headers, value: unknown,
  policy: TaxFilingCaseOperationPolicy = {}): Promise<IntakeResult> {
  const input = fields(value, ['taxYear', 'requestId']);
  if (input.taxYear !== taxYear) invalid();
  const requestId = identifier(input.requestId);
  const payloadHash = digest(['create-or-resume', taxYear]);
  return run(headers, true, policy, async actor => {
    const previous = await replay(actor, requestId, 'create-or-resume', payloadHash);
    if (previous) return previous;
    const candidates = await actor.transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
      .where(ownDraftPredicate(actor.actor.userId)).orderBy(asc(taxFilingCase.id)).limit(2);
    const contexts: IntakeContext[] = [];
    for (const candidate of candidates) contexts.push(await lockOwnDraft(actor, candidate.id, true));
    await actor.assertSessionAccess();
    if (contexts.length > 1) fail('INTAKE_SELECTION_REQUIRED', 'CONFLICT');
    let context = contexts[0];
    if (!context) {
      const [filing] = await actor.transaction.insert(taxFilingCase).values({ taxYear, serviceCode: 'individual_return',
        createdByUserId: actor.actor.userId, creationRequestId: randomUUID() }).returning();
      const [membership] = await actor.transaction.insert(taxFilingCaseClientAccess).values({
        taxFilingCaseId: filing.id, userId: actor.actor.userId, grantedByUserId: actor.actor.userId,
      }).returning({ revision: taxFilingCaseClientAccess.revision });
      await actor.transaction.insert(taxFilingCaseIntake).values({ taxFilingCaseId: filing.id });
      await actor.transaction.insert(auditEvent).values([
        { actorKind: 'user', actorUserId: actor.actor.userId, actorSessionId: actor.actor.sessionId,
          subjectUserId: actor.actor.userId, taxFilingCaseId: filing.id, resourceId: filing.id,
          action: 'tax_filing_case.created', requestId, revision: filing.revision },
        { actorKind: 'user', actorUserId: actor.actor.userId, actorSessionId: actor.actor.sessionId,
          subjectUserId: actor.actor.userId, taxFilingCaseId: filing.id, action: 'client.granted', requestId, revision: membership.revision },
        { actorKind: 'user', actorUserId: actor.actor.userId, actorSessionId: actor.actor.sessionId,
          subjectUserId: actor.actor.userId, taxFilingCaseId: filing.id, resourceId: filing.id,
          action: 'intake.created', requestId, revision: 1 },
      ]);
      context = { ...actor, filing };
    }
    const intake = await readIntake(context, true);
    await receipt(context, requestId, 'create-or-resume', payloadHash, intake);
    await assertOwnDraft(context);
    return { viewerUserId: actor.actor.userId, intake };
  });
}

export async function saveOwnIntake(headers: Headers, value: unknown,
  policy: TaxFilingCaseOperationPolicy = {}): Promise<IntakeResult> {
  const input = fields(value, ['taxFilingCaseId', 'expectedRevision', 'requestId', 'answers']);
  const taxFilingCaseId = identifier(input.taxFilingCaseId), requestId = identifier(input.requestId);
  if (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision)
    || input.expectedRevision < 0 || input.expectedRevision > maximumRevision) invalid();
  const expectedRevision = input.expectedRevision, nextAnswers = answers(input.answers);
  const payloadHash = digest(['save', taxFilingCaseId, expectedRevision,
    nextAnswers.filingStatus, nextAnswers.residenceState, nextAnswers.dependentCount]);
  return run(headers, true, policy, async actor => {
    const previous = await replay(actor, requestId, 'save', payloadHash);
    if (previous) return previous;
    const context = await lockOwnDraft(actor, taxFilingCaseId, true);
    const before = await readIntake(context, true);
    if (before.revision !== expectedRevision || expectedRevision === maximumRevision) changed();
    // The Intake-row read just checked the scope under the retained case lock.
    // Keep the clock check immediately before the write.
    if (policy.recheckResourceAccess) await assertOwnDraft(context);
    else await context.assertSessionAccess();
    const [saved] = expectedRevision === 0
      ? await actor.transaction.insert(taxFilingCaseIntake).values({ taxFilingCaseId, ...nextAnswers }).returning()
      : await actor.transaction.update(taxFilingCaseIntake).set({ ...nextAnswers, revision: expectedRevision + 1,
        updatedAt: sql`clock_timestamp()` }).where(and(eq(taxFilingCaseIntake.taxFilingCaseId, taxFilingCaseId),
        eq(taxFilingCaseIntake.revision, expectedRevision))).returning();
    if (!saved) changed();
    const intake = record(context.filing, saved);
    await actor.transaction.insert(auditEvent).values({ actorKind: 'user', actorUserId: actor.actor.userId,
      actorSessionId: actor.actor.sessionId, subjectUserId: actor.actor.userId, taxFilingCaseId,
      resourceId: taxFilingCaseId, action: expectedRevision === 0 ? 'intake.created' : 'intake.saved', requestId,
      previousRevision: expectedRevision || null, revision: intake.revision });
    await receipt(context, requestId, 'save', payloadHash, intake);
    // Preserve the full hook path before its final session check.
    if (policy.recheckResourceAccess) await assertOwnDraft(context);
    return { viewerUserId: actor.actor.userId, intake };
  }, async actor => {
    if (actor.assertCurrentDraftAccess) {
      await actor.assertCurrentDraftAccess(ownDraftAccess(actor.actor.userId, taxFilingCaseId));
    } else await actor.assertSessionAccess();
  });
}
