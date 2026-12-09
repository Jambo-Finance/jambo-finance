import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import type { PracticeAuthorizationExpected } from '../features/client-identity/practice-authorization-contracts';
import { user } from './authentication';
import { identityReviewSubject } from './identity-review';
import { taxFilingCase } from './tax-filing-cases';

const userRef = (name: string) => text(name).references(() => user.id, { onDelete: 'restrict' });
const instant = (name: string) => timestamp(name, { withTimezone: true }).notNull().default(sql`clock_timestamp()`);

// Private proposal only. A trusted issuer or fixture inserts these grants.
// Revocation may update only revoked_at and revision. No grant follows from
// case creation, family relationship, upload access or Staff membership.
export const identityPracticeSignerGrant = pgTable('identity_practice_signer_grant', {
  id: uuid('id').defaultRandom().primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull()
    .references(() => taxFilingCase.id, { onDelete: 'restrict' }),
  taxpayerSubjectId: uuid('taxpayer_subject_id').notNull(),
  actorUserId: userRef('actor_user_id').notNull(),
  returnVersionId: uuid('return_version_id').notNull(),
  // Journey's exact unsigned Form 8879 artifactVersionId.
  authorizationDocumentVersionId: uuid('authorization_document_version_id').notNull(),
  identityInputRevision: integer('identity_input_revision').notNull(),
  revision: integer('revision').notNull().default(1),
  jurisdiction: text('jurisdiction', { enum: ['federal'] }).notNull().default('federal'),
  grantedAt: instant('granted_at'),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, t => [
  unique('identity_practice_signer_grant_scope_uq').on(t.id, t.taxFilingCaseId, t.taxpayerSubjectId, t.actorUserId),
  foreignKey({ name: 'identity_practice_signer_grant_subject_fk',
    columns: [t.taxpayerSubjectId, t.taxFilingCaseId],
    foreignColumns: [identityReviewSubject.id, identityReviewSubject.taxFilingCaseId],
  }).onDelete('restrict'),
  check('identity_practice_signer_grant_revision_ck', sql`${t.identityInputRevision} >= 0 AND ${t.revision} >= 1`),
  check('identity_practice_signer_grant_jurisdiction_ck', sql`${t.jurisdiction} = 'federal'`),
  check('identity_practice_signer_grant_time_ck', sql`isfinite(${t.grantedAt})
    AND (${t.revokedAt} IS NULL OR (isfinite(${t.revokedAt}) AND ${t.revokedAt} >= ${t.grantedAt}))`),
  index('identity_practice_signer_grant_active_ix').on(t.taxFilingCaseId, t.taxpayerSubjectId, t.actorUserId)
    .where(sql`${t.revokedAt} IS NULL`),
]);

// Append-only practice receipt. The service validates the complete expected
// record against Journey's current return and the locked signer grant. JSON
// source/version references remain immutable after the reviewed return changes.
export const identityPracticeAuthorization = pgTable('identity_practice_authorization', {
  id: uuid('id').defaultRandom().primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull()
    .references(() => taxFilingCase.id, { onDelete: 'restrict' }),
  taxYear: integer('tax_year').notNull(),
  taxpayerSubjectId: uuid('taxpayer_subject_id').notNull(),
  signerGrantId: uuid('signer_grant_id').notNull(),
  actorUserId: userRef('actor_user_id').notNull(),
  // Retained correlation only. Native session deletion must remain possible.
  actorSessionId: text('actor_session_id').notNull(),
  firstRequestId: uuid('first_request_id').notNull(),
  bindingHash: text('binding_hash').notNull(),
  expected: jsonb('expected').$type<PracticeAuthorizationExpected>().notNull(),
  kind: text('kind', { enum: ['practice-only'] }).notNull().default('practice-only'),
  identityProofing: text('identity_proofing', { enum: ['not-performed'] }).notNull().default('not-performed'),
  signature: text('signature', { enum: ['not-created'] }).notNull().default('not-created'),
  confirmedAt: instant('confirmed_at'),
}, t => [
  unique('identity_practice_authorization_binding_uq').on(t.taxFilingCaseId, t.taxpayerSubjectId, t.bindingHash),
  unique('identity_practice_authorization_actor_uq').on(t.id, t.actorUserId),
  unique('identity_practice_authorization_first_request_uq').on(t.actorUserId, t.firstRequestId),
  foreignKey({ name: 'identity_practice_authorization_subject_fk',
    columns: [t.taxpayerSubjectId, t.taxFilingCaseId],
    foreignColumns: [identityReviewSubject.id, identityReviewSubject.taxFilingCaseId],
  }).onDelete('restrict'),
  foreignKey({ name: 'identity_practice_authorization_grant_fk',
    columns: [t.signerGrantId, t.taxFilingCaseId, t.taxpayerSubjectId, t.actorUserId],
    foreignColumns: [identityPracticeSignerGrant.id, identityPracticeSignerGrant.taxFilingCaseId,
      identityPracticeSignerGrant.taxpayerSubjectId, identityPracticeSignerGrant.actorUserId],
  }).onDelete('restrict'),
  check('identity_practice_authorization_year_ck', sql`${t.taxYear} BETWEEN 1900 AND 9999`),
  check('identity_practice_authorization_hash_ck', sql`${t.bindingHash} ~ '^[0-9a-f]{64}$'`),
  check('identity_practice_authorization_session_ck', sql`octet_length(${t.actorSessionId}) BETWEEN 1 AND 512
    AND ${t.actorSessionId} ~ '^[!-~]+$'`),
  check('identity_practice_authorization_kind_ck', sql`${t.kind} = 'practice-only'
    AND ${t.identityProofing} = 'not-performed' AND ${t.signature} = 'not-created'`),
  check('identity_practice_authorization_expected_ck', sql`jsonb_typeof(${t.expected}) = 'object'
    AND octet_length(${t.expected}::text) <= 524288
    AND ${t.expected} ?& ARRAY['taxFilingCaseId', 'taxYear', 'returnVersionId', 'returnRevision',
      'reviewRevision', 'approvalEventId', 'source', 'returnCopy', 'form8879', 'taxpayerSubjectId',
      'signerGrantId', 'signerGrantRevision', 'identityInputRevision', 'identitySubjectRevision', 'jurisdiction']
    AND (${t.expected}->>'taxFilingCaseId' = ${t.taxFilingCaseId}::text
      AND ${t.expected}->>'taxYear' = ${t.taxYear}::text
      AND ${t.expected}->>'taxpayerSubjectId' = ${t.taxpayerSubjectId}::text
      AND ${t.expected}->>'signerGrantId' = ${t.signerGrantId}::text
      AND ${t.expected}->>'jurisdiction' = 'federal'
      AND jsonb_typeof(${t.expected}->'source') = 'object'
      AND jsonb_typeof(${t.expected}->'returnCopy') = 'object'
      AND jsonb_typeof(${t.expected}->'form8879') = 'object') IS TRUE`),
  check('identity_practice_authorization_time_ck', sql`isfinite(${t.confirmedAt})`),
  index('identity_practice_authorization_subject_ix').on(t.taxFilingCaseId, t.taxpayerSubjectId, t.confirmedAt, t.id),
]);

// Every accepted request ID gets its own append-only alias, including a new
// request for an already saved binding. The service compares the exact payload
// after current access checks and commits the alias with the receipt.
export const identityPracticeAuthorizationCommand = pgTable('identity_practice_authorization_command', {
  actorUserId: userRef('actor_user_id').notNull(),
  requestId: uuid('request_id').notNull(),
  payloadHash: text('payload_hash').notNull(),
  authorizationId: uuid('authorization_id').notNull(),
  createdAt: instant('created_at'),
}, t => [
  primaryKey({ name: 'identity_practice_authorization_command_pk', columns: [t.actorUserId, t.requestId] }),
  foreignKey({ name: 'identity_practice_authorization_command_receipt_fk',
    columns: [t.authorizationId, t.actorUserId],
    foreignColumns: [identityPracticeAuthorization.id, identityPracticeAuthorization.actorUserId],
  }).onDelete('restrict'),
  check('identity_practice_authorization_command_hash_ck', sql`${t.payloadHash} ~ '^[0-9a-f]{64}$'`),
  check('identity_practice_authorization_command_time_ck', sql`isfinite(${t.createdAt})`),
]);
