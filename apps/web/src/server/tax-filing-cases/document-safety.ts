import 'server-only';

import { documentSafetyPolicy, documentSafetyPolicySha256, digest, object, checkedFile, sameVersion, derivatives, evidence, isDocumentCustodyLocator, type Version, type Attempt, type Result, type DocumentDerivative } from './document-model';
import type { CustodyLocator } from './intake-s3-custody';
import { enqueueDocumentProcessing } from './document-processing';
export { documentSafetyPolicy, documentSafetyPolicySha256 } from './document-model';
export type { DocumentDerivative, DocumentProcessingEvidence } from './document-model';
export { recordDocumentProcessingResult, consumeDocumentProcessingAttempt, createDocumentProcessingPorts,
  enqueueDocumentProcessing } from './document-processing';
export type { DocumentProcessingTask } from './document-processing';

import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { taxFilingCaseDocumentVersion as version, taxFilingCaseDocumentCurrent as current, taxFilingCaseDocumentProcessingAttempt as attempt,
  taxFilingCaseDocumentProcessingResult as result, taxFilingCaseDocumentPreviewGrant as previewGrant } from '../../database/tax-filing-case-document-safety';
import { isGuidedDocumentReceipts, isIntakeDocumentSafety } from '../../features/client-account/intake-contracts';
import type { GuidedDocumentReceipt, IntakeDocumentSafety } from '../../features/client-account/intake-contracts';
import { canonicalGuidedJson } from './intake-guided';
import { accessDenied, changed, invalidInput, uuid, type TaxFilingCaseTransaction } from './transactions';

function unavailable(): never { return accessDenied(); }
const pending = (file: GuidedDocumentReceipt): IntakeDocumentSafety => ({ versionId: file.versionId,
  documentId: file.receipt.documentId, sha256: file.receipt.sha256, sizeBytes: file.receipt.sizeBytes,
  current: false,
  status: 'pending', reason: null, checkedAt: null, preview: null });

/** Caller holds the Case UPDATE lock. A new version must claim an empty slot or
 * name its current predecessor. Exact request replays use their saved version. */
export async function assertDocumentWriteSlot(transaction: TaxFilingCaseTransaction, caseId: string,
  documentId: string, replacesVersionId?: string) {
  const [selected] = await transaction.select().from(current).where(and(eq(current.taxFilingCaseId, caseId),
    eq(current.documentId, documentId)));
  if (selected?.versionId !== (replacesVersionId === undefined ? undefined : uuid(replacesVersionId))) {
    changed('DOCUMENT_VERSION_CHANGED');
  }
  return selected;
}

/** Called only inside the existing current-upload Case UPDATE transaction.
 * Receipt success may be retried, but its tuple and storage reference never change. */
export async function registerDocumentVersion(transaction: TaxFilingCaseTransaction, input: Readonly<{
  taxFilingCaseId: string; uploaderUserId: string; uploadRequestId: string;
  documentReceipt: GuidedDocumentReceipt; spousePersonBindingHash?: string; replacesVersionId?: string; custody?: CustodyLocator;
}>): Promise<void> {
  const file = checkedFile(input.documentReceipt), caseId = uuid(input.taxFilingCaseId), uploadRequestId = uuid(input.uploadRequestId);
  if (input.custody !== undefined && !isDocumentCustodyLocator(input.custody, { kind: 'original', id: file.versionId,
    sha256: file.receipt.sha256, sizeBytes: file.receipt.sizeBytes, contentType: file.contentType })) invalidInput();
  const sourceMetadata = { taxFilingCaseId: caseId, uploaderUserId: input.uploaderUserId,
    document: file, spousePersonBindingHash: input.spousePersonBindingHash ?? null,
    replacesVersionId: input.replacesVersionId ? uuid(input.replacesVersionId) : null,
    ...(input.custody ? { custody: input.custody } : {}) };
  const sourceBindingSha256 = digest(sourceMetadata);
  const values = { id: file.versionId, taxFilingCaseId: caseId, uploaderUserId: input.uploaderUserId,
    uploadRequestId, documentId: file.receipt.documentId, sha256: file.receipt.sha256,
    sizeBytes: file.receipt.sizeBytes, contentType: file.contentType, sourceBindingSha256, sourceMetadata,
    policySha256: documentSafetyPolicySha256, receipt: file.receipt, storageReference: uploadRequestId };
  const inserted = await transaction.insert(version).values(values).onConflictDoNothing().returning({ id: version.id });
  // A new statement is necessary after a conflicting INSERT waits under READ COMMITTED.
  const [saved] = await transaction.select().from(version).where(eq(version.id, file.versionId));
  if (!saved || Object.entries(values).some(([key, value]) => canonicalGuidedJson(saved[key as keyof Version]) !== canonicalGuidedJson(value))) {
    changed('DOCUMENT_RECEIPT_CHANGED');
  }
  if (!inserted.length) return; // Exact retry must never restore an older slot selection.
  const selected = await assertDocumentWriteSlot(transaction, caseId, file.receipt.documentId, input.replacesVersionId);
  if (!selected) {
    await transaction.insert(current).values({ taxFilingCaseId: caseId, documentId: file.receipt.documentId, versionId: file.versionId });
  } else {
    const replaced = await transaction.update(current).set({ versionId: file.versionId, revision: selected.revision + 1,
      updatedAt: sql`clock_timestamp()` }).where(and(eq(current.taxFilingCaseId, caseId), eq(current.documentId, file.receipt.documentId),
      eq(current.versionId, selected.versionId), eq(current.revision, selected.revision))).returning({ id: current.versionId });
    if (replaced.length !== 1) changed('DOCUMENT_VERSION_CHANGED');
  }
}

function projection(file: GuidedDocumentReceipt, row: DocumentSafetyRow): IntakeDocumentSafety {
  const { source, outcome: saved, run, draftExpired } = row;
  const selected = row.selectedVersion === file.versionId;
  const fallback = { ...pending(file), current: selected };
  if (!saved) return row.processing === true ? { ...fallback, status: 'processing' } : run
    ? { ...fallback, status: 'failed', reason: 'timeout', checkedAt: run.deadlineAt.toISOString() } : fallback;
  const checkedAt = saved.checkedAt.toISOString();
  if (saved.outcome === 'safe') {
    const pages = derivatives(saved.derivativeManifest);
    if (!selected || (row.active !== true && draftExpired !== true) || !pages || !evidence(saved.provenance, source, pages)
      || Date.parse(saved.provenance.scanner.signatureVerifiedAt) > saved.checkedAt.getTime()
      || Date.parse(saved.provenance.scanner.signaturePublishedAt) > saved.checkedAt.getTime()
      || saved.checkedAt.getTime() - Date.parse(saved.provenance.scanner.signaturePublishedAt) > 86_400_000) {
      return { ...fallback, status: 'failed', reason: 'unavailable', checkedAt };
    }
    // Only the selected Mac helper renews expired clean results. Its worker
    // checks the attempt chain and newer signed definitions before a new scan.
    if (draftExpired === true) {
      if (saved.reason === 'clean' && run && Number.isSafeInteger(run.attemptNumber) && run.attemptNumber > 0
        && object(source.sourceMetadata) && source.sourceMetadata.custody === undefined) return fallback;
      return { ...fallback, status: 'failed', reason: 'unavailable', checkedAt };
    }
    return { ...fallback, status: 'safe', checkedAt, ...(draftExpired === false ? { validUntil: saved.validUntil.toISOString() } : {}),
      preview: { id: saved.attemptId, pageCount: pages.length, contentType: 'image/png' } };
  }
  const reason = saved.reason;
  return saved.outcome === 'blocked' && ['unsupported', 'encrypted', 'malware'].includes(reason)
    ? { ...fallback, status: 'blocked', reason: reason as 'unsupported' | 'encrypted' | 'malware', checkedAt }
    : { ...fallback, status: 'failed', reason: ['timeout', 'integrity'].includes(reason) ? reason as 'timeout' | 'integrity' : 'unavailable', checkedAt };
}

function selectDocumentSafetyRows<Extra extends Record<string, SQL>>(transaction: TaxFilingCaseTransaction, caseId: string,
  files: readonly GuidedDocumentReceipt[], extra: Extra) {
  return transaction.select({ source: version, run: attempt, outcome: result, selectedVersion: current.versionId,
    active: sql<boolean>`${result.validUntil} > clock_timestamp() AND ${result.checkedAt} <= clock_timestamp()`,
    processing: sql<boolean>`${attempt.deadlineAt} > clock_timestamp()`, ...extra })
    .from(version).leftJoin(current, and(eq(current.taxFilingCaseId, version.taxFilingCaseId), eq(current.documentId, version.documentId)))
    // Look up the newest attempt using the unique version/number index.
    // Select it before joining results so an unfinished scan hides old pages.
    .leftJoin(attempt, and(eq(attempt.versionId, version.id), eq(attempt.attemptNumber, sql<number>`(
      SELECT newest.attempt_number FROM tax_filing_case_document_processing_attempt newest
      WHERE newest.version_id = ${version.id} ORDER BY newest.attempt_number DESC LIMIT 1)`)))
    .leftJoin(result, eq(result.attemptId, attempt.id))
    .where(and(eq(version.taxFilingCaseId, uuid(caseId)), inArray(version.id, files.map(file => file.versionId))))
    .orderBy(desc(attempt.attemptNumber));
}

type DocumentSafetyRow = Readonly<{ source: Version; run: Attempt | null; outcome: Result | null;
  selectedVersion: string | null; active: boolean; processing: boolean; draftExpired?: boolean }>;

function projectDocumentSafety(caseId: string, files: readonly GuidedDocumentReceipt[],
  rows: readonly DocumentSafetyRow[]): readonly IntakeDocumentSafety[] {
  const states = files.map(file => {
    // The latest attempt may not yet have a result.
    const row = rows.find(candidate => candidate.source.id === file.versionId);
    if (!row) return pending(file);
    if (!sameVersion(row.source, caseId, file)) unavailable();
    const saved = row.outcome;
    if (saved && (saved.policySha256 !== documentSafetyPolicySha256 || saved.sourceSha256 !== file.receipt.sha256
      || saved.sourceBindingSha256 !== row.source.sourceBindingSha256)) unavailable();
    return projection(file, row);
  });
  if (!isIntakeDocumentSafety(states, files)) unavailable();
  return states;
}

/** Requires current native/Case/source admission from its consuming service.
 * A later attempt dominates an earlier result: failed/restarted processing never
 * falls back to an older safe row. Historical receipt JSON stays untouched. */
export async function readDocumentSafety(transaction: TaxFilingCaseTransaction, caseId: string,
  files: readonly GuidedDocumentReceipt[],
  developmentDraft?: Pick<import('./preparation-pickup').DevelopmentDraftTarget, 'taxFilingCaseId'>): Promise<readonly IntakeDocumentSafety[]> {
  if (!isGuidedDocumentReceipts(files)) invalidInput();
  if (!files.length) return [];
  const rows = developmentDraft?.taxFilingCaseId === caseId
    ? await selectDocumentSafetyRows(transaction, caseId, files, { draftExpired: sql<boolean>`${result.validUntil} <= clock_timestamp()` })
    : await selectDocumentSafetyRows(transaction, caseId, files, {});
  return projectDocumentSafety(caseId, files, rows);
}

type HostedSpouse = Readonly<{ hostedSpouseStoreId: string; spouseUserId: string }>;
type SubmittedSpouse = Readonly<{ hostedSpouseStoreId?: string; spouseUserId: string;
  spousePersonId: string; personBindingHash: string }>;

/** The rehearsal admits only the spouse's own, first whole W-2 from this
 * store. A matching filename or a receipt supplied by the browser is insufficient. */
function hostedSpouseSource(source: Version, caseId: string, file: GuidedDocumentReceipt, target: HostedSpouse) {
  const metadata = source.sourceMetadata;
  if (!sameVersion(source, caseId, file) || source.storageReference !== source.uploadRequestId
    || source.uploaderUserId !== target.spouseUserId || file.kind !== 'w2' || file.owner !== 'spouse'
    || file.uploadedBy !== 'spouse' || file.contentType !== 'application/pdf' || file.part !== 'whole'
    || file.formNumber !== 1 || file.source?.type !== 'employer' || file.source.record !== 'w2'
    || !file.source.personId || !object(metadata) || metadata.replacesVersionId !== null
    || typeof metadata.spousePersonBindingHash !== 'string' || !/^[0-9a-f]{64}$/.test(metadata.spousePersonBindingHash)
    || !object(metadata.custody) || metadata.custody.provider !== 's3-intake'
    || metadata.custody.storeId !== target.hostedSpouseStoreId) unavailable();
  return metadata.spousePersonBindingHash;
}

// After Send, both completeness and direct preview use the submitted spouse
// identity. The invitation may have expired since the spouse uploaded the file.
function assertSubmittedSpouseFile(source: Version, caseId: string, file: GuidedDocumentReceipt,
  pages: readonly DocumentDerivative[], spouse?: SubmittedSpouse) {
  if (!spouse?.hostedSpouseStoreId || file.source?.personId !== spouse.spousePersonId
    || pages.some(page => page.custody?.provider !== 's3-intake' || page.custody.storeId !== spouse.hostedSpouseStoreId)
    || hostedSpouseSource(source, caseId, file, { hostedSpouseStoreId: spouse.hostedSpouseStoreId,
      spouseUserId: spouse.spouseUserId }) !== spouse.personBindingHash) unavailable();
}

/** Called under the admitted draft lock. Verify the accepted invitation again
 * in the same read as the current version. Never return a storage locator. */
export async function readHostedSpouseReceipt(transaction: TaxFilingCaseTransaction, caseId: string,
  receipt: GuidedDocumentReceipt, target: HostedSpouse, access: { personBindingHash: string; predicate: SQL<boolean> }) {
  const file = checkedFile(receipt);
  const [row] = await transaction.select({ source: version }).from(version)
    .innerJoin(current, and(eq(current.taxFilingCaseId, version.taxFilingCaseId),
      eq(current.documentId, version.documentId), eq(current.versionId, version.id)))
    .where(and(eq(version.taxFilingCaseId, uuid(caseId)), eq(version.id, file.versionId),
      eq(version.uploaderUserId, target.spouseUserId), access.predicate));
  if (!row || hostedSpouseSource(row.source, caseId, file, target) !== access.personBindingHash) unavailable();
  return { uploadRequestId: row.source.uploadRequestId, documentReceipt: file, spousePersonBindingHash: access.personBindingHash };
}

// A renewed scan has a new attempt ID. The selected practice completeness
// receipt must still bind every original and every displayed page. The caller
// independently rechecks the latest attempt, time and grants at completion.
export async function readDevelopmentReviewSafety(transaction: TaxFilingCaseTransaction, caseId: string,
  files: readonly GuidedDocumentReceipt[], spouse?: SubmittedSpouse) {
  if (!files.length || !isGuidedDocumentReceipts(files)) invalidInput();
  const rows = await selectDocumentSafetyRows(transaction, caseId, files, {});
  const safety = projectDocumentSafety(caseId, files, rows);
  let hostedSeen = false;
  const checkedPages = safety.map((state, index) => {
    const current = rows.find(row => row.source.id === state.versionId);
    if (!current?.outcome || !state.current || state.status !== 'safe' || !state.preview
      || current.outcome.attemptId !== state.preview.id || !object(current.source.sourceMetadata)) unavailable();
    const pages = derivatives(current.outcome.derivativeManifest);
    if (!pages || pages.length !== state.preview.pageCount) unavailable();
    if (current.source.sourceMetadata.custody !== undefined) {
      if (hostedSeen) unavailable();
      assertSubmittedSpouseFile(current.source, caseId, files[index], pages, spouse);
      hostedSeen = true;
    }
    return { versionId: state.versionId, source: current.outcome.sourceBindingSha256,
      sha256: state.sha256, policy: current.outcome.policySha256,
      pages: pages.map(({ page, sha256, sizeBytes, contentType }) => ({ page, sha256, sizeBytes, contentType })) };
  });
  return { safety, checkedPages };
}

/** Group the candidate safety rows and selected page's live grant. After the
 * caller checks the exact submitted source, readPreview uses its latest result.
 * The caller still applies its fresh native and document predicates at completion. */
export async function readPreparationDocumentPreviewEvidence(transaction: TaxFilingCaseTransaction, caseId: string,
  files: readonly GuidedDocumentReceipt[], input: Readonly<{
    versionId: string; previewId: string; page: number; userId: string; membershipRevision: number;
    developmentSpouse?: SubmittedSpouse;
  }>): Promise<{ safety: readonly IntakeDocumentSafety[]; readPreview(): { derivative: DocumentDerivative; previewGrantId: string } }> {
  if (!isGuidedDocumentReceipts(files)) invalidInput();
  if (!files.length) return { safety: [], readPreview: unavailable };
  const rows = await selectDocumentSafetyRows(transaction, caseId, files, {
    previewGrantIds: sql<readonly string[]>`CASE WHEN ${version.id}::text = ${input.versionId}
      THEN ARRAY(SELECT ${previewGrant.id}::text FROM ${previewGrant}
        WHERE ${previewGrant.taxFilingCaseId} = ${version.taxFilingCaseId} AND ${previewGrant.versionId} = ${version.id}
          AND ${livePreviewGrant(input)} LIMIT 2)
      ELSE ARRAY[]::text[] END`,
  });
  const safety = projectDocumentSafety(caseId, files, rows);
  const selected = safety.find(state => state.versionId === input.versionId);
  const latest = rows.find(row => row.source.id === input.versionId);
  return { safety, readPreview() {
    if (!latest?.outcome || selected?.status !== 'safe' || selected.preview?.id !== input.previewId
      || latest.previewGrantIds.length !== 1) unavailable();
    if (!Number.isInteger(input.page) || input.page < 1 || input.page > documentSafetyPolicy.maximumPages) invalidInput();
    const derivative = projectDocumentDerivative(latest.source, latest.outcome, input.page);
    if (input.developmentSpouse && derivative.custody) {
      const file = files.find(item => item.versionId === input.versionId);
      if (!file) unavailable();
      assertSubmittedSpouseFile(latest.source, caseId, file, [derivative], input.developmentSpouse);
    }
    return { derivative, previewGrantId: latest.previewGrantIds[0] };
  } };
}

/** The final native guard evaluates this after all callback/storage waits. */
export function documentVersionPredicate(caseId: string, file: GuidedDocumentReceipt): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${version} JOIN ${current}
    ON ${current.taxFilingCaseId} = ${version.taxFilingCaseId} AND ${current.documentId} = ${version.documentId}
      AND ${current.versionId} = ${version.id}
    WHERE ${version.taxFilingCaseId} = ${caseId} AND ${version.id} = ${file.versionId}
      AND ${version.documentId} = ${file.receipt.documentId} AND ${version.sha256} = ${file.receipt.sha256}
      AND ${version.sizeBytes} = ${file.receipt.sizeBytes} AND ${version.contentType} = ${file.contentType}
      AND ${version.policySha256} = ${documentSafetyPolicySha256})`;
}

export function documentSafetyPredicate(caseId: string, file: GuidedDocumentReceipt, safety: IntakeDocumentSafety): SQL<boolean> {
  if (!isIntakeDocumentSafety([safety], [file]) || safety.status !== 'safe' || !safety.preview) return sql<boolean>`false`;
  return sql<boolean>`EXISTS (SELECT 1 FROM ${version}
    JOIN ${current} ON ${current.taxFilingCaseId} = ${version.taxFilingCaseId}
      AND ${current.documentId} = ${version.documentId} AND ${current.versionId} = ${version.id}
    JOIN ${attempt} ON ${attempt.versionId} = ${version.id}
    JOIN ${result} ON ${result.attemptId} = ${attempt.id}
    WHERE ${version.taxFilingCaseId} = ${caseId} AND ${version.id} = ${file.versionId}
      AND ${version.documentId} = ${file.receipt.documentId} AND ${version.sha256} = ${file.receipt.sha256}
      AND ${version.sizeBytes} = ${file.receipt.sizeBytes} AND ${version.contentType} = ${file.contentType}
      AND ${version.policySha256} = ${documentSafetyPolicySha256} AND ${result.policySha256} = ${version.policySha256}
      AND ${result.sourceSha256} = ${version.sha256} AND ${result.sourceBindingSha256} = ${version.sourceBindingSha256}
      AND ${result.attemptId} = ${safety.preview.id} AND ${result.outcome} = 'safe'
      AND date_trunc('milliseconds', ${result.checkedAt}) = ${safety.checkedAt}::timestamptz
      AND ${result.checkedAt} <= clock_timestamp() AND ${result.validUntil} > clock_timestamp()
      AND jsonb_array_length(${result.derivativeManifest}) = ${safety.preview.pageCount}
      AND NOT EXISTS (SELECT 1 FROM tax_filing_case_document_processing_attempt newer
        WHERE newer.version_id = ${version.id} AND newer.attempt_number > ${attempt.attemptNumber}))`;
}

/** Select only a server-owned derivative descriptor. The caller releases its
 * transaction before storage I/O and re-admits the SAME authority/evidence after. */
export async function readDocumentDerivative(transaction: TaxFilingCaseTransaction, caseId: string,
  file: GuidedDocumentReceipt, safety: IntakeDocumentSafety, page: number): Promise<DocumentDerivative> {
  if (!Number.isInteger(page) || page < 1 || page > documentSafetyPolicy.maximumPages || !safety.preview) invalidInput();
  const rows = await transaction.select({ source: version, outcome: result }).from(version)
    .innerJoin(attempt, eq(attempt.versionId, version.id)).innerJoin(result, eq(result.attemptId, attempt.id))
    .where(and(eq(version.id, file.versionId), eq(result.attemptId, safety.preview.id), documentSafetyPredicate(caseId, file, safety)));
  if (rows.length !== 1 || !sameVersion(rows[0].source, caseId, file)) unavailable();
  return projectDocumentDerivative(rows[0].source, rows[0].outcome, page);
}

function projectDocumentDerivative(source: Version, saved: Result, page: number): DocumentDerivative {
  const pages = derivatives(saved.derivativeManifest);
  if (!pages || !evidence(saved.provenance, source, pages) || !pages[page - 1]) unavailable();
  return pages[page - 1];
}

export async function assertDocumentSubject(transaction: TaxFilingCaseTransaction, input: Readonly<{
  taxFilingCaseId: string; userId: string; document: GuidedDocumentReceipt; spousePersonBindingHash: string | null;
}>): Promise<void> {
  const [source] = await transaction.select().from(version).where(and(eq(version.id, input.document.versionId),
    eq(version.taxFilingCaseId, input.taxFilingCaseId), eq(version.uploaderUserId, input.userId)));
  if (!source || !sameVersion(source, input.taxFilingCaseId, input.document) || !object(source.sourceMetadata)
    || source.sourceMetadata.spousePersonBindingHash !== input.spousePersonBindingHash) unavailable();
}

/** The upload caller already holds current Case UPDATE. A historical predecessor
 * may resolve an exact retry; registerDocumentVersion alone performs current CAS. */
export async function readReplacementDocument(transaction: TaxFilingCaseTransaction, input: Readonly<{
  taxFilingCaseId: string; userId: string; versionId: string; uploadRequestId?: string;
}>): Promise<GuidedDocumentReceipt> {
  const [source] = await transaction.select().from(version).where(and(eq(version.id, uuid(input.versionId)),
    eq(version.taxFilingCaseId, input.taxFilingCaseId), eq(version.uploaderUserId, input.userId),
    input.uploadRequestId === undefined ? undefined : eq(version.uploadRequestId, uuid(input.uploadRequestId))));
  if (!source || !object(source.sourceMetadata) || !isGuidedDocumentReceipts([source.sourceMetadata.document])) unavailable();
  const document = source.sourceMetadata.document as GuidedDocumentReceipt;
  if (!sameVersion(source, input.taxFilingCaseId, document)) unavailable();
  return JSON.parse(canonicalGuidedJson(document)) as GuidedDocumentReceipt;
}

function livePreviewGrant(input: Readonly<{ userId: string; membershipRevision: number }>): SQL<boolean> {
  return sql<boolean>`${previewGrant.userId} = ${input.userId} AND ${previewGrant.membershipRevision} = ${input.membershipRevision}
    AND ${previewGrant.purpose} = 'preview' AND ${previewGrant.revokedAt} IS NULL
    AND ${previewGrant.grantedAt} <= clock_timestamp() AND ${previewGrant.expiresAt} > clock_timestamp()`;
}

type DocumentPreviewVersions = Readonly<{
  taxFilingCaseId: string; versionIds: readonly string[]; userId: string; membershipRevision: number;
}>;

function documentPreviewGrantScope(input: DocumentPreviewVersions) {
  return and(
    eq(previewGrant.taxFilingCaseId, input.taxFilingCaseId), inArray(previewGrant.versionId, [...input.versionIds]),
    livePreviewGrant(input));
}

/** Only the assigned-file list needs to show metadata when a grant is missing.
 * A protected file read still requires one exact grant and a final recheck. */
export async function readDocumentPreviewGrantIds(transaction: TaxFilingCaseTransaction, input: DocumentPreviewVersions) {
  if (!input.versionIds.length) return new Map<string, string>();
  const grants = await transaction.select({ versionId: previewGrant.versionId, id: previewGrant.id })
    .from(previewGrant).where(documentPreviewGrantScope(input));
  return new Map(grants.map(grant => [grant.versionId, grant.id]));
}

export async function readDocumentPreviewGrants(transaction: TaxFilingCaseTransaction, input: DocumentPreviewVersions) {
  const grants = await transaction.select().from(previewGrant).where(documentPreviewGrantScope(input));
  const byVersion = new Map(grants.map(grant => [grant.versionId, grant]));
  if (!input.versionIds.length || grants.length !== input.versionIds.length || byVersion.size !== grants.length) unavailable();
  return input.versionIds.map(versionId => byVersion.get(versionId) ?? unavailable());
}

export async function readDocumentPreviewGrant(transaction: TaxFilingCaseTransaction, input: Readonly<{
  taxFilingCaseId: string; versionId: string; userId: string; membershipRevision: number;
}>) {
  const [grant] = await readDocumentPreviewGrants(transaction, { ...input, versionIds: [input.versionId] });
  return grant;
}

export function documentPreviewGrantPredicate(grantId: string, input: Readonly<{
  taxFilingCaseId: string; versionId: string; userId: string; membershipRevision: number;
}>): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${previewGrant} WHERE ${previewGrant.id} = ${grantId}
    AND ${previewGrant.taxFilingCaseId} = ${input.taxFilingCaseId} AND ${previewGrant.versionId} = ${input.versionId}
    AND ${livePreviewGrant(input)})`;
}

/** Server-owned application composition. Upload receipts cannot supply or
 * select this service. No worker credentials, processing or byte release here. */
export function createIntakeDocumentSafetyService({ wakeAfterCommit = false, processingStoreId, developmentDraftCaseId }: {
  wakeAfterCommit?: boolean; processingStoreId?: string; developmentDraftCaseId?: string;
} = {}) {
  return Object.freeze({
    async registerDocumentVersion(transaction: TaxFilingCaseTransaction,
      input: Parameters<typeof registerDocumentVersion>[1]): Promise<void> {
      await registerDocumentVersion(transaction, input);
      await enqueueDocumentProcessing(transaction, { caseId: input.taxFilingCaseId,
        versionId: input.documentReceipt.versionId, attemptId: input.documentReceipt.versionId },
      // Only the selected draft has its own post-commit scanner notification.
      // Other cases in the same runtime still use the regular worker.
      { wakeMailWorker: !wakeAfterCommit && input.taxFilingCaseId !== developmentDraftCaseId, processingStoreId });
    },
    readDocumentSafety, readReplacementDocument, assertDocumentWriteSlot, assertDocumentSubject,
    readDocumentDerivative, documentSafetyPredicate,
  });
}
