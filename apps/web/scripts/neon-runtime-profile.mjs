// Reviewed candidate data and a pure SQL renderer. No CLI, connection, environment,
// filesystem, application runtime or migration side effect is imported here.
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
function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
freeze(tables);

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
    || Object.keys(options).some(key => key !== 'pendingSetupCancellation')
    || options.pendingSetupCancellation !== undefined && typeof options.pendingSetupCancellation !== 'boolean') {
    throw new Error('INVALID_RUNTIME_PROFILE_OPTIONS');
  }
  const pendingSetupCancellation = options.pendingSetupCancellation === true;
  return freeze({ version: 1, status: 'candidate_for_neon_cutover',
    pendingSetupCancellation,
    tables: tables.map(row => ({ ...row, update: [...row.update],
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
    const rights = ['SELECT', ...(row.insert ? ['INSERT'] : []), ...(row.delete ? ['DELETE'] : [])];
    statements.push(`GRANT ${rights.join(', ')} ON TABLE ${name} TO ${quotedRole}`);
    if (row.update.length) {
      statements.push(`GRANT UPDATE (${row.update.map(column => `"${column}"`).join(', ')}) ON TABLE ${name} TO ${quotedRole}`);
    }
  }
  return Object.freeze(statements);
}
