import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { URL } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStaffWorkspaceFixture } from './staff-workspace-fixture.mjs';
import { inspectWorkspaceProvisioningTarget, provisionWorkspaceAdmins } from '../../scripts/provision-workspace-admins.mjs';
import { founderAuditRequestId } from '../../scripts/provision-founders.mjs';
const { Client } = createRequire(new URL('../../package.json', import.meta.url))('pg');

test('explicit workspace bootstrap admits only its approved initial retained targets', { timeout: 180000 }, async t => {
  const fixture = await createStaffWorkspaceFixture(), db = fixture.pool;
  const ids = ['synthetic-founder-A', 'synthetic-founder-B'];
  const operator = 'fixture_workspace_operator', preview = 'fixture_workspace_preview';
  const clients = new Set();
  t.after(async () => { await Promise.allSettled([...clients].map(client => client.end())); await fixture.close(); });
  await db.query('CREATE SCHEMA drizzle');
  await db.query('CREATE TABLE drizzle.__drizzle_migrations(id serial PRIMARY KEY,hash text NOT NULL,created_at bigint NOT NULL)');
  await db.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  for (const role of [operator, preview]) {
    await db.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    await db.query(`GRANT USAGE ON SCHEMA public,drizzle TO ${role}`);
    await db.query(`GRANT SELECT(id,email_verified,two_factor_enabled,authenticator_version,recovery_codes_version,recovery_codes_acknowledged_version) ON "user" TO ${role}`);
    await db.query(`GRANT SELECT(user_id,verified) ON two_factor TO ${role}`);
    await db.query(`GRANT SELECT ON staff_access,audit_event,staff_workspace_membership,staff_workspace_event,drizzle.__drizzle_migrations TO ${role}`);
    await db.query(`GRANT SELECT(id) ON staff_workspace_invitation,staff_workspace_admin_removal TO ${role}`);
  }
  await db.query(`GRANT UPDATE(updated_at) ON "user",staff_access,staff_workspace_membership TO ${operator}`);
  await db.query(`GRANT INSERT(user_id,role,state,revision) ON staff_workspace_membership TO ${operator}`);
  await db.query(`GRANT INSERT(actor_kind,operator_role,target_user_id,action,request_id,payload_hash,resource_id,revision) ON staff_workspace_event TO ${operator}`);
  async function connect(role) {
    const client = new Client({ host: fixture.directory, port: 59438, user: role, database: 'postgres', ssl: false });
    clients.add(client); await client.connect(); return client;
  }
  async function withClient(role, work) {
    const client = await connect(role);
    try { return await work(client); } finally { await client.end(); clients.delete(client); }
  }
  async function manifest(role = operator, requestId = randomUUID()) {
    const client = await db.connect();
    try { return { version: 1, requestId, founderUserIds: [...ids], target: {
      host: fixture.directory, port: 59438, transport: 'unix', database: 'postgres', role,
      ...await inspectWorkspaceProvisioningTarget(client),
    } }; } finally { client.release(); }
  }
  async function reset(single = false) {
    await db.query('DELETE FROM staff_workspace_event'); await db.query('DELETE FROM staff_workspace_membership');
    await db.query('DELETE FROM audit_event'); await db.query('DELETE FROM staff_access');
    await db.query('DELETE FROM tax_filing_case_client_access'); await db.query('DELETE FROM tax_filing_case');
    await db.query('DELETE FROM two_factor'); await db.query('DELETE FROM "user"');
    await db.query('DELETE FROM drizzle.__drizzle_migrations');
    await db.query(`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES(repeat('a',64),1)`);
    const requestId = randomUUID();
    const bootstrap = single ? founderAuditRequestId({ version: 2, stage: 'single-initial', requestId, founderUserId: ids[0] }) : requestId;
    for (const id of ids) {
      const version = randomUUID(), recovery = randomUUID();
      await db.query(`INSERT INTO "user"(id,name,email,email_verified,two_factor_enabled,authenticator_version,
        recovery_codes_version,recovery_codes_acknowledged_version) VALUES($1,'Synthetic Founder',$2,true,true,$3,$4,$4)`,
      [id, `${id.toLowerCase()}@example.invalid`, version, recovery]);
      await db.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified) VALUES($1,$2,'SYNTHETIC','SYNTHETIC',true)`, [randomUUID(), id]);
      if (single && id !== ids[0]) continue;
      await db.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES($1,'active',true,true)`, [id]);
      await db.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
        VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [id, bootstrap]);
    }
  }
  async function state() {
    return { members: (await db.query('SELECT * FROM staff_workspace_membership ORDER BY user_id')).rows,
      events: (await db.query('SELECT * FROM staff_workspace_event ORDER BY target_user_id')).rows,
      eligibility: (await db.query('SELECT * FROM staff_access ORDER BY user_id')).rows,
      accounts: (await db.query('SELECT * FROM "user" ORDER BY id')).rows };
  }
  async function singleManifest(role = operator, founderUserId = ids[0], requestId = randomUUID()) {
    const { target } = await manifest(role);
    return { version: 2, stage: 'single-initial', requestId, founderUserId, target };
  }
  async function clientIdentityState() {
    const result = {};
    for (const table of ['user', 'account', 'session', 'two_factor', 'passkey', 'verification', 'tax_filing_case', 'tax_filing_case_client_access']) {
      result[table] = (await db.query(`SELECT * FROM public."${table}" ORDER BY 1,2`)).rows;
    }
    return result;
  }
  async function rejected(work, code) { await assert.rejects(work, error => {
    assert.equal(error.code, code, error.stack); assert.ok(!error.message.includes('postgresql://')); return true;
  }); }
  async function check(name, work, single = false) { await t.test(name, async () => { await reset(single); await work(); }); }

  await check('v2 read-only preview and single Admin grant preserve credentials/client authority and leave founder2 ungranted', async () => {
    const id = ids[0], caseId = randomUUID();
    // The unselected account is deliberately not setup-ready and receives no grant.
    await db.query('UPDATE "user" SET email_verified=false,two_factor_enabled=false WHERE id=$1', [ids[1]]);
    await db.query(`INSERT INTO account(id,account_id,provider_id,user_id,password,updated_at)
      VALUES($1,$2,'credential',$2,'SYNTHETIC-NOT-A-LOGIN-HASH',clock_timestamp())`, [randomUUID(), id]);
    await db.query(`INSERT INTO session(id,token,user_id,expires_at,updated_at)
      VALUES($1,$2,$3,clock_timestamp()+interval '1 hour',clock_timestamp())`, [randomUUID(), randomUUID(), id]);
    await db.query(`INSERT INTO tax_filing_case(id,tax_year,created_by_user_id,creation_request_id) VALUES($1,2026,$2,$3)`, [caseId, id, randomUUID()]);
    await db.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id) VALUES($1,$2,$2)`, [caseId, id]);
    const before = await state(), identity = await clientIdentityState(), input = await singleManifest();
    await withClient(preview, async client => {
      const queries = [], query = client.query.bind(client);
      client.query = (...args) => { queries.push(args[0]); return query(...args); };
      const result = await provisionWorkspaceAdmins(client, { ...input, target: { ...input.target, role: preview } });
      assert.equal(result.status, 'ready'); assert.equal(result.adminCount, 1);
      assert.match(queries[0], /READ ONLY/);
      assert.equal(queries.some(sql => /^(INSERT|UPDATE|DELETE|CREATE|ALTER|GRANT)\b/i.test(sql) || /FOR (?:NO KEY UPDATE|SHARE|UPDATE)/i.test(sql)), false);
    });
    assert.deepEqual(await state(), before);
    await withClient(operator, async client => {
      const first = await provisionWorkspaceAdmins(client, input, { mode: 'apply' });
      assert.equal(first.status, 'provisioned'); assert.equal(first.adminCount, 1); assert.equal(first.requestId, input.requestId);
      const saved = await state();
      assert.deepEqual(saved.members.map(row => [row.user_id, row.role, row.state, row.revision]), [[id, 'admin', 'active', 1]]);
      assert.equal(saved.events.length, 1); assert.equal(saved.events[0].target_user_id, id);
      assert.equal(saved.events[0].operator_role, operator);
      assert.deepEqual(saved.eligibility, before.eligibility); assert.deepEqual(await clientIdentityState(), identity);
      assert.equal(saved.members.some(row => row.user_id === ids[1]), false);
      assert.equal(saved.eligibility.some(row => row.user_id === ids[1]), false);
      assert.equal((await provisionWorkspaceAdmins(client, input, { mode: 'apply' })).status, 'already_provisioned');
      assert.deepEqual(await state(), saved); assert.deepEqual(await clientIdentityState(), identity);
    });
  }, true);

  await check('v2 refuses subsequent targets, v1 expansion and changed or revoked single membership', async () => {
    const input = await singleManifest();
    await withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' }));
    const saved = await state();
    await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, { ...input, requestId: randomUUID() }, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
    await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, { ...input, founderUserId: ids[1], requestId: randomUUID() }, { mode: 'apply' })), 'FOUNDER_EVIDENCE_REQUIRED');
    await rejected(() => withClient(operator, async client => provisionWorkspaceAdmins(client, await manifest(), { mode: 'apply' })), 'FOUNDER_EVIDENCE_REQUIRED');
    assert.deepEqual(await state(), saved);
    await db.query("UPDATE staff_workspace_membership SET state='revoked',revision=2 WHERE user_id=$1", [ids[0]]);
    const revoked = await state();
    await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
    assert.deepEqual(await state(), revoked);
  }, true);

  await check('v2 refuses truncated v1 founder history before any workspace history exists', async () => {
    await db.query('DELETE FROM audit_event WHERE subject_user_id=$1', [ids[1]]);
    await db.query('DELETE FROM staff_access WHERE user_id=$1', [ids[1]]);
    const input = await singleManifest(), before = await state();
    assert.equal(before.members.length, 0); assert.equal(before.events.length, 0);
    await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' })), 'FOUNDER_EVIDENCE_REQUIRED');
    assert.deepEqual(await state(), before);
  });

  await check('v2 cannot reinterpret truncated v1 workspace history even with valid staged founder evidence', async () => {
    const pair = await manifest();
    await withClient(operator, client => provisionWorkspaceAdmins(client, pair, { mode: 'apply' }));
    for (const [table, column] of [['staff_workspace_event', 'target_user_id'], ['staff_workspace_membership', 'user_id'],
      ['audit_event', 'subject_user_id'], ['staff_access', 'user_id']]) await db.query(`DELETE FROM ${table} WHERE ${column}=$1`, [ids[1]]);
    // Isolate the workspace-manifest hash check from the separately tested
    // retained-founder namespace check; this is deliberate fixture-only damage.
    await db.query('UPDATE audit_event SET request_id=$1 WHERE subject_user_id=$2', [founderAuditRequestId({
      version: 2, stage: 'single-initial', requestId: randomUUID(), founderUserId: ids[0],
    }), ids[0]]);
    const before = await state();
    const single = { version: 2, stage: 'single-initial', requestId: pair.requestId, founderUserId: ids[0], target: pair.target };
    await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, single, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
    assert.deepEqual(await state(), before);
  });

  await check('concurrent exact v2 requests create only one initial Admin', async () => {
    const input = await singleManifest();
    const results = await Promise.all([1, 2].map(() => withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' }))));
    assert.deepEqual(results.map(result => result.status).sort(), ['already_provisioned', 'provisioned']);
    const saved = await state(); assert.equal(saved.members.length, 1); assert.equal(saved.events.length, 1);
    assert.equal(saved.members[0].user_id, ids[0]);
  }, true);

  await check('v2 rechecks selected native security setup after an observed user-lock wait', async () => {
    const input = await singleManifest(), gate = await db.connect(), worker = await connect(operator);
    let result;
    try {
      await gate.query('BEGIN'); await gate.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [ids[0]]);
      result = provisionWorkspaceAdmins(worker, input, { mode: 'apply' }).then(value => ({ value }), error => ({ error }));
      const deadline = Date.now() + 4000; let blocked = false;
      while (!blocked && Date.now() < deadline) {
        blocked = (await db.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [gate.processID, worker.processID])).rows[0].blocked;
        if (!blocked) await delay(10);
      }
      assert.equal(blocked, true);
      await gate.query('UPDATE "user" SET recovery_codes_acknowledged_version=null WHERE id=$1', [ids[0]]);
      await gate.query('COMMIT');
    } finally { try { await gate.query('ROLLBACK'); } finally { gate.release(); } }
    assert.equal((await result).error.code, 'ACCOUNTS_NOT_READY');
    assert.equal((await state()).members.length, 0);
    await worker.end(); clients.delete(worker);
  }, true);

  await check('default preview is database read-only, SELECT-only and leaves all authority unchanged', async () => {
    const input = await manifest(preview), before = await state();
    await withClient(preview, async client => {
      const queries = [], query = client.query.bind(client);
      client.query = (...args) => { queries.push(args[0]); return query(...args); };
      assert.equal((await provisionWorkspaceAdmins(client, input)).status, 'ready');
      assert.match(queries[0], /READ ONLY/);
      assert.equal(queries.some(sql => /^(INSERT|UPDATE|DELETE|CREATE|ALTER|GRANT)\b/i.test(sql) || /FOR (?:NO KEY UPDATE|SHARE|UPDATE)/i.test(sql)), false);
    });
    assert.deepEqual(await state(), before);
  });
  await check('restricted apply creates exactly two Admins with real operator provenance and exact replay', async () => {
    const input = await manifest(), before = await state();
    await withClient(operator, async client => {
      assert.equal((await provisionWorkspaceAdmins(client, input, { mode: 'apply' })).status, 'provisioned');
      const saved = await state();
      assert.deepEqual(saved.members.map(row => [row.user_id, row.role, row.state, row.revision]), ids.map(id => [id, 'admin', 'active', 1]));
      assert.deepEqual(saved.eligibility, before.eligibility); assert.deepEqual(saved.accounts, before.accounts);
      assert.equal(saved.events.length, 2);
      assert.ok(saved.events.every(row => row.actor_kind === 'operator' && row.operator_role === operator && row.actor_user_id === null && row.actor_session_id === null));
      assert.equal((await provisionWorkspaceAdmins(client, input, { mode: 'apply' })).status, 'already_provisioned');
      assert.deepEqual(await state(), saved);
    });
    const changed = { ...input, requestId: randomUUID() };
    await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, changed, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
  });
  await check('verified setup and retained founder evidence are mandatory; email labels confer nothing', async () => {
    await db.query('UPDATE "user" SET recovery_codes_acknowledged_version=null WHERE id=$1', [ids[0]]);
    await rejected(() => withClient(operator, async client => provisionWorkspaceAdmins(client, await manifest(), { mode: 'apply' })), 'ACCOUNTS_NOT_READY');
    await db.query('UPDATE "user" SET recovery_codes_acknowledged_version=recovery_codes_version');
    await db.query('DELETE FROM audit_event WHERE subject_user_id=$1', [ids[0]]);
    await rejected(() => withClient(operator, async client => provisionWorkspaceAdmins(client, await manifest(), { mode: 'apply' })), 'FOUNDER_EVIDENCE_REQUIRED');
    assert.equal((await state()).members.length, 0);
  });
  await check('revoked/partially provisioned membership is never silently restored or repaired', async () => {
    const input = await manifest();
    await withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' }));
    await db.query("UPDATE staff_workspace_membership SET state='revoked',revision=2 WHERE user_id=$1", [ids[0]]);
    const before = await state();
    await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
    assert.deepEqual(await state(), before);
  });
  await check('schema/history/target drift and excessive operator rights are refused', async () => {
    const input = await manifest();
    await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, { ...input, target: { ...input.target, schemaFingerprint: 'b'.repeat(64) } })), 'SCHEMA_CHANGED');
    await db.query(`UPDATE drizzle.__drizzle_migrations SET hash=repeat('b',64)`);
    await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, input)), 'HISTORY_CHANGED');
    const fresh = await manifest();
    await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, { ...fresh, target: { ...fresh.target, role: preview } })), 'WRONG_TARGET');
    await db.query(`GRANT UPDATE(role) ON staff_workspace_membership TO ${operator}`);
    try { await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, fresh, { mode: 'apply' })), 'UNSAFE_PRIVILEGES'); }
    finally { await db.query(`REVOKE UPDATE(role) ON staff_workspace_membership FROM ${operator}`); }
  });
  await check('event failure rolls both Admin grants back atomically', async () => {
    await db.query(`CREATE FUNCTION fail_workspace_bootstrap() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic'; END $$`);
    await db.query(`CREATE TRIGGER fail_workspace_bootstrap BEFORE INSERT ON staff_workspace_event FOR EACH ROW EXECUTE FUNCTION fail_workspace_bootstrap()`);
    try {
      const input = await manifest();
      await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' })), 'PROVISIONING_NOT_CONFIRMED');
      const saved = await state(); assert.equal(saved.members.length, 0); assert.equal(saved.events.length, 0);
    } finally { await db.query('DROP TRIGGER fail_workspace_bootstrap ON staff_workspace_event'); await db.query('DROP FUNCTION fail_workspace_bootstrap()'); }
  });
  await check('concurrent exact retries serialize to one complete provision', async () => {
    const input = await manifest();
    const results = await Promise.all([1, 2].map(() => withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' }))));
    assert.deepEqual(results.map(result => result.status).sort(), ['already_provisioned', 'provisioned']);
    assert.equal((await state()).events.length, 2);
  });
  await check('a real Auth user-lock wait rechecks current founder eligibility before granting', async () => {
    const input = await manifest(), gate = await db.connect(), worker = await connect(operator);
    let result;
    try {
      await gate.query('BEGIN'); await gate.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [ids[0]]);
      result = provisionWorkspaceAdmins(worker, input, { mode: 'apply' }).then(value => ({ value }), error => ({ error }));
      const deadline = Date.now() + 4000; let blocked = false;
      while (!blocked && Date.now() < deadline) {
        blocked = (await db.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [gate.processID, worker.processID])).rows[0].blocked;
        if (!blocked) await delay(10);
      }
      assert.equal(blocked, true);
      await gate.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [ids[0]]);
      await gate.query('COMMIT');
    } finally { try { await gate.query('ROLLBACK'); } finally { gate.release(); } }
    assert.equal((await result).error.code, 'FOUNDER_ELIGIBILITY_CHANGED');
    assert.equal((await state()).members.length, 0);
    await worker.end(); clients.delete(worker);
  });
});
