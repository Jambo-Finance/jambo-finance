// Reviewed candidate data and a pure SQL renderer. No CLI, connection, environment,
// filesystem, application runtime or migration side effect is imported here.
import { buildPgBossQueueGrantStatements } from './general-support-mail-permissions.mjs';

const relation = (table, update = [], deletes = false, insert = true) => ({
  schema: 'public', table, select: true, insert, update, delete: deletes,
});
const tables = [
  relation('user', ['email_verified', 'two_factor_enabled', 'authenticator_version',
    'recovery_codes_version', 'recovery_codes_acknowledged_version', 'updated_at']),
  relation('account'),
  relation('session', ['factor_method', 'factor_verified_at', 'factor_authenticator_version',
    'factor_recovery_codes_version', 'factor_passkey_id', 'updated_at'], true),
  relation('two_factor', ['secret', 'backup_codes', 'verified', 'failed_verification_count', 'locked_until']),
  relation('passkey', ['counter']),
  relation('verification', [], true),
  relation('rate_limit', ['count', 'last_request'], true),
  relation('session_reference'),
  relation('sign_in_policy', ['last_activity_at', 'locked_at', 'revision']),
  relation('staff_access', ['updated_at'], false, false),
  relation('tax_filing_case', ['revision', 'last_message_number', 'updated_at']),
  relation('tax_filing_case_client_access'),
  relation('tax_filing_case_support_grant', ['revoked_at', 'revoked_by_user_id', 'revocation_reason']),
  relation('tax_filing_case_message'),
  relation('audit_event'),
];
// Explicit column lists keep future columns outside this capability. Drizzle
// enumerates DEFAULT columns in invitation/removal INSERTs, so their current
// defaulted columns are included; UPDATE remains lifecycle-only.
const workspaceTables = [
  relation('staff_workspace_membership', ['state', 'revision', 'updated_at'], false,
    ['user_id', 'state', 'revision']),
  relation('staff_workspace_invitation', ['token_hash', 'state', 'accepted_by_user_id',
    'revision', 'expires_at', 'updated_at'], false,
    ['id', 'email', 'token_hash', 'state', 'can_handle_case_conversations', 'invited_by_user_id',
      'accepted_by_user_id', 'revision', 'expires_at', 'created_at', 'updated_at']),
  relation('staff_workspace_admin_removal', ['state', 'revision', 'responded_at'], false,
    ['id', 'requested_by_user_id', 'target_user_id', 'target_membership_revision', 'reason',
      'state', 'revision', 'responded_at', 'created_at']),
  relation('staff_workspace_event', [], false,
    ['actor_user_id', 'actor_session_id', 'target_user_id', 'request_id', 'action',
      'payload_hash', 'resource_id', 'revision', 'reason']),
];
const intakeTables = [
  relation('tax_filing_case_intake', ['revision', 'filing_status', 'residence_state', 'dependent_count', 'updated_at']),
  // Exact retry receipts stay append-only for application connections.
  relation('tax_filing_case_intake_command'),
];
const guidedQuestionsTables = [
  relation('tax_filing_case_guided_intake', ['guided_answers', 'document_receipts']),
  relation('tax_filing_case_guided_intake_command'),
];
const intakeSubmissionTables = [
  relation('tax_filing_case_guided_intake_handoff'),
  relation('tax_filing_case_intake_rule_version', [], false, false),
  relation('tax_filing_case_taxslayer_mapping_version', [], false, false),
  relation('tax_filing_case_intake_rule_selection'),
  relation('tax_filing_case_intake_submission_versions'),
  relation('tax_filing_case_intake_review_grant', [], false, false),
];
function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
freeze(tables);
freeze(workspaceTables);
freeze(intakeTables);
freeze(guidedQuestionsTables);
freeze(intakeSubmissionTables);

// These requirements are evidence to check, not rights that GRANT can deny.
// Caller-owned fixture/release tooling must inspect effective privileges; adding
// narrow column grants never removes a broad inherited or table-level grant.
export const neonRuntimeBoundaries = freeze({
  loginRequired: true,
  forbiddenRoleAttributes: ['rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'rolbypassrls'],
  roleMemberships: [],
  ownsDatabase: false,
  ownsApplicationSchemasOrRelations: false,
  databasePrivilegesRequired: ['CONNECT'],
  databasePrivilegesForbidden: ['CREATE'],
  databaseTemp: 'not_required_effective_PUBLIC_privilege_requires_review',
  schemaPrivileges: { public: ['USAGE'], drizzle: [] },
  sequencePrivileges: [],
  forbiddenObjectPrivileges: ['TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN', 'GRANT OPTION'],
  migrationHistoryPrivileges: [],
  publicRelationOrColumnPrivileges: [],
  publicSchemaCreate: false,
  broadFutureObjectDefaultGrants: false,
  unreviewedSecurityDefinerFunctions: false,
});

export function getNeonRuntimeProfile(options = {}) {
  if (!options || Object.getPrototypeOf(options) !== Object.prototype
    || Object.keys(options).some(key => !['pendingSetupCancellation', 'staffWorkspace', 'intake', 'passkeyManagement',
      'guidedQuestions', 'intakeSubmissions', 'intakeSpousePermissions', 'passwordReset'].includes(key))
    || Object.values(options).some(value => value !== undefined && typeof value !== 'boolean')) {
    throw new Error('INVALID_RUNTIME_PROFILE_OPTIONS');
  }
  const pendingSetupCancellation = options.pendingSetupCancellation === true;
  const staffWorkspace = options.staffWorkspace === true;
  const intake = options.intake === true;
  const passkeyManagement = options.passkeyManagement === true;
  const passwordReset = options.passwordReset === true;
  const guidedQuestions = options.guidedQuestions === true;
  const intakeSubmissions = options.intakeSubmissions === true;
  const intakeSpousePermissions = options.intakeSpousePermissions === true;
  if (guidedQuestions && !intake) throw new Error('INVALID_RUNTIME_PROFILE_OPTIONS');
  if (intakeSubmissions && (!guidedQuestions || !staffWorkspace || !intake)) throw new Error('INVALID_RUNTIME_PROFILE_OPTIONS');
  if (intakeSpousePermissions && !intakeSubmissions) throw new Error('INVALID_RUNTIME_PROFILE_OPTIONS');
  const selected = staffWorkspace ? [...tables.map(row => row.table === 'staff_access'
    ? relation('staff_access', ['status', 'can_handle_support', 'revision', 'updated_at'], false,
      ['user_id', 'status', 'can_handle_support', 'revision']) : row), ...workspaceTables] : tables;
  // The account timing selector reads retained membership even for clients.
  // Intake alone needs that read, never workspace admission/provisioning writes.
  const extended = intake ? [...selected,
    ...(staffWorkspace ? [] : [relation('staff_workspace_membership', [], false, false)]),
    ...intakeTables] : selected;
  // Keep every previously selected profile byte-compatible. Management is an
  // explicit additional capability, never an automatic grant to existing roles.
  const guided = guidedQuestions ? [...extended, ...guidedQuestionsTables] : extended;
  const submissions = intakeSubmissions ? [...guided, ...intakeSubmissionTables] : guided;
  const permissions = intakeSpousePermissions ? [...submissions, relation('tax_filing_case_intake_spouse_permission')] : submissions;
  const managed = passkeyManagement ? permissions.map(row => row.table === 'passkey'
    ? { ...row, update: [...row.update, 'name'], delete: true } : row) : permissions;
  return freeze({ version: passwordReset ? 8 : intakeSpousePermissions ? 7 : intakeSubmissions ? 6 : guidedQuestions ? 5 : passkeyManagement ? 4 : intake ? 3 : staffWorkspace ? 2 : 1, status: 'candidate_for_neon_cutover',
    pendingSetupCancellation,
    ...(staffWorkspace ? { staffWorkspace: true } : {}),
    ...(intake ? { intake: true } : {}),
    ...(passkeyManagement ? { passkeyManagement: true } : {}),
    ...(guidedQuestions ? { guidedQuestions: true } : {}),
    ...(intakeSubmissions ? { intakeSubmissions: true } : {}),
    ...(intakeSpousePermissions ? { intakeSpousePermissions: true } : {}),
    ...(passwordReset ? { passwordReset: true } : {}),
    tables: managed.map(row => ({ ...row,
      insert: Array.isArray(row.insert) ? [...row.insert] : row.insert,
      update: passwordReset && row.table === 'account' ? ['password', 'updated_at'] : [...row.update],
      delete: row.delete || row.table === 'two_factor' && pendingSetupCancellation })),
    boundaries: neonRuntimeBoundaries });
}

/** Render for an already-created, caller-owned fixture role only. This function
 * neither executes SQL nor prepares/revokes a role's existing permissions. */
export function buildNeonRuntimeGrantStatements(role, options = {}) {
  if (typeof role !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(role)) {
    throw new Error('INVALID_RUNTIME_ROLE_IDENTIFIER');
  }
  const profile = getNeonRuntimeProfile(options);
  const quotedRole = `"${role}"`;
  const statements = [`GRANT USAGE ON SCHEMA "public" TO ${quotedRole}`];
  for (const row of profile.tables) {
    const name = `"${row.schema}"."${row.table}"`;
    const rights = ['SELECT', ...(row.insert === true ? ['INSERT'] : []), ...(row.delete ? ['DELETE'] : [])];
    statements.push(`GRANT ${rights.join(', ')} ON TABLE ${name} TO ${quotedRole}`);
    if (Array.isArray(row.insert) && row.insert.length) {
      statements.push(`GRANT INSERT (${row.insert.map(column => `"${column}"`).join(', ')}) ON TABLE ${name} TO ${quotedRole}`);
    }
    if (row.update.length) {
      statements.push(`GRANT UPDATE (${row.update.map(column => `"${column}"`).join(', ')}) ON TABLE ${name} TO ${quotedRole}`);
    }
  }
  return Object.freeze(statements);
}

const documentSafetyTables = [
  relation('tax_filing_case_document_version', [], false, false),
  relation('tax_filing_case_document_current', [], false, false),
  relation('tax_filing_case_document_processing_attempt', [], false, false),
  relation('tax_filing_case_document_processing_result', [], false, false),
  relation('tax_filing_case_document_preview_grant', [], false, false),
];
const preparationReadTables = ['tax_filing_preparation_worker', 'tax_filing_preparation_case',
  'tax_filing_preparation_pickup', 'tax_filing_preparation_contributor', 'tax_filing_preparation_action',
  'tax_filing_preparation_access_review', 'tax_filing_preparation_fact_review_grant', 'tax_filing_preparation_fact_review']
  .map(table => relation(table, [], false, false));
const revocationColumns = ['revoked_at', 'revoked_by_user_id', 'revocation_reason'];
const documentSetupInserts = {
  tax_filing_preparation_worker: ['user_id', 'membership_revision', 'scope_key', 'level', 'revoked_at'],
  tax_filing_preparation_access_review: ['id', 'user_id', 'membership_revision', 'scope_key', 'reference', 'worksite',
    'expires_at', 'approved_at', 'approved_by_user_id', 'approved_by_session_id', 'approval_request_id'],
  tax_filing_preparation_case: ['case_id', 'scope_key', 'consent_current', 'readiness_current',
    'primary_approver_id', 'backup_approver_id', 'operations_user_id'],
  tax_filing_preparation_pickup: ['id', 'case_id', 'worker_id', 'worker_revision', 'state', 'approver_id',
    'requested_at', 'expires_at', 'decided_at', 'ended_at', 'source_assignment_id'],
  tax_filing_preparation_contributor: ['case_id', 'user_id', 'membership_revision', 'joined_at'],
  tax_filing_preparation_fact_review_grant: ['id', 'case_id', 'reviewer_user_id', 'membership_revision', 'person',
    'source_id', 'form_number', 'can_record', 'can_correct', 'can_approve', 'granted_by_user_id', 'grant_reason',
    'granted_at', 'expires_at', 'revoked_at', 'revoked_by_user_id', 'revocation_reason'],
  tax_filing_case_document_preview_grant: ['id', 'tax_filing_case_id', 'version_id', 'user_id', 'membership_revision',
    'purpose', 'granted_by_user_id', 'grant_reason', 'granted_at', 'expires_at', 'revoked_at', 'revoked_by_user_id',
    'revocation_reason'],
  tax_filing_case_intake_review_grant: ['id', 'tax_filing_case_id', 'reviewer_user_id', 'membership_revision',
    'granted_by_user_id', 'grant_reason', 'granted_at', 'revoked_at', 'revoked_by_user_id', 'revocation_reason'],
};
freeze(documentSafetyTables);
freeze(preparationReadTables);
freeze(revocationColumns);
freeze(documentSetupInserts);

// The explicit admitFacts command creates an actor-bound preparation scope,
// assignment and append-only command receipt. Existing assignments stay immutable.
const adminSelfPreparationInserts = freeze({
  tax_filing_preparation_case: ['case_id', 'scope_key', 'review_mode', 'consent_current', 'readiness_current',
    'primary_approver_id', 'backup_approver_id', 'operations_user_id'],
  tax_filing_preparation_pickup: ['id', 'case_id', 'worker_id', 'worker_revision', 'state', 'approver_id',
    'requested_at', 'expires_at', 'decided_at', 'ended_at', 'source_assignment_id'],
  tax_filing_preparation_action: ['actor_user_id', 'actor_session_id', 'request_id', 'operation', 'input_id',
    'pickup_id', 'target_user_id', 'payload_hash', 'occurred_at'],
});

const documentColumns = (table, select, append = false) => ({
  ...relation(table, [], false, append ? select : false), select,
});
const ordinaryIntakeStaffHandoffTables = freeze([
  documentColumns('tax_filing_case_intake_release_approval', ['id', 'revision', 'scope_key', 'profile',
    'profile_sha256', 'primary_approver_id', 'backup_approver_id', 'operations_user_id', 'starts_at', 'expires_at', 'revoked_at']),
  documentColumns('tax_filing_case_intake_case_authority', ['id', 'tax_filing_case_id', 'approval_id', 'approval_revision',
    'scope_sha256', 'evidence', 'starts_at', 'expires_at', 'revoked_at']),
  documentColumns('tax_filing_case_intake_staff_handoff',
    ['tax_filing_case_id', 'submission_id', 'case_authority_id', 'authority_sha256'], true),
]);
const ordinaryIntakeStaffHandoffInserts = freeze({
  tax_filing_preparation_case: adminSelfPreparationInserts.tax_filing_preparation_case,
  tax_filing_preparation_pickup: ['id', 'case_id', 'worker_id', 'worker_revision', 'state', 'requested_at', 'decided_at'],
  tax_filing_preparation_action: ['actor_user_id', 'actor_session_id', 'request_id', 'operation', 'input_id',
    'pickup_id', 'payload_hash', 'occurred_at'],
});
const originalDocumentExportTables = freeze([
  documentColumns('tax_filing_case_document_original_export_grant', ['id', 'tax_filing_case_id', 'version_id',
    'user_id', 'membership_revision', 'purpose', 'granted_at', 'expires_at', 'revoked_at']),
  { ...relation('tax_filing_case_document_original_export_authorization', [], false,
    ['id', 'grant_id', 'tax_filing_case_id', 'version_id', 'user_id', 'membership_revision', 'purpose',
      'actor_session_id', 'reason', 'source_sha256', 'authorized_at']), select: false },
]);
const originalDocumentExportCustodyTable = freeze(documentColumns(
  'tax_filing_case_document_original_export_custody',
  ['tax_filing_case_id', 'version_id', 'retained', 'hold_blocks_export', 'revision'],
));
const fileRequestBindingColumns = ['id', 'tax_filing_case_id', 'submission_id', 'assignment_id', 'staff_user_id',
  'staff_session_id', 'staff_membership_revision', 'client_user_id', 'client_access_revision', 'instruction'];
const fileRequestSlotColumns = ['id', 'tax_filing_case_id', 'request_id', 'position', 'tag', 'allowed_content_types'];
const fileRequestTables = freeze([
  { ...documentColumns('tax_filing_case_file_request', [...fileRequestBindingColumns, 'created_at']),
    insert: fileRequestBindingColumns },
  { ...documentColumns('tax_filing_case_file_request_slot', [...fileRequestSlotColumns, 'version_id']),
    insert: fileRequestSlotColumns, update: ['version_id'] },
]);
const requestedPageTables = freeze([
  documentColumns('tax_filing_case_intake_page_request', ['id', 'tax_filing_case_id', 'submission_id', 'client_user_id',
    'source_id', 'person', 'form_number', 'part', 'document_id', 'predecessor_version_id', 'expected_source_token',
    'requesting_user_id', 'requesting_session_id', 'membership_revision', 'assignment_id', 'grant_id', 'instruction',
    'command_id', 'payload_hash', 'interrupted_workflow_state', 'requested_at'], true),
  documentColumns('tax_filing_case_intake_page_response', ['id', 'tax_filing_case_id', 'replacement_request_id',
    'kind', 'replacement_version_id', 'actor_user_id', 'actor_session_id', 'command_id', 'payload_hash', 'handoff_id',
    'occurred_at'], true),
]);
const reviewedReturnTables = freeze([
  documentColumns('tax_filing_case_reviewed_return_artifact', ['case_id', 'source_submission_id', 'prepared_package_id',
    'artifact_id', 'artifact_version_id', 'kind', 'sha256', 'size_bytes', 'content_type', 'storage_locator', 'checked_at',
    'retention_active']),
  documentColumns('tax_filing_case_reviewed_return_grant', ['id', 'case_id', 'user_id', 'scope', 'membership_revision',
    'granted_by_user_id', 'granted_at', 'expires_at', 'revoked_at', 'revoked_by_user_id']),
  documentColumns('tax_filing_case_reviewed_return_version', ['id', 'case_id', 'return_revision', 'source_submission_id',
    'snapshot', 'recorded_at', 'recorded_by_user_id'], true),
  documentColumns('tax_filing_case_reviewed_return_event', ['id', 'case_id', 'return_version_id', 'review_revision',
    'action', 'phase', 'actor_kind', 'actor_user_id', 'actor_session_id', 'request_id', 'payload_hash', 'reason',
    'recorded_at', 'snapshot'], true),
]);
const practiceAuthorizationTables = freeze([
  documentColumns('identity_review_subject', ['id', 'tax_filing_case_id', 'purpose', 'taxpayer_user_id',
    'current_input_revision', 'revision', 'created_by_user_id', 'created_at', 'updated_at']),
  documentColumns('identity_practice_signer_grant', ['id', 'tax_filing_case_id', 'taxpayer_subject_id', 'actor_user_id',
    'return_version_id', 'authorization_document_version_id', 'identity_input_revision', 'revision', 'jurisdiction',
    'granted_at', 'revoked_at']),
  documentColumns('identity_practice_authorization', ['id', 'tax_filing_case_id', 'tax_year', 'taxpayer_subject_id',
    'signer_grant_id', 'actor_user_id', 'actor_session_id', 'first_request_id', 'binding_hash', 'expected', 'kind',
    'identity_proofing', 'signature', 'confirmed_at'], true),
  documentColumns('identity_practice_authorization_command', ['actor_user_id', 'request_id', 'payload_hash',
    'authorization_id', 'created_at'], true),
]);
const practiceFilingTables = freeze([
  documentColumns('tax_filing_case_filing_practice_artifact', ['artifact_version_id', 'case_id', 'jurisdiction',
    'return_version_id', 'review_revision', 'sha256', 'authorization_reference', 'checked_at', 'expires_at',
    'revoked_at', 'registered_by_user_id']),
  documentColumns('tax_filing_case_filing_practice_grant', ['id', 'case_id', 'user_id', 'membership_revision',
    'scope', 'granted_by_user_id', 'granted_at', 'expires_at', 'revoked_at']),
  documentColumns('tax_filing_case_filing_practice_event', ['id', 'case_id', 'jurisdiction', 'revision',
    'attempt_id', 'attempt_number', 'previous_attempt_id', 'artifact_version_id', 'return_version_id',
    'review_revision', 'artifact_sha256', 'authorization_reference', 'action', 'status', 'reported_status',
    'evidence_reference', 'reason', 'practice_due_at', 'occurred_at', 'recorded_at', 'actor_user_id',
    'actor_session_id', 'request_id', 'payload_hash'], true),
]);
const manualFilingScopeColumns = ['id', 'case_id', 'office_id', 'lane', 'jurisdiction'];
const manualFilingEventColumns = [...manualFilingScopeColumns, 'revision', 'package_evidence_id', 'evidence_id',
  'return_version_id', 'review_revision', 'grant_id', 'action', 'outcome', 'attempt_id', 'attempt_number',
  'previous_attempt_id', 'transmission_binding_id', 'actor_user_id', 'actor_session_id', 'request_id', 'payload_hash'];
const manualFilingTables = freeze([
  documentColumns('tax_filing_case_manual_filing_grant', [...manualFilingScopeColumns, 'user_id', 'membership_revision',
    'scope', 'granted_at', 'expires_at', 'revoked_at']),
  documentColumns('tax_filing_case_manual_filing_evidence', [...manualFilingScopeColumns, 'return_version_id',
    'review_revision', 'kind', 'package_evidence_id', 'outcome', 'artifact_version_id', 'artifact_sha256',
    'authorization_reference', 'transmission_binding_id', 'occurred_at', 'verified_at', 'revoked_at',
    'provider_return_id', 'provider_transmission_id']),
  { ...documentColumns('tax_filing_case_manual_filing_event', [...manualFilingEventColumns, 'recorded_at']),
    insert: manualFilingEventColumns },
]);
// Earlier preparation decisions never grant rights to issue an invoice.
const preparationQuoteInputs = ['id', 'case_id', 'submission_id', 'assignment_id', 'completeness_request_id',
  'proposer_user_id', 'payer_user_id', 'payer_access_revision', 'revision', 'kind', 'previous_id', 'previous_kind',
  'actor_user_id', 'actor_session_id', 'authority_revision', 'request_id', 'command_sha256',
  'amount_cents', 'currency', 'terms_id', 'terms_text', 'terms_sha256'];
const preparationQuoteTable = freeze({
  ...documentColumns('tax_filing_preparation_quote_event', [...preparationQuoteInputs, 'recorded_at', 'completeness_operation']),
  insert: preparationQuoteInputs,
});
const preparationFeeTables = freeze([
  documentColumns('tax_filing_case_preparation_fee_grant', ['id', 'case_id', 'user_id', 'membership_revision',
    'scope', 'granted_at', 'expires_at', 'revoked_at']),
  documentColumns('tax_filing_case_preparation_fee_agreement', ['id', 'case_id', 'return_version_id', 'review_revision',
    'payer_user_id', 'payer_access_revision', 'payer_session_id', 'terms_id', 'amount_cents', 'currency', 'accepted_at'], true),
  documentColumns('tax_filing_case_preparation_fee_invoice', ['id', 'agreement_id', 'provider_account_id',
    'provider_invoice_ref', 'issued_by_user_id', 'issued_by_session_id', 'grant_id', 'issued_at', 'recorded_at'], true),
  documentColumns('tax_filing_case_preparation_fee_event', ['id', 'invoice_id', 'provider_account_id', 'provider_evidence_ref',
    'sequence', 'status', 'amount_cents', 'currency', 'occurred_at', 'recorded_at', 'actor_user_id', 'actor_session_id', 'grant_id'], true),
]);
const preparationFeeEvidenceTable = freeze(documentColumns('tax_filing_case_preparation_fee_evidence', [
  'id', 'kind', 'action', 'previous_id', 'agreement_id', 'invoice_id', 'provider_account_id',
  'provider_invoice_ref', 'provider_evidence_ref', 'amount_cents', 'currency', 'status',
  'occurred_at', 'verified_at', 'checkout_origin', 'checkout_locator', 'checkout_expires_at',
]));
const financeRegistrarEvidenceColumns = [...preparationFeeEvidenceTable.select,
  'recorded_at', 'actor_user_id', 'actor_session_id', 'grant_id'];

// PostgreSQL row locks require UPDATE on at least one column of each locked
// table. Choose one column that cannot change roles, verification or expiry.
const privateRegistrarLockTable = (table, select, lockColumn) => ({
  ...documentColumns(table, select), update: [lockColumn],
});
const privateRegistrarApprovalTables = freeze([
  privateRegistrarLockTable('user', ['id', 'email_verified', 'two_factor_enabled', 'authenticator_version',
    'recovery_codes_version', 'recovery_codes_acknowledged_version'], 'updated_at'),
  privateRegistrarLockTable('session', ['id', 'user_id', 'token', 'expires_at', 'factor_method', 'factor_verified_at',
    'factor_authenticator_version', 'factor_recovery_codes_version', 'factor_passkey_id'], 'updated_at'),
  privateRegistrarLockTable('sign_in_policy', ['sign_in_id', 'user_id', 'signed_in_at', 'absolute_expires_at',
    'last_activity_at', 'locked_at', 'revision'], 'revision'),
  privateRegistrarLockTable('staff_workspace_membership', ['user_id', 'role', 'state', 'revision',
    'created_at', 'updated_at'], 'updated_at'),
  privateRegistrarLockTable('passkey', ['id', 'user_id'], 'name'),
  documentColumns('session_reference', ['native_session_id', 'user_id', 'sign_in_id']),
  documentColumns('staff_access', ['user_id', 'status', 'can_handle_support', 'can_manage_support']),
  documentColumns('two_factor', ['user_id', 'verified']),
  documentColumns('audit_event', ['subject_user_id', 'action', 'actor_kind', 'actor_user_id', 'actor_session_id',
    'tax_filing_case_id', 'resource_id', 'previous_revision', 'revision', 'staff_status', 'can_handle_support',
    'can_manage_support', 'grant_kind', 'message_number']),
  privateRegistrarLockTable('tax_filing_case', ['id', 'tax_year', 'workflow_state', 'revision',
    'created_by_user_id', 'updated_at'], 'updated_at'),
  documentColumns('tax_filing_preparation_case', ['case_id', 'scope_key', 'consent_current', 'readiness_current']),
  ...reviewedReturnTables.filter(row => row.table !== 'tax_filing_case_reviewed_return_grant')
    .map(row => documentColumns(row.table, row.select)),
  documentColumns('tax_filing_case_intake', ['tax_filing_case_id', 'filing_status', 'residence_state', 'dependent_count',
    'revision', 'created_at', 'updated_at']),
  documentColumns('tax_filing_case_guided_intake', ['tax_filing_case_id', 'guided_answers', 'document_receipts']),
  documentColumns('tax_filing_case_guided_intake_handoff', ['id', 'actor_user_id', 'actor_session_id', 'request_id',
    'tax_filing_case_id', 'revision', 'review_token', 'snapshot', 'created_at']),
  documentColumns('tax_filing_case_intake_submission_versions', ['handoff_id', 'tax_filing_case_id', 'rule_selection_id',
    'rule_set_version_id', 'tax_slayer_mapping_version_id', 'version_snapshot', 'created_at']),
  documentColumns('tax_filing_case_intake_rule_selection', ['id', 'tax_filing_case_id', 'sequence', 'previous_selection_id',
    'rule_set_version_id', 'tax_slayer_mapping_version_id', 'actor_user_id', 'actor_session_id', 'request_id',
    'answer_revision', 'snapshot', 'created_at']),
  documentColumns('tax_filing_case_document_version', ['id', 'tax_filing_case_id', 'uploader_user_id', 'upload_request_id',
    'document_id', 'sha256', 'size_bytes', 'content_type', 'source_binding_sha256', 'policy_sha256', 'source_metadata',
    'receipt', 'storage_reference', 'created_at']),
  documentColumns('tax_filing_case_document_current', ['tax_filing_case_id', 'document_id', 'version_id']),
  documentColumns('tax_filing_case_document_processing_attempt', ['id', 'version_id', 'source_sha256',
    'source_binding_sha256', 'attempt_number', 'policy_sha256', 'processor_id', 'lease_token', 'started_at', 'deadline_at']),
  documentColumns('tax_filing_case_document_processing_result', ['attempt_id', 'version_id', 'source_sha256',
    'source_binding_sha256', 'policy_sha256', 'processor_id', 'lease_token', 'outcome', 'reason', 'checked_at',
    'valid_until', 'provenance', 'derivative_manifest']),
]);
const financeRegistrarTables = freeze([
  ...privateRegistrarApprovalTables,
  documentColumns('tax_filing_case_client_access', ['tax_filing_case_id', 'user_id', 'revision', 'revoked_at']),
  documentColumns('tax_filing_case_reviewed_return_grant', ['id', 'case_id', 'user_id', 'scope', 'membership_revision',
    'granted_at', 'expires_at', 'revoked_at']),
  documentColumns('tax_filing_case_preparation_fee_grant', preparationFeeTables[0].select),
  documentColumns('tax_filing_case_preparation_fee_agreement', ['id', 'case_id', 'return_version_id', 'review_revision',
    'payer_user_id', 'payer_access_revision', 'terms_id', 'amount_cents', 'currency', 'accepted_at']),
  documentColumns('tax_filing_case_preparation_fee_invoice', ['id', 'agreement_id', 'provider_account_id',
    'provider_invoice_ref', 'issued_by_user_id', 'issued_at']),
  documentColumns('tax_filing_case_preparation_fee_event', ['invoice_id']),
  documentColumns('tax_filing_case_preparation_fee_evidence', financeRegistrarEvidenceColumns, true),
]);
const manualFilingRegistrarEvidenceColumns = ['id', 'case_id', 'office_id', 'lane', 'jurisdiction', 'return_version_id',
  'review_revision', 'kind', 'package_evidence_id', 'outcome', 'artifact_version_id', 'artifact_sha256',
  'authorization_reference', 'transmission_binding_id', 'source_sha256', 'custody_id', 'occurred_at', 'verified_at',
  'verified_by_user_id', 'provider_return_id', 'provider_transmission_id', 'reason_code', 'follow_up_user_id', 'due_at'];
const manualFilingRegistrarTables = freeze([
  ...privateRegistrarApprovalTables,
  { ...documentColumns('tax_filing_case_manual_filing_evidence', [...manualFilingRegistrarEvidenceColumns, 'revoked_at']),
    insert: manualFilingRegistrarEvidenceColumns },
  documentColumns('tax_filing_case_manual_filing_event', ['case_id', 'office_id', 'lane', 'jurisdiction', 'attempt_id',
    'revision', 'package_evidence_id', 'evidence_id', 'outcome', 'transmission_binding_id', 'return_version_id', 'review_revision']),
]);
const spouseInvitationTables = freeze([
  { ...documentColumns('tax_filing_case_intake_spouse_invitation', ['id', 'tax_filing_case_id', 'spouse_person_id',
    'person_binding_hash', 'issued_intake_revision', 'issued_client_access_revision', 'intended_email', 'intended_user_id',
    'token_hash', 'issued_by_user_id', 'issued_at', 'expires_at', 'accepted_by_user_id', 'accepted_at', 'revoked_by_user_id',
    'revoked_at'], true), update: ['accepted_by_user_id', 'accepted_at', 'revoked_by_user_id', 'revoked_at'] },
  documentColumns('tax_filing_case_intake_spouse_invitation_command', ['actor_user_id', 'request_id', 'actor_session_id',
    'operation', 'tax_filing_case_id', 'invitation_id', 'payload_hash', 'outcome', 'created_at'], true),
]);

/** Explicit additive capabilities. These are not a replacement for the existing
 * Web/Auth profile and are never selected by an older runtime option. */
export function getNeonDocumentProfile(profile = 'web', options = {}) {
  if (!['web', 'processor', 'operator'].includes(profile)) throw new Error('INVALID_DOCUMENT_RUNTIME_PROFILE');
  if (!options || Object.getPrototypeOf(options) !== Object.prototype
    || Object.keys(options).some(key => !['adminSelfPreparation', 'requestedPageReplacement', 'reviewedReturn',
      'practiceAuthorization', 'practiceFiling', 'spouseIntakeInvitations', 'originalDocumentExport',
      'originalDocumentExportCustody', 'fileRequests', 'manualFiling', 'preparationFees', 'preparationFeeEvidence',
      'ordinaryIntakeStaffHandoff', 'preparationQuotes'].includes(key))
    || Object.values(options).some(value => value !== undefined && typeof value !== 'boolean')) {
    throw new Error('INVALID_DOCUMENT_RUNTIME_OPTIONS');
  }
  const { adminSelfPreparation, requestedPageReplacement, reviewedReturn, practiceAuthorization, practiceFiling,
    spouseIntakeInvitations, originalDocumentExport, originalDocumentExportCustody, fileRequests,
    manualFiling, preparationFees, preparationFeeEvidence, ordinaryIntakeStaffHandoff, preparationQuotes } = options;
  if (originalDocumentExportCustody && !originalDocumentExport || preparationFeeEvidence && !preparationFees
    || profile !== 'web' && (adminSelfPreparation || reviewedReturn || practiceAuthorization || practiceFiling
    || spouseIntakeInvitations || originalDocumentExport || fileRequests || manualFiling || preparationFees
    || ordinaryIntakeStaffHandoff || preparationQuotes)
    || profile === 'processor' && requestedPageReplacement) {
    throw new Error('INVALID_DOCUMENT_RUNTIME_OPTIONS');
  }
  let selected;
  if (profile === 'web') {
    selected = [...documentSafetyTables.map(row => row.table === 'tax_filing_case_document_version'
      ? { ...row, insert: true } : row.table === 'tax_filing_case_document_current'
        ? { ...row, insert: true, update: ['version_id', 'revision', 'updated_at'] } : row),
    ...preparationReadTables.map(row => row.table === 'tax_filing_preparation_fact_review'
      ? { ...row, insert: true } : row),
    relation('tax_filing_case', ['updated_at'], false, false),
    relation('general_support_staff_access', ['updated_at'], false, false)];
  } else if (profile === 'processor') {
    selected = [relation('tax_filing_case', ['updated_at'], false, false),
      ...documentSafetyTables.filter(row => row.table !== 'tax_filing_case_document_preview_grant')
        .map(row => ['tax_filing_case_document_processing_attempt', 'tax_filing_case_document_processing_result'].includes(row.table)
          ? { ...row, insert: true } : row)];
  } else {
    // Setup is separately operated. Identities, generations, capabilities and
    // expiry are INSERT-only; subsequent grant changes are revocations only.
    selected = [...documentSafetyTables, ...preparationReadTables,
      relation('tax_filing_case_intake_review_grant', [], false, false)]
      .map(row => ({ ...row, insert: documentSetupInserts[row.table] ?? false,
        update: ['tax_filing_preparation_fact_review_grant', 'tax_filing_case_document_preview_grant',
          'tax_filing_case_intake_review_grant'].includes(row.table) ? revocationColumns
          : row.table === 'tax_filing_preparation_worker' ? ['revoked_at']
            : row.table === 'tax_filing_preparation_pickup' ? ['ended_at'] : [] }));
    selected.push({ ...relation('user', ['updated_at'], false, false), select: ['id', 'email_verified'] },
      { ...relation('staff_workspace_membership', ['updated_at'], false, false), select: ['user_id', 'role', 'state', 'revision'] },
      { ...relation('tax_filing_case', ['updated_at'], false, false), select: ['id', 'tax_year', 'workflow_state'] });
  }
  if (adminSelfPreparation) {
    selected = selected.map(row => adminSelfPreparationInserts[row.table]
      ? { ...row, insert: adminSelfPreparationInserts[row.table] } : row);
  }
  if (profile === 'web' && (adminSelfPreparation || requestedPageReplacement)) {
    selected = selected.map(row => row.table === 'tax_filing_case' ? { ...row, update: [...row.update, 'workflow_state'] } : row);
  }
  if (requestedPageReplacement) {
    if (profile === 'web') selected.push(...requestedPageTables);
    else selected = selected.map(row => row.table === 'tax_filing_preparation_fact_review_grant'
      ? { ...row, insert: [...row.insert, 'can_request_replacement'] } : row);
  }
  if (reviewedReturn) selected.push(...reviewedReturnTables);
  if (practiceAuthorization) selected.push(...practiceAuthorizationTables);
  if (practiceFiling) selected.push(...practiceFilingTables);
  else if (reviewedReturn) {
    // Return changes check for a prior filing release without full filing access.
    selected.push(documentColumns('tax_filing_case_filing_practice_event', ['case_id', 'action']));
  }
  if (spouseIntakeInvitations) selected.push(...spouseInvitationTables);
  if (originalDocumentExport) selected.push(...originalDocumentExportTables);
  if (originalDocumentExportCustody) selected.push(originalDocumentExportCustodyTable);
  if (fileRequests) selected.push(...fileRequestTables);
  if (manualFiling) selected.push(...manualFilingTables);
  if (preparationFees) selected.push(...preparationFeeTables);
  if (preparationFeeEvidence) selected.push(preparationFeeEvidenceTable);
  if (preparationQuotes) selected.push(preparationQuoteTable);
  if (ordinaryIntakeStaffHandoff) {
    selected = selected.map(row => {
      if (row.table === 'tax_filing_case') return { ...row, update: [...new Set([...row.update, 'workflow_state', 'revision'])] };
      const append = ordinaryIntakeStaffHandoffInserts[row.table];
      return append ? { ...row, insert: [...new Set([...(Array.isArray(row.insert) ? row.insert : []), ...append])] } : row;
    });
    selected.push(...ordinaryIntakeStaffHandoffTables);
  }
  const version = preparationQuotes ? 14 : ordinaryIntakeStaffHandoff ? 13 : preparationFeeEvidence ? 12
    : preparationFees ? 11 : manualFiling ? 10 : fileRequests ? 9
    : originalDocumentExportCustody ? 7 : originalDocumentExport ? 6
    : spouseIntakeInvitations ? 5 : practiceFiling ? 4
    : requestedPageReplacement || reviewedReturn || practiceAuthorization ? 3 : adminSelfPreparation ? 2 : 1;
  return freeze({ version, profile, additive: true,
    ...(adminSelfPreparation ? { adminSelfPreparation: true } : {}),
    ...(requestedPageReplacement ? { requestedPageReplacement: true } : {}),
    ...(reviewedReturn ? { reviewedReturn: true } : {}),
    ...(practiceAuthorization ? { practiceAuthorization: true } : {}),
    ...(practiceFiling ? { practiceFiling: true } : {}),
    ...(spouseIntakeInvitations ? { spouseIntakeInvitations: true } : {}),
    ...(originalDocumentExport ? { originalDocumentExport: true } : {}),
    ...(originalDocumentExportCustody ? { originalDocumentExportCustody: true } : {}),
    ...(fileRequests ? { fileRequests: true } : {}),
    ...(manualFiling ? { manualFiling: true } : {}),
    ...(preparationFees ? { preparationFees: true } : {}), tables: selected,
    ...(preparationFeeEvidence ? { preparationFeeEvidence: true } : {}),
    ...(ordinaryIntakeStaffHandoff ? { ordinaryIntakeStaffHandoff: true } : {}),
    ...(preparationQuotes ? { preparationQuotes: true } : {}),
    queue: profile === 'operator' ? null : 'producer',
    boundaries: { ...neonRuntimeBoundaries,
      schemaPrivileges: profile === 'operator' ? { public: ['USAGE'], drizzle: [] }
        : { public: ['USAGE'], application_jobs: ['USAGE'], drizzle: [] } } });
}

function documentGrantTarget(role) {
  if (typeof role !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(role)) {
    throw new Error('INVALID_RUNTIME_ROLE_IDENTIFIER');
  }
  return `"${role}"`;
}

function renderDocumentTableGrants(target, tables) {
  const columns = names => names.map(name => `"${name}"`).join(', ');
  const statements = [`GRANT USAGE ON SCHEMA "public" TO ${target}`];
  for (const row of tables) {
    const table = `"${row.schema}"."${row.table}"`;
    if (row.select === true) {
      statements.push(`GRANT SELECT${row.insert === true ? ', INSERT' : ''} ON TABLE ${table} TO ${target}`);
    } else if (row.select !== false) {
      statements.push(`GRANT SELECT (${columns(row.select)}) ON TABLE ${table} TO ${target}`);
    }
    if (Array.isArray(row.insert) && row.insert.length) {
      statements.push(`GRANT INSERT (${columns(row.insert)}) ON TABLE ${table} TO ${target}`);
    }
    if (row.update.length) statements.push(`GRANT UPDATE (${columns(row.update)}) ON TABLE ${table} TO ${target}`);
  }
  return statements;
}

/** Render only; the caller owns target verification, locks and actual changes. */
export function buildNeonDocumentGrantStatements(role, profile = 'web', options = {}) {
  const target = documentGrantTarget(role);
  const selected = getNeonDocumentProfile(profile, options);
  const statements = renderDocumentTableGrants(target, selected.tables);
  if (selected.queue) statements.push(...buildPgBossQueueGrantStatements(role, selected.queue));
  return Object.freeze(statements);
}

/** Render grants for an independently provisioned finance registrar login. */
export function buildFinanceRegistrarGrantStatements(role) {
  return Object.freeze(renderDocumentTableGrants(documentGrantTarget(role), financeRegistrarTables));
}

/** Render only for an independent, append-only office evidence registrar. */
export function buildManualFilingRegistrarGrantStatements(role) {
  return Object.freeze(renderDocumentTableGrants(documentGrantTarget(role), manualFilingRegistrarTables));
}
