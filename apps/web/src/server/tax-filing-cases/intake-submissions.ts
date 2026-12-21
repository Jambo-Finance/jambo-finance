import 'server-only';

import { APIError } from 'better-auth/api';
import { and, asc, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { taxFilingCaseGuidedIntake, taxFilingCaseGuidedIntakeHandoff } from '../../database/tax-filing-case-guided-intake';
import { taxFilingCaseIntake } from '../../database/tax-filing-case-intake';
import { taxFilingCaseIntakeReviewGrant, taxFilingCaseIntakeSubmissionVersions,
  taxFilingCaseIntakePageRequest, taxFilingCaseIntakePageResponse } from '../../database/tax-filing-case-intake-submissions';
import { taxFilingCaseIntakeRuleSelection } from '../../database/tax-filing-case-intake-versions';
import { preparationCase, preparationPickup } from '../../database/tax-filing-case-preparation';
import { taxFilingCase } from '../../database/tax-filing-cases';
import type { IntakeReview, StaffIntakeSubmissionDetail, StaffIntakeSubmissionList } from '../../features/client-account/intake-contracts';
import { isGuidedDocumentReceipts, isGuidedIntakeAnswers, isGuidedIntakeReviewFacts } from '../../features/client-account/intake-contracts';
import { lockActiveMembershipForRead, withWorkspaceActor, withWorkspaceSessionRead, type WorkspaceContext } from '../staff-workspace/access';
import { object, uuid } from '../staff-workspace/validation';
import { preparationIntakeColumns, projectPreparationIntake } from './intake';
import { submissionFilesMatchDraft } from './document-model';
import { lockTaxFilingCase } from './transactions';
import { canonicalGuidedJson, hasOrdinaryIntakeAuthority, projectIntakeHandoffConfirmation, projectIntakeReviewVersions,
  projectOrdinaryIntakeHandoffConfirmation } from './intake-guided';
import { currentSeniorPreparationQualification, ordinaryFounderCaseScope } from './preparation-pickup';
import { assertSelectedIntakeAnswers, projectApprovedIntakeRuleSelection, projectIntakeRuleSelection,
  selectLatestIntakeRuleSelection, type ApprovedIntakeRuleSelection, type IntakeRuleSelection } from './intake-versions';

export type StaffIntakeSubmissionPolicy = Readonly<{
  mockCaseIds: readonly string[];
  ordinaryCaseIds?: readonly string[];
  ordinaryScopeKeys?: readonly string[];
  ordinaryAuthority?: (caseId: SQL<unknown>, submissionId: SQL<unknown>) => SQL<boolean>;
  localJointReceipt?: Readonly<{ taxFilingCaseId: string } & ({ childId: string } | { parentId: string })>;
  replacementReceipts?: true;
}>;
function unavailable(): never { throw new APIError('SERVICE_UNAVAILABLE', { code: 'WORKSPACE_UNAVAILABLE' }); }
function forbidden(): never { throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' }); }
const joinedColumns = { handoff: taxFilingCaseGuidedIntakeHandoff, versions: taxFilingCaseIntakeSubmissionVersions,
  selection: taxFilingCaseIntakeRuleSelection };

function configuredCases(policy: StaffIntakeSubmissionPolicy | undefined) {
  if (!policy || !Array.isArray(policy.mockCaseIds)
    || policy.ordinaryCaseIds !== undefined && !Array.isArray(policy.ordinaryCaseIds)
    || policy.ordinaryScopeKeys !== undefined && !Array.isArray(policy.ordinaryScopeKeys)) forbidden();
  const ordinary = policy.ordinaryCaseIds ?? [];
  const ordinaryScopeKeys = [...(policy.ordinaryScopeKeys ?? [])];
  const caseCount = policy.mockCaseIds.length + ordinary.length;
  if ((!policy.ordinaryAuthority && caseCount + ordinaryScopeKeys.length < 1) || caseCount > 50 || ordinaryScopeKeys.length > 32
    || new Set(ordinaryScopeKeys).size !== ordinaryScopeKeys.length
    || ordinaryScopeKeys.some(key => typeof key !== 'string' || !key || key !== key.trim() || !key.isWellFormed()
      || Buffer.byteLength(key) > 128 || key.startsWith('mock:')
      || [...key].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))) forbidden();
  const mockCaseIds = policy.mockCaseIds.map(uuid), ordinaryCaseIds = ordinary.map(uuid);
  if (new Set([...mockCaseIds, ...ordinaryCaseIds]).size !== caseCount) forbidden();
  return { mockCaseIds, ordinaryCaseIds, ordinaryScopeKeys, ordinaryAuthority: policy.ordinaryAuthority };
}
type SubmissionCases = ReturnType<typeof configuredCases>;

/** Conversation grants and an Admin title cannot substitute for an explicit
 * intake-review grant. This grants no preparation, download or signing rights. */
function staffScope(context: Pick<WorkspaceContext, 'binding' | 'membership'>): SQL<boolean> {
  const { binding, membership } = context;
  if (!membership || membership.userId !== binding.userId || membership.state !== 'active') forbidden();
  const userId = binding.userId;
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${taxFilingCaseIntakeReviewGrant}
    WHERE ${taxFilingCaseIntakeReviewGrant.taxFilingCaseId} = ${taxFilingCase.id}
      AND ${taxFilingCaseIntakeReviewGrant.reviewerUserId} = ${userId}
      AND ${taxFilingCaseIntakeReviewGrant.membershipRevision} = ${membership.revision}
      AND ${taxFilingCaseIntakeReviewGrant.grantedAt} <= clock_timestamp()
      AND ${taxFilingCaseIntakeReviewGrant.revokedAt} IS NULL
  )`;
}

/** The same native membership must hold the package grant and the active
 * assignment. The Case SHARE lock serializes assignment and grant changes. */
function staffSubmissionScope(context: Pick<WorkspaceContext, 'binding' | 'membership'>, cases: SubmissionCases, assignmentId?: string) {
  const grant = staffScope(context);
  const ordinaryMarker = sql<boolean>`${taxFilingCaseGuidedIntakeHandoff.snapshot} ? 'ordinaryAuthority'`;
  const mock = cases.mockCaseIds.length
    ? and(inArray(taxFilingCase.id, cases.mockCaseIds), sql`NOT (${ordinaryMarker})`) : undefined;
  if (!cases.ordinaryAuthority && !cases.ordinaryCaseIds.length && !cases.ordinaryScopeKeys.length) return and(grant, mock)!;
  // The native membership lock checks retained founder evidence. Even callers
  // pinning an exact assignment must also match the case's named approvers.
  const founder = context.membership!.role === 'admin';
  const qualified = founder ? ordinaryFounderCaseScope(context.binding.userId)
    : cases.ordinaryAuthority
      ? currentSeniorPreparationQualification(context.binding.userId, context.membership!.revision, sql`${preparationCase.scopeKey}`)
      : undefined;
  const release = sql<boolean>`EXISTS (SELECT 1 FROM ${preparationCase}
    WHERE ${preparationCase.caseId} = ${taxFilingCase.id}
      ${cases.ordinaryScopeKeys.length ? sql`AND ${inArray(preparationCase.scopeKey, cases.ordinaryScopeKeys)}` : sql``}
      ${qualified === undefined ? sql`` : sql`AND ${qualified}`}
      AND ${preparationCase.consentCurrent} = true AND ${preparationCase.readinessCurrent} = true)`;
  const fixture = cases.ordinaryCaseIds.length
    ? and(inArray(taxFilingCase.id, cases.ordinaryCaseIds), founder ? release : undefined) : undefined;
  const releasedPackage = cases.ordinaryAuthority || cases.ordinaryScopeKeys.length ? and(release,
    cases.ordinaryAuthority?.(sql`${taxFilingCase.id}`, sql`${taxFilingCaseGuidedIntakeHandoff.id}`)) : undefined;
  const ordinary = and(or(fixture, releasedPackage), ordinaryMarker,
    eq(taxFilingCaseGuidedIntakeHandoff.actorUserId, taxFilingCase.createdByUserId),
    eq(taxFilingCase.taxYear, 2026), eq(taxFilingCase.serviceCode, 'individual_return'),
    sql<boolean>`EXISTS (SELECT 1 FROM ${preparationPickup}
      WHERE ${preparationPickup.caseId} = ${taxFilingCase.id}
        AND ${preparationPickup.workerId} = ${context.binding.userId}
        AND ${preparationPickup.workerRevision} = ${context.membership!.revision}
        AND ${preparationPickup.state} = 'assigned' AND ${preparationPickup.endedAt} IS NULL
        ${assignmentId === undefined ? sql`` : sql`AND ${preparationPickup.id} = ${assignmentId}`})`);
  return and(grant, or(mock, ordinary))!;
}

/** Operator grant/revoke must take this same case row FOR UPDATE first. This
 * service retains its case SHARE lock and has SELECT-only grant privileges. */
function intakeReviewGrantQuery(context: Pick<WorkspaceContext, 'transaction' | 'binding' | 'membership'>, caseIds: readonly string[]) {
  if (!context.membership || context.membership.state !== 'active') forbidden();
  return context.transaction.select({ caseId: taxFilingCaseIntakeReviewGrant.taxFilingCaseId, id: taxFilingCaseIntakeReviewGrant.id })
    .from(taxFilingCaseIntakeReviewGrant).where(and(inArray(taxFilingCaseIntakeReviewGrant.taxFilingCaseId, [...caseIds]),
      eq(taxFilingCaseIntakeReviewGrant.reviewerUserId, context.binding.userId),
      eq(taxFilingCaseIntakeReviewGrant.membershipRevision, context.membership.revision),
      isNull(taxFilingCaseIntakeReviewGrant.revokedAt)))
    .orderBy(asc(taxFilingCaseIntakeReviewGrant.taxFilingCaseId), asc(taxFilingCaseIntakeReviewGrant.id));
}

export async function assertIntakeReviewGrant(context: Pick<WorkspaceContext, 'transaction' | 'binding' | 'membership'>, caseIds: readonly string[]) {
  const grants = await intakeReviewGrantQuery(context, caseIds);
  if (grants.length !== caseIds.length || grants.some((row, index) => row.caseId !== caseIds[index])) forbidden();
  return grants;
}

function submissionQuery(context: Pick<WorkspaceContext, 'transaction'>, scope: SQL) {
  return context.transaction.select(joinedColumns).from(taxFilingCaseGuidedIntakeHandoff)
    .innerJoin(taxFilingCaseIntakeSubmissionVersions,
      eq(taxFilingCaseIntakeSubmissionVersions.handoffId, taxFilingCaseGuidedIntakeHandoff.id))
    .innerJoin(taxFilingCaseIntakeRuleSelection,
      eq(taxFilingCaseIntakeRuleSelection.id, taxFilingCaseIntakeSubmissionVersions.ruleSelectionId))
    .innerJoin(taxFilingCase, eq(taxFilingCase.id, taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId))
    .where(scope);
}
type SubmissionRow = Awaited<ReturnType<typeof submissionQuery>>[number];

type SubmissionSelection = IntakeRuleSelection | ApprovedIntakeRuleSelection;

function projectSubmission(row: SubmissionRow, selected: SubmissionSelection = projectIntakeRuleSelection(row.selection)):
  StaffIntakeSubmissionDetail['submission'] {
  if (row.versions.taxFilingCaseId !== row.handoff.taxFilingCaseId
    || row.versions.ruleSelectionId !== selected.id || row.versions.ruleSetVersionId !== selected.ruleSetVersionId
    || row.versions.taxSlayerMappingVersionId !== selected.taxSlayerMappingVersionId
    || canonicalGuidedJson(row.versions.versionSnapshot) !== canonicalGuidedJson(selected.snapshot)) unavailable();
  const stored = row.handoff.snapshot as Omit<IntakeReview, 'viewerUserId' | 'confirmation'> & { ordinaryAuthority?: unknown };
  const hasFileSelection = stored != null && Object.hasOwn(stored, 'draftFilesHash');
  if (!stored || stored.taxFilingCaseId !== row.handoff.taxFilingCaseId || stored.taxYear !== 2026
    || stored.revision !== row.handoff.revision || stored.reviewToken !== row.handoff.reviewToken
    || hasFileSelection && (typeof stored.draftFilesHash !== 'string' || !/^[0-9a-f]{64}$/.test(stored.draftFilesHash))
    || !stored.versionSelection || Object.keys(stored).sort().join(',') !== [
      'taxFilingCaseId','taxYear','revision','answers','files','checklistVersion','requirements','questions','gates','versionSelection','reviewToken',
      ...(hasFileSelection ? ['draftFilesHash'] : []),
      ...(selected.mode === 'ordinary' ? ['ordinaryAuthority'] : []),
    ].sort().join(',') || !stored.answers || Object.keys(stored.answers).sort().join(',') !== [
      'filingStatus','residenceState','dependentCount','guided',
    ].sort().join(',') || stored.answers.dependentCount !== null && (typeof stored.answers.dependentCount !== 'number'
      || !Number.isInteger(stored.answers.dependentCount) || stored.answers.dependentCount < 0 || stored.answers.dependentCount > 99)
    || !isGuidedIntakeAnswers(stored.answers.guided)
    || !isGuidedDocumentReceipts(stored.files) || !isGuidedIntakeReviewFacts({ checklistVersion: stored.checklistVersion,
      requirements: stored.requirements, questions: stored.questions, gates: stored.gates }, stored.files)
    || canonicalGuidedJson(stored.versionSelection) !== canonicalGuidedJson(projectIntakeReviewVersions(selected))) unavailable();
  if (selected.mode === 'ordinary') {
    const frozen = selected.snapshot.intake;
    if (!hasFileSelection || selected.answerRevision !== stored.revision
      || canonicalGuidedJson(frozen.answers) !== canonicalGuidedJson(stored.answers)
      || !submissionFilesMatchDraft(frozen.documentReceipts ?? [], stored.files, stored.draftFilesHash)
      || stored.gates.some(gate => gate.status !== 'ready')
      || stored.requirements.some(requirement => requirement.status !== 'complete')) unavailable();
    const confirmation = projectOrdinaryIntakeHandoffConfirmation(row.handoff);
    const review = { ...stored, viewerUserId: row.handoff.actorUserId, confirmation };
    delete review.ordinaryAuthority;
    return { confirmation, review };
  }
  try {
    assertSelectedIntakeAnswers(selected, { taxFilingCaseId: stored.taxFilingCaseId, taxYear: stored.taxYear,
      revision: stored.revision, updatedAt: row.handoff.createdAt.toISOString(), answers: stored.answers,
      documentReceipts: stored.files });
  } catch { unavailable(); }
  const confirmation = projectIntakeHandoffConfirmation(row.handoff);
  return { confirmation, review: { ...stored, viewerUserId: row.handoff.actorUserId, confirmation } };
}

function projectAdmittedSubmission(row: SubmissionRow) {
  return projectSubmission(row, hasOrdinaryIntakeAuthority(row.handoff.snapshot)
    ? projectApprovedIntakeRuleSelection(row.selection) : undefined);
}

const replacementUpload = alias(taxFilingCaseIntakePageResponse, 'replacement_upload');
const replacementParent = alias(taxFilingCaseGuidedIntakeHandoff, 'replacement_parent');

function replacementReceipt({ confirmation, review }: StaffIntakeSubmissionDetail['submission']): StaffIntakeSubmissionDetail['submission'] {
  return { confirmation: { ...confirmation, caseStatus: 'PREP_IN_PROGRESS' }, review: { ...review, confirmation: null } };
}

/** Only the exact immutable response and parent package justify the distinct
 * Staff receipt. The ordinary nested Client receipt is not forged or widened. */
async function projectStaffReplacementReceipt(context: Pick<WorkspaceContext, 'transaction'>, row: SubmissionRow,
  submission: StaffIntakeSubmissionDetail['submission']): Promise<StaffIntakeSubmissionDetail['submission']> {
  const { confirmation } = submission;
  if (confirmation.mode !== 'local-rehearsal') unavailable();
  const links = await context.transaction.select({ sent: taxFilingCaseIntakePageResponse,
    request: taxFilingCaseIntakePageRequest, uploaded: replacementUpload, parent: replacementParent })
    .from(taxFilingCaseIntakePageResponse)
    .leftJoin(taxFilingCaseIntakePageRequest, and(
      eq(taxFilingCaseIntakePageRequest.id, taxFilingCaseIntakePageResponse.replacementRequestId),
      eq(taxFilingCaseIntakePageRequest.taxFilingCaseId, taxFilingCaseIntakePageResponse.taxFilingCaseId)))
    .leftJoin(replacementUpload, and(eq(replacementUpload.replacementRequestId, taxFilingCaseIntakePageResponse.replacementRequestId),
      eq(replacementUpload.taxFilingCaseId, taxFilingCaseIntakePageResponse.taxFilingCaseId), eq(replacementUpload.kind, 'upload')))
    .leftJoin(replacementParent, eq(replacementParent.id, taxFilingCaseIntakePageRequest.submissionId))
    .where(eq(taxFilingCaseIntakePageResponse.handoffId, row.handoff.id)).limit(2);
  if (!links.length) return submission;
  if (links.length !== 1) unavailable();
  const { sent, request, uploaded, parent } = links[0];
  if (!request || !uploaded || !parent || sent.kind !== 'send' || sent.commandId !== row.handoff.requestId
    || sent.taxFilingCaseId !== row.handoff.taxFilingCaseId || sent.actorUserId !== row.handoff.actorUserId
    || request.clientUserId !== sent.actorUserId || uploaded.actorUserId !== sent.actorUserId
    || uploaded.replacementVersionId !== sent.replacementVersionId || parent.taxFilingCaseId !== row.handoff.taxFilingCaseId
    || parent.actorUserId !== row.handoff.actorUserId || parent.id === row.handoff.id || parent.revision !== row.handoff.revision
    || request.interruptedWorkflowState !== 'PREP_IN_PROGRESS') unavailable();
  const before = parent.snapshot as { files?: unknown } | undefined;
  const after = submission.review.files;
  if (!isGuidedDocumentReceipts(before?.files) || before.files.length !== after.length) unavailable();
  const matches = before.files.map((file, index) => {
    if (file.versionId !== request.predecessorVersionId) return canonicalGuidedJson(file) === canonicalGuidedJson(after[index]);
    const replacement = after[index];
    return replacement.versionId === sent.replacementVersionId && replacement.receipt.documentId === request.documentId
      && file.receipt.documentId === request.documentId && replacement.kind === 'w2' && replacement.owner === 'primary'
      && replacement.formNumber === request.formNumber && replacement.part === request.part
      && replacement.source?.type === 'employer' && replacement.source.id === request.sourceId
      && replacement.source.record === 'w2' && replacement.source.personId === undefined;
  });
  if (!matches.every(Boolean) || before.files.filter(file => file.versionId === request.predecessorVersionId).length !== 1
    || after.filter(file => file.versionId === sent.replacementVersionId).length !== 1) unavailable();
  return replacementReceipt(submission);
}

type PreparationIntakeSubmission<Selection extends SubmissionSelection> = {
  submission: StaffIntakeSubmissionDetail['submission']; selection: Selection; reviewGrantId: string;
};
type OrdinaryPreparationIntakeScope = Readonly<{ ordinaryCaseId: string; assignmentId: string }>;

/** Project one exact historical submission on the caller's locked transaction.
 * The ordinary policy also pins the active assignment selected by the caller.
 * The submitted version is immutable; the caller checks today's full source. */
export function readPreparationIntakeSubmissionInTransaction(context: WorkspaceContext, caseId: string, submissionId: string,
  ordinary: OrdinaryPreparationIntakeScope): Promise<PreparationIntakeSubmission<ApprovedIntakeRuleSelection>>;
export function readPreparationIntakeSubmissionInTransaction(context: WorkspaceContext, caseId: string, submissionId: string,
  ordinary?: undefined): Promise<PreparationIntakeSubmission<IntakeRuleSelection>>;
export async function readPreparationIntakeSubmissionInTransaction(context: WorkspaceContext,
  caseId: string, submissionId: string, ordinary?: OrdinaryPreparationIntakeScope):
  Promise<PreparationIntakeSubmission<SubmissionSelection>> {
  let scope: SQL | undefined;
  if (ordinary) {
    const ordinaryCaseId = uuid(ordinary.ordinaryCaseId);
    if (ordinaryCaseId !== caseId) forbidden();
    const cases = { mockCaseIds: [], ordinaryCaseIds: [ordinaryCaseId], ordinaryScopeKeys: [], ordinaryAuthority: undefined };
    scope = staffSubmissionScope(context, cases, uuid(ordinary.assignmentId));
  }
  const [reviewGrant] = await assertIntakeReviewGrant(context, [caseId]);
  const [row] = await submissionQuery(context, and(eq(taxFilingCase.id, caseId),
    eq(taxFilingCaseGuidedIntakeHandoff.id, submissionId), scope ?? staffScope(context))!).limit(1);
  if (!row) forbidden();
  const selection = ordinary ? projectApprovedIntakeRuleSelection(row.selection) : projectIntakeRuleSelection(row.selection);
  const submission = projectSubmission(row, selection);
  if (ordinary) await context.assertLive();
  return { submission, selection, reviewGrantId: reviewGrant.id };
}

/** The W-2 preview caller already holds the Case lock. The exact stored
 * submission and live draft/rules share a fresh snapshot after that wait. */
export async function readPreparationPreviewSource(context: Pick<WorkspaceContext, 'transaction' | 'binding' | 'membership'>,
  caseId: string, submissionId: string, authority: { assignmentId: SQL<string | null>; formGrantId: SQL<string | null> }) {
  const grants = intakeReviewGrantQuery(context, [caseId]).as('preview_intake_grants');
  const latest = selectLatestIntakeRuleSelection(context.transaction, caseId).as('preview_latest_rule');
  const [row] = await context.transaction.select({ ...joinedColumns, ...preparationIntakeColumns,
    latestSelection: { id: latest.id, taxFilingCaseId: latest.taxFilingCaseId, sequence: latest.sequence,
      previousSelectionId: latest.previousSelectionId, ruleSetVersionId: latest.ruleSetVersionId,
      taxSlayerMappingVersionId: latest.taxSlayerMappingVersionId, actorUserId: latest.actorUserId,
      actorSessionId: latest.actorSessionId, requestId: latest.requestId, answerRevision: latest.answerRevision,
      snapshot: latest.snapshot, createdAt: latest.createdAt },
    assignmentId: authority.assignmentId, formGrantId: authority.formGrantId,
    reviewGrantId: sql<string | null>`(SELECT min(id::text) FROM ${grants} HAVING count(*) = 1)`,
  }).from(taxFilingCaseGuidedIntakeHandoff)
    .innerJoin(taxFilingCaseIntakeSubmissionVersions,
      eq(taxFilingCaseIntakeSubmissionVersions.handoffId, taxFilingCaseGuidedIntakeHandoff.id))
    .innerJoin(taxFilingCaseIntakeRuleSelection,
      eq(taxFilingCaseIntakeRuleSelection.id, taxFilingCaseIntakeSubmissionVersions.ruleSelectionId))
    .innerJoin(taxFilingCase, eq(taxFilingCase.id, taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId))
    .leftJoin(taxFilingCaseIntake, eq(taxFilingCaseIntake.taxFilingCaseId, taxFilingCase.id))
    .leftJoin(taxFilingCaseGuidedIntake, eq(taxFilingCaseGuidedIntake.taxFilingCaseId, taxFilingCaseIntake.taxFilingCaseId))
    .leftJoinLateral(latest, sql`true`)
    .where(and(eq(taxFilingCase.id, caseId), eq(taxFilingCaseGuidedIntakeHandoff.id, submissionId))).limit(1);
  if (!row?.reviewGrantId || !row.assignmentId || !row.formGrantId) forbidden();
  return { submission: projectSubmission(row), selection: projectIntakeRuleSelection(row.selection),
    current: projectPreparationIntake(row), latestSelection: row.latestSelection,
    assignmentId: row.assignmentId, formGrantId: row.formGrantId, reviewGrantId: row.reviewGrantId };
}

/** The caller supplies explicit server policy. A case ID alone cannot grant a
 * package read; ordinary packages additionally require the active assignment. */
export function listStaffIntakeSubmissions(headers: Headers, value: unknown,
  policy?: StaffIntakeSubmissionPolicy): Promise<StaffIntakeSubmissionList> {
  object(value ?? {}, []);
  return readSubmissionList(headers, configuredCases(policy), 25, undefined, false).then(({ viewer, submissions }) => ({ viewer, submissions }));
}

type SubmissionCursor = Readonly<{ createdAt: string; id: string }>;
type SubmissionPage = StaffIntakeSubmissionList & Readonly<{ nextCursor: SubmissionCursor | null }>;

export function listStaffIntakeSubmissionsPage(headers: Headers, value: unknown,
  policy?: StaffIntakeSubmissionPolicy): Promise<SubmissionPage> {
  const input = object(value ?? {}, ['cursor', 'limit']);
  const limit = input.limit ?? 25;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 25) {
    throw new APIError('BAD_REQUEST', { code: 'INVALID_REQUEST' });
  }
  let cursor: SubmissionCursor | undefined;
  if (input.cursor !== undefined) {
    const selected = object(input.cursor, ['createdAt', 'id']);
    if (typeof selected.createdAt !== 'string'
      || !/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(selected.createdAt)) {
      throw new APIError('BAD_REQUEST', { code: 'INVALID_REQUEST' });
    }
    const milliseconds = selected.createdAt.replace(/(\.\d{3})\d{3}Z$/, '$1Z');
    const time = new Date(milliseconds);
    if (!Number.isFinite(time.getTime()) || time.toISOString() !== milliseconds) {
      throw new APIError('BAD_REQUEST', { code: 'INVALID_REQUEST' });
    }
    cursor = { createdAt: selected.createdAt, id: uuid(selected.id) };
  }
  return readSubmissionList(headers, configuredCases(policy), limit, cursor, true);
}

function readSubmissionList(headers: Headers, cases: SubmissionCases, limit: number,
  cursor: SubmissionCursor | undefined, paged: boolean): Promise<SubmissionPage> {
  return withWorkspaceActor(headers, {}, async context => {
    const allowed = staffSubmissionScope(context, cases);
    const before = cursor ? sql<boolean>`(${taxFilingCaseGuidedIntakeHandoff.createdAt}, ${taxFilingCaseGuidedIntakeHandoff.id}) <
      (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)` : undefined;
    // PostgreSQL's microseconds keep adjacent submissions within one millisecond
    // distinct. The immutable handoff ID fixes exactly which rows this page owns.
    const createdAt = sql<string>`to_char(${taxFilingCaseGuidedIntakeHandoff.createdAt} AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
    const candidate = await context.transaction.select({ id: taxFilingCaseGuidedIntakeHandoff.id,
      caseId: taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId, createdAt })
      .from(taxFilingCaseGuidedIntakeHandoff).innerJoin(taxFilingCaseIntakeSubmissionVersions,
        eq(taxFilingCaseIntakeSubmissionVersions.handoffId, taxFilingCaseGuidedIntakeHandoff.id))
      .innerJoin(taxFilingCase, eq(taxFilingCase.id, taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId))
      .where(and(allowed, before))
      .orderBy(desc(taxFilingCaseGuidedIntakeHandoff.createdAt), desc(taxFilingCaseGuidedIntakeHandoff.id))
      .limit(limit + (paged ? 1 : 0));
    const ids = [...new Set(candidate.map(row => row.caseId))].sort();
    if (ids.length) {
      // The existing single-case lock helper cannot lock a list in one round
      // trip. Keep its same case-row SHARE lock and stable ID lock order.
      const locked = await context.transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
        .where(inArray(taxFilingCase.id, ids)).orderBy(asc(taxFilingCase.id)).for('share');
      if (locked.length !== ids.length || locked.some((row, index) => row.id !== ids[index])) forbidden();
      await assertIntakeReviewGrant(context, ids);
    }
    await context.assertLive();
    const candidateIds = candidate.map(row => row.id);
    const rows = ids.length ? await submissionQuery(context, and(inArray(taxFilingCase.id, ids),
      inArray(taxFilingCaseGuidedIntakeHandoff.id, candidateIds), allowed, before)!)
      .orderBy(desc(taxFilingCaseGuidedIntakeHandoff.createdAt), desc(taxFilingCaseGuidedIntakeHandoff.id)) : [];
    if (rows.length !== candidate.length || rows.some((row, index) => row.handoff.id !== candidate[index].id)) forbidden();
    const submissions = rows.slice(0, limit).map(row => {
      const submission = projectAdmittedSubmission(row);
      return { id: row.handoff.id, taxFilingCaseId: row.handoff.taxFilingCaseId, taxYear: 2026 as const,
        revision: row.handoff.revision, sentAt: submission.confirmation.sentAt, mode: submission.confirmation.mode,
        ruleSetVersionId: row.versions.ruleSetVersionId, taxSlayerMappingVersionId: row.versions.taxSlayerMappingVersionId };
    });
    await context.assertLive();
    if (candidateIds.length) {
      const retained = await context.transaction.select({ id: taxFilingCaseGuidedIntakeHandoff.id })
        .from(taxFilingCaseGuidedIntakeHandoff)
        .innerJoin(taxFilingCase, eq(taxFilingCase.id, taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId))
        .where(and(inArray(taxFilingCaseGuidedIntakeHandoff.id, candidateIds), allowed));
      if (retained.length !== candidateIds.length) forbidden();
    }
    const last = candidate[limit - 1];
    return { viewer: { userId: context.binding.userId, sessionId: context.binding.sessionId }, submissions,
      nextCursor: paged && candidate.length > limit && last ? { createdAt: last.createdAt, id: last.id } : null };
  });
}

export function readStaffIntakeSubmission(headers: Headers, value: unknown,
  policy?: StaffIntakeSubmissionPolicy): Promise<StaffIntakeSubmissionDetail> {
  const input = object(value, ['taxFilingCaseId', 'submissionId']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const submissionId = input.submissionId === undefined ? undefined : uuid(input.submissionId);
  const cases = configuredCases(policy);
  if (!cases.ordinaryAuthority && !cases.ordinaryScopeKeys.length && !cases.ordinaryCaseIds.includes(taxFilingCaseId)
    && !cases.mockCaseIds.includes(taxFilingCaseId)) forbidden();
  return withWorkspaceSessionRead(headers, async ({ transaction, binding, session }) => {
    const initial = session.initialStatus;
    if (!initial || initial.reason !== null || (initial.state !== 'active' && initial.state !== 'warning')) {
      await session.assertCurrent();
    }
    const membership = await lockActiveMembershipForRead(transaction, binding.userId, session.lockAndAssertCurrent);
    const context = { transaction, binding, membership };
    const filing = await lockTaxFilingCase(transaction, taxFilingCaseId, false, session.lockAndAssertCurrent);
    if (filing.taxYear !== 2026) forbidden();
    const grants = intakeReviewGrantQuery(context, [taxFilingCaseId]);
    const exactGrant = sql<boolean>`(SELECT count(*) FROM (${grants}) AS ${sql.identifier('selected_intake_review_grants')}) = 1`;
    const allowed = staffSubmissionScope(context, cases);
    const rows = await submissionQuery(context, and(eq(taxFilingCase.id, taxFilingCaseId), allowed, exactGrant,
      submissionId ? eq(taxFilingCaseGuidedIntakeHandoff.id, submissionId) : undefined)!)
      .orderBy(desc(taxFilingCaseGuidedIntakeHandoff.createdAt), desc(taxFilingCaseGuidedIntakeHandoff.id)).limit(1);
    if (!rows[0]) forbidden();
    const projected = projectAdmittedSubmission(rows[0]);
    let submission = projected;
    if (projected.confirmation.mode === 'local-rehearsal' && policy?.replacementReceipts === true) {
      submission = await projectStaffReplacementReceipt(context, rows[0], projected);
    } else if (policy?.localJointReceipt) {
      // The local authority already checked the request, upload and Send. Only
      // that exact correction resumes preparation. The parent stays unchanged.
      const local = policy.localJointReceipt;
      if (!cases.ordinaryAuthority || projected.confirmation.mode !== 'ordinary'
        || local.taxFilingCaseId !== taxFilingCaseId
        || 'childId' in local && local.childId !== projected.confirmation.id) forbidden();
      if ('childId' in local || local.parentId !== projected.confirmation.id) submission = replacementReceipt(projected);
    }
    await session.assertCurrent(sql<boolean>`EXISTS (
      SELECT 1 FROM ${taxFilingCaseGuidedIntakeHandoff}
      JOIN ${taxFilingCase} ON ${taxFilingCase.id} = ${taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId}
      WHERE ${and(eq(taxFilingCase.id, taxFilingCaseId), eq(taxFilingCase.taxYear, 2026),
        eq(taxFilingCaseGuidedIntakeHandoff.id, rows[0].handoff.id), allowed, exactGrant)}
    )`);
    return { viewer: { userId: context.binding.userId, sessionId: context.binding.sessionId }, submission };
  });
}
