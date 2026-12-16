import { sql } from 'drizzle-orm';
import { bigint, check, foreignKey, integer, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { identityPracticeSignerGrant } from './identity-practice-authorizations';
import { identityPracticeVerificationEvent } from './identity-practice-verification';
import { taxFilingCase } from './tax-filing-cases';

// Append-only rehearsal records. The locked service derives the shared digest
// from the approved source, both original files, both adults and the ERO policy.
const practicePackage = () => ({
  id: uuid('id').defaultRandom().primaryKey(),
  kind: text('kind', { enum: ['practice-only'] }).notNull().default('practice-only'),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  returnVersionId: uuid('return_version_id').notNull(),
  reviewRevision: integer('review_revision').notNull(),
  approvalEventId: uuid('approval_event_id').notNull(),
  preparedPackageId: uuid('prepared_package_id').notNull(),
  returnCopyVersionId: uuid('return_copy_version_id').notNull(),
  formVersionId: uuid('form_version_id').notNull(),
  bindingHash: text('binding_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
});

// The service checks the passed event, its session, exact signer and expiry
// before writing. Retaining the session hash permits normal session deletion.
export const identityPracticeSigningAction = pgTable('identity_practice_signing_action', {
  ...practicePackage(),
  role: text('role', { enum: ['primary', 'spouse', 'ero'] }).notNull(),
  actorUserId: text('actor_user_id').notNull(),
  sessionHash: text('session_hash').notNull(),
  taxpayerSubjectId: uuid('taxpayer_subject_id'),
  signerGrantId: uuid('signer_grant_id'),
  verificationEventId: uuid('verification_event_id'),
  requestId: uuid('request_id').notNull(),
}, t => [
  foreignKey({ name: 'identity_practice_action_case_fk',
    columns: [t.taxFilingCaseId], foreignColumns: [taxFilingCase.id] }).onDelete('restrict'),
  foreignKey({ name: 'identity_practice_action_user_fk',
    columns: [t.actorUserId], foreignColumns: [user.id] }).onDelete('restrict'),
  foreignKey({ name: 'identity_practice_action_grant_fk',
    columns: [t.signerGrantId, t.taxFilingCaseId, t.taxpayerSubjectId, t.actorUserId],
    foreignColumns: [identityPracticeSignerGrant.id, identityPracticeSignerGrant.taxFilingCaseId,
      identityPracticeSignerGrant.taxpayerSubjectId, identityPracticeSignerGrant.actorUserId],
  }).onDelete('restrict'),
  foreignKey({ name: 'identity_practice_action_verification_fk',
    columns: [t.verificationEventId], foreignColumns: [identityPracticeVerificationEvent.id] }).onDelete('restrict'),
  check('identity_practice_action_scope_ck', sql`${t.kind} = 'practice-only' AND ${t.reviewRevision} > 0
    AND ${t.returnCopyVersionId} <> ${t.formVersionId} AND isfinite(${t.createdAt})
    AND ${t.bindingHash} ~ '^[a-f0-9]{64}$' AND ${t.sessionHash} ~ '^[a-f0-9]{64}$'`),
  check('identity_practice_action_role_ck', sql`(${t.role} IN ('primary','spouse')
    AND ${t.taxpayerSubjectId} IS NOT NULL AND ${t.signerGrantId} IS NOT NULL AND ${t.verificationEventId} IS NOT NULL)
    OR (${t.role} = 'ero' AND ${t.taxpayerSubjectId} IS NULL AND ${t.signerGrantId} IS NULL AND ${t.verificationEventId} IS NULL)`),
  unique('identity_practice_action_request_uq').on(t.actorUserId, t.requestId),
  unique('identity_practice_action_role_uq').on(t.bindingHash, t.role),
  unique('identity_practice_action_actor_uq').on(t.bindingHash, t.actorUserId),
  unique('identity_practice_action_subject_uq').on(t.bindingHash, t.taxpayerSubjectId),
  unique('identity_practice_action_verification_uq').on(t.verificationEventId),
  unique('identity_practice_action_package_uq').on(t.id, t.role, t.bindingHash, t.taxFilingCaseId, t.returnVersionId,
    t.reviewRevision, t.approvalEventId, t.preparedPackageId, t.returnCopyVersionId, t.formVersionId),
]);

// The copy ID locates the immutable practice PDF and audit file. Constant
// role columns prevent a swapped action or a repeated signer from satisfying
// the three references, even when the package and digest are identical.
export const identityPracticeCompletedCopy = pgTable('identity_practice_completed_copy', {
  ...practicePackage(),
  primaryActionId: uuid('primary_action_id').notNull(),
  spouseActionId: uuid('spouse_action_id').notNull(),
  eroActionId: uuid('ero_action_id').notNull(),
  primaryRole: text('primary_role').notNull().generatedAlwaysAs(sql`'primary'::text`),
  spouseRole: text('spouse_role').notNull().generatedAlwaysAs(sql`'spouse'::text`),
  eroRole: text('ero_role').notNull().generatedAlwaysAs(sql`'ero'::text`),
  pdfSha256: text('pdf_sha256').notNull(),
  pdfSizeBytes: bigint('pdf_size_bytes', { mode: 'number' }).notNull(),
  auditSha256: text('audit_sha256').notNull(),
  auditSizeBytes: bigint('audit_size_bytes', { mode: 'number' }).notNull(),
}, t => [
  unique('identity_practice_completed_binding_uq').on(t.bindingHash),
  check('identity_practice_completed_scope_ck', sql`${t.kind} = 'practice-only' AND isfinite(${t.createdAt})`),
  check('identity_practice_completed_files_ck', sql`${t.pdfSha256} ~ '^[a-f0-9]{64}$' AND ${t.auditSha256} ~ '^[a-f0-9]{64}$'
    AND ${t.pdfSha256} <> ${t.auditSha256} AND ${t.pdfSizeBytes} BETWEEN 1 AND 9007199254740991
    AND ${t.auditSizeBytes} BETWEEN 1 AND 9007199254740991`),
  ...(['primary', 'spouse', 'ero'] as const).map(role => {
    const action = identityPracticeSigningAction;
    return foreignKey({ name: `identity_practice_completed_${role}_fk`,
      columns: [t[`${role}ActionId`], t[`${role}Role`], t.bindingHash, t.taxFilingCaseId, t.returnVersionId,
        t.reviewRevision, t.approvalEventId, t.preparedPackageId, t.returnCopyVersionId, t.formVersionId],
      foreignColumns: [action.id, action.role, action.bindingHash, action.taxFilingCaseId, action.returnVersionId,
        action.reviewRevision, action.approvalEventId, action.preparedPackageId, action.returnCopyVersionId, action.formVersionId],
    }).onDelete('restrict');
  }),
]);
