import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const { AbortController } = globalThis;

function deadline(promise, message) {
  const controller = new AbortController();
  return Promise.race([
    promise,
    delay(5_000, undefined, { signal: controller.signal }).then(() => assert.fail(message)),
  ]).finally(() => controller.abort());
}

export async function checkCurrentSessions({ check, client, raceRequest, request, seed, enable, snapshot, CookieJar, password, acknowledgeExact, runtime, headersFor, database }) {
  function copyJar(jar) {
    const copied = new CookieJar();
    copied.values = new Map(jar.values);
    return copied;
  }

  async function setup(withControlSession = false) {
    const person = await seed();
    const generated = await enable(person);
    const sessions = (await client.query('SELECT id, token, user_id, expires_at FROM public.session WHERE user_id=$1 ORDER BY id', [person.user.id])).rows;
    assert.equal(sessions.length, 1);
    let control;
    if (withControlSession) {
      const signedIn = await request('/sign-in/email', { email: person.user.email, password });
      assert.equal(signedIn.status, 200);
      assert(!signedIn.data.twoFactorRedirect, 'This fixture is deliberately an unverified enrollment');
      control = { ...person, jar: signedIn.jar };
    }
    return { person, control, actorSession: sessions[0], version: generated.data.recoveryCodesVersion };
  }

  const writesAcknowledgement = (sql) => {
    const set = sql.match(/^update\s+"user"\s+set\s+(.+?)\s+where\s/i)?.[1];
    return Boolean(set?.includes('"recovery_codes_acknowledged_version"') && !set.includes('"recovery_codes_version"'));
  };
  const deletesSession = (sql) => /^delete\s+from\s+"session"/i.test(sql);
  const locksUser = (sql) => /^select\b/i.test(sql) && /\bfrom\s+"user"/i.test(sql) && /\bfor\s+no\s+key\s+update\b/i.test(sql);
  const locksSession = (sql) => /^select\b/i.test(sql) && /\bfrom\s+"session"/i.test(sql) && /\bfor\s+share\b/i.test(sql);

  function runAttempt(work, query) {
    const observedPids = new Set();
    const queries = [];
    const attempt = raceRequest.run({ async query(details, run) {
      observedPids.add(details.processId);
      const observed = { sql: details.sql, processId: details.processId };
      queries.push(observed);
      const result = await (query ? query(details, run) : run());
      observed.rowCount = result?.rowCount;
      return result;
    } }, work).then((value) => ({ accepted: true, value }), (error) => ({ accepted: false, error }));
    return { attempt, observedPids, queries };
  }

  async function observeBlock(operation, blockerPid) {
    const controller = new AbortController();
    try {
      return await deadline(Promise.race([
        (async () => {
          while (!controller.signal.aborted) {
            for (const pid of operation.observedPids) {
              if (pid === blockerPid) continue;
              const result = await client.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [blockerPid, pid]);
              if (result.rows[0].blocked) return pid;
            }
            await delay(10, undefined, { signal: controller.signal }).catch(() => {});
          }
        })(),
        operation.attempt.then(() => assert.fail('Operation completed before PostgreSQL reported the intended independent lock wait')),
      ]), 'PostgreSQL did not report the intended independent lock wait');
    } finally {
      controller.abort();
    }
  }

  function assertAcknowledgementDenied(outcome) {
    assert.equal(outcome.accepted, false, 'The acknowledgement must reject');
    assert.equal(outcome.error.statusCode, 401);
    assert.equal(outcome.error.body.code, 'UNAUTHORIZED');
  }

  function assertNativeSuccess(outcome) {
    assert.equal(outcome.accepted, true);
    assert.equal(outcome.value.status, 200, JSON.stringify(outcome.value.data));
  }

  async function assertActorSessionGone(fixture) {
    assert.equal((await client.query('SELECT id FROM public.session WHERE id=$1', [fixture.actorSession.id])).rows.length, 0);
  }

  function revoke(method, fixture) {
    const jar = copyJar(method === 'sign-out' ? fixture.person.jar : fixture.control.jar);
    return () => request('/' + method, method === 'revoke-session' ? { token: fixture.actorSession.token } : {}, jar);
  }

  await check('current session: pending enrollment can acknowledge codes without completed MFA; user then session locks share one transaction', async () => {
    const fixture = await setup();
    const before = await snapshot(fixture.person.user.id);
    assert.equal(before.factors[0].verified, false);
    const operation = runAttempt(() => acknowledgeExact(fixture.person, fixture.version));
    const result = await operation.attempt;
    assert.equal(result.accepted, true);
    const after = await snapshot(fixture.person.user.id);
    assert.equal(after.user.recovery_codes_acknowledged_version, fixture.version);
    assert.deepEqual(after.factors, before.factors);
    const userLock = operation.queries.findIndex(({ sql }) => locksUser(sql));
    const sessionLock = operation.queries.findIndex(({ sql }) => locksSession(sql));
    const write = operation.queries.findIndex(({ sql }) => writesAcknowledgement(sql));
    assert(userLock >= 0 && sessionLock > userLock && write > sessionLock, 'Acknowledgement must lock user before session and write afterward');
    const transactionPid = operation.queries[userLock].processId;
    const begin = operation.queries.findIndex(({ sql, processId }) => /^begin\b/i.test(sql) && processId === transactionPid);
    const commit = operation.queries.findIndex(({ sql, processId }, index) => index > write && /^commit\b/i.test(sql) && processId === transactionPid);
    assert(begin >= 0 && begin < userLock && commit > write);
    assert(operation.queries.slice(begin, commit + 1).every(({ processId }) => processId === transactionPid), 'Every acknowledgement transaction query must use its acquired connection');
    assert(!operation.queries.slice(begin, commit + 1).some(({ sql }) => deletesSession(sql)), 'Current-session checking must not perform expired-session cleanup inside the transaction');
    return { singleTransactionConnection: true, completedMfaRequired: false };
  });

  await check('current session: a missing signed request cannot acknowledge even a valid batch', async () => {
    const fixture = await setup();
    const before = await snapshot(fixture.person.user.id);
    assertAcknowledgementDenied(await runAttempt(() => acknowledgeExact(null, fixture.version)).attempt);
    assert.deepEqual(await snapshot(fixture.person.user.id), before);
  });

  await check('current session: binding and rechecked identity expose only their intended fields, with credentials kept private', async () => {
    const fixture = await setup();
    const binding = await runtime.resolveCurrentSession(headersFor(fixture.person.jar));
    assert(Object.isFrozen(binding));
    assert.deepEqual(Object.keys(binding).sort(), ['sessionId', 'userId']);
    assert.equal(binding.userId, fixture.person.user.id);
    assert.equal(binding.sessionId, fixture.actorSession.id);
    assert(!JSON.stringify(binding).includes(fixture.actorSession.token));
    await database.transaction(async (transaction) => {
      // Constant SQL locks synthetic users in stable order for this read-only
      // helper assertion. Production callers select their own involved users.
      await transaction.execute('SELECT id FROM public."user" ORDER BY id FOR SHARE');
      const current = await runtime.recheckCurrentSession(transaction, binding);
      assert.deepEqual(Object.keys(current).sort(), ['emailVerified', 'expiresAt', 'sessionId', 'userId']);
      assert.equal(current.userId, binding.userId);
      assert.equal(current.sessionId, binding.sessionId);
      assert.equal(current.emailVerified, true);
      assert(current.expiresAt instanceof Date && current.expiresAt > new Date());
      assert(!JSON.stringify(current).includes(fixture.actorSession.token));
    });
  });

  await check('current session: copied or forged IDs cannot recreate a server-private binding', async () => {
    const fixture = await setup();
    const binding = await runtime.resolveCurrentSession(headersFor(fixture.person.jar));
    for (const forged of [{ ...binding }, { userId: binding.userId, sessionId: 'fixture-forged-session' }]) {
      // No transaction method may be touched for an object absent from the
      // private WeakMap, even if its public fields are a perfect copy.
      const transaction = new Proxy({}, { get() { assert.fail('A forged binding must be rejected before database access'); } });
      assertAcknowledgementDenied(await runAttempt(() => runtime.recheckCurrentSession(transaction, forged)).attempt);
    }
  });

  for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
    await check(method + ': native deletion queued first defeats a resolved acknowledgement before its session lock', async () => {
      const fixture = await setup(true);
      const before = await snapshot(fixture.person.user.id);
      const blocker = await client.connect();
      let revocation;
      let acknowledgement;
      try {
        // Native revocation DELETE is autocommit. A pinned fixture transaction
        // controls its queue position; pausing after DELETE would hold no lock.
        await blocker.query('BEGIN');
        await blocker.query('SELECT id FROM public.session WHERE id=$1 FOR UPDATE', [fixture.actorSession.id]);
        revocation = runAttempt(revoke(method, fixture));
        const deletingPid = await observeBlock(revocation, blocker.processID);
        acknowledgement = runAttempt(() => acknowledgeExact(fixture.person, fixture.version));
        // pg_blocking_pids includes the earlier incompatible queued DELETE as
        // a soft blocker. This establishes ordering before releasing the row.
        await observeBlock(acknowledgement, deletingPid);
      } finally {
        await blocker.query('COMMIT').catch(() => {});
        blocker.release();
        await Promise.allSettled([revocation?.attempt, acknowledgement?.attempt]);
      }
      assertNativeSuccess(await revocation.attempt);
      assertAcknowledgementDenied(await acknowledgement.attempt);
      await assertActorSessionGone(fixture);
      assert.deepEqual(await snapshot(fixture.person.user.id), before);
      return { postgresConfirmedIndependentLockWait: true, nativeDeleteQueuedBeforeAcknowledgement: true };
    });

    await check(method + ': acknowledgement commits first while native deletion waits; a revoked idempotent retry is denied', async () => {
      const fixture = await setup(true);
      const reached = Promise.withResolvers();
      const resume = Promise.withResolvers();
      let paused = false;
      let revocation;
      const acknowledgement = runAttempt(() => acknowledgeExact(fixture.person, fixture.version), async (details, run) => {
        const result = await run();
        if (!paused && writesAcknowledgement(details.sql)) {
          paused = true;
          reached.resolve(details.processId);
          await resume.promise;
        }
        return result;
      });
      try {
        const acknowledgingPid = await deadline(Promise.race([reached.promise, acknowledgement.attempt.then(() => assert.fail('Acknowledgement completed before its marker-write pause'))]), 'Acknowledgement never reached its marker write');
        revocation = runAttempt(revoke(method, fixture));
        await observeBlock(revocation, acknowledgingPid);
      } finally {
        resume.resolve();
        await Promise.allSettled([acknowledgement.attempt, revocation?.attempt]);
      }
      assert.equal((await acknowledgement.attempt).accepted, true);
      assertNativeSuccess(await revocation.attempt);
      await assertActorSessionGone(fixture);
      const after = await snapshot(fixture.person.user.id);
      assert.equal(after.user.recovery_codes_acknowledged_version, fixture.version);
      assertAcknowledgementDenied(await runAttempt(() => acknowledgeExact(fixture.person, fixture.version)).attempt);
      assert.deepEqual(await snapshot(fixture.person.user.id), after, 'Revoked retries cannot use the already-acknowledged result');
      return { postgresConfirmedIndependentLockWait: true, authorizationBeforeIdempotency: true };
    });
  }

  await check('current session: revocation after library resolution but before BEGIN invalidates the private request binding', async () => {
    const fixture = await setup(true);
    const before = await snapshot(fixture.person.user.id);
    const reached = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let paused = false;
    const acknowledgement = runAttempt(() => acknowledgeExact(fixture.person, fixture.version), async (details, run) => {
      if (!paused && /^begin\b/i.test(details.sql)) {
        paused = true;
        reached.resolve();
        await resume.promise;
      }
      return run();
    });
    try {
      await deadline(Promise.race([reached.promise, acknowledgement.attempt.then(() => assert.fail('No post-resolution BEGIN pause'))]), 'No acknowledgement transaction BEGIN');
      const removed = await revoke('revoke-session', fixture)();
      assert.equal(removed.status, 200);
    } finally {
      resume.resolve();
    }
    assertAcknowledgementDenied(await acknowledgement.attempt);
    assert.deepEqual(await snapshot(fixture.person.user.id), before);
  });

  for (const change of ['owner', 'credential']) await check('current session: fixture-changed session ' + change + ' after resolution cannot reuse the private binding', async () => {
    const fixture = await setup();
    const other = change === 'owner' ? await seed() : null;
    const before = await snapshot(fixture.person.user.id);
    const reached = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let paused = false;
    const acknowledgement = runAttempt(() => acknowledgeExact(fixture.person, fixture.version), async (details, run) => {
      if (!paused && /^begin\b/i.test(details.sql)) {
        paused = true;
        reached.resolve();
        await resume.promise;
      }
      return run();
    });
    try {
      await deadline(Promise.race([reached.promise, acknowledgement.attempt.then(() => assert.fail('No private-binding pause'))]), 'No acknowledgement transaction BEGIN');
      // Explicit synthetic corruption tests binding checks; this is neither a
      // supported account reassignment nor a production session writer.
      if (change === 'owner') await client.query('UPDATE public.session SET user_id=$1 WHERE id=$2', [other.user.id, fixture.actorSession.id]);
      else await client.query("UPDATE public.session SET token=token || '-fixture-replaced' WHERE id=$1", [fixture.actorSession.id]);
    } finally {
      resume.resolve();
    }
    assertAcknowledgementDenied(await acknowledgement.attempt);
    assert.deepEqual(await snapshot(fixture.person.user.id), before);
  });

  await check('current session: expiry after the user-lock wait is rejected by a read-only same-connection recheck', async () => {
    const fixture = await setup();
    const before = await snapshot(fixture.person.user.id);
    const blocker = await client.connect();
    let acknowledgement;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM public."user" WHERE id=$1 FOR NO KEY UPDATE', [fixture.person.user.id]);
      acknowledgement = runAttempt(() => acknowledgeExact(fixture.person, fixture.version));
      await observeBlock(acknowledgement, blocker.processID);
      await client.query("UPDATE public.session SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [fixture.actorSession.id]);
    } finally {
      await blocker.query('COMMIT').catch(() => {});
      blocker.release();
      await acknowledgement?.attempt;
    }
    assertAcknowledgementDenied(await acknowledgement.attempt);
    assert.deepEqual(await snapshot(fixture.person.user.id), before);
    assert.equal((await client.query('SELECT id FROM public.session WHERE id=$1', [fixture.actorSession.id])).rows.length, 1, 'The explicitly read-only transaction check must not perform expired-session cleanup');
    assert(!acknowledgement.queries.some(({ sql }) => deletesSession(sql)));
    return { postgresConfirmedIndependentLockWait: true, expiredRowPreservedByReadOnlyCheck: true };
  });

  await check('current session: actual wall-clock expiry while the session lock waits cannot use transaction-start time', async () => {
    const fixture = await setup();
    const before = await snapshot(fixture.person.user.id);
    const blocker = await client.connect();
    let acknowledgement;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM public.session WHERE id=$1 FOR UPDATE', [fixture.actorSession.id]);
      acknowledgement = runAttempt(() => acknowledgeExact(fixture.person, fixture.version));
      await observeBlock(acknowledgement, blocker.processID);
      await blocker.query("UPDATE public.session SET expires_at=clock_timestamp()+interval '150 milliseconds' WHERE id=$1", [fixture.actorSession.id]);
      await deadline((async () => {
        while (!(await blocker.query('SELECT clock_timestamp()>=expires_at AS expired FROM public.session WHERE id=$1', [fixture.actorSession.id])).rows[0].expired) await delay(10);
      })(), 'The controlled future expiry never elapsed');
    } finally {
      await blocker.query('COMMIT').catch(() => {});
      blocker.release();
      await acknowledgement?.attempt;
    }
    assertAcknowledgementDenied(await acknowledgement.attempt);
    assert.deepEqual(await snapshot(fixture.person.user.id), before);
    assert(!acknowledgement.queries.some(({ sql }) => deletesSession(sql)));
    return { postgresConfirmedIndependentLockWait: true, expiryAdvancedAfterTransactionStart: true };
  });

  for (const repeated of [false, true]) await check('current session: expiry between recheck and ' + (repeated ? 'idempotent replay' : 'the acknowledgement write') + ' is rejected at the actual batch operation', async () => {
    const fixture = await setup();
    if (repeated) await acknowledgeExact(fixture.person, fixture.version);
    const before = await snapshot(fixture.person.user.id);
    // Set expiry before starting: the helper's SHARE lock intentionally blocks
    // another connection from rewriting the session while it authorizes work.
    await client.query("UPDATE public.session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [fixture.actorSession.id]);
    let paused = false;
    const outcome = await runAttempt(() => acknowledgeExact(fixture.person, fixture.version), async (details, run) => {
      if (!paused && writesAcknowledgement(details.sql)) {
        paused = true;
        await deadline((async () => {
          while (!(await client.query('SELECT clock_timestamp()>=expires_at AS expired FROM public.session WHERE id=$1', [fixture.actorSession.id])).rows[0].expired) await delay(10);
        })(), 'The post-recheck expiry never elapsed');
      }
      return run();
    }).attempt;
    assert(paused, 'The session must have remained live through the initial transactional recheck');
    assertAcknowledgementDenied(outcome);
    assert.deepEqual(await snapshot(fixture.person.user.id), before);
  });

  await check('current session: failure after the real acknowledgement write rolls it back without leaking SQL details', async () => {
    const fixture = await setup();
    const before = await snapshot(fixture.person.user.id);
    let injected = false;
    const result = await runAttempt(() => acknowledgeExact(fixture.person, fixture.version), async (details, run) => {
      const saved = await run();
      if (!injected && writesAcknowledgement(details.sql)) {
        injected = true;
        throw new Error('Synthetic post-write current-session failure; private fixture details');
      }
      return saved;
    }).attempt;
    assert(injected);
    assert.equal(result.accepted, false);
    assert.equal(result.error.statusCode, 500);
    assert.equal(result.error.body.code, 'RECOVERY_CODES_ACKNOWLEDGEMENT_NOT_SAVED');
    assert(!JSON.stringify(result.error.body).includes('Synthetic post-write'));
    assert.deepEqual(await snapshot(fixture.person.user.id), before);
  });

  await check('current session: simultaneous valid acknowledgements wait on the user and commit one marker write', async () => {
    const fixture = await setup();
    const reached = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let paused = false;
    let second;
    const first = runAttempt(() => acknowledgeExact(fixture.person, fixture.version), async (details, run) => {
      const result = await run();
      if (!paused && writesAcknowledgement(details.sql)) {
        paused = true;
        reached.resolve(details.processId);
        await resume.promise;
      }
      return result;
    });
    try {
      const firstPid = await deadline(Promise.race([reached.promise, first.attempt.then(() => assert.fail('First acknowledgement did not pause'))]), 'No first acknowledgement write');
      second = runAttempt(() => acknowledgeExact(fixture.person, fixture.version));
      await observeBlock(second, firstPid);
    } finally {
      resume.resolve();
      await Promise.allSettled([first.attempt, second?.attempt]);
    }
    assert.equal((await first.attempt).accepted, true);
    assert.equal((await second.attempt).accepted, true);
    const updates = [...first.queries, ...second.queries].filter(({ sql }) => writesAcknowledgement(sql));
    assert.equal(updates.reduce((count, query) => count + query.rowCount, 0), 1, 'The repeated guarded UPDATE may match zero rows; only one marker change commits');
    assert.equal((await snapshot(fixture.person.user.id)).user.recovery_codes_acknowledged_version, fixture.version);
    return { postgresConfirmedIndependentLockWait: true, markerWrites: 1 };
  });

  await check('confirmed sign-out: a failed DELETE returns503 without clearing cookies; the retained session can retry', async () => {
    const fixture = await setup();
    const signingOut = copyJar(fixture.person.jar);
    const cookiesBefore = signingOut.header();
    let injected = false;
    const outcome = await runAttempt(() => request('/sign-out', {}, signingOut), (details, run) => {
      if (!injected && deletesSession(details.sql)) {
        injected = true;
        return Promise.reject(new Error('Synthetic native sign-out DELETE failure'));
      }
      return run();
    }).attempt;
    assert(injected);
    assert.equal(outcome.accepted, true);
    assert.equal(outcome.value.status, 503);
    assert.equal(outcome.value.data.code, 'LOGOUT_NOT_CONFIRMED');
    assert.notEqual(outcome.value.data.success, true);
    assert.equal(outcome.value.headers.getSetCookie().length, 0);
    assert.equal(outcome.value.headers.get('location'), null);
    assert.equal(signingOut.header(), cookiesBefore);
    assert.equal((await client.query('SELECT id FROM public.session WHERE id=$1', [fixture.actorSession.id])).rows.length, 1);
    assert.equal((await runAttempt(() => acknowledgeExact(fixture.person, fixture.version)).attempt).accepted, true, 'The session remains live until server revocation actually succeeds');
    const retry = await runAttempt(() => request('/sign-out', {}, signingOut)).attempt;
    assertNativeSuccess(retry);
    await assertActorSessionGone(fixture);
    return { failedLogoutStatus: outcome.value.status, cookieClearedOnFailure: false, retryConfirmed: true };
  });
}
