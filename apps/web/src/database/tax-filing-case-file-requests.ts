import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCaseDocumentVersion } from './tax-filing-case-document-safety';
import { taxFilingCaseGuidedIntakeHandoff } from './tax-filing-case-guided-intake';
import { preparationPickup } from './tax-filing-case-preparation';
import { taxFilingCase } from './tax-filing-cases';

export const taxFilingCaseFileRequest = pgTable('tax_filing_case_file_request', {
  id: uuid('id').primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  submissionId: uuid('submission_id').notNull(),
  assignmentId: uuid('assignment_id').notNull(),
  staffUserId: text('staff_user_id').notNull(),
  staffSessionId: text('staff_session_id').notNull(),
  staffMembershipRevision: integer('staff_membership_revision').notNull(),
  clientUserId: text('client_user_id').notNull(),
  clientAccessRevision: integer('client_access_revision').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  instruction: text('instruction'),
}, t => [
  foreignKey({ name: 'case_file_request_case_fk', columns: [t.taxFilingCaseId], foreignColumns: [taxFilingCase.id] }).onDelete('restrict'),
  foreignKey({ name: 'case_file_request_send_fk', columns: [t.submissionId], foreignColumns: [taxFilingCaseGuidedIntakeHandoff.id] }).onDelete('restrict'),
  foreignKey({ name: 'case_file_request_assignment_fk', columns: [t.taxFilingCaseId, t.assignmentId],
    foreignColumns: [preparationPickup.caseId, preparationPickup.id] }).onDelete('restrict'),
  foreignKey({ name: 'case_file_request_staff_fk', columns: [t.staffUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'case_file_request_client_fk', columns: [t.clientUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  uniqueIndex('case_file_request_case_uq').on(t.taxFilingCaseId),
  uniqueIndex('case_file_request_case_id_uq').on(t.taxFilingCaseId, t.id),
  check('case_file_request_authority_ck', sql`${t.staffUserId} <> ${t.clientUserId}
    AND ${t.staffMembershipRevision} > 0 AND ${t.clientAccessRevision} > 0
    AND ${t.staffSessionId} ~ '[^[:space:]]' AND isfinite(${t.createdAt})`),
  check('case_file_request_instruction_ck', sql`${t.instruction} IS NULL OR (
    octet_length(${t.instruction}) BETWEEN 1 AND 240
    AND btrim(${t.instruction}) = ${t.instruction}
    AND ${t.instruction} !~ '[[:cntrl:]]')`),
]);

export const taxFilingCaseFileRequestSlot = pgTable('tax_filing_case_file_request_slot', {
  id: uuid('id').primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  requestId: uuid('request_id').notNull(),
  position: integer('position').notNull(),
  tag: text('tag', { enum: ['business-income', 'business-expenses', 'supporting-document'] }).notNull(),
  allowedContentTypes: text('allowed_content_types', { enum: ['application/pdf', 'image/jpeg', 'image/png'] }).array().notNull(),
  versionId: uuid('version_id'),
}, t => [
  foreignKey({ name: 'case_file_slot_request_fk', columns: [t.taxFilingCaseId, t.requestId],
    foreignColumns: [taxFilingCaseFileRequest.taxFilingCaseId, taxFilingCaseFileRequest.id] }).onDelete('restrict'),
  foreignKey({ name: 'case_file_slot_version_fk', columns: [t.taxFilingCaseId, t.versionId],
    foreignColumns: [taxFilingCaseDocumentVersion.taxFilingCaseId, taxFilingCaseDocumentVersion.id] }).onDelete('restrict'),
  uniqueIndex('case_file_slot_position_uq').on(t.requestId, t.position),
  uniqueIndex('case_file_slot_version_uq').on(t.versionId),
  check('case_file_slot_position_ck', sql`${t.position} BETWEEN 1 AND 4`),
  check('case_file_slot_tag_ck', sql`${t.tag} IN ('business-income', 'business-expenses', 'supporting-document')`),
  check('case_file_slot_types_ck', sql`cardinality(${t.allowedContentTypes}) BETWEEN 1 AND 3
    AND array_position(${t.allowedContentTypes}, NULL) IS NULL
    AND ${t.allowedContentTypes} <@ ARRAY['application/pdf', 'image/jpeg', 'image/png']::text[]`),
]);
