import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { GuidedIncomeAnswers } from '../features/client-account/intake-contracts';
import { user } from './authentication';
import { taxFilingCaseIntake } from './tax-filing-case-intake';

type SpouseIntakeSaveOutcome = Readonly<{
  revision: number;
  updatedAt: string;
  spouseIncome: GuidedIncomeAnswers;
}>;

const instant = (name: string) => timestamp(name, { withTimezone: true });

// The invitation binds one spouse section to the saved draft. The service
// verifies the intended address and current account before giving section access.
export const taxFilingCaseIntakeSpouseInvitation = pgTable('tax_filing_case_intake_spouse_invitation', {
  id: uuid('id').primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  spousePersonId: uuid('spouse_person_id').notNull(),
  personBindingHash: text('person_binding_hash').notNull(),
  issuedIntakeRevision: integer('issued_intake_revision').notNull(),
  issuedClientAccessRevision: integer('issued_client_access_revision').notNull(),
  intendedEmail: text('intended_email').notNull(),
  intendedUserId: text('intended_user_id'),
  tokenHash: text('token_hash').notNull(),
  issuedByUserId: text('issued_by_user_id').notNull(),
  issuedAt: instant('issued_at').notNull().default(sql`clock_timestamp()`),
  expiresAt: instant('expires_at').notNull(),
  acceptedByUserId: text('accepted_by_user_id'),
  acceptedAt: instant('accepted_at'),
  revokedByUserId: text('revoked_by_user_id'),
  revokedAt: instant('revoked_at'),
}, t => [
  foreignKey({ name: 'intake_spouse_invite_case_fk', columns: [t.taxFilingCaseId],
    foreignColumns: [taxFilingCaseIntake.taxFilingCaseId] }).onDelete('restrict'),
  foreignKey({ name: 'intake_spouse_invite_intended_fk', columns: [t.intendedUserId],
    foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'intake_spouse_invite_issuer_fk', columns: [t.issuedByUserId],
    foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'intake_spouse_invite_acceptor_fk', columns: [t.acceptedByUserId],
    foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'intake_spouse_invite_revoker_fk', columns: [t.revokedByUserId],
    foreignColumns: [user.id] }).onDelete('restrict'),
  unique('intake_spouse_invite_case_id_uq').on(t.taxFilingCaseId, t.id),
  uniqueIndex('intake_spouse_invite_token_uq').on(t.tokenHash),
  uniqueIndex('intake_spouse_invite_unrevoked_case_uq').on(t.taxFilingCaseId)
    .where(sql`${t.revokedAt} IS NULL`),
  check('intake_spouse_invite_revision_ck', sql`${t.issuedIntakeRevision} > 0 AND ${t.issuedClientAccessRevision} > 0`),
  check('intake_spouse_invite_hash_ck', sql`${t.personBindingHash} ~ '^[0-9a-f]{64}$' AND ${t.tokenHash} ~ '^[0-9a-f]{64}$'`),
  check('intake_spouse_invite_email_ck', sql`${t.intendedEmail} = lower(btrim(${t.intendedEmail}))
    AND octet_length(${t.intendedEmail}) BETWEEN 3 AND 254`),
  check('intake_spouse_invite_actor_ck', sql`${t.intendedUserId} IS DISTINCT FROM ${t.issuedByUserId}
    AND ${t.acceptedByUserId} IS DISTINCT FROM ${t.issuedByUserId}
    AND (${t.intendedUserId} IS NULL OR ${t.acceptedByUserId} IS NULL OR ${t.acceptedByUserId} = ${t.intendedUserId})`),
  check('intake_spouse_invite_accept_ck', sql`(${t.acceptedByUserId} IS NULL) = (${t.acceptedAt} IS NULL)`),
  check('intake_spouse_invite_revoke_ck', sql`(${t.revokedByUserId} IS NULL) = (${t.revokedAt} IS NULL)`),
  check('intake_spouse_invite_time_ck', sql`isfinite(${t.issuedAt}) AND isfinite(${t.expiresAt})
    AND ${t.expiresAt} > ${t.issuedAt}
    AND (${t.acceptedAt} IS NULL OR (${t.acceptedAt} >= ${t.issuedAt} AND ${t.acceptedAt} < ${t.expiresAt}))
    AND (${t.revokedAt} IS NULL OR (isfinite(${t.revokedAt}) AND ${t.revokedAt} >= ${t.issuedAt}
      AND (${t.acceptedAt} IS NULL OR ${t.revokedAt} >= ${t.acceptedAt})))`),
]);

// These receipts are insert-only. Keep the sign-in reference even if the native
// session row is removed, and retain only the spouse's answers for save replay.
export const taxFilingCaseIntakeSpouseInvitationCommand = pgTable('tax_filing_case_intake_spouse_invitation_command', {
  actorUserId: text('actor_user_id').notNull(),
  requestId: uuid('request_id').notNull(),
  actorSessionId: text('actor_session_id').notNull(),
  operation: text('operation', { enum: ['issue', 'accept', 'revoke', 'save'] }).notNull(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  invitationId: uuid('invitation_id').notNull(),
  payloadHash: text('payload_hash').notNull(),
  outcome: jsonb('outcome').$type<SpouseIntakeSaveOutcome>(),
  createdAt: instant('created_at').notNull().default(sql`clock_timestamp()`),
}, t => [
  primaryKey({ name: 'intake_spouse_invite_command_pk', columns: [t.actorUserId, t.requestId] }),
  foreignKey({ name: 'intake_spouse_invite_command_actor_fk', columns: [t.actorUserId],
    foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'intake_spouse_invite_command_invite_fk', columns: [t.taxFilingCaseId, t.invitationId],
    foreignColumns: [taxFilingCaseIntakeSpouseInvitation.taxFilingCaseId, taxFilingCaseIntakeSpouseInvitation.id] }).onDelete('restrict'),
  check('intake_spouse_invite_command_operation_ck', sql`${t.operation} IN ('issue', 'accept', 'revoke', 'save')`),
  check('intake_spouse_invite_command_session_ck', sql`octet_length(${t.actorSessionId}) BETWEEN 1 AND 256
    AND ${t.actorSessionId} ~ '^[!-~]+$'`),
  check('intake_spouse_invite_command_hash_ck', sql`${t.payloadHash} ~ '^[0-9a-f]{64}$'`),
  check('intake_spouse_invite_command_outcome_ck', sql`
    (${t.operation} <> 'save' AND ${t.outcome} IS NULL)
    OR (${t.operation} = 'save' AND ${t.outcome} IS NOT NULL
      AND jsonb_typeof(${t.outcome}) = 'object' AND octet_length(${t.outcome}::text) <= 524288
      AND ${t.outcome} ?& ARRAY['revision', 'updatedAt', 'spouseIncome']
      AND ${t.outcome} - ARRAY['revision', 'updatedAt', 'spouseIncome'] = '{}'::jsonb
      AND jsonb_typeof(${t.outcome}->'revision') = 'number'
      AND (${t.outcome}->>'revision') ~ '^[1-9][0-9]{0,9}$'
      AND jsonb_typeof(${t.outcome}->'updatedAt') = 'string'
      AND jsonb_typeof(${t.outcome}->'spouseIncome') = 'object')
  `),
  check('intake_spouse_invite_command_time_ck', sql`isfinite(${t.createdAt})`),
]);
