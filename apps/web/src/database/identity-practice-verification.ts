import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { identityPracticeSignerGrant } from './identity-practice-authorizations';

// Append-only fictional results. No answers, document contents, credentials,
// identity fields or provider payloads. A session may be deleted on sign-out.
export const identityPracticeVerificationEvent = pgTable('identity_practice_verification_event', {
  id: uuid('id').defaultRandom().primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  taxpayerSubjectId: uuid('taxpayer_subject_id').notNull(),
  signerGrantId: uuid('signer_grant_id').notNull(),
  actorUserId: text('actor_user_id').notNull(),
  sessionHash: text('session_hash').notNull(),
  bindingHash: text('binding_hash').notNull(),
  identityInputRevision: integer('identity_input_revision').notNull(),
  signerGrantRevision: integer('signer_grant_revision').notNull(),
  approvalEventId: uuid('approval_event_id').notNull(),
  returnVersionId: uuid('return_version_id').notNull(),
  reviewRevision: integer('review_revision').notNull(),
  returnCopyVersionId: uuid('return_copy_version_id').notNull(),
  returnCopySha256: text('return_copy_sha256').notNull(),
  formVersionId: uuid('form_version_id').notNull(),
  formSha256: text('form_sha256').notNull(),
  method: text('method', { enum: ['fictional-v1'] }).notNull(),
  kind: text('kind', { enum: ['review-started', 'return-delivered', 'form-delivered', 'reviewed',
    'attempt-started', 'failed', 'passed'] }).notNull(),
  attemptId: uuid('attempt_id'),
  failureNumber: integer('failure_number'),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
}, t => [
  foreignKey({ name: 'identity_practice_verification_grant_fk',
    columns: [t.signerGrantId, t.taxFilingCaseId, t.taxpayerSubjectId, t.actorUserId],
    foreignColumns: [identityPracticeSignerGrant.id, identityPracticeSignerGrant.taxFilingCaseId,
      identityPracticeSignerGrant.taxpayerSubjectId, identityPracticeSignerGrant.actorUserId],
  }).onDelete('restrict'),
  check('identity_practice_verification_scope_ck', sql`${t.method} = 'fictional-v1'
    AND ${t.identityInputRevision} >= 0 AND ${t.signerGrantRevision} > 0 AND ${t.reviewRevision} > 0
    AND ${t.sessionHash} ~ '^[a-f0-9]{64}$' AND ${t.bindingHash} ~ '^[a-f0-9]{64}$'
    AND ${t.returnCopySha256} ~ '^[a-f0-9]{64}$' AND ${t.formSha256} ~ '^[a-f0-9]{64}$'
    AND ${t.returnCopyVersionId} <> ${t.formVersionId} AND isfinite(${t.recordedAt})`),
  check('identity_practice_verification_kind_ck', sql`(
    (${t.kind} IN ('review-started','return-delivered','form-delivered','reviewed') AND ${t.attemptId} IS NULL)
    OR (${t.kind} IN ('attempt-started','passed','failed') AND ${t.attemptId} IS NOT NULL))
    AND (${t.kind} = 'attempt-started') = (${t.expiresAt} IS NOT NULL)
    AND (${t.expiresAt} IS NULL OR (isfinite(${t.expiresAt}) AND ${t.expiresAt} > ${t.recordedAt}
      AND ${t.expiresAt} <= ${t.recordedAt} + interval '10 minutes'))
    AND (${t.kind} = 'failed') = (${t.failureNumber} IS NOT NULL)
    AND (${t.failureNumber} IS NULL OR ${t.failureNumber} BETWEEN 1 AND 3)`),
  index('identity_practice_verification_binding_ix').on(t.bindingHash, t.recordedAt),
  uniqueIndex('identity_practice_verification_review_uq').on(t.bindingHash, t.kind).where(sql`${t.attemptId} IS NULL`),
  uniqueIndex('identity_practice_verification_start_uq').on(t.attemptId).where(sql`${t.kind} = 'attempt-started'`),
  uniqueIndex('identity_practice_verification_result_uq').on(t.attemptId).where(sql`${t.kind} IN ('passed','failed')`),
  // A replacement, another login or a refreshed invitation cannot reset a hold.
  uniqueIndex('identity_practice_verification_failure_uq').on(t.taxFilingCaseId, t.taxpayerSubjectId, t.failureNumber)
    .where(sql`${t.failureNumber} IS NOT NULL`),
]);
