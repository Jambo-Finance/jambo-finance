import 'server-only';

import { randomUUID, createHash } from 'node:crypto';
import { APIError, isAPIError } from 'better-auth/api';
import { canonicalEmail } from '@jambo-finance/mail/config';
import { and, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { user } from '../../database/authentication';
import { taxFilingCase, taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import { filingPracticeEvent } from '../../database/tax-filing-case-filing';
import { taxFilingCaseNotificationPreference } from '../../database/tax-filing-case-notifications';
import { taxFilingCaseGuidedIntake, taxFilingCaseGuidedIntakeHandoff } from '../../database/tax-filing-case-guided-intake';
import { taxFilingCaseIntake } from '../../database/tax-filing-case-intake';
import { taxFilingCaseIntakeSubmissionVersions } from '../../database/tax-filing-case-intake-submissions';
import { taxFilingCaseIntakeRuleSelection } from '../../database/tax-filing-case-intake-versions';
import { preparationAction, preparationCase } from '../../database/tax-filing-case-preparation';
import { reviewedReturnArtifact, reviewedReturnEvent, reviewedReturnGrant, reviewedReturnVersion } from '../../database/tax-filing-case-reviewed-return';
import { isGuidedDocumentReceipts, isGuidedIntakeAnswers, isGuidedIntakeReviewFacts,
  type IntakeRecord, type IntakeReview, type IntakeReviewConfirmation } from '../../features/client-account/intake-contracts';
import type { ClientReviewedReturn, ClientReviewedReturnDashboard, PreparedReturnVersion, ReturnArtifact, ReturnArtifactSelection,
  ReturnReviewAcknowledgment, ReturnReviewAction, ReturnReviewCommand, ReturnReviewEvent, ReturnReviewSnapshot,
  ReturnSourceBinding, StaffReturnReview } from '../../features/tax-filing-cases/reviewed-return-contract';
import type { PracticeAuthorizationBinding, PracticeAuthorizationExpected } from '../../features/client-identity/practice-authorization-contracts';
import { getDatabase } from '../database';
import { selectAccountSessionPolicy } from '../authentication/account-session-policy';
import { resolveCurrentSession, type CurrentSessionBinding } from '../authentication/current-session';
import type { MeasureProtectedFile } from '../authentication/database-trace';
import { lockDashboardSessionAccess, lockResourceSessionAccess } from '../authentication/session-access';
import { databaseNow, withWorkspaceActor, type WorkspaceContext } from '../staff-workspace/access';
import { documentSafetyPredicate, readDocumentSafety } from './document-safety';
import { submissionFilesMatchDraft } from './document-model';
import { readPreparationIntakeInTransaction, verifyRetainedOrdinaryHandoff } from './intake';
import { canonicalGuidedJson, hasOrdinaryIntakeAuthority, projectGuidedIntake, projectIntakeHandoffConfirmation,
  projectIntakeReviewVersions, projectOrdinaryIntakeHandoffConfirmation } from './intake-guided';
import { assertIntakeReviewGrant, readPreparationIntakeSubmissionInTransaction } from './intake-submissions';
import { assertSelectedIntakeAnswers, projectApprovedIntakeRuleSelection, projectIntakeRuleSelection,
  readLatestIntakeRuleSelection } from './intake-versions';
import { assertPreparationFactAssignment, preparationFactEligibilityPredicate, readPreparationFactEnrollment } from './preparation-pickup';
import { accessDenied, changed, lockTaxFilingCase, uuid, type TaxFilingCaseTransaction } from './transactions';
import { advanceReturnReview, buildPreparedReturnVersion, parseReturnReviewCommand, returnContentsReadyForSigning,
  ReturnReviewFailure, validateReturnResults } from './reviewed-return-model';
import type { FilingUpdatePublication } from './filing-attempts';
import type { ManualFilingDashboardPolicy, readDashboardManualFilingInTransaction } from './manual-filing';
import type { PreparationFeeReadPolicy, readDashboardPreparationFeeInTransaction } from './preparation-fee';

/** The practice case list and deployed preparation scopes are configured by
 * the server. Both require the existing exact case and return permissions. */
export type ReviewedReturnPolicy = Readonly<{
  practiceCases: readonly Readonly<{ taxFilingCaseId: string; requiredStateCodes: readonly string[] }>[];
  deployment?: Readonly<{
    scopes: readonly Readonly<{ scopeKey: string; taxYear: number; requiredStateCodes: readonly string[] }>[];
    admitsArtifact: (artifact: ArtifactRow) => boolean;
  }>;
  filingPracticeEnabled?: true;
  /** Keep the verified office history guard active when new releases are paused. */
  officeFilingRelease?: Readonly<{ officeId: string }>;
  dashboardOffice?: Readonly<{
    manualFiling?: Omit<ManualFilingDashboardPolicy, 'reviewedReturn'>;
    preparationFee?: Omit<PreparationFeeReadPolicy, 'reviewedReturn'>;
  }>;
  /** Trusted server-only queue adapter. Absent in isolated practice unless the
   * owning Mail integration is explicitly installed; never sends in transaction. */
  reviewReadyNotice?: Readonly<{ origin: string; enqueue: (transaction: TaxFilingCaseTransaction,
    publication: ReviewReadyPublication & { origin: string }) => Promise<unknown> }>;
  filingUpdateNotice?: Readonly<{ origin: string; enqueue: (transaction: TaxFilingCaseTransaction,
    publication: FilingUpdatePublication) => Promise<unknown> }>;
}>;
type Tx = TaxFilingCaseTransaction;
type Scope = 'record' | 'review' | 'client';
type Grant = typeof reviewedReturnGrant.$inferSelect;
type ArtifactRow = typeof reviewedReturnArtifact.$inferSelect;
type CaseRow = Awaited<ReturnType<typeof lockTaxFilingCase>>;
type HandoffRow = typeof taxFilingCaseGuidedIntakeHandoff.$inferSelect;
type HandoffVersions = typeof taxFilingCaseIntakeSubmissionVersions.$inferSelect;
type Source = { binding: ReturnSourceBinding; files: IntakeReview['files']; safety: Awaited<ReturnType<typeof readDocumentSafety>>;
  confirmation: IntakeReviewConfirmation };
type Actor = { userId: string; sessionId: string; kind: 'staff' | 'client' };
export type ReviewReadyPublication = Readonly<{
  event: Pick<ReturnReviewEvent, 'eventId' | 'taxFilingCaseId' | 'returnVersionId' | 'reviewRevision'> &
    { action: 'approve'; phase: 'approved'; actorKind: 'staff' };
  clientGrantId: string; recipientUserId: string; membershipRevision: number; recipientEmail: string; locale: 'en' | 'sw';
}>;

function unavailable(): never { throw new APIError('SERVICE_UNAVAILABLE', { code: 'REVIEWED_RETURN_UNAVAILABLE' }); }
function mapFailure(error: unknown): never {
  if (error instanceof ReturnReviewFailure) {
    if (error.code === 'RETURN_ACTION_DENIED') accessDenied();
    if (error.code === 'INVALID_RETURN') throw new APIError('BAD_REQUEST', { code: 'INVALID_REVIEWED_RETURN' });
    changed(error.code);
  }
  throw error;
}
function parseCommand(value: unknown) {
  try { return parseReturnReviewCommand(value); } catch (error) { mapFailure(error); }
}
function requiredStates(policy: ReviewedReturnPolicy, caseId: string) {
  const values = policy?.practiceCases?.filter(row => row.taxFilingCaseId === caseId);
  if (values?.length !== 1) accessDenied();
  return [...values[0].requiredStateCodes];
}

async function reviewedScope(transaction: Tx, filing: CaseRow, policy: ReviewedReturnPolicy, practiceStates?: readonly string[]) {
  if (!policy.deployment) return { scopeKey: null, states: practiceStates ?? requiredStates(policy, filing.id), predicate: sql<boolean>`true` };
  const [current] = await transaction.select({ scopeKey: preparationCase.scopeKey }).from(preparationCase)
    .where(and(eq(preparationCase.caseId, filing.id), eq(preparationCase.consentCurrent, true), eq(preparationCase.readinessCurrent, true)));
  const scope = policy.deployment.scopes.find(rule => rule.taxYear === filing.taxYear && rule.scopeKey === current?.scopeKey);
  if (!scope) accessDenied();
  return { scopeKey: scope.scopeKey, states: scope.requiredStateCodes, predicate: sql<boolean>`EXISTS (SELECT 1 FROM ${preparationCase}
    WHERE ${and(eq(preparationCase.caseId, filing.id), eq(preparationCase.scopeKey, scope.scopeKey),
      eq(preparationCase.consentCurrent, true), eq(preparationCase.readinessCurrent, true))})` };
}
function same(left: unknown, right: unknown) { return canonicalGuidedJson(left) === canonicalGuidedJson(right); }

/** Reads the exact newest saved source, never a client-provided manifest. The
 * Case lock is already held. The staff path additionally calls the existing
 * permission-filtered immutable submission projector. */
async function currentSource(transaction: Tx, filing: CaseRow, policy: ReviewedReturnPolicy): Promise<Source> {
  const [row] = await transaction.select({ handoff: taxFilingCaseGuidedIntakeHandoff,
    versions: taxFilingCaseIntakeSubmissionVersions, ownerUserId: taxFilingCase.createdByUserId }).from(taxFilingCaseGuidedIntakeHandoff)
    .innerJoin(taxFilingCase, eq(taxFilingCase.id, taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId))
    .leftJoin(taxFilingCaseIntakeSubmissionVersions,
      eq(taxFilingCaseIntakeSubmissionVersions.handoffId, taxFilingCaseGuidedIntakeHandoff.id))
    .where(eq(taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId, filing.id))
    .orderBy(desc(taxFilingCaseGuidedIntakeHandoff.createdAt), desc(taxFilingCaseGuidedIntakeHandoff.id)).limit(1);
  // The latest submission is authoritative even when its companion is missing.
  if (!row?.versions) changed('RETURN_SOURCE_CHANGED');
  const draft = await readPreparationIntakeInTransaction(transaction, filing.id);
  const selectionRow = await readLatestIntakeRuleSelection(transaction, filing.id);
  if (!selectionRow) changed('RETURN_SOURCE_CHANGED');
  return validateSource(transaction, filing, row.handoff, row.versions, draft, selectionRow, row.ownerUserId, policy);
}

async function validateSource(transaction: Tx, filing: CaseRow, handoff: HandoffRow, versions: HandoffVersions,
  draft: IntakeRecord, selectionRow: typeof taxFilingCaseIntakeRuleSelection.$inferSelect,
  ownerUserId: string, policy: ReviewedReturnPolicy): Promise<Source> {
  const ordinary = hasOrdinaryIntakeAuthority(handoff.snapshot);
  if (ordinary && (!policy.deployment || handoff.actorUserId !== ownerUserId)) changed('RETURN_SOURCE_CHANGED');
  const selection = ordinary ? projectApprovedIntakeRuleSelection(selectionRow) : projectIntakeRuleSelection(selectionRow);
  const stored = handoff.snapshot as Omit<IntakeReview, 'viewerUserId' | 'confirmation'> & { ordinaryAuthority?: unknown };
  const selectedFiles = stored != null && Object.hasOwn(stored, 'draftFilesHash');
  if (!stored || handoff.revision !== draft.revision || stored.revision !== draft.revision || stored.taxYear !== filing.taxYear
    || stored.taxFilingCaseId !== filing.id || stored.reviewToken !== handoff.reviewToken
    || selectedFiles && (typeof stored.draftFilesHash !== 'string' || !/^[0-9a-f]{64}$/.test(stored.draftFilesHash))
    || !stored.versionSelection || Object.keys(stored).sort().join(',') !== [
      'taxFilingCaseId', 'taxYear', 'revision', 'answers', 'files', 'checklistVersion', 'requirements', 'questions', 'gates', 'versionSelection', 'reviewToken',
      ...(selectedFiles ? ['draftFilesHash'] : []),
      ...(ordinary ? ['ordinaryAuthority'] : []),
    ].sort().join(',') || !stored.answers || !isGuidedIntakeAnswers(stored.answers.guided)
    || versions.taxFilingCaseId !== filing.id || versions.ruleSelectionId !== selection.id
    || versions.ruleSetVersionId !== selection.ruleSetVersionId || versions.taxSlayerMappingVersionId !== selection.taxSlayerMappingVersionId
    || !same(versions.versionSnapshot, selection.snapshot) || !same(stored.versionSelection, projectIntakeReviewVersions(selection))
    || !same(stored.answers, draft.answers) || !isGuidedDocumentReceipts(stored.files) || !stored.files.length
    || !isGuidedIntakeReviewFacts({ checklistVersion: stored.checklistVersion, requirements: stored.requirements,
      questions: stored.questions, gates: stored.gates }, stored.files)
    || stored.gates.some(gate => gate.status !== 'ready') || stored.requirements.some(requirement => requirement.status !== 'complete')
    || !submissionFilesMatchDraft(draft.documentReceipts ?? [], stored.files, stored.draftFilesHash)) changed('RETURN_SOURCE_CHANGED');
  if (selection.mode === 'ordinary') {
    const frozen = selection.snapshot.intake;
    if (!selectedFiles || selection.answerRevision !== stored.revision || selectionRow.actorUserId !== handoff.actorUserId
      || !same(frozen.answers, stored.answers)
      || !submissionFilesMatchDraft(frozen.documentReceipts ?? [], stored.files, stored.draftFilesHash)) changed('RETURN_SOURCE_CHANGED');
  } else {
    try { assertSelectedIntakeAnswers(selection, draft); } catch { changed('RETURN_SOURCE_CHANGED'); }
  }
  const { reviewToken, ordinaryAuthority, ...review } = stored;
  const confirmation = ordinary ? projectOrdinaryIntakeHandoffConfirmation(handoff) : projectIntakeHandoffConfirmation(handoff);
  const fingerprint = createHash('sha256').update(canonicalGuidedJson(ordinary
    ? { review, ordinaryAuthority, rules: selection.snapshot.ruleSetVersion, mapping: null }
    : { review, ruleSetVersion: selection.snapshot.ruleSetVersion, taxSlayerMappingVersion: selection.snapshot.taxSlayerMappingVersion })).digest('hex');
  if (fingerprint !== reviewToken) changed('RETURN_SOURCE_CHANGED');
  const safety = await readDocumentSafety(transaction, filing.id, stored.files);
  if (safety.length !== stored.files.length || safety.some((status, index) => status.versionId !== stored.files[index].versionId
    || status.current !== true || status.status !== 'safe' || !status.preview)) changed('RETURN_SOURCE_UNAVAILABLE');
  return { binding: { sourceSubmissionId: handoff.id, sourceReviewToken: handoff.reviewToken,
    sourceDocumentVersionIds: stored.files.map(file => file.versionId) }, files: stored.files, safety,
    confirmation };
}

function sourcePredicate(caseId: string, source: Source): SQL<boolean> {
  return sql<boolean>`(${sql.join(source.files.map((file, index) => documentSafetyPredicate(caseId, file, source.safety[index])), sql` AND `)})`;
}

function grantWhere(caseId: string | typeof taxFilingCase.id, actorUserId: string, scope: Scope, membershipRevision: number | null) {
  return and(eq(reviewedReturnGrant.caseId, caseId), eq(reviewedReturnGrant.userId, actorUserId),
    eq(reviewedReturnGrant.scope, scope), membershipRevision === null ? isNull(reviewedReturnGrant.membershipRevision)
      : eq(reviewedReturnGrant.membershipRevision, membershipRevision), isNull(reviewedReturnGrant.revokedAt),
    sql`${reviewedReturnGrant.grantedAt} <= clock_timestamp() AND ${reviewedReturnGrant.expiresAt} > clock_timestamp()`) !;
}

export async function readCurrentReviewedReturnClientGrantInTransaction(transaction: Tx, caseId: string, userId: string) {
  const [grant] = await transaction.select({ id: reviewedReturnGrant.id }).from(reviewedReturnGrant)
    .where(grantWhere(caseId, userId, 'client', null)).limit(1);
  return grant?.id ?? null;
}

export function reviewedReturnClientGrantPredicate(caseId: string, userId: string, grantId: string): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${reviewedReturnGrant} WHERE ${and(eq(reviewedReturnGrant.id, grantId),
    grantWhere(caseId, userId, 'client', null))})`;
}

export function reviewedReturnStaffReadGrantPredicate(caseId: string, userId: string, membershipRevision: number): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${reviewedReturnGrant} WHERE ${or(
    grantWhere(caseId, userId, 'record', membershipRevision), grantWhere(caseId, userId, 'review', membershipRevision))})`;
}

async function grants(transaction: Tx, caseId: string, actorUserId: string, scopes: readonly Scope[], membershipRevision: number | null) {
  const found: Grant[] = [];
  for (const scope of scopes) {
    const rows = await transaction.select().from(reviewedReturnGrant).where(grantWhere(caseId, actorUserId, scope, membershipRevision)).limit(2);
    if (rows.length > 1) unavailable();
    if (rows[0]) found.push(rows[0]);
  }
  if (!found.length) accessDenied();
  return found;
}
function grantPredicate(grant: Grant): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${reviewedReturnGrant} WHERE ${and(eq(reviewedReturnGrant.id, grant.id),
    grantWhere(grant.caseId, grant.userId, grant.scope, grant.membershipRevision))})`;
}

async function readArtifactPair(transaction: Tx, caseId: string, sourceSubmissionId: string,
  returnCopy: ReturnArtifactSelection | null, form8879: ReturnArtifactSelection | null) {
  if (!returnCopy && !form8879) return { copy: null, form: null };
  const exact = (selected: ReturnArtifactSelection | null, kind: ArtifactRow['kind']) => selected ? and(
    eq(reviewedReturnArtifact.artifactId, selected.artifactId), eq(reviewedReturnArtifact.artifactVersionId, selected.artifactVersionId),
    eq(reviewedReturnArtifact.kind, kind)) : undefined;
  const rows = await transaction.select().from(reviewedReturnArtifact).where(and(eq(reviewedReturnArtifact.caseId, caseId),
    eq(reviewedReturnArtifact.sourceSubmissionId, sourceSubmissionId),
    eq(reviewedReturnArtifact.retentionActive, true), sql`${reviewedReturnArtifact.checkedAt} <= clock_timestamp()`,
    or(exact(returnCopy, 'return-copy'), exact(form8879, 'form-8879')))).limit(3);
  const copy = rows.find(row => row.kind === 'return-copy') ?? null;
  const form = rows.find(row => row.kind === 'form-8879') ?? null;
  if (rows.length !== Number(Boolean(returnCopy)) + Number(Boolean(form8879))
    || (returnCopy && !copy) || (form8879 && !form)) changed('RETURN_ARTIFACT_UNAVAILABLE');
  verifyArtifactPair(copy, form);
  return { copy, form };
}
function publicArtifact(row: ArtifactRow | null): ReturnArtifact | null {
  return row ? { artifactId: row.artifactId, artifactVersionId: row.artifactVersionId,
    sha256: row.sha256, sizeBytes: row.sizeBytes, contentType: 'application/pdf' } : null;
}
function verifyArtifactPair(copy: ArtifactRow | null, form: ArtifactRow | null) {
  if (form && (!copy || copy.preparedPackageId !== form.preparedPackageId || copy.artifactId === form.artifactId))
    changed('RETURN_ARTIFACT_UNAVAILABLE');
}
function artifactPredicate(row: ArtifactRow | null): SQL<boolean> {
  if (!row) return sql<boolean>`true`;
  return sql<boolean>`EXISTS (SELECT 1 FROM ${reviewedReturnArtifact} WHERE ${and(
    eq(reviewedReturnArtifact.caseId, row.caseId), eq(reviewedReturnArtifact.sourceSubmissionId, row.sourceSubmissionId),
    eq(reviewedReturnArtifact.preparedPackageId, row.preparedPackageId), eq(reviewedReturnArtifact.artifactId, row.artifactId),
    eq(reviewedReturnArtifact.artifactVersionId, row.artifactVersionId), eq(reviewedReturnArtifact.kind, row.kind),
    eq(reviewedReturnArtifact.sha256, row.sha256), eq(reviewedReturnArtifact.sizeBytes, row.sizeBytes),
    eq(reviewedReturnArtifact.contentType, row.contentType), eq(reviewedReturnArtifact.retentionActive, true),
    sql`${reviewedReturnArtifact.storageLocator} = ${JSON.stringify(row.storageLocator)}::jsonb`,
    sql`${reviewedReturnArtifact.checkedAt} <= clock_timestamp()`)} )`;
}
function assertArtifactProjection(version: PreparedReturnVersion, copy: ArtifactRow | null, form: ArtifactRow | null) {
  if (!same(publicArtifact(copy), version.returnCopy) || !same(publicArtifact(form), version.form8879)) changed('RETURN_ARTIFACT_UNAVAILABLE');
}
function assertArtifactStorage(policy: ReviewedReturnPolicy, ...artifacts: readonly (ArtifactRow | null)[]) {
  const deployment = policy.deployment;
  if (deployment && artifacts.some(artifact => artifact && !deployment.admitsArtifact(artifact))) changed('RETURN_ARTIFACT_UNAVAILABLE');
}
async function verifyArtifacts(transaction: Tx, version: PreparedReturnVersion, policy: ReviewedReturnPolicy) {
  const { copy, form } = await readArtifactPair(transaction, version.taxFilingCaseId, version.source.sourceSubmissionId,
    version.returnCopy, version.form8879);
  assertArtifactProjection(version, copy, form);
  assertArtifactStorage(policy, copy, form);
  return { copy, form };
}

async function currentRecord(transaction: Tx, caseId: string): Promise<ReturnReviewSnapshot | null> {
  const [row] = await transaction.select({ event: reviewedReturnEvent, version: reviewedReturnVersion })
    .from(reviewedReturnEvent).leftJoin(reviewedReturnVersion, and(eq(reviewedReturnVersion.caseId, reviewedReturnEvent.caseId),
      eq(reviewedReturnVersion.id, reviewedReturnEvent.returnVersionId)))
    .where(eq(reviewedReturnEvent.caseId, caseId))
    .orderBy(desc(reviewedReturnEvent.reviewRevision)).limit(1);
  return projectCurrentRecord(caseId, row?.event, row?.version);
}

function projectCurrentRecord(caseId: string, event?: typeof reviewedReturnEvent.$inferSelect | null,
  version?: typeof reviewedReturnVersion.$inferSelect | null): ReturnReviewSnapshot | null {
  if (!event) return null;
  const record = event.snapshot;
  if (!version || !record || record.taxFilingCaseId !== caseId || record.reviewRevision !== event.reviewRevision
    || record.phase !== event.phase || record.version.returnVersionId !== event.returnVersionId
    || record.lastEvent.eventId !== event.id || record.lastEvent.action !== event.action
    || (record.phase === 'approved' ? record.approval?.eventId !== event.id : record.approval !== null)
    || !same(version.snapshot, record.version)) unavailable();
  return record;
}

function staffActions(record: ReturnReviewSnapshot | null, source: Source, active: readonly Grant[]): ReturnReviewAction[] {
  if (record?.phase === 'declined') return [];
  const options: ReturnReviewAction[] = [];
  if (active.some(grant => grant.scope === 'record')) options.push('record');
  if (!record || !same(record.version.source, source.binding)) return options;
  if (record.phase === 'draft' && record.version.returnCopy && options.includes('record')) options.push('submit-review');
  if (record.phase === 'in-review' && active.some(grant => grant.scope === 'review')) options.push('approve', 'request-changes');
  return options;
}
function clientActions(record: ReturnReviewSnapshot | null, source: Source): ('request-changes' | 'decline')[] {
  if (!record || !same(record.version.source, source.binding)) return [];
  return record.phase === 'approved' ? ['request-changes', 'decline'] : [];
}

/** The caller holds the Case lock. A released jurisdiction stays released
 * for this decision even when display is off or Staff approve a later version. */
async function hasFilingRelease(transaction: Tx, caseId: string, policy: ReviewedReturnPolicy): Promise<boolean> {
  if (!policy.officeFilingRelease) {
    if (policy.deployment) return false;
    const [release] = await transaction.select({ release: sql<number>`1` }).from(filingPracticeEvent)
      .where(and(eq(filingPracticeEvent.caseId, caseId), eq(filingPracticeEvent.action, 'release'))).limit(1);
    return release !== undefined;
  }
  const { manualFilingEvent } = await import('../../database/tax-filing-case-manual-filing');
  const [submitted] = await transaction.select({ release: sql<number>`1` }).from(manualFilingEvent).where(and(
    eq(manualFilingEvent.caseId, caseId), eq(manualFilingEvent.officeId, policy.officeFilingRelease.officeId),
    eq(manualFilingEvent.lane, 'office'), eq(manualFilingEvent.action, 'record-transmission'),
    eq(manualFilingEvent.outcome, 'SUBMITTED'),
  )).limit(1);
  return submitted !== undefined;
}

function assertReviewedScope(version: PreparedReturnVersion, states: readonly string[]) {
  try { validateReturnResults(version.results, states); } catch { changed('RETURN_CHANGED'); }
}

/** Under the Case lock, follow Start to the exact accepted offer. A Staff
 * proposal has independent approval; the assigned founder's direct offer is
 * already the price authority. Both histories pin the same payer and source. */
async function acceptedPreparationFeeQuery(transaction: Tx, caseId: string, submissionId: string) {
  const { preparationQuoteEvent: offer } = await import('../../database/tax-filing-case-preparation-quote');
  const approval = alias(offer, 'price_approval');
  const acceptance = alias(offer, 'price_acceptance');
  const later = alias(offer, 'later_price');
  const query = transaction.select({ amount: offer.amountCents }).from(offer)
    .leftJoin(approval, and(eq(offer.kind, 'proposal'), eq(approval.previousId, offer.id),
      eq(approval.kind, 'approval'), eq(approval.previousKind, 'proposal')))
    .innerJoin(acceptance, and(eq(acceptance.kind, 'acceptance'), or(
      and(eq(offer.kind, 'proposal'), eq(acceptance.previousId, approval.id), eq(acceptance.previousKind, 'approval')),
      and(eq(offer.kind, 'founder-offer'), eq(acceptance.previousId, offer.id), eq(acceptance.previousKind, 'founder-offer')))))
    .innerJoin(preparationAction, and(eq(preparationAction.operation, 'admitFacts'), eq(preparationAction.inputId, acceptance.id),
      eq(preparationAction.pickupId, offer.assignmentId), eq(preparationAction.actorUserId, offer.proposerUserId)))
    .innerJoin(taxFilingCase, and(eq(taxFilingCase.id, offer.caseId), eq(taxFilingCase.createdByUserId, offer.payerUserId)))
    .where(and(eq(offer.caseId, caseId), eq(offer.submissionId, submissionId), inArray(offer.kind, ['proposal', 'founder-offer']),
      sql`NOT EXISTS (SELECT 1 FROM ${offer} AS ${later} WHERE ${later.caseId} = ${offer.caseId}
        AND ${inArray(later.kind, ['proposal', 'founder-offer'])} AND ${later.revision} > ${offer.revision})`)).limit(2);
  return { query };
}

export async function assertAcceptedPreparationFee(transaction: Tx, caseId: string, submissionId: string, amount: number | null) {
  if (amount === null) changed('RETURN_CHANGED');
  const { query } = await acceptedPreparationFeeQuery(transaction, caseId, submissionId);
  const matches = await query;
  if (matches.length !== 1 || matches[0].amount !== amount) changed('RETURN_CHANGED');
}

/** Internal source check under the senior's locked Case. The parent may be
 * used to trace history only. Its price is never assigned to the correction. */
export async function readCorrectedPreparationSourceInTransaction(context: WorkspaceContext, filing: CaseRow, approvalId: string,
  policy: ReviewedReturnPolicy, expected: { assignmentId: string; source: ReturnSourceBinding }) {
  if (!policy.deployment || filing.workflowState !== 'PREP_IN_PROGRESS') accessDenied();
  const { transaction, binding } = context, caseId = filing.id;
  const enrollment = await readPreparationFactEnrollment(context);
  const { assignmentId } = await assertPreparationFactAssignment(context, caseId, enrollment, 'PREP_IN_PROGRESS');
  if (assignmentId !== expected.assignmentId) accessDenied();
  await assertIntakeReviewGrant(context, [caseId]);
  const scope = await reviewedScope(transaction, filing, policy);
  const source = await currentSource(transaction, filing, policy);
  if (source.confirmation.mode !== 'ordinary' || !same(source.binding, expected.source)
    || source.files.length !== 1 || source.safety[0]?.preview?.pageCount !== 1) changed('RETURN_SOURCE_CHANGED');

  const { taxFilingCaseIntakePageRequest: request, taxFilingCaseIntakePageResponse: sent } =
    await import('../../database/tax-filing-case-intake-submissions');
  const { ordinaryReplacementAuthority } = await import('./ordinary-intake-authority');
  const parent = taxFilingCaseGuidedIntakeHandoff;
  const childId = source.binding.sourceSubmissionId;
  const [link] = await transaction.select({ parent, requestId: request.id,
    sourceId: request.sourceId, documentVersionId: request.predecessorVersionId }).from(sent)
    .innerJoin(request, eq(request.id, sent.replacementRequestId))
    .innerJoin(parent, and(eq(parent.id, request.submissionId), eq(parent.taxFilingCaseId, caseId)))
    .where(and(eq(sent.taxFilingCaseId, caseId), eq(sent.handoffId, childId), eq(sent.kind, 'send'),
      eq(sent.replacementVersionId, source.files[0].versionId), eq(request.expectedSourceToken, parent.reviewToken),
      eq(request.assignmentId, assignmentId), eq(request.requestingUserId, binding.userId)));
  if (!link) changed('RETURN_SOURCE_CHANGED');
  await verifyRetainedOrdinaryHandoff(transaction, link.parent);
  const submissionId = link.parent.id;
  const authority = ordinaryReplacementAuthority(approvalId, { taxFilingCaseId: caseId, submissionId,
    sourceId: link.sourceId, documentVersionId: link.documentVersionId }, 'sent', link.requestId, childId);
  const proof = sql<boolean>`(${scope.predicate}) AND (${sourcePredicate(caseId, source)}) AND (${authority})`;
  return { submissionId, requestId: link.requestId, proof };
}

/** Exact replay returns the original event, never a new revision or a claim
 * that its approval still applies. Current authority is checked first. */
async function writeCommand(transaction: Tx, filing: CaseRow, source: Source, previous: ReturnReviewSnapshot | null,
  command: ReturnReviewCommand, actor: Actor, allowedActions: readonly ReturnReviewAction[], active: readonly Grant[],
  stateCodes: readonly string[], policy: ReviewedReturnPolicy): Promise<ReturnReviewAcknowledgment> {
  const scope: Scope = actor.kind === 'client' ? 'client' : command.action === 'approve' || command.action === 'request-changes' ? 'review' : 'record';
  if (!active.some(grant => grant.scope === scope)) accessDenied();
  const payloadHash = createHash('sha256').update(canonicalGuidedJson(command)).digest('hex');
  const [replay] = await transaction.select().from(reviewedReturnEvent).where(and(eq(reviewedReturnEvent.actorUserId, actor.userId),
    eq(reviewedReturnEvent.requestId, command.requestId)));
  if (replay) {
    if (replay.caseId !== filing.id || replay.actorSessionId !== actor.sessionId || replay.actorKind !== actor.kind
      || replay.payloadHash !== payloadHash || replay.action !== command.action) changed('REQUEST_KEY_REUSED');
    return { receipt: replay.snapshot.lastEvent, matchesCurrent: previous?.lastEvent.eventId === replay.id
      && same(replay.snapshot.version.source, source.binding) };
  }
  if (source.confirmation.mode === 'ordinary' && actor.kind === 'staff'
    && (command.action === 'record' || command.action === 'submit-review' || command.action === 'approve')) {
    await assertAcceptedPreparationFee(transaction, filing.id, source.binding.sourceSubmissionId,
      command.action === 'record' ? command.agreedPreparationFeeCents : previous?.version.agreedPreparationFeeCents ?? null);
  }
  let version: PreparedReturnVersion | undefined;
  if (command.action === 'record') {
    if (actor.kind !== 'staff') accessDenied();
    const { copy, form } = await readArtifactPair(transaction, filing.id, source.binding.sourceSubmissionId, command.returnCopy, command.form8879);
    assertArtifactStorage(policy, copy, form);
    // A materially changed result cannot silently reuse the earlier complete
    // return or its authorisation form. Fee-only changes still require review.
    try { version = buildPreparedReturnVersion(command, previous, { taxYear: filing.taxYear, source: source.binding,
      requiredStateCodes: stateCodes, returnCopy: publicArtifact(copy), form8879: publicArtifact(form), returnVersionId: randomUUID() }); }
    catch (error) { mapFailure(error); }
    if (previous && !same(previous.version.results, version.results)
      && (copy && copy.artifactVersionId === previous.version.returnCopy?.artifactVersionId
        || form && form.artifactVersionId === previous.version.form8879?.artifactVersionId)) changed('RETURN_ARTIFACT_UNAVAILABLE');
  } else if (previous) {
    try { validateReturnResults(previous.version.results, stateCodes); } catch (error) { mapFailure(error); }
    await verifyArtifacts(transaction, previous.version, policy);
  }
  const timestamp = await databaseNow(transaction);
  let next: ReturnReviewSnapshot;
  try { next = advanceReturnReview(previous, command, { currentCaseRevision: filing.revision, currentSource: source.binding,
    allowedActions, eventId: randomUUID(), actorKind: actor.kind, actorUserId: actor.userId, recordedAt: timestamp.toISOString(),
    ...(version ? { newVersion: version } : {}) }); } catch (error) { mapFailure(error); }
  if (actor.kind === 'client' && await hasFilingRelease(transaction, filing.id, policy)) changed('RETURN_FILING_RELEASED');
  if (version) await transaction.insert(reviewedReturnVersion).values({ id: version.returnVersionId, caseId: filing.id,
    returnRevision: version.returnRevision, sourceSubmissionId: version.source.sourceSubmissionId, snapshot: version,
    recordedAt: timestamp, recordedByUserId: actor.userId });
  await transaction.insert(reviewedReturnEvent).values({ id: next.lastEvent.eventId, caseId: filing.id,
    returnVersionId: next.version.returnVersionId, reviewRevision: next.reviewRevision, action: next.lastEvent.action,
    phase: next.phase, actorKind: actor.kind, actorUserId: actor.userId, actorSessionId: actor.sessionId,
    requestId: command.requestId, payloadHash, reason: next.lastEvent.reason, recordedAt: timestamp, snapshot: next });
  // Only a new approval can enqueue. Exact retry already returned above.
  const notice = policy.reviewReadyNotice;
  if (notice && command.action === 'approve') {
    const publication = await publicationForApproval(transaction, filing, next);
    if (publication) await notice.enqueue(transaction, { ...publication, origin: notice.origin });
  }
  return { receipt: next.lastEvent, matchesCurrent: true };
}

/** Return review uses the existing preparation phase and assignment. */
async function staffReturn<Result>(headers: Headers, expected: { taxFilingCaseId: string; expectedViewerUserId: string; expectedViewerSessionId: string },
  policy: ReviewedReturnPolicy, write: boolean, work: (context: WorkspaceContext, filing: CaseRow, source: Source,
    record: ReturnReviewSnapshot | null, active: readonly Grant[], states: readonly string[]) => Promise<Result>): Promise<Result> {
  const caseId = uuid(expected.taxFilingCaseId);
  const practiceStates = policy.deployment ? undefined : requiredStates(policy, caseId);
  let completion: { enrollment: Awaited<ReturnType<typeof readPreparationFactEnrollment>>; assignmentId: string;
    source: Source; grants: readonly Grant[]; scope: SQL<boolean> } | undefined;
  return withWorkspaceActor(headers, { expectedViewer: { userId: expected.expectedViewerUserId, sessionId: expected.expectedViewerSessionId },
    async completionCheck(context) {
      if (!completion) accessDenied();
      const assignment = await assertPreparationFactAssignment(context, caseId, completion.enrollment);
      if (assignment.assignmentId !== completion.assignmentId) changed('RETURN_ASSIGNMENT_CHANGED');
      await assertIntakeReviewGrant(context, [caseId]);
      const filing = await lockTaxFilingCase(context.transaction, caseId, write);
      const source = await currentSource(context.transaction, filing, policy);
      if (!same(source.binding, completion.source.binding)) changed('RETURN_SOURCE_CHANGED');
      const latest = await currentRecord(context.transaction, caseId);
      const artifacts = latest && same(latest.version.source, source.binding)
        ? await verifyArtifacts(context.transaction, latest.version, policy) : null;
      return sql<boolean>`(${preparationFactEligibilityPredicate(completion.enrollment)}) AND (${sourcePredicate(caseId, source)})
        AND (${completion.scope}) AND (${sql.join(completion.grants.map(grantPredicate), sql` AND `)})
        AND (${artifactPredicate(artifacts?.copy ?? null)}) AND (${artifactPredicate(artifacts?.form ?? null)})`;
    } }, async context => {
    const enrollment = await readPreparationFactEnrollment(context);
    const filing = await lockTaxFilingCase(context.transaction, caseId, write);
    if (filing.workflowState !== 'PREP_IN_PROGRESS') accessDenied();
    const scope = await reviewedScope(context.transaction, filing, policy, practiceStates);
    await context.assertLive();
    const assignment = await assertPreparationFactAssignment(context, caseId, enrollment);
    const active = await grants(context.transaction, caseId, context.binding.userId, ['record', 'review'], enrollment.membershipRevision);
    const source = await currentSource(context.transaction, filing, policy);
    if (source.confirmation.mode === 'ordinary') {
      await readPreparationIntakeSubmissionInTransaction(context, caseId, source.binding.sourceSubmissionId,
        { ordinaryCaseId: caseId, assignmentId: assignment.assignmentId });
    } else {
      await readPreparationIntakeSubmissionInTransaction(context, caseId, source.binding.sourceSubmissionId);
    }
    completion = { enrollment, assignmentId: assignment.assignmentId, source, grants: active, scope: scope.predicate };
    return work(context, filing, source, await currentRecord(context.transaction, caseId), active, scope.states);
  });
}

/** Practice only. The caller separately checks the named officer and both
 * signer actions. Assignment or a return review alone cannot authorize them. */
export function withPracticeOfficerReturn<T>(headers: Headers, expected: {
  taxFilingCaseId: string; expectedViewerUserId: string; expectedViewerSessionId: string;
  membershipRevision: number; returnVersionId: string; reviewRevision: number; approvalEventId: string;
}, policy: ReviewedReturnPolicy, write: boolean, work: (transaction: Tx) => Promise<T>) {
  if (policy.deployment || !policy.practiceCases.some(item => item.taxFilingCaseId === expected.taxFilingCaseId)) accessDenied();
  return staffReturn(headers, expected, policy, write, async (context, _filing, _source, record, active) => {
    if (!context.membership || context.membership.revision !== expected.membershipRevision
      || context.binding.userId !== expected.expectedViewerUserId || context.binding.sessionId !== expected.expectedViewerSessionId
      || !active.some(grant => grant.scope === 'review') || record?.phase !== 'approved'
      || record.approval?.eventId !== expected.approvalEventId || record.reviewRevision !== expected.reviewRevision
      || record.version.returnVersionId !== expected.returnVersionId) accessDenied();
    const result = await work(context.transaction);
    await context.assertLive();
    return result;
  });
}

export function recordStaffReviewedReturn(headers: Headers, value: unknown, policy: ReviewedReturnPolicy) {
  const command = parseCommand(value);
  if (command.action === 'decline') accessDenied();
  return staffReturn(headers, command, policy, true, (context, filing, source, record, active, states) =>
    writeCommand(context.transaction, filing, source, record, command,
      { userId: context.binding.userId, sessionId: context.binding.sessionId, kind: 'staff' }, staffActions(record, source, active), active, states, policy));
}

export function readStaffReviewedReturn(headers: Headers, expected: { taxFilingCaseId: string; expectedViewerUserId: string; expectedViewerSessionId: string },
  policy: ReviewedReturnPolicy): Promise<StaffReturnReview> {
  return staffReturn(headers, expected, policy, false, async (context, filing, source, record, active, states) => {
    const rows = await context.transaction.select().from(reviewedReturnArtifact).where(and(eq(reviewedReturnArtifact.caseId, filing.id),
      eq(reviewedReturnArtifact.sourceSubmissionId, source.binding.sourceSubmissionId), eq(reviewedReturnArtifact.retentionActive, true),
      sql`${reviewedReturnArtifact.checkedAt} <= clock_timestamp()`)).limit(100);
    const sourceMatchesCurrent = record === null || same(record.version.source, source.binding);
    return { taxFilingCaseId: filing.id, taxYear: filing.taxYear, caseRevision: filing.revision, sourceSubmissionId: source.binding.sourceSubmissionId,
      sourceMatchesCurrent, requiredStateCodes: states, record, allowedActions: staffActions(record, source, active),
      artifacts: rows.filter(row => !policy.deployment || policy.deployment.admitsArtifact(row))
        .map(row => ({ kind: row.kind, artifact: publicArtifact(row)! })) };
  });
}

function ownCasePredicate(caseId: string, userId: string, accessRevision: number): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${taxFilingCase} JOIN ${taxFilingCaseClientAccess}
    ON ${taxFilingCaseClientAccess.taxFilingCaseId} = ${taxFilingCase.id}
    WHERE ${taxFilingCase.id} = ${caseId} AND ${taxFilingCase.createdByUserId} = ${userId}
    AND ${taxFilingCaseClientAccess.userId} = ${userId} AND ${taxFilingCaseClientAccess.revision} = ${accessRevision}
    AND ${taxFilingCaseClientAccess.revokedAt} IS NULL)`;
}
async function ownCaseAccessRevision(transaction: Tx, filing: CaseRow, userId: string) {
  const [access] = await transaction.select({ revision: taxFilingCaseClientAccess.revision }).from(taxFilingCaseClientAccess)
    .innerJoin(taxFilingCase, eq(taxFilingCase.id, taxFilingCaseClientAccess.taxFilingCaseId))
    .where(and(eq(taxFilingCase.id, filing.id), eq(taxFilingCase.createdByUserId, userId), eq(taxFilingCaseClientAccess.userId, userId),
      isNull(taxFilingCaseClientAccess.revokedAt)));
  if (!access) accessDenied();
  return access.revision;
}

/** Case lock already held. This is the single natural-person publication
 * recipient in the first practice slice. Spouse/signer grants are distinct. */
async function publicationForApproval(transaction: Tx, filing: CaseRow, record: ReturnReviewSnapshot): Promise<ReviewReadyPublication | null> {
  const event = record.approval;
  if (record.phase !== 'approved' || !event || event.action !== 'approve' || event.phase !== 'approved' || event.actorKind !== 'staff') return null;
  const [recipient] = await transaction.select({ userId: user.id, email: user.email, revision: taxFilingCaseClientAccess.revision,
    locale: taxFilingCaseNotificationPreference.locale, preferenceRevision: taxFilingCaseNotificationPreference.membershipRevision })
    .from(taxFilingCase).innerJoin(taxFilingCaseClientAccess, and(eq(taxFilingCaseClientAccess.taxFilingCaseId, taxFilingCase.id),
      eq(taxFilingCaseClientAccess.userId, taxFilingCase.createdByUserId)))
    .innerJoin(user, eq(user.id, taxFilingCaseClientAccess.userId)).leftJoin(taxFilingCaseNotificationPreference, and(
      eq(taxFilingCaseNotificationPreference.taxFilingCaseId, filing.id), eq(taxFilingCaseNotificationPreference.userId, user.id)))
    .where(and(eq(taxFilingCase.id, filing.id), isNull(taxFilingCaseClientAccess.revokedAt), eq(user.emailVerified, true))).limit(1);
  if (!recipient) return null;
  const clientGrantId = await readCurrentReviewedReturnClientGrantInTransaction(transaction, filing.id, recipient.userId);
  if (!clientGrantId) return null;
  return { event: { eventId: event.eventId, taxFilingCaseId: filing.id, returnVersionId: event.returnVersionId,
    reviewRevision: event.reviewRevision, action: 'approve', phase: 'approved', actorKind: 'staff' }, clientGrantId,
    recipientUserId: recipient.userId, membershipRevision: recipient.revision, recipientEmail: canonicalEmail(recipient.email),
    locale: recipient.preferenceRevision === recipient.revision && recipient.locale === 'sw' ? 'sw' : 'en' };
}

/** Internal worker join; the worker must separately admit the exact live
 * delivery attempt and configured destination. This returns no document or
 * financial fields. Never mount it as a browser endpoint. A changed source,
 * approval, recipient, grant, access revision, address or locale holds mail. */
export async function readReviewReadyPublicationInTransaction(transaction: Tx, expected: Readonly<{
  eventId: string; taxFilingCaseId: string; returnVersionId: string; reviewRevision: number; clientGrantId: string;
  recipientUserId: string; membershipRevision: number; recipientEmail: string; locale: 'en' | 'sw';
}>, policy: ReviewedReturnPolicy): Promise<boolean> {
  try { return await currentReviewReadyPublication(transaction, expected, policy); }
  catch (error) {
    if (isAPIError(error) && (error.statusCode === 403 || error.statusCode === 409)) return false;
    throw error;
  }
}
async function currentReviewReadyPublication(transaction: Tx, expected: Readonly<{
  eventId: string; taxFilingCaseId: string; returnVersionId: string; reviewRevision: number; clientGrantId: string;
  recipientUserId: string; membershipRevision: number; recipientEmail: string; locale: 'en' | 'sw';
}>, policy: ReviewedReturnPolicy): Promise<boolean> {
  const caseId = uuid(expected.taxFilingCaseId);
  const practiceStates = policy.deployment ? undefined : requiredStates(policy, caseId);
  const filing = await lockTaxFilingCase(transaction, caseId, false);
  if (filing.workflowState !== 'PREP_IN_PROGRESS') return false;
  const scope = await reviewedScope(transaction, filing, policy, practiceStates);
  const source = await currentSource(transaction, filing, policy), current = await currentRecord(transaction, caseId);
  if (!current || current.phase !== 'approved' || !current.version.returnCopy || !same(current.version.source, source.binding)) return false;
  assertReviewedScope(current.version, scope.states);
  const artifacts = await verifyArtifacts(transaction, current.version, policy);
  const publication = await publicationForApproval(transaction, filing, current);
  if (!publication || publication.event.eventId !== expected.eventId || publication.event.returnVersionId !== expected.returnVersionId
    || publication.event.reviewRevision !== expected.reviewRevision || publication.clientGrantId !== expected.clientGrantId
    || publication.recipientUserId !== expected.recipientUserId || publication.membershipRevision !== expected.membershipRevision
    || publication.recipientEmail !== expected.recipientEmail || publication.locale !== expected.locale) return false;
  const final = await transaction.execute<{ allowed: boolean }>(sql`SELECT (${sourcePredicate(caseId, source)}) AND (${scope.predicate})
    AND (${artifactPredicate(artifacts.copy)}) AND (${artifactPredicate(artifacts.form)})
    AND (${ownCasePredicate(caseId, publication.recipientUserId, publication.membershipRevision)})
    AND (${reviewedReturnClientGrantPredicate(caseId, publication.recipientUserId, publication.clientGrantId)})
    AND EXISTS (SELECT 1 FROM ${user} WHERE ${user.id} = ${publication.recipientUserId}
      AND ${user.emailVerified} = true AND lower(${user.email}) = ${publication.recipientEmail})
    AND COALESCE((SELECT CASE WHEN ${taxFilingCaseNotificationPreference.membershipRevision} = ${publication.membershipRevision}
      AND ${taxFilingCaseNotificationPreference.locale} = 'sw' THEN 'sw' ELSE 'en' END
      FROM ${taxFilingCaseNotificationPreference} WHERE ${taxFilingCaseNotificationPreference.taxFilingCaseId} = ${caseId}
      AND ${taxFilingCaseNotificationPreference.userId} = ${publication.recipientUserId}), 'en') = ${publication.locale} AS allowed`);
  return final.rows[0]?.allowed === true;
}
type ClientReturnWork<Result> = (transaction: Tx, actor: Actor, filing: CaseRow, source: Source, record: ReturnReviewSnapshot | null,
  active: readonly Grant[], states: readonly string[], accessRevision: number, scopeKey: string | null) => Promise<Result>;
type ClientGuard = NonNullable<Awaited<ReturnType<typeof lockDashboardSessionAccess>>['assertCurrent']>;

async function clientReturnInTransaction<Result>(transaction: Tx, binding: CurrentSessionBinding, assertCurrent: ClientGuard,
  caseId: string, policy: ReviewedReturnPolicy, practiceStates: readonly string[] | undefined,
  write: boolean, work: ClientReturnWork<Result>): Promise<Result> {
  const filing = await lockTaxFilingCase(transaction, caseId, write);
  if (filing.workflowState !== 'PREP_IN_PROGRESS') accessDenied();
  const scope = await reviewedScope(transaction, filing, policy, practiceStates);
  const accessRevision = await ownCaseAccessRevision(transaction, filing, binding.userId);
  const own = ownCasePredicate(caseId, binding.userId, accessRevision);
  await assertCurrent(own);
  const active = await grants(transaction, caseId, binding.userId, ['client'], null);
  const source = await currentSource(transaction, filing, policy);
  const actor: Actor = { userId: binding.userId, sessionId: binding.sessionId, kind: 'client' };
  const result = await work(transaction, actor, filing, source, await currentRecord(transaction, caseId), active, scope.states, accessRevision, scope.scopeKey);
  const fresh = await currentSource(transaction, filing, policy);
  if (!same(source.binding, fresh.binding)) changed('RETURN_SOURCE_CHANGED');
  const current = await currentRecord(transaction, caseId);
  const artifacts = current && same(current.version.source, fresh.binding) ? await verifyArtifacts(transaction, current.version, policy) : null;
  await assertCurrent(sql<boolean>`(${own}) AND (${scope.predicate}) AND (${grantPredicate(active[0])}) AND (${sourcePredicate(caseId, fresh)})
    AND (${artifactPredicate(artifacts?.copy ?? null)}) AND (${artifactPredicate(artifacts?.form ?? null)})`);
  return result;
}

function withClientReturnTransaction<Result>(binding: CurrentSessionBinding, work: (transaction: Tx) => Promise<Result>) {
  return getDatabase().transaction(async transaction => {
    await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`);
    await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId)).for('share');
    return work(transaction);
  }, { isolationLevel: 'read committed' });
}

async function clientReturn<Result>(headers: Headers, caseId: string, policy: ReviewedReturnPolicy, write: boolean,
  work: ClientReturnWork<Result>): Promise<Result> {
  caseId = uuid(caseId);
  const practiceStates = policy.deployment ? undefined : requiredStates(policy, caseId);
  const binding = await resolveCurrentSession(headers);
  return withClientReturnTransaction(binding, async transaction => {
    const { assertCurrent } = await lockDashboardSessionAccess(transaction, binding);
    if (!assertCurrent) accessDenied();
    return clientReturnInTransaction(transaction, binding, assertCurrent, caseId, policy, practiceStates, write, work);
  });
}

/** Private custody port. The only locator is the trusted registry value; the
 * caller cannot specify a URL, storage key, metadata, or an alternate version. */
export interface ReviewedReturnCopyCustody {
  readExact(artifact: Readonly<{ storageLocator: Readonly<Record<string, unknown>>; artifactVersionId: string;
    sha256: string; sizeBytes: number; contentType: 'application/pdf' }>, signal?: AbortSignal): Promise<Uint8Array>;
}
type CopyInput = Readonly<{ taxFilingCaseId: string; returnVersionId: string; reviewRevision: number; artifactVersionId: string }>;
export type ReviewedReturnPracticeArtifactReader = <T>(headers: Headers, selection: PracticeAuthorizationBinding,
  read: (transaction: Tx, expected: PracticeAuthorizationExpected, viewer: CurrentSessionBinding) => Promise<T>,
  recordDelivery?: boolean) => Promise<T>;

async function readCustodyPdf(copy: ArtifactRow, custody: ReviewedReturnCopyCustody, signal?: AbortSignal) {
  const bytes = Buffer.from(await custody.readExact({ storageLocator: copy.storageLocator,
    artifactVersionId: copy.artifactVersionId, sha256: copy.sha256, sizeBytes: copy.sizeBytes,
    contentType: 'application/pdf' }, signal));
  if (bytes.length !== copy.sizeBytes || bytes.subarray(0, 5).toString('ascii') !== '%PDF-'
    || createHash('sha256').update(bytes).digest('hex') !== copy.sha256) {
    bytes.fill(0);
    changed('RETURN_ARTIFACT_UNAVAILABLE');
  }
  return bytes;
}

function latestReturnEventId(transaction: Tx, caseId: string) {
  return transaction.select({ id: reviewedReturnEvent.id }).from(reviewedReturnEvent)
    .where(eq(reviewedReturnEvent.caseId, caseId)).orderBy(desc(reviewedReturnEvent.reviewRevision)).limit(1);
}

/** A read-only snapshot after Case SHARE. The newest handoff and event still
 * win even if their companion rows are missing. */
async function readCopyCaseBundle(transaction: Tx, caseId: string, userId: string) {
  const copy = alias(reviewedReturnArtifact, 'approved_return_copy');
  const form = alias(reviewedReturnArtifact, 'approved_return_form');
  const latestHandoff = transaction.select({ id: taxFilingCaseGuidedIntakeHandoff.id }).from(taxFilingCaseGuidedIntakeHandoff)
    .where(eq(taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId, caseId))
    .orderBy(desc(taxFilingCaseGuidedIntakeHandoff.createdAt), desc(taxFilingCaseGuidedIntakeHandoff.id)).limit(1);
  const latestSelection = transaction.select({ id: taxFilingCaseIntakeRuleSelection.id }).from(taxFilingCaseIntakeRuleSelection)
    .where(eq(taxFilingCaseIntakeRuleSelection.taxFilingCaseId, caseId))
    .orderBy(desc(taxFilingCaseIntakeRuleSelection.sequence)).limit(1);
  const rows = await transaction.select({
    accessRevision: taxFilingCaseClientAccess.revision, grantId: reviewedReturnGrant.id,
    intake: taxFilingCaseIntake,
    guided: { taxFilingCaseId: taxFilingCaseGuidedIntake.taxFilingCaseId, guidedAnswers: taxFilingCaseGuidedIntake.guidedAnswers,
      documentReceipts: taxFilingCaseGuidedIntake.documentReceipts },
    handoff: taxFilingCaseGuidedIntakeHandoff, versions: taxFilingCaseIntakeSubmissionVersions,
    selection: taxFilingCaseIntakeRuleSelection, event: reviewedReturnEvent, version: reviewedReturnVersion,
    copy, form,
  }).from(taxFilingCase).innerJoin(taxFilingCaseClientAccess, and(
    eq(taxFilingCaseClientAccess.taxFilingCaseId, taxFilingCase.id), eq(taxFilingCaseClientAccess.userId, userId),
    isNull(taxFilingCaseClientAccess.revokedAt)))
    .innerJoin(reviewedReturnGrant, grantWhere(caseId, userId, 'client', null))
    .leftJoin(taxFilingCaseIntake, eq(taxFilingCaseIntake.taxFilingCaseId, taxFilingCase.id))
    .leftJoin(taxFilingCaseGuidedIntake, eq(taxFilingCaseGuidedIntake.taxFilingCaseId, taxFilingCaseIntake.taxFilingCaseId))
    .leftJoin(taxFilingCaseGuidedIntakeHandoff, sql`${taxFilingCaseGuidedIntakeHandoff.id} = (${latestHandoff})`)
    .leftJoin(taxFilingCaseIntakeSubmissionVersions, eq(taxFilingCaseIntakeSubmissionVersions.handoffId, taxFilingCaseGuidedIntakeHandoff.id))
    .leftJoin(taxFilingCaseIntakeRuleSelection, sql`${taxFilingCaseIntakeRuleSelection.id} = (${latestSelection})`)
    .leftJoin(reviewedReturnEvent, sql`${reviewedReturnEvent.id} = (${latestReturnEventId(transaction, caseId)})`)
    .leftJoin(reviewedReturnVersion, and(eq(reviewedReturnVersion.caseId, reviewedReturnEvent.caseId),
      eq(reviewedReturnVersion.id, reviewedReturnEvent.returnVersionId)))
    // Compare saved JSON to typed registry IDs. A malformed selection can
    // only leave the joined row absent; it cannot be cast into authority.
    .leftJoin(copy, and(eq(copy.caseId, reviewedReturnVersion.caseId),
      eq(copy.sourceSubmissionId, reviewedReturnVersion.sourceSubmissionId), eq(copy.kind, 'return-copy'),
      eq(copy.retentionActive, true), sql`${copy.checkedAt} <= clock_timestamp()`,
      sql`to_jsonb(${copy.artifactId}::text) = (${reviewedReturnVersion.snapshot} #> '{returnCopy,artifactId}')`,
      sql`to_jsonb(${copy.artifactVersionId}::text) = (${reviewedReturnVersion.snapshot} #> '{returnCopy,artifactVersionId}')`))
    .leftJoin(form, and(eq(form.caseId, reviewedReturnVersion.caseId),
      eq(form.sourceSubmissionId, reviewedReturnVersion.sourceSubmissionId), eq(form.preparedPackageId, copy.preparedPackageId),
      eq(form.kind, 'form-8879'), eq(form.retentionActive, true), sql`${form.checkedAt} <= clock_timestamp()`,
      sql`to_jsonb(${form.artifactId}::text) = (${reviewedReturnVersion.snapshot} #> '{form8879,artifactId}')`,
      sql`to_jsonb(${form.artifactVersionId}::text) = (${reviewedReturnVersion.snapshot} #> '{form8879,artifactVersionId}')`))
    .where(and(eq(taxFilingCase.id, caseId), eq(taxFilingCase.createdByUserId, userId))).limit(2);
  if (!rows.length) accessDenied();
  if (rows.length !== 1) unavailable();
  return rows[0];
}

async function copyAdmission(binding: CurrentSessionBinding, input: CopyInput, caseId: string, policy: ReviewedReturnPolicy,
  practiceStates: readonly string[] | undefined) {
  return withClientReturnTransaction(binding, async transaction => {
    const session = await lockResourceSessionAccess(transaction, binding, selectAccountSessionPolicy);
    const status = session.initialStatus ?? await session.readStatus();
    if (status.reason !== null) accessDenied();
    const filing = await lockTaxFilingCase(transaction, caseId, false, session.lockAndAssertCurrent);
    if (filing.workflowState !== 'PREP_IN_PROGRESS') accessDenied();
    const scope = await reviewedScope(transaction, filing, policy, practiceStates);
    const saved = await readCopyCaseBundle(transaction, caseId, binding.userId);
    if (!saved.handoff || !saved.versions) changed('RETURN_SOURCE_CHANGED');
    const { intake } = saved;
    if (!intake || filing.taxYear !== 2026 || !Number.isSafeInteger(intake.revision) || intake.revision < 1
      || !(intake.updatedAt instanceof Date) || !Number.isFinite(intake.updatedAt.getTime())) {
      throw new APIError('SERVICE_UNAVAILABLE', { code: 'INTAKE_UNAVAILABLE' });
    }
    const draft = projectGuidedIntake({ taxFilingCaseId: caseId, taxYear: 2026, revision: intake.revision,
      updatedAt: intake.updatedAt.toISOString(), answers: { filingStatus: intake.filingStatus,
        residenceState: intake.residenceState, dependentCount: intake.dependentCount },
    }, saved.guided ?? undefined, { required: true });
    if (!saved.selection) changed('RETURN_SOURCE_CHANGED');
    const source = await validateSource(transaction, filing, saved.handoff, saved.versions, draft, saved.selection, binding.userId, policy);
    const record = projectCurrentRecord(caseId, saved.event, saved.version);
    if (!record || record.phase !== 'approved' || !record.approval || !same(record.version.source, source.binding)
      || record.version.returnVersionId !== input.returnVersionId || record.reviewRevision !== input.reviewRevision
      || record.version.returnCopy?.artifactVersionId !== input.artifactVersionId) changed('RETURN_CHANGED');
    assertReviewedScope(record.version, scope.states);
    const { copy, form } = saved;
    verifyArtifactPair(copy, form);
    assertArtifactProjection(record.version, copy, form);
    assertArtifactStorage(policy, copy, form);
    if (!copy || copy.sizeBytes > 16 * 1024 * 1024) changed('RETURN_ARTIFACT_UNAVAILABLE');
    // The Case lock pins the source and approval for this read. Time-dependent
    // authority and safety must still hold in the same fresh native statement.
    await session.assertCurrent(sql<boolean>`(${ownCasePredicate(caseId, binding.userId, saved.accessRevision)}) AND (${scope.predicate})
      AND (${reviewedReturnClientGrantPredicate(caseId, binding.userId, saved.grantId)}) AND (${sourcePredicate(caseId, source)})
      AND (${artifactPredicate(copy)}) AND (${artifactPredicate(form)})
      AND ${record.approval.eventId} = (${latestReturnEventId(transaction, caseId)})`);
    const actor: Actor = { userId: binding.userId, sessionId: binding.sessionId, kind: 'client' };
    return { copy, actor, grantId: saved.grantId, accessRevision: saved.accessRevision,
      approvalEventId: record.approval.eventId, scopeKey: scope.scopeKey };
  });
}

/** Database locks are released during private storage I/O. No bytes leave the service unless the exact current authority,
 * source, approval, private locator, hash and size still match afterward. */
export async function readClientReviewedReturnCopy(headers: Headers, input: CopyInput, policy: ReviewedReturnPolicy,
  custody: ReviewedReturnCopyCustody, signal?: AbortSignal, measureProtectedFile: MeasureProtectedFile = (_phase, work) => work()) {
  signal?.throwIfAborted();
  const { binding, caseId, practiceStates, first } = await measureProtectedFile('initial_admission', async () => {
    const caseId = uuid(input.taxFilingCaseId);
    const practiceStates = policy.deployment ? undefined : requiredStates(policy, caseId);
    const binding = await resolveCurrentSession(headers);
    return { binding, caseId, practiceStates, first: await copyAdmission(binding, input, caseId, policy, practiceStates) };
  });
  const bytes = await measureProtectedFile('private_file_read', () => readCustodyPdf(first.copy, custody, signal));
  try {
    signal?.throwIfAborted();
    const latest = await measureProtectedFile('final_admission', () => copyAdmission(binding, input, caseId, policy, practiceStates));
    if (!same(first, latest) || first.copy.checkedAt.getTime() !== latest.copy.checkedAt.getTime()) changed('RETURN_CHANGED');
    signal?.throwIfAborted();
    return { bytes, contentType: 'application/pdf' as const, artifactVersionId: first.copy.artifactVersionId };
  } catch (error) {
    bytes.fill(0);
    throw error;
  }
}

/** Separate practice permission, including for a spouse who does not own the case. */
export async function readPracticeReviewedReturnCopy(headers: Headers, input: CopyInput,
  readPracticeArtifact: ReviewedReturnPracticeArtifactReader, custody: ReviewedReturnCopyCustody, signal?: AbortSignal,
  measureProtectedFile: MeasureProtectedFile = (_phase, work) => work(),
  onPracticeCopy?: (transaction: Tx, viewer: CurrentSessionBinding, expected: PracticeAuthorizationExpected,
    artifactVersionId: string) => Promise<void>,
  renderPreview?: (pdf: Buffer) => Promise<Buffer>) {
  const { taxFilingCaseId, returnVersionId, reviewRevision, artifactVersionId } = input;
  const selection = { taxFilingCaseId, returnVersionId, reviewRevision };
  type Admission = { artifact: ArtifactRow; expected: PracticeAuthorizationExpected; viewer: CurrentSessionBinding };
  const admit = (first?: Admission) => readPracticeArtifact(headers, selection, async (transaction, expected, viewer) => {
    if (expected.taxFilingCaseId !== taxFilingCaseId || expected.returnVersionId !== returnVersionId
      || expected.reviewRevision !== reviewRevision) changed('RETURN_CHANGED');
    if (artifactVersionId !== expected.returnCopy.artifactVersionId
      && artifactVersionId !== expected.form8879.artifactVersionId) accessDenied();
    const { copy, form } = await readArtifactPair(transaction, taxFilingCaseId, expected.source.sourceSubmissionId,
      expected.returnCopy, expected.form8879);
    if (!copy || !form || !same(publicArtifact(copy), expected.returnCopy) || !same(publicArtifact(form), expected.form8879))
      changed('RETURN_ARTIFACT_UNAVAILABLE');
    const latest = { artifact: artifactVersionId === copy.artifactVersionId ? copy : form, expected, viewer };
    if (first) {
      if (!same(first, latest) || first.artifact.checkedAt.getTime() !== latest.artifact.checkedAt.getTime()) changed('RETURN_CHANGED');
      signal?.throwIfAborted();
      await onPracticeCopy?.(transaction, viewer, expected, artifactVersionId);
      signal?.throwIfAborted();
    }
    return latest;
  }, Boolean(first && onPracticeCopy));
  signal?.throwIfAborted();
  const first = await measureProtectedFile('initial_admission', () => admit());
  // Render while the database locks are released. A failed conversion must
  // never reach the final signer check that records delivery.
  const bytes = await measureProtectedFile('private_file_read', async () => {
    const pdf = await readCustodyPdf(first.artifact, custody, signal);
    if (!renderPreview) return pdf;
    try { return await renderPreview(pdf); } finally { pdf.fill(0); }
  });
  try {
    signal?.throwIfAborted();
    await measureProtectedFile('final_admission', () => admit(first));
    signal?.throwIfAborted();
    return { bytes, contentType: renderPreview ? 'image/png' as const : 'application/pdf' as const,
      artifactVersionId, kind: first.artifact.kind };
  } catch (error) {
    bytes.fill(0);
    throw error;
  }
}

async function projectClientReviewedReturn(transaction: Tx, filing: CaseRow, source: Source, record: ReturnReviewSnapshot | null,
  states: readonly string[], clientUserId: string, policy: ReviewedReturnPolicy): Promise<ClientReviewedReturn> {
    const current = record && same(record.version.source, source.binding) ? record : null;
    if (current?.phase === 'approved') assertReviewedScope(current.version, states);
    const published = current?.phase === 'approved' && current.approval && current.version.returnCopy ? {
      approvedAt: current.approval.recordedAt, results: current.version.results, agreedPreparationFeeCents: current.version.agreedPreparationFeeCents,
      returnCopy: (await verifyArtifacts(transaction, current.version, policy)).copy ? current.version.returnCopy : null,
    } : null;
    const allowedActions = clientActions(current, source);
    const filingReleased = allowedActions.includes('request-changes') && await hasFilingRelease(transaction, filing.id, policy);
    const event = current?.lastEvent;
    const currentClientChangeRequestedAt = current?.phase === 'changes-requested' && event?.action === 'request-changes'
      && event.actorKind === 'client' && event.actorUserId === clientUserId && event.taxFilingCaseId === filing.id
      && event.returnVersionId === current.version.returnVersionId && event.reviewRevision === current.reviewRevision
      ? event.recordedAt : undefined;
    return { taxFilingCaseId: filing.id, taxYear: filing.taxYear, caseRevision: filing.revision,
      reviewRevision: current?.reviewRevision ?? 0, returnVersionId: current?.version.returnVersionId ?? null,
      phase: current?.phase === 'approved' || current?.phase === 'changes-requested' || current?.phase === 'declined' ? current.phase
        : record ? 'unavailable' : 'not-prepared',
      published: published?.returnCopy ? { ...published, returnCopy: published.returnCopy } : null,
      allowedActions: filingReleased ? [] : allowedActions,
      ...(filingReleased && { filingReleased: true }),
      ...(currentClientChangeRequestedAt && { currentClientChangeRequestedAt }) };
}

export function readClientReviewedReturn(headers: Headers, caseId: string, policy: ReviewedReturnPolicy): Promise<ClientReviewedReturn> {
  return clientReturn(headers, caseId, policy, false, (transaction, actor, filing, source, record, _active, states) =>
    projectClientReviewedReturn(transaction, filing, source, record, states, actor.userId, policy));
}

type DashboardReviewedReturn = ClientReviewedReturnDashboard & Readonly<{
  verifiedFiling?: Awaited<ReturnType<typeof readDashboardManualFilingInTransaction>>;
  preparationFee?: Awaited<ReturnType<typeof readDashboardPreparationFeeInTransaction>>;
  preparationFeeCheckoutReady?: true;
}>;

/** Optional projection on the existing Dashboard connection. The caller already
 * holds native user/session locks and supplies its real completion guard. Do
 * not guess a selected case when more than one eligible return belongs to it. */
export async function readDashboardReviewedReturnInTransaction(transaction: Tx, binding: CurrentSessionBinding,
  assertCurrent: ClientGuard, policy: ReviewedReturnPolicy,
  officeFeeForScope?: (caseId: string, scopeKey: string) => Readonly<{
    read: PreparationFeeReadPolicy; checkoutAvailable: boolean;
  }> | undefined): Promise<DashboardReviewedReturn | null> {
  const caseIds = policy.practiceCases.map(item => item.taxFilingCaseId);
  const deployment = policy.deployment;
  if (!(deployment ? deployment.scopes.length : caseIds.length)) return null;
  const eligibleCase = deployment ? and(
    sql`EXISTS (SELECT 1 FROM ${preparationCase} WHERE ${and(eq(preparationCase.caseId, taxFilingCase.id),
      eq(preparationCase.consentCurrent, true), eq(preparationCase.readinessCurrent, true),
      or(...deployment.scopes.map(scope => and(eq(preparationCase.scopeKey, scope.scopeKey), eq(taxFilingCase.taxYear, scope.taxYear)))))})`,
    sql`EXISTS (SELECT 1 FROM ${reviewedReturnGrant} WHERE ${grantWhere(taxFilingCase.id, binding.userId, 'client', null)})`,
  ) : inArray(taxFilingCase.id, caseIds);
  const cases = await transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
    .innerJoin(taxFilingCaseClientAccess, eq(taxFilingCaseClientAccess.taxFilingCaseId, taxFilingCase.id))
    .where(and(eligibleCase, eq(taxFilingCase.createdByUserId, binding.userId),
      eq(taxFilingCaseClientAccess.userId, binding.userId), isNull(taxFilingCaseClientAccess.revokedAt),
      eq(taxFilingCase.workflowState, 'PREP_IN_PROGRESS'))).limit(2);
  if (cases.length !== 1) return null;
  const caseId = cases[0].id;
  try {
    return await clientReturnInTransaction(transaction, binding, assertCurrent, caseId, policy, undefined, false,
      async (tx, actor, filing, source, record, _active, states, _accessRevision, scopeKey) => {
        const review = await projectClientReviewedReturn(tx, filing, source, record, states, actor.userId, policy);
        const dashboard = { review, submission: source.confirmation, receivedFileCount: source.files.length };
        if (deployment) {
          if (review.phase !== 'approved' || !review.published || !review.returnVersionId) return dashboard;
          const selection = { taxFilingCaseId: filing.id, returnVersionId: review.returnVersionId, reviewRevision: review.reviewRevision };
          const { manualFiling, preparationFee } = policy.dashboardOffice ?? {};
          const verifiedFiling = manualFiling?.caseId === filing.id
            ? await (await import('./manual-filing')).readDashboardManualFilingInTransaction(tx, binding, assertCurrent, selection,
              { ...manualFiling, reviewedReturn: policy }) : undefined;
          const office = scopeKey === null ? undefined : officeFeeForScope?.(filing.id, scopeKey);
          const feeRead = office?.read ?? (preparationFee?.caseId === filing.id ? { ...preparationFee, reviewedReturn: policy } : undefined);
          const verifiedFee = feeRead && await (await import('./preparation-fee'))
            .readDashboardPreparationFeeInTransaction(tx, binding, assertCurrent, selection, feeRead);
          const checkoutReady = office?.checkoutAvailable && (review.published.agreedPreparationFeeCents ?? 0) > 0
            && record && returnContentsReadyForSigning(record, source.binding);
          return { ...dashboard, ...(verifiedFiling && { verifiedFiling }), ...(verifiedFee && { preparationFee: verifiedFee }),
            ...(checkoutReady && { preparationFeeCheckoutReady: true as const }) };
        }
        if (policy.filingPracticeEnabled !== true) return dashboard;
        const { readClientFilingSummaryInTransaction } = await import('./filing-attempts');
        const filingSummary = await readClientFilingSummaryInTransaction(tx, binding, assertCurrent, filing.id, policy);
        return filingSummary ? { ...dashboard, filingSummary } : dashboard;
      });
  } catch (error) {
    if (isAPIError(error) && [403, 409].includes(error.statusCode)) return null;
    throw error;
  }
}

export function respondToReviewedReturn(headers: Headers, value: unknown, policy: ReviewedReturnPolicy) {
  const command = parseCommand(value);
  if (command.action !== 'request-changes' && command.action !== 'decline') accessDenied();
  return clientReturn(headers, command.taxFilingCaseId, policy, true, (transaction, actor, filing, source, record, active, states) => {
    if (actor.userId !== command.expectedViewerUserId || actor.sessionId !== command.expectedViewerSessionId) accessDenied();
    return writeCommand(transaction, filing, source, record, command, actor, clientActions(record, source), active, states, policy);
  });
}

/** Server-only approval join. The caller owns native admission and its domain
 * grant, and holds the Case lock. This read supplies no signer or filing authority. */
export async function readApprovedReturnInTransaction(transaction: Tx, expected: { taxFilingCaseId: string } & (
  { returnVersionId: string; reviewRevision?: number } | { sourceSubmissionId: string }
), policy: ReviewedReturnPolicy) {
  const caseId = uuid(expected.taxFilingCaseId);
  const practiceStates = policy.deployment ? undefined : requiredStates(policy, caseId);
  const filing = await lockTaxFilingCase(transaction, caseId, false);
  if (filing.workflowState !== 'PREP_IN_PROGRESS') accessDenied();
  const scope = await reviewedScope(transaction, filing, policy, practiceStates);
  const source = await currentSource(transaction, filing, policy), record = await currentRecord(transaction, caseId);
  if (!record || !returnContentsReadyForSigning(record, source.binding)) changed('RETURN_CHANGED');
  if ('sourceSubmissionId' in expected
    ? record.version.source.sourceSubmissionId !== expected.sourceSubmissionId
    : record.version.returnVersionId !== expected.returnVersionId
      || expected.reviewRevision !== undefined && record.reviewRevision !== expected.reviewRevision) changed('RETURN_CHANGED');
  try { validateReturnResults(record.version.results, scope.states); } catch (error) { mapFailure(error); }
  const artifacts = await verifyArtifacts(transaction, record.version, policy);
  return { record, currentSourcePredicate: sql<boolean>`(${sourcePredicate(caseId, source)}) AND (${scope.predicate})
    AND (${artifactPredicate(artifacts.copy)}) AND (${artifactPredicate(artifacts.form)})` };
}
