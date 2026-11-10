import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { userInfo } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL, URL } from 'node:url';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { inspectProvisioningTarget, provisionFounders, ProvisioningError } from './provision-founders.mjs';

const { Client } = pg;
const { Headers, Request } = globalThis;
const root = path.resolve(import.meta.dirname, '../../..');
const app = path.join(root, 'apps/web');
const appRequire = createRequire(path.join(app, 'package.json'));
const authRequire = createRequire(appRequire.resolve('better-auth'));
const { normalizeIP, createRateLimitKey } = await import(pathToFileURL(authRequire.resolve('@better-auth/core/utils/ip')));
const database = 'jambo_finance_development';
const runtimeRole = 'jambo_web_local';
const migrationRole = 'jambo_finance_migrator';
const receiptPath = path.join(root, 'docs/output/authentication-email-readiness/recovery-codes/local-0004-0007-verification.json');
const receiptHash = '5a51f09db0b6481c6116a07fee02706a5ea472b28a63ac77e241561fc9deabcd';
const caseTables = ['audit_event', 'staff_access', 'tax_filing_case',
  'tax_filing_case_client_access', 'tax_filing_case_message', 'tax_filing_case_support_grant'];
const authTables = ['account', 'passkey', 'rate_limit', 'session', 'session_reference',
  'two_factor', 'user', 'verification'];
const tags = ['0000_authentication', '0001_authentication_evidence', '0002_authenticator_version',
  '0003_session_references', '0004_case_foundation', '0005_filing_request_names',
  '0006_tax_filing_case_names', '0007_passkey_credential_uniqueness'];
const updates = { staff_access: ['updated_at'],
  tax_filing_case: ['revision', 'last_message_number', 'updated_at'],
  tax_filing_case_support_grant: ['revoked_at', 'revoked_by_user_id', 'revocation_reason'] };
const inserted = caseTables.filter((name) => name !== 'staff_access');
const ownedAccounts = new WeakSet();
const browserRuns = new WeakMap();
const quote = (value) => `"${value.replaceAll('"', '""')}"`;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const byUserId = (a, b) => a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;

export class LocalCasePreparationError extends Error {
  constructor(code) { super(code); this.name = 'LocalCasePreparationError'; this.code = code; }
}
function requireThat(value, code) { if (!value) throw new LocalCasePreparationError(code); }

const browserRoles = ['founder-1', 'founder-2', 'client', 'staff'];
const browserNativePaths = new Set(['/sign-up/email', '/sign-in/email', '/send-verification-email',
  '/email-otp/send-verification-otp', '/email-otp/verify-email',
  '/verify-email', '/sign-out', '/get-session', '/two-factor/enable', '/two-factor/get-totp-uri',
  '/two-factor/verify-totp', '/two-factor/generate-backup-codes', '/two-factor/verify-backup-code',
  '/passkey/generate-register-options', '/passkey/verify-registration',
  '/passkey/generate-authenticate-options', '/passkey/verify-authentication']);
const syntheticIp = () => `2001:db8:${randomBytes(12).toString('hex').match(/.{4}/g).join(':')}`;

export function validateSyntheticBrowserOrigin(origin) {
  let location;
  try { location = new URL(origin); } catch { throw new LocalCasePreparationError('LOOPBACK_BROWSER_ORIGIN_REQUIRED'); }
  requireThat(location.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(location.hostname)
    && location.port && !location.username && !location.password && origin === location.origin,
  'LOOPBACK_BROWSER_ORIGIN_REQUIRED');
  return origin;
}

// Pure validation for the host's request ledger. These keys choose test IPs;
// they never select a signed-in account or confer application permissions.
export function validateSyntheticBrowserNativeRequests(value) {
  requireThat(Array.isArray(value) && value.length <= 512, 'KNOWN_NATIVE_BROWSER_REQUEST_REQUIRED');
  return Object.freeze(Array.from(value, (entry) => {
    requireThat(entry && typeof entry === 'object' && !Array.isArray(entry)
      && Object.keys(entry).every((key) => ['key', 'path'].includes(key))
      && browserRoles.includes(entry.key) && typeof entry.path === 'string', 'KNOWN_NATIVE_BROWSER_REQUEST_REQUIRED');
    const endpoint = entry.path.startsWith('/api/auth/') ? entry.path.slice('/api/auth'.length) : entry.path;
    requireThat(browserNativePaths.has(endpoint), 'KNOWN_NATIVE_BROWSER_REQUEST_REQUIRED');
    return Object.freeze({ key: entry.key, path: endpoint });
  }));
}

function browserRun(run) {
  const state = browserRuns.get(run);
  requireThat(state && !state.cleaned, 'CURRENT_SYNTHETIC_BROWSER_RUN_REQUIRED');
  return state;
}

async function reportBrowserRun(state) {
  await state.onProgress(Object.freeze({ runId: state.runId, origin: state.origin,
    plannedEmails: Object.freeze(state.plan.map((person) => person.email)),
    users: Object.freeze([...state.identities].map(([key, userId]) => Object.freeze({
      key, userId, email: state.plan.find((person) => person.key === key).email }))),
    nativeRequests: Object.freeze(state.requests.map((request) => Object.freeze({ ...request }))),
    verificationRowIds: Object.freeze([...state.verification.keys()]),
    rateLimitKeys: Object.freeze([...state.rateKeys]),
  }));
}

async function recordBrowserRequest(state, key, ip, endpoint) {
  requireThat(!state.cleaning && state.requests.length < 512, 'SYNTHETIC_BROWSER_RUN_NOT_ACCEPTING_REQUESTS');
  const rateLimitKey = createRateLimitKey(normalizeIP(ip), endpoint);
  state.requests.push({ key, ip, path: endpoint });
  state.rateKeys.add(rateLimitKey);
  await reportBrowserRun(state); // Persist ownership before invoking the handler.
  return Object.freeze({ key, ip, path: endpoint, rateLimitKey });
}

export async function beginSyntheticBrowserRun({ origin, onProgress = async () => {} } = {}) {
  validateSyntheticBrowserOrigin(origin);
  requireThat(typeof onProgress === 'function', 'SYNTHETIC_PROGRESS_CALLBACK_REQUIRED');
  await runtimeUrl();
  const inspector = await administrator();
  try {
    await inspect(inspector);
    for (const table of [...authTables, ...caseTables]) requireThat(
      (await inspector.query(`SELECT NOT EXISTS(SELECT 1 FROM public.${quote(table)}) AS empty`)).rows[0].empty,
      'EMPTY_LOCAL_SYNTHETIC_START_REQUIRED');
  } finally { await inspector.end(); }
  const runId = randomUUID();
  const names = ['Synthetic Founder One (development)', 'Synthetic Founder Two (development)',
    'Synthetic Client (development)', 'Synthetic Support Staff (development)'];
  const plan = Object.freeze(browserRoles.map((key, index) => Object.freeze({ key, name: names[index],
    email: `jambo-case-${runId}-${key}@example.invalid`, ip: syntheticIp() })));
  const run = Object.freeze({ runId });
  const state = { runId, origin, plan, onProgress, identities: new Map(), registered: new Map(),
    requests: [], rateKeys: new Set(), verification: new Map(), identifiers: new Set(),
    registrationIp: syntheticIp(), founderRequestId: randomUUID(), staffRequestId: randomUUID(),
    cleaning: false, cleaned: false };
  await reportBrowserRun(state);
  browserRuns.set(run, state);
  return run;
}

export function getSyntheticBrowserPlan(run) { return browserRun(run).plan; }

export async function recordSyntheticBrowserRequest({ run, key, path: endpoint } = {}) {
  const state = browserRun(run);
  const [request] = validateSyntheticBrowserNativeRequests([{ key, path: endpoint }]);
  const person = state.plan.find((entry) => entry.key === key);
  return recordBrowserRequest(state, key, person.ip, request.path);
}

async function discoverBrowserUsers(client, state) {
  const rows = (await client.query('SELECT id,email,name,email_verified FROM public."user" WHERE email=ANY($1::text[])',
    [state.plan.map((person) => person.email)])).rows;
  for (const row of rows) {
    const planned = state.plan.find((person) => person.email === row.email);
    requireThat(!state.identities.has(planned.key) || state.identities.get(planned.key) === row.id,
      'SYNTHETIC_USER_IDENTITY_CHANGED');
    state.identities.set(planned.key, row.id);
  }
  return rows;
}

export async function observeSyntheticBrowserVerification({ run } = {}) {
  const state = browserRun(run);
  const inspector = await administrator();
  try {
    await inspect(inspector);
    const users = await discoverBrowserUsers(inspector, state);
    for (const person of users) state.identifiers.add(`email-verification-otp-${person.email}`);
    const ids = users.map((person) => person.id);
    const challenges = (await inspector.query(`SELECT identifier FROM public.verification
      WHERE value=ANY($1::text[]) AND starts_with(identifier,'2fa-')`, [ids])).rows;
    requireThat(challenges.length <= 100, 'SYNTHETIC_VERIFICATION_LIMIT');
    for (const { identifier } of challenges) {
      state.identifiers.add(identifier);
      state.identifiers.add(`2fa-attempts-${identifier}`);
      state.identifiers.add(`2fa-otp-${identifier}`);
    }
    const records = (await inspector.query('SELECT id,identifier,value FROM public.verification ORDER BY id LIMIT 513')).rows;
    requireThat(records.length <= 512, 'SYNTHETIC_VERIFICATION_LIMIT');
    for (const row of records) {
      let registration;
      try { registration = JSON.parse(row.value); } catch { /* TOTP values are plain account IDs/counters. */ }
      const ownedRegistration = registration?.type === 'registration'
        && typeof registration.expectedChallenge === 'string' && ids.includes(registration.userData?.id);
      if (state.identifiers.has(row.identifier) || ownedRegistration) state.verification.set(row.id, row.identifier);
    }
    await reportBrowserRun(state);
    return { observedVerificationCount: state.verification.size, observedUserCount: state.identities.size };
  } finally { await inspector.end(); }
}

export async function registerSyntheticBrowserSession({ run, auth, headers } = {}) {
  const state = browserRun(run);
  requireThat(!state.cleaning && auth?.api?.getSession && headers instanceof Headers
    && headers.get('origin') === state.origin && headers.get('cookie'), 'NATIVE_BROWSER_SESSION_REQUIRED');
  const requestHeaders = new Headers(headers);
  requestHeaders.set('x-forwarded-for', state.registrationIp);
  await recordBrowserRequest(state, 'session-inspection', state.registrationIp, '/get-session');
  // Native session resolution precedes all database locks/inspection.
  let current;
  try { current = await auth.api.getSession({ headers: requestHeaders,
    query: { disableCookieCache: true, disableRefresh: true } }); }
  catch { throw new LocalCasePreparationError('VERIFIED_SYNTHETIC_SESSION_REQUIRED'); }
  const planned = state.plan.find((person) => person.email === current?.user?.email);
  requireThat(planned && current.user.emailVerified === true && typeof current.user.id === 'string'
    && typeof current.session?.id === 'string' && typeof current.session.token === 'string',
  'VERIFIED_PLANNED_SYNTHETIC_SESSION_REQUIRED');
  const inspector = await administrator();
  try {
    await inspect(inspector);
    const rows = (await inspector.query(`SELECT u.id,u.email,u.name,u.email_verified,u.two_factor_enabled,
      u.authenticator_version,u.recovery_codes_version,u.recovery_codes_acknowledged_version,
      s.factor_method,s.factor_verified_at,s.expires_at > clock_timestamp() AS live,
      s.factor_verified_at <= clock_timestamp() AS factor_time_valid
      FROM public."user" u JOIN public.session s ON s.user_id=u.id
      WHERE u.id=$1 AND u.email=$2 AND s.id=$3 AND s.token=$4`,
    [current.user.id, planned.email, current.session.id, current.session.token])).rows;
    const row = rows[0];
    requireThat(rows.length === 1 && row.email_verified && row.live, 'LOCAL_NATIVE_SESSION_BINDING_REQUIRED');
    requireThat(row.two_factor_enabled && row.authenticator_version && row.recovery_codes_version
      && row.recovery_codes_acknowledged_version === row.recovery_codes_version
      && ['totp', 'passkey'].includes(row.factor_method) && row.factor_verified_at && row.factor_time_valid,
    'SYNTHETIC_BROWSER_ONBOARDING_NOT_READY');
    requireThat(!state.identities.has(planned.key) || state.identities.get(planned.key) === row.id,
      'SYNTHETIC_USER_IDENTITY_CHANGED');
    state.identities.set(planned.key, row.id);
    state.registered.set(planned.key, Object.freeze({ userId: row.id, email: row.email, name: row.name,
      ip: planned.ip, cookie: headers.get('cookie'), setCookies: Object.freeze([]) }));
    await reportBrowserRun(state);
    return Object.freeze({ key: planned.key, userId: row.id, email: row.email });
  } finally { await inspector.end(); }
}

export async function completeSyntheticBrowserRun({ run } = {}) {
  const state = browserRun(run);
  requireThat(!state.cleaning && browserRoles.every((key) => state.registered.has(key)), 'FOUR_REGISTERED_BROWSER_ACCOUNTS_REQUIRED');
  const people = browserRoles.map((key) => state.registered.get(key));
  requireThat(new Set(people.map((person) => person.userId)).size === 4, 'FOUR_REGISTERED_BROWSER_ACCOUNTS_REQUIRED');
  const inspector = await administrator();
  try {
    await inspect(inspector);
    const rows = await discoverBrowserUsers(inspector, state);
    const count = (await inspector.query('SELECT count(*)::integer AS n FROM public."user"')).rows[0].n;
    requireThat(count === 4 && rows.length === 4 && rows.every((row) => row.email_verified
      && people.some((person) => person.userId === row.id && person.email === row.email)), 'EXACT_SYNTHETIC_ACCOUNT_SET_REQUIRED');
    const accounts = Object.freeze({ runId: state.runId, founderRequestId: state.founderRequestId,
      staffRequestId: state.staffRequestId, founders: Object.freeze(people.slice(0, 2)), client: people[2], staff: people[3] });
    ownedAccounts.add(accounts);
    return accounts;
  } finally { await inspector.end(); }
}

export function validateLocalRuntimeUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new LocalCasePreparationError('EXACT_LOCAL_RUNTIME_URL_REQUIRED'); }
  requireThat(['postgres:', 'postgresql:'].includes(url.protocol)
    && url.hostname === '127.0.0.1' && url.port === '5433'
    && decodeURIComponent(url.pathname) === `/${database}`
    && decodeURIComponent(url.username) === runtimeRole && url.password
    && !url.search && !url.hash, 'EXACT_LOCAL_RUNTIME_URL_REQUIRED');
  return value;
}

async function runtimeUrl() {
  const settings = parseEnv(await readFile(path.join(app, '.env.development.local'), 'utf8'));
  return validateLocalRuntimeUrl(settings.DATABASE_URL);
}

async function connect(config) {
  const client = new Client({ ...config, connectionTimeoutMillis: 5000, query_timeout: 10000,
    application_name: 'jambo-local-tax-filing-case-preparation',
    options: '-c search_path=pg_catalog -c statement_timeout=10000 -c lock_timeout=5000' });
  client.on('error', () => {});
  await client.connect();
  return client;
}

async function administrator() {
  const client = await connect({ host: path.join(root, '.local/postgresql/socket'), port: 5433,
    user: userInfo().username, database, password: () => '', ssl: false });
  try {
    const { rows: [identity] } = await client.query(`SELECT current_database() AS database,
      current_user AS role, session_user AS login, current_setting('port') AS port,
      inet_server_addr() AS address, current_setting('data_directory') AS directory`);
    requireThat(identity.database === database && identity.role === userInfo().username
      && identity.login === identity.role && identity.port === '5433' && identity.address === null
      && await realpath(identity.directory) === await realpath(path.join(root, '.local/postgresql/data')),
    'EXACT_LOCAL_CLUSTER_REQUIRED');
    return client;
  } catch (error) { await client.end(); throw error; }
}

async function expectedHistory() {
  const journal = JSON.parse(await readFile(path.join(app, 'migrations/meta/_journal.json'), 'utf8'));
  requireThat(same(journal.entries.map((entry) => entry.tag), tags), 'EXACT_EIGHT_MIGRATIONS_REQUIRED');
  return Promise.all(journal.entries.map(async (entry) => ({
    hash: createHash('sha256').update(await readFile(path.join(app, 'migrations', `${entry.tag}.sql`))).digest('hex'),
    createdAt: String(entry.when),
  })));
}

function schemaShape(catalog) {
  return {
    relations: catalog.relations.map(({ acl, ...row }) => { void acl; return row; }),
    columns: catalog.columns.map(({ acl, ...row }) => { void acl; return row; }),
    constraints: catalog.constraints, indexes: catalog.indexes, triggers: catalog.triggers,
  };
}

async function reviewedSchema() {
  const bytes = await readFile(receiptPath);
  requireThat(createHash('sha256').update(bytes).digest('hex') === receiptHash, 'REVIEWED_LOCAL_RECEIPT_CHANGED');
  const receipt = JSON.parse(bytes);
  requireThat(receipt.after?.catalog?.triggers?.length === 0, 'REVIEWED_TRIGGER_SOURCE_REQUIRED');
  return receipt.after.catalog;
}

async function schemaSnapshot(client) {
  // pg_get_*def qualifies names according to search_path. Match the reviewed
  // receipt's public visibility; every metadata query itself stays qualified.
  const searchPath = (await client.query('SHOW search_path')).rows[0].search_path;
  await client.query("SELECT pg_catalog.set_config('search_path','public',false)");
  try {
    return {
      relations: (await client.query(`SELECT c.oid::text AS oid,c.relname AS name,c.relkind AS kind,
        pg_catalog.pg_get_userbyid(c.relowner) AS owner,c.relacl::text AS acl,
        c.relrowsecurity AS rls,c.relforcerowsecurity AS force_rls
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind IN ('r','i','S') ORDER BY c.relname`)).rows,
      columns: (await client.query(`SELECT c.relname AS table_name,a.attname AS name,
        pg_catalog.format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull AS not_null,
        a.attnum AS position,pg_catalog.pg_get_expr(d.adbin,d.adrelid) AS default_value,a.attacl::text AS acl
        FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
        WHERE n.nspname='public' AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname,a.attnum`)).rows,
      constraints: (await client.query(`SELECT c.relname AS table_name,k.conname AS name,
        pg_catalog.pg_get_constraintdef(k.oid) AS definition,k.convalidated AS validated
        FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid=k.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' ORDER BY c.relname,k.conname`)).rows,
      indexes: (await client.query(`SELECT tablename,indexname,indexdef FROM pg_catalog.pg_indexes
        WHERE schemaname='public' ORDER BY tablename,indexname`)).rows,
      triggers: (await client.query(`SELECT c.relname AS table_name,t.tgname AS name,
        pg_catalog.pg_get_triggerdef(t.oid) AS definition,pg_catalog.pg_get_functiondef(t.tgfoid) AS function_source
        FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND NOT t.tgisinternal ORDER BY c.relname,t.tgname`)).rows,
    };
  } finally { await client.query("SELECT pg_catalog.set_config('search_path',$1,false)", [searchPath]); }
}

async function inspect(client) {
  const history = (await client.query(`SELECT hash, created_at::text AS "createdAt"
    FROM drizzle.__drizzle_migrations ORDER BY created_at, id`)).rows;
  requireThat(same(history, await expectedHistory()), 'LOCAL_MIGRATION_HISTORY_CHANGED');
  const tables = (await client.query(`SELECT tablename AS name, tableowner AS owner
    FROM pg_catalog.pg_tables WHERE schemaname='public' ORDER BY tablename`)).rows;
  requireThat(same(tables.map((entry) => entry.name), [...authTables, ...caseTables].sort())
    && tables.every((entry) => entry.owner === migrationRole), 'REVIEWED_FOURTEEN_TABLES_REQUIRED');
  const { rows: [role] } = await client.query(`SELECT rolsuper, rolcreatedb, rolcreaterole,
    rolreplication, rolbypassrls, pg_catalog.pg_has_role($1,$2,'MEMBER') AS migration_member,
    pg_catalog.has_schema_privilege($1,'public','CREATE') AS schema_create,
    pg_catalog.has_database_privilege($1,current_database(),'CREATE') AS database_create
    FROM pg_catalog.pg_roles WHERE rolname=$1`, [runtimeRole, migrationRole]);
  requireThat(role && Object.values(role).every((value) => value === false), 'RESTRICTED_RUNTIME_ROLE_REQUIRED');
  const reviewed = await reviewedSchema();
  const current = await schemaSnapshot(client);
  requireThat(same(schemaShape(current), schemaShape(reviewed)), 'REVIEWED_LOCAL_SCHEMA_CHANGED');
  for (const group of ['relations', 'columns']) {
    const name = group === 'relations' ? 'name' : 'table_name';
    requireThat(same(current[group].filter((row) => authTables.includes(row[name])),
      reviewed[group].filter((row) => authTables.includes(row[name]))), 'REVIEWED_AUTH_SCHEMA_OR_PRIVILEGES_CHANGED');
  }
  return { history, tables, schemaSha256: createHash('sha256').update(JSON.stringify(schemaShape(current))).digest('hex'),
    reviewedReceiptSha256: receiptHash };
}

async function privileges(client, tables = [...authTables, ...caseTables]) {
  return (await client.query(`SELECT c.relname AS "table", a.attname AS "column",
    pg_catalog.has_column_privilege($1,c.oid,a.attnum,'SELECT') AS "select",
    pg_catalog.has_column_privilege($1,c.oid,a.attnum,'INSERT') AS "insert",
    pg_catalog.has_column_privilege($1,c.oid,a.attnum,'UPDATE') AS "update",
    pg_catalog.has_table_privilege($1,c.oid,'DELETE') AS "delete",
    pg_catalog.has_table_privilege($1,c.oid,'TRUNCATE') AS "truncate",
    pg_catalog.has_table_privilege($1,c.oid,'REFERENCES') AS "references",
    pg_catalog.has_table_privilege($1,c.oid,'TRIGGER') AS "trigger"
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    WHERE n.nspname='public' AND c.relname=ANY($2::text[]) ORDER BY c.relname,a.attnum`,
  [runtimeRole, tables])).rows;
}

function checkCasePrivileges(rows) {
  requireThat(rows.length > 0 && rows.every((row) => row.select
    && row.insert === inserted.includes(row.table)
    && row.update === (updates[row.table] ?? []).includes(row.column)
    && !row.delete && !row.truncate && !row.references && !row.trigger), 'CASE_RUNTIME_PRIVILEGES_NOT_EXACT');
}

export async function prepareLocalTaxFilingCases({ mode = 'preview' } = {}) {
  requireThat(['preview', 'apply'].includes(mode), 'INVALID_MODE');
  await runtimeUrl(); // Reject a remote or credential-less application target before any SQL.
  const client = await administrator();
  let transaction = false;
  try {
    await client.query(mode === 'preview' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    transaction = true;
    if (mode === 'apply') await client.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('jambo.local-case-preparation.v1',0))");
    const checked = await inspect(client);
    const beforePrivileges = await privileges(client);
    if (mode === 'apply') {
      // Refuse to silently bless broad existing privileges; only empty or exact
      // selected case privileges are accepted. Auth privileges are never changed.
      const beforeCases = beforePrivileges.filter((row) => caseTables.includes(row.table));
      const empty = beforeCases.every((row) => Object.entries(row)
        .filter(([key]) => !['table', 'column'].includes(key)).every(([, value]) => value === false));
      if (!empty) checkCasePrivileges(beforeCases);
      for (const table of caseTables) await client.query(`GRANT SELECT ON public.${quote(table)} TO ${quote(runtimeRole)}`);
      for (const table of inserted) await client.query(`GRANT INSERT ON public.${quote(table)} TO ${quote(runtimeRole)}`);
      for (const [table, columns] of Object.entries(updates)) {
        await client.query(`GRANT UPDATE (${columns.map(quote).join(',')}) ON public.${quote(table)} TO ${quote(runtimeRole)}`);
      }
    }
    const afterPrivileges = await privileges(client);
    requireThat(same(beforePrivileges.filter((row) => authTables.includes(row.table)),
      afterPrivileges.filter((row) => authTables.includes(row.table))), 'AUTH_PERMISSIONS_CHANGED');
    if (mode === 'apply') checkCasePrivileges(afterPrivileges.filter((row) => caseTables.includes(row.table)));
    requireThat(same(await inspect(client), checked), 'SCHEMA_OR_HISTORY_CHANGED');
    await client.query(mode === 'preview' ? 'ROLLBACK' : 'COMMIT'); transaction = false;
    return { mode, status: mode === 'preview' ? 'preview' : 'prepared', target: { database, runtimeRole, host: '127.0.0.1', port: 5433 },
      ...checked, beforePrivileges, afterPrivileges };
  } finally { if (transaction) await client.query('ROLLBACK'); await client.end(); }
}

class CookieJar {
  values = new Map();
  setCookies = new Map();
  update(response) {
    for (const cookie of response.headers.getSetCookie()) {
      const first = cookie.split(';', 1)[0]; const equal = first.indexOf('=');
      const name = first.slice(0, equal); const value = first.slice(equal + 1);
      this.setCookies.set(name, cookie);
      if (!value || /max-age=0/i.test(cookie)) this.values.delete(name); else this.values.set(name, value);
    }
  }
  header() { return [...this.values].map(([name, value]) => `${name}=${value}`).join('; '); }
}

export async function seedSyntheticAccounts({ auth, origin, takeVerificationUrl, settle = async () => {},
  onProgress = async () => {}, onNativeRequest = async () => {} }) {
  requireThat(typeof takeVerificationUrl === 'function' && auth?.handler && auth?.api?.getSession, 'CAPTURED_NATIVE_AUTH_REQUIRED');
  const location = new URL(origin);
  requireThat(location.protocol === 'http:' && location.hostname === '127.0.0.1'
    && location.port && location.pathname === '/' && !location.search && !location.hash
    && !location.username && !location.password && origin === location.origin, 'LOOPBACK_BROWSER_ORIGIN_REQUIRED');
  await runtimeUrl();
  const inspector = await administrator();
  try {
    await inspect(inspector);
    for (const table of [...authTables, ...caseTables]) {
      requireThat((await inspector.query(`SELECT NOT EXISTS(SELECT 1 FROM public.${quote(table)}) AS empty`)).rows[0].empty,
        'EMPTY_LOCAL_SYNTHETIC_START_REQUIRED');
    }
  } finally { await inspector.end(); }
  const runId = randomUUID();
  const people = [];
  const planned = [['founder-1', 'Synthetic Founder One (development)'],
    ['founder-2', 'Synthetic Founder Two (development)'], ['client', 'Synthetic Client (development)'],
    ['staff', 'Synthetic Support Staff (development)']].map(([role, name]) => ({ role, name,
    email: `jambo-case-${runId}-${role}@example.invalid` }));
  let progress = { runId, plannedEmails: planned.map((person) => person.email), users: [], nativeRequests: [] };
  await onProgress(progress); // Persist the safe recovery scope before native writes.
  try {
  for (const { name, email } of planned) {
    const password = `Synthetic-${randomBytes(24).toString('base64url')}-92!`;
    const ip = `2001:db8:${randomBytes(12).toString('hex').match(/.{4}/g).join(':')}`;
    const jar = new CookieJar();
    async function request(endpoint, body) {
      const url = endpoint instanceof URL ? endpoint : new URL(`/api/auth${endpoint}`, origin);
      const detail = { ip, path: url.pathname.slice('/api/auth'.length) };
      progress = { ...progress, nativeRequests: [...progress.nativeRequests, detail] };
      await onProgress(progress);
      await onNativeRequest(detail);
      const response = await auth.handler(new Request(url, {
        method: body === undefined ? 'GET' : 'POST', headers: { origin, cookie: jar.header(),
          'x-forwarded-for': ip, 'user-agent': 'jambo-local-tax-filing-case-browser',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
      jar.update(response); return response;
    }
    const signup = await request('/sign-up/email', { name, email, password });
    requireThat(signup.status === 200, 'SYNTHETIC_SIGNUP_NOT_CONFIRMED');
    const signupData = await signup.json();
    requireThat(typeof signupData.user?.id === 'string', 'SYNTHETIC_SIGNUP_ID_REQUIRED');
    progress = { ...progress, users: [...progress.users, { userId: signupData.user.id, email, name }] };
    await onProgress(progress);
    await settle();
    const verificationUrl = new URL(await takeVerificationUrl(email));
    requireThat(verificationUrl.origin === origin && verificationUrl.pathname === '/api/auth/verify-email'
      && verificationUrl.searchParams.get('token'), 'CAPTURED_VERIFICATION_URL_REQUIRED');
    const verified = await request(verificationUrl);
    requireThat([200, 302].includes(verified.status), 'SYNTHETIC_VERIFICATION_NOT_CONFIRMED');
    const signedIn = await request('/sign-in/email', { email, password });
    requireThat(signedIn.status === 200, 'SYNTHETIC_SIGNIN_NOT_CONFIRMED');
    const session = await auth.api.getSession({ headers: new Headers({ origin, cookie: jar.header(), 'x-forwarded-for': ip }),
      query: { disableCookieCache: true, disableRefresh: true } });
    requireThat(session?.user.email === email && session.user.emailVerified === true && session.session?.id,
      'VERIFIED_SYNTHETIC_SESSION_REQUIRED');
    people.push(Object.freeze({ userId: session.user.id, email, name, ip, cookie: jar.header(),
      setCookies: Object.freeze([...jar.setCookies.values()]) }));
  }
  const accounts = Object.freeze({ runId, founderRequestId: randomUUID(), staffRequestId: randomUUID(),
    founders: Object.freeze(people.slice(0, 2)), client: people[2], staff: people[3] });
  ownedAccounts.add(accounts);
  return accounts; // Credentials stay in the caller's memory, never CLI output.
  } catch (error) {
    // An ambiguous native result can commit before returning an error. Resolve
    // only this run's pre-recorded invalid-domain emails for private recovery.
    const recovery = await administrator();
    try {
      const rows = (await recovery.query('SELECT id AS "userId",email,name FROM public."user" WHERE email=ANY($1::text[])',
        [progress.plannedEmails])).rows;
      progress = { ...progress, users: rows, failed: true };
      await onProgress(progress);
    } finally { await recovery.end(); }
    const safe = new LocalCasePreparationError('SYNTHETIC_ACCOUNT_SETUP_NOT_CONFIRMED');
    safe.syntheticProgress = progress;
    safe.cause = error instanceof LocalCasePreparationError ? error : undefined;
    throw safe;
  }
}

export async function provisionSyntheticFounders({ accounts }) {
  requireThat(ownedAccounts.has(accounts), 'CURRENT_IN_MEMORY_SYNTHETIC_ACCOUNTS_REQUIRED');
  const admin = await administrator();
  const role = `jambo_case_operator_${randomBytes(8).toString('hex')}`;
  const password = randomBytes(36).toString('base64url');
  let created = false; let operator; let result; let failure;
  const cleanupErrors = [];
  async function cleanupStep(code, work) {
    try { await work(); } catch { cleanupErrors.push(new LocalCasePreparationError(code)); }
  }
  try {
    await inspect(admin);
    const people = [...accounts.founders, accounts.client, accounts.staff];
    const userIds = people.map((person) => person.userId);
    const rows = (await admin.query('SELECT id,email FROM public."user" ORDER BY id')).rows;
    requireThat(rows.length === 4 && rows.every((row) => userIds.includes(row.id)
      && people.some((person) => person.userId === row.id && person.email === row.email)),
    'EXACT_SYNTHETIC_ACCOUNT_SET_REQUIRED');
    // Password is generated here, restricted to base64url and never returned.
    await admin.query(`CREATE ROLE ${quote(role)} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB
      NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`); created = true;
    await admin.query(`GRANT CONNECT ON DATABASE ${quote(database)} TO ${quote(role)}`);
    await admin.query(`GRANT USAGE ON SCHEMA public,drizzle TO ${quote(role)}`);
    await admin.query(`GRANT SELECT (id,email_verified), UPDATE(updated_at) ON public."user" TO ${quote(role)}`);
    await admin.query(`GRANT SELECT, UPDATE(updated_at) ON public.staff_access TO ${quote(role)}`);
    await admin.query(`GRANT SELECT ON public.audit_event,drizzle.__drizzle_migrations TO ${quote(role)}`);
    await admin.query(`GRANT INSERT(user_id,status,can_handle_support,can_manage_support,revision)
      ON public.staff_access TO ${quote(role)}`);
    await admin.query(`GRANT INSERT(actor_kind,subject_user_id,action,request_id,revision,
      staff_status,can_handle_support,can_manage_support) ON public.audit_event TO ${quote(role)}`);
    operator = await connect({ host: '127.0.0.1', port: 5433, database, user: role,
      password: () => password, ssl: false });
    const inspected = await inspectProvisioningTarget(operator);
    const manifest = { version: 1, requestId: accounts.founderRequestId,
      founderUserIds: accounts.founders.map((person) => person.userId), target: {
        host: '127.0.0.1', port: 5433, transport: 'loopback', database, role, ...inspected,
      } };
    const preview = await provisionFounders(operator, manifest);
    requireThat(preview.status === 'ready', 'SYNTHETIC_FOUNDER_PREVIEW_REQUIRED');
    result = await provisionFounders(operator, manifest, { mode: 'apply' });
  } catch (error) {
    failure = error instanceof LocalCasePreparationError || error instanceof ProvisioningError
      ? error : new LocalCasePreparationError('SYNTHETIC_FOUNDER_PROVISIONING_FAILED');
  } finally {
    if (operator) await cleanupStep('SYNTHETIC_OPERATOR_DISCONNECT_FAILED', () => operator.end());
    if (created) {
      // A freshly generated non-owner role cannot create schema objects. Remove
      // only its explicit grants, then the temporary login itself.
      await cleanupStep('SYNTHETIC_OPERATOR_DATABASE_REVOKE_FAILED', () => admin.query(`REVOKE ALL ON DATABASE ${quote(database)} FROM ${quote(role)}`));
      await cleanupStep('SYNTHETIC_OPERATOR_SCHEMA_REVOKE_FAILED', () => admin.query(`REVOKE ALL ON SCHEMA public,drizzle FROM ${quote(role)}`));
      await cleanupStep('SYNTHETIC_OPERATOR_TABLE_REVOKE_FAILED', () => admin.query(`REVOKE ALL ON public."user",public.staff_access,public.audit_event,
        drizzle.__drizzle_migrations FROM ${quote(role)}`));
      for (const table of ['user', 'staff_access', 'audit_event']) {
        await cleanupStep('SYNTHETIC_OPERATOR_COLUMN_REVOKE_FAILED', async () => {
          const columns = (await admin.query(`SELECT attname FROM pg_catalog.pg_attribute
            WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped`, [`public.${quote(table)}`])).rows;
          await admin.query(`REVOKE ALL (${columns.map(({ attname }) => quote(attname)).join(',')})
            ON public.${quote(table)} FROM ${quote(role)}`);
        });
      }
      await cleanupStep('SYNTHETIC_OPERATOR_ROLE_DROP_FAILED', () => admin.query(`DROP ROLE ${quote(role)}`));
    }
    await cleanupStep('SYNTHETIC_ADMIN_DISCONNECT_FAILED', () => admin.end());
  }
  if (cleanupErrors.length) {
    const error = new AggregateError([...(failure ? [failure] : []), ...cleanupErrors], 'SYNTHETIC_FOUNDER_PROVISIONING_CLEANUP_FAILED');
    error.code = 'SYNTHETIC_FOUNDER_PROVISIONING_CLEANUP_FAILED'; throw error;
  }
  if (failure) throw failure;
  return result;
}

export async function approveSyntheticStaff({ accounts, auth, origin }) {
  requireThat(ownedAccounts.has(accounts), 'CURRENT_IN_MEMORY_SYNTHETIC_ACCOUNTS_REQUIRED');
  const founder = accounts.founders[0];
  const session = await auth.api.getSession({ headers: new Headers({ origin, cookie: founder.cookie }),
    query: { disableCookieCache: true, disableRefresh: true } });
  requireThat(session?.user.id === founder.userId && session.user.emailVerified === true && session.session?.id,
    'CURRENT_SYNTHETIC_FOUNDER_SESSION_REQUIRED');
  const admin = await administrator(); let started = false;
  try {
    await admin.query('BEGIN'); started = true;
    await inspect(admin);
    const people = [...accounts.founders, accounts.client, accounts.staff];
    for (const person of [...people].sort(byUserId)) {
      const row = (await admin.query('SELECT id,email,email_verified FROM public."user" WHERE id=$1 FOR NO KEY UPDATE', [person.userId])).rows[0];
      requireThat(row?.email === person.email && row.email_verified === true, 'EXACT_SYNTHETIC_ACCOUNT_SET_REQUIRED');
    }
    const native = (await admin.query(`SELECT id FROM public.session WHERE id=$1 AND user_id=$2
      AND token=$3 FOR SHARE`, [session.session.id, founder.userId, session.session.token])).rows[0];
    requireThat(native, 'CURRENT_SYNTHETIC_FOUNDER_SESSION_REQUIRED');
    const staffRows = (await admin.query(`SELECT user_id,status,can_handle_support,can_manage_support,revision
      FROM public.staff_access ORDER BY user_id COLLATE "C" FOR UPDATE`)).rows;
    requireThat(staffRows.length === 2 && staffRows.every((row) => accounts.founders.some((person) => person.userId === row.user_id)
      && row.status === 'active' && row.can_handle_support && row.can_manage_support && row.revision === 1),
    'EXACT_SYNTHETIC_FOUNDER_BOOTSTRAP_REQUIRED');
    const bootstrap = (await admin.query(`SELECT subject_user_id FROM public.audit_event
      WHERE action='staff.bootstrap' AND request_id=$1 ORDER BY subject_user_id COLLATE "C"`, [accounts.founderRequestId])).rows;
    requireThat(same(bootstrap.map((row) => row.subject_user_id), accounts.founders.map((person) => person.userId).sort()),
      'EXACT_SYNTHETIC_FOUNDER_BOOTSTRAP_REQUIRED');
    const live = (await admin.query('SELECT expires_at > clock_timestamp() AS live FROM public.session WHERE id=$1', [session.session.id])).rows[0];
    requireThat(native && live?.live, 'CURRENT_SYNTHETIC_FOUNDER_SESSION_REQUIRED');
    await admin.query(`INSERT INTO public.staff_access(user_id,status,can_handle_support,can_manage_support,revision)
      VALUES($1,'active',true,false,1)`, [accounts.staff.userId]);
    await admin.query(`INSERT INTO public.audit_event(actor_kind,actor_user_id,actor_session_id,subject_user_id,
      action,request_id,revision,staff_status,can_handle_support,can_manage_support)
      VALUES('user',$1,$2,$3,'staff.approved',$4,1,'active',true,false)`,
    [founder.userId, session.session.id, accounts.staff.userId, accounts.staffRequestId]);
    requireThat((await admin.query('SELECT expires_at > clock_timestamp() AS live FROM public.session WHERE id=$1',
      [session.session.id])).rows[0]?.live, 'CURRENT_SYNTHETIC_FOUNDER_SESSION_REQUIRED');
    await admin.query('COMMIT'); started = false;
    return { status: 'approved', syntheticStaffCount: 1, requestId: accounts.staffRequestId };
  } finally { if (started) await admin.query('ROLLBACK'); await admin.end(); }
}

export async function cleanupSyntheticAccounts({ accounts, caseIds, verificationIds = [], rateLimitKeys = [] }) {
  requireThat(ownedAccounts.has(accounts), 'CURRENT_IN_MEMORY_SYNTHETIC_ACCOUNTS_REQUIRED');
  const people = [...accounts.founders, accounts.client, accounts.staff];
  const allowedRateKeys = new Set(people.flatMap((person) => ['/sign-up/email', '/verify-email', '/sign-in/email', '/sign-out']
    .map((endpoint) => createRateLimitKey(normalizeIP(person.ip), endpoint))));
  validateCleanupScope(caseIds, verificationIds, rateLimitKeys);
  requireThat(verificationIds.length === 0 && rateLimitKeys.every((key) => allowedRateKeys.has(key)), 'OBSERVED_AUTH_CLEANUP_REQUIRED');
  return cleanupOwnedSyntheticScope({ runId: accounts.runId, people, clientUserId: accounts.client.userId,
    caseIds, rateLimitKeys, verification: new Map() });
}

function validateCleanupScope(caseIds, verificationIds, rateLimitKeys) {
  requireThat(Array.isArray(caseIds) && caseIds.length <= 20
    && new Set(caseIds).size === caseIds.length
    && caseIds.every((id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
    && [verificationIds, rateLimitKeys].every((values) => Array.isArray(values) && values.length <= 100
      && values.every((value) => typeof value === 'string' && value.length <= 1024)), 'EXACT_SYNTHETIC_CLEANUP_IDS_REQUIRED');
}

export async function cleanupSyntheticBrowserRun({ run, caseIds = [], verificationIds = [], rateLimitKeys } = {}) {
  const state = browserRun(run);
  const keys = rateLimitKeys ?? [...state.rateKeys];
  validateCleanupScope(caseIds, verificationIds, keys);
  requireThat(verificationIds.length === 0 && keys.every((key) => state.rateKeys.has(key)), 'OBSERVED_AUTH_CLEANUP_REQUIRED');
  state.cleaning = true; // The host must also stop admission and drain native requests.
  await observeSyntheticBrowserVerification({ run });
  const people = [...state.identities].map(([key, userId]) => {
    const planned = state.plan.find((person) => person.key === key);
    return { userId, email: planned.email };
  });
  const result = await cleanupOwnedSyntheticScope({ runId: state.runId, people,
    clientUserId: state.identities.get('client') ?? null, caseIds, rateLimitKeys: keys,
    verification: state.verification });
  state.cleaned = true;
  state.registered.clear();
  return result;
}

// Shared cleanup accepts an already proven scope, not a fabricated four-person
// account object. Partial, unverified browser accounts use the same row/FK guards.
async function cleanupOwnedSyntheticScope({ runId, people, clientUserId, caseIds, rateLimitKeys, verification }) {
  const userIds = people.map((person) => person.userId);
  const admin = await administrator(); let started = false;
  try {
    await admin.query('BEGIN'); started = true;
    await inspect(admin);
    for (const person of [...people].sort(byUserId)) {
      const row = (await admin.query('SELECT id,email FROM public."user" WHERE id=$1 FOR UPDATE', [person.userId])).rows[0];
      requireThat(!row || row.email === person.email, 'SYNTHETIC_USER_IDENTITY_CHANGED');
    }
    const cases = (await admin.query(`SELECT id,created_by_user_id FROM public.tax_filing_case
      WHERE id=ANY($1::uuid[]) OR created_by_user_id=ANY($2::text[]) ORDER BY id FOR UPDATE`, [caseIds, userIds])).rows;
    requireThat(cases.every((row) => caseIds.includes(row.id) && row.created_by_user_id === clientUserId),
      'UNTRACKED_SYNTHETIC_CASE_REFERENCE');
    const participants = (await admin.query(`SELECT user_id AS id FROM public.tax_filing_case_client_access
      WHERE tax_filing_case_id=ANY($1::uuid[])
      UNION SELECT staff_user_id FROM public.tax_filing_case_support_grant WHERE tax_filing_case_id=ANY($1::uuid[])
      UNION SELECT granted_by_user_id FROM public.tax_filing_case_client_access WHERE tax_filing_case_id=ANY($1::uuid[])
      UNION SELECT revoked_by_user_id FROM public.tax_filing_case_client_access WHERE tax_filing_case_id=ANY($1::uuid[]) AND revoked_by_user_id IS NOT NULL
      UNION SELECT granted_by_user_id FROM public.tax_filing_case_support_grant WHERE tax_filing_case_id=ANY($1::uuid[])
      UNION SELECT revoked_by_user_id FROM public.tax_filing_case_support_grant WHERE tax_filing_case_id=ANY($1::uuid[]) AND revoked_by_user_id IS NOT NULL
      UNION SELECT author_user_id FROM public.tax_filing_case_message WHERE tax_filing_case_id=ANY($1::uuid[])`, [caseIds])).rows;
    requireThat(participants.every((row) => userIds.includes(row.id)), 'EXTERNAL_SYNTHETIC_CASE_PARTICIPANT');
    const audits = (await admin.query(`SELECT actor_user_id,subject_user_id,tax_filing_case_id FROM public.audit_event
      WHERE actor_user_id=ANY($1::text[]) OR subject_user_id=ANY($1::text[]) OR tax_filing_case_id=ANY($2::uuid[])`, [userIds, caseIds])).rows;
    requireThat(audits.every((row) => (!row.actor_user_id || userIds.includes(row.actor_user_id))
      && (!row.subject_user_id || userIds.includes(row.subject_user_id))
      && (!row.tax_filing_case_id || caseIds.includes(row.tax_filing_case_id))), 'EXTERNAL_SYNTHETIC_AUDIT_REFERENCE');
    const verificationRows = (await admin.query('SELECT id,identifier FROM public.verification WHERE id=ANY($1::text[]) FOR UPDATE',
      [[...verification.keys()]])).rows;
    requireThat(verificationRows.every((row) => verification.get(row.id) === row.identifier), 'OBSERVED_AUTH_CLEANUP_REQUIRED');
    const deleted = {};
    deleted.audit_event = (await admin.query(`DELETE FROM public.audit_event WHERE actor_user_id=ANY($1::text[])
      OR subject_user_id=ANY($1::text[]) OR tax_filing_case_id=ANY($2::uuid[])`, [userIds, caseIds])).rowCount;
    for (const table of ['tax_filing_case_message', 'tax_filing_case_support_grant', 'tax_filing_case_client_access']) {
      deleted[table] = (await admin.query(`DELETE FROM public.${quote(table)} WHERE tax_filing_case_id=ANY($1::uuid[])`, [caseIds])).rowCount;
    }
    deleted.tax_filing_case = (await admin.query('DELETE FROM public.tax_filing_case WHERE id=ANY($1::uuid[])', [caseIds])).rowCount;
    deleted.staff_access = (await admin.query('DELETE FROM public.staff_access WHERE user_id=ANY($1::text[])', [userIds])).rowCount;
    deleted.session_reference = (await admin.query('DELETE FROM public.session_reference WHERE user_id=ANY($1::text[])', [userIds])).rowCount;
    deleted.user = (await admin.query('DELETE FROM public."user" WHERE id=ANY($1::text[])', [userIds])).rowCount;
    deleted.verification = (await admin.query('DELETE FROM public.verification WHERE id=ANY($1::text[])',
      [[...verification.keys()]])).rowCount;
    deleted.rate_limit = (await admin.query('DELETE FROM public.rate_limit WHERE key=ANY($1::text[])', [rateLimitKeys])).rowCount;
    await admin.query('COMMIT'); started = false;
    return { status: 'cleaned', runId, deleted };
  } finally { if (started) await admin.query('ROLLBACK'); await admin.end(); }
}

export async function main(args = process.argv.slice(2)) {
  try {
    requireThat(args.length <= 1 && (!args.length || ['--preview', '--apply', '--help'].includes(args[0])), 'INVALID_ARGUMENTS');
    if (args[0] === '--help') {
      process.stdout.write('Usage: node scripts/prepare-local-tax-filing-cases.mjs [--preview | --apply]\nPreview is read-only. Apply adds exact local case runtime permissions; it creates no accounts or migrations.\n'); return 0;
    }
    const report = await prepareLocalTaxFilingCases({ mode: args[0] === '--apply' ? 'apply' : 'preview' });
    process.stdout.write(`${JSON.stringify(report)}\n`); return 0;
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ code: error instanceof LocalCasePreparationError ? error.code : 'LOCAL_PREPARATION_NOT_CONFIRMED' })}\n`);
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main();
