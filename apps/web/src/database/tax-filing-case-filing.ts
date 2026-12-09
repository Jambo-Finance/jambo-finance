import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCase } from './tax-filing-cases';
import { reviewedReturnVersion } from './tax-filing-case-reviewed-return';

const instant = (name: string) => timestamp(name, { withTimezone: true });
const caseRef = () => uuid('case_id').notNull();
const userRef = (name: string) => text(name).notNull().references(() => user.id, { onDelete: 'restrict' });

// An operator grants each responsibility independently of workspace membership.
export const filingPracticeGrant = pgTable('tax_filing_case_filing_practice_grant', {
  id: uuid('id').defaultRandom().primaryKey(),
  caseId: caseRef(),
  userId: userRef('user_id'),
  membershipRevision: integer('membership_revision').notNull(),
  scope: text('scope', { enum: ['release', 'reconcile'] }).notNull(),
  grantedByUserId: text('granted_by_user_id').notNull(),
  grantedAt: instant('granted_at').notNull().default(sql`clock_timestamp()`),
  expiresAt: instant('expires_at').notNull(),
  revokedAt: instant('revoked_at'),
}, t => [
  foreignKey({ name: 'filing_practice_grant_case_fk', columns: [t.caseId], foreignColumns: [taxFilingCase.id] }).onDelete('restrict'),
  foreignKey({ name: 'filing_practice_grant_issuer_fk', columns: [t.grantedByUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  uniqueIndex('filing_practice_grant_active_uq').on(t.caseId, t.userId, t.scope)
    .where(sql`${t.revokedAt} IS NULL`),
  check('filing_practice_grant_scope_ck', sql`${t.scope} IN ('release', 'reconcile') AND ${t.membershipRevision} > 0`),
  check('filing_practice_grant_time_ck', sql`
    isfinite(${t.grantedAt}) AND isfinite(${t.expiresAt}) AND ${t.expiresAt} > ${t.grantedAt}
    AND (${t.revokedAt} IS NULL OR (isfinite(${t.revokedAt}) AND ${t.revokedAt} >= ${t.grantedAt}))`),
]);

// The operator binds each practice artifact to its own jurisdiction and exact
// reviewed version. The authorization reference identifies a simulation record.
export const filingPracticeArtifact = pgTable('tax_filing_case_filing_practice_artifact', {
  artifactVersionId: uuid('artifact_version_id').primaryKey(),
  caseId: caseRef(),
  jurisdiction: text('jurisdiction').notNull(),
  returnVersionId: uuid('return_version_id').notNull(),
  reviewRevision: integer('review_revision').notNull(),
  sha256: text('sha256').notNull(),
  authorizationReference: uuid('authorization_reference').notNull(),
  checkedAt: instant('checked_at').notNull(),
  expiresAt: instant('expires_at').notNull(),
  revokedAt: instant('revoked_at'),
  registeredByUserId: text('registered_by_user_id').notNull(),
}, t => [
  foreignKey({ name: 'filing_practice_artifact_case_fk', columns: [t.caseId], foreignColumns: [taxFilingCase.id] }).onDelete('restrict'),
  foreignKey({ name: 'filing_practice_artifact_registrar_fk', columns: [t.registeredByUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'filing_practice_artifact_return_fk', columns: [t.caseId, t.returnVersionId],
    foreignColumns: [reviewedReturnVersion.caseId, reviewedReturnVersion.id] }).onDelete('restrict'),
  uniqueIndex('filing_practice_artifact_scope_uq').on(
    t.caseId, t.jurisdiction, t.artifactVersionId, t.returnVersionId, t.reviewRevision, t.sha256, t.authorizationReference),
  check('filing_practice_artifact_binding_ck', sql`
    (${t.jurisdiction} = 'federal' OR ${t.jurisdiction} COLLATE "C" ~ '^[A-Z]{2}$')
    AND ${t.reviewRevision} > 0 AND ${t.sha256} COLLATE "C" ~ '^[0-9a-f]{64}$'`),
  check('filing_practice_artifact_time_ck', sql`
    isfinite(${t.checkedAt}) AND isfinite(${t.expiresAt}) AND ${t.expiresAt} > ${t.checkedAt}
    AND (${t.revokedAt} IS NULL OR (isfinite(${t.revokedAt}) AND ${t.revokedAt} >= ${t.checkedAt}))`),
]);

const observedStatuses = ['ACCEPTED', 'REJECTED_RETRYABLE', 'REJECTED_FINAL'] as const;

// Append each event with its exact artifact binding and original session reference.
export const filingPracticeEvent = pgTable('tax_filing_case_filing_practice_event', {
  id: uuid('id').primaryKey(),
  caseId: caseRef(),
  jurisdiction: text('jurisdiction').notNull(),
  revision: integer('revision').notNull(),
  attemptId: uuid('attempt_id').notNull(),
  attemptNumber: integer('attempt_number').notNull(),
  previousAttemptId: uuid('previous_attempt_id'),
  artifactVersionId: uuid('artifact_version_id').notNull(),
  returnVersionId: uuid('return_version_id').notNull(),
  reviewRevision: integer('review_revision').notNull(),
  artifactSha256: text('artifact_sha256').notNull(),
  authorizationReference: uuid('authorization_reference').notNull(),
  action: text('action', { enum: ['release', 'validation-failed', 'observe', 'evidence-conflict'] }).notNull(),
  status: text('status', { enum: ['SUBMITTED', 'VALIDATION_FAILED', ...observedStatuses] }).notNull(),
  reportedStatus: text('reported_status', { enum: observedStatuses }),
  evidenceReference: uuid('evidence_reference'),
  reason: text('reason'),
  practiceDueAt: instant('practice_due_at'),
  occurredAt: instant('occurred_at').notNull(),
  recordedAt: instant('recorded_at').notNull().default(sql`clock_timestamp()`),
  actorUserId: userRef('actor_user_id'),
  actorSessionId: text('actor_session_id').notNull(),
  requestId: uuid('request_id').notNull(),
  payloadHash: text('payload_hash').notNull(),
}, t => [
  foreignKey({ name: 'filing_practice_event_case_fk', columns: [t.caseId], foreignColumns: [taxFilingCase.id] }).onDelete('restrict'),
  uniqueIndex('filing_practice_event_scope_uq').on(t.caseId, t.jurisdiction, t.id),
  foreignKey({
    name: 'filing_practice_event_artifact_fk',
    columns: [t.caseId, t.jurisdiction, t.artifactVersionId, t.returnVersionId, t.reviewRevision, t.artifactSha256, t.authorizationReference],
    foreignColumns: [filingPracticeArtifact.caseId, filingPracticeArtifact.jurisdiction, filingPracticeArtifact.artifactVersionId,
      filingPracticeArtifact.returnVersionId, filingPracticeArtifact.reviewRevision, filingPracticeArtifact.sha256,
      filingPracticeArtifact.authorizationReference],
  }).onDelete('restrict'),
  foreignKey({ name: 'filing_practice_event_attempt_fk', columns: [t.caseId, t.jurisdiction, t.attemptId],
    foreignColumns: [t.caseId, t.jurisdiction, t.id] }).onDelete('restrict'),
  foreignKey({ name: 'filing_practice_event_previous_attempt_fk', columns: [t.caseId, t.jurisdiction, t.previousAttemptId],
    foreignColumns: [t.caseId, t.jurisdiction, t.id] }).onDelete('restrict'),
  uniqueIndex('filing_practice_event_revision_uq').on(t.caseId, t.revision),
  uniqueIndex('filing_practice_event_request_uq').on(t.actorUserId, t.requestId),
  uniqueIndex('filing_practice_event_evidence_uq').on(t.caseId, t.evidenceReference)
    .where(sql`${t.evidenceReference} IS NOT NULL`),
  uniqueIndex('filing_practice_attempt_number_uq').on(t.caseId, t.jurisdiction, t.attemptNumber)
    .where(sql`${t.id} = ${t.attemptId}`),
  index('filing_practice_event_jurisdiction_ix').on(t.caseId, t.jurisdiction, t.revision),
  index('filing_practice_event_attempt_ix').on(t.caseId, t.attemptId, t.revision),
  check('filing_practice_event_sequence_ck', sql`
    ${t.revision} > 0 AND ${t.attemptNumber} > 0
    AND ((${t.attemptNumber} = 1 AND ${t.previousAttemptId} IS NULL)
      OR (${t.attemptNumber} > 1 AND ${t.previousAttemptId} IS NOT NULL AND ${t.previousAttemptId} <> ${t.attemptId}))`),
  check('filing_practice_event_actor_ck', sql`
    octet_length(${t.actorSessionId}) BETWEEN 1 AND 256 AND ${t.actorSessionId} ~ '[^[:space:]]'
    AND ${t.payloadHash} COLLATE "C" ~ '^[0-9a-f]{64}$'`),
  check('filing_practice_event_action_ck', sql`
    (${t.id} = ${t.attemptId} AND ${t.evidenceReference} IS NULL AND ${t.reportedStatus} IS NULL
      AND ((${t.action} = 'release' AND ${t.status} = 'SUBMITTED')
        OR (${t.action} = 'validation-failed' AND ${t.status} = 'VALIDATION_FAILED')))
    OR (${t.id} <> ${t.attemptId} AND ${t.evidenceReference} IS NOT NULL
      AND ((${t.action} = 'observe' AND ${t.reportedStatus} IS NULL
          AND ${t.status} IN ('ACCEPTED', 'REJECTED_RETRYABLE', 'REJECTED_FINAL'))
        OR (${t.action} = 'evidence-conflict' AND ${t.reportedStatus} IS NOT NULL
          AND ${t.reportedStatus} IN ('ACCEPTED', 'REJECTED_RETRYABLE', 'REJECTED_FINAL')
          AND ${t.status} IN ('SUBMITTED', 'ACCEPTED', 'REJECTED_RETRYABLE', 'REJECTED_FINAL')
          AND ${t.reportedStatus} <> ${t.status})))`),
  check('filing_practice_event_time_ck', sql`
    isfinite(${t.occurredAt}) AND isfinite(${t.recordedAt}) AND ${t.occurredAt} <= ${t.recordedAt}
    AND (${t.practiceDueAt} IS NULL OR (isfinite(${t.practiceDueAt}) AND ${t.practiceDueAt} >= ${t.occurredAt}))`),
  check('filing_practice_event_reason_ck', sql`
    ${t.reason} IS NULL OR (octet_length(${t.reason}) BETWEEN 1 AND 1024 AND ${t.reason} ~ '[^[:space:]]')`),
  check('filing_practice_event_follow_up_ck', sql`
    (${t.action} <> 'validation-failed' OR (${t.reason} IS NOT NULL AND ${t.practiceDueAt} IS NOT NULL))
    AND (${t.action} <> 'observe' OR ${t.status} = 'ACCEPTED'
      OR (${t.reason} IS NOT NULL AND ${t.practiceDueAt} IS NOT NULL))
    AND (${t.action} <> 'evidence-conflict' OR (${t.reason} IS NOT NULL
      AND (${t.reportedStatus} = 'ACCEPTED' OR ${t.practiceDueAt} IS NOT NULL)))`),
]);
