import { sql } from 'drizzle-orm';
import { bigint, boolean, check, foreignKey, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { PreparedReturnVersion, ReturnReviewSnapshot } from '../features/tax-filing-cases/reviewed-return-contract';
import { user } from './authentication';
import { taxFilingCase } from './tax-filing-cases';
import { taxFilingCaseGuidedIntakeHandoff } from './tax-filing-case-guided-intake';

const timestampWithZone = (name: string) => timestamp(name, { withTimezone: true });
const instant = (name: string) => timestampWithZone(name).notNull().default(sql`clock_timestamp()`);
const userRef = (name: string) => text(name).references(() => user.id, { onDelete: 'restrict' });
const returnCaseRef = () => uuid('case_id').notNull().references(() => taxFilingCase.id, { onDelete: 'restrict' });
const sourceSubmissionRef = () => uuid('source_submission_id').notNull()
  .references(() => taxFilingCaseGuidedIntakeHandoff.id, { onDelete: 'restrict' });

// Trusted custody metadata, not a browser grant or an approval. Only a separate
// operator or trusted custody service may insert this row; the reviewed-return
// service reads it and confirms the exact case and submission on its transaction.
export const reviewedReturnArtifact = pgTable('tax_filing_case_reviewed_return_artifact', {
  caseId: returnCaseRef(),
  sourceSubmissionId: sourceSubmissionRef(),
  // Trusted preparation custody binds the complete return and its separate
  // authorisation form to one prepared package, not just the same intake.
  preparedPackageId: uuid('prepared_package_id').notNull(),
  artifactId: uuid('artifact_id').notNull(),
  artifactVersionId: uuid('artifact_version_id').primaryKey(),
  kind: text('kind', { enum: ['return-copy', 'form-8879'] }).notNull(),
  sha256: text('sha256').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  contentType: text('content_type', { enum: ['application/pdf'] }).notNull(),
  // Provider-specific private locator; never part of the client/staff DTO.
  storageLocator: jsonb('storage_locator').$type<Readonly<Record<string, unknown>>>().notNull(),
  checkedAt: timestampWithZone('checked_at').notNull(),
  retentionActive: boolean('retention_active').notNull().default(false),
}, t => [
  uniqueIndex('reviewed_return_artifact_identity_uq').on(t.caseId, t.artifactId, t.artifactVersionId),
  uniqueIndex('reviewed_return_artifact_package_kind_uq').on(t.caseId, t.sourceSubmissionId, t.preparedPackageId, t.kind),
  check('reviewed_return_artifact_kind_ck', sql`${t.kind} IN ('return-copy', 'form-8879')
    AND ${t.contentType} = 'application/pdf'`),
  check('reviewed_return_artifact_hash_size_ck', sql`${t.sha256} ~ '^[0-9a-f]{64}$'
    AND ${t.sizeBytes} BETWEEN 1 AND 9007199254740991`),
  check('reviewed_return_artifact_locator_ck', sql`jsonb_typeof(${t.storageLocator}) = 'object'
    AND ${t.storageLocator} <> '{}'::jsonb AND octet_length(${t.storageLocator}::text) <= 16384`),
  check('reviewed_return_artifact_time_ck', sql`isfinite(${t.checkedAt})`),
]);

// An assignment, intake-review grant, or document-preview grant does not grant
// any of these scopes. Operator grant writers use the same conflicting Case lock.
// The service rechecks current actor and membership, expiry and revocation.
export const reviewedReturnGrant = pgTable('tax_filing_case_reviewed_return_grant', {
  id: uuid('id').defaultRandom().primaryKey(),
  caseId: returnCaseRef(),
  userId: userRef('user_id').notNull(),
  scope: text('scope', { enum: ['record', 'review', 'client'] }).notNull(),
  membershipRevision: integer('membership_revision'),
  grantedByUserId: userRef('granted_by_user_id').notNull(),
  grantedAt: instant('granted_at'),
  expiresAt: timestampWithZone('expires_at').notNull(),
  revokedAt: timestampWithZone('revoked_at'),
  revokedByUserId: userRef('revoked_by_user_id'),
}, t => [
  uniqueIndex('reviewed_return_grant_active_uq').on(t.caseId, t.userId, t.scope)
    .where(sql`${t.revokedAt} IS NULL`),
  check('reviewed_return_grant_scope_ck', sql`
    (${t.scope} IN ('record', 'review') AND ${t.membershipRevision} IS NOT NULL AND ${t.membershipRevision} > 0)
    OR (${t.scope} = 'client' AND ${t.membershipRevision} IS NULL)`),
  check('reviewed_return_grant_time_ck', sql`isfinite(${t.grantedAt}) AND isfinite(${t.expiresAt})
    AND ${t.expiresAt} > ${t.grantedAt}`),
  check('reviewed_return_grant_revoke_ck', sql`
    (${t.revokedAt} IS NULL AND ${t.revokedByUserId} IS NULL)
    OR (${t.revokedAt} IS NOT NULL AND ${t.revokedByUserId} IS NOT NULL
      AND isfinite(${t.revokedAt}) AND ${t.revokedAt} >= ${t.grantedAt})`),
]);

// Append-only prepared return versions. Source-submission and artifact identity
// are verified together with the exact current source by the consuming service.
// No earlier return version is edited when preparation produces a revision.
export const reviewedReturnVersion = pgTable('tax_filing_case_reviewed_return_version', {
  id: uuid('id').primaryKey(),
  caseId: returnCaseRef(),
  returnRevision: integer('return_revision').notNull(),
  sourceSubmissionId: sourceSubmissionRef(),
  snapshot: jsonb('snapshot').$type<PreparedReturnVersion>().notNull(),
  recordedAt: instant('recorded_at'),
  recordedByUserId: userRef('recorded_by_user_id').notNull(),
}, t => [
  uniqueIndex('reviewed_return_version_case_id_uq').on(t.caseId, t.id),
  uniqueIndex('reviewed_return_version_revision_uq').on(t.caseId, t.returnRevision),
  check('reviewed_return_version_revision_ck', sql`${t.returnRevision} > 0 AND isfinite(${t.recordedAt})`),
  check('reviewed_return_version_snapshot_ck', sql`jsonb_typeof(${t.snapshot}) = 'object'
    AND octet_length(${t.snapshot}::text) <= 524288
    AND ${t.snapshot} ?& ARRAY['taxFilingCaseId','taxYear','returnVersionId','returnRevision','source','returnCopy','form8879','results','agreedPreparationFeeCents']
    AND (${t.snapshot} - ARRAY['taxFilingCaseId','taxYear','returnVersionId','returnRevision','source','returnCopy','form8879','results','agreedPreparationFeeCents']) = '{}'::jsonb
    AND ${t.snapshot}->'taxFilingCaseId' = to_jsonb(${t.caseId}::text)
    AND ${t.snapshot}->'returnVersionId' = to_jsonb(${t.id}::text)
    AND ${t.snapshot}->'returnRevision' = to_jsonb(${t.returnRevision})
    AND jsonb_typeof(${t.snapshot}->'taxYear') = 'number'
    AND jsonb_typeof(${t.snapshot}->'returnCopy') IN ('null','object')
    AND jsonb_typeof(${t.snapshot}->'form8879') IN ('null','object')
    AND jsonb_typeof(${t.snapshot}->'results') = 'array'
    AND jsonb_typeof(${t.snapshot}->'agreedPreparationFeeCents') IN ('null','number')
    AND jsonb_typeof(${t.snapshot}->'source') = 'object'
    AND (${t.snapshot}->'source') ?& ARRAY['sourceSubmissionId','sourceReviewToken','sourceDocumentVersionIds']
    AND ((${t.snapshot}->'source') - ARRAY['sourceSubmissionId','sourceReviewToken','sourceDocumentVersionIds']) = '{}'::jsonb
    AND ${t.snapshot}->'source'->'sourceSubmissionId' = to_jsonb(${t.sourceSubmissionId}::text)
    AND jsonb_typeof(${t.snapshot}->'source'->'sourceReviewToken') = 'string'
    AND ${t.snapshot}->'source'->>'sourceReviewToken' ~ '^[0-9a-f]{64}$'
    AND jsonb_typeof(${t.snapshot}->'source'->'sourceDocumentVersionIds') = 'array'`),
]);

// Append-only transition AND frozen command receipt. Keep the native session
// reference after that session is deleted. An exact actor/request replay returns
// this saved snapshot; it cannot create a second event or change old approval.
export const reviewedReturnEvent = pgTable('tax_filing_case_reviewed_return_event', {
  id: uuid('id').primaryKey(),
  caseId: returnCaseRef(),
  returnVersionId: uuid('return_version_id').notNull(),
  reviewRevision: integer('review_revision').notNull(),
  action: text('action', { enum: ['record', 'submit-review', 'approve', 'request-changes', 'decline'] }).notNull(),
  phase: text('phase', { enum: ['draft', 'in-review', 'approved', 'changes-requested', 'declined'] }).notNull(),
  actorKind: text('actor_kind', { enum: ['staff', 'client'] }).notNull(),
  actorUserId: userRef('actor_user_id').notNull(),
  actorSessionId: text('actor_session_id').notNull(),
  requestId: uuid('request_id').notNull(),
  payloadHash: text('payload_hash').notNull(),
  reason: text('reason'),
  recordedAt: instant('recorded_at'),
  snapshot: jsonb('snapshot').$type<ReturnReviewSnapshot>().notNull(),
}, t => [
  foreignKey({ name: 'reviewed_return_event_version_fk', columns: [t.caseId, t.returnVersionId],
    foreignColumns: [reviewedReturnVersion.caseId, reviewedReturnVersion.id] }).onDelete('restrict'),
  uniqueIndex('reviewed_return_event_revision_uq').on(t.caseId, t.reviewRevision),
  uniqueIndex('reviewed_return_event_request_uq').on(t.actorUserId, t.requestId),
  check('reviewed_return_event_revision_ck', sql`${t.reviewRevision} > 0 AND isfinite(${t.recordedAt})`),
  check('reviewed_return_event_actor_ck', sql`${t.actorKind} IN ('staff','client')
    AND octet_length(${t.actorSessionId}) BETWEEN 1 AND 256 AND ${t.actorSessionId} ~ '[^[:space:]]'
    AND ${t.payloadHash} ~ '^[0-9a-f]{64}$'`),
  check('reviewed_return_event_action_ck', sql`
    (${t.action} = 'record' AND ${t.phase} = 'draft' AND ${t.actorKind} = 'staff')
    OR (${t.action} = 'submit-review' AND ${t.phase} = 'in-review' AND ${t.actorKind} = 'staff')
    OR (${t.action} = 'approve' AND ${t.phase} = 'approved' AND ${t.actorKind} = 'staff')
    OR (${t.action} = 'request-changes' AND ${t.phase} = 'changes-requested')
    OR (${t.action} = 'decline' AND ${t.phase} = 'declined' AND ${t.actorKind} = 'client')`),
  check('reviewed_return_event_reason_ck', sql`
    (${t.action} = 'request-changes' AND ${t.reason} IS NOT NULL)
    OR (${t.action} = 'decline') OR (${t.action} IN ('record','submit-review','approve') AND ${t.reason} IS NULL)`),
  check('reviewed_return_event_reason_text_ck', sql`${t.reason} IS NULL
    OR (octet_length(${t.reason}) BETWEEN 1 AND 1024 AND ${t.reason} ~ '[^[:space:]]')`),
  check('reviewed_return_event_snapshot_ck', sql`jsonb_typeof(${t.snapshot}) = 'object'
    AND octet_length(${t.snapshot}::text) <= 524288
    AND ${t.snapshot} ?& ARRAY['taxFilingCaseId','taxYear','reviewRevision','phase','version','approval','lastEvent']
    AND (${t.snapshot} - ARRAY['taxFilingCaseId','taxYear','reviewRevision','phase','version','approval','lastEvent']) = '{}'::jsonb
    AND ${t.snapshot}->'taxFilingCaseId' = to_jsonb(${t.caseId}::text)
    AND ${t.snapshot}->'reviewRevision' = to_jsonb(${t.reviewRevision})
    AND ${t.snapshot}->'phase' = to_jsonb(${t.phase})
    AND jsonb_typeof(${t.snapshot}->'taxYear') = 'number'
    AND jsonb_typeof(${t.snapshot}->'version') = 'object'
    AND (${t.snapshot}->'version'->'taxFilingCaseId') IS NOT DISTINCT FROM to_jsonb(${t.caseId}::text)
    AND (${t.snapshot}->'version'->'returnVersionId') IS NOT DISTINCT FROM to_jsonb(${t.returnVersionId}::text)
    AND (${t.snapshot}->'version'->'taxYear') IS NOT DISTINCT FROM (${t.snapshot}->'taxYear')
    AND jsonb_typeof(${t.snapshot}->'lastEvent') = 'object'
    AND (${t.snapshot}->'lastEvent') ?& ARRAY['eventId','requestId','taxFilingCaseId','returnVersionId','reviewRevision','action','phase','actorKind','actorUserId','reason','recordedAt']
    AND ((${t.snapshot}->'lastEvent') - ARRAY['eventId','requestId','taxFilingCaseId','returnVersionId','reviewRevision','action','phase','actorKind','actorUserId','reason','recordedAt']) = '{}'::jsonb
    AND (${t.snapshot}->'lastEvent'->'eventId') IS NOT DISTINCT FROM to_jsonb(${t.id}::text)
    AND (${t.snapshot}->'lastEvent'->'requestId') IS NOT DISTINCT FROM to_jsonb(${t.requestId}::text)
    AND (${t.snapshot}->'lastEvent'->'taxFilingCaseId') IS NOT DISTINCT FROM to_jsonb(${t.caseId}::text)
    AND (${t.snapshot}->'lastEvent'->'returnVersionId') IS NOT DISTINCT FROM to_jsonb(${t.returnVersionId}::text)
    AND (${t.snapshot}->'lastEvent'->'reviewRevision') IS NOT DISTINCT FROM to_jsonb(${t.reviewRevision})
    AND (${t.snapshot}->'lastEvent'->'action') IS NOT DISTINCT FROM to_jsonb(${t.action})
    AND (${t.snapshot}->'lastEvent'->'phase') IS NOT DISTINCT FROM to_jsonb(${t.phase})
    AND (${t.snapshot}->'lastEvent'->'actorKind') IS NOT DISTINCT FROM to_jsonb(${t.actorKind})
    AND (${t.snapshot}->'lastEvent'->'actorUserId') IS NOT DISTINCT FROM to_jsonb(${t.actorUserId})
    AND (${t.snapshot}->'lastEvent'->'reason') IS NOT DISTINCT FROM COALESCE(to_jsonb(${t.reason}), 'null'::jsonb)
    AND CASE WHEN jsonb_typeof(${t.snapshot}->'lastEvent'->'recordedAt') = 'string'
      THEN (${t.snapshot}->'lastEvent'->>'recordedAt')::timestamptz = ${t.recordedAt} ELSE false END
    AND ((${t.phase} = 'approved' AND ${t.snapshot}->'approval' = ${t.snapshot}->'lastEvent')
      OR (${t.phase} <> 'approved' AND ${t.snapshot}->'approval' = 'null'::jsonb))`),
]);
