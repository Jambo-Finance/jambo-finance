import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';

const appDirectory = fileURLToPath(new URL('../../', import.meta.url));
const appRequire = createRequire(path.join(appDirectory, 'package.json'));
const { Pool } = appRequire('pg');
const typescript = appRequire('typescript');
const { generateDrizzleJson, generateMigration } = appRequire('drizzle-kit/api');

export const taxFilingCaseTables = [
  'staff_access', 'tax_filing_case', 'tax_filing_case_client_access',
  'tax_filing_case_support_grant', 'tax_filing_case_message', 'audit_event',
];

async function postgresBinaries() {
  const candidates = [];
  if (process.env.TAX_FILING_CASE_SCHEMA_POSTGRES_BIN) {
    candidates.push(process.env.TAX_FILING_CASE_SCHEMA_POSTGRES_BIN);
  } else {
    try {
      candidates.push(execFileSync('pg_config', ['--bindir'], {
        encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
      }).trim());
    } catch { /* Try the conventional installed locations below. */ }
    candidates.push('/opt/homebrew/opt/postgresql@17/bin', '/usr/lib/postgresql/17/bin');
  }
  for (const candidate of candidates) {
    try {
      await Promise.all(['initdb', 'pg_ctl', 'postgres'].map((name) =>
        access(path.join(candidate, name), constants.X_OK)));
      return candidate;
    } catch { /* Missing tools are never installed by this fixture. */ }
  }
  throw new Error('PostgreSQL server tools are required. Set TAX_FILING_CASE_SCHEMA_POSTGRES_BIN to their existing directory; nothing was installed.');
}

// Compile only these trusted repository modules, in memory. No app startup,
// environment files, generated migrations or authentication services are loaded.
export async function currentSchemaSnapshot() {
  const names = ['authentication', 'session-references', 'sign-in-policy', 'staff-access', 'tax-filing-cases', 'tax-filing-case-messages', 'audit-events'];
  const compiled = new Map();
  for (const name of names) {
    const source = await readFile(path.join(appDirectory, 'src/database', `${name}.ts`), 'utf8');
    compiled.set(`./${name}`, typescript.transpileModule(source, {
      compilerOptions: {
        module: typescript.ModuleKind.CommonJS,
        target: typescript.ScriptTarget.ES2022,
      },
      fileName: `${name}.ts`,
    }).outputText);
  }
  const modules = new Map();
  function loadSchema(name) {
    if (modules.has(name)) return modules.get(name).exports;
    assert.ok(compiled.has(name), `Unexpected schema import: ${name}`);
    const loaded = { exports: {} };
    modules.set(name, loaded);
    const requireSchema = (specifier) => specifier.startsWith('.')
      ? loadSchema(specifier) : appRequire(specifier);
    // Execute our own compiled schema, never uploaded or external source text.
    const execute = new Function('require', 'module', 'exports', compiled.get(name));
    execute(requireSchema, loaded, loaded.exports);
    return loaded.exports;
  }
  const exports = Object.assign({}, ...names.map((name) => loadSchema(`./${name}`)));
  const snapshot = generateDrizzleJson(exports);
  const actualTables = Object.keys(snapshot.tables).map((name) => name.replace(/^public\./, ''));
  assert.equal(actualTables.length, 15); // Nine current Auth/policy tables plus six tax filing case tables.
  for (const table of taxFilingCaseTables) assert.ok(actualTables.includes(table));
  return snapshot;
}

async function schemaSql() {
  const snapshot = await currentSchemaSnapshot();
  // This API renders new-fixture DDL in memory; it does not create migration files.
  const statements = await generateMigration(generateDrizzleJson({}), snapshot);
  assert.ok(statements.length > 0);
  for (const statement of statements) {
    assert.match(statement, /^\s*(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/);
    assert.doesNotMatch(statement, /^\s*(DROP|TRUNCATE|DELETE|UPDATE|INSERT)\b/i);
  }
  return statements;
}

export async function createFixture({ schema = 'current', workspace = false, maxConnections = 10 } = {}) {
  assert.ok(['current', 'empty'].includes(schema), 'Choose an explicit fixture schema mode');
  assert.equal(typeof workspace, 'boolean');
  assert.ok(Number.isInteger(maxConnections) && maxConnections >= 10 && maxConnections <= 20,
    'Keep disposable PostgreSQL connection capacity bounded.');
  assert(!workspace || schema === 'current', 'Workspace extends only the explicit current fixture');
  const binaries = await postgresBinaries();
  const statements = schema === 'current' ? await schemaSql() : [];
  if (workspace) {
    // Current application policy requires registered0009. Historical schema
    // checks retain the15-table default instead of silently changing their base.
    statements.push(...(await readFile(path.join(appDirectory, 'migrations/0009_staff_workspace.sql'), 'utf8'))
      .split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean));
  }
  // Keep Unix socket paths short on macOS; mkdtemp creates this private (0700).
  const directory = await mkdtemp('/tmp/tax-filing-case-schema-');
  const data = path.join(directory, 'data');
  const role = 'tax_filing_case_schema_fixture';
  const port = 59438;
  const environment = { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', TMPDIR: directory };
  let startAttempted = false;
  let pool;
  let closed = false;
  function run(name, args) {
    return execFileSync(path.join(binaries, name), args, {
      env: environment, encoding: 'utf8', timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  async function close() {
    if (closed) return;
    let drainError;
    let drainTimer;
    try {
      if (pool) await Promise.race([
        pool.end(),
        new Promise((_, reject) => {
          drainTimer = setTimeout(() => reject(new Error('Fixture pool did not drain within three seconds')), 3000);
        }),
      ]);
    } catch (error) {
      // A pool failure must not prevent the independent PostgreSQL shutdown.
      drainError = error;
    } finally { clearTimeout(drainTimer); }
    if (startAttempted) {
      // Retain the directory if stopping fails; never remove a live cluster.
      try {
        run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
      } catch (error) {
        try {
          run('pg_ctl', ['-D', data, 'status']);
        } catch (statusError) {
          if (statusError.status === 3) {
            await rm(directory, { recursive: true, force: true });
            closed = true;
            if (drainError) throw drainError;
            return;
          }
          throw new AggregateError([error, statusError], `Cannot confirm fixture shutdown; retained ${directory}`, { cause: statusError });
        }
        throw new Error(`Fixture still running; retained ${directory}`, { cause: error });
      }
    }
    await rm(directory, { recursive: true, force: true });
    closed = true;
    if (drainError) throw drainError;
  }
  try {
    run('initdb', ['-D', data, '--username', role, '--auth-local=trust', '--auth-host=reject', '--no-locale', '--encoding=UTF8']);
    startAttempted = true;
    run('pg_ctl', ['-D', data, '-l', path.join(directory, 'postgres.log'), '-o',
      `-c listen_addresses='' -c unix_socket_directories=${directory} -p ${port} -c shared_buffers=32MB -c max_connections=${maxConnections}`, '-w', 'start']);
    pool = new Pool({
      host: directory, port, user: role, database: 'postgres', password: '', ssl: false,
      max: 4, connectionTimeoutMillis: 5000, statement_timeout: 5000, query_timeout: 10000,
      options: '-c search_path=public', application_name: 'browser_tax_filing_case_schema_fixture',
    });
    const { rows: [identity] } = await pool.query(`
      SELECT current_user AS role, current_database() AS database,
        inet_server_addr() AS address, current_setting('data_directory') AS data
    `);
    assert.equal(identity.role, role);
    assert.equal(identity.database, 'postgres');
    assert.equal(identity.address, null);
    assert.equal(await realpath(identity.data), await realpath(data));
    // Identity is verified before the first DDL statement, not merely after setup.
    for (const statement of statements) await pool.query(statement);
    const { rows: [journal] } = await pool.query("SELECT to_regclass('drizzle.__drizzle_migrations') AS name");
    assert.equal(journal.name, null);
    return { pool, close, directory, statementCount: statements.length,
      async readServerLog() {
        // A fixture driver may forward the genuine server log from its owned
        // container. Status establishes that read barrier without issuing SQL.
        run('pg_ctl', ['-D', data, 'status']);
        return readFile(path.join(directory, 'postgres.log'), 'utf8');
      },
    };
  } catch (error) {
    let log = '';
    try { log = await readFile(path.join(directory, 'postgres.log'), 'utf8'); } catch { /* Startup may not have produced a log. */ }
    try { await close(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Fixture setup and cleanup failed', { cause: cleanupError });
    }
    throw new Error(`Disposable PostgreSQL setup failed. ${log}`, { cause: error });
  }
}
