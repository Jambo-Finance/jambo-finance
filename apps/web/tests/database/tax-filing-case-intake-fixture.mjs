import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { createFixture } from './fixture.mjs';
import { copyIntakeMigrationPrefix } from './migration-prefix.mjs';
import { createRuntime } from './runtime.mjs';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const appRequire = createRequire(path.join(app, 'package.json'));
const ts = appRequire('typescript');
const { generateDrizzleJson, generateMigration } = appRequire('drizzle-kit/api');
const { drizzle } = appRequire('drizzle-orm/node-postgres');
const { migrate } = appRequire('drizzle-orm/node-postgres/migrator');
const { readMigrationFiles } = appRequire('drizzle-orm/migrator');
const { Pool } = appRequire('pg');
const migrationsFolder = path.join(app, 'migrations');
const file = name => path.join(app, 'src', `${name}.ts`);
const schemaNames = ['authentication', 'session-references', 'sign-in-policy', 'staff-access',
  'tax-filing-cases', 'tax-filing-case-messages', 'audit-events', 'staff-workspace', 'tax-filing-case-intake'];

// The allowlist contains repository-owned modules only. Infrastructure and native
// identity imports are replaced with the already-owned isolated runtime, retaining
// its native cookie identity/WeakMap and instrumented restricted connection pool.
async function loader(names, replacements = new Map(), origin, questions = false, normalMock = false, features, configuredCaseIds = []) {
  const compiled = new Map();
  const schemaDependencies = names.includes('database/tax-filing-case-intake-submissions')
    ? ['database/tax-filing-case-document-safety', 'database/tax-filing-case-preparation'] : [];
  for (const name of new Set([...names, ...schemaDependencies])) compiled.set(file(name), ts.transpileModule(await readFile(file(name), 'utf8'), {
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
      ? load(file(name.slice(2))) : name === './intake-file-records.mjs'
        ? appRequire(path.join(app, 'src/server/tax-filing-cases/intake-file-records.mjs')) : name.startsWith('.')
        ? load(path.resolve(path.dirname(filename), `${name}.ts`)) : appRequire(name);
    if ([file('configuration/authentication-access'), file('app/api/account/intake/route')].includes(filename)) {
      const environment = Object.freeze({ NODE_ENV: 'production', BETTER_AUTH_URL: origin,
        HOSTNAME: 'localhost', PORT: '3000',
        ...(configuredCaseIds.length && filename === file('app/api/account/intake/route')
          ? { JAMBO_INTAKE_MOCK_CASE_IDS: configuredCaseIds.join(',') } : {}),
        ...((features?.guided ?? (questions || normalMock)) && filename === file('app/api/account/intake/route')
          ? { JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED: 'true' } : {}),
        ...((features?.mock ?? normalMock) && filename === file('app/api/account/intake/route')
          ? { JAMBO_INTAKE_MOCK_ENABLED: 'true' } : {}) });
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
export async function readRegisteredIntakeMigration({ compareCurrentSource = true } = {}) {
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
  if (compareCurrentSource) assert.deepEqual(await generateMigration(current, (await intakeSchemaSnapshots()).current), [],
    'Registered0010 must reproduce the current trusted schema.');
  return { journal, previous, current, statements };
}

export async function createIntakeFixture({ compareCurrentSource = true } = {}) {
  // Exercise the registered migration and journal on this owned empty fixture.
  // Populated upgrade/rollback and retained-target acceptance remain distinct.
  const { journal, statements } = await readRegisteredIntakeMigration({ compareCurrentSource });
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

/** Install the reviewed historical prefix and additive local draft, independent
 * of later unregistered Staff schema changes. All history checks still run;
 * the ordinary current-source drift check remains the default above. */
export async function createGuidedIntakeFixture({ runtimeRole = 'fixture_guided_intake_runtime' } = {}) {
  const grants = buildNeonRuntimeGrantStatements(runtimeRole, { intake: true });
  const fixture = await createIntakeFixture({ compareCurrentSource: false });
  let runtimePool;
  try {
    await fixture.pool.query(await readFile(path.join(app, 'migrations/drafts/tax-filing-case-guided-intake.sql'), 'utf8'));
    await fixture.pool.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await fixture.pool.query(`CREATE ROLE ${runtimeRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    for (const statement of grants) await fixture.pool.query(statement);
    await fixture.pool.query(`GRANT SELECT,INSERT,UPDATE ON tax_filing_case_guided_intake TO ${runtimeRole}`);
    await fixture.pool.query(`GRANT SELECT,INSERT ON tax_filing_case_guided_intake_command,tax_filing_case_guided_intake_handoff TO ${runtimeRole}`);
    runtimePool = new Pool({ ...fixture.pool.options, user: runtimeRole, max: 3,
      application_name: 'guided_intake_persistence_fixture' });
    let closed = false;
    return { ...fixture, runtimePool, async close() {
      if (closed) return;
      closed = true;
      try { await runtimePool.end(); } finally { await fixture.close(); }
    } };
  } catch (error) {
    try { if (runtimePool) await runtimePool.end(); } finally { await fixture.close(); }
    throw error;
  }
}

/** Additive local draft only; never reads connection settings or changes the registered chain. */
export async function readIntakeVersionsDraft() {
  const previousNames = [...schemaNames, 'tax-filing-case-guided-intake'];
  const load = await loader([...previousNames, 'tax-filing-case-intake-versions'].map(name => `database/${name}`));
  const previousExports = Object.assign({}, ...previousNames.map(name => load(`database/${name}`)));
  const previous = generateDrizzleJson(previousExports);
  const current = generateDrizzleJson({ ...previousExports, ...load('database/tax-filing-case-intake-versions') });
  for (const name of Object.keys(previous.tables)) assert.deepEqual(current.tables[name], previous.tables[name]);
  assert.deepEqual(Object.keys(current.tables).filter(name => !previous.tables[name]).sort(), [
    'public.tax_filing_case_intake_rule_selection', 'public.tax_filing_case_intake_rule_version',
    'public.tax_filing_case_taxslayer_mapping_version',
  ]);
  const statements = (await readFile(path.join(app, 'migrations/drafts/tax-filing-case-intake-versions.sql'), 'utf8'))
    .split('--> statement-breakpoint').map(value => value.replace(/^--[^\n]*(?:\n|$)/gm, '').trim()).filter(Boolean);
  const normalize = value => value.replace(/\s+/g, ' ').trim();
  assert.deepEqual(statements.map(normalize).sort(), (await generateMigration(previous, current)).map(normalize).sort(),
    'The additive local draft must match its current Drizzle schema.');
  assert.ok(statements.every(statement => /^(CREATE TABLE|CREATE (?:UNIQUE )?INDEX|ALTER TABLE)/.test(statement)));
  return { statements, tableNames: Object.keys(current.tables).filter(name => !previous.tables[name]) };
}

/** Source-owned byte store, loaded only through this existing repository allowlist. */
export async function createNativeIntakeMockStorage(root) {
  const load = await loader(['features/client-account/intake-contracts', 'server/tax-filing-cases/intake-mock-storage']);
  return load('server/tax-filing-cases/intake-mock-storage').createIntakeMockStorage(root);
}

/** Inspect registered 0021 without adopting unrelated current predecessor schemas. */
export async function readRegisteredIntakeSubmissionsMigration() {
  const active = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
  assert.ok(active.entries.length >= 22);
  const journal = { ...active, entries: active.entries.slice(0, 22) };
  const entry = journal.entries.at(-1), tag = '0021_tax_filing_case_intake_submissions';
  assert.deepEqual({ ...entry, when: undefined }, { idx: 21, version: '7', when: undefined, tag, breakpoints: true });
  assert.ok(Number.isSafeInteger(entry.when) && entry.when > journal.entries[20].when);
  const previous = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0020_snapshot.json'), 'utf8'));
  const current = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0021_snapshot.json'), 'utf8'));
  assert.equal(Object.keys(previous.tables).length, 38);
  assert.equal(Object.keys(current.tables).length, 44);
  assert.equal(current.prevId, previous.id); assert.notEqual(current.id, previous.id);
  const tableNames = ['public.tax_filing_case_guided_intake_handoff', 'public.tax_filing_case_intake_rule_version',
    'public.tax_filing_case_taxslayer_mapping_version', 'public.tax_filing_case_intake_rule_selection',
    'public.tax_filing_case_intake_submission_versions', 'public.tax_filing_case_intake_review_grant'].sort();
  assert.deepEqual(Object.keys(current.tables).filter(name => !Object.hasOwn(previous.tables, name)).sort(), tableNames);
  assert.deepEqual({ ...current, id: previous.id, prevId: previous.prevId, tables: previous.tables }, previous);
  for (const name of Object.keys(previous.tables)) assert.deepEqual(current.tables[name], previous.tables[name]);
  const load = await loader([...schemaNames, 'tax-filing-case-guided-intake', 'tax-filing-case-intake-versions',
    'tax-filing-case-intake-submissions'].map(name => `database/${name}`));
  const selected = generateDrizzleJson({
    taxFilingCaseGuidedIntakeHandoff: load('database/tax-filing-case-guided-intake').taxFilingCaseGuidedIntakeHandoff,
    ...load('database/tax-filing-case-intake-versions'),
    taxFilingCaseIntakeSubmissionVersions: load('database/tax-filing-case-intake-submissions').taxFilingCaseIntakeSubmissionVersions,
    taxFilingCaseIntakeReviewGrant: load('database/tax-filing-case-intake-submissions').taxFilingCaseIntakeReviewGrant,
  });
  assert.deepEqual(Object.keys(selected.tables).sort(), tableNames);
  for (const name of tableNames) assert.deepEqual(current.tables[name], JSON.parse(JSON.stringify(selected.tables[name])));
  const statements = (await readFile(path.join(migrationsFolder, `${tag}.sql`), 'utf8'))
    .split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean);
  assert.equal(statements.length, 30);
  assert.deepEqual(statements, (await generateMigration(previous, current)).map(value => value.trim()));
  const added = new Set(tableNames.map(name => name.slice(7)));
  for (const statement of statements) {
    const table = statement.match(/^(?:CREATE TABLE|ALTER TABLE) "([^"]+)"/)?.[1]
      ?? statement.match(/^CREATE (?:UNIQUE )?INDEX "[^"]+" ON "([^"]+)"/)?.[1];
    assert.ok(added.has(table), '0021 must only create or constrain its six new tables.');
    if (statement.startsWith('ALTER TABLE')) assert.match(statement, /^ALTER TABLE "[^"]+" ADD CONSTRAINT /);
  }
  return { journal, previous, current, statements, tableNames };
}

/** Validate the unregistered, mock-only permission increment against frozen 0021. */
export async function readDraftIntakeSpousePermissionMigration() {
  const previous = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0021_snapshot.json'), 'utf8'));
  const load = await loader([...schemaNames, 'tax-filing-case-intake-spouse-permissions'].map(name => `database/${name}`));
  const selected = JSON.parse(JSON.stringify(generateDrizzleJson(load('database/tax-filing-case-intake-spouse-permissions'), previous.id)));
  const tableName = 'public.tax_filing_case_intake_spouse_permission';
  assert.deepEqual(Object.keys(selected.tables), [tableName]);
  assert.equal(Object.keys(previous.tables).length, 44);
  const current = { ...previous, id: selected.id, prevId: previous.id, tables: { ...previous.tables, ...selected.tables } };
  const statements = (await readFile(path.join(migrationsFolder, 'drafts/0022_tax_filing_case_intake_spouse_permission.sql'), 'utf8'))
    .split('--> statement-breakpoint').map(value => value.replace(/^--[^\n]*(?:\n|$)/gm, '').trim()).filter(Boolean);
  assert.equal(statements.length, 5);
  assert.deepEqual(statements, (await generateMigration(previous, current)).map(value => value.trim()));
  for (const statement of statements) assert.match(statement,
    /^(?:CREATE TABLE "tax_filing_case_intake_spouse_permission"|ALTER TABLE "tax_filing_case_intake_spouse_permission" ADD CONSTRAINT )/);
  for (const [name, table] of Object.entries(previous.tables)) assert.deepEqual(current.tables[name], table);
  return { previous, current, statements, tableName };
}

/** Full frozen 0020 -> 0021 through the official migrator, with populated predecessors. */
export async function createSubmissionIntakeFixture({
  runtimeRole = 'fixture_normal_intake_runtime', beforeMigration, spousePermissions = false,
} = {}) {
  assert.equal(typeof spousePermissions, 'boolean');
  const registered = await readRegisteredIntakeSubmissionsMigration();
  const fixture = await createFixture({ schema: 'empty' });
  let runtimePool;
  try {
    const prefix = path.join(fixture.directory, 'registered-prefix-0021');
    await mkdir(path.join(prefix, 'meta'), { recursive: true });
    const prefixJournal = path.join(prefix, 'meta/_journal.json');
    for (const entry of registered.journal.entries) await writeFile(path.join(prefix, `${entry.tag}.sql`),
      await readFile(path.join(migrationsFolder, `${entry.tag}.sql`)));
    await writeFile(prefixJournal, JSON.stringify({ ...registered.journal, entries: registered.journal.entries.slice(0, 21) }));
    const database = drizzle({ client: fixture.pool });
    await migrate(database, { migrationsFolder: prefix });
    await fixture.pool.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await fixture.pool.query(`CREATE ROLE ${runtimeRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    const previousProfile = { intake: true, guidedQuestions: true, staffWorkspace: true };
    for (const statement of buildNeonRuntimeGrantStatements(runtimeRole, previousProfile)) await fixture.pool.query(statement);
    if (beforeMigration) await beforeMigration(fixture.pool);
    const oldTables = Object.values(registered.previous.tables).map(table => table.name).sort();
    const state = async (tables = oldTables) => {
      const relations = (await fixture.pool.query(`SELECT c.oid::text AS oid,c.relname AS name,c.relowner::text AS owner,
        c.relacl::text AS acl,c.relrowsecurity AS rls,c.relforcerowsecurity AS force_rls
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind='r' AND c.relname=ANY($1::text[]) ORDER BY c.oid`, [tables])).rows;
      const columns = (await fixture.pool.query(`SELECT c.oid::text AS relation,a.attnum AS position,a.attname AS name,
        a.atttypid::text AS type,a.atttypmod AS type_modifier,a.attnotnull AS required,a.attacl::text AS acl,
        a.attidentity AS identity,a.attgenerated AS generated,pg_get_expr(d.adbin,d.adrelid) AS default_value
        FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
        WHERE n.nspname='public' AND c.relname=ANY($1::text[]) AND a.attnum>0 AND NOT a.attisdropped
        ORDER BY c.oid,a.attnum`, [tables])).rows;
      const constraints = (await fixture.pool.query(`SELECT k.oid::text AS oid,k.conrelid::text AS relation,
        k.conname AS name,k.convalidated AS validated,pg_get_constraintdef(k.oid) AS definition
        FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY k.oid`, [tables])).rows;
      const indexes = (await fixture.pool.query(`SELECT i.indexrelid::text AS oid,i.indrelid::text AS relation,
        i.indisunique AS is_unique,i.indisvalid AS valid,pg_get_indexdef(i.indexrelid) AS definition
        FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY i.indexrelid`, [tables])).rows;
      const defaults = (await fixture.pool.query(`SELECT oid::text AS oid,defaclrole::text AS role,
        defaclnamespace::text AS namespace,defaclobjtype AS type,defaclacl::text AS acl FROM pg_default_acl ORDER BY oid`)).rows;
      const schemas = (await fixture.pool.query(`SELECT oid::text AS oid,nspname AS name,nspowner::text AS owner,nspacl::text AS acl
        FROM pg_namespace WHERE nspname IN ('public','drizzle') ORDER BY nspname`)).rows;
      const rows = {};
      for (const table of tables) {
        assert.match(table, /^[a-z_]+$/);
        rows[table] = (await fixture.pool.query(`SELECT to_jsonb(t) AS value FROM public."${table}" t ORDER BY to_jsonb(t)::text`)).rows;
      }
      return { relations, columns, constraints, indexes, defaults, schemas, rows };
    };
    const history = async () => (await fixture.pool.query('SELECT id,hash,created_at::text AS time FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    const before = await state(), beforeHistory = await history();
    assert.equal(before.relations.length, 38); assert.equal(beforeHistory.length, 21);
    await writeFile(prefixJournal, JSON.stringify(registered.journal));
    await migrate(database, { migrationsFolder: prefix });
    assert.deepEqual(await state(), before, '0021 preserves every old row, object, ACL and default.');
    const afterHistory = await history();
    assert.equal(afterHistory.length, 22); assert.deepEqual(afterHistory.slice(0, 21), beforeHistory);
    assert.deepEqual(afterHistory.map(({ hash, time }) => ({ hash, time })),
      readMigrationFiles({ migrationsFolder: prefix }).map(entry => ({ hash: entry.hash, time: String(entry.folderMillis) })));
    await migrate(database, { migrationsFolder: prefix });
    assert.deepEqual(await history(), afterHistory); assert.deepEqual(await state(), before);
    const profile = { ...previousProfile, intakeSubmissions: true };
    for (const statement of buildNeonRuntimeGrantStatements(runtimeRole, profile)) await fixture.pool.query(statement);
    assert.deepEqual(await state(), before, 'The extended profile leaves all earlier table capabilities unchanged.');
    for (const name of registered.tableNames) assert.equal((await fixture.pool.query(`SELECT count(*)::int AS count FROM "${name.slice(7)}"`)).rows[0].count, 0);
    if (spousePermissions) {
      const draft = await readDraftIntakeSpousePermissionMigration();
      const allPreviousTables = Object.values(registered.current.tables).map(table => table.name).sort();
      const preserved = await state(allPreviousTables);
      await fixture.pool.query('BEGIN');
      try {
        for (const statement of draft.statements) await fixture.pool.query(statement);
        await fixture.pool.query('COMMIT');
      } catch (error) { await fixture.pool.query('ROLLBACK'); throw error; }
      for (const statement of buildNeonRuntimeGrantStatements(runtimeRole, { ...profile, intakeSpousePermissions: true })) {
        await fixture.pool.query(statement);
      }
      assert.deepEqual(await state(allPreviousTables), preserved, 'The unregistered spouse-permission draft preserves all 44 tables.');
      assert.deepEqual(await history(), afterHistory, 'A draft rehearsal never records a registered 0022 migration.');
      assert.equal((await fixture.pool.query(`SELECT count(*)::int AS count FROM tax_filing_case_intake_spouse_permission`)).rows[0].count, 0);
    }
    runtimePool = new Pool({ ...fixture.pool.options, user: runtimeRole, max: 3,
      application_name: 'normal_intake_registered_0021_fixture' });
    let closed = false;
    return { ...fixture, runtimePool, migrationProof: { registered: '0021_tax_filing_case_intake_submissions',
      statements: 30, oldTablesPreserved: 38, newTables: 6, migrationsBefore: 21, migrationsAfter: 22,
      rowsMetadataAclsAndDefaultsPreserved: true, officialMigrator: true, noopReapply: true, reviewedRuntimeProfile: true,
      ...(spousePermissions ? { unregisteredSpousePermissionDraft: { statements: 5, oldTablesPreserved: 44, newTables: 1,
        runtimeGrant: 'SELECT, INSERT', retainedDatabaseChanged: false } } : {}) },
      async close() {
        if (closed) return; closed = true;
        try { await runtimePool.end(); } finally { await fixture.close(); }
      } };
  } catch (error) {
    try { if (runtimePool) await runtimePool.end(); } finally { await fixture.close(); }
    throw error;
  }
}

/** Check the prepared two-table increment without connecting to a database. */
export async function readRegisteredGuidedQuestionsMigration() {
  const activeJournal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
  assert.ok(Array.isArray(activeJournal.entries) && activeJournal.entries.length >= 20,
    'The registered migration history must include the complete 0019 prefix.');
  const journal = { ...activeJournal, entries: activeJournal.entries.slice(0, 20) };
  assert.equal(journal.entries.length, 20);
  for (const [index, entry] of journal.entries.entries()) {
    assert.equal(entry.idx, index); assert.equal(entry.version, '7'); assert.equal(entry.breakpoints, true);
    assert.ok(Number.isSafeInteger(entry.when));
    if (index) assert.ok(entry.when > journal.entries[index - 1].when);
  }
  assert.equal(journal.entries.at(-1).tag, '0019_tax_filing_case_guided_questions');
  assert.equal(journal.entries.at(-2).tag, '0018_case_support_queue_notice');
  assert.equal(journal.entries.at(-1).idx, 19);
  assert.equal(journal.entries.at(-1).version, '7');
  assert.equal(journal.entries.at(-1).breakpoints, true);
  assert.ok(journal.entries.at(-1).when > journal.entries.at(-2).when);
  const previous = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0018_snapshot.json'), 'utf8'));
  const current = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0019_snapshot.json'), 'utf8'));
  assert.equal(current.prevId, previous.id);
  assert.notEqual(current.id, previous.id);
  const tableNames = ['public.tax_filing_case_guided_intake', 'public.tax_filing_case_guided_intake_command'];
  assert.deepEqual(Object.keys(current.tables).filter(name => !Object.hasOwn(previous.tables, name)).sort(), tableNames);
  assert.deepEqual({ ...current, id: previous.id, prevId: previous.prevId, tables: previous.tables }, previous);
  const load = await loader([...schemaNames.map(name => `database/${name}`),
    'database/tax-filing-case-guided-intake', 'database/tax-filing-case-guided-questions']);
  const source = JSON.parse(JSON.stringify(generateDrizzleJson(load('database/tax-filing-case-guided-questions'))));
  assert.deepEqual(Object.keys(source.tables).sort(), tableNames);
  for (const name of tableNames) assert.deepEqual(current.tables[name], source.tables[name]);
  assert.equal(Object.hasOwn(current.tables, 'public.tax_filing_case_guided_intake_handoff'), false);
  const sql = await readFile(path.join(migrationsFolder, '0019_tax_filing_case_guided_questions.sql'), 'utf8');
  const statements = sql.split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean);
  assert.deepEqual(statements, (await generateMigration(previous, current)).map(value => value.trim()));
  assert.equal(statements.length, 4);
  assert.equal(statements.filter(value => value.startsWith('CREATE TABLE')).length, 2);
  for (const statement of statements) {
    assert.match(statement, /^(CREATE TABLE|ALTER TABLE)/);
    assert.doesNotMatch(statement, /guided_intake_handoff/);
  }
  return { journal, previous, current, statements, tableNames };
}

/** Rehearse the frozen registered0019 prefix in this owned socket database. */
export async function createQuestionsIntakeFixture({
  runtimeRole = 'fixture_questions_intake_runtime', beforeMigration,
} = {}) {
  const { journal } = await readRegisteredGuidedQuestionsMigration();
  const grants = buildNeonRuntimeGrantStatements(runtimeRole, { intake: true, guidedQuestions: true });
  const fixture = await createFixture({ schema: 'empty' });
  let runtimePool;
  try {
    const prefix = path.join(fixture.directory, 'registered-prefix-0019');
    await mkdir(path.join(prefix, 'meta'), { recursive: true });
    const prefixJournal = path.join(prefix, 'meta/_journal.json');
    for (const entry of journal.entries) await writeFile(path.join(prefix, `${entry.tag}.sql`),
      await readFile(path.join(migrationsFolder, `${entry.tag}.sql`)));
    // Extra copied SQL is inactive until listed in this fixture's journal.
    // Keep the populated 0018 checkpoint before applying only the 0019 increment.
    await writeFile(prefixJournal, JSON.stringify({ ...journal, entries: journal.entries.slice(0, -1) }));
    const database = drizzle({ client: fixture.pool });
    await migrate(database, { migrationsFolder: prefix });
    if (beforeMigration) await beforeMigration(fixture.pool);
    await writeFile(prefixJournal, JSON.stringify(journal));
    await migrate(database, { migrationsFolder: prefix });
    await fixture.pool.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await fixture.pool.query(`CREATE ROLE ${runtimeRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    for (const statement of grants) await fixture.pool.query(statement);
    runtimePool = new Pool({ ...fixture.pool.options, user: runtimeRole, max: 3,
      application_name: 'questions_intake_persistence_fixture' });
    let closed = false;
    return { ...fixture, runtimePool, reapplyMigration: () => migrate(database, { migrationsFolder: prefix }), async close() {
      if (closed) return;
      closed = true;
      try { await runtimePool.end(); } finally { await fixture.close(); }
    } };
  } catch (error) {
    try { if (runtimePool) await runtimePool.end(); } finally { await fixture.close(); }
    throw error;
  }
}

export async function createIntakeRuntime(pool, options) {
  const { guided: guidedOptions, questions = false, spouseBrowser = false, mockDocuments: mockDocumentOptions,
    versioning: versionOptions, normalMock, normalDocuments, features, ...runtimeOptions } = options ?? {};
  assert.ok(!mockDocumentOptions || questions === true && !guidedOptions,
    'Mock document completion belongs only to the explicit questions-only fixture.');
  assert.ok(!spouseBrowser || questions && runtimeOptions.nativeBrowserOrigin
    && !guidedOptions && !normalMock && !normalDocuments && !mockDocumentOptions,
  'The spouse browser uses only the private native Auth and questions fixture.');
  const runtime = await createRuntime(pool, runtimeOptions);
  try {
    let configuredGuided;
    const replacements = new Map([
      [file('server/staff-session/policy-selection'), { selectApplicationSessionPolicy: runtime.selectApplicationSessionPolicy }],
      [file('server/database'), { getDatabase: () => runtime.database }],
      [file('server/authentication/current-session'), {
        resolveCurrentSession: runtime.resolveCurrentSession, recheckCurrentSession: runtime.recheckCurrentSession,
      }],
      [file('server/authentication/session-access'), {
        ...(spouseBrowser ? runtime : {}),
        lockDashboardSessionAccess: runtime.lockDashboardSessionAccess, recheckSessionAccess: runtime.recheckSessionAccess,
        readSessionPolicyStatus: runtime.readSessionPolicyStatus,
      }],
      ...(normalMock ? [[file('server/staff-workspace/access'), {
        withWorkspaceActor: runtime.withWorkspaceActor,
        withWorkspaceSessionRead: runtime.withWorkspaceSessionRead,
        lockActiveMembershipForRead: runtime.lockActiveMembershipForRead,
      }]] : []),
      ...(normalDocuments ? [[file('server/tax-filing-cases/intake-mock-runtime'), {
        getConfiguredIntakeMockCaseIds: () => normalDocuments.configuration.caseIds,
        getIntakeMockRuntime: async () => features && (!features.guided || !features.mock) ? undefined
          : ({ configuration: normalDocuments.configuration, storage: normalDocuments.storage, guided: configuredGuided }),
        getIntakeMockConfiguration: () => features && (!features.guided || !features.mock) ? undefined : normalDocuments.configuration,
      }]] : []),
    ]);
    if (spouseBrowser) replacements.set(file('server/authentication/database-trace'), { traceAuthRequest: (_operation, work) => work() });
    const names = [...schemaNames.map(name => `database/${name}`), 'database/tax-filing-case-guided-intake',
      'database/tax-filing-case-intake-submissions',
      'database/tax-filing-case-intake-versions', 'server/tax-filing-cases/intake-versions',
      'features/client-account/intake-contracts', 'features/client-account/intake-review-model',
      'features/client-account/intake-flow-model', 'features/client-account/residence-states',
      'server/tax-filing-cases/intake-guided',
      'configuration/authentication-access', 'server/authentication/account-session-policy', 'server/authentication/own-account',
      'server/authentication/session-policy-handler', 'server/tax-filing-cases/request',
      'server/staff-session/policy-selection', 'server/tax-filing-cases/transactions',
      'server/tax-filing-cases/session-access', 'server/tax-filing-cases/intake',
      'server/tax-filing-cases/intake-admission', 'server/tax-filing-cases/intake-handler', 'app/api/account/intake/route'];
    if (spouseBrowser) names.push('database/tax-filing-case-intake-spouse-invitations',
      'server/tax-filing-cases/intake-spouse-invitations', 'server/staff-workspace/validation', 'server/authentication/account-handler');
    if (normalMock) names.push('server/tax-filing-cases/intake-submissions',
      'server/staff-workspace/validation', 'database/tax-filing-case-intake-spouse-permissions',
      'server/tax-filing-cases/intake-spouse-permissions');
    if (normalDocuments) names.push('server/tax-filing-cases/intake-documents-handler', 'app/api/staff/intake-submissions/route',
      'lib/route-identifiers', 'server/tax-filing-cases/intake-spouse-permission-handler', 'app/api/staff/intake-spouse-permissions/route');
    const load = await loader(names, replacements, runtime.caseRequestOrigin, questions, Boolean(normalDocuments), features,
      normalDocuments?.configuration.caseIds);
    const services = load('server/tax-filing-cases/intake');
    const adapters = load('server/tax-filing-cases/intake-guided');
    const guided = normalMock ? adapters.createMockQuestionsOnlyGuidedIntakeAdapter(normalMock)
      : mockDocumentOptions ? adapters.createLocalQuestionsOnlyGuidedIntakeAdapter(mockDocumentOptions)
      : spouseBrowser ? adapters.createQuestionsOnlyGuidedIntakeAdapter({ JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED: 'true' })
      : guidedOptions && adapters.createLocalGuidedIntakeAdapter(guidedOptions);
    configuredGuided = guided;
    const versionServices = load('server/tax-filing-cases/intake-versions');
    const intakeVersions = versionOptions && versionServices.createLocalIntakeVersionsAdapter(versionOptions);
    const methods = guided ? Object.fromEntries(['listOwnIntakeDrafts', 'openOwnIntake', 'readOwnIntake',
      'createOrResumeOwnIntake', 'saveOwnIntake', 'recordOwnIntakeUpload', 'reviewOwnGuidedIntake', 'sendOwnGuidedIntake',
      'readOwnIntakeVersions', 'upgradeOwnIntakeVersions', 'upgradeOwnConfiguredIntakeVersions']
      .map(name => [name, (headers, input, policy = {}, ...args) => services[name](headers, input,
        { ...policy, guided, ...(intakeVersions ? { intakeVersions } : {}) }, ...args)])) : {};
    return { ...runtime, ...services, ...methods,
      ...(spouseBrowser ? {
        createSpouseBrowserIntakeHandler: caseId => load('server/tax-filing-cases/intake-handler')
          .createIntakeRequestHandler({ origin: runtime.caseRequestOrigin, guided, spouseInvitations: { caseIds: [caseId] } }),
        spouseBrowserAccount: request => load('server/authentication/account-handler').handleAccountRequest(request, { origin: runtime.caseRequestOrigin }),
      } : {}),
      ...(normalDocuments ? {
        intakeDocumentsHandler: load('server/tax-filing-cases/intake-documents-handler').handleIntakeDocuments,
        staffIntakeSubmissionsHandler: load('app/api/staff/intake-submissions/route').POST,
        staffIntakeSpousePermissionsHandler: load('app/api/staff/intake-spouse-permissions/route').POST,
      } : {}),
      ...(normalMock ? { ...load('server/tax-filing-cases/intake-submissions'),
        ...load('server/tax-filing-cases/intake-spouse-permissions') } : {}),
      projectIntakeDocumentState: adapters.projectIntakeDocumentState,
      createLocalIntakeRuleDefinition: versionServices.createLocalIntakeRuleDefinition,
      ...(guided ? { guidedIntakeHandler: load('server/tax-filing-cases/intake-handler')
        .createIntakeRequestHandler({ origin: runtime.caseRequestOrigin, guided, ...(intakeVersions ? { intakeVersions } : {}) }) } : {}),
      ...(guided || questions ? {
      guidedSessionHandler: load('server/authentication/session-policy-handler').createSessionPolicyRequestHandler({
        origin: runtime.caseRequestOrigin,
        paths: { status: '/api/account/session/status', activity: '/api/account/session/activity', lock: '/api/account/session/lock' },
        services: {
          status: headers => runtime.readSessionPolicyStatus(headers),
          activity: (headers, input) => runtime.recordAccountSessionActivity(headers, input),
          lock: (headers, input) => runtime.lockCurrentSignIn(headers, input),
        },
      }) } : {}),
      intakeRoute: load('app/api/account/intake/route') };
  } catch (error) { runtime.close(); throw error; }
}

function poolConfiguration(pool) {
  const value = pool.options;
  return { host: value.host, port: value.port, user: value.user, database: value.database,
    password: '', ssl: false, max: 3, options: value.options, application_name: 'account_native_guided_bridge' };
}

/** Ephemeral fixture adapter. The parent retains PostgreSQL across actual child app exits. */
export async function startNativeGuidedIntakeBackend({
  publicOrigin = 'http://localhost:3000', resolveDocuments = async () => [],
  resolveReview = async () => { throw new Error('Review resolver must be supplied by the fixture'); },
  resolveCompletedUpload,
  mockDocuments = false,
  questionsOnly = false,
  startEmpty = false,
  versioning = false,
} = {}) {
  assert.equal(typeof startEmpty, 'boolean');
  assert.ok(!startEmpty || questionsOnly === true, 'An empty start belongs only to the questions-only fixture.');
  assert.equal(typeof mockDocuments, 'boolean');
  assert.equal(typeof versioning, 'boolean');
  assert.ok(!versioning || !questionsOnly && !mockDocuments, 'Version migration checks use the owned rehearsal fixture.');
  assert.ok(!mockDocuments || questionsOnly === true && typeof resolveCompletedUpload === 'function',
    'Mock documents require questions-only mode and a verified completed-upload resolver.');
  const location = new URL(publicOrigin);
  assert.equal(location.origin, publicOrigin);
  assert.ok(['http:', 'https:'].includes(location.protocol)
    && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname), 'The private native bridge requires loopback.');
  const fixture = await (questionsOnly ? createQuestionsIntakeFixture() : createGuidedIntakeFixture());
  const pending = new Map();
  let child, privateState, boundCaseId = null, sequence = 0, closed = false, versioningInstalled = false;
  const generations = [];
  function call(message) {
    const id = ++sequence;
    assert.ok(child?.connected, 'The local backend is not connected');
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Local native backend command timed out.'));
      }, 30_000);
      pending.set(id, {
        resolve(value) { clearTimeout(timeout); resolve(value); },
        reject(error) { clearTimeout(timeout); reject(error); },
      });
      child.send({ ...message, id });
    });
  }
  async function boot() {
    child = fork(fileURLToPath(import.meta.url), ['--guided-backend'], {
      execPath: process.execPath, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C',
        GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED: 'false', CASE_SUPPORT_QUEUE_NOTICE_ENABLED: 'false' },
    });
    const generation = { pid: child.pid, startedAt: new Date().toISOString() };
    generations.push(generation);
    child.on('message', message => {
      if (message.type === 'resolve') {
        const resolver = { documents: resolveDocuments, review: resolveReview, 'completed-upload': resolveCompletedUpload }[message.kind];
        void Promise.resolve().then(() => {
          assert.equal(typeof resolver, 'function', 'Unsupported private document resolver.');
          return resolver(message.context);
        })
          .then(value => child.connected && child.send({ type: 'resolved', id: message.id, value }),
            () => child.connected && child.send({ type: 'resolved', id: message.id, failed: true }));
      } else if (message.type === 'result') {
        const request = pending.get(message.id);
        if (!request) return;
        pending.delete(message.id);
        if (message.failed) request.reject(Object.assign(new Error(message.error?.message ?? 'Local backend failed'),
          { name: message.error?.name ?? 'Error', code: message.error?.code }));
        else request.resolve(message.value);
      }
    });
    child.on('exit', (code, signal) => {
      generation.exitedAt = new Date().toISOString();
      generation.exitCode = code;
      generation.signal = signal;
      for (const request of pending.values()) request.reject(new Error('Local native backend exited before replying.'));
      pending.clear();
    });
    child.stdout.resume(); child.stderr.resume();
    privateState = await call({ type: 'init', configuration: {
      publicOrigin, questionsOnly, mockDocuments, startEmpty, versioning, versioningInstalled,
      owner: poolConfiguration(fixture.pool), runtime: poolConfiguration(fixture.runtimePool),
      ...(privateState ? { privateState } : {}),
    } });
    boundCaseId = privateState.caseId ?? null;
  }
  async function stopChild() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const current = child;
    const exited = once(current, 'exit');
    let stopError;
    try { await call({ type: 'stop' }); } catch (error) { stopError = error; }
    const outcome = await Promise.race([exited.then(() => 'exited'), delay(4000).then(() => 'timeout')]);
    if (outcome === 'timeout') {
      current.kill('SIGKILL');
      await exited;
      throw new Error('Local native backend required forced shutdown.');
    }
    if (stopError) throw stopError;
  }
  async function close() {
    if (closed) return;
    closed = true;
    try { await stopChild(); }
    finally {
      await fixture.close();
      await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
      privateState = undefined;
    }
  }
  try {
    await boot();
    return {
      get caseId() { return boundCaseId; }, userId: privateState.userId, sessionId: privateState.sessionId,
      databaseVersion: (await fixture.pool.query('SHOW server_version')).rows[0].server_version,
      async request(operation, input) {
        const result = await call({ type: 'request', operation, input });
        if (questionsOnly && operation === 'create-or-resume' && result.status === 200) {
          boundCaseId = result.value.data.intake.taxFilingCaseId;
          privateState.caseId = boundCaseId;
        }
        return result;
      },
      session(action, input) { return call({ type: 'session', action, input }); },
      versions(operation, input) {
        assert.ok(versioning && ['read', 'upgrade', 'definition'].includes(operation), 'Unsupported version fixture operation.');
        return call({ type: 'versions', operation, input });
      },
      async retainedIntakeRows() {
        const retained = {};
        for (const table of ['tax_filing_case_intake', 'tax_filing_case_guided_intake',
          'tax_filing_case_intake_command', 'tax_filing_case_guided_intake_command', 'tax_filing_case_guided_intake_handoff']) {
          retained[table] = (await fixture.pool.query(`SELECT row_to_json(t) AS value FROM ${table} t ORDER BY row_to_json(t)::text`)).rows;
        }
        return retained;
      },
      async installVersionsDraft() {
        assert.ok(versioning, 'Version draft installation requires the explicit owned fixture.');
        const draft = await readIntakeVersionsDraft();
        const connection = await fixture.pool.connect();
        try {
          await connection.query('BEGIN');
          for (const statement of draft.statements) await connection.query(statement);
          const role = fixture.runtimePool.options.user;
          assert.match(role, /^[a-z_][a-z0-9_]*$/);
          await connection.query(`GRANT SELECT ON tax_filing_case_intake_rule_version,tax_filing_case_taxslayer_mapping_version TO ${role}`);
          await connection.query(`GRANT SELECT,INSERT ON tax_filing_case_intake_rule_selection TO ${role}`);
          await connection.query('COMMIT');
          versioningInstalled = true;
          return { addedTables: draft.tableNames, statements: draft.statements.length };
        } catch (error) { await connection.query('ROLLBACK'); throw error; }
        finally { connection.release(); }
      },
      async seedVersionCatalog({ rules = [], mappings = [] }) {
        assert.ok(versioning, 'Version catalog seeding requires the explicit owned fixture.');
        const connection = await fixture.pool.connect();
        try {
          await connection.query('BEGIN');
          for (const row of rules) await connection.query(`INSERT INTO tax_filing_case_intake_rule_version
            (id,key,version,tax_year,questionnaire_version,checklist_version,states,filing_statuses,definition,review_status,review_reference)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [row.id,row.key,row.version,row.taxYear,row.questionnaireVersion,
            row.checklistVersion,JSON.stringify(row.states),JSON.stringify(row.filingStatuses),JSON.stringify(row.definition),row.reviewStatus,row.reviewReference]);
          for (const row of mappings) await connection.query(`INSERT INTO tax_filing_case_taxslayer_mapping_version
            (id,key,version,rule_set_version_id,provider_product,provider_version,office_profile,definition,review_status,review_reference)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [row.id,row.key,row.version,row.ruleSetVersionId,row.providerProduct,
            row.providerVersion,row.officeProfile,JSON.stringify(row.definition),row.reviewStatus,row.reviewReference]);
          await connection.query('COMMIT');
        } catch (error) { await connection.query('ROLLBACK'); throw error; }
        finally { connection.release(); }
      },
      async versionRows() {
        const rows = {};
        for (const table of ['tax_filing_case_intake_rule_version', 'tax_filing_case_taxslayer_mapping_version', 'tax_filing_case_intake_rule_selection']) {
          rows[table] = (await fixture.pool.query(`SELECT row_to_json(t) AS value FROM ${table} t ORDER BY id`)).rows.map(row => row.value);
        }
        return rows;
      },
      async assertVersionPermissions() {
        assert.ok(versioning, 'Version permissions require the explicit owned fixture.');
        for (const table of ['tax_filing_case_intake_rule_version', 'tax_filing_case_taxslayer_mapping_version', 'tax_filing_case_intake_rule_selection']) {
          await fixture.runtimePool.query(`SELECT id FROM ${table} LIMIT 1`);
          for (const statement of [`UPDATE ${table} SET id=id`, `DELETE FROM ${table}`,
            ...(!table.endsWith('_selection') ? [`INSERT INTO ${table} DEFAULT VALUES`] : [])]) {
            await assert.rejects(fixture.runtimePool.query(statement), error => error.code === '42501');
          }
        }
        return { catalogsReadOnly: true, selectionAppendOnly: true };
      },
      async restart() {
        const expected = { caseId: privateState.caseId, userId: privateState.userId, sessionId: privateState.sessionId };
        await stopChild();
        await boot();
        assert.deepEqual({ caseId: privateState.caseId, userId: privateState.userId, sessionId: privateState.sessionId }, expected);
        return { processRestarted: true, caseId: expected.caseId };
      },
      async counts() {
        if (boundCaseId === null) return { revision: 0, commands: 0, guided_commands: 0, handoffs: 0 };
        return (await fixture.pool.query(`SELECT
          (SELECT revision FROM tax_filing_case_intake WHERE tax_filing_case_id=$1) AS revision,
          (SELECT count(*)::int FROM tax_filing_case_intake_command WHERE tax_filing_case_id=$1) AS commands,
          (SELECT count(*)::int FROM tax_filing_case_guided_intake_command g JOIN tax_filing_case_intake_command c
            ON c.actor_user_id=g.actor_user_id AND c.request_id=g.request_id WHERE c.tax_filing_case_id=$1) AS guided_commands,
          ${questionsOnly ? '0::int' : '(SELECT count(*)::int FROM tax_filing_case_guided_intake_handoff WHERE tax_filing_case_id=$1)'} AS handoffs`,
        [privateState.caseId])).rows[0];
      },
      generations, close,
    };
  } catch (error) { await close(); throw error; }
}

async function runGuidedIntakeBackendChild() {
  assert.equal(typeof process.send, 'function', 'The native Intake backend requires private IPC.');
  const requests = new Map();
  let sequence = 0;
  let runtime, owner, pool, privateState, questionsOnly = false;
  let stopping = false;
  const respond = message => process.send?.(message);

  function resolveFromParent(kind, context) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      requests.set(id, { resolve, reject });
      respond({ type: 'resolve', id, kind, context });
    });
  }

  async function stop() {
    if (stopping) return;
    stopping = true;
    runtime?.close();
    await Promise.all([pool?.end(), owner?.end()]);
    if (process.connected) process.disconnect();
  }

  async function initialize(configuration) {
    questionsOnly = configuration.questionsOnly === true;
    owner = new Pool(configuration.owner);
    pool = new Pool(configuration.runtime);
    const db = new URL('postgresql://localhost:' + configuration.owner.port + '/postgres');
    db.searchParams.set('host', configuration.owner.host);
    db.searchParams.set('sslmode', 'disable');
    assert.ok(!configuration.mockDocuments || questionsOnly, 'Mock completion cannot activate the rehearsal route.');
    const guidedOptions = {
      environment: {
        NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', JAMBO_LOCAL_GUIDED_INTAKE_ENABLED: 'true',
        BETTER_AUTH_URL: configuration.publicOrigin, DATABASE_URL: db.href,
        GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED: 'false', CASE_SUPPORT_QUEUE_NOTICE_ENABLED: 'false',
      },
      resolveDocuments: context => resolveFromParent('documents', context),
      resolveReview: context => resolveFromParent('review', context),
    };
    runtime = await createIntakeRuntime(pool, {
      fixtureOwnerPool: owner,
      ...(configuration.versioning && configuration.versioningInstalled ? { versioning: guidedOptions } : {}),
      ...(questionsOnly ? { questions: true, ...(configuration.mockDocuments ? { mockDocuments: {
        ...guidedOptions, resolveCompletedUpload: context => resolveFromParent('completed-upload', context),
      } } : {}) } : { guided: guidedOptions }),
    });
    if (configuration.privateState) {
      privateState = configuration.privateState;
    } else {
      const person = await runtime.seed({ id: 'synthetic-client-a' });
      const authenticator = randomUUID(), recovery = randomUUID();
      await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,
        recovery_codes_version=$3,recovery_codes_acknowledged_version=$3 WHERE id=$1`,
        [person.userId, authenticator, recovery]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
        VALUES($1,$2,'synthetic-unused-secret','synthetic-unused-encrypted-codes',true)`,
        [randomUUID(), person.userId]);
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
        factor_authenticator_version=$2,factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$1`,
        [person.sessionId, authenticator]);
      privateState = {
        caseId: null, userId: person.userId, sessionId: person.sessionId, headers: Array.from(person.headers),
      };
      if (configuration.questionsOnly && !configuration.startEmpty) {
        const created = await handle('create-or-resume', { taxYear: 2026, requestId: randomUUID() });
        assert.equal(created.status, 200, 'The ordinary native route creates the questions draft.');
        privateState.caseId = created.value.data.intake.taxFilingCaseId;
      } else if (!configuration.questionsOnly) {
        const created = await runtime.createTaxFilingCase(person.headers, {
          taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
        }, { recheckResourceAccess: runtime.recheckTaxFilingCaseSessionAccess });
        privateState.caseId = created.taxFilingCase.id;
      }
    }
    assert.equal(privateState.userId, 'synthetic-client-a');
    return privateState;
  }

  function requestHeaders(origin) {
    const headers = new globalThis.Headers(privateState.headers);
    headers.set('host', new URL(origin).host);
    headers.set('origin', origin);
    headers.set('sec-fetch-site', 'same-origin');
    if (questionsOnly) {
      // Match the existing production-shaped fixture ingress. The ordinary
      // route still validates these headers before its native resource checks.
      for (const [name, value] of Object.entries({
        'x-forwarded-host': new URL(origin).host, 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
        'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8',
      })) headers.set(name, value);
    }
    return headers;
  }

  async function handle(operation, input) {
    const origin = runtime.caseRequestOrigin;
    const headers = requestHeaders(origin);
    headers.set('content-type', 'application/json');
    const handler = runtime.guidedIntakeHandler ?? runtime.intakeRoute.POST;
    const response = await handler(new globalThis.Request(origin + '/api/account/intake', {
      method: 'POST', headers, body: JSON.stringify({ operation, input }),
    }));
    const value = await response.json();
    if (questionsOnly && operation === 'create-or-resume' && response.status === 200) {
      privateState.caseId = value.data.intake.taxFilingCaseId;
    }
    return { status: response.status, value,
      headers: Array.from(response.headers, ([name, value]) => ({ name, value })) };
  }

  async function handleSession(action, input) {
    assert.ok(['status', 'activity', 'lock'].includes(action), 'Unsupported native session action');
    const origin = runtime.caseRequestOrigin;
    const headers = requestHeaders(origin);
    if (action !== 'status') headers.set('content-type', 'application/json');
    const response = await runtime.guidedSessionHandler(new globalThis.Request(origin + '/api/account/session/' + action, {
      method: action === 'status' ? 'GET' : 'POST', headers,
      ...(action === 'status' ? {} : { body: JSON.stringify(input) }),
    }));
    return { status: response.status, value: await response.json(),
      headers: Array.from(response.headers, ([name, value]) => ({ name, value })) };
  }

  async function handleVersions(operation, input) {
    assert.ok(['read', 'upgrade', 'definition'].includes(operation), 'Unsupported version operation.');
    if (operation === 'definition') return { status: 200, value: { data: runtime.createLocalIntakeRuleDefinition(input) } };
    try {
      const method = operation === 'read' ? runtime.readOwnIntakeVersions : runtime.upgradeOwnIntakeVersions;
      const data = await method(requestHeaders(runtime.caseRequestOrigin), input);
      return { status: 200, value: { data } };
    } catch (error) {
      const status = [400,401,403,409].includes(error.statusCode) ? error.statusCode : 503;
      const code = ['INVALID_REQUEST','UNAUTHORIZED','FORBIDDEN','INTAKE_CHANGED','REQUEST_KEY_REUSED'].includes(error.body?.code)
        ? error.body.code : 'INTAKE_UNAVAILABLE';
      return { status, value: { code } };
    }
  }

  let work = Promise.resolve();
  process.on('message', message => {
    if (message.type === 'resolved') {
      const pending = requests.get(message.id);
      if (!pending) return;
      requests.delete(message.id);
      if (message.failed) pending.reject(new Error('Trusted local document resolver failed.'));
      else pending.resolve(message.value);
      return;
    }
    work = work.then(async () => {
      try {
        if (message.type === 'init') {
          respond({ type: 'result', id: message.id, value: await initialize(message.configuration) });
        } else if (message.type === 'request') {
          respond({ type: 'result', id: message.id, value: await handle(message.operation, message.input) });
        } else if (message.type === 'session') {
          respond({ type: 'result', id: message.id, value: await handleSession(message.action, message.input) });
        } else if (message.type === 'versions') {
          respond({ type: 'result', id: message.id, value: await handleVersions(message.operation, message.input) });
        } else if (message.type === 'stop') {
          respond({ type: 'result', id: message.id, value: { stopped: true } });
          await stop();
        } else assert.fail('Unsupported local bridge command');
      } catch (error) {
        respond({ type: 'result', id: message.id, failed: true,
          error: { name: error.name, message: error.message, code: error.code } });
      }
    });
  });
  process.once('SIGTERM', () => { void stop(); });
  process.once('disconnect', () => { void stop(); });
}

if (process.argv[2] === '--guided-backend'
  && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runGuidedIntakeBackendChild();
}
