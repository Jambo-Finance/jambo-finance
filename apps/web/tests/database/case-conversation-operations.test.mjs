import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { URL } from 'node:url';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { createFixture } from './fixture.mjs';
import { createRuntime } from './runtime.mjs';

const require = createRequire(new URL('../../package.json', import.meta.url));
const { Pool } = require('pg');
const { AbortController, AbortSignal, Headers } = globalThis;
const role = 'fixture_workspace_runtime';
const signal = () => new AbortController().signal;

test('server workspace port delegates real case services under a restricted native session', { timeout: 120000 }, async (t) => {
  const fixture = await createFixture({ workspace: true });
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
  for (const statement of buildNeonRuntimeGrantStatements(role)) await owner.query(statement);
  await owner.query(`GRANT SELECT ON public.staff_workspace_membership TO ${role}`);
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
    return Object.assign(value, { port: runtime.createCaseConversationOperations(value.headers) });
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
      'UPDATE session SET expires_at=expires_at WHERE false',
      'UPDATE sign_in_policy SET absolute_expires_at=absolute_expires_at WHERE false',
      'DELETE FROM session_reference WHERE false',
      'DELETE FROM passkey WHERE false',
      "UPDATE staff_access SET can_manage_support=true WHERE user_id='workspace-worker'",
      'UPDATE audit_event SET revision=2',
      'DELETE FROM tax_filing_case_support_grant',
      'CREATE TABLE public.unapproved_workspace_table(id integer)',
    ]) await assert.rejects(() => pool.query(statement), (error) => error.code === '42501');
  });

  await t.test('read envelopes resolve the viewer from a private copied request, not later header mutation', async () => {
    const filing = await newCase();
    const headers = new Headers(founder.headers);
    const port = runtime.createCaseConversationOperations(headers);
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
    assert.deepEqual(envelope.workspace, await runtime.readTaxFilingCaseConversation(client.headers, { taxFilingCaseId: filing.id }));
    assert.ok(!Object.hasOwn(envelope.workspace, 'supportTeam'));
    assert.ok(!Object.hasOwn(envelope.workspace.permissions, 'pickSupportStaff'));
    await denied(() => stranger.port.read({ taxFilingCaseId: filing.id }, signal()), 403);
    await denied(() => client.port.staff({ taxFilingCaseId: filing.id }, signal()), 403);
    await denied(() => client.port.team({ taxFilingCaseId: filing.id, cursor: { supportRole: 'primary', userId: worker.userId } }, signal()), 403);
  });

  await t.test('assignment, picker, named team, reply and continuation use the actual services', async () => {
    const filing = await newCase();
    const candidates = await founder.port.staff({ taxFilingCaseId: filing.id }, signal());
    assert.equal(candidates.viewerUserId, founder.userId);
    assert.ok(candidates.staff.some((row) => row.userId === worker.userId && row.fullName === 'Synthetic Support'));
    const continued = await founder.port.staff({ taxFilingCaseId: filing.id, afterUserId: founder.userId }, signal());
    assert.deepEqual(continued.staff.map((row) => row.userId), [worker.userId]);
    const grant = await founder.port.assign(await assignment(filing), signal());
    assert.equal(grant.viewerUserId, founder.userId);
    const helperGrant = await founder.port.assign(await assignment(filing, founder, 'escalation'), signal());
    const refreshed = await worker.port.read({ taxFilingCaseId: filing.id }, signal());
    assert.equal(refreshed.workspace.permissions.staffReply.grantId, grant.grantId);
    assert.deepEqual(refreshed.workspace.supportTeam.members.map((row) => [row.userId, row.supportRole]),
      [[worker.userId, 'primary'], [founder.userId, 'additional']]);
    const team = await worker.port.team({ taxFilingCaseId: filing.id,
      cursor: { supportRole: 'primary', userId: worker.userId } }, signal());
    assert.equal(team.viewerUserId, worker.userId);
    assert.deepEqual(team.members.map((row) => row.userId), [founder.userId]);
    const first = await worker.port.reply(reply(filing, grant), signal());
    const second = await founder.port.reply(reply(filing, helperGrant, 'Synthetic founder reply'), signal());
    assert.equal(first.viewerUserId, worker.userId);
    assert.equal(second.viewerUserId, founder.userId);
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

  await t.test('founder facade removal is idempotent and ends the exact worker grant', async () => {
    const filing = await newCase();
    const grant = await founder.port.assign(await assignment(filing), signal());
    const roster = await founder.port.read({ taxFilingCaseId: filing.id }, signal());
    assert.equal(roster.workspace.supportTeam.members[0].grantId, grant.grantId);
    const removal = { taxFilingCaseId: filing.id, grantId: grant.grantId,
      expectedTaxFilingCaseRevision: grant.taxFilingCaseRevision, reason: 'Synthetic support complete', requestId: randomUUID() };
    const saved = await founder.port.revoke(removal, signal());
    assert.equal(saved.viewerUserId, founder.userId);
    assert.deepEqual(await founder.port.revoke(removal, signal()), saved);
    assert.equal(saved.taxFilingCaseRevision, 3);
    const after = await counts(filing);
    assert.equal(after.audits, 4);
    assert.deepEqual((await founder.port.read({ taxFilingCaseId: filing.id }, signal())).workspace.supportTeam.members, []);
    await denied(() => worker.port.read({ taxFilingCaseId: filing.id }, signal()), 403);
    await denied(() => worker.port.reply(reply(filing, grant), signal()), 403);
    await denied(() => worker.port.revoke(removal, signal()), 403);
    await denied(() => founder.port.revoke({ ...removal, reason: 'Changed original reason' }, signal()), 409);
    assert.deepEqual(await counts(filing), after);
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
      () => founder.port.revoke({ taxFilingCaseId: filing.id, grantId: randomUUID(),
        expectedTaxFilingCaseRevision: 1, reason: 'Synthetic removal', requestId: randomUUID() }, aborted),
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

  // These owner-written synthetic assurance facts isolate the caller-transaction
  // policy. Native MFA issuance is tested by Auth and the connected browser flow;
  // this suite does not claim that inserting fixture facts proves MFA issuance.
  const setupPolicy = { recheckResourceAccess: runtime.recheckTaxFilingCaseSessionAccess };
  async function markFactor(target, method = 'totp') {
    const [current] = (await owner.query(`SELECT authenticator_version,recovery_codes_version FROM "user" WHERE id=$1`,
      [target.userId])).rows;
    let keyId = null;
    if (method === 'passkey') {
      keyId = randomUUID();
      await owner.query(`INSERT INTO passkey(id,user_id,public_key,credential_id,counter,device_type,backed_up)
        VALUES($1,$2,'synthetic-unused-public-key',$3,0,'singleDevice',false)`, [keyId, target.userId, randomUUID()]);
    }
    await owner.query(`UPDATE session SET factor_method=$2,factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$3,factor_recovery_codes_version=$4,factor_passkey_id=$5 WHERE id=$1`,
    [target.sessionId, method, method === 'passkey' ? null : current.authenticator_version,
      method === 'recovery-code' ? current.recovery_codes_version : null, keyId]);
  }
  async function setupAssurance(target, method = 'totp') {
    const version = randomUUID();
    await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,
      recovery_codes_version=$3,recovery_codes_acknowledged_version=$3 WHERE id=$1`,
    [target.userId, randomUUID(), version]);
    await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'synthetic-unused-secret','synthetic-unused-encrypted-codes',true)`, [randomUUID(), target.userId]);
    await markFactor(target, method);
    return runtime.createCaseConversationOperations(target.headers, setupPolicy);
  }
  async function waitBlocked(operation, blockerPid) {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      for (const pid of operation.pids) {
        if ((await owner.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [blockerPid, pid])).rows[0].blocked) return pid;
      }
      await delay(5);
    }
    assert.fail('PostgreSQL must report the intended independent lock wait');
  }

  await t.test('the explicit setup policy denies password-only, recovery-code, future proof and malformed enrollment states', async () => {
    const target = await person({ staff: true });
    const filing = await newCase();
    const grant = await founder.port.assign(await assignment(filing, target), signal());
    const port = runtime.createCaseConversationOperations(target.headers, setupPolicy);
    const before = await counts(filing);
    await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
    await denied(() => port.reply(reply(filing, grant), signal()), 403);
    await setupAssurance(target);
    assert.equal((await port.read({ taxFilingCaseId: filing.id }, signal())).viewerUserId, target.userId);
    await markFactor(target, 'recovery-code');
    await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
    await markFactor(target, 'passkey');
    assert.equal((await port.read({ taxFilingCaseId: filing.id }, signal())).viewerUserId, target.userId);
    await owner.query("UPDATE session SET factor_verified_at=clock_timestamp()+interval '1 hour' WHERE id=$1", [target.sessionId]);
    await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
    await markFactor(target);
    await owner.query('UPDATE two_factor SET verified=false WHERE user_id=$1', [target.userId]);
    await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
    await owner.query('UPDATE two_factor SET verified=true WHERE user_id=$1', [target.userId]);
    await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'synthetic-duplicate','synthetic-duplicate',true)`, [randomUUID(), target.userId]);
    await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
    assert.deepEqual(await counts(filing), before);
  });

  await t.test('all six facade operations propagate the same snapshotted server policy', async () => {
    const manager = await person({ founder: true });
    const filing = await newCase();
    const grant = await manager.port.assign(await assignment(filing, manager), signal());
    const base = runtime.recheckTaxFilingCaseSessionAccess;
    let checks = 0;
    const options = { async recheckResourceAccess(transaction, binding) { checks++; await base(transaction, binding); } };
    await setupAssurance(manager);
    const port = runtime.createCaseConversationOperations(manager.headers, options);
    options.recheckResourceAccess = async () => assert.fail('A later caller mutation cannot replace the captured policy');
    await port.read({ taxFilingCaseId: filing.id }, signal());
    await port.team({ taxFilingCaseId: filing.id, cursor: { supportRole: 'primary', userId: manager.userId } }, signal());
    await port.staff({ taxFilingCaseId: filing.id }, signal());
    await port.reply(reply(filing, grant), signal());
    const input = await assignment(filing, worker, 'escalation');
    const added = await port.assign(input, signal());
    const removal = { taxFilingCaseId: filing.id, grantId: added.grantId,
      expectedTaxFilingCaseRevision: added.taxFilingCaseRevision, reason: 'Synthetic policy removal', requestId: randomUUID() };
    await port.revoke(removal, signal());
    assert.ok(checks >= 20, 'Each operation checks after session locking, after case waiting and before returning');
    const before = await counts(filing);
    await owner.query('UPDATE "user" SET recovery_codes_acknowledged_version=NULL WHERE id=$1', [manager.userId]);
    for (const run of [
      () => port.read({ taxFilingCaseId: filing.id }, signal()),
      () => port.team({ taxFilingCaseId: filing.id, cursor: { supportRole: 'primary', userId: manager.userId } }, signal()),
      () => port.staff({ taxFilingCaseId: filing.id }, signal()),
      () => port.reply(reply(filing, grant), signal()),
      () => port.assign(input, signal()),
      () => port.revoke(removal, signal()),
    ]) await denied(run, 403);
    assert.deepEqual(await counts(filing), before);
  });

  await t.test('a missing or malformed current authenticator generation denies otherwise complete setup', async () => {
    const target = await person({ staff: true });
    const port = await setupAssurance(target);
    const filing = await newCase();
    const grant = await founder.port.assign(await assignment(filing, target), signal());
    const original = (await owner.query('SELECT authenticator_version FROM "user" WHERE id=$1', [target.userId])).rows[0].authenticator_version;
    const before = await counts(filing);
    for (const version of [null, '', '   ', 'not-a-uuid']) {
      await owner.query('UPDATE "user" SET authenticator_version=$2 WHERE id=$1', [target.userId, version]);
      await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
      await denied(() => port.reply(reply(filing, grant), signal()), 403);
      assert.deepEqual(await counts(filing), before);
    }
    // A syntactically valid replacement is still stale proof, not a repair.
    await owner.query('UPDATE "user" SET authenticator_version=$2 WHERE id=$1', [target.userId, randomUUID()]);
    await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
    await owner.query('UPDATE "user" SET authenticator_version=$2 WHERE id=$1', [target.userId, original]);
    assert.equal((await port.read({ taxFilingCaseId: filing.id }, signal())).viewerUserId, target.userId);
    assert.equal((await port.reply(reply(filing, grant), signal())).number, '1');
  });

  await t.test('client creation and replies apply explicit assurance before writing or retry lookup', async () => {
    const target = await person();
    const input = { taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID() };
    await denied(() => runtime.createTaxFilingCase(target.headers, input, setupPolicy), 403);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM tax_filing_case WHERE created_by_user_id=$1',
      [target.userId])).rows[0].n, 0);
    await setupAssurance(target);
    const created = await runtime.createTaxFilingCase(target.headers, input, setupPolicy);
    const command = { taxFilingCaseId: created.taxFilingCase.id, membershipRevision: created.access.membershipRevision,
      clientRequestId: randomUUID(), body: 'Synthetic assured client message' };
    await runtime.replyAsClient(target.headers, command, setupPolicy);
    const before = await counts(created.taxFilingCase);
    await owner.query('UPDATE "user" SET recovery_codes_version=$2,recovery_codes_acknowledged_version=NULL WHERE id=$1',
      [target.userId, randomUUID()]);
    await denied(() => runtime.createTaxFilingCase(target.headers, input, setupPolicy), 403);
    await denied(() => runtime.replyAsClient(target.headers, command, setupPolicy), 403);
    assert.deepEqual(await counts(created.taxFilingCase), before);
  });

  await t.test('recovery regeneration winning the user-lock wait defeats an already-started reply with no writes', async () => {
    const target = await person({ staff: true });
    const port = await setupAssurance(target);
    const filing = await newCase();
    const grant = await founder.port.assign(await assignment(filing, target), signal());
    const before = await counts(filing);
    const gate = await owner.connect();
    let released = false;
    async function release() {
      if (released) return; released = true;
      try { await gate.query('COMMIT'); } finally { gate.release(); }
    }
    try {
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [target.userId]);
      await gate.query('UPDATE "user" SET recovery_codes_version=$2,recovery_codes_acknowledged_version=NULL WHERE id=$1',
        [target.userId, randomUUID()]);
      const sending = runtime.observe(() => port.reply(reply(filing, grant), signal()));
      await waitBlocked(sending, gate.processID);
      await release();
      const result = await sending.done;
      assert.equal(result.ok, false); assert.equal(result.error.statusCode, 403);
      assert.equal(result.error.body.code, 'ACCOUNT_SETUP_REQUIRED');
      assert.deepEqual(await counts(filing), before);
      assert.equal((await owner.query('SELECT revoked_at FROM tax_filing_case_support_grant WHERE id=$1',
        [grant.grantId])).rows[0].revoked_at, null);
    } finally { await release(); }
  });

  await t.test('a reply winning user SHARE commits once before the queued recovery regeneration', async () => {
    const target = await person({ staff: true });
    const port = await setupAssurance(target);
    const filing = await newCase();
    const grant = await founder.port.assign(await assignment(filing, target), signal());
    const before = await counts(filing);
    let releaseReply;
    const replyGate = new Promise((resolve) => { releaseReply = resolve; });
    let userLocked;
    const locked = new Promise((resolve) => { userLocked = resolve; });
    let held = false;
    const sending = runtime.observe(() => port.reply(reply(filing, grant), signal()), async (query, run) => {
      const result = await run();
      if (!held && /^select\b[\s\S]*\bfrom "user"[\s\S]*\bfor share\b/i.test(query.sql)) {
        held = true; userLocked(query.processId); await replyGate;
      }
      return result;
    });
    const changer = await owner.connect();
    let change;
    try {
      const replyPid = await Promise.race([locked, delay(4000).then(() => assert.fail('The reply did not acquire its user lock'))]);
      await changer.query('BEGIN');
      change = changer.query('UPDATE "user" SET recovery_codes_version=$2,recovery_codes_acknowledged_version=NULL WHERE id=$1',
        [target.userId, randomUUID()]);
      const deadline = Date.now() + 4000; let blocked = false;
      while (!blocked && Date.now() < deadline) {
        blocked = (await owner.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [replyPid, changer.processID])).rows[0].blocked;
        if (!blocked) await delay(5);
      }
      assert.equal(blocked, true, 'The native batch writer must wait for the reply user SHARE lock');
      releaseReply();
      const result = await sending.done;
      assert.equal(result.ok, true, result.error?.message);
      await change; await changer.query('COMMIT');
      assert.deepEqual(await counts(filing), { ...before, last_message_number: '1', messages: before.messages + 1, audits: before.audits + 1 });
      await denied(() => port.reply(reply(filing, grant), signal()), 403);
    } finally {
      releaseReply(); await sending.done;
      if (change) await change;
      try { await changer.query('ROLLBACK'); } finally { changer.release(); }
    }
  });

  await t.test('setup assurance never substitutes for current staff grants or native session revocation', async () => {
    for (const revoke of ['grant', 'suspension', 'sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
      const target = await person({ staff: true });
      const port = await setupAssurance(target);
      const filing = await newCase();
      const grant = await founder.port.assign(await assignment(filing, target), signal());
      assert.equal((await port.read({ taxFilingCaseId: filing.id }, signal())).viewerUserId, target.userId);
      if (revoke === 'grant') await runtime.revokeSupport(founder.headers, { taxFilingCaseId: filing.id,
        grantId: grant.grantId, expectedTaxFilingCaseRevision: 2, reason: 'Synthetic policy revoke', requestId: randomUUID() });
      else if (revoke === 'suspension') await owner.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [target.userId]);
      else assert.equal((await runtime.native(revoke, target)).status, 200);
      const before = await counts(filing);
      const status = ['grant', 'suspension'].includes(revoke) ? 403 : 401;
      await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), status);
      await denied(() => port.reply(reply(filing, grant), signal()), status);
      assert.deepEqual(await counts(filing), before);
    }
  });

  async function policyRecord(target) {
    const row = (await owner.query(`SELECT p.sign_in_id AS "signInId",p.revision
      FROM sign_in_policy p JOIN session_reference r ON r.sign_in_id=p.sign_in_id AND r.user_id=p.user_id
      WHERE r.native_session_id=$1 AND p.user_id=$2`, [target.sessionId, target.userId])).rows[0];
    assert.ok(row, 'The actual native sign-in must have a durable policy record');
    return row;
  }
  // Deliberate owner-only clock fixtures, not an implementation of activity or
  // authentication. Every deadline below is ultimately checked by PostgreSQL.
  async function ageIdle(target, seconds) {
    const { signInId } = await policyRecord(target);
    await owner.query(`WITH measured AS MATERIALIZED (SELECT clock_timestamp() AS checked_at)
      UPDATE sign_in_policy SET signed_in_at=measured.checked_at-interval '1 hour',
        absolute_expires_at=measured.checked_at+interval '6 hours',
        last_activity_at=measured.checked_at-$2::double precision*interval '1 second',locked_at=NULL
      FROM measured WHERE sign_in_id=$1`, [signInId, seconds]);
    return policyRecord(target);
  }
  const ownCase = async (target) => (await runtime.createTaxFilingCase(target.headers, {
    taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
  }, setupPolicy)).taxFilingCase;

  await t.test('Lock now queued first defeats a reply through the same real user-lock ordering', async () => {
    const target = await person({ staff: true });
    const port = await setupAssurance(target);
    const filing = await newCase();
    const grant = await founder.port.assign(await assignment(filing, target), signal());
    const policy = await policyRecord(target);
    const before = await counts(filing);
    const gate = await owner.connect();
    let locked, sending;
    let released = false;
    const release = async () => {
      if (released) return; released = true;
      try { await gate.query('COMMIT'); } finally { gate.release(); }
    };
    try {
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [target.userId]);
      locked = runtime.observe(() => runtime.lockCurrentSignIn(target.headers, { signInId: policy.signInId }));
      const lockingPid = await waitBlocked(locked, gate.processID);
      sending = runtime.observe(() => port.reply(reply(filing, grant), signal()));
      await waitBlocked(sending, lockingPid); // Include the earlier queued incompatible writer.
      await release();
      const lockResult = await locked.done;
      const replyResult = await sending.done;
      assert.equal(lockResult.ok, true, lockResult.error?.message);
      assert.equal(lockResult.value.state, 'locked');
      assert.equal(replyResult.ok, false); assert.equal(replyResult.error.body.code, 'SESSION_LOCKED');
      assert.deepEqual(await counts(filing), before);
      await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
      await denied(() => runtime.recordSessionActivity(target.headers, policy), 403);
    } finally {
      await release();
      if (locked) await locked.done;
      if (sending) await sending.done;
    }
  });

  await t.test('a reply holding user SHARE commits before Lock now acknowledges the shared lock', async () => {
    const target = await person({ staff: true });
    const port = await setupAssurance(target);
    const filing = await newCase();
    const grant = await founder.port.assign(await assignment(filing, target), signal());
    const policy = await policyRecord(target);
    const before = await counts(filing);
    let releaseReply, userLocked;
    const replyGate = new Promise((resolve) => { releaseReply = resolve; });
    const acquired = new Promise((resolve) => { userLocked = resolve; });
    let held = false, committed = false;
    const sending = runtime.observe(() => port.reply(reply(filing, grant), signal()), async (query, run) => {
      const value = await run();
      if (!held && /^select\b[\s\S]*\bfrom "user"[\s\S]*\bfor share\b/i.test(query.sql)) {
        held = true; userLocked(query.processId); await replyGate;
      }
      if (/^commit\b/i.test(query.sql)) committed = true;
      return value;
    });
    let locking;
    try {
      const replyPid = await Promise.race([acquired, delay(4000).then(() => assert.fail('Reply user lock was not observed'))]);
      locking = runtime.observe(() => runtime.lockCurrentSignIn(target.headers, { signInId: policy.signInId }));
      await waitBlocked(locking, replyPid);
      releaseReply();
      const sent = await sending.done;
      assert.equal(sent.ok, true, sent.error?.message);
      const locked = await locking.done;
      assert.equal(committed, true); assert.equal(locked.ok, true, locked.error?.message);
      assert.equal(locked.value.state, 'locked');
      assert.deepEqual(await counts(filing), { ...before, last_message_number: '1', messages: before.messages + 1, audits: before.audits + 1 });
      await denied(() => port.reply(reply(filing, grant), signal()), 403);
    } finally {
      releaseReply(); await sending.done;
      if (locking) await locking.done;
    }
  });

  await t.test('staff idle expiry during a case-lock wait rejects the reply without allocating a message', async () => {
    const target = await person({ staff: true });
    const port = await setupAssurance(target);
    const filing = await newCase();
    const grant = await founder.port.assign(await assignment(filing, target), signal());
    const before = await counts(filing);
    const { signInId } = await ageIdle(target, 299);
    const gate = await owner.connect();
    let released = false, sending;
    const release = async () => {
      if (released) return; released = true;
      try { await gate.query('COMMIT'); } finally { gate.release(); }
    };
    try {
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [target.userId]);
      await gate.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.id]);
      sending = runtime.observe(() => port.reply(reply(filing, grant), signal()));
      await waitBlocked(sending, gate.processID);
      const deadline = Date.now() + 4000; let expired = false;
      while (!expired && Date.now() < deadline) {
        expired = (await owner.query(`SELECT last_activity_at+interval '5 minutes' <= clock_timestamp() AS expired
          FROM sign_in_policy WHERE sign_in_id=$1`, [signInId])).rows[0].expired;
        if (!expired) await delay(10);
      }
      assert.equal(expired, true, 'Observe PostgreSQL wall time crossing the real staff idle deadline');
      await release();
      const result = await sending.done;
      assert.equal(result.ok, false); assert.equal(result.error.body.code, 'SESSION_IDLE_EXPIRED');
      assert.deepEqual(await counts(filing), before);
    } finally { await release(); if (sending) await sending.done; }
  });

  await t.test('the list third-argument policy enforces Lock now and retains independent client membership checks', async () => {
    const target = await person();
    const port = await setupAssurance(target);
    const filing = await ownCase(target);
    assert.deepEqual((await runtime.listTaxFilingCases(target.headers, {}, setupPolicy)).taxFilingCases.map((row) => row.id), [filing.id]);
    const before = await counts(filing);
    const gate = await owner.connect();
    try {
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [target.userId]);
      await gate.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.id]);
      await gate.query(`UPDATE tax_filing_case_client_access SET revoked_at=clock_timestamp(),revision=revision+1,
        revoked_by_user_id=$3,revocation_reason='Synthetic policy membership withdrawal'
        WHERE tax_filing_case_id=$1 AND user_id=$2`, [filing.id, target.userId, founder.userId]);
      await gate.query('COMMIT');
    } finally { try { await gate.query('ROLLBACK'); } finally { gate.release(); } }
    assert.equal((await runtime.readSessionPolicyStatus(target.headers, 'client')).state, 'active');
    assert.deepEqual((await runtime.listTaxFilingCases(target.headers, {}, setupPolicy)).taxFilingCases, []);
    await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
    assert.deepEqual(await counts(filing), before);
    const other = await ownCase(target);
    const policy = await policyRecord(target);
    assert.equal((await runtime.lockCurrentSignIn(target.headers, { signInId: policy.signInId }, 'client')).state, 'locked');
    await denied(() => runtime.listTaxFilingCases(target.headers, {}, setupPolicy), 403);
    // The compatibility baseline is intentionally opt-in; it proves that passing
    // the policy, rather than empty membership, caused the previous denial.
    assert.deepEqual((await runtime.listTaxFilingCases(target.headers)).taxFilingCases.map((row) => row.id), [other.id]);
  });

  await t.test('staff and client idle profiles are selected from current server state, never browser policy flags', async () => {
    const customer = await person();
    const employee = await person({ staff: true });
    const customerPort = await setupAssurance(customer);
    const employeePort = await setupAssurance(employee);
    const customerFiling = await ownCase(customer);
    const employeeFiling = await ownCase(employee);
    await ageIdle(customer, 360); await ageIdle(employee, 360);
    assert.equal((await customerPort.read({ taxFilingCaseId: customerFiling.id }, signal())).workspace.access.kind, 'client');
    await denied(() => employeePort.read({ taxFilingCaseId: employeeFiling.id }, signal()), 403);
    const forged = new Headers(employee.headers);
    forged.set('x-session-policy', 'client'); forged.set('x-user-role', 'client');
    await denied(() => runtime.createCaseConversationOperations(forged, setupPolicy)
      .read({ taxFilingCaseId: employeeFiling.id }, signal()), 403);
    await denied(() => employeePort.read({ taxFilingCaseId: employeeFiling.id, policy: 'client' }, signal()), 400);
    // Suspension never downgrades retained staff timing to the client profile.
    await owner.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [employee.userId]);
    await denied(() => employeePort.read({ taxFilingCaseId: employeeFiling.id }, signal()), 403);
    await ageIdle(employee, 0);
    assert.equal((await employeePort.read({ taxFilingCaseId: employeeFiling.id }, signal())).workspace.access.kind, 'client');
    await ageIdle(customer, 14.25 * 60);
    assert.equal((await customerPort.read({ taxFilingCaseId: customerFiling.id }, signal())).workspace.access.kind, 'client');
    await ageIdle(customer, 16 * 60);
    await denied(() => customerPort.read({ taxFilingCaseId: customerFiling.id }, signal()), 403);
  });

  await t.test('an absent-staff promotion winning user NO KEY UPDATE applies the stricter idle profile to the queued read', async () => {
    const target = await person();
    const port = await setupAssurance(target);
    const filing = await ownCase(target);
    await ageIdle(target, 360);
    const before = await counts(filing);
    const gate = await owner.connect();
    let released = false, reading;
    const release = async () => {
      if (released) return; released = true;
      try { await gate.query('COMMIT'); } finally { gate.release(); }
    };
    try {
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [target.userId]);
      await gate.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
        VALUES($1,'active',true,false)`, [target.userId]);
      reading = runtime.observe(() => port.read({ taxFilingCaseId: filing.id }, signal()));
      await waitBlocked(reading, gate.processID);
      await release();
      const result = await reading.done;
      assert.equal(result.ok, false); assert.equal(result.error.body.code, 'SESSION_IDLE_EXPIRED');
      assert.equal(result.value, undefined); assert.deepEqual(await counts(filing), before);
    } finally { await release(); if (reading) await reading.done; }
  });

  await t.test('a client read holding user SHARE commits before absent-staff promotion can proceed', async () => {
    const target = await person();
    const port = await setupAssurance(target);
    const filing = await ownCase(target);
    await ageIdle(target, 360);
    const before = await counts(filing);
    let releaseRead, userLocked;
    const readGate = new Promise((resolve) => { releaseRead = resolve; });
    const acquired = new Promise((resolve) => { userLocked = resolve; });
    let held = false, committed = false;
    const reading = runtime.observe(() => port.read({ taxFilingCaseId: filing.id }, signal()), async (query, run) => {
      const value = await run();
      if (!held && /^select\b[\s\S]*\bfrom "user"[\s\S]*\bfor share\b/i.test(query.sql)) {
        held = true; userLocked(query.processId); await readGate;
      }
      if (/^commit\b/i.test(query.sql)) committed = true;
      return value;
    });
    const promoter = await owner.connect();
    let promoted;
    try {
      const readingPid = await Promise.race([acquired, delay(4000).then(() => assert.fail('Read user lock was not observed'))]);
      promoted = (async () => {
        await promoter.query('BEGIN');
        await promoter.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [target.userId]);
        // The observed conflicting PostgreSQL lock establishes commit order;
        // independent socket callbacks need not publish their JS flags in order.
        await promoter.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
          VALUES($1,'active',true,false)`, [target.userId]);
        await promoter.query('COMMIT');
      })().then(() => ({ ok: true }), (error) => ({ ok: false, error }));
      await waitBlocked({ pids: new Set([promoter.processID]) }, readingPid);
      releaseRead();
      const result = await reading.done;
      assert.equal(result.ok, true, result.error?.message);
      assert.equal(result.value.workspace.access.kind, 'client');
      const changed = await promoted; assert.equal(changed.ok, true, changed.error?.message);
      assert.equal(committed, true);
      const profileReads = reading.queries.filter((query) => /^select\b[\s\S]*\bfrom "staff_access"/i.test(query.sql));
      assert.ok(profileReads.length > 0);
      assert.doesNotMatch(profileReads[0].sql, /\bfor (?:share|update|no key update)\b/i,
        'Profile selection must not acquire an early staff-row lock ahead of the case service lock order');
      await denied(() => port.read({ taxFilingCaseId: filing.id }, signal()), 403);
      assert.deepEqual(await counts(filing), before);
    } finally {
      releaseRead(); await reading.done;
      if (promoted) await promoted;
      try { await promoter.query('ROLLBACK'); } finally { promoter.release(); }
    }
  });
});
