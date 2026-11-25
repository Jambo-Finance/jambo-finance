import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { workspaceMembership } from './staff-workspace';
import { taxFilingCaseGuidedIntakeHandoff } from './tax-filing-case-guided-intake';
import { taxFilingCaseIntake } from './tax-filing-case-intake';
import { taxFilingCaseIntakeRuleSelection, taxFilingCaseIntakeRuleVersion,
  taxFilingCaseTaxSlayerMappingVersion } from './tax-filing-case-intake-versions';

// Append-only companion: older handoff rows retain their exact original shape.
// The service writes this row and its handoff in the same native transaction.
export const taxFilingCaseIntakeSubmissionVersions = pgTable('tax_filing_case_intake_submission_versions', {
  handoffId: uuid('handoff_id').primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  ruleSelectionId: uuid('rule_selection_id').notNull(),
  ruleSetVersionId: uuid('rule_set_version_id').notNull(),
  taxSlayerMappingVersionId: uuid('tax_slayer_mapping_version_id'),
  versionSnapshot: jsonb('version_snapshot').$type<unknown>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, t => [
  foreignKey({ name: 'intake_submission_handoff_fk', columns: [t.handoffId],
    foreignColumns: [taxFilingCaseGuidedIntakeHandoff.id] }).onDelete('restrict'),
  foreignKey({ name: 'intake_submission_case_fk', columns: [t.taxFilingCaseId],
    foreignColumns: [taxFilingCaseIntake.taxFilingCaseId] }).onDelete('restrict'),
  foreignKey({ name: 'intake_submission_rule_fk', columns: [t.ruleSetVersionId],
    foreignColumns: [taxFilingCaseIntakeRuleVersion.id] }).onDelete('restrict'),
  foreignKey({ name: 'intake_submission_selection_fk', columns: [t.taxFilingCaseId, t.ruleSelectionId],
    foreignColumns: [taxFilingCaseIntakeRuleSelection.taxFilingCaseId, taxFilingCaseIntakeRuleSelection.id] }).onDelete('restrict'),
  foreignKey({ name: 'intake_submission_mapping_fk', columns: [t.ruleSetVersionId, t.taxSlayerMappingVersionId],
    foreignColumns: [taxFilingCaseTaxSlayerMappingVersion.ruleSetVersionId, taxFilingCaseTaxSlayerMappingVersion.id] }).onDelete('restrict'),
  check('intake_submission_snapshot_ck', sql`jsonb_typeof(${t.versionSnapshot}) = 'object'
    AND octet_length(${t.versionSnapshot}::text) <= 524288`),
  check('intake_submission_time_ck', sql`isfinite(${t.createdAt})`),
]);

// Intake-package review is separate from preparation, conversation, original
// download and signing authority. Only an operator grants or revokes this row.
export const taxFilingCaseIntakeReviewGrant = pgTable('tax_filing_case_intake_review_grant', {
  id: uuid('id').defaultRandom().primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  reviewerUserId: text('reviewer_user_id').notNull(),
  membershipRevision: integer('membership_revision').notNull(),
  grantedByUserId: text('granted_by_user_id').notNull(),
  grantReason: text('grant_reason').notNull(),
  grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  revokedByUserId: text('revoked_by_user_id'),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revocationReason: text('revocation_reason'),
}, t => [
  foreignKey({ name: 'intake_review_case_fk', columns: [t.taxFilingCaseId],
    foreignColumns: [taxFilingCaseIntake.taxFilingCaseId] }).onDelete('restrict'),
  foreignKey({ name: 'intake_review_reviewer_fk', columns: [t.reviewerUserId],
    foreignColumns: [workspaceMembership.userId] }).onDelete('restrict'),
  foreignKey({ name: 'intake_review_grantor_fk', columns: [t.grantedByUserId],
    foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'intake_review_revoker_fk', columns: [t.revokedByUserId],
    foreignColumns: [user.id] }).onDelete('restrict'),
  check('intake_review_membership_revision_ck', sql`${t.membershipRevision} > 0`),
  check('intake_review_reason_ck', sql`octet_length(${t.grantReason}) BETWEEN 1 AND 1024 AND ${t.grantReason} ~ '[^[:space:]]'`),
  check('intake_review_granted_at_ck', sql`isfinite(${t.grantedAt})`),
  check('intake_review_revocation_ck', sql`(
    ${t.revokedAt} IS NULL AND ${t.revokedByUserId} IS NULL AND ${t.revocationReason} IS NULL
  ) OR (
    ${t.revokedAt} IS NOT NULL AND ${t.revokedByUserId} IS NOT NULL AND ${t.revocationReason} IS NOT NULL
    AND isfinite(${t.revokedAt}) AND ${t.revokedAt} >= ${t.grantedAt}
    AND octet_length(${t.revocationReason}) BETWEEN 1 AND 1024 AND ${t.revocationReason} ~ '[^[:space:]]'
  )`),
  uniqueIndex('intake_review_active_grant_uq').on(t.taxFilingCaseId, t.reviewerUserId).where(sql`${t.revokedAt} IS NULL`),
]);
