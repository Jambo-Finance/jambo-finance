import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { createFixture } from './fixture.mjs';
import { copyIntakeMigrationPrefix } from './migration-prefix.mjs';
import { createRuntime } from './runtime.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const appRequire = createRequire(path.join(app, 'package.json'));
const ts = appRequire('typescript');
const { generateDrizzleJson, generateMigration } = appRequire('drizzle-kit/api');
const { drizzle } = appRequire('drizzle-orm/node-postgres');
const { migrate } = appRequire('drizzle-orm/node-postgres/migrator');
const { readMigrationFiles } = appRequire('drizzle-orm/migrator');
const migrationsFolder = path.join(app, 'migrations');
const file = name => path.join(app, 'src', `${name}.ts`);
const schemaNames = ['authentication', 'session-references', 'sign-in-policy', 'staff-access',
  'tax-filing-cases', 'tax-filing-case-messages', 'audit-events', 'staff-workspace', 'tax-filing-case-intake'];

// The allowlist contains repository-owned modules only. Infrastructure and native
// identity imports are replaced with the already-owned isolated runtime, retaining
// its native cookie identity/WeakMap and instrumented restricted connection pool.
async function loader(names, replacements = new Map(), origin) {
  const compiled = new Map();
  for (const name of names) compiled.set(file(name), ts.transpileModule(await readFile(file(name), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    fileName: file(name),
  }).outputText);
  const modules = new Map();
  function load(filename) {
    if (replacements.has(filename)) return replacements.get(filename);
    if (modules.has(filename)) return modules.get(filename).exports;
    assert.ok(compiled.has(filename), `Unapproved intake fixture import: ${filename}`);
    const entry = { exports: {} }; modules.set(filename, entry);
    const require = name => name === 'server-only' ? {} : name.startsWith('@/')
      ? load(file(name.slice(2))) : name.startsWith('.')
        ? load(path.resolve(path.dirname(filename), `${name}.ts`)) : appRequire(name);
    if (filename === file('configuration/authentication-access')) {
      const environment = Object.freeze({ NODE_ENV: 'production', BETTER_AUTH_URL: origin,
        HOSTNAME: 'localhost', PORT: '3000' });
      new Function('require', 'module', 'exports', 'process', compiled.get(filename))(
        require, entry, entry.exports, Object.freeze({ env: environment }));
    } else new Function('require', 'module', 'exports', compiled.get(filename))(require, entry, entry.exports);
    return entry.exports;
  }
  return name => load(file(name));
}

export async function intakeSchemaSnapshots() {
  const load = await loader(schemaNames.map(name => `database/${name}`));
  const exportsFor = names => Object.assign({}, ...names.map(name => load(`database/${name}`)));
  const core = generateDrizzleJson(exportsFor(schemaNames.slice(0, 7)));
  const baseline = generateDrizzleJson(exportsFor(schemaNames.slice(0, -1)));
  const current = generateDrizzleJson(exportsFor(schemaNames));
  assert.equal(Object.keys(core.tables).length, 15);
  assert.equal(Object.keys(baseline.tables).length, 19);
  assert.equal(Object.keys(current.tables).length, 21);
  for (const name of Object.keys(baseline.tables)) assert.deepEqual(current.tables[name], baseline.tables[name]);
  assert.deepEqual(Object.keys(current.tables).filter(name => !baseline.tables[name]).sort(),
    ['public.tax_filing_case_intake', 'public.tax_filing_case_intake_command']);
  return { core, baseline, current };
}

export async function intakeDraftStatements() {
  return (await readFile(path.join(app, 'migrations/drafts/tax-filing-case-intake.sql'), 'utf8'))
    .split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean);
}

/** Validate the reviewed draft's registration without connecting to PostgreSQL. */
export async function readRegisteredIntakeMigration() {
  const activeJournal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
  const journal = { ...activeJournal, entries: activeJournal.entries.slice(0, 11) };
  assert.equal(journal.entries.length, 11);
  assert.equal(journal.entries[9].tag, '0009_staff_workspace');
  assert.equal(journal.entries[10].tag, '0010_tax_filing_case_intake');
  for (const [index, entry] of journal.entries.entries()) {
    assert.equal(entry.idx, index); assert.equal(entry.version, '7'); assert.equal(entry.breakpoints, true);
    assert(Number.isSafeInteger(entry.when));
    if (index) assert(entry.when > journal.entries[index - 1].when);
  }
  const sql = await readFile(path.join(migrationsFolder, '0010_tax_filing_case_intake.sql'), 'utf8');
  assert.equal(sql, await readFile(path.join(migrationsFolder, 'drafts/tax-filing-case-intake.sql'), 'utf8'));
  const snapshot = await readFile(path.join(migrationsFolder, 'meta/0010_snapshot.json'), 'utf8');
  assert.equal(snapshot, await readFile(path.join(migrationsFolder, 'drafts/tax-filing-case-intake.snapshot.json'), 'utf8'));
  const previous = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0009_snapshot.json'), 'utf8'));
  const current = JSON.parse(snapshot);
  assert.equal(current.prevId, previous.id); assert.notEqual(current.id, previous.id);
  assert.equal(Object.keys(previous.tables).length, 19); assert.equal(Object.keys(current.tables).length, 21);
  for (const [name, table] of Object.entries(previous.tables)) {
    const expected = globalThis.structuredClone(table);
    if (name === 'public.audit_event') expected.checkConstraints.audit_action_ck = current.tables[name].checkConstraints.audit_action_ck;
    assert.deepEqual(current.tables[name], expected, name);
  }
  const beforeAudit = previous.tables['public.audit_event'].checkConstraints.audit_action_ck.value;
  const afterAudit = current.tables['public.audit_event'].checkConstraints.audit_action_ck.value;
  assert.doesNotMatch(beforeAudit, /intake\.(created|saved)/);
  assert.equal(afterAudit.replace(", 'intake.created', 'intake.saved'", ''), beforeAudit,
    'Existing audit actions must be retained exactly, with only the two intake actions added.');
  assert.deepEqual(Object.keys(current.tables).filter(name => !Object.hasOwn(previous.tables, name)).sort(),
    ['public.tax_filing_case_intake', 'public.tax_filing_case_intake_command']);
  const statements = sql.split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean);
  assert.deepEqual(statements, (await generateMigration(previous, current)).map(value => value.trim()));
  assert.deepEqual(await generateMigration(current, (await intakeSchemaSnapshots()).current), [],
    'Registered0010 must reproduce the current trusted schema.');
  return { journal, previous, current, statements };
}

export async function createIntakeFixture() {
  // Exercise the registered migration and journal on this owned empty fixture.
  // Populated upgrade/rollback and retained-target acceptance remain distinct.
  const { journal, statements } = await readRegisteredIntakeMigration();
  const fixture = await createFixture({ schema: 'empty' });
  try {
    const intakePrefix = await copyIntakeMigrationPrefix(fixture.directory);
    const prefix = path.join(fixture.directory, 'migration-prefix-10');
    await mkdir(path.join(prefix, 'meta'), { recursive: true });
    await writeFile(path.join(prefix, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 10) }));
    for (const entry of journal.entries.slice(0, 10)) {
      await writeFile(path.join(prefix, `${entry.tag}.sql`), await readFile(path.join(migrationsFolder, `${entry.tag}.sql`)));
    }
    const database = drizzle({ client: fixture.pool });
    const history = () => fixture.pool.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id').then(value => value.rows);
    await migrate(database, { migrationsFolder: prefix });
    const historical = await history();
    assert.equal(historical.length, 10);
    const before = (await fixture.pool.query(`SELECT pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE conrelid='audit_event'::regclass AND conname='audit_action_ck'`)).rows[0];
    assert.ok(before);
    assert.doesNotMatch(before.definition, /intake\.(created|saved)/);
    const count = async () => (await fixture.pool.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'")).rows[0].n;
    assert.equal(await count(), 19);
    for (const statement of statements) {
      assert.match(statement, /^(CREATE TABLE|CREATE (?:UNIQUE )?INDEX|ALTER TABLE)/);
      assert.doesNotMatch(statement, /^(?:DROP TABLE|TRUNCATE|DELETE|UPDATE|INSERT|GRANT|REVOKE|CREATE ROLE)\b/i);
    }
    await migrate(database, { migrationsFolder: intakePrefix });
    assert.equal(await count(), 21);
    const after = (await fixture.pool.query(`SELECT pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE conrelid='audit_event'::regclass AND conname='audit_action_ck'`)).rows[0];
    assert.match(after.definition, /intake\.created/); assert.match(after.definition, /intake\.saved/);
    const applied = await history();
    assert.equal(applied.length, 11); assert.deepEqual(applied.slice(0, 10), historical);
    assert.deepEqual(applied, readMigrationFiles({ migrationsFolder: intakePrefix })
      .map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
    for (const table of ['tax_filing_case_intake', 'tax_filing_case_intake_command']) {
      assert.equal((await fixture.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 0);
    }
    await migrate(database, { migrationsFolder: intakePrefix });
    assert.deepEqual(await history(), applied, 'Registered chain rerun must be a no-op.');
    return { ...fixture, historicalMigrationCount: historical.length, registeredMigrationCount: applied.length,
      intakeStatementCount: statements.length };
  } catch (error) {
    try { await fixture.close(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Intake fixture setup and cleanup failed', { cause: cleanupError });
    }
    throw error;
  }
}

export async function createIntakeRuntime(pool, options) {
  const runtime = await createRuntime(pool, options);
  try {
    const replacements = new Map([
      [file('server/staff-session/policy-selection'), { selectApplicationSessionPolicy: runtime.selectApplicationSessionPolicy }],
      [file('server/database'), { getDatabase: () => runtime.database }],
      [file('server/authentication/current-session'), {
        resolveCurrentSession: runtime.resolveCurrentSession, recheckCurrentSession: runtime.recheckCurrentSession,
      }],
      [file('server/authentication/session-access'), {
        lockDashboardSessionAccess: runtime.lockDashboardSessionAccess, recheckSessionAccess: runtime.recheckSessionAccess,
        readSessionPolicyStatus: runtime.readSessionPolicyStatus,
      }],
    ]);
    const names = [...schemaNames.map(name => `database/${name}`),
      'configuration/authentication-access', 'server/authentication/account-session-policy', 'server/authentication/own-account',
      'server/authentication/session-policy-handler', 'server/tax-filing-cases/request',
      'server/staff-session/policy-selection', 'server/tax-filing-cases/transactions',
      'server/tax-filing-cases/session-access', 'server/tax-filing-cases/intake',
      'server/tax-filing-cases/intake-admission', 'server/tax-filing-cases/intake-handler', 'app/api/account/intake/route'];
    const load = await loader(names, replacements, runtime.caseRequestOrigin);
    return { ...runtime, ...load('server/tax-filing-cases/intake'),
      intakeRoute: load('app/api/account/intake/route') };
  } catch (error) { runtime.close(); throw error; }
}
