import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const { Request } = globalThis;
import { setTimeout as delay } from 'node:timers/promises';
import { createStaffPasswordResetFixture, loadStaffPasswordResetRuntime, replacementPassword, resetOrigin } from './staff-password-reset-fixture.mjs';
import { buildPasswordResetGrantStatements } from '../../scripts/password-reset-permissions.mjs';

const require = createRequire(new URL('../../package.json', import.meta.url));
const ts = require('typescript');
const nativeApi = await import(require.resolve('better-auth/api'));
const origin = 'https://staff-reset.example.test';
const input = { viewer: { userId: 'synthetic-admin', sessionId: 'synthetic-admin-session' },
  targetUserId: 'synthetic-staff', expectedRevision: 1, expectedEmail: 'staff@example.invalid',
  requestId: 'aa111111-1111-4111-8111-111111111111' };
const receipt = { viewer: input.viewer, requestId: input.requestId,
  targetUserId: input.targetUserId, deliveryState: 'submitted' };

test('reset permission renderer grants only native password columns and rejects unsafe roles', () => {
  const statements = buildPasswordResetGrantStatements('fixture_staff_password_reset');
  assert.deepEqual(statements, [
    'GRANT UPDATE ("password", "updated_at") ON TABLE "public"."account" TO "fixture_staff_password_reset"',
  ]);
  assert.equal(Object.isFrozen(statements), true);
  assert.equal(buildPasswordResetGrantStatements('a'.repeat(63)).length, 1);
  for (const role of [undefined, null, {}, 0, '', '1role', 'Role', 'role-name', 'role\n',
    'role"; GRANT ALL ON account TO PUBLIC; --', 'a'.repeat(64)]) {
    assert.throws(() => buildPasswordResetGrantStatements(role), /INVALID_PASSWORD_RESET_ROLE_IDENTIFIER/);
  }
});

test('reset runtime loads all server exports without configuring Auth, database or mail', async () => {
  const key = '__staffPasswordResetLoad_' + randomUUID().replaceAll('-', '_');
  const accesses = [];
  globalThis[key] = new Proxy({}, {
    get(_target, property) { accesses.push(property); assert.fail('Import accessed fixture state: ' + String(property)); },
    set(_target, property) { accesses.push(property); assert.fail('Import configured fixture state: ' + String(property)); },
  });
  try {
    const runtime = await loadStaffPasswordResetRuntime(key);
    for (const name of ['getAuthentication', 'resolveCurrentSession', 'requestStaffPasswordReset']) {
      assert.equal(typeof runtime[name], 'function', name);
    }
    assert.deepEqual(accesses, []);
  } finally { delete globalThis[key]; }
});

async function handlerFixture(run = async () => receipt) {
  const source = ts.transpileModule(await readFile(new URL('../../src/server/staff-workspace/http-handler.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const calls = [], entry = { exports: {} };
  new Function('require', 'module', 'exports', source)(name => {
    if (name === 'server-only') return {};
    if (name === 'better-auth/api') return nativeApi;
    if (name === './services') return { createStaffWorkspaceServices() { assert.fail('Explicit fixture services must be retained.'); } };
    assert.fail('Unexpected reset HTTP dependency: ' + name);
  }, entry, entry.exports);
  const handle = entry.exports.createStaffWorkspaceRequestHandler({ origin,
    services: { admission: async () => ({ admitted: true }) },
    requestStaffPasswordReset: async (headers, body, options) => {
      calls.push({ headers, body, options }); return run(headers, body, options);
    },
  });
  function request({ body = { operation: 'requestStaffPasswordReset', input }, url = origin + '/api/staff-workspace',
    method = 'POST', headers = {}, text } = {}) {
    return new Request(url, { method, headers: { host: new URL(origin).host, origin,
      'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
      cookie: 'synthetic-admin-cookie=not-a-real-cookie', 'x-jambo-finance-locale': 'sw', ...headers },
    ...(method === 'GET' ? {} : { body: text ?? JSON.stringify(body) }) });
  }
  return { handle, request, calls };
}

test('reset HTTP action preserves the viewer/target binding and server-selected locale/origin', async () => {
  const f = await handlerFixture(), response = await f.handle(f.request());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { data: receipt });
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].body, input);
  assert.deepEqual(f.calls[0].options, { origin, locale: 'sw' });
  assert.equal(f.calls[0].headers.get('cookie'), 'synthetic-admin-cookie=not-a-real-cookie');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
});

test('reset HTTP guards reject foreign/ambiguous requests before calling the reset action', async () => {
  for (const [options, status] of [
    [{ headers: { origin: 'https://foreign.example.invalid' } }, 403],
    [{ headers: { host: 'foreign.example.invalid' } }, 403],
    [{ headers: { 'sec-fetch-site': 'cross-site' } }, 403],
    [{ url: origin + '/api/staff-workspace?role=admin' }, 400],
    [{ url: origin + '/api/staff-workspace#private' }, 400],
    [{ method: 'GET' }, 405],
    [{ headers: { 'content-type': 'text/plain' } }, 415],
    [{ headers: { 'content-encoding': 'gzip' } }, 415],
    [{ headers: { 'content-length': '8193' } }, 413],
    [{ text: '{invalid' }, 400],
    [{ text: 'x'.repeat(8193) }, 400],
    [{ body: { operation: 'requestStaffPasswordReset', input, role: 'admin' } }, 400],
    [{ body: { operation: 'requestStaffPasswordReset', input: [] } }, 400],
    [{ body: { operation: 'requestStaffPasswordReset' } }, 400],
    [{ body: { operation: 'unknown', input } }, 400],
  ]) {
    const f = await handlerFixture();
    assert.equal((await f.handle(f.request(options))).status, status);
    assert.equal(f.calls.length, 0);
  }
});

test('reset HTTP failures preserve safe denial/throttling codes without private errors', async () => {
  for (const [kind, code, status] of [
    ['UNAUTHORIZED', 'SESSION_REQUIRED', 401], ['FORBIDDEN', 'WORKSPACE_ADMIN_REQUIRED', 403],
    ['CONFLICT', 'WORKSPACE_CHANGED', 409], ['TOO_MANY_REQUESTS', 'TOO_MANY_REQUESTS', 429],
  ]) {
    const f = await handlerFixture(async () => { throw new nativeApi.APIError(kind, { code }); });
    const response = await f.handle(f.request());
    assert.equal(response.status, status); assert.deepEqual(await response.json(), { code });
  }
  const f = await handlerFixture(async () => { throw new Error('Synthetic private driver/token detail'); });
  const response = await f.handle(f.request()), text = await response.text();
  assert.equal(response.status, 503); assert.deepEqual(JSON.parse(text), { code: 'WORKSPACE_UNAVAILABLE' });
  assert.doesNotMatch(text, /driver|token|Synthetic/);
});

test('existing admission does not import or call the reset bridge', async () => {
  const f = await handlerFixture(async () => assert.fail('Admission must not dispatch a reset.'));
  const response = await f.handle(f.request({ body: { operation: 'admission', input: {} } }));
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { data: { admitted: true } });
  assert.equal(f.calls.length, 0);
});

test('Admin requests use native reset issuance, atomic audit, current authority and recipient completion', { timeout: 180000 }, async t => {
  const f = await createStaffPasswordResetFixture(), { owner } = f;
  t.after(async () => { await f.close(); });
  const admin = await f.seed({ role: 'admin' }), staff = await f.seed({ role: 'staff', sessions: 2 });
  const action = 'staff.password_reset_requested';
  async function counts() {
    return { tokens: (await owner.query("SELECT count(*)::int AS n FROM verification WHERE identifier LIKE 'reset-password:%'")).rows[0].n,
      events: (await owner.query('SELECT count(*)::int AS n FROM staff_workspace_event WHERE action=$1', [action])).rows[0].n,
      mailAttempts: f.state.attempts.length };
  }
  async function rejected(actor, value, code) {
    await assert.rejects(f.issue(actor, value), error => error.body?.code === code);
  }
  const constraint = async () => (await owner.query(`SELECT pg_get_constraintdef(oid) AS value FROM pg_constraint
    WHERE conrelid='staff_workspace_event'::regclass AND conname='workspace_event_action_ck'`)).rows[0]?.value;

  await t.test('configured native Auth runs as the restricted application role', async () => {
    const rights = (await f.pool.query(`SELECT current_user AS role,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,
      has_schema_privilege(current_user,'public','CREATE') AS create_schema,
      has_column_privilege(current_user,'public.user','email','UPDATE') AS change_email,
      has_column_privilege(current_user,'public.account','password','UPDATE') AS change_password,
      has_column_privilege(current_user,'public.account','updated_at','UPDATE') AS change_account_timestamp,
      has_column_privilege(current_user,'public.staff_workspace_membership','role','UPDATE') AS appoint_admin,
      has_table_privilege(current_user,'public.staff_workspace_event','UPDATE') AS rewrite_audit,
      has_table_privilege(current_user,'public.staff_workspace_membership','UPDATE') AS broad_membership_update
      FROM pg_roles WHERE rolname=current_user`)).rows[0];
    assert.equal(rights.role, 'fixture_staff_password_reset');
    for (const [key, value] of Object.entries(rights)) if (key !== 'role') assert.equal(value, false, key);
  });
  await t.test('unapplied audit action fails before issuing a token or invoking mail', async () => {
    await f.applyPasswordResetPermissions();
    const before = await counts();
    await rejected(admin, f.input(admin, staff), 'WORKSPACE_UNAVAILABLE');
    assert.deepEqual(await counts(), before);
  });
  await t.test('draft constraint replacement rolls back if its second phase fails', async () => {
    const before = await constraint();
    await assert.rejects(f.applyDraft({ failAfterDrop: true }), error => error.code === '42883');
    assert.equal(await constraint(), before);
    assert.doesNotMatch(await constraint(), /staff\.password_reset_requested/);
    await f.applyDraft();
    assert.match(await constraint(), /staff\.password_reset_requested/);
  });
  await t.test('missing native completion permissions prevent a new request before issuance or audit', async () => {
    await f.revokePasswordResetPermissions();
    try {
      const before = await counts();
      await rejected(admin, f.input(admin, staff), 'WORKSPACE_UNAVAILABLE');
      assert.deepEqual(await counts(), before);
    } finally { await f.applyPasswordResetPermissions(); }
  });
  await t.test('viewer/body/target guards reject without native or audit effects', async () => {
    const before = await counts();
    for (const value of [
      { ...f.input(admin, staff), newPassword: 'must-not-be-accepted' },
      { ...f.input(admin, staff), token: 'must-not-be-accepted' },
      { ...f.input(admin, staff), viewer: { userId: admin.userId } },
      { ...f.input(admin, staff), expectedRevision: 0 },
      { ...f.input(admin, staff), requestId: 'invalid' },
    ]) await rejected(admin, value, 'INVALID_REQUEST');
    await rejected(admin, f.input(admin, staff, { viewer: { userId: staff.userId, sessionId: admin.sessionId } }), 'SESSION_CHANGED');
    await rejected(admin, f.input(admin, staff, { viewer: { userId: admin.userId, sessionId: 'different-session' } }), 'SESSION_CHANGED');
    await rejected(admin, f.input(admin, staff, { expectedRevision: 2 }), 'WORKSPACE_CHANGED');
    await rejected(admin, f.input(admin, staff, { expectedEmail: 'different@example.invalid' }), 'WORKSPACE_CHANGED');
    for (const target of [admin, await f.seed({ role: 'admin' }), await f.seed(),
      await f.seed({ role: 'staff', active: false }), await f.seed({ role: 'staff', verified: false })]) {
      await rejected(admin, f.input(admin, target), 'WORKSPACE_CHANGED');
    }
    const ordinary = await f.seed({ role: 'staff' });
    await rejected(ordinary, f.input(ordinary, staff), 'WORKSPACE_ADMIN_REQUIRED');
    const client = await f.seed();
    await rejected(client, f.input(client, staff), 'WORKSPACE_REQUIRED');
    assert.deepEqual(await counts(), before);
  });
  await t.test('denied Admin session states stop before native reset issuance', async () => {
    for (const [scenario, code] of [
      ['locked', 'SESSION_LOCKED'], ['idle-expired', 'SESSION_IDLE_EXPIRED'],
      ['absolute-expired', 'SESSION_ABSOLUTE_EXPIRED'], ['revoked', 'WORKSPACE_REQUIRED'],
      ['unready', 'ACCOUNT_SETUP_REQUIRED'], ['recovery', 'RECOVERY_SESSION_RESTRICTED'],
    ]) {
      const actor = await f.seed({ role: 'admin', ready: scenario !== 'unready' });
      if (scenario === 'locked') {
        await owner.query('UPDATE sign_in_policy SET locked_at=last_activity_at WHERE user_id=$1', [actor.userId]);
      } else if (scenario === 'idle-expired') {
        await owner.query(`UPDATE sign_in_policy SET signed_in_at=clock_timestamp()-interval '32 minutes',
          last_activity_at=clock_timestamp()-interval '31 minutes',absolute_expires_at=clock_timestamp()+interval '7 hours',
          locked_at=NULL WHERE user_id=$1`, [actor.userId]);
      } else if (scenario === 'absolute-expired') {
        await owner.query(`UPDATE sign_in_policy SET signed_in_at=clock_timestamp()-interval '8 hours',
          last_activity_at=clock_timestamp()-interval '2 seconds',absolute_expires_at=clock_timestamp()-interval '1 second',
          locked_at=NULL WHERE user_id=$1`, [actor.userId]);
      } else if (scenario === 'revoked') {
        await owner.query("UPDATE staff_workspace_membership SET state='revoked',revision=revision+1 WHERE user_id=$1", [actor.userId]);
      } else if (scenario === 'recovery') {
        await owner.query(`UPDATE session s SET factor_method='recovery-code',factor_verified_at=clock_timestamp(),
          factor_authenticator_version=u.authenticator_version,factor_recovery_codes_version=u.recovery_codes_version,
          factor_passkey_id=NULL FROM "user" u WHERE s.user_id=u.id AND s.user_id=$1`, [actor.userId]);
      }
      const before = await counts();
      await assert.rejects(f.issue(actor, f.input(actor, staff)), error => error.statusCode === 403 && error.body?.code === code,
        scenario + ' must reach the current resource guard');
      assert.deepEqual(await counts(), before, scenario + ' must not issue, audit or mail');
    }
  });
  await t.test('request commits one attributable audit before mail, preserves passwords/sessions and replays without issuance', async () => {
    await f.clearLimits();
    // Ordinary current Admin resource access suffices; this action adds no
    // enrollment/export-style five-minute authentication freshness requirement.
    await owner.query(`UPDATE sign_in_policy SET signed_in_at=clock_timestamp()-interval '6 minutes',
      last_activity_at=clock_timestamp()-interval '1 second',absolute_expires_at=clock_timestamp()+interval '7 hours'
      WHERE user_id=$1`, [admin.userId]);
    const value = f.input(admin, staff), before = await counts();
    const credentials = (await owner.query('SELECT * FROM account WHERE user_id=$1', [staff.userId])).rows;
    const sessions = (await owner.query('SELECT * FROM session WHERE user_id=$1 ORDER BY id', [staff.userId])).rows;
    f.state.onDeliver = async data => {
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM staff_workspace_event WHERE request_id=$1', [value.requestId])).rows[0].n, 1);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM verification WHERE identifier=$1', [`reset-password:${data.token}`])).rows[0].n, 1);
    };
    let result;
    try { result = await f.issue(admin, value, 'sw'); } finally { f.state.onDeliver = null; }
    assert.deepEqual(result, { viewer: value.viewer, requestId: value.requestId, targetUserId: staff.userId, deliveryState: 'submitted' });
    const mail = f.state.mail.at(-1), url = new URL(mail.data.url);
    assert.equal(mail.data.user.id, staff.userId); assert.equal(mail.data.user.email, staff.email);
    assert.equal(url.origin, resetOrigin);
    assert.equal(url.searchParams.get('callbackURL'), resetOrigin + '/sw/reset-password');
    assert.equal(mail.request.headers.get('x-jambo-finance-locale'), 'sw');
    assert.ok(!JSON.stringify(result).includes(mail.data.token));
    assert.deepEqual((await owner.query('SELECT * FROM account WHERE user_id=$1', [staff.userId])).rows, credentials);
    assert.deepEqual((await owner.query('SELECT * FROM session WHERE user_id=$1 ORDER BY id', [staff.userId])).rows, sessions);
    assert.deepEqual(await counts(), { tokens: before.tokens + 1, events: before.events + 1, mailAttempts: before.mailAttempts + 1 });
    const recorded = (await owner.query('SELECT actor_user_id,actor_session_id,target_user_id,action,resource_id,revision FROM staff_workspace_event WHERE request_id=$1', [value.requestId])).rows[0];
    assert.deepEqual(recorded, { actor_user_id: admin.userId, actor_session_id: admin.sessionId,
      target_user_id: staff.userId, action, resource_id: staff.userId, revision: 1 });
    const issued = await counts();
    assert.equal((await f.issue(admin, value)).deliveryState, 'replayed');
    assert.deepEqual(await counts(), issued);
    await f.revokePasswordResetPermissions();
    try {
      assert.equal((await f.issue(admin, value)).deliveryState, 'replayed');
      assert.deepEqual(await counts(), issued);
    } finally { await f.applyPasswordResetPermissions(); }
    await rejected(admin, { ...value, expectedEmail: 'changed@example.invalid' }, 'WORKSPACE_CHANGED');
    const other = await f.seed({ role: 'staff' });
    await rejected(admin, { ...f.input(admin, other), requestId: value.requestId }, 'REQUEST_KEY_REUSED');
  });
  await t.test('recipient native completion consumes the link and revokes all target sessions only', async () => {
    const mail = f.state.mail.find(value => value.data.user.id === staff.userId);
    assert.ok(mail);
    const other = await f.seed({ role: 'staff' });
    const unrelated = (await owner.query('SELECT id,user_id,token FROM session WHERE user_id=ANY($1::text[]) ORDER BY id', [[admin.userId, other.userId]])).rows;
    const factors = (await owner.query('SELECT * FROM two_factor WHERE user_id=$1', [staff.userId])).rows;
    const memberships = (await owner.query('SELECT * FROM staff_workspace_membership ORDER BY user_id')).rows;
    const eligibility = (await owner.query('SELECT * FROM staff_access ORDER BY user_id')).rows;
    const credentials = (await owner.query('SELECT * FROM account WHERE user_id=$1 ORDER BY id', [staff.userId])).rows;
    const allSessions = (await owner.query('SELECT * FROM session ORDER BY id')).rows;
    const verification = (await owner.query('SELECT * FROM verification WHERE identifier=$1', [`reset-password:${mail.data.token}`])).rows;
    assert.equal(verification.length, 1);
    async function updateRights() {
      return (await f.pool.query(`SELECT c.relname AS relation,a.attname AS column
        FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped
          AND has_column_privilege(current_user,c.oid,a.attnum,'UPDATE')
        ORDER BY c.relname,a.attname`)).rows;
    }
    await f.revokePasswordResetPermissions();
    const originalRights = await updateRights();
    assert.deepEqual(originalRights.filter(row => row.relation === 'account'), []);
    const denied = await f.nativeReset(mail.data.token);
    assert.equal(denied.response.status, 503);
    assert.deepEqual((await owner.query('SELECT * FROM account WHERE user_id=$1 ORDER BY id', [staff.userId])).rows, credentials);
    assert.deepEqual((await owner.query('SELECT * FROM session ORDER BY id')).rows, allSessions);
    assert.deepEqual((await owner.query('SELECT * FROM verification WHERE identifier=$1', [`reset-password:${mail.data.token}`])).rows, verification);
    assert.deepEqual((await owner.query('SELECT * FROM two_factor WHERE user_id=$1', [staff.userId])).rows, factors);
    assert.deepEqual((await owner.query('SELECT * FROM staff_workspace_membership ORDER BY user_id')).rows, memberships);
    assert.deepEqual((await owner.query('SELECT * FROM staff_access ORDER BY user_id')).rows, eligibility);
    await f.applyPasswordResetPermissions();
    const enabledRights = await updateRights();
    assert.deepEqual(enabledRights.filter(row => row.relation === 'account').map(row => row.column), ['password', 'updated_at']);
    assert.deepEqual(enabledRights.filter(row => row.relation !== 'account'), originalRights);
    assert.equal((await f.pool.query("SELECT has_table_privilege(current_user,'public.account','UPDATE') AS broad_update")).rows[0].broad_update, false);
    const reset = await f.nativeReset(mail.data.token);
    assert.equal(reset.response.status, 200); assert.equal(reset.data.status, true);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM session WHERE user_id=$1', [staff.userId])).rows[0].n, 0);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM verification WHERE identifier=$1', [`reset-password:${mail.data.token}`])).rows[0].n, 0);
    assert.deepEqual((await owner.query('SELECT id,user_id,token FROM session WHERE user_id=ANY($1::text[]) ORDER BY id', [[admin.userId, other.userId]])).rows, unrelated);
    assert.deepEqual((await owner.query('SELECT * FROM two_factor WHERE user_id=$1', [staff.userId])).rows, factors);
    assert.deepEqual((await owner.query('SELECT * FROM staff_workspace_membership ORDER BY user_id')).rows, memberships);
    assert.deepEqual((await owner.query('SELECT * FROM staff_access ORDER BY user_id')).rows, eligibility);
    assert.equal((await f.nativeReset(mail.data.token)).response.status, 400);
    assert.equal((await f.signIn(staff.email)).response.status, 401);
    const newSignIn = await f.signIn(staff.email, replacementPassword);
    assert.equal(newSignIn.response.status, 200); assert.equal(newSignIn.data.twoFactorRedirect, true);
  });
  await t.test('mail failure retains the committed request and exact replay never sends another link', async () => {
    await f.clearLimits();
    const actor = await f.seed({ role: 'admin' }), target = await f.seed({ role: 'staff' });
    const value = f.input(actor, target), before = await counts();
    f.state.failMail = true;
    try { assert.equal((await f.issue(actor, value)).deliveryState, 'failed'); }
    finally { f.state.failMail = false; }
    const after = await counts();
    assert.deepEqual(after, { tokens: before.tokens + 1, events: before.events + 1, mailAttempts: before.mailAttempts + 1 });
    assert.equal((await f.issue(actor, value)).deliveryState, 'replayed');
    assert.deepEqual(await counts(), after);
  });
  await t.test('concurrent exact requests serialize to one token, audit and mail', async () => {
    await f.clearLimits();
    const actor = await f.seed({ role: 'admin' }), target = await f.seed({ role: 'staff' });
    const value = f.input(actor, target), before = await counts();
    const results = await Promise.all([f.issue(actor, value), f.issue(actor, value)]);
    assert.deepEqual(results.map(value => value.deliveryState).sort(), ['replayed', 'submitted']);
    assert.deepEqual(await counts(), { tokens: before.tokens + 1, events: before.events + 1, mailAttempts: before.mailAttempts + 1 });
  });
  await t.test('a failed final authority recheck rolls back native issuance and audit together', async () => {
    await f.clearLimits();
    const actor = await f.seed({ role: 'admin' }), target = await f.seed({ role: 'staff' });
    const before = await counts();
    await owner.query(`CREATE FUNCTION fixture_revoke_reset_actor() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.identifier LIKE 'reset-password:%' THEN
          UPDATE staff_workspace_membership SET state='revoked',revision=revision+1 WHERE user_id='${actor.userId}';
        END IF;
        RETURN NEW;
      END $$`);
    await owner.query(`CREATE TRIGGER fixture_revoke_reset_actor AFTER INSERT ON verification
      FOR EACH ROW EXECUTE FUNCTION fixture_revoke_reset_actor()`);
    try { await rejected(actor, f.input(actor, target), 'WORKSPACE_REQUIRED'); }
    finally {
      await owner.query('DROP TRIGGER fixture_revoke_reset_actor ON verification');
      await owner.query('DROP FUNCTION fixture_revoke_reset_actor()');
    }
    assert.deepEqual(await counts(), before);
    assert.deepEqual((await owner.query('SELECT state,revision FROM staff_workspace_membership WHERE user_id=$1', [actor.userId])).rows[0],
      { state: 'active', revision: 1 });
  });
  await t.test('supplemental actor/target abuse bounds are independent and replay consumes no allowance', async () => {
    const actor = await f.seed({ role: 'admin' }), targets = [];
    for (let i = 0; i < 4; i++) targets.push(await f.seed({ role: 'staff' }));
    const first = f.input(actor, targets[0]);
    for (let i = 0; i < 3; i++) { await f.clearLimits(); await f.issue(actor, i === 0 ? first : f.input(actor, targets[i])); }
    const before = await counts();
    await f.clearLimits(); await rejected(actor, f.input(actor, targets[3]), 'STAFF_PASSWORD_RESET_RATE_LIMITED');
    assert.equal((await f.issue(actor, first)).deliveryState, 'replayed'); assert.deepEqual(await counts(), before);
    const target = await f.seed({ role: 'staff' }), actors = [];
    for (let i = 0; i < 4; i++) actors.push(await f.seed({ role: 'admin' }));
    for (let i = 0; i < 3; i++) { await f.clearLimits(); await f.issue(actors[i], f.input(actors[i], target)); }
    const targetBefore = await counts();
    await f.clearLimits(); await rejected(actors[3], f.input(actors[3], target), 'STAFF_PASSWORD_RESET_RATE_LIMITED');
    assert.deepEqual(await counts(), targetBefore);
  });
  await t.test('current authority is reread after an independently observed user-lock wait', async () => {
    await f.clearLimits();
    const actor = await f.seed({ role: 'admin' }), target = await f.seed({ role: 'staff' });
    const blocker = await owner.connect(); let pending;
    const before = await counts();
    try {
      await blocker.query('BEGIN'); await blocker.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [actor.userId]);
      pending = f.issue(actor, f.input(actor, target)).then(value => ({ value }), error => ({ error }));
      let observed = false;
      for (let i = 0; i < 1000 && !observed; i++) {
        observed = (await owner.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE application_name='staff-password-reset-fixture' AND $1=ANY(pg_blocking_pids(pid))) AS blocked`, [blocker.processID])).rows[0].blocked;
        if (!observed) await delay(5);
      }
      assert.equal(observed, true, 'The reset must actually wait on the independent PostgreSQL transaction.');
      await blocker.query("UPDATE staff_workspace_membership SET state='revoked',revision=revision+1 WHERE user_id=$1", [actor.userId]);
      await blocker.query('COMMIT');
      const result = await pending; assert.equal(result.error?.body?.code, 'WORKSPACE_REQUIRED');
      assert.deepEqual(await counts(), before);
    } finally { await blocker.query('ROLLBACK'); blocker.release(); await pending; }
  });
  assert.equal(f.state.networkAttempts, 0);
});
