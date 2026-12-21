import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { APIError } from 'better-auth/api';
import { and, desc, eq, getTableColumns, getTableName, gt, isNull, sql, type SQL } from 'drizzle-orm';
import { workspaceMembership } from '../../database/staff-workspace';
import { taxFilingCaseFileRequest, taxFilingCaseFileRequestSlot } from '../../database/tax-filing-case-file-requests';
import { taxFilingCaseIntakeReviewGrant, taxFilingCaseIntakePageRequest, taxFilingCaseIntakePageResponse } from '../../database/tax-filing-case-intake-submissions';
import { taxFilingCase, taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import { preparationAction, preparationCase, preparationFactReview, preparationFactReviewGrant,
  preparationPickup } from '../../database/tax-filing-case-preparation';
import { isGuidedDocumentPart, isGuidedW2FormNumber, orderedGuidedW2FormFiles, orderSubmittedFiles } from '../../features/client-account/intake-contracts';
import type { GuidedDocumentReceipt, IntakeDocumentSafety } from '../../features/client-account/intake-contracts';
import { getGuidedDocumentRequirements, getJointSpouseBinding } from '../../features/client-account/intake-review-model';
import { resolveCurrentSession } from '../authentication/current-session';
import { databaseNow, lockPreviewMembershipAndAdminCaseForRead, withBoundWorkspaceSessionRead, withWorkspaceActor,
  type WorkspaceContext } from '../staff-workspace/access';
import { canonicalGuidedJson } from './intake-guided';
import type { JointReplacementRuntime } from './intake-document-runtime';
import { submissionFilesMatchDraft } from './document-model';
import { documentSafetyPredicate, documentVersionPredicate, readDocumentSafety, readDocumentDerivative,
  readDocumentPreviewGrant, readDocumentPreviewGrants, readDocumentPreviewGrantIds, documentPreviewGrantPredicate,
  readPreparationDocumentPreviewEvidence } from './document-safety';
import { readPreparationIntakeInTransaction } from './intake';
import { assertIntakeReviewGrant, readPreparationIntakeSubmissionInTransaction, readPreparationPreviewSource } from './intake-submissions';
import { projectIntakeRuleSelection, readLatestIntakeRuleSelection } from './intake-versions';
import type { PreparationQuoteReference, PreparationStartReceipt } from './preparation-quote-model';
import { assertPreparationFactAssignment, preparationFactAssignmentId, preparationFactEligibilityPredicate, lockPreparationChanges,
  ordinaryPreparationCaseScope, readGuardedPreparationFactEnrollment, readPreparationFactEnrollment,
  type OrdinaryPreparationPickupPolicy, type PreparationFactEnrollment } from './preparation-pickup';
import { accessDenied, accountId, boundedText, changed, inputObject, invalidInput, lockTaxFilingCase, uuid } from './transactions';
import type { TaxFilingCaseTransaction } from './transactions';
import type { ReplacementNoticePublication } from './replacement-notices';

const policyVersion = 'synthetic-w2-review-v1';
const fieldNames = ['box1', 'box2', 'box10'] as const;
type FieldName = typeof fieldNames[number];
export type PreparationFactObservation = Readonly<{ state: 'amount'; value: string }
  | { state: 'printed-zero' | 'blank' | 'unreadable' | 'unknown' }>;
export type PreparationFactReadings = Readonly<Record<FieldName, PreparationFactObservation>>;
type SyntheticSample = Readonly<{ taxFilingCaseId: string; submissionId: string; documentVersionId: string;
  clientBox1: PreparationFactObservation | null; extraction: PreparationFactReadings | null }>;
export type JointPrimaryW2Scope = Readonly<{ taxFilingCaseId: string; submissionId: string; sourceId: string;
  formNumber: number; documentVersionId: string }>;
type AttachmentTag = 'business-income' | 'business-expenses' | 'supporting-document';
type PreparationAttachment = Readonly<{ tag: AttachmentTag; document: GuidedDocumentReceipt }>;
export type ReadRequestedAttachments = (transaction: TaxFilingCaseTransaction, scope: Readonly<{
  taxFilingCaseId: string; submissionId: string; staffUserId: string; staffMembershipRevision: number; assignmentId: string;
}>) => Promise<Readonly<{
  request?: Readonly<{ requestId: string; status: 'awaiting-files' | 'files-received'; requestedFileCount: number; receivedFileCount: number }>;
  attachments: readonly PreparationAttachment[];
  canRequestFiles?: true;
  current?: SQL<boolean>;
}> | null>;
/** Server-only fictional candidates. Missing candidates mean unreported client
 * Box 1 and unavailable extraction; this never adds fields to client answers. */
export type PreparationFactsPolicy = Readonly<{ mockCaseIds: readonly string[]; syntheticSamples?: readonly SyntheticSample[]; replacementReceipts?: true;
  jointPrimaryW2?: JointPrimaryW2Scope;
  californiaPrimaryW2CaseId?: string;
  readRequestedAttachments?: ReadRequestedAttachments;
  replacementNotice?: Readonly<{ origin: string; caseId?: string; enqueue: (transaction: TaxFilingCaseTransaction,
    publication: ReplacementNoticePublication) => Promise<unknown> }> }>;
type Evidence = Readonly<{ clientSupplied: Readonly<{ box1: PreparationFactObservation | null }>;
  simulatedExtraction: PreparationFactReadings | null; checked: PreparationFactReadings;
  corrected: PreparationFactReadings | null; correctionReason: string | null; unresolvedConflicts: readonly FieldName[] }>;
type ReviewRow = typeof preparationFactReview.$inferSelect;
type PageRequestRow = typeof taxFilingCaseIntakePageRequest.$inferSelect;
type CommonInput = Readonly<{ taxFilingCaseId: string; submissionId: string; sourceId: string; documentVersionId: string; formNumber?: number;
  expectedViewerUserId: string; expectedViewerSessionId: string }>;
type CommandInput = CommonInput & Readonly<{ action: 'check' | 'correct' | 'approve'; requestId: string;
  expectedSourceToken: string; expectedReviewRevision: number; readings: PreparationFactReadings | null; reason: string | null }>;
type AuthorityAction = CommandInput['action'] | 'requestReplacement';
export type PreparationFactReplacementRequestReceipt = Readonly<{ replacementRequestId: string; taxFilingCaseId: string;
  submissionId: string; sourceId: string; formNumber: number; part: GuidedDocumentReceipt['part'];
  pageDocumentVersionId: string; requestedAt: string; status: 'requested'; workflowState: 'CLIENT_ACTION_REQUIRED' }>;
export type PreparationFactReceipt = Readonly<{ mode: 'synthetic-rehearsal'; viewer: Readonly<{ userId: string; sessionId: string }>;
  taxFilingCaseId: string; requestId: string; reviewId: string; revision: number; action: CommandInput['action'];
  sourceToken: string; recordedAt: string }>;

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const result = inputObject(value, keys);
  if (Object.keys(result).length !== keys.length || keys.some(key => !Object.hasOwn(result, key))) invalidInput();
  return result;
}
function opaque(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.trim() !== value || value.length > 256
    || !value.isWellFormed() || [...value].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) invalidInput();
  return value;
}
function token(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) invalidInput();
  return value;
}
function observation(value: unknown): PreparationFactObservation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidInput();
  const candidate = value as Record<string, unknown>;
  if (candidate.state === 'amount') {
    const input = exact(value, ['state', 'value']);
    if (typeof input.value !== 'string' || !/^(0|[1-9][0-9]{0,9})(\.[0-9]{1,2})?$/.test(input.value)) invalidInput();
    const [whole, fraction = ''] = input.value.split('.');
    const normalized = `${whole}.${fraction.padEnd(2, '0')}`;
    // Printed zero is explicit evidence, never a default for a missing amount.
    if (normalized === '0.00') invalidInput();
    return { state: 'amount', value: normalized };
  }
  exact(value, ['state']);
  if (typeof candidate.state !== 'string' || !['printed-zero', 'blank', 'unreadable', 'unknown'].includes(candidate.state)) invalidInput();
  return { state: candidate.state as 'printed-zero' | 'blank' | 'unreadable' | 'unknown' };
}
function readings(value: unknown): PreparationFactReadings {
  const input = exact(value, fieldNames);
  return { box1: observation(input.box1), box2: observation(input.box2), box10: observation(input.box10) };
}
function parseCommon(input: Record<string, unknown>): CommonInput {
  if (Object.hasOwn(input, 'formNumber') && !isGuidedW2FormNumber(input.formNumber)) invalidInput();
  return { taxFilingCaseId: uuid(input.taxFilingCaseId), submissionId: uuid(input.submissionId),
    ...(typeof input.formNumber === 'number' && input.formNumber !== 1 ? { formNumber: input.formNumber } : {}),
    sourceId: opaque(input.sourceId), documentVersionId: opaque(input.documentVersionId),
    expectedViewerUserId: accountId(input.expectedViewerUserId), expectedViewerSessionId: accountId(input.expectedViewerSessionId) };
}
const commonKeys = ['taxFilingCaseId', 'submissionId', 'sourceId', 'documentVersionId', 'expectedViewerUserId', 'expectedViewerSessionId'];
function commonEnvelope(value: unknown, extraKeys: readonly string[] = []) {
  return exact(value, [...commonKeys, ...(value && typeof value === 'object' && Object.hasOwn(value, 'formNumber') ? ['formNumber'] : []), ...extraKeys]);
}
function parseCommand(value: unknown): CommandInput {
  const candidate = inputObject(value, [...commonKeys, 'formNumber', 'action', 'requestId', 'expectedSourceToken', 'expectedReviewRevision', 'readings', 'reason']);
  if (candidate.action !== 'check' && candidate.action !== 'correct' && candidate.action !== 'approve') invalidInput();
  const keys = ['action', 'requestId', 'expectedSourceToken', 'expectedReviewRevision',
    ...(candidate.action === 'approve' ? [] : ['readings']), ...(candidate.action === 'correct' ? ['reason'] : [])];
  const input = commonEnvelope(value, keys);
  if (typeof input.expectedReviewRevision !== 'number' || !Number.isSafeInteger(input.expectedReviewRevision)
    || input.expectedReviewRevision < 0 || input.expectedReviewRevision >= 2_147_483_647) invalidInput();
  return { ...parseCommon(input), action: candidate.action, requestId: uuid(input.requestId),
    expectedSourceToken: token(input.expectedSourceToken), expectedReviewRevision: input.expectedReviewRevision,
    readings: candidate.action === 'approve' ? null : readings(input.readings),
    reason: candidate.action === 'correct' ? boundedText(input.reason, 1024) : null };
}
function snapshotPolicy(value: PreparationFactsPolicy | undefined) {
  if (!value || !Array.isArray(value.mockCaseIds) || value.mockCaseIds.length < 1 || value.mockCaseIds.length > 50) accessDenied();
  const mockCaseIds = value.mockCaseIds.map(uuid);
  if (new Set(mockCaseIds).size !== mockCaseIds.length) accessDenied();
  const supplied = value.syntheticSamples ?? [];
  if (!Array.isArray(supplied) || supplied.length > 50) accessDenied();
  const samples = supplied.map(sample => {
    const input = exact(sample, ['taxFilingCaseId', 'submissionId', 'documentVersionId', 'clientBox1', 'extraction']);
    return { taxFilingCaseId: uuid(input.taxFilingCaseId), submissionId: uuid(input.submissionId),
      documentVersionId: opaque(input.documentVersionId), clientBox1: input.clientBox1 === null ? null : observation(input.clientBox1),
      extraction: input.extraction === null ? null : readings(input.extraction) };
  });
  const keys = samples.map(sample => canonicalGuidedJson([sample.taxFilingCaseId, sample.submissionId, sample.documentVersionId]));
  if (new Set(keys).size !== keys.length || samples.some(sample => !mockCaseIds.includes(sample.taxFilingCaseId))) accessDenied();
  return { mockCaseIds, samples, replacementReceipts: value.replacementReceipts === true,
    jointPrimaryW2: value.jointPrimaryW2 && { ...value.jointPrimaryW2 },
    californiaPrimaryW2CaseId: value.californiaPrimaryW2CaseId,
    readRequestedAttachments: value.readRequestedAttachments,
    replacementNotice: value.replacementNotice && { ...value.replacementNotice } };
}
function hash(value: unknown) { return createHash('sha256').update(canonicalGuidedJson(value)).digest('hex'); }

async function sourceBinding(context: WorkspaceContext, input: CommonInput, policy: ReturnType<typeof snapshotPolicy>, requireSafe = true) {
  const source = await readPreparationIntakeSubmissionInTransaction(context, input.taxFilingCaseId, input.submissionId);
  const current = await readPreparationIntakeInTransaction(context.transaction, input.taxFilingCaseId);
  const selectedRow = await readLatestIntakeRuleSelection(context.transaction, input.taxFilingCaseId);
  const projected = await projectSourceBinding(input, policy, { ...source, current, latestSelection: selectedRow },
    async files => ({ safety: await readDocumentSafety(context.transaction, input.taxFilingCaseId, files) }), requireSafe);
  return projected.source;
}

async function projectSourceBinding<Evidence extends { safety: readonly IntakeDocumentSafety[] }>(
  input: CommonInput, policy: ReturnType<typeof snapshotPolicy>,
  { submission, selection, current, latestSelection }: Awaited<ReturnType<typeof readPreparationIntakeSubmissionInTransaction>> & {
    current: Awaited<ReturnType<typeof readPreparationIntakeInTransaction>>;
    latestSelection: Awaited<ReturnType<typeof readLatestIntakeRuleSelection>> | null;
  }, readEvidence: (files: readonly GuidedDocumentReceipt[]) => Promise<Evidence>, requireSafe = true) {
  const selected = latestSelection ? projectIntakeRuleSelection(latestSelection) : null;
  const submitted = submission.review;
  const formNumber = input.formNumber ?? 1;
  const jointScope = policy.jointPrimaryW2;
  const joint = current.answers.filingStatus === 'marriedFilingJointly'
    && current.answers.guided?.joint?.agreement === 'yes' && getJointSpouseBinding(current) !== null
    && jointScope?.taxFilingCaseId === input.taxFilingCaseId && jointScope.submissionId === input.submissionId
    && jointScope.sourceId === input.sourceId && jointScope.formNumber === formNumber
    && jointScope.documentVersionId === input.documentVersionId;
  const selectedPackage = typeof submitted.draftFilesHash === 'string' && /^[a-f0-9]{64}$/.test(submitted.draftFilesHash);
  const texas = current.answers.residenceState === 'TX' && (current.answers.filingStatus === 'single' || joint);
  const california = input.taxFilingCaseId === policy.californiaPrimaryW2CaseId && selectedPackage
    && current.answers.residenceState === 'CA' && current.answers.filingStatus === 'headOfHousehold';
  if (!selected || current.taxYear !== 2026 || current.revision !== submitted.revision
    || (!texas && !california)
    || canonicalGuidedJson(current.answers) !== canonicalGuidedJson(submitted.answers)
    || !submissionFilesMatchDraft(current.documentReceipts ?? [], submitted.files, submitted.draftFilesHash)
    || canonicalGuidedJson(selected) !== canonicalGuidedJson(selection)) changed('PREPARATION_SOURCE_CHANGED');
  const candidates = submitted.files.filter(file => file.kind === 'w2' && file.owner === 'primary' && file.formNumber === formNumber
    && file.source?.type === 'employer' && file.source.record === 'w2' && file.source.id === input.sourceId
    && file.source.personId === undefined);
  const requirements = submitted.requirements.filter(row => row.kind === 'w2' && row.sourceId === input.sourceId && !row.source?.personId);
  if (requirements.length !== 1) changed('PREPARATION_SOURCE_AMBIGUOUS');
  const submittedIds = new Set(requirements[0].versionIds);
  const evidence = await readEvidence(candidates);
  const byVersion = new Map(evidence.safety.map(item => [item.versionId, item]));
  const active = candidates.filter(file => byVersion.get(file.versionId)?.current === true);
  const ordered = orderedGuidedW2FormFiles(active);
  if (!ordered || ordered[0].versionId !== input.documentVersionId) changed('PREPARATION_SOURCE_AMBIGUOUS');
  if (joint && (ordered.length !== 1 || ordered[0].part !== 'whole')) changed('PREPARATION_SOURCE_CHANGED');
  // A later result or replacement cannot substitute a version omitted from
  // this immutable submission. Older versions remain visible in its history.
  if (candidates.some(file => submittedIds.has(file.versionId) !== (byVersion.get(file.versionId)?.current === true))) {
    changed('PREPARATION_SOURCE_CHANGED');
  }
  const pages = ordered.map(document => {
    const safety = byVersion.get(document.versionId);
    if (!safety || safety.documentId !== document.receipt.documentId || safety.sha256 !== document.receipt.sha256
      || safety.sizeBytes !== document.receipt.sizeBytes || safety.current !== true
      || (requireSafe || joint) && (safety.status !== 'safe' || safety.preview === null
        || safety.reason !== null || safety.checkedAt === null || !Number.isFinite(Date.parse(safety.checkedAt)))) {
      changed('PREPARATION_SOURCE_UNAVAILABLE');
    }
    return { document, safety };
  });
  const { document, safety } = pages[0];
  if (submitted.gates.some(gate => gate.status !== 'ready') || submitted.requirements.some(item => item.status !== 'complete')) {
    changed('PREPARATION_SOURCE_UNAVAILABLE');
  }
  const sample = policy.samples.find(candidate => candidate.taxFilingCaseId === input.taxFilingCaseId
    && candidate.submissionId === input.submissionId && candidate.documentVersionId === input.documentVersionId);
  const proposals = { clientSupplied: { box1: sample?.clientBox1 ?? null }, simulatedExtraction: sample?.extraction ?? null };
  const binding = { policyVersion, mode: 'synthetic-rehearsal' as const, taxFilingCaseId: input.taxFilingCaseId, taxYear: 2026 as const,
    submissionId: submission.confirmation.id, intakeRevision: current.revision, reviewToken: submitted.reviewToken,
    ruleSelectionId: selection.id, ruleSetVersionId: selection.ruleSetVersionId,
    taxSlayerMappingVersionId: selection.taxSlayerMappingVersionId, definitionsHash: hash(selection.snapshot),
    packageHash: hash({ answers: current.answers, files: current.documentReceipts, selection }),
    person: 'primary' as const, sourceId: input.sourceId, formNumber, document, safety, proposals,
    ...(pages.length > 1 ? { pages } : {}) };
  const source = { binding, token: hash(binding), formKey: hash([input.taxFilingCaseId, 'primary', input.sourceId, formNumber]), joint, proposals, pages,
    files: submitted.files, requirements: submitted.requirements, clientUserId: submitted.viewerUserId,
    selectedPackage,
    draftReceipts: current.documentReceipts ?? [] };
  return { source, evidence };
}
type Source = Awaited<ReturnType<typeof sourceBinding>>;

/** Replacing one receipt appends only the new version. Refuse an interrupted
 * package whose existing draft-derived group ordering would otherwise change. */
function preservesRequestedPageOrder(source: Source, page: GuidedDocumentReceipt): boolean {
  if (!source.selectedPackage) return false;
  const selected = new Set(source.files.map(file => file.versionId));
  const appended = orderSubmittedFiles([...source.draftReceipts.filter(file => selected.has(file.versionId)
    && file.versionId !== page.versionId), page]);
  return appended !== null && appended.length === source.files.length
    && appended.every((file, index) => file.versionId === source.files[index].versionId);
}
type AuthorityPins = Readonly<{ assignmentId: string; grantId: string; sourceToken: string }>;
type ReplacementCompletion = Readonly<{ request: PageRequestRow; previewGrantId: string }>;
type Completion = Readonly<{ enrollment: PreparationFactEnrollment; expected: AuthorityPins; source: Source; requiresSafe: boolean;
  workflowState?: 'PREP_IN_PROGRESS' | 'CLIENT_ACTION_REQUIRED'; reviewGrantId?: string; replacement?: ReplacementCompletion }>;

function frozenReceipt(row: ReviewRow): PreparationFactReceipt {
  const result: PreparationFactReceipt = { mode: 'synthetic-rehearsal', viewer: { userId: row.actorUserId, sessionId: row.actorSessionId },
    taxFilingCaseId: row.caseId, requestId: row.requestId, reviewId: row.id, revision: row.revision,
    action: row.action, sourceToken: row.sourceToken, recordedAt: row.occurredAt.toISOString() };
  if (canonicalGuidedJson(result) !== canonicalGuidedJson(row.result)) {
    throw new APIError('SERVICE_UNAVAILABLE', { code: 'PREPARATION_FACTS_UNAVAILABLE' });
  }
  return result;
}

function formGrantScope(context: Pick<WorkspaceContext, 'binding' | 'membership'>, input: CommonInput,
  eligibility?: PreparationFactEnrollment) {
  return and(
    eq(preparationFactReviewGrant.caseId, input.taxFilingCaseId), eq(preparationFactReviewGrant.reviewerUserId, context.binding.userId),
    eq(preparationFactReviewGrant.membershipRevision, context.membership?.revision ?? -1), eq(preparationFactReviewGrant.person, 'primary'),
    eq(preparationFactReviewGrant.sourceId, input.sourceId), eq(preparationFactReviewGrant.formNumber, input.formNumber ?? 1),
    isNull(preparationFactReviewGrant.revokedAt), sql`${preparationFactReviewGrant.grantedAt} <= clock_timestamp()`,
    gt(preparationFactReviewGrant.expiresAt, sql`clock_timestamp()`),
    eligibility ? preparationFactEligibilityPredicate(eligibility) : undefined);
}

function previewFormGrantId(context: Pick<WorkspaceContext, 'transaction' | 'binding' | 'membership'>,
  input: CommonInput): SQL<string | null> {
  const exactGrants = context.transaction.select({ id: preparationFactReviewGrant.id }).from(preparationFactReviewGrant)
    .where(formGrantScope(context, input)).limit(2);
  return sql<string | null>`(SELECT CASE WHEN count(*) = 1 THEN min(id::text) END FROM (${exactGrants}) AS exact_form_grants)`;
}

async function formGrant(context: WorkspaceContext, input: CommonInput, action?: AuthorityAction,
  eligibility?: PreparationFactEnrollment, replacementReceipts = false) {
  if (action === 'requestReplacement' && !replacementReceipts) accessDenied();
  // Before registration of the optional replacement migration, ordinary
  // preparation reads select the exact existing columns without touching it.
  const { canRequestReplacement, ...existingColumns } = getTableColumns(preparationFactReviewGrant);
  const rows = await context.transaction.select({ ...existingColumns,
    canRequestReplacement: replacementReceipts ? canRequestReplacement : sql<boolean>`false` }).from(preparationFactReviewGrant)
    .where(formGrantScope(context, input, eligibility)).limit(2);
  if (rows.length !== 1) accessDenied();
  const grant = rows[0];
  if (action === 'check' && !grant.canRecord || action === 'correct' && !grant.canCorrect || action === 'approve' && !grant.canApprove
    || action === 'requestReplacement' && !grant.canRequestReplacement) accessDenied();
  return grant;
}
async function latestReview(context: WorkspaceContext, caseId: string, formKey: string) {
  const [latest] = await context.transaction.select().from(preparationFactReview).where(and(
    eq(preparationFactReview.caseId, caseId), eq(preparationFactReview.formKey, formKey)))
    .orderBy(desc(preparationFactReview.revision)).limit(1);
  return latest ?? null;
}
function parseEvidence(value: unknown): Evidence {
  const input = exact(value, ['clientSupplied', 'simulatedExtraction', 'checked', 'corrected', 'correctionReason', 'unresolvedConflicts']);
  const supplied = exact(input.clientSupplied, ['box1']);
  if (!Array.isArray(input.unresolvedConflicts) || input.unresolvedConflicts.some(field => !fieldNames.includes(field))
    || new Set(input.unresolvedConflicts).size !== input.unresolvedConflicts.length) invalidInput();
  return { clientSupplied: { box1: supplied.box1 === null ? null : observation(supplied.box1) },
    simulatedExtraction: input.simulatedExtraction === null ? null : readings(input.simulatedExtraction), checked: readings(input.checked),
    corrected: input.corrected === null ? null : readings(input.corrected),
    correctionReason: input.correctionReason === null ? null : boundedText(input.correctionReason, 1024),
    unresolvedConflicts: [...input.unresolvedConflicts] };
}
function conflicts(source: Source, checked: PreparationFactReadings): FieldName[] {
  return fieldNames.filter(field => {
    const candidates = [source.proposals.simulatedExtraction?.[field], field === 'box1' ? source.proposals.clientSupplied.box1 : null];
    return candidates.some(candidate => candidate && !['unknown', 'unreadable'].includes(candidate.state)
      && canonicalGuidedJson(candidate) !== canonicalGuidedJson(checked[field]));
  });
}
function canApproveReadings(evidence: Evidence, enrollment: PreparationFactEnrollment, verified: ReviewRow) {
  const values = evidence.corrected ?? evidence.checked;
  const box10VerifiedByAdmin = enrollment.kind === 'admitted-admin' && verified.eligibilityKind === enrollment.kind
    && verified.actorUserId === enrollment.workerId && verified.membershipRevision === enrollment.membershipRevision
    && (values.box10.state === 'amount' || values.box10.state === 'printed-zero');
  return !evidence.unresolvedConflicts.length && ['amount', 'printed-zero'].includes(values.box1.state)
    && ['amount', 'printed-zero'].includes(values.box2.state) && (values.box10.state === 'blank' || box10VerifiedByAdmin);
}
async function finalAuthority(context: WorkspaceContext, input: CommonInput, policy: ReturnType<typeof snapshotPolicy>,
  enrollment: PreparationFactEnrollment, expected: AuthorityPins, action?: AuthorityAction, requireSafe = true,
  workflowState?: 'PREP_IN_PROGRESS' | 'CLIENT_ACTION_REQUIRED') {
  await context.assertLive();
  const assignment = await assertPreparationFactAssignment(context, input.taxFilingCaseId, enrollment, workflowState);
  await assertIntakeReviewGrant(context, [input.taxFilingCaseId]);
  const grant = await formGrant(context, input, action, undefined, policy.replacementReceipts);
  const source = await sourceBinding(context, input, policy, requireSafe);
  if (assignment.assignmentId !== expected.assignmentId || grant.id !== expected.grantId || source.token !== expected.sourceToken) {
    changed('PREPARATION_FACTS_CHANGED');
  }
  await context.assertLive();
  // Current eligibility and timed form-grant checks follow waits.
  await assertPreparationFactAssignment(context, input.taxFilingCaseId, enrollment, workflowState);
  await context.assertLive();
  // The final domain admission samples the form grant's natural deadline and
  // current eligibility together after later source/session waits.
  // The qualification's approval-obtainment deadline is not an ongoing TTL.
  const confirmed = await formGrant(context, input, action, enrollment, policy.replacementReceipts);
  if (confirmed.id !== expected.grantId) accessDenied();
}

function currentFormGrantPredicate(context: Pick<WorkspaceContext, 'binding'>, input: CommonInput, enrollment: PreparationFactEnrollment,
  grantId: string, action?: AuthorityAction): SQL<boolean> {
  const permission = action === 'check' ? sql`${preparationFactReviewGrant.canRecord}`
    : action === 'correct' ? sql`${preparationFactReviewGrant.canCorrect}`
    : action === 'approve' ? sql`${preparationFactReviewGrant.canApprove}`
    : action === 'requestReplacement' ? sql`${preparationFactReviewGrant.canRequestReplacement}`
    : sql`(${preparationFactReviewGrant.canRecord} OR ${preparationFactReviewGrant.canCorrect} OR ${preparationFactReviewGrant.canApprove})`;
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${preparationFactReviewGrant}
    JOIN ${workspaceMembership} ON ${workspaceMembership.userId} = ${preparationFactReviewGrant.reviewerUserId}
    WHERE ${preparationFactReviewGrant.id} = ${grantId}
      AND ${preparationFactReviewGrant.caseId} = ${input.taxFilingCaseId}
      AND ${preparationFactReviewGrant.reviewerUserId} = ${context.binding.userId}
      AND ${preparationFactReviewGrant.membershipRevision} = ${enrollment.membershipRevision}
      AND ${workspaceMembership.revision} = ${enrollment.membershipRevision}
      AND ${workspaceMembership.state} = 'active'
      AND ${preparationFactReviewGrant.person} = 'primary'
      AND ${preparationFactReviewGrant.sourceId} = ${input.sourceId}
      AND ${preparationFactReviewGrant.formNumber} = ${input.formNumber ?? 1}
      AND ${preparationFactReviewGrant.revokedAt} IS NULL
      AND ${preparationFactReviewGrant.grantedAt} <= clock_timestamp()
      AND ${preparationFactReviewGrant.expiresAt} > clock_timestamp() AND ${permission}
  )`;
}

function assignedIntakePackagePredicate(context: Pick<WorkspaceContext, 'binding'>, caseId: string,
  enrollment: PreparationFactEnrollment, assignmentId: string,
  workflowState?: 'PREP_IN_PROGRESS' | 'CLIENT_ACTION_REQUIRED', reviewGrantId?: string): SQL<boolean> {
  return sql<boolean>`${preparationFactEligibilityPredicate(enrollment)} AND EXISTS (
    SELECT 1 FROM ${preparationPickup}
    JOIN ${preparationCase} ON ${preparationCase.caseId} = ${preparationPickup.caseId}
    JOIN ${taxFilingCase} ON ${taxFilingCase.id} = ${preparationPickup.caseId}
    WHERE ${preparationPickup.workerId} = ${enrollment.workerId}
      AND ${preparationPickup.id} = ${assignmentId}
      AND ${preparationPickup.caseId} = ${caseId}
      AND ${preparationPickup.workerRevision} = ${enrollment.membershipRevision}
      AND ${preparationPickup.state} = 'assigned' AND ${preparationPickup.endedAt} IS NULL
      AND ${enrollment.kind === 'enrolled-senior' ? sql`${preparationCase.scopeKey} = ${enrollment.scopeKey}` : sql`true`}
      AND (${preparationCase.reviewMode} = 'delegated' OR (${preparationCase.reviewMode} = 'admin-self-review'
        AND ${enrollment.kind === 'admitted-admin'} AND ${preparationCase.operationsUserId} = ${enrollment.workerId}))
      AND ${preparationCase.readinessCurrent} = true AND ${preparationCase.consentCurrent} = true
      AND ${taxFilingCase.taxYear} = 2026
      AND ${workflowState === undefined
        ? sql`${taxFilingCase.workflowState} IN ('READY_FOR_STAFF','STAFF_REVIEW','READY_FOR_MANUAL_PREP','PREP_IN_PROGRESS')`
        : sql`${taxFilingCase.workflowState} = ${workflowState}`}
  ) AND EXISTS (
    SELECT 1 FROM ${taxFilingCaseIntakeReviewGrant}
    WHERE ${taxFilingCaseIntakeReviewGrant.taxFilingCaseId} = ${caseId}
      AND ${taxFilingCaseIntakeReviewGrant.reviewerUserId} = ${context.binding.userId}
      AND ${taxFilingCaseIntakeReviewGrant.membershipRevision} = ${enrollment.membershipRevision}
      ${reviewGrantId === undefined ? sql`` : sql`AND ${taxFilingCaseIntakeReviewGrant.id} = ${reviewGrantId}
        AND ${taxFilingCaseIntakeReviewGrant.grantedAt} <= clock_timestamp()`}
      AND ${taxFilingCaseIntakeReviewGrant.revokedAt} IS NULL
  )`;
}

function factCompletionPredicate(context: Pick<WorkspaceContext, 'binding'>, input: CommonInput, completion: Completion, action?: AuthorityAction) {
  const { enrollment, expected, source } = completion;
  return sql<boolean>`${currentFormGrantPredicate(context, input, enrollment, expected.grantId, action)}
    AND ${assignedIntakePackagePredicate(context, input.taxFilingCaseId, enrollment, expected.assignmentId, completion.workflowState, completion.reviewGrantId)}
    AND ${and(...source.pages.map(({ document, safety }) => completion.requiresSafe
    ? documentSafetyPredicate(input.taxFilingCaseId, document, safety)
    : documentVersionPredicate(input.taxFilingCaseId, document)))!}
    AND ${completion.replacement ? activeReplacementRequestPredicate(completion.replacement.request) : sql<boolean>`true`}
    AND ${completion.replacement ? documentPreviewGrantPredicate(completion.replacement.previewGrantId, {
      taxFilingCaseId: input.taxFilingCaseId, versionId: completion.replacement.request.predecessorVersionId,
      userId: context.binding.userId, membershipRevision: enrollment.membershipRevision }) : sql<boolean>`true`}`;
}

/** The Workspace host invokes this AFTER its outer native completion guard.
 * Source equality is prepared under the held Case/user fences. The returned
 * predicate is then evaluated jointly with native session policy in one fresh
 * statement, including the real form-grant deadline after all callback waits. */
async function prepareCompletion(context: WorkspaceContext, input: CommonInput, policy: ReturnType<typeof snapshotPolicy>,
  completion: Completion | undefined, action?: AuthorityAction): Promise<SQL<boolean>> {
  if (!completion) accessDenied();
  const { enrollment, expected, source } = completion;
  await finalAuthority(context, input, policy, enrollment, expected, action, completion.requiresSafe, completion.workflowState);
  if (completion.replacement) {
    const request = completion.replacement.request;
    const selected = source.pages.find(member => member.document.versionId === request.predecessorVersionId);
    if (!selected || selected.document.receipt.documentId !== request.documentId) changed('PREPARATION_SOURCE_CHANGED');
    const preview = await readDocumentPreviewGrant(context.transaction, { taxFilingCaseId: input.taxFilingCaseId,
      versionId: selected.document.versionId, userId: context.binding.userId, membershipRevision: enrollment.membershipRevision });
    if (preview.id !== completion.replacement.previewGrantId) changed('PREPARATION_FACTS_CHANGED');
  }
  return factCompletionPredicate(context, input, completion, action);
}

type AdmissionDocument = Readonly<{ document: GuidedDocumentReceipt; safety: IntakeDocumentSafety }>;
type AdmissionAuthority = Readonly<{ enrollment: PreparationFactEnrollment; source: Source; grantId: string;
  previewGrants: readonly Readonly<{ id: string; versionId: string }>[]; documents: readonly AdmissionDocument[]; caseRevision: number;
  workflowState: string; status: 'ready-to-admit' | 'admitted'; assignmentId: string | null }>;

async function inspectFactsAdmission(context: WorkspaceContext, input: CommonInput,
  policy: ReturnType<typeof snapshotPolicy>, requireAllSafe = false): Promise<AdmissionAuthority> {
  const enrollment = await readPreparationFactEnrollment(context);
  const [filing] = await context.transaction.select().from(taxFilingCase).where(eq(taxFilingCase.id, input.taxFilingCaseId));
  if (!filing || filing.taxYear !== 2026) accessDenied();
  const requiresAdmission = filing.workflowState === 'DRAFT' || requireAllSafe;
  const form = await formGrant(context, input, requiresAdmission ? 'check' : undefined, enrollment, policy.replacementReceipts);
  const source = await sourceBinding(context, input, policy, requiresAdmission);
  const previewGrants = requiresAdmission ? await readDocumentPreviewGrants(context.transaction, { taxFilingCaseId: input.taxFilingCaseId,
    versionIds: source.pages.map(member => member.document.versionId), userId: context.binding.userId,
    membershipRevision: enrollment.membershipRevision }) : [];
  let assignmentId: string | null = null;
  if (filing.workflowState === 'DRAFT') {
    if (enrollment.kind !== 'admitted-admin') accessDenied();
    const [policyRow] = await context.transaction.select({ id: preparationCase.caseId }).from(preparationCase)
      .where(eq(preparationCase.caseId, input.taxFilingCaseId));
    const [occupied] = await context.transaction.select({ id: preparationPickup.id }).from(preparationPickup).where(sql`
      (${preparationPickup.caseId} = ${input.taxFilingCaseId} OR ${preparationPickup.workerId} = ${enrollment.workerId})
      AND ${preparationPickup.state} IN ('pending','assigned') AND ${preparationPickup.endedAt} IS NULL`);
    if (policyRow || occupied) changed('PREPARATION_FACTS_CHANGED');
  } else {
    assignmentId = (await assertPreparationFactAssignment(context, input.taxFilingCaseId, enrollment)).assignmentId;
  }
  const documents: AdmissionDocument[] = [...source.pages];
  if (filing.workflowState === 'DRAFT' || requireAllSafe) {
    const ids = [...new Set(source.requirements.flatMap(requirement => requirement.versionIds))];
    if (!ids.length || source.requirements.some(requirement => !requirement.versionIds.length)) changed('PREPARATION_SOURCE_UNAVAILABLE');
    const files = ids.map(id => {
      const matches = source.files.filter(file => file.versionId === id);
      if (matches.length !== 1) changed('PREPARATION_SOURCE_AMBIGUOUS');
      return matches[0];
    });
    const safety = await readDocumentSafety(context.transaction, input.taxFilingCaseId, files);
    documents.length = 0;
    for (const document of files) {
      const matches = safety.filter(item => item.versionId === document.versionId && item.current === true);
      const safe = matches[0];
      if (matches.length !== 1 || !safe || safe.status !== 'safe' || safe.reason !== null || !safe.preview
        || safe.checkedAt === null || !Number.isFinite(Date.parse(safe.checkedAt))
        || safe.documentId !== document.receipt.documentId || safe.sha256 !== document.receipt.sha256
        || safe.sizeBytes !== document.receipt.sizeBytes) changed('PREPARATION_SOURCE_UNAVAILABLE');
      documents.push({ document, safety: safe });
    }
  }
  await context.assertLive();
  return { enrollment, source, grantId: form.id, previewGrants, documents,
    caseRevision: filing.revision, workflowState: filing.workflowState,
    status: assignmentId === null ? 'ready-to-admit' : 'admitted', assignmentId };
}
// Preserve the exact single-file admission receipt on retry. Additional pages
// carry their own independent preview grant and version, in submitted order.
function admissionPreviewPins({ previewGrants }: AdmissionAuthority) {
  return { previewGrantId: previewGrants[0]?.id ?? null,
    ...(previewGrants.length > 1 ? { additionalPreviewGrants: previewGrants.slice(1).map(({ id, versionId }) => ({ id, versionId })) } : {}) };
}
function admissionPin(authority: AdmissionAuthority) {
  return hash({ enrollment: authority.enrollment, sourceToken: authority.source.token, grantId: authority.grantId,
    ...admissionPreviewPins(authority), documents: authority.documents, caseRevision: authority.caseRevision,
    workflowState: authority.workflowState, status: authority.status, assignmentId: authority.assignmentId });
}
async function admissionCompletion(context: WorkspaceContext, input: CommonInput,
  policy: ReturnType<typeof snapshotPolicy>, expected: AdmissionAuthority | undefined, requireAllSafe: boolean): Promise<SQL<boolean>> {
  if (!expected) accessDenied();
  const current = await inspectFactsAdmission(context, input, policy, requireAllSafe);
  if (admissionPin(current) !== admissionPin(expected)) changed('PREPARATION_FACTS_CHANGED');
  const { enrollment } = current;
  const assignment = current.assignmentId === null ? sql`NOT EXISTS (
    SELECT 1 FROM ${preparationCase} WHERE ${preparationCase.caseId} = ${input.taxFilingCaseId}
  ) AND NOT EXISTS (SELECT 1 FROM ${preparationPickup}
    WHERE (${preparationPickup.caseId} = ${input.taxFilingCaseId} OR ${preparationPickup.workerId} = ${enrollment.workerId})
      AND ${preparationPickup.state} IN ('pending','assigned') AND ${preparationPickup.endedAt} IS NULL)`
    : sql`EXISTS (SELECT 1 FROM ${preparationPickup} JOIN ${preparationCase}
      ON ${preparationCase.caseId} = ${preparationPickup.caseId}
      WHERE ${preparationPickup.id} = ${current.assignmentId} AND ${preparationPickup.caseId} = ${input.taxFilingCaseId}
        AND ${preparationPickup.workerId} = ${enrollment.workerId}
        AND ${preparationPickup.workerRevision} = ${enrollment.membershipRevision}
        AND ${preparationPickup.state} = 'assigned' AND ${preparationPickup.endedAt} IS NULL
        AND ${preparationCase.readinessCurrent} = true AND ${preparationCase.consentCurrent} = true
        AND (${preparationCase.reviewMode} = 'delegated' OR (${preparationCase.reviewMode} = 'admin-self-review'
          AND ${enrollment.kind === 'admitted-admin'} AND ${preparationCase.operationsUserId} = ${enrollment.workerId}))
        AND ${enrollment.kind === 'enrolled-senior' ? sql`${preparationCase.scopeKey} = ${enrollment.scopeKey}` : sql`true`})`;
  return sql<boolean>`${preparationFactEligibilityPredicate(enrollment)}
    AND ${currentFormGrantPredicate(context, input, enrollment, current.grantId,
      current.status === 'ready-to-admit' || requireAllSafe ? 'check' : undefined)}
    AND ${and(...current.previewGrants.map(grant => documentPreviewGrantPredicate(grant.id, { taxFilingCaseId: input.taxFilingCaseId,
      versionId: grant.versionId, userId: context.binding.userId, membershipRevision: enrollment.membershipRevision }))) ?? sql`true`}
    AND EXISTS (SELECT 1 FROM ${taxFilingCase} WHERE ${taxFilingCase.id} = ${input.taxFilingCaseId}
      AND ${taxFilingCase.taxYear} = 2026 AND ${taxFilingCase.revision} = ${current.caseRevision}
      AND ${taxFilingCase.workflowState} = ${current.workflowState})
    AND EXISTS (SELECT 1 FROM ${taxFilingCaseIntakeReviewGrant}
      WHERE ${taxFilingCaseIntakeReviewGrant.taxFilingCaseId} = ${input.taxFilingCaseId}
        AND ${taxFilingCaseIntakeReviewGrant.reviewerUserId} = ${context.binding.userId}
        AND ${taxFilingCaseIntakeReviewGrant.membershipRevision} = ${enrollment.membershipRevision}
        AND ${taxFilingCaseIntakeReviewGrant.revokedAt} IS NULL)
    AND (${assignment}) AND ${and(...current.documents.map(({ document, safety }) =>
      current.status === 'ready-to-admit' || requireAllSafe || current.source.joint
        ? documentSafetyPredicate(input.taxFilingCaseId, document, safety)
        : documentVersionPredicate(input.taxFilingCaseId, document)))!}`;
}

/** Read-only current admission. Only the ready-to-admit branch requires Admin;
 * an existing assigned senior keeps the same facts/source admission. */
export async function readPreparationFactsAdmission(headers: Headers, value: unknown, policy?: PreparationFactsPolicy) {
  const input = parseCommon(commonEnvelope(value)), configured = snapshotPolicy(policy);
  if (!configured.mockCaseIds.includes(input.taxFilingCaseId)) accessDenied();
  let completion: AdmissionAuthority | undefined;
  return withWorkspaceActor(headers, { expectedViewer: { userId: input.expectedViewerUserId, sessionId: input.expectedViewerSessionId },
    completionCheck: context => admissionCompletion(context, input, configured, completion, false) }, async context => {
    await lockPreparationChanges(context.transaction);
    await lockTaxFilingCase(context.transaction, input.taxFilingCaseId, false);
    const authority = await inspectFactsAdmission(context, input, configured);
    completion = authority;
    return { mode: 'synthetic-rehearsal' as const, viewer: { userId: context.binding.userId, sessionId: context.binding.sessionId },
      taxFilingCaseId: input.taxFilingCaseId, submissionId: input.submissionId, sourceId: input.sourceId,
      documentVersionId: input.documentVersionId, status: authority.status, canAdmit: authority.status === 'ready-to-admit',
      expectedReviewToken: authority.source.binding.reviewToken, sourceToken: authority.source.token, assignmentId: authority.assignmentId };
  });
}
export type PreparationFactsAdmissionResult = Awaited<ReturnType<typeof readPreparationFactsAdmission>>;
export type PreparationFactsAdmissionReceipt = Readonly<{ mode: 'synthetic-rehearsal'; viewer: Readonly<{ userId: string; sessionId: string }>;
  taxFilingCaseId: string; submissionId: string; requestId: string; assignmentId: string; admittedAt: string; workflowState: 'PREP_IN_PROGRESS' }>;

/** Explicit guarded handoff to Admin self-preparation, never a read side effect. */
export async function admitPreparationFacts(headers: Headers, value: unknown, policy?: PreparationFactsPolicy): Promise<PreparationFactsAdmissionReceipt> {
  const raw = commonEnvelope(value, ['requestId', 'expectedReviewToken', 'expectedSourceToken', 'confirmed']);
  const input = parseCommon(raw), configured = snapshotPolicy(policy), requestId = uuid(raw.requestId);
  const reviewToken = token(raw.expectedReviewToken), sourceToken = token(raw.expectedSourceToken);
  if (raw.confirmed !== true) invalidInput();
  if (!configured.mockCaseIds.includes(input.taxFilingCaseId)) accessDenied();
  let completion: AdmissionAuthority | undefined;
  return withWorkspaceActor(headers, { admin: true, write: true,
    expectedViewer: { userId: input.expectedViewerUserId, sessionId: input.expectedViewerSessionId },
    completionCheck: context => admissionCompletion(context, input, configured, completion, true) }, async context => {
    await lockPreparationChanges(context.transaction);
    const filing = await lockTaxFilingCase(context.transaction, input.taxFilingCaseId, true);
    const authority = await inspectFactsAdmission(context, input, configured, true);
    if (authority.enrollment.kind !== 'admitted-admin') accessDenied();
    if (authority.source.token !== sourceToken || authority.source.binding.reviewToken !== reviewToken) changed('PREPARATION_SOURCE_CHANGED');
    const payloadHash = hash({ input, requestId, reviewToken, sourceToken, enrollment: authority.enrollment,
      grantId: authority.grantId, ...admissionPreviewPins(authority), documents: authority.documents });
    const [previous] = await context.transaction.select().from(preparationAction).where(and(
      eq(preparationAction.actorUserId, context.binding.userId), eq(preparationAction.requestId, requestId)));
    let assignmentId: string, admittedAt: Date;
    if (previous) {
      if (previous.operation !== 'admitFacts' || previous.actorSessionId !== context.binding.sessionId
        || previous.inputId !== input.taxFilingCaseId || previous.payloadHash !== payloadHash
        || authority.assignmentId !== previous.pickupId || filing.workflowState !== 'PREP_IN_PROGRESS') changed('REQUEST_KEY_REUSED');
      assignmentId = previous.pickupId; admittedAt = previous.occurredAt;
    } else {
      if (authority.status !== 'ready-to-admit' || filing.workflowState !== 'DRAFT') changed('PREPARATION_FACTS_CHANGED');
      admittedAt = await databaseNow(context.transaction); assignmentId = randomUUID();
      await context.transaction.insert(preparationCase).values({ caseId: input.taxFilingCaseId,
        scopeKey: `admin:${hash(context.binding.userId)}`, reviewMode: 'admin-self-review',
        consentCurrent: true, readinessCurrent: true, primaryApproverId: context.binding.userId,
        backupApproverId: null, operationsUserId: context.binding.userId });
      await context.transaction.insert(preparationPickup).values({ id: assignmentId, caseId: input.taxFilingCaseId,
        workerId: context.binding.userId, workerRevision: authority.enrollment.membershipRevision,
        state: 'assigned', requestedAt: admittedAt, decidedAt: admittedAt });
      const [updated] = await context.transaction.update(taxFilingCase).set({ workflowState: 'PREP_IN_PROGRESS',
        revision: filing.revision + 1, updatedAt: admittedAt }).where(and(eq(taxFilingCase.id, input.taxFilingCaseId),
        eq(taxFilingCase.revision, filing.revision), eq(taxFilingCase.workflowState, 'DRAFT'))).returning({ id: taxFilingCase.id });
      if (!updated) changed('PREPARATION_FACTS_CHANGED');
      await context.transaction.insert(preparationAction).values({ actorUserId: context.binding.userId,
        actorSessionId: context.binding.sessionId, requestId, operation: 'admitFacts', inputId: input.taxFilingCaseId,
        pickupId: assignmentId, payloadHash, occurredAt: admittedAt });
    }
    completion = await inspectFactsAdmission(context, input, configured, true);
    if (completion.assignmentId !== assignmentId) changed('PREPARATION_FACTS_CHANGED');
    return { mode: 'synthetic-rehearsal', viewer: { userId: context.binding.userId, sessionId: context.binding.sessionId },
      taxFilingCaseId: input.taxFilingCaseId, submissionId: input.submissionId, requestId, assignmentId,
      admittedAt: admittedAt.toISOString(), workflowState: 'PREP_IN_PROGRESS' };
  });
}

function activeReplacementRequestPredicate(request: PageRequestRow): SQL<boolean> {
  return sql<boolean>`(SELECT count(*) FROM ${taxFilingCaseIntakePageRequest} AS request_row
    WHERE request_row.tax_filing_case_id = ${request.taxFilingCaseId} AND NOT EXISTS (
      SELECT 1 FROM ${taxFilingCaseIntakePageResponse} AS response_row
      WHERE response_row.replacement_request_id = request_row.id AND response_row.kind = 'send')) = 1
    AND EXISTS (SELECT 1 FROM ${taxFilingCaseIntakePageRequest}
    WHERE ${taxFilingCaseIntakePageRequest.id} = ${request.id}
      AND ${taxFilingCaseIntakePageRequest.taxFilingCaseId} = ${request.taxFilingCaseId}
      AND ${taxFilingCaseIntakePageRequest.submissionId} = ${request.submissionId}
      AND ${taxFilingCaseIntakePageRequest.clientUserId} = ${request.clientUserId}
      AND ${taxFilingCaseIntakePageRequest.sourceId} = ${request.sourceId}
      AND ${taxFilingCaseIntakePageRequest.person} = 'primary'
      AND ${taxFilingCaseIntakePageRequest.formNumber} = ${request.formNumber}
      AND ${taxFilingCaseIntakePageRequest.part} = ${request.part}
      AND ${taxFilingCaseIntakePageRequest.documentId} = ${request.documentId}
      AND ${taxFilingCaseIntakePageRequest.predecessorVersionId} = ${request.predecessorVersionId}
      AND ${taxFilingCaseIntakePageRequest.expectedSourceToken} = ${request.expectedSourceToken}
      AND ${taxFilingCaseIntakePageRequest.requestingUserId} = ${request.requestingUserId}
      AND ${taxFilingCaseIntakePageRequest.requestingSessionId} = ${request.requestingSessionId}
      AND ${taxFilingCaseIntakePageRequest.membershipRevision} = ${request.membershipRevision}
      AND ${taxFilingCaseIntakePageRequest.assignmentId} = ${request.assignmentId}
      AND ${taxFilingCaseIntakePageRequest.grantId} = ${request.grantId}
      AND ${taxFilingCaseIntakePageRequest.commandId} = ${request.commandId}
      AND ${taxFilingCaseIntakePageRequest.payloadHash} = ${request.payloadHash}
      AND ${taxFilingCaseIntakePageRequest.instruction} = ${request.instruction}
      AND ${taxFilingCaseIntakePageRequest.requestedAt} = ${request.requestedAt}
      AND ${taxFilingCaseIntakePageRequest.interruptedWorkflowState} = 'PREP_IN_PROGRESS'
      AND ${replacementClientPredicate(request.taxFilingCaseId, request.clientUserId)}
      AND NOT EXISTS (SELECT 1 FROM ${taxFilingCaseIntakePageResponse}
        WHERE ${taxFilingCaseIntakePageResponse.replacementRequestId} = ${request.id}
          AND ${taxFilingCaseIntakePageResponse.kind} = 'send'))`;
}

function replacementClientPredicate(caseId: string, userId: string): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${taxFilingCase}
    JOIN ${taxFilingCaseClientAccess} ON ${taxFilingCaseClientAccess.taxFilingCaseId} = ${taxFilingCase.id}
    WHERE ${taxFilingCase.id} = ${caseId} AND ${taxFilingCase.createdByUserId} = ${userId}
      AND ${taxFilingCaseClientAccess.userId} = ${userId} AND ${taxFilingCaseClientAccess.revokedAt} IS NULL)`;
}

function replacementRequestReceipt(request: PageRequestRow): PreparationFactReplacementRequestReceipt {
  if (!isGuidedDocumentPart(request.part) || !Number.isFinite(request.requestedAt.getTime())) {
    throw new APIError('SERVICE_UNAVAILABLE', { code: 'PREPARATION_FACTS_UNAVAILABLE' });
  }
  return { replacementRequestId: request.id, taxFilingCaseId: request.taxFilingCaseId,
    submissionId: request.submissionId, sourceId: request.sourceId, formNumber: request.formNumber, part: request.part,
    pageDocumentVersionId: request.predecessorVersionId, requestedAt: request.requestedAt.toISOString(),
    status: 'requested', workflowState: 'CLIENT_ACTION_REQUIRED' };
}

function parseReplacementCommand(value: unknown) {
  const raw = commonEnvelope(value, ['expectedSourceToken', 'pageDocumentVersionId', 'requestId', 'instruction']);
  return { input: parseCommon(raw), requestId: uuid(raw.requestId), expectedSourceToken: token(raw.expectedSourceToken),
    pageDocumentVersionId: opaque(raw.pageDocumentVersionId), instruction: boundedText(raw.instruction, 1024) };
}

function openPageRequest(caseId: string) {
  return and(eq(taxFilingCaseIntakePageRequest.taxFilingCaseId, caseId), sql`NOT EXISTS (
    SELECT 1 FROM ${taxFilingCaseIntakePageResponse}
    WHERE ${taxFilingCaseIntakePageResponse.replacementRequestId} = ${taxFilingCaseIntakePageRequest.id}
      AND ${taxFilingCaseIntakePageResponse.kind} = 'send')`)!;
}

/** Both routes pin their own source and permissions before appending the same
 * request and pausing the locked case. A retry never queues another notice. */
async function savePageRequest(context: WorkspaceContext, command: ReturnType<typeof parseReplacementCommand>,
  binding: Readonly<{ filing: Awaited<ReturnType<typeof lockTaxFilingCase>>; enrollment: PreparationFactEnrollment;
    assignmentId: string; grantId: string; previewGrantId: string; clientUserId: string; document: GuidedDocumentReceipt;
    notice?: PreparationFactsPolicy['replacementNotice']; beforeInsert: () => Promise<unknown> }>): Promise<PageRequestRow> {
  const { input, requestId, expectedSourceToken, pageDocumentVersionId, instruction } = command;
  const { filing, enrollment, assignmentId, grantId, previewGrantId, clientUserId, document, notice, beforeInsert } = binding;
  const { workflowState } = filing;
  const payloadHash = hash({ input, requestId, expectedSourceToken, pageDocumentVersionId, instruction,
    enrollment, assignmentId, grantId, previewGrantId });
  const previous = await context.transaction.select().from(taxFilingCaseIntakePageRequest).where(and(
    eq(taxFilingCaseIntakePageRequest.requestingUserId, context.binding.userId),
    eq(taxFilingCaseIntakePageRequest.commandId, requestId))).limit(2);
  if (previous.length > 1) changed('REQUEST_KEY_REUSED');
  let request: PageRequestRow;
  if (previous.length) {
    request = previous[0];
    if (workflowState !== 'CLIENT_ACTION_REQUIRED' || request.payloadHash !== payloadHash
      || request.taxFilingCaseId !== input.taxFilingCaseId || request.submissionId !== input.submissionId
      || request.clientUserId !== clientUserId || request.sourceId !== input.sourceId || request.person !== 'primary'
      || request.formNumber !== (input.formNumber ?? 1) || request.part !== document.part
      || request.documentId !== document.receipt.documentId || request.predecessorVersionId !== pageDocumentVersionId
      || request.expectedSourceToken !== expectedSourceToken || request.requestingSessionId !== context.binding.sessionId
      || request.membershipRevision !== enrollment.membershipRevision || request.assignmentId !== assignmentId
      || request.grantId !== grantId || request.instruction !== instruction
      || request.interruptedWorkflowState !== 'PREP_IN_PROGRESS') changed('REQUEST_KEY_REUSED');
    const completed = await context.transaction.select({ requestId: taxFilingCaseIntakePageResponse.replacementRequestId })
      .from(taxFilingCaseIntakePageResponse).where(and(
        eq(taxFilingCaseIntakePageResponse.replacementRequestId, request.id), eq(taxFilingCaseIntakePageResponse.kind, 'send'))).limit(1);
    if (completed.length) changed('PREPARATION_FACTS_CHANGED');
  } else {
    if (workflowState !== 'PREP_IN_PROGRESS') changed('PREPARATION_FACTS_CHANGED');
    const open = await context.transaction.select({ id: taxFilingCaseIntakePageRequest.id }).from(taxFilingCaseIntakePageRequest)
      .where(openPageRequest(input.taxFilingCaseId)).limit(1);
    if (open.length) changed('PREPARATION_FACTS_CHANGED');
    const requestedAt = await databaseNow(context.transaction);
    await beforeInsert();
    const inserted = await context.transaction.insert(taxFilingCaseIntakePageRequest).values({ id: randomUUID(),
      taxFilingCaseId: input.taxFilingCaseId, submissionId: input.submissionId, clientUserId,
      sourceId: input.sourceId, person: 'primary', formNumber: input.formNumber ?? 1, part: document.part,
      documentId: document.receipt.documentId, predecessorVersionId: document.versionId,
      expectedSourceToken, requestingUserId: context.binding.userId, requestingSessionId: context.binding.sessionId,
      membershipRevision: enrollment.membershipRevision, assignmentId, grantId,
      instruction, commandId: requestId, payloadHash, requestedAt, interruptedWorkflowState: 'PREP_IN_PROGRESS' }).returning();
    if (inserted.length !== 1) changed('PREPARATION_FACTS_CHANGED');
    request = inserted[0];
    const updated = await context.transaction.update(taxFilingCase).set({ workflowState: 'CLIENT_ACTION_REQUIRED',
      revision: filing.revision + 1, updatedAt: requestedAt }).where(and(eq(taxFilingCase.id, input.taxFilingCaseId),
      eq(taxFilingCase.revision, filing.revision), eq(taxFilingCase.workflowState, 'PREP_IN_PROGRESS'))).returning({ id: taxFilingCase.id });
    if (updated.length !== 1) changed('PREPARATION_FACTS_CHANGED');
    if (notice && (notice.caseId === undefined || notice.caseId === request.taxFilingCaseId)) {
      const { origin, enqueue } = notice;
      const { readReplacementNoticeRecipientInTransaction } = await import('./replacement-notices');
      const recipient = await readReplacementNoticeRecipientInTransaction(context.transaction, request.taxFilingCaseId, request.clientUserId);
      if (recipient) {
        await enqueue(context.transaction, { ...recipient, origin, taxFilingCaseId: request.taxFilingCaseId, replacementRequestId: request.id });
        const confirmed = await readReplacementNoticeRecipientInTransaction(context.transaction, request.taxFilingCaseId, request.clientUserId);
        if (canonicalGuidedJson(recipient) !== canonicalGuidedJson(confirmed)) changed('PREPARATION_FACTS_CHANGED');
      }
    }
  }
  return request;
}

/** One explicit page request interrupts preparation without reopening Intake.
 * The retained request is its exact command receipt; current permission and
 * source checks precede even a response-loss retry. */
export async function requestPreparationFactReplacement(headers: Headers, value: unknown,
  policy?: PreparationFactsPolicy): Promise<PreparationFactReplacementRequestReceipt> {
  const command = parseReplacementCommand(value);
  const { input, expectedSourceToken, pageDocumentVersionId } = command, configured = snapshotPolicy(policy);
  if (!configured.replacementReceipts || !configured.mockCaseIds.includes(input.taxFilingCaseId)) accessDenied();
  let completion: Completion | undefined;
  return withWorkspaceActor(headers, { write: true,
    expectedViewer: { userId: input.expectedViewerUserId, sessionId: input.expectedViewerSessionId },
    completionCheck: context => prepareCompletion(context, input, configured, completion, 'requestReplacement') }, async context => {
    const enrollment = await readPreparationFactEnrollment(context);
    const filing = await lockTaxFilingCase(context.transaction, input.taxFilingCaseId, true);
    if (filing.workflowState !== 'PREP_IN_PROGRESS' && filing.workflowState !== 'CLIENT_ACTION_REQUIRED') changed('PREPARATION_FACTS_CHANGED');
    const workflowState = filing.workflowState;
    const assignment = await assertPreparationFactAssignment(context, input.taxFilingCaseId, enrollment, workflowState);
    await assertIntakeReviewGrant(context, [input.taxFilingCaseId]);
    const grant = await formGrant(context, input, 'requestReplacement', enrollment, configured.replacementReceipts);
    const source = await sourceBinding(context, input, configured);
    if (source.joint) accessDenied();
    if (source.token !== expectedSourceToken) changed('PREPARATION_SOURCE_CHANGED');
    // This first request slice requires an explicitly selected submitted page
    // set. A legacy full-draft package is not reopened or guessed at.
    if (!source.selectedPackage) changed('PREPARATION_SOURCE_UNAVAILABLE');
    const [client] = await context.transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
      .where(and(eq(taxFilingCase.id, input.taxFilingCaseId), replacementClientPredicate(input.taxFilingCaseId, source.clientUserId)));
    if (!client) accessDenied();
    const selected = source.pages.find(member => member.document.versionId === pageDocumentVersionId);
    if (!selected || selected.safety.preview?.pageCount !== 1
      || !/^(whole|page-([1-9]|1[0-9]|20))$/.test(selected.document.part)) accessDenied();
    if (!preservesRequestedPageOrder(source, selected.document)) changed('PREPARATION_SOURCE_UNAVAILABLE');
    const preview = await readDocumentPreviewGrant(context.transaction, { taxFilingCaseId: input.taxFilingCaseId,
      versionId: pageDocumentVersionId, userId: context.binding.userId, membershipRevision: enrollment.membershipRevision });
    const expected = { assignmentId: assignment.assignmentId, grantId: grant.id, sourceToken: source.token };
    const request = await savePageRequest(context, command, { filing, enrollment, ...assignment, grantId: grant.id,
      previewGrantId: preview.id, clientUserId: source.clientUserId, document: selected.document, notice: configured.replacementNotice,
      beforeInsert: () => finalAuthority(context, input, configured, enrollment, expected, 'requestReplacement', true, workflowState) });
    completion = { enrollment, expected, source, requiresSafe: true, workflowState: 'CLIENT_ACTION_REQUIRED',
      replacement: { request, previewGrantId: preview.id } };
    await finalAuthority(context, input, configured, enrollment, expected, 'requestReplacement', true, 'CLIENT_ACTION_REQUIRED');
    return replacementRequestReceipt(request);
  });
}

/** Synthetic-only review service; its read result contains trusted safety metadata,
 * never original bytes or an unguarded preview URL. Protected preview remains in
 * the owning safety service; review grants add no export/signing/release authority. */
export async function readPreparationFacts(headers: Headers, value: unknown, policy?: PreparationFactsPolicy) {
  const input = parseCommon(commonEnvelope(value)), configured = snapshotPolicy(policy);
  if (!configured.mockCaseIds.includes(input.taxFilingCaseId)) accessDenied();
  let completion: Completion | undefined;
  let offeredApproval: 'approve' | undefined;
  return withWorkspaceActor(headers, { expectedViewer: { userId: input.expectedViewerUserId, sessionId: input.expectedViewerSessionId },
    completionCheck: context => prepareCompletion(context, input, configured, completion, offeredApproval) }, async context => {
    const enrollment = await readPreparationFactEnrollment(context);
    await lockTaxFilingCase(context.transaction, input.taxFilingCaseId, false);
    const assignment = await assertPreparationFactAssignment(context, input.taxFilingCaseId, enrollment);
    const grant = await formGrant(context, input, undefined, undefined, configured.replacementReceipts);
    const source = await sourceBinding(context, input, configured, false);
    const latest = await latestReview(context, input.taxFilingCaseId, source.formKey);
    const evidence = latest ? parseEvidence(latest.observations) : null;
    const canApproveObservedBox10 = Boolean(grant.canApprove && latest && evidence && latest.sourceToken === source.token
      && latest.action !== 'approve' && (evidence.corrected ?? evidence.checked).box10.state !== 'blank'
      && source.pages.every(({ safety }) => safety.status === 'safe' && safety.preview)
      && canApproveReadings(evidence, enrollment, latest));
    offeredApproval = canApproveObservedBox10 ? 'approve' : undefined;
    completion = { enrollment, expected: { assignmentId: assignment.assignmentId, grantId: grant.id, sourceToken: source.token }, source,
      requiresSafe: source.joint || canApproveObservedBox10 };
    // The Workspace completion guard rechecks this source and authority before releasing the result.
    return { mode: 'synthetic-rehearsal' as const, viewer: { userId: context.binding.userId, sessionId: context.binding.sessionId },
      authorityToken: hash({ viewer: { userId: context.binding.userId, sessionId: context.binding.sessionId },
        grantId: grant.id, enrollment, assignmentId: assignment.assignmentId, policyVersion }),
      capabilities: { canCheck: grant.canRecord, canCorrect: grant.canCorrect, canApprove: grant.canApprove,
        ...(canApproveObservedBox10 ? { canApproveObservedBox10: true as const } : {}),
        ...(!source.joint && grant.canRequestReplacement && source.pages.some(({ document, safety }) => safety.preview?.pageCount === 1
          && preservesRequestedPageOrder(source, document)) ? { canRequestReplacement: true as const } : {}) },
      safety: source.binding.safety,
      source: { token: source.token, binding: source.binding }, revision: latest?.revision ?? 0,
      review: latest ? { id: latest.id, action: latest.action, revision: latest.revision, sourceToken: latest.sourceToken,
        current: latest.sourceToken === source.token, approved: latest.action === 'approve' && latest.sourceToken === source.token,
        observations: evidence, correctionReason: evidence?.correctionReason ?? null, actorUserId: latest.actorUserId,
        occurredAt: latest.occurredAt.toISOString() } : null };
  });
}

/** Shared UI contract; capabilities are current exact form grants, not role labels. */
export type PreparationFactsResult = Awaited<ReturnType<typeof readPreparationFacts>>;

type AssignedPackageInput = Pick<CommonInput, 'taxFilingCaseId' | 'submissionId' | 'expectedViewerUserId' | 'expectedViewerSessionId'>;
type PackageAccess = Readonly<{ enrollment: PreparationFactEnrollment; assignmentId: string; reviewGrantId: string }>;

function previewAuthority({ userId, sessionId }: WorkspaceContext['binding'],
  { enrollment, assignmentId, reviewGrantId }: PackageAccess, previewGrantId: string, formGrantId: string | null = null) {
  if (!userId || !sessionId || enrollment?.workerId !== userId || !assignmentId || !reviewGrantId || !previewGrantId) accessDenied();
  return { userId, sessionId, enrollment, assignmentId, reviewGrantId, previewGrantId, formGrantId, policyVersion };
}

// Keep access and the exact requested page independent of changing package and safety evidence.
function previewProof(binding: WorkspaceContext['binding'], { taxFilingCaseId, submissionId }: AssignedPackageInput,
  access: PackageAccess, previewGrantId: string, file: { document: GuidedDocumentReceipt; previewId: string; page: number;
    requestId?: string | null; tag?: AttachmentTag | 'w2' }, formGrantId?: string) {
  return { authorityToken: hash(previewAuthority(binding, access, previewGrantId, formGrantId)),
    documentToken: hash({ taxFilingCaseId, submissionId, ...file }) };
}

/** Resolve the request credential once. Each invocation still uses a fresh
 * locked admission, and the HTTP handler compares the exact evidence across I/O. */
export function createPreparationDocumentPreviewAdmission(headers: Headers, value: unknown, policy?: PreparationFactsPolicy) {
  const hasPageVersion = value && typeof value === 'object' && Object.hasOwn(value, 'pageDocumentVersionId');
  const raw = commonEnvelope(value, [...(hasPageVersion ? ['pageDocumentVersionId'] : []), 'previewId', 'page']);
  const input = parseCommon(raw), configured = snapshotPolicy(policy), previewId = uuid(raw.previewId);
  const page = raw.page, pageVersionId = hasPageVersion ? opaque(raw.pageDocumentVersionId) : input.documentVersionId;
  if (!configured.mockCaseIds.includes(input.taxFilingCaseId)) accessDenied();
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > 20) invalidInput();
  const expectedViewer = { userId: input.expectedViewerUserId, sessionId: input.expectedViewerSessionId };
  const requestHeaders = new Headers(headers);
  let nativeBinding: ReturnType<typeof resolveCurrentSession> | undefined;
  return async () => {
    const binding = await (nativeBinding ??= resolveCurrentSession(requestHeaders));
    return withBoundWorkspaceSessionRead(binding, async ({ transaction, session }) => {
      const initial = session.initialStatus;
      const status = initial?.reason === null && (initial.state === 'active' || initial.state === 'warning')
        ? initial : await session.assertCurrent();
      const membership = await lockPreviewMembershipAndAdminCaseForRead(transaction, binding, input.taxFilingCaseId,
        status, session.lockAndAssertCurrent);
      const context = { transaction, binding, membership };
      const enrollment = await readGuardedPreparationFactEnrollment(context);
      if (membership.role === 'staff') {
        await lockTaxFilingCase(transaction, input.taxFilingCaseId, false, session.lockAndAssertCurrent);
      }
      // Read the saved source in a fresh statement after the Case lock and clock check.
      const pinned = await readPreparationPreviewSource(context, input.taxFilingCaseId, input.submissionId, {
        assignmentId: preparationFactAssignmentId(context, input.taxFilingCaseId, enrollment), formGrantId: previewFormGrantId(context, input),
      });
      const { assignmentId, formGrantId, reviewGrantId } = pinned;
      const { source, evidence } = await projectSourceBinding(input, configured, pinned,
        files => readPreparationDocumentPreviewEvidence(transaction, input.taxFilingCaseId, files, {
          versionId: pageVersionId, previewId, page, userId: binding.userId, membershipRevision: enrollment.membershipRevision,
        }));
      const selected = source.pages.find(member => member.document.versionId === pageVersionId);
      if (!selected || selected.safety.preview?.id !== previewId) accessDenied();
      const { derivative, previewGrantId } = evidence.readPreview();
      const completion = { enrollment, reviewGrantId, source, requiresSafe: true,
        expected: { assignmentId, grantId: formGrantId, sourceToken: source.token } };
      await session.assertCurrent(sql<boolean>`(${factCompletionPredicate(context, input, completion)}) AND (${documentPreviewGrantPredicate(previewGrantId, {
        taxFilingCaseId: input.taxFilingCaseId, versionId: pageVersionId,
        userId: binding.userId, membershipRevision: enrollment.membershipRevision })})`);
      return { derivative, sourceToken: source.token, ...previewProof(binding, input,
        { enrollment, assignmentId, reviewGrantId }, previewGrantId, { document: selected.document, previewId, page }, formGrantId) };
    }, expectedViewer);
  };
}

export async function readPreparationDocumentPreviewMetadata(headers: Headers, value: unknown, policy?: PreparationFactsPolicy) {
  return createPreparationDocumentPreviewAdmission(headers, value, policy)();
}

/** A 1099 uses the saved form ID and its own preview permission.
 * Its screen number, payer and linked business name are for display. */
type Submitted1099Input = AssignedPackageInput & Pick<CommonInput, 'sourceId' | 'documentVersionId'>;
type Submitted1099Access = PackageAccess & Readonly<{
  previewGrantId: string; document: GuidedDocumentReceipt; safety: IntakeDocumentSafety; sourceToken: string;
}>;

function submitted1099Input(value: unknown, preview = false) {
  const raw = exact(value, [...commonKeys, ...(preview ? ['previewId', 'page'] : [])]);
  const input = { taxFilingCaseId: uuid(raw.taxFilingCaseId), submissionId: uuid(raw.submissionId),
    sourceId: uuid(raw.sourceId), documentVersionId: uuid(raw.documentVersionId),
    expectedViewerUserId: accountId(raw.expectedViewerUserId), expectedViewerSessionId: accountId(raw.expectedViewerSessionId) };
  return { raw, input };
}

async function readCurrentAssignedPackage(context: WorkspaceContext, input: AssignedPackageInput) {
  const enrollment = await readPreparationFactEnrollment(context);
  await lockTaxFilingCase(context.transaction, input.taxFilingCaseId, false);
  const assignment = await assertPreparationFactAssignment(context, input.taxFilingCaseId, enrollment);
  const { submission, selection, reviewGrantId } = await readPreparationIntakeSubmissionInTransaction(context,
    input.taxFilingCaseId, input.submissionId);
  const submitted = submission.review;
  const current = await readPreparationIntakeInTransaction(context.transaction, input.taxFilingCaseId);
  const selectedRow = await readLatestIntakeRuleSelection(context.transaction, input.taxFilingCaseId);
  const selected = selectedRow ? projectIntakeRuleSelection(selectedRow) : null;
  // A historical submission remains a readable record, but byte release of
  // a selected current document uses the exact current saved package proof.
  if (!selected || current.taxYear !== 2026 || current.revision !== submitted.revision
    || typeof submitted.draftFilesHash !== 'string' || !/^[a-f0-9]{64}$/.test(submitted.draftFilesHash)
    || canonicalGuidedJson(current.answers) !== canonicalGuidedJson(submitted.answers)
    || !submissionFilesMatchDraft(current.documentReceipts ?? [], submitted.files, submitted.draftFilesHash)
    || canonicalGuidedJson(selected) !== canonicalGuidedJson(selection)) changed('PREPARATION_SOURCE_CHANGED');
  if (submitted.gates.some(gate => gate.status !== 'ready') || submitted.requirements.some(item => item.status !== 'complete')) {
    changed('PREPARATION_SOURCE_UNAVAILABLE');
  }
  return { enrollment, assignmentId: assignment.assignmentId, reviewGrantId, submitted };
}

async function submitted1099Access(context: WorkspaceContext, input: Submitted1099Input): Promise<Submitted1099Access> {
  const { enrollment, assignmentId, reviewGrantId, submitted } = await readCurrentAssignedPackage(context, input);
  const candidates = submitted.files.filter(file => file.versionId === input.documentVersionId);
  if (candidates.length !== 1) accessDenied();
  const document = candidates[0];
  if (document.kind !== 'support' || document.owner !== 'primary' || document.uploadedBy !== 'primary'
    || document.formNumber !== 1 || document.part !== 'whole' || document.source?.type !== 'form1099'
    || document.source.record !== '1099' || document.source.id !== input.sourceId || document.source.personId !== undefined) accessDenied();
  const definitions = getGuidedDocumentRequirements(submitted.answers).filter(requirement => requirement.kind === 'form1099'
    && requirement.source.id === input.sourceId && requirement.source.record === '1099' && requirement.source.personId === undefined);
  if (definitions.length !== 1) accessDenied();
  const requirements = submitted.requirements.filter(requirement => requirement.id === definitions[0].id
    && requirement.kind === 'form1099' && requirement.sourceId === input.sourceId && !requirement.source?.personId);
  if (requirements.length !== 1 || !requirements[0].versionIds.includes(document.versionId)) accessDenied();
  const [safety] = await readDocumentSafety(context.transaction, input.taxFilingCaseId, [document]);
  if (!safety || safety.current !== true || safety.status !== 'safe' || safety.reason !== null || !safety.preview) accessDenied();
  const preview = await readDocumentPreviewGrant(context.transaction, { taxFilingCaseId: input.taxFilingCaseId,
    versionId: document.versionId, userId: context.binding.userId, membershipRevision: enrollment.membershipRevision });
  const sourceToken = hash({ taxFilingCaseId: input.taxFilingCaseId, submissionId: input.submissionId, reviewToken: submitted.reviewToken,
    sourceId: input.sourceId, document, safety });
  return { enrollment, assignmentId, reviewGrantId, previewGrantId: preview.id, document, safety, sourceToken };
}

function withSubmitted1099<Result>(headers: Headers, input: Submitted1099Input, policy: PreparationFactsPolicy | undefined,
  work: (context: WorkspaceContext, access: Submitted1099Access) => Promise<Result>): Promise<Result> {
  const configured = snapshotPolicy(policy);
  if (!configured.mockCaseIds.includes(input.taxFilingCaseId)) accessDenied();
  let completion: Submitted1099Access | undefined;
  return withWorkspaceActor(headers, {
    expectedViewer: { userId: input.expectedViewerUserId, sessionId: input.expectedViewerSessionId },
    completionCheck: async context => {
      if (!completion) accessDenied();
      const { enrollment, assignmentId, previewGrantId, document, safety } = completion;
      await context.assertLive();
      const assignment = await assertPreparationFactAssignment(context, input.taxFilingCaseId, enrollment);
      if (assignment.assignmentId !== assignmentId) accessDenied();
      const [reviewGrant] = await assertIntakeReviewGrant(context, [input.taxFilingCaseId]);
      if (reviewGrant.id !== completion.reviewGrantId) accessDenied();
      const preview = await readDocumentPreviewGrant(context.transaction, { taxFilingCaseId: input.taxFilingCaseId,
        versionId: document.versionId, userId: context.binding.userId, membershipRevision: enrollment.membershipRevision });
      if (preview.id !== previewGrantId) accessDenied();
      // Case and user locks protect the saved package/assignment across waits.
      // Native policy and the real expiry of safety and preview are sampled
      // together in the final statement. The handler repeats it after byte I/O.
      return sql<boolean>`${assignedIntakePackagePredicate(context, input.taxFilingCaseId, enrollment, assignmentId, undefined, completion.reviewGrantId)}
        AND ${documentSafetyPredicate(input.taxFilingCaseId, document, safety)}
        AND ${documentPreviewGrantPredicate(previewGrantId, { taxFilingCaseId: input.taxFilingCaseId,
          versionId: document.versionId, userId: context.binding.userId, membershipRevision: enrollment.membershipRevision })}`;
    },
  }, async context => {
    const access = await submitted1099Access(context, input);
    completion = access;
    return work(context, access);
  });
}

export async function readSubmitted1099(headers: Headers, value: unknown, policy?: PreparationFactsPolicy) {
  const { input } = submitted1099Input(value);
  return withSubmitted1099(headers, input, policy, async (context, access) => ({
    viewer: { userId: context.binding.userId, sessionId: context.binding.sessionId },
    taxFilingCaseId: input.taxFilingCaseId, submissionId: input.submissionId, sourceId: input.sourceId,
    documentVersionId: input.documentVersionId, safety: access.safety,
    // The client invalidates its open page on either an access or a source change.
    authorityToken: hash({ access: previewAuthority(context.binding, access, access.previewGrantId), source: access.sourceToken }),
  }));
}

export type Submitted1099Result = Awaited<ReturnType<typeof readSubmitted1099>>;

export async function readSubmitted1099PreviewMetadata(headers: Headers, value: unknown, policy?: PreparationFactsPolicy) {
  const { input, raw } = submitted1099Input(value, true), previewId = uuid(raw.previewId), page = raw.page;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > 20) invalidInput();
  return withSubmitted1099(headers, input, policy, async (context, access) => {
    if (access.safety.preview?.id !== previewId || page > access.safety.preview.pageCount) accessDenied();
    const derivative = await readDocumentDerivative(context.transaction, input.taxFilingCaseId, access.document, access.safety, page);
    return { derivative, sourceToken: access.sourceToken, ...previewProof(context.binding, input, access,
      access.previewGrantId, { document: access.document, previewId, page }) };
  });
}

function attachmentInput(value: unknown, preview = false) {
  const raw = exact(value, ['taxFilingCaseId', 'submissionId', 'expectedViewerUserId', 'expectedViewerSessionId',
    ...(preview ? ['versionId', 'previewId', 'page'] : [])]);
  const input: AssignedPackageInput = { taxFilingCaseId: uuid(raw.taxFilingCaseId), submissionId: uuid(raw.submissionId),
    expectedViewerUserId: accountId(raw.expectedViewerUserId), expectedViewerSessionId: accountId(raw.expectedViewerSessionId) };
  return { input, raw };
}

type AssignedIntakeReview = Awaited<ReturnType<typeof readCurrentAssignedPackage>>['submitted'];

function businessAttachments(submitted: AssignedIntakeReview): readonly PreparationAttachment[] {
  const definitions = getGuidedDocumentRequirements(submitted.answers);
  return submitted.files.flatMap(document => {
    const source = document.source;
    if (document.kind !== 'support' || document.owner !== 'primary' || document.uploadedBy !== 'primary'
      || document.formNumber !== 1 || document.part !== 'whole' || source?.type !== 'business' || source.personId !== undefined) return [];
    const definition = definitions.find(candidate => candidate.source.type === 'business' && candidate.source.id === source.id
      && candidate.source.record === source.record && candidate.source.personId === undefined);
    if (!definition || (definition.kind !== 'business-income' && definition.kind !== 'business-expenses')) return [];
    const selected = submitted.requirements.find(requirement => requirement.id === definition.id
      && requirement.kind === definition.kind && requirement.sourceId === source.id && requirement.status === 'complete'
      && requirement.versionIds.includes(document.versionId));
    return selected ? [{ tag: definition.kind, document }] : [];
  });
}

type AttachmentAccess = Awaited<ReturnType<typeof readCurrentAssignedPackage>> & Readonly<{
  saved: readonly (PreparationAttachment | Readonly<{ tag: 'w2'; document: GuidedDocumentReceipt }>)[];
  requested: Awaited<ReturnType<ReadRequestedAttachments>>;
  filing?: Awaited<ReturnType<typeof lockTaxFilingCase>>;
}>;
type PreparationAttachmentsPolicy = PreparationFactsPolicy
  | (OrdinaryPreparationPickupPolicy & Pick<PreparationFactsPolicy, 'readRequestedAttachments'>
    & { jointReplacement?: JointReplacementRuntime });

const requestedAttachmentReadColumns = [taxFilingCaseFileRequest, taxFilingCaseFileRequestSlot].map(table =>
  sql`(${getTableName(table)}, ${sql.param(Object.values(getTableColumns(table)).map(column => column.name))}::text[])`);

/** Optional request tables use column grants. Keep the saved worksheet usable
 * on deployments that have never installed the request-reader permissions. */
async function canReadRequestedAttachments(transaction: TaxFilingCaseTransaction) {
  const [row] = (await transaction.execute(sql<{ readable: boolean }>`
    SELECT NOT EXISTS (
      SELECT 1 FROM (VALUES ${sql.join(requestedAttachmentReadColumns, sql`, `)}) AS required(table_name, columns)
      CROSS JOIN LATERAL unnest(required.columns) AS required_column(name)
      LEFT JOIN pg_catalog.pg_attribute AS attribute
        ON attribute.attrelid = pg_catalog.to_regclass('public.' || required.table_name)
        AND attribute.attname = required_column.name AND attribute.attnum > 0 AND NOT attribute.attisdropped
      WHERE NOT COALESCE(pg_catalog.has_column_privilege(attribute.attrelid, attribute.attnum, 'SELECT'), false)
    ) AS readable`)).rows;
  return row?.readable === true;
}

function ordinaryW2Attachments(submitted: AssignedIntakeReview): AttachmentAccess['saved'] {
  const files = orderedGuidedW2FormFiles(submitted.files);
  if (!files || files.some(file => file.owner !== 'primary' || file.uploadedBy !== 'primary' || file.source?.personId !== undefined
    || file.formNumber !== 1)) accessDenied();
  const requirements = submitted.requirements.filter(item => item.kind === 'w2' && item.status === 'complete'
    && item.sourceId === files[0].source?.id && files.every(file => item.versionIds.includes(file.versionId)));
  if (requirements.length !== 1) accessDenied();
  return files.map(document => ({ tag: 'w2', document }));
}

function ordinaryReplacementParent(input: AssignedPackageInput, policy: OrdinaryPreparationPickupPolicy,
  replacement: JointReplacementRuntime) {
  return !!policy.approvalId && policy.approvalId === replacement.approvalId
    && (policy.developmentCaseId === undefined || policy.developmentCaseId === input.taxFilingCaseId)
    && input.taxFilingCaseId === replacement.scope.taxFilingCaseId && input.submissionId === replacement.scope.submissionId;
}

function ordinaryReplacementPage(review: AssignedIntakeReview, files: AttachmentAccess['saved'],
  { documentVersionId, sourceId }: JointReplacementRuntime['scope']) {
  const document = files[0]?.document;
  if (review.answers.filingStatus === 'marriedFilingJointly' && review.answers.residenceState === 'TX'
    && files.length === 1 && files[0].tag === 'w2' && document?.part === 'whole'
    && document.versionId === documentVersionId && document.source?.id === sourceId) return document;
}

// The shared assignment check also admits pilot self-review. A founder on an
// ordinary case must be named on the delegated case and its original release.
function ordinaryFounderAssignment(caseId: string, enrollment: PreparationFactEnrollment) {
  if (enrollment.kind === 'admitted-admin') return sql<boolean>`EXISTS (
    SELECT 1 FROM ${preparationCase} WHERE ${preparationCase.caseId} = ${caseId}
      AND ${ordinaryPreparationCaseScope(enrollment)})`;
}

/** A joint correction is limited to the approved primary's single original
 * W-2. The saved Review token identifies the immutable parent package. */
export function requestOrdinaryPreparationReplacement(headers: Headers, value: unknown, policy: OrdinaryPreparationPickupPolicy,
  replacement: JointReplacementRuntime, notice?: PreparationFactsPolicy['replacementNotice']) {
  const command = parseReplacementCommand(value);
  const { input, expectedSourceToken, pageDocumentVersionId } = command;
  const { taxFilingCaseId, submissionId, sourceId, documentVersionId } = input;
  const { scope } = replacement;
  if (!ordinaryReplacementParent(input, policy, replacement) || sourceId !== scope.sourceId || input.formNumber !== undefined
    || documentVersionId !== scope.documentVersionId || pageDocumentVersionId !== documentVersionId) accessDenied();
  let completion: SQL<boolean> | undefined;
  return withWorkspaceActor(headers, { write: true,
    expectedViewer: { userId: input.expectedViewerUserId, sessionId: input.expectedViewerSessionId },
    completionCheck: async () => {
      if (!completion) accessDenied();
      return completion;
    },
  }, async context => {
    const enrollment = await readPreparationFactEnrollment(context);
    const { transaction } = context;
    const filing = await lockTaxFilingCase(transaction, taxFilingCaseId, true);
    const { workflowState } = filing;
    if (workflowState !== 'PREP_IN_PROGRESS' && workflowState !== 'CLIENT_ACTION_REQUIRED') changed('PREPARATION_FACTS_CHANGED');
    const { assignmentId } = await assertPreparationFactAssignment(context, taxFilingCaseId, enrollment, workflowState);
    const { submission: { review }, reviewGrantId } = await readPreparationIntakeSubmissionInTransaction(context,
      taxFilingCaseId, submissionId, { ordinaryCaseId: taxFilingCaseId, assignmentId });
    const grant = await formGrant(context, input, 'requestReplacement', enrollment, true);
    const document = ordinaryReplacementPage(review, ordinaryW2Attachments(review), scope);
    if (!document) accessDenied();
    if (review.reviewToken !== expectedSourceToken) changed('PREPARATION_SOURCE_CHANGED');
    const [safety] = await readDocumentSafety(transaction, taxFilingCaseId, [document]);
    if (!safety?.current || safety.status !== 'safe' || safety.preview?.pageCount !== 1) accessDenied();
    const previewScope = { taxFilingCaseId, versionId: documentVersionId, userId: context.binding.userId,
      membershipRevision: enrollment.membershipRevision };
    const preview = await readDocumentPreviewGrant(transaction, previewScope);
    const permissions = and(ordinaryFounderAssignment(taxFilingCaseId, enrollment),
      currentFormGrantPredicate(context, input, enrollment, grant.id, 'requestReplacement'),
      documentSafetyPredicate(taxFilingCaseId, document, safety), documentPreviewGrantPredicate(preview.id, previewScope));
    const assignment = (state: 'PREP_IN_PROGRESS' | 'CLIENT_ACTION_REQUIRED') =>
      assignedIntakePackagePredicate(context, taxFilingCaseId, enrollment, assignmentId, state, reviewGrantId);
    const parent = policy.currentCaseAuthority(transaction, taxFilingCaseId, submissionId);
    const request = await savePageRequest(context, command, { filing, enrollment, assignmentId, grantId: grant.id,
      previewGrantId: preview.id, clientUserId: review.viewerUserId, document,
      notice: notice?.caseId === taxFilingCaseId ? notice : undefined,
      beforeInsert: async () => {
        await context.assertLive();
        const [row] = (await transaction.execute(sql`SELECT ${and(parent, assignment('PREP_IN_PROGRESS'), permissions)} AS admitted`)).rows;
        if (row?.admitted !== true) accessDenied();
      } });
    completion = sql<boolean>`${and(assignment('CLIENT_ACTION_REQUIRED'), permissions, activeReplacementRequestPredicate(request),
      replacement.authority('requested', request.id))}`;
    return replacementRequestReceipt(request);
  });
}

/** A worksheet receives only its current assigned package and its own requests.
 * The optional request lookup shares these native locks and adds no authority. */
function withPreparationAttachments<Result>(headers: Headers, input: AssignedPackageInput, policy: PreparationAttachmentsPolicy | undefined,
  work: (context: WorkspaceContext, access: AttachmentAccess) => Promise<{ result: Result; proofs: readonly SQL<boolean>[] }>,
  write = false): Promise<Result> {
  const { taxFilingCaseId, submissionId } = input;
  const ordinary = policy && 'currentCaseAuthority' in policy ? policy : undefined;
  const practice = policy && 'mockCaseIds' in policy ? snapshotPolicy(policy) : undefined;
  if (ordinary?.developmentCaseId !== undefined && ordinary.developmentCaseId !== taxFilingCaseId) accessDenied();
  if (!ordinary && !practice?.mockCaseIds.includes(taxFilingCaseId)) accessDenied();
  let completion: SQL<boolean> | undefined;
  return withWorkspaceActor(headers, {
    expectedViewer: { userId: input.expectedViewerUserId, sessionId: input.expectedViewerSessionId },
    completionCheck: async () => {
      if (!completion) accessDenied();
      return completion;
    },
  }, async context => {
    if (ordinary) {
      const enrollment = await readGuardedPreparationFactEnrollment(context);
      const filing = await lockTaxFilingCase(context.transaction, taxFilingCaseId, write);
      const { assignmentId } = await assertPreparationFactAssignment(context, taxFilingCaseId, enrollment);
      const founder = ordinaryFounderAssignment(taxFilingCaseId, enrollment);
      const replacement = !write && ordinary.jointReplacement;
      const child = replacement && replacement.scope.taxFilingCaseId === taxFilingCaseId
        && replacement.scope.submissionId !== submissionId;
      if (child && (!ordinary.approvalId || ordinary.approvalId !== replacement.approvalId)) accessDenied();
      const packageAuthority = child ? replacement.authority('sent', undefined, submissionId)
        : ordinary.currentCaseAuthority(context.transaction, taxFilingCaseId, submissionId);
      const currentAuthority = founder ? sql<boolean>`(${packageAuthority}) AND ${founder}` : packageAuthority;
      if (write || child || founder) {
        const [admission] = (await context.transaction.execute(sql`SELECT ${currentAuthority} AS admitted`)).rows;
        if (admission?.admitted !== true) accessDenied();
      }
      const { submission: { review: submitted }, reviewGrantId } = await readPreparationIntakeSubmissionInTransaction(context,
        taxFilingCaseId, submissionId, { ordinaryCaseId: taxFilingCaseId, assignmentId });
      const requested = !child && ordinary.readRequestedAttachments && await canReadRequestedAttachments(context.transaction)
        ? await ordinary.readRequestedAttachments(context.transaction, { taxFilingCaseId, submissionId,
          staffUserId: context.binding.userId, staffMembershipRevision: enrollment.membershipRevision, assignmentId }) : null;
      if (requested && (!requested.current || !requested.request && requested.attachments.length)) accessDenied();
      const { result, proofs } = await work(context,
        { enrollment, assignmentId, submitted, saved: ordinaryW2Attachments(submitted), requested, reviewGrantId, filing });
      completion = sql<boolean>`${and(assignedIntakePackagePredicate(context, taxFilingCaseId, enrollment, assignmentId, undefined, reviewGrantId),
        currentAuthority, requested?.current, ...proofs)}`;
      return result;
    }
    const access = await readCurrentAssignedPackage(context, input);
    const requested = await practice?.readRequestedAttachments?.(context.transaction, { taxFilingCaseId,
      submissionId, staffUserId: context.binding.userId, staffMembershipRevision: access.enrollment.membershipRevision,
      assignmentId: access.assignmentId }) ?? null;
    if (requested && !requested.request && requested.attachments.length) accessDenied();
    const { result, proofs } = await work(context, { ...access, saved: businessAttachments(access.submitted), requested });
    completion = sql<boolean>`${and(assignedIntakePackagePredicate(context, taxFilingCaseId, access.enrollment,
      access.assignmentId, undefined, access.reviewGrantId), ...proofs)}`;
    return result;
  });
}

async function ordinaryCompletenessEvidence(context: WorkspaceContext, input: CommonInput, access: AttachmentAccess,
  start = false) {
  const { taxFilingCaseId, submissionId, sourceId, documentVersionId } = input;
  const { enrollment, assignmentId, saved, filing, reviewGrantId, submitted } = access;
  if (!filing || !reviewGrantId || (filing.workflowState !== 'READY_FOR_MANUAL_PREP'
      && filing.workflowState !== (start ? 'PREP_IN_PROGRESS' : 'STAFF_REVIEW'))
    || submitted.gates.some(gate => gate.status !== 'ready') || submitted.requirements.some(item => item.status !== 'complete')) accessDenied();
  const files = saved.map(({ document }) => document);
  const first = files[0];
  if (input.formNumber !== undefined || first?.versionId !== documentVersionId || first.source?.id !== sourceId) accessDenied();
  const grant = await formGrant(context, input, 'check', enrollment);
  const viewer = { userId: context.binding.userId, sessionId: context.binding.sessionId };
  const grantScope = { taxFilingCaseId, userId: viewer.userId, membershipRevision: enrollment.membershipRevision };
  const previewGrants = await readDocumentPreviewGrants(context.transaction, { ...grantScope,
    versionIds: files.map(file => file.versionId) });
  const safetyRows = await readDocumentSafety(context.transaction, taxFilingCaseId, files);
  const safetyByVersion = new Map(safetyRows.map(safety => [safety.versionId, safety]));
  const proofs = [currentFormGrantPredicate(context, input, enrollment, grant.id, 'check')];
  for (const [index, file] of files.entries()) {
    const safety = safetyByVersion.get(file.versionId);
    if (!safety?.current || safety.status !== 'safe' || !safety.preview) accessDenied();
    proofs.push(documentSafetyPredicate(taxFilingCaseId, file, safety),
      documentPreviewGrantPredicate(previewGrants[index].id, { ...grantScope, versionId: file.versionId }));
  }
  const reviewToken = hash({ review: submitted.reviewToken, taxFilingCaseId, submissionId, assignmentId,
    enrollment, reviewGrantId, formGrantId: grant.id, previewGrants: previewGrants.map(({ id }) => id), safetyRows });
  return { filing, viewer, assignmentId, reviewToken, proofs };
}

const ordinaryCompletenessOperation = 'confirmCompleteness';

function ordinaryCompletenessState(caseId: string, revision: number, state: 'STAFF_REVIEW' | 'READY_FOR_MANUAL_PREP' | 'PREP_IN_PROGRESS'): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${taxFilingCase} WHERE ${taxFilingCase.id} = ${caseId}
    AND ${taxFilingCase.workflowState} = ${state} AND ${taxFilingCase.revision} = ${revision})`;
}

type StartReadiness = Readonly<{ canStart: false } | { canStart: true; quote: PreparationQuoteReference }>;
type ReadStartOffer = (context: WorkspaceContext, input: CommonInput, assignmentId: string, completenessRequestId: string,
  started?: { expectedCaseRevision: number; reviewToken: string; requestedVersions: readonly string[] }) =>
  Promise<Readonly<{ quote: PreparationQuoteReference | null; proof: SQL<boolean>; startReceipt?: PreparationStartReceipt }>>;

export function readOrdinaryPreparationEligibility(headers: Headers, value: unknown, policy: OrdinaryPreparationPickupPolicy,
  readStartOffer?: ReadStartOffer) {
  const input = parseCommon(commonEnvelope(value));
  const { taxFilingCaseId, submissionId, sourceId, documentVersionId } = input;
  return withPreparationAttachments(headers, input, policy, async (context, access) => {
    const started = !!readStartOffer && access.filing?.workflowState === 'PREP_IN_PROGRESS';
    const { filing, viewer, assignmentId, reviewToken, proofs } = await ordinaryCompletenessEvidence(context, input, access, started);
    const complete = started || filing.workflowState === 'READY_FOR_MANUAL_PREP';
    let startReceipt: PreparationStartReceipt | undefined;
    let startReadiness: StartReadiness = { canStart: false };
    if (complete) {
      const receipts = await readOrdinaryCompletenessReceipts(context, input, assignmentId);
      if (!receipts.length) accessDenied();
      if (readStartOffer && (started || filing.revision < 2_147_483_647)) {
        if (receipts.length !== 1) accessDenied();
        const [receipt] = receipts;
        const expectedCaseRevision = started ? filing.revision - 1 : filing.revision;
        assertOrdinaryCompletenessReceipt(receipt, { input, expectedAssignmentId: assignmentId,
          expectedCaseRevision, expectedReviewToken: reviewToken });
        if (started) {
          const requested = await ordinaryStartFiles(context.transaction, input, access, policy);
          if (!requested.ready) accessDenied();
          const saved = await readStartOffer(context, input, assignmentId, receipt.requestId,
            { expectedCaseRevision, reviewToken, requestedVersions: requested.versions });
          if (!saved.startReceipt) accessDenied();
          startReceipt = saved.startReceipt;
          proofs.push(saved.proof, ...requested.proofs);
        } else {
          const { quote, proof } = await readStartOffer(context, input, assignmentId, receipt.requestId);
          proofs.push(proof);
          if (quote) {
            const requested = await ordinaryStartFiles(context.transaction, input, access, policy);
            proofs.push(...requested.proofs);
            if (requested.ready) startReadiness = { canStart: true, quote };
          }
        }
      }
    }
    return { result: { mode: 'ordinary' as const, viewer, taxFilingCaseId, submissionId, sourceId, documentVersionId,
      assignmentId, canAdmit: false as const, caseRevision: filing.revision, reviewToken,
      ...(readStartOffer ? { startReadiness } : {}),
      ...(startReceipt ? { status: 'preparation-started' as const, startReceipt }
        : { status: complete ? 'human-review-complete' as const : 'human-review-required' as const }) },
      proofs: [...proofs, ordinaryCompletenessState(taxFilingCaseId, filing.revision,
        started ? 'PREP_IN_PROGRESS' : complete ? 'READY_FOR_MANUAL_PREP' : 'STAFF_REVIEW')] };
  });
}

function ordinaryPreparationCommand(value: unknown) {
  const raw = commonEnvelope(value, ['requestId', 'assignmentId', 'expectedCaseRevision', 'expectedReviewToken', 'confirmed']);
  const input = parseCommon(raw), requestId = uuid(raw.requestId), expectedAssignmentId = uuid(raw.assignmentId);
  const expectedReviewToken = token(raw.expectedReviewToken), expectedCaseRevision = raw.expectedCaseRevision;
  if (raw.confirmed !== true || typeof expectedCaseRevision !== 'number' || !Number.isInteger(expectedCaseRevision)
    || expectedCaseRevision < 1 || expectedCaseRevision >= 2_147_483_647) invalidInput();
  return { input, requestId, expectedAssignmentId, expectedCaseRevision, expectedReviewToken };
}

function readOrdinaryCompletenessReceipts({ transaction, binding }: WorkspaceContext, input: CommonInput, assignmentId: string) {
  return transaction.select({ requestId: preparationAction.requestId, actorSessionId: preparationAction.actorSessionId,
    payloadHash: preparationAction.payloadHash }).from(preparationAction).where(and(
    eq(preparationAction.pickupId, assignmentId), eq(preparationAction.actorUserId, binding.userId),
    eq(preparationAction.operation, ordinaryCompletenessOperation), eq(preparationAction.inputId, input.submissionId))).limit(2);
}

function assertOrdinaryCompletenessReceipt(receipt: Awaited<ReturnType<typeof readOrdinaryCompletenessReceipts>>[number],
  command: Omit<ReturnType<typeof ordinaryPreparationCommand>, 'requestId'>) {
  const decisionHash = hash({ ...command, input: { ...command.input, expectedViewerSessionId: receipt.actorSessionId },
    requestId: receipt.requestId, expectedCaseRevision: command.expectedCaseRevision - 1, confirmed: true });
  if (decisionHash !== receipt.payloadHash) changed('PREPARATION_SOURCE_CHANGED');
}

/** The explicit human review advances only to the preparation waiting state. */
export function confirmOrdinaryPreparationCompleteness(headers: Headers, value: unknown, policy: OrdinaryPreparationPickupPolicy) {
  const command = ordinaryPreparationCommand(value);
  const { input, requestId, expectedAssignmentId, expectedCaseRevision, expectedReviewToken } = command;
  const { taxFilingCaseId, submissionId } = input;
  const payloadHash = hash({ ...command, confirmed: true });
  return withPreparationAttachments(headers, input, policy, async (context, access) => {
    const { filing, viewer, assignmentId, reviewToken, proofs } = await ordinaryCompletenessEvidence(context, input, access);
    const { transaction } = context;
    if (assignmentId !== expectedAssignmentId || reviewToken !== expectedReviewToken) changed('PREPARATION_SOURCE_CHANGED');
    const [previous] = await transaction.select().from(preparationAction).where(and(eq(preparationAction.actorUserId, viewer.userId),
      eq(preparationAction.requestId, requestId)));
    let confirmedAt: Date;
    if (previous) {
      if (previous.operation !== ordinaryCompletenessOperation || previous.actorSessionId !== viewer.sessionId
        || previous.inputId !== submissionId || previous.pickupId !== assignmentId || previous.payloadHash !== payloadHash) changed('REQUEST_KEY_REUSED');
      if (filing.workflowState !== 'READY_FOR_MANUAL_PREP' || filing.revision !== expectedCaseRevision + 1) changed('PREPARATION_FACTS_CHANGED');
      confirmedAt = previous.occurredAt;
    } else {
      if (filing.workflowState !== 'STAFF_REVIEW' || filing.revision !== expectedCaseRevision) changed('PREPARATION_FACTS_CHANGED');
      confirmedAt = await databaseNow(transaction);
      const updated = await transaction.update(taxFilingCase).set({ workflowState: 'READY_FOR_MANUAL_PREP',
        revision: expectedCaseRevision + 1, updatedAt: confirmedAt }).where(and(eq(taxFilingCase.id, taxFilingCaseId),
        eq(taxFilingCase.workflowState, 'STAFF_REVIEW'), eq(taxFilingCase.revision, expectedCaseRevision))).returning({ id: taxFilingCase.id });
      if (updated.length !== 1) changed('PREPARATION_FACTS_CHANGED');
      await transaction.execute(sql`INSERT INTO ${preparationAction}
        (actor_user_id, actor_session_id, request_id, operation, input_id, pickup_id, payload_hash, occurred_at)
        VALUES (${viewer.userId}, ${viewer.sessionId}, ${requestId}, ${ordinaryCompletenessOperation}, ${submissionId},
          ${assignmentId}, ${payloadHash}, ${confirmedAt.toISOString()})`);
    }
    return { result: { mode: 'ordinary' as const, viewer, taxFilingCaseId, submissionId, assignmentId, requestId,
      confirmedAt: confirmedAt.toISOString(), canAdmit: false as const, status: 'human-review-complete' as const },
      proofs: [...proofs, ordinaryCompletenessState(taxFilingCaseId, expectedCaseRevision + 1, 'READY_FOR_MANUAL_PREP')] };
  }, true);
}

/** A request made after the original Send must also have every checked file.
 * Request creation and slot writes use the same Case lock as Start. */
async function ordinaryStartFiles(transaction: TaxFilingCaseTransaction, input: CommonInput, access: AttachmentAccess,
  policy: OrdinaryPreparationPickupPolicy) {
  const { taxFilingCaseFileRequest: requests, taxFilingCaseFileRequestSlot: slots } =
    await import('../../database/tax-filing-case-file-requests');
  const { taxFilingCaseId, submissionId } = input;
  const selected = await transaction.select({ requestId: requests.id, versionId: slots.versionId }).from(requests)
    .leftJoin(slots, and(eq(slots.taxFilingCaseId, requests.taxFilingCaseId), eq(slots.requestId, requests.id)))
    .where(eq(requests.taxFilingCaseId, taxFilingCaseId)).orderBy(slots.position).limit(5);
  if (!selected.length) return { ready: true, versions: [], proofs: [] };
  if (selected.length > 4) accessDenied();
  const { getAuthenticationOrigin } = await import('../../configuration/authentication-access');
  const { getOrdinaryPrivateFileRequestPolicy, readRequestedAttachmentsInTransaction } = await import('./private-file-requests');
  const origin = getAuthenticationOrigin();
  const ordinary = origin && await getOrdinaryPrivateFileRequestPolicy(origin);
  if (!ordinary || !policy.approvalId || ordinary.approvalId !== policy.approvalId) accessDenied();
  const requested = await readRequestedAttachmentsInTransaction(transaction, { taxFilingCaseId, submissionId,
    assignmentId: access.assignmentId, staffUserId: input.expectedViewerUserId,
    staffMembershipRevision: access.enrollment.membershipRevision }, ordinary);
  if (!requested?.current || !('request' in requested) || requested.request.requestId !== selected[0].requestId
    || requested.request.requestedFileCount !== selected.length) accessDenied();
  const versions = selected.flatMap(row => row.versionId ? [row.versionId] : []);
  const files = requested.attachments.map(({ document }) => document);
  if (files.length !== versions.length || files.some((file, index) => file.versionId !== versions[index])) accessDenied();
  const proofs = [requested.current];
  if (requested.request.status !== 'files-received' || versions.length !== selected.length) return { ready: false, versions, proofs };
  const safety = await readDocumentSafety(transaction, taxFilingCaseId, files);
  for (const file of files) {
    const checked = safety.find(row => row.versionId === file.versionId);
    if (!checked?.current || checked.status !== 'safe' || !checked.preview) return { ready: false, versions, proofs };
    proofs.push(documentSafetyPredicate(taxFilingCaseId, file, checked));
  }
  return { ready: true, versions, proofs };
}

/** Start and its exact retry must still match the human decision on this
 * assignment, checked package and grants, even after a fresh Staff sign-in. */
export function withOrdinaryPreparationStart<Result>(headers: Headers, value: unknown, policy: OrdinaryPreparationPickupPolicy,
  work: (context: WorkspaceContext, start: Readonly<{
    workflowState: 'READY_FOR_MANUAL_PREP' | 'PREP_IN_PROGRESS'; assignmentId: string; completenessRequestId: string;
    expectedCaseRevision: number; requestId: string; reviewToken: string; requestedVersions: readonly string[];
  }>) => Promise<{ result: Result; proof: SQL<boolean> }>): Promise<Result> {
  const command = ordinaryPreparationCommand(value);
  const { input, requestId, expectedAssignmentId, expectedCaseRevision, expectedReviewToken } = command;
  const { taxFilingCaseId } = input;
  return withPreparationAttachments(headers, input, policy, async (context, access) => {
    const { filing, assignmentId, reviewToken, proofs } = await ordinaryCompletenessEvidence(context, input, access, true);
    if (assignmentId !== expectedAssignmentId || reviewToken !== expectedReviewToken) changed('PREPARATION_SOURCE_CHANGED');
    const { workflowState } = filing;
    if (workflowState !== 'READY_FOR_MANUAL_PREP' && workflowState !== 'PREP_IN_PROGRESS') accessDenied();
    if (filing.revision !== expectedCaseRevision + (workflowState === 'PREP_IN_PROGRESS' ? 1 : 0)) changed('PREPARATION_FACTS_CHANGED');
    const receipts = await readOrdinaryCompletenessReceipts(context, input, assignmentId);
    if (receipts.length !== 1) accessDenied();
    const receipt = receipts[0];
    assertOrdinaryCompletenessReceipt(receipt, command);
    const requested = await ordinaryStartFiles(context.transaction, input, access, policy);
    if (!requested.ready) accessDenied();
    const { result, proof } = await work(context, { workflowState, assignmentId, completenessRequestId: receipt.requestId,
      expectedCaseRevision, requestId, reviewToken, requestedVersions: requested.versions });
    return { result, proofs: [...proofs, ...requested.proofs, proof,
      ordinaryCompletenessState(taxFilingCaseId, expectedCaseRevision + 1, 'PREP_IN_PROGRESS')] };
  }, true);
}

/** Preview alone never offers a correction. Missing replacement permission
 * leaves the admitted checked page readable. */
async function ordinaryReplacementOffer(context: WorkspaceContext, input: AssignedPackageInput,
  policy: PreparationAttachmentsPolicy | undefined, access: AttachmentAccess,
  safetyByVersion: ReadonlyMap<string, IntakeDocumentSafety>, previewGrants: ReadonlyMap<string, string>) {
  const { enrollment, submitted, saved, filing } = access;
  if (!policy || !('currentCaseAuthority' in policy) || !policy.jointReplacement
    || !ordinaryReplacementParent(input, policy, policy.jointReplacement) || filing?.workflowState !== 'PREP_IN_PROGRESS') return;
  const { scope } = policy.jointReplacement;
  const { taxFilingCaseId, submissionId, sourceId, documentVersionId } = scope;
  const safety = safetyByVersion.get(documentVersionId);
  if (!ordinaryReplacementPage(submitted, saved, scope) || !previewGrants.has(documentVersionId)
    || !safety?.current || safety.status !== 'safe' || safety.preview?.pageCount !== 1) return;

  const form = { ...input, sourceId, documentVersionId };
  const available = sql<boolean>`NOT EXISTS (SELECT 1 FROM ${taxFilingCaseIntakePageRequest}
    WHERE ${openPageRequest(taxFilingCaseId)})`;
  const [grant, other] = await context.transaction.select({ id: preparationFactReviewGrant.id,
    allowed: preparationFactReviewGrant.canRequestReplacement }).from(preparationFactReviewGrant)
    .where(and(formGrantScope(context, form, enrollment), available)).limit(2);
  if (!grant?.allowed || other) return;
  return { offer: { taxFilingCaseId, submissionId, sourceId, documentVersionId, expectedSourceToken: submitted.reviewToken,
    formNumber: 1, part: 'whole', page: 1 } as const, proofs: [available,
      ordinaryCompletenessState(taxFilingCaseId, filing.revision, 'PREP_IN_PROGRESS'),
      currentFormGrantPredicate(context, form, enrollment, grant.id, 'requestReplacement')] };
}

export async function listPreparationAttachments(headers: Headers, value: unknown, policy?: PreparationAttachmentsPolicy) {
  const { input } = attachmentInput(value);
  const { taxFilingCaseId, submissionId } = input;
  return withPreparationAttachments(headers, input, policy, async (context, access) => {
    const requested = access.requested?.attachments ?? [];
    const candidates = [...access.saved, ...requested];
    const versionIds = candidates.map(({ document }) => document.versionId);
    if (new Set(versionIds).size !== versionIds.length) accessDenied();
    const safetyRows = [
      ...await readDocumentSafety(context.transaction, taxFilingCaseId, access.saved.map(({ document }) => document)),
      ...await readDocumentSafety(context.transaction, taxFilingCaseId, requested.map(({ document }) => document)),
    ];
    const byVersion = new Map(safetyRows.map(safety => [safety.versionId, safety]));
    const viewer = { userId: context.binding.userId, sessionId: context.binding.sessionId };
    const grantScope = { taxFilingCaseId, userId: viewer.userId, membershipRevision: access.enrollment.membershipRevision };
    const grants = await readDocumentPreviewGrantIds(context.transaction, { ...grantScope,
      versionIds: safetyRows.filter(safety => safety.status === 'safe' && safety.current).map(safety => safety.versionId) });
    const replacement = await ordinaryReplacementOffer(context, input, policy, access, byVersion, grants);
    const proofs: SQL<boolean>[] = replacement?.proofs ?? [];
    const attachments = candidates.map(({ tag, document }) => {
      const versionId = document.versionId, safety = byVersion.get(versionId);
      if (!safety || !safety.current) accessDenied();
      const grantId = grants.get(versionId);
      if (grantId) proofs.push(documentSafetyPredicate(taxFilingCaseId, document, safety),
        documentPreviewGrantPredicate(grantId, { ...grantScope, versionId }));
      return { versionId, tag, safety, canPreview: grantId !== undefined,
        ...(replacement?.offer.documentVersionId === versionId ? { replacement: replacement.offer } : {}) };
    });
    return { result: { viewer, taxFilingCaseId, submissionId, attachments,
      ...(access.requested?.request ? { request: access.requested.request } : {}),
      ...(access.requested?.canRequestFiles === true ? { canRequestFiles: true as const } : {}) }, proofs };
  });
}

export async function readPreparationAttachmentPreviewMetadata(headers: Headers, value: unknown, policy?: PreparationAttachmentsPolicy) {
  const { input, raw } = attachmentInput(value, true);
  const { taxFilingCaseId, submissionId } = input;
  const versionId = uuid(raw.versionId), previewId = uuid(raw.previewId), page = raw.page;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > 20) invalidInput();
  return withPreparationAttachments(headers, input, policy, async (context, access) => {
    const requested = access.requested?.attachments ?? [];
    const requestId = requested.some(({ document }) => document.versionId === versionId) ? access.requested?.request?.requestId ?? null : null;
    const candidates = [...access.saved, ...requested].filter(({ document }) => document.versionId === versionId);
    if (candidates.length !== 1) accessDenied();
    const { document, tag } = candidates[0];
    const grantScope = { taxFilingCaseId, userId: context.binding.userId, membershipRevision: access.enrollment.membershipRevision, versionId };
    const evidence = await readPreparationDocumentPreviewEvidence(context.transaction, taxFilingCaseId, [document],
      { ...grantScope, previewId, page });
    const [safety] = evidence.safety;
    const { derivative, previewGrantId } = evidence.readPreview();
    const sourceToken = hash({ taxFilingCaseId, submissionId, reviewToken: access.submitted.reviewToken, requestId, tag, document, safety });
    const proof = previewProof(context.binding, input, access, previewGrantId, { document, previewId, page, requestId, tag });
    return { result: { derivative, sourceToken, ...proof }, proofs: [documentSafetyPredicate(taxFilingCaseId, document, safety),
      documentPreviewGrantPredicate(previewGrantId, grantScope)] };
  });
}

export async function recordPreparationFactReview(headers: Headers, value: unknown, policy?: PreparationFactsPolicy): Promise<PreparationFactReceipt> {
  const input = parseCommand(value), configured = snapshotPolicy(policy);
  if (!configured.mockCaseIds.includes(input.taxFilingCaseId)) accessDenied();
  const payloadHash = hash(input);
  let completion: Completion | undefined;
  return withWorkspaceActor(headers, { expectedViewer: { userId: input.expectedViewerUserId, sessionId: input.expectedViewerSessionId },
    completionCheck: context => prepareCompletion(context, input, configured, completion, input.action) }, async context => {
    const enrollment = await readPreparationFactEnrollment(context);
    await lockTaxFilingCase(context.transaction, input.taxFilingCaseId, true);
    const assignment = await assertPreparationFactAssignment(context, input.taxFilingCaseId, enrollment);
    const grant = await formGrant(context, input, input.action, undefined, configured.replacementReceipts);
    const source = await sourceBinding(context, input, configured);
    if (source.token !== input.expectedSourceToken) changed('PREPARATION_SOURCE_CHANGED');
    const expected = { assignmentId: assignment.assignmentId, grantId: grant.id, sourceToken: source.token };
    completion = { enrollment, expected, source, requiresSafe: true };
    const [previous] = await context.transaction.select().from(preparationFactReview).where(and(
      eq(preparationFactReview.actorUserId, context.binding.userId), eq(preparationFactReview.requestId, input.requestId)));
    if (previous) {
      if (previous.payloadHash !== payloadHash || previous.actorSessionId !== context.binding.sessionId
        || previous.caseId !== input.taxFilingCaseId || previous.sourceToken !== source.token
        || previous.formKey !== source.formKey || previous.action !== input.action
        || previous.grantId !== grant.id || previous.assignmentId !== assignment.assignmentId
        || previous.eligibilityKind !== enrollment.kind || previous.qualificationId !== enrollment.qualificationId
        || previous.membershipRevision !== enrollment.membershipRevision
        || previous.previousRevision !== input.expectedReviewRevision || previous.revision !== input.expectedReviewRevision + 1
        || canonicalGuidedJson(previous.sourceSnapshot) !== canonicalGuidedJson(source.binding)) changed('REQUEST_KEY_REUSED');
      return frozenReceipt(previous);
    }
    const latest: ReviewRow | null = await latestReview(context, input.taxFilingCaseId, source.formKey);
    if ((latest?.revision ?? 0) !== input.expectedReviewRevision) changed('PREPARATION_FACTS_CHANGED');
    let evidence: Evidence;
    if (input.action === 'check') {
      if (!input.readings) invalidInput();
      evidence = { ...source.proposals, checked: input.readings, corrected: null, correctionReason: null,
        unresolvedConflicts: conflicts(source, input.readings) };
    } else {
      if (!latest || latest.sourceToken !== source.token || latest.action === 'approve' && input.action === 'approve') changed('PREPARATION_FACTS_CHANGED');
      evidence = parseEvidence(latest.observations);
      if (input.action === 'correct') {
        if (!input.readings || !input.reason) invalidInput();
        evidence = { ...evidence, corrected: input.readings, correctionReason: input.reason, unresolvedConflicts: [] };
      } else if (!canApproveReadings(evidence, enrollment, latest)) changed('PREPARATION_FACTS_UNRESOLVED');
    }
    const revision = input.expectedReviewRevision + 1, reviewId = randomUUID();
    await finalAuthority(context, input, configured, enrollment, expected, input.action);
    const occurredAt = await databaseNow(context.transaction);
    const result: PreparationFactReceipt = { mode: 'synthetic-rehearsal', viewer: { userId: context.binding.userId, sessionId: context.binding.sessionId },
      taxFilingCaseId: input.taxFilingCaseId, requestId: input.requestId, reviewId, revision, action: input.action,
      sourceToken: source.token, recordedAt: occurredAt.toISOString() };
    await context.transaction.insert(preparationFactReview).values({ id: reviewId, caseId: input.taxFilingCaseId,
      formKey: source.formKey, person: 'primary', sourceId: input.sourceId, formNumber: input.formNumber ?? 1, submissionId: input.submissionId,
      sourceToken: source.token, sourceSnapshot: source.binding, revision, previousRevision: input.expectedReviewRevision,
      action: input.action, observations: evidence, correctionReason: input.reason, actorUserId: context.binding.userId,
      actorSessionId: context.binding.sessionId, membershipRevision: enrollment.membershipRevision,
      assignmentId: assignment.assignmentId, eligibilityKind: enrollment.kind, qualificationId: enrollment.qualificationId, grantId: grant.id,
      policyVersion, requestId: input.requestId, payloadHash, result, occurredAt });
    return result;
  });
}
