// Pure candidate grant metadata/renderer. No connection, environment or CLI side
// effect. Applying these rights to a real target requires its separate release.
export const generalSupportRuntimeTables = Object.freeze([
  Object.freeze({ table: 'general_support_staff_access', select: true,
    insert: Object.freeze(['user_id', 'status', 'membership_revision', 'revision']),
    update: Object.freeze(['status', 'membership_revision', 'revision', 'updated_at']) }),
  Object.freeze({ table: 'general_support_ticket', select: true, insert: true,
    update: Object.freeze(['status', 'assignee_user_id', 'assignee_role', 'assignee_staff_revision',
      'assignee_membership_revision', 'revision', 'last_message_number', 'updated_at', 'resolved_by_user_id', 'resolved_at']) }),
  Object.freeze({ table: 'general_support_message', select: true, insert: true, update: Object.freeze([]) }),
  Object.freeze({ table: 'general_support_event', select: true, insert: true, update: Object.freeze([]) }),
]);

export function buildGeneralSupportGrantStatements(role) {
  if (typeof role !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error('INVALID_GENERAL_SUPPORT_ROLE');
  const quoted = `"${role}"`;
  const statements = [`GRANT USAGE ON SCHEMA "public" TO ${quoted}`];
  for (const row of generalSupportRuntimeTables) {
    const table = `"public"."${row.table}"`;
    statements.push(`GRANT SELECT${row.insert === true ? ', INSERT' : ''} ON TABLE ${table} TO ${quoted}`);
    if (Array.isArray(row.insert)) statements.push(`GRANT INSERT (${row.insert.map(column => `"${column}"`).join(', ')}) ON TABLE ${table} TO ${quoted}`);
    if (row.update.length) statements.push(`GRANT UPDATE (${row.update.map(column => `"${column}"`).join(', ')}) ON TABLE ${table} TO ${quoted}`);
  }
  return Object.freeze(statements);
}
