import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { clientConversationPreferenceStatements, createClientCaseConversationRuntime } from './client-case-conversation-runtime.mjs';
import { createFixture } from './fixture.mjs';
import { createRuntime } from './runtime.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import process from 'node:process';
import test, { describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';

const require = createRequire(new URL('../../package.json', import.meta.url));
const { Pool } = require('pg');

describe('Conversation facade', () => {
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
});

describe('Staff route', () => {
  const { Headers, Request } = globalThis;
  const runtimeRole = 'fixture_case_api_runtime';
  const publicKeys = ['NODE_ENV', 'BETTER_AUTH_URL', 'HOSTNAME', 'PORT'];

  test('actual case API entries integrate native cookies, resource policy and restricted PostgreSQL services', { timeout: 120000 }, async t => {
    const originalPublicEnvironment = Object.fromEntries(publicKeys.map(key => [key, process.env[key]]));
    // Current session timing reads registered Workspace membership even when the
    // caller has only a case grant. Rehearse the current schema, not a pre-0009 one.
    const fixture = await createFixture({ workspace: true });
    const owner = fixture.pool;
    let pool, runtime;
    t.after(async () => {
      runtime?.close();
      try { if (pool) await pool.end(); }
      finally {
        await fixture.close();
        await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
        assert.deepEqual(Object.fromEntries(publicKeys.map(key => [key, process.env[key]])), originalPublicEnvironment);
      }
    });
    t.diagnostic(`Owned socket-only fixture ${fixture.directory}; actual route/config/services, no application DB, network or mail`);
    await owner.query(`CREATE ROLE ${runtimeRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    for (const statement of buildNeonRuntimeGrantStatements(runtimeRole)) await owner.query(statement);
    // Match the current session-policy consumer's narrow read; case access does
    // not need the Staff Workspace mutation/operator profile.
    await owner.query(`GRANT SELECT ON staff_workspace_membership TO ${runtimeRole}`);
    pool = new Pool({ ...owner.options, user: runtimeRole, max: 3, application_name: 'case_api_integration_fixture' });
    const { rows: [membershipPrivileges] } = await pool.query(`SELECT
    has_table_privilege(current_user,'staff_workspace_membership','SELECT') AS can_select,
    has_any_column_privilege(current_user,'staff_workspace_membership','INSERT') AS can_insert,
    has_any_column_privilege(current_user,'staff_workspace_membership','UPDATE') AS can_update,
    has_table_privilege(current_user,'staff_workspace_membership','DELETE') AS can_delete`);
    assert.deepEqual(membershipPrivileges, { can_select: true, can_insert: false, can_update: false, can_delete: false });
    runtime = await createRuntime(pool, { fixtureOwnerPool: owner });
    const origin = runtime.caseRequestOrigin;

    // Owner-written synthetic assurance facts isolate the real resource policy.
    // Native MFA issuance/ceremonies remain covered by Auth/connected-browser tests.
    async function assurance(person) {
      const authenticatorVersion = randomUUID(), recoveryVersion = randomUUID();
      await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,
      recovery_codes_version=$3,recovery_codes_acknowledged_version=$3 WHERE id=$1`,
      [person.userId, authenticatorVersion, recoveryVersion]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'synthetic-unused-secret','synthetic-unused-encrypted-codes',true)`, [randomUUID(), person.userId]);
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$2,factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$1`,
      [person.sessionId, authenticatorVersion]);
    }
    async function person({ name = 'Synthetic Support Person', staff = false, founder = false,
      manager = founder, assured = true } = {}) {
      const value = await runtime.seed();
      await owner.query('UPDATE "user" SET name=$2 WHERE id=$1', [value.userId, name]);
      if (staff || manager) await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
      VALUES($1,'active',true,$2)`, [value.userId, manager]);
      if (founder) await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
      revision,staff_status,can_handle_support,can_manage_support)
      VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
      if (assured) await assurance(value);
      return value;
    }
    const founder = await person({ founder: true, name: 'Synthetic Founder Name' });
    const client = await person({ name: 'Synthetic Client Name' });
    const worker = await person({ staff: true, name: 'Synthetic Assigned Support' });
    const unassigned = await person({ staff: true, name: 'Synthetic Unassigned Support' });
    const nonFounderManager = await person({ manager: true, name: 'Synthetic Manager Without Founder Evidence' });

    function request(actor, resource, payload, extras = {}) {
      const headers = new Headers(actor?.headers);
      for (const [key, value] of Object.entries({ host: new URL(origin).host, origin,
        'content-type': 'application/json', 'sec-fetch-site': 'same-origin',
        'x-forwarded-host': new URL(origin).host, 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
        'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8', ...extras.headers })) headers.set(key, value);
      return new Request(origin + (extras.pathname ?? `/api/tax-filing-cases/${resource}`), {
        method: 'POST', headers, body: JSON.stringify(payload),
      });
    }
    function privateResponse(response) {
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
    async function api(actor, resource, payload, expected = 200) {
      const response = await runtime.caseRoutes[resource].POST(request(actor, resource, payload));
      assert.equal(response.status, expected);
      privateResponse(response);
      const value = await response.json();
      assert.ok(!JSON.stringify(value).includes(actor?.token ?? 'unrepresented-private-token'));
      return value;
    }
    async function conversation(actor, operation, input, expected = 200) {
      return api(actor, 'workspace', { operation, input }, expected);
    }
    async function newCase() {
      return (await runtime.createTaxFilingCase(client.headers, { taxYear: 2026,
        serviceCode: 'individual_return', creationRequestId: randomUUID() })).taxFilingCase;
    }
    async function assign(filing, target = worker, fields = {}, actor = founder) {
      const current = (await owner.query('SELECT revision FROM tax_filing_case WHERE id=$1', [filing.id])).rows[0].revision;
      const command = { taxFilingCaseId: filing.id, staffUserId: target.userId, kind: 'primary',
        expectedTaxFilingCaseRevision: current, reason: 'Synthetic routed founder assignment', requestId: randomUUID(), ...fields };
      return { receipt: await conversation(actor, 'assign', command), command };
    }
    function reply(filing, grantId, fields = {}) {
      return { taxFilingCaseId: filing.id, grantId, clientRequestId: randomUUID(),
        body: 'Synthetic routed staff reply', ...fields };
    }
    async function caseCounts(id) {
      return (await owner.query(`SELECT revision,last_message_number,
      (SELECT count(*)::int FROM tax_filing_case_message WHERE tax_filing_case_id=$1) AS messages,
      (SELECT count(*)::int FROM audit_event WHERE tax_filing_case_id=$1) AS audits
      FROM tax_filing_case WHERE id=$1`, [id])).rows[0];
    }

    await t.test('real route entries reject bad admission before any SQL or body read', async () => {
      for (const extras of [{ headers: { origin: 'https://foreign.invalid' } },
        { headers: { 'x-real-ip': '203.0.113.9' } }, { pathname: '/api/tax-filing-cases/workspace?role=founder' }]) {
        const input = request(founder, 'workspace', { operation: 'read', input: {} }, extras);
        const observed = runtime.observe(() => runtime.caseRoutes.workspace.POST(input));
        const result = await observed.done;
        assert.equal(result.ok, true);
        assert.equal(result.value.status, 404);
        assert.equal(input.bodyUsed, false);
        assert.deepEqual(observed.queries, []);
        privateResponse(result.value);
      }
      assert.equal(runtime.caseRoutes.workspace.runtime, 'nodejs');
      assert.equal(runtime.caseRoutes.inbox.dynamic, 'force-dynamic');
    });

    await t.test('founder list, picker, assignment and roster use real current names/roles and immutable receipts', async () => {
      const filing = await newCase();
      const candidates = await conversation(founder, 'staff', { taxFilingCaseId: filing.id });
      assert.ok(candidates.staff.some(row => row.userId === worker.userId && row.fullName === 'Synthetic Assigned Support'));
      const { receipt, command } = await assign(filing);
      assert.deepEqual(await conversation(founder, 'assign', command), receipt);
      const management = await api(founder, 'inbox', { scope: 'manager' });
      assert.equal(management.viewerUserId, founder.userId);
      const row = management.taxFilingCases.find(row => row.id === filing.id);
      assert.deepEqual(row.primarySupport, { userId: worker.userId, fullName: 'Synthetic Assigned Support',
        role: 'supportStaff', supportRole: 'primary' });
      const assigned = await api(worker, 'inbox', { scope: 'staff' });
      assert.ok(assigned.taxFilingCases.some(row => row.id === filing.id));
      const read = await conversation(worker, 'read', { taxFilingCaseId: filing.id });
      assert.equal(read.viewerUserId, worker.userId);
      assert.equal(read.workspace.permissions.staffReply.grantId, receipt.grantId);
      assert.ok(read.workspace.supportTeam.members.some(member => member.grantId === receipt.grantId));
      const team = await conversation(founder, 'team', { taxFilingCaseId: filing.id });
      assert.ok(team.members.some(member => member.userId === worker.userId && member.fullName === 'Synthetic Assigned Support'));
      const unauthorizedReply = await conversation(founder, 'reply', reply(filing, receipt.grantId), 403);
      assert.deepEqual(unauthorizedReply, { code: 'FORBIDDEN' });
    });

    await t.test('actual routed staff replies deduplicate and founder revoke blocks old read/retry without losing history', async () => {
      const filing = await newCase();
      const { receipt: grant } = await assign(filing);
      const command = reply(filing, grant.grantId, { body: ' First line\r\nSecond line ' });
      const saved = await conversation(worker, 'reply', command);
      assert.equal(saved.body, 'First line\nSecond line');
      assert.deepEqual(await conversation(worker, 'reply', command), saved);
      await conversation(worker, 'reply', { ...command, body: 'Conflicting reuse' }, 409);
      const revoke = { taxFilingCaseId: filing.id, grantId: grant.grantId,
        expectedTaxFilingCaseRevision: grant.taxFilingCaseRevision, reason: 'Synthetic routed founder removal', requestId: randomUUID() };
      const revoked = await conversation(founder, 'revoke', revoke);
      assert.deepEqual(await conversation(founder, 'revoke', revoke), revoked);
      const before = await caseCounts(filing.id);
      await conversation(worker, 'read', { taxFilingCaseId: filing.id }, 403);
      await conversation(worker, 'reply', command, 403);
      assert.deepEqual(await caseCounts(filing.id), before);
      assert.equal(before.messages, 1);
      const current = await conversation(founder, 'read', { taxFilingCaseId: filing.id });
      assert.equal(current.workspace.messages[0].id, saved.id);
      assert.equal(current.workspace.supportTeam.members.length, 0);
      const list = await api(worker, 'inbox', { scope: 'staff' });
      assert.ok(!list.taxFilingCases.some(row => row.id === filing.id));
      assert.ok((await owner.query('SELECT revoked_at FROM tax_filing_case_support_grant WHERE id=$1', [grant.grantId])).rows[0].revoked_at);
    });

    await t.test('clients, anonymous callers and unassigned staff cannot obtain internal case data or manage access', async () => {
      const filing = await newCase(); const { receipt: grant, command } = await assign(filing);
      for (const actor of [client, unassigned]) {
        await conversation(actor, 'read', { taxFilingCaseId: filing.id }, 403);
        await conversation(actor, 'reply', reply(filing, grant.grantId), 403);
        await conversation(actor, 'staff', { taxFilingCaseId: filing.id }, 403);
        await conversation(actor, 'assign', command, 403);
        await conversation(actor, 'revoke', { taxFilingCaseId: filing.id, grantId: grant.grantId,
          expectedTaxFilingCaseRevision: grant.taxFilingCaseRevision, requestId: randomUUID(), reason: 'Forbidden removal' }, 403);
        await api(actor, 'inbox', { scope: 'manager' }, 403);
      }
      await api(client, 'inbox', { scope: 'staff' }, 403);
      assert.deepEqual((await api(unassigned, 'inbox', { scope: 'staff' })).taxFilingCases, []);
      await conversation(null, 'read', { taxFilingCaseId: filing.id }, 401);
      await api(null, 'inbox', { scope: 'staff' }, 401);
      await api(founder, 'inbox', { scope: 'client' }, 400);
      await api(founder, 'inbox', { scope: 'manager', actorUserId: worker.userId }, 400);
    });

    await t.test('management flags without retained founder evidence do not allow picker, grant or revoke', async () => {
      const filing = await newCase(); const { receipt: grant, command } = await assign(filing);
      await conversation(nonFounderManager, 'staff', { taxFilingCaseId: filing.id }, 403);
      const before = await caseCounts(filing.id);
      await conversation(nonFounderManager, 'assign', { ...command, expectedTaxFilingCaseRevision: 2, requestId: randomUUID() }, 403);
      await conversation(nonFounderManager, 'revoke', { taxFilingCaseId: filing.id, grantId: grant.grantId,
        expectedTaxFilingCaseRevision: 2, requestId: randomUUID(), reason: 'No founder evidence' }, 403);
      assert.deepEqual(await caseCounts(filing.id), before);
    });

    await t.test('nonfounder denial precedes a changed grant-owner discovery conflict', async () => {
      const filing = await newCase();
      const { command } = await assign(filing);
      let changed = false;
      const operation = runtime.observe(() => runtime.caseRoutes.workspace.POST(request(nonFounderManager, 'workspace', {
        operation: 'assign', input: { ...command, expectedTaxFilingCaseRevision: 2, requestId: randomUUID() },
      })), async (query, run) => {
        const result = await run();
        if (!changed && /^select "id", "staff_user_id" from "tax_filing_case_support_grant"/i.test(query.sql)) {
          changed = true;
          await runtime.assignSupport(founder.headers, { taxFilingCaseId: filing.id, staffUserId: unassigned.userId,
            kind: 'escalation', expectedTaxFilingCaseRevision: 2, reason: 'Synthetic discovery changed', requestId: randomUUID() });
        }
        return result;
      });
      const result = await operation.done;
      assert.equal(result.ok, true);
      assert.equal(changed, true, 'Independent committed assignment changed the captured discovery snapshot');
      assert.equal(result.value.status, 403, 'Founder authorization must happen before conflict details');
      assert.deepEqual(await result.value.json(), { code: 'FORBIDDEN' });
    });

    await t.test('a password-only or incomplete account is denied by the mounted transaction policy', async () => {
      const target = await person({ staff: true, assured: false });
      const filing = await newCase(); const { receipt: grant } = await assign(filing, target);
      const before = await caseCounts(filing.id);
      await conversation(target, 'read', { taxFilingCaseId: filing.id }, 403);
      await conversation(target, 'reply', reply(filing, grant.grantId), 403);
      await api(target, 'inbox', { scope: 'staff' }, 403);
      assert.deepEqual(await caseCounts(filing.id), before);
    });

    await t.test('actual session lock, suspension and native session revocation defeat mounted reads/replies/lists', async () => {
      for (const change of ['lock', 'suspend', 'native-revoke']) {
        const target = await person({ staff: true }); const filing = await newCase();
        const { receipt: grant } = await assign(filing, target);
        assert.equal((await conversation(target, 'read', { taxFilingCaseId: filing.id })).viewerUserId, target.userId);
        if (change === 'lock') {
          const policy = await runtime.readSessionPolicyStatus(target.headers);
          assert.equal((await runtime.lockCurrentSignIn(target.headers, { signInId: policy.signInId })).state, 'locked');
        } else if (change === 'suspend') {
          await owner.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [target.userId]);
        } else assert.equal((await runtime.native('revoke-session', target)).status, 200);
        const status = change === 'native-revoke' ? 401 : 403;
        const before = await caseCounts(filing.id);
        await conversation(target, 'read', { taxFilingCaseId: filing.id }, status);
        await conversation(target, 'reply', reply(filing, grant.grantId), status);
        await api(target, 'inbox', { scope: 'staff' }, status);
        assert.deepEqual(await caseCounts(filing.id), before);
      }
    });
  });
});

describe('Account route', () => {
  const { Headers, Request } = globalThis;
  const role = 'fixture_client_conversation_runtime';

  test('client conversation actual route enforces native viewer, membership, assurance, retries and lock waits', { timeout: 120000 }, async t => {
    const fixture = await createFixture({ workspace: true });
    const owner = fixture.pool;
    let pool, runtime;
    t.after(async () => {
      runtime?.close();
      try { if (pool) await pool.end(); }
      finally { await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); }
    });
    for (const statement of await clientConversationPreferenceStatements()) await owner.query(statement);
    await owner.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    for (const statement of buildNeonRuntimeGrantStatements(role)) await owner.query(statement);
    await owner.query(`GRANT SELECT ON public.staff_workspace_membership TO ${role}`);
    await owner.query(`GRANT SELECT,INSERT ON public.tax_filing_case_notification_preference TO ${role}`);
    await owner.query(`GRANT UPDATE (membership_revision,locale,updated_at) ON public.tax_filing_case_notification_preference TO ${role}`);
    pool = new Pool({ ...owner.options, user: role, max: 3, application_name: 'client_case_conversation_fixture' });
    runtime = await createClientCaseConversationRuntime(pool, { fixtureOwnerPool: owner });
    const origin = runtime.caseRequestOrigin;
    t.diagnostic('Disposable socket-only PostgreSQL, actual native cookies/route/services, restricted runtime. Factor evidence seeded; no external mail/provider/app database.');

    async function assurance(person) {
      const authenticator = randomUUID(), recovery = randomUUID();
      await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,
      recovery_codes_version=$3,recovery_codes_acknowledged_version=$3 WHERE id=$1`, [person.userId, authenticator, recovery]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'synthetic-unused-secret','synthetic-unused-encrypted-codes',true)`, [randomUUID(), person.userId]);
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$2,factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$1`, [person.sessionId, authenticator]);
    }
    async function person({ name = 'Synthetic Client', manager = false, assured = true } = {}) {
      const value = await runtime.seed();
      await owner.query('UPDATE "user" SET name=$2 WHERE id=$1', [value.userId, name]);
      if (manager) {
        await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
        VALUES($1,'active',true,true)`, [value.userId]);
        await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,
        staff_status,can_handle_support,can_manage_support)
        VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
      }
      if (assured) await assurance(value);
      return value;
    }
    const client = await person({ name: 'Synthetic First Client' });
    const spouse = await person({ name: 'Synthetic Second Client' });
    const founder = await person({ name: 'Synthetic Founder Full Name', manager: true });
    const stranger = await person({ name: 'Synthetic Unrelated Client' });
    const expected = person => ({ expectedViewerUserId: person.userId, expectedViewerSessionId: person.sessionId });
    async function newCase(person = client) {
      return (await runtime.createTaxFilingCase(person.headers, {
        taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
      })).taxFilingCase;
    }
    const readInput = (person, filing, extra = {}) => ({ taxFilingCaseId: filing.id, ...expected(person), ...extra });
    const replyInput = (person, filing, extra = {}) => ({ ...readInput(person, filing), membershipRevision: 1,
      clientRequestId: randomUUID(), body: 'Synthetic client case reply', ...extra });
    function request(person, operation, input, extra = {}) {
      const headers = new Headers(person?.headers);
      for (const [name, value] of Object.entries({ host: new URL(origin).host, origin, 'content-type': 'application/json',
        'sec-fetch-site': 'same-origin', 'x-forwarded-host': new URL(origin).host, 'x-forwarded-proto': 'https',
        'x-forwarded-port': '443', 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.9', ...extra })) headers.set(name, value);
      return new Request(`${origin}/api/tax-filing-cases/conversation`, {
        method: 'POST', headers, body: JSON.stringify({ operation, input }),
      });
    }
    async function api(person, operation, input, status = 200, extra) {
      const response = await runtime.clientConversationRoute.POST(request(person, operation, input, extra));
      assert.equal(response.status, status);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('access-control-allow-origin'), null);
      const body = await response.text();
      assert.ok(!body.includes(person?.token ?? 'absent-private-token'));
      if (!body) {
        assert.ok(status === 403 || status === 404, 'Only an expected closed-ingress response may omit JSON');
        return null;
      }
      return JSON.parse(body);
    }
    async function state(filing) {
      return (await owner.query(`SELECT last_message_number,
      (SELECT count(*)::int FROM tax_filing_case_message WHERE tax_filing_case_id=$1) AS messages,
      (SELECT count(*)::int FROM audit_event WHERE tax_filing_case_id=$1) AS audits
      FROM tax_filing_case WHERE id=$1`, [filing.id])).rows[0];
    }
    async function admit(person, filing) {
      await owner.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id)
      VALUES($1,$2,$3)`, [filing.id, person.userId, founder.userId]);
    }
    async function gate(person, filing) {
      const connection = await owner.connect();
      await connection.query('BEGIN');
      await connection.query('SELECT id FROM "user" WHERE id=$1 FOR SHARE', [person.userId]);
      await connection.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.id]);
      let ended = false;
      return { connection, pid: connection.processID, async release() {
        if (ended) return; ended = true;
        try { await connection.query('COMMIT'); } finally { connection.release(); }
      } };
    }
    async function blocked(operation, blockerPid) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        for (const pid of operation.pids) {
          const row = (await owner.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [blockerPid, pid])).rows[0];
          if (row.blocked) return pid;
        }
        await delay(5);
      }
      assert.fail('Expected observed client request lock wait');
    }
    async function revoke(connection, person, filing) {
      await connection.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,revoked_at=clock_timestamp(),
      revoked_by_user_id=$3,revocation_reason='Synthetic client revocation' WHERE tax_filing_case_id=$1 AND user_id=$2`,
      [filing.id, person.userId, founder.userId]);
    }

    await t.test('restricted role cannot rewrite membership, edit message history or alter schema', async () => {
      for (const statement of ['UPDATE tax_filing_case_client_access SET revision=revision+1 WHERE false',
        'DELETE FROM tax_filing_case_client_access WHERE false',
        'UPDATE tax_filing_case_message SET body=body WHERE false', 'DELETE FROM audit_event WHERE false',
        'CREATE TABLE public.unapproved_client_case(id integer)']) {
        await assert.rejects(() => pool.query(statement), error => error.code === '42501');
      }
    });
    await t.test('own client history and reply have a viewer-bound minimized projection with current display names', async () => {
      const filing = await newCase();
      const command = replyInput(client, filing, { body: ' First line\r\nSecond line ' });
      const saved = await api(client, 'reply', command);
      assert.equal(saved.viewerUserId, client.userId); assert.equal(saved.viewerSessionId, client.sessionId);
      assert.equal(saved.message.authorName, 'Synthetic First Client'); assert.equal(saved.message.body, 'First line\nSecond line');
      const history = await api(client, 'read', readInput(client, filing));
      assert.equal(history.workspace.membershipRevision, 1);
      assert.deepEqual(history.workspace.messages, [{ ...saved.message, emailDelivery: 'not-requested' }]);
      assert.deepEqual(Object.keys(history.workspace).sort(), ['membershipRevision', 'messages', 'nextAfter', 'taxFilingCase']);
      assert.equal(history.workspace.nextAfter, null);
      for (const name of ['supportTeam', 'permissions', 'email', 'grantId', 'staff', 'session', 'token']) {
        assert.ok(!Object.hasOwn(history.workspace, name));
      }
      const own = await newCase(founder);
      const ownHistory = await api(founder, 'read', readInput(founder, own));
      assert.deepEqual(Object.keys(ownHistory.workspace).sort(), Object.keys(history.workspace).sort());
    });
    await t.test('founder/assigned Staff cannot use the client surface without actual client membership', async () => {
      const filing = await newCase();
      await api(founder, 'read', readInput(founder, filing), 403);
      await api(founder, 'reply', replyInput(founder, filing), 403);
      await api(stranger, 'read', readInput(stranger, filing), 403);
      await api(stranger, 'reply', replyInput(stranger, filing), 403);
      assert.equal((await state(filing)).messages, 0);
    });
    await t.test('two same-case clients with revision1 cannot cross-write after a cookie/viewer switch', async () => {
      const filing = await newCase(); await admit(spouse, filing);
      const command = replyInput(client, filing);
      await api(spouse, 'read', readInput(client, filing), 403);
      await api(spouse, 'reply', command, 403);
      const before = await state(filing); assert.equal(before.messages, 0);
      const saved = await api(spouse, 'reply', { ...command, ...expected(spouse) });
      assert.equal(saved.message.authorUserId, spouse.userId);
      assert.equal(saved.message.authorName, 'Synthetic Second Client');
      assert.equal((await state(filing)).messages, 1);
    });
    await t.test('same-user replacement native session cannot fulfill an old screen precondition', async () => {
      const filing = await newCase();
      // Use the native fixture sign-in, then explicitly seed synthetic factor
      // evidence for that different session. This is not an MFA ceremony test;
      // the temporary fixture-only toggle avoids native 2FA's challenge response.
      const before = (await owner.query('SELECT two_factor_enabled FROM "user" WHERE id=$1', [client.userId])).rows[0];
      let otherSignIn;
      try {
        await owner.query('UPDATE "user" SET two_factor_enabled=false WHERE id=$1', [client.userId]);
        otherSignIn = await runtime.signIn(client);
      } finally { await owner.query('UPDATE "user" SET two_factor_enabled=$2 WHERE id=$1', [client.userId, before.two_factor_enabled]); }
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=(SELECT authenticator_version FROM "user" WHERE id=$1),
      factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$2 AND user_id=$1`, [client.userId, otherSignIn.sessionId]);
      assert.notEqual(otherSignIn.sessionId, client.sessionId);
      await api(otherSignIn, 'read', readInput(client, filing), 403);
      await api(otherSignIn, 'reply', replyInput(client, filing), 403);
      assert.equal((await state(filing)).messages, 0);
      const current = await api(otherSignIn, 'read', readInput(otherSignIn, filing));
      assert.equal(current.viewerSessionId, otherSignIn.sessionId);
    });
    await t.test('exact and simultaneous retries retain one canonical message; changed body conflicts', async () => {
      const filing = await newCase(); const command = replyInput(client, filing);
      const [first, second] = await Promise.all([api(client, 'reply', command), api(client, 'reply', command)]);
      assert.deepEqual(first, second);
      assert.deepEqual(await api(client, 'reply', command), first);
      await api(client, 'reply', { ...command, body: 'Changed request body' }, 409);
      assert.deepEqual(await state(filing), { last_message_number: '1', messages: 1, audits: 3 });
    });
    await t.test('revocation and regrant do not revive an old reply generation or reveal saved retry data', async () => {
      const filing = await newCase(); const command = replyInput(client, filing);
      await api(client, 'reply', command);
      const locked = await gate(client, filing);
      try { await revoke(locked.connection, client, filing); } finally { await locked.release(); }
      await api(client, 'read', readInput(client, filing), 403);
      await api(client, 'reply', command, 403);
      const regrant = await gate(client, filing);
      try { await regrant.connection.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,
      revoked_at=NULL,revoked_by_user_id=NULL,revocation_reason=NULL WHERE tax_filing_case_id=$1 AND user_id=$2`, [filing.id, client.userId]); }
      finally { await regrant.release(); }
      await api(client, 'reply', command, 403);
      assert.equal((await api(client, 'read', readInput(client, filing))).workspace.membershipRevision, 3);
      assert.equal((await state(filing)).messages, 1);
    });
    await t.test('membership revoked while a mounted reply waits on the case lock denies all writes', async () => {
      const filing = await newCase(); const locked = await gate(client, filing);
      const before = await state(filing);
      try {
        const pending = runtime.observe(() => runtime.clientConversationRoute.POST(request(client, 'reply', replyInput(client, filing))));
        await blocked(pending, locked.pid);
        await revoke(locked.connection, client, filing); await locked.release();
        const result = await pending.done;
        assert.equal(result.ok, true); assert.equal(result.value.status, 403);
      } finally { await locked.release(); }
      assert.deepEqual(await state(filing), before);
    });
    await t.test('native session revocation and shared Account lock deny reads/replies without deleting history', async () => {
      for (const mode of ['lock', 'native']) {
        const target = await person(); const filing = await newCase(target);
        const command = replyInput(target, filing); await api(target, 'reply', command);
        if (mode === 'native') assert.equal((await runtime.native('revoke-session', target)).status, 200);
        else {
          const status = await runtime.readSessionPolicyStatus(target.headers, runtime.selectApplicationSessionPolicy);
          assert.equal((await runtime.lockCurrentSignIn(target.headers, { signInId: status.signInId }, runtime.selectApplicationSessionPolicy)).state, 'locked');
        }
        const expectedStatus = mode === 'native' ? 401 : 403;
        await api(target, 'read', readInput(target, filing), expectedStatus);
        await api(target, 'reply', command, expectedStatus);
        assert.equal((await state(filing)).messages, 1);
      }
    });
    await t.test('native expiry after the mounted reply waits on its case lock is rechecked before writing', async () => {
      const target = await person(); const filing = await newCase(target);
      await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [target.sessionId]);
      const locked = await gate(target, filing);
      const before = await state(filing);
      try {
        const pending = runtime.observe(() => runtime.clientConversationRoute.POST(request(target, 'reply', replyInput(target, filing))));
        await blocked(pending, locked.pid);
        const deadline = Date.now() + 4000;
        let expired = false;
        while (Date.now() < deadline) {
          expired = (await owner.query('SELECT expires_at<=clock_timestamp() AS expired FROM session WHERE id=$1', [target.sessionId])).rows[0]?.expired;
          if (expired) break;
          await delay(5);
        }
        assert.equal(expired, true, 'The database clock must observe expiry before releasing the case lock');
        await locked.release();
        const result = await pending.done;
        assert.equal(result.ok, true); assert.equal(result.value.status, 401);
      } finally { await locked.release(); }
      assert.deepEqual(await state(filing), before);
    });
    await t.test('pagination, unknown fields and missing viewer preconditions are bounded before writes', async () => {
      const filing = await newCase();
      for (const body of ['One', 'Two', 'Three']) await api(client, 'reply', replyInput(client, filing, { body }));
      const page = await api(client, 'read', readInput(client, filing, { limit: 2 }));
      assert.deepEqual(page.workspace.messages.map(row => row.number), ['1', '2']); assert.equal(page.workspace.nextAfter, '2');
      const next = await api(client, 'read', readInput(client, filing, { after: page.workspace.nextAfter }));
      assert.deepEqual(next.workspace.messages.map(row => row.number), ['3']); assert.equal(next.workspace.nextAfter, null);
      for (const extra of [{ after: '-1' }, { after: '9223372036854775808' }, { after: '01' }, { limit: 51 },
        { authorUserId: stranger.userId }, { permissions: { manageSupport: true } }, { expectedViewerSessionId: '' }]) {
        await api(client, 'read', readInput(client, filing, extra), 400);
      }
      await api(client, 'read', { taxFilingCaseId: filing.id }, 400);
      await api(client, 'reply', { taxFilingCaseId: filing.id, membershipRevision: 1, clientRequestId: randomUUID(), body: 'Missing binding' }, 400);
      assert.equal((await state(filing)).messages, 3);
    });
    await t.test('only an admitted client read retains its own English/Swahili preference and unchanged reads do not rewrite it', async () => {
      const filing = await newCase();
      const preferences = () => owner.query(`SELECT user_id,membership_revision,locale,updated_at,xmin::text AS version
      FROM tax_filing_case_notification_preference WHERE tax_filing_case_id=$1 ORDER BY user_id`, [filing.id]).then(value => value.rows);
      assert.deepEqual(await preferences(), []);
      await api(founder, 'read', readInput(founder, filing), 403, { 'x-jambo-finance-locale': 'sw' });
      assert.deepEqual(await preferences(), []);
      await api(client, 'read', readInput(client, filing));
      const first = await preferences();
      assert.equal(first.length, 1); assert.equal(first[0].user_id, client.userId);
      assert.equal(first[0].membership_revision, 1); assert.equal(first[0].locale, 'en');
      await api(client, 'read', readInput(client, filing));
      assert.deepEqual(await preferences(), first, 'The conditional upsert must leave unchanged row versions/timestamps intact');
      await api(client, 'read', readInput(client, filing), 200, { 'x-jambo-finance-locale': 'sw' });
      const swahili = await preferences();
      assert.equal(swahili[0].locale, 'sw'); assert.notEqual(swahili[0].version, first[0].version);
      await api(client, 'read', readInput(client, filing), 200, { 'x-jambo-finance-locale': 'fr' });
      assert.equal((await preferences())[0].locale, 'en');
    });
    await t.test('mounted public ingress admits only the configured origin and closes unsupported methods', async () => {
      const filing = await newCase();
      assert.equal(await api(client, 'read', readInput(client, filing), 404, { 'x-forwarded-host': 'other.example.test' }), null);
      for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']) {
        const response = runtime.clientConversationRoute[method](new Request(origin + '/api/tax-filing-cases/conversation', { method }));
        assert.equal(response.status, 404); assert.equal(response.headers.get('cache-control'), 'private, no-store');
      }
    });
  });
});
