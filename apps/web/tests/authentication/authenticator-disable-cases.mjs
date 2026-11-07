import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const { AbortController } = globalThis;

function deadline(promise, message) {
  const controller = new AbortController();
  return Promise.race([
    promise,
    delay(4_000, undefined, { signal: controller.signal }).then(() => assert.fail(message)),
  ]).finally(() => controller.abort());
}

export async function checkAuthenticatorDisable({ check, client, context, raceRequest, request, seed, enable, snapshot, CookieJar, createOTP, symmetricDecrypt, password, acknowledge, verifyEnrollment }) {
  function copyJar(jar) {
    const copied = new CookieJar();
    copied.values = new Map(jar.values);
    return copied;
  }

  async function stateFor(person) {
    const state = await snapshot(person.user.id);
    const account = await client.query('SELECT two_factor_enabled, authenticator_version FROM public."user" WHERE id=$1', [person.user.id]);
    const sessions = await client.query('SELECT id, token, expires_at, factor_method, factor_verified_at FROM public.session WHERE user_id=$1 ORDER BY id', [person.user.id]);
    return { ...state, enabled: account.rows[0].two_factor_enabled, authenticatorVersion: account.rows[0].authenticator_version, sessions: sessions.rows };
  }

  async function setup(verified = false) {
    const person = await seed();
    await enable(person);
    if (verified) await verifyEnrollment(person);
    await acknowledge(person.user.id);
    return person;
  }

  async function codeFor(person) {
    const saved = await snapshot(person.user.id);
    const secret = await symmetricDecrypt({ key: context.secretConfig, data: saved.factors[0].secret });
    return createOTP(secret).totp();
  }

  const disable = (jar, direct = false) => ({ endpoint: '/two-factor/disable', body: { password }, jar, ...(direct && { directMethod: 'disableTwoFactor' }) });
  const verify = (jar, code, direct = false) => ({ endpoint: '/two-factor/verify-totp', body: { code }, jar, ...(direct && { directMethod: 'verifyTOTP' }) });
  const writesBatch = (sql) => /\bupdate\s+"user"\s+set\b/i.test(sql) && sql.includes('"recovery_codes_version"');
  const deletesFactor = (sql) => /^delete\s+from\s+"two_factor"/i.test(sql);
  const readsFactor = (sql) => /^select\b/i.test(sql) && /\bfrom\s+"two_factor"/i.test(sql);

  function runAttempt({ endpoint, body, jar, query, directMethod }) {
    const observedPids = new Set();
    const attempt = raceRequest.run({ async query(details, run) {
      observedPids.add(details.processId);
      return query ? query(details, run) : run();
    } }, () => request(endpoint, body, jar, {}, directMethod));
    return { attempt, observedPids };
  }

  async function runContended({ pauseAfter, winner, contender }) {
    const reachedPause = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let paused = false;
    let contenderAttempt;
    const winnerAttempt = runAttempt({ ...winner, async query(details, run) {
      const result = await run();
      if (!paused && pauseAfter(details.sql)) {
        paused = true;
        reachedPause.resolve(details.processId);
        await resume.promise;
      }
      return result;
    } });
    try {
      const winnerPid = await deadline(Promise.race([
        reachedPause.promise,
        winnerAttempt.attempt.then(() => assert.fail('Winner completed before the intended SQL pause')),
      ]), 'Winner never reached the intended SQL pause');
      contenderAttempt = runAttempt(contender);
      const polling = new AbortController();
      const observeBlock = async () => {
        while (!polling.signal.aborted) {
          for (const pid of contenderAttempt.observedPids) {
            if (pid === winnerPid) continue;
            const result = await client.query('SELECT $1 = ANY(pg_blocking_pids($2)) AS blocked', [winnerPid, pid]);
            if (result.rows[0].blocked) return true;
          }
          await delay(10, undefined, { signal: polling.signal }).catch(() => {});
        }
      };
      try {
        await deadline(Promise.race([
          observeBlock(),
          contenderAttempt.attempt.then(() => assert.fail('Contender completed without an independent lock wait')),
        ]), 'PostgreSQL did not report distinct blocked backends');
      } finally {
        polling.abort();
      }
    } finally {
      resume.resolve();
      await Promise.allSettled([winnerAttempt.attempt, contenderAttempt?.attempt]);
    }
    return Promise.all([winnerAttempt.attempt, contenderAttempt.attempt]);
  }

  async function assertDisabled(person, before, jar) {
    const after = await stateFor(person);
    assert.equal(after.enabled, false);
    assert.equal(after.authenticatorVersion, null);
    assert.equal(after.factors.length, 0, 'Authenticator and encrypted recovery batch must be gone');
    assert.equal(after.user.recovery_codes_version, null);
    assert.equal(after.user.recovery_codes_acknowledged_version, null);
    assert.equal(after.sessions.length, 1, 'Removal rotates the initiating session exactly once');
    assert.notEqual(after.sessions[0].id, before.sessions[0].id);
    assert.equal(after.sessions[0].factor_method, null);
    assert.equal(after.sessions[0].factor_verified_at, null);
    assert(after.sessions[0].expires_at <= before.sessions[0].expires_at, 'Removal cannot restart the eight-hour window');
    const resolved = await request('/get-session', undefined, jar);
    assert.equal(resolved.data?.session?.id, after.sessions[0].id, 'Published cookie must point to the committed replacement');
    return after;
  }

  await check('pending-setup cancellation commits factor deletion, version clearing and a replacement session without factor proof', async () => {
    const person = await setup();
    const before = await stateFor(person);
    assert.equal(before.sessions[0].factor_method, null);
    const result = await request('/two-factor/disable', { password }, person.jar);
    assert.equal(result.status, 200);
    assert.equal(result.data.status, true);
    await assertDisabled(person, before, person.jar);
  });

  for (const direct of [false, true]) await check(`active removal is forbidden despite fresh TOTP proof and correct password (${direct ? 'direct API' : 'HTTP handler'})`, async () => {
    const person = await setup(true);
    const before = await stateFor(person);
    assert.equal(before.sessions[0].factor_method, 'totp');
    assert(before.sessions[0].factor_verified_at > new Date(Date.now() - 60_000));
    const writes = [];
    const result = await runAttempt({ ...disable(person.jar, direct), query(details, run) {
      if (/^(insert|update|delete)\b/i.test(details.sql)) writes.push(details.sql);
      return run();
    } }).attempt;
    assert.equal(result.status, 403);
    assert.equal(result.data.code, 'AUTHENTICATOR_REPLACEMENT_REQUIRED');
    assert.equal(result.headers.getSetCookie().length, 0);
    assert.equal(writes.length, 0, 'Active denial must precede native mutation');
    assert.deepEqual(await stateFor(person), before);
  });

  await check('disable wins the account lock and stale signed-in verification cannot restore the deleted authenticator', async () => {
    const person = await setup();
    const before = await stateFor(person);
    const oldTab = copyJar(person.jar);
    const code = await codeFor(person);
    const [removed, staleVerification] = await runContended({
      pauseAfter: deletesFactor,
      winner: disable(person.jar, true),
      contender: verify(oldTab, code),
    });
    assert.equal(removed.status, 200);
    assert.equal(staleVerification.status, 401);
    assert.equal(staleVerification.headers.getSetCookie().length, 0);
    await assertDisabled(person, before, person.jar);
    return { postgresConfirmedIndependentLockWait: true, staleVerificationStatus: staleVerification.status, disableEntry: 'direct Better Auth API' };
  });

  await check('verification wins the account lock and disable rejects its now-revoked original session', async () => {
    const person = await setup();
    const before = await stateFor(person);
    const oldTab = copyJar(person.jar);
    const [verified, staleDisable] = await runContended({
      pauseAfter: readsFactor,
      winner: verify(person.jar, await codeFor(person), true),
      contender: disable(oldTab),
    });
    assert.equal(verified.status, 200);
    assert.equal(staleDisable.status, 401);
    assert.equal(staleDisable.headers.getSetCookie().length, 0);
    const after = await stateFor(person);
    assert.equal(after.enabled, true);
    assert.equal(after.factors[0].verified, true);
    assert.equal(after.factors[0].secret, before.factors[0].secret);
    assert.equal(after.user.recovery_codes_version, before.user.recovery_codes_version);
    assert.equal(after.user.recovery_codes_acknowledged_version, before.user.recovery_codes_acknowledged_version);
    assert.equal(after.sessions.length, 1);
    assert.equal(after.sessions[0].factor_method, 'totp');
    return { postgresConfirmedIndependentLockWait: true, staleDisableStatus: staleDisable.status, disableEntry: 'in-process HTTP handler' };
  });

  for (const disableFirst of [true, false]) await check(`independent valid sessions: ${disableFirst ? 'cancellation wins and verification finds no authenticator' : 'verification wins and cancellation cannot remove the now-active factor'}`, async () => {
    const person = await setup();
    const secondSignIn = await request('/sign-in/email', { email: person.user.email, password });
    assert.equal(secondSignIn.status, 200);
    assert(!secondSignIn.data.twoFactorRedirect, 'Pending enrollment allows a second baseline session');
    const before = await stateFor(person);
    assert.equal(before.sessions.length, 2);
    const firstSession = await request('/get-session', undefined, person.jar);
    const secondSession = await request('/get-session', undefined, secondSignIn.jar);
    assert.notEqual(firstSession.data.session.id, secondSession.data.session.id);
    const [first, second] = await runContended({
      pauseAfter: disableFirst ? deletesFactor : readsFactor,
      winner: disableFirst ? disable(person.jar) : verify(person.jar, await codeFor(person)),
      contender: disableFirst ? verify(secondSignIn.jar, await codeFor(person), true) : disable(secondSignIn.jar, true),
    });
    assert.equal(first.status, 200);
    if (disableFirst) {
      assert.equal(second.status, 400);
      assert.equal(second.data.code, 'TOTP_NOT_ENABLED');
      assert.equal(second.headers.getSetCookie().length, 0);
    } else {
      assert.equal(second.status, 403);
      assert.equal(second.data.code, 'AUTHENTICATOR_REPLACEMENT_REQUIRED');
      assert.equal(second.headers.getSetCookie().length, 0);
    }
    const after = await stateFor(person);
    assert.equal(after.sessions.length, 2, 'Only the winning operation rotates its initiating session');
    if (disableFirst) {
      assert.equal(after.enabled, false);
      assert.equal(after.authenticatorVersion, null);
      assert.equal(after.factors.length, 0);
      assert.equal(after.user.recovery_codes_version, null);
      assert.equal(after.user.recovery_codes_acknowledged_version, null);
      const removedSession = await request('/get-session', undefined, person.jar);
      assert(removedSession.data?.session, 'Cancellation returns a committed baseline session');
      assert.equal(removedSession.data.session.factorMethod, null);
      assert.equal(removedSession.data.session.factorVerifiedAt, null);
    } else {
      assert.equal(after.enabled, true);
      assert.equal(after.authenticatorVersion, before.authenticatorVersion);
      assert.equal(after.factors[0].verified, true);
      assert.equal(after.factors[0].secret, before.factors[0].secret);
      assert.equal(after.factors[0].backup_codes, before.factors[0].backup_codes);
      assert.equal(after.user.recovery_codes_version, before.user.recovery_codes_version);
      assert.equal(after.user.recovery_codes_acknowledged_version, before.user.recovery_codes_acknowledged_version);
      assert(after.sessions.some((session) => session.factor_method === 'totp'));
      assert(after.sessions.some((session) => session.id === secondSession.data.session.id && session.factor_method === null));
    }
    return { postgresConfirmedIndependentLockWait: true, finalVerificationStatus: disableFirst ? second.status : first.status };
  });

  await check('an account without an authenticator cannot use disable to rotate a session or race initial setup', async () => {
    const person = await seed();
    const before = await stateFor(person);
    const result = await request('/two-factor/disable', { password }, person.jar);
    assert.equal(result.status, 400);
    assert.equal(result.data.code, 'TOTP_NOT_ENABLED');
    assert.equal(result.headers.getSetCookie().length, 0);
    assert.deepEqual(await stateFor(person), before);
    await enable(person);
  });

  await check('duplicate disable with the same session commits only once and rejects the queued stale request', async () => {
    const person = await setup();
    const before = await stateFor(person);
    const oldTab = copyJar(person.jar);
    const [removed, duplicate] = await runContended({ pauseAfter: deletesFactor, winner: disable(person.jar), contender: disable(oldTab, true) });
    assert.equal(removed.status, 200);
    assert.equal(duplicate.status, 401);
    assert.equal(duplicate.headers.getSetCookie().length, 0);
    await assertDisabled(person, before, person.jar);
    return { postgresConfirmedIndependentLockWait: true };
  });

  await check('ambiguous duplicate authenticators fail closed without removing either factor', async () => {
    const person = await setup(true);
    await client.query("INSERT INTO public.two_factor(id,secret,backup_codes,user_id,verified) SELECT id || '-duplicate',secret,backup_codes,user_id,verified FROM public.two_factor WHERE user_id=$1", [person.user.id]);
    const before = await stateFor(person);
    assert.equal(before.factors.length, 2);
    const result = await request('/two-factor/disable', { password }, person.jar);
    assert.equal(result.status, 409);
    assert.equal(result.data.code, 'AUTHENTICATOR_STATE_CHANGED');
    assert.equal(result.headers.getSetCookie().length, 0);
    assert.deepEqual(await stateFor(person), before);
  });

  await check('an expired signed session cannot remove its authenticator or refresh its login window', async () => {
    const person = await setup(true);
    await client.query("UPDATE public.session SET expires_at=clock_timestamp()-interval '1 second' WHERE user_id=$1", [person.user.id]);
    const before = await stateFor(person);
    const result = await request('/two-factor/disable', { password }, person.jar);
    assert.equal(result.status, 401);
    assert.equal(result.headers.getSetCookie().length, 0);
    assert.deepEqual(await stateFor(person), before);
  });

  await check('disable wins before pending setup replacement and the losing setup reveals no new batch', async () => {
    const person = await setup();
    const before = await stateFor(person);
    const oldTab = copyJar(person.jar);
    const [removed, staleSetup] = await runContended({
      pauseAfter: deletesFactor,
      winner: disable(person.jar),
      contender: { endpoint: '/two-factor/enable', body: { password }, jar: oldTab },
    });
    assert.equal(removed.status, 200);
    assert([400, 401, 409].includes(staleSetup.status));
    assert(!Object.hasOwn(staleSetup.data, 'backupCodes'));
    assert(!Object.hasOwn(staleSetup.data, 'totpURI'));
    await assertDisabled(person, before, person.jar);
    return { postgresConfirmedIndependentLockWait: true, staleSetupStatus: staleSetup.status };
  });

  await check('pending setup replacement wins before disable and removal atomically clears that committed batch', async () => {
    const person = await setup();
    const before = await stateFor(person);
    const oldTab = copyJar(person.jar);
    const [replaced, removed] = await runContended({
      pauseAfter: writesBatch,
      winner: { endpoint: '/two-factor/enable', body: { password }, jar: person.jar },
      contender: disable(oldTab),
    });
    assert.equal(replaced.status, 200);
    assert.equal(removed.status, 200);
    await assertDisabled(person, before, oldTab);
    return { postgresConfirmedIndependentLockWait: true };
  });

  for (const disableFirst of [true, false]) await check(`active removal is denied ${disableFirst ? 'before queued recovery-code regeneration' : 'after winning recovery-code regeneration'}`, async () => {
    const person = await setup(true);
    const before = await stateFor(person);
    const oldTab = copyJar(person.jar);
    const regenerate = { endpoint: '/two-factor/generate-backup-codes', body: { password }, jar: oldTab };
    const [first, second] = await runContended({
      pauseAfter: disableFirst ? readsFactor : writesBatch,
      winner: disableFirst ? disable(person.jar) : regenerate,
      contender: disableFirst ? regenerate : disable(person.jar),
    });
    const denied = disableFirst ? first : second;
    const regenerated = disableFirst ? second : first;
    assert.equal(denied.status, 403);
    assert.equal(denied.data.code, 'AUTHENTICATOR_REPLACEMENT_REQUIRED');
    assert.equal(denied.headers.getSetCookie().length, 0);
    assert.equal(regenerated.status, 200, JSON.stringify(regenerated.data));
    const after = await stateFor(person);
    assert.equal(after.enabled, true);
    assert.equal(after.authenticatorVersion, before.authenticatorVersion);
    assert.equal(after.factors.length, 1);
    assert.equal(after.factors[0].verified, true);
    assert.equal(after.factors[0].id, before.factors[0].id);
    assert.equal(after.factors[0].secret, before.factors[0].secret);
    assert.notEqual(after.factors[0].backup_codes, before.factors[0].backup_codes);
    assert.notEqual(after.user.recovery_codes_version, before.user.recovery_codes_version);
    assert.equal(after.user.recovery_codes_acknowledged_version, null);
    assert.deepEqual(after.sessions, before.sessions);
    return { postgresConfirmedIndependentLockWait: true };
  });

  for (const [label, shouldFail] of [
    ['factor deletion', deletesFactor],
    ['recovery-code metadata clearing', writesBatch],
    ['session creation', (sql) => /^insert into "session"/i.test(sql)],
    ['original-session deletion', (sql) => /^delete from "session"/i.test(sql)],
  ]) await check(`failure during ${label} rolls back the whole disable operation and publishes no cookie`, async () => {
    const person = await setup();
    const before = await stateFor(person);
    let injected = false;
    const failed = await runAttempt({ ...disable(person.jar), query(details, run) {
      if (!injected && shouldFail(details.sql)) {
        injected = true;
        return Promise.reject(new Error('Synthetic disable write error; keep this private'));
      }
      return run();
    } }).attempt;
    assert.equal(injected, true, `Fixture must fail the actual ${label} query`);
    assert.equal(failed.status, 500);
    assert(!JSON.stringify(failed.data).includes('Synthetic disable write error'));
    assert.equal(failed.headers.getSetCookie().length, 0);
    assert.deepEqual(await stateFor(person), before);
    const retry = await request('/two-factor/disable', { password }, person.jar);
    assert.equal(retry.status, 200);
    await assertDisabled(person, before, person.jar);
  });

  for (const [label, body, unauthenticated] of [
    ['missing password', {}, false],
    ['incorrect password', { password: 'Wrong-synthetic-password' }, false],
    ['missing session', { password }, true],
  ]) await check(`${label} prevents disable without changing account, factor, batch or session state`, async () => {
    const person = await setup();
    const before = await stateFor(person);
    const result = await request('/two-factor/disable', body, unauthenticated ? undefined : person.jar);
    assert([400, 401, 422].includes(result.status));
    assert.equal(result.headers.getSetCookie().length, 0);
    assert.deepEqual(await stateFor(person), before);
  });

  for (const [label, sql] of [
    ['missing generation', 'UPDATE public."user" SET authenticator_version=NULL WHERE id=$1'],
    ['empty generation', "UPDATE public.\"user\" SET authenticator_version='' WHERE id=$1"],
    ['whitespace generation', "UPDATE public.\"user\" SET authenticator_version='   ' WHERE id=$1"],
    ['unknown account flag', 'UPDATE public."user" SET two_factor_enabled=NULL WHERE id=$1'],
    ['unknown factor flag', 'UPDATE public.two_factor SET verified=NULL WHERE user_id=$1'],
    ['enabled account with pending factor', 'UPDATE public."user" SET two_factor_enabled=true WHERE id=$1'],
    ['disabled account with verified factor', 'UPDATE public.two_factor SET verified=true WHERE user_id=$1'],
  ]) await check(`inconsistent pending state (${label}) fails closed without writes or cookies`, async () => {
    const person = await setup();
    await client.query(sql, [person.user.id]);
    const before = await stateFor(person);
    const result = await request('/two-factor/disable', { password }, person.jar);
    assert.equal(result.status, 409);
    assert.equal(result.data.code, 'AUTHENTICATOR_STATE_CHANGED');
    assert.equal(result.headers.getSetCookie().length, 0);
    assert.deepEqual(await stateFor(person), before);
  });
}
