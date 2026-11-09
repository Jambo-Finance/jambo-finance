import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';
import { createSoftwareAuthenticator } from './passkey-authenticator.mjs';

const { AbortController } = globalThis;
const newPassword = 'Synthetic-Reset-Replacement-Password-71!';
const locksUser = (sql) => /^select\b/i.test(sql) && /\bfrom\s+"user"/i.test(sql) && /\bfor\s+no\s+key\s+update\b/i.test(sql);
const insertsSession = (sql) => /^insert\s+into\s+"session"\s/i.test(sql);
const rootCommit = (sql) => /^commit\b/i.test(sql);
const readsCredential = (sql) => /^select\b/i.test(sql) && /"account"/i.test(sql) && /"password"/i.test(sql) && !/\bfor\s+/i.test(sql);
const deletesExpiredVerification = (sql) => /^delete\s+from\s+"verification"\s/i.test(sql) && /"expires_at"\s*</i.test(sql);

function deadline(promise, message, milliseconds = 8_000) {
  const controller = new AbortController();
  return Promise.race([
    promise,
    delay(milliseconds, undefined, { signal: controller.signal }).then(() => assert.fail(message)),
  ]).finally(() => controller.abort());
}

export async function checkPasswordReset({
  check, client, context, raceRequest, request, seed, enable, CookieJar,
  runtime, headersFor, origin, password, createOTP, symmetricDecrypt, verifyEnrollment, resetEmails,
}) {
  const callback = `${origin}/en/reset-password`;
  const copyJar = (jar) => {
    const copy = new CookieJar();
    copy.values = new Map(jar.values);
    return copy;
  };

  async function stateFor(userId) {
    return {
      account: (await client.query('SELECT id,email,email_verified,two_factor_enabled,authenticator_version,recovery_codes_version,recovery_codes_acknowledged_version FROM public."user" WHERE id=$1', [userId])).rows[0],
      passwords: (await client.query("SELECT id,provider_id,password FROM public.account WHERE user_id=$1 AND provider_id='credential' ORDER BY id", [userId])).rows,
      sessions: (await client.query('SELECT id,token,expires_at,factor_method,factor_verified_at FROM public.session WHERE user_id=$1 ORDER BY id', [userId])).rows,
      factors: (await client.query('SELECT id,secret,backup_codes,verified,failed_verification_count,locked_until FROM public.two_factor WHERE user_id=$1 ORDER BY id', [userId])).rows,
      passkeys: (await client.query('SELECT * FROM public.passkey WHERE user_id=$1 ORDER BY id', [userId])).rows,
      challenges: (await client.query("SELECT identifier,value,expires_at,authenticator_version FROM public.verification WHERE value=$1 AND identifier LIKE '2fa-%' ORDER BY identifier", [userId])).rows,
    };
  }

  async function issueReset(person, direct = false, locale = 'en') {
    const count = resetEmails.length;
    const redirectTo = `${origin}/${locale}/reset-password`;
    const result = await request('/request-password-reset', { email: person.user.email, redirectTo }, new CookieJar(),
      { 'x-jambo-finance-locale': locale }, direct ? 'requestPasswordReset' : undefined);
    assert.equal(result.status, 200, 'Native reset request must succeed');
    assert.equal(resetEmails.length, count + 1, 'Exactly one reset email must be captured');
    const email = resetEmails.at(-1);
    assert.equal(email.userId, person.user.id);
    assert.equal(email.email, person.user.email);
    const url = new URL(email.url);
    assert.equal(url.origin, origin);
    assert.equal(url.searchParams.get('callbackURL'), redirectTo);
    assert.equal(url.pathname, `/api/auth/reset-password/${email.token}`);
    assert.equal(Object.hasOwn(result.data, 'token'), false);
    return { ...email, result };
  }

  const reset = (email, direct = false, replacement = newPassword) => request('/reset-password', {
    token: email.token, newPassword: replacement,
  }, new CookieJar(), {}, direct ? 'resetPassword' : undefined);

  const follow = (email) => {
    const url = new URL(email.url);
    return request(url.pathname.slice('/api/auth'.length) + url.search);
  };

  async function setupMfa(withPasskey = false) {
    const person = await seed();
    const codes = (await enable(person)).data.backupCodes;
    await verifyEnrollment(person);
    let state = await stateFor(person.user.id);
    await runtime.acknowledgeRecoveryCodes(headersFor(person.jar), state.account.recovery_codes_version);
    const secret = await symmetricDecrypt({ key: context.secretConfig, data: state.factors[0].secret });
    const value = { ...person, codes, otp: createOTP(secret) };
    if (withPasskey) {
      const credential = createSoftwareAuthenticator();
      const options = await request('/passkey/generate-register-options', undefined, person.jar);
      assert.equal(options.status, 200);
      const registered = await request('/passkey/verify-registration', {
        response: credential.registration(options.data, { origin }),
      }, person.jar);
      assert.equal(registered.status, 200);
      value.credential = credential;
    }
    state = await stateFor(person.user.id);
    assert.equal(state.account.two_factor_enabled, true);
    assert.equal(state.factors[0].verified, true);
    return value;
  }

  async function issueChallenge(person, currentPassword = password) {
    const result = await request('/sign-in/email', { email: person.user.email, password: currentPassword });
    assert.equal(result.status, 200);
    assert.equal(result.data.twoFactorRedirect, true);
    return result;
  }

  async function verifyChallenge(person, pending, method = 'totp') {
    return request(method === 'totp' ? '/two-factor/verify-totp' : '/two-factor/verify-backup-code', {
      code: method === 'totp' ? await person.otp.totp() : person.codes[0],
    }, pending.jar);
  }

  function assertDenied(result) {
    assert([400, 401, 403, 409, 500, 503].includes(result.status), 'Old authentication work must reject');
    assert.equal(result.headers.getSetCookie().length, 0, 'Rejected old work must publish no staged cookies');
    assert(!result.data?.token && !result.data?.session, 'Rejected old work must publish no session');
  }

  function attempt(work, query) {
    const queries = [];
    const promise = raceRequest.run({ async query(details, run) {
      queries.push({ sql: details.sql, processId: details.processId });
      return query ? query(details, run) : run();
    } }, work);
    return { promise, queries };
  }

  async function observeWait(operation, blockerPid) {
    const controller = new AbortController();
    try {
      return await deadline(Promise.race([
        (async () => {
          while (!controller.signal.aborted) {
            for (const pid of new Set(operation.queries.map(value => value.processId))) {
              if (pid === blockerPid) continue;
              if ((await client.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [blockerPid, pid])).rows[0].blocked) return pid;
            }
            await delay(10, undefined, { signal: controller.signal }).catch(() => {});
          }
        })(),
        operation.promise.then(() => assert.fail('Contender completed before an independent PostgreSQL lock wait')),
      ]), 'PostgreSQL did not confirm the intended reset/account-lock wait');
    } finally { controller.abort(); }
  }

  async function ordered(winner, contender, { afterWinnerLocked } = {}) {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let held = false;
    let winnerLockQueryIndex;
    let second;
    const first = attempt(winner, async (details, run) => {
      const result = await run();
      if (!held && locksUser(details.sql)) {
        held = true; winnerLockQueryIndex = first.queries.length;
        entered.resolve(details.processId); await resume.promise;
      }
      return result;
    });
    try {
      const winnerPid = await deadline(Promise.race([
        entered.promise, first.promise.then(() => assert.fail('Winner finished before its user-lock barrier')),
      ]), 'Winner did not acquire its user lock');
      await afterWinnerLocked?.();
      second = attempt(contender);
      const contenderPid = await observeWait(second, winnerPid);
      assert.notEqual(contenderPid, winnerPid);
      resume.resolve();
      const [firstResult, secondResult] = await deadline(Promise.all([first.promise, second.promise]), 'Requests did not finish after releasing their user lock');
      return { firstResult, secondResult, postgresConfirmedIndependentLockWait: true,
        winnerExpiredCleanupAfterUserLock: first.queries.slice(winnerLockQueryIndex)
          .some(query => deletesExpiredVerification(query.sql)) };
    } finally {
      resume.resolve();
      await deadline(Promise.allSettled([first.promise, second?.promise]), 'Reset race cleanup did not complete');
    }
  }

  await check('reset request gives matching neutral known/unknown responses without revoking current sessions', async () => {
    const person = await seed();
    const before = await stateFor(person.user.id);
    const issued = await issueReset(person);
    const count = resetEmails.length;
    const unknown = await request('/request-password-reset', { email: 'missing-reset@example.test', redirectTo: callback });
    assert.equal(unknown.status, 200);
    assert.deepEqual(unknown.data, issued.result.data);
    assert.equal(resetEmails.length, count);
    const after = await stateFor(person.user.id);
    assert.deepEqual(after.sessions, before.sessions);
    assert.deepEqual(after.passwords, before.passwords);
  });

  await check('native reset email link keeps its chosen language and redirects to the exact token form', async () => {
    const person = await seed();
    const email = await issueReset(person, false, 'sw');
    assert.equal(email.locale, 'sw');
    const result = await follow(email);
    assert.equal(result.status, 302);
    const location = new URL(result.headers.get('location'));
    assert.equal(location.origin, origin);
    assert.equal(location.pathname, '/sw/reset-password');
    assert.equal(location.searchParams.get('token'), email.token);
    assert.equal((await stateFor(person.user.id)).sessions.length, 1, 'Opening a reset link must not sign out the account');
  });

  await check('foreign reset callbacks are rejected without sending a reset link', async () => {
    const person = await seed();
    const count = resetEmails.length;
    const result = await request('/request-password-reset', { email: person.user.email, redirectTo: 'https://foreign.example.test/reset-password' });
    assert.equal(result.status, 403);
    assert.equal(resetEmails.length, count);
  });

  await check('expired and unknown reset links/password submissions leave the account unchanged', async () => {
    const person = await seed();
    const email = await issueReset(person);
    const before = await stateFor(person.user.id);
    await client.query("UPDATE public.verification SET expires_at=clock_timestamp()-interval '1 second' WHERE identifier=$1", [`reset-password:${email.token}`]);
    for (const candidate of [email, { ...email, token: 'not-a-real-reset-token', url: `${origin}/api/auth/reset-password/not-a-real-reset-token?callbackURL=${encodeURIComponent(callback)}` }]) {
      const linked = await follow(candidate);
      assert.equal(linked.status, 302);
      assert.equal(new URL(linked.headers.get('location')).searchParams.get('error'), 'INVALID_TOKEN');
      const result = await reset(candidate);
      assert.equal(result.status, 400);
      assert.equal(result.data.code, 'INVALID_TOKEN');
    }
    assert.deepEqual(await stateFor(person.user.id), before);
  });

  for (const direct of [false, true]) {
    await check(`${direct ? 'direct' : 'HTTP'} reset consumes one native token, changes the password and revokes every current account session`, async () => {
      const person = await seed();
      const extra = await request('/sign-in/email', { email: person.user.email, password });
      assert.equal(extra.status, 200);
      const other = await seed();
      const otherBefore = await stateFor(other.user.id);
      const before = await stateFor(person.user.id);
      assert.equal(before.sessions.length, 2);
      const email = await issueReset(person, direct);
      for (const invalid of ['short', 'x'.repeat(129)]) {
        assert.equal((await reset(email, direct, invalid)).status, 400);
        assert.deepEqual(await stateFor(person.user.id), before);
      }
      const result = await reset(email, direct);
      assert.equal(result.status, 200);
      assert.equal(result.data.status, true);
      assert(!result.data.token && !result.data.session, 'A reset must not automatically authenticate');
      const saved = await stateFor(person.user.id);
      assert.equal(saved.sessions.length, 0);
      assert.notEqual(saved.passwords[0].password, before.passwords[0].password);
      assert.equal(await context.password.verify({ hash: saved.passwords[0].password, password: newPassword }), true);
      assert.equal(await context.password.verify({ hash: saved.passwords[0].password, password }), false);
      assert.deepEqual(saved.account, before.account);
      assert.deepEqual(await stateFor(other.user.id), otherBefore);
      assert.equal((await request('/get-session', undefined, copyJar(person.jar))).data, null);
      assert.equal((await request('/get-session', undefined, copyJar(extra.jar))).data, null);
      assert.equal((await reset(email, direct)).status, 400, 'A used native token must not reset again');
      const denied = await request('/sign-in/email', { email: person.user.email, password });
      assert.equal(denied.status, 401);
      assert.equal((await request('/sign-in/email', { email: person.user.email, password: newPassword })).status, 200);
      return { nativeTokenSingleUse: true, existingSessionsRevoked: 2, automaticSignIn: false };
    });
  }

  await check('reset preserves active authenticator, recovery batch and real software-passkey registration; old pending challenges fail unused', async () => {
    const person = await setupMfa(true);
    const totp = await issueChallenge(person);
    const recovery = await issueChallenge(person);
    const before = await stateFor(person.user.id);
    assert.equal(before.passkeys.length, 1);
    assert.equal(before.challenges.length, 2);
    const email = await issueReset(person);
    assert.equal((await reset(email)).status, 200);
    const saved = await stateFor(person.user.id);
    assert.deepEqual(saved.account, before.account);
    assert.deepEqual(saved.factors, before.factors);
    assert.deepEqual(saved.passkeys, before.passkeys);
    assert.equal(saved.sessions.length, 0);
    assertDenied(await verifyChallenge(person, totp));
    assertDenied(await verifyChallenge(person, recovery, 'recovery-code'));
    assert.deepEqual((await stateFor(person.user.id)).factors, before.factors, 'Rejected old recovery challenge must not consume a saved code');
    const fresh = await issueChallenge(person, newPassword);
    assert.equal((await verifyChallenge(person, fresh)).status, 200, 'New password still needs a real authenticator challenge');
    const passkeyJar = new CookieJar();
    const options = await request('/passkey/generate-authenticate-options', undefined, passkeyJar);
    assert.equal(options.status, 200);
    const passkey = await request('/passkey/verify-authentication', {
      response: person.credential.authentication(options.data, { origin }),
    }, passkeyJar);
    assert.equal(passkey.status, 200, 'An existing verified passkey must still authenticate after password reset');
    return { authenticatorRetained: true, recoveryBatchRetained: true, nativePasskeyRetained: true };
  });

  await check('two simultaneous uses of one reset token cannot both change the password', async () => {
    const person = await seed();
    const email = await issueReset(person);
    const result = await ordered(() => reset(email), () => reset(email, false, newPassword + '-second'));
    assert.equal(result.firstResult.status, 200);
    assert.equal(result.secondResult.status, 400);
    assert.equal(await context.password.verify({ hash: (await stateFor(person.user.id)).passwords[0].password, password: newPassword }), true);
    return { postgresConfirmedIndependentLockWait: true, tokenConsumedOnce: true };
  });

  await check('a reset committed after old credential discovery rejects that in-flight password sign-in', async () => {
    const person = await setupMfa();
    const email = await issueReset(person);
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let paused = false;
    const pending = attempt(() => request('/sign-in/email', { email: person.user.email, password }), async (details, run) => {
      const result = await run();
      if (!paused && readsCredential(details.sql)) { paused = true; entered.resolve(); await resume.promise; }
      return result;
    });
    try {
      await deadline(Promise.race([entered.promise, pending.promise.then(() => assert.fail('Sign-in did not pause after credential discovery'))]), 'No credential discovery barrier');
      assert.equal((await reset(email)).status, 200);
    } finally { resume.resolve(); }
    assertDenied(await pending.promise);
    const saved = await stateFor(person.user.id);
    assert.equal(saved.sessions.length, 0);
    assert.equal(saved.challenges.length, 0);
    return { oldCredentialSnapshotRejected: true };
  });

  await check('reset between provisional-session commit and challenge issuance cannot mint a new old-password challenge', async () => {
    const person = await setupMfa();
    const email = await issueReset(person);
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let inserted = false;
    let paused = false;
    const pending = attempt(() => request('/sign-in/email', { email: person.user.email, password }), async (details, run) => {
      const result = await run();
      if (insertsSession(details.sql)) inserted = true;
      if (inserted && !paused && rootCommit(details.sql)) { paused = true; entered.resolve(); await resume.promise; }
      return result;
    });
    try {
      await deadline(Promise.race([entered.promise, pending.promise.then(() => assert.fail('Sign-in did not pause after its provisional commit'))]), 'No provisional-session commit barrier');
      assert.equal((await reset(email)).status, 200);
    } finally { resume.resolve(); }
    assertDenied(await pending.promise);
    const saved = await stateFor(person.user.id);
    assert.equal(saved.sessions.length, 0);
    assert.equal(saved.challenges.length, 0);
    return { deletedProvisionalSessionCannotIssueChallenge: true };
  });

  for (const method of ['totp', 'recovery-code']) for (const resetFirst of [true, false]) {
    await check(`${method}: ${resetFirst ? 'reset precedes pending verification' : 'pending verification precedes reset'} under independent user-lock contention`, async () => {
      const person = await setupMfa();
      const pending = await issueChallenge(person);
      const before = await stateFor(person.user.id);
      const email = await issueReset(person);
      const verifies = () => verifyChallenge(person, pending, method);
      const result = await ordered(resetFirst ? () => reset(email) : verifies, resetFirst ? verifies : () => reset(email));
      assert.equal(result.firstResult.status, 200);
      if (resetFirst) assertDenied(result.secondResult);
      else assert.equal(result.secondResult.status, 200);
      const after = await stateFor(person.user.id);
      assert.equal(after.sessions.length, 0, 'No pre-reset verification session may remain authenticated');
      assert.deepEqual(after.account, before.account);
      assert.equal(after.factors[0].secret, before.factors[0].secret);
      assert.equal(after.factors[0].verified, true);
      const oldCodes = JSON.parse(await symmetricDecrypt({ key: context.secretConfig, data: before.factors[0].backup_codes }));
      const codes = JSON.parse(await symmetricDecrypt({ key: context.secretConfig, data: after.factors[0].backup_codes }));
      assert.equal(codes.length, oldCodes.length - (method === 'recovery-code' && !resetFirst ? 1 : 0));
      return { postgresConfirmedIndependentLockWait: true, resetFirst };
    });
  }

  for (const method of ['totp', 'recovery-code']) {
    await check(`${method}: expired-verification cleanup preserves user-first lock order while reset waits`, async () => {
      const person = await setupMfa();
      const pending = await issueChallenge(person);
      const email = await issueReset(person);
      const expiredId = `password-reset-expired-cleanup-${method}`;
      const result = await ordered(() => verifyChallenge(person, pending, method), () => reset(email), {
        async afterWinnerLocked() {
          // Initial native challenge discovery has already run. Only cleanup
          // after this barrier can encounter this newly committed expired row.
          await client.query(`INSERT INTO public.verification (id,identifier,value,expires_at)
            VALUES ($1,$1,'synthetic-reset-cleanup',clock_timestamp()-interval '1 minute')`, [expiredId]);
          assert.equal((await client.query('SELECT count(*)::int AS count FROM public.verification WHERE id=$1', [expiredId])).rows[0].count, 1);
        },
      });
      // Reset's pre-lock discovery must not own the expired-row DELETE lock.
      // Otherwise verifier and reset wait on one another and one native result
      // fails after PostgreSQL's deadlock detector breaks the cycle.
      assert.equal(result.firstResult.status, 200, 'The verifier must finish its under-lock native cleanup without a deadlock');
      assert.equal(result.secondResult.status, 200, 'Reset must proceed after verification releases the user lock');
      assert.equal(result.winnerExpiredCleanupAfterUserLock, true, 'Observe the actual native TTL DELETE after the verifier user-lock barrier');
      assert.equal((await client.query('SELECT count(*)::int AS count FROM public.verification WHERE id=$1', [expiredId])).rows[0].count, 0);
      const saved = await stateFor(person.user.id);
      assert.equal(saved.sessions.length, 0, 'Reset must revoke the session issued by the winning verifier');
      assert.equal(saved.challenges.length, 0);
      assert.equal(saved.factors[0].verified, true);
      return { postgresConfirmedIndependentLockWait: true,
        expiredVerificationCreatedAfterWinnerUserLock: true, nativeCleanupAfterUserLock: true };
    });
  }

  for (const operation of ['totp', 'cancel']) for (const resetFirst of [true, false]) {
    await check(`pending setup ${operation}: ${resetFirst ? 'reset wins' : 'session rotation wins'} the independent user-lock order`, async () => {
      const person = await seed();
      await enable(person);
      const before = await stateFor(person.user.id);
      const secret = await symmetricDecrypt({ key: context.secretConfig, data: before.factors[0].secret });
      const code = await createOTP(secret).totp();
      const email = await issueReset(person);
      const rotate = () => request(operation === 'totp' ? '/two-factor/verify-totp' : '/two-factor/disable',
        operation === 'totp' ? { code } : { password }, person.jar);
      const result = await ordered(resetFirst ? () => reset(email) : rotate, resetFirst ? rotate : () => reset(email));
      assert.equal(result.firstResult.status, 200);
      if (resetFirst) assertDenied(result.secondResult);
      else assert.equal(result.secondResult.status, 200);
      const saved = await stateFor(person.user.id);
      assert.equal(saved.sessions.length, 0, 'A rotated pre-reset cookie must not retain a native session');
      if (resetFirst) assert.deepEqual(saved.factors, before.factors);
      else if (operation === 'totp') assert.equal(saved.factors[0].verified, true);
      else assert.equal(saved.factors.length, 0, 'A cancellation committed before reset remains cancelled');
      assert.equal((await request('/get-session', undefined, copyJar(person.jar))).data, null);
      return { postgresConfirmedIndependentLockWait: true, resetFirst };
    });
  }

  await check('a real password SQL failure rolls back consumed reset token, session revocation and pending challenges before retry', async () => {
    const person = await setupMfa();
    await issueChallenge(person);
    const email = await issueReset(person);
    const before = await stateFor(person.user.id);
    const literal = person.user.id.replaceAll("'", "''");
    await client.query(`CREATE FUNCTION public.password_reset_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.user_id='${literal}' THEN RAISE EXCEPTION 'Synthetic password update failure'; END IF; RETURN NEW; END $$`);
    await client.query('CREATE TRIGGER password_reset_test_failure BEFORE UPDATE OF password ON public.account FOR EACH ROW EXECUTE FUNCTION public.password_reset_test_failure()');
    try {
      const result = await reset(email);
      assert([500, 503].includes(result.status));
      assert(!result.data?.status, 'Failed reset must not report success');
      assert.deepEqual(await stateFor(person.user.id), before);
      assert.equal((await client.query('SELECT count(*)::int AS count FROM public.verification WHERE identifier=$1', [`reset-password:${email.token}`])).rows[0].count, 1);
    } finally {
      await client.query('DROP TRIGGER password_reset_test_failure ON public.account');
      await client.query('DROP FUNCTION public.password_reset_test_failure()');
    }
    assert.equal((await reset(email)).status, 200, 'The same unconsumed token must remain usable after rollback');
    assert.equal((await stateFor(person.user.id)).sessions.length, 0);
    return { actualPostgresqlFailure: true, successfulRetryAfterRollback: true };
  });
}
