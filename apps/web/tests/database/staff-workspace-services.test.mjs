import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { URL } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStaffWorkspaceFixture, createStaffWorkspaceRuntime, staffWorkspaceSql } from './staff-workspace-fixture.mjs';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
const { Pool } = createRequire(new URL('../../package.json', import.meta.url))('pg');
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
