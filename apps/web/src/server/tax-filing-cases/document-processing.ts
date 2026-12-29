import { createHash } from 'node:crypto';
import { and, desc, eq, or, sql } from 'drizzle-orm';
import { armMailWorker, fromDrizzle } from '@jambo-finance/mail/queue';
import { taxFilingCaseDocumentVersion as version, taxFilingCaseDocumentCurrent as current, taxFilingCaseDocumentProcessingAttempt as attempt,
  taxFilingCaseDocumentProcessingResult as result } from '../../database/tax-filing-case-document-safety.ts';
import type { GuidedDocumentReceipt } from '../../features/client-account/intake-contracts.ts';
import { accessDenied, changed, checkedFile, invalidInput, canonicalGuidedJson, derivatives, digest, documentSafetyPolicy, object,
  documentSafetyPolicySha256, evidence, isDocumentCustodyLocator, lockProcessingTaxFilingCase as lockTaxFilingCase, sameVersion, uuid,
  type DocumentDerivative, type DocumentProcessingEvidence, type DocumentTransaction, type Version, type Attempt, type Result } from './document-model.ts';
import type { CustodyLocator } from './intake-s3-custody.ts';
function unavailable(): never { return accessDenied(); }

const localQueue = 'case-document-processing';
const hostedQueue = 'case-document-processing-hosted';

/** The server derives this from the storage it opened. Never take it from a job or a wake. */
export function documentProcessingQueue(storeId?: string): typeof localQueue | typeof hostedQueue {
  if (storeId === undefined || /^s3-development-[0-9a-f]{64}$/.test(storeId)) return localQueue;
  if (/^s3-intake-[0-9a-f]{64}$/.test(storeId)) return hostedQueue;
  return unavailable();
}

function savedStoreId(source: Version) {
  if (!object(source.sourceMetadata)) unavailable();
  const { custody } = source.sourceMetadata;
  if (custody === undefined) return;
  if (!isDocumentCustodyLocator(custody, { kind: 'original', id: source.id, sha256: source.sha256,
    sizeBytes: source.sizeBytes, contentType: source.contentType })) unavailable();
  return custody.storeId;
}

// The development store can also read retained disk originals. A hosted
// worker can only read originals sealed for its exact bucket, owner and key.
function processingScope(storeId?: string, caseId?: string) {
  const hosted = documentProcessingQueue(storeId) === hostedQueue;
  const disk = sql`${version.sourceMetadata}->'custody' IS NULL`;
  const sealed = storeId && sql`${version.sourceMetadata}->'custody'->>'storeId' = ${storeId}
    AND ${version.sourceMetadata}->'custody'->>'provider' = ${hosted ? 's3-intake' : 's3-development'}`;
  return and(caseId ? eq(version.taxFilingCaseId, uuid(caseId)) : undefined,
    !sealed ? disk : hosted ? sealed : or(disk, sealed));
}

/** Worker-only append boundary. The worker must hold Case UPDATE, use a fresh
 * post-wait statement, and pass the exact consumed attempt. No engine/storage I/O
 * occurs here. Absent/late/conflicting attempts cannot publish a safe result. */
export async function recordDocumentProcessingResult(transaction: DocumentTransaction, input: Readonly<{
  taxFilingCaseId: string; attemptId: string; leaseToken: string; outcome: 'safe' | 'blocked' | 'failed';
  reason: string; provenance: unknown; derivativeManifest: readonly DocumentDerivative[]; validUntil: Date;
}>): Promise<void> {
  if (!(input.validUntil instanceof Date) || !Number.isFinite(input.validUntil.getTime())) invalidInput();
  await lockTaxFilingCase(transaction, uuid(input.taxFilingCaseId), true);
  const rows = await transaction.select({ source: version, run: attempt,
    live: sql<boolean>`${attempt.deadlineAt} > clock_timestamp()` }).from(version)
    .innerJoin(attempt, eq(attempt.versionId, version.id)).where(and(eq(version.taxFilingCaseId, input.taxFilingCaseId),
      eq(attempt.id, uuid(input.attemptId)), eq(attempt.leaseToken, uuid(input.leaseToken))));
  if (rows.length !== 1 || rows[0].source.policySha256 !== documentSafetyPolicySha256) unavailable();
  const { source, run, live } = rows[0];
  const [later] = await transaction.select({ id: attempt.id }).from(attempt).where(and(eq(attempt.versionId, source.id),
    sql`${attempt.attemptNumber} > ${run.attemptNumber}`)).limit(1);
  if (later || live !== true) unavailable();
  const pages = input.outcome === 'safe' ? derivatives(input.derivativeManifest) : input.derivativeManifest;
  if (input.outcome === 'safe' ? !pages || !evidence(input.provenance, source, pages) || input.reason !== 'clean'
    : input.derivativeManifest.length !== 0 || !['unsupported', 'encrypted', 'malware', 'timeout', 'unavailable', 'integrity'].includes(input.reason)) invalidInput();
  const values = { attemptId: run.id, versionId: source.id, sourceSha256: source.sha256,
    sourceBindingSha256: source.sourceBindingSha256, policySha256: run.policySha256,
    processorId: run.processorId, leaseToken: run.leaseToken, outcome: input.outcome, reason: input.reason,
    provenance: input.provenance, derivativeManifest: input.derivativeManifest, validUntil: input.validUntil };
  await transaction.insert(result).values(values).onConflictDoNothing();
  const [saved] = await transaction.select().from(result).where(eq(result.attemptId, run.id));
  if (!saved || Object.entries(values).some(([key, value]) => {
    const retained = saved[key as keyof Result];
    return key === 'validUntil' ? saved.validUntil.getTime() !== input.validUntil.getTime()
      : canonicalGuidedJson(retained) !== canonicalGuidedJson(value);
  })) changed('DOCUMENT_PROCESSING_CHANGED');
  // Current database time is evaluated after the result INSERT/replay wait.
  const [{ allowed }] = await transaction.select({ allowed: sql<boolean>`${attempt.deadlineAt} > clock_timestamp()
    AND ${result.validUntil} > clock_timestamp()` }).from(attempt).innerJoin(result, eq(result.attemptId, attempt.id)).where(eq(attempt.id, run.id));
  if (allowed !== true) unavailable();
}

function isUploadAttempt(run: Attempt) {
  const retry = run.attemptNumber - 1;
  return retry >= 0 && retry < documentSafetyPolicy.maximumAttempts
    && run.id === claimId(run.versionId, retry, 'execution') && run.leaseToken === claimId(run.versionId, retry, 'claim');
}

/** Only a transient failure or interrupted upload can open a queue retry.
 * A previously clean result needs the independent signed renewal path. */
function retryableUpload(run: Attempt, saved: Result | null, expired: boolean) {
  return isUploadAttempt(run) && (saved ? saved.outcome === 'failed' && ['timeout', 'unavailable'].includes(saved.reason) : expired);
}

/** Stable task retry identity: a native retry never renews its consumed deadline. */
export async function consumeDocumentProcessingAttempt(transaction: DocumentTransaction, input: Readonly<{
  taxFilingCaseId: string; versionId: string; attemptId: string; attemptNumber: number; leaseToken: string; processorId: string;
}>, scope?: ReturnType<typeof processingScope>): Promise<Readonly<{ source: Version; run: Attempt }>> {
  if (!Number.isInteger(input.attemptNumber) || input.attemptNumber < 1 || input.attemptNumber > documentSafetyPolicy.maximumAttempts
    || typeof input.processorId !== 'string' || !/^[!-~]{1,128}$/.test(input.processorId)) invalidInput();
  await lockTaxFilingCase(transaction, uuid(input.taxFilingCaseId), true);
  const [source] = await transaction.select().from(version).where(and(eq(version.id, uuid(input.versionId)),
    eq(version.taxFilingCaseId, input.taxFilingCaseId), scope));
  if (!source || source.policySha256 !== documentSafetyPolicySha256) unavailable();
  savedStoreId(source);
  const history = await transaction.select({ run: attempt, outcome: result,
    expired: sql<boolean>`${attempt.deadlineAt} <= clock_timestamp()` })
    .from(attempt).leftJoin(result, eq(result.attemptId, attempt.id)).where(eq(attempt.versionId, source.id))
    .orderBy(desc(attempt.attemptNumber)).limit(documentSafetyPolicy.maximumAttempts);
  const previous = history[0];
  if (previous?.run.id !== input.attemptId && (input.attemptNumber !== (previous?.run.attemptNumber ?? 0) + 1
    || previous && !retryableUpload(previous.run, previous.outcome, previous.expired))) unavailable();
  const first = history.at(-1)?.run.startedAt;
  const values = { id: uuid(input.attemptId), versionId: source.id, sourceSha256: source.sha256,
    sourceBindingSha256: source.sourceBindingSha256, attemptNumber: input.attemptNumber, policySha256: source.policySha256,
    processorId: input.processorId, leaseToken: uuid(input.leaseToken),
    deadlineAt: first ? sql`least(clock_timestamp() + interval '120 seconds', ${first}::timestamptz + interval '5 minutes')`
      : sql`clock_timestamp() + interval '120 seconds'` };
  await transaction.insert(attempt).values(values).onConflictDoNothing();
  const runs = await transaction.select({ run: attempt, live: sql<boolean>`${attempt.deadlineAt} > clock_timestamp()` })
    .from(attempt).where(eq(attempt.versionId, source.id)).orderBy(desc(attempt.attemptNumber)).limit(1);
  const row = runs[0];
  if (!row || row.run.id !== input.attemptId || row.live !== true
    || row.run.leaseToken !== input.leaseToken || row.run.processorId !== input.processorId
    || row.run.attemptNumber !== input.attemptNumber || row.run.policySha256 !== source.policySha256
    || row.run.sourceSha256 !== source.sha256 || row.run.sourceBindingSha256 !== source.sourceBindingSha256) unavailable();
  return { source, run: row.run };
}

export type DocumentProcessingTask = Readonly<{ caseId: string; versionId: string; attemptId: string }>;
type Database = { transaction<R>(work: (transaction: DocumentTransaction) => Promise<R>): Promise<R> };
type ProcessingStorage = { readonly processingStoreId?: string; read(id: string, context: { taxFilingCaseId: string; userId: string }): Promise<{
  documentReceipt: GuidedDocumentReceipt; bytes: Buffer; custody?: CustodyLocator;
}> };
type Processor = { process(source: { bytes: Buffer; sha256: string; sizeBytes: number; contentType: Version['contentType']; custody?: CustodyLocator },
  attemptId: string, signal: AbortSignal, budgetMilliseconds: number): Promise<{
    outcome: 'safe' | 'blocked' | 'failed'; reason: string; provenance: unknown;
    derivativeManifest: readonly DocumentDerivative[]; validUntil: Date;
  }> };
type ProcessingRuntime = Readonly<{ database: Database; storage: ProcessingStorage; processor: Processor; processorId: string }>;

async function processConsumedDocument(runtime: Pick<ProcessingRuntime, 'storage' | 'processor'>, caseId: string, source: Version,
  run: Attempt, signal: AbortSignal, remainingMilliseconds: number, started: number) {
  const retained = await runtime.storage.read(source.storageReference, { taxFilingCaseId: caseId, userId: source.uploaderUserId });
  try {
    signal.throwIfAborted();
    if (!sameVersion(source, caseId, retained.documentReceipt) || retained.bytes.length !== source.sizeBytes
      || !object(source.sourceMetadata)
      || canonicalGuidedJson(source.sourceMetadata.custody ?? null) !== canonicalGuidedJson(retained.custody ?? null)
      || createHash('sha256').update(retained.bytes).digest('hex') !== source.sha256) throw new Error('Document integrity unavailable.');
    const budget = Math.floor(Math.min(documentSafetyPolicy.maximumAttemptMilliseconds,
      remainingMilliseconds - (performance.now() - started), run.deadlineAt.getTime() - Date.now()));
    if (!(budget > 0)) throw new Error('Document processing deadline expired.');
    return await runtime.processor.process({ bytes: retained.bytes, sha256: source.sha256,
      sizeBytes: source.sizeBytes, contentType: source.contentType, ...(retained.custody ? { custody: retained.custody } : {}) }, run.id, signal, budget);
  } finally { retained.bytes.fill(0); }
}

export type ExactExpiredDocumentRecheck = Readonly<{ caseId: string; versionId: string; previousAttemptId: string;
  sourceSha256: string; sourceBindingSha256: string }>;
export type DocumentRecheckSignatures = Readonly<{ sha256: string; receiptSha256: string; publishedAt: string; verifiedAt: string }>;
export type DevelopmentDraftRecheck = Readonly<{ caseId: string; primaryUserId: string; clientAccessRevision: number;
  submissionId?: string; spouseUserId: string; officerUserId: string; officerMembershipRevision: number;
  operatorUserId: string; operatorMembershipRevision: number;
  intakeRevision: number; reader: Pick<DocumentTransaction, 'execute'> }>;

// The Web pickup predicate requires every scan to be current. This narrower
// reader can only recheck the retained upload, never authorize pickup or use
// a stale page. Pin the same selected actors and timely joint Send.
function draftRecheckScope(draft: DevelopmentDraftRecheck, versionId: string, receipt: string) {
  const { caseId, primaryUserId, submissionId, spouseUserId, officerUserId, officerMembershipRevision,
    operatorUserId, operatorMembershipRevision } = draft;
  if (submissionId === undefined) return sql`c.workflow_state = 'DRAFT'
    AND NOT EXISTS (SELECT 1 FROM tax_filing_case_guided_intake_handoff h WHERE h.tax_filing_case_id = c.id)`;
  const actors = digest([primaryUserId, spouseUserId, officerUserId, officerMembershipRevision, operatorUserId, operatorMembershipRevision]);
  const scope = 'draft-practice:' + caseId + ':' + actors.slice(0, 32) + ':';
  return sql`i.filing_status = 'marriedFilingJointly' AND i.residence_state = 'CA'
    AND NOT EXISTS (SELECT 1 FROM tax_filing_case_intake_staff_handoff WHERE tax_filing_case_id = c.id)
    AND NOT EXISTS (SELECT 1 FROM tax_filing_case_intake_case_authority WHERE tax_filing_case_id = c.id)
    AND EXISTS (
      SELECT 1 FROM tax_filing_case_guided_intake_handoff h
      JOIN tax_filing_preparation_case pc ON pc.case_id = h.tax_filing_case_id
      JOIN tax_filing_case_intake_submission_versions v ON v.handoff_id = h.id AND v.tax_filing_case_id = h.tax_filing_case_id
      JOIN tax_filing_case_intake_rule_selection s ON s.id = v.rule_selection_id AND s.tax_filing_case_id = h.tax_filing_case_id
      JOIN tax_filing_case_intake_rule_version r ON r.id = v.rule_set_version_id AND r.id = s.rule_set_version_id
      JOIN tax_filing_case_intake_spouse_invitation inv ON inv.tax_filing_case_id = h.tax_filing_case_id
      JOIN "user" spouse ON spouse.id = inv.accepted_by_user_id
      JOIN staff_workspace_membership founder ON founder.user_id = pc.primary_approver_id
      JOIN staff_workspace_membership staff ON staff.user_id = ${operatorUserId}
      WHERE h.tax_filing_case_id = c.id AND h.id = ${uuid(submissionId)} AND h.actor_user_id = u.id AND h.revision = i.revision
        AND NOT EXISTS (SELECT 1 FROM tax_filing_case_guided_intake_handoff other WHERE other.tax_filing_case_id = c.id AND other.id <> h.id)
        AND NOT (h.snapshot ? 'ordinaryAuthority') AND h.snapshot->>'checklistVersion' = 'guided-local-v3'
        AND h.snapshot->>'reviewToken' = h.review_token AND h.snapshot->'versionSelection'->>'id' = s.id::text
        AND h.snapshot->'answers' = jsonb_build_object('filingStatus',i.filing_status,'residenceState',i.residence_state,
          'dependentCount',i.dependent_count,'guided',g.guided_answers)
        AND (SELECT jsonb_agg(f) FROM jsonb_array_elements(h.snapshot->'files') f
          WHERE f->>'versionId' = ${versionId}) = jsonb_build_array(${receipt}::jsonb)
        AND v.version_snapshot = s.snapshot AND v.tax_slayer_mapping_version_id IS NOT DISTINCT FROM s.tax_slayer_mapping_version_id
        AND s.answer_revision <= i.revision AND r.review_status = 'local-rehearsal' AND r.tax_year = 2026
        AND r.questionnaire_version = 3 AND r.checklist_version = 'guided-local-v3'
        AND NOT EXISTS (SELECT 1 FROM tax_filing_case_intake_rule_selection newer
          WHERE newer.tax_filing_case_id = c.id AND newer.sequence > s.sequence)
        AND inv.issued_by_user_id = u.id AND inv.issued_client_access_revision = a.revision AND inv.revoked_at IS NULL
        AND inv.intended_user_id = ${spouseUserId} AND spouse.id = inv.intended_user_id
        AND spouse.email_verified AND lower(spouse.email) = inv.intended_email
        AND inv.issued_at <= inv.accepted_at AND inv.accepted_at <= h.created_at AND h.created_at < inv.expires_at
        AND inv.spouse_person_id::text = lower(g.guided_answers#>>'{joint,spouseId}') AND g.guided_answers#>>'{joint,agreement}' = 'yes'
        AND pc.scope_key = (${scope} || inv.id::text) AND pc.review_mode = 'admin-self-review'
        AND NOT pc.readiness_current AND NOT pc.consent_current AND pc.backup_approver_id IS NULL
        AND pc.operations_user_id = founder.user_id AND founder.user_id = ${officerUserId}
        AND founder.role = 'admin' AND founder.state = 'active' AND founder.revision = ${officerMembershipRevision}
        AND staff.role = 'staff' AND staff.state = 'active' AND staff.revision = ${operatorMembershipRevision}
        AND EXISTS (SELECT 1 FROM audit_event e WHERE e.subject_user_id = founder.user_id AND e.action = 'staff.bootstrap'
          AND e.actor_kind = 'bootstrap' AND e.actor_user_id IS NULL AND e.actor_session_id IS NULL
          AND e.tax_filing_case_id IS NULL AND e.resource_id IS NULL AND e.previous_revision IS NULL AND e.revision = 1
          AND e.staff_status = 'active' AND e.can_handle_support AND e.can_manage_support
          AND e.grant_kind IS NULL AND e.message_number IS NULL)
        AND ((c.workflow_state = 'READY_FOR_STAFF' AND NOT EXISTS (SELECT 1 FROM tax_filing_preparation_pickup p
          WHERE p.case_id = c.id AND p.state IN ('assigned','pending') AND p.ended_at IS NULL))
          OR (c.workflow_state IN ('STAFF_REVIEW','READY_FOR_MANUAL_PREP','PREP_IN_PROGRESS')
            AND EXISTS (SELECT 1 FROM tax_filing_preparation_pickup p WHERE p.case_id = c.id AND p.state = 'assigned'
              AND p.ended_at IS NULL AND p.worker_id = founder.user_id AND p.worker_revision = founder.revision))))`;
}

/** The processor holds the Case lock used by access, draft and upload writers.
 * Only the separate Web reader can verify the owner's current acknowledgement. */
async function assertDraftReceipt(source: Version, draft: DevelopmentDraftRecheck, allowLaterAnswers = false) {
  const { caseId, primaryUserId, clientAccessRevision, intakeRevision } = draft;
  if (source.taxFilingCaseId !== caseId
    || source.storageReference !== source.uploadRequestId || !object(source.sourceMetadata)
    || source.sourceMetadata.custody !== undefined
    || !Number.isSafeInteger(clientAccessRevision) || clientAccessRevision < 1
    || !Number.isSafeInteger(intakeRevision) || intakeRevision < 1) unavailable();
  const file = checkedFile(source.sourceMetadata.document as GuidedDocumentReceipt);
  const binding = source.sourceMetadata.spousePersonBindingHash;
  if (!sameVersion(source, caseId, file)
    || source.uploaderUserId !== (file.uploadedBy === 'spouse' ? draft.spouseUserId : primaryUserId)
    || (file.owner === 'primary' ? file.uploadedBy !== 'primary' || binding !== null || file.source?.personId !== undefined
      : !file.source?.personId || typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding))) unavailable();
  const joint = file.owner === 'primary' ? sql`true` : sql`i.filing_status='marriedFilingJointly' AND i.residence_state='CA'
    AND g.guided_answers#>>'{joint,agreement}'='yes' AND g.guided_answers#>>'{joint,uploadChoice}'=${file.uploadedBy}
    AND g.guided_answers#>>'{joint,spouseId}'=${file.source!.personId}
    AND EXISTS (SELECT 1 FROM tax_filing_case_intake_spouse_invitation inv
      JOIN "user" sp ON sp.id=inv.accepted_by_user_id
      WHERE inv.tax_filing_case_id=c.id AND inv.issued_by_user_id=u.id AND inv.issued_client_access_revision=a.revision
        AND inv.person_binding_hash=${binding} AND inv.spouse_person_id::text=${file.source!.personId}
        AND inv.revoked_at IS NULL AND inv.intended_user_id=${draft.spouseUserId} AND sp.id=inv.intended_user_id
        AND sp.email_verified AND lower(sp.email)=inv.intended_email AND inv.accepted_at>=inv.issued_at
        AND ${draft.submissionId ? sql`EXISTS (SELECT 1 FROM tax_filing_case_guided_intake_handoff saved
          WHERE saved.tax_filing_case_id=c.id AND saved.id=${draft.submissionId} AND saved.created_at>=inv.accepted_at
            AND saved.created_at<inv.expires_at)` : sql`inv.expires_at>clock_timestamp()`})`;
  const receipt = canonicalGuidedJson(file);
  // Another answer may have been saved while an upload waited or a renewal ran.
  // The exact receipt, upload command, current version and uploader still have to match.
  const revision = allowLaterAnswers && !draft.submissionId ? sql`i.revision >= ${intakeRevision}` : sql`i.revision = ${intakeRevision}`;
  // Match the record-upload command, not a later answer Save containing the same file.
  const payloadHash = digest(['record-upload', caseId, source.uploadRequestId, receipt]);
  const admitted = await draft.reader.execute(sql`
    SELECT 1 FROM tax_filing_case c
    JOIN "user" u ON u.id = c.created_by_user_id
    JOIN tax_filing_case_client_access a ON a.tax_filing_case_id = c.id AND a.user_id = u.id
    JOIN tax_filing_case_intake i ON i.tax_filing_case_id = c.id
    JOIN tax_filing_case_guided_intake g ON g.tax_filing_case_id = c.id
    WHERE c.id = ${caseId} AND c.tax_year = 2026 AND c.service_code = 'individual_return'
      AND u.id = ${primaryUserId} AND u.email_verified AND lower(u.email) = 'codex+user1@placeq.com'
      AND a.revoked_at IS NULL AND a.revision = ${clientAccessRevision}
      AND ${revision} AND jsonb_typeof(g.guided_answers) = 'object'
      AND (${joint}) AND (${draftRecheckScope(draft, source.id, receipt)})
      AND (SELECT jsonb_agg(f) FROM jsonb_array_elements(g.document_receipts) f
        WHERE f->>'versionId' = ${source.id}) = jsonb_build_array(${receipt}::jsonb)
      AND EXISTS (SELECT 1 FROM tax_filing_case_intake_command cmd
        JOIN tax_filing_case_guided_intake_command ack USING (actor_user_id, request_id)
        WHERE cmd.tax_filing_case_id = c.id AND cmd.actor_user_id = ${source.uploaderUserId} AND cmd.operation = 'save'
          AND cmd.payload_hash = ${payloadHash} AND cmd.result_revision <= ${intakeRevision}
          AND ${receipt}::jsonb IN (SELECT jsonb_array_elements(ack.document_receipts)))`);
  if (admitted.rows.length !== 1) unavailable();
}

async function readCurrentRecheckSource(transaction: DocumentTransaction, input: ExactExpiredDocumentRecheck,
  storeId?: string, draft?: DevelopmentDraftRecheck, allowLaterAnswers = false) {
  await lockTaxFilingCase(transaction, input.caseId, true);
  const [selected] = await transaction.select({ source: version }).from(version).innerJoin(current,
    and(eq(current.taxFilingCaseId, version.taxFilingCaseId), eq(current.documentId, version.documentId), eq(current.versionId, version.id)))
    .where(and(eq(version.taxFilingCaseId, input.caseId), eq(version.id, input.versionId), eq(version.sha256, input.sourceSha256),
      eq(version.sourceBindingSha256, input.sourceBindingSha256), eq(version.policySha256, documentSafetyPolicySha256),
      processingScope(storeId)));
  if (!selected) unavailable();
  savedStoreId(selected.source);
  if (draft) await assertDraftReceipt(selected.source, draft, allowLaterAnswers);
  return selected.source;
}

function matchesRecheckSignatures(saved: Result['provenance'], source: Version, pages: readonly DocumentDerivative[],
  signatures: DocumentRecheckSignatures, validUntil: Date) {
  return evidence(saved, source, pages) && saved.scanner.signatureSha256 === signatures.sha256
    && saved.scanner.signatureReceiptSha256 === signatures.receiptSha256
    && saved.scanner.signaturePublishedAt === signatures.publishedAt && saved.scanner.signatureVerifiedAt === signatures.verifiedAt
    && validUntil.getTime() <= Math.min(Date.parse(signatures.publishedAt), Date.parse(signatures.verifiedAt))
      + documentSafetyPolicy.maximumEvidenceHours * 3_600_000;
}

type RecheckEntry = { run: Attempt; saved: Result | null; expired: boolean };

function expiredCleanCheck(source: Version, entry: RecheckEntry) {
  const { run, saved } = entry;
  if (!saved || entry.expired !== true || saved.outcome !== 'safe' || saved.reason !== 'clean'
    || saved.attemptId !== run.id || saved.versionId !== source.id || saved.sourceSha256 !== source.sha256
    || saved.sourceBindingSha256 !== source.sourceBindingSha256 || saved.policySha256 !== source.policySha256) unavailable();
  const pages = derivatives(saved.derivativeManifest);
  if (!pages || !evidence(saved.provenance, source, pages)) unavailable();
  const scanner = saved.provenance.scanner;
  if (Date.parse(scanner.signatureVerifiedAt) > saved.checkedAt.getTime()
    || Date.parse(scanner.signaturePublishedAt) > saved.checkedAt.getTime()) unavailable();
  return { pages, scanner, validUntil: saved.validUntil };
}

function newerDefinitions(scanner: DocumentProcessingEvidence['scanner'], publishedAt: string, sha256: string, receiptSha256: string) {
  return Date.parse(publishedAt) > Date.parse(scanner.signaturePublishedAt)
    && sha256 !== scanner.signatureSha256 && receiptSha256 !== scanner.signatureReceiptSha256;
}

// The previous pass may itself be the first successful upload retry. Otherwise
// it must be the exact renewal of the immediately preceding expired result.
// Immutable rows and deterministic claims let us check one link per renewal.
function assertPriorPass(source: Version, run: Attempt, scanner: DocumentProcessingEvidence['scanner'],
  earlier: RecheckEntry | undefined, signatures: DocumentRecheckSignatures, processorId: string) {
  if (!newerDefinitions(scanner, signatures.publishedAt, signatures.sha256, signatures.receiptSha256)) unavailable();
  if (run.attemptNumber === 1) return;
  if (!earlier || earlier.run.attemptNumber + 1 !== run.attemptNumber) unavailable();
  if (isUploadAttempt(run)) {
    if (!retryableUpload(earlier.run, earlier.saved, earlier.run.deadlineAt <= run.startedAt)) unavailable();
    return;
  }
  if (run.id !== claimId(earlier.run.id, 0, 'expired-safe-recheck')
    || run.leaseToken !== claimId(earlier.run.id, 0, 'expired-safe-recheck-claim')
    || run.processorId !== processorId) unavailable();
  const prior = expiredCleanCheck(source, earlier);
  if (prior.validUntil > run.startedAt
    || !newerDefinitions(prior.scanner, scanner.signaturePublishedAt, scanner.signatureSha256, scanner.signatureReceiptSha256)
    || !newerDefinitions(prior.scanner, signatures.publishedAt, signatures.sha256, signatures.receiptSha256)) unavailable();
}

/** Only the worker can supply the pinned signatures for repeated renewals.
 * Each renewal has one immutable claim and deadline. A failed or interrupted
 * check cannot be used as proof for a new one. */
export async function recheckExpiredDocument(runtime: ProcessingRuntime, input: ExactExpiredDocumentRecheck, signal: AbortSignal,
  pinnedSignatures?: DocumentRecheckSignatures, draft?: DevelopmentDraftRecheck, deadline?: number) {
  signal.throwIfAborted();
  if (![input.sourceSha256, input.sourceBindingSha256].every(hash => /^[0-9a-f]{64}$/.test(hash))
    || !/^[!-~]{1,128}$/.test(runtime.processorId)) invalidInput();
  const signatures = pinnedSignatures && { ...pinnedSignatures };
  const storeId = runtime.storage.processingStoreId;
  if (draft) {
    draft = { ...draft };
    if (draft.caseId !== input.caseId || storeId !== undefined
      || new Set([draft.primaryUserId, draft.spouseUserId, draft.officerUserId, draft.operatorUserId]).size !== 4) unavailable();
  }
  if ((documentProcessingQueue(storeId) === hostedQueue || Boolean(draft)) !== Boolean(signatures)) unavailable();
  if (signatures) {
    const now = Date.now();
    if (![signatures.sha256, signatures.receiptSha256].every(hash => /^[0-9a-f]{64}$/.test(hash))
      || [signatures.publishedAt, signatures.verifiedAt].some(value => {
        const date = Date.parse(value);
        return !Number.isFinite(date) || date > now || now - date >= documentSafetyPolicy.maximumEvidenceHours * 3_600_000;
      })) unavailable();
  }
  const requested = { ...input, caseId: uuid(input.caseId), versionId: uuid(input.versionId), previousAttemptId: uuid(input.previousAttemptId) };
  const attemptId = claimId(requested.previousAttemptId, 0, 'expired-safe-recheck');
  const leaseToken = claimId(requested.previousAttemptId, 0, 'expired-safe-recheck-claim');
  const started = performance.now();
  const owned = await runtime.database.transaction(async transaction => {
    const source = await readCurrentRecheckSource(transaction, requested, storeId, draft);
    const history = await transaction.select({ run: attempt, saved: result,
      expired: sql<boolean>`${result.validUntil} <= clock_timestamp()` }).from(attempt)
      .leftJoin(result, eq(result.attemptId, attempt.id)).where(eq(attempt.versionId, source.id)).orderBy(desc(attempt.attemptNumber)).limit(3);
    const position = history.findIndex(row => row.run.id === requested.previousAttemptId);
    const previous = history[position];
    if (!previous || position > 1 || !signatures && previous.run.attemptNumber !== 1) unavailable();
    const { pages: previousPages, scanner } = expiredCleanCheck(source, previous);
    if (signatures) assertPriorPass(source, previous.run, scanner, history[position + 1], signatures, runtime.processorId);
    const nextAttemptNumber = previous.run.attemptNumber + 1;
    if (position === 1) {
      const [latest] = history;
      if (latest.run.id !== attemptId || latest.run.leaseToken !== leaseToken || latest.run.processorId !== runtime.processorId
        || latest.run.attemptNumber !== nextAttemptNumber || !latest.saved || latest.expired === true) unavailable();
      if (draft && (latest.saved.outcome !== 'safe' || latest.saved.reason !== 'clean')) unavailable();
      if (signatures && latest.saved.outcome === 'safe') {
        const pages = derivatives(latest.saved.derivativeManifest);
        if (!pages || !matchesRecheckSignatures(latest.saved.provenance, source, pages, signatures, latest.saved.validUntil)) unavailable();
      }
      return { completed: latest.saved.outcome } as const;
    }
    signal.throwIfAborted();
    const [run] = await transaction.insert(attempt).values({ id: attemptId, versionId: source.id, sourceSha256: source.sha256,
      sourceBindingSha256: source.sourceBindingSha256, attemptNumber: nextAttemptNumber, policySha256: source.policySha256,
      processorId: runtime.processorId, leaseToken, deadlineAt: sql`clock_timestamp() + interval '120 seconds'` }).returning();
    signal.throwIfAborted();
    return { source, run, previousPages } as const;
  });
  signal.throwIfAborted();
  if ('completed' in owned) return { attemptId, outcome: owned.completed, replayed: true } as const;
  const processed = await processConsumedDocument(runtime, requested.caseId, owned.source, owned.run, signal,
    deadline === undefined ? documentSafetyPolicy.maximumAttemptMilliseconds : deadline - started, started);
  if (signatures && processed.outcome === 'safe') {
    const pages = derivatives(processed.derivativeManifest);
    if (!pages || !matchesRecheckSignatures(processed.provenance, owned.source, pages, signatures, processed.validUntil)) unavailable();
    if (draft?.submissionId && (pages.length !== owned.previousPages.length || pages.some((page, index) => {
      const previous = owned.previousPages[index];
      return page.page !== previous.page || page.sha256 !== previous.sha256 || page.sizeBytes !== previous.sizeBytes;
    }))) unavailable();
  }
  await runtime.database.transaction(async transaction => {
    await readCurrentRecheckSource(transaction, requested, storeId, draft, true);
    signal.throwIfAborted();
    await recordDocumentProcessingResult(transaction, { taxFilingCaseId: requested.caseId, attemptId, leaseToken, ...processed });
    if (draft?.submissionId) await assertDraftReceipt(owned.source, draft);
    signal.throwIfAborted();
  });
  return { attemptId, outcome: processed.outcome, replayed: false } as const;
}

function claimId(taskId: string, retryCount: number, purpose: string): string {
  const bytes = Buffer.from(digest([taskId, retryCount, purpose]), 'hex').subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// The initial upload job is already complete. Never put it back on the queue.
// Pick the newest attempt before filtering outcomes so a failure, unfinished
// check or blocked result cannot fall back to an earlier clean scan.
async function nextHostedSpouseRecheck(transaction: DocumentTransaction, scope: ReturnType<typeof processingScope>,
  processorId: string, signatures: DocumentRecheckSignatures): Promise<ExactExpiredDocumentRecheck | undefined> {
  const [candidate] = await transaction.select({ caseId: version.taxFilingCaseId, versionId: version.id,
    previousAttemptId: attempt.id, sourceSha256: version.sha256, sourceBindingSha256: version.sourceBindingSha256 })
    .from(version)
    .innerJoin(current, and(eq(current.taxFilingCaseId, version.taxFilingCaseId),
      eq(current.documentId, version.documentId), eq(current.versionId, version.id)))
    .innerJoin(attempt, and(eq(attempt.versionId, version.id), eq(attempt.attemptNumber, sql<number>`(
      SELECT latest.attempt_number FROM tax_filing_case_document_processing_attempt latest
      WHERE latest.version_id = ${version.id} ORDER BY latest.attempt_number DESC LIMIT 1)`)))
    .innerJoin(result, eq(result.attemptId, attempt.id))
    .where(and(scope, eq(version.policySha256, documentSafetyPolicySha256), eq(attempt.processorId, processorId),
      sql`${version.sourceMetadata}->'document' @> '{"kind":"w2","owner":"spouse","uploadedBy":"spouse",
          "part":"whole","formNumber":1,"contentType":"application/pdf","caption":null,
          "source":{"type":"employer","record":"w2"}}'::jsonb
        AND ${version.sourceMetadata}#>>'{document,source,personId}' IS NOT NULL
        AND ${version.sourceMetadata}->'replacesVersionId' = 'null'::jsonb
        AND ${version.sourceMetadata}->>'spousePersonBindingHash' ~ '^[0-9a-f]{64}$'`,
      eq(result.outcome, 'safe'), eq(result.reason, 'clean'), sql`${result.validUntil} <= clock_timestamp()`,
      // The signed Linux profile uses UTC ISO dates. The claim independently
      // verifies both dates, the previous scan evidence and the exact hashes.
      sql`${result.provenance}#>>'{scanner,signaturePublishedAt}' < ${signatures.publishedAt}
        AND ${result.provenance}#>>'{scanner,signatureSha256}' <> ${signatures.sha256}
        AND ${result.provenance}#>>'{scanner,signatureReceiptSha256}' <> ${signatures.receiptSha256}`))
    .orderBy(result.validUntil, version.id).limit(1);
  return candidate;
}

/** Explicit composition only. The web never gets worker credentials or a clean
 * command. The actual pg-boss producer supplies enqueue on THIS transaction;
 * reconciliation is bounded and repairs a missing queue intent after restart. */
export function createDocumentProcessingPorts(options: ProcessingRuntime & Readonly<{
  caseId?: string;
  selectedDraft?: DevelopmentDraftRecheck;
  hostedSpouseSignatures?: DocumentRecheckSignatures;
  enqueue: (transaction: DocumentTransaction, task: DocumentProcessingTask) => Promise<boolean>;
}>) {
  const { database, storage, processor, processorId, enqueue } = options;
  if (!database || !storage || !processor || typeof enqueue !== 'function'
    || typeof processorId !== 'string' || !/^[!-~]{1,128}$/.test(processorId)) throw new TypeError('Explicit document processing composition required.');
  const active = (signal: AbortSignal) => signal.throwIfAborted();
  const queueName = documentProcessingQueue(storage.processingStoreId);
  const signatures = options.hostedSpouseSignatures && { ...options.hostedSpouseSignatures };
  if (signatures && (queueName !== hostedQueue || options.selectedDraft)) unavailable();
  const scope = processingScope(storage.processingStoreId, options.caseId);
  const processing = { storage: { read: storage.read.bind(storage) }, processor: { process: processor.process.bind(processor) } };
  const transact = database.transaction.bind(database);
  const unstarted = and(scope, eq(version.policySha256, documentSafetyPolicySha256),
    sql`NOT EXISTS (SELECT 1 FROM ${attempt} WHERE ${attempt.versionId} = ${version.id})`);
  return Object.freeze({
    queueName,
    async reconcile(signal: AbortSignal): Promise<boolean> {
      active(signal);
      const sources = await transact(transaction => transaction.select({ id: version.id, caseId: version.taxFilingCaseId })
        .from(version).where(unstarted)
        .orderBy(version.createdAt, version.id).limit(25));
      let scheduled = false;
      for (const source of sources) {
        active(signal);
        const added = await transact(async transaction => {
          await lockTaxFilingCase(transaction, source.caseId, true);
          active(signal);
          const [eligible] = await transaction.select().from(version).where(and(unstarted,
            eq(version.id, source.id), eq(version.taxFilingCaseId, source.caseId)));
          if (!eligible) return false;
          savedStoreId(eligible);
          const result = await enqueue(transaction, { caseId: source.caseId, versionId: source.id, attemptId: source.id });
          active(signal);
          return result;
        });
        scheduled = scheduled || added;
      }
      active(signal);
      return scheduled;
    },
    // The hosted worker offers its single slot only after a successful empty
    // fetch. Reserve five seconds of its budget to persist the result.
    renewExpired: signatures ? async (signal: AbortSignal): Promise<boolean> => {
      const deadline = performance.now() + documentSafetyPolicy.maximumAttemptMilliseconds - 5000;
      active(signal);
      const plan = await transact(transaction => nextHostedSpouseRecheck(transaction, scope, processorId, signatures));
      active(signal);
      if (!plan || performance.now() >= deadline) return false;
      await recheckExpiredDocument({ database, storage, processor, processorId }, plan, signal, signatures, undefined, deadline);
      return true;
    } : undefined,
    async process(task: DocumentProcessingTask, claim: Readonly<{ jobId: string; retryCount: number }>,
      remainingMilliseconds: number, signal: AbortSignal): Promise<void> {
      active(signal);
      const started = performance.now();
      const caseId = uuid(task.caseId), versionId = uuid(task.versionId), taskId = uuid(task.attemptId);
      if (claim.jobId !== taskId || !Number.isInteger(claim.retryCount) || claim.retryCount < 0 || claim.retryCount > 2
        || !Number.isFinite(remainingMilliseconds) || remainingMilliseconds <= 0) invalidInput();
      const runId = claimId(taskId, claim.retryCount, 'execution'), leaseToken = claimId(taskId, claim.retryCount, 'claim');
      const draft = options.selectedDraft;
      if (draft && (draft.caseId !== caseId || caseId !== options.caseId || taskId !== versionId
        || draft.submissionId || storage.processingStoreId !== undefined)) unavailable();
      const owned = await transact(async transaction => {
        active(signal);
        if (draft) {
          await lockTaxFilingCase(transaction, caseId, true);
          const [selected] = await transaction.select({ source: version }).from(version)
            .innerJoin(current, and(eq(current.taxFilingCaseId, version.taxFilingCaseId),
              eq(current.documentId, version.documentId), eq(current.versionId, version.id)))
            .where(and(scope, eq(version.id, versionId), eq(version.taxFilingCaseId, caseId)));
          if (!selected) unavailable();
          await assertDraftReceipt(selected.source, draft, true);
        }
        const previous = await transaction.select({ saved: result, source: version }).from(result)
          .innerJoin(version, eq(version.id, result.versionId)).where(and(scope, eq(result.attemptId, runId), eq(version.id, versionId),
            eq(version.taxFilingCaseId, caseId), eq(result.leaseToken, leaseToken), eq(result.processorId, processorId)));
        if (previous.length === 1) {
          savedStoreId(previous[0].source);
          return { completed: previous[0].saved.outcome } as const;
        }
        const consumed = await consumeDocumentProcessingAttempt(transaction, { taxFilingCaseId: caseId, versionId,
          attemptId: runId, attemptNumber: claim.retryCount + 1, leaseToken, processorId }, scope);
        active(signal);
        return consumed;
      });
      active(signal);
      if ('completed' in owned) {
        if (owned.completed === 'failed') throw new Error('Document processing attempt failed.');
        return; // Reconcile a committed result after an uncertain completion acknowledgement.
      }
      const { source, run } = owned;
      const processed = await processConsumedDocument(processing, caseId, source, run, signal, remainingMilliseconds, started);
      active(signal);
      await transact(async transaction => {
        active(signal);
        await recordDocumentProcessingResult(transaction, { taxFilingCaseId: caseId, attemptId: run.id, leaseToken, ...processed });
        active(signal);
      });
      active(signal);
      if (processed.outcome === 'failed') throw new Error('Document processing attempt failed.');
    },
  });
}

/** Existing pg-boss schema46 producer API. The upload/version and this ID-only
 * intent share the caller's transaction; queue installation is an operator step. */
export async function enqueueDocumentProcessing(transaction: DocumentTransaction,
  input: DocumentProcessingTask, { wakeMailWorker = true, processingStoreId }: {
    wakeMailWorker?: boolean; processingStoreId?: string;
  } = {}): Promise<boolean> {
  const task = { caseId: uuid(input.caseId), versionId: uuid(input.versionId), attemptId: uuid(input.attemptId) };
  if (task.attemptId !== task.versionId) invalidInput();
  const [source] = await transaction.select().from(version).where(and(eq(version.id, task.versionId),
    eq(version.taxFilingCaseId, task.caseId), eq(version.policySha256, documentSafetyPolicySha256)));
  if (!source) changed('DOCUMENT_PROCESSING_CHANGED');
  const storeId = savedStoreId(source);
  const queue = documentProcessingQueue(storeId);
  if (processingStoreId !== undefined && (documentProcessingQueue(processingStoreId) !== queue
    || storeId !== undefined && storeId !== processingStoreId)) unavailable();
  const other = queue === hostedQueue ? localQueue : hostedQueue;
  const database = fromDrizzle(transaction, sql);
  const inserted = await database.executeSql(`INSERT INTO application_jobs.job
    (id,name,data,policy,retry_limit,retry_delay,retry_backoff,retry_delay_max,
     expire_seconds,heartbeat_seconds,deletion_seconds,keep_until,start_after)
    SELECT $1,$3,$2::jsonb,'singleton',2,5,true,15,
      180,60,604800,clock_timestamp()+interval '7 days',clock_timestamp()
    WHERE NOT EXISTS (SELECT 1 FROM application_jobs.job WHERE name=$4 AND id=$1)
    ON CONFLICT (name,id) DO NOTHING RETURNING id`, [task.attemptId, JSON.stringify(task), queue, other]);
  if (inserted.rows.length === 1) {
    if (wakeMailWorker && queue === localQueue) await armMailWorker(database);
    return true;
  }
  // A conflicting INSERT can wait. This fresh statement observes its committed
  // row and refuses a different payload, policy or native retry contract.
  const saved = await database.executeSql(`SELECT data,policy,state,retry_limit,retry_delay,
    retry_backoff,retry_delay_max,expire_seconds,heartbeat_seconds,deletion_seconds,
    singleton_key,singleton_on,group_id,group_tier,dead_letter
    FROM application_jobs.job WHERE name=$2 AND id=$1`, [task.attemptId, queue]);
  const row = saved.rows[0];
  const hasNativeOrActiveSlot = row && (row.singleton_key === null
    || queue === localQueue && row.state === 'active' && row.singleton_key === 'document-check-slot-2');
  if (saved.rows.length !== 1 || canonicalGuidedJson(row.data) !== canonicalGuidedJson(task)
    || row.policy !== 'singleton' || row.retry_limit !== 2 || row.retry_delay !== 5
    || row.retry_backoff !== true || row.retry_delay_max !== 15 || row.expire_seconds !== 180
    || row.heartbeat_seconds !== 60 || row.deletion_seconds !== 604800
    || !hasNativeOrActiveSlot || row.singleton_on !== null || row.group_id !== null
    || row.group_tier !== null || row.dead_letter !== null) changed('DOCUMENT_PROCESSING_CHANGED');
  return false;
}

