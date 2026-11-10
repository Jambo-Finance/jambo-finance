import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { operatorGrantStatements } from '../../scripts/apply-neon-development.mjs';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { inspectProvisioningTarget, provisionFounders } from '../../scripts/provision-founders.mjs';
import { inspectWorkspaceProvisioningTarget, provisionWorkspaceAdmins } from '../../scripts/provision-workspace-admins.mjs';
import { buildWorkspaceOperatorGrantStatements } from '../../scripts/staff-workspace-permissions.mjs';
import { createFixture } from './fixture.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const { Client } = require('pg');
const { drizzle } = require('drizzle-orm/node-postgres');
const { migrate } = require('drizzle-orm/node-postgres/migrator');
const { readMigrationFiles } = require('drizzle-orm/migrator');
const migrationsFolder = path.join(app, 'migrations');
const workspaceMigrationTags = ['0000_authentication', '0001_authentication_evidence', '0002_authenticator_version',
  '0003_session_references', '0004_case_foundation', '0005_filing_request_names',
  '0006_tax_filing_case_names', '0007_passkey_credential_uniqueness', '0008_session_access_policy', '0009_staff_workspace'];
const runtimeRole = 'fixture_workspace_web';
const founderRole = 'jambo_founder_operator';
const operatorRole = 'fixture_workspace_operator';
const previewRole = 'fixture_workspace_preview';

test('operator grant plan rejects unsafe role identifiers and misspelled preview options', () => {
  for (const role of ['web; GRANT ALL', '"web"', '', 'a'.repeat(64), null]) {
    assert.throws(() => buildWorkspaceOperatorGrantStatements(role), /INVALID_WORKSPACE_OPERATOR_ROLE/);
  }
  for (const options of [null, [], { preview: true }, { previewOnly: 'true' }]) {
    assert.throws(() => buildWorkspaceOperatorGrantStatements(operatorRole, options), /INVALID_WORKSPACE_OPERATOR_OPTIONS/);
  }
});

test('saved workspace upgrade and single-initial Admin preserve the existing client identity', { timeout: 120000 }, async t => {
  const fixture = await createFixture({ schema: 'empty' });
  const { pool } = fixture;
  const clients = new Set();
  t.after(async () => {
    try { await Promise.allSettled([...clients].map(client => client.end())); }
    finally { await fixture.close(); }
  });
  const journal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
  assert.deepEqual(journal.entries.slice(0, 10).map(entry => entry.tag), workspaceMigrationTags);
  assert.ok(journal.entries.slice(0, 10).every((entry, index) => entry.idx === index
    && Number.isSafeInteger(entry.when) && entry.when > 0
    && (index === 0 || entry.when > journal.entries[index - 1].when)));
  async function migrationPrefix(count) {
    const prefix = { ...journal, entries: journal.entries.slice(0, count) };
    const folder = path.join(fixture.directory, `migration-prefix-${count}`);
    await mkdir(path.join(folder, 'meta'), { recursive: true });
    await writeFile(path.join(folder, 'meta/_journal.json'), JSON.stringify(prefix));
    for (const entry of prefix.entries) await writeFile(path.join(folder, `${entry.tag}.sql`),
      await readFile(path.join(migrationsFolder, `${entry.tag}.sql`)));
    return folder;
  }
  const baselineFolder = await migrationPrefix(9);
  const workspaceFolder = await migrationPrefix(10);
  const expectedHistory = readMigrationFiles({ migrationsFolder: workspaceFolder })
    .map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) }));
  assert.equal(expectedHistory.length, 10);
  assert.equal(expectedHistory[9].hash, createHash('sha256')
    .update(await readFile(path.join(migrationsFolder, '0009_staff_workspace.sql'))).digest('hex'));
  assert.equal(expectedHistory[9].createdAt, String(journal.entries[9].when));
  const database = drizzle({ client: pool });
  await migrate(database, { migrationsFolder: baselineFolder });
  const authenticator = randomUUID(), recovery = randomUUID(), caseId = randomUUID();
  await pool.query(`INSERT INTO "user"(id,name,email,email_verified,two_factor_enabled,
    authenticator_version,recovery_codes_version,recovery_codes_acknowledged_version)
    VALUES ('single-founder','Synthetic client and founder','one@example.invalid',true,true,$1,$2,$2),
      ('untouched-founder','Synthetic other founder','two@example.invalid',false,false,NULL,NULL,NULL)`, [authenticator, recovery]);
  await pool.query(`INSERT INTO account(id,account_id,provider_id,user_id,password,updated_at)
    VALUES ('retained-credential','single-founder','credential','single-founder','SYNTHETIC-NOT-A-REAL-HASH',now())`);
  await pool.query(`INSERT INTO session(id,user_id,token,expires_at,updated_at)
    VALUES ('retained-native-session','single-founder','SYNTHETIC-NOT-A-REAL-TOKEN',now()+interval '1 hour',now())`);
  await pool.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
    VALUES ('retained-factor','single-founder','SYNTHETIC-NOT-A-REAL-SECRET','SYNTHETIC-NOT-REAL-CODES',true)`);
  await pool.query(`INSERT INTO tax_filing_case(id,tax_year,created_by_user_id,creation_request_id)
    VALUES ($1,2026,'single-founder',$2)`, [caseId, randomUUID()]);
  await pool.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id)
    VALUES ($1,'single-founder','single-founder')`, [caseId]);

  async function retainedIdentity() {
    const result = {};
    for (const table of ['user', 'account', 'session', 'two_factor', 'tax_filing_case', 'tax_filing_case_client_access']) {
      result[table] = (await pool.query(`SELECT to_jsonb(t) AS row FROM public."${table}" t ORDER BY to_jsonb(t)::text`)).rows;
    }
    return result;
  }
  const before = await retainedIdentity();
  const beforeHistory = (await pool.query('SELECT * FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
  assert.equal(beforeHistory.length, 9);
  assert.deepEqual(beforeHistory.map(entry => ({ hash: entry.hash, createdAt: String(entry.created_at) })),
    expectedHistory.slice(0, 9));
  await t.test('the maintained migrator adds only the saved workspace migration and retains populated records', async () => {
    await migrate(database, { migrationsFolder: workspaceFolder });
    const history = (await pool.query('SELECT * FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    assert.equal(history.length, 10);
    assert.deepEqual(history.slice(0, 9), beforeHistory);
    assert.deepEqual(history.map(entry => ({ hash: entry.hash, createdAt: String(entry.created_at) })), expectedHistory);
    assert.deepEqual(await retainedIdentity(), before);
    await migrate(database, { migrationsFolder: workspaceFolder });
    assert.deepEqual((await pool.query('SELECT * FROM drizzle.__drizzle_migrations ORDER BY id')).rows, history);
  });
  await pool.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  for (const role of [runtimeRole, founderRole, operatorRole, previewRole]) {
    await pool.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
  }
  for (const sql of buildNeonRuntimeGrantStatements(runtimeRole, { staffWorkspace: true })) await pool.query(sql);
  for (const sql of operatorGrantStatements(founderRole)) await pool.query(sql);
  // Existing release grants public USAGE to the founder operator separately.
  await pool.query(`GRANT USAGE ON SCHEMA public TO "${founderRole}"`);
  for (const sql of buildWorkspaceOperatorGrantStatements(operatorRole)) await pool.query(sql);
  for (const sql of buildWorkspaceOperatorGrantStatements(previewRole, { previewOnly: true })) await pool.query(sql);

  async function as(role, work) {
    const client = new Client({ host: fixture.directory, port: 59438, database: 'postgres', user: role,
      password: () => '', ssl: false, connectionTimeoutMillis: 5000, query_timeout: 10000 });
    clients.add(client);
    try { await client.connect(); return await work(client); }
    finally { await client.end(); clients.delete(client); }
  }
  async function manifest(role, inspector, requestId = randomUUID()) {
    const inspected = await as(role, inspector);
    return { version: 2, stage: 'single-initial', requestId, founderUserId: 'single-founder', target: {
      host: fixture.directory, port: 59438, transport: 'unix', database: 'postgres', role, ...inspected,
    } };
  }
  await t.test('only the explicitly selected existing account gains founder evidence and Admin membership', async () => {
    const founderManifest = await manifest(founderRole, inspectProvisioningTarget);
    await as(founderRole, client => provisionFounders(client, founderManifest, { mode: 'apply' }));
    const input = await manifest(operatorRole, inspectWorkspaceProvisioningTarget);
    await as(operatorRole, async client => {
      assert.equal((await provisionWorkspaceAdmins(client, input)).status, 'ready');
      assert.equal((await provisionWorkspaceAdmins(client, input, { mode: 'apply' })).status, 'provisioned');
      assert.equal((await provisionWorkspaceAdmins(client, input, { mode: 'apply' })).status, 'already_provisioned');
    });
    assert.deepEqual((await pool.query('SELECT user_id,role,state,revision FROM staff_workspace_membership ORDER BY user_id')).rows,
      [{ user_id: 'single-founder', role: 'admin', state: 'active', revision: 1 }]);
    assert.deepEqual((await pool.query('SELECT user_id,status,can_handle_support,can_manage_support FROM staff_access ORDER BY user_id')).rows,
      [{ user_id: 'single-founder', status: 'active', can_handle_support: true, can_manage_support: true }]);
    const evidence = (await pool.query(`SELECT subject_user_id FROM audit_event WHERE action='staff.bootstrap'`)).rows;
    assert.deepEqual(evidence, [{ subject_user_id: 'single-founder' }]);
    const events = (await pool.query('SELECT actor_kind,operator_role,target_user_id FROM staff_workspace_event')).rows;
    assert.deepEqual(events, [{ actor_kind: 'operator', operator_role: operatorRole, target_user_id: 'single-founder' }]);
    assert.deepEqual(await retainedIdentity(), before);
  });
  await t.test('runtime cannot appoint Admins, forge operator events or change management eligibility', async () => {
    await as(runtimeRole, async client => {
      for (const sql of [
        `UPDATE staff_workspace_membership SET role='staff' WHERE user_id='single-founder'`,
        `INSERT INTO staff_workspace_membership(user_id,role,state) VALUES('untouched-founder','admin','active')`,
        `UPDATE staff_access SET can_manage_support=false WHERE user_id='single-founder'`,
        `UPDATE staff_workspace_event SET operator_role='forged'`,
        `DELETE FROM staff_workspace_membership WHERE user_id='single-founder'`,
      ]) await assert.rejects(() => client.query(sql), error => error.code === '42501');
    });
    await as(previewRole, async client => {
      await assert.rejects(() => client.query(`INSERT INTO staff_workspace_membership(user_id,state) VALUES('untouched-founder','active')`),
        error => error.code === '42501');
    });
    for (const role of [previewRole, operatorRole]) await as(role, async client => {
      for (const sql of ['SELECT secret FROM two_factor', 'SELECT backup_codes FROM two_factor', 'SELECT password FROM account']) {
        await assert.rejects(() => client.query(sql), error => error.code === '42501');
      }
    });
    assert.deepEqual(await retainedIdentity(), before);
  });
});
