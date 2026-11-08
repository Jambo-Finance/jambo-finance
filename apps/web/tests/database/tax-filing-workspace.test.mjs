import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { URL } from 'node:url';
import { createFixture, taxFilingCaseTables } from './fixture.mjs';
import { createRuntime } from './runtime.mjs';

const require = createRequire(new URL('../../package.json', import.meta.url));
const { Pool } = require('pg');
const { AbortController, AbortSignal, Headers } = globalThis;
const role = 'fixture_workspace_runtime';
const authTables = ['account', 'passkey', 'rate_limit', 'session', 'two_factor', 'user', 'verification'];
const signal = () => new AbortController().signal;

test('server workspace port delegates real case services under a restricted native session', { timeout: 120000 }, async (t) => {
  const fixture = await createFixture();
  const owner = fixture.pool;
  let pool;
  let runtime;
  t.after(async () => {
    runtime?.close();
    try { if (pool) await pool.end(); }
    finally {
      await fixture.close();
      await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
    }
  });
  t.diagnostic(`Private workspace fixture: ${fixture.directory}; no application database, routes, or mail`);

  await owner.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
  await owner.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  for (const table of authTables) await owner.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON public."${table}" TO ${role}`);
  await owner.query(`GRANT SELECT,INSERT ON public.session_reference TO ${role}`);
  for (const table of taxFilingCaseTables) await owner.query(`GRANT SELECT ON public."${table}" TO ${role}`);
  await owner.query(`GRANT UPDATE(updated_at) ON public.staff_access TO ${role}`);
  await owner.query(`GRANT UPDATE(revision,last_message_number,updated_at) ON public.tax_filing_case TO ${role}`);
  await owner.query(`GRANT UPDATE(revoked_at,revoked_by_user_id,revocation_reason) ON public.tax_filing_case_support_grant TO ${role}`);
  await owner.query(`GRANT INSERT ON public.tax_filing_case,public.tax_filing_case_client_access,
    public.tax_filing_case_support_grant,public.tax_filing_case_message,public.audit_event TO ${role}`);
  pool = new Pool({ ...owner.options, user: role, max: 3, application_name: 'workspace_port_fixture' });
  runtime = await createRuntime(pool, { fixtureOwnerPool: owner });

  async function person({ id = randomUUID(), name = 'Synthetic Staff Member', staff = false, founder = false } = {}) {
    const value = await runtime.seed({ id });
    await owner.query('UPDATE "user" SET name=$2 WHERE id=$1', [value.userId, name]);
    if (staff || founder) await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
      VALUES($1,'active',true,$2)`, [value.userId, founder]);
    if (founder) await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
      revision,staff_status,can_handle_support,can_manage_support)
      VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
    // Native fixture controls deliberately retain object identity in a WeakMap.
    return Object.assign(value, { port: runtime.createTaxFilingCaseWorkspacePort(value.headers) });
  }
  const founder = await person({ id: 'workspace-founder', name: 'Synthetic Founder', founder: true });
  const client = await person({ id: 'workspace-client', name: 'Synthetic Client' });
  const worker = await person({ id: 'workspace-worker', name: 'Synthetic Support', staff: true });
  const stranger = await person({ id: 'workspace-stranger' });

  async function newCase() {
    return (await runtime.createTaxFilingCase(client.headers, {
      taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
    })).taxFilingCase;
  }
  async function assignment(filing, target = worker, kind = 'primary') {
    return { taxFilingCaseId: filing.id, staffUserId: target.userId, kind,
      expectedTaxFilingCaseRevision: (await owner.query('SELECT revision FROM tax_filing_case WHERE id=$1', [filing.id])).rows[0].revision,
      reason: 'Synthetic workspace assignment', requestId: randomUUID() };
  }
  function reply(filing, grant, body = 'Synthetic persisted reply') {
    return { taxFilingCaseId: filing.id, grantId: grant.grantId, body, clientRequestId: randomUUID() };
  }
  async function denied(work, status) {
    await assert.rejects(work, (error) => {
      assert.equal(error.statusCode, status, error.message);
      return true;
    });
  }
  async function counts(filing) {
    return (await owner.query(`SELECT revision,last_message_number,
      (SELECT count(*)::int FROM tax_filing_case_message WHERE tax_filing_case_id=$1) AS messages,
      (SELECT count(*)::int FROM audit_event WHERE tax_filing_case_id=$1) AS audits
      FROM tax_filing_case WHERE id=$1`, [filing.id])).rows[0];
  }

  await t.test('the runtime cannot edit capabilities, retained history, or schema', async () => {
    const flags = (await pool.query('SELECT rolsuper,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=current_user')).rows[0];
    assert.deepEqual(flags, { rolsuper: false, rolcreatedb: false, rolcreaterole: false });
    for (const statement of [
      "UPDATE staff_access SET can_manage_support=true WHERE user_id='workspace-worker'",
      'UPDATE audit_event SET revision=2',
      'DELETE FROM tax_filing_case_support_grant',
      'CREATE TABLE public.unapproved_workspace_table(id integer)',
    ]) await assert.rejects(() => pool.query(statement), (error) => error.code === '42501');
  });

  await t.test('read envelopes resolve the viewer from a private copied request, not later header mutation', async () => {
    const filing = await newCase();
    const headers = new Headers(founder.headers);
    const port = runtime.createTaxFilingCaseWorkspacePort(headers);
    headers.set('cookie', stranger.headers.get('cookie'));
    const envelope = await port.read({ taxFilingCaseId: filing.id }, signal());
    assert.equal(envelope.viewerUserId, founder.userId);
    assert.equal(envelope.workspace.access.kind, 'manager');
    assert.equal(envelope.workspace.permissions.pickSupportStaff, true);
    const serialized = JSON.stringify(envelope);
    assert.ok(!serialized.includes(founder.token));
    assert.ok(!serialized.includes(stranger.token));
    assert.deepEqual(Object.keys(envelope).sort(), ['viewerUserId', 'workspace']);
    await denied(() => port.read({ taxFilingCaseId: filing.id, viewerUserId: stranger.userId }, signal()), 400);
  });

  await t.test('client shape and unrelated-case denial survive the facade', async () => {
    const filing = await newCase();
    const envelope = await client.port.read({ taxFilingCaseId: filing.id }, signal());
    assert.equal(envelope.viewerUserId, client.userId);
    assert.deepEqual(envelope.workspace, await runtime.readTaxFilingCaseWorkspace(client.headers, { taxFilingCaseId: filing.id }));
    assert.ok(!Object.hasOwn(envelope.workspace, 'supportTeam'));
    assert.ok(!Object.hasOwn(envelope.workspace.permissions, 'pickSupportStaff'));
    await denied(() => stranger.port.read({ taxFilingCaseId: filing.id }, signal()), 403);
    await denied(() => client.port.staff({ taxFilingCaseId: filing.id }, signal()), 403);
    await denied(() => client.port.team({ taxFilingCaseId: filing.id, cursor: { supportRole: 'primary', userId: worker.userId } }, signal()), 403);
  });

  await t.test('assignment, picker, named team, reply and continuation use the actual services', async () => {
    const filing = await newCase();
    const candidates = await founder.port.staff({ taxFilingCaseId: filing.id }, signal());
    assert.ok(candidates.staff.some((row) => row.userId === worker.userId && row.fullName === 'Synthetic Support'));
    const continued = await founder.port.staff({ taxFilingCaseId: filing.id, afterUserId: founder.userId }, signal());
    assert.deepEqual(continued.staff.map((row) => row.userId), [worker.userId]);
    const grant = await founder.port.assign(await assignment(filing), signal());
    const helperGrant = await founder.port.assign(await assignment(filing, founder, 'escalation'), signal());
    const refreshed = await worker.port.read({ taxFilingCaseId: filing.id }, signal());
    assert.equal(refreshed.workspace.permissions.staffReply.grantId, grant.grantId);
    assert.deepEqual(refreshed.workspace.supportTeam.members.map((row) => [row.userId, row.supportRole]),
      [[worker.userId, 'primary'], [founder.userId, 'additional']]);
    const team = await worker.port.team({ taxFilingCaseId: filing.id,
      cursor: { supportRole: 'primary', userId: worker.userId } }, signal());
    assert.deepEqual(team.members.map((row) => row.userId), [founder.userId]);
    const first = await worker.port.reply(reply(filing, grant), signal());
    const second = await founder.port.reply(reply(filing, helperGrant, 'Synthetic founder reply'), signal());
    assert.deepEqual([first.number, second.number], ['1', '2']);
    const later = await worker.port.read({ taxFilingCaseId: filing.id, after: first.number }, signal());
    assert.deepEqual(later.workspace.messages.map((row) => row.id), [second.id]);
    assert.equal(typeof later.workspace.messages[0].createdAt, 'string');
    assert.doesNotThrow(() => JSON.stringify(later));
  });

  await t.test('uncertain reply and assignment retries retain one committed operation', async () => {
    const filing = await newCase();
    const input = await assignment(filing);
    const saved = await founder.port.assign(input, signal());
    assert.deepEqual(await founder.port.assign(input, signal()), saved);
    const command = reply(filing, saved);
    const first = await worker.port.reply(command, signal());
    assert.deepEqual(await worker.port.reply(command, signal()), first);
    assert.deepEqual(await counts(filing), { revision: 2, last_message_number: '1', messages: 1, audits: 4 });
    await denied(() => worker.port.reply({ ...command, body: 'Different body under the same key' }, signal()), 409);
    assert.deepEqual(await counts(filing), { revision: 2, last_message_number: '1', messages: 1, audits: 4 });
  });

  await t.test('pre-aborted callbacks do not start an Auth lookup or a database operation', async () => {
    const filing = await newCase();
    const aborted = AbortSignal.abort();
    const input = await assignment(filing);
    const operations = [
      () => founder.port.read({ taxFilingCaseId: filing.id }, aborted),
      () => founder.port.staff({ taxFilingCaseId: filing.id }, aborted),
      () => founder.port.team({ taxFilingCaseId: filing.id, cursor: { supportRole: 'primary', userId: worker.userId } }, aborted),
      () => founder.port.assign(input, aborted),
      () => founder.port.reply(reply(filing, { grantId: randomUUID() }), aborted),
    ];
    const observed = runtime.observe(async () => {
      for (const operation of operations) await assert.rejects(operation, { name: 'AbortError' });
    });
    const result = await observed.done;
    assert.equal(result.ok, true, result.error?.message);
    assert.equal(observed.queries.length, 0);
    assert.deepEqual(await counts(filing), { revision: 1, last_message_number: '0', messages: 0, audits: 2 });
  });

  await t.test('aborting after the reply commit does not pretend to undo the saved message', async () => {
    const filing = await newCase();
    const grant = await founder.port.assign(await assignment(filing), signal());
    const abort = new AbortController();
    let inserted = false;
    let committed = false;
    const observed = runtime.observe(() => worker.port.reply(reply(filing, grant), abort.signal), async (query, run) => {
      const result = await run();
      if (/^\s*insert into "audit_event"/i.test(query.sql)) inserted = true;
      if (inserted && /^\s*commit\b/i.test(query.sql)) { committed = true; abort.abort(); }
      return result;
    });
    const result = await observed.done;
    assert.equal(committed, true);
    assert.equal(abort.signal.aborted, true);
    assert.equal(result.ok, true, result.error?.message);
    assert.equal(result.value.number, '1');
    assert.equal((await counts(filing)).messages, 1);
  });

  await t.test('grant revocation winning a case-lock wait rejects the entire read envelope', async () => {
    const filing = await newCase();
    const grant = await founder.port.assign(await assignment(filing), signal());
    const gate = await owner.connect();
    let released = false;
    async function release() {
      if (released) return;
      released = true;
      try { await gate.query('COMMIT'); } finally { gate.release(); }
    }
    try {
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [worker.userId]);
      await gate.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.id]);
      const reading = runtime.observe(() => worker.port.read({ taxFilingCaseId: filing.id }, signal()));
      let blocked = false;
      const deadline = Date.now() + 4000;
      while (!blocked && Date.now() < deadline) {
        for (const pid of reading.pids) {
          blocked ||= (await owner.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [gate.processID, pid])).rows[0].blocked;
        }
        if (!blocked) await delay(5);
      }
      assert.equal(blocked, true, 'Observe the actual facade read waiting on the case row');
      await gate.query(`UPDATE tax_filing_case_support_grant SET revoked_at=clock_timestamp(),
        revoked_by_user_id=$2,revocation_reason='Synthetic held revoke' WHERE id=$1`, [grant.grantId, founder.userId]);
      await gate.query('UPDATE tax_filing_case SET revision=revision+1 WHERE id=$1', [filing.id]);
      await release();
      const result = await reading.done;
      assert.equal(result.ok, false);
      assert.equal(result.error.statusCode, 403);
      assert.equal(result.value, undefined);
      await denied(() => worker.port.reply(reply(filing, grant), signal()), 403);
    } finally { await release(); }
  });

  await t.test('current suspension defeats a facade created while staff was eligible', async () => {
    const target = await person({ staff: true });
    const filing = await newCase();
    const grant = await founder.port.assign(await assignment(filing, target), signal());
    await owner.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [target.userId]);
    await denied(() => target.port.read({ taxFilingCaseId: filing.id }, signal()), 403);
    await denied(() => target.port.reply(reply(filing, grant), signal()), 403);
  });

  await t.test('all four native session revocation handlers invalidate already-created ports', async () => {
    for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
      const target = await person({ staff: true });
      const filing = await newCase();
      const grant = await founder.port.assign(await assignment(filing, target), signal());
      assert.equal((await target.port.read({ taxFilingCaseId: filing.id }, signal())).viewerUserId, target.userId);
      assert.equal((await runtime.native(method, target)).status, 200);
      await denied(() => target.port.read({ taxFilingCaseId: filing.id }, signal()), 401);
      await denied(() => target.port.reply(reply(filing, grant), signal()), 401);
    }
  });
});
