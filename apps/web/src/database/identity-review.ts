import { sql } from 'drizzle-orm';
import {
  pgTable, text, uuid, integer, bigint, boolean, date, timestamp,
  primaryKey, unique, uniqueIndex, index, check, foreignKey,
} from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCase } from './tax-filing-cases';

const userRef = (name: string) => text(name).references(() => user.id, { onDelete: 'restrict' });
const instant = (name: string) => timestamp(name, { withTimezone: true })
  .notNull().default(sql`clock_timestamp()`);
const purpose = () => text('purpose', { enum: ['document_collection'] })
  .notNull().default('document_collection');

// This module is not registered or activated by its presence. Real name/DOB and
// ID collection require the separately active custody, retention and file-safety
// contract, including before quarantine/pending collection. No signing authority.
// Services lock users at final strength -> native session/policy -> current
// Admin/reviewer grant -> case -> subject/input/evidence/submission/claim. All
// subject, association and review writers serialize through the case row.
export const identityReviewSubject = pgTable('identity_review_subject', {
  id: uuid('id').defaultRandom().primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull()
    .references(() => taxFilingCase.id, { onDelete: 'restrict' }),
  purpose: purpose(),
  // Set only by explicit self-binding. Case creation/access alone is not a
  // statement that this account is the represented taxpayer; spouse binding is
  // outside this slice. Retain an association before accepting the binding.
  taxpayerUserId: userRef('taxpayer_user_id'),
  currentInputRevision: integer('current_input_revision').notNull().default(0),
  revision: integer('revision').notNull().default(1),
  createdByUserId: userRef('created_by_user_id').notNull(),
  createdAt: instant('created_at'),
  updatedAt: instant('updated_at'),
}, t => [
  unique('identity_review_subject_case_uq').on(t.id, t.taxFilingCaseId),
  unique('identity_review_subject_scope_uq').on(t.id, t.taxFilingCaseId, t.purpose),
  uniqueIndex('identity_review_subject_account_uq').on(t.taxFilingCaseId, t.taxpayerUserId, t.purpose)
    .where(sql`${t.taxpayerUserId} IS NOT NULL`),
  check('identity_review_subject_purpose_ck', sql`${t.purpose} = 'document_collection'`),
  check('identity_review_subject_revision_ck', sql`${t.currentInputRevision} >= 0 AND ${t.revision} > 0`),
  check('identity_review_subject_time_ck', sql`isfinite(${t.createdAt}) AND isfinite(${t.updatedAt})
    AND ${t.updatedAt} >= ${t.createdAt}`),
  index('identity_review_subject_case_ix').on(t.taxFilingCaseId, t.id),
]);

// Insert-only conflict history. Revoking client access never removes an own-case
// conflict, including one on another taxpayer's submission in the same case.
// Read current/retained native case creator/client rows as well; this is not a
// replacement for those access checks or proof of an unlinked person's identity.
export const identityReviewCaseAssociation = pgTable('identity_review_case_association', {
  taxFilingCaseId: uuid('tax_filing_case_id').notNull()
    .references(() => taxFilingCase.id, { onDelete: 'restrict' }),
  userId: userRef('user_id').notNull(),
  kind: text('kind', { enum: ['creator', 'client', 'taxpayer'] }).notNull(),
  recordedByUserId: userRef('recorded_by_user_id').notNull(),
  createdAt: instant('created_at'),
}, t => [
  primaryKey({ name: 'identity_review_case_association_pk', columns: [t.taxFilingCaseId, t.userId, t.kind] }),
  check('identity_review_case_association_kind_ck', sql`${t.kind} IN ('creator', 'client', 'taxpayer')`),
  check('identity_review_case_association_time_ck', sql`isfinite(${t.createdAt})`),
  index('identity_review_case_association_user_ix').on(t.userId, t.taxFilingCaseId),
]);

// Append-only taxpayer input snapshots, independent of Auth user.name. A legal
// name/DOB correction inserts a new revision and updates the subject pointer in
// the same case-locked transaction. Never rewrite a reviewed historical snapshot.
export const identityReviewInput = pgTable('identity_review_input', {
  taxpayerSubjectId: uuid('taxpayer_subject_id').notNull(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  purpose: purpose(),
  inputRevision: integer('input_revision').notNull(),
  legalName: text('legal_name').notNull(),
  dateOfBirth: date('date_of_birth', { mode: 'string' }).notNull(),
  createdByUserId: userRef('created_by_user_id').notNull(),
  createdAt: instant('created_at'),
}, t => [
  primaryKey({ name: 'identity_review_input_pk', columns: [t.taxpayerSubjectId, t.inputRevision] }),
  unique('identity_review_input_scope_uq').on(t.taxFilingCaseId, t.taxpayerSubjectId, t.purpose, t.inputRevision),
  foreignKey({ name: 'identity_review_input_subject_fk',
    columns: [t.taxpayerSubjectId, t.taxFilingCaseId, t.purpose],
    foreignColumns: [identityReviewSubject.id, identityReviewSubject.taxFilingCaseId, identityReviewSubject.purpose],
  }).onDelete('restrict'),
  check('identity_review_input_purpose_ck', sql`${t.purpose} = 'document_collection'`),
  check('identity_review_input_revision_ck', sql`${t.inputRevision} > 0`),
  check('identity_review_input_name_ck', sql`${t.legalName} ~ '[^[:space:]]'
    AND ${t.legalName} !~ '[[:cntrl:]]' AND octet_length(${t.legalName}) <= 1024`),
  // Calendar validity belongs to PostgreSQL date; age/future-date validation is
  // performed against the service's post-lock clock, not a changing CHECK clock.
  check('identity_review_input_birth_date_ck', sql`isfinite(${t.dateOfBirth})
    AND ${t.dateOfBirth} BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'`),
  check('identity_review_input_time_ck', sql`isfinite(${t.createdAt})`),
]);

// One opaque custody-service artifact version per submission. No object key,
// bucket, public/signed URL, document number or file bytes are stored here.
// Artifact identity/scope/policy stay immutable; only trusted custody/safety
// writers may update the gate states/revision. All three states are rechecked
// before evidence reads, submission, review and use of an approval.
export const identityReviewEvidenceVersion = pgTable('identity_review_evidence_version', {
  id: uuid('id').defaultRandom().primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  taxpayerSubjectId: uuid('taxpayer_subject_id').notNull(),
  purpose: purpose(),
  inputRevision: integer('input_revision').notNull(),
  artifactId: uuid('artifact_id').notNull(),
  artifactVersion: text('artifact_version').notNull(),
  sha256: text('sha256').notNull(),
  contentType: text('content_type').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  policyVersion: text('policy_version').notNull(),
  custodyState: text('custody_state', { enum: ['pending', 'active', 'unavailable'] }).notNull().default('pending'),
  retentionState: text('retention_state', { enum: ['pending', 'active', 'expired'] }).notNull().default('pending'),
  safetyState: text('safety_state', { enum: ['pending', 'safe', 'rejected', 'unavailable'] }).notNull().default('pending'),
  revision: integer('revision').notNull().default(1),
  createdByUserId: userRef('created_by_user_id').notNull(),
  createdAt: instant('created_at'),
  updatedAt: instant('updated_at'),
}, t => [
  unique('identity_review_evidence_scope_uq').on(t.id, t.taxFilingCaseId, t.taxpayerSubjectId, t.purpose, t.inputRevision, t.policyVersion),
  uniqueIndex('identity_review_evidence_artifact_uq').on(t.taxpayerSubjectId, t.inputRevision, t.artifactId, t.artifactVersion),
  foreignKey({ name: 'identity_review_evidence_input_fk',
    columns: [t.taxFilingCaseId, t.taxpayerSubjectId, t.purpose, t.inputRevision],
    foreignColumns: [identityReviewInput.taxFilingCaseId, identityReviewInput.taxpayerSubjectId, identityReviewInput.purpose, identityReviewInput.inputRevision],
  }).onDelete('restrict'),
  check('identity_review_evidence_purpose_ck', sql`${t.purpose} = 'document_collection'`),
  check('identity_review_evidence_revision_ck', sql`${t.inputRevision} > 0 AND ${t.revision} > 0`),
  check('identity_review_evidence_version_ck', sql`${t.artifactVersion} ~ '[^[:space:]]'
    AND ${t.artifactVersion} !~ '[[:cntrl:]]' AND octet_length(${t.artifactVersion}) <= 1024
    AND ${t.policyVersion} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'`),
  // A trusted custody port supplies these values. The active evidence policy
  // selects accepted formats/limits; this CHECK does not select file types.
  check('identity_review_evidence_file_ck', sql`${t.sha256} ~ '^[0-9a-f]{64}$'
    AND ${t.contentType} ~ '^[a-z0-9][a-z0-9.+-]{0,126}/[a-z0-9][a-z0-9.+-]{0,126}$'
    AND ${t.sizeBytes} BETWEEN 1 AND 9007199254740991`),
  check('identity_review_evidence_states_ck', sql`${t.custodyState} IN ('pending', 'active', 'unavailable')
    AND ${t.retentionState} IN ('pending', 'active', 'expired')
    AND ${t.safetyState} IN ('pending', 'safe', 'rejected', 'unavailable')`),
  check('identity_review_evidence_time_ck', sql`isfinite(${t.createdAt}) AND isfinite(${t.updatedAt})
    AND ${t.updatedAt} >= ${t.createdAt}`),
]);

// Append-only submission snapshots. Submission revision increases per subject,
// including replacement evidence for unchanged inputs. Status is derived from
// the current input, latest submission and its decision, never a global flag.
export const identityReviewSubmission = pgTable('identity_review_submission', {
  id: uuid('id').defaultRandom().primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  taxpayerSubjectId: uuid('taxpayer_subject_id').notNull(),
  purpose: purpose(),
  inputRevision: integer('input_revision').notNull(),
  submissionRevision: integer('submission_revision').notNull(),
  evidenceVersionId: uuid('evidence_version_id').notNull(),
  policyVersion: text('policy_version').notNull(),
  submittedByUserId: userRef('submitted_by_user_id').notNull(),
  submittedAt: instant('submitted_at'),
}, t => [
  unique('identity_review_submission_revision_uq').on(t.taxpayerSubjectId, t.submissionRevision),
  unique('identity_review_submission_claim_uq').on(t.id, t.submissionRevision, t.inputRevision),
  unique('identity_review_submission_scope_uq').on(t.id, t.taxFilingCaseId, t.taxpayerSubjectId, t.purpose, t.inputRevision, t.submissionRevision),
  foreignKey({ name: 'identity_review_submission_evidence_fk',
    columns: [t.evidenceVersionId, t.taxFilingCaseId, t.taxpayerSubjectId, t.purpose, t.inputRevision, t.policyVersion],
    foreignColumns: [identityReviewEvidenceVersion.id, identityReviewEvidenceVersion.taxFilingCaseId,
      identityReviewEvidenceVersion.taxpayerSubjectId, identityReviewEvidenceVersion.purpose,
      identityReviewEvidenceVersion.inputRevision, identityReviewEvidenceVersion.policyVersion],
  }).onDelete('restrict'),
  check('identity_review_submission_purpose_ck', sql`${t.purpose} = 'document_collection'`),
  check('identity_review_submission_revision_ck', sql`${t.inputRevision} > 0 AND ${t.submissionRevision} > 0`),
  check('identity_review_submission_policy_ck', sql`${t.policyVersion} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'`),
  check('identity_review_submission_time_ck', sql`isfinite(${t.submittedAt})`),
  index('identity_review_submission_queue_ix').on(t.submittedAt, t.id),
]);

// Explicit capability, not a role or automatic founder grant. Current active
// Workspace Admin and this exact membership generation must ALSO be checked.
// Grant identity/user/membership are retained; revocation only changes lifecycle
// fields and revision. Regranting inserts a new row after revocation.
export const identityReviewReviewerGrant = pgTable('identity_review_reviewer_grant', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: userRef('user_id').notNull(),
  membershipRevision: integer('membership_revision').notNull(),
  revision: integer('revision').notNull().default(1),
  grantedByUserId: userRef('granted_by_user_id').notNull(),
  grantedAt: instant('granted_at'),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedByUserId: userRef('revoked_by_user_id'),
  revocationReason: text('revocation_reason'),
}, t => [
  unique('identity_review_reviewer_grant_user_uq').on(t.id, t.userId),
  unique('identity_review_reviewer_grant_member_uq').on(t.id, t.userId, t.membershipRevision),
  uniqueIndex('identity_review_reviewer_grant_active_uq').on(t.userId).where(sql`${t.revokedAt} IS NULL`),
  check('identity_review_reviewer_grant_revision_ck', sql`${t.membershipRevision} > 0 AND ${t.revision} > 0`),
  check('identity_review_reviewer_grant_revocation_ck', sql`(${t.revokedAt} IS NULL
    AND ${t.revokedByUserId} IS NULL AND ${t.revocationReason} IS NULL)
    OR (${t.revokedAt} IS NOT NULL AND ${t.revokedByUserId} IS NOT NULL
      AND ${t.revocationReason} IS NOT NULL AND isfinite(${t.revokedAt})
      AND ${t.revokedAt} >= ${t.grantedAt} AND ${t.revocationReason} ~ '[^[:space:]]'
      AND octet_length(${t.revocationReason}) <= 1024)`),
  check('identity_review_reviewer_grant_time_ck', sql`isfinite(${t.grantedAt})`),
]);

// Current claim = endedAt IS NULL. Ended rows remain as review history. Claiming
// never substitutes for the final Admin/grant/own-case/current-input checks.
export const identityReviewClaim = pgTable('identity_review_claim', {
  id: uuid('id').defaultRandom().primaryKey(),
  submissionId: uuid('submission_id').notNull(),
  submissionRevision: integer('submission_revision').notNull(),
  inputRevision: integer('input_revision').notNull(),
  reviewerUserId: userRef('reviewer_user_id').notNull(),
  reviewerGrantId: uuid('reviewer_grant_id').notNull(),
  reviewerGrantRevision: integer('reviewer_grant_revision').notNull(),
  revision: integer('revision').notNull().default(1),
  claimedAt: instant('claimed_at'),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  endedByUserId: userRef('ended_by_user_id'),
  endReason: text('end_reason', { enum: ['released', 'decided', 'superseded'] }),
}, t => [
  unique('identity_review_claim_decision_uq').on(t.id, t.submissionId, t.reviewerUserId, t.reviewerGrantId),
  uniqueIndex('identity_review_claim_active_uq').on(t.submissionId).where(sql`${t.endedAt} IS NULL`),
  foreignKey({ name: 'identity_review_claim_submission_fk',
    columns: [t.submissionId, t.submissionRevision, t.inputRevision],
    foreignColumns: [identityReviewSubmission.id, identityReviewSubmission.submissionRevision, identityReviewSubmission.inputRevision],
  }).onDelete('restrict'),
  foreignKey({ name: 'identity_review_claim_grant_fk',
    columns: [t.reviewerGrantId, t.reviewerUserId],
    foreignColumns: [identityReviewReviewerGrant.id, identityReviewReviewerGrant.userId],
  }).onDelete('restrict'),
  check('identity_review_claim_revision_ck', sql`${t.inputRevision} > 0 AND ${t.submissionRevision} > 0
    AND ${t.reviewerGrantRevision} > 0 AND ${t.revision} > 0`),
  check('identity_review_claim_end_ck', sql`(${t.endedAt} IS NULL AND ${t.endedByUserId} IS NULL AND ${t.endReason} IS NULL)
    OR (${t.endedAt} IS NOT NULL AND ${t.endedByUserId} IS NOT NULL AND ${t.endReason} IS NOT NULL
      AND ${t.endReason} IN ('released', 'decided', 'superseded')
      AND isfinite(${t.endedAt}) AND ${t.endedAt} >= ${t.claimedAt})`),
  check('identity_review_claim_time_ck', sql`isfinite(${t.claimedAt})`),
  index('identity_review_claim_reviewer_ix').on(t.reviewerUserId, t.claimedAt, t.id),
]);

// Append-only, one decision per immutable submission. Changes requested require
// a new submission; an old approval never becomes current for a later input or
// evidence revision. Historical provenance survives later grant revocation.
export const identityReviewDecision = pgTable('identity_review_decision', {
  id: uuid('id').defaultRandom().primaryKey(),
  submissionId: uuid('submission_id').notNull(),
  submissionRevision: integer('submission_revision').notNull(),
  inputRevision: integer('input_revision').notNull(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  taxpayerSubjectId: uuid('taxpayer_subject_id').notNull(),
  purpose: purpose(),
  claimId: uuid('claim_id').notNull(),
  claimRevision: integer('claim_revision').notNull(),
  reviewerUserId: userRef('reviewer_user_id').notNull(),
  reviewerGrantId: uuid('reviewer_grant_id').notNull(),
  reviewerGrantRevision: integer('reviewer_grant_revision').notNull(),
  reviewerMembershipRevision: integer('reviewer_membership_revision').notNull(),
  outcome: text('outcome', { enum: ['approved', 'changes-requested'] }).notNull(),
  governmentPhotoIdCurrent: boolean('government_photo_id_current'),
  nameAndDateOfBirthMatch: boolean('name_and_date_of_birth_match'),
  clientMessage: text('client_message'),
  requestId: uuid('request_id').notNull(),
  createdAt: instant('created_at'),
}, t => [
  unique('identity_review_decision_submission_uq').on(t.submissionId),
  unique('identity_review_decision_request_uq').on(t.reviewerUserId, t.requestId),
  foreignKey({ name: 'identity_review_decision_submission_fk',
    columns: [t.submissionId, t.taxFilingCaseId, t.taxpayerSubjectId, t.purpose, t.inputRevision, t.submissionRevision],
    foreignColumns: [identityReviewSubmission.id, identityReviewSubmission.taxFilingCaseId,
      identityReviewSubmission.taxpayerSubjectId, identityReviewSubmission.purpose,
      identityReviewSubmission.inputRevision, identityReviewSubmission.submissionRevision],
  }).onDelete('restrict'),
  foreignKey({ name: 'identity_review_decision_claim_fk',
    columns: [t.claimId, t.submissionId, t.reviewerUserId, t.reviewerGrantId],
    foreignColumns: [identityReviewClaim.id, identityReviewClaim.submissionId,
      identityReviewClaim.reviewerUserId, identityReviewClaim.reviewerGrantId],
  }).onDelete('restrict'),
  foreignKey({ name: 'identity_review_decision_grant_fk',
    columns: [t.reviewerGrantId, t.reviewerUserId, t.reviewerMembershipRevision],
    foreignColumns: [identityReviewReviewerGrant.id, identityReviewReviewerGrant.userId, identityReviewReviewerGrant.membershipRevision],
  }).onDelete('restrict'),
  check('identity_review_decision_purpose_ck', sql`${t.purpose} = 'document_collection'`),
  check('identity_review_decision_revision_ck', sql`${t.submissionRevision} > 0 AND ${t.inputRevision} > 0
    AND ${t.claimRevision} > 0 AND ${t.reviewerGrantRevision} > 0 AND ${t.reviewerMembershipRevision} > 0`),
  check('identity_review_decision_outcome_ck', sql`${t.outcome} IN ('approved', 'changes-requested')
    AND (${t.outcome} <> 'changes-requested' OR ${t.clientMessage} IS NOT NULL)`),
  // These record the manual reviewer's explicit checks. File-safety metadata or
  // Auth MFA cannot establish government-ID validity or name/DOB matching.
  check('identity_review_decision_approval_ck', sql`${t.outcome} <> 'approved'
    OR (${t.governmentPhotoIdCurrent} IS TRUE AND ${t.nameAndDateOfBirthMatch} IS TRUE)`),
  check('identity_review_decision_message_ck', sql`${t.clientMessage} IS NULL
    OR (${t.clientMessage} ~ '[^[:space:]]' AND octet_length(${t.clientMessage}) <= 1024)`),
  check('identity_review_decision_time_ck', sql`isfinite(${t.createdAt})`),
  index('identity_review_decision_subject_ix').on(t.taxpayerSubjectId, t.createdAt, t.id),
]);

export type IdentityReviewOperation = 'bind-self' | 'submit' | 'claim' | 'release-claim' | 'decide';

// Insert-only exact action receipts. The service uses a keyed payload digest for
// low-entropy personal inputs; no name/DOB hash is returned in public DTOs. An
// exact retry still checks current resource access and does not revive approval.
export const identityReviewCommand = pgTable('identity_review_command', {
  actorUserId: userRef('actor_user_id').notNull(),
  requestId: uuid('request_id').notNull(),
  operation: text('operation').$type<IdentityReviewOperation>().notNull(),
  payloadHash: text('payload_hash').notNull(),
  resultResourceId: uuid('result_resource_id').notNull(),
  resultRevision: integer('result_revision').notNull(),
  createdAt: instant('created_at'),
}, t => [
  primaryKey({ name: 'identity_review_command_pk', columns: [t.actorUserId, t.requestId] }),
  check('identity_review_command_operation_ck', sql`${t.operation} IN ('bind-self', 'submit', 'claim', 'release-claim', 'decide')`),
  check('identity_review_command_hash_ck', sql`${t.payloadHash} ~ '^[0-9a-f]{64}$'`),
  check('identity_review_command_revision_ck', sql`${t.resultRevision} > 0`),
  check('identity_review_command_time_ck', sql`isfinite(${t.createdAt})`),
]);

export type IdentityReviewAction = 'subject.bound' | 'case.associated' | 'input.revised'
  | 'evidence.recorded' | 'evidence.state_changed' | 'submission.created'
  | 'review.claimed' | 'review.released' | 'review.decided' | 'reviewer.granted' | 'reviewer.revoked';

// Module-owned, append-only metadata audit. No legal names, birth dates, object
// references, file URLs, raw proofs or review-message copies belong in this row.
export const identityReviewEvent = pgTable('identity_review_event', {
  id: uuid('id').defaultRandom().primaryKey(),
  actorUserId: userRef('actor_user_id').notNull(),
  actorSessionId: text('actor_session_id').notNull(), // Correlation only, never a token.
  requestId: uuid('request_id').notNull(),
  action: text('action').$type<IdentityReviewAction>().notNull(),
  taxFilingCaseId: uuid('tax_filing_case_id')
    .references(() => taxFilingCase.id, { onDelete: 'restrict' }),
  taxpayerSubjectId: uuid('taxpayer_subject_id'),
  resourceId: uuid('resource_id').notNull(), // Service-validated domain reference.
  previousRevision: integer('previous_revision'),
  revision: integer('revision').notNull(),
  createdAt: instant('created_at'),
}, t => [
  foreignKey({ name: 'identity_review_event_subject_fk',
    columns: [t.taxpayerSubjectId, t.taxFilingCaseId],
    foreignColumns: [identityReviewSubject.id, identityReviewSubject.taxFilingCaseId],
  }).onDelete('restrict'),
  check('identity_review_event_session_ck', sql`${t.actorSessionId} ~ '[^[:space:]]'
    AND octet_length(${t.actorSessionId}) <= 512`),
  check('identity_review_event_action_ck', sql`${t.action} IN ('subject.bound', 'case.associated', 'input.revised',
    'evidence.recorded', 'evidence.state_changed', 'submission.created', 'review.claimed',
    'review.released', 'review.decided', 'reviewer.granted', 'reviewer.revoked')`),
  check('identity_review_event_scope_ck', sql`(${t.action} IN ('reviewer.granted', 'reviewer.revoked')
    AND ${t.taxFilingCaseId} IS NULL AND ${t.taxpayerSubjectId} IS NULL)
    OR (${t.action} = 'case.associated' AND ${t.taxFilingCaseId} IS NOT NULL AND ${t.taxpayerSubjectId} IS NULL)
    OR (${t.action} NOT IN ('reviewer.granted', 'reviewer.revoked', 'case.associated')
      AND ${t.taxFilingCaseId} IS NOT NULL AND ${t.taxpayerSubjectId} IS NOT NULL)`),
  check('identity_review_event_revision_ck', sql`${t.revision} > 0
    AND (${t.previousRevision} IS NULL OR ${t.previousRevision} > 0)`),
  check('identity_review_event_time_ck', sql`isfinite(${t.createdAt})`),
  uniqueIndex('identity_review_event_request_uq').on(t.actorUserId, t.requestId, t.action, t.resourceId),
  index('identity_review_event_case_ix').on(t.taxFilingCaseId, t.createdAt, t.id),
]);
