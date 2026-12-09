import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { workspaceMembership } from './staff-workspace';
import { taxFilingCaseGuidedIntakeHandoff } from './tax-filing-case-guided-intake';
import { taxFilingCaseIntake } from './tax-filing-case-intake';
import { taxFilingCaseIntakeRuleSelection, taxFilingCaseIntakeRuleVersion,
  taxFilingCaseTaxSlayerMappingVersion } from './tax-filing-case-intake-versions';
import { taxFilingCaseDocumentVersion } from './tax-filing-case-document-safety';
import { preparationFactReviewGrant, preparationPickup } from './tax-filing-case-preparation';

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

// A request names one already submitted primary W-2 slot. It records authority
// and the exact predecessor, not a reusable upload permission or mutable status.
// The service admits one outstanding request under the owning Case UPDATE lock.
export const taxFilingCaseIntakePageRequest = pgTable('tax_filing_case_intake_page_request', {
  id: uuid('id').primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  submissionId: uuid('submission_id').notNull(),
  clientUserId: text('client_user_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
  sourceId: text('source_id').notNull(),
  person: text('person', { enum: ['primary'] }).notNull(),
  formNumber: integer('form_number').notNull(),
  part: text('part').notNull(),
  documentId: text('document_id').notNull(),
  predecessorVersionId: uuid('predecessor_version_id').notNull(),
  expectedSourceToken: text('expected_source_token').notNull(),
  requestingUserId: text('requesting_user_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
  requestingSessionId: text('requesting_session_id').notNull(),
  membershipRevision: integer('membership_revision').notNull(),
  assignmentId: uuid('assignment_id').notNull(),
  grantId: uuid('grant_id').notNull(),
  instruction: text('instruction').notNull(),
  commandId: uuid('command_id').notNull(),
  payloadHash: text('payload_hash').notNull(),
  interruptedWorkflowState: text('interrupted_workflow_state', { enum: ['PREP_IN_PROGRESS'] }).notNull(),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, t => [
  foreignKey({ name: 'intake_page_request_case_fk', columns: [t.taxFilingCaseId],
    foreignColumns: [taxFilingCaseIntake.taxFilingCaseId] }).onDelete('restrict'),
  foreignKey({ name: 'intake_page_request_submission_fk', columns: [t.submissionId],
    foreignColumns: [taxFilingCaseGuidedIntakeHandoff.id] }).onDelete('restrict'),
  foreignKey({ name: 'intake_page_request_assignment_fk', columns: [t.taxFilingCaseId, t.assignmentId],
    foreignColumns: [preparationPickup.caseId, preparationPickup.id] }).onDelete('restrict'),
  foreignKey({ name: 'intake_page_request_grant_fk', columns: [t.grantId, t.taxFilingCaseId, t.requestingUserId,
    t.membershipRevision, t.person, t.sourceId, t.formNumber],
    foreignColumns: [preparationFactReviewGrant.id, preparationFactReviewGrant.caseId,
      preparationFactReviewGrant.reviewerUserId, preparationFactReviewGrant.membershipRevision,
      preparationFactReviewGrant.person, preparationFactReviewGrant.sourceId, preparationFactReviewGrant.formNumber] }).onDelete('restrict'),
  foreignKey({ name: 'intake_page_request_document_fk', columns: [t.taxFilingCaseId, t.documentId, t.predecessorVersionId],
    foreignColumns: [taxFilingCaseDocumentVersion.taxFilingCaseId, taxFilingCaseDocumentVersion.documentId,
      taxFilingCaseDocumentVersion.id] }).onDelete('restrict'),
  uniqueIndex('intake_page_request_case_id_uq').on(t.taxFilingCaseId, t.id),
  uniqueIndex('intake_page_request_actor_command_uq').on(t.requestingUserId, t.commandId),
  index('intake_page_request_case_time_ix').on(t.taxFilingCaseId, t.requestedAt, t.id),
  check('intake_page_request_scope_ck', sql`${t.person} = 'primary' AND ${t.formNumber} BETWEEN 1 AND 100
    AND ${t.membershipRevision} > 0 AND ${t.interruptedWorkflowState} = 'PREP_IN_PROGRESS'
    AND octet_length(${t.sourceId}) BETWEEN 1 AND 256 AND ${t.sourceId} ~ '[^[:space:]]'
    AND octet_length(${t.documentId}) BETWEEN 1 AND 256 AND ${t.documentId} !~ '[[:cntrl:][:space:]]'
    AND (${t.part} = 'whole' OR ${t.part} ~ '^page-([1-9]|1[0-9]|20)$')`),
  check('intake_page_request_instruction_ck', sql`octet_length(${t.instruction}) BETWEEN 1 AND 1024
    AND ${t.instruction} ~ '[^[:space:]]'`),
  check('intake_page_request_hash_ck', sql`${t.expectedSourceToken} ~ '^[0-9a-f]{64}$'
    AND ${t.payloadHash} ~ '^[0-9a-f]{64}$'`),
  check('intake_page_request_actor_ck', sql`octet_length(${t.requestingSessionId}) BETWEEN 1 AND 256
    AND ${t.requestingSessionId} ~ '[^[:space:]]'`),
  check('intake_page_request_time_ck', sql`isfinite(${t.requestedAt})`),
]);

// Upload and Send are separate immutable acknowledgements. Native authority,
// receipt/source matching, current CAS and safe processing are rechecked by the
// owning service before each insert or exact replay; neither row grants access.
export const taxFilingCaseIntakePageResponse = pgTable('tax_filing_case_intake_page_response', {
  id: uuid('id').primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  replacementRequestId: uuid('replacement_request_id').notNull(),
  kind: text('kind', { enum: ['upload', 'send'] }).notNull(),
  replacementVersionId: uuid('replacement_version_id').notNull(),
  actorUserId: text('actor_user_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
  actorSessionId: text('actor_session_id').notNull(),
  commandId: uuid('command_id').notNull(),
  payloadHash: text('payload_hash').notNull(),
  handoffId: uuid('handoff_id'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, t => [
  foreignKey({ name: 'intake_page_response_request_fk', columns: [t.taxFilingCaseId, t.replacementRequestId],
    foreignColumns: [taxFilingCaseIntakePageRequest.taxFilingCaseId, taxFilingCaseIntakePageRequest.id] }).onDelete('restrict'),
  foreignKey({ name: 'intake_page_response_document_fk', columns: [t.taxFilingCaseId, t.replacementVersionId],
    foreignColumns: [taxFilingCaseDocumentVersion.taxFilingCaseId, taxFilingCaseDocumentVersion.id] }).onDelete('restrict'),
  foreignKey({ name: 'intake_page_response_handoff_fk', columns: [t.handoffId],
    foreignColumns: [taxFilingCaseGuidedIntakeHandoff.id] }).onDelete('restrict'),
  uniqueIndex('intake_page_response_request_kind_uq').on(t.replacementRequestId, t.kind),
  uniqueIndex('intake_page_response_handoff_uq').on(t.handoffId),
  uniqueIndex('intake_page_response_actor_command_uq').on(t.actorUserId, t.commandId),
  index('intake_page_response_case_time_ix').on(t.taxFilingCaseId, t.occurredAt, t.id),
  check('intake_page_response_kind_ck', sql`(${t.kind} = 'upload' AND ${t.handoffId} IS NULL)
    OR (${t.kind} = 'send' AND ${t.handoffId} IS NOT NULL)`),
  check('intake_page_response_hash_ck', sql`${t.payloadHash} ~ '^[0-9a-f]{64}$'`),
  check('intake_page_response_actor_ck', sql`octet_length(${t.actorSessionId}) BETWEEN 1 AND 256
    AND ${t.actorSessionId} ~ '[^[:space:]]'`),
  check('intake_page_response_time_ck', sql`isfinite(${t.occurredAt})`),
]);
