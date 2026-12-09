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
    || Object.keys(options).some(key => !['pendingSetupCancellation', 'staffWorkspace', 'intake', 'passkeyManagement', 'guidedQuestions', 'intakeSubmissions', 'intakeSpousePermissions'].includes(key))
    || Object.values(options).some(value => value !== undefined && typeof value !== 'boolean')) {
    throw new Error('INVALID_RUNTIME_PROFILE_OPTIONS');
  }
  const pendingSetupCancellation = options.pendingSetupCancellation === true;
  const staffWorkspace = options.staffWorkspace === true;
  const intake = options.intake === true;
  const passkeyManagement = options.passkeyManagement === true;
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
  return freeze({ version: intakeSpousePermissions ? 7 : intakeSubmissions ? 6 : guidedQuestions ? 5 : passkeyManagement ? 4 : intake ? 3 : staffWorkspace ? 2 : 1, status: 'candidate_for_neon_cutover',
    pendingSetupCancellation,
    ...(staffWorkspace ? { staffWorkspace: true } : {}),
    ...(intake ? { intake: true } : {}),
    ...(passkeyManagement ? { passkeyManagement: true } : {}),
    ...(guidedQuestions ? { guidedQuestions: true } : {}),
    ...(intakeSubmissions ? { intakeSubmissions: true } : {}),
    ...(intakeSpousePermissions ? { intakeSpousePermissions: true } : {}),
    tables: managed.map(row => ({ ...row,
      insert: Array.isArray(row.insert) ? [...row.insert] : row.insert, update: [...row.update],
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

const documentColumns = (table, select, append = false) => ({
  ...relation(table, [], false, append ? select : false), select,
});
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
    || Object.keys(options).some(key => key !== 'spouseIntakeInvitations')
    || Object.values(options).some(value => value !== undefined && typeof value !== 'boolean')
    || options.spouseIntakeInvitations === true && profile !== 'web') {
    throw new Error('INVALID_DOCUMENT_RUNTIME_OPTIONS');
  }
  const spouseIntakeInvitations = options.spouseIntakeInvitations === true;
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
  if (spouseIntakeInvitations) selected.push(...spouseInvitationTables);
  return freeze({ version: spouseIntakeInvitations ? 5 : 1, profile, additive: true,
    ...(spouseIntakeInvitations ? { spouseIntakeInvitations: true } : {}), tables: selected,
    queue: profile === 'operator' ? null : 'producer',
    boundaries: { ...neonRuntimeBoundaries,
      schemaPrivileges: profile === 'operator' ? { public: ['USAGE'], drizzle: [] }
        : { public: ['USAGE'], application_jobs: ['USAGE'], drizzle: [] } } });
}

/** Render only; the caller owns target verification, locks and actual changes. */
export function buildNeonDocumentGrantStatements(role, profile = 'web', options = {}) {
  if (typeof role !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(role)) {
    throw new Error('INVALID_RUNTIME_ROLE_IDENTIFIER');
  }
  const selected = getNeonDocumentProfile(profile, options);
  const target = `"${role}"`;
  const columns = names => names.map(name => `"${name}"`).join(', ');
  const statements = [`GRANT USAGE ON SCHEMA "public" TO ${target}`];
  for (const row of selected.tables) {
    const table = `"${row.schema}"."${row.table}"`;
    if (row.select === true) {
      statements.push(`GRANT SELECT${row.insert === true ? ', INSERT' : ''} ON TABLE ${table} TO ${target}`);
    } else {
      statements.push(`GRANT SELECT (${columns(row.select)}) ON TABLE ${table} TO ${target}`);
    }
    if (Array.isArray(row.insert) && row.insert.length) {
      statements.push(`GRANT INSERT (${columns(row.insert)}) ON TABLE ${table} TO ${target}`);
    }
    if (row.update.length) statements.push(`GRANT UPDATE (${columns(row.update)}) ON TABLE ${table} TO ${target}`);
  }
  if (selected.queue) statements.push(...buildPgBossQueueGrantStatements(role, selected.queue));
  return Object.freeze(statements);
}
