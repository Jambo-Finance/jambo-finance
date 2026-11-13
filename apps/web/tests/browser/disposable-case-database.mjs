// Trusted local test infrastructure only. No application route imports this file.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { inspectProvisioningTarget, provisionFounders, validateManifest } from '../../scripts/provision-founders.mjs';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { createFixture, taxFilingCaseTables } from '../database/fixture.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const { Client, Pool } = require('pg');
const { drizzle } = require('drizzle-orm/node-postgres');
const { migrate } = require('drizzle-orm/node-postgres/migrator');
const { readMigrationFiles } = require('drizzle-orm/migrator');
const { generateDrizzleJson, generateMigration } = require('drizzle-kit/api');
const typescript = require('typescript');
const handles = new WeakMap();
const roles = Object.freeze({
  runtime: 'case_browser_runtime', migration: 'case_browser_migrator', operator: 'case_browser_founder_operator',
});
const quote = (name) => `"${name.replaceAll('"', '""')}"`;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

export class DisposableCaseDatabaseError extends Error {
  constructor(code) { super(code); this.name = 'DisposableCaseDatabaseError'; this.code = code; }
}
function requireThat(value, code) { if (!value) throw new DisposableCaseDatabaseError(code); }
function entryFor(handle, { closing = false } = {}) {
  const entry = handle && typeof handle === 'object' ? handles.get(handle) : undefined;
  requireThat(entry, 'DISPOSABLE_CASE_HANDLE_REQUIRED');
  if (!closing) requireThat(entry.available, 'DISPOSABLE_CASE_HANDLE_CLOSED');
  return entry;
}

// Load only the repository's current Drizzle configuration and its selected
// trusted schema modules. This deliberately does not load .env or app startup.
async function reviewedComposition() {
  const sources = new Map();
  async function source(filename) {
    const bytes = await readFile(filename);
    sources.set(filename, bytes);
    return bytes.toString('utf8');
  }
  function execute(text, filename, load) {
    const compiled = typescript.transpileModule(text, { fileName: filename, compilerOptions: {
      module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022,
    } }).outputText;
    const compiledModule = { exports: {} };
    new Function('require', 'module', 'exports', compiled)(load, compiledModule, compiledModule.exports);
    return compiledModule.exports;
  }
  const configPath = path.join(app, 'drizzle.config.ts');
  const config = execute(await source(configPath), configPath, (name) => {
    assert.equal(name, 'drizzle-kit', 'Only the trusted defineConfig import is needed.');
    return { defineConfig: (value) => value };
  }).default;
  requireThat(config?.dialect === 'postgresql' && Array.isArray(config.schema) && config.schema.length > 0,
    'DISPOSABLE_CASE_SCHEMA_CONFIG_REQUIRED');
  const compiledSources = new Map();
  const schemaDirectory = path.join(app, 'src/database');
  const mailDeliverySchema = path.resolve(app, '../../packages/mail/src/delivery-schema.ts');
  for (const relative of config.schema) {
    requireThat(typeof relative === 'string', 'DISPOSABLE_CASE_SCHEMA_CONFIG_REQUIRED');
    const filename = path.resolve(app, relative);
    requireThat((path.dirname(filename) === schemaDirectory && filename.endsWith('.ts'))
      || (relative === '../../packages/mail/src/delivery-schema.ts' && filename === mailDeliverySchema),
      'DISPOSABLE_CASE_SCHEMA_CONFIG_REQUIRED');
    compiledSources.set(filename, await source(filename));
  }
  const loaded = new Map();
  function loadSchema(filename) {
    if (loaded.has(filename)) return loaded.get(filename);
    requireThat(compiledSources.has(filename), 'DISPOSABLE_CASE_SCHEMA_IMPORT_NOT_SELECTED');
    const result = execute(compiledSources.get(filename), filename, (name) => name.startsWith('.')
      ? loadSchema(path.resolve(path.dirname(filename), `${name}.ts`)) : require(name));
    loaded.set(filename, result);
    return result;
  }
  const exports = Object.assign({}, ...[...compiledSources.keys()].map(loadSchema));
  const current = generateDrizzleJson(exports);
  const folder = path.join(app, 'migrations');
  const journalPath = path.join(folder, 'meta/_journal.json');
  const journal = JSON.parse(await source(journalPath));
  requireThat(journal.dialect === 'postgresql' && Array.isArray(journal.entries)
    && journal.entries.length > 0 && journal.entries.length <= 128, 'DISPOSABLE_CASE_MIGRATION_JOURNAL_REQUIRED');
  let previous;
  const files = new Map();
  for (const [index, item] of journal.entries.entries()) {
    requireThat(item.idx === index && typeof item.tag === 'string'
      && new RegExp(`^${String(index).padStart(4, '0')}_[a-z0-9_]+$`).test(item.tag)
      && Number.isSafeInteger(item.when) && item.when > (journal.entries[index - 1]?.when ?? 0),
    'DISPOSABLE_CASE_MIGRATION_JOURNAL_REQUIRED');
    const sqlPath = path.join(folder, `${item.tag}.sql`);
    await source(sqlPath);
    files.set(`${item.tag}.sql`, sources.get(sqlPath));
    const snapshotPath = path.join(folder, 'meta', `${String(index).padStart(4, '0')}_snapshot.json`);
    const snapshot = JSON.parse(await source(snapshotPath));
    requireThat(snapshot.dialect === 'postgresql' && (!previous || snapshot.prevId === previous.id),
      'DISPOSABLE_CASE_SNAPSHOT_CHAIN_REQUIRED');
    previous = snapshot;
  }
  const drift = await generateMigration(previous, current);
  requireThat(drift.length === 0, 'DISPOSABLE_CASE_CURRENT_SCHEMA_NOT_MIGRATED');
  const tables = Object.keys(current.tables).map((key) => {
    requireThat(key.startsWith('public.'), 'DISPOSABLE_CASE_PUBLIC_SCHEMA_REQUIRED');
    return key.slice('public.'.length);
  }).sort();
  requireThat(taxFilingCaseTables.every((name) => tables.includes(name)), 'DISPOSABLE_CASE_TABLES_REQUIRED');
  return { sources, files, journal, tables };
}

async function unchanged(composition) {
  for (const [filename, bytes] of composition.sources) {
    requireThat(hash(await readFile(filename)) === hash(bytes), 'DISPOSABLE_CASE_SOURCE_CHANGED');
  }
}

function connection(entry, role) {
  return { host: entry.fixture.directory, port: entry.fixture.pool.options.port,
    user: role, database: 'postgres', password: () => '', ssl: false,
    connectionTimeoutMillis: 5_000, statement_timeout: 10_000, query_timeout: 15_000,
    options: '-c search_path=public', application_name: 'jambo-disposable-case-browser' };
}

async function assertIdentity(client, entry, role) {
  const { rows: [identity] } = await client.query(`SELECT current_user AS role, session_user AS login,
    current_database() AS database, inet_server_addr() AS address,
    current_setting('port')::int AS port, pg_postmaster_start_time()::text AS started`);
  requireThat(identity?.role === role && identity.login === role && identity.database === 'postgres'
    && identity.address === null && identity.port === entry.fixture.pool.options.port
    && identity.started === entry.identity.started, 'DISPOSABLE_CASE_CONNECTION_IDENTITY_REQUIRED');
}

function assertSocketTarget(client, entry, role) {
  // Validate parsed pg settings before connect: environment fallbacks or URL
  // parsing must never turn the generated runtime URL into a TCP connection.
  requireThat(client.host === entry.fixture.directory && Number(client.port) === entry.fixture.pool.options.port
    && client.database === 'postgres' && client.user === role && client.ssl === false,
  'DISPOSABLE_CASE_SOCKET_TARGET_REQUIRED');
}

async function closeEntry(entry) {
  if (entry.closed) return;
  if (entry.closing) return entry.closing;
  entry.available = false;
  entry.closing = (async () => {
    let timer;
    const connections = [...entry.connections]; entry.connections.clear();
    let connectionFailure;
    try {
      const results = await Promise.race([
        Promise.allSettled(connections.map((client) => client.end())),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Disposable connections did not drain.')), 3_000); }),
      ]);
      const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
      if (errors.length) connectionFailure = new AggregateError(errors, 'Disposable connection cleanup failed.');
    } catch (error) { connectionFailure = error; }
    finally { clearTimeout(timer); }
    // Independent stop always runs, including when an auxiliary pool failed.
    await entry.fixture.close(); entry.closed = true;
    if (connectionFailure) throw connectionFailure;
  })();
  try { await entry.closing; } finally { entry.closing = undefined; }
}

/** Creates only a private socket-only cluster. No URL or existing DB is accepted. */
export async function createDisposableCaseDatabase(...args) {
  requireThat(args.length === 0, 'DISPOSABLE_CASE_OPTIONS_NOT_SUPPORTED');
  return createDatabase('fixture-lifecycle');
}

/** Fresh role, exact proposed runtime grants. No existing target is accepted. */
export async function createDisposableRestrictedCaseDatabase(...args) {
  const options = args[0];
  requireThat(args.length === 0 || (args.length === 1 && options
    && Object.getPrototypeOf(options) === Object.prototype && Object.keys(options).length === 1
    && options.workspace === true), 'DISPOSABLE_CASE_OPTIONS_NOT_SUPPORTED');
  return createDatabase('restricted', options?.workspace === true);
}

async function createDatabase(runtimeProfile, workspacePolicy = false) {
  const composition = await reviewedComposition();
  await unchanged(composition);
  const fixture = await createFixture({ schema: 'empty' });
  const entry = { fixture, composition, connections: new Set(), available: false, closed: false };
  try {
    const { rows: [identity] } = await fixture.pool.query(`SELECT current_user AS role, session_user AS login,
      current_database() AS database, inet_server_addr() AS address,
      current_setting('data_directory') AS directory, pg_postmaster_start_time()::text AS started,
      current_setting('server_version_num')::int AS "serverVersionNum"`);
    requireThat(identity?.role === 'tax_filing_case_schema_fixture' && identity.login === identity.role
      && identity.database === 'postgres' && identity.address === null
      && await realpath(identity.directory) === await realpath(path.join(fixture.directory, 'data')),
    'DISPOSABLE_CASE_OWNER_IDENTITY_REQUIRED');
    entry.identity = identity;
    await unchanged(composition); // Identity and source checks precede every setup DDL batch.
    const owner = fixture.pool;
    await owner.query('REVOKE ALL ON DATABASE postgres FROM PUBLIC');
    await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    for (const role of Object.values(roles)) {
      await owner.query(`CREATE ROLE ${quote(role)} LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
      await owner.query(`GRANT CONNECT ON DATABASE postgres TO ${quote(role)}`);
      await owner.query(`GRANT USAGE ON SCHEMA public TO ${quote(role)}`);
    }
    await owner.query(`GRANT CREATE ON DATABASE postgres TO ${quote(roles.migration)}`);
    await owner.query(`GRANT CREATE ON SCHEMA public TO ${quote(roles.migration)}`);
    const frozenFolder = path.join(fixture.directory, 'reviewed-migrations');
    await mkdir(path.join(frozenFolder, 'meta'), { recursive: true });
    await writeFile(path.join(frozenFolder, 'meta/_journal.json'), JSON.stringify(composition.journal));
    for (const [name, bytes] of composition.files) await writeFile(path.join(frozenFolder, name), bytes);
    const migrationPool = new Pool({ ...connection(entry, roles.migration), max: 1 });
    entry.connections.add(migrationPool);
    await assertIdentity(migrationPool, entry, roles.migration);
    await migrate(drizzle({ client: migrationPool }), { migrationsFolder: frozenFolder });
    const expected = readMigrationFiles({ migrationsFolder: frozenFolder }).map((item) => ({
      hash: item.hash, createdAt: String(item.folderMillis),
    }));
    const history = (await owner.query(`SELECT hash,created_at::text AS "createdAt"
      FROM drizzle.__drizzle_migrations ORDER BY id`)).rows;
    assert.deepEqual(history, expected, 'Actual saved migration history must match every frozen input.');
    await migrate(drizzle({ client: migrationPool }), { migrationsFolder: frozenFolder });
    assert.deepEqual((await owner.query(`SELECT hash,created_at::text AS "createdAt"
      FROM drizzle.__drizzle_migrations ORDER BY id`)).rows, history, 'Migration rerun must be a no-op.');
    const tables = (await owner.query(`SELECT tablename AS name,tableowner AS owner
      FROM pg_catalog.pg_tables WHERE schemaname='public' ORDER BY tablename`)).rows;
    assert.deepEqual(tables.map((table) => table.name), composition.tables);
    requireThat(tables.every((table) => table.owner === roles.migration), 'DISPOSABLE_CASE_MIGRATION_OWNERSHIP_REQUIRED');
    await migrationPool.end(); entry.connections.delete(migrationPool);

    if (runtimeProfile !== 'fixture-lifecycle') {
      // The role is fresh: no earlier broad fixture grants can conceal a missing
      // permission. This branch never changes credentials or permissions in Neon.
      for (const statement of buildNeonRuntimeGrantStatements(roles.runtime)) await owner.query(statement);
      if (workspacePolicy) await owner.query(`GRANT SELECT ON public.staff_workspace_membership TO ${quote(roles.runtime)}`);
    } else {
      // Legacy fixture lifecycle permissions remain available for unrelated
      // browser tests. They are not the release or restricted-acceptance profile.
      for (const table of composition.tables.filter((name) => !taxFilingCaseTables.includes(name))) {
        const rights = table === 'session_reference' ? 'SELECT,INSERT' : 'SELECT,INSERT,UPDATE,DELETE';
        await owner.query(`GRANT ${rights} ON public.${quote(table)} TO ${quote(roles.runtime)}`);
      }
      for (const table of taxFilingCaseTables) await owner.query(`GRANT SELECT ON public.${quote(table)} TO ${quote(roles.runtime)}`);
      await owner.query(`GRANT UPDATE(updated_at) ON public.staff_access TO ${quote(roles.runtime)}`);
      await owner.query(`GRANT UPDATE(revision,last_message_number,updated_at) ON public.tax_filing_case TO ${quote(roles.runtime)}`);
      await owner.query(`GRANT UPDATE(revoked_at,revoked_by_user_id,revocation_reason)
        ON public.tax_filing_case_support_grant TO ${quote(roles.runtime)}`);
      for (const table of taxFilingCaseTables.filter((name) => name !== 'staff_access')) {
        await owner.query(`GRANT INSERT ON public.${quote(table)} TO ${quote(roles.runtime)}`);
      }
    }
    await owner.query(`GRANT USAGE ON SCHEMA drizzle TO ${quote(roles.operator)}`);
    await owner.query(`GRANT SELECT(id,email_verified),UPDATE(updated_at) ON public."user" TO ${quote(roles.operator)}`);
    await owner.query(`GRANT SELECT,UPDATE(updated_at) ON public.staff_access TO ${quote(roles.operator)}`);
    await owner.query(`GRANT SELECT ON public.audit_event,drizzle.__drizzle_migrations TO ${quote(roles.operator)}`);
    await owner.query(`GRANT INSERT(user_id,status,can_handle_support,can_manage_support,revision)
      ON public.staff_access TO ${quote(roles.operator)}`);
    await owner.query(`GRANT INSERT(actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
      ON public.audit_event TO ${quote(roles.operator)}`);
    await unchanged(composition);

    const runtimeUrl = new URL('postgresql:///postgres');
    runtimeUrl.searchParams.set('host', fixture.directory);
    runtimeUrl.searchParams.set('port', String(fixture.pool.options.port));
    runtimeUrl.searchParams.set('user', roles.runtime);
    runtimeUrl.searchParams.set('password', 'synthetic-disposable-only');
    runtimeUrl.searchParams.set('sslmode', 'disable');
    const probe = new Client({ connectionString: runtimeUrl.href, connectionTimeoutMillis: 5_000 });
    assertSocketTarget(probe, entry, roles.runtime);
    entry.connections.add(probe); await probe.connect();
    await assertIdentity(probe, entry, roles.runtime);
    const flags = (await probe.query(`SELECT r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
      pg_has_role(current_user,$1,'MEMBER') AS migration_member,
      has_schema_privilege(current_user,'public','CREATE') AS schema_create,
      has_database_privilege(current_user,current_database(),'CREATE') AS database_create
      FROM pg_roles r WHERE r.rolname=current_user`, [roles.migration])).rows[0];
    requireThat(flags && Object.values(flags).every((value) => value === false), 'DISPOSABLE_CASE_RESTRICTED_RUNTIME_REQUIRED');
    await probe.end(); entry.connections.delete(probe);

    const settings = Object.freeze({ host: fixture.directory, socketDirectory: fixture.directory,
      port: fixture.pool.options.port, database: 'postgres', runtimeRole: roles.runtime,
      migrationOwner: roles.migration, operatorRole: roles.operator });
    const metadata = Object.freeze({ runtimeProfile, serverVersionNum: identity.serverVersionNum,
      ...(workspacePolicy ? { workspacePolicy: true } : {}),
      history: Object.freeze(history.map(Object.freeze)),
      tables: Object.freeze(tables.map(Object.freeze)), runtimeRole: roles.runtime,
      migrationOwner: roles.migration, operatorRole: roles.operator });
    // Sensitive runtime settings/pools are deliberately non-enumerable so a
    // routine metadata log cannot accidentally serialize connection settings.
    entry.view = Object.freeze(Object.defineProperties({}, {
      runtimeUrl: { value: runtimeUrl.href }, settings: { value: settings }, ownerPool: { value: owner },
      metadata: { value: metadata, enumerable: true }, history: { value: metadata.history }, tables: { value: metadata.tables },
    }));
    entry.available = true;
    const handle = Object.freeze({}); handles.set(handle, entry);
    return handle;
  } catch (error) {
    try { await closeEntry(entry); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Disposable case setup and cleanup failed.', { cause: cleanupError }); }
    throw error;
  }
}

export function getDisposableCaseDatabase(handle) { return entryFor(handle).view; }

export async function closeDisposableCaseDatabase(handle) {
  await closeEntry(entryFor(handle, { closing: true }));
}

/** Exactly two explicit synthetic IDs; no email/name/domain promotion. */
export async function provisionDisposableCaseFounders(handle, value) {
  const entry = entryFor(handle);
  requireThat(value && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).every((key) => ['founderUserIds', 'requestId', 'mode'].includes(key))
    && ['preview', 'apply'].includes(value.mode ?? 'preview'), 'DISPOSABLE_CASE_FOUNDER_INTENT_REQUIRED');
  const client = new Client(connection(entry, roles.operator));
  assertSocketTarget(client, entry, roles.operator);
  entry.connections.add(client);
  try {
    await client.connect(); await assertIdentity(client, entry, roles.operator);
    const inspected = await inspectProvisioningTarget(client);
    const manifest = validateManifest({ version: 1, requestId: value.requestId, founderUserIds: value.founderUserIds,
      target: { host: entry.fixture.directory, port: entry.fixture.pool.options.port, database: 'postgres',
        role: roles.operator, transport: 'unix', ...inspected } });
    const intent = JSON.stringify({ requestId: manifest.requestId, founderUserIds: manifest.founderUserIds });
    requireThat(!entry.founderIntent || entry.founderIntent === intent, 'DISPOSABLE_CASE_FOUNDER_INTENT_CHANGED');
    entry.founderIntent = intent;
    return await provisionFounders(client, manifest, { mode: value.mode ?? 'preview' });
  } finally { await client.end(); entry.connections.delete(client); }
}

// Cleanup verification is exported only for maintained tests, without accepting
// arbitrary directory strings or opening a connection to another target.
export async function assertDisposableCaseDatabaseClosed(handle) {
  const entry = entryFor(handle, { closing: true });
  requireThat(entry.closed, 'DISPOSABLE_CASE_DATABASE_STILL_OPEN');
  await assert.rejects(access(entry.fixture.directory), { code: 'ENOENT' });
}
