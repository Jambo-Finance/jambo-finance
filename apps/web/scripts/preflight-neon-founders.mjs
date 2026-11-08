// Release preparation only. No application import, migration, account or GRANT path.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { TextDecoder } from 'node:util';
import pg from 'pg';
import { assertVerifiedPostgresTls, inspectProvisioningTarget } from './provision-founders.mjs';

const { Client } = pg;
const app = fileURLToPath(new URL('../', import.meta.url));
const hashPattern = /^[0-9a-f]{64}$/;
const identifierPattern = /^[a-z_][a-z0-9_]{0,62}$/;
const tableKey = (row) => `${row.schema}.${row.name}`;
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export class NeonPreflightError extends Error {
  constructor(code) { super(code); this.name = 'NeonPreflightError'; this.code = code; }
}
function requireThat(condition, code = 'INVALID_NEON_PLAN') { if (!condition) throw new NeonPreflightError(code); }
function record(value, keys) {
  requireThat(value && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)));
  return value;
}
function text(value, maximum = 256) {
  requireThat(typeof value === 'string' && value.length > 0 && value.trim() === value
    && !value.includes('\0') && value === value.toWellFormed() && Buffer.byteLength(value) <= maximum);
  return value;
}
function identifier(value) { requireThat(typeof value === 'string' && identifierPattern.test(value)); return value; }
function hash(value) { requireThat(typeof value === 'string' && hashPattern.test(value)); return value; }
function immutable(value) {
  if (value && typeof value === 'object') { for (const item of Object.values(value)) immutable(item); Object.freeze(value); }
  return value;
}
function history(value) {
  requireThat(Array.isArray(value) && value.length > 0 && value.length <= 128);
  const rows = value.map((row) => {
    record(row, ['hash', 'createdAt']);
    requireThat(typeof row.createdAt === 'string' && /^[1-9][0-9]{0,18}$/.test(row.createdAt)
      && BigInt(row.createdAt) <= 9223372036854775807n);
    return { hash: hash(row.hash), createdAt: row.createdAt };
  });
  requireThat(new Set(rows.map((row) => row.hash)).size === rows.length
    && rows.every((row, index) => !index || BigInt(row.createdAt) > BigInt(rows[index - 1].createdAt)));
  return rows;
}

export function validateNeonFounderPlan(value) {
  record(value, ['version', 'mapping', 'target', 'roles', 'postgresMajor', 'schema', 'history', 'runtimePrivilegesSha256']);
  requireThat(value.version === 1 && Number.isInteger(value.postgresMajor)
    && value.postgresMajor >= 16 && value.postgresMajor <= 30);
  record(value.mapping, ['projectId', 'branchId', 'region', 'endpointId']);
  const mapping = Object.fromEntries(Object.entries(value.mapping).map(([key, item]) => [key, text(item, 128)]));
  requireThat(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(mapping.projectId)
    && /^br-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(mapping.branchId)
    && /^ep-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(mapping.endpointId)
    && !mapping.endpointId.endsWith('-pooler') && /^(aws|azure)-[a-z0-9-]+$/.test(mapping.region));
  record(value.target, ['host', 'port', 'database']);
  const host = text(value.target.host, 253);
  const [cloud, ...region] = mapping.region.split('-');
  const suffix = `.${region.join('-')}.${cloud}.neon.tech`;
  const prefix = host.slice(0, -suffix.length);
  requireThat(host.endsWith(suffix) && (prefix === mapping.endpointId
    || new RegExp(`^${mapping.endpointId.replaceAll('-', '\\-')}\\.c-[0-9]+$`).test(prefix))
    && !host.includes('-pooler.') && value.target.port === 5432);
  const target = { host, port: 5432, database: identifier(value.target.database) };
  record(value.roles, ['operator', 'runtime', 'migration']);
  const roles = Object.fromEntries(Object.entries(value.roles).map(([key, item]) => [key, identifier(item)]));
  requireThat(new Set(Object.values(roles)).size === 3);
  record(value.schema, ['path', 'sha256', 'owners']);
  requireThat(path.isAbsolute(text(value.schema.path, 4096)));
  requireThat(value.schema.owners && Object.getPrototypeOf(value.schema.owners) === Object.prototype
    && Object.keys(value.schema.owners).length > 0 && Object.keys(value.schema.owners).length <= 128);
  const owners = Object.fromEntries(Object.entries(value.schema.owners).sort(([a], [b]) => a.localeCompare(b)).map(([key, owner]) => {
    requireThat(/^(public|drizzle)\.[a-z_][a-z0-9_]{0,62}$/.test(key)); return [key, identifier(owner)];
  }));
  return immutable({ version: 1, mapping, target, roles, postgresMajor: value.postgresMajor,
    schema: { path: value.schema.path, sha256: hash(value.schema.sha256), owners },
    history: history(value.history), runtimePrivilegesSha256: hash(value.runtimePrivilegesSha256) });
}

export function validatePortableNeonSchema(value) {
  record(value, ['version', 'tables']);
  requireThat(value.version === 1 && Array.isArray(value.tables) && value.tables.length > 0 && value.tables.length <= 128);
  const tables = value.tables.map((row) => {
    record(row, ['schema', 'name', 'kind', 'rls', 'forceRls', 'columns', 'constraints', 'indexes', 'triggers']);
    requireThat(['public', 'drizzle'].includes(row.schema) && row.kind === 'r' && row.rls === false && row.forceRls === false);
    const result = { schema: row.schema, name: identifier(row.name), kind: 'r', rls: false, forceRls: false };
    for (const [key, fields] of Object.entries({
      columns: ['name', 'type', 'notNull', 'default', 'identity', 'generated'],
      constraints: ['name', 'definition', 'validated'], indexes: ['name', 'definition', 'valid', 'ready'],
      triggers: ['name', 'definition', 'function'],
    })) {
      requireThat(Array.isArray(row[key]) && row[key].length <= 1024 && (key !== 'columns' || row[key].length));
      result[key] = row[key].map((entry) => {
        record(entry, fields);
        requireThat(typeof entry.name === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(entry.name));
        for (const field of fields) {
          if (['notNull', 'validated', 'valid', 'ready'].includes(field)) requireThat(typeof entry[field] === 'boolean');
          else if (['identity', 'generated'].includes(field)) requireThat(typeof entry[field] === 'string' && entry[field].length <= 1);
          else if (field === 'default' && entry[field] === null) continue;
          else if (field === 'function') requireThat(typeof entry[field] === 'string' && entry[field].trim().length > 0
            && !entry[field].includes('\0') && Buffer.byteLength(entry[field]) <= 65536);
          else text(entry[field], field === 'name' ? 63 : 65536);
        }
        if (key === 'constraints') requireThat(entry.validated, 'UNVALIDATED_SCHEMA');
        if (key === 'indexes') requireThat(entry.valid && entry.ready, 'INVALID_INDEX');
        return Object.fromEntries(fields.map((field) => [field, entry[field]]));
      });
      requireThat(new Set(result[key].map((entry) => entry.name)).size === result[key].length);
      if (key !== 'columns') result[key].sort((a, b) => a.name.localeCompare(b.name));
    }
    return result;
  }).sort((a, b) => tableKey(a).localeCompare(tableKey(b)));
  requireThat(new Set(tables.map(tableKey)).size === tables.length);
  const names = new Set(tables.map(tableKey));
  for (const key of ['public.user', 'public.staff_access', 'public.audit_event', 'drizzle.__drizzle_migrations']) {
    requireThat(names.has(key), 'REQUIRED_SCHEMA_MISSING');
  }
  return immutable({ version: 1, tables });
}

async function privateJson(filename, maximum) {
  let handle;
  try {
    handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    requireThat(stat.isFile() && (stat.mode & 0o077) === 0
      && (!process.getuid || stat.uid === process.getuid()) && stat.size <= maximum, 'PRIVATE_REVIEW_FILE_REQUIRED');
    const bytes = Buffer.alloc(maximum + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    requireThat(bytesRead <= maximum, 'REVIEW_FILE_TOO_LARGE');
    const content = bytes.subarray(0, bytesRead);
    return { bytes: content, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content)) };
  } catch (error) {
    if (error instanceof NeonPreflightError) throw error;
    throw new NeonPreflightError('REVIEW_FILE_UNAVAILABLE');
  } finally { await handle?.close(); }
}

export async function readNeonFounderPlan(filename) {
  const plan = validateNeonFounderPlan((await privateJson(filename, 65536)).value);
  const receipt = await privateJson(plan.schema.path, 524288);
  requireThat(createHash('sha256').update(receipt.bytes).digest('hex') === plan.schema.sha256, 'REVIEWED_SCHEMA_FILE_CHANGED');
  const schema = validatePortableNeonSchema(receipt.value);
  requireThat(JSON.stringify(schema.tables.map(tableKey)) === JSON.stringify(Object.keys(plan.schema.owners).sort()), 'REVIEWED_OWNER_COMPOSITION_CHANGED');
  return { plan, schema };
}

export async function reviewedMigrationHistory(directory = path.join(app, 'migrations')) {
  const journal = JSON.parse(await readFile(path.join(directory, 'meta/_journal.json'), 'utf8'));
  requireThat(Array.isArray(journal.entries) && journal.entries.length > 0 && journal.entries.length <= 128, 'INVALID_RELEASE_JOURNAL');
  const rows = [];
  for (const [index, entry] of journal.entries.entries()) {
    requireThat(entry.idx === index && /^[0-9]{4}_[a-z0-9_]+$/.test(entry.tag)
      && Number.isSafeInteger(entry.when) && entry.when > 0, 'INVALID_RELEASE_JOURNAL');
    rows.push({ hash: createHash('sha256').update(await readFile(path.join(directory, `${entry.tag}.sql`))).digest('hex'), createdAt: String(entry.when) });
  }
  return history(rows);
}

export function buildNeonClientConfig(value, passwordProvider) {
  const plan = validateNeonFounderPlan(value);
  requireThat(typeof passwordProvider === 'function', 'DEDICATED_PASSWORD_REQUIRED');
  return { host: plan.target.host, port: plan.target.port, database: plan.target.database, user: plan.roles.operator,
    password: async () => { const value = await passwordProvider(); requireThat(typeof value === 'string' && value.length > 0, 'DEDICATED_PASSWORD_REQUIRED'); return value; },
    ssl: { rejectUnauthorized: true }, enableChannelBinding: true, client_encoding: 'UTF8',
    options: '-c search_path=pg_catalog', connectionTimeoutMillis: 5000, query_timeout: 10000,
    application_name: 'jambo-finance-neon-founder-preflight' };
}

// Caller owns the dedicated connection/transaction. No OIDs, owners, ACLs or
// account data enter this portable physical shape; owners/rights are checked apart.
export async function readPortableNeonSchema(client) {
  const { rows } = await client.query(`SELECT n.nspname AS schema,c.relname AS name,c.relkind AS kind,
    c.relrowsecurity AS rls,c.relforcerowsecurity AS "forceRls",
    COALESCE((SELECT json_agg(json_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod),
      'notNull',a.attnotnull,'default',pg_get_expr(d.adbin,d.adrelid),'identity',a.attidentity,'generated',a.attgenerated) ORDER BY a.attnum)
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
      WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped),'[]'::json) AS columns,
    COALESCE((SELECT json_agg(json_build_object('name',k.conname,'definition',pg_get_constraintdef(k.oid),
      'validated',k.convalidated) ORDER BY k.conname) FROM pg_constraint k WHERE k.conrelid=c.oid),'[]'::json) AS constraints,
    COALESCE((SELECT json_agg(json_build_object('name',ci.relname,'definition',pg_get_indexdef(i.indexrelid),
      'valid',i.indisvalid,'ready',i.indisready) ORDER BY ci.relname)
      FROM pg_index i JOIN pg_class ci ON ci.oid=i.indexrelid WHERE i.indrelid=c.oid),'[]'::json) AS indexes,
    COALESCE((SELECT json_agg(json_build_object('name',t.tgname,'definition',pg_get_triggerdef(t.oid),
      'function',pg_get_functiondef(t.tgfoid)) ORDER BY t.tgname)
      FROM pg_trigger t WHERE t.tgrelid=c.oid AND NOT t.tgisinternal),'[]'::json) AS triggers
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname IN ('public','drizzle') AND c.relkind IN ('r','p','v','m','f') ORDER BY n.nspname,c.relname`);
  return validatePortableNeonSchema({ version: 1, tables: rows });
}

export async function readNeonEffectivePrivileges(client, role, major) {
  identifier(role);
  const { rows } = await client.query(`SELECT n.nspname||'.'||c.relname AS relation,a.attname AS column,
    has_column_privilege($1,c.oid,a.attnum,'SELECT') AS select,
    has_column_privilege($1,c.oid,a.attnum,'INSERT') AS insert,
    has_column_privilege($1,c.oid,a.attnum,'UPDATE') AS update,
    has_column_privilege($1,c.oid,a.attnum,'REFERENCES') AS references,
    has_column_privilege($1,c.oid,a.attnum,'SELECT WITH GRANT OPTION') AS "selectGrant",
    has_column_privilege($1,c.oid,a.attnum,'INSERT WITH GRANT OPTION') AS "insertGrant",
    has_column_privilege($1,c.oid,a.attnum,'UPDATE WITH GRANT OPTION') AS "updateGrant",
    has_column_privilege($1,c.oid,a.attnum,'REFERENCES WITH GRANT OPTION') AS "referencesGrant",
    has_table_privilege($1,c.oid,'DELETE') AS delete,has_table_privilege($1,c.oid,'TRUNCATE') AS truncate,
    has_table_privilege($1,c.oid,'TRIGGER') AS trigger,${major >= 17 ? "has_table_privilege($1,c.oid,'MAINTAIN')" : 'false'} AS maintain
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    WHERE n.nspname IN ('public','drizzle') AND c.relkind IN ('r','p','v','m','f') ORDER BY n.nspname,c.relname,a.attnum`, [role]);
  const schemas = (await client.query(`SELECT nspname AS schema,has_schema_privilege($1,oid,'USAGE') AS usage,
    has_schema_privilege($1,oid,'CREATE') AS create FROM pg_namespace WHERE nspname IN ('public','drizzle') ORDER BY nspname`, [role])).rows;
  const sequences = (await client.query(`SELECT n.nspname||'.'||c.relname AS relation,
    has_sequence_privilege($1,c.oid,'SELECT') AS select,has_sequence_privilege($1,c.oid,'UPDATE') AS update,
    has_sequence_privilege($1,c.oid,'USAGE') AS usage
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname IN ('public','drizzle') AND c.relkind='S' ORDER BY n.nspname,c.relname`, [role])).rows;
  return { columns: rows, schemas, sequences };
}

function checkOperatorPrivileges(profile) {
  const inserts = { 'public.staff_access': ['user_id','status','can_handle_support','can_manage_support','revision'],
    'public.audit_event': ['actor_kind','subject_user_id','action','request_id','revision','staff_status','can_handle_support','can_manage_support'] };
  const readable = new Set(['public.staff_access','public.audit_event','drizzle.__drizzle_migrations']);
  requireThat(profile.columns.every((row) => row.select === (readable.has(row.relation)
    || row.relation === 'public.user' && ['id','email_verified'].includes(row.column))
    && row.insert === (inserts[row.relation] ?? []).includes(row.column)
    && row.update === (['public.user','public.staff_access'].includes(row.relation) && row.column === 'updated_at')
    && ['references','selectGrant','insertGrant','updateGrant','referencesGrant','delete','truncate','trigger','maintain'].every((key) => !row[key]))
    && profile.schemas.every((row) => row.usage && !row.create)
    && profile.sequences.every((row) => !row.select && !row.update && !row.usage), 'UNSAFE_OPERATOR_PRIVILEGES');
}

async function checkRolesAndPublic(client, plan) {
  requireThat((await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [plan.roles.migration])).rowCount === 1,
    'NEON_MIGRATION_ROLE_MISSING');
  for (const role of [plan.roles.operator, plan.roles.runtime]) {
    const { rows: [row] } = await client.query(`SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,
      NOT rolcanlogin AS login_disabled,COALESCE(rolvaliduntil<=clock_timestamp(),false) AS password_expired,
      pg_has_role($1,(SELECT datdba FROM pg_database WHERE datname=current_database()),'MEMBER') AS database_owner,
      has_database_privilege($1,current_database(),'CREATE') AS database_create,
      EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname<>$1 AND pg_has_role($1,r.oid,'MEMBER')) AS membership,
      EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname IN ('public','drizzle') AND pg_has_role($1,c.relowner,'MEMBER')) AS relation_owner,
      EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspname IN ('public','drizzle')
        AND (pg_has_role($1,n.nspowner,'MEMBER') OR has_schema_privilege($1,n.oid,'CREATE'))) AS schema_owner
      FROM pg_roles WHERE rolname=$1`, [role]);
    requireThat(row && Object.values(row).every((value) => value === false), 'UNSAFE_NEON_ROLE');
  }
  const { rows: [publicRights] } = await client.query(`SELECT
    EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      CROSS JOIN LATERAL aclexplode(c.relacl) p WHERE n.nspname IN ('public','drizzle') AND p.grantee=0) AS relations,
    EXISTS(SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      CROSS JOIN LATERAL aclexplode(a.attacl) p WHERE n.nspname IN ('public','drizzle') AND p.grantee=0) AS columns,
    EXISTS(SELECT 1 FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) p
      WHERE n.nspname IN ('public','drizzle') AND p.grantee=0 AND p.privilege_type='CREATE') AS schema_create,
    EXISTS(SELECT 1 FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) p
      WHERE (d.defaclnamespace=0 OR d.defaclnamespace IN (SELECT oid FROM pg_namespace WHERE nspname IN ('public','drizzle')))
      AND p.grantee=0 AND d.defaclobjtype IN ('r','S')) AS defaults,
    EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname IN ('public','drizzle') AND p.prosecdef) AS definer_functions`);
  requireThat(Object.values(publicRights).every((value) => value === false), 'UNREVIEWED_PUBLIC_OR_DEFINER_ACCESS');
}

export async function inspectNeonFounderTarget(client, value, expectedValue) {
  const plan = validateNeonFounderPlan(value);
  const expected = validatePortableNeonSchema(expectedValue);
  requireThat(client instanceof Client && client.host === plan.target.host && Number(client.port) === plan.target.port
    && client.database === plan.target.database && client.user === plan.roles.operator, 'WRONG_NEON_TARGET');
  try { assertVerifiedPostgresTls(client, plan.target.host); }
  catch { throw new NeonPreflightError('VERIFIED_NEON_TLS_REQUIRED'); }
  let started = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); started = true;
    await client.query('SET LOCAL search_path=pg_catalog');
    await client.query("SET LOCAL statement_timeout='5s'");
    const { rows: [identity] } = await client.query(`SELECT current_database() AS database,current_user AS role,session_user AS login,
      current_setting('server_version_num')::integer AS version,
      COALESCE((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS "backendTls"`);
    requireThat(identity.database === plan.target.database && identity.role === plan.roles.operator
      && identity.login === plan.roles.operator && Math.floor(identity.version / 10000) === plan.postgresMajor, 'WRONG_NEON_IDENTITY');
    const actual = await readPortableNeonSchema(client).catch((error) => {
      if (error instanceof NeonPreflightError) throw new NeonPreflightError('NEON_SCHEMA_CHANGED');
      throw error;
    });
    requireThat(JSON.stringify(actual) === JSON.stringify(expected), 'NEON_SCHEMA_CHANGED');
    const owners = (await client.query(`SELECT n.nspname||'.'||c.relname AS name,pg_get_userbyid(c.relowner) AS owner
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('public','drizzle') AND c.relkind IN ('r','p','v','m','f') ORDER BY n.nspname,c.relname`)).rows;
    requireThat(JSON.stringify(Object.fromEntries(owners.map(({ name, owner }) => [name, owner])))
      === JSON.stringify(plan.schema.owners), 'NEON_OWNERS_CHANGED');
    const actualHistory = (await client.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY created_at,id LIMIT 129')).rows;
    requireThat(JSON.stringify(actualHistory) === JSON.stringify(plan.history), 'NEON_HISTORY_CHANGED');
    await checkRolesAndPublic(client, plan);
    checkOperatorPrivileges(await readNeonEffectivePrivileges(client, plan.roles.operator, plan.postgresMajor));
    const runtime = await readNeonEffectivePrivileges(client, plan.roles.runtime, plan.postgresMajor);
    requireThat(runtime.schemas.every((row) => !row.create) && digest(runtime) === plan.runtimePrivilegesSha256, 'NEON_RUNTIME_PRIVILEGES_CHANGED');
    await client.query('ROLLBACK'); started = false;
    // The existing provisioner remains the bootstrap schema/history authority.
    // Its separate read-only inspection is evidence for later review, not an
    // automatically approved founder manifest or an atomic reservation.
    const bootstrap = await inspectProvisioningTarget(client);
    requireThat(JSON.stringify(bootstrap.history) === JSON.stringify(plan.history), 'NEON_HISTORY_CHANGED');
    return { status: 'read_only_preflight_passed', mapping: plan.mapping, target: plan.target,
      roles: plan.roles, postgresMajor: plan.postgresMajor, tableCount: actual.tables.length,
      portableSchemaSha256: digest(actual), runtimePrivilegesSha256: digest(runtime),
      bootstrapSchemaFingerprint: bootstrap.schemaFingerprint, backendTls: identity.backendTls,
      founderAccounts: 'not_evaluated', permissionsGranted: false };
  } catch (error) {
    if (error instanceof NeonPreflightError) throw error;
    throw new NeonPreflightError('NEON_INSPECTION_NOT_CONFIRMED');
  } finally { if (started) await client.query('ROLLBACK').catch(() => {}); }
}

export function parseNeonPreflightArguments(args) {
  if (!args.length || args.length === 1 && args[0] === '--help') return { help: true };
  let planPath, connect = false;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--plan' && !planPath && args[index + 1] && !args[index + 1].startsWith('--')) planPath = args[++index];
    else if (args[index] === '--connect' && !connect) connect = true;
    else throw new NeonPreflightError('INVALID_PREFLIGHT_ARGUMENTS');
  }
  requireThat(planPath, 'PRIVATE_NEON_PLAN_REQUIRED'); return { planPath, connect };
}

export async function main(args = process.argv.slice(2), environment = process.env) {
  let client;
  try {
    const options = parseNeonPreflightArguments(args);
    if (options.help) {
      process.stdout.write('Usage: node scripts/preflight-neon-founders.mjs --plan PATH [--connect]\nDefault validates private reviewed inputs offline; --connect inspects read-only. No apply mode.\n'); return 0;
    }
    const { plan, schema } = await readNeonFounderPlan(options.planPath);
    requireThat(JSON.stringify(await reviewedMigrationHistory()) === JSON.stringify(plan.history), 'RELEASE_HISTORY_DIFFERS');
    if (!options.connect) {
      process.stdout.write(`${JSON.stringify({ status: 'offline_plan_valid', mapping: plan.mapping, target: plan.target,
        roles: plan.roles, tableCount: schema.tables.length, connected: false, permissionsGranted: false })}\n`); return 0;
    }
    requireThat(typeof environment.NEON_FOUNDER_PREFLIGHT_PASSWORD === 'string'
      && environment.NEON_FOUNDER_PREFLIGHT_PASSWORD.length > 0, 'DEDICATED_PASSWORD_REQUIRED');
    client = new Client(buildNeonClientConfig(plan, () => environment.NEON_FOUNDER_PREFLIGHT_PASSWORD));
    client.on('error', () => {});
    await client.connect();
    process.stdout.write(`${JSON.stringify(await inspectNeonFounderTarget(client, plan, schema))}\n`); return 0;
  } catch (error) {
    const code = error instanceof NeonPreflightError ? error.code : 'NEON_PREFLIGHT_NOT_CONFIRMED';
    process.stderr.write(`${JSON.stringify({ code })}\n`); return 1;
  } finally { if (client) await client.end().catch(() => {}); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main();
