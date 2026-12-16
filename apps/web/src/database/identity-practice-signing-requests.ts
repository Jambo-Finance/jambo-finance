import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import type { PracticeAuthorizationExpected } from '../features/client-identity/practice-authorization-contracts';
import { identityPracticeSignerGrant } from './identity-practice-authorizations';

/** Capture-only domain event. The Mail queue and worker have no access to it
 * until the migration and the signer-specific delivery join are reviewed. */
export const identityPracticeSigningRequest = pgTable('identity_practice_signing_request', {
  id: uuid('id').defaultRandom().primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  taxpayerSubjectId: uuid('taxpayer_subject_id').notNull(),
  signerGrantId: uuid('signer_grant_id').notNull(),
  recipientUserId: text('recipient_user_id').notNull(),
  membershipRevision: integer('membership_revision').notNull(),
  locale: text('locale', { enum: ['en', 'sw'] }).notNull(),
  recipientEmailHash: text('recipient_email_hash').notNull(),
  bindingKey: text('binding_key').notNull(),
  expected: jsonb('expected').$type<PracticeAuthorizationExpected>().notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, t => [
  unique('identity_practice_signing_request_binding_uq').on(t.bindingKey),
  foreignKey({ name: 'identity_practice_signing_request_grant_fk',
    columns: [t.signerGrantId, t.taxFilingCaseId, t.taxpayerSubjectId, t.recipientUserId],
    foreignColumns: [identityPracticeSignerGrant.id, identityPracticeSignerGrant.taxFilingCaseId,
      identityPracticeSignerGrant.taxpayerSubjectId, identityPracticeSignerGrant.actorUserId],
  }).onDelete('restrict'),
  check('identity_practice_signing_request_binding_ck', sql`${t.bindingKey} ~ '^[0-9a-f]{64}$'
    AND ${t.recipientEmailHash} ~ '^[a-f0-9]{64}$'
    AND ${t.membershipRevision} > 0 AND ${t.locale} IN ('en', 'sw') AND isfinite(${t.recordedAt})`),
  check('identity_practice_signing_request_expected_ck', sql`(jsonb_typeof(${t.expected}) = 'object'
    AND octet_length(${t.expected}::text) <= 524288 AND ${t.expected}->>'taxFilingCaseId' = ${t.taxFilingCaseId}::text
    AND ${t.expected}->>'taxpayerSubjectId' = ${t.taxpayerSubjectId}::text
    AND ${t.expected}->>'signerGrantId' = ${t.signerGrantId}::text AND ${t.expected}->>'jurisdiction' = 'federal') IS TRUE`),
]);
