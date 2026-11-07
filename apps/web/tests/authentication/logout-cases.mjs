import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const { AbortController, Headers, URL } = globalThis;

function deadline(promise, message) {
  const controller = new AbortController();
  return Promise.race([
    promise,
    delay(5_000, undefined, { signal: controller.signal }).then(() => assert.fail(message)),
  ]).finally(() => controller.abort());
}

export async function checkLogoutConfirmation({ check, client, context, raceRequest, request, seed, enable, snapshot, CookieJar, password, acknowledgeExact, runtime, headersFor }) {
  function copyJar(jar) {
    const copied = new CookieJar();
    copied.values = new Map(jar.values);
    return copied;
  }

  async function setup({ codes = false, control = false } = {}) {
    const person = await seed();
    const version = codes ? (await enable(person)).data.recoveryCodesVersion : undefined;
    const sessions = (await client.query('SELECT id, token, user_id, expires_at FROM public.session WHERE user_id=$1', [person.user.id])).rows;
    assert.equal(sessions.length, 1);
    let controlling;
    if (control) {
      const signedIn = await request('/sign-in/email', { email: person.user.email, password });
      assert.equal(signedIn.status, 200);
      assert(!signedIn.data.twoFactorRedirect);
      controlling = { ...person, jar: signedIn.jar };
    }
    return { person, session: sessions[0], version, controlling };
  }

  const deletesSession = (sql) => /^delete\s+from\s+"session"/i.test(sql);
  const confirmsAbsence = (sql) => /^select\s+(?:"session"\.)?"id"\s+from\s+"session"(?:\s|$)/i.test(sql) && /\blimit\b/i.test(sql);

  function runAttempt(work, query) {
    const queries = [];
    const attempt = raceRequest.run({ async query(details, run) {
      queries.push({ sql: details.sql, processId: details.processId });
      return query ? query(details, run) : run();
    } }, work);
    return { attempt, queries };
  }

  function signOut(jar, direct = false, body = {}) {
    return request('/sign-out', body, jar, {}, direct ? 'signOut' : undefined);
  }

  async function sessionExists(fixture) {
    return (await client.query('SELECT id FROM public.session WHERE id=$1', [fixture.session.id])).rows.length === 1;
  }

  function assertConfirmed(result, jar) {
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.success, true);
    assert(result.headers.getSetCookie().some((cookie) => cookie.startsWith(context.authCookies.sessionToken.name + '=') && /max-age=0/i.test(cookie)), 'Only confirmed completion may publish native session-cookie clearing');
    assert.equal(jar.values.has(context.authCookies.sessionToken.name), false);
  }

  function assertUnconfirmed(result, jar, cookiesBefore, fixture) {
    assert.equal(result.status, 503, JSON.stringify(result.data));
    assert.equal(result.data.code, 'LOGOUT_NOT_CONFIRMED');
    assert.notEqual(result.data.success, true);
    assert.equal(result.headers.getSetCookie().length, 0);
    assert.equal(result.headers.get('location'), null);
    assert.equal(jar.header(), cookiesBefore, 'Failed confirmation must retain the browser credential for retry');
    const publicBody = JSON.stringify(result.data);
    for (const privateValue of [fixture.session.token, cookiesBefore, password, 'Synthetic logout fixture failure']) {
      assert(privateValue.length > 0);
      assert(!publicBody.includes(privateValue), 'Failure responses must not expose credentials or database failure details');
    }
  }

  for (const direct of [false, true]) {
    const entry = direct ? 'direct Better Auth API' : 'in-process HTTP handler';

    await check(entry + ': logout confirms the server row is absent before publishing native success and cookies', async () => {
      const fixture = await setup();
      const signingOut = copyJar(fixture.person.jar);
      const operation = runAttempt(() => signOut(signingOut, direct));
      const result = await operation.attempt;
      assertConfirmed(result, signingOut);
      assert.equal(await sessionExists(fixture), false);
      const deletion = operation.queries.findIndex(({ sql }) => deletesSession(sql));
      const confirmation = operation.queries.findIndex(({ sql }, index) => index > deletion && confirmsAbsence(sql));
      assert(deletion >= 0 && confirmation > deletion, 'The absence read must follow the native deletion attempt');
      assert.equal(operation.queries.filter(({ sql }) => deletesSession(sql)).length, 1, 'The wrapper must not call native deletion twice');
    });

    await check(entry + ': a swallowed native DELETE failure returns503 without success headers and can be retried', async () => {
      const fixture = await setup();
      const signingOut = copyJar(fixture.person.jar);
      const cookiesBefore = signingOut.header();
      let injected = false;
      const failed = await runAttempt(() => signOut(signingOut, direct), (details, run) => {
        if (!injected && deletesSession(details.sql)) {
          injected = true;
          return Promise.reject(new Error('Synthetic logout fixture failure: ' + fixture.session.token));
        }
        return run();
      }).attempt;
      assert(injected);
      assertUnconfirmed(failed, signingOut, cookiesBefore, fixture);
      assert.equal(await sessionExists(fixture), true);
      const retry = await signOut(signingOut, direct);
      assertConfirmed(retry, signingOut);
      assert.equal(await sessionExists(fixture), false);
    });

    await check(entry + ': unavailable confirmation rolls back deletion and retains the same cookie for retry', async () => {
      const fixture = await setup();
      const signingOut = copyJar(fixture.person.jar);
      const cookiesBefore = signingOut.header();
      let deleted = false;
      let injected = false;
      const failed = await runAttempt(() => signOut(signingOut, direct), async (details, run) => {
        if (deleted && !injected && confirmsAbsence(details.sql)) {
          injected = true;
          throw new Error('Synthetic logout fixture failure: confirmation ' + fixture.session.token);
        }
        const result = await run();
        if (deletesSession(details.sql)) deleted = true;
        return result;
      }).attempt;
      assert(deleted && injected);
      assertUnconfirmed(failed, signingOut, cookiesBefore, fixture);
      assert.equal(await sessionExists(fixture), true, 'Deletion must roll back when its confirmation cannot complete');
      const retry = await signOut(signingOut, direct);
      assertConfirmed(retry, signingOut);
      assert.equal(await sessionExists(fixture), false);
    });

    await check(entry + ': an expired row left by failed deletion is still unconfirmed, rather than treated as absent', async () => {
      const fixture = await setup();
      await client.query("UPDATE public.session SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [fixture.session.id]);
      const signingOut = copyJar(fixture.person.jar);
      const cookiesBefore = signingOut.header();
      let injected = false;
      const failed = await runAttempt(() => signOut(signingOut, direct), (details, run) => {
        if (!injected && deletesSession(details.sql)) {
          injected = true;
          return Promise.reject(new Error('Synthetic logout fixture failure: expired row'));
        }
        return run();
      }).attempt;
      assert(injected);
      assertUnconfirmed(failed, signingOut, cookiesBefore, fixture);
      assert.equal(await sessionExists(fixture), true);
    });
  }

  await check('logout: failed deletion and unavailable confirmation together fail closed with the original cookie retained', async () => {
    const fixture = await setup();
    const signingOut = copyJar(fixture.person.jar);
    const cookiesBefore = signingOut.header();
    let failedDelete = false;
    let failedRead = false;
    const result = await runAttempt(() => signOut(signingOut), (details, run) => {
      if (!failedDelete && deletesSession(details.sql)) {
        failedDelete = true;
        return Promise.reject(new Error('Synthetic logout fixture failure: delete'));
      }
      if (failedDelete && !failedRead && confirmsAbsence(details.sql)) {
        failedRead = true;
        return Promise.reject(new Error('Synthetic logout fixture failure: read'));
      }
      return run();
    }).attempt;
    assert(failedDelete && failedRead);
    assertUnconfirmed(result, signingOut, cookiesBefore, fixture);
    assert.equal(await sessionExists(fixture), true);
  });

  await check('logout: caught native database failures log only a fixed message, without credentials or SQL parameters', async () => {
    const fixture = await setup();
    const signingOut = copyJar(fixture.person.jar);
    const cookiesBefore = signingOut.header();
    const savedError = context.logger.error;
    const messages = [];
    const capture = (...args) => messages.push(args);
    let injected = false;
    let failed;
    context.logger.error = capture;
    try {
      failed = await runAttempt(() => signOut(signingOut), (details, run) => {
        if (!injected && deletesSession(details.sql)) {
          injected = true;
          return Promise.reject(new Error('Synthetic logout fixture failure: SQL DELETE session WHERE token=' + fixture.session.token));
        }
        return run();
      }).attempt;
      assert.equal(context.logger.error, capture, 'The wrapper must not replace the shared logger while invoking native logout');
    } finally {
      context.logger.error = savedError;
    }
    assert(injected);
    assertUnconfirmed(failed, signingOut, cookiesBefore, fixture);
    assert.deepEqual(messages, [['Authentication sign-out operation failed.']]);
    assert(!JSON.stringify(messages).includes(fixture.session.token));
    assert(!JSON.stringify(messages).includes('SQL DELETE'));
    assert.equal(await sessionExists(fixture), true);
    return { sanitizedNativeLogMessages: messages.length };
  });

  await check('logout: missing signed cookie retains native cleanup semantics without deleting another session', async () => {
    const fixture = await setup();
    const empty = new CookieJar();
    const operation = runAttempt(() => signOut(empty));
    assertConfirmed(await operation.attempt, empty);
    assert.equal(operation.queries.filter(({ sql }) => deletesSession(sql)).length, 0);
    assert.equal(await sessionExists(fixture), true);
  });

  await check('logout: an invalid cookie signature permits cleanup but cannot target a real session', async () => {
    const fixture = await setup();
    const malformed = copyJar(fixture.person.jar);
    malformed.values.set(context.authCookies.sessionToken.name, 'fixture-invalid-signature');
    const operation = runAttempt(() => signOut(malformed));
    assertConfirmed(await operation.attempt, malformed);
    assert.equal(operation.queries.filter(({ sql }) => deletesSession(sql)).length, 0);
    assert.equal(await sessionExists(fixture), true);
  });

  await check('logout: a valid cookie for an already absent row still confirms native cleanup', async () => {
    const fixture = await setup();
    // Explicit fixture preparation models a session revoked before this request.
    await client.query('DELETE FROM public.session WHERE id=$1', [fixture.session.id]);
    const signingOut = copyJar(fixture.person.jar);
    assertConfirmed(await signOut(signingOut), signingOut);
    assert.equal(await sessionExists(fixture), false);
  });

  await check('logout: an expired valid-cookie session is actually deleted before success', async () => {
    const fixture = await setup();
    await client.query("UPDATE public.session SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [fixture.session.id]);
    const signingOut = copyJar(fixture.person.jar);
    assertConfirmed(await signOut(signingOut), signingOut);
    assert.equal(await sessionExists(fixture), false);
  });

  await check('logout: repeating cleanup after success remains successful without another session deletion', async () => {
    const fixture = await setup();
    const signingOut = copyJar(fixture.person.jar);
    assertConfirmed(await signOut(signingOut), signingOut);
    const repeated = runAttempt(() => signOut(signingOut));
    assertConfirmed(await repeated.attempt, signingOut);
    assert.equal(repeated.queries.filter(({ sql }) => deletesSession(sql)).length, 0);
    assert.equal(await sessionExists(fixture), false);
  });

  await check('logout: confirmation covers the initiating sign-in group and preserves other established sign-in groups', async () => {
    const fixture = await setup({ control: true });
    const otherSession = (await client.query('SELECT id FROM public.session WHERE user_id=$1 AND id<>$2', [fixture.person.user.id, fixture.session.id])).rows[0];
    assert(otherSession);
    const signingOut = copyJar(fixture.person.jar);
    assertConfirmed(await signOut(signingOut), signingOut);
    assert.equal(await sessionExists(fixture), false);
    assert.equal((await client.query('SELECT id FROM public.session WHERE id=$1', [otherSession.id])).rows.length, 1);
    const other = await request('/get-session', undefined, fixture.controlling.jar);
    assert.equal(other.data?.session?.id, otherSession.id);
  });

  await check('logout: loss of the first successful response is safe to retry with the original signed cookie', async () => {
    const fixture = await setup();
    const retained = copyJar(fixture.person.jar);
    const originalCookies = retained.header();
    const responseOnlyJar = copyJar(retained);
    assertConfirmed(await signOut(responseOnlyJar), responseOnlyJar);
    assert.equal(retained.header(), originalCookies, 'The simulated lost response never updates the original browser jar');
    assert.equal(await sessionExists(fixture), false);
    assertConfirmed(await signOut(retained), retained);
    assert.equal(await sessionExists(fixture), false);
  });

  await check('logout: native concurrent revocation waits for failed logout to roll back; the retained alias confirms on retry', async () => {
    const fixture = await setup({ control: true });
    const signingOut = copyJar(fixture.person.jar);
    const cookiesBefore = signingOut.header();
    const reached = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const controller = new AbortController();
    let failedDelete = false;
    let paused = false;
    let revocation;
    const signingOutAttempt = runAttempt(() => signOut(signingOut), async (details, run) => {
      if (!failedDelete && deletesSession(details.sql)) {
        failedDelete = true;
        throw new Error('Synthetic logout fixture failure: concurrent delete');
      }
      if (failedDelete && !paused && confirmsAbsence(details.sql)) {
        paused = true;
        reached.resolve(details.processId);
        await resume.promise;
      }
      return run();
    });
    try {
      const signingOutPid = await deadline(Promise.race([reached.promise, signingOutAttempt.attempt.then(() => assert.fail('Logout completed before its post-delete confirmation pause'))]), 'Logout did not reach confirmation after the failed native deletion');
      revocation = runAttempt(() => request('/revoke-session', { token: fixture.session.token }, fixture.controlling.jar));
      // The logout transaction still owns the native row's FOR UPDATE lock.
      // Observe the real PostgreSQL wait before releasing confirmation; awaiting
      // revocation here would deadlock the fixture against its own pause.
      await deadline(Promise.race([
        (async () => {
          while (!controller.signal.aborted) {
            for (const revokingPid of new Set(revocation.queries.map(({ processId }) => processId))) {
              if (revokingPid === signingOutPid) continue;
              const observed = await client.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [signingOutPid, revokingPid]);
              if (observed.rows[0].blocked) return;
            }
            await delay(10, undefined, { signal: controller.signal }).catch(() => {});
          }
        })(),
        revocation.attempt.then(() => assert.fail('Native revocation completed before PostgreSQL reported its row-lock wait')),
      ]), 'PostgreSQL did not report native revocation waiting for the failed logout transaction');
    } finally {
      controller.abort();
      resume.resolve();
      await deadline(Promise.allSettled([signingOutAttempt.attempt, revocation?.attempt]), 'Logout or native revocation did not finish after the confirmation pause was released');
    }
    assert(failedDelete && paused);
    assertUnconfirmed(await signingOutAttempt.attempt, signingOut, cookiesBefore, fixture);
    assert(signingOutAttempt.queries.some(({ sql }) => /^rollback\b/i.test(sql)), 'Failed logout must release its locks by rolling back');
    assert.equal((await revocation.attempt).status, 200);
    assert.equal(await sessionExists(fixture), false);
    assert.equal((await client.query('SELECT native_session_id FROM public.session_reference WHERE native_session_id=$1', [fixture.session.id])).rows.length, 1, 'The retired credential alias must remain available after native revocation');
    assertConfirmed(await signOut(signingOut), signingOut);
    assert.equal(await sessionExists(fixture), false);
    return { actualNativeConcurrentRevoker: true, postgresConfirmedIndependentLockWait: true, failedLogoutRolledBackBeforeNativeRevocation: true, retainedAliasRetryConfirmed: true };
  });

  await check('logout: preserved native endpoint metadata rejects an invalid body before account changes', async () => {
    const fixture = await setup();
    const signingOut = copyJar(fixture.person.jar);
    const cookiesBefore = signingOut.header();
    const result = await signOut(signingOut, false, { callbackURL: 17 });
    assert.equal(result.status, 400);
    assert.equal(result.headers.getSetCookie().length, 0);
    assert.equal(signingOut.header(), cookiesBefore);
    assert.equal(await sessionExists(fixture), true);
  });

  await check('logout: confirmed deletion prevents the original credential from acknowledging enrollment codes', async () => {
    const fixture = await setup({ codes: true });
    const before = await snapshot(fixture.person.user.id);
    const signingOut = copyJar(fixture.person.jar);
    assertConfirmed(await signOut(signingOut), signingOut);
    await assert.rejects(() => acknowledgeExact(fixture.person, fixture.version), (error) => error.statusCode === 401 && error.body.code === 'UNAUTHORIZED');
    assert.deepEqual(await snapshot(fixture.person.user.id), before);
  });

  await check('logout: the direct API default throws503 without attached native clearing headers', async () => {
    const fixture = await setup();
    let injected = false;
    await assert.rejects(() => raceRequest.run({ query(details, run) {
      if (!injected && deletesSession(details.sql)) {
        injected = true;
        return Promise.reject(new Error('Synthetic logout fixture failure'));
      }
      return run();
    } }, () => runtime.getAuthentication().api.signOut({ headers: headersFor(fixture.person.jar), body: {} })), (error) => {
      assert.equal(error.statusCode, 503);
      assert.equal(error.body.code, 'LOGOUT_NOT_CONFIRMED');
      for (const key of [...Object.getOwnPropertyNames(error), ...Object.getOwnPropertySymbols(error)]) {
        const value = error[key];
        if (value instanceof Headers) {
          assert.equal(value.getSetCookie().length, 0);
          assert.equal(value.get('location'), null);
        }
      }
      return true;
    });
    assert(injected);
    assert.equal(await sessionExists(fixture), true);
  });

  await check('logout: direct API preserves native invalid-input400 without revocation', async () => {
    const fixture = await setup();
    await assert.rejects(() => runtime.getAuthentication().api.signOut({ headers: headersFor(fixture.person.jar), body: { callbackURL: 17 } }), (error) => error.statusCode === 400 && error.body.code === 'VALIDATION_ERROR');
    assert.equal(await sessionExists(fixture), true);
  });

  await check('logout: native provider redirect is retained on confirmation and withheld on failed revocation', async () => {
    const fixture = await setup();
    // Fixture-only provider metadata exercises native redirect behavior without
    // selecting a provider or making any external request.
    const providerId = 'synthetic-logout-provider';
    const logoutUrl = 'https://fixture-provider.example.test/logout';
    let calls = 0;
    const providers = context.socialProviders;
    const originalLength = providers.length;
    providers.push({ id: providerId, createEndSessionURL: async () => { calls++; return new URL(logoutUrl); } });
    try {
      await context.internalAdapter.createAccount({ userId: fixture.person.user.id, providerId, accountId: 'synthetic-provider-account', idToken: 'synthetic-provider-token' });
      const signingOut = copyJar(fixture.person.jar);
      const before = signingOut.header();
      let injected = false;
      const denied = await runAttempt(() => signOut(signingOut), (details, run) => {
        if (!injected && deletesSession(details.sql)) {
          injected = true;
          return Promise.reject(new Error('Synthetic logout fixture failure'));
        }
        return run();
      }).attempt;
      assert(injected);
      assertUnconfirmed(denied, signingOut, before, fixture);
      assert.equal(calls, 1, 'Native provider behavior must still run once before confirmation');
      assert(!JSON.stringify(denied.data).includes(logoutUrl));
      const confirmed = await signOut(signingOut);
      assertConfirmed(confirmed, signingOut);
      assert.equal(calls, 2);
      assert.equal(confirmed.data.url, logoutUrl);
      assert.equal(confirmed.data.redirect, true);
      assert.equal(confirmed.headers.get('location'), logoutUrl);
    } finally {
      providers.length = originalLength;
    }
  });
}
