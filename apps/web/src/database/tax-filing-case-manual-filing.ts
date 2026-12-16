import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCase } from './tax-filing-cases';
import { reviewedReturnEvent, reviewedReturnVersion } from './tax-filing-case-reviewed-return';

const instant = (name: string) => timestamp(name, { withTimezone: true });
const filingScope = () => ({
  caseId: uuid('case_id').notNull(),
  officeId: uuid('office_id').notNull(),
  lane: text('lane', { enum: ['rehearsal', 'office'] }).notNull(),
  jurisdiction: text('jurisdiction').notNull(),
});
const filingOutcomes = [
  'NOT_TRANSMITTED', 'TRANSMISSION_UNCONFIRMED', 'SUBMITTED', 'ACCEPTED', 'REJECTED_RETRYABLE', 'REJECTED_FINAL',
] as const;

// Case authority is issued independently of ordinary workspace membership.
export const manualFilingGrant = pgTable('tax_filing_case_manual_filing_grant', {
  id: uuid('id').primaryKey().defaultRandom(),
  ...filingScope(),
  userId: text('user_id').notNull(),
  membershipRevision: integer('membership_revision').notNull(),
  scope: text('scope', { enum: ['check', 'release', 'reconcile'] }).notNull(),
  grantedByUserId: text('granted_by_user_id').notNull(),
  grantedAt: instant('granted_at').notNull().default(sql`clock_timestamp()`),
  expiresAt: instant('expires_at').notNull(),
  revokedAt: instant('revoked_at'),
}, t => [
  foreignKey({ name: 'manual_filing_grant_case_fk', columns: [t.caseId], foreignColumns: [taxFilingCase.id] }).onDelete('restrict'),
  foreignKey({ name: 'manual_filing_grant_user_fk', columns: [t.userId], foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'manual_filing_grant_issuer_fk', columns: [t.grantedByUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  uniqueIndex('manual_filing_grant_binding_uq').on(t.caseId, t.officeId, t.lane, t.jurisdiction, t.userId, t.id),
  uniqueIndex('manual_filing_grant_active_uq').on(t.caseId, t.officeId, t.lane, t.jurisdiction, t.userId, t.scope)
    .where(sql`${t.revokedAt} IS NULL`),
  check('manual_filing_grant_scope_ck', sql`${t.lane} IN ('rehearsal','office')
    AND (${t.jurisdiction} = 'federal' OR ${t.jurisdiction} COLLATE "C" ~ '^[A-Z]{2}$')
    AND ${t.scope} IN ('check','release','reconcile') AND ${t.membershipRevision} > 0`),
  check('manual_filing_grant_time_ck', sql`isfinite(${t.grantedAt}) AND isfinite(${t.expiresAt})
    AND ${t.expiresAt} > ${t.grantedAt}
    AND (${t.revokedAt} IS NULL OR (isfinite(${t.revokedAt}) AND ${t.revokedAt} >= ${t.grantedAt}))`),
]);

// A separate registrar verifies the private source and records its custody reference.
export const manualFilingEvidence = pgTable('tax_filing_case_manual_filing_evidence', {
  id: uuid('id').primaryKey(),
  ...filingScope(),
  returnVersionId: uuid('return_version_id').notNull(),
  reviewRevision: integer('review_revision').notNull(),
  kind: text('kind', { enum: ['release-package', 'transmission', 'acknowledgment'] }).notNull(),
  packageEvidenceId: uuid('package_evidence_id'),
  outcome: text('outcome', { enum: filingOutcomes }),
  artifactVersionId: uuid('artifact_version_id'),
  artifactSha256: text('artifact_sha256'),
  authorizationReference: uuid('authorization_reference'),
  transmissionBindingId: uuid('transmission_binding_id'),
  sourceSha256: text('source_sha256').notNull(),
  custodyId: uuid('custody_id').notNull(),
  occurredAt: instant('occurred_at').notNull(),
  verifiedAt: instant('verified_at').notNull(),
  verifiedByUserId: text('verified_by_user_id').notNull(),
  revokedAt: instant('revoked_at'),
  providerReturnId: text('provider_return_id'),
  providerTransmissionId: text('provider_transmission_id'),
  reasonCode: text('reason_code'),
  followUpUserId: text('follow_up_user_id'),
  dueAt: instant('due_at'),
}, t => [
  uniqueIndex('manual_filing_evidence_binding_uq').on(
    t.caseId, t.officeId, t.lane, t.jurisdiction, t.returnVersionId, t.reviewRevision, t.id),
  uniqueIndex('manual_filing_evidence_result_uq').on(
    t.caseId, t.officeId, t.lane, t.jurisdiction, t.returnVersionId, t.reviewRevision, t.id,
    t.packageEvidenceId, t.transmissionBindingId, t.outcome),
  foreignKey({ name: 'manual_filing_evidence_return_fk', columns: [t.caseId, t.returnVersionId],
    foreignColumns: [reviewedReturnVersion.caseId, reviewedReturnVersion.id] }).onDelete('restrict'),
  foreignKey({ name: 'manual_filing_evidence_review_fk', columns: [t.caseId, t.reviewRevision],
    foreignColumns: [reviewedReturnEvent.caseId, reviewedReturnEvent.reviewRevision] }).onDelete('restrict'),
  foreignKey({ name: 'manual_filing_evidence_package_fk',
    columns: [t.caseId, t.officeId, t.lane, t.jurisdiction, t.returnVersionId, t.reviewRevision, t.packageEvidenceId],
    foreignColumns: [t.caseId, t.officeId, t.lane, t.jurisdiction, t.returnVersionId, t.reviewRevision, t.id],
  }).onDelete('restrict'),
  foreignKey({ name: 'manual_filing_evidence_registrar_fk', columns: [t.verifiedByUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'manual_filing_evidence_follow_up_fk', columns: [t.followUpUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  check('manual_filing_evidence_scope_ck', sql`${t.lane} IN ('rehearsal','office')
    AND (${t.jurisdiction} = 'federal' OR ${t.jurisdiction} COLLATE "C" ~ '^[A-Z]{2}$') AND ${t.reviewRevision} > 0`),
  check('manual_filing_evidence_shape_ck', sql`
    (${t.kind} = 'release-package' AND ${t.packageEvidenceId} IS NULL AND ${t.outcome} IS NULL
      AND ${t.artifactVersionId} IS NOT NULL AND ${t.artifactSha256} IS NOT NULL
      AND ${t.authorizationReference} IS NOT NULL AND ${t.transmissionBindingId} IS NULL)
    OR (${t.packageEvidenceId} IS NOT NULL AND ${t.packageEvidenceId} <> ${t.id}
      AND ${t.artifactVersionId} IS NULL AND ${t.artifactSha256} IS NULL AND ${t.authorizationReference} IS NULL
      AND ${t.transmissionBindingId} IS NOT NULL AND ${t.outcome} IS NOT NULL
      AND ((${t.kind} = 'transmission' AND ${t.outcome} IN ('NOT_TRANSMITTED','TRANSMISSION_UNCONFIRMED','SUBMITTED'))
        OR (${t.kind} = 'acknowledgment' AND ${t.outcome} IN ('ACCEPTED','REJECTED_RETRYABLE','REJECTED_FINAL'))))`),
  check('manual_filing_evidence_hash_ck', sql`${t.sourceSha256} COLLATE "C" ~ '^[0-9a-f]{64}$'
    AND (${t.artifactSha256} IS NULL OR ${t.artifactSha256} COLLATE "C" ~ '^[0-9a-f]{64}$')`),
  check('manual_filing_evidence_time_ck', sql`isfinite(${t.occurredAt}) AND isfinite(${t.verifiedAt})
    AND ${t.occurredAt} <= ${t.verifiedAt}
    AND (${t.revokedAt} IS NULL OR (isfinite(${t.revokedAt}) AND ${t.revokedAt} >= ${t.verifiedAt}))
    AND (${t.dueAt} IS NULL OR (isfinite(${t.dueAt}) AND ${t.dueAt} >= ${t.occurredAt}))`),
  check('manual_filing_evidence_provider_ck', sql`
    (${t.providerReturnId} IS NULL OR (octet_length(${t.providerReturnId}) BETWEEN 1 AND 256
      AND ${t.providerReturnId} ~ '[^[:space:]]' AND ${t.providerReturnId} !~ '[[:cntrl:]]'))
    AND (${t.providerTransmissionId} IS NULL OR (octet_length(${t.providerTransmissionId}) BETWEEN 1 AND 256
      AND ${t.providerTransmissionId} ~ '[^[:space:]]' AND ${t.providerTransmissionId} !~ '[[:cntrl:]]'))`),
  check('manual_filing_evidence_follow_up_ck', sql`
    (${t.reasonCode} IS NULL OR (octet_length(${t.reasonCode}) BETWEEN 1 AND 80
      AND ${t.reasonCode} COLLATE "C" ~ '^[A-Za-z0-9_.:-]+$'))
    AND (${t.outcome} NOT IN ('NOT_TRANSMITTED','REJECTED_RETRYABLE','REJECTED_FINAL')
      OR (${t.reasonCode} IS NOT NULL AND ${t.followUpUserId} IS NOT NULL AND ${t.dueAt} IS NOT NULL))`),
]);

// Keep the exact evidence, person and session for each recorded step.
export const manualFilingEvent = pgTable('tax_filing_case_manual_filing_event', {
  id: uuid('id').primaryKey(),
  ...filingScope(),
  revision: integer('revision').notNull(),
  packageEvidenceId: uuid('package_evidence_id').notNull(),
  evidenceId: uuid('evidence_id').notNull(),
  returnVersionId: uuid('return_version_id').notNull(),
  reviewRevision: integer('review_revision').notNull(),
  grantId: uuid('grant_id').notNull(),
  action: text('action', { enum: ['confirm-check', 'record-transmission', 'record-acknowledgment'] }).notNull(),
  outcome: text('outcome', { enum: filingOutcomes }),
  attemptId: uuid('attempt_id'),
  attemptNumber: integer('attempt_number'),
  previousAttemptId: uuid('previous_attempt_id'),
  transmissionBindingId: uuid('transmission_binding_id'),
  actorUserId: text('actor_user_id').notNull(),
  actorSessionId: text('actor_session_id').notNull(),
  requestId: uuid('request_id').notNull(),
  payloadHash: text('payload_hash').notNull(),
  recordedAt: instant('recorded_at').notNull().default(sql`clock_timestamp()`),
}, t => [
  uniqueIndex('manual_filing_event_identity_uq').on(t.caseId, t.officeId, t.lane, t.jurisdiction, t.id),
  uniqueIndex('manual_filing_event_attempt_binding_uq').on(
    t.caseId, t.officeId, t.lane, t.jurisdiction, t.id, t.attemptNumber, t.packageEvidenceId, t.transmissionBindingId),
  foreignKey({ name: 'manual_filing_event_grant_fk',
    columns: [t.caseId, t.officeId, t.lane, t.jurisdiction, t.actorUserId, t.grantId],
    foreignColumns: [manualFilingGrant.caseId, manualFilingGrant.officeId, manualFilingGrant.lane,
      manualFilingGrant.jurisdiction, manualFilingGrant.userId, manualFilingGrant.id],
  }).onDelete('restrict'),
  foreignKey({ name: 'manual_filing_event_package_fk',
    columns: [t.caseId, t.officeId, t.lane, t.jurisdiction, t.returnVersionId, t.reviewRevision, t.packageEvidenceId],
    foreignColumns: [manualFilingEvidence.caseId, manualFilingEvidence.officeId, manualFilingEvidence.lane,
      manualFilingEvidence.jurisdiction, manualFilingEvidence.returnVersionId, manualFilingEvidence.reviewRevision, manualFilingEvidence.id],
  }).onDelete('restrict'),
  // This result FK applies only when outcome and transmission binding are present.
  // A check records its package as evidence through the package FK above.
  foreignKey({ name: 'manual_filing_event_evidence_fk',
    columns: [t.caseId, t.officeId, t.lane, t.jurisdiction, t.returnVersionId, t.reviewRevision, t.evidenceId,
      t.packageEvidenceId, t.transmissionBindingId, t.outcome],
    foreignColumns: [manualFilingEvidence.caseId, manualFilingEvidence.officeId, manualFilingEvidence.lane,
      manualFilingEvidence.jurisdiction, manualFilingEvidence.returnVersionId, manualFilingEvidence.reviewRevision, manualFilingEvidence.id,
      manualFilingEvidence.packageEvidenceId, manualFilingEvidence.transmissionBindingId, manualFilingEvidence.outcome],
  }).onDelete('restrict'),
  foreignKey({ name: 'manual_filing_event_attempt_fk',
    columns: [t.caseId, t.officeId, t.lane, t.jurisdiction, t.attemptId, t.attemptNumber, t.packageEvidenceId, t.transmissionBindingId],
    foreignColumns: [t.caseId, t.officeId, t.lane, t.jurisdiction, t.id, t.attemptNumber, t.packageEvidenceId, t.transmissionBindingId],
  }).onDelete('restrict'),
  foreignKey({ name: 'manual_filing_event_previous_fk',
    columns: [t.caseId, t.officeId, t.lane, t.jurisdiction, t.previousAttemptId],
    foreignColumns: [t.caseId, t.officeId, t.lane, t.jurisdiction, t.id],
  }).onDelete('restrict'),
  uniqueIndex('manual_filing_event_revision_uq').on(t.caseId, t.officeId, t.lane, t.revision),
  uniqueIndex('manual_filing_event_request_uq').on(t.actorUserId, t.requestId),
  uniqueIndex('manual_filing_event_evidence_uq').on(t.evidenceId).where(sql`${t.action} <> 'confirm-check'`),
  uniqueIndex('manual_filing_event_check_uq').on(t.packageEvidenceId, t.actorUserId).where(sql`${t.action} = 'confirm-check'`),
  uniqueIndex('manual_filing_event_attempt_uq').on(t.caseId, t.officeId, t.lane, t.jurisdiction, t.attemptNumber)
    .where(sql`${t.id} = ${t.attemptId}`),
  uniqueIndex('manual_filing_event_transmission_uq').on(t.officeId, t.lane, t.jurisdiction, t.transmissionBindingId)
    .where(sql`${t.id} = ${t.attemptId}`),
  index('manual_filing_event_history_ix').on(t.caseId, t.officeId, t.lane, t.jurisdiction, t.revision),
  index('manual_filing_event_attempt_ix').on(t.attemptId, t.revision),
  check('manual_filing_event_scope_ck', sql`${t.lane} IN ('rehearsal','office')
    AND (${t.jurisdiction} = 'federal' OR ${t.jurisdiction} COLLATE "C" ~ '^[A-Z]{2}$')
    AND ${t.revision} > 0 AND ${t.reviewRevision} > 0 AND isfinite(${t.recordedAt})`),
  check('manual_filing_event_actor_ck', sql`octet_length(${t.actorSessionId}) BETWEEN 1 AND 256
    AND ${t.actorSessionId} ~ '[^[:space:]]' AND ${t.actorSessionId} !~ '[[:cntrl:]]'
    AND ${t.payloadHash} COLLATE "C" ~ '^[0-9a-f]{64}$'`),
  check('manual_filing_event_shape_ck', sql`
    (${t.action} = 'confirm-check' AND ${t.evidenceId} = ${t.packageEvidenceId} AND ${t.outcome} IS NULL
      AND ${t.attemptId} IS NULL AND ${t.attemptNumber} IS NULL
      AND ${t.previousAttemptId} IS NULL AND ${t.transmissionBindingId} IS NULL)
    OR (${t.action} IN ('record-transmission','record-acknowledgment') AND ${t.evidenceId} <> ${t.packageEvidenceId}
      AND ${t.outcome} IS NOT NULL AND ${t.transmissionBindingId} IS NOT NULL
      AND ${t.attemptId} IS NOT NULL AND ${t.attemptNumber} IS NOT NULL
      AND ((${t.attemptNumber} = 1 AND ${t.previousAttemptId} IS NULL)
        OR (${t.attemptNumber} > 1 AND ${t.previousAttemptId} IS NOT NULL AND ${t.previousAttemptId} <> ${t.attemptId}
          AND ${t.previousAttemptId} <> ${t.id}))
      AND ((${t.action} = 'record-transmission' AND ${t.outcome} IN ('NOT_TRANSMITTED','TRANSMISSION_UNCONFIRMED','SUBMITTED'))
        OR (${t.action} = 'record-acknowledgment' AND ${t.id} <> ${t.attemptId}
          AND ${t.outcome} IN ('ACCEPTED','REJECTED_RETRYABLE','REJECTED_FINAL'))))`),
]);
