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

export async function checkAuthenticatorRaces({ check, client, context, raceRequest, request, seed, enable, snapshot, CookieJar, createOTP, symmetricDecrypt, password }) {
  async function stateFor(person) {
    const state = await snapshot(person.user.id);
    const account = await client.query('SELECT two_factor_enabled FROM public."user" WHERE id = $1', [person.user.id]);
    const sessions = await client.query('SELECT id, factor_method, (factor_verified_at IS NOT NULL) AS evidenced FROM public.session WHERE user_id = $1 ORDER BY id', [person.user.id]);
    assert.equal(state.factors.length, 1, 'Fixture account must have one authenticator');
    return { ...state, enabled: account.rows[0].two_factor_enabled, sessions: sessions.rows };
  }

  async function otpFor(factor) {
    const secret = await symmetricDecrypt({ key: context.secretConfig, data: factor.secret });
    return createOTP(secret);
  }

  function separateTab(jar) {
    const duplicate = new CookieJar();
    duplicate.values = new Map(jar.values);
    return duplicate;
  }

  function runAttempt({ endpoint, body, jar, query, directMethod }) {
    const observedPids = new Set();
    const attempt = raceRequest.run({
      async query(details, run) {
        observedPids.add(details.processId);
        return query ? query(details, run) : run();
      },
    }, () => request(endpoint, body, jar, {}, directMethod));
    return { attempt, observedPids };
  }

  // Pause after the database really executed the winning statement, while
  // its transaction is still open and its locks have not been released.
  async function runContended({ pauseAfter, winner, contender }) {
    const reachedPause = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let paused = false;
    let contenderAttempt;
    const winnerAttempt = runAttempt({ ...winner, async query(details, run) {
      const result = await (winner.query ? winner.query(details, run) : run());
      if (!paused && pauseAfter(details.sql)) {
        paused = true;
        reachedPause.resolve(details);
        await resume.promise;
      }
      return result;
    } });
    try {
      const details = await deadline(Promise.race([
        reachedPause.promise,
        winnerAttempt.attempt.then(() => assert.fail('Winner completed before the intended SQL pause')),
      ]), 'Winner never reached the intended SQL pause');
      const winnerPid = details.processId;
      contenderAttempt = runAttempt(typeof contender === 'function' ? await contender(details) : contender);
      const observeBlock = async (signal) => {
        while (!signal.aborted) {
          for (const pid of contenderAttempt.observedPids) {
            if (pid === winnerPid) continue;
            const result = await client.query('SELECT $1 = ANY(pg_blocking_pids($2)) AS blocked', [winnerPid, pid]);
            if (result.rows[0].blocked) return true;
          }
          await delay(10, undefined, { signal }).catch(() => {});
        }
      };
      const polling = new AbortController();
      try {
        await deadline(Promise.race([
          observeBlock(polling.signal),
          contenderAttempt.attempt.then(() => assert.fail('Contender completed without waiting for the winning transaction')),
        ]), 'PostgreSQL did not report a lock wait between the two backends');
      } finally {
        polling.abort();
      }
    } finally {
      resume.resolve();
      // Drain both in-flight handlers even after an assertion, so pool cleanup
      // does not remove the fixture while either operation is still running.
      await Promise.allSettled([winnerAttempt.attempt, contenderAttempt?.attempt]);
    }
    return Promise.all([winnerAttempt.attempt, contenderAttempt.attempt]);
  }

  function replacement(jar) {
    return { endpoint: '/two-factor/enable', body: { password }, jar };
  }

  function verification(jar, code, direct = false) {
    return { endpoint: '/two-factor/verify-totp', body: { code }, jar, ...(direct && { directMethod: 'verifyTOTP' }) };
  }

  async function assertVerifiedSession(person, before, jar) {
    const after = await stateFor(person);
    assert.equal(after.enabled, true, 'Account must show authenticator enabled');
    assert.equal(after.factors[0].verified, true, 'Authenticator row must show verified');
    assert.equal(after.sessions.length, 1, 'Exactly one rotated session must survive');
    assert(after.sessions[0].id !== before.sessions[0].id, 'Original session must be replaced');
    assert.equal(after.sessions[0].factor_method, 'totp');
    assert.equal(after.sessions[0].evidenced, true);
    const resolved = await request('/get-session', undefined, jar);
    assert.equal(resolved.status, 200);
    assert(resolved.data?.session?.id === after.sessions[0].id, 'Winning cookie must point to the evidenced session');
    return after;
  }

  const writesFactor = (sql) => /\bupdate\s+"two_factor"\s+set\b/i.test(sql);
  const writesSessionProof = (sql) => /\bupdate\s+"session"\s+set\b/i.test(sql) && sql.includes('"factor_verified_at"');
  const readsFactor = (sql) => /^select\b/i.test(sql) && /\bfrom\s+"two_factor"/i.test(sql);

  await check('replacement wins the user row lock; a code from the replaced setup cannot enable MFA or rotate the session', async () => {
    const person = await seed();
    await enable(person);
    const before = await stateFor(person);
    const originalOtp = await otpFor(before.factors[0]);
    const previousTab = separateTab(person.jar);
    let staleCode;
    const [replacementResult, staleVerification] = await runContended({
      pauseAfter: (sql) => writesFactor(sql) && sql.includes('"backup_codes"'),
      winner: replacement(person.jar),
      async contender({ sql, values }) {
        const bindIndex = sql.match(/"secret"\s*=\s*\$(\d+)/i)?.[1];
        assert(bindIndex, 'Replacement SQL must carry a freshly encrypted secret');
        const candidateOtp = await otpFor({ secret: values[Number(bindIndex) - 1] });
        const currentCounter = Math.floor(Date.now() / 30_000);
        // Use a code from the old secret that is valid now and for the next
        // few seconds, but outside the new secret's expanded ±2 window.
        for (const counter of [currentCounter, currentCounter + 1]) {
          const code = await originalOtp.hotp(counter);
          if (!(await candidateOtp.verify(code, { window: 2 }))) { staleCode = code; break; }
        }
        assert(staleCode, 'Fixture could not choose distinct current authenticator codes');
        return verification(previousTab, staleCode, true);
      },
    });
    assert.equal(replacementResult.status, 200);
    assert(replacementResult.data.backupCodes?.length === 10);
    assert([400, 401, 409].includes(staleVerification.status), 'Stale verification must return a controlled client error');
    assert.equal(staleVerification.headers.getSetCookie().length, 0, 'Stale verification must not issue a new cookie');
    const pending = await stateFor(person);
    assert.equal(pending.enabled, false);
    assert.equal(pending.factors[0].verified, false);
    assert(pending.factors[0].id === before.factors[0].id, 'Replacement retains the row identity; it changes its secret');
    assert(pending.factors[0].secret !== before.factors[0].secret, 'Replacement must have a new stored secret');
    assert(pending.user.recovery_codes_version !== before.user.recovery_codes_version, 'Replacement must persist a new batch');
    assert.equal(pending.user.recovery_codes_version, replacementResult.data.recoveryCodesVersion);
    assert.equal(pending.user.recovery_codes_acknowledged_version, null);
    assert(JSON.stringify(pending.sessions) === JSON.stringify(before.sessions), 'Stale verification must preserve the original session and its evidence');
    const currentOtp = await otpFor(pending.factors[0]);
    assert.equal(await currentOtp.verify(staleCode), false, 'The submitted code must be invalid for the committed replacement secret');
    const verified = await request('/two-factor/verify-totp', { code: await currentOtp.totp() }, person.jar);
    assert.equal(verified.status, 200, 'The newly issued authenticator must still verify');
    const after = await assertVerifiedSession(person, pending, person.jar);
    assert.equal(after.user.recovery_codes_version, pending.user.recovery_codes_version);
    return { postgresConfirmedIndependentLockWait: true, staleVerificationStatus: staleVerification.status, verificationEntry: 'direct Better Auth API' };
  });

  await check('verification wins the user row lock; stale setup cannot replace the verified secret or recovery batch', async () => {
    const person = await seed();
    await enable(person);
    const before = await stateFor(person);
    const currentOtp = await otpFor(before.factors[0]);
    const previousTab = separateTab(person.jar);
    let proofWrites = 0;
    const [verified, staleReplacement] = await runContended({
      pauseAfter: readsFactor,
      winner: { ...verification(person.jar, await currentOtp.totp()), query(details, run) {
        if (writesSessionProof(details.sql)) proofWrites++;
        return run();
      } },
      contender: replacement(previousTab),
    });
    assert.equal(verified.status, 200);
    assert.equal(proofWrites, 1, 'Transactional proof and the after hook must not write duplicate evidence');
    assert([400, 401, 409].includes(staleReplacement.status), 'Stale setup must return a controlled client error');
    assert(!Object.hasOwn(staleReplacement.data, 'backupCodes') && !Object.hasOwn(staleReplacement.data, 'totpURI'), 'Losing setup must not reveal credentials');
    const after = await assertVerifiedSession(person, before, person.jar);
    assert(after.factors[0].id === before.factors[0].id && after.factors[0].secret === before.factors[0].secret && after.factors[0].backup_codes === before.factors[0].backup_codes, 'Successful verification must preserve the original authenticator and recovery batch');
    assert.equal(after.user.recovery_codes_version, before.user.recovery_codes_version);
    assert.equal(after.user.recovery_codes_acknowledged_version, null);
    return { postgresConfirmedIndependentLockWait: true, staleReplacementStatus: staleReplacement.status, verificationEntry: 'in-process HTTP handler', proofWrites };
  });

  await check('two verifications of the same signed session can rotate it only once', async () => {
    const person = await seed();
    await enable(person);
    const before = await stateFor(person);
    const otp = await otpFor(before.factors[0]);
    const code = await otp.totp();
    const previousTab = separateTab(person.jar);
    const [winner, staleSession] = await runContended({
      pauseAfter: readsFactor,
      winner: verification(person.jar, code),
      contender: verification(previousTab, code, true),
    });
    assert.equal(winner.status, 200);
    assert.equal(staleSession.status, 401);
    assert.equal(staleSession.data.code, 'AUTHENTICATOR_SESSION_CHANGED');
    assert.equal(staleSession.headers.getSetCookie().length, 0, 'Rejected verification must not replace the session cookie');
    await assertVerifiedSession(person, before, person.jar);
    return { postgresConfirmedIndependentLockWait: true };
  });

  async function checkEnrollmentRollback(shouldFail, label) {
    const person = await seed();
    await enable(person);
    const before = await stateFor(person);
    const otp = await otpFor(before.factors[0]);
    let injected = false;
    const attempt = runAttempt({ ...verification(person.jar, await otp.totp()), query(details, run) {
      if (!injected && shouldFail(details.sql)) {
        injected = true;
        return Promise.reject(new Error('Synthetic enrollment failure; never return this detail'));
      }
      return run();
    } });
    const failed = await attempt.attempt;
    assert.equal(injected, true, `Failure must occur during the actual ${label} write`);
    assert.equal(failed.status, 500);
    assert(!JSON.stringify(failed.data).includes('Synthetic enrollment failure'), 'Internal error detail must stay private');
    assert.equal(failed.headers.getSetCookie().length, 0, 'Rolled-back session must not be sent to the browser');
    assert(JSON.stringify(await stateFor(person)) === JSON.stringify(before), 'Every persisted account, authenticator and session field must roll back');
    const retry = await request('/two-factor/verify-totp', { code: await otp.totp() }, person.jar);
    assert.equal(retry.status, 200, 'Existing setup and session must remain usable after rollback');
    await assertVerifiedSession(person, before, person.jar);
  }

  await check('an authenticator write failure rolls back enrollment flag, session rotation, and factor state', () => checkEnrollmentRollback(
    (sql) => writesFactor(sql) && sql.includes('"verified"'), 'authenticator',
  ));

  await check('a session proof write failure also rolls back every enrollment change and cookie', () => checkEnrollmentRollback(
    writesSessionProof, 'session proof',
  ));

  await check('ordinary TOTP sign-in persists both failure counters and records proof after a successful retry', async () => {
    const person = await seed();
    await enable(person);
    const oldSession = separateTab(person.jar);
    const pending = await stateFor(person);
    const otp = await otpFor(pending.factors[0]);
    const enrollment = await request('/two-factor/verify-totp', { code: await otp.totp() }, person.jar);
    assert.equal(enrollment.status, 200);
    const enrolled = await assertVerifiedSession(person, pending, person.jar);
    const signIn = await request('/sign-in/email', { email: person.user.email, password });
    assert.equal(signIn.status, 200);
    assert.equal(signIn.data.twoFactorRedirect, true);
    assert.deepEqual(signIn.data.twoFactorMethods, ['totp']);
    // A stale signed session and a valid pending sign-in challenge can
    // coexist in the same browser. Only the latter should be used here.
    const challengeJar = oldSession;
    for (const [name, value] of signIn.jar.values) challengeJar.values.set(name, value);
    assert(challengeJar.values.size > signIn.jar.values.size, 'Fixture must retain a stale signed cookie alongside the challenge');
    const challenge = await client.query("SELECT identifier FROM public.verification WHERE value=$1 AND identifier LIKE '2fa-%'", [person.user.id]);
    assert.equal(challenge.rowCount, 1, 'The sign-in must produce one pending challenge');
    const attemptsIdentifier = `2fa-attempts-${challenge.rows[0].identifier}`;
    const counters = async () => {
      const attempts = await client.query('SELECT value FROM public.verification WHERE identifier=$1', [attemptsIdentifier]);
      const account = await client.query('SELECT failed_verification_count FROM public.two_factor WHERE user_id=$1', [person.user.id]);
      return [attempts.rows[0]?.value, account.rows[0].failed_verification_count];
    };
    assert.deepEqual(await counters(), ['0', 0]);
    // Choose an invalid code using the library itself; a fixed guess could
    // randomly equal one of the currently accepted time windows.
    let badCode;
    for (const candidate of ['000000', '111111', '222222', '333333']) {
      if (!(await otp.verify(candidate))) { badCode = candidate; break; }
    }
    assert(badCode, 'Fixture must supply an invalid OTP');
    for (const count of [1, 2]) {
      const wrong = await request('/two-factor/verify-totp', { code: badCode }, challengeJar);
      assert.equal(wrong.status, 401);
      assert.equal(wrong.data.code, 'INVALID_CODE');
      assert.deepEqual(await counters(), [String(count), count], 'Both rate-control counters must survive an invalid code');
      const current = await stateFor(person);
      assert(JSON.stringify(current.sessions) === JSON.stringify(enrolled.sessions), 'Invalid attempts must not create a session');
    }
    const success = await request('/two-factor/verify-totp', { code: await otp.totp() }, challengeJar);
    assert.equal(success.status, 200);
    const signedIn = await request('/get-session', undefined, challengeJar);
    assert.equal(signedIn.status, 200);
    const after = await stateFor(person);
    assert.equal(after.sessions.length, 2, 'Successful challenge creates one new session');
    const proof = after.sessions.find(({ id }) => id === signedIn.data?.session?.id);
    assert(proof && proof.id !== enrolled.sessions[0].id, 'Challenge cookie must resolve to the new session');
    assert.equal(proof.factor_method, 'totp');
    assert.equal(proof.evidenced, true);
    assert.equal((await counters())[1], 0, 'Successful challenge resets the account failure count');
    assert.equal((await client.query('SELECT 1 FROM public.verification WHERE identifier=$1', [challenge.rows[0].identifier])).rowCount, 0, 'Successful challenge must be consumed');
  });
}
