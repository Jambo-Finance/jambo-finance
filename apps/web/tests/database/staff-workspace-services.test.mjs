import { buildNeonRuntimeGrantStatements, getNeonRuntimeProfile } from '../../scripts/neon-runtime-profile.mjs';
import { founderAuditRequestId } from '../../scripts/provision-founders.mjs';
import { inspectWorkspaceProvisioningTarget, provisionWorkspaceAdmins } from '../../scripts/provision-workspace-admins.mjs';
import { createStaffWorkspaceFixture, createStaffWorkspaceRuntime, staffWorkspaceSql } from './staff-workspace-fixture.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test, { describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';

const { Client, Pool } = createRequire(new URL('../../package.json', import.meta.url))('pg');

describe('Services', () => {
  const { Headers, Request } = globalThis;

  test('workspace schema adds only its four tables', async () => {
    const statements = await staffWorkspaceSql(true);
    assert.equal(statements.filter(sql => /^CREATE TABLE/.test(sql)).length, 4);
    for (const statement of statements) assert.doesNotMatch(statement, /^\s*(?:DROP|TRUNCATE|DELETE|INSERT|UPDATE)\s/i);
  });

  test('workspace membership uses current native session proof and attributable transactions', { timeout: 180000 }, async t => {
    const fixture = await createStaffWorkspaceFixture(), db = fixture.pool;
    let runtime;
    t.after(async () => { runtime?.close(); await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); });
    runtime = await createStaffWorkspaceRuntime(db);
    const api = runtime.createStaffWorkspaceServices();
    t.diagnostic('Owned socket-only fixture; native signed cookies, synthetic policy/factor facts; no app target, mail or network');
    async function person({ role, ready = true, verified = true, support = false, founder = false } = {}) {
      const value = await runtime.seed({ emailVerified: verified });
      if (ready) {
        const authVersion = randomUUID(), recoveryVersion = randomUUID();
        await db.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
        recovery_codes_acknowledged_version=$3 WHERE id=$1`, [value.userId, authVersion, recoveryVersion]);
        await db.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified) VALUES($1,$2,'SYNTHETIC','SYNTHETIC',true)`, [randomUUID(), value.userId]);
        await db.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),factor_authenticator_version=$2 WHERE id=$1`, [value.sessionId, authVersion]);
      }
      if (role) {
        await db.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,$2,'active')`, [value.userId, role]);
        await db.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES($1,'active',$2,$3)`, [value.userId, support || founder, founder]);
      }
      if (founder) await db.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
      VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
      value.email = (await db.query('SELECT email FROM "user" WHERE id=$1', [value.userId])).rows[0].email;
      return value;
    }
    async function denied(work, code) {
      await assert.rejects(work, error => { assert.ok(error.statusCode >= 400); if (code) assert.equal(error.body.code, code, error.stack); return true; });
    }
    const adminA = await person({ role: 'admin', founder: true }), adminB = await person({ role: 'admin', founder: true });
    const staff = await person({ role: 'staff', support: true }), recipient = await person(), wrongRecipient = await person();
    const unready = await person({ ready: false }), unverified = await person({ verified: false });
    const invite = (target, extra = {}) => api.invite(adminA.headers, { email: target.email, requestId: randomUUID(), ...extra });
    const accept = (who, issue, requestId = randomUUID()) => api.acceptInvitation(who.headers, { token: issue.delivery.token, requestId });

    await t.test('admission has safe identity/current role; clients and incomplete/forged native sessions fail', async () => {
      const dto = await api.admission(staff.headers);
      assert.equal(dto.membership.role, 'staff'); assert.equal(dto.sessionPolicy.policy, 'staff');
      assert.deepEqual(Object.keys(dto.viewer).sort(), ['email', 'fullName', 'sessionId', 'userId']);
      assert.equal(dto.viewer.userId, staff.userId); assert.equal(dto.viewer.sessionId, staff.sessionId);
      const encoded = JSON.stringify(dto);
      for (const secret of [staff.token, 'tokenHash', 'factorAuthenticatorVersion']) assert.ok(!encoded.includes(secret));
      await denied(() => api.admission(recipient.headers), 'WORKSPACE_REQUIRED');
      await denied(() => api.admission(new Headers({ cookie: 'forged' })));
      await denied(() => api.listMembers(staff.headers), 'WORKSPACE_ADMIN_REQUIRED');
      await denied(() => api.invite(adminA.headers, { email: recipient.email, requestId: randomUUID(), role: 'admin' }), 'INVALID_REQUEST');
      const unsupportedAdmin = await person({ role: 'admin' });
      await denied(() => api.admission(unsupportedAdmin.headers), 'WORKSPACE_REQUIRED');
      assert.equal(dto.capabilities.caseConversations, true);
      assert.equal(dto.capabilities.manageCaseConversations, false);
    });
    await t.test('invitation stores only hash; exact create replay has no recoverable delivery token', async () => {
      const input = { email: recipient.email, requestId: randomUUID(), canHandleCaseConversations: true };
      const issue = await api.invite(adminA.headers, input);
      assert.equal(issue.invitation.role, 'staff'); assert.equal(issue.delivery.token.length, 43);
      const row = (await db.query('SELECT * FROM staff_workspace_invitation WHERE id=$1', [issue.invitation.id])).rows[0];
      assert.notEqual(row.token_hash, issue.delivery.token); assert.match(row.token_hash, /^[a-f0-9]{64}$/);
      assert.equal(Math.round((row.expires_at - row.updated_at) / 3600000), 48);
      const retry = await api.invite(adminA.headers, input);
      assert.equal(retry.delivery, null); assert.equal(retry.replayed, true);
      assert.equal(retry.invitation.id, issue.invitation.id);
      await denied(() => api.invite(adminA.headers, { ...input, canHandleCaseConversations: false }), 'REQUEST_KEY_REUSED');
      await denied(() => accept(wrongRecipient, issue), 'INVITATION_RECIPIENT_MISMATCH');
      const requestId = randomUUID(), result = await accept(recipient, issue, requestId);
      assert.equal(result.role, 'staff'); assert.equal((await api.admission(recipient.headers)).membership.role, 'staff');
      assert.equal((await api.acceptInvitation(recipient.headers, { token: issue.delivery.token, requestId })).replayed, true);
      await denied(() => accept(recipient, issue), 'INVITATION_INVALID');
      const eligibility = (await db.query('SELECT status,can_handle_support,can_manage_support FROM staff_access WHERE user_id=$1', [recipient.userId])).rows[0];
      assert.deepEqual(eligibility, { status: 'active', can_handle_support: true, can_manage_support: false });
      const list = await api.listInvitations(adminA.headers);
      assert.ok(!JSON.stringify(list).includes(issue.delivery.token)); assert.ok(!JSON.stringify(list).includes('tokenHash'));
      assert.equal((await db.query('SELECT count(*)::int AS n FROM staff_workspace_event WHERE actor_user_id=$1', [recipient.userId])).rows[0].n, 1);
    });
    await t.test('verification and current setup are mandatory; defaults grant no conversation handling', async () => {
      const a = await invite(unready), b = await invite(unverified);
      await denied(() => accept(unready, a), 'ACCOUNT_SETUP_REQUIRED');
      await denied(() => accept(unverified, b), 'ACCOUNT_SETUP_REQUIRED');
      const candidate = await person(), issue = await invite(candidate);
      await accept(candidate, issue);
      assert.deepEqual((await db.query('SELECT can_handle_support,can_manage_support FROM staff_access WHERE user_id=$1', [candidate.userId])).rows[0], { can_handle_support: false, can_manage_support: false });
    });
    await t.test('resend invalidates the earlier token; cancel and expiry deny acceptance', async () => {
      const candidate = await person(), issue = await invite(candidate);
      const resent = await api.resendInvitation(adminA.headers, { invitationId: issue.invitation.id, expectedRevision: 1, requestId: randomUUID() });
      await denied(() => accept(candidate, issue), 'INVITATION_INVALID');
      const cancelled = await api.cancelInvitation(adminA.headers, { invitationId: issue.invitation.id, expectedRevision: 2, requestId: randomUUID() });
      assert.equal(cancelled.state, 'cancelled'); await denied(() => accept(candidate, resent), 'INVITATION_INVALID');
      const next = await invite(candidate);
      await db.query("UPDATE staff_workspace_invitation SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [next.invitation.id]);
      await denied(() => accept(candidate, next), 'INVITATION_EXPIRED');
    });
    await t.test('revocation atomically suspends case eligibility, preserves flags and denies stale access', async () => {
      const input = { targetUserId: staff.userId, expectedRevision: 1, reason: 'Synthetic access removal', requestId: randomUUID() };
      const result = await api.revokeStaff(adminA.headers, input); assert.equal(result.revision, 2);
      assert.deepEqual((await db.query('SELECT status,revision,can_handle_support,can_manage_support FROM staff_access WHERE user_id=$1', [staff.userId])).rows[0], { status: 'suspended', revision: 2, can_handle_support: true, can_manage_support: false });
      await denied(() => api.admission(staff.headers), 'WORKSPACE_REQUIRED');
      await denied(() => runtime.assertCurrentSupportStaff(staff.headers));
      assert.equal((await api.revokeStaff(adminA.headers, input)).revision, 2);
      await denied(() => api.revokeStaff(adminA.headers, { ...input, reason: 'Changed' }), 'REQUEST_KEY_REUSED');
      assert.ok(await runtime.resolveCurrentSession(staff.headers), 'Own client Auth session is not silently deleted');
      assert.equal((await db.query("SELECT reason FROM staff_workspace_event WHERE actor_user_id=$1 AND request_id=$2", [adminA.userId, input.requestId])).rows[0].reason, input.reason);
    });
    await t.test('HTTP origin/body guards and after-commit delivery never expose tokens', async () => {
      const candidate = await person(), calls = [];
      const handle = runtime.createStaffWorkspaceRequestHandler({ origin: runtime.caseRequestOrigin,
        deliverInvitation: async (delivery, locale) => { calls.push({ delivery, locale }); throw new Error('private-provider-error'); } });
      const input = { email: candidate.email, requestId: randomUUID() };
      function request(operation, body = input, extra = {}) {
        const headers = new Headers(adminA.headers);
        headers.set('host', new URL(runtime.caseRequestOrigin).host);
        headers.set('sec-fetch-site', 'same-origin'); headers.set('content-type', 'application/json');
        headers.set('x-jambo-finance-locale', 'sw');
        return new Request(runtime.caseRequestOrigin + '/api/staff-workspace', {
          method: 'POST', headers, body: JSON.stringify({ operation, input: body }), ...extra,
        });
      }
      const first = await handle(request('invite')), firstText = await first.text(), dto = JSON.parse(firstText).data;
      assert.equal(first.status, 200); assert.equal(dto.deliveryState, 'failed'); assert.equal(calls.length, 1);
      assert.equal(calls[0].locale, 'sw');
      for (const secret of [calls[0].delivery.token, 'tokenHash', 'private-provider-error']) assert.ok(!firstText.includes(secret));
      assert.equal((await db.query('SELECT state FROM staff_workspace_invitation WHERE id=$1', [dto.invitation.id])).rows[0].state, 'pending');
      const replay = await handle(request('invite'));
      assert.equal((await replay.json()).data.deliveryState, 'replayed'); assert.equal(calls.length, 1);
      assert.equal((await handle(request('unknown'))).status, 400);
      assert.equal((await handle(request('admission', { role: 'admin' }))).status, 400);
      const foreign = request('admission', {}); foreign.headers.set('origin', 'https://wrong.example.invalid');
      assert.equal((await handle(foreign)).status, 403);
      const tooLarge = request('admission', {}); tooLarge.headers.set('content-length', '8193');
      assert.equal((await handle(tooLarge)).status, 413);
      assert.equal(first.headers.get('cache-control'), 'private, no-store');
    });
    await t.test('overview counts the actual workspace scope and member DTOs expose effective capabilities only', async () => {
      const totals = await api.overview(adminA.headers);
      const direct = (await db.query(`SELECT
      (SELECT count(*)::int FROM staff_workspace_membership WHERE state='active') AS active,
      (SELECT count(*)::int FROM staff_workspace_invitation WHERE state='pending' AND expires_at>clock_timestamp()) AS pending`)).rows[0];
      assert.deepEqual(totals, { activeMembers: direct.active, pendingInvitations: direct.pending });
      const list = await api.listMembers(adminA.headers, { limit: 50 });
      assert.equal(list.members.find(row => row.userId === staff.userId).canHandleCaseConversations, false);
      assert.equal(list.members.find(row => row.userId === recipient.userId).canHandleCaseConversations, true);
      await denied(() => api.overview(recipient.headers), 'WORKSPACE_ADMIN_REQUIRED');
    });
    await t.test('restricted runtime can accept ordinary membership but cannot appoint Admin or rewrite event history', async () => {
      const role = 'fixture_workspace_runtime';
      await db.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
      await db.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
      for (const statement of buildNeonRuntimeGrantStatements(role)) await db.query(statement);
      await db.query(`GRANT SELECT ON staff_workspace_membership,staff_workspace_invitation,staff_workspace_admin_removal,staff_workspace_event TO ${role}`);
      await db.query(`GRANT INSERT(user_id,state,revision),UPDATE(state,revision,updated_at) ON staff_workspace_membership TO ${role}`);
      await db.query(`GRANT INSERT,UPDATE ON staff_workspace_invitation,staff_workspace_admin_removal TO ${role}`);
      await db.query(`GRANT INSERT(actor_user_id,actor_session_id,target_user_id,request_id,action,payload_hash,resource_id,revision,reason) ON staff_workspace_event TO ${role}`);
      await db.query(`GRANT INSERT(user_id,status,can_handle_support,revision),UPDATE(status,can_handle_support,revision) ON staff_access TO ${role}`);
      const pool = new Pool({ ...db.options, user: role, max: 3 });
      let bounded;
      try {
        bounded = await createStaffWorkspaceRuntime(pool, { fixtureOwnerPool: db });
        const services = bounded.createStaffWorkspaceServices(), candidate = await person();
        const issue = await services.invite(adminA.headers, { email: candidate.email, canHandleCaseConversations: true, requestId: randomUUID() });
        assert.equal((await services.acceptInvitation(candidate.headers, { token: issue.delivery.token, requestId: randomUUID() })).role, 'staff');
        assert.equal((await services.admission(candidate.headers)).capabilities.caseConversations, true);
        for (const statement of [
          "UPDATE staff_workspace_membership SET role='admin' WHERE false",
          "INSERT INTO staff_workspace_membership(user_id,role,state) VALUES('forged','admin','active')",
          "UPDATE staff_access SET can_manage_support=true WHERE false",
          "UPDATE staff_workspace_event SET action='staff.revoked' WHERE false",
          "INSERT INTO staff_workspace_event(actor_kind,operator_role,target_user_id,action,request_id,payload_hash,resource_id,revision) VALUES('operator','forged','forged','workspace.bootstrapped',gen_random_uuid(),repeat('a',64),'forged',1)",
          'DELETE FROM staff_workspace_event WHERE false',
          'CREATE TABLE forbidden_workspace_table(id integer)',
        ]) await assert.rejects(() => pool.query(statement), error => error.code === '42501');
      } finally { bounded?.close(); await pool.end(); }
    });
    await t.test('staff/native revoked sessions and locked/expired policies cannot mutate', async () => {
      const locked = await person({ role: 'admin', founder: true });
      const status = await runtime.readSessionPolicyStatus(locked.headers);
      await runtime.lockCurrentSignIn(locked.headers, { signInId: status.signInId });
      await runtime.assertCurrentWorkspaceStaff(locked.headers);
      assert.equal((await runtime.readSessionPolicyStatus(locked.headers)).state, 'locked');
      await denied(() => api.invite(locked.headers, { email: 'no@example.invalid', requestId: randomUUID() }), 'SESSION_LOCKED');
      const revoked = await person({ role: 'admin' });
      await runtime.native('revoke-session', revoked);
      await denied(() => api.admission(revoked.headers));
    });
    await t.test('audit failure rolls back invitation creation', async () => {
      const candidate = await person();
      await db.query(`CREATE FUNCTION workspace_fail_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic'; END $$`);
      await db.query(`CREATE TRIGGER workspace_fail_event BEFORE INSERT ON staff_workspace_event FOR EACH ROW EXECUTE FUNCTION workspace_fail_event()`);
      try {
        await denied(() => invite(candidate), 'WORKSPACE_UNAVAILABLE');
        assert.equal((await db.query('SELECT count(*)::int AS n FROM staff_workspace_invitation WHERE email=$1', [candidate.email])).rows[0].n, 0);
      } finally { await db.query('DROP TRIGGER workspace_fail_event ON staff_workspace_event'); await db.query('DROP FUNCTION workspace_fail_event()'); }
    });
    async function ageAdmin(person) {
      await db.query(`WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS now)
      UPDATE sign_in_policy SET signed_in_at=clock.now-interval '1 hour',
      absolute_expires_at=clock.now+interval '7 hours',last_activity_at=clock.now-interval '10 minutes'
      FROM clock WHERE user_id=$1`, [person.userId]);
    }
    await t.test('authorized self-removal after five minutes commits once and immediately loses Admin timing and access', async () => {
      const target = await person({ role: 'admin', founder: true });
      await ageAdmin(target);
      const before = await runtime.readSessionPolicyStatus(target.headers);
      assert.equal(before.policy, 'admin'); assert.equal(before.state, 'active');
      const removal = await api.requestAdminRemoval(adminA.headers, { targetUserId: target.userId,
        expectedRevision: 1, reason: 'Synthetic controlled removal', requestId: randomUUID() });
      const input = { removalRequestId: removal.id, expectedRevision: 1, consent: true, requestId: randomUUID() };
      await denied(() => api.respondToAdminRemoval(target.headers, { ...input, allowSelfRemovalCompletion: true }), 'INVALID_REQUEST');
      const result = await api.respondToAdminRemoval(target.headers, input);
      assert.equal(result.state, 'accepted');
      const after = await runtime.readSessionPolicyStatus(target.headers);
      assert.equal(after.policy, 'staff'); assert.equal(after.reason, 'SESSION_IDLE_EXPIRED');
      await denied(() => api.admission(target.headers), 'SESSION_IDLE_EXPIRED');
      await denied(() => api.respondToAdminRemoval(target.headers, input), 'SESSION_IDLE_EXPIRED');
      assert.equal((await db.query(`SELECT count(*)::int AS count FROM staff_workspace_event
      WHERE actor_user_id=$1 AND request_id=$2`, [target.userId, input.requestId])).rows[0].count, 1);
      assert.deepEqual((await db.query('SELECT state,revision FROM staff_workspace_membership WHERE user_id=$1', [target.userId])).rows[0],
        { state: 'revoked', revision: 2 });
    });
    for (const [condition, code, statement] of [
      ['native session removal', 'UNAUTHORIZED', 'DELETE FROM session WHERE id=NEW.actor_session_id'],
      ['thirty-minute idle expiry', 'SESSION_IDLE_EXPIRED', `UPDATE sign_in_policy SET last_activity_at=clock_timestamp()-interval '31 minutes' WHERE user_id=NEW.actor_user_id`],
      ['eight-hour absolute expiry', 'SESSION_ABSOLUTE_EXPIRED', `WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS now)
      UPDATE sign_in_policy SET signed_in_at=clock.now-interval '8 hours 1 second',absolute_expires_at=clock.now-interval '1 second',
      last_activity_at=clock.now-interval '2 seconds' FROM clock WHERE user_id=NEW.actor_user_id`],
      ['manual session lock', 'SESSION_LOCKED', 'UPDATE sign_in_policy SET locked_at=clock_timestamp() WHERE user_id=NEW.actor_user_id'],
    ]) await t.test(`self-removal final check rolls all intent back after injected ${condition}`, async () => {
      const target = await person({ role: 'admin', founder: true });
      await ageAdmin(target);
      const removal = await api.requestAdminRemoval(adminA.headers, { targetUserId: target.userId,
        expectedRevision: 1, reason: 'Synthetic completion boundary', requestId: randomUUID() });
      const input = { removalRequestId: removal.id, expectedRevision: 1, consent: true, requestId: randomUUID() };
      // Real database trigger, fixture only: alter proof immediately before the
      // service's final completion recheck. It is not an external revocation race.
      await db.query(`CREATE FUNCTION workspace_fail_removal_completion() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action='admin.removal_accepted' THEN ${statement}; END IF; RETURN NEW; END $$`);
      await db.query(`CREATE TRIGGER workspace_fail_removal_completion BEFORE INSERT ON staff_workspace_event
      FOR EACH ROW EXECUTE FUNCTION workspace_fail_removal_completion()`);
      try { await denied(() => api.respondToAdminRemoval(target.headers, input), code); }
      finally {
        await db.query('DROP TRIGGER workspace_fail_removal_completion ON staff_workspace_event');
        await db.query('DROP FUNCTION workspace_fail_removal_completion()');
      }
      assert.deepEqual((await db.query('SELECT state,revision FROM staff_workspace_membership WHERE user_id=$1', [target.userId])).rows[0],
        { state: 'active', revision: 1 });
      assert.equal((await db.query('SELECT status FROM staff_access WHERE user_id=$1', [target.userId])).rows[0].status, 'active');
      assert.equal((await db.query('SELECT state FROM staff_workspace_admin_removal WHERE id=$1', [removal.id])).rows[0].state, 'pending');
      assert.equal((await db.query('SELECT count(*)::int AS count FROM staff_workspace_event WHERE request_id=$1', [input.requestId])).rows[0].count, 0);
      assert.equal((await db.query('SELECT count(*)::int AS count FROM audit_event WHERE request_id=$1', [input.requestId])).rows[0].count, 0);
      assert.equal((await runtime.readSessionPolicyStatus(target.headers)).policy, 'admin');
    });
    await t.test('only target consents; mutually requested removals cannot remove both Admins', async () => {
      // Keep exactly these two active Admins; earlier denial fixtures are not launch Admins.
      await db.query("UPDATE staff_workspace_membership SET state='revoked' WHERE role='admin' AND user_id<>ALL($1::text[])", [[adminA.userId, adminB.userId]]);
      await denied(() => api.requestAdminRemoval(adminA.headers, { targetUserId: adminA.userId, expectedRevision: 1, reason: 'Self', requestId: randomUUID() }), 'ADMIN_SELF_REMOVAL');
      const a = await api.requestAdminRemoval(adminA.headers, { targetUserId: adminB.userId, expectedRevision: 1, reason: 'A requests B', requestId: randomUUID() });
      const b = await api.requestAdminRemoval(adminB.headers, { targetUserId: adminA.userId, expectedRevision: 1, reason: 'B requests A', requestId: randomUUID() });
      assert.equal(a.requestedBy.userId, adminA.userId); assert.equal(a.requestedBy.email, adminA.email);
      assert.equal(a.target.userId, adminB.userId); assert.equal(a.target.email, adminB.email);
      const removalPage = await api.listAdminRemovalRequests(adminA.headers, { limit: 1 });
      assert.equal(removalPage.requests.length, 1); assert.ok(removalPage.nextAfter);
      assert.equal(typeof removalPage.requests[0].requestedBy.fullName, 'string');
      await denied(() => api.respondToAdminRemoval(adminA.headers, { removalRequestId: a.id, expectedRevision: 1, consent: true, requestId: randomUUID() }), 'WORKSPACE_ADMIN_REQUIRED');
      const results = await Promise.allSettled([
        api.respondToAdminRemoval(adminB.headers, { removalRequestId: a.id, expectedRevision: 1, consent: true, requestId: randomUUID() }),
        api.respondToAdminRemoval(adminA.headers, { removalRequestId: b.id, expectedRevision: 1, consent: true, requestId: randomUUID() }),
      ]);
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM staff_workspace_membership WHERE role='admin' AND state='active'")).rows[0].n, 1);
      const removed = (await db.query("SELECT user_id FROM staff_workspace_membership WHERE role='admin' AND state='revoked' AND user_id=ANY($1::text[])", [[adminA.userId, adminB.userId]])).rows[0].user_id;
      assert.equal((await db.query('SELECT status FROM staff_access WHERE user_id=$1', [removed])).rows[0].status, 'suspended');
    });
    await t.test('user-lock wait rechecks the session using actual wall time', async () => {
      const remaining = (await db.query("SELECT user_id FROM staff_workspace_membership WHERE role='admin' AND state='active'")).rows[0].user_id;
      const actor = remaining === adminA.userId ? adminA : adminB;
      const gate = await db.connect();
      let operation;
      try {
        await gate.query('BEGIN'); await gate.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [actor.userId]);
        operation = runtime.observe(() => api.listMembers(actor.headers));
        const deadline = Date.now() + 4000; let observed = false;
        while (Date.now() < deadline && !observed) {
          for (const pid of operation.pids) if ((await db.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [gate.processID, pid])).rows[0].blocked) observed = true;
          if (!observed) await delay(10);
        }
        assert.equal(observed, true);
        await gate.query('UPDATE session SET expires_at=clock_timestamp()-interval \'1 second\' WHERE id=$1', [actor.sessionId]);
        await gate.query('COMMIT');
      } finally {
        try { await gate.query('ROLLBACK'); } finally { gate.release(); }
      }
      const result = await operation.done; assert.equal(result.ok, false); assert.equal(result.error.statusCode, 401);
    });
  });
});

describe('Provisioning', () => {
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
});

describe('Runtime profile definitions', () => {
  const role = 'fixture_workspace_runtime';
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

  test('workspace grants are explicit and preserve both existing profile modes byte for byte', () => {
    // Preserve the released default and optional cancellation contracts, including
    // SQL order. A workspace upgrade must opt in after its schema is available.
    for (const [options, profileHash, grantsHash] of [
      [{}, '19121e3d91b3f3654639502556847ba6484a940c4606b648ba390ce1277b683b',
        'e1b138d542cc0122e6d377a6a77dbd6fa642a4747a5aecccf676bed310441fa7'],
      [{ pendingSetupCancellation: true }, '53a7e21a20565cb271a595e2be858cad4b0d609fc740d93526998377ecbf83e9',
        '324640591d5610734f687ebccf19039b4a9439675dc31f1ddfa0a021a53502cc'],
    ]) {
      assert.equal(digest(getNeonRuntimeProfile(options)), profileHash);
      assert.equal(digest(buildNeonRuntimeGrantStatements(role, options)), grantsHash);
      assert.deepEqual(getNeonRuntimeProfile({ ...options, staffWorkspace: false }), getNeonRuntimeProfile(options));
    }
    for (const options of [{ staffWorkspace: 'true' }, { staffWorkspace: 1 }, { unknown: true }]) {
      assert.throws(() => getNeonRuntimeProfile(options), /INVALID_RUNTIME_PROFILE_OPTIONS/);
    }
    const baseline = getNeonRuntimeProfile(), enabled = getNeonRuntimeProfile({ staffWorkspace: true });
    assert.equal(enabled.version, 2);
    assert.equal(enabled.tables.length, 19);
    for (const row of baseline.tables.filter(row => row.table !== 'staff_access')) {
      assert.deepEqual(enabled.tables.find(value => value.table === row.table), row);
    }
    assert.throws(() => enabled.tables.find(row => row.table === 'staff_workspace_event').insert.push('operator_role'), TypeError);
    const optional = getNeonRuntimeProfile({ staffWorkspace: true, pendingSetupCancellation: true });
    assert.deepEqual(optional.tables.filter(row => row.table !== 'two_factor'), enabled.tables.filter(row => row.table !== 'two_factor'));
    assert.equal(optional.tables.find(row => row.table === 'two_factor').delete, true);
  });
});

describe('Runtime profile', () => {
  const role = 'fixture_workspace_runtime';
  test('workspace runtime grants permit current services and deny authority/provenance changes', { timeout: 180_000 }, async t => {
    const fixture = await createStaffWorkspaceFixture(), owner = fixture.pool;
    let seedRuntime, runtime, pool;
    t.after(async () => {
      runtime?.close(); seedRuntime?.close();
      try { await pool?.end(); }
      finally { await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); }
    });
    seedRuntime = await createStaffWorkspaceRuntime(owner);
    async function person(admin = false) {
      const value = await seedRuntime.seed({ emailVerified: true });
      const authenticator = randomUUID(), recovery = randomUUID();
      await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
      recovery_codes_acknowledged_version=$3 WHERE id=$1`, [value.userId, authenticator, recovery]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'SYNTHETIC','SYNTHETIC',true)`, [randomUUID(), value.userId]);
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$2 WHERE id=$1`, [value.sessionId, authenticator]);
      if (admin) {
        await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,'admin','active')`, [value.userId]);
        await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
        VALUES($1,'active',true,true)`, [value.userId]);
        await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
        VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
      }
      value.email = (await owner.query('SELECT email FROM "user" WHERE id=$1', [value.userId])).rows[0].email;
      return value;
    }
    const adminA = await person(true), adminB = await person(true), recipient = await person(), unused = await person();
    await owner.query('REVOKE ALL ON DATABASE postgres FROM PUBLIC');
    await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    await owner.query(`GRANT CONNECT ON DATABASE postgres TO ${role}`);
    for (const statement of buildNeonRuntimeGrantStatements(role, { staffWorkspace: true })) await owner.query(statement);
    pool = new Pool({ ...owner.options, user: role, max: 3 });
    runtime = await createStaffWorkspaceRuntime(pool, { fixtureOwnerPool: owner });
    const services = runtime.createStaffWorkspaceServices();
    t.diagnostic('Fresh restricted login; saved workspace draft over isolated socket-only schema; synthetic native cookies/factor facts; no existing target or mail.');

    await t.test('effective privileges match every current column without blanket workspace INSERT/UPDATE', async () => {
      for (const table of getNeonRuntimeProfile({ staffWorkspace: true }).tables) {
        const relation = `public."${table.table}"`;
        const { rows } = await pool.query(`SELECT a.attname AS name,
        has_column_privilege(current_user,c.oid,a.attnum,'INSERT') AS insert,
        has_column_privilege(current_user,c.oid,a.attnum,'UPDATE') AS update
        FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
        WHERE c.oid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped`, [relation]);
        assert.ok(rows.length);
        for (const row of rows) assert.deepEqual(row, { name: row.name,
          insert: table.insert === true || Array.isArray(table.insert) && table.insert.includes(row.name),
          update: table.update.includes(row.name) }, `${table.table}.${row.name}`);
        if (Array.isArray(table.insert)) {
          const { rows: [rights] } = await pool.query(`SELECT
          has_table_privilege(current_user,$1,'INSERT') AS insert,
          has_table_privilege(current_user,$1,'UPDATE') AS update,
          has_table_privilege(current_user,$1,'DELETE') AS delete,
          has_table_privilege(current_user,$1,'TRUNCATE') AS truncate`, [relation]);
          assert.deepEqual(rights, { insert: false, update: false, delete: false, truncate: false });
        }
      }
    });

    await t.test('actual invitation/resend/cancel/accept/revoke services use only rendered rights', async () => {
      const first = await services.invite(adminA.headers, { email: unused.email, requestId: randomUUID() });
      const resent = await services.resendInvitation(adminA.headers, {
        invitationId: first.invitation.id, expectedRevision: 1, requestId: randomUUID() });
      assert.equal(resent.invitation.revision, 2);
      assert.equal((await services.cancelInvitation(adminA.headers, {
        invitationId: first.invitation.id, expectedRevision: 2, requestId: randomUUID() })).state, 'cancelled');
      const issue = await services.invite(adminA.headers, {
        email: recipient.email, canHandleCaseConversations: true, requestId: randomUUID() });
      assert.equal((await services.acceptInvitation(recipient.headers, {
        token: issue.delivery.token, requestId: randomUUID() })).role, 'staff');
      assert.equal((await services.admission(recipient.headers)).capabilities.caseConversations, true);
      assert.deepEqual((await owner.query('SELECT role,state FROM staff_workspace_membership WHERE user_id=$1', [recipient.userId])).rows[0],
        { role: 'staff', state: 'active' });
      await services.revokeStaff(adminA.headers, {
        targetUserId: recipient.userId, expectedRevision: 1, requestId: randomUUID(), reason: 'Synthetic revocation' });
      const again = await services.invite(adminA.headers, { email: recipient.email, requestId: randomUUID() });
      await services.acceptInvitation(recipient.headers, { token: again.delivery.token, requestId: randomUUID() });
      assert.deepEqual((await owner.query('SELECT can_handle_support,can_manage_support FROM staff_access WHERE user_id=$1', [recipient.userId])).rows[0],
        { can_handle_support: false, can_manage_support: false });
    });

    await t.test('actual Admin request/response lifecycle preserves management flags on suspension', async () => {
      const request = () => services.requestAdminRemoval(adminA.headers, {
        targetUserId: adminB.userId, expectedRevision: 1, requestId: randomUUID(), reason: 'Synthetic removal request' });
      const rejected = await request();
      assert.equal((await services.respondToAdminRemoval(adminB.headers, {
        removalRequestId: rejected.id, expectedRevision: 1, consent: false, requestId: randomUUID() })).state, 'rejected');
      const accepted = await request();
      assert.equal((await services.respondToAdminRemoval(adminB.headers, {
        removalRequestId: accepted.id, expectedRevision: 1, consent: true, requestId: randomUUID() })).state, 'accepted');
      assert.deepEqual((await owner.query('SELECT status,can_manage_support FROM staff_access WHERE user_id=$1', [adminB.userId])).rows[0],
        { status: 'suspended', can_manage_support: true });
    });

    await t.test('role, operator provenance, immutable invitation fields and Auth identity remain denied', async () => {
      for (const statement of [
        "UPDATE staff_workspace_membership SET role='admin' WHERE false",
        "INSERT INTO staff_workspace_membership(user_id,role,state) VALUES('forged','admin','active')",
        'UPDATE staff_workspace_event SET action=action WHERE false',
        "INSERT INTO staff_workspace_event(actor_kind,operator_role,target_user_id,action,request_id,payload_hash,resource_id,revision) VALUES('operator','forged','forged','workspace.bootstrapped',gen_random_uuid(),repeat('a',64),'forged',1)",
        'UPDATE staff_workspace_invitation SET email=email WHERE false',
        'UPDATE staff_workspace_invitation SET invited_by_user_id=invited_by_user_id WHERE false',
        'UPDATE staff_workspace_invitation SET can_handle_case_conversations=can_handle_case_conversations WHERE false',
        'UPDATE staff_workspace_admin_removal SET target_user_id=target_user_id WHERE false',
        'UPDATE staff_access SET can_manage_support=true WHERE false',
        "INSERT INTO staff_access(user_id,can_manage_support) VALUES('forged',true)",
        'UPDATE "user" SET email=email WHERE false', 'UPDATE account SET password=password WHERE false',
        'DELETE FROM staff_workspace_event WHERE false', 'CREATE TABLE forbidden_workspace_profile(id integer)',
      ]) await assert.rejects(pool.query(statement), error => error.code === '42501', statement);
    });

    await t.test('missing event write permission aborts the actual invitation transaction', async () => {
      await owner.query(`REVOKE INSERT(actor_session_id) ON staff_workspace_event FROM ${role}`);
      try {
        await assert.rejects(services.invite(adminA.headers, { email: unused.email, requestId: randomUUID() }),
          error => error.body?.code === 'WORKSPACE_UNAVAILABLE');
        assert.equal((await owner.query("SELECT count(*)::int AS n FROM staff_workspace_invitation WHERE email=$1 AND state='pending'", [unused.email])).rows[0].n, 0);
      } finally { await owner.query(`GRANT INSERT(actor_session_id) ON staff_workspace_event TO ${role}`); }
    });
  });
});
