import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCaseIntake, taxFilingCaseIntakeCommand } from './tax-filing-case-intake';

// Storage allows 512 KiB for JSONB formatting; service transport remains capped at 256 KiB.
// Guided answers extend the current draft and its revision. Services validate
// answers and preserve trusted receipt metadata before writing these rows.
export const taxFilingCaseGuidedIntake = pgTable('tax_filing_case_guided_intake', {
  taxFilingCaseId: uuid('tax_filing_case_id').primaryKey(),
  guidedAnswers: jsonb('guided_answers').$type<unknown>(),
  documentReceipts: jsonb('document_receipts').$type<unknown>().notNull().default(sql`'[]'::jsonb`),
}, t => [
  foreignKey({ name: 'guided_intake_core_fk', columns: [t.taxFilingCaseId],
    foreignColumns: [taxFilingCaseIntake.taxFilingCaseId] }).onDelete('restrict'),
  check('guided_intake_answers_ck', sql`${t.guidedAnswers} IS NULL OR (
    jsonb_typeof(${t.guidedAnswers}) = 'object' AND octet_length(${t.guidedAnswers}::text) <= 524288
  )`),
  check('guided_intake_receipts_ck', sql`jsonb_typeof(${t.documentReceipts}) = 'array'
    AND octet_length(${t.documentReceipts}::text) <= 524288`),
]);

// An insert-only companion preserves the exact guided result for each core
// intake command, including retries after later answers have been saved.
export const taxFilingCaseGuidedIntakeCommand = pgTable('tax_filing_case_guided_intake_command', {
  actorUserId: text('actor_user_id').notNull(),
  requestId: uuid('request_id').notNull(),
  guidedAnswers: jsonb('guided_answers').$type<unknown>(),
  documentReceipts: jsonb('document_receipts').$type<unknown>().notNull().default(sql`'[]'::jsonb`),
}, t => [
  primaryKey({ name: 'guided_intake_command_pk', columns: [t.actorUserId, t.requestId] }),
  foreignKey({ name: 'guided_intake_command_core_fk', columns: [t.actorUserId, t.requestId],
    foreignColumns: [taxFilingCaseIntakeCommand.actorUserId, taxFilingCaseIntakeCommand.requestId] }).onDelete('restrict'),
  check('guided_intake_command_answers_ck', sql`${t.guidedAnswers} IS NULL OR (
    jsonb_typeof(${t.guidedAnswers}) = 'object' AND octet_length(${t.guidedAnswers}::text) <= 524288
  )`),
  check('guided_intake_command_receipts_ck', sql`jsonb_typeof(${t.documentReceipts}) = 'array'
    AND octet_length(${t.documentReceipts}::text) <= 524288`),
]);

export const taxFilingCaseGuidedIntakeHandoff = pgTable('tax_filing_case_guided_intake_handoff', {
  id: uuid('id').primaryKey(),
  actorUserId: text('actor_user_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
  // Retain the native session reference after its session row is removed.
  actorSessionId: text('actor_session_id').notNull(),
  requestId: uuid('request_id').notNull(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  revision: integer('revision').notNull(),
  reviewToken: text('review_token').notNull(),
  snapshot: jsonb('snapshot').$type<unknown>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, t => [
  foreignKey({ name: 'guided_intake_handoff_core_fk', columns: [t.taxFilingCaseId],
    foreignColumns: [taxFilingCaseIntake.taxFilingCaseId] }).onDelete('restrict'),
  uniqueIndex('guided_intake_handoff_actor_request_uq').on(t.actorUserId, t.requestId),
  uniqueIndex('guided_intake_handoff_case_id_uq').on(t.taxFilingCaseId, t.id),
  uniqueIndex('guided_intake_handoff_case_review_uq').on(t.taxFilingCaseId, t.reviewToken),
  check('guided_intake_handoff_revision_ck', sql`${t.revision} > 0`),
  check('guided_intake_handoff_session_ck', sql`${t.actorSessionId} ~ '[^[:space:]]'`),
  check('guided_intake_handoff_token_ck', sql`${t.reviewToken} ~ '^[0-9a-f]{64}$'`),
  check('guided_intake_handoff_snapshot_ck', sql`jsonb_typeof(${t.snapshot}) = 'object'
    AND octet_length(${t.snapshot}::text) <= 524288`),
  check('guided_intake_handoff_time_ck', sql`isfinite(${t.createdAt})`),
]);
