import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCaseGuidedIntakeHandoff } from './tax-filing-case-guided-intake';
import { taxFilingCase } from './tax-filing-cases';

const userReference = (name: string) => text(name).notNull().references(() => user.id, { onDelete: 'restrict' });
const instant = (name: string) => timestamp(name, { withTimezone: true });

// Controlled approval and evidence writers own these trust records. The Web
// runtime reads them and appends the exact Staff handoff in the Send transaction.
export const ordinaryIntakeReleaseApproval = pgTable('tax_filing_case_intake_release_approval', {
  id: uuid('id').primaryKey(),
  revision: integer('revision').notNull(),
  scopeKey: text('scope_key').notNull(),
  profile: jsonb('profile').$type<unknown>().notNull(),
  profileSha256: text('profile_sha256').notNull(),
  approvedByUserId: userReference('approved_by_user_id'),
  approvalReference: uuid('approval_reference').notNull(),
  primaryApproverId: userReference('primary_approver_id'),
  backupApproverId: userReference('backup_approver_id'),
  operationsUserId: userReference('operations_user_id'),
  startsAt: instant('starts_at').notNull(),
  expiresAt: instant('expires_at').notNull(),
  revokedAt: instant('revoked_at'),
}, t => [
  uniqueIndex('intake_release_approval_revision_uq').on(t.id, t.revision),
  check('intake_release_approval_revision_ck', sql`${t.revision} > 0`),
  check('intake_release_approval_scope_ck', sql`octet_length(${t.scopeKey}) BETWEEN 1 AND 128
    AND ${t.scopeKey} = btrim(${t.scopeKey}) AND ${t.scopeKey} ~ '[^[:space:]]'
    AND ${t.scopeKey} !~ '[[:cntrl:]]'`),
  check('intake_release_approval_profile_ck', sql`jsonb_typeof(${t.profile}) = 'object'
    AND octet_length(${t.profile}::text) <= 524288`),
  check('intake_release_approval_hash_ck', sql`${t.profileSha256} COLLATE "C" ~ '^[0-9a-f]{64}$'`),
  check('intake_release_approval_approvers_ck', sql`${t.primaryApproverId} <> ${t.backupApproverId}`),
  check('intake_release_approval_time_ck', sql`isfinite(${t.startsAt}) AND isfinite(${t.expiresAt})
    AND ${t.expiresAt} > ${t.startsAt} AND (${t.revokedAt} IS NULL OR isfinite(${t.revokedAt}))`),
]);

export const ordinaryIntakeCaseAuthority = pgTable('tax_filing_case_intake_case_authority', {
  id: uuid('id').primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull().references(() => taxFilingCase.id, { onDelete: 'restrict' }),
  approvalId: uuid('approval_id').notNull(),
  approvalRevision: integer('approval_revision').notNull(),
  scopeSha256: text('scope_sha256').notNull(),
  evidence: jsonb('evidence').$type<unknown>().notNull(),
  verifiedByUserId: userReference('verified_by_user_id'),
  evidenceReference: uuid('evidence_reference').notNull(),
  startsAt: instant('starts_at').notNull(),
  expiresAt: instant('expires_at').notNull(),
  revokedAt: instant('revoked_at'),
}, t => [
  foreignKey({ name: 'intake_case_authority_approval_fk', columns: [t.approvalId, t.approvalRevision],
    foreignColumns: [ordinaryIntakeReleaseApproval.id, ordinaryIntakeReleaseApproval.revision] }).onDelete('restrict'),
  uniqueIndex('intake_case_authority_case_id_uq').on(t.taxFilingCaseId, t.id),
  uniqueIndex('intake_case_authority_active_scope_uq').on(t.taxFilingCaseId, t.approvalId, t.scopeSha256)
    .where(sql`${t.revokedAt} IS NULL`),
  check('intake_case_authority_revision_ck', sql`${t.approvalRevision} > 0`),
  check('intake_case_authority_hash_ck', sql`${t.scopeSha256} COLLATE "C" ~ '^[0-9a-f]{64}$'`),
  check('intake_case_authority_evidence_ck', sql`jsonb_typeof(${t.evidence}) = 'object'
    AND octet_length(${t.evidence}::text) <= 524288`),
  check('intake_case_authority_time_ck', sql`isfinite(${t.startsAt}) AND isfinite(${t.expiresAt})
    AND ${t.expiresAt} > ${t.startsAt} AND (${t.revokedAt} IS NULL OR isfinite(${t.revokedAt}))`),
]);

// The insert-only receipt points to one immutable Send and one authority for
// this Case. The Send service also checks the submission's Case on its lock.
export const ordinaryIntakeStaffHandoff = pgTable('tax_filing_case_intake_staff_handoff', {
  taxFilingCaseId: uuid('tax_filing_case_id').primaryKey().references(() => taxFilingCase.id, { onDelete: 'restrict' }),
  submissionId: uuid('submission_id').notNull().references(() => taxFilingCaseGuidedIntakeHandoff.id, { onDelete: 'restrict' }),
  caseAuthorityId: uuid('case_authority_id').notNull(),
  authoritySha256: text('authority_sha256').notNull(),
  recordedAt: instant('recorded_at').notNull().default(sql`clock_timestamp()`),
}, t => [
  foreignKey({ name: 'intake_staff_handoff_authority_fk', columns: [t.taxFilingCaseId, t.caseAuthorityId],
    foreignColumns: [ordinaryIntakeCaseAuthority.taxFilingCaseId, ordinaryIntakeCaseAuthority.id] }).onDelete('restrict'),
  uniqueIndex('intake_staff_handoff_submission_uq').on(t.submissionId),
  check('intake_staff_handoff_hash_ck', sql`${t.authoritySha256} COLLATE "C" ~ '^[0-9a-f]{64}$'`),
  check('intake_staff_handoff_time_ck', sql`isfinite(${t.recordedAt})`),
]);
