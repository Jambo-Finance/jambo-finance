// Operator permission plan only. Importing this file never connects, creates a
// role, reads credentials or applies a grant. Runtime rights live separately in
// neon-runtime-profile.mjs and must not be used by the operator.
const selections = [
  ['public', 'user', ['id', 'email_verified', 'two_factor_enabled', 'authenticator_version',
    'recovery_codes_version', 'recovery_codes_acknowledged_version']],
  ['public', 'two_factor', ['user_id', 'verified']],
  ['public', 'staff_access', ['user_id', 'status', 'can_handle_support', 'can_manage_support']],
  ['public', 'audit_event', ['subject_user_id', 'actor_kind', 'actor_user_id', 'actor_session_id',
    'tax_filing_case_id', 'resource_id', 'previous_revision', 'revision', 'staff_status',
    'can_handle_support', 'can_manage_support', 'grant_kind', 'message_number', 'request_id', 'action']],
  ['public', 'staff_workspace_membership', ['user_id', 'role', 'state', 'revision']],
  ['public', 'staff_workspace_event', ['actor_kind', 'actor_user_id', 'actor_session_id',
    'operator_role', 'target_user_id', 'action', 'request_id', 'payload_hash', 'resource_id', 'revision', 'reason']],
  ['public', 'staff_workspace_invitation', ['id']],
  ['public', 'staff_workspace_admin_removal', ['id']],
  ['drizzle', '__drizzle_migrations', ['id', 'hash', 'created_at']],
];
const inserts = [
  ['staff_workspace_membership', ['user_id', 'role', 'state', 'revision']],
  ['staff_workspace_event', ['actor_kind', 'operator_role', 'target_user_id', 'action',
    'request_id', 'payload_hash', 'resource_id', 'revision']],
];
function identifier(value) {
  if (typeof value !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(value)) {
    throw new Error('INVALID_WORKSPACE_OPERATOR_ROLE');
  }
  return `"${value}"`;
}
const columns = names => names.map(identifier).join(', ');

/** A fresh, separately restricted operator role is required. These additive
 * statements cannot remove unsafe existing/inherited privileges; provisioning
 * independently rejects those before writing. previewOnly emits SELECT only. */
export function buildWorkspaceOperatorGrantStatements(role, options = {}) {
  if (!options || Object.getPrototypeOf(options) !== Object.prototype
    || Object.keys(options).some(key => key !== 'previewOnly')
    || options.previewOnly !== undefined && typeof options.previewOnly !== 'boolean') {
    throw new Error('INVALID_WORKSPACE_OPERATOR_OPTIONS');
  }
  const previewOnly = options.previewOnly === true;
  const target = identifier(role);
  const statements = [`GRANT USAGE ON SCHEMA "public", "drizzle" TO ${target}`];
  for (const [schema, table, names] of selections) {
    statements.push(`GRANT SELECT (${columns(names)}) ON TABLE ${identifier(schema)}.${identifier(table)} TO ${target}`);
  }
  if (!previewOnly) {
    for (const table of ['user', 'staff_access', 'staff_workspace_membership']) {
      statements.push(`GRANT UPDATE ("updated_at") ON TABLE "public".${identifier(table)} TO ${target}`);
    }
    for (const [table, names] of inserts) {
      statements.push(`GRANT INSERT (${columns(names)}) ON TABLE "public".${identifier(table)} TO ${target}`);
    }
  }
  return Object.freeze(statements);
}
