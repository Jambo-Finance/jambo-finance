import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { APIError, isAPIError } from 'better-auth/api';
import { and, asc, desc, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { auditEvent } from '../../database/audit-events';
import { user } from '../../database/authentication';
import { taxFilingCaseIntake, taxFilingCaseIntakeCommand } from '../../database/tax-filing-case-intake';
import { taxFilingCaseGuidedIntake, taxFilingCaseGuidedIntakeCommand, taxFilingCaseGuidedIntakeHandoff } from '../../database/tax-filing-case-guided-intake';
import { taxFilingCaseIntakeRuleSelection } from '../../database/tax-filing-case-intake-versions';
import { taxFilingCaseIntakeSubmissionVersions, taxFilingCaseIntakePageRequest as pageRequest,
  taxFilingCaseIntakePageResponse as pageResponse } from '../../database/tax-filing-case-intake-submissions';
import { preparationCase, preparationPickup } from '../../database/tax-filing-case-preparation';
import { workspaceMembership } from '../../database/staff-workspace';
import { taxFilingCase, taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import { currentGuidedQuestionnaireVersion, guidedIntakeMaximumBytes, guidedIntakeMaximumReceipts, guidedQuestionnaireVersion, householdConfirmationTopics, isGuidedDocumentReceipts, isHouseholdConfirmationInput, isIntakeDocumentSnapshot, isPristineQuestionsIntake } from '../../features/client-account/intake-contracts';
import type { FilingStatus, GuidedDependent, GuidedDocumentReceipt, GuidedHouseholdConfirmation, GuidedHouseholdConfirmationAnswer, HouseholdConfirmationInput, HouseholdConfirmationTopic, IntakeAnswers, IntakeDocumentSafety, IntakeDraftSummary, IntakeErrorCode, IntakeListResult, IntakeOpenInput, IntakeOpenResult,
  IntakePageReplacementConfirmation, IntakePageReplacementStatus, IntakePageReplacementSendResult,
  IntakeRecord, IntakeResult, IntakeReview, IntakeReviewSendResult, IntakeUploadReceiptResult } from '../../features/client-account/intake-contracts';
import { dependentChoice, isJointIntake, namedHouseholdPeople } from '../../features/client-account/intake-flow-model';
import { getGuidedDocumentRequirements, getJointSpouseBinding, getStaffReadPrinted1099Choices, matchesStaffReadPrinted1099File } from '../../features/client-account/intake-review-model';
import { canonicalGuidedJson, parseGuidedIntakeAnswers, readGuidedIntake, resolveGuidedDocuments, resolveGuidedReview,
  saveGuidedCommand, saveGuidedIntake, clearInitialGuidedIntake, isQuestionsOnlyGuidedIntakeAdapter, questionsOnlyIntakeEligible,
  projectQuestionsOnlyIntake, mockIntakeDocuments, mockIntakeReview, resolveMockGuidedReview,
  hasOrdinaryIntakeAuthority, isOrdinaryIntakeReviewAdapter, readOrdinaryIntakeAuthority, projectOrdinaryIntakeHandoffConfirmation,
  projectIntakeHandoffConfirmation as handoffConfirmation, guidedIntakeProjection, projectGuidedIntake, guidedCommandValues,
  type GuidedIntakeAdapter, type QuestionsOnlyGuidedIntakeAdapter } from './intake-guided';
import { adoptApprovedIntakeRuleSelection, assertLocalIntakeRule, assertLocalTaxSlayerMapping, assertPinnedIntakeAnswers, assertSelectedIntakeAnswers, saveIntakeRuleSelection,
  isLocalIntakeVersionsAdapter, projectApprovedIntakeRuleSelection, projectIntakeRuleSelection, readLatestIntakeRuleSelection, readSelectedIntakeRule,
  readSelectedTaxSlayerMapping, readCompatibleIntakeRuleSelection, selectLatestIntakeRuleSelection, type IntakeVersionsResult, type LocalIntakeVersionsAdapter } from './intake-versions';
import { selectAccountSessionPolicy } from '../authentication/account-session-policy';
import { resolveCurrentSession } from '../authentication/current-session';
import type { CurrentSessionBinding } from '../authentication/current-session';
import { lockDashboardSessionAccess, recheckSessionAccess } from '../authentication/session-access';
import { getDatabase } from '../database';
import { lockActor } from './transactions';
import type { ActorContext, TaxFilingCaseOperationPolicy, TaxFilingCaseTransaction } from './transactions';
import { submissionFilesMatchDraft } from './document-model';
import type { ReplacementNoticePublication } from './replacement-notices';
import type { JointReplacementRuntime } from './intake-document-runtime';
import type { OrdinaryIntakeReviewAdapter } from './ordinary-intake-review';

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
type IntakeActor = ActorContext & { jointReplacement?: JointReplacementRuntime; assertCurrentDraftAccess?: (check: SQL<boolean>) => Promise<unknown>;
  guided?: GuidedIntakeAdapter; suspendedGuidedCaseIds?: readonly string[] };
type IntakeContext = IntakeActor & { filing: FilingRow; mockScopeChecked?: true };
export type PublishOrdinaryStaffHandoff = (transaction: TaxFilingCaseTransaction, selection: Readonly<{
  caseId: string; submissionId: string; scopeSha256: string; authoritySha256: string;
}>) => Promise<SQL<boolean>>;
export type IntakePolicy = TaxFilingCaseOperationPolicy & {
  guided?: GuidedIntakeAdapter; intakeVersions?: LocalIntakeVersionsAdapter;
  /** Trusted server port. There is no request flag or environment fallback. */
  ordinaryReview?: OrdinaryIntakeReviewAdapter;
  jointReplacement?: JointReplacementRuntime;
  publishStaffHandoff?: PublishOrdinaryStaffHandoff;
  developmentDraft?: import('./preparation-pickup').DevelopmentDraftTarget;
  /** Server-configured retained cases cannot fall back to the basic editor. */
  suspendedGuidedCaseIds?: readonly string[];
  /** Exact local setup for the verified pilot account's first draft. */
  localRehearsal?: Readonly<{ taxFilingCaseId: string; guided: QuestionsOnlyGuidedIntakeAdapter }>;
  /** Exact fictional guided cases enabled by the localhost practice configuration. */
  householdConfirmationCaseIds?: readonly string[];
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
  let guidedInput = input.guided;
  if (withGuided && guidedInput && typeof guidedInput === 'object' && !Array.isArray(guidedInput)) {
    // Clients can echo an earlier Save response. Only the locked server copy supplies confirmation stamps.
    const reported = { ...guidedInput } as Record<string, unknown>;
    delete reported.householdConfirmation;
    guidedInput = reported;
  }
  return { filingStatus: input.filingStatus as FilingStatus | null, residenceState: input.residenceState as string | null,
    dependentCount: input.dependentCount as number | null, ...(withGuided ? { guided: parseGuidedIntakeAnswers(guidedInput) } : {}) };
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

export const preparationIntakeColumns = {
  filing: { id: taxFilingCase.id, updatedAt: taxFilingCase.updatedAt, taxYear: taxFilingCase.taxYear },
  intake: taxFilingCaseIntake,
  guided: { taxFilingCaseId: taxFilingCaseGuidedIntake.taxFilingCaseId,
    guidedAnswers: taxFilingCaseGuidedIntake.guidedAnswers, documentReceipts: taxFilingCaseGuidedIntake.documentReceipts },
};

export function projectPreparationIntake(row: Readonly<{
  filing: FilingRow & { taxYear: number };
  intake: IntakeRow | null;
  guided: Pick<typeof taxFilingCaseGuidedIntake.$inferSelect, 'taxFilingCaseId' | 'guidedAnswers' | 'documentReceipts'> | null;
}> | undefined): IntakeRecord {
  if (!row?.intake || row.filing.taxYear !== taxYear || !Number.isSafeInteger(row.intake.revision)
    || row.intake.revision < 1) fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  return projectGuidedIntake(record(row.filing, row.intake), row.guided ?? undefined, { required: true });
}

/** Read current saved answers and exact receipts on the caller's transaction.
 * The preparation service holds the Case lock and separately checks its Staff
 * authority; this projection grants no client access and requires no DRAFT. */
export async function readPreparationIntakeInTransaction(transaction: TaxFilingCaseTransaction,
  taxFilingCaseId: string): Promise<IntakeRecord> {
  const [row] = await transaction.select(preparationIntakeColumns).from(taxFilingCase).innerJoin(taxFilingCaseIntake,
    eq(taxFilingCaseIntake.taxFilingCaseId, taxFilingCase.id))
    .leftJoin(taxFilingCaseGuidedIntake, eq(taxFilingCaseGuidedIntake.taxFilingCaseId, taxFilingCaseIntake.taxFilingCaseId))
    .where(eq(taxFilingCase.id, taxFilingCaseId));
  return projectPreparationIntake(row);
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
    return { ...actor, guided: policy.guided, jointReplacement: policy.jointReplacement, suspendedGuidedCaseIds: policy.suspendedGuidedCaseIds };
  }
  // This Auth guard captures the same Account policy under the user lock and
  // retains the native session, sign-in policy and factor locks until commit.
  const { assertCurrent } = await lockDashboardSessionAccess(transaction, binding);
  if (!assertCurrent) forbidden();
  return { transaction, actor: binding, assertCurrentDraftAccess: assertCurrent, guided: policy.guided, jointReplacement: policy.jointReplacement,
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
      .where(and(eq(taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId, context.filing.id), legacyHandoffPredicate(), mockIntakeReview(context.guided)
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
  confirmation: Readonly<{ id: string; taxFilingCaseId: string; revision: number; sentAt: string; mode?: 'ordinary' }>;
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
  const hasOrdinary = sql`(${snapshot} ? 'ordinaryAuthority')`;
  const authority = sql`(${snapshot}->'ordinaryAuthority')`;
  const ordinary = sql<boolean>`${hasOrdinary} AND ${versions.taxSlayerMappingVersionId} IS NULL
    AND ${snapshot}->>'checklistVersion' = 'guided-office-v3'
    AND CASE WHEN jsonb_typeof(${authority}) = 'object'
      THEN (${authority} - ARRAY['sha256','clientAccessRevision','staffHandoff']::text[]) = '{}'::jsonb
        AND (NOT (${authority} ? 'staffHandoff') OR ${authority}->'staffHandoff' = 'true'::jsonb) ELSE false END
    AND ${authority}->>'sha256' ~ '^[a-f0-9]{64}$'
    AND jsonb_typeof(${authority}->'clientAccessRevision') = 'number'
    AND ${authority}->>'clientAccessRevision' ~ '^[1-9][0-9]{0,9}$'
    AND ${versions.versionSnapshot}->'ruleSetVersion'->>'reviewStatus' = 'approved'`;
  // Read only the file count and bound receipt fields, never the saved answers
  // or file IDs. A malformed latest snapshot cannot fall back to an older one.
  return transaction.select({ id: handoff.id, taxFilingCaseId: handoff.taxFilingCaseId, revision: handoff.revision,
    createdAt: handoff.createdAt, mode: sql<'ordinary' | null>`CASE WHEN ${ordinary} THEN 'ordinary' END`,
    receivedFileCount: sql<number | null>`CASE WHEN jsonb_typeof(${snapshot}->'files') = 'array'
      AND ${snapshot}->>'taxFilingCaseId' = ${handoff.taxFilingCaseId}::text
      AND ${snapshot}->'taxYear' = to_jsonb(${taxYear}::int)
      AND ${snapshot}->'revision' = to_jsonb(${handoff.revision})
      AND ${snapshot}->>'reviewToken' = ${handoff.reviewToken}
      AND ${snapshot}->'versionSelection'->>'id' = ${versions.ruleSelectionId}::text
      AND (NOT ${hasOrdinary} OR (${ordinary}))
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
  const { id, taxFilingCaseId, revision, createdAt, receivedFileCount, mode } = row;
  if (receivedFileCount === null || !Number.isSafeInteger(receivedFileCount) || receivedFileCount < 0
    || receivedFileCount > guidedIntakeMaximumReceipts) fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  return { viewerUserId: userId, confirmation: { id, taxFilingCaseId, revision, sentAt: instant(createdAt),
    ...(mode === 'ordinary' ? { mode } : {}) }, receivedFileCount };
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
  work: (context: { transaction: TaxFilingCaseTransaction; intake: IntakeRecord; userId: string }) => Promise<Result>,
  completion?: () => SQL<boolean>): Promise<Result> {
  const id = identifier(taxFilingCaseId);
  return run(headers, false, policy, async actor => {
    const context = await lockOwnDraft(actor, id, false), mock = mockIntakeReview(actor.guided);
    await mock?.assertCase({ taxFilingCaseId: id, userId: actor.actor.userId, transaction: actor.transaction });
    const intake = await readIntake(context, false);
    const result = await work({ transaction: actor.transaction, intake, userId: actor.actor.userId });
    await mock?.assertCase({ taxFilingCaseId: id, userId: actor.actor.userId, transaction: actor.transaction });
    await assertOwnDraft(context);
    return result;
  }, completion ? async actor => {
    if (!actor.assertCurrentDraftAccess) forbidden();
    const domain = completion();
    if (!domain || typeof domain !== 'object') forbidden();
    await actor.assertCurrentDraftAccess(sql<boolean>`(${ownIntakeDraftAccess(actor.actor.userId, id, actor.guided)}) AND (${domain})`);
  } : undefined);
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
type ReceiptContext = Pick<IntakeContext, 'transaction' | 'actor' | 'guided'>;
async function receipt(context: ReceiptContext, requestId: string, operation: CommandRow['operation'], payloadHash: string, intake: IntakeRecord,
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
      const localRehearsal = policy.localRehearsal;
      const rehearsalAccess = localRehearsal && mockIntakeReview(localRehearsal.guided)?.accessPredicate?.({
        taxFilingCaseId: localRehearsal.taxFilingCaseId, userId: actor.actor.userId,
      });
      const rehearsal = rehearsalAccess && (await actor.transaction.execute<{ allowed: boolean }>(
        sql`SELECT (${rehearsalAccess}) AS allowed`)).rows[0]?.allowed === true ? localRehearsal : undefined;
      const creationActor = rehearsal ? { ...actor, guided: rehearsal.guided } : actor;
      const configured = mockIntakeReview(creationActor.guided)?.initialVersions;
      const initialRule = configured ? await readSelectedIntakeRule(actor.transaction, configured.ruleSetVersionId) : undefined;
      const initialVersion = initialRule?.questionnaireVersion ?? currentGuidedQuestionnaireVersion;
      if (![1, 2, 3].includes(initialVersion)
        || rehearsal && initialRule?.questionnaireVersion !== currentGuidedQuestionnaireVersion) changed();
      const [filing] = await actor.transaction.insert(taxFilingCase).values({ taxYear, serviceCode: 'individual_return',
        createdByUserId: actor.actor.userId, creationRequestId: randomUUID(),
        ...(rehearsal ? { id: rehearsal.taxFilingCaseId } : {}),
      }).returning();
      const [membership] = await actor.transaction.insert(taxFilingCaseClientAccess).values({
        taxFilingCaseId: filing.id, userId: actor.actor.userId, grantedByUserId: actor.actor.userId,
      }).returning({ revision: taxFilingCaseClientAccess.revision });
      const [createdIntake] = await actor.transaction.insert(taxFilingCaseIntake).values({ taxFilingCaseId: filing.id }).returning();
      if (isQuestionsOnlyGuidedIntakeAdapter(creationActor.guided)) await saveGuidedIntake(actor.transaction, { ...record(filing, createdIntake),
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
      context = { ...creationActor, filing };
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

/** A new changed or reactivated decision must have an acknowledged, current
 * file for that exact person and form. Do not re-read storage on unrelated
 * saves, overwrite the previous choice on upload, or use file safety as
 * evidence that the client made a choice. */
async function assertChangedStaffReadPrinted1099Choices(context: IntakeContext, before: IntakeRecord, next: IntakeAnswers) {
  const previous = new Map(getStaffReadPrinted1099Choices(before.answers).map(choice => [canonicalGuidedJson(choice.source), choice]));
  const changedChoices = getStaffReadPrinted1099Choices(next).filter(choice => {
    const prior = previous.get(canonicalGuidedJson(choice.source));
    return !prior || prior.versionId !== choice.versionId || !prior.active && choice.active;
  });
  if (!changedChoices.length) return;
  if (changedChoices.some(choice => !choice.active)) changed();
  const mock = mockIntakeReview(context.guided);
  if (!mock?.readDocuments || !mock.assertStaffReadPrintedDetailsSubject) changed();
  const intake = { ...before, answers: next };
  const scopeChecked = checkedMockScope(context, intake.taxFilingCaseId);
  const snapshot = await mock.readDocuments({ intake, userId: context.actor.userId, transaction: context.transaction,
    ...(scopeChecked ? { scopeChecked } : {}) });
  if (!isIntakeDocumentSnapshot(snapshot, { intake, viewerUserId: context.actor.userId }) || !snapshot.safety) changed();
  for (const choice of changedChoices) {
    const file = snapshot.items.find(item => matchesStaffReadPrinted1099File(choice, item));
    if (!file || file.uploadedBy !== snapshot.actor || file.owner !== snapshot.actor && !snapshot.onBehalfAllowed
      || !snapshot.safety.some(evidence => evidence.versionId === choice.versionId && evidence.current === true
        && evidence.documentId === file.receipt.documentId && evidence.sha256 === file.receipt.sha256
        && evidence.sizeBytes === file.receipt.sizeBytes)) changed();
    await mock.assertStaffReadPrintedDetailsSubject({ intake, userId: context.actor.userId, transaction: context.transaction,
      document: file, ...(scopeChecked ? { scopeChecked } : {}) });
  }
  // Storage and ledger reads can wait. Re-admit the current case and native
  // session on this same transaction before saving the new answer.
  await assertOwnDraft(context);
}

function activeHouseholdPeople(answers: IntakeAnswers): readonly GuidedDependent[] {
  return dependentChoice(answers) === 'yes'
    ? (answers.guided?.dependents ?? []).slice(0, answers.dependentCount ?? 0).filter(person => person.name.trim()) : [];
}

function sameHouseholdTopic(before: GuidedDependent, after: GuidedDependent, topic: HouseholdConfirmationTopic,
  sameResidenceState: boolean): boolean {
  if (before.name.trim() !== after.name.trim() || before.relationship !== after.relationship
    || before.birthDate !== after.birthDate || before[topic] !== after[topic]) return false;
  if (topic === 'jointReturn') return true;
  if (!sameResidenceState || before.monthsAtHome !== after.monthsAtHome) return false;
  return topic === 'custodyOrRelease' || (['selfSupport', 'filerSupport', 'fullTimeStudent', 'disabled'] as const)
    .every(key => before[key] === after[key]);
}

function applyHouseholdConfirmation(context: IntakeContext, before: IntakeRecord, next: IntakeAnswers,
  intent?: HouseholdConfirmationInput): IntakeAnswers['guided'] {
  const guided = next.guided;
  const previous = before.answers.guided?.householdConfirmation;
  if (!guided || (!previous && !intent)) return guided;

  if (intent) {
    const scope = namedHouseholdPeople(next);
    const ids = new Set(scope.map(person => person.id));
    if (before.answers.residenceState !== next.residenceState
      || ids.size !== intent.scopePersonIds.length || intent.scopePersonIds.some(id => !ids.has(id))
      || canonicalGuidedJson(scope) !== canonicalGuidedJson(namedHouseholdPeople(before.answers))) changed();
  }
  const current = new Set(activeHouseholdPeople(next).map(person => person.id));
  const earlier = new Map(activeHouseholdPeople(before.answers).map(person => [person.id, person]));
  const retained = new Map(previous?.people.map(person => [person.personId, person]));
  const explicit = new Map(intent?.answers.map(person => [person.personId, person]));
  const evidence = { scopeRevision: before.revision + 1, actorUserId: context.actor.userId, confirmedAtUtc: new Date().toISOString() };
  const people: GuidedHouseholdConfirmation['people'][number][] = [];
  const dependents = guided.dependents?.map(person => {
    const oldPerson = earlier.get(person.id);
    const saved = retained.get(person.id);
    const requested = explicit.get(person.id);
    const result = { ...person };
    const stamps: Partial<Record<HouseholdConfirmationTopic, GuidedHouseholdConfirmationAnswer>> = {};
    for (const topic of householdConfirmationTopics) {
      const answer = requested?.[topic];
      const stamp = saved?.[topic];
      if (answer !== undefined) {
        result[topic] = answer;
        stamps[topic] = { answer, ...evidence };
      } else if (stamp && oldPerson && current.has(person.id)
        && sameHouseholdTopic(oldPerson, person, topic, before.answers.residenceState === next.residenceState)) {
        stamps[topic] = stamp;
      } else if (stamp && result[topic] === stamp.answer) {
        // A copied answer from an out-of-date confirmation cannot complete the new scope.
        delete result[topic];
      }
    }
    if (Object.keys(stamps).length > 0) people.push({ personId: person.id, ...stamps });
    return result;
  });
  const reported = { ...guided };
  delete reported.householdConfirmation;
  return { ...reported, ...(dependents ? { dependents } : {}),
    ...(previous || people.length > 0 ? { householdConfirmation: { taxYear, questionVersion: 1, people } } : {}) };
}

export async function saveOwnIntake(headers: Headers, value: unknown,
  policy: IntakePolicy = {}): Promise<IntakeResult> {
  if (policy.intakeVersions !== undefined && !isLocalIntakeVersionsAdapter(policy.intakeVersions)) forbidden();
  const hasConfirmation = value !== null && typeof value === 'object' && Object.hasOwn(value, 'householdConfirmation');
  const input = fields(value, ['taxFilingCaseId', 'expectedRevision', 'requestId', 'answers', ...(hasConfirmation ? ['householdConfirmation'] : [])]);
  const taxFilingCaseId = identifier(input.taxFilingCaseId), requestId = identifier(input.requestId);
  if (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision)
    || input.expectedRevision < 0 || input.expectedRevision > maximumRevision) invalid();
  const expectedRevision = input.expectedRevision, nextAnswers = answers(input.answers, policy.guided,
    policy.suspendedGuidedCaseIds?.includes(taxFilingCaseId));
  const confirmation = input.householdConfirmation;
  if (hasConfirmation && !isHouseholdConfirmationInput(confirmation)) invalid();
  const intent = hasConfirmation ? confirmation as HouseholdConfirmationInput : undefined;
  if (intent && !nextAnswers.guided) invalid();
  const payload = ['save', taxFilingCaseId, expectedRevision,
    nextAnswers.filingStatus, nextAnswers.residenceState, nextAnswers.dependentCount,
    ...(nextAnswers.guided ? [canonicalGuidedJson(nextAnswers.guided)] : []),
    ...(intent ? ['household-confirmation', canonicalGuidedJson(intent)] : [])];
  const legacyPayloadHash = digest(payload);
  const questionsOnly = isQuestionsOnlyGuidedIntakeAdapter(policy.guided);
  const initialMock = mockIntakeReview(policy.guided);
  const payloadHash = questionsOnly ? digest([...payload, 'questions-only']) : legacyPayloadHash;
  return run(headers, true, policy, async actor => {
    if (intent && (!actor.guided || !policy.householdConfirmationCaseIds?.includes(taxFilingCaseId))) forbidden();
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
    const guidedAnswers = applyHouseholdConfirmation(context, storedBefore,
      { ...baseAnswers, guided: providedGuided ?? storedBefore.answers.guided }, intent);
    await assertChangedStaffReadPrinted1099Choices(context, storedBefore,
      { ...baseAnswers, ...(guidedAnswers ? { guided: guidedAnswers } : {}) });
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

export function assertCurrentUploadSource(intake: IntakeRecord, document: Pick<GuidedDocumentReceipt, 'kind' | 'source'>): void {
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

async function commitUploadReceipt(context: ReceiptContext, intake: IntakeRecord, documentReceipt: GuidedDocumentReceipt,
  requestId: string, payloadHash: string) {
  const retained = intake.documentReceipts ?? [];
  const existing = retained.find(document => document.versionId === documentReceipt.versionId);
  if (existing && canonicalGuidedJson(existing) !== canonicalGuidedJson(documentReceipt)) changed();
  const next: IntakeRecord = { ...intake, documentReceipts: existing ? retained : [...retained, documentReceipt] };
  if (!isGuidedDocumentReceipts(next.documentReceipts)
    || Buffer.byteLength(canonicalGuidedJson(next), 'utf8') > guidedIntakeMaximumBytes - 2_048) {
    fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  }
  await saveGuidedIntake(context.transaction, next);
  // Keep the actual actor and session even when the represented person is the other adult.
  await context.transaction.insert(auditEvent).values({ actorKind: 'user', actorUserId: context.actor.userId,
    actorSessionId: context.actor.sessionId, subjectUserId: context.actor.userId, taxFilingCaseId: intake.taxFilingCaseId,
    resourceId: documentReceipt.versionId, action: 'intake.saved', requestId,
    previousRevision: intake.revision, revision: intake.revision });
  await receipt(context, requestId, 'save', payloadHash, next);
}

/** Spouse-only admission retains the lock through the write. A retry can return
 * its own receipt but never the primary's saved command snapshot or answers. */
export async function recordDevelopmentSpouseUpload(headers: Headers, guided: GuidedIntakeAdapter,
  caseId: string, invitationId: string, requestId: string,
  receive: (context: { transaction: TaxFilingCaseTransaction; intake: IntakeRecord; viewer: ActorContext['actor'];
    personBindingHash: string }) => Promise<GuidedDocumentReceipt>): Promise<IntakeUploadReceiptResult> {
  const mock = mockIntakeReview(guided), target = mock?.developmentDraft;
  if (!target || target.taxFilingCaseId !== caseId || !mock?.documentSafetyPredicate) forbidden();
  const { withDevelopmentSpouseDocuments } = await import('./intake-spouse-invitations');
  return withDevelopmentSpouseDocuments(headers, target, identifier(invitationId), true, async context => {
    const { transaction, intake, viewer } = context;
    const documentReceipt = await receive(context);
    if (!isGuidedDocumentReceipts([documentReceipt]) || documentReceipt.owner !== 'spouse'
      || documentReceipt.uploadedBy !== 'spouse' || !documentReceipt.source?.personId
      || documentReceipt.source.personId !== intake.answers.guided?.joint?.spouseId) forbidden();
    assertCurrentUploadSource(intake, documentReceipt);
    const payloadHash = digest(['record-upload', caseId, requestId, canonicalGuidedJson(documentReceipt)]);
    const [previous] = await transaction.select({ hash: taxFilingCaseIntakeCommand.payloadHash,
      operation: taxFilingCaseIntakeCommand.operation, caseId: taxFilingCaseIntakeCommand.taxFilingCaseId })
      .from(taxFilingCaseIntakeCommand).where(and(eq(taxFilingCaseIntakeCommand.actorUserId, viewer.userId),
        eq(taxFilingCaseIntakeCommand.requestId, identifier(requestId))));
    if (previous) {
      if (previous.caseId !== caseId || previous.operation !== 'save' || previous.hash !== payloadHash
        || !intake.documentReceipts?.some(file => canonicalGuidedJson(file) === canonicalGuidedJson(documentReceipt))) changed();
    } else {
      await commitUploadReceipt({ transaction, actor: viewer, guided }, intake, documentReceipt, requestId, payloadHash);
    }
    return { viewerUserId: viewer.userId, taxFilingCaseId: caseId, documentReceipt };
  });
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
      await commitUploadReceipt(context, intake, documentReceipt, requestId, payloadHash);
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

function reviewInput(value: unknown, names: readonly string[]) {
  const hasSelection = value !== null && typeof value === 'object' && Object.hasOwn(value, 'selectedVersionIds');
  const input = fields(value, hasSelection ? [...names, 'selectedVersionIds'] : names);
  if (!hasSelection) return { input, selectedVersionIds: undefined };
  const ids = input.selectedVersionIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > guidedIntakeMaximumReceipts) invalid();
  const selectedVersionIds = ids.map(identifier);
  if (new Set(selectedVersionIds).size !== ids.length) invalid();
  return { input, selectedVersionIds };
}

function sameSubmittedSelection(snapshot: unknown, selectedVersionIds?: readonly string[]) {
  if (!snapshot || typeof snapshot !== 'object') return false;
  if (!Object.hasOwn(snapshot, 'draftFilesHash')) return selectedVersionIds === undefined;
  return Boolean(selectedVersionIds && 'files' in snapshot && isGuidedDocumentReceipts(snapshot.files)
    && snapshot.files.length === selectedVersionIds.length
    && snapshot.files.every((file, index) => file.versionId === selectedVersionIds[index]));
}

async function finishSelectedReview(actor: IntakeActor, caseId: string, proof: SQL<boolean>) {
  const permitted = sql<boolean>`(${ownIntakeDraftAccess(actor.actor.userId, caseId, actor.guided)}) AND (${proof})`;
  if (actor.assertCurrentDraftAccess) {
    await actor.assertCurrentDraftAccess(permitted);
  } else {
    await actor.assertSessionAccess();
    const [allowed] = await actor.transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
      .where(and(eq(taxFilingCase.id, caseId), permitted));
    if (!allowed) changed();
  }
}

function legacyHandoffPredicate() {
  return sql`NOT (${taxFilingCaseGuidedIntakeHandoff.snapshot} ? 'ordinaryAuthority')`;
}

function ordinaryReplayAccess(userId: string, caseId: string, revision: number): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${taxFilingCaseClientAccess} JOIN ${user}
    ON ${user.id} = ${taxFilingCaseClientAccess.userId}
    WHERE ${taxFilingCaseClientAccess.taxFilingCaseId} = ${caseId} AND ${user.id} = ${userId}
      AND ${user.emailVerified} = true AND ${taxFilingCaseClientAccess.revokedAt} IS NULL
      AND ${taxFilingCaseClientAccess.revision} = ${revision})`;
}

/** Verify an immutable receipt against its own frozen rule, even after its
 * document was superseded. This check alone gives no access to the receipt. */
export async function verifyRetainedOrdinaryHandoff(transaction: IntakeActor['transaction'], row: HandoffRow) {
  const snapshot = row.snapshot as GuidedReviewSnapshot & { ordinaryAuthority: unknown };
  const authority = readOrdinaryIntakeAuthority(snapshot);
  const [versions] = await transaction.select().from(taxFilingCaseIntakeSubmissionVersions)
    .where(and(eq(taxFilingCaseIntakeSubmissionVersions.handoffId, row.id),
      eq(taxFilingCaseIntakeSubmissionVersions.taxFilingCaseId, row.taxFilingCaseId)));
  if (!versions || !snapshot.versionSelection || versions.ruleSelectionId !== snapshot.versionSelection.id
    || versions.ruleSetVersionId !== snapshot.versionSelection.ruleSetVersionId
    || versions.taxSlayerMappingVersionId !== null || snapshot.versionSelection.taxSlayerMappingVersionId !== null
    || snapshot.reviewToken !== row.reviewToken || snapshot.revision !== row.revision
    || snapshot.taxFilingCaseId !== row.taxFilingCaseId || !isGuidedDocumentReceipts(snapshot.files)) changed();
  const { ordinaryAuthority, reviewToken, ...review } = snapshot;
  const ruleVersion = versions.versionSnapshot as { ruleSetVersion?: unknown; taxSlayerMappingVersion?: unknown } | null;
  if (!ruleVersion?.ruleSetVersion || ruleVersion.taxSlayerMappingVersion !== null
    || createHash('sha256').update(canonicalGuidedJson({ review, ordinaryAuthority, rules: ruleVersion.ruleSetVersion,
      mapping: null })).digest('hex') !== reviewToken) changed();
  return authority;
}

async function retainedOrdinaryHandoff(context: Pick<IntakeActor, 'transaction' | 'actor'>, row: HandoffRow) {
  const authority = await verifyRetainedOrdinaryHandoff(context.transaction, row);
  return { confirmation: projectOrdinaryIntakeHandoffConfirmation(row),
    proof: ordinaryReplayAccess(context.actor.userId, row.taxFilingCaseId, authority.clientAccessRevision) };
}

type GuidedReviewSnapshot = Omit<IntakeReview, 'viewerUserId' | 'confirmation'>;

function checkHouseholdReview(review: GuidedReviewSnapshot, userId: string, enabled: boolean): GuidedReviewSnapshot {
  const { guided } = review.answers;
  const confirmation = guided?.householdConfirmation;
  // Hidden rows can stay in a draft, but never in a new receipt. Switching
  // off the practice setting cannot revive a discarded confirmation.
  if (dependentChoice(review.answers) !== 'yes' && !guided?.dependents?.length && !confirmation?.people.length) return review;
  const people = namedHouseholdPeople(review.answers);
  const allVisible = people.length > 0 && people.length === guided?.dependents?.length;
  if (allVisible && !enabled && !confirmation) return review;
  const saved = new Map(confirmation?.people.map(person => [person.personId, person]));
  if (allVisible && people.length === saved.size && confirmation?.taxYear === review.taxYear && people.every(person =>
    householdConfirmationTopics.every(topic => {
      const stamp = saved.get(person.id)?.[topic];
      return stamp && stamp.actorUserId === userId && stamp.scopeRevision <= review.revision && stamp.answer === person[topic];
    }))) return review;
  return { ...review, reviewToken: digest(['household-confirmation-required', review.reviewToken]),
    questions: review.questions.some(question => question.id === 'missing-answers') ? review.questions
      : [...review.questions, { id: 'missing-answers', code: 'missing-answers' }],
    gates: review.gates.map(gate => gate.id === 'documents' ? { ...gate, status: 'blocked' } : gate) };
}

async function currentGuidedReview(context: IntakeContext, intake: IntakeRecord, selectedRule?: SelectionRow | null,
  selectedVersionIds?: readonly string[], householdConfirmationRequired = false) {
  const mock = mockIntakeReview(context.guided);
  if (mock) {
    const selected = selectedRule === undefined
      ? await readLatestIntakeRuleSelection(context.transaction, intake.taxFilingCaseId) : selectedRule;
    if (!selected) changed();
    const selection = projectIntakeRuleSelection(selected);
    assertSelectedIntakeAnswers(selection, intake);
    const resolved = await resolveMockGuidedReview(mock, intake, context.actor.userId, selection, context.transaction,
      checkedMockScope(context, intake.taxFilingCaseId), selectedVersionIds);
    return { ...resolved, selection,
      review: checkHouseholdReview(resolved.review, context.actor.userId, householdConfirmationRequired) };
  }
  if (!context.guided || isQuestionsOnlyGuidedIntakeAdapter(context.guided) || selectedVersionIds) forbidden();
  const review = await resolveGuidedReview(context.guided, intake, context.actor.userId);
  return { review: checkHouseholdReview(review, context.actor.userId, householdConfirmationRequired), selection: null, proof: undefined };
}

async function saveReviewedSelection({ transaction, actor }: IntakeActor, intake: IntakeRecord,
  rule: Parameters<typeof adoptApprovedIntakeRuleSelection>[1]['rule'], previous: SelectionRow | undefined) {
  const requestId = randomUUID();
  const selection = await adoptApprovedIntakeRuleSelection(transaction, { intake, rule, previous, requestId,
    actorUserId: actor.userId, actorSessionId: actor.sessionId });
  await transaction.insert(auditEvent).values({ actorKind: 'user', actorUserId: actor.userId,
    actorSessionId: actor.sessionId, subjectUserId: actor.userId, taxFilingCaseId: intake.taxFilingCaseId, requestId,
    resourceId: selection.id, action: 'intake.saved', previousRevision: intake.revision, revision: intake.revision });
  return selection;
}

export async function reviewOwnGuidedIntake(headers: Headers, value: unknown,
  policy: IntakePolicy = {}): Promise<IntakeReview> {
  const { guided, ordinaryReview } = policy;
  const mock = mockIntakeReview(guided);
  if (!guided || isQuestionsOnlyGuidedIntakeAdapter(guided) && !mock) forbidden();
  if (ordinaryReview && !isOrdinaryIntakeReviewAdapter(ordinaryReview)) forbidden();
  const { input, selectedVersionIds } = reviewInput(value, ['taxFilingCaseId']);
  const taxFilingCaseId = identifier(input.taxFilingCaseId);
  let retainedMockRead = false;
  let selectedProof: SQL<boolean> | undefined;
  const mayAdoptSelection = ordinaryReview !== undefined;
  return run(headers, mayAdoptSelection, policy, async actor => {
    const context = await lockOwnDraft(actor, taxFilingCaseId, mayAdoptSelection);
    if (ordinaryReview) {
      const intake = await readIntake(context, true);
      const { review, proof, ordinaryAuthority } = await ordinaryReview.resolve({ transaction: context.transaction,
        intake, userId: context.actor.userId, guided, selectedVersionIds, scopeChecked: checkedMockScope(context, taxFilingCaseId),
        async adoptSelection({ rule, previous, proof }) {
          await finishSelectedReview(actor, taxFilingCaseId, proof);
          return saveReviewedSelection(actor, intake, rule, previous);
        } });
      selectedProof = proof;
      const [previous] = await actor.transaction.select().from(taxFilingCaseGuidedIntakeHandoff)
        .where(and(eq(taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId, taxFilingCaseId),
          eq(taxFilingCaseGuidedIntakeHandoff.actorUserId, context.actor.userId),
          sql`${taxFilingCaseGuidedIntakeHandoff.snapshot} -> 'ordinaryAuthority' ->> 'clientAccessRevision' = ${String(ordinaryAuthority.clientAccessRevision)}`))
        .orderBy(desc(taxFilingCaseGuidedIntakeHandoff.createdAt), desc(taxFilingCaseGuidedIntakeHandoff.id)).limit(1);
      const retained = previous && await retainedOrdinaryHandoff(context, previous);
      return { ...review, viewerUserId: context.actor.userId, confirmation: retained?.confirmation ?? null };
    }
    const joinedHistory = mock && !policy.recheckResourceAccess;
    const locked = joinedHistory ? await readIntakeState(context, false, true, 'review')
      : { intake: await readIntake(context, false), selection: undefined, previous: undefined };
    const { intake } = locked;
    const { review, proof } = await currentGuidedReview(context, intake, locked.selection, selectedVersionIds,
      policy.householdConfirmationCaseIds?.includes(taxFilingCaseId));
    selectedProof = proof;
    const previous = joinedHistory ? locked.previous : (await actor.transaction.select().from(taxFilingCaseGuidedIntakeHandoff)
      .where(and(eq(taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId, taxFilingCaseId), legacyHandoffPredicate(), mock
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
    if (selectedProof) await finishSelectedReview(actor, taxFilingCaseId, selectedProof);
    else if (retainedMockRead && actor.assertCurrentDraftAccess) {
      await actor.assertCurrentDraftAccess(ownIntakeDraftAccess(actor.actor.userId, taxFilingCaseId, actor.guided));
    } else await actor.assertSessionAccess();
  });
}

function parseGuidedSend(value: unknown) {
  const { input, selectedVersionIds } = reviewInput(value, ['taxFilingCaseId', 'expectedRevision', 'reviewToken', 'requestId', 'confirmed']);
  const taxFilingCaseId = identifier(input.taxFilingCaseId), requestId = identifier(input.requestId);
  if (input.confirmed !== true || !Number.isSafeInteger(input.expectedRevision)
    || Number(input.expectedRevision) < 1 || Number(input.expectedRevision) > maximumRevision
    || typeof input.reviewToken !== 'string' || !/^[0-9a-f]{64}$/.test(input.reviewToken)) invalid();
  return { taxFilingCaseId, requestId, expectedRevision: Number(input.expectedRevision), reviewToken: input.reviewToken, selectedVersionIds };
}

function assertSendReplay(previous: HandoffRow, input: ReturnType<typeof parseGuidedSend>, ordinary: boolean) {
  if (previous.taxFilingCaseId !== input.taxFilingCaseId || previous.revision !== input.expectedRevision
    || previous.reviewToken !== input.reviewToken || ordinary !== hasOrdinaryIntakeAuthority(previous.snapshot)
    || !sameSubmittedSelection(previous.snapshot, input.selectedVersionIds)) fail('REQUEST_KEY_REUSED', 'CONFLICT');
}

async function readOrdinarySendReplay(actor: IntakeActor, input: ReturnType<typeof parseGuidedSend>) {
  const { taxFilingCaseId, requestId } = input;
  const userId = actor.actor.userId;
  await lockSubmissionOwner(actor.transaction, userId, taxFilingCaseId);
  const [previous] = await actor.transaction.select().from(taxFilingCaseGuidedIntakeHandoff)
    .where(and(eq(taxFilingCaseGuidedIntakeHandoff.actorUserId, userId), eq(taxFilingCaseGuidedIntakeHandoff.requestId, requestId)));
  if (!previous) forbidden();
  assertSendReplay(previous, input, true);
  return retainedOrdinaryHandoff(actor, previous);
}

/** Replay an already saved ordinary command without re-admitting the closed draft. */
export async function replayOwnOrdinaryIntakeSend(headers: Headers, value: unknown): Promise<IntakeReviewSendResult> {
  const input = parseGuidedSend(value);
  let completion: SQL<boolean> | undefined;
  return run(headers, false, {}, async actor => {
    const { confirmation, proof } = await readOrdinarySendReplay(actor, input);
    completion = proof;
    return { viewerUserId: actor.actor.userId, confirmation };
  }, async actor => {
    if (!completion || !actor.assertCurrentDraftAccess) forbidden();
    await actor.assertCurrentDraftAccess(completion);
  });
}

export async function sendOwnGuidedIntake(headers: Headers, value: unknown,
  policy: IntakePolicy = {}): Promise<IntakeReviewSendResult> {
  const { guided, ordinaryReview, publishStaffHandoff } = policy;
  const mock = mockIntakeReview(guided);
  if (!guided || isQuestionsOnlyGuidedIntakeAdapter(guided) && !mock) forbidden();
  if (ordinaryReview && !isOrdinaryIntakeReviewAdapter(ordinaryReview) || publishStaffHandoff && !ordinaryReview) forbidden();
  const input = parseGuidedSend(value);
  const { taxFilingCaseId, requestId, expectedRevision, reviewToken, selectedVersionIds } = input;
  let selectedProof: SQL<boolean> | undefined, handoffCompletion: SQL<boolean> | undefined;
  return run(headers, true, policy, async actor => {
    const [filing] = publishStaffHandoff ? await actor.transaction.select({ id: taxFilingCase.id,
      updatedAt: taxFilingCase.updatedAt, workflowState: taxFilingCase.workflowState }).from(taxFilingCase)
      .where(eq(taxFilingCase.id, taxFilingCaseId)).for('update') : [];
    if (filing && filing.workflowState !== 'DRAFT') {
      const { confirmation, proof } = await readOrdinarySendReplay(actor, input);
      handoffCompletion = proof;
      return { viewerUserId: actor.actor.userId, confirmation };
    }
    const context = publishStaffHandoff ? await checkLockedDraft(actor, filing) : await lockOwnDraft(actor, taxFilingCaseId, true);
    await mock?.assertCase({ taxFilingCaseId, userId: actor.actor.userId, transaction: actor.transaction });
    const [previous] = await actor.transaction.select().from(taxFilingCaseGuidedIntakeHandoff)
      .where(and(eq(taxFilingCaseGuidedIntakeHandoff.actorUserId, actor.actor.userId),
        eq(taxFilingCaseGuidedIntakeHandoff.requestId, requestId)));
    if (previous) {
      assertSendReplay(previous, input, Boolean(ordinaryReview));
      if (ordinaryReview) {
        const retained = await retainedOrdinaryHandoff(context, previous);
        selectedProof = retained.proof;
        return { viewerUserId: actor.actor.userId, confirmation: retained.confirmation };
      }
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
    const householdConfirmationRequired = policy.householdConfirmationCaseIds?.includes(taxFilingCaseId);
    const ordinary = ordinaryReview && await ordinaryReview.resolve({ transaction: context.transaction, intake,
      userId: context.actor.userId, guided, selectedVersionIds, scopeChecked: checkedMockScope(context, taxFilingCaseId) });
    if (ordinary && Boolean(ordinary.ordinaryAuthority.staffHandoff) !== Boolean(publishStaffHandoff)) changed();
    const { review, selection } = ordinary ?? await currentGuidedReview(context, intake, undefined, selectedVersionIds, householdConfirmationRequired);
    if (review.reviewToken !== reviewToken || review.gates.some(gate => gate.status !== 'ready')
      || review.requirements.some(item => item.status !== 'complete')
      || intake.answers.filingStatus === null || intake.answers.residenceState === null
      || intake.answers.dependentCount === null && intake.answers.guided?.hasDependents !== 'unsure'
      || !intake.answers.guided) changed();
    // Local manifests keep their existing independent read. The ordinary
    // command rechecks its transaction-bound evidence and file proof below.
    const { review: confirmed, selection: confirmedSelection, proof } = ordinary ?? await currentGuidedReview(context, intake,
      undefined, selectedVersionIds, householdConfirmationRequired);
    selectedProof = proof;
    if (confirmed.reviewToken !== reviewToken) changed();
    if (selection && (!confirmedSelection || selection.id !== confirmedSelection.id
      || canonicalGuidedJson(selection.snapshot) !== canonicalGuidedJson(confirmedSelection.snapshot))) changed();
    await assertOwnDraft(context);
    const [alreadySent] = await actor.transaction.select({ id: taxFilingCaseGuidedIntakeHandoff.id })
      .from(taxFilingCaseGuidedIntakeHandoff).where(and(
        eq(taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId, taxFilingCaseId),
        eq(taxFilingCaseGuidedIntakeHandoff.reviewToken, reviewToken)));
    if (alreadySent) changed();
    if (ordinary) await finishSelectedReview(actor, taxFilingCaseId, ordinary.proof);
    const [saved] = await actor.transaction.insert(taxFilingCaseGuidedIntakeHandoff).values({
      id: randomUUID(), actorUserId: actor.actor.userId, actorSessionId: actor.actor.sessionId, requestId, taxFilingCaseId,
      revision: intake.revision, reviewToken, snapshot: ordinary ? { ...confirmed, ordinaryAuthority: ordinary.ordinaryAuthority } : confirmed,
    }).returning();
    if (selection) await actor.transaction.insert(taxFilingCaseIntakeSubmissionVersions).values({
      handoffId: saved.id, taxFilingCaseId, ruleSelectionId: selection.id,
      ruleSetVersionId: selection.ruleSetVersionId, taxSlayerMappingVersionId: selection.taxSlayerMappingVersionId,
      versionSnapshot: selection.snapshot,
    });
    await mock?.assertCase({ taxFilingCaseId, userId: actor.actor.userId, transaction: actor.transaction });
    await assertOwnDraft(context);
    if (publishStaffHandoff && ordinary) {
      const handoff = await publishStaffHandoff(actor.transaction, { caseId: taxFilingCaseId, submissionId: saved.id,
        scopeSha256: ordinary.scopeSha256, authoritySha256: ordinary.ordinaryAuthority.sha256 });
      handoffCompletion = sql<boolean>`(${ordinary.releasedProof}) AND (${handoff})`;
    }
    return { viewerUserId: actor.actor.userId,
      confirmation: ordinary ? projectOrdinaryIntakeHandoffConfirmation(saved) : handoffConfirmation(saved) };
  }, async actor => {
    if (handoffCompletion) {
      if (!actor.assertCurrentDraftAccess) forbidden();
      await actor.assertCurrentDraftAccess(handoffCompletion);
    } else if (selectedProof) await finishSelectedReview(actor, taxFilingCaseId, selectedProof);
    else await actor.assertSessionAccess();
  });
}

// A submitted Case is never reopened as a draft. This sibling authority is
// limited to one durable request and one exact page; the ordinary answer,
// upload and Send entry points above retain their DRAFT-only predicates.
type PageRequest = typeof pageRequest.$inferSelect;
type PageResponse = typeof pageResponse.$inferSelect;
type RequestedPageContext = IntakeContext & {
  request: PageRequest; upload: PageResponse | null; sent: PageResponse | null;
  intake: IntakeRecord; original: HandoffRow; originalFiles: readonly GuidedDocumentReceipt[];
  predecessor: GuidedDocumentReceipt; replacement: GuidedDocumentReceipt | null;
  selection: SelectionRow;
  filing: typeof taxFilingCase.$inferSelect;
  versionProof: typeof import('./document-safety')['documentVersionPredicate'];
};

function replacementConfirmation(row: HandoffRow): IntakePageReplacementConfirmation {
  const confirmation = hasOrdinaryIntakeAuthority(row.snapshot) ? projectOrdinaryIntakeHandoffConfirmation(row) : handoffConfirmation(row);
  return { ...confirmation, caseStatus: 'PREP_IN_PROGRESS' };
}

function requestScope(guided: GuidedIntakeAdapter | undefined, request: PageRequest, sent: boolean): SQL<boolean> {
  const { taxFilingCaseId: caseId, id: requestId, clientUserId } = request;
  const mock = mockIntakeReview(guided)?.accessPredicate?.({ taxFilingCaseId: caseId, userId: clientUserId });
  // No missing mock/native/local capability can fall back to ordinary Intake.
  if (!mock) forbidden();
  const openCount = sql`(SELECT count(*) FROM ${pageRequest} AS request_row
    WHERE request_row.tax_filing_case_id = ${caseId} AND NOT EXISTS (
      SELECT 1 FROM ${pageResponse} AS response_row WHERE response_row.replacement_request_id = request_row.id
        AND response_row.kind = 'send'))`;
  return sql<boolean>`(${mock}) AND ${openCount} = ${sent ? 0 : 1} AND EXISTS (
    SELECT 1 FROM ${taxFilingCase}
    JOIN ${pageRequest} ON ${pageRequest.taxFilingCaseId} = ${taxFilingCase.id}
    JOIN ${preparationPickup} ON ${preparationPickup.id} = ${pageRequest.assignmentId}
      AND ${preparationPickup.caseId} = ${taxFilingCase.id}
    JOIN ${preparationCase} ON ${preparationCase.caseId} = ${taxFilingCase.id}
    JOIN ${workspaceMembership} ON ${workspaceMembership.userId} = ${preparationPickup.workerId}
    WHERE ${taxFilingCase.id} = ${caseId} AND ${taxFilingCase.createdByUserId} = ${clientUserId}
      AND ${taxFilingCase.taxYear} = ${taxYear} AND ${taxFilingCase.serviceCode} = 'individual_return'
      AND ${taxFilingCase.workflowState} = ${sent ? 'PREP_IN_PROGRESS' : 'CLIENT_ACTION_REQUIRED'}
      AND ${pageRequest.id} = ${requestId} AND ${pageRequest.clientUserId} = ${clientUserId}
      AND ${pageRequest.interruptedWorkflowState} = 'PREP_IN_PROGRESS'
      AND ${preparationPickup.workerId} = ${pageRequest.requestingUserId}
      AND ${preparationPickup.workerRevision} = ${pageRequest.membershipRevision}
      AND ${preparationPickup.state} = 'assigned' AND ${preparationPickup.endedAt} IS NULL
      AND ${workspaceMembership.state} = 'active' AND ${workspaceMembership.revision} = ${pageRequest.membershipRevision}
      AND ${preparationCase.readinessCurrent} = true AND ${preparationCase.consentCurrent} = true
      AND EXISTS (SELECT 1 FROM ${taxFilingCaseClientAccess}
        WHERE ${taxFilingCaseClientAccess.taxFilingCaseId} = ${taxFilingCase.id}
          AND ${taxFilingCaseClientAccess.userId} = ${clientUserId}
          AND ${taxFilingCaseClientAccess.revokedAt} IS NULL)
      AND ${sent ? sql`EXISTS` : sql`NOT EXISTS`} (SELECT 1 FROM ${pageResponse}
        WHERE ${pageResponse.replacementRequestId} = ${requestId} AND ${pageResponse.kind} = 'send')
  )`;
}

async function assertRequestedPage(actor: IntakeActor, request: PageRequest, sent: boolean, proof?: SQL<boolean>) {
  if (request.clientUserId !== actor.actor.userId) forbidden();
  let scope = requestScope(actor.guided, request, sent);
  const joint = actor.jointReplacement;
  if (joint) {
    if (request.taxFilingCaseId !== joint.scope.taxFilingCaseId || request.submissionId !== joint.scope.submissionId) forbidden();
    const authority = sent ? joint.authority('sent', request.id)
      : sql<boolean>`CASE WHEN EXISTS (SELECT 1 FROM ${pageResponse}
          WHERE ${pageResponse.replacementRequestId} = ${request.id} AND ${pageResponse.kind} = 'upload')
        THEN ${joint.authority('uploaded', request.id)} ELSE ${joint.authority('requested', request.id)} END`;
    scope = sql<boolean>`(${scope}) AND (${authority})`;
  }
  const domain = proof ? sql<boolean>`(${scope}) AND (${proof})` : scope;
  if (actor.assertCurrentDraftAccess) await actor.assertCurrentDraftAccess(domain);
  else {
    // Custom local fixture hooks retain their original full native checks.
    await actor.assertSessionAccess();
    const [allowed] = await actor.transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
      .where(and(eq(taxFilingCase.id, request.taxFilingCaseId), domain));
    if (!allowed) forbidden();
  }
}

function exactRequestedFile(request: PageRequest, file: GuidedDocumentReceipt) {
  return file.kind === 'w2' && file.owner === 'primary' && file.uploadedBy === 'primary'
    && file.source?.type === 'employer' && file.source.record === 'w2' && file.source.id === request.sourceId
    && file.source.personId === undefined && file.formNumber === request.formNumber && file.part === request.part
    && file.receipt.documentId === request.documentId;
}

async function requestedPageEvents(transaction: TaxFilingCaseTransaction, request: PageRequest, allowSent: boolean) {
  const events = await transaction.select().from(pageResponse)
    .where(and(eq(pageResponse.taxFilingCaseId, request.taxFilingCaseId), eq(pageResponse.replacementRequestId, request.id)));
  const upload = events.find(row => row.kind === 'upload') ?? null;
  const sent = events.find(row => row.kind === 'send') ?? null;
  if (events.length !== Number(!!upload) + Number(!!sent) || sent && (!upload || !allowSent)
    || events.some(row => row.actorUserId !== request.clientUserId)
    || sent && sent.replacementVersionId !== upload?.replacementVersionId) forbidden();
  return { upload, sent };
}

async function requestedPageSource(transaction: TaxFilingCaseTransaction, request: PageRequest, upload: PageResponse | null,
  joint?: JointReplacementRuntime) {
  const caseId = request.taxFilingCaseId;
  // The original submission and its pinned rule are immutable. After the one
  // replacement, removing only that exact receipt must reconstruct the full
  // original draft digest. All original answers and page ordering must match.
  const [originalRow] = await transaction.select({ handoff: taxFilingCaseGuidedIntakeHandoff,
    versions: taxFilingCaseIntakeSubmissionVersions }).from(taxFilingCaseGuidedIntakeHandoff)
    .innerJoin(taxFilingCaseIntakeSubmissionVersions,
      eq(taxFilingCaseIntakeSubmissionVersions.handoffId, taxFilingCaseGuidedIntakeHandoff.id))
    .where(and(eq(taxFilingCaseGuidedIntakeHandoff.id, request.submissionId),
      eq(taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId, caseId),
      eq(taxFilingCaseGuidedIntakeHandoff.actorUserId, request.clientUserId),
      eq(taxFilingCaseIntakeSubmissionVersions.taxFilingCaseId, caseId)));
  if (!originalRow) changed();
  const original = originalRow.handoff;
  if (hasOrdinaryIntakeAuthority(original.snapshot) !== Boolean(joint)) forbidden();
  const snapshot = original.snapshot as Omit<IntakeReview, 'viewerUserId' | 'confirmation'>;
  const raw = await readPreparationIntakeInTransaction(transaction, caseId);
  if (!questionsOnlyIntakeEligible(raw) || raw.answers.guided?.questionnaireVersion !== 3) changed();
  const intake = projectQuestionsOnlyIntake(raw);
  const selection = await readLatestIntakeRuleSelection(transaction, caseId);
  const retained = intake.documentReceipts ?? [];
  if (!snapshot || snapshot.taxFilingCaseId !== caseId || snapshot.reviewToken !== original.reviewToken
    || snapshot.revision !== original.revision || original.revision !== intake.revision
    || snapshot.taxYear !== taxYear || !isGuidedDocumentReceipts(snapshot.files)
    || typeof snapshot.draftFilesHash !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot.draftFilesHash)
    || canonicalGuidedJson(snapshot.answers) !== canonicalGuidedJson(intake.answers)
    || !selection || selection.ruleSetVersionId !== originalRow.versions.ruleSetVersionId
    || selection.taxSlayerMappingVersionId !== originalRow.versions.taxSlayerMappingVersionId) changed();
  if (selection.id === originalRow.versions.ruleSelectionId) {
    if (canonicalGuidedJson(selection.snapshot) !== canonicalGuidedJson(originalRow.versions.versionSnapshot)) changed();
  } else {
    // Only the checked correction can append a selection. The answer revision
    // and the approved rule stay pinned to the original submission.
    if (!joint || !upload || selection.previousSelectionId !== originalRow.versions.ruleSelectionId
      || selection.actorUserId !== request.clientUserId || selection.answerRevision !== original.revision) changed();
    const frozen = projectApprovedIntakeRuleSelection(selection).snapshot.intake;
    if (canonicalGuidedJson(frozen.documentReceipts) !== canonicalGuidedJson(retained)
      || canonicalGuidedJson(frozen.answers) !== canonicalGuidedJson(intake.answers)) changed();
  }
  const replacement = upload ? retained.find(file => file.versionId === upload.replacementVersionId) ?? null : null;
  if (upload && (!replacement || !exactRequestedFile(request, replacement)
    || replacement.versionId === request.predecessorVersionId)) changed();
  const before = replacement ? retained.filter(file => file.versionId !== replacement.versionId) : retained;
  if (!submissionFilesMatchDraft(before, snapshot.files, snapshot.draftFilesHash)) changed();
  const predecessor = snapshot.files.find(file => file.versionId === request.predecessorVersionId);
  if (!predecessor || !exactRequestedFile(request, predecessor) || predecessor.versionId === replacement?.versionId) changed();
  assertCurrentUploadSource(intake, predecessor);
  // Load the owning current-version guard only for the explicitly enabled
  // request path. Prefix-only Intake never imports the processing runtime.
  const { documentVersionPredicate: versionProof } = await import('./document-safety');
  return { intake, original, originalFiles: snapshot.files, predecessor, replacement, selection, versionProof };
}

async function lockRequestedPage(actor: IntakeActor, caseId: string, requestId: string, write: boolean,
  allowSent = false): Promise<RequestedPageContext> {
  const mock = mockIntakeReview(actor.guided);
  if (!mock?.documentSafetyPredicate || !mock.readDocuments || !mock.accessPredicate
    || actor.suspendedGuidedCaseIds?.includes(caseId)) forbidden();
  const [filing] = await actor.transaction.select().from(taxFilingCase).where(eq(taxFilingCase.id, caseId))
    .for(write ? 'update' : 'share');
  if (!filing || filing.createdByUserId !== actor.actor.userId) {
    await actor.assertSessionAccess(); forbidden();
  }
  const [request] = await actor.transaction.select().from(pageRequest).where(and(eq(pageRequest.id, requestId),
    eq(pageRequest.taxFilingCaseId, caseId), eq(pageRequest.clientUserId, actor.actor.userId)));
  if (!request) { await actor.assertSessionAccess(); forbidden(); }
  const { upload, sent } = await requestedPageEvents(actor.transaction, request, allowSent);
  await assertRequestedPage(actor, request, Boolean(sent));
  const source = await requestedPageSource(actor.transaction, request, upload, actor.jointReplacement);
  if (actor.jointReplacement) await retainedOrdinaryHandoff(actor, source.original);
  await assertRequestedPage(actor, request, Boolean(sent), source.versionProof(caseId, source.replacement ?? source.predecessor));
  return { ...actor, filing, mockScopeChecked: true, request, upload, sent, ...source };
}

/** The caller separately binds its exact delivery and leased attempt.
 * A matching link grants no access to the browser session that opens it. */
export async function readReplacementNeededLinkInTransaction(transaction: TaxFilingCaseTransaction,
  expected: ReplacementNoticePublication,
  policy: Readonly<{ origin: string; caseIds: readonly string[]; guided: GuidedIntakeAdapter; replacementReceipts?: true }
    | { origin: string; jointReplacement: JointReplacementRuntime }>): Promise<string | null> {
  const caseId = expected.taxFilingCaseId;
  if (policy.origin !== expected.origin) return null;
  const joint = 'jointReplacement' in policy ? policy.jointReplacement : undefined;
  const guided = 'jointReplacement' in policy
    ? joint?.scope.taxFilingCaseId === caseId && joint.documents.guided
    : policy.replacementReceipts === true && policy.caseIds.includes(caseId) && policy.guided;
  if (!guided || !mockIntakeReview(guided)?.accessPredicate) return null;
  try {
    const [filing] = await transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
      .where(eq(taxFilingCase.id, caseId)).for('share');
    if (!filing) return null;
    const [request] = await transaction.select().from(pageRequest).where(and(eq(pageRequest.taxFilingCaseId, caseId),
      eq(pageRequest.id, expected.replacementRequestId), eq(pageRequest.clientUserId, expected.recipientUserId)));
    if (!request) return null;
    const scope = requestScope(guided, request, false);
    const [allowed] = await transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
      .where(and(eq(taxFilingCase.id, caseId), scope));
    if (!allowed) return null;
    const { upload } = await requestedPageEvents(transaction, request, false);
    const source = await requestedPageSource(transaction, request, upload, joint);
    const current = sql<boolean>`${and(scope, source.versionProof(caseId, source.replacement ?? source.predecessor),
      joint?.authority(upload ? 'uploaded' : 'requested', request.id))}`;
    const { readReplacementNoticeRecipientInTransaction } = await import('./replacement-notices');
    const recipient = await readReplacementNoticeRecipientInTransaction(transaction, caseId, request.clientUserId, current);
    if (!recipient || recipient.membershipRevision !== expected.membershipRevision
      || recipient.recipientEmail !== expected.recipientEmail || recipient.locale !== expected.locale) return null;
    const { clientReplacementIntakePath } = await import('../../features/tax-filing-cases/client-routes');
    const href = clientReplacementIntakePath(caseId, request.id);
    return href ? new URL(`/${recipient.locale}${href}`, policy.origin).href : null;
  } catch (error) {
    if (isAPIError(error) && (error.statusCode === 403 || error.statusCode === 409)) return null;
    throw error;
  }
}

function requestedInput(value: unknown, extra: readonly string[] = []) {
  const input = fields(value, ['taxFilingCaseId', 'replacementRequestId', ...extra]);
  return { input, caseId: identifier(input.taxFilingCaseId), requestId: identifier(input.replacementRequestId) };
}

/** The Client can discover the one current instruction from their admitted
 * Case. All mutations and byte reads still require its explicit request ID. */
async function discoverRequestedPage(actor: IntakeActor, caseId: string): Promise<string> {
  const mock = mockIntakeReview(actor.guided)?.accessPredicate?.({ taxFilingCaseId: caseId, userId: actor.actor.userId });
  if (!mock || actor.suspendedGuidedCaseIds?.includes(caseId)) forbidden();
  const [filing] = await actor.transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
    .where(eq(taxFilingCase.id, caseId)).for('share');
  if (!filing) { await actor.assertSessionAccess(); forbidden(); }
  const admitted = sql<boolean>`(${mock}) AND EXISTS (SELECT 1 FROM ${taxFilingCase}
    WHERE ${taxFilingCase.id} = ${caseId} AND ${taxFilingCase.createdByUserId} = ${actor.actor.userId}
      AND ${taxFilingCase.taxYear} = ${taxYear} AND ${taxFilingCase.serviceCode} = 'individual_return'
      AND ${taxFilingCase.workflowState} = 'CLIENT_ACTION_REQUIRED'
      AND EXISTS (SELECT 1 FROM ${taxFilingCaseClientAccess}
        WHERE ${taxFilingCaseClientAccess.taxFilingCaseId} = ${taxFilingCase.id}
          AND ${taxFilingCaseClientAccess.userId} = ${actor.actor.userId}
          AND ${taxFilingCaseClientAccess.revokedAt} IS NULL))`;
  if (actor.assertCurrentDraftAccess) await actor.assertCurrentDraftAccess(admitted);
  else {
    await actor.assertSessionAccess();
    const [allowed] = await actor.transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
      .where(and(eq(taxFilingCase.id, caseId), admitted));
    if (!allowed) forbidden();
  }
  const active = await actor.transaction.select({ id: pageRequest.id }).from(pageRequest)
    .where(and(eq(pageRequest.taxFilingCaseId, caseId), eq(pageRequest.clientUserId, actor.actor.userId),
      sql`NOT EXISTS (SELECT 1 FROM ${pageResponse} WHERE ${pageResponse.replacementRequestId} = ${pageRequest.id}
        AND ${pageResponse.kind} = 'send')`)).limit(2);
  if (active.length !== 1) forbidden();
  return active[0].id;
}

/** Optional, data-minimal Dashboard action. Use its already admitted native
 * session and transaction; never open another session or guess a request from
 * the Case workflow alone. Entry to Intake independently readmits the request. */
export async function readDashboardRequestedPageInTransaction(transaction: TaxFilingCaseTransaction,
  binding: CurrentSessionBinding, assertCurrent: (check?: SQL<boolean>) => Promise<unknown>,
  policy: Readonly<{ caseIds: readonly string[]; guided: GuidedIntakeAdapter; replacementReceipts?: true }>):
  Promise<Pick<IntakePageReplacementStatus, 'viewerUserId' | 'taxFilingCaseId' | 'replacementRequestId' | 'status'> | null> {
  if (policy.replacementReceipts !== true || !policy.caseIds.length) return null;
  const mock = mockIntakeReview(policy.guided);
  if (!mock?.accessPredicate || !mock.documentSafetyPredicate || !mock.readDocuments) return null;
  await assertCurrent();
  const candidates = await transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
    .where(and(inArray(taxFilingCase.id, [...policy.caseIds]), eq(taxFilingCase.createdByUserId, binding.userId),
      eq(taxFilingCase.taxYear, taxYear), eq(taxFilingCase.serviceCode, 'individual_return'),
      eq(taxFilingCase.workflowState, 'CLIENT_ACTION_REQUIRED'), sql`EXISTS (
        SELECT 1 FROM ${taxFilingCaseClientAccess} WHERE ${taxFilingCaseClientAccess.taxFilingCaseId} = ${taxFilingCase.id}
          AND ${taxFilingCaseClientAccess.userId} = ${binding.userId} AND ${taxFilingCaseClientAccess.revokedAt} IS NULL)`)).limit(2);
  if (candidates.length !== 1) return null;
  const caseId = candidates[0].id;
  const actor: IntakeActor = { transaction, actor: binding, guided: policy.guided, assertCurrentDraftAccess: assertCurrent,
    async assertSessionAccess() { await assertCurrent(); } };
  try {
    const requestId = await discoverRequestedPage(actor, caseId);
    const context = await lockRequestedPage(actor, caseId, requestId, false);
    await assertRequestedPage(actor, context.request, false, context.versionProof(caseId, context.replacement ?? context.predecessor));
    return { viewerUserId: binding.userId, taxFilingCaseId: caseId, replacementRequestId: context.request.id,
      status: context.upload ? 'received' : 'requested' };
  } catch (error) {
    if (isAPIError(error) && [403, 409].includes(error.statusCode)) return null;
    throw error;
  }
}

async function requestedHandoff(context: RequestedPageContext): Promise<HandoffRow | null> {
  if (!context.sent) return null;
  const [row] = await context.transaction.select().from(taxFilingCaseGuidedIntakeHandoff)
    .where(and(eq(taxFilingCaseGuidedIntakeHandoff.id, context.sent.handoffId!),
      eq(taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId, context.filing.id),
      eq(taxFilingCaseGuidedIntakeHandoff.actorUserId, context.actor.userId),
      eq(taxFilingCaseGuidedIntakeHandoff.requestId, context.sent.commandId)));
  if (!row || row.revision !== context.intake.revision || !sameSubmittedSelection(row.snapshot, replacementSelection(context))) changed();
  if (context.jointReplacement) await retainedOrdinaryHandoff(context, row);
  return row;
}

function replacementSelection(context: RequestedPageContext) {
  if (!context.replacement) changed();
  return context.originalFiles.map(file => file.versionId === context.predecessor.versionId
    ? context.replacement!.versionId : file.versionId);
}

async function replacementSafety(context: RequestedPageContext): Promise<IntakeDocumentSafety | null> {
  if (!context.replacement) return null;
  const documents = await mockIntakeReview(context.guided)?.readDocuments?.({ intake: context.intake,
    userId: context.actor.userId, transaction: context.transaction, scopeChecked: true });
  if (!isIntakeDocumentSnapshot(documents, { viewerUserId: context.actor.userId, intake: context.intake })) changed();
  const safety = documents?.safety?.find(item => item.versionId === context.replacement!.versionId);
  if (!safety || safety.current !== true || safety.documentId !== context.replacement.receipt.documentId
    || safety.sha256 !== context.replacement.receipt.sha256 || safety.sizeBytes !== context.replacement.receipt.sizeBytes) changed();
  return safety;
}

export async function readOwnIntakeReplacement(headers: Headers, value: unknown, policy: IntakePolicy = {}): Promise<IntakePageReplacementStatus> {
  const exactRequest = value !== null && typeof value === 'object' && Object.hasOwn(value, 'replacementRequestId');
  const input = fields(value, ['taxFilingCaseId', ...(exactRequest ? ['replacementRequestId'] : [])]);
  const caseId = identifier(input.taxFilingCaseId), explicitId = exactRequest ? identifier(input.replacementRequestId) : null;
  let completion: { request: PageRequest; sent: boolean; proof: SQL<boolean> } | undefined;
  return run(headers, false, policy, async actor => {
    const requestId = explicitId ?? await discoverRequestedPage(actor, caseId);
    const context = await lockRequestedPage(actor, caseId, requestId, false, explicitId !== null);
    const { request, upload, sent, replacement } = context;
    const safety = await replacementSafety(context), handoff = await requestedHandoff(context);
    const proof = safety?.status === 'safe' && replacement
      ? mockIntakeReview(actor.guided)!.documentSafetyPredicate!(caseId, replacement, safety)
      : context.versionProof(caseId, replacement ?? context.predecessor);
    await assertRequestedPage(actor, request, Boolean(sent), proof);
    completion = { request, sent: Boolean(sent), proof };
    return { viewerUserId: actor.actor.userId, taxFilingCaseId: caseId, replacementRequestId: request.id,
      submissionId: request.submissionId, sourceId: request.sourceId, formNumber: request.formNumber, part: context.predecessor.part,
      pageDocumentVersionId: request.predecessorVersionId, documentId: request.documentId,
      instruction: request.instruction, requestedAt: instant(request.requestedAt),
      status: sent ? 'sent' as const : upload ? 'received' as const : 'requested' as const,
      replacementFile: replacement, safety, confirmation: handoff ? replacementConfirmation(handoff) : null };
  }, async actor => {
    if (!completion) forbidden();
    await assertRequestedPage(actor, completion.request, completion.sent, completion.proof);
  });
}

async function requestedUploadCommand(context: RequestedPageContext, commandId: string) {
  if (context.upload && context.upload.commandId !== commandId) changed();
  // No command key can acquire different authority after a previous save or Send.
  const [command] = await context.transaction.select().from(taxFilingCaseIntakeCommand)
    .where(and(eq(taxFilingCaseIntakeCommand.actorUserId, context.actor.userId), eq(taxFilingCaseIntakeCommand.requestId, commandId)));
  const [handoff] = await context.transaction.select({ id: taxFilingCaseGuidedIntakeHandoff.id }).from(taxFilingCaseGuidedIntakeHandoff)
    .where(and(eq(taxFilingCaseGuidedIntakeHandoff.actorUserId, context.actor.userId), eq(taxFilingCaseGuidedIntakeHandoff.requestId, commandId)));
  if (handoff || Boolean(command) !== Boolean(context.upload)) fail('REQUEST_KEY_REUSED', 'CONFLICT');
  return command;
}

function requestedUploadPayload(context: RequestedPageContext, commandId: string, command: CommandRow | undefined,
  documentReceipt: GuidedDocumentReceipt) {
  const serialized = canonicalGuidedJson(documentReceipt);
  const payloadHash = digest(['requested-page-upload', context.request.id, commandId, serialized]);
  if (context.upload && (!command || command.operation !== 'save' || command.taxFilingCaseId !== context.filing.id
    || command.payloadHash !== payloadHash || context.upload.payloadHash !== payloadHash
    || context.upload.replacementVersionId !== documentReceipt.versionId
    || canonicalGuidedJson(context.replacement) !== serialized)) fail('REQUEST_KEY_REUSED', 'CONFLICT');
  return { serialized, payloadHash };
}

/** Request-specific provider staging admits the exact predecessor and command
 * with the ordinary native/user/Case read fences. The callback may inspect
 * local metadata only. External byte I/O follows the completed transaction;
 * recordOwnIntakeReplacement independently readmits and records the result. */
export function withOwnIntakeReplacementUpload<Result>(headers: Headers, value: unknown, policy: IntakePolicy,
  work: (context: { transaction: TaxFilingCaseTransaction; userId: string; sessionId: string;
    request: PageRequest; predecessor: GuidedDocumentReceipt; replacement: GuidedDocumentReceipt | null }) => Promise<Result>): Promise<Result> {
  const { input, caseId, requestId } = requestedInput(value, ['uploadRequestId']);
  const commandId = identifier(input.uploadRequestId), documents = mockIntakeDocuments(policy.guided);
  if (!documents || documents.mode !== 'mock-development') forbidden();
  let completion: { request: PageRequest; proof: SQL<boolean> } | undefined;
  return run(headers, false, policy, async actor => {
    const context = await lockRequestedPage(actor, caseId, requestId, false);
    const command = await requestedUploadCommand(context, commandId);
    if (context.upload) {
      if (!context.replacement) changed();
      requestedUploadPayload(context, commandId, command, context.replacement);
    }
    const result = await work({ transaction: actor.transaction, userId: actor.actor.userId, sessionId: actor.actor.sessionId,
      request: context.request, predecessor: context.predecessor, replacement: context.replacement });
    completion = { request: context.request, proof: context.versionProof(caseId, context.replacement ?? context.predecessor) };
    return result;
  }, async actor => {
    if (!completion) forbidden();
    await assertRequestedPage(actor, completion.request, false, completion.proof);
  });
}

/** The request-specific handler receives only the named page's exact metadata.
 * It uses the same custody/processing adapter, not a second upload system. */
export async function recordOwnIntakeReplacement(headers: Headers, value: unknown, policy: IntakePolicy,
  receive: (context: { transaction: TaxFilingCaseTransaction; userId: string; sessionId: string;
    request: PageRequest; predecessor: GuidedDocumentReceipt }) => Promise<void>): Promise<IntakeUploadReceiptResult> {
  const { input, caseId, requestId } = requestedInput(value, ['uploadRequestId']);
  const commandId = identifier(input.uploadRequestId), documents = mockIntakeDocuments(policy.guided);
  if (!documents || documents.mode !== 'mock-development') forbidden();
  let completion: { request: PageRequest; proof: SQL<boolean> } | undefined;
  return run(headers, true, policy, async actor => {
    const context = await lockRequestedPage(actor, caseId, requestId, true);
    const command = await requestedUploadCommand(context, commandId);
    await receive({ transaction: actor.transaction, userId: actor.actor.userId, sessionId: actor.actor.sessionId,
      request: context.request, predecessor: context.predecessor });
    const resolve = async () => {
      let document: GuidedDocumentReceipt;
      try {
        document = await documents.resolveCompletedUpload({ taxFilingCaseId: caseId, userId: actor.actor.userId,
          uploadRequestId: commandId, intake: JSON.parse(canonicalGuidedJson(context.intake)) as IntakeRecord,
          transaction: actor.transaction });
      } catch (error) {
        if (isAPIError(error) && error.statusCode === 409) changed();
        throw error;
      }
      if (!isGuidedDocumentReceipts([document]) || !exactRequestedFile(context.request, document)
        || document.versionId === context.predecessor.versionId) changed();
      assertCurrentUploadSource(context.intake, document);
      return JSON.parse(canonicalGuidedJson(document)) as GuidedDocumentReceipt;
    };
    const documentReceipt = await resolve();
    const { serialized, payloadHash } = requestedUploadPayload(context, commandId, command, documentReceipt);
    if (!context.upload) {
      const retained = context.intake.documentReceipts ?? [];
      if (retained.some(file => file.versionId === documentReceipt.versionId)) changed();
      const next = { ...context.intake, documentReceipts: [...retained, documentReceipt] };
      if (!isGuidedDocumentReceipts(next.documentReceipts)
        || Buffer.byteLength(canonicalGuidedJson(next), 'utf8') > guidedIntakeMaximumBytes - 2_048) {
        fail('INTAKE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
      }
      await saveGuidedIntake(actor.transaction, next);
      await receipt(context, commandId, 'save', payloadHash, next, { actorKind: 'user', actorUserId: actor.actor.userId,
        actorSessionId: actor.actor.sessionId, subjectUserId: actor.actor.userId, taxFilingCaseId: caseId,
        resourceId: documentReceipt.versionId, action: 'intake.saved', requestId: commandId,
        previousRevision: context.intake.revision, revision: context.intake.revision });
      await actor.transaction.insert(pageResponse).values({ id: randomUUID(), taxFilingCaseId: caseId, replacementRequestId: requestId,
        kind: 'upload', replacementVersionId: documentReceipt.versionId, actorUserId: actor.actor.userId,
        actorSessionId: actor.actor.sessionId, commandId, payloadHash, handoffId: null });
    }
    if (canonicalGuidedJson(await resolve()) !== serialized) changed();
    completion = { request: context.request, proof: context.versionProof(caseId, documentReceipt) };
    await assertRequestedPage(actor, context.request, false, completion.proof);
    return { viewerUserId: actor.actor.userId, taxFilingCaseId: caseId, documentReceipt };
  }, async actor => {
    if (!completion) forbidden();
    await assertRequestedPage(actor, completion.request, false, completion.proof);
  });
}

/** Protected preview metadata can be loaded only for the uploaded response.
 * The caller re-admits it after private byte I/O using this same request. */
export function withOwnIntakeReplacementPreview<Result>(headers: Headers, value: unknown, policy: IntakePolicy,
  work: (context: { transaction: TaxFilingCaseTransaction; userId: string; file: GuidedDocumentReceipt;
    safety: IntakeDocumentSafety }) => Promise<Result>): Promise<Result> {
  const { caseId, requestId, input } = requestedInput(value, ['versionId', 'previewId']);
  const versionId = identifier(input.versionId), previewId = identifier(input.previewId);
  let completion: { request: PageRequest; sent: boolean; proof: SQL<boolean> } | undefined;
  return run(headers, false, policy, async actor => {
    const context = await lockRequestedPage(actor, caseId, requestId, false, true);
    const file = context.replacement, safety = await replacementSafety(context);
    if (!file || file.versionId !== versionId || !safety || safety.status !== 'safe' || safety.preview?.id !== previewId
      || safety.preview.pageCount !== 1) forbidden();
    const proof = mockIntakeReview(actor.guided)!.documentSafetyPredicate!(caseId, file, safety);
    const result = await work({ transaction: actor.transaction, userId: actor.actor.userId, file, safety });
    completion = { request: context.request, sent: Boolean(context.sent), proof };
    return result;
  }, async actor => {
    if (!completion) forbidden();
    await assertRequestedPage(actor, completion.request, completion.sent, completion.proof);
  });
}

async function resolveReplacementReview(context: RequestedPageContext, adopt = false) {
  const { transaction, intake, actor, guided, jointReplacement: joint, request } = context;
  const selectedVersionIds = replacementSelection(context);
  if (!joint) return currentGuidedReview(context, intake, context.selection, selectedVersionIds);
  return joint.review.resolve({ transaction, intake, userId: actor.userId, guided, selectedVersionIds,
    scopeChecked: true, replacementProof: joint.authority('uploaded', request.id),
    adoptSelection: !adopt ? undefined : async ({ rule, previous, proof }) => {
      if (previous?.id !== context.selection.id) changed();
      await assertRequestedPage(context, request, false, proof);
      return saveReviewedSelection(context, intake, rule, previous);
    } });
}

export async function reviewOwnIntakeReplacement(headers: Headers, value: unknown, policy: IntakePolicy = {}) {
  const { caseId, requestId } = requestedInput(value);
  let completion: { request: PageRequest; proof: SQL<boolean> } | undefined;
  const mayAdopt = Boolean(policy.jointReplacement);
  return run(headers, mayAdopt, policy, async actor => {
    const context = await lockRequestedPage(actor, caseId, requestId, mayAdopt);
    const safety = await replacementSafety(context);
    if (safety?.status !== 'safe' || safety.preview?.pageCount !== 1) changed();
    const { review, proof } = await resolveReplacementReview(context, mayAdopt);
    if (!proof) changed();
    completion = { request: context.request, proof };
    return { ...review, viewerUserId: actor.actor.userId, confirmation: null, replacementRequestId: requestId };
  }, async actor => {
    if (!completion) forbidden();
    await assertRequestedPage(actor, completion.request, false, completion.proof);
  });
}

export async function sendOwnIntakeReplacement(headers: Headers, value: unknown, policy: IntakePolicy = {}): Promise<IntakePageReplacementSendResult> {
  const { caseId, requestId, input } = requestedInput(value, ['expectedRevision', 'reviewToken', 'requestId', 'confirmed']);
  const commandId = identifier(input.requestId), { reviewToken, expectedRevision } = input;
  if (input.confirmed !== true || !Number.isSafeInteger(expectedRevision) || Number(expectedRevision) < 1
    || Number(expectedRevision) > maximumRevision || typeof reviewToken !== 'string' || !/^[a-f0-9]{64}$/.test(reviewToken)) invalid();
  const payloadHash = digest(['requested-page-send', requestId, commandId, expectedRevision, reviewToken]);
  let completion: { request: PageRequest; proof: SQL<boolean> } | undefined;
  return run(headers, true, policy, async actor => {
    const context = await lockRequestedPage(actor, caseId, requestId, true, true);
    if (context.intake.revision !== expectedRevision) changed();
    const safety = await replacementSafety(context);
    if (safety?.status !== 'safe' || safety.preview?.pageCount !== 1) changed();
    // A committed correction has already left CLIENT_ACTION_REQUIRED. Replay
    // only its exact receipt after checking the current link and checked file.
    if (context.sent && context.jointReplacement) {
      if (context.sent.commandId !== commandId || context.sent.payloadHash !== payloadHash) fail('REQUEST_KEY_REUSED', 'CONFLICT');
      const retained = await requestedHandoff(context);
      if (!retained || retained.reviewToken !== reviewToken || !context.replacement) changed();
      const proof = mockIntakeReview(context.guided)?.documentSafetyPredicate?.(caseId, context.replacement, safety);
      if (!proof) forbidden();
      completion = { request: context.request, proof };
      return { viewerUserId: actor.actor.userId, replacementRequestId: requestId, confirmation: replacementConfirmation(retained) };
    }
    const resolved = await resolveReplacementReview(context);
    const { review, selection, proof } = resolved;
    if (!selection || !proof || review.reviewToken !== reviewToken || review.gates.some(gate => gate.status !== 'ready')
      || review.requirements.some(item => item.status !== 'complete')) changed();
    let handoff: HandoffRow, finalProof = proof;
    if (context.sent) {
      if (context.sent.commandId !== commandId || context.sent.payloadHash !== payloadHash) fail('REQUEST_KEY_REUSED', 'CONFLICT');
      const retained = await requestedHandoff(context);
      if (!retained || retained.reviewToken !== reviewToken) changed();
      handoff = retained;
    } else {
      const [previous] = await actor.transaction.select({ id: taxFilingCaseGuidedIntakeHandoff.id }).from(taxFilingCaseGuidedIntakeHandoff)
        .where(and(eq(taxFilingCaseGuidedIntakeHandoff.actorUserId, actor.actor.userId), eq(taxFilingCaseGuidedIntakeHandoff.requestId, commandId)));
      const [command] = await actor.transaction.select({ requestId: taxFilingCaseIntakeCommand.requestId }).from(taxFilingCaseIntakeCommand)
        .where(and(eq(taxFilingCaseIntakeCommand.actorUserId, actor.actor.userId), eq(taxFilingCaseIntakeCommand.requestId, commandId)));
      if (previous || command) fail('REQUEST_KEY_REUSED', 'CONFLICT');
      const ordinary = 'ordinaryAuthority' in resolved ? resolved : undefined;
      const { review: confirmed, selection: confirmedSelection, proof: confirmedProof } = ordinary ?? await resolveReplacementReview(context);
      if (!confirmedProof || confirmed.reviewToken !== reviewToken || confirmedSelection?.id !== selection.id
        || canonicalGuidedJson(confirmedSelection.snapshot) !== canonicalGuidedJson(selection.snapshot)) changed();
      await assertRequestedPage(actor, context.request, false, confirmedProof);
      finalProof = ordinary?.releasedProof ?? confirmedProof;
      const [saved] = await actor.transaction.insert(taxFilingCaseGuidedIntakeHandoff).values({ id: randomUUID(),
        actorUserId: actor.actor.userId, actorSessionId: actor.actor.sessionId, requestId: commandId, taxFilingCaseId: caseId,
        revision: context.intake.revision, reviewToken,
        snapshot: ordinary ? { ...confirmed, ordinaryAuthority: ordinary.ordinaryAuthority } : confirmed }).returning();
      await actor.transaction.insert(taxFilingCaseIntakeSubmissionVersions).values({ handoffId: saved.id, taxFilingCaseId: caseId,
        ruleSelectionId: selection.id, ruleSetVersionId: selection.ruleSetVersionId,
        taxSlayerMappingVersionId: selection.taxSlayerMappingVersionId, versionSnapshot: selection.snapshot });
      await actor.transaction.insert(pageResponse).values({ id: randomUUID(), taxFilingCaseId: caseId, replacementRequestId: requestId,
        kind: 'send', replacementVersionId: context.replacement!.versionId, actorUserId: actor.actor.userId,
        actorSessionId: actor.actor.sessionId, commandId, payloadHash, handoffId: saved.id });
      const [transition] = await actor.transaction.update(taxFilingCase).set({ workflowState: 'PREP_IN_PROGRESS',
        revision: context.filing.revision + 1, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(taxFilingCase.id, caseId), eq(taxFilingCase.workflowState, 'CLIENT_ACTION_REQUIRED'),
          eq(taxFilingCase.revision, context.filing.revision))).returning({ id: taxFilingCase.id });
      if (!transition) changed();
      handoff = saved;
    }
    completion = { request: context.request, proof: finalProof };
    return { viewerUserId: actor.actor.userId, replacementRequestId: requestId, confirmation: replacementConfirmation(handoff) };
  }, async actor => {
    if (!completion) forbidden();
    await assertRequestedPage(actor, completion.request, true, completion.proof);
  });
}
