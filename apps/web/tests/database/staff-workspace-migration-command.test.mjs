import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { migrateWorkspace } from '../../scripts/migrate-staff-workspace.mjs';
import { createFixture } from './fixture.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url)), repo = path.resolve(app, '../..');
const requireApp = createRequire(path.join(app, 'package.json'));
const { Client } = requireApp('pg'), { drizzle } = requireApp('drizzle-orm/node-postgres');
const { migrate } = requireApp('drizzle-orm/node-postgres/migrator');
const script = path.join(app, 'scripts/migrate-staff-workspace.mjs');
const reviewPath = 'apps/web/scripts/staff-workspace-0009-review.json';
const configPath = 'apps/web/drizzle.config.ts';
const journalPath = 'apps/web/migrations/meta/_journal.json';
const reviewedConfig = new URL('./fixtures/staff-workspace-0009/drizzle.config.txt', import.meta.url);
const role = 'fixture_workspace_command_migrator', outsider = 'fixture_workspace_command_outsider';
const lock = 'jambo.neon.development.release.v1';
const tables = ['staff_workspace_membership', 'staff_workspace_invitation', 'staff_workspace_admin_removal', 'staff_workspace_event'];

async function setup(t) {
  const fixture = await createFixture({ schema: 'empty' }), { pool } = fixture;
  t.after(async () => { await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); });
  await pool.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
  await pool.query(`CREATE ROLE ${outsider} NOLOGIN`);
  await pool.query(`GRANT CONNECT,CREATE ON DATABASE postgres TO ${role}`);
  await pool.query(`GRANT USAGE,CREATE ON SCHEMA public TO ${role}`);
  async function client() {
    const value = new Client({ host: fixture.directory, port: pool.options.port, user: role, database: 'postgres',
      password: () => '', ssl: false, connectionTimeoutMillis: 5000, query_timeout: 10000 });
    await value.connect(); return value;
  }
  const journal = JSON.parse(await readFile(path.join(repo, journalPath), 'utf8'));
  const review = JSON.parse(await readFile(path.join(repo, reviewPath), 'utf8'));
  const prefix = path.join(fixture.directory, 'prefix'); await mkdir(path.join(prefix, 'meta'), { recursive: true });
  await writeFile(path.join(prefix, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 9) }));
  for (const entry of journal.entries.slice(0, 9)) await copyFile(path.join(app, 'migrations', entry.tag + '.sql'), path.join(prefix, entry.tag + '.sql'));
  const baseline = await client();
  try { await migrate(drizzle({ client: baseline }), { migrationsFolder: prefix }); }
  finally { await baseline.end(); }
  await pool.query(`INSERT INTO public."user"(id,name,email,email_verified) VALUES('retained-client','Synthetic client','retained@example.invalid',true)`);
  async function history() { return (await pool.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY created_at,id')).rows; }
  async function workspaceCount() { return (await pool.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=ANY($1::text[])`, [tables])).rows[0].n; }
  async function reviewedCopy(name) {
    const root = path.join(fixture.directory, name);
    const files = [reviewPath, ...Object.keys(review.sourceHashes).filter(file => file !== configPath && file !== journalPath)];
    for (const file of files) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await copyFile(path.join(repo, file), path.join(root, file)); }
    await copyFile(reviewedConfig, path.join(root, configPath));
    await writeFile(path.join(root, journalPath), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 10) }, null, 2));
    return root;
  }
  const user = (await pool.query('SELECT to_jsonb(u) AS row FROM public."user" u')).rows;
  const reviewedRoot = await reviewedCopy('reviewed-0009');
  return { ...fixture, client, history, workspaceCount, reviewedCopy, reviewedRoot, retainedUser: user };
}
function observe(client) {
  const statements = [], original = client.query.bind(client);
  client.query = (...args) => { statements.push(typeof args[0] === 'string' ? args[0] : args[0].text); return original(...args); };
  return statements;
}
function noDdl(statements) { assert.ok(statements.every(sql => !/^\s*(CREATE|ALTER|INSERT|UPDATE|DELETE|GRANT|REVOKE|DROP|TRUNCATE)\b/i.test(sql))); }

test('walkthrough no-argument/help modes never connect and invalid CLI overrides are rejected', () => {
  for (const args of [[], ['--help']]) {
    const output = execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', env: {}, timeout: 10000 });
    assert.match(output, /With no arguments, the command makes no connection/);
  }
  assert.throws(() => execFileSync(process.execPath, [script, '--apply', '--root', '/tmp/foreign'],
    { encoding: 'utf8', env: {}, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] }), error => {
    assert.match(error.stderr, /WORKSPACE_MIGRATION_INVALID_ARGUMENTS/); assert.doesNotMatch(error.stderr, /password|secret|neon\.tech/); return true;
  });
});

test('owner migration command is preview-first and applies only the frozen reviewed0009', { timeout: 120000 }, async t => {
  const fixture = await setup(t), before = await fixture.history();
  await t.test('preview does no DDL, retains exact9prefix and closes the supplied connection', async () => {
    const client = await fixture.client(), statements = observe(client);
    const result = await migrateWorkspace(client, { root: fixture.reviewedRoot });
    assert.equal(result.mode, 'preview'); assert.equal(result.writesPerformed, false); noDdl(statements);
    assert.ok(statements.some(sql => sql === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'));
    assert.deepEqual(await fixture.history(), before); assert.equal(await fixture.workspaceCount(), 0);
    await assert.rejects(client.query('SELECT 1'), /closed|not queryable/i);
  });
  await t.test('unreviewed global and public-schema default table grants refuse before migration', async () => {
    for (const scope of ['', ' IN SCHEMA public']) {
      await fixture.pool.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${role}${scope} GRANT SELECT ON TABLES TO ${outsider}`);
      try {
        const client = await fixture.client(), statements = observe(client);
        await assert.rejects(migrateWorkspace(client, { mode: 'apply', root: fixture.reviewedRoot }), error => error.code === 'DEFAULT_PRIVILEGES_NOT_CONFIRMED' && !error.migrationMayHaveApplied);
        noDdl(statements); assert.equal(await fixture.workspaceCount(), 0);
      } finally { await fixture.pool.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${role}${scope} REVOKE SELECT ON TABLES FROM ${outsider}`); }
    }
  });
  await t.test('existing migration lease refuses without DDL or an unbounded wait', async () => {
    const holder = await fixture.client();
    try {
      await holder.query('SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended($1,0))', [lock]);
      const client = await fixture.client(), statements = observe(client);
      await assert.rejects(migrateWorkspace(client, { mode: 'apply', root: fixture.reviewedRoot }), error => error.code === 'MIGRATION_BUSY'); noDdl(statements);
    } finally { await holder.end(); }
  });
  await t.test('changed SQL, review plan or journal refuses before database work', async () => {
    for (const kind of ['checksum', 'review', 'later']) {
      const root = await fixture.reviewedCopy(kind);
      const file = path.join(root, kind === 'checksum' ? 'apps/web/migrations/0009_staff_workspace.sql'
        : kind === 'review' ? reviewPath : journalPath);
      await writeFile(file, (await readFile(file, 'utf8')) + (kind === 'checksum' ? '\n-- changed\n' : '\n '));
      if (kind === 'later') {
        const journal = JSON.parse(await readFile(file, 'utf8')); journal.entries.push({ ...journal.entries.at(-1), idx: 10, tag: '0010_unreviewed', when: journal.entries.at(-1).when + 1 });
        await writeFile(file, JSON.stringify(journal));
      }
      const client = await fixture.client(), statements = observe(client);
      await assert.rejects(migrateWorkspace(client, { mode: 'apply', root }), error => error.code === 'SOURCE_NOT_CONFIRMED'); assert.deepEqual(statements, []);
    }
  });
  await t.test('partial existing workspace schema refuses without automatic repair', async () => {
    await fixture.pool.query('CREATE TABLE public.staff_workspace_membership(dummy int)');
    try {
      const client = await fixture.client(), statements = observe(client);
      await assert.rejects(migrateWorkspace(client, { mode: 'apply', root: fixture.reviewedRoot }), error => error.code === 'PRECHECK_NOT_CONFIRMED'); noDdl(statements);
    } finally { await fixture.pool.query('DROP TABLE public.staff_workspace_membership'); }
  });
  await t.test('apply uses the maintained transaction once and preserves identity with no grants', async () => {
    const root = await fixture.reviewedCopy('apply');
    await writeFile(path.join(root, 'apps/web/migrations/0010_unreviewed.sql'), 'CREATE TABLE public.must_not_exist(id int);');
    const client = await fixture.client(), statements = observe(client), result = await migrateWorkspace(client, { mode: 'apply', root });
    assert.equal(result.historyMatches0009, true); assert.equal(result.noNewNonOwnerGrants, true); assert.equal(result.accountsChanged, false);
    assert.equal(await fixture.workspaceCount(), 4); assert.equal((await fixture.history()).length, 10);
    assert.deepEqual((await fixture.history()).slice(0, 9), before);
    assert.deepEqual((await fixture.pool.query('SELECT to_jsonb(u) AS row FROM public."user" u')).rows, fixture.retainedUser);
    assert.equal((await fixture.pool.query("SELECT to_regclass('public.must_not_exist') AS name")).rows[0].name, null);
    assert.equal(statements.filter(sql => /^begin$/i.test(sql.trim())).length, 1, 'No outer transaction around Drizzle');
    assert.equal(statements.filter(sql => /^commit$/i.test(sql.trim())).length, 1);
    assert.ok(statements.every(sql => !/^\s*(GRANT|REVOKE|CREATE ROLE|ALTER ROLE|INSERT INTO public\."user")/i.test(sql)));
    assert.ok(statements.indexOf('SET search_path TO public') < statements.findIndex(sql => /^CREATE TABLE/.test(sql.trim())));
    await assert.rejects(migrateWorkspace(await fixture.client(), { mode: 'apply', root }), error => error.code === 'PRECHECK_NOT_CONFIRMED' && !error.migrationMayHaveApplied);
  });
});

test('lost COMMIT response is explicitly unconfirmed and triggers no inspection, retry or repair', { timeout: 120000 }, async t => {
  const fixture = await setup(t), client = await fixture.client(), original = client.query.bind(client), statements = [];
  let committed = false;
  client.query = async (...args) => {
    const sql = typeof args[0] === 'string' ? args[0] : args[0].text; statements.push(sql);
    const value = await original(...args);
    if (/^commit$/i.test(sql.trim())) { committed = true; throw new Error('Synthetic lost response with private driver text'); }
    return value;
  };
  await assert.rejects(migrateWorkspace(client, { mode: 'apply', root: fixture.reviewedRoot }), error => {
    assert.equal(error.code, 'APPLY_NOT_CONFIRMED'); assert.equal(error.migrationMayHaveApplied, true);
    assert.doesNotMatch(error.message, /private driver/); return true;
  });
  assert.equal(committed, true); assert.equal(await fixture.workspaceCount(), 4); assert.equal((await fixture.history()).length, 10);
  const afterCommit = statements.slice(statements.findIndex(sql => /^commit$/i.test(sql.trim())) + 1);
  assert.ok(afterCommit.every(sql => /^rollback$/i.test(sql.trim()) || sql.includes('pg_advisory_unlock')));
  assert.ok(statements.every(sql => !/^\s*(DROP|TRUNCATE|GRANT|REVOKE)\b/i.test(sql)));
});
