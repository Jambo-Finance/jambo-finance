import { sql } from 'drizzle-orm';
import { bigint, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCase } from './tax-filing-cases';

const instant = (name: string) => timestamp(name, { withTimezone: true }).notNull().default(sql`clock_timestamp()`);
const userRef = (name: string) => text(name).references(() => user.id, { onDelete: 'restrict' });

// Unregistered domain draft. Originals and processing evidence are append-only;
// a replacement has a NEW id. This metadata grants no original-byte access.
export const taxFilingCaseDocumentVersion = pgTable('tax_filing_case_document_version', {
  id: uuid('id').primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull().references(() => taxFilingCase.id, { onDelete: 'restrict' }),
  uploaderUserId: userRef('uploader_user_id').notNull(),
  uploadRequestId: uuid('upload_request_id').notNull(),
  documentId: text('document_id').notNull(),
  sha256: text('sha256').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  contentType: text('content_type', { enum: ['application/pdf', 'image/jpeg', 'image/png'] }).notNull(),
  sourceBindingSha256: text('source_binding_sha256').notNull(),
  policySha256: text('policy_sha256').notNull(),
  // Exact trusted source object; sourceBindingSha256 is its canonical digest.
  // Includes represented-person binding and explicit replacement provenance.
  sourceMetadata: jsonb('source_metadata').$type<unknown>().notNull(),
  // The inner retained receipt, never a browser-supplied safety verdict.
  receipt: jsonb('receipt').$type<unknown>().notNull(),
  // Opaque custody catalogue identity, never a filesystem path or bearer URL.
  storageReference: uuid('storage_reference').notNull(),
  createdAt: instant('created_at'),
}, t => [
  uniqueIndex('document_version_upload_request_uq').on(t.uploaderUserId, t.uploadRequestId),
  uniqueIndex('document_version_case_id_uq').on(t.taxFilingCaseId, t.id),
  uniqueIndex('document_version_case_document_id_uq').on(t.taxFilingCaseId, t.documentId, t.id),
  uniqueIndex('document_version_source_uq').on(t.id, t.sha256, t.sourceBindingSha256, t.policySha256),
  uniqueIndex('document_version_storage_uq').on(t.storageReference),
  check('document_version_document_ck', sql`octet_length(${t.documentId}) BETWEEN 1 AND 256
    AND ${t.documentId} !~ '[[:cntrl:][:space:]]'`),
  check('document_version_hashes_ck', sql`${t.sha256} ~ '^[0-9a-f]{64}$'
    AND ${t.sourceBindingSha256} ~ '^[0-9a-f]{64}$' AND ${t.policySha256} ~ '^[0-9a-f]{64}$'`),
  check('document_version_size_ck', sql`${t.sizeBytes} BETWEEN 1 AND 9007199254740991`),
  check('document_version_content_type_ck', sql`${t.contentType} IN ('application/pdf','image/jpeg','image/png')`),
  check('document_version_metadata_ck', sql`jsonb_typeof(${t.sourceMetadata}) = 'object'
    AND octet_length(${t.sourceMetadata}::text) <= 16384
    AND ${t.sourceMetadata} ?& ARRAY['taxFilingCaseId','uploaderUserId','document','spousePersonBindingHash','replacesVersionId']
    AND (${t.sourceMetadata} - ARRAY['taxFilingCaseId','uploaderUserId','document','spousePersonBindingHash','replacesVersionId','custody']) = '{}'::jsonb
    AND jsonb_typeof(${t.sourceMetadata}->'taxFilingCaseId') = 'string'
    AND ${t.sourceMetadata}->>'taxFilingCaseId' = ${t.taxFilingCaseId}::text
    AND jsonb_typeof(${t.sourceMetadata}->'uploaderUserId') = 'string'
    AND ${t.sourceMetadata}->>'uploaderUserId' = ${t.uploaderUserId}
    AND jsonb_typeof(${t.sourceMetadata}->'document') = 'object'
    AND jsonb_typeof(${t.sourceMetadata}->'spousePersonBindingHash') IN ('null','string')
    AND jsonb_typeof(${t.sourceMetadata}->'replacesVersionId') IN ('null','string')
    AND (NOT (${t.sourceMetadata} ? 'custody') OR (
      jsonb_typeof(${t.sourceMetadata}->'custody') = 'object'
      AND (${t.sourceMetadata}->'custody') ?& ARRAY['provider','storeId','key','versionId','sha256','sizeBytes','contentType']
      AND ((${t.sourceMetadata}->'custody') - ARRAY['provider','storeId','key','versionId','sha256','sizeBytes','contentType']) = '{}'::jsonb
      AND jsonb_typeof(${t.sourceMetadata}->'custody'->'provider') = 'string'
      AND jsonb_typeof(${t.sourceMetadata}->'custody'->'storeId') = 'string'
      AND jsonb_typeof(${t.sourceMetadata}->'custody'->'key') = 'string'
      AND jsonb_typeof(${t.sourceMetadata}->'custody'->'sha256') = 'string'
      AND jsonb_typeof(${t.sourceMetadata}->'custody'->'contentType') = 'string'
      AND ((${t.sourceMetadata}->'custody'->>'provider' = 's3-development'
        AND ${t.sourceMetadata}->'custody'->>'storeId' ~ '^s3-development-[0-9a-f]{64}$'
        AND ${t.sourceMetadata}->'custody'->>'key' = ('synthetic/quarantine/original/' || ${t.id}::text))
      OR (${t.sourceMetadata}->'custody'->>'provider' = 's3-intake'
        AND ${t.sourceMetadata}->'custody'->>'storeId' ~ '^s3-intake-[0-9a-f]{64}$'
        AND ${t.sourceMetadata}->'custody'->>'key' = ('intake/quarantine/original/' || ${t.id}::text)))
      AND jsonb_typeof(${t.sourceMetadata}->'custody'->'versionId') = 'string'
      AND octet_length(${t.sourceMetadata}->'custody'->>'versionId') BETWEEN 1 AND 1024
      AND ${t.sourceMetadata}->'custody'->>'versionId' <> 'null'
      AND (${t.sourceMetadata}->'custody'->>'versionId') COLLATE "C" ~ '^[!-~]+$'
      AND ${t.sourceMetadata}->'custody'->>'sha256' = ${t.sha256}
      AND jsonb_typeof(${t.sourceMetadata}->'custody'->'sizeBytes') = 'number'
      AND ${t.sourceMetadata}->'custody'->>'sizeBytes' = ${t.sizeBytes}::text
      AND ${t.sourceMetadata}->'custody'->>'contentType' = ${t.contentType}
    ))`),
  check('document_version_receipt_ck', sql`jsonb_typeof(${t.receipt}) = 'object'
    AND octet_length(${t.receipt}::text) <= 4096
    AND ${t.receipt} ?& ARRAY['documentId','versionId','sha256','sizeBytes','state']
    AND jsonb_typeof(${t.receipt}->'documentId') = 'string'
    AND jsonb_typeof(${t.receipt}->'versionId') = 'string'
    AND jsonb_typeof(${t.receipt}->'sha256') = 'string'
    AND jsonb_typeof(${t.receipt}->'sizeBytes') = 'number'
    AND jsonb_typeof(${t.receipt}->'state') = 'string'
    AND ${t.receipt}->>'documentId' = ${t.documentId}
    AND ${t.receipt}->>'versionId' = ${t.id}::text
    AND ${t.receipt}->>'sha256' = ${t.sha256}
    AND ${t.receipt}->>'sizeBytes' = ${t.sizeBytes}::text
    AND ${t.receipt}->>'state' = 'received'`),
  check('document_version_time_ck', sql`isfinite(${t.createdAt})`),
  index('document_version_case_ix').on(t.taxFilingCaseId, t.createdAt, t.id),
]);

// The sole mutable document pointer. Original receipts and results never change.
// A current source is selected explicitly under Case UPDATE, not by timestamp or
// array position. Replacement must CAS the prior version and revision; exact
// upload retries do not move this pointer back to an older immutable receipt.
export const taxFilingCaseDocumentCurrent = pgTable('tax_filing_case_document_current', {
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  documentId: text('document_id').notNull(),
  versionId: uuid('version_id').notNull(),
  revision: integer('revision').notNull().default(1),
  updatedAt: instant('updated_at'),
}, t => [
  primaryKey({ name: 'document_current_pk', columns: [t.taxFilingCaseId, t.documentId] }),
  foreignKey({ name: 'document_current_version_fk', columns: [t.taxFilingCaseId, t.documentId, t.versionId],
    foreignColumns: [taxFilingCaseDocumentVersion.taxFilingCaseId, taxFilingCaseDocumentVersion.documentId,
      taxFilingCaseDocumentVersion.id] }).onDelete('restrict'),
  check('document_current_revision_ck', sql`${t.revision} > 0`),
  check('document_current_time_ck', sql`isfinite(${t.updatedAt})`),
]);

// An acknowledged INSERT consumes one numbered attempt. No lease renewal,
// reset or UPDATE path exists; later retry creates the next bounded attempt.
export const taxFilingCaseDocumentProcessingAttempt = pgTable('tax_filing_case_document_processing_attempt', {
  id: uuid('id').primaryKey(),
  versionId: uuid('version_id').notNull(),
  sourceSha256: text('source_sha256').notNull(),
  sourceBindingSha256: text('source_binding_sha256').notNull(),
  attemptNumber: integer('attempt_number').notNull(),
  policySha256: text('policy_sha256').notNull(),
  processorId: text('processor_id').notNull(),
  leaseToken: uuid('lease_token').notNull(),
  startedAt: instant('started_at'),
  deadlineAt: timestamp('deadline_at', { withTimezone: true }).notNull(),
}, t => [
  foreignKey({ name: 'document_attempt_source_fk', columns: [t.versionId, t.sourceSha256, t.sourceBindingSha256, t.policySha256],
    foreignColumns: [taxFilingCaseDocumentVersion.id, taxFilingCaseDocumentVersion.sha256,
      taxFilingCaseDocumentVersion.sourceBindingSha256, taxFilingCaseDocumentVersion.policySha256] }).onDelete('restrict'),
  uniqueIndex('document_attempt_number_uq').on(t.versionId, t.attemptNumber),
  uniqueIndex('document_attempt_lease_uq').on(t.leaseToken),
  uniqueIndex('document_attempt_exact_uq').on(t.id, t.versionId, t.sourceSha256,
    t.sourceBindingSha256, t.policySha256, t.processorId, t.leaseToken),
  check('document_attempt_number_ck', sql`${t.attemptNumber} BETWEEN 1 AND 3`),
  check('document_attempt_hashes_ck', sql`${t.sourceSha256} ~ '^[0-9a-f]{64}$'
    AND ${t.sourceBindingSha256} ~ '^[0-9a-f]{64}$' AND ${t.policySha256} ~ '^[0-9a-f]{64}$'`),
  check('document_attempt_processor_ck', sql`octet_length(${t.processorId}) BETWEEN 1 AND 128
    AND ${t.processorId} !~ '[[:cntrl:][:space:]]'`),
  check('document_attempt_time_ck', sql`isfinite(${t.startedAt}) AND isfinite(${t.deadlineAt})
    AND ${t.deadlineAt} > ${t.startedAt}`),
  index('document_attempt_deadline_ix').on(t.deadlineAt, t.id),
]);

// The exact composite FK prevents an INSERT-only worker from publishing a
// result under another source, profile or consumed attempt. Service validation
// additionally proves processor provenance, freshness, hashes and page bounds.
export const taxFilingCaseDocumentProcessingResult = pgTable('tax_filing_case_document_processing_result', {
  attemptId: uuid('attempt_id').primaryKey(),
  versionId: uuid('version_id').notNull(),
  sourceSha256: text('source_sha256').notNull(),
  sourceBindingSha256: text('source_binding_sha256').notNull(),
  policySha256: text('policy_sha256').notNull(),
  processorId: text('processor_id').notNull(),
  leaseToken: uuid('lease_token').notNull(),
  outcome: text('outcome', { enum: ['safe', 'blocked', 'failed'] }).notNull(),
  reason: text('reason').notNull(),
  checkedAt: instant('checked_at'),
  validUntil: timestamp('valid_until', { withTimezone: true }).notNull(),
  provenance: jsonb('provenance').$type<unknown>().notNull(),
  derivativeManifest: jsonb('derivative_manifest').$type<unknown>().notNull(),
}, t => [
  foreignKey({ name: 'document_result_attempt_fk',
    columns: [t.attemptId, t.versionId, t.sourceSha256, t.sourceBindingSha256,
      t.policySha256, t.processorId, t.leaseToken],
    foreignColumns: [taxFilingCaseDocumentProcessingAttempt.id, taxFilingCaseDocumentProcessingAttempt.versionId,
      taxFilingCaseDocumentProcessingAttempt.sourceSha256, taxFilingCaseDocumentProcessingAttempt.sourceBindingSha256,
      taxFilingCaseDocumentProcessingAttempt.policySha256, taxFilingCaseDocumentProcessingAttempt.processorId,
      taxFilingCaseDocumentProcessingAttempt.leaseToken] }).onDelete('restrict'),
  check('document_result_outcome_ck', sql`${t.outcome} IN ('safe','blocked','failed')`),
  check('document_result_reason_ck', sql`octet_length(${t.reason}) BETWEEN 1 AND 128
    AND ${t.reason} !~ '[[:cntrl:][:space:]]'`),
  check('document_result_time_ck', sql`isfinite(${t.checkedAt}) AND isfinite(${t.validUntil})
    AND ${t.validUntil} > ${t.checkedAt} AND ${t.validUntil} <= ${t.checkedAt} + interval '24 hours'`),
  check('document_result_provenance_ck', sql`jsonb_typeof(${t.provenance}) = 'object'
    AND octet_length(${t.provenance}::text) BETWEEN 3 AND 65536`),
  check('document_result_derivative_ck', sql`jsonb_typeof(${t.derivativeManifest}) = 'array'
    AND octet_length(${t.derivativeManifest}::text) <= 524288
    AND ((${t.outcome} = 'safe' AND jsonb_array_length(${t.derivativeManifest}) > 0
      AND jsonb_path_query_array(${t.derivativeManifest}, '$[*] ? (@.type() == "object")') = ${t.derivativeManifest})
      OR (${t.outcome} <> 'safe' AND ${t.derivativeManifest} = '[]'::jsonb))`),
  index('document_result_version_ix').on(t.versionId, t.checkedAt, t.attemptId),
]);

// Preview is separate from Intake-package review, original export, identity,
// signing and filing. Current membership/assignment/participant and exact source
// selection must still be checked by the native owning service on every read.
export const taxFilingCaseDocumentPreviewGrant = pgTable('tax_filing_case_document_preview_grant', {
  id: uuid('id').primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  versionId: uuid('version_id').notNull(),
  userId: userRef('user_id').notNull(),
  membershipRevision: integer('membership_revision').notNull(),
  purpose: text('purpose', { enum: ['preview'] }).notNull(),
  grantedByUserId: userRef('granted_by_user_id').notNull(),
  grantReason: text('grant_reason').notNull(),
  grantedAt: instant('granted_at'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedByUserId: userRef('revoked_by_user_id'),
  revocationReason: text('revocation_reason'),
}, t => [
  foreignKey({ name: 'document_preview_version_fk', columns: [t.taxFilingCaseId, t.versionId],
    foreignColumns: [taxFilingCaseDocumentVersion.taxFilingCaseId, taxFilingCaseDocumentVersion.id] }).onDelete('restrict'),
  check('document_preview_membership_ck', sql`${t.membershipRevision} > 0`),
  check('document_preview_purpose_ck', sql`${t.purpose} = 'preview'`),
  check('document_preview_reason_ck', sql`octet_length(${t.grantReason}) BETWEEN 1 AND 1024
    AND ${t.grantReason} ~ '[^[:space:]]'`),
  check('document_preview_time_ck', sql`isfinite(${t.grantedAt}) AND isfinite(${t.expiresAt})
    AND ${t.expiresAt} > ${t.grantedAt}`),
  check('document_preview_revocation_ck', sql`(
    ${t.revokedAt} IS NULL AND ${t.revokedByUserId} IS NULL AND ${t.revocationReason} IS NULL
  ) OR (
    ${t.revokedAt} IS NOT NULL AND ${t.revokedByUserId} IS NOT NULL AND ${t.revocationReason} IS NOT NULL
    AND isfinite(${t.revokedAt}) AND ${t.revokedAt} >= ${t.grantedAt}
    AND octet_length(${t.revocationReason}) BETWEEN 1 AND 1024 AND ${t.revocationReason} ~ '[^[:space:]]'
  )`),
  uniqueIndex('document_preview_active_grant_uq').on(t.taxFilingCaseId, t.versionId, t.userId, t.purpose)
    .where(sql`${t.revokedAt} IS NULL`),
]);
