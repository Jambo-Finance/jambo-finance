import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';
import { createSoftwareAuthenticator } from './passkey-authenticator.mjs';

const { Request, AbortController } = globalThis;
const registrationOptions = '/passkey/generate-register-options';
const registrationVerification = '/passkey/verify-registration';
// Fixed wire labels asserted by the settings form; neither is authority.
const enrollmentHeaders = viewer => ({
  'x-jambo-finance-enrollment-user': viewer.userId,
  'x-jambo-finance-enrollment-session': viewer.sessionId,
});

function deadline(promise, message) {
  const controller = new AbortController();
  return Promise.race([promise, delay(8_000, undefined, { signal: controller.signal })
    .then(() => assert.fail(message))]).finally(() => controller.abort());
}

export async function checkAccountAccess({
  check, client, context, raceRequest, request, seed, enable, verifyEnrollment,
  runtime, headersFor, CookieJar, password, createOTP, symmetricDecrypt, origin,
}) {
  async function setup() {
    const person = await seed();
    const codes = (await enable(person)).data.backupCodes;
    await verifyEnrollment(person);
    const factor = (await client.query('SELECT secret FROM public.two_factor WHERE user_id=$1', [person.user.id])).rows[0];
    const account = (await client.query('SELECT recovery_codes_version FROM public."user" WHERE id=$1', [person.user.id])).rows[0];
    await runtime.acknowledgeRecoveryCodes(headersFor(person.jar), account.recovery_codes_version);
    const secret = await symmetricDecrypt({ key: context.secretConfig, data: factor.secret });
    return { ...person, codes, otp: createOTP(secret) };
  }
  async function accountRequest(path, person, body, extra = {}) {
    const headers = headersFor(person?.jar ?? new CookieJar(), {
      host: new URL(origin).host, 'sec-fetch-site': 'same-origin',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...extra,
    });
    const response = await runtime.handleAccountRequest(new Request(origin + path, {
      method: body === undefined ? 'GET' : 'POST', headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), { origin });
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    return { status: response.status, data: await response.json() };
  }
  const profile = person => accountRequest('/api/account/profile', person);
  const status = person => accountRequest('/api/account/session/status', person);
  const policy = async person => (await client.query('SELECT * FROM public.sign_in_policy WHERE user_id=$1', [person.user.id])).rows[0];
  const options = (person, direct = false, headers = {}) => request(registrationOptions, undefined, person.jar, headers,
    direct ? 'generatePasskeyRegistrationOptions' : undefined);
  const register = (person, response, direct = false, headers = {}) => request(registrationVerification, { response }, person.jar, headers,
    direct ? 'verifyPasskeyRegistration' : undefined);
  const keyCount = async person => Number((await client.query('SELECT count(*) FROM public.passkey WHERE user_id=$1', [person.user.id])).rows[0].count);
  async function enrollmentSnapshot() {
    return {
      credentials: (await client.query('SELECT id,user_id,credential_id,counter FROM public.passkey ORDER BY id')).rows,
      sessions: (await client.query('SELECT id,user_id,expires_at,factor_method,factor_verified_at FROM public.session ORDER BY id')).rows,
      references: (await client.query('SELECT * FROM public.session_reference ORDER BY native_session_id')).rows,
      policies: (await client.query('SELECT * FROM public.sign_in_policy ORDER BY sign_in_id')).rows,
      challenges: (await client.query('SELECT identifier,value,expires_at FROM public.verification ORDER BY identifier')).rows,
    };
  }
  function withChallenge(person, source) {
    const jar = new CookieJar();
    jar.values = new Map(person.jar.values);
    const name = context.createAuthCookie('better-auth-passkey').name;
    assert(source.jar.values.has(name), 'The native registration challenge must exist.');
    // Keep the current browser session, replacing only the native challenge.
    jar.values.set(name, source.jar.values.get(name));
    return { ...person, jar };
  }
  async function ageGroup(person, seconds) {
    await client.query(`UPDATE public.sign_in_policy SET signed_in_at=clock_timestamp()-$2*interval '1 second',
      last_activity_at=clock_timestamp()-interval '1 second', absolute_expires_at=clock_timestamp()+interval '7 hours'
      WHERE user_id=$1`, [person.user.id, seconds]);
    await client.query('UPDATE public.session SET factor_verified_at=clock_timestamp() WHERE user_id=$1', [person.user.id]);
  }
  async function waitPastFreshness(person) {
    const remaining = Number((await client.query(`SELECT extract(epoch FROM
      (signed_in_at+interval '5 minutes'-clock_timestamp()))*1000 AS remaining
      FROM public.sign_in_policy WHERE user_id=$1`, [person.user.id])).rows[0].remaining);
    assert(remaining < 3_500, 'Only an already-near-expiry fixture may wait for freshness.');
    await delay(Math.max(0, remaining) + 120);
  }
  function observed(work) {
    const pids = new Set();
    const attempt = raceRequest.run({ async query(details, run) { pids.add(details.processId); return run(); } }, work)
      .then(value => ({ accepted: true, value }), error => ({ accepted: false, error }));
    return { pids, attempt };
  }
  async function observeBlock(operation, blockerPid) {
    const abort = new AbortController();
    try {
      return await deadline(Promise.race([(async () => {
        while (!abort.signal.aborted) {
          for (const pid of operation.pids) {
            if (pid === blockerPid) continue;
            const blocked = (await client.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [blockerPid, pid])).rows[0].blocked;
            if (blocked) return pid;
          }
          await delay(10, undefined, { signal: abort.signal }).catch(() => {});
        }
      })(), operation.attempt.then(() => assert.fail('Operation returned before the intended PostgreSQL wait.'))]),
      'PostgreSQL did not observe the independent account-access wait.');
    } finally { abort.abort(); }
  }
  async function underUserLock(person, work, whileBlocked) {
    const holder = await client.connect();
    let operation;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM public."user" WHERE id=$1 FOR UPDATE', [person.user.id]);
      operation = observed(work);
      const waiter = await observeBlock(operation, holder.processID);
      await whileBlocked(holder);
      await holder.query('COMMIT');
      return { ...await deadline(operation.attempt, 'Blocked account operation did not finish.'), waiter };
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      holder.release();
      if (operation) await deadline(operation.attempt, 'Account waiter did not settle after cleanup.').catch(() => {});
    }
  }
  function deniedFresh(result) {
    assert.equal(result.status, 401, JSON.stringify(result.data));
    assert.equal(result.data.code, 'FRESH_SIGN_IN_REQUIRED');
    assert.equal(result.headers.getSetCookie().length, 0);
  }
  function deniedViewer(result, code = 'SESSION_CHANGED', expectedStatus = 401) {
    assert.equal(result.status, expectedStatus, JSON.stringify(result.data));
    assert.equal(result.data.code, code);
    assert.equal(result.headers.getSetCookie().length, 0);
  }

  await check('account profile exposes only the current viewer, account, safe security facts and session policy', async () => {
    const person = await setup();
    const before = await policy(person);
    const result = await profile(person);
    assert.equal(result.status, 200);
    assert.deepEqual(Object.keys(result.data).sort(), ['account', 'security', 'session', 'viewer']);
    assert.deepEqual(Object.keys(result.data.viewer).sort(), ['sessionId', 'userId']);
    assert.deepEqual(result.data.account, { id: person.user.id, name: person.user.name, email: person.user.email, emailVerified: true });
    assert.deepEqual(result.data.security, { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: false });
    assert.equal(result.data.viewer.userId, person.user.id);
    assert.equal(result.data.session.policy, 'client');
    assert.deepEqual(await policy(person), before, 'Profile/status reads must not count as activity.');
    const secrets = (await client.query('SELECT token,factor_authenticator_version FROM public.session WHERE id=$1',
      [result.data.viewer.sessionId])).rows[0];
    for (const value of Object.values(secrets)) if (typeof value === 'string') assert(!JSON.stringify(result.data).includes(value));
  });
  await check('account facade rejects actor selectors and mutations while headers cannot select another account', async () => {
    const person = await setup(), other = await setup();
    assert.equal((await accountRequest(`/api/account/profile?userId=${other.user.id}`, person)).status, 400);
    assert.equal((await accountRequest('/api/account/profile', person, { userId: other.user.id, role: 'admin' })).status, 405);
    const own = await accountRequest('/api/account/profile', person, undefined, { 'x-user-id': other.user.id, 'x-role': 'admin' });
    assert.equal(own.status, 200); assert.equal(own.data.account.id, person.user.id);
    assert.equal(Object.hasOwn(own.data, 'role'), false);
  });
  await check('missing, unfinished and unverified identities cannot read an account profile', async () => {
    assert.equal((await profile(null)).status, 401);
    const pending = await seed();
    assert.equal((await profile(pending)).status, 403);
    const unverified = await setup();
    await client.query('UPDATE public."user" SET email_verified=false WHERE id=$1', [unverified.user.id]);
    assert.equal((await profile(unverified)).status, 403);
  });
  await check('recovery-code sessions cannot read a protected profile or enroll a passkey', async () => {
    const person = await setup(), credential = createSoftwareAuthenticator();
    const prepared = await options(person);
    const packet = credential.registration(prepared.data, { origin });
    const pending = await request('/sign-in/email', { email: person.user.email, password });
    const recovery = await request('/two-factor/verify-backup-code', { code: person.codes[0] }, pending.jar);
    assert.equal(recovery.status, 200);
    const actor = { ...person, jar: recovery.jar };
    assert.equal((await profile(actor)).status, 403);
    for (const direct of [false, true]) {
      assert.equal((await options(actor, direct)).status, 403);
      const result = await register(actor, packet, direct);
      assert.equal(result.status, 403); assert.equal(result.headers.getSetCookie().length, 0);
    }
    assert.equal(await keyCount(person), 0);
  });
  await check('neutral account timing remains client15/staff5 including suspended and workspace-only revoked members', async () => {
    for (const membership of ['client', 'support-active', 'support-suspended', 'workspace-active', 'workspace-revoked']) {
      const person = await setup();
      if (membership.startsWith('support-')) await client.query('INSERT INTO public.staff_access(user_id,status) VALUES($1,$2)',
        [person.user.id, membership === 'support-active' ? 'active' : 'suspended']);
      if (membership.startsWith('workspace-')) await client.query('INSERT INTO public.staff_workspace_membership(user_id,role,state) VALUES($1,$2,$3)',
        [person.user.id, 'staff', membership === 'workspace-active' ? 'active' : 'revoked']);
      const result = await profile(person), current = await policy(person);
      assert.equal(result.status, 200);
      assert.equal(result.data.session.policy, membership === 'client' ? 'client' : 'staff');
      assert.equal(Date.parse(result.data.session.idleExpiresAt) - current.last_activity_at.getTime(), membership === 'client' ? 900_000 : 300_000);
      assert.equal(Date.parse(result.data.session.idleExpiresAt) - Date.parse(result.data.session.warningAt), 60_000);
      assert.equal(Object.hasOwn(result.data, 'membership'), false, 'Timing never grants staff navigation or authority.');
    }
  });
  await check('account activity rotates its revision and an older tab cannot replay its prior intent', async () => {
    const person = await setup(), before = (await status(person)).data;
    const intent = { signInId: before.signInId, revision: before.revision };
    const saved = await accountRequest('/api/account/session/activity', person, intent);
    assert.equal(saved.status, 200); assert.notEqual(saved.data.revision, before.revision);
    const current = await policy(person);
    assert.equal((await accountRequest('/api/account/session/activity', person, intent)).status, 409);
    assert.deepEqual(await policy(person), current);
  });
  await check('another account sign-in group cannot be renewed or locked by the current caller', async () => {
    const person = await setup(), other = await setup(), target = (await status(other)).data;
    const before = await policy(other);
    assert.equal((await accountRequest('/api/account/session/activity', person, { signInId: target.signInId, revision: target.revision })).status, 409);
    assert.equal((await accountRequest('/api/account/session/lock', person, { signInId: target.signInId })).status, 409);
    assert.deepEqual(await policy(other), before);
  });
  await check('manual account lock conceals profile access and activity cannot unlock the group', async () => {
    const person = await setup(), before = (await status(person)).data;
    const locked = await accountRequest('/api/account/session/lock', person, { signInId: before.signInId });
    assert.equal(locked.status, 200); assert.equal(locked.data.state, 'locked');
    assert.equal((await profile(person)).status, 403);
    assert.equal((await accountRequest('/api/account/session/activity', person, { signInId: before.signInId, revision: before.revision })).status, 403);
    assert.equal((await status(person)).data.state, 'locked');
  });
  await check('confirmed native logout revokes account profile and neutral status reports signed-out', async () => {
    const person = await setup();
    assert.equal((await request('/sign-out', {}, person.jar)).status, 200);
    assert.equal((await profile(person)).status, 401);
    assert.equal((await status(person)).data.state, 'signed-out');
  });
  await check('missing membership SELECT permission fails account/profile/passkey controls closed as503', async () => {
    const person = await setup();
    await client.query('REVOKE SELECT ON public.staff_workspace_membership FROM auth_runtime_fixture');
    try {
      assert.equal((await profile(person)).status, 503);
      assert.equal((await status(person)).status, 503);
      assert.equal((await options(person)).status, 503);
    } finally { await client.query('GRANT SELECT ON public.staff_workspace_membership TO auth_runtime_fixture'); }
    assert.equal((await profile(person)).status, 200);
  });
  for (const direct of [false, true]) await check(`fresh full sign-in permits native passkey options and verification (${direct ? 'direct API' : 'HTTP'})`, async () => {
    const person = await setup(), credential = createSoftwareAuthenticator();
    const expected = enrollmentHeaders((await profile(person)).data.viewer);
    const challenge = await options(person, direct, expected);
    assert.equal(challenge.status, 200);
    const result = await register(person, credential.registration(challenge.data, { origin }), direct, expected);
    assert.equal(result.status, 200); assert.equal(await keyCount(person), 1);
    assert.equal((await profile(person)).data.security.hasPasskey, true);
    const other = await setup();
    assert.equal((await profile(other)).data.security.hasPasskey, false, 'Another account cannot inherit the saved-key flag.');
  });
  await check('partial, empty and oversized settings assertions fail before native options or verification writes', async () => {
    const person = await setup(), viewer = (await profile(person)).data.viewer;
    const complete = enrollmentHeaders(viewer);
    const malformed = [
      { 'x-jambo-finance-enrollment-user': viewer.userId },
      { 'x-jambo-finance-enrollment-session': viewer.sessionId },
      { ...complete, 'x-jambo-finance-enrollment-user': '' },
      { ...complete, 'x-jambo-finance-enrollment-user': 'x'.repeat(513) },
      { ...complete, 'x-jambo-finance-enrollment-session': 'x'.repeat(513) },
    ];
    const credential = createSoftwareAuthenticator(), challenge = await options(person);
    const packet = credential.registration(challenge.data, { origin }), before = await enrollmentSnapshot();
    for (const direct of [false, true]) for (const headers of malformed) {
      deniedViewer(await options(person, direct, headers), 'INVALID_PASSKEY_ENROLLMENT', 400);
      deniedViewer(await register(person, packet, direct, headers), 'INVALID_PASSKEY_ENROLLMENT', 400);
    }
    assert.deepEqual(await enrollmentSnapshot(), before);
  });
  for (const direct of [false, true]) await check(`a stale account form cannot enroll against another current account (${direct ? 'direct API' : 'HTTP'})`, async () => {
    const displayed = await setup(), current = await setup(), credential = createSoftwareAuthenticator();
    const expected = enrollmentHeaders((await profile(displayed)).data.viewer);
    const challenge = await options(displayed, direct, expected);
    assert.equal(challenge.status, 200);
    const packet = credential.registration(challenge.data, { origin });
    const switched = withChallenge(current, displayed), before = await enrollmentSnapshot();
    deniedViewer(await options(switched, direct, expected));
    deniedViewer(await register(switched, packet, direct, expected));
    assert.deepEqual(await enrollmentSnapshot(), before, 'Rejected settings intent changes neither account nor native challenge.');
    assert.equal((await register(displayed, packet, direct, expected)).status, 200, 'The original account can still use its unconsumed challenge.');
    assert.equal(await keyCount(displayed), 1); assert.equal(await keyCount(current), 0);
  });
  for (const direct of [false, true]) await check(`a replaced native session cannot reuse the same account form's earlier session assertion (${direct ? 'direct API' : 'HTTP'})`, async () => {
    const person = await setup(), credential = createSoftwareAuthenticator();
    const earlierViewer = (await profile(person)).data.viewer, expected = enrollmentHeaders(earlierViewer);
    const challenge = await options(person, direct, expected);
    assert.equal(challenge.status, 200);
    const packet = credential.registration(challenge.data, { origin });
    const passwordSignIn = await request('/sign-in/email', { email: person.user.email, password });
    assert.equal(passwordSignIn.data.twoFactorRedirect, true);
    const verified = await request('/two-factor/verify-totp', { code: await person.otp.totp(), trustDevice: false }, passwordSignIn.jar);
    assert.equal(verified.status, 200);
    const replacement = { ...person, jar: verified.jar }, currentViewer = (await profile(replacement)).data.viewer;
    assert.equal(currentViewer.userId, earlierViewer.userId);
    assert.notEqual(currentViewer.sessionId, earlierViewer.sessionId);
    const switched = withChallenge(replacement, person), before = await enrollmentSnapshot();
    deniedViewer(await options(switched, direct, expected));
    deniedViewer(await register(switched, packet, direct, expected));
    assert.deepEqual(await enrollmentSnapshot(), before);
    const refreshed = enrollmentHeaders(currentViewer), next = await options(replacement, direct, refreshed);
    assert.equal(next.status, 200);
    assert.equal((await register(replacement, credential.registration(next.data, { origin }), direct, refreshed)).status, 200);
    assert.equal(await keyCount(person), 1, 'A refreshed same-account form can enroll through the current native session.');
  });
  await check('a fresh existing verified passkey sign-in can enroll another passkey', async () => {
    const person = await setup(), first = createSoftwareAuthenticator(), second = createSoftwareAuthenticator();
    const initial = await options(person);
    assert.equal((await register(person, first.registration(initial.data, { origin }))).status, 200);
    const challenge = await request('/passkey/generate-authenticate-options', undefined, new CookieJar());
    const signedIn = await request('/passkey/verify-authentication', {
      response: first.authentication(challenge.data, { origin }),
    }, challenge.jar);
    assert.equal(signedIn.status, 200);
    assert.equal(signedIn.data.session.factorMethod, 'passkey');
    const actor = { ...person, jar: signedIn.jar };
    const enrollment = await options(actor);
    assert.equal(enrollment.status, 200);
    assert.equal((await register(actor, second.registration(enrollment.data, { origin }))).status, 200);
    assert.equal(await keyCount(person), 2);
    assert.equal((await profile(actor)).data.security.hasPasskey, true);
  });
  await check('recent factor proof and native session timestamps cannot refresh an old sign-in group', async () => {
    for (const direct of [false, true]) {
      const person = await setup(), credential = createSoftwareAuthenticator();
      const challenge = await options(person, direct);
      const packet = credential.registration(challenge.data, { origin });
      await ageGroup(person, 360);
      assert.equal((await profile(person)).status, 200, 'Recent client activity still permits the account read.');
      deniedFresh(await options(person, direct));
      deniedFresh(await register(person, packet, direct));
      assert.equal(await keyCount(person), 0);
    }
  });
  await check('passkey freshness expires during an independently observed Auth-user lock wait', async () => {
    const person = await setup();
    await ageGroup(person, 298);
    const result = await underUserLock(person, () => options(person), () => waitPastFreshness(person));
    assert.equal(result.accepted, true); deniedFresh(result.value);
    return { postgresConfirmedIndependentLockWait: true, expiryCheckedAfterUserLock: true };
  });
  await check('passkey freshness expiry after native insertion rolls back the credential and consumed challenge', async () => {
    const person = await setup(), credential = createSoftwareAuthenticator(), challenge = await options(person);
    const packet = credential.registration(challenge.data, { origin });
    const before = (await client.query('SELECT identifier,value,expires_at FROM public.verification ORDER BY identifier')).rows;
    await ageGroup(person, 298);
    await client.query(`CREATE FUNCTION public.account_access_passkey_wait() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(746219); RETURN NEW; END $$`);
    await client.query('CREATE TRIGGER account_access_passkey_wait BEFORE INSERT ON public.passkey FOR EACH ROW EXECUTE FUNCTION public.account_access_passkey_wait()');
    const holder = await client.connect();
    let operation;
    try {
      await holder.query('BEGIN'); await holder.query('SELECT pg_advisory_xact_lock(746219)');
      operation = observed(() => register(person, packet));
      await observeBlock(operation, holder.processID);
      await waitPastFreshness(person);
      await holder.query('COMMIT');
      const result = await deadline(operation.attempt, 'Passkey insertion waiter did not finish.');
      assert.equal(result.accepted, true); deniedFresh(result.value);
      assert.equal(await keyCount(person), 0);
      assert.deepEqual((await client.query('SELECT identifier,value,expires_at FROM public.verification ORDER BY identifier')).rows, before);
    } finally {
      await holder.query('ROLLBACK').catch(() => {}); holder.release();
      if (operation) await deadline(operation.attempt, 'Passkey waiter did not settle after cleanup.').catch(() => {});
      await client.query('DROP TRIGGER account_access_passkey_wait ON public.passkey');
      await client.query('DROP FUNCTION public.account_access_passkey_wait()');
    }
    return { postgresConfirmedIndependentLockWait: true, nativeCredentialInsertRolledBack: true };
  });
  await check('own-account projection rechecks native revocation after its Auth-user lock wait', async () => {
    const person = await setup(), current = await profile(person);
    const result = await underUserLock(person, () => runtime.readOwnAccountProfile(headersFor(person.jar)),
      holder => holder.query('DELETE FROM public.session WHERE id=$1', [current.data.viewer.sessionId]));
    assert.equal(result.accepted, false); assert.equal(result.error.statusCode, 401);
    assert.equal((await profile(person)).status, 401);
    return { postgresConfirmedIndependentLockWait: true, revokedProfileRejectedAfterWait: true };
  });
}
