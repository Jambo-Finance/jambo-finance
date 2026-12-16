import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCaseDocumentVersion } from './tax-filing-case-document-safety';

const instant = (name: string) => timestamp(name, { withTimezone: true }).notNull().default(sql`clock_timestamp()`);

// Original export has its own grant for the exact immutable version and purpose.
export const taxFilingCaseDocumentOriginalExportGrant = pgTable('tax_filing_case_document_original_export_grant', {
  id: uuid('id').primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  versionId: uuid('version_id').notNull(),
  userId: text('user_id').notNull(),
  membershipRevision: integer('membership_revision').notNull(),
  purpose: text('purpose').notNull(),
  grantedByUserId: text('granted_by_user_id').notNull(),
  grantedAt: instant('granted_at'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedByUserId: text('revoked_by_user_id'),
  revocationReason: text('revocation_reason'),
}, t => [
  foreignKey({ name: 'document_export_grant_version_fk', columns: [t.taxFilingCaseId, t.versionId],
    foreignColumns: [taxFilingCaseDocumentVersion.taxFilingCaseId, taxFilingCaseDocumentVersion.id] }).onDelete('restrict'),
  foreignKey({ name: 'document_export_grant_user_fk', columns: [t.userId], foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'document_export_grant_issuer_fk', columns: [t.grantedByUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'document_export_grant_revoker_fk', columns: [t.revokedByUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  uniqueIndex('document_export_grant_exact_uq').on(t.id, t.taxFilingCaseId, t.versionId, t.userId, t.membershipRevision, t.purpose),
  uniqueIndex('document_export_grant_open_uq').on(t.taxFilingCaseId, t.versionId, t.userId, t.purpose)
    .where(sql`${t.revokedAt} IS NULL`),
  check('document_export_grant_member_ck', sql`${t.membershipRevision} > 0`),
  check('document_export_grant_purpose_ck', sql`octet_length(${t.purpose}) BETWEEN 1 AND 80
    AND ${t.purpose} ~ '[^[:space:]]'`),
  check('document_export_grant_actor_ck', sql`${t.grantedByUserId} <> ${t.userId}`),
  check('document_export_grant_time_ck', sql`isfinite(${t.grantedAt}) AND isfinite(${t.expiresAt})
    AND ${t.expiresAt} > ${t.grantedAt}`),
  check('document_export_grant_revoke_ck', sql`(
    ${t.revokedAt} IS NULL AND ${t.revokedByUserId} IS NULL AND ${t.revocationReason} IS NULL
  ) OR (
    ${t.revokedAt} IS NOT NULL AND ${t.revokedByUserId} IS NOT NULL AND ${t.revocationReason} IS NOT NULL
    AND isfinite(${t.revokedAt}) AND ${t.revokedAt} >= ${t.grantedAt}
    AND octet_length(${t.revocationReason}) BETWEEN 1 AND 1024 AND ${t.revocationReason} ~ '[^[:space:]]'
  )`),
]);

// One audit record per authorized byte response. It records the authorization time.
export const taxFilingCaseDocumentOriginalExportAuthorization = pgTable('tax_filing_case_document_original_export_authorization', {
  id: uuid('id').primaryKey(),
  grantId: uuid('grant_id').notNull(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  versionId: uuid('version_id').notNull(),
  userId: text('user_id').notNull(),
  membershipRevision: integer('membership_revision').notNull(),
  purpose: text('purpose').notNull(),
  actorSessionId: text('actor_session_id').notNull(),
  reason: text('reason').notNull(),
  sourceSha256: text('source_sha256').notNull(),
  authorizedAt: instant('authorized_at'),
}, t => [
  foreignKey({ name: 'document_export_auth_grant_fk',
    columns: [t.grantId, t.taxFilingCaseId, t.versionId, t.userId, t.membershipRevision, t.purpose],
    foreignColumns: [taxFilingCaseDocumentOriginalExportGrant.id, taxFilingCaseDocumentOriginalExportGrant.taxFilingCaseId,
      taxFilingCaseDocumentOriginalExportGrant.versionId, taxFilingCaseDocumentOriginalExportGrant.userId,
      taxFilingCaseDocumentOriginalExportGrant.membershipRevision, taxFilingCaseDocumentOriginalExportGrant.purpose] }).onDelete('restrict'),
  check('document_export_auth_session_ck', sql`octet_length(${t.actorSessionId}) BETWEEN 1 AND 256
    AND ${t.actorSessionId} ~ '[^[:space:]]'`),
  check('document_export_auth_reason_ck', sql`octet_length(${t.reason}) BETWEEN 1 AND 1024
    AND ${t.reason} ~ '[^[:space:]]'`),
  check('document_export_auth_hash_ck', sql`${t.sourceSha256} ~ '^[0-9a-f]{64}$'`),
  check('document_export_auth_time_ck', sql`isfinite(${t.authorizedAt})`),
  index('document_export_auth_grant_ix').on(t.grantId, t.authorizedAt, t.id),
]);

// A custody decision applies to one immutable original version.
export const taxFilingCaseDocumentOriginalExportCustody = pgTable('tax_filing_case_document_original_export_custody', {
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  versionId: uuid('version_id').notNull(),
  retained: boolean('retained').notNull().default(false),
  holdBlocksExport: boolean('hold_blocks_export').notNull().default(true),
  revision: integer('revision').notNull().default(1),
  changedByUserId: text('changed_by_user_id').notNull(),
  reason: text('reason').notNull(),
  changedAt: instant('changed_at'),
}, t => [
  primaryKey({ name: 'document_export_custody_pk', columns: [t.taxFilingCaseId, t.versionId] }),
  foreignKey({ name: 'document_export_custody_version_fk', columns: [t.taxFilingCaseId, t.versionId],
    foreignColumns: [taxFilingCaseDocumentVersion.taxFilingCaseId, taxFilingCaseDocumentVersion.id] }).onDelete('restrict'),
  foreignKey({ name: 'document_export_custody_actor_fk', columns: [t.changedByUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  check('document_export_custody_revision_ck', sql`${t.revision} > 0`),
  check('document_export_custody_reason_ck', sql`octet_length(${t.reason}) BETWEEN 1 AND 1024
    AND ${t.reason} ~ '[^[:space:]]'`),
  check('document_export_custody_time_ck', sql`isfinite(${t.changedAt})`),
]);
