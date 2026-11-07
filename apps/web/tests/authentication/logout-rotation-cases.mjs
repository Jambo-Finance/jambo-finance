import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const { AbortController } = globalThis;

function deadline(promise, message, milliseconds = 7_000) {
  const controller = new AbortController();
  return Promise.race([
    promise,
    delay(milliseconds, undefined, { signal: controller.signal }).then(() => assert.fail(message)),
  ]).finally(() => controller.abort());
}

const fingerprint = (token) => createHash('sha256').update(token).digest('hex');
const locksAccount = (sql) => /^select\b/i.test(sql) && /\bfrom\s+"user"/i.test(sql) && /\bfor no key update\b/i.test(sql);
const insertsSession = (sql) => /^insert\s+into\s+"session"\s/i.test(sql);
const rootCommit = (sql) => /^commit\b/i.test(sql);

export async function checkLogoutRotations({
  check, client, context, raceRequest, request, seed, enable, CookieJar,
  password, acknowledgeExact, createOTP, symmetricDecrypt,
}) {
  function copyJar(jar) {
    const copy = new CookieJar();
    copy.values = new Map(jar.values);
    return copy;
  }

  async function stateFor(userId) {
    const account = (await client.query('SELECT id, two_factor_enabled, authenticator_version, recovery_codes_version, recovery_codes_acknowledged_version FROM public."user" WHERE id=$1', [userId])).rows[0];
    const sessions = (await client.query('SELECT id, token, user_id, expires_at, factor_method, factor_verified_at FROM public.session WHERE user_id=$1 ORDER BY id', [userId])).rows;
    const references = (await client.query('SELECT token_fingerprint, native_session_id, user_id, sign_in_id, retain_until FROM public.session_reference WHERE user_id=$1 ORDER BY native_session_id', [userId])).rows;
    const factors = (await client.query('SELECT id, secret, backup_codes, verified, failed_verification_count, locked_until FROM public.two_factor WHERE user_id=$1 ORDER BY id', [userId])).rows;
    return { account, sessions, references, factors };
  }

  async function resolvedSession(jar) {
    const result = await request('/get-session', undefined, jar);
    assert.equal(result.status, 200);
    assert(result.data?.session?.id, 'Fixture must resolve its actual native session');
    return result.data.session;
  }

  async function fixture() {
    const person = await seed();
    const actorId = (await resolvedSession(person.jar)).id;
    // Establish the independent sign-in before activation makes password login
    // require a challenge. It remains a distinct group, never another actor alias.
    const separate = await request('/sign-in/email', { email: person.user.email, password });
    assert.equal(separate.status, 200);
    assert(!separate.data.twoFactorRedirect);
    const independentId = (await resolvedSession(separate.jar)).id;
    const other = await seed();
    const generated = await enable(person);
    const before = await stateFor(person.user.id);
    const actor = before.sessions.find((row) => row.id === actorId);
    const actorReference = before.references.find((row) => row.native_session_id === actorId);
    const independent = before.sessions.find((row) => row.id === independentId);
    const independentReference = before.references.find((row) => row.native_session_id === independentId);
    assert(actor && actorReference && independent && independentReference);
    assert.notEqual(actorReference.sign_in_id, independentReference.sign_in_id);
    assert.equal(actorReference.token_fingerprint, fingerprint(actor.token));
    assert.equal(actorReference.retain_until.getTime(), actor.expires_at.getTime() + (8 * 60 * 60 + 5 * 60) * 1_000);
    assert.equal(before.factors.length, 1);
    assert.equal(before.factors[0].verified, false);
    return {
      person, before, actor, actorReference, independent, independentReference,
      other, otherBefore: await stateFor(other.user.id),
      batchVersion: generated.data.recoveryCodesVersion,
    };
  }

  async function codeFor(value) {
    const state = await stateFor(value.person.user.id);
    const secret = await symmetricDecrypt({ key: context.secretConfig, data: state.factors[0].secret });
    return createOTP(secret).totp();
  }

  function attempt(work, query) {
    const queries = [];
    const promise = raceRequest.run({ async query(details, run) {
      queries.push({ sql: details.sql, processId: details.processId });
      return query ? query(details, run) : run();
    } }, work);
    return { promise, queries };
  }

  const logout = (jar, direct) => () => request('/sign-out', {}, jar, {}, direct ? 'signOut' : undefined);
  const rotate = (operation, jar, code, direct) => () => request(
    operation === 'totp' ? '/two-factor/verify-totp' : '/two-factor/disable',
    operation === 'totp' ? { code } : { password },
    jar, {}, direct ? (operation === 'totp' ? 'verifyTOTP' : 'disableTwoFactor') : undefined,
  );

  async function observeBlock(contender, winnerPid) {
    const controller = new AbortController();
    try {
      return await deadline(Promise.race([
        (async () => {
          while (!controller.signal.aborted) {
            for (const pid of new Set(contender.queries.map((query) => query.processId))) {
              if (pid === winnerPid) continue;
              const observed = await client.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [winnerPid, pid]);
              if (observed.rows[0].blocked) return pid;
            }
            await delay(10, undefined, { signal: controller.signal }).catch(() => {});
          }
        })(),
        contender.promise.then(() => assert.fail('Contender finished before an independent PostgreSQL lock wait')),
      ]), 'PostgreSQL did not confirm the intended account-lock wait');
    } finally {
      controller.abort();
    }
  }

  async function ordered({ winner, contender, pauseAfter, whileWinnerPaused, whileContenderPaused }) {
    const reached = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const contenderReached = Promise.withResolvers();
    const contenderResume = Promise.withResolvers();
    let paused = false;
    let contenderPaused = false;
    let second;
    let winnerPid;
    let contenderPid;
    const first = attempt(winner, async (details, run) => {
      const result = await run();
      if (!paused && pauseAfter(details.sql)) {
        paused = true;
        reached.resolve(details.processId);
        await resume.promise;
      }
      return result;
    });
    try {
      winnerPid = await deadline(Promise.race([
        reached.promise,
        first.promise.then(() => assert.fail('Winner completed before its intended SQL barrier')),
      ]), 'Winner did not reach its intended SQL barrier');
      second = attempt(contender, async (details, run) => {
        const result = await run();
        if (whileContenderPaused && !contenderPaused && locksAccount(details.sql)) {
          contenderPaused = true;
          contenderReached.resolve(details.processId);
          await contenderResume.promise;
        }
        return result;
      });
      contenderPid = await observeBlock(second, winnerPid);
      assert.notEqual(contenderPid, winnerPid);
      if (whileWinnerPaused) await whileWinnerPaused();
      resume.resolve();
      if (whileContenderPaused) {
        const resumedPid = await deadline(Promise.race([
          contenderReached.promise,
          second.promise.then(() => assert.fail('Contender completed before its post-wait inspection barrier')),
        ]), 'Contender never acquired its account lock');
        assert.equal(resumedPid, contenderPid, 'The observed blocked backend must acquire the account lock');
        await deadline(first.promise, 'Winning rotation did not complete after commit');
        await whileContenderPaused();
      }
      contenderResume.resolve();
      const [firstResult, secondResult] = await deadline(Promise.all([first.promise, second.promise]), 'Ordered requests did not complete after barrier release');
      return { firstResult, secondResult, winnerPid, contenderPid, first, second };
    } finally {
      resume.resolve();
      contenderResume.resolve();
      await deadline(Promise.allSettled([first.promise, second?.promise]), 'Ordered fixture cleanup did not finish');
    }
  }

  function group(state, signInId) {
    const references = state.references.filter((row) => row.sign_in_id === signInId);
    const ids = new Set(references.map((row) => row.native_session_id));
    return { references, sessions: state.sessions.filter((row) => ids.has(row.id)) };
  }

  async function assertControls(value) {
    const state = await stateFor(value.person.user.id);
    assert.deepEqual(state.sessions.find((row) => row.id === value.independent.id), value.independent, 'Independent same-account native session must survive unchanged');
    assert.deepEqual(state.references.find((row) => row.native_session_id === value.independent.id), value.independentReference, 'Independent sign-in reference must survive unchanged');
    assert.deepEqual(await stateFor(value.other.user.id), value.otherBefore, 'Another account must remain unchanged');
  }

  function assertConfirmed(result) {
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.success, true);
    assert(result.headers.getSetCookie().some((cookie) => cookie.startsWith(context.authCookies.sessionToken.name + '=') && /max-age=0/i.test(cookie)), 'Confirmed logout must release native cookie clearing');
  }

  function assertRejected(result, jar, beforeCookie) {
    assert.equal(result.status, 401, JSON.stringify(result.data));
    assert.equal(result.headers.getSetCookie().length, 0);
    assert.equal(result.headers.get('location'), null);
    assert.equal(jar.header(), beforeCookie);
    assert.notEqual(result.data?.success, true);
  }

  function assertPendingUnchanged(state, before) {
    assert.deepEqual(state.account, before.account);
    assert.deepEqual(state.factors, before.factors);
  }

  function assertRotatedState(value, state, operation) {
    const target = group(state, value.actorReference.sign_in_id);
    assert.equal(target.references.length, 2);
    assert.equal(target.sessions.length, 1);
    const child = target.sessions[0];
    assert.notEqual(child.id, value.actor.id);
    assert.equal(child.expires_at.getTime(), value.actor.expires_at.getTime(), 'Rotation must retain the original absolute authorization deadline');
    for (const reference of target.references) {
      assert.equal(reference.retain_until.getTime(), value.actorReference.retain_until.getTime(), 'Rotation must not extend reference retention');
    }
    assert.equal(target.references.find((row) => row.native_session_id === child.id).token_fingerprint, fingerprint(child.token));
    if (operation === 'totp') {
      assert.equal(child.factor_method, 'totp');
      assert(child.factor_verified_at instanceof Date);
      assert.equal(state.account.two_factor_enabled, true);
      assert.equal(state.account.authenticator_version, value.before.account.authenticator_version);
      assert.equal(state.account.recovery_codes_version, value.before.account.recovery_codes_version);
      assert.equal(state.factors.length, 1);
      assert.equal(state.factors[0].verified, true);
      assert.equal(state.factors[0].secret, value.before.factors[0].secret);
      assert.equal(state.factors[0].backup_codes, value.before.factors[0].backup_codes);
    } else {
      assert.equal(child.factor_method, null);
      assert.equal(child.factor_verified_at, null);
      assert.equal(state.account.two_factor_enabled, false);
      assert.equal(state.account.authenticator_version, null);
      assert.equal(state.account.recovery_codes_version, null);
      assert.equal(state.account.recovery_codes_acknowledged_version, null);
      assert.equal(state.factors.length, 0);
    }
    return child;
  }

  for (const direct of [false, true]) for (const operation of ['totp', 'cancellation']) for (const logoutFirst of [true, false]) {
    const entry = direct ? 'direct API' : 'HTTP';
    await check(`group logout/rotation ${entry}: ${operation}, ${logoutFirst ? 'logout' : 'rotation'} wins`, async () => {
      const value = await fixture();
      const rotatingJar = copyJar(value.person.jar);
      const signingOutJar = copyJar(value.person.jar);
      const rotatingCookie = rotatingJar.header();
      const code = operation === 'totp' ? await codeFor(value) : undefined;
      let committedChild;
      const outcome = await ordered({
        winner: logoutFirst ? logout(signingOutJar, direct) : rotate(operation, rotatingJar, code, direct),
        contender: logoutFirst ? rotate(operation, rotatingJar, code, direct) : logout(signingOutJar, direct),
        pauseAfter: logoutFirst ? locksAccount : insertsSession,
        whileWinnerPaused: !logoutFirst ? async () => {
          // The child INSERT has really executed, but another connection may
          // still see only the committed parent and its reference.
          assert.deepEqual(await stateFor(value.person.user.id), value.before, 'Uncommitted child, metadata and factor changes must stay invisible');
        } : undefined,
        whileContenderPaused: !logoutFirst ? async () => {
          committedChild = assertRotatedState(value, await stateFor(value.person.user.id), operation);
        } : undefined,
      });
      const logoutResult = logoutFirst ? outcome.firstResult : outcome.secondResult;
      const rotationResult = logoutFirst ? outcome.secondResult : outcome.firstResult;
      assertConfirmed(logoutResult);
      if (logoutFirst) {
        assertRejected(rotationResult, rotatingJar, rotatingCookie);
      } else {
        assert.equal(rotationResult.status, 200, JSON.stringify(rotationResult.data));
        assert(committedChild);
        assert(rotationResult.headers.getSetCookie().some((cookie) => cookie.startsWith(context.authCookies.sessionToken.name + '=')), 'Winning rotation must have staged its native child cookie');
      }
      const after = await stateFor(value.person.user.id);
      const target = group(after, value.actorReference.sign_in_id);
      assert.equal(target.sessions.length, 0, 'Logout must remove every native descendant, not merely old A');
      assert.equal(target.references.length, logoutFirst ? 1 : 2);
      for (const reference of target.references) assert.equal(reference.retain_until.getTime(), value.actorReference.retain_until.getTime());
      if (logoutFirst) assertPendingUnchanged(after, value.before);
      else assert.equal(after.sessions.some((row) => row.id === committedChild.id), false);
      const winningWrites = outcome.first.queries.filter(({ sql }) => /^(?:insert|update|delete)\b/i.test(sql));
      assert(winningWrites.length > 0);
      assert(winningWrites.every(({ processId }) => processId === outcome.winnerPid), 'Winning native/reference writes must share the actual transaction backend');
      await assertControls(value);
      return {
        postgresConfirmedIndependentLockWait: true,
        winnerBackend: outcome.winnerPid,
        contenderBackend: outcome.contenderPid,
        committedChildInspectedBeforeLogout: !logoutFirst,
        uncommittedChildInvisibleToObserver: !logoutFirst,
      };
    });
  }

  await check('group logout: native pending cancellation and later enrollment retain one A/B/C group for old-A logout', async () => {
    const value = await fixture();
    const oldA = copyJar(value.person.jar);
    const cancelled = await rotate('cancellation', value.person.jar)();
    assert.equal(cancelled.status, 200);
    assertRotatedState(value, await stateFor(value.person.user.id), 'cancellation');
    await enable(value.person);
    const verified = await rotate('totp', value.person.jar, await codeFor(value))();
    assert.equal(verified.status, 200);
    const beforeLogout = await stateFor(value.person.user.id);
    const target = group(beforeLogout, value.actorReference.sign_in_id);
    assert.equal(target.references.length, 3);
    assert.equal(target.sessions.length, 1);
    const child = target.sessions[0];
    assert.notEqual(child.id, value.actor.id);
    assert.equal(child.factor_method, 'totp');
    assert(child.factor_verified_at instanceof Date);
    assert.equal(child.expires_at.getTime(), value.actor.expires_at.getTime());
    for (const reference of target.references) assert.equal(reference.retain_until.getTime(), value.actorReference.retain_until.getTime());
    assertConfirmed(await logout(oldA, true)());
    const after = await stateFor(value.person.user.id);
    assert.equal(group(after, value.actorReference.sign_in_id).sessions.length, 0);
    assert.deepEqual(after.references, beforeLogout.references, 'Logout must retain all A/B/C aliases unchanged');
    assert.deepEqual(after.account, beforeLogout.account, 'Logout must not change the active authenticator');
    assert.deepEqual(after.factors, beforeLogout.factors);
    await assertControls(value);
    return { nativeThreeCredentialChain: true, retiredRootRevokesCurrentDescendant: true };
  });

  await check('group logout: a late rotation cookie after actual COMMIT cannot revive the logged-out descendant', async () => {
    const value = await fixture();
    const signingOut = copyJar(value.person.jar);
    const rotating = copyJar(value.person.jar);
    const reached = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let paused = false;
    const rotation = attempt(rotate('totp', rotating, await codeFor(value)), async (details, run) => {
      const result = await run();
      if (!paused && rootCommit(details.sql)) {
        paused = true;
        reached.resolve();
        await resume.promise;
      }
      return result;
    });
    let committedChild;
    try {
      await deadline(Promise.race([
        reached.promise,
        rotation.promise.then(() => assert.fail('Rotation returned before its post-COMMIT response barrier')),
      ]), 'Rotation did not reach its actual COMMIT');
      committedChild = assertRotatedState(value, await stateFor(value.person.user.id), 'totp');
      assertConfirmed(await logout(signingOut)());
      assert.equal(group(await stateFor(value.person.user.id), value.actorReference.sign_in_id).sessions.length, 0);
    } finally {
      resume.resolve();
      await deadline(Promise.allSettled([rotation.promise]), 'Committed rotation response did not resume');
    }
    const late = await rotation.promise;
    assert.equal(late.status, 200);
    // Model the already-cleared browser subsequently receiving the earlier
    // response's cookie headers. This is not a real browser network test.
    signingOut.update({ headers: late.headers });
    assert(signingOut.values.has(context.authCookies.sessionToken.name));
    await assert.rejects(
      () => acknowledgeExact({ ...value.person, jar: signingOut }, value.batchVersion),
      (error) => error.statusCode === 401,
    );
    const denied = await request('/get-session', undefined, signingOut);
    assert.equal(denied.data, null);
    assert.equal((await stateFor(value.person.user.id)).sessions.some((row) => row.id === committedChild.id), false);
    await assertControls(value);
    return { actualCommitBeforeLogout: true, lateCookieHeadersAppliedInProcess: true, serverAccessRemainsDenied: true };
  });

  await check('group logout/rotation: a missing parent reference rejects native enrollment without a fresh-group fallback', async () => {
    const value = await fixture();
    await client.query('DELETE FROM public.session_reference WHERE native_session_id=$1', [value.actor.id]);
    const before = await stateFor(value.person.user.id);
    const jar = copyJar(value.person.jar);
    const cookies = jar.header();
    const denied = await rotate('totp', jar, await codeFor(value), true)();
    assertRejected(denied, jar, cookies);
    assert.equal(denied.data.code, 'SESSION_REFERENCE_REQUIRED');
    assert.deepEqual(await stateFor(value.person.user.id), before, 'Native flag/factor/session/proof changes must all roll back');
    await assertControls(value);
    return { syntheticMissingReferencePreparation: true, missingParentDidNotCreateFreshGroup: true };
  });

  await check('group logout/rotation: parent expiry during a real native-row lock wait prevents child creation', async () => {
    const value = await fixture();
    const code = await codeFor(value);
    await client.query("UPDATE public.session SET expires_at=clock_timestamp()+interval '3 seconds' WHERE id=$1", [value.actor.id]);
    const before = await stateFor(value.person.user.id);
    const jar = copyJar(value.person.jar);
    const cookies = jar.header();
    const blocker = await client.connect();
    const clockPolling = new AbortController();
    let verification;
    let blockedPid;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM public.session WHERE id=$1 FOR UPDATE', [value.actor.id]);
      verification = attempt(rotate('totp', jar, code, true));
      blockedPid = await observeBlock(verification, blocker.processID);
      assert(verification.queries.some(({ sql, processId }) => processId === blockedPid && /inner join "session_reference"/i.test(sql) && /for update/i.test(sql)), 'Verification must be waiting at the writer parent-row check');
      await deadline((async () => {
        while (!clockPolling.signal.aborted) {
          const result = await client.query('SELECT clock_timestamp()>=expires_at AS expired FROM public.session WHERE id=$1', [value.actor.id]);
          if (result.rows[0].expired) return;
          await delay(10, undefined, { signal: clockPolling.signal }).catch(() => {});
        }
      })(), 'Database clock did not cross the pinned parent expiry');
    } finally {
      clockPolling.abort();
      try {
        await blocker.query('ROLLBACK');
      } finally {
        blocker.release();
      }
      if (verification) await deadline(Promise.allSettled([verification.promise]), 'Verification did not finish after parent lock release');
    }
    const denied = await verification.promise;
    assertRejected(denied, jar, cookies);
    assert.equal(denied.data.code, 'SESSION_REFERENCE_REQUIRED');
    assert.deepEqual(await stateFor(value.person.user.id), before, 'Post-wait expiry must roll back account activation, native child/reference and proof writes');
    await assertControls(value);
    return { postgresConfirmedIndependentLockWait: true, blockerBackend: blocker.processID, contenderBackend: blockedPid, parentExpiredWhileBlocked: true };
  });
}
