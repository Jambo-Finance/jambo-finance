import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { buildNeonRuntimeGrantStatements, getNeonRuntimeProfile } from '../../scripts/neon-runtime-profile.mjs';
import { inspectProvisioningTarget, provisionFounders } from '../../scripts/provision-founders.mjs';
import { createFixture, currentSchemaSnapshot } from './fixture.mjs';
import { createRuntime } from './runtime.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const { Client, Pool } = require('pg');
const { drizzle } = require('drizzle-orm/node-postgres');
const { migrate } = require('drizzle-orm/node-postgres/migrator');
const { readMigrationFiles } = require('drizzle-orm/migrator');
const { generateDrizzleJson, generateMigration } = require('drizzle-kit/api');
const typescript = require('typescript');
const roles = {
  migration: 'fixture_migration_owner', runtime: 'fixture_tax_filing_case_runtime',
  operator: 'fixture_founder_operator', preview: 'fixture_founder_preview',
};
const authTables = ['account', 'passkey', 'rate_limit', 'session', 'session_reference', 'two_factor', 'user', 'verification'];
const currentAuthTables = [...authTables, 'sign_in_policy'];
const migrationsFolder = path.join(app, 'migrations');
const workspaceTables = ['staff_workspace_admin_removal', 'staff_workspace_event',
  'staff_workspace_invitation', 'staff_workspace_membership'];
const intakeTables = ['tax_filing_case_intake', 'tax_filing_case_intake_command'];

// Inspect only the explicitly named trusted schema modules. This does not import
// Staff/Auth/intake services, environment files or shared runtime WIP.
async function trustedSchemaSnapshot(names) {
  const compiled = new Map();
  for (const name of names) {
    const source = await readFile(path.join(app, 'src/database', `${name}.ts`), 'utf8');
    compiled.set(`./${name}`, typescript.transpileModule(source, {
      compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
      fileName: `${name}.ts`,
    }).outputText);
  }
  const modules = new Map();
  function load(name) {
    if (modules.has(name)) return modules.get(name).exports;
    assert.ok(compiled.has(name), `Unexpected trusted schema import: ${name}`);
    const entry = { exports: {} }; modules.set(name, entry);
    new Function('require', 'module', 'exports', compiled.get(name))(specifier => {
      if (specifier.startsWith('.')) return load(specifier);
      assert.ok(['drizzle-orm', 'drizzle-orm/pg-core'].includes(specifier));
      return require(specifier);
    }, entry, entry.exports);
    return entry.exports;
  }
  // Drizzle persists snapshots as JSON, which omits optional undefined fields.
  return JSON.parse(JSON.stringify(generateDrizzleJson(Object.assign({}, ...names.map(name => load(`./${name}`))))));
}

async function workspaceSchemaTables() {
  const snapshot = await trustedSchemaSnapshot(['authentication', 'staff-workspace']);
  return Object.fromEntries(Object.entries(snapshot.tables).filter(([name]) => name.startsWith('public.staff_workspace_')));
}

test('real migration chain and restricted-role tax filing case flow', { timeout: 120000 }, async (t) => {
  const fixture = await createFixture({ schema: 'empty' });
  const pools = [];
  const clients = new Set();
  let runtime;
  t.after(async () => {
    runtime?.close();
    let timer;
    try {
      const results = await Promise.race([
        Promise.allSettled([...clients, ...pools].map((connection) => connection.end())),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Auxiliary fixture connections did not drain')), 3000);
        }),
      ]);
      const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
      if (errors.length) throw new AggregateError(errors, 'Fixture connection cleanup failed');
    } finally {
      clearTimeout(timer);
      // Auxiliary connection failure must never prevent the independent stop.
      await fixture.close();
    }
  });
  t.diagnostic(`Disposable fixture: ${fixture.directory}; TCP disabled; no application credentials`);
  const { pool: owner } = fixture;
  const serverVersion = (await owner.query('SHOW server_version')).rows[0].server_version;
  assert.match(serverVersion, /^18\./, 'This registered-chain rehearsal requires existing PostgreSQL18 server tools.');
  t.diagnostic(`PostgreSQL ${serverVersion}; registered0000–0010 chain`);
  const activeJournal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
  // This historical acceptance keeps its exact0010 boundary as the active
  // application chain gains separately tested additive modules.
  const journal = { ...activeJournal, entries: activeJournal.entries.slice(0, 11) };
  assert.deepEqual(journal.entries.map((entry) => entry.tag), [
    '0000_authentication', '0001_authentication_evidence', '0002_authenticator_version',
    '0003_session_references', '0004_case_foundation', '0005_filing_request_names',
    '0006_tax_filing_case_names', '0007_passkey_credential_uniqueness', '0008_session_access_policy',
    '0009_staff_workspace', '0010_tax_filing_case_intake',
  ]);
  const intake = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0010_snapshot.json'), 'utf8'));
  const reviewedSql = await readFile(path.join(migrationsFolder, '0004_case_foundation.sql'), 'utf8');
  const statements = reviewedSql.split('--> statement-breakpoint').map((sql) => sql.trim()).filter(Boolean);
  await t.test('historical snapshots preserve Auth;0008 matches retained source;0009 adds only workspace', async () => {
    // These names deliberately describe immutable0004, before0005 renames them.
    const historicalTables = ['staff_access', 'filing_case', 'case_client_access',
      'case_support_grant', 'case_message', 'audit_event'];
    assert.equal(statements.length, 33);
    assert.equal(statements.filter((sql) => sql.startsWith('CREATE TABLE')).length, 6);
    assert.equal(statements.filter((sql) => sql.startsWith('ALTER TABLE')).length, 15);
    assert.equal(statements.filter((sql) => /^CREATE (UNIQUE )?INDEX/.test(sql)).length, 12);
    for (const sql of statements) {
      assert.match(sql, /^(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/);
      const table = sql.match(/^(?:CREATE TABLE|ALTER TABLE) "([^"]+)"/)?.[1];
      if (table) assert.ok(historicalTables.includes(table));
      if (sql.startsWith('ALTER TABLE')) assert.match(sql, / ADD CONSTRAINT .+ FOREIGN KEY /);
    }
    const previous = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0003_snapshot.json'), 'utf8'));
    const next = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0004_snapshot.json'), 'utf8'));
    assert.equal(next.prevId, previous.id);
    assert.equal(Object.keys(next.tables).length, 14);
    for (const table of authTables) assert.deepEqual(next.tables[`public.${table}`], previous.tables[`public.${table}`]);
    const renamed = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0005_snapshot.json'), 'utf8'));
    assert.equal(renamed.prevId, next.id);
    for (const table of authTables) assert.deepEqual(renamed.tables[`public.${table}`], next.tables[`public.${table}`]);
    const semantic = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0006_snapshot.json'), 'utf8'));
    assert.equal(semantic.prevId, renamed.id);
    for (const table of authTables) assert.deepEqual(semantic.tables[`public.${table}`], renamed.tables[`public.${table}`]);
    const current = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0007_snapshot.json'), 'utf8'));
    assert.equal(current.prevId, semantic.id);
    assert.deepEqual(Object.keys(current.tables).sort(), Object.keys(semantic.tables).sort());
    for (const [name, table] of Object.entries(semantic.tables)) {
      if (name !== 'public.passkey') assert.deepEqual(current.tables[name], table);
    }
    const expectedPasskey = globalThis.structuredClone(semantic.tables['public.passkey']);
    delete expectedPasskey.indexes.passkey_credentialID_idx;
    expectedPasskey.uniqueConstraints.passkey_credential_id_unique = {
      name: 'passkey_credential_id_unique', nullsNotDistinct: false, columns: ['credential_id'],
    };
    assert.deepEqual(current.tables['public.passkey'], expectedPasskey);
    const policy = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0008_snapshot.json'), 'utf8'));
    assert.equal(policy.prevId, current.id);
    assert.equal(Object.keys(policy.tables).length, 15);
    for (const [name, table] of Object.entries(current.tables)) {
      if (name !== 'public.session') assert.deepEqual(policy.tables[name], table);
    }
    const addedColumns = Object.keys(policy.tables['public.session'].columns)
      .filter((name) => !Object.hasOwn(current.tables['public.session'].columns, name));
    assert.deepEqual(addedColumns.sort(), ['factor_authenticator_version', 'factor_passkey_id', 'factor_recovery_codes_version']);
    assert.ok(policy.tables['public.session'].checkConstraints.session_factor_binding_check);
    assert.ok(policy.tables['public.sign_in_policy'].checkConstraints.sign_in_policy_time_check);
    const sourceCore = await currentSchemaSnapshot();
    // Only the separately verified0010 audit extension differs at this historical
    // boundary. Normalize a generated snapshot, never immutable history/source.
    const currentActionCheck = sourceCore.tables['public.audit_event'].checkConstraints.audit_action_ck;
    const historicalActionCheck = policy.tables['public.audit_event'].checkConstraints.audit_action_ck;
    assert.deepEqual(currentActionCheck, intake.tables['public.audit_event'].checkConstraints.audit_action_ck);
    assert.deepEqual({ ...currentActionCheck, value: currentActionCheck.value.replace(", 'intake.created', 'intake.saved'", '') }, historicalActionCheck);
    sourceCore.tables['public.audit_event'].checkConstraints.audit_action_ck = globalThis.structuredClone(historicalActionCheck);
    assert.deepEqual(await generateMigration(policy, sourceCore), [], 'Saved0008 must match retained source apart from the explicitly verified0010 audit actions');
    const workspace = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0009_snapshot.json'), 'utf8'));
    assert.equal(workspace.prevId, policy.id);
    assert.equal(Object.keys(workspace.tables).length, 19);
    for (const [name, table] of Object.entries(policy.tables)) assert.deepEqual(workspace.tables[name], table, name);
    const added = Object.keys(workspace.tables).filter(name => !Object.hasOwn(policy.tables, name)).sort();
    assert.deepEqual(added, workspaceTables.map(name => `public.${name}`));
    assert.deepEqual(await workspaceSchemaTables(), Object.fromEntries(added.map(name => [name, workspace.tables[name]])),
      'Saved workspace table definitions must match the trusted schema source');
    const workspaceStatements = (await readFile(path.join(migrationsFolder, '0009_staff_workspace.sql'), 'utf8'))
      .split('--> statement-breakpoint').map(statement => statement.trim()).filter(Boolean);
    assert.equal(workspaceStatements.length, 19);
    assert.equal(workspaceStatements.filter(statement => statement.startsWith('CREATE TABLE')).length, 4);
    assert.equal(workspaceStatements.filter(statement => statement.startsWith('ALTER TABLE')).length, 7);
    assert.equal(workspaceStatements.filter(statement => /^CREATE (UNIQUE )?INDEX/.test(statement)).length, 8);
    assert.deepEqual(workspaceStatements, (await generateMigration(policy, workspace)).map(statement => statement.trim()));
    for (const statement of workspaceStatements) {
      const target = statement.match(/^(?:CREATE TABLE|ALTER TABLE) "([^"]+)"/)?.[1]
        ?? statement.match(/^CREATE (?:UNIQUE )?INDEX "[^"]+" ON "([^"]+)"/)?.[1];
      assert.ok(workspaceTables.includes(target), `Only new workspace tables may change: ${target}`);
      assert.match(statement, /^(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/);
      if (statement.startsWith('ALTER TABLE')) assert.match(statement, / ADD CONSTRAINT .+ FOREIGN KEY /);
    }
  });

  await t.test('0010 snapshot adds only two intake tables and two audit actions and matches trusted schema source', async () => {
    const workspace = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0009_snapshot.json'), 'utf8'));
    assert.equal(intake.prevId, workspace.id);
    assert.notEqual(intake.id, workspace.id);
    assert.equal(Object.keys(intake.tables).length, 21);
    const beforeAction = workspace.tables['public.audit_event'].checkConstraints.audit_action_ck;
    const afterAction = intake.tables['public.audit_event'].checkConstraints.audit_action_ck;
    assert.doesNotMatch(beforeAction.value, /intake\.(created|saved)/);
    assert.deepEqual({ ...afterAction, value: afterAction.value.replace(", 'intake.created', 'intake.saved'", '') }, beforeAction);
    for (const [name, table] of Object.entries(workspace.tables)) {
      const expected = globalThis.structuredClone(table);
      if (name === 'public.audit_event') expected.checkConstraints.audit_action_ck = afterAction;
      assert.deepEqual(intake.tables[name], expected, name);
    }
    assert.deepEqual(Object.keys(intake.tables).filter(name => !Object.hasOwn(workspace.tables, name)).sort(),
      intakeTables.map(name => `public.${name}`));
    const intakeStatements = (await readFile(path.join(migrationsFolder, '0010_tax_filing_case_intake.sql'), 'utf8'))
      .split('--> statement-breakpoint').map(statement => statement.trim()).filter(Boolean);
    assert.equal(intakeStatements.length, 8);
    assert.equal(intakeStatements.filter(statement => statement.startsWith('CREATE TABLE')).length, 2);
    assert.equal(intakeStatements.filter(statement => /^CREATE (UNIQUE )?INDEX/.test(statement)).length, 1);
    assert.equal(intakeStatements.filter(statement => / ADD CONSTRAINT .+ FOREIGN KEY /.test(statement)).length, 3);
    assert.equal(intakeStatements.filter(statement => statement === 'ALTER TABLE "audit_event" DROP CONSTRAINT "audit_action_ck";').length, 1);
    assert.equal(intakeStatements.filter(statement => statement.startsWith('ALTER TABLE "audit_event" ADD CONSTRAINT "audit_action_ck" CHECK')).length, 1);
    assert.deepEqual(intakeStatements, (await generateMigration(workspace, intake)).map(statement => statement.trim()));
    for (const statement of intakeStatements) {
      if (statement.startsWith('ALTER TABLE "audit_event"')) continue;
      const target = statement.match(/^(?:CREATE TABLE|ALTER TABLE) "([^"]+)"/)?.[1]
        ?? statement.match(/^CREATE (?:UNIQUE )?INDEX "[^"]+" ON "([^"]+)"/)?.[1];
      assert.ok(intakeTables.includes(target), `Only new intake tables or the exact audit action check may change: ${target}`);
      assert.match(statement, /^(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/);
      if (statement.startsWith('ALTER TABLE')) assert.match(statement, / ADD CONSTRAINT .+ FOREIGN KEY /);
    }
    const source = await trustedSchemaSnapshot(['authentication', 'session-references', 'sign-in-policy',
      'staff-access', 'tax-filing-cases', 'tax-filing-case-messages', 'audit-events',
      'staff-workspace', 'tax-filing-case-intake']);
    assert.equal(Object.keys(source.tables).length, 21);
    assert.deepEqual(await generateMigration(intake, source), [], 'Saved0010 must reproduce the complete trusted current schema');
    const schemaConfiguration = await readFile(path.join(app, 'drizzle.config.ts'), 'utf8');
    for (const name of ['staff-workspace', 'tax-filing-case-intake']) {
      assert.ok(schemaConfiguration.includes(`'./src/database/${name}.ts'`));
    }
  });

  await owner.query('REVOKE ALL ON DATABASE postgres FROM PUBLIC');
  await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  for (const role of Object.values(roles)) {
    // Constants above, never caller-provided identifiers.
    await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
    await owner.query(`GRANT CONNECT ON DATABASE postgres TO ${role}`);
    await owner.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  }
  await owner.query(`GRANT CREATE ON DATABASE postgres TO ${roles.migration}`);
  await owner.query(`GRANT CREATE ON SCHEMA public TO ${roles.migration}`);
  function connection(role) {
    return { host: fixture.directory, port: owner.options.port, user: role, database: 'postgres',
      password: () => '', ssl: false, connectionTimeoutMillis: 5000,
      statement_timeout: 10000, query_timeout: 15000, application_name: 'tax-filing-case-chain-fixture' };
  }
  function poolFor(role) {
    const pool = new Pool({ ...connection(role), max: 3 });
    pools.push(pool);
    return pool;
  }
  async function clientFor(role, work) {
    const client = new Client(connection(role));
    clients.add(client);
    await client.connect();
    try { return await work(client); }
    finally { await client.end(); clients.delete(client); }
  }
  const migrationPool = poolFor(roles.migration);
  const migrationDatabase = drizzle({ client: migrationPool });
  async function migrationPrefix(count) {
    const folder = path.join(fixture.directory, `migration-prefix-${count}`);
    await mkdir(path.join(folder, 'meta'), { recursive: true });
    await writeFile(path.join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, count) }));
    for (const entry of journal.entries.slice(0, count)) {
      await writeFile(path.join(folder, `${entry.tag}.sql`), await readFile(path.join(migrationsFolder, `${entry.tag}.sql`)));
    }
    return folder;
  }
  const authFolder = await migrationPrefix(4);
  const semanticFolder = await migrationPrefix(7);
  const passkeyFolder = await migrationPrefix(8);
  const policyFolder = await migrationPrefix(9);
  const workspaceFolder = await migrationPrefix(10);
  const intakeFolder = await migrationPrefix(11);
  async function authShape(tables = authTables) {
    return (await owner.query(`SELECT c.relname,
      (SELECT json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid,a.atttypmod),
        'required', a.attnotnull, 'default', pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum)
       FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
       WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS columns,
      (SELECT json_agg(pg_get_constraintdef(k.oid) ORDER BY k.conname)
       FROM pg_constraint k WHERE k.conrelid=c.oid) AS constraints,
      (SELECT json_agg(pg_get_indexdef(i.indexrelid) ORDER BY i.indexrelid::regclass::text)
       FROM pg_index i WHERE i.indrelid=c.oid) AS indexes
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname`, [tables])).rows;
  }
  let beforeAuth;
  let currentAuth;
  await t.test('0000–0003 apply as a distinct non-superuser migration owner', async () => {
    await migrate(migrationDatabase, { migrationsFolder: authFolder });
    beforeAuth = await authShape();
    assert.equal(beforeAuth.length, 8);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).rows[0].n, 4);
  });
  await t.test('0004–0006 preserve Auth; semantic schema and real journal match; rerun is a no-op', async () => {
    // Deliberately stop before0007 so its authorized Auth change cannot hide
    // a regression in the historical tax filing case migration boundary.
    await migrate(migrationDatabase, { migrationsFolder: semanticFolder });
    assert.deepEqual(await authShape(), beforeAuth);
    const expected = readMigrationFiles({ migrationsFolder: semanticFolder }).map((entry) => ({ hash: entry.hash, createdAt: String(entry.folderMillis) }));
    const actual = (await owner.query('SELECT hash, created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    assert.deepEqual(actual, expected);
    const tables = (await owner.query("SELECT tablename, tableowner FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
    assert.equal(tables.length, 14);
    assert.ok(tables.every((table) => table.tableowner === roles.migration));
    const renamedSql = await readFile(path.join(migrationsFolder, '0006_tax_filing_case_names.sql'), 'utf8');
    assert.equal(expected.at(-1).hash, createHash('sha256').update(renamedSql).digest('hex'));
    await migrate(migrationDatabase, { migrationsFolder: semanticFolder });
    assert.deepEqual((await owner.query('SELECT hash, created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows, actual);
  });
  await t.test('0007 installs only passkey credential uniqueness under the migration owner', async () => {
    await migrate(migrationDatabase, { migrationsFolder: passkeyFolder });
    const passkeyAuth = await authShape();
    assert.deepEqual(passkeyAuth.filter((table) => table.relname !== 'passkey'), beforeAuth.filter((table) => table.relname !== 'passkey'));
    const priorPasskey = beforeAuth.find((table) => table.relname === 'passkey');
    const currentPasskey = passkeyAuth.find((table) => table.relname === 'passkey');
    const oldIndex = 'CREATE INDEX "passkey_credentialID_idx" ON public.passkey USING btree (credential_id)';
    assert.ok(priorPasskey.indexes.includes(oldIndex));
    assert.deepEqual({
      ...currentPasskey, constraints: [...currentPasskey.constraints].sort(), indexes: [...currentPasskey.indexes].sort(),
    }, {
      ...priorPasskey, constraints: [...priorPasskey.constraints, 'UNIQUE (credential_id)'].sort(),
      indexes: [...priorPasskey.indexes.filter((index) => index !== oldIndex),
        'CREATE UNIQUE INDEX passkey_credential_id_unique ON public.passkey USING btree (credential_id)'].sort(),
    });
    const expected = readMigrationFiles({ migrationsFolder: passkeyFolder }).map((entry) => ({ hash: entry.hash, createdAt: String(entry.folderMillis) }));
    const actual = (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    assert.deepEqual(actual, expected);
    assert.equal(actual.length, 8);
    const reviewedPasskeySql = await readFile(path.join(migrationsFolder, '0007_passkey_credential_uniqueness.sql'), 'utf8');
    const passkeyStatements = reviewedPasskeySql.split('--> statement-breakpoint').map((statement) => statement.trim()).filter(Boolean);
    assert.deepEqual([...passkeyStatements].sort(), [
      'DROP INDEX "passkey_credentialID_idx";',
      'ALTER TABLE "passkey" ADD CONSTRAINT "passkey_credential_id_unique" UNIQUE("credential_id");',
    ].sort());
    assert.equal(expected.at(-1).hash, createHash('sha256').update(reviewedPasskeySql).digest('hex'));
    await migrate(migrationDatabase, { migrationsFolder: passkeyFolder });
    assert.deepEqual(await authShape(), passkeyAuth);
    assert.deepEqual((await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows, actual);
  });
  await t.test('0008 clears every unbound legacy proof without inventing policy or changing session identity', async () => {
    const legacyUserId = 'synthetic-pre-policy-user';
    const legacyMethods = [null, 'totp', 'passkey', 'recovery-code'];
    await migrationPool.query(`INSERT INTO "user"(id,name,email,email_verified)
      VALUES($1,'Synthetic legacy session owner','migration-legacy@example.invalid',true)`, [legacyUserId]);
    for (const [index, method] of legacyMethods.entries()) {
      await migrationPool.query(`INSERT INTO session(id,user_id,token,expires_at,created_at,updated_at,factor_method,factor_verified_at)
        VALUES($1,$2,$3,'2026-11-08T12:00:00.123456Z','2026-11-07T12:00:00.123456Z',
          '2026-11-07T12:00:00.123456Z',$4,CASE WHEN $4::text IS NULL THEN NULL ELSE '2026-11-07T12:00:01.123456Z'::timestamptz END)`,
      [`synthetic-legacy-session-${index}`, legacyUserId, `synthetic-legacy-token-${index}`, method]);
    }
    const before = (await migrationPool.query('SELECT to_jsonb(s) AS row FROM session s WHERE user_id=$1 ORDER BY id', [legacyUserId])).rows;
    const priorShape = await authShape();
    await migrate(migrationDatabase, { migrationsFolder: policyFolder });
    currentAuth = await authShape(currentAuthTables);
    assert.equal(currentAuth.length, 9);
    assert.deepEqual(currentAuth.filter((table) => !['session', 'sign_in_policy'].includes(table.relname)),
      priorShape.filter((table) => table.relname !== 'session'));
    const after = (await migrationPool.query('SELECT to_jsonb(s) AS row FROM session s WHERE user_id=$1 ORDER BY id', [legacyUserId])).rows;
    assert.deepEqual(after, before.map(({ row }) => ({ row: { ...row, factor_method: null, factor_verified_at: null,
      factor_authenticator_version: null, factor_recovery_codes_version: null, factor_passkey_id: null } })));
    assert.equal((await migrationPool.query('SELECT count(*)::int AS n FROM sign_in_policy')).rows[0].n, 0,
      'Migration must not manufacture sign-in groups, activity timestamps or fresh factor provenance');
    // The new constraint must reject both proof without provenance and a
    // provenance-only record that would otherwise pass a CHECK as SQL UNKNOWN.
    await assert.rejects(migrationPool.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp()
      WHERE id=$1`, ['synthetic-legacy-session-0']), (error) => error.code === '23514');
    await assert.rejects(migrationPool.query('UPDATE session SET factor_passkey_id=$1 WHERE id=$2',
      ['synthetic-passkey', 'synthetic-legacy-session-0']), (error) => error.code === '23514');
    await assert.rejects(migrationPool.query(`INSERT INTO sign_in_policy(sign_in_id,user_id,signed_in_at,
      absolute_expires_at,last_activity_at,revision) VALUES($1,$2,'2026-11-07T12:00:00Z',
        '2026-11-07T20:00:01Z','2026-11-07T12:00:00Z',$3)`, [randomUUID(), legacyUserId, randomUUID()]),
    (error) => error.code === '23514');
    const expected = readMigrationFiles({ migrationsFolder: policyFolder }).map((entry) => ({ hash: entry.hash, createdAt: String(entry.folderMillis) }));
    const history = (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    assert.equal(history.length, 9);
    assert.deepEqual(history, expected);
    const tables = (await owner.query("SELECT tablename,tableowner FROM pg_tables WHERE schemaname='public'")).rows;
    assert.equal(tables.length, 15);
    assert.ok(tables.every((table) => table.tableowner === roles.migration));
    await migrate(migrationDatabase, { migrationsFolder: policyFolder });
    assert.deepEqual((await migrationPool.query('SELECT to_jsonb(s) AS row FROM session s WHERE user_id=$1 ORDER BY id', [legacyUserId])).rows, after);
    assert.deepEqual(await authShape(currentAuthTables), currentAuth);
    assert.deepEqual((await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows, history);
    // Remove only this test's synthetic legacy owner before native sign-in
    // counting; the FK deletes its four native rows, never a shared database.
    await migrationPool.query('DELETE FROM "user" WHERE id=$1', [legacyUserId]);
  });

  await t.test('0009 preserves populated retained records and adds four empty tables with a no-op rerun', async () => {
    const userId = 'synthetic-workspace-upgrade-user';
    await migrationPool.query(`INSERT INTO "user"(id,name,email,email_verified)
      VALUES($1,'Synthetic workspace upgrade owner','workspace-upgrade@example.invalid',true)`, [userId]);
    try {
      await migrationPool.query(`INSERT INTO account(id,account_id,provider_id,user_id,password,updated_at)
        VALUES('synthetic-workspace-account',$1,'credential',$1,'SYNTHETIC-NOT-A-REAL-HASH',clock_timestamp())`, [userId]);
      await migrationPool.query(`INSERT INTO session(id,user_id,token,expires_at,updated_at)
        VALUES('synthetic-workspace-session',$1,'SYNTHETIC-NOT-A-REAL-TOKEN',
          clock_timestamp()+interval '1 hour',clock_timestamp())`, [userId]);
      const retained = (await owner.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows
        .map(row => row.tablename);
      assert.equal(retained.length, 15);
      async function retainedRows() {
        const rows = {};
        for (const table of retained) {
          assert.match(table, /^[a-z_]+$/);
          rows[table] = (await owner.query(`SELECT to_jsonb(t) AS row FROM public."${table}" t ORDER BY to_jsonb(t)::text`)).rows;
        }
        return rows;
      }
      const beforeRows = await retainedRows(), beforeShape = await authShape(currentAuthTables);
      const prefixHistory = (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
      assert.equal(prefixHistory.length, 9);
      await migrate(migrationDatabase, { migrationsFolder: workspaceFolder });
      assert.deepEqual(await retainedRows(), beforeRows);
      assert.deepEqual(await authShape(currentAuthTables), beforeShape);
      const history = (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
      assert.equal(history.length, 10);
      assert.deepEqual(history.slice(0, 9), prefixHistory);
      assert.deepEqual(history, readMigrationFiles({ migrationsFolder: workspaceFolder })
        .map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
      const tables = (await owner.query("SELECT tablename,tableowner FROM pg_tables WHERE schemaname='public'")).rows;
      assert.equal(tables.length, 19);
      assert.ok(tables.every(table => table.tableowner === roles.migration));
      assert.deepEqual(tables.map(table => table.tablename).filter(name => !retained.includes(name)).sort(), workspaceTables);
      for (const table of workspaceTables) {
        assert.equal((await migrationPool.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n, 0,
          'Schema migration must not create memberships, invitations, removals or events');
      }
      await migrate(migrationDatabase, { migrationsFolder: workspaceFolder });
      assert.deepEqual((await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows, history);
      assert.deepEqual(await retainedRows(), beforeRows);
      assert.deepEqual(await authShape(currentAuthTables), beforeShape);
    } finally {
      // Only this fixture's synthetic owner and its cascading native rows.
      await migrationPool.query('DELETE FROM "user" WHERE id=$1', [userId]);
    }
  });

  await t.test('0010 preserves populated retained records and adds only empty intake tables and audit actions with a no-op rerun', async () => {
    const userId = 'synthetic-intake-upgrade-user';
    await migrationPool.query(`INSERT INTO "user"(id,name,email,email_verified)
      VALUES($1,'Synthetic intake upgrade owner','intake-upgrade@example.invalid',true)`, [userId]);
    try {
      const retained = (await owner.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows
        .map(row => row.tablename);
      assert.equal(retained.length, 19);
      async function retainedRows() {
        const rows = {};
        for (const table of retained) {
          assert.match(table, /^[a-z_]+$/);
          rows[table] = (await owner.query(`SELECT to_jsonb(t) AS row FROM public."${table}" t ORDER BY to_jsonb(t)::text`)).rows;
        }
        return rows;
      }
      const actionCheck = async () => (await owner.query(`SELECT pg_get_constraintdef(oid) AS definition
        FROM pg_constraint WHERE conrelid='audit_event'::regclass AND conname='audit_action_ck'`)).rows[0].definition;
      const beforeRows = await retainedRows(), beforeShape = await authShape(retained), beforeAction = await actionCheck();
      const prefixHistory = (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
      assert.equal(prefixHistory.length, 10);
      await migrate(migrationDatabase, { migrationsFolder: intakeFolder });
      const afterShape = await authShape(retained), afterAction = await actionCheck();
      assert.doesNotMatch(beforeAction, /intake\.(created|saved)/);
      assert.match(afterAction, /intake\.created/);
      assert.match(afterAction, /intake\.saved/);
      for (const table of beforeShape) {
        const current = afterShape.find(value => value.relname === table.relname);
        if (table.relname !== 'audit_event') assert.deepEqual(current, table);
        else assert.deepEqual({ ...current, constraints: current.constraints.filter(value => value !== afterAction) },
          { ...table, constraints: table.constraints.filter(value => value !== beforeAction) });
      }
      assert.deepEqual(await retainedRows(), beforeRows);
      const history = (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
      assert.equal(history.length, 11);
      assert.deepEqual(history.slice(0, 10), prefixHistory);
      assert.deepEqual(history, readMigrationFiles({ migrationsFolder: intakeFolder })
        .map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
      const tables = (await owner.query("SELECT tablename,tableowner FROM pg_tables WHERE schemaname='public'")).rows;
      assert.equal(tables.length, 21);
      assert.ok(tables.every(table => table.tableowner === roles.migration));
      assert.deepEqual(tables.map(table => table.tablename).filter(name => !retained.includes(name)).sort(), intakeTables);
      for (const table of intakeTables) {
        assert.equal((await migrationPool.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n, 0,
          'Schema migration must not create intake answers or command receipts');
      }
      await migrate(migrationDatabase, { migrationsFolder: intakeFolder });
      assert.deepEqual((await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows, history);
      assert.deepEqual(await retainedRows(), beforeRows);
      assert.deepEqual(await authShape(retained), afterShape);
    } finally {
      await migrationPool.query('DELETE FROM "user" WHERE id=$1', [userId]);
    }
  });

  // Exercise the reviewed candidate on this fresh fixture role. Adding narrow
  // column grants over broad CRUD would not establish the effective boundary.
  for (const statement of buildNeonRuntimeGrantStatements(roles.runtime)) await owner.query(statement);
  await owner.query(`GRANT SELECT ON public.staff_workspace_membership TO "${roles.runtime}"`);
  for (const role of [roles.operator, roles.preview]) {
    await owner.query(`GRANT USAGE ON SCHEMA drizzle TO ${role}`);
    await owner.query(`GRANT SELECT (id, email_verified) ON public."user" TO ${role}`);
    await owner.query(`GRANT SELECT ON public.staff_access, public.audit_event, drizzle.__drizzle_migrations TO ${role}`);
  }
  await owner.query(`GRANT UPDATE (updated_at) ON public."user", public.staff_access TO ${roles.operator}`);
  await owner.query(`GRANT INSERT (user_id,status,can_handle_support,can_manage_support,revision) ON public.staff_access TO ${roles.operator}`);
  await owner.query(`GRANT INSERT (actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
    ON public.audit_event TO ${roles.operator}`);
  const web = poolFor(roles.runtime);
  runtime = await createRuntime(web, { fixtureOwnerPool: owner });
  const founder = await runtime.seed({ id: 'synthetic-founder-A' });
  const cofounder = await runtime.seed({ id: 'synthetic-founder-B' });
  const staff = await runtime.seed({ id: 'synthetic-staff' });
  const customer = await runtime.seed({ id: 'synthetic-client' });
  const stranger = await runtime.seed({ id: 'synthetic-outsider' });
  let manifest;
  await t.test('current native sign-in creates matching session references and policy groups atomically', async () => {
    const rows = (await owner.query(`SELECT s.id, r.native_session_id, r.user_id,
      encode(sha256(s.token::bytea), 'hex') = r.token_fingerprint AS fingerprint_matches,
      r.retain_until > s.expires_at AS retained FROM session s LEFT JOIN session_reference r ON r.native_session_id=s.id`)).rows;
    assert.equal(rows.length, 10);
    assert.ok(rows.every((row) => row.id === row.native_session_id && row.fingerprint_matches && row.retained));
    assert.equal((await owner.query(`SELECT count(*)::int AS n FROM session s
      JOIN session_reference r ON r.native_session_id=s.id AND r.user_id=s.user_id
      JOIN sign_in_policy p ON p.sign_in_id=r.sign_in_id AND p.user_id=s.user_id`)).rows[0].n, 10);
  });
  await t.test('a live native cookie with no policy row requires full sign-in and gains no resource access', async () => {
    const person = await runtime.seed();
    const before = await runtime.readSessionPolicyStatus(person.headers, 'client');
    assert.notEqual(before.reason, 'SESSION_POLICY_REQUIRED');
    assert.ok(before.signInId, 'Native sign-in creates its policy group even before factor setup');
    await owner.query(`DELETE FROM sign_in_policy WHERE sign_in_id=(
      SELECT sign_in_id FROM session_reference WHERE native_session_id=$1)`, [person.sessionId]);
    assert.deepEqual((await runtime.resolveCurrentSession(person.headers)).userId, person.userId);
    const status = await runtime.readSessionPolicyStatus(person.headers, 'client');
    assert.equal(status.state, 'reauthentication-required');
    assert.equal(status.reason, 'SESSION_POLICY_REQUIRED');
  });
  await t.test('founder preview makes no writes; restricted apply and exact retry use actual migration history', async () => {
    const inspected = await clientFor(roles.operator, inspectProvisioningTarget);
    manifest = { version: 1, requestId: randomUUID(), founderUserIds: [founder.userId, cofounder.userId],
      target: { host: fixture.directory, port: owner.options.port, transport: 'unix', database: 'postgres', role: roles.operator, ...inspected } };
    const preview = { ...manifest, target: { ...manifest.target, role: roles.preview } };
    assert.equal((await clientFor(roles.preview, (client) => provisionFounders(client, preview))).status, 'ready');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM staff_access')).rows[0].n, 0);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM audit_event')).rows[0].n, 0);
    assert.equal((await clientFor(roles.operator, (client) => provisionFounders(client, manifest, { mode: 'apply' }))).status, 'provisioned');
    assert.equal((await clientFor(roles.operator, (client) => provisionFounders(client, manifest, { mode: 'apply' }))).status, 'already_provisioned');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM staff_access WHERE can_manage_support')).rows[0].n, 2);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM audit_event WHERE action='staff.bootstrap'")).rows[0].n, 2);
  });

  await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support) VALUES ($1,'active',true)`, [staff.userId]);
  async function newTaxFilingCase() {
    const created = await runtime.createTaxFilingCase(customer.headers, {
      taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
    });
    return created.taxFilingCase;
  }
  function assignment(row, person = staff) {
    return { taxFilingCaseId: row.id, staffUserId: person.userId, kind: 'primary', expectedTaxFilingCaseRevision: row.revision,
      requestId: randomUUID(), reason: 'Synthetic restricted-role assignment' };
  }
  function reply(row, grant) {
    return { taxFilingCaseId: row.id, grantId: grant.grantId, clientRequestId: randomUUID(), body: 'Synthetic restricted-role reply' };
  }
  async function denied(work, status = 403) {
    await assert.rejects(work, (error) => error.statusCode === status);
  }
  async function state(taxFilingCaseId) {
    return (await owner.query(`SELECT revision,last_message_number,
      (SELECT count(*)::int FROM tax_filing_case_message WHERE tax_filing_case_id=$1) AS messages,
      (SELECT count(*)::int FROM audit_event WHERE tax_filing_case_id=$1) AS audits
      FROM tax_filing_case WHERE id=$1`, [taxFilingCaseId])).rows[0];
  }
  const row = await newTaxFilingCase();
  let grant;
  let command;
  await t.test('SELECT-only staff eligibility cannot lock; UPDATE(updated_at) enables the actual service', async () => {
    await owner.query(`REVOKE UPDATE(updated_at) ON staff_access FROM ${roles.runtime}`);
    try {
      await denied(() => runtime.assignSupport(founder.headers, assignment(row)), 500);
      assert.deepEqual(await state(row.id), { revision: 1, last_message_number: '0', messages: 0, audits: 2 });
    } finally { await owner.query(`GRANT UPDATE(updated_at) ON staff_access TO ${roles.runtime}`); }
    grant = await runtime.assignSupport(founder.headers, assignment(row));
    assert.equal(grant.taxFilingCaseRevision, 2);
  });
  await t.test('restricted role runs assignment, reply, exact retry and authorized client history', async () => {
    command = reply(row, grant);
    const saved = await runtime.replyAsStaff(staff.headers, command);
    assert.deepEqual(await runtime.replyAsStaff(staff.headers, command), saved);
    await denied(() => runtime.replyAsStaff(staff.headers, { ...command, body: 'Changed retry' }), 409);
    const history = await runtime.readTaxFilingCaseConversation(customer.headers, { taxFilingCaseId: row.id });
    assert.equal(history.messages.length, 1);
    assert.equal(history.messages[0].body, command.body);
    assert.deepEqual(await state(row.id), { revision: 2, last_message_number: '1', messages: 1, audits: 4 });
  });
  await t.test('restricted role creates only an own draft and supports client reply retries', async () => {
    const input = { taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID() };
    const created = await runtime.createTaxFilingCase(customer.headers, input);
    assert.equal(created.taxFilingCase.workflowState, 'DRAFT');
    assert.deepEqual(created.access, { kind: 'client', membershipRevision: 1 });
    assert.deepEqual(await runtime.createTaxFilingCase(customer.headers, input), created);
    const command = { taxFilingCaseId: created.taxFilingCase.id, membershipRevision: 1,
      clientRequestId: randomUUID(), body: 'Synthetic client question' };
    const sent = await runtime.replyAsClient(customer.headers, command);
    assert.equal(sent.authorUserId, customer.userId);
    assert.deepEqual(await runtime.replyAsClient(customer.headers, command), sent);
    await denied(() => runtime.replyAsClient(stranger.headers, command));
    await denied(() => runtime.replyAsClient(founder.headers, command));
    assert.deepEqual(await state(created.taxFilingCase.id), { revision: 1, last_message_number: '1', messages: 1, audits: 3 });
  });
  await t.test('restricted role lists only its scope and refreshes independent workspace permissions', async () => {
    const before = await state(row.id);
    const clientList = await runtime.listTaxFilingCases(customer.headers);
    assert.equal(clientList.taxFilingCases.length, 2);
    assert.ok(clientList.taxFilingCases.some((item) => item.id === row.id));
    assert.deepEqual((await runtime.listTaxFilingCases(stranger.headers)).taxFilingCases, []);
    assert.deepEqual((await runtime.listTaxFilingCases(staff.headers, { scope: 'staff' })).taxFilingCases.map((item) => item.id), [row.id]);
    assert.equal((await runtime.listTaxFilingCases(founder.headers, { scope: 'manager' })).taxFilingCases.length, 2);
    await denied(() => runtime.listTaxFilingCases(customer.headers, { scope: 'manager' }));
    assert.deepEqual((await runtime.readTaxFilingCaseConversation(founder.headers, { taxFilingCaseId: row.id })).permissions,
      { manageSupport: true, staffReply: null, clientReply: null, pickSupportStaff: true });
    assert.deepEqual((await runtime.readTaxFilingCaseConversation(staff.headers, { taxFilingCaseId: row.id })).permissions,
      { manageSupport: false, staffReply: { grantId: grant.grantId }, clientReply: null, pickSupportStaff: false });
    assert.deepEqual((await runtime.readTaxFilingCaseConversation(customer.headers, { taxFilingCaseId: row.id })).permissions,
      { manageSupport: false, staffReply: null, clientReply: { membershipRevision: 1 } });
    assert.deepEqual(await state(row.id), before);
  });
  await t.test('missing membership INSERT privilege rolls back creation with no partial tax filing case or audit', async () => {
    const creationRequestId = randomUUID();
    const before = (await owner.query('SELECT count(*)::int AS n FROM audit_event')).rows[0].n;
    await owner.query(`REVOKE INSERT ON tax_filing_case_client_access FROM ${roles.runtime}`);
    try {
      await denied(() => runtime.createTaxFilingCase(customer.headers, {
        taxYear: 2026, serviceCode: 'individual_return', creationRequestId,
      }), 500);
    } finally { await owner.query(`GRANT INSERT ON tax_filing_case_client_access TO ${roles.runtime}`); }
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM tax_filing_case WHERE creation_request_id=$1', [creationRequestId])).rows[0].n, 0);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM audit_event')).rows[0].n, before);
  });
  await t.test('native session alone grants no tax filing case authority or assignment rights', async () => {
    await denied(() => runtime.readTaxFilingCaseConversation(stranger.headers, { taxFilingCaseId: row.id }));
    await denied(() => runtime.replyAsStaff(customer.headers, reply(row, grant)));
    const unrelated = await newTaxFilingCase();
    await denied(() => runtime.assignSupport(staff.headers, assignment(unrelated)));
  });

  const forbidden = [
    ['delete an identity', 'DELETE FROM "user" WHERE false'],
    ['delete a credential', 'DELETE FROM account WHERE false'],
    ['rewrite a credential', 'UPDATE account SET password=password WHERE false'],
    ['extend a native session', 'UPDATE session SET expires_at=expires_at WHERE false'],
    ['remove a factor', 'DELETE FROM two_factor WHERE false'],
    ['remove a passkey', 'DELETE FROM passkey WHERE false'],
    ['rename a passkey', 'UPDATE passkey SET name=name WHERE false'],
    ['rewrite a challenge', 'UPDATE verification SET value=value WHERE false'],
    ['rewrite a retained session reference', 'UPDATE session_reference SET user_id=user_id WHERE false'],
    ['delete a retained session reference', 'DELETE FROM session_reference WHERE false'],
    ['reset a sign-in start', 'UPDATE sign_in_policy SET signed_in_at=signed_in_at WHERE false'],
    ['extend a sign-in deadline', 'UPDATE sign_in_policy SET absolute_expires_at=absolute_expires_at WHERE false'],
    ['delete a sign-in policy', 'DELETE FROM sign_in_policy WHERE false'],
    ['promote staff', 'UPDATE staff_access SET can_manage_support=true'],
    ['change eligibility', "UPDATE staff_access SET status='suspended'"],
    ['reset eligibility generation', 'UPDATE staff_access SET revision=revision+1'],
    ['insert a manager', `INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES('synthetic-outsider','active',true,true)`],
    ['delete eligibility', 'DELETE FROM staff_access'],
    ['truncate eligibility', 'TRUNCATE staff_access'],
    ['edit client membership', 'UPDATE tax_filing_case_client_access SET revision=revision+1'],
    ['truncate client membership', 'TRUNCATE tax_filing_case_client_access'],
    ['delete client membership', 'DELETE FROM tax_filing_case_client_access'],
    ['change filing identity', 'UPDATE tax_filing_case SET tax_year=2025'],
    ['change filing workflow', "UPDATE tax_filing_case SET workflow_state='COMPLETED'"],
    ['change tax filing case creator', "UPDATE tax_filing_case SET created_by_user_id='synthetic-outsider'"],
    ['delete a tax filing case', 'DELETE FROM tax_filing_case'],
    ['rewrite grant identity', "UPDATE tax_filing_case_support_grant SET staff_user_id='synthetic-outsider'"],
    ['rewrite grant generation', 'UPDATE tax_filing_case_support_grant SET staff_revision=99'],
    ['delete grant history', 'DELETE FROM tax_filing_case_support_grant'],
    ['rewrite messages', "UPDATE tax_filing_case_message SET body='Tampered'"],
    ['delete messages', 'DELETE FROM tax_filing_case_message'],
    ['truncate messages', 'TRUNCATE tax_filing_case_message'],
    ['rewrite audit', "UPDATE audit_event SET action='tax_filing_case.created'"],
    ['delete audit', 'DELETE FROM audit_event'],
    ['truncate audit', 'TRUNCATE audit_event'],
    ['read migration history', 'SELECT * FROM drizzle.__drizzle_migrations'],
    ['rewrite migration history', 'DELETE FROM drizzle.__drizzle_migrations'],
    ['create public objects', 'CREATE TABLE public.forbidden_runtime_table(id int)'],
    ['alter retained schema', 'ALTER TABLE tax_filing_case_message ADD COLUMN forbidden int'],
    ['switch to migration owner', `SET ROLE ${roles.migration}`],
    ['switch to provisioning operator', `SET ROLE ${roles.operator}`],
  ];
  for (const [name, sql] of forbidden) await t.test(`database denies runtime ability to ${name}`, async () => {
    // An independent statement keeps each expected permission error out of a transaction.
    await assert.rejects(web.query(sql), (error) => error.code === '42501');
  });
  await t.test('effective relation and column privileges match the shared candidate without table-level UPDATE', async () => {
    const membershipRights = (await web.query(`SELECT
      has_table_privilege(current_user,'public.staff_workspace_membership','SELECT') AS can_select,
      has_any_column_privilege(current_user,'public.staff_workspace_membership','INSERT') AS can_insert,
      has_any_column_privilege(current_user,'public.staff_workspace_membership','UPDATE') AS can_update,
      has_table_privilege(current_user,'public.staff_workspace_membership','DELETE') AS can_delete`)).rows[0];
    assert.deepEqual(membershipRights, { can_select: true, can_insert: false, can_update: false, can_delete: false });
    for (const row of getNeonRuntimeProfile().tables) {
      const relation = `${row.schema}.${row.table}`;
      const actual = (await web.query(`SELECT has_table_privilege(current_user,$1,'SELECT') AS "select",
        has_table_privilege(current_user,$1,'INSERT') AS "insert",
        has_table_privilege(current_user,$1,'UPDATE') AS "update",
        has_table_privilege(current_user,$1,'DELETE') AS "delete"`, [relation])).rows[0];
      assert.deepEqual(actual, { select: true, insert: row.insert, update: false, delete: row.delete }, relation);
      const columns = (await web.query(`SELECT a.attname FROM pg_attribute a
        WHERE a.attrelid=to_regclass($1) AND a.attnum>0 AND NOT a.attisdropped
        AND has_column_privilege(current_user,a.attrelid,a.attnum,'UPDATE') ORDER BY a.attname`, [relation])).rows;
      assert.deepEqual(columns.map(column => column.attname), [...row.update].sort(), relation);
    }
  });
  await t.test('effective role has no ownership, membership, schema creation or broad default grants', async () => {
    const rights = (await web.query(`SELECT r.rolsuper,r.rolcreaterole,r.rolcreatedb,r.rolreplication,r.rolbypassrls,
      pg_has_role(current_user,$1,'MEMBER') AS migration_member, pg_has_role(current_user,$2,'MEMBER') AS operator_member,
      has_schema_privilege(current_user,'public','CREATE') AS public_create,
      EXISTS(SELECT 1 FROM pg_class c WHERE c.relowner=r.oid) AS owns_tables
      FROM pg_roles r WHERE r.rolname=current_user`, [roles.migration, roles.operator])).rows[0];
    assert.ok(Object.values(rights).every((value) => value === false));
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM pg_default_acl')).rows[0].n, 0);
    assert.equal((await web.query("SELECT has_column_privilege(current_user,'staff_access','updated_at','UPDATE') AS timestamp_only")).rows[0].timestamp_only, true);
  });
  await t.test('tax filing case writes roll back if the restricted runtime cannot save the audit', async () => {
    const before = await state(row.id);
    await owner.query(`REVOKE INSERT ON audit_event FROM ${roles.runtime}`);
    try { await denied(() => runtime.replyAsStaff(staff.headers, reply(row, grant)), 500); }
    finally { await owner.query(`GRANT INSERT ON audit_event TO ${roles.runtime}`); }
    assert.deepEqual(await state(row.id), before);
  });
  await t.test('founder revocation rejects old grant and its formerly successful retry', async () => {
    await runtime.revokeSupport(founder.headers, { taxFilingCaseId: row.id, grantId: grant.grantId,
      expectedTaxFilingCaseRevision: grant.taxFilingCaseRevision, requestId: randomUUID(), reason: 'Synthetic revoke' });
    const before = await state(row.id);
    await denied(() => runtime.replyAsStaff(staff.headers, command));
    await denied(() => runtime.readTaxFilingCaseConversation(staff.headers, { taxFilingCaseId: row.id }));
    assert.equal((await runtime.readTaxFilingCaseConversation(customer.headers, { taxFilingCaseId: row.id })).messages.length, 1);
    assert.deepEqual(await state(row.id), before);
  });
  await t.test('suspension and revision changes invalidate old grants without altering history', async () => {
    const next = await newTaxFilingCase();
    const assigned = await runtime.assignSupport(founder.headers, assignment(next));
    await owner.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [staff.userId]);
    await denied(() => runtime.replyAsStaff(staff.headers, reply(next, assigned)));
    await owner.query("UPDATE staff_access SET status='active',revision=revision+1 WHERE user_id=$1", [staff.userId]);
    await denied(() => runtime.replyAsStaff(staff.headers, reply(next, assigned)));
    assert.equal((await state(next.id)).messages, 0);
  });
  for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
    await t.test(`native ${method} removes subsequent tax filing case read/reply access`, async () => {
      const person = await runtime.seed();
      await owner.query("INSERT INTO staff_access(user_id,status,can_handle_support) VALUES($1,'active',true)", [person.userId]);
      const next = await newTaxFilingCase();
      const assigned = await runtime.assignSupport(founder.headers, assignment(next, person));
      await runtime.replyAsStaff(person.headers, reply(next, assigned));
      const before = await state(next.id);
      assert.equal((await runtime.native(method, person)).status, 200);
      await denied(() => runtime.replyAsStaff(person.headers, reply(next, assigned)), 401);
      await denied(() => runtime.readTaxFilingCaseConversation(person.headers, { taxFilingCaseId: next.id }), 401);
      assert.deepEqual(await state(next.id), before);
      // Retired reference remains metadata; it never restores authentication.
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM session_reference WHERE native_session_id=$1', [person.sessionId])).rows[0].n, 1);
    });
  }
  await t.test('reference-insert failure rolls back native session and releases no usable sign-in', async () => {
    const before = (await owner.query('SELECT count(*)::int AS n FROM session')).rows[0].n;
    await owner.query(`CREATE FUNCTION fixture_fail_reference() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Synthetic reference rejection'; END $$`);
    await owner.query('CREATE TRIGGER fixture_fail_reference BEFORE INSERT ON session_reference FOR EACH ROW EXECUTE FUNCTION fixture_fail_reference()');
    try { await assert.rejects(() => runtime.signIn(customer)); }
    finally { await owner.query('DROP TRIGGER fixture_fail_reference ON session_reference'); await owner.query('DROP FUNCTION fixture_fail_reference()'); }
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM session')).rows[0].n, before);
  });
  await t.test('the eleven-entry historical prefix retains the original nine and ten prefixes and0008 Auth shape', async () => {
    const expected = readMigrationFiles({ migrationsFolder: intakeFolder }).map((entry) => ({ hash: entry.hash, createdAt: String(entry.folderMillis) }));
    const history = (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    assert.equal(history.length, 11);
    assert.deepEqual(history, expected);
    assert.deepEqual(history.slice(0, 9), readMigrationFiles({ migrationsFolder: policyFolder })
      .map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
    assert.deepEqual(history.slice(0, 10), readMigrationFiles({ migrationsFolder: workspaceFolder })
      .map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
    assert.deepEqual(await authShape(currentAuthTables), currentAuth);
  });
});
