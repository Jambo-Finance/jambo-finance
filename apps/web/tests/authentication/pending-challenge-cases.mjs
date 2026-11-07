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

export async function checkPendingChallenges({ check, client, context, raceRequest, request, seed, enable, snapshot, CookieJar, createOTP, symmetricDecrypt, password, verifyEnrollment }) {
  function copyJar(jar) {
    const copied = new CookieJar();
    copied.values = new Map(jar.values);
    return copied;
  }
  async function setup() {
    const person = await seed();
    const generated = await enable(person);
    const staleSession = copyJar(person.jar);
    await verifyEnrollment(person);
    const saved = await snapshot(person.user.id);
    const secret = await symmetricDecrypt({ key: context.secretConfig, data: saved.factors[0].secret });
    return { ...person, codes: generated.data.backupCodes, otp: createOTP(secret), staleSession };
  }
  async function challenge(person) {
    const signedIn = await request('/sign-in/email', { email: person.user.email, password });
    assert.equal(signedIn.status, 200);
    assert.equal(signedIn.data.twoFactorRedirect, true);
    const rows = (await client.query("SELECT identifier, value, expires_at FROM public.verification WHERE value=$1 AND identifier LIKE '2fa-%' ORDER BY created_at DESC, id DESC", [person.user.id])).rows;
    assert(rows.length);
    // The identifier is also present, URL encoded, in the signed cookie.
    const matching = rows.find((row) => [...signedIn.jar.values.values()].some((value) => decodeURIComponent(value).startsWith(row.identifier + '.')));
    assert(matching, 'The pending cookie must point to its library-owned challenge');
    return { ...matching, jar: signedIn.jar };
  }
  async function stateFor(person, pending) {
    const saved = await snapshot(person.user.id);
    const account = (await client.query('SELECT two_factor_enabled FROM public."user" WHERE id=$1', [person.user.id])).rows[0];
    const sessions = (await client.query('SELECT id, token, factor_method, factor_verified_at, expires_at FROM public.session WHERE user_id=$1 ORDER BY id', [person.user.id])).rows;
    const factors = (await client.query('SELECT id, secret, backup_codes, verified, failed_verification_count, locked_until FROM public.two_factor WHERE user_id=$1 ORDER BY id', [person.user.id])).rows;
    const verification = pending ? (await client.query('SELECT identifier, value, expires_at FROM public.verification WHERE identifier=ANY($1) ORDER BY identifier', [[pending.identifier, '2fa-attempts-' + pending.identifier]])).rows : [];
    return { ...saved, enabled: account.two_factor_enabled, sessions, factors, verification };
  }
  function verification(method, person, pending, direct = false, extra = {}) {
    return {
      endpoint: method === 'totp' ? '/two-factor/verify-totp' : '/two-factor/verify-backup-code',
      body: { code: method === 'totp' ? undefined : person.codes[0], ...extra },
      jar: pending.jar,
      ...(direct && { directMethod: method === 'totp' ? 'verifyTOTP' : 'verifyBackupCode' }),
    };
  }
  async function verifyInput(method, person, pending, direct = false, extra = {}) {
    const input = verification(method, person, pending, direct, extra);
    if (method === 'totp') input.body.code = await person.otp.totp();
    return input;
  }
  const disable = (person, direct = false) => ({ endpoint: '/two-factor/disable', body: { password }, jar: person.jar, ...(direct && { directMethod: 'disableTwoFactor' }) });
  const readsFactor = (sql) => /^select\b/i.test(sql) && /\bfrom\s+"two_factor"/i.test(sql);
  const insertsSession = (sql) => /^insert\s+into\s+"session"/i.test(sql);
  const writesProof = (sql) => /^update\s+"session"\s+set/i.test(sql) && sql.includes('"factor_method"');
  const writesCodes = (sql) => /^update\s+"two_factor"\s+set/i.test(sql) && sql.includes('"backup_codes"');
  function runAttempt({ endpoint, body, jar, directMethod, query }) {
    const observedPids = new Set();
    const attempt = raceRequest.run({ async query(details, run) {
      observedPids.add(details.processId);
      return query ? query(details, run) : run();
    } }, () => request(endpoint, body, jar, {}, directMethod));
    return { attempt, observedPids };
  }
  async function runContended({ pauseAfter, winner, contender }) {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let paused = false;
    let other;
    const first = runAttempt({ ...winner, async query(details, run) {
      const result = await run();
      if (!paused && pauseAfter(details.sql)) {
        paused = true;
        entered.resolve(details.processId);
        await resume.promise;
      }
      return result;
    } });
    try {
      const winnerPid = await deadline(Promise.race([entered.promise, first.attempt.then(() => assert.fail('Winner completed before SQL pause'))]), 'Winner did not reach SQL pause');
      other = runAttempt(contender);
      const polling = new AbortController();
      try {
        await deadline(Promise.race([
          (async () => {
            while (!polling.signal.aborted) {
              for (const pid of other.observedPids) {
                if (pid === winnerPid) continue;
                if ((await client.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [winnerPid, pid])).rows[0].blocked) return;
              }
              await delay(10, undefined, { signal: polling.signal }).catch(() => {});
            }
          })(),
          other.attempt.then(() => assert.fail('Contender did not wait for the account lock')),
        ]), 'PostgreSQL did not report independent blocked backends');
      } finally { polling.abort(); }
    } finally {
      resume.resolve();
      await Promise.allSettled([first.attempt, other?.attempt]);
    }
    return Promise.all([first.attempt, other.attempt]);
  }
  async function assertProof(person, pending, result, method, originalCount = 1) {
    assert.equal(result.status, 200, JSON.stringify(result.data));
    const resolved = await request('/get-session', undefined, result.jar);
    const state = await stateFor(person, pending);
    assert.equal(state.sessions.length, originalCount + 1);
    const session = state.sessions.find((row) => row.id === resolved.data?.session?.id);
    assert(session, 'The published cookie must refer to a committed session');
    assert.equal(session.factor_method, method);
    assert(session.factor_verified_at);
    assert.equal(state.verification.some((row) => row.identifier === pending.identifier), false, 'Successful challenge must be consumed');
    return state;
  }
  async function invalidCode(method, person) {
    if (method !== 'totp') return 'not-a-recovery-code';
    for (const code of ['000000', '111111', '222222', '333333']) if (!(await person.otp.verify(code))) return code;
    assert.fail('Fixture must produce an invalid TOTP');
  }

  for (const method of ['totp', 'recovery-code']) {
    await check(method + ': active-removal denial holds the lock first; the pending challenge can still complete afterward', async () => {
      const person = await setup();
      const pending = await challenge(person);
      const before = await stateFor(person, pending);
      // The denied endpoint still owns the account lock while its authoritative
      // factor read is paused. No synthetic active-removal bypass is used.
      const [denied, verified] = await runContended({ pauseAfter: readsFactor, winner: disable(person), contender: await verifyInput(method, person, pending, true) });
      assert.equal(denied.status, 403);
      assert.equal(denied.data.code, 'AUTHENTICATOR_REPLACEMENT_REQUIRED');
      assert.equal(denied.headers.getSetCookie().length, 0);
      const after = await assertProof(person, pending, verified, method);
      assert.equal(after.enabled, true);
      assert.equal(after.factors.length, 1);
      assert.equal(after.factors[0].verified, true);
      assert.equal(after.factors[0].secret, before.factors[0].secret);
      assert.deepEqual(after.user, before.user, 'Denied removal must preserve authenticator and recovery versions');
      assert.deepEqual(after.sessions.find((row) => row.id === before.sessions[0].id), before.sessions[0], 'Denied removal must not rotate the existing signed-in session');
      return { postgresConfirmedIndependentLockWait: true, removalStatus: denied.status, verificationEntry: 'direct Better Auth API' };
    });
    await check(method + ': completion wins; following active removal is denied without erasing committed proof', async () => {
      const person = await setup();
      const pending = await challenge(person);
      const before = await stateFor(person, pending);
      const [verified, denied] = await runContended({ pauseAfter: insertsSession, winner: await verifyInput(method, person, pending), contender: disable(person, true) });
      assert.equal(denied.status, 403);
      assert.equal(denied.data.code, 'AUTHENTICATOR_REPLACEMENT_REQUIRED');
      assert.equal(denied.headers.getSetCookie().length, 0);
      const after = await assertProof(person, pending, verified, method);
      assert.equal(after.enabled, true);
      assert.equal(after.factors.length, 1);
      assert.equal(after.factors[0].verified, true);
      assert.equal(after.factors[0].secret, before.factors[0].secret);
      assert.deepEqual(after.user, before.user);
      assert.deepEqual(after.sessions.find((row) => row.id === before.sessions[0].id), before.sessions[0]);
      return { postgresConfirmedIndependentLockWait: true, removalStatus: denied.status, removalEntry: 'direct Better Auth API', verificationEntry: 'in-process HTTP handler' };
    });
    await check(method + ': wrong codes persist both budgets, and exhausted challenges stay unusable', async () => {
      const person = await setup();
      const pending = await challenge(person);
      const code = await invalidCode(method, person);
      for (let count = 1; count <= 5; count++) {
        const denied = await request(method === 'totp' ? '/two-factor/verify-totp' : '/two-factor/verify-backup-code', { code }, pending.jar);
        assert.equal(denied.status, 401);
        assert.equal(denied.data.code, method === 'totp' ? 'INVALID_CODE' : 'INVALID_BACKUP_CODE');
        const after = await stateFor(person, pending);
        assert.equal(after.sessions.length, 1);
        assert.equal(after.factors[0].failed_verification_count, count);
        assert.equal(after.verification.find((row) => row.identifier === '2fa-attempts-' + pending.identifier)?.value, String(count));
      }
      const exhausted = await request(method === 'totp' ? '/two-factor/verify-totp' : '/two-factor/verify-backup-code', { code }, pending.jar);
      assert.equal(exhausted.status, 400);
      assert.equal(exhausted.data.code, 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE');
      assert.equal((await stateFor(person, pending)).verification.some((row) => row.identifier === pending.identifier), false);
      const replay = await runAttempt(await verifyInput(method, person, { ...pending, jar: copyJar(pending.jar) })).attempt;
      assert([400, 401].includes(replay.status));
      assert.equal((await stateFor(person, pending)).sessions.length, 1);
    });
    await check(method + ': account lockout persists across challenges and returns429', async () => {
      const person = await setup();
      const code = await invalidCode(method, person);
      let pending;
      for (let attempt = 0; attempt < 2; attempt++) {
        pending = await challenge(person);
        for (let count = 0; count < 5; count++) {
          const denied = await request(method === 'totp' ? '/two-factor/verify-totp' : '/two-factor/verify-backup-code', { code }, pending.jar);
          assert.equal(denied.status, 401);
        }
      }
      const before = await stateFor(person, pending);
      assert.equal(before.factors[0].failed_verification_count, 10);
      assert(before.factors[0].locked_until > new Date());
      const denied = await runAttempt(await verifyInput(method, person, pending)).attempt;
      assert.equal(denied.status, 429);
      assert.equal(denied.data.code, 'ACCOUNT_TEMPORARILY_LOCKED');
      assert.deepEqual(await stateFor(person, pending), before);
    });
    await check(method + ': successful completion is single-use and writes one proof', async () => {
      const person = await setup();
      const pending = await challenge(person);
      const replayJar = copyJar(pending.jar);
      let proofWrites = 0;
      const result = await runAttempt({ ...await verifyInput(method, person, pending), query(details, run) {
        if (writesProof(details.sql)) proofWrites++;
        return run();
      } }).attempt;
      await assertProof(person, pending, result, method);
      assert.equal(proofWrites, 1, 'After hook must not duplicate transactional proof');
      const replay = await runAttempt(await verifyInput(method, person, { ...pending, jar: replayJar })).attempt;
      assert([400, 401].includes(replay.status));
      assert.equal((await stateFor(person, pending)).sessions.length, 2);
      return { proofWrites };
    });
    await check(method + ': expired challenge creates no session and consumes no recovery code', async () => {
      const person = await setup();
      const pending = await challenge(person);
      const before = await stateFor(person, pending);
      await client.query("UPDATE public.verification SET expires_at=clock_timestamp()-interval '1 second' WHERE identifier=$1", [pending.identifier]);
      const rejected = await runAttempt(await verifyInput(method, person, pending)).attempt;
      assert([400, 401].includes(rejected.status));
      const after = await stateFor(person, pending);
      assert.deepEqual(after.sessions, before.sessions);
      assert.equal(after.factors[0].backup_codes, before.factors[0].backup_codes);
      assert.equal(rejected.headers.getSetCookie().length, 0);
    });
    for (const [label, change] of [
      ['disabled account', 'UPDATE public."user" SET two_factor_enabled=false WHERE id=$1'],
      ['pending factor', 'UPDATE public.two_factor SET verified=false WHERE user_id=$1'],
    ]) await check(method + ': a ' + label + ' cannot complete a saved challenge', async () => {
      const person = await setup();
      const pending = await challenge(person);
      await client.query(change, [person.user.id]);
      const before = await stateFor(person, pending);
      const rejected = await runAttempt(await verifyInput(method, person, pending)).attempt;
      assert([400, 401, 409].includes(rejected.status));
      assert.equal(rejected.headers.getSetCookie().length, 0);
      assert.deepEqual(await stateFor(person, pending), before);
    });
    for (const [label, shouldFail] of [
      ['session creation after challenge consumption', insertsSession],
      ['proof persistence after session creation', writesProof],
    ]) await check(method + ': ' + label + ' failure restores the challenge, code and sessions', async () => {
      const person = await setup();
      const pending = await challenge(person);
      const before = await stateFor(person, pending);
      let injected = false;
      const failed = await runAttempt({ ...await verifyInput(method, person, pending), query(details, run) {
        if (!injected && shouldFail(details.sql)) {
          injected = true;
          return Promise.reject(new Error('Synthetic pending challenge failure; never expose'));
        }
        return run();
      } }).attempt;
      assert(injected);
      assert.equal(failed.status, 500);
      assert.equal(failed.headers.getSetCookie().length, 0);
      assert(!JSON.stringify(failed.data).includes('Synthetic pending challenge failure'));
      assert.deepEqual(await stateFor(person, pending), before);
      await assertProof(person, pending, await runAttempt(await verifyInput(method, person, pending)).attempt, method);
    });
  }

  for (const pair of [['totp', 'totp'], ['recovery-code', 'recovery-code'], ['totp', 'recovery-code']]) await check(pair.join('/') + ': concurrent submissions of one challenge mint only one session', async () => {
    const person = await setup();
    const pending = await challenge(person);
    const other = { ...pending, jar: copyJar(pending.jar) };
    const [winner, loser] = await runContended({ pauseAfter: insertsSession, winner: await verifyInput(pair[0], person, pending), contender: await verifyInput(pair[1], person, other, true) });
    assert.equal(winner.status, 200);
    assert([400, 401, 409].includes(loser.status));
    assert.equal(loser.headers.getSetCookie().length, 0);
    assert.equal((await stateFor(person, pending)).sessions.length, 2);
    return { postgresConfirmedIndependentLockWait: true };
  });

  await check('recovery-code: expiry after accepted-code CAS rolls back consumption instead of committing an invalid-cookie denial', async () => {
    const person = await setup();
    const pending = await challenge(person);
    const before = await stateFor(person, pending);
    let expired = false;
    const failed = await runAttempt({ ...await verifyInput('recovery-code', person, pending), async query(details, run) {
      const result = await run();
      if (!expired && writesCodes(details.sql)) {
        expired = true;
        await client.query("UPDATE public.verification SET expires_at=clock_timestamp()-interval '1 second' WHERE identifier=$1", [pending.identifier]);
      }
      return result;
    } }).attempt;
    assert(expired);
    assert([400, 401].includes(failed.status));
    assert.equal(failed.headers.getSetCookie().length, 0);
    const after = await stateFor(person, pending);
    assert.equal(after.factors[0].backup_codes, before.factors[0].backup_codes);
    assert.deepEqual(after.sessions, before.sessions);
    await client.query('UPDATE public.verification SET expires_at=$1 WHERE identifier=$2', [pending.expires_at, pending.identifier]);
    await assertProof(person, pending, await runAttempt(await verifyInput('recovery-code', person, pending)).attempt, 'recovery-code');
  });
  await check('recovery-code: disableSession consumes only the code and emits no session or proof', async () => {
    const person = await setup();
    const pending = await challenge(person);
    const before = await stateFor(person, pending);
    const result = await runAttempt(await verifyInput('recovery-code', person, pending, true, { disableSession: true })).attempt;
    assert.equal(result.status, 200);
    assert.equal(result.headers.getSetCookie().length, 0);
    const after = await stateFor(person, pending);
    assert.deepEqual(after.sessions, before.sessions);
    assert.notEqual(after.factors[0].backup_codes, before.factors[0].backup_codes);
    assert(after.verification.some((row) => row.identifier === pending.identifier), 'Native no-session behavior preserves pending challenge');
  });
  await check('an altered signed challenge cookie is rejected without account writes', async () => {
    const person = await setup();
    const pending = await challenge(person);
    const before = await stateFor(person, pending);
    for (const [name, value] of pending.jar.values) if (decodeURIComponent(value).startsWith(pending.identifier + '.')) pending.jar.values.set(name, 'corrupt');
    const denied = await runAttempt(await verifyInput('totp', person, pending)).attempt;
    assert([400, 401].includes(denied.status));
    assert.equal(denied.headers.getSetCookie().length, 0);
    assert.deepEqual(await stateFor(person, pending), before);
  });
  await check('a recovery code from another account cannot complete this signed challenge', async () => {
    const person = await setup();
    const other = await setup();
    const pending = await challenge(person);
    const denied = await request('/two-factor/verify-backup-code', { code: other.codes[0], userId: other.user.id }, pending.jar);
    assert.equal(denied.status, 401);
    assert.equal(denied.data.code, 'INVALID_BACKUP_CODE');
    assert.equal((await stateFor(person, pending)).sessions.length, 1);
    assert.equal((await stateFor(other)).sessions.length, 1);
  });
  await check('a stale signed session cookie does not hide a valid pending challenge', async () => {
    const person = await setup();
    const pending = await challenge(person);
    for (const [name, value] of person.staleSession.values) if (!pending.jar.values.has(name)) pending.jar.values.set(name, value);
    await assertProof(person, pending, await runAttempt(await verifyInput('totp', person, pending)).attempt, 'totp');
  });
}
