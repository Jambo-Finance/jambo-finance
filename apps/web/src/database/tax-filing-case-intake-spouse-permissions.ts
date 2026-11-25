import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCaseIntake } from './tax-filing-case-intake';

// Append-only simulated permission for the configured development case. It is
// neither real spouse consent nor authority to sign, prepare, or file a return.
export const taxFilingCaseIntakeSpousePermission = pgTable('tax_filing_case_intake_spouse_permission', {
  id: uuid('id').primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  spousePersonId: uuid('spouse_person_id').notNull(),
  granteeUserId: text('grantee_user_id').notNull(),
  personBindingHash: text('person_binding_hash').notNull(),
  decision: text('decision', { enum: ['grant', 'revoke'] }).notNull(),
  sequence: integer('sequence').notNull(),
  previousId: uuid('previous_id'),
  intakeRevision: integer('intake_revision').notNull(),
  actorUserId: text('actor_user_id').notNull(),
  actorSessionId: text('actor_session_id').notNull(),
  requestId: uuid('request_id').notNull(),
  payloadHash: text('payload_hash').notNull(),
  mode: text('mode', { enum: ['mock-development'] }).notNull(),
  reason: text('reason').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, t => [
  foreignKey({ name: 'intake_spouse_permission_case_fk', columns: [t.taxFilingCaseId],
    foreignColumns: [taxFilingCaseIntake.taxFilingCaseId] }).onDelete('restrict'),
  foreignKey({ name: 'intake_spouse_permission_grantee_fk', columns: [t.granteeUserId],
    foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'intake_spouse_permission_actor_fk', columns: [t.actorUserId],
    foreignColumns: [user.id] }).onDelete('restrict'),
  unique('intake_spouse_permission_chain_id_uq').on(t.taxFilingCaseId, t.spousePersonId, t.granteeUserId, t.id),
  unique('intake_spouse_permission_sequence_uq').on(t.taxFilingCaseId, t.spousePersonId, t.granteeUserId, t.sequence),
  unique('intake_spouse_permission_request_uq').on(t.actorUserId, t.requestId),
  foreignKey({ name: 'intake_spouse_permission_previous_fk',
    columns: [t.taxFilingCaseId, t.spousePersonId, t.granteeUserId, t.previousId],
    foreignColumns: [t.taxFilingCaseId, t.spousePersonId, t.granteeUserId, t.id] }).onDelete('restrict'),
  check('intake_spouse_permission_hash_ck', sql`${t.personBindingHash} ~ '^[0-9a-f]{64}$'
    AND ${t.payloadHash} ~ '^[0-9a-f]{64}$'`),
  check('intake_spouse_permission_decision_ck', sql`${t.decision} IN ('grant','revoke') AND ${t.mode} = 'mock-development'`),
  check('intake_spouse_permission_revision_ck', sql`${t.sequence} > 0 AND ${t.intakeRevision} > 0`),
  check('intake_spouse_permission_previous_ck', sql`(${t.sequence} = 1 AND ${t.previousId} IS NULL)
    OR (${t.sequence} > 1 AND ${t.previousId} IS NOT NULL AND ${t.previousId} <> ${t.id})`),
  check('intake_spouse_permission_session_ck', sql`octet_length(${t.actorSessionId}) BETWEEN 1 AND 256
    AND ${t.actorSessionId} ~ '^[!-~]+$'`),
  check('intake_spouse_permission_reason_ck', sql`octet_length(${t.reason}) BETWEEN 1 AND 512 AND ${t.reason} ~ '[^[:space:]]'`),
  check('intake_spouse_permission_time_ck', sql`isfinite(${t.createdAt})`),
]);
