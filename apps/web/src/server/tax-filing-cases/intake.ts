import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { APIError, isAPIError } from 'better-auth/api';
import { and, asc, desc, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { auditEvent } from '../../database/audit-events';
import { user } from '../../database/authentication';
import { taxFilingCaseIntake, taxFilingCaseIntakeCommand } from '../../database/tax-filing-case-intake';
import { taxFilingCaseGuidedIntake, taxFilingCaseGuidedIntakeCommand, taxFilingCaseGuidedIntakeHandoff } from '../../database/tax-filing-case-guided-intake';
import { taxFilingCaseIntakeRuleSelection } from '../../database/tax-filing-case-intake-versions';
import { taxFilingCaseIntakeSubmissionVersions } from '../../database/tax-filing-case-intake-submissions';
import { taxFilingCase, taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import { currentGuidedQuestionnaireVersion, guidedIntakeMaximumBytes, guidedIntakeMaximumReceipts, guidedQuestionnaireVersion, isGuidedDocumentReceipts, isPristineQuestionsIntake } from '../../features/client-account/intake-contracts';
import type { FilingStatus, GuidedDocumentReceipt, IntakeAnswers, IntakeDraftSummary, IntakeErrorCode, IntakeListResult, IntakeOpenInput, IntakeOpenResult,
  IntakeRecord, IntakeResult, IntakeReview, IntakeReviewSendResult, IntakeUploadReceiptResult } from '../../features/client-account/intake-contracts';
import { isJointIntake } from '../../features/client-account/intake-flow-model';
import { getGuidedDocumentRequirements, getJointSpouseBinding } from '../../features/client-account/intake-review-model';
import { canonicalGuidedJson, parseGuidedIntakeAnswers, readGuidedIntake, resolveGuidedDocuments, resolveGuidedReview,
  saveGuidedCommand, saveGuidedIntake, clearInitialGuidedIntake, isQuestionsOnlyGuidedIntakeAdapter, questionsOnlyIntakeEligible,
  projectQuestionsOnlyIntake, mockIntakeDocuments, mockIntakeReview, resolveMockGuidedReview,
  projectIntakeHandoffConfirmation as handoffConfirmation, guidedIntakeProjection, projectGuidedIntake, guidedCommandValues,
  type GuidedIntakeAdapter, type QuestionsOnlyGuidedIntakeAdapter } from './intake-guided';
import { assertLocalIntakeRule, assertLocalTaxSlayerMapping, assertPinnedIntakeAnswers, assertSelectedIntakeAnswers, saveIntakeRuleSelection,
  isLocalIntakeVersionsAdapter, projectIntakeRuleSelection, readLatestIntakeRuleSelection, readSelectedIntakeRule,
  readSelectedTaxSlayerMapping, readCompatibleIntakeRuleSelection, selectLatestIntakeRuleSelection, type IntakeVersionsResult, type LocalIntakeVersionsAdapter } from './intake-versions';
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
type SelectionRow = typeof taxFilingCaseIntakeRuleSelection.$inferSelect;
type HandoffRow = typeof taxFilingCaseGuidedIntakeHandoff.$inferSelect;
type FilingRow = Pick<typeof taxFilingCase.$inferSelect, 'id' | 'updatedAt'>;
type IntakeActor = ActorContext & { assertCurrentDraftAccess?: (check: SQL<boolean>) => Promise<unknown>;
  guided?: GuidedIntakeAdapter; suspendedGuidedCaseIds?: readonly string[] };
type IntakeContext = IntakeActor & { filing: FilingRow; mockScopeChecked?: true };
export type IntakePolicy = TaxFilingCaseOperationPolicy & {
  guided?: GuidedIntakeAdapter; intakeVersions?: LocalIntakeVersionsAdapter;
  /** Server-configured retained cases cannot fall back to the basic editor. */
  suspendedGuidedCaseIds?: readonly string[];
};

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
function answers(value: unknown, guided: GuidedIntakeAdapter | undefined, retainedGuidance = false): IntakeAnswers {
  const withGuided = (guided || retainedGuidance) && value && typeof value === 'object' && Object.hasOwn(value, 'guided');
  const input = fields(value, ['filingStatus', 'residenceState', 'dependentCount', ...(withGuided ? ['guided'] : [])]);
  if (input.filingStatus !== null && !filingStatuses.includes(input.filingStatus as FilingStatus)) invalid();
  if (input.residenceState !== null && (typeof input.residenceState !== 'string' || !stateCodes.has(input.residenceState))) invalid();
  if (input.dependentCount !== null && (typeof input.dependentCount !== 'number' || !Number.isInteger(input.dependentCount)
    || input.dependentCount < 0 || input.dependentCount > 99)) invalid();
  return { filingStatus: input.filingStatus as FilingStatus | null, residenceState: input.residenceState as string | null,
    dependentCount: input.dependentCount as number | null, ...(withGuided ? { guided: parseGuidedIntakeAnswers(input.guided) } : {}) };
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
/** Read current saved answers and exact receipts on the caller's transaction.
 * The preparation service holds the Case lock and separately checks its Staff
 * authority; this projection grants no client access and requires no DRAFT. */
export async function readPreparationIntakeInTransaction(transaction: TaxFilingCaseTransaction,
  taxFilingCaseId: string): Promise<IntakeRecord> {
  const [row] = await transaction.select({
    filing: { id: taxFilingCase.id, updatedAt: taxFilingCase.updatedAt, taxYear: taxFilingCase.taxYear },
    intake: taxFilingCaseIntake,
  }).from(taxFilingCase).innerJoin(taxFilingCaseIntake,
    eq(taxFilingCaseIntake.taxFilingCaseId, taxFilingCase.id))
    .where(eq(taxFilingCase.id, taxFilingCaseId));
  if (!row || row.filing.taxYear !== taxYear || !Number.isSafeInteger(row.intake.revision)
    || row.intake.revision < 1) fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  return readGuidedIntake(transaction, record(row.filing, row.intake), undefined, { required: true });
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
  // A statement's timer is already armed when its SQL starts. Configure the
  // following lock statement separately, including on shorter-lived pools.
  await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`);
  const [account] = await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId))
    .for(write ? 'no key update' : 'share');
  if (!account) forbidden();
}

async function intakeActor(transaction: TaxFilingCaseTransaction, binding: CurrentSessionBinding,
  write: boolean, policy: IntakePolicy): Promise<IntakeActor> {
  await lockIntakeAccount(transaction, binding, write);
  const recheckResourceAccess = policy.recheckResourceAccess;
  if (recheckResourceAccess) {
    // A caller hook can change facts on this connection. Keep the full checks
    // at every boundary for that contract.
    const actor = await lockActor(transaction, binding, [], { recheckResourceAccess: async (connection, current) => {
      await assertIntakeSessionAccess(connection, current);
      await recheckResourceAccess(connection, current);
    } });
    return { ...actor, guided: policy.guided, suspendedGuidedCaseIds: policy.suspendedGuidedCaseIds };
  }
  // This Auth guard captures the same Account policy under the user lock and
  // retains the native session, sign-in policy and factor locks until commit.
  const { assertCurrent } = await lockDashboardSessionAccess(transaction, binding);
  if (!assertCurrent) forbidden();
  return { transaction, actor: binding, assertCurrentDraftAccess: assertCurrent, guided: policy.guided,
    suspendedGuidedCaseIds: policy.suspendedGuidedCaseIds,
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

/** Current transaction-local read, also reused by the final admission guard.
 * The branded mock adapter supplies SQL only for its configured case IDs. */
export function ownIntakeDraftAccess(userId: string, taxFilingCaseId: string, guided?: GuidedIntakeAdapter): SQL<boolean> {
  const own = ownDraftAccess(userId, taxFilingCaseId);
  const mock = mockIntakeReview(guided)?.accessPredicate?.({ taxFilingCaseId, userId });
  return mock ? sql<boolean>`(${own}) AND (${mock})` : own;
}

function canCheckMockScope(actor: IntakeActor, taxFilingCaseId: string): boolean {
  return Boolean(actor.assertCurrentDraftAccess
    && mockIntakeReview(actor.guided)?.accessPredicate?.({ taxFilingCaseId, userId: actor.actor.userId }));
}

function checkedMockScope(context: IntakeContext, taxFilingCaseId: string): true | undefined {
  return context.filing.id === taxFilingCaseId ? context.mockScopeChecked : undefined;
}

/** Re-read predicates after waiting for case locks. A staff grant cannot
 * substitute for the creator's own active client membership. */
async function assertOwnDraft(context: IntakeContext): Promise<void> {
  if (context.assertCurrentDraftAccess) {
    const own = ownDraftAccess(context.actor.userId, context.filing.id);
    const mock = mockIntakeReview(context.guided)?.accessPredicate?.({ taxFilingCaseId: context.filing.id, userId: context.actor.userId });
    await context.assertCurrentDraftAccess(mock ? sql<boolean>`(${own}) AND (${mock})` : own);
    context.mockScopeChecked = mock ? true : undefined;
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
  if (actor.suspendedGuidedCaseIds?.includes(filing.id)) fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  return context;
}
async function readIntake(context: IntakeContext, write: boolean, includeGuided = true): Promise<IntakeRecord> {
  return (await readIntakeState(context, write, includeGuided)).intake;
}

/** All selected rows share the core lock's snapshot and the same fresh guard.
 * Save and Review request only the history they actually consume. */
async function readIntakeState(context: IntakeContext, write: boolean, includeGuided = true,
  history?: 'rule' | 'review'): Promise<{ intake: IntakeRecord; selection: SelectionRow | null; previous: HandoffRow | null }> {
  const withGuided = Boolean(context.guided && includeGuided);
  let intake: IntakeRow | undefined;
  let companion: Parameters<typeof projectGuidedIntake>[1];
  let selection: SelectionRow | null = null, previous: HandoffRow | null = null;
  if (withGuided && history) {
    const latest = selectLatestIntakeRuleSelection(context.transaction, context.filing.id).as('intake_latest_rule');
    const selectedRule = { id: latest.id, taxFilingCaseId: latest.taxFilingCaseId, sequence: latest.sequence,
      previousSelectionId: latest.previousSelectionId, ruleSetVersionId: latest.ruleSetVersionId,
      taxSlayerMappingVersionId: latest.taxSlayerMappingVersionId, actorUserId: latest.actorUserId,
      actorSessionId: latest.actorSessionId, requestId: latest.requestId, answerRevision: latest.answerRevision,
      snapshot: latest.snapshot, createdAt: latest.createdAt };
    const earlier = context.transaction.select().from(taxFilingCaseGuidedIntakeHandoff)
      .where(and(eq(taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId, context.filing.id), mockIntakeReview(context.guided)
        ? sql`EXISTS (SELECT 1 FROM ${taxFilingCaseIntakeSubmissionVersions}
          WHERE ${taxFilingCaseIntakeSubmissionVersions.handoffId} = ${taxFilingCaseGuidedIntakeHandoff.id}
            AND ${taxFilingCaseIntakeSubmissionVersions.taxFilingCaseId} = ${context.filing.id})` : undefined))
      .orderBy(desc(taxFilingCaseGuidedIntakeHandoff.createdAt), desc(taxFilingCaseGuidedIntakeHandoff.id)).limit(1)
      .as('intake_previous_handoff');
    const [row] = history === 'review'
      ? await context.transaction.select({ intake: taxFilingCaseIntake, ...guidedIntakeProjection(context.filing.id), selection: selectedRule,
        previous: { id: earlier.id, actorUserId: earlier.actorUserId, actorSessionId: earlier.actorSessionId,
          requestId: earlier.requestId, taxFilingCaseId: earlier.taxFilingCaseId, revision: earlier.revision,
          reviewToken: earlier.reviewToken, snapshot: earlier.snapshot, createdAt: earlier.createdAt } })
        .from(taxFilingCaseIntake).leftJoin(taxFilingCaseGuidedIntake,
          eq(taxFilingCaseGuidedIntake.taxFilingCaseId, taxFilingCaseIntake.taxFilingCaseId))
        .leftJoinLateral(latest, sql`true`).leftJoinLateral(earlier, sql`true`)
        .where(eq(taxFilingCaseIntake.taxFilingCaseId, context.filing.id)).for(write ? 'update' : 'share', { of: taxFilingCaseIntake })
      : await context.transaction.select({ intake: taxFilingCaseIntake, ...guidedIntakeProjection(context.filing.id), selection: selectedRule })
        .from(taxFilingCaseIntake).leftJoin(taxFilingCaseGuidedIntake,
          eq(taxFilingCaseGuidedIntake.taxFilingCaseId, taxFilingCaseIntake.taxFilingCaseId))
        .leftJoinLateral(latest, sql`true`).where(eq(taxFilingCaseIntake.taxFilingCaseId, context.filing.id))
        .for(write ? 'update' : 'share', { of: taxFilingCaseIntake });
    intake = row?.intake ?? undefined;
    companion = row;
    selection = row?.selection ?? null;
    previous = row && 'previous' in row ? row.previous as HandoffRow | null : null;
  } else if (withGuided) {
    const [row] = await context.transaction.select({ intake: taxFilingCaseIntake, ...guidedIntakeProjection(context.filing.id) })
      .from(taxFilingCaseIntake).leftJoin(taxFilingCaseGuidedIntake,
        eq(taxFilingCaseGuidedIntake.taxFilingCaseId, taxFilingCaseIntake.taxFilingCaseId))
      .where(eq(taxFilingCaseIntake.taxFilingCaseId, context.filing.id))
      .for(write ? 'update' : 'share', { of: taxFilingCaseIntake });
    intake = row?.intake;
    companion = row;
  } else {
    [intake] = await context.transaction.select().from(taxFilingCaseIntake)
      .where(eq(taxFilingCaseIntake.taxFilingCaseId, context.filing.id)).for(write ? 'update' : 'share');
  }
  await assertOwnDraft(context);
  const saved = record(context.filing, intake);
  if (!context.guided && context.suspendedGuidedCaseIds?.length) {
    // Retained activation configuration means the sidecar schema is present.
    // Suspending features must not turn another expanded draft into a basic
    // editor that can overwrite its concealed answers. Prefix-only fixtures
    // without this capability do not query later tables.
    const retained = await readGuidedIntake(context.transaction, saved, undefined, { checkCurrentCompanion: true });
    if (retained.answers.guided || retained.documentReceipts?.length) fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  }
  const questionsOnly = isQuestionsOnlyGuidedIntakeAdapter(context.guided);
  if (!context.guided || questionsOnly && !questionsOnlyIntakeEligible(saved) && saved.answers.filingStatus !== 'marriedFilingJointly') {
    return { intake: saved, selection, previous };
  }
  const result = withGuided ? projectGuidedIntake(saved, companion) : saved;
  return { intake: questionsOnly ? questionsOnlyIntakeEligible(result) ? projectQuestionsOnlyIntake(result) : saved : result,
    selection, previous };
}

async function run<Result>(headers: Headers, write: boolean, policy: IntakePolicy,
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
    const intake = await readIntake(context, false, false);
    const { taxFilingCaseId, taxYear, revision, updatedAt, answers } = intake;
    const summary: IntakeDraftSummary = { taxFilingCaseId, taxYear, revision, updatedAt };
    if (intake.questionnaireMode) summary.questionnaireMode = intake.questionnaireMode;
    if (includeProgress) summary.answeredCount = [answers.filingStatus, answers.residenceState, answers.dependentCount]
      .filter(answer => answer !== null).length;
    byId.set(taxFilingCaseId, summary);
  }
  for (const context of contexts) await assertOwnDraft(context);
  return { viewerUserId: actor.actor.userId, drafts: candidates.map(row => byId.get(row.id)!) };
}

export async function listOwnIntakeDrafts(headers: Headers, value: unknown,
  policy: IntakePolicy = {}): Promise<IntakeListResult> {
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
  assertAccess: (check?: SQL<boolean>) => Promise<unknown> = async check => {
    await assertIntakeSessionAccess(transaction, binding);
    if (check !== undefined) {
      const result = await transaction.execute<{ allowed: boolean }>(sql`SELECT (${check}) AS allowed`);
      if (result.rows[0]?.allowed !== true) forbidden();
    }
  }, guided?: QuestionsOnlyGuidedIntakeAdapter): Promise<IntakeListResult> {
  await assertAccess();
  const candidates = await findOwnDrafts({ transaction, actor: binding });
  if (!candidates.length) {
    await assertAccess();
    return { viewerUserId: binding.userId, drafts: [] };
  }

  return summarizeLockedDrafts(transaction, binding, candidates, assertAccess, true, undefined, guided !== undefined);
}

async function summarizeLockedDrafts(transaction: TaxFilingCaseTransaction, binding: CurrentSessionBinding,
  candidates: readonly { id: string }[], assertAccess: (check: SQL<boolean>) => Promise<unknown>,
  includeProgress: boolean, lockedCases?: readonly FilingRow[], questionsOnly = false): Promise<IntakeListResult> {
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
    filingStatus: taxFilingCaseIntake.filingStatus,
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
      ...(questionsOnly && questionsOnlyIntakeEligible({ taxYear, answers: {
        ...emptyAnswers, filingStatus: intake?.filingStatus ?? null } }) ? { questionnaireMode: 'questions-only' as const } : {}),
      ...(includeProgress ? { answeredCount: intake?.answeredCount ?? 0 } : {}) };
  }) };
}

async function readSelectedDraft(actor: IntakeActor, taxFilingCaseId: string): Promise<IntakeResult> {
  const context = await lockOwnDraft(actor, taxFilingCaseId, false);
  const intake = await readIntake(context, false);
  return projectSelectedIntake(context, intake);
}

/** Only the compiled additive 1/2 -> 3 transition is automatic. Historical
 * records, unsupported filing routes and revision-zero cases remain intact. */
export function needsCompatibleIntakeUpgrade(intake: IntakeRecord, guided?: GuidedIntakeAdapter): boolean {
  return isQuestionsOnlyGuidedIntakeAdapter(guided) && intake.taxYear === taxYear && intake.revision > 0
    && guidedQuestionnaireVersion(intake.answers.guided) < currentGuidedQuestionnaireVersion
    && (intake.answers.filingStatus === null || ['single', 'headOfHousehold', 'marriedFilingJointly'].includes(intake.answers.filingStatus));
}

/** Called in a separate write transaction, never by converting the opening
 * reader's SHARE locks. Recalculate from the current locked record, so two
 * concurrent opens or a lost reply commit at most one compatible transition. */
export async function upgradeCompatibleIntakeInTransaction(actor: IntakeActor, taxFilingCaseId: string): Promise<IntakeResult> {
  const context = await lockOwnDraft(actor, taxFilingCaseId, true);
  let before = await readIntake(context, true);
  if (!needsCompatibleIntakeUpgrade(before, actor.guided)) return projectSelectedIntake(context, before);
  if (before.revision >= maximumRevision) changed();
  if (before.answers.filingStatus === 'marriedFilingJointly' && !before.answers.guided) {
    before = await readGuidedIntake(actor.transaction, before, undefined, { checkCurrentCompanion: true });
  }
  const withSelections = isQuestionsOnlyGuidedIntakeAdapter(actor.guided) && actor.guided.versionSelections;
  const previous = withSelections ? await readLatestIntakeRuleSelection(actor.transaction, taxFilingCaseId) : undefined;
  const configured = mockIntakeReview(actor.guided)?.initialVersions;
  if (!previous && configured) {
    const rule = await readSelectedIntakeRule(actor.transaction, configured.ruleSetVersionId);
    if (!rule || rule.questionnaireVersion < currentGuidedQuestionnaireVersion) return projectSelectedIntake(context, before);
  }
  const pair = previous ? await readCompatibleIntakeRuleSelection(actor.transaction, before, previous) : undefined;
  // A selected tax rule/mapping is an independent reviewed contract. Absence
  // of a compatible replacement cannot authorize a different interpretation.
  if (previous && !pair) return projectSelectedIntake(context, before);
  const requestId = randomUUID();
  const nextAnswers = { ...before.answers, guided: parseGuidedIntakeAnswers({ ...before.answers.guided,
    questionnaireVersion: currentGuidedQuestionnaireVersion,
    ...(before.answers.filingStatus === 'marriedFilingJointly' && !before.answers.guided?.joint
      ? { joint: { spouseId: randomUUID() } } : {}) }) };
  await assertOwnDraft(context);
  const [saved] = await actor.transaction.update(taxFilingCaseIntake)
    .set({ revision: before.revision + 1, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(taxFilingCaseIntake.taxFilingCaseId, taxFilingCaseId), eq(taxFilingCaseIntake.revision, before.revision))).returning();
  if (!saved) changed();
  const intake = projectQuestionsOnlyIntake({ ...record(context.filing, saved), answers: nextAnswers,
    documentReceipts: before.documentReceipts ?? [] });
  await saveGuidedIntake(actor.transaction, intake);
  const selection = pair ? await saveIntakeRuleSelection(actor.transaction, { intake, ...pair, previous,
    actorUserId: actor.actor.userId, actorSessionId: actor.actor.sessionId, requestId }) : undefined;
  await receipt(context, requestId, 'save', digest(['compatible-questionnaire', taxFilingCaseId, before.revision,
    currentGuidedQuestionnaireVersion, selection?.id ?? null]), intake, { actorKind: 'user', actorUserId: actor.actor.userId,
    actorSessionId: actor.actor.sessionId, subjectUserId: actor.actor.userId, taxFilingCaseId,
    resourceId: selection?.id ?? taxFilingCaseId, action: 'intake.saved', requestId,
    previousRevision: before.revision, revision: intake.revision });
  return projectSelectedIntake(context, intake);
}

async function upgradeOpenedIntake(headers: Headers, result: IntakeResult, policy: IntakePolicy): Promise<IntakeResult> {
  if (!needsCompatibleIntakeUpgrade(result.intake, policy.guided)) return result;
  return run(headers, true, policy, async actor => {
    if (actor.actor.userId !== result.viewerUserId) forbidden();
    return upgradeCompatibleIntakeInTransaction(actor, result.intake.taxFilingCaseId);
  }, async actor => {
    if (actor.assertCurrentDraftAccess) await actor.assertCurrentDraftAccess(
      ownIntakeDraftAccess(actor.actor.userId, result.intake.taxFilingCaseId, actor.guided));
    else await actor.assertSessionAccess();
  });
}

async function projectSelectedIntake(context: IntakeContext, intake: IntakeRecord): Promise<IntakeResult> {
  // The optional projection is ephemeral and is never added to command receipts.
  // Pending custody reconciliation runs only after this SHARE transaction ends.
  const readDocuments = mockIntakeReview(context.guided)?.readDocuments;
  const documents = intake.questionnaireMode === 'questions-only' && readDocuments
    ? await readDocuments({ transaction: context.transaction, intake, userId: context.actor.userId,
      ...(checkedMockScope(context, intake.taxFilingCaseId) ? { scopeChecked: true as const } : {}) }) : undefined;
  const result = { viewerUserId: context.actor.userId, intake, ...(documents ? { documents } : {}) };
  const projected = documents && Buffer.byteLength(JSON.stringify(result), 'utf8') > guidedIntakeMaximumBytes - 2_048
    ? { viewerUserId: context.actor.userId, intake } : result;
  if (!context.assertCurrentDraftAccess) await assertOwnDraft(context);
  return projected;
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
    return { kind: 'selected', ...await projectSelectedIntake(context, await readIntake(context, false)) };
  }
  if (drafts.some(draft => actor.suspendedGuidedCaseIds?.includes(draft.id))) fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  const summaries = drafts.length && actor.assertCurrentDraftAccess
    ? await summarizeLockedDrafts(actor.transaction, actor.actor, drafts, actor.assertCurrentDraftAccess, false,
      drafts.flatMap(draft => draft.filing ? [draft.filing] : []), isQuestionsOnlyGuidedIntakeAdapter(actor.guided))
    : await summarizeDrafts(actor, drafts, false);
  return { kind: 'chooser', ...summaries };
}

export async function openOwnIntake(headers: Headers, value: unknown,
  policy: IntakePolicy = {}): Promise<IntakeOpenResult> {
  const input = parseIntakeOpenInput(value);
  let selectedCaseId: string | undefined;
  const opened = await run(headers, false, policy, async actor => {
    const result = await openIntakeInTransaction(actor, input);
    selectedCaseId = result.kind === 'selected' ? result.intake.taxFilingCaseId : undefined;
    return result;
  }, async actor => {
    // Project the bounded result first, then perform one combined final check.
    if (selectedCaseId && actor.assertCurrentDraftAccess) {
      await actor.assertCurrentDraftAccess(ownIntakeDraftAccess(actor.actor.userId, selectedCaseId, actor.guided));
    } else await actor.assertSessionAccess();
  });
  return opened.kind === 'selected' ? { kind: 'selected', ...await upgradeOpenedIntake(headers, opened, policy) } : opened;
}

export async function readOwnIntake(headers: Headers, value: unknown,
  policy: IntakePolicy = {}): Promise<IntakeResult> {
  const input = fields(value, ['taxFilingCaseId']);
  const taxFilingCaseId = identifier(input.taxFilingCaseId);
  const opened = await run(headers, false, policy, actor => readSelectedDraft(actor, taxFilingCaseId), async actor => {
    if (actor.assertCurrentDraftAccess) {
      await actor.assertCurrentDraftAccess(ownIntakeDraftAccess(actor.actor.userId, taxFilingCaseId, actor.guided));
    } else await actor.assertSessionAccess();
  });
  return upgradeOpenedIntake(headers, opened, policy);
}

type SubmissionReceipt = Readonly<{
  viewerUserId: string;
  confirmation: Readonly<{ id: string; taxFilingCaseId: string; revision: number; sentAt: string }>;
  receivedFileCount: number;
}>;

function submissionOwner(userId: string) {
  return and(eq(taxFilingCase.createdByUserId, userId), eq(taxFilingCase.taxYear, taxYear),
    eq(taxFilingCase.serviceCode, 'individual_return'));
}

function activeSubmissionMembership(userId: string) {
  return and(eq(taxFilingCaseClientAccess.taxFilingCaseId, taxFilingCase.id), eq(taxFilingCaseClientAccess.userId, userId),
    isNull(taxFilingCaseClientAccess.revokedAt));
}

async function lockSubmissionOwner(transaction: TaxFilingCaseTransaction, userId: string, caseId: string) {
  const [filing] = await transaction.select({ taxYear: taxFilingCase.taxYear }).from(taxFilingCase)
    .where(and(eq(taxFilingCase.id, caseId), submissionOwner(userId))).for('share');
  if (!filing) forbidden();
  // Membership writes take the Case lock. Read its revision after the wait.
  const [membership] = await transaction.select({ revision: taxFilingCaseClientAccess.revision }).from(taxFilingCaseClientAccess)
    .where(and(eq(taxFilingCaseClientAccess.taxFilingCaseId, caseId), eq(taxFilingCaseClientAccess.userId, userId),
      isNull(taxFilingCaseClientAccess.revokedAt)));
  if (!membership) forbidden();
  return { taxYear: filing.taxYear, accessRevision: membership.revision };
}

function joinedSubmissionVersion() {
  return and(eq(taxFilingCaseIntakeSubmissionVersions.handoffId, taxFilingCaseGuidedIntakeHandoff.id),
    eq(taxFilingCaseIntakeSubmissionVersions.taxFilingCaseId, taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId));
}

function selectSubmissionReceipt(transaction: TaxFilingCaseTransaction, userId: string, caseId: string, submissionId?: string) {
  const handoff = taxFilingCaseGuidedIntakeHandoff, versions = taxFilingCaseIntakeSubmissionVersions;
  const snapshot = handoff.snapshot;
  // Read only the file count and bound receipt fields, never the saved answers
  // or file IDs. A malformed latest snapshot cannot fall back to an older one.
  return transaction.select({ id: handoff.id, taxFilingCaseId: handoff.taxFilingCaseId, revision: handoff.revision,
    createdAt: handoff.createdAt,
    receivedFileCount: sql<number | null>`CASE WHEN jsonb_typeof(${snapshot}->'files') = 'array'
      AND ${snapshot}->>'taxFilingCaseId' = ${handoff.taxFilingCaseId}::text
      AND ${snapshot}->'taxYear' = to_jsonb(${taxYear}::int)
      AND ${snapshot}->'revision' = to_jsonb(${handoff.revision})
      AND ${snapshot}->>'reviewToken' = ${handoff.reviewToken}
      AND ${snapshot}->'versionSelection'->>'id' = ${versions.ruleSelectionId}::text
      THEN jsonb_array_length(${snapshot}->'files') ELSE NULL END`,
  }).from(handoff).innerJoin(versions, joinedSubmissionVersion())
    .where(and(eq(handoff.taxFilingCaseId, caseId), eq(handoff.actorUserId, userId),
      submissionId === undefined ? undefined : eq(handoff.id, submissionId)))
    .orderBy(desc(handoff.createdAt), desc(handoff.id)).limit(1);
}

function currentSubmissionReceiptAccess(userId: string, receipt: Pick<SubmissionReceipt['confirmation'], 'id' | 'taxFilingCaseId'>,
  accessRevision: number, dashboard: boolean): SQL<boolean> {
  const handoff = taxFilingCaseGuidedIntakeHandoff;
  return sql<boolean>`EXISTS (SELECT 1 FROM ${taxFilingCase}
    JOIN ${taxFilingCaseClientAccess} ON ${activeSubmissionMembership(userId)}
    JOIN ${handoff} ON ${handoff.taxFilingCaseId} = ${taxFilingCase.id}
    JOIN ${taxFilingCaseIntakeSubmissionVersions} ON ${joinedSubmissionVersion()}
    WHERE ${and(eq(taxFilingCase.id, receipt.taxFilingCaseId), submissionOwner(userId),
      eq(taxFilingCaseClientAccess.revision, accessRevision), eq(handoff.actorUserId, userId), eq(handoff.id, receipt.id),
      dashboard ? ne(taxFilingCase.workflowState, 'DRAFT') : undefined)})`;
}

function submissionReceipt(userId: string, row: Awaited<ReturnType<typeof selectSubmissionReceipt>>[number]): SubmissionReceipt {
  const { id, taxFilingCaseId, revision, createdAt, receivedFileCount } = row;
  if (receivedFileCount === null || !Number.isSafeInteger(receivedFileCount) || receivedFileCount < 0
    || receivedFileCount > guidedIntakeMaximumReceipts) fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  return { viewerUserId: userId, confirmation: { id, taxFilingCaseId, revision, sentAt: instant(createdAt) }, receivedFileCount };
}

/** Read the one exact immutable Send receipt under the current Client's native
 * session. The Case can already be with Staff; this path never admits editing. */
export function readOwnIntakeSubmissionReceipt(headers: Headers, value: unknown): Promise<SubmissionReceipt> {
  const input = fields(value, ['taxFilingCaseId', 'submissionId']);
  const taxFilingCaseId = identifier(input.taxFilingCaseId), submissionId = identifier(input.submissionId);
  let completion: SQL<boolean> | undefined;
  return run(headers, false, {}, async actor => {
    const userId = actor.actor.userId, tx = actor.transaction;
    const { accessRevision } = await lockSubmissionOwner(tx, userId, taxFilingCaseId);
    const [row] = await selectSubmissionReceipt(tx, userId, taxFilingCaseId, submissionId);
    if (!row) forbidden();
    completion = currentSubmissionReceiptAccess(userId, row, accessRevision, false);
    return submissionReceipt(userId, row);
  }, async actor => {
    if (!completion || !actor.assertCurrentDraftAccess) forbidden();
    await actor.assertCurrentDraftAccess(completion);
  });
}

/** Dashboard runs this only after an admitted, empty draft listing. Decline
 * ambiguous cases instead of choosing one. Case writes serialize new Sends. */
export async function readDashboardSubmissionReceiptInTransaction(transaction: TaxFilingCaseTransaction,
  binding: CurrentSessionBinding, assertCurrent: (check?: SQL<boolean>) => Promise<unknown>):
  Promise<(SubmissionReceipt & { taxYear: number }) | null> {
  const handoff = taxFilingCaseGuidedIntakeHandoff, userId = binding.userId;
  const candidates = await transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
    .innerJoin(taxFilingCaseClientAccess, activeSubmissionMembership(userId))
    .where(and(submissionOwner(userId), ne(taxFilingCase.workflowState, 'DRAFT'), sql`EXISTS (
      SELECT 1 FROM ${handoff} JOIN ${taxFilingCaseIntakeSubmissionVersions} ON ${joinedSubmissionVersion()}
      WHERE ${handoff.taxFilingCaseId} = ${taxFilingCase.id} AND ${handoff.actorUserId} = ${userId})`)).limit(2);
  if (candidates.length !== 1) return null;
  const caseId = candidates[0].id;
  try {
    const locked = await lockSubmissionOwner(transaction, userId, caseId);
    const [row] = await selectSubmissionReceipt(transaction, userId, caseId);
    if (!row) return null;
    await assertCurrent(currentSubmissionReceiptAccess(userId, row, locked.accessRevision, true));
    return { ...submissionReceipt(userId, row), taxYear: locked.taxYear };
  } catch (error) {
    if (isAPIError(error) && error.statusCode === 403 && error.body?.code === 'FORBIDDEN') return null;
    throw error;
  }
}

/** Reuses native owner/session admission for server-owned read consumers. */
export function withOwnIntakeRead<Result>(headers: Headers, taxFilingCaseId: string, policy: IntakePolicy,
  work: (context: { transaction: TaxFilingCaseTransaction; intake: IntakeRecord; userId: string }) => Promise<Result>): Promise<Result> {
  const id = identifier(taxFilingCaseId);
  return run(headers, false, policy, async actor => {
    const context = await lockOwnDraft(actor, id, false), mock = mockIntakeReview(actor.guided);
    await mock?.assertCase({ taxFilingCaseId: id, userId: actor.actor.userId, transaction: actor.transaction });
    const intake = await readIntake(context, false);
    const result = await work({ transaction: actor.transaction, intake, userId: actor.actor.userId });
    await mock?.assertCase({ taxFilingCaseId: id, userId: actor.actor.userId, transaction: actor.transaction });
    await assertOwnDraft(context);
    return result;
  });
}

async function replay(actor: IntakeActor, requestId: string, operation: CommandRow['operation'], payloadHash: string,
  legacyPayloadHash?: string): Promise<IntakeResult | undefined> {
  const [command] = await actor.transaction.select().from(taxFilingCaseIntakeCommand)
    .where(and(eq(taxFilingCaseIntakeCommand.actorUserId, actor.actor.userId), eq(taxFilingCaseIntakeCommand.requestId, requestId)));
  if (!command) return;
  const context = await lockOwnDraft(actor, command.taxFilingCaseId, true);
  // Current authority precedes both exact replay and payload mismatch disclosure.
  await assertOwnDraft(context);
  if (!actor.guided && actor.suspendedGuidedCaseIds?.length) await readIntake(context, false);
  if (command.operation !== operation || command.payloadHash !== payloadHash && command.payloadHash !== legacyPayloadHash) {
    fail('REQUEST_KEY_REUSED', 'CONFLICT');
  }
  const frozen = frozenRecord(command);
  const questionsOnly = isQuestionsOnlyGuidedIntakeAdapter(actor.guided);
  const withGuided = actor.guided && (!questionsOnly || questionsOnlyIntakeEligible(frozen) || frozen.answers.filingStatus === 'marriedFilingJointly');
  const intake = withGuided ? await readGuidedIntake(actor.transaction, frozen,
    { actorUserId: actor.actor.userId, requestId }, { required: questionsOnly && command.payloadHash === payloadHash }) : frozen;
  return { viewerUserId: actor.actor.userId, intake: questionsOnly ? questionsOnlyIntakeEligible(intake) ? projectQuestionsOnlyIntake(intake) : frozen : intake };
}
async function receipt(context: IntakeContext, requestId: string, operation: CommandRow['operation'], payloadHash: string, intake: IntakeRecord,
  audit?: typeof auditEvent.$inferInsert) {
  const command = context.transaction.insert(taxFilingCaseIntakeCommand).values({ actorUserId: context.actor.userId, requestId,
    operation, payloadHash, taxFilingCaseId: intake.taxFilingCaseId, resultRevision: intake.revision,
    resultFilingStatus: intake.answers.filingStatus, resultResidenceState: intake.answers.residenceState,
    resultDependentCount: intake.answers.dependentCount, resultUpdatedAt: new Date(intake.updatedAt) });
  // MFJ replay also reads a command companion before it knows whether this
  // was a basic classification or a version-3 questionnaire save.
  const withGuided = context.guided && (!isQuestionsOnlyGuidedIntakeAdapter(context.guided)
    || intake.questionnaireMode === 'questions-only' || intake.answers.filingStatus === 'marriedFilingJointly');
  if (audit) {
    const auditWrite = context.transaction.insert(auditEvent).values(audit);
    if (withGuided) {
      const guidedWrite = context.transaction.insert(taxFilingCaseGuidedIntakeCommand)
        .values(guidedCommandValues(context.actor.userId, requestId, intake));
      await context.transaction.execute(sql`WITH intake_audit_write AS (${auditWrite.getSQL()}),
        intake_command_write AS (${command.getSQL()}) ${guidedWrite.getSQL()}`);
    } else await context.transaction.execute(sql`WITH intake_audit_write AS (${auditWrite.getSQL()}) ${command.getSQL()}`);
    return;
  }
  await command;
  if (withGuided) {
    await saveGuidedCommand(context.transaction, context.actor.userId, requestId, intake);
  }
}

/** Established pinned drafts use one RETURNING-dependent write statement.
 * A failed CAS supplies no rows to any companion, command or audit insert. */
async function savePinnedGuidedIntake(context: IntakeContext, before: IntakeRecord, nextAnswers: IntakeAnswers,
  requestId: string, payloadHash: string): Promise<IntakeRecord> {
  const { guided, ...baseAnswers } = nextAnswers;
  if (!guided) invalid();
  const next = projectQuestionsOnlyIntake({ ...before, revision: before.revision + 1,
    answers: { ...baseAnswers, guided }, documentReceipts: before.documentReceipts ?? [] });
  if (Buffer.byteLength(canonicalGuidedJson(next), 'utf8') > guidedIntakeMaximumBytes - 2_048) invalid();
  const update = context.transaction.update(taxFilingCaseIntake).set({ ...baseAnswers, revision: next.revision,
    updatedAt: sql`clock_timestamp()` }).where(and(eq(taxFilingCaseIntake.taxFilingCaseId, before.taxFilingCaseId),
    eq(taxFilingCaseIntake.revision, before.revision))).returning();
  const saved = await context.transaction.execute<{ updated_at: string }>(sql`
    WITH intake_core_write AS (${update.getSQL()}),
    intake_guided_write AS (
      INSERT INTO ${taxFilingCaseGuidedIntake} (tax_filing_case_id, guided_answers, document_receipts)
      SELECT c.tax_filing_case_id, ${canonicalGuidedJson(guided)}::jsonb, ${canonicalGuidedJson(next.documentReceipts)}::jsonb
      FROM intake_core_write c
      ON CONFLICT (tax_filing_case_id) DO UPDATE SET guided_answers = EXCLUDED.guided_answers,
        document_receipts = EXCLUDED.document_receipts
      RETURNING tax_filing_case_id, guided_answers, document_receipts
    ),
    intake_audit_write AS (
      INSERT INTO ${auditEvent} (actor_kind, actor_user_id, actor_session_id, subject_user_id,
        tax_filing_case_id, resource_id, action, request_id, previous_revision, revision)
      SELECT 'user', ${context.actor.userId}, ${context.actor.sessionId}, ${context.actor.userId},
        c.tax_filing_case_id, c.tax_filing_case_id, 'intake.saved', ${requestId}::uuid, ${before.revision}, c.revision
      FROM intake_core_write c
    ),
    intake_command_write AS (
      INSERT INTO ${taxFilingCaseIntakeCommand} (actor_user_id, request_id, operation, payload_hash,
        tax_filing_case_id, result_revision, result_filing_status, result_residence_state, result_dependent_count, result_updated_at)
      SELECT ${context.actor.userId}, ${requestId}::uuid, 'save', ${payloadHash}, c.tax_filing_case_id,
        c.revision, c.filing_status, c.residence_state, c.dependent_count, c.updated_at
      FROM intake_core_write c INNER JOIN intake_guided_write g ON g.tax_filing_case_id = c.tax_filing_case_id
      RETURNING actor_user_id, request_id
    ),
    intake_guided_command_write AS (
      INSERT INTO ${taxFilingCaseGuidedIntakeCommand} (actor_user_id, request_id, guided_answers, document_receipts)
      SELECT c.actor_user_id, c.request_id, g.guided_answers, g.document_receipts
      FROM intake_command_write c CROSS JOIN intake_guided_write g
    ) SELECT updated_at FROM intake_core_write`);
  if (saved.rows.length !== 1) changed();
  const updatedAt = taxFilingCaseIntake.updatedAt.mapFromDriverValue(saved.rows[0].updated_at);
  if (!(updatedAt instanceof Date)) fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  return { ...next, updatedAt: instant(updatedAt) };
}

export async function createOrResumeOwnIntake(headers: Headers, value: unknown,
  policy: IntakePolicy = {}): Promise<IntakeResult> {
  const input = fields(value, ['taxYear', 'requestId']);
  if (input.taxYear !== taxYear) invalid();
  const requestId = identifier(input.requestId);
  const legacyPayloadHash = digest(['create-or-resume', taxYear]);
  const questionsOnly = isQuestionsOnlyGuidedIntakeAdapter(policy.guided);
  const payloadHash = questionsOnly ? digest(['create-or-resume', taxYear, 'questions-only']) : legacyPayloadHash;
  return run(headers, true, policy, async actor => {
    const previous = await replay(actor, requestId, 'create-or-resume', payloadHash, questionsOnly ? legacyPayloadHash : undefined);
    if (previous) return previous;
    const candidates = await actor.transaction.select({ id: taxFilingCase.id, state: taxFilingCase.workflowState }).from(taxFilingCase)
      .where(and(eq(taxFilingCase.createdByUserId, actor.actor.userId), eq(taxFilingCase.taxYear, taxYear),
        eq(taxFilingCase.serviceCode, 'individual_return'))).orderBy(asc(taxFilingCase.id)).limit(2);
    if (candidates.length > 1) fail('INTAKE_SELECTION_REQUIRED', 'CONFLICT');
    if (candidates[0] && candidates[0].state !== 'DRAFT') changed();
    const contexts: IntakeContext[] = [];
    for (const candidate of candidates) contexts.push(await lockOwnDraft(actor, candidate.id, true));
    await actor.assertSessionAccess();
    if (contexts.length > 1) fail('INTAKE_SELECTION_REQUIRED', 'CONFLICT');
    let context = contexts[0];
    if (!context) {
      const configured = mockIntakeReview(actor.guided)?.initialVersions;
      const initialRule = configured ? await readSelectedIntakeRule(actor.transaction, configured.ruleSetVersionId) : undefined;
      const initialVersion = initialRule?.questionnaireVersion ?? currentGuidedQuestionnaireVersion;
      if (![1, 2, 3].includes(initialVersion)) changed();
      const [filing] = await actor.transaction.insert(taxFilingCase).values({ taxYear, serviceCode: 'individual_return',
        createdByUserId: actor.actor.userId, creationRequestId: randomUUID() }).returning();
      const [membership] = await actor.transaction.insert(taxFilingCaseClientAccess).values({
        taxFilingCaseId: filing.id, userId: actor.actor.userId, grantedByUserId: actor.actor.userId,
      }).returning({ revision: taxFilingCaseClientAccess.revision });
      const [createdIntake] = await actor.transaction.insert(taxFilingCaseIntake).values({ taxFilingCaseId: filing.id }).returning();
      if (questionsOnly) await saveGuidedIntake(actor.transaction, { ...record(filing, createdIntake),
        answers: { ...emptyAnswers, guided: { questionnaireVersion: initialVersion as 1 | 2 | 3 } }, documentReceipts: [] });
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
    if (actor.guided && (!questionsOnly || intake.questionnaireMode === 'questions-only') && intake.documentReceipts === undefined) {
      // An explicit resume can initialize legacy persistence without upgrading
      // its questionnaire or replacing any previously stored receipt snapshot.
      // A logical revision-zero draft has no core row until its first Save.
      intake.documentReceipts = [];
      if (intake.revision > 0) await saveGuidedIntake(actor.transaction, intake);
    }
    await receipt(context, requestId, 'create-or-resume', payloadHash, intake);
    await assertOwnDraft(context);
    return { viewerUserId: actor.actor.userId, intake };
  });
}

async function adoptInitialMockIntakeVersions(context: IntakeContext, before: IntakeRecord,
  intake: IntakeRecord, requestId: string, selected?: SelectionRow | null): Promise<void> {
  const mock = mockIntakeReview(context.guided), versions = mock?.initialVersions;
  const questionnaireVersion = intake.answers.guided?.questionnaireVersion;
  if (!versions || (questionnaireVersion !== 2 && questionnaireVersion !== 3)
    || before.answers.guided?.questionnaireVersion !== questionnaireVersion
    || !intake.answers.filingStatus || !intake.answers.residenceState) return;
  if (selected === undefined ? await readLatestIntakeRuleSelection(context.transaction, intake.taxFilingCaseId) : selected) return;
  // A resumed or explicitly upgraded old questionnaire cannot become a new
  // newly configured case. Require its immutable original native creation receipt.
  const [created] = await context.transaction.select({ guided: taxFilingCaseGuidedIntakeCommand.guidedAnswers })
    .from(taxFilingCaseIntakeCommand).innerJoin(taxFilingCaseGuidedIntakeCommand, and(
      eq(taxFilingCaseGuidedIntakeCommand.actorUserId, taxFilingCaseIntakeCommand.actorUserId),
      eq(taxFilingCaseGuidedIntakeCommand.requestId, taxFilingCaseIntakeCommand.requestId)))
    .innerJoin(auditEvent, and(eq(auditEvent.actorUserId, taxFilingCaseIntakeCommand.actorUserId),
      eq(auditEvent.requestId, taxFilingCaseIntakeCommand.requestId),
      eq(auditEvent.taxFilingCaseId, taxFilingCaseIntakeCommand.taxFilingCaseId), eq(auditEvent.action, 'intake.created')))
    .where(and(eq(taxFilingCaseIntakeCommand.taxFilingCaseId, intake.taxFilingCaseId),
      eq(taxFilingCaseIntakeCommand.actorUserId, context.actor.userId),
      eq(taxFilingCaseIntakeCommand.operation, 'create-or-resume'), eq(taxFilingCaseIntakeCommand.resultRevision, 1))).limit(1);
  if (!created || parseGuidedIntakeAnswers(created.guided).questionnaireVersion !== questionnaireVersion) return;
  const rule = await readSelectedIntakeRule(context.transaction, identifier(versions.ruleSetVersionId));
  assertLocalIntakeRule(rule, intake);
  if (rule.questionnaireVersion !== questionnaireVersion) return;
  const mapping = await readSelectedTaxSlayerMapping(context.transaction, identifier(versions.taxSlayerMappingVersionId));
  assertLocalTaxSlayerMapping(mapping, rule);
  await saveIntakeRuleSelection(context.transaction, { intake, rule, mapping, previous: undefined,
    actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId, requestId });
}

export async function saveOwnIntake(headers: Headers, value: unknown,
  policy: IntakePolicy = {}): Promise<IntakeResult> {
  if (policy.intakeVersions !== undefined && !isLocalIntakeVersionsAdapter(policy.intakeVersions)) forbidden();
  const input = fields(value, ['taxFilingCaseId', 'expectedRevision', 'requestId', 'answers']);
  const taxFilingCaseId = identifier(input.taxFilingCaseId), requestId = identifier(input.requestId);
  if (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision)
    || input.expectedRevision < 0 || input.expectedRevision > maximumRevision) invalid();
  const expectedRevision = input.expectedRevision, nextAnswers = answers(input.answers, policy.guided,
    policy.suspendedGuidedCaseIds?.includes(taxFilingCaseId));
  const payload = ['save', taxFilingCaseId, expectedRevision,
    nextAnswers.filingStatus, nextAnswers.residenceState, nextAnswers.dependentCount,
    ...(nextAnswers.guided ? [canonicalGuidedJson(nextAnswers.guided)] : [])];
  const legacyPayloadHash = digest(payload);
  const questionsOnly = isQuestionsOnlyGuidedIntakeAdapter(policy.guided);
  const initialMock = mockIntakeReview(policy.guided);
  const payloadHash = questionsOnly ? digest([...payload, 'questions-only']) : legacyPayloadHash;
  return run(headers, true, policy, async actor => {
    if (initialMock?.initialVersions && !canCheckMockScope(actor, taxFilingCaseId)) await initialMock.assertCase({ taxFilingCaseId,
      userId: actor.actor.userId, transaction: actor.transaction });
    const previous = await replay(actor, requestId, 'save', payloadHash, questionsOnly ? legacyPayloadHash : undefined);
    if (previous) return previous;
    const context = await lockOwnDraft(actor, taxFilingCaseId, true);
    const versionSelections = isQuestionsOnlyGuidedIntakeAdapter(actor.guided) && actor.guided.versionSelections;
    const withPinnedSelection = !policy.recheckResourceAccess && actor.guided && (policy.intakeVersions || initialMock || versionSelections);
    const locked = await readIntakeState(context, true, true, withPinnedSelection ? 'rule' : undefined);
    const before = locked.intake;
    if (before.revision !== expectedRevision || expectedRevision === maximumRevision) changed();
    if (withPinnedSelection) {
      if (locked.selection) assertSelectedIntakeAnswers(projectIntakeRuleSelection(locked.selection), before, nextAnswers);
    } else if (policy.intakeVersions || initialMock || versionSelections) {
      await assertPinnedIntakeAnswers(actor.transaction, before, nextAnswers);
    }
    // The Intake-row read just checked the scope under the retained case lock.
    // Keep the clock check immediately before the write.
    if (policy.recheckResourceAccess) await assertOwnDraft(context);
    else await context.assertSessionAccess();
    const { guided: providedGuided, ...baseAnswers } = nextAnswers;
    const eligible = questionsOnlyIntakeEligible({ taxYear, answers: { ...baseAnswers, guided: providedGuided ?? before.answers.guided } });
    const initialBasicClassification = questionsOnly && !eligible && providedGuided === undefined
      && isPristineQuestionsIntake(before);
    const storedBefore = questionsOnly && eligible && !questionsOnlyIntakeEligible(before)
      ? await readGuidedIntake(actor.transaction, before, undefined, { checkCurrentCompanion: true }) : before;
    if (questionsOnly && (providedGuided && (!questionsOnlyIntakeEligible(before) || !eligible)
      || before.answers.guided && !eligible && !initialBasicClassification)) invalid();
    if (providedGuided && guidedQuestionnaireVersion(providedGuided) < guidedQuestionnaireVersion(storedBefore.answers.guided)) changed();
    if (questionsOnly && providedGuided
      && guidedQuestionnaireVersion(providedGuided) > guidedQuestionnaireVersion(storedBefore.answers.guided)) {
      // Upgrade the acknowledged snapshot first. Answer edits use its next revision.
      const expected = { ...storedBefore.answers, guided: { ...storedBefore.answers.guided, questionnaireVersion: 2 } };
      if (canonicalGuidedJson(nextAnswers) !== canonicalGuidedJson(expected)) changed();
    }
    const guidedAnswers = providedGuided ?? storedBefore.answers.guided;
    const documentReceipts = questionsOnly ? storedBefore.documentReceipts
      : actor.guided && !isQuestionsOnlyGuidedIntakeAdapter(actor.guided) ? await resolveGuidedDocuments(actor.guided,
        { taxFilingCaseId, userId: actor.actor.userId }) : undefined;
    if (expectedRevision > 0 && questionsOnly && eligible && guidedAnswers && locked.selection
      && !initialBasicClassification && checkedMockScope(context, taxFilingCaseId)) {
      const intake = await savePinnedGuidedIntake(context, { ...storedBefore, documentReceipts: documentReceipts ?? [] },
        { ...baseAnswers, guided: guidedAnswers }, requestId, payloadHash);
      return { viewerUserId: actor.actor.userId, intake };
    }
    const [saved] = expectedRevision === 0
      ? await actor.transaction.insert(taxFilingCaseIntake).values({ taxFilingCaseId, ...baseAnswers }).returning()
      : await actor.transaction.update(taxFilingCaseIntake).set({ ...baseAnswers, revision: expectedRevision + 1,
        updatedAt: sql`clock_timestamp()` }).where(and(eq(taxFilingCaseIntake.taxFilingCaseId, taxFilingCaseId),
        eq(taxFilingCaseIntake.revision, expectedRevision))).returning();
    if (!saved) changed();
    if (initialBasicClassification && !await clearInitialGuidedIntake(actor.transaction, taxFilingCaseId)) changed();
    let intake = record(context.filing, saved);
    if (actor.guided && (!questionsOnly || eligible)) {
      if (guidedAnswers) intake.answers.guided = guidedAnswers;
      intake.documentReceipts = documentReceipts ?? [];
      if (questionsOnly) intake = projectQuestionsOnlyIntake(intake);
      if (Buffer.byteLength(canonicalGuidedJson(intake), 'utf8') > guidedIntakeMaximumBytes - 2_048) invalid();
      await saveGuidedIntake(actor.transaction, intake);
    } else if (questionsOnly && intake.answers.filingStatus === 'marriedFilingJointly') {
      // Keep the empty current companion for a basic MFJ command's replay,
      // without replacing any retained answers or file references.
      await actor.transaction.insert(taxFilingCaseGuidedIntake).values({ taxFilingCaseId }).onConflictDoNothing();
    }
    await adoptInitialMockIntakeVersions(context, before, intake, requestId, locked.selection);
    await receipt(context, requestId, 'save', payloadHash, intake, { actorKind: 'user', actorUserId: actor.actor.userId,
      actorSessionId: actor.actor.sessionId, subjectUserId: actor.actor.userId, taxFilingCaseId,
      resourceId: taxFilingCaseId, action: expectedRevision === 0 ? 'intake.created' : 'intake.saved', requestId,
      previousRevision: expectedRevision || null, revision: intake.revision });
    if (initialMock?.initialVersions && !checkedMockScope(context, taxFilingCaseId)) await initialMock.assertCase({ taxFilingCaseId,
      userId: actor.actor.userId, transaction: actor.transaction });
    // Preserve the full hook path before its final session check.
    if (policy.recheckResourceAccess) await assertOwnDraft(context);
    return { viewerUserId: actor.actor.userId, intake };
  }, async actor => {
    if (actor.assertCurrentDraftAccess) {
      await actor.assertCurrentDraftAccess(ownIntakeDraftAccess(actor.actor.userId, taxFilingCaseId, actor.guided));
    } else await actor.assertSessionAccess();
  });
}

function localVersionsPolicy(policy: IntakePolicy): IntakePolicy {
  if (mockIntakeReview(policy.guided)) return policy;
  if (!isLocalIntakeVersionsAdapter(policy.intakeVersions)) forbidden();
  return { ...policy, guided: policy.intakeVersions.guided };
}

/** Reading an older draft never selects a rule version or changes its answers. */
export async function readOwnIntakeVersions(headers: Headers, value: unknown,
  policy: IntakePolicy = {}): Promise<IntakeVersionsResult> {
  const local = localVersionsPolicy(policy);
  const input = fields(value, ['taxFilingCaseId']);
  const taxFilingCaseId = identifier(input.taxFilingCaseId);
  return run(headers, false, local, async actor => {
    const context = await lockOwnDraft(actor, taxFilingCaseId, false);
    await mockIntakeReview(local.guided)?.assertCase({ taxFilingCaseId, userId: actor.actor.userId, transaction: actor.transaction });
    const intake = await readIntake(context, false);
    const selected = await readLatestIntakeRuleSelection(actor.transaction, taxFilingCaseId);
    const selection = selected ? projectIntakeRuleSelection(selected) : null;
    await assertOwnDraft(context);
    return { viewerUserId: actor.actor.userId, intake, selection };
  });
}

/** Explicit configured adoption. A matching current selection is only read;
 * Review cannot silently move a previously selected case to another pair. */
export async function upgradeOwnConfiguredIntakeVersions(headers: Headers, value: unknown,
  policy: IntakePolicy = {}): Promise<IntakeVersionsResult> {
  const configured = mockIntakeReview(policy.guided)?.initialVersions;
  if (!configured) forbidden();
  const input = fields(value, ['taxFilingCaseId', 'expectedRevision', 'expectedSelectionId', 'requestId']);
  return upgradeIntakeVersions(headers, { ...input, ruleSetVersionId: configured.ruleSetVersionId,
    taxSlayerMappingVersionId: configured.taxSlayerMappingVersionId }, policy, true);
}

/** Explicit local adoption/upgrade retains its original conflict and replay rules. */
export async function upgradeOwnIntakeVersions(headers: Headers, value: unknown,
  policy: IntakePolicy = {}): Promise<IntakeVersionsResult> {
  return upgradeIntakeVersions(headers, value, policy, false);
}

async function upgradeIntakeVersions(headers: Headers, value: unknown,
  policy: IntakePolicy, ensureConfigured: boolean): Promise<IntakeVersionsResult> {
  const local = localVersionsPolicy(policy);
  const input = fields(value, ['taxFilingCaseId', 'expectedRevision', 'expectedSelectionId',
    'ruleSetVersionId', 'taxSlayerMappingVersionId', 'requestId']);
  const taxFilingCaseId = identifier(input.taxFilingCaseId), requestId = identifier(input.requestId),
    ruleSetVersionId = identifier(input.ruleSetVersionId);
  const expectedSelectionId = input.expectedSelectionId === null ? null : identifier(input.expectedSelectionId);
  const taxSlayerMappingVersionId = input.taxSlayerMappingVersionId === null ? null : identifier(input.taxSlayerMappingVersionId);
  if (!Number.isSafeInteger(input.expectedRevision) || typeof input.expectedRevision !== 'number'
    || input.expectedRevision < 1 || input.expectedRevision >= maximumRevision) invalid();
  const expectedRevision = input.expectedRevision;
  const payloadHash = digest(['upgrade-intake-versions', taxFilingCaseId, expectedRevision, expectedSelectionId,
    ruleSetVersionId, taxSlayerMappingVersionId]);
  return run(headers, true, local, async actor => {
    const mock = mockIntakeReview(local.guided);
    await mock?.assertCase({ taxFilingCaseId, userId: actor.actor.userId, transaction: actor.transaction });
    const previous = await replay(actor, requestId, 'save', payloadHash);
    if (previous) {
      const [row] = await actor.transaction.select().from(taxFilingCaseIntakeRuleSelection).where(and(
        eq(taxFilingCaseIntakeRuleSelection.actorUserId, actor.actor.userId),
        eq(taxFilingCaseIntakeRuleSelection.requestId, requestId)));
      if (!row || row.taxFilingCaseId !== taxFilingCaseId) fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
      const selection = projectIntakeRuleSelection(row);
      if (canonicalGuidedJson(selection.snapshot.intake) !== canonicalGuidedJson(previous.intake)) {
        fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
      }
      return { ...previous, selection };
    }
    const context = await lockOwnDraft(actor, taxFilingCaseId, true);
    let before = await readIntake(context, true);
    const configured = mock?.initialVersions;
    const initializesConfigured = configured?.ruleSetVersionId === ruleSetVersionId
      && configured.taxSlayerMappingVersionId === taxSlayerMappingVersionId;
    if (initializesConfigured && before.answers.filingStatus === 'marriedFilingJointly' && !before.answers.guided) {
      before = await readGuidedIntake(actor.transaction, before, undefined, { checkCurrentCompanion: true });
    }
    if (before.revision !== expectedRevision || (!before.answers.guided || !before.documentReceipts) && !initializesConfigured) changed();
    const previousRow = await readLatestIntakeRuleSelection(actor.transaction, taxFilingCaseId);
    if (ensureConfigured) {
      if (!mock || !initializesConfigured) forbidden();
      if (previousRow) {
        if (previousRow.ruleSetVersionId !== ruleSetVersionId
          || previousRow.taxSlayerMappingVersionId !== taxSlayerMappingVersionId
          || expectedSelectionId !== null && expectedSelectionId !== previousRow.id) changed();
        const selection = projectIntakeRuleSelection(previousRow);
        assertSelectedIntakeAnswers(selection, before);
        await mock.assertCase({ taxFilingCaseId, userId: actor.actor.userId, transaction: actor.transaction });
        await assertOwnDraft(context);
        return { viewerUserId: actor.actor.userId, intake: before, selection };
      }
    }
    if ((previousRow?.id ?? null) !== expectedSelectionId || previousRow && previousRow.sequence === maximumRevision) changed();
    const rule = await readSelectedIntakeRule(actor.transaction, ruleSetVersionId);
    assertLocalIntakeRule(rule, before);
    const currentQuestionnaireVersion = guidedQuestionnaireVersion(before.answers.guided);
    if (rule.questionnaireVersion < currentQuestionnaireVersion) changed();
    const mapping = taxSlayerMappingVersionId ? await readSelectedTaxSlayerMapping(actor.transaction, taxSlayerMappingVersionId) : null;
    if (taxSlayerMappingVersionId) assertLocalTaxSlayerMapping(mapping ?? undefined, rule);
    if (previousRow) {
      const old = projectIntakeRuleSelection(previousRow).snapshot;
      if (rule.key === old.ruleSetVersion.key && rule.version < old.ruleSetVersion.version
        || mapping && old.taxSlayerMappingVersion && mapping.key === old.taxSlayerMappingVersion.key
          && mapping.version < old.taxSlayerMappingVersion.version
        || previousRow.ruleSetVersionId === ruleSetVersionId && previousRow.taxSlayerMappingVersionId === taxSlayerMappingVersionId) changed();
    }
    const nextAnswers = JSON.parse(canonicalGuidedJson(before.answers)) as IntakeAnswers;
    if (rule.questionnaireVersion > currentQuestionnaireVersion) {
      // The current reviewed upgrade adds only the version marker. New questions
      // stay absent/unanswered, including each business's vehicleUse value.
      nextAnswers.guided = parseGuidedIntakeAnswers({ ...nextAnswers.guided, questionnaireVersion: rule.questionnaireVersion,
        ...(rule.questionnaireVersion === 3 && nextAnswers.filingStatus === 'marriedFilingJointly' && !nextAnswers.guided?.joint
          ? { joint: { spouseId: randomUUID() } } : {}) });
    }
    const [saved] = await actor.transaction.update(taxFilingCaseIntake)
      .set({ revision: expectedRevision + 1, updatedAt: sql`clock_timestamp()` })
      .where(and(eq(taxFilingCaseIntake.taxFilingCaseId, taxFilingCaseId),
        eq(taxFilingCaseIntake.revision, expectedRevision))).returning();
    if (!saved) changed();
    let intake: IntakeRecord = { ...record(context.filing, saved), answers: nextAnswers,
      documentReceipts: before.documentReceipts ?? [],
      ...(before.questionnaireMode ? { questionnaireMode: before.questionnaireMode } : {}) };
    if (isQuestionsOnlyGuidedIntakeAdapter(local.guided)) intake = projectQuestionsOnlyIntake(intake);
    await saveGuidedIntake(actor.transaction, intake);
    const selected = await saveIntakeRuleSelection(actor.transaction, { intake, rule, mapping: mapping ?? null,
      previous: previousRow, actorUserId: actor.actor.userId, actorSessionId: actor.actor.sessionId, requestId });
    await actor.transaction.insert(auditEvent).values({ actorKind: 'user', actorUserId: actor.actor.userId,
      actorSessionId: actor.actor.sessionId, subjectUserId: actor.actor.userId, taxFilingCaseId,
      resourceId: selected.id, action: 'intake.saved', requestId,
      previousRevision: expectedRevision, revision: intake.revision });
    await receipt(context, requestId, 'save', payloadHash, intake);
    await mock?.assertCase({ taxFilingCaseId, userId: actor.actor.userId, transaction: actor.transaction });
    await assertOwnDraft(context);
    return { viewerUserId: actor.actor.userId, intake, selection: projectIntakeRuleSelection(selected) };
  }, async actor => {
    if (actor.assertCurrentDraftAccess) {
      await actor.assertCurrentDraftAccess(ownDraftAccess(actor.actor.userId, taxFilingCaseId));
    } else await actor.assertSessionAccess();
  });
}

function assertCurrentUploadSource(intake: IntakeRecord, document: GuidedDocumentReceipt): void {
  const source = document.source;
  if (!source) {
    // General supporting records have no income-source question. A W-2 must
    // remain bound to the employer that currently requests it.
    if (document.kind !== 'support') changed();
    return;
  }
  if (!getGuidedDocumentRequirements(intake.answers).some(requirement => requirement.source.type === source.type
    && requirement.source.id === source.id && requirement.source.record === source.record
    && requirement.source.personId === source.personId)) changed();
}

/** Records one verified completed mock upload independently of answer Save.
 * The native answer revision and every earlier receipt remain unchanged. */
export async function recordOwnIntakeUpload(headers: Headers, value: unknown,
  policy: IntakePolicy = {}, receive?: (context: { transaction: TaxFilingCaseTransaction;
    intake: IntakeRecord; userId: string; sessionId: string }) => Promise<void>): Promise<IntakeUploadReceiptResult> {
  const documents = mockIntakeDocuments(policy.guided);
  if (!documents) forbidden();
  const input = fields(value, ['taxFilingCaseId', 'uploadRequestId', 'requestId']);
  const taxFilingCaseId = identifier(input.taxFilingCaseId), uploadRequestId = identifier(input.uploadRequestId),
    requestId = identifier(input.requestId);
  return run(headers, true, policy, async actor => {
    const context = await lockOwnDraft(actor, taxFilingCaseId, true);
    const intake = await readIntake(context, true);
    if (intake.questionnaireMode !== 'questions-only' || intake.revision < 1) changed();
    if (receive) {
      const mock = mockIntakeReview(actor.guided);
      if (!mock) forbidden();
      await mock.assertCase({ taxFilingCaseId, userId: actor.actor.userId, transaction: actor.transaction });
      await receive({ transaction: actor.transaction, intake: JSON.parse(canonicalGuidedJson(intake)) as IntakeRecord,
        userId: actor.actor.userId, sessionId: actor.actor.sessionId });
      await mock.assertCase({ taxFilingCaseId, userId: actor.actor.userId, transaction: actor.transaction });
    }
    const resolveCurrent = async (): Promise<GuidedDocumentReceipt> => {
      // The adapter cannot mutate the retained draft through a shared object.
      const current = JSON.parse(canonicalGuidedJson(intake)) as IntakeRecord;
      const document = await documents.resolveCompletedUpload({ taxFilingCaseId, userId: actor.actor.userId,
        uploadRequestId, intake: current, ...(documents.mode === 'mock-development' ? { transaction: actor.transaction } : {}) });
      if (!isGuidedDocumentReceipts([document])) fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
      const verified = JSON.parse(canonicalGuidedJson(document)) as GuidedDocumentReceipt;
      assertCurrentUploadSource(intake, verified);
      return verified;
    };
    // Current source and permission checks precede even an exact lost-ACK replay.
    const documentReceipt = await resolveCurrent();
    const serializedReceipt = canonicalGuidedJson(documentReceipt);
    const payloadHash = digest(['record-upload', taxFilingCaseId, uploadRequestId, serializedReceipt]);
    const previous = await replay(actor, requestId, 'save', payloadHash);
    if (previous) {
      const retained = previous.intake.documentReceipts?.find(document => document.versionId === documentReceipt.versionId);
      if (!retained || canonicalGuidedJson(retained) !== serializedReceipt) fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
    } else {
      const retained = intake.documentReceipts ?? [];
      const existing = retained.find(document => document.versionId === documentReceipt.versionId);
      if (existing && canonicalGuidedJson(existing) !== serializedReceipt) changed();
      const next: IntakeRecord = { ...intake,
        documentReceipts: existing ? retained : [...retained, documentReceipt] };
      if (!isGuidedDocumentReceipts(next.documentReceipts)
        || Buffer.byteLength(canonicalGuidedJson(next), 'utf8') > guidedIntakeMaximumBytes - 2_048) {
        fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
      }
      await saveGuidedIntake(actor.transaction, next);
      // Existing schema keeps the established intake.saved action. The file
      // version and namespaced command distinguish this receipt-only event.
      await actor.transaction.insert(auditEvent).values({ actorKind: 'user', actorUserId: actor.actor.userId,
        actorSessionId: actor.actor.sessionId, subjectUserId: actor.actor.userId, taxFilingCaseId,
        resourceId: documentReceipt.versionId, action: 'intake.saved', requestId,
        previousRevision: intake.revision, revision: intake.revision });
      await receipt(context, requestId, 'save', payloadHash, next);
    }
    // The independent mock file store must recheck its current grant and exact
    // bytes at completion; a formerly allowed upload is not an authorization.
    if (canonicalGuidedJson(await resolveCurrent()) !== serializedReceipt) changed();
    await assertOwnDraft(context);
    return { viewerUserId: actor.actor.userId, taxFilingCaseId, documentReceipt };
  }, async actor => {
    if (actor.assertCurrentDraftAccess) {
      await actor.assertCurrentDraftAccess(ownDraftAccess(actor.actor.userId, taxFilingCaseId));
    } else await actor.assertSessionAccess();
  });
}

async function currentGuidedReview(context: IntakeContext, intake: IntakeRecord, selectedRule?: SelectionRow | null) {
  const mock = mockIntakeReview(context.guided);
  if (mock) {
    const selected = selectedRule === undefined
      ? await readLatestIntakeRuleSelection(context.transaction, intake.taxFilingCaseId) : selectedRule;
    if (!selected) changed();
    const selection = projectIntakeRuleSelection(selected);
    assertSelectedIntakeAnswers(selection, intake);
    return { review: await resolveMockGuidedReview(mock, intake, context.actor.userId, selection, context.transaction,
      checkedMockScope(context, intake.taxFilingCaseId)), selection };
  }
  if (!context.guided || isQuestionsOnlyGuidedIntakeAdapter(context.guided)) forbidden();
  return { review: await resolveGuidedReview(context.guided, intake, context.actor.userId), selection: null };
}

export async function reviewOwnGuidedIntake(headers: Headers, value: unknown,
  policy: IntakePolicy = {}): Promise<IntakeReview> {
  const guided = policy.guided;
  const mock = mockIntakeReview(guided);
  if (!guided || isQuestionsOnlyGuidedIntakeAdapter(guided) && !mock) forbidden();
  const input = fields(value, ['taxFilingCaseId']);
  const taxFilingCaseId = identifier(input.taxFilingCaseId);
  let retainedMockRead = false;
  return run(headers, false, policy, async actor => {
    const context = await lockOwnDraft(actor, taxFilingCaseId, false);
    const joinedHistory = mock && !policy.recheckResourceAccess;
    const locked = joinedHistory ? await readIntakeState(context, false, true, 'review')
      : { intake: await readIntake(context, false), selection: undefined, previous: undefined };
    const { intake } = locked;
    const { review } = await currentGuidedReview(context, intake, locked.selection);
    const previous = joinedHistory ? locked.previous : (await actor.transaction.select().from(taxFilingCaseGuidedIntakeHandoff)
      .where(and(eq(taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId, taxFilingCaseId), mock
        ? sql`EXISTS (SELECT 1 FROM ${taxFilingCaseIntakeSubmissionVersions}
          WHERE ${taxFilingCaseIntakeSubmissionVersions.handoffId} = ${taxFilingCaseGuidedIntakeHandoff.id}
            AND ${taxFilingCaseIntakeSubmissionVersions.taxFilingCaseId} = ${taxFilingCaseId})` : undefined))
      .orderBy(desc(taxFilingCaseGuidedIntakeHandoff.createdAt), desc(taxFilingCaseGuidedIntakeHandoff.id)).limit(1))[0];
    const checked = checkedMockScope(context, taxFilingCaseId);
    if (!checked) {
      await assertOwnDraft(context);
      await mock?.assertCase({ taxFilingCaseId, userId: actor.actor.userId, transaction: actor.transaction });
    }
    retainedMockRead = checked === true;
    return { ...review, viewerUserId: actor.actor.userId, confirmation: previous ? handoffConfirmation(previous) : null };
  }, async actor => {
    if (retainedMockRead && actor.assertCurrentDraftAccess) {
      await actor.assertCurrentDraftAccess(ownIntakeDraftAccess(actor.actor.userId, taxFilingCaseId, actor.guided));
    } else await actor.assertSessionAccess();
  });
}

export async function sendOwnGuidedIntake(headers: Headers, value: unknown,
  policy: IntakePolicy = {}): Promise<IntakeReviewSendResult> {
  const guided = policy.guided;
  const mock = mockIntakeReview(guided);
  if (!guided || isQuestionsOnlyGuidedIntakeAdapter(guided) && !mock) forbidden();
  const input = fields(value, ['taxFilingCaseId', 'expectedRevision', 'reviewToken', 'requestId', 'confirmed']);
  const taxFilingCaseId = identifier(input.taxFilingCaseId), requestId = identifier(input.requestId);
  if (input.confirmed !== true || !Number.isSafeInteger(input.expectedRevision)
    || Number(input.expectedRevision) < 1 || Number(input.expectedRevision) > maximumRevision
    || typeof input.reviewToken !== 'string' || !/^[0-9a-f]{64}$/.test(input.reviewToken)) invalid();
  const { expectedRevision, reviewToken } = input;
  return run(headers, true, policy, async actor => {
    const context = await lockOwnDraft(actor, taxFilingCaseId, true);
    await mock?.assertCase({ taxFilingCaseId, userId: actor.actor.userId, transaction: actor.transaction });
    const [previous] = await actor.transaction.select().from(taxFilingCaseGuidedIntakeHandoff)
      .where(and(eq(taxFilingCaseGuidedIntakeHandoff.actorUserId, actor.actor.userId),
        eq(taxFilingCaseGuidedIntakeHandoff.requestId, requestId)));
    if (previous) {
      if (previous.taxFilingCaseId !== taxFilingCaseId || previous.revision !== expectedRevision
        || previous.reviewToken !== reviewToken) fail('REQUEST_KEY_REUSED', 'CONFLICT');
      if (mock) {
        const [versions] = await actor.transaction.select().from(taxFilingCaseIntakeSubmissionVersions)
          .where(and(eq(taxFilingCaseIntakeSubmissionVersions.handoffId, previous.id),
            eq(taxFilingCaseIntakeSubmissionVersions.taxFilingCaseId, taxFilingCaseId)));
        if (!versions) changed();
      }
      await assertOwnDraft(context);
      return { viewerUserId: actor.actor.userId, confirmation: handoffConfirmation(previous) };
    }
    const intake = await readIntake(context, true);
    if (intake.revision !== expectedRevision) changed();
    if (isJointIntake(intake.answers)
      && (intake.answers.guided?.joint?.agreement !== 'yes' || !getJointSpouseBinding(intake))) changed();
    const { review, selection } = await currentGuidedReview(context, intake);
    if (review.reviewToken !== reviewToken || review.gates.some(gate => gate.status !== 'ready')
      || review.requirements.some(item => item.status !== 'complete')
      || intake.answers.filingStatus === null || intake.answers.residenceState === null
      || intake.answers.dependentCount === null && intake.answers.guided?.hasDependents !== 'unsure'
      || !intake.answers.guided) changed();
    // The mock file manifest is independently durable. Recheck its exact
    // versions and simulated gates before saving an immutable local handoff.
    const { review: confirmed, selection: confirmedSelection } = await currentGuidedReview(context, intake);
    if (confirmed.reviewToken !== reviewToken) changed();
    if (selection && (!confirmedSelection || selection.id !== confirmedSelection.id
      || canonicalGuidedJson(selection.snapshot) !== canonicalGuidedJson(confirmedSelection.snapshot))) changed();
    await assertOwnDraft(context);
    const [alreadySent] = await actor.transaction.select({ id: taxFilingCaseGuidedIntakeHandoff.id })
      .from(taxFilingCaseGuidedIntakeHandoff).where(and(
        eq(taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId, taxFilingCaseId),
        eq(taxFilingCaseGuidedIntakeHandoff.reviewToken, reviewToken)));
    if (alreadySent) changed();
    const [saved] = await actor.transaction.insert(taxFilingCaseGuidedIntakeHandoff).values({
      id: randomUUID(), actorUserId: actor.actor.userId, actorSessionId: actor.actor.sessionId, requestId, taxFilingCaseId,
      revision: intake.revision, reviewToken, snapshot: confirmed,
    }).returning();
    if (selection) await actor.transaction.insert(taxFilingCaseIntakeSubmissionVersions).values({
      handoffId: saved.id, taxFilingCaseId, ruleSelectionId: selection.id,
      ruleSetVersionId: selection.ruleSetVersionId, taxSlayerMappingVersionId: selection.taxSlayerMappingVersionId,
      versionSnapshot: selection.snapshot,
    });
    await mock?.assertCase({ taxFilingCaseId, userId: actor.actor.userId, transaction: actor.transaction });
    await assertOwnDraft(context);
    return { viewerUserId: actor.actor.userId, confirmation: handoffConfirmation(saved) };
  });
}
