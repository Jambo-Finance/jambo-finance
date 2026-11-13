// Operator-only activation. Never imported by an application route or startup.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { parseEnv } from 'node:util';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { connectDevelopmentRole, readDevelopmentCredentials, readPrivateDevelopmentFile } from './apply-neon-development.mjs';
import { readNeonEffectivePrivileges, readPortableNeonSchema, reviewedMigrationHistory } from './preflight-neon-founders.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const runtimeRole = 'jambo_web', ownerRole = 'jambo_migration_owner';
const host = 'ep-weathered-frog-bd5x875k.c-8.us-east-2.aws.neon.tech';
const columns = ['id', 'name', 'public_key', 'user_id', 'credential_id', 'counter',
  'device_type', 'backed_up', 'transports', 'created_at', 'aaguid'];
class PasskeyPermissionError extends Error {
  constructor(code, options) { super(code, options); this.name = 'PasskeyPermissionError'; }
}
const check = (value, code) => { if (!value) throw new PasskeyPermissionError(code); };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const equal = (actual, expected, code) => { check(digest(actual) === digest(expected), code); };
const sorted = rows => rows.toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

export const passkeyPermissionStatements = Object.freeze([
  'GRANT UPDATE ("name") ON TABLE "public"."passkey" TO "jambo_web"',
  'GRANT DELETE ON TABLE "public"."passkey" TO "jambo_web"',
]);

export function parsePasskeyPermissionArguments(args) {
  check(Array.isArray(args), 'INVALID_PASSKEY_PERMISSION_ARGUMENTS');
  if (args.length === 0) return { apply: false, help: false };
  if (args.length === 1 && args[0] === '--apply') return { apply: true, help: false };
  if (args.length === 1 && args[0] === '--help') return { apply: false, help: true };
  throw new PasskeyPermissionError('INVALID_PASSKEY_PERMISSION_ARGUMENTS');
}

/** Metadata only plus row-version aggregates: no credential or account bodies. */
export async function readPasskeyPermissionState(client) {
  const identity = (await client.query(`SELECT current_database() AS database,current_user AS role,
    session_user AS login,current_setting('server_version_num')::int AS version`)).rows[0];
  const roles = (await client.query(`SELECT rolname,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,
    EXISTS(SELECT 1 FROM pg_roles other WHERE other.rolname<>r.rolname AND pg_has_role(r.oid,other.oid,'MEMBER')) AS membership,
    pg_has_role(r.oid,(SELECT datdba FROM pg_database WHERE datname=current_database()),'MEMBER') AS database_owner,
    has_database_privilege(r.oid,current_database(),'CREATE') AS database_create,
    has_database_privilege(r.oid,current_database(),'TEMP') AS database_temp
    FROM pg_roles r WHERE rolname=$1`, [runtimeRole])).rows[0];
  const schema = await readPortableNeonSchema(client);
  const effective = await readNeonEffectivePrivileges(client, runtimeRole, 18);
  const relations = (await client.query(`SELECT n.nspname||'.'||c.relname AS relation,
    pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname IN ('public','drizzle') AND c.relkind IN ('r','p','v','m','f','S') ORDER BY 1`)).rows;
  const acls = sorted((await client.query(`SELECT n.nspname||'.'||c.relname AS relation,
    ''::text AS column,pg_get_userbyid(a.grantor) AS grantor,a.grantee::text AS grantee,
    a.privilege_type AS privilege,a.is_grantable AS grantable FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace CROSS JOIN LATERAL aclexplode(c.relacl) a
    WHERE n.nspname IN ('public','drizzle')
    UNION ALL SELECT n.nspname||'.'||c.relname,p.attname,pg_get_userbyid(a.grantor),a.grantee::text,
    a.privilege_type,a.is_grantable FROM pg_attribute p JOIN pg_class c ON c.oid=p.attrelid
    JOIN pg_namespace n ON n.oid=c.relnamespace CROSS JOIN LATERAL aclexplode(p.attacl) a
    WHERE n.nspname IN ('public','drizzle') AND p.attnum>0 AND NOT p.attisdropped`)).rows);
  const runtimeOid = (await client.query('SELECT oid::text AS oid FROM pg_roles WHERE rolname=$1', [runtimeRole])).rows[0]?.oid;
  const other = (await client.query(`SELECT
    (SELECT json_agg(json_build_object('name',nspname,'owner',nspowner,'acl',nspacl::text) ORDER BY nspname)
      FROM pg_namespace WHERE nspname IN ('public','drizzle')) AS schemas,
    (SELECT datacl::text FROM pg_database WHERE datname=current_database()) AS database_acl,
    (SELECT json_agg(json_build_object('owner',defaclrole,'schema',defaclnamespace,'type',defaclobjtype,'acl',defaclacl::text)
      ORDER BY oid) FROM pg_default_acl) AS defaults,
    EXISTS(SELECT 1 FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
      WHERE a.grantee IN (0,$1::oid)) AS future_grants,
    EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname IN ('public','drizzle') AND p.prosecdef AND has_function_privilege($1::oid,p.oid,'EXECUTE')) AS security_definer
    `, [runtimeOid])).rows[0];
  const history = (await client.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
  const records = {};
  // REPEATABLE READ holds one visibility snapshot without locking account rows.
  // Own accidental writes would be visible; concurrent legitimate work is separate.
  for (const table of ['user', 'account', 'two_factor', 'passkey', 'staff_access', 'staff_workspace_membership']) {
    records[table] = (await client.query(`SELECT count(*)::text AS count,
      md5(COALESCE(string_agg(tableoid::text||':'||ctid::text||':'||xmin::text,',' ORDER BY ctid),'')) AS versions
      FROM public."${table}"`)).rows[0];
  }
  return { identity, roles, schema, effective, relations, acls, runtimeOid, other, history, records };
}

export function assertPasskeyPermissionState(state, { history } = {}) {
  check(state.identity?.database === 'neondb' && state.identity.role === ownerRole
    && state.identity.login === ownerRole && Math.floor(state.identity.version / 10000) === 18, 'WRONG_PASSKEY_PERMISSION_TARGET');
  check(state.roles?.rolname === runtimeRole && state.roles.rolcanlogin === true
    && ['rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls','membership',
      'database_owner','database_create','database_temp'].every(key => state.roles[key] === false), 'UNSAFE_PASSKEY_RUNTIME_ROLE');
  check(typeof state.runtimeOid === 'string' && /^\d+$/.test(state.runtimeOid), 'INVALID_PASSKEY_RUNTIME_OID');
  check(state.relations.find(row => row.relation === 'public.passkey')?.owner === ownerRole
    && state.relations.every(row => row.owner !== runtimeRole), 'UNSAFE_PASSKEY_TABLE_OWNER');
  const table = state.schema.tables.find(row => row.schema === 'public' && row.name === 'passkey');
  equal(table?.columns.map(row => row.name), columns, 'UNEXPECTED_PASSKEY_SCHEMA');
  check(table?.rls === false && table.forceRls === false && table.triggers.length === 0, 'UNEXPECTED_PASSKEY_POLICY');
  check(state.effective.schemas.some(row => row.schema === 'public' && row.usage && !row.create)
    && state.effective.schemas.every(row => !row.create && (row.schema !== 'drizzle' || !row.usage)), 'UNSAFE_PASSKEY_SCHEMA_ACCESS');
  check(state.effective.columns.every(row => ['references','selectGrant','insertGrant','updateGrant',
    'referencesGrant','truncate','trigger','maintain'].every(key => row[key] === false))
    && state.effective.sequences.every(row => !row.select && !row.update && !row.usage), 'UNSAFE_PASSKEY_OBJECT_ACCESS');
  check(state.acls.every(row => row.grantee !== '0' && (row.grantee !== state.runtimeOid || !row.grantable)) && !state.other.future_grants
    && !state.other.security_definer, 'UNSAFE_PASSKEY_INHERITED_ACCESS');
  if (history) equal(state.history, history, 'UNEXPECTED_PASSKEY_MIGRATION_HISTORY');
  const keys = state.effective.columns.filter(row => row.relation === 'public.passkey');
  equal(keys.map(row => row.column).toSorted(), columns.toSorted(), 'INCOMPLETE_PASSKEY_PRIVILEGES');
  check(keys.every(row => row.select === true && row.insert === true
    && (row.column === 'counter' ? row.update === true : row.column === 'name' || row.update === false)), 'UNSAFE_PASSKEY_COLUMN_ACCESS');
  const rename = keys.find(row => row.column === 'name').update;
  const removal = keys.every(row => row.delete === true);
  check(keys.every(row => row.delete === removal) && rename === removal, 'PARTIAL_PASSKEY_PERMISSIONS');
  return rename ? 'active' : 'pending';
}

export function expectedPasskeyPermissionState(before) {
  const next = globalThis.structuredClone(before);
  for (const row of next.effective.columns.filter(row => row.relation === 'public.passkey')) {
    row.delete = true;
    if (row.column === 'name') row.update = true;
  }
  for (const [column, privilege] of [['name', 'UPDATE'], ['', 'DELETE']]) {
    const entry = { relation: 'public.passkey', column, grantor: ownerRole,
      grantee: before.runtimeOid, privilege, grantable: false };
    if (!next.acls.some(row => digest(row) === digest(entry))) next.acls.push(entry);
  }
  next.acls = sorted(next.acls);
  return next;
}

/** Injection is for isolated tests; CLI always uses the real metadata reader. */
export async function runPasskeyPermissionChange(client, { apply = false, inspect = readPasskeyPermissionState, history } = {}) {
  check(typeof apply === 'boolean', 'INVALID_PASSKEY_PERMISSION_MODE');
  let transaction = false, committing = false;
  try {
    await client.query(`BEGIN ISOLATION LEVEL REPEATABLE READ${apply ? '' : ' READ ONLY'}`); transaction = true;
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '20s'");
    check((await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended('jambo-finance.neon.passkey-permissions.v1',0)) AS locked")).rows[0]?.locked === true,
      'PASSKEY_PERMISSION_WRITER_BUSY');
    const before = await inspect(client);
    const previous = assertPasskeyPermissionState(before, { history });
    const receipt = { status: previous, mode: apply ? 'apply' : 'preview', grants: 0,
      schemaSha256: digest(before.schema), historySha256: digest(before.history), accountRecordsPreserved: true,
      recordCounts: Object.fromEntries(Object.entries(before.records).map(([table, record]) => [table, record.count])) };
    if (!apply || previous === 'active') { await client.query('ROLLBACK'); transaction = false; return receipt; }
    for (const statement of passkeyPermissionStatements) await client.query(statement);
    const after = await inspect(client);
    check(assertPasskeyPermissionState(after, { history }) === 'active', 'PASSKEY_PERMISSIONS_NOT_ACTIVE');
    equal(after, expectedPasskeyPermissionState(before), 'UNEXPECTED_PASSKEY_PERMISSION_DELTA');
    committing = true;
    await client.query('COMMIT'); transaction = false; committing = false;
    return { ...receipt, status: 'active', grants: 2, exactDeltaVerified: true };
  } catch (error) {
    if (transaction) await client.query('ROLLBACK').catch(() => {});
    if (committing) throw new PasskeyPermissionError('PASSKEY_PERMISSION_COMMIT_UNCONFIRMED', { cause: error });
    throw error;
  }
}

export async function loadPasskeyPermissionInputs() {
  const credentials = await readDevelopmentCredentials(path.join(root, '.env.neon-development-roles.json'));
  const context = JSON.parse(await readFile(path.join(root, '.neon'), 'utf8'));
  check(context.orgId === 'org-fancy-hat-95722375' && context.projectId === credentials.projectId
    && context.branch === 'development', 'WRONG_PASSKEY_PERMISSION_CONTEXT');
  const environment = parseEnv(await readPrivateDevelopmentFile(path.join(root, 'apps/web/.env.development.local')));
  const url = new URL(environment.DATABASE_URL);
  check(['postgres:', 'postgresql:'].includes(url.protocol) && (!url.port || url.port === '5432')
    && url.hostname === host.replace('.', '-pooler.') && url.pathname === '/neondb' && !url.hash
    && decodeURIComponent(url.username) === runtimeRole
    && decodeURIComponent(url.password) === credentials.passwords[runtimeRole]
    && [...url.searchParams.keys()].every(key => ['sslmode','channel_binding'].includes(key))
    && new Set(url.searchParams.keys()).size === [...url.searchParams.keys()].length
    && ['require','verify-full'].includes(url.searchParams.get('sslmode'))
    && (!url.searchParams.has('channel_binding') || url.searchParams.get('channel_binding') === 'require'), 'WRONG_PASSKEY_RUNTIME_CONFIGURATION');
  return credentials;
}

export async function main(args = process.argv.slice(2)) {
  let owner, runtime, phase = 'INPUTS', committed = false;
  try {
    const options = parsePasskeyPermissionArguments(args);
    if (options.help) {
      process.stdout.write('Usage: node scripts/passkey-permissions.mjs [--apply]\nDefault: read-only preview of existing development Neon; --apply adds only passkey name UPDATE and DELETE.\n'); return 0;
    }
    check(!Object.keys(process.env).some(name => /^PG(?:HOST|HOSTADDR|PORT|USER|PASSWORD|DATABASE|OPTIONS|SERVICE|SERVICEFILE|SSLMODE|SSLCERT|SSLKEY|SSLROOTCERT)$/.test(name)), 'AMBIENT_POSTGRES_OVERRIDE');
    const credentials = await loadPasskeyPermissionInputs();
    const history = await reviewedMigrationHistory();
    phase = 'OWNER_PREFLIGHT'; owner = await connectDevelopmentRole(ownerRole, credentials.passwords[ownerRole]);
    const result = await runPasskeyPermissionChange(owner, { apply: options.apply, history });
    committed = result.grants === 2;
    phase = 'RUNTIME_VERIFICATION'; runtime = await connectDevelopmentRole(runtimeRole, credentials.passwords[runtimeRole], { pooled: true });
    await runtime.query('BEGIN READ ONLY');
    const rights = (await runtime.query(`SELECT current_user AS role,
      has_column_privilege(current_user,'public.passkey','name','UPDATE') AS rename,
      has_column_privilege(current_user,'public.passkey','counter','UPDATE') AS counter,
      has_table_privilege(current_user,'public.passkey','DELETE') AS removal,
      has_table_privilege(current_user,'public.passkey','UPDATE') AS broad_update`)).rows[0];
    check(rights.role === runtimeRole && rights.counter && !rights.broad_update
      && rights.rename === (result.status === 'active') && rights.removal === rights.rename, 'PASSKEY_RUNTIME_VERIFICATION_FAILED');
    await runtime.query('ROLLBACK');
    phase = 'FINAL_OWNER_VERIFICATION';
    const final = await runPasskeyPermissionChange(owner, { history });
    check(final.status === result.status && final.schemaSha256 === result.schemaSha256
      && final.historySha256 === result.historySha256, 'PASSKEY_POST_COMMIT_VERIFICATION_FAILED');
    process.stdout.write(`${JSON.stringify({ ...result, runtimeRole, rights, runtimeTlsVerified: true,
      schemaAndHistoryUnchanged: true, postCommitVerified: true, noAccountOrPasskeyWrites: true })}\n`); return 0;
  } catch (error) {
    // Only fixed codes: never serialize driver errors, SQL parameters or URLs.
    const code = error instanceof PasskeyPermissionError ? error.message
      : typeof error?.code === 'string' && /^[A-Z0-9]{5}$/.test(error.code) ? error.code : 'PASSKEY_PERMISSION_CHECK_FAILED';
    process.stderr.write(`${JSON.stringify({ status: 'failed', phase, code, committed,
      inspectBeforeRetry: committed || code === 'PASSKEY_PERMISSION_COMMIT_UNCONFIRMED' })}\n`); return 1;
  } finally { await Promise.allSettled([runtime, owner].filter(Boolean).map(client => client.end())); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main();
