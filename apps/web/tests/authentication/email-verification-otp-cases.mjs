import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';
import { createEmailVerificationToken } from 'better-auth/api';
import { createSoftwareAuthenticator } from './passkey-authenticator.mjs';

const { AbortController, Headers, Request } = globalThis;
const locksEmail = sql => /pg_advisory_xact_lock\(hashtextextended\(/i.test(sql);
const rootCommit = sql => /^commit\b/i.test(sql);
const insertsCode = sql => /^insert\s+into\s+"verification"\s/i.test(sql);
const verifiesAccount = sql => /^update\s+"user"\s/i.test(sql) && sql.includes('"email_verified"');
const locksUser = sql => /^select\b/i.test(sql) && /\bfrom\s+"user"/i.test(sql) && /\bfor\s+no\s+key\s+update\b/i.test(sql);
const cleansExpiredCodes = sql => /^delete\s+from\s+"verification"\s/i.test(sql) && /"expires_at"\s*</i.test(sql);

function deadline(work, message, milliseconds = 8_000) {
  const controller = new AbortController();
  return Promise.race([work, delay(milliseconds, undefined, { signal: controller.signal }).then(() => assert.fail(message))])
    .finally(() => controller.abort());
}

/** Native handlers against the caller's private, disposable PostgreSQL fixture. */
export async function checkEmailVerificationOTP({
  check, client, context, raceRequest, request, CookieJar, auth, origin, password,
  verificationEmails, nativeRuntimeIdentity, makeRateLimitedAuth,
  seed, enable, verifyEnrollment, createOTP, symmetricDecrypt, runtime, headersFor,
  setOTPUpdateOverride, setOTPDelivery,
}) {
  let counter = 0;
  let hash;
  const identifier = email => `email-verification-otp-${email.toLowerCase()}`;
  const records = async email => (await client.query('SELECT id,identifier,value,expires_at FROM public.verification WHERE identifier=$1 ORDER BY created_at DESC,id', [identifier(email)])).rows;
  const account = async email => (await client.query('SELECT id,email_verified FROM public."user" WHERE email=$1', [email.toLowerCase()])).rows[0];
  const sessionCount = async userId => Number((await client.query('SELECT count(*) AS count FROM public.session WHERE user_id=$1', [userId])).rows[0].count);
  const emailsFor = email => verificationEmails.filter(message => message.email === email.toLowerCase());
  const wrongCode = 'not-a-six-digit-code';

  async function person() {
    hash ??= await context.password.hash(password);
    const user = await context.internalAdapter.createUser({ name: 'Synthetic Email Verification',
      email: `email-otp-${++counter}@example.invalid`, emailVerified: false, twoFactorEnabled: false });
    await context.internalAdapter.createAccount({ userId: user.id, accountId: user.id, providerId: 'credential', password: hash });
    return user;
  }
  async function issue(user, { locale = 'en', direct = false, concurrent = false } = {}) {
    const before = emailsFor(user.email).length;
    const result = await request('/email-otp/send-verification-otp', { email: user.email, type: 'email-verification' },
      new CookieJar(), { 'x-jambo-finance-locale': locale }, direct ? 'sendVerificationOTP' : undefined);
    assert.equal(result.status, 200);
    assert.deepEqual(result.data, { success: true });
    if (concurrent) assert(emailsFor(user.email).length >= before + 1);
    else assert.equal(emailsFor(user.email).length, before + 1);
    const message = emailsFor(user.email).at(-1);
    assert.match(message.otp, /^[0-9]{6}$/);
    assert.equal(message.type, 'email-verification');
    assert.equal(message.locale, locale);
    return message;
  }
  function scheduleOnlyIssue(user) {
    const plugin = context.options.plugins.find(value => value.id === 'email-otp');
    assert(plugin?.endpoints.sendVerificationOTP);
    const scheduled = [];
    const requestContext = {
      ...context,
      responseHeaders: new Headers(),
      runInBackgroundOrAwait(promise) {
        // A production scheduler registers work and returns immediately. The
        // application must await released delivery without relying on this.
        scheduled.push(Promise.resolve(promise).catch(() => {}));
        return undefined;
      },
    };
    const body = { email: user.email, type: 'email-verification' };
    const headers = headersFor(new CookieJar(), { 'content-type': 'application/json' });
    return {
      scheduled, context: requestContext,
      run: () => plugin.endpoints.sendVerificationOTP({
        body, headers, request: new Request(`${origin}/api/auth/email-otp/send-verification-otp`, {
          method: 'POST', headers, body: JSON.stringify(body),
        }),
        context: requestContext, asResponse: false, returnHeaders: true, returnStatus: true,
      }),
    };
  }
  const verify = (user, otp, direct = false) => request('/email-otp/verify-email', { email: user.email, otp },
    new CookieJar(), {}, direct ? 'verifyEmailOTP' : undefined);
  function rejected(result, code) {
    assert([400, 403].includes(result.status));
    assert.equal(result.data.code, code);
    assert.equal(result.headers.getSetCookie().length, 0);
    assert(!result.data.token && !result.data.session);
  }
  function unavailable(result) {
    assert.equal(result.status, 503);
    assert.equal(result.data.code, 'EMAIL_VERIFICATION_UNAVAILABLE');
    assert.equal(result.headers.getSetCookie().length, 0);
    assert(!JSON.stringify(result.data).includes('Synthetic private OTP failure'));
  }
  function attempt(work, query) {
    const queries = [];
    const promise = raceRequest.run({ async query(details, run) {
      queries.push(details);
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
            for (const pid of new Set(operation.queries.map(query => query.processId))) {
              if (pid !== blockerPid && (await client.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [blockerPid, pid])).rows[0].blocked) return pid;
            }
            await delay(10, undefined, { signal: controller.signal }).catch(() => {});
          }
        })(),
        operation.promise.then(() => assert.fail('Contender finished before its independent email lock wait')),
      ]), 'PostgreSQL did not confirm the email lock wait');
    } finally { controller.abort(); }
  }
  async function ordered(winner, contender, hold = locksEmail, { afterWinnerLocked, beforeRelease } = {}) {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let held = false;
    let second;
    const first = attempt(winner, async (details, run) => {
      const result = await run();
      if (!held && hold(details.sql)) {
        held = true;
        entered.resolve(details.processId);
        await resume.promise;
      }
      return result;
    });
    try {
      const pid = await deadline(Promise.race([entered.promise,
        first.promise.then(() => assert.fail('Winner completed before the intended email barrier'))]), 'Winner did not reach its email barrier');
      await afterWinnerLocked?.();
      second = attempt(contender);
      assert.notEqual(await observeWait(second, pid), pid);
      await beforeRelease?.(second);
      resume.resolve();
      const [firstResult, secondResult] = await deadline(Promise.all([first.promise, second.promise]), 'Email operations did not finish after release');
      return { firstResult, secondResult, postgresConfirmedIndependentLockWait: true };
    } finally {
      resume.resolve();
      await deadline(Promise.allSettled([first.promise, second?.promise]), 'Email race cleanup did not finish');
    }
  }

  await check('email OTP native handlers run under the restricted application identity', async () => {
    assert.equal(nativeRuntimeIdentity?.role_name, 'auth_runtime_fixture');
    assert.equal(nativeRuntimeIdentity.is_superuser, false);
    assert.equal(nativeRuntimeIdentity.can_create_objects, false);
    assert.equal(nativeRuntimeIdentity.can_update_email, false);
    assert.equal(nativeRuntimeIdentity.can_update_all_user_columns, false);
    assert.equal(context.options.emailVerification.autoSignInAfterVerification, false);
    assert.equal(context.options.emailAndPassword.requireEmailVerification, true);
    assert.equal(context.options.emailAndPassword.revokeSessionsOnPasswordReset, true);
  });

  await check('resend waits for provider acceptance after committing and releasing its PostgreSQL locks', async () => {
    const user = await person(), send = scheduleOnlyIssue(user);
    const entered = Promise.withResolvers(), accepted = Promise.withResolvers();
    let committed = false, settled = false;
    setOTPDelivery(async () => {
      assert.equal(committed, true, 'Provider work must start only after code commit.');
      entered.resolve();
      await accepted.promise;
    });
    const operation = attempt(send.run, async (details, run) => {
      const result = await run();
      if (rootCommit(details.sql)) committed = true;
      return result;
    }).promise.finally(() => { settled = true; });
    try {
      await deadline(Promise.race([entered.promise,
        operation.then(() => assert.fail('Resend finished before provider acceptance began'))]), 'Provider boundary was not reached');
      await delay(0);
      assert.equal(settled, false, 'A scheduled but pending send must not become HTTP/API success.');
      assert.equal((await records(user.email)).length, 1, 'The stored code is visible to another connection.');
      const inspector = await client.connect();
      try {
        await inspector.query('BEGIN');
        assert.equal((await inspector.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS acquired',
          [`email-verification-otp:${user.email}`])).rows[0].acquired, true);
        assert.equal((await inspector.query('SELECT id FROM public."user" WHERE id=$1 FOR NO KEY UPDATE NOWAIT', [user.id])).rows[0].id, user.id);
      } finally { await inspector.query('ROLLBACK'); inspector.release(); }
      accepted.resolve();
      assert.deepEqual((await operation).response, { success: true });
      assert.equal(send.scheduled.length, 1, 'Only native intent preparation may use the background scheduler.');
      return { providerAcceptanceAwaited: true, codeCommittedBeforeDelivery: true, databaseLocksReleasedWhilePending: true };
    } finally {
      accepted.resolve(); setOTPDelivery(null);
      await deadline(Promise.allSettled([operation, ...send.scheduled]), 'Pending-delivery fixture did not finish');
    }
  });

  for (const failure of ['provider rejection', 'network timeout']) await check(`resend ${failure} is a sanitized delivery failure after committed native issuance`, async () => {
    const user = await person(), send = scheduleOnlyIssue(user);
    const count = verificationEmails.length;
    setOTPDelivery(async () => { throw new Error(`Synthetic private OTP ${failure}`); });
    try {
      await assert.rejects(send.run(), error => {
        assert.equal(error.statusCode, 503);
        assert.equal(error.body.code, 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE');
        assert(!JSON.stringify(error.body).includes('Synthetic private'));
        return true;
      });
      assert.equal((await records(user.email)).length, 1, 'Mail failure must not undo the committed native code.');
      assert.equal(verificationEmails.length, count, 'The captured provider must not record acceptance after rejection.');
      assert.equal(send.context.responseHeaders.getSetCookie().length, 0);
      assert.equal(send.context.newSession, null);
      assert.equal(send.scheduled.length, 1);
    } finally { setOTPDelivery(null); await Promise.all(send.scheduled); }
  });

  await check('the actual runtime profile still denies an email-column rewrite', async () => {
    const user = await person();
    let denied;
    try { await context.internalAdapter.updateUser(user.id, { email: user.email }); }
    catch (error) {
      // Drizzle wraps SQLSTATE in cause. Never print SQL, values or messages.
      for (let cause = error, depth = 0; cause && depth < 5; cause = cause.cause, depth++) {
        if (cause.code === '42501') denied = cause.code;
      }
    }
    assert.equal(denied, '42501');
    assert.equal((await account(user.email)).email_verified, false);
    return { effectiveEmailUpdateDenied: true, postgresSqlState: denied };
  });

  for (const change of ['account', 'email']) await check(`a changed native verification ${change} is rejected and its consumed code rolls back`, async () => {
    const user = await person(), other = await person();
    const message = await issue(user);
    const before = await records(user.email);
    try {
      setOTPUpdateOverride(change === 'account' ? { userId: other.id } : { email: other.email });
      unavailable(await verify(user, message.otp));
    } finally { setOTPUpdateOverride(null); }
    assert.deepEqual(await records(user.email), before);
    assert.equal((await account(user.email)).email_verified, false);
    assert.equal((await account(other.email)).email_verified, false);
    assert.equal(await sessionCount(user.id), 0);
    assert.equal(await sessionCount(other.id), 0);
    assert.equal((await verify(user, message.otp)).status, 200, 'The original code must remain usable after rollback');
    assert.deepEqual(await records(user.email), []);
    assert.equal((await account(other.email)).email_verified, false);
    return { nativeUpdateArgumentsAlteredByFixtureOnly: true, postgresConsumeRolledBack: true };
  });

  await check('real signup commits its account before issuing exactly one hashed code and no session', async () => {
    const email = 'otp-signup@example.invalid';
    const before = verificationEmails.length;
    let codeInsertSeen = false;
    let accountCommittedBeforeCode = false;
    const operation = attempt(() => request('/sign-up/email', { name: 'Synthetic Signup OTP', email, password,
      callbackURL: `${origin}/sw/sign-in` }, new CookieJar(), { 'x-jambo-finance-locale': 'sw' }), async (details, run) => {
      if (insertsCode(details.sql)) {
        codeInsertSeen = true;
        accountCommittedBeforeCode = Boolean(await account(email));
      }
      if (rootCommit(details.sql)) assert.equal(verificationEmails.length, before, 'Mail cannot precede either account/code commit');
      return run();
    });
    const result = await operation.promise;
    assert.equal(result.status, 200);
    assert.equal(result.data.emailVerification, 'requested');
    assert.equal(result.data.token, null);
    assert.equal(result.headers.getSetCookie().length, 0);
    assert(codeInsertSeen && accountCommittedBeforeCode);
    const messages = emailsFor(email);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].locale, 'sw');
    const rows = await records(email);
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].value, `${messages[0].otp}:0`);
    assert(rows[0].value.endsWith(':0'));
    assert(rows[0].expires_at.getTime() > Date.now() + 295_000);
    assert(rows[0].expires_at.getTime() <= Date.now() + 300_000);
    const saved = await account(email);
    assert.equal(saved.email_verified, false);
    assert.equal(await sessionCount(saved.id), 0);
    const denied = await request('/sign-in/email', { email, password });
    assert.equal(denied.data.code, 'EMAIL_NOT_VERIFIED');
    assert.equal(emailsFor(email).length, 1);
  });

  for (const direct of [false, true]) await check(`${direct ? 'direct API' : 'HTTP'} signup storage failure returns an explicit unconfirmed receipt and allows resend`, async () => {
    const email = direct ? 'otp-signup-direct-failure@example.invalid' : 'otp-signup-failure@example.invalid';
    const count = verificationEmails.length;
    const result = await attempt(() => request('/sign-up/email', { name: 'Synthetic Signup Storage Failure', email, password },
      new CookieJar(), {}, direct ? 'signUpEmail' : undefined),
      async (details, run) => { if (insertsCode(details.sql)) throw new Error('Synthetic private OTP failure'); return run(); }).promise;
    assert.equal(result.status, 200);
    assert.equal(result.data.emailVerification, 'unconfirmed');
    assert.equal(result.data.token, null);
    assert.equal(result.headers.getSetCookie().length, 0);
    assert(!JSON.stringify(result.data).includes('Synthetic private OTP failure'));
    const saved = await account(email);
    assert(saved, 'The successful account transaction precedes its OTP after-hook');
    assert.equal(saved.email_verified, false);
    assert.equal(await sessionCount(saved.id), 0);
    assert.deepEqual(await records(email), []);
    assert.equal(verificationEmails.length, count);
    const message = await issue({ ...saved, email });
    assert.equal((await verify({ ...saved, email }, message.otp)).status, 200);
  });

  await check('neutral duplicate signup cannot rotate or resend an existing code', async () => {
    const email = 'otp-signup@example.invalid';
    const before = await records(email);
    const count = verificationEmails.length;
    const realUser = await account(email);
    for (const verified of [false, true]) {
      await client.query('UPDATE public."user" SET email_verified=$1 WHERE id=$2', [verified, realUser.id]);
      const result = await request('/sign-up/email', { name: 'Synthetic Duplicate Signup', email, password },
        new CookieJar(), {}, 'signUpEmail');
      assert.equal(result.status, 200);
      assert.equal(result.data.emailVerification, 'requested');
      assert.equal(result.data.token, null);
      assert.notEqual(result.data.user.id, realUser.id, 'Keep the native neutral synthetic identity');
      assert.equal(result.headers.getSetCookie().length, 0);
      assert.deepEqual(await records(email), before);
      assert.equal(verificationEmails.length, count);
    }
  });

  await check('failed signup neither replaces an existing code nor sends another email', async () => {
    const email = 'otp-signup@example.invalid';
    const before = await records(email);
    const count = emailsFor(email).length;
    const result = await request('/sign-up/email', { name: 'Synthetic Invalid Signup', email, password: 'short' });
    assert(result.status >= 400);
    assert.deepEqual(await records(email), before);
    assert.equal(emailsFor(email).length, count);
  });

  await check('verification succeeds in place without creating a session and code replay rejects', async () => {
    const user = await person();
    // Direct API dispatch has no Request; the real sender defaults to English.
    // The HTTP signup case above proves explicit Swahili request propagation.
    const message = await issue(user, { direct: true });
    const result = await verify(user, message.otp, true);
    assert.equal(result.status, 200);
    assert.equal(result.data.status, true);
    assert.equal(result.data.token, null);
    assert.equal(result.data.user.id, user.id);
    assert.equal(result.headers.getSetCookie().length, 0);
    assert.equal((await account(user.email)).email_verified, true);
    assert.equal(await sessionCount(user.id), 0);
    assert.deepEqual(await records(user.email), []);
    rejected(await verify(user, message.otp), 'INVALID_OTP');
    const signedIn = await request('/sign-in/email', { email: user.email, password });
    assert.equal(signedIn.status, 200, 'Verified accounts still use the normal password sign-in');
  });

  await check('outstanding native verification links still redirect to their chosen locale without automatic sign-in', async () => {
    const user = await person();
    const token = await createEmailVerificationToken(context.secret, user.email);
    const callback = `${origin}/sw/sign-in?verified=1`;
    const path = `/verify-email?token=${encodeURIComponent(token)}&callbackURL=${encodeURIComponent(callback)}`;
    const count = verificationEmails.length;
    const result = await request(path);
    assert.equal(result.status, 302);
    assert.equal(result.headers.get('location'), callback);
    assert.equal(result.headers.getSetCookie().length, 0);
    assert.equal((await account(user.email)).email_verified, true);
    assert.equal(await sessionCount(user.id), 0);
    assert.equal(verificationEmails.length, count);
  });

  await check('three wrong guesses persist across failures and exhaust the native batch', async () => {
    const user = await person();
    const message = await issue(user);
    for (let count = 1; count <= 3; count++) {
      rejected(await verify(user, wrongCode, count % 2 === 0), 'INVALID_OTP');
      const rows = await records(user.email);
      assert.equal(rows.length, 1);
      assert(rows[0].value.endsWith(`:${count}`));
    }
    rejected(await verify(user, message.otp), 'TOO_MANY_ATTEMPTS');
    assert.deepEqual(await records(user.email), []);
    assert.equal((await account(user.email)).email_verified, false);
    const replacement = await issue(user);
    assert.equal((await verify(user, replacement.otp)).status, 200);
  });

  await check('expired codes reject and their native cleanup commits', async () => {
    const user = await person();
    const message = await issue(user);
    await client.query("UPDATE public.verification SET expires_at=clock_timestamp()-interval '1 second' WHERE identifier=$1", [identifier(user.email)]);
    rejected(await verify(user, message.otp), 'OTP_EXPIRED');
    assert.deepEqual(await records(user.email), []);
    assert.equal((await account(user.email)).email_verified, false);
  });

  await check('resend rotates the stored batch and leaves a single current code', async () => {
    const user = await person();
    const old = await issue(user);
    const before = (await records(user.email))[0];
    let current = await issue(user);
    // Random six-digit generation may legitimately repeat a value. Obtain a
    // distinct sample before asserting rejection of the previous numeric code.
    for (let attempts = 0; current.otp === old.otp && attempts < 3; attempts++) current = await issue(user);
    assert.notEqual(current.otp, old.otp);
    const rows = await records(user.email);
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].id, before.id);
    rejected(await verify(user, old.otp), 'INVALID_OTP');
    assert.equal((await verify(user, current.otp)).status, 200);
  });

  await check('unknown recipients get the neutral send acknowledgement without stored codes or mail', async () => {
    const email = 'unknown-otp@example.invalid';
    const count = verificationEmails.length;
    const result = await request('/email-otp/send-verification-otp', { email, type: 'email-verification' });
    assert.equal(result.status, 200);
    assert.deepEqual(result.data, { success: true });
    assert.deepEqual(await records(email), []);
    assert.equal(verificationEmails.length, count);
  });

  await check('OTP sign-in/reset/email-change purposes and unused endpoint methods are unavailable', async () => {
    const user = await person();
    const count = verificationEmails.length;
    for (const type of ['sign-in', 'forget-password', 'change-email']) {
      const body = { email: user.email, type };
      // Native direct dispatch rejects a before-hook APIError; HTTP dispatch
      // renders that same rejection. Do not manufacture a direct Response.
      await assert.rejects(() => request('/email-otp/send-verification-otp', body, new CookieJar(), {}, 'sendVerificationOTP'),
        error => error.statusCode === 403 && error.body?.code === 'EMAIL_OTP_PURPOSE_NOT_ALLOWED');
      const result = await request('/email-otp/send-verification-otp', body);
      assert.equal(result.status, 403);
      assert.equal(result.data.code, 'EMAIL_OTP_PURPOSE_NOT_ALLOWED');
    }
    for (const name of ['signInEmailOTP', 'requestPasswordResetEmailOTP', 'resetPasswordEmailOTP',
      'requestEmailChangeEmailOTP', 'changeEmailEmailOTP', 'createVerificationOTP', 'getVerificationOTP', 'checkVerificationOTP']) {
      assert.equal(typeof auth.api[name], 'undefined', name);
    }
    assert.equal(verificationEmails.length, count);
    assert.deepEqual(await records(user.email), []);
  });

  await check('resend storage failure restores the previous batch and publishes no mail', async () => {
    const user = await person();
    await issue(user);
    const before = await records(user.email);
    const count = verificationEmails.length;
    const result = await attempt(() => request('/email-otp/send-verification-otp', { email: user.email, type: 'email-verification' }),
      async (details, run) => { if (insertsCode(details.sql)) throw new Error('Synthetic private OTP failure'); return run(); }).promise;
    unavailable(result);
    assert.deepEqual(await records(user.email), before);
    assert.equal(verificationEmails.length, count);
  });

  await check('resend commit failure restores the previous batch and publishes no mail', async () => {
    const user = await person();
    await issue(user);
    const before = await records(user.email);
    const count = verificationEmails.length;
    const result = await attempt(() => request('/email-otp/send-verification-otp', { email: user.email, type: 'email-verification' }),
      async (details, run) => { if (rootCommit(details.sql)) throw new Error('Synthetic private OTP failure'); return run(); }).promise;
    unavailable(result);
    assert.deepEqual(await records(user.email), before);
    assert.equal(verificationEmails.length, count);
  });

  await check('verification account-write failure rolls consumption back for an honest retry', async () => {
    const user = await person();
    const message = await issue(user);
    const before = await records(user.email);
    const result = await attempt(() => verify(user, message.otp), async (details, run) => {
      if (verifiesAccount(details.sql)) throw new Error('Synthetic private OTP failure');
      return run();
    }).promise;
    unavailable(result);
    assert.deepEqual(await records(user.email), before);
    assert.equal((await account(user.email)).email_verified, false);
    assert.equal((await verify(user, message.otp)).status, 200);
  });

  await check('wrong-code attempt reinsert failure rolls back consumption instead of losing the batch', async () => {
    const user = await person();
    const message = await issue(user);
    const before = await records(user.email);
    const result = await attempt(() => verify(user, wrongCode), async (details, run) => {
      if (insertsCode(details.sql)) throw new Error('Synthetic private OTP failure');
      return run();
    }).promise;
    unavailable(result);
    assert.deepEqual(await records(user.email), before);
    assert.equal((await verify(user, message.otp)).status, 200);
  });

  await check('duplicate successful verification waits on PostgreSQL then rejects replay', async () => {
    const user = await person();
    const message = await issue(user);
    const race = await ordered(() => verify(user, message.otp),
      () => verify({ ...user, email: user.email.toUpperCase() }, message.otp, true));
    assert.equal(race.firstResult.status, 200);
    rejected(race.secondResult, 'INVALID_OTP');
    assert.equal(await sessionCount(user.id), 0);
    return { postgresConfirmedIndependentLockWait: race.postgresConfirmedIndependentLockWait };
  });

  await check('OTP waits for the MFA account lock before touching globally expired verification rows', async () => {
    const member = await seed();
    await enable(member);
    await verifyEnrollment(member);
    const [factor] = (await client.query('SELECT secret FROM public.two_factor WHERE user_id=$1', [member.user.id])).rows;
    const secret = await symmetricDecrypt({ key: context.secretConfig, data: factor.secret });
    const pending = await request('/sign-in/email', { email: member.user.email, password });
    assert.equal(pending.status, 200);
    assert.equal(pending.data.twoFactorRedirect, true);
    const message = await issue(member.user);
    const expiredId = 'otp-mfa-lock-order-expired-row';
    const race = await ordered(async () => request('/two-factor/verify-totp', { code: await createOTP(secret).totp() }, pending.jar),
      () => verify(member.user, message.otp), locksUser, {
        async afterWinnerLocked() {
          await client.query(`INSERT INTO public.verification(id,identifier,value,expires_at,created_at,updated_at)
            VALUES($1,$1,'synthetic-expired',clock_timestamp()-interval '1 second',clock_timestamp(),clock_timestamp())`, [expiredId]);
        },
        async beforeRelease(contender) {
          assert(!contender.queries.some(query => cleansExpiredCodes(query.sql)),
            'OTP must wait on the account before native global TTL cleanup can lock expired rows');
        },
      });
    assert.equal(race.firstResult.status, 200);
    assert.equal(race.secondResult.status, 200);
    assert.equal(race.secondResult.data.token, null);
    assert.equal(race.secondResult.headers.getSetCookie().length, 0);
    assert.equal((await client.query('SELECT count(*)::int AS count FROM public.verification WHERE id=$1', [expiredId])).rows[0].count, 0);
    return { postgresConfirmedIndependentLockWait: true, otpCleanupOnlyAfterAccountLock: true };
  });

  await check('resend cannot interleave between native wrong-code consumption and attempt reinsertion', async () => {
    const user = await person();
    await issue(user);
    // Hold after native reinsertion, while the outer transaction/advisory lock
    // remains open. Resend must wait rather than restoring an older generation.
    const race = await ordered(() => verify(user, wrongCode), () => issue(user), insertsCode);
    rejected(race.firstResult, 'INVALID_OTP');
    const rows = await records(user.email);
    assert.equal(rows.length, 1);
    assert(rows[0].value.endsWith(':0'));
    assert.equal((await verify(user, race.secondResult.otp)).status, 200);
    return { postgresConfirmedIndependentLockWait: race.postgresConfirmedIndependentLockWait };
  });

  await check('wrong verification queued after resend increments the current batch only', async () => {
    const user = await person();
    await issue(user);
    const race = await ordered(() => issue(user), () => verify(user, wrongCode, true));
    rejected(race.secondResult, 'INVALID_OTP');
    const rows = await records(user.email);
    assert.equal(rows.length, 1);
    assert(rows[0].value.endsWith(':1'));
    assert.equal((await verify(user, race.firstResult.otp)).status, 200);
    return { postgresConfirmedIndependentLockWait: race.postgresConfirmedIndependentLockWait };
  });

  await check('initial signup issuance and resend share the same PostgreSQL email lock', async () => {
    const email = 'otp-signup-race@example.invalid';
    const race = await ordered(() => request('/sign-up/email', { name: 'Synthetic Signup Race', email, password }),
      async () => {
        const saved = await account(email);
        assert(saved, 'The account must already be committed while initial OTP issuance is paused');
        return issue({ ...saved, email }, { concurrent: true });
      });
    assert.equal(race.firstResult.status, 200);
    assert.equal(race.firstResult.data.token, null);
    assert.equal(emailsFor(email).length, 2);
    assert.equal((await records(email)).length, 1);
    assert.equal((await verify({ email }, race.secondResult.otp)).status, 200);
    return { postgresConfirmedIndependentLockWait: race.postgresConfirmedIndependentLockWait };
  });

  await check('different email addresses do not share the advisory lock', async () => {
    const firstUser = await person();
    const secondUser = await person();
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let held = false;
    const first = attempt(() => issue(firstUser), async (details, run) => {
      const result = await run();
      if (!held && locksEmail(details.sql)) { held = true; entered.resolve(); await resume.promise; }
      return result;
    });
    try {
      await deadline(entered.promise, 'First email did not acquire its lock');
      const independent = await deadline(issue(secondUser), 'Another email was blocked by a shared lock');
      assert.match(independent.otp, /^[0-9]{6}$/);
    } finally {
      resume.resolve();
      await deadline(first.promise, 'First email did not finish after release');
    }
  });

  async function limited(instance, endpoint, body, address) {
    const response = await instance.handler(new Request(`${origin}/api/auth${endpoint}`, {
      method: 'POST', headers: { origin, host: new URL(origin).host, 'content-type': 'application/json',
        'x-forwarded-for': address, 'x-jambo-finance-locale': 'en' }, body: JSON.stringify(body),
    }));
    return { status: response.status, data: await response.json(), headers: response.headers };
  }
  function throttled(result) {
    assert.equal(result.status, 429);
    const seconds = Number(result.headers.get('x-retry-after'));
    assert(seconds > 0 && seconds <= 60);
    assert.equal(result.headers.getSetCookie().length, 0);
  }

  await check('database-backed send limits share three-per-minute counters across native instances for known and unknown recipients', async () => {
    const first = makeRateLimitedAuth();
    const second = makeRateLimitedAuth();
    const limitedContext = await first.$context;
    assert.equal(limitedContext.rateLimit.enabled, true);
    assert.equal(limitedContext.rateLimit.storage, 'database');
    const user = await person();
    const count = verificationEmails.length;
    for (const [email, ip] of [[user.email, '192.0.2.181'], ['unknown-limited-otp@example.invalid', '192.0.2.182']]) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = await limited(attempt % 2 === 0 ? first : second, '/email-otp/send-verification-otp', { email, type: 'email-verification' }, ip);
        assert.equal(result.status, 200);
        assert.deepEqual(result.data, { success: true });
      }
      throttled(await limited(second, '/email-otp/send-verification-otp', { email, type: 'email-verification' }, ip));
    }
    assert.equal(verificationEmails.length, count + 3);
    assert.equal((await records(user.email)).length, 1);
    assert.deepEqual(await records('unknown-limited-otp@example.invalid'), []);
    return { databaseRateLimitingEnabled: true, independentNativeInstances: 2 };
  });

  await check('enabled send limits do not permit another OTP purpose', async () => {
    const instance = makeRateLimitedAuth();
    const user = await person();
    const count = verificationEmails.length;
    const result = await limited(instance, '/email-otp/send-verification-otp', { email: user.email, type: 'sign-in' }, '192.0.2.183');
    assert.equal(result.status, 403);
    assert.equal(result.data.code, 'EMAIL_OTP_PURPOSE_NOT_ALLOWED');
    assert.equal(verificationEmails.length, count);
    assert.deepEqual(await records(user.email), []);
    return { databaseRateLimitingEnabled: true };
  });

  await check('database-backed verify limits span native instances and preserve the three-guess batch budget', async () => {
    const first = makeRateLimitedAuth();
    const second = makeRateLimitedAuth();
    const user = await person();
    const message = await issue(user);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const result = await limited(attempt % 2 === 0 ? first : second, '/email-otp/verify-email', { email: user.email, otp: wrongCode }, '192.0.2.184');
      rejected(result, 'INVALID_OTP');
      assert((await records(user.email))[0].value.endsWith(`:${attempt}`));
    }
    throttled(await limited(second, '/email-otp/verify-email', { email: user.email, otp: message.otp }, '192.0.2.184'));
    assert((await records(user.email))[0].value.endsWith(':3'));
    // A different IP gets a fresh transport quota, never a fresh code budget.
    rejected(await limited(first, '/email-otp/verify-email', { email: user.email, otp: message.otp }, '192.0.2.185'), 'TOO_MANY_ATTEMPTS');
    assert.equal((await account(user.email)).email_verified, false);
    assert.deepEqual(await records(user.email), []);
    return { databaseRateLimitingEnabled: true, independentNativeInstances: 2 };
  });

  await check('an existing verified account can repeat email OTP without replacing its password, authenticator, recovery batch or passkey', async () => {
    // Reuse a planned account only after the earlier signup/quota cases finish.
    // This proves repeat verification, not fresh signup or initial MFA setup.
    const email = 'otp-signup@example.invalid';
    const saved = await account(email);
    assert(saved?.email_verified === true);
    const signedIn = await request('/sign-in/email', { email, password });
    assert.equal(signedIn.status, 200);
    assert(signedIn.data.user.id === saved.id && !signedIn.data.twoFactorRedirect);
    const member = { user: signedIn.data.user, jar: signedIn.jar };
    const enabled = await enable(member);
    await verifyEnrollment(member);
    await runtime.acknowledgeRecoveryCodes(headersFor(member.jar), enabled.data.recoveryCodesVersion);
    const credential = createSoftwareAuthenticator();
    const options = await request('/passkey/generate-register-options', undefined, member.jar);
    assert.equal(options.status, 200);
    const registered = await request('/passkey/verify-registration', {
      response: credential.registration(options.data, { origin }),
    }, member.jar);
    assert.equal(registered.status, 200);

    const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    async function credentialState() {
      // updated_at may legitimately change during idempotent email verification.
      // Compare private material by digest so failures cannot print credentials.
      const queries = [
        'SELECT id,name,email,email_verified,two_factor_enabled,authenticator_version,recovery_codes_version,recovery_codes_acknowledged_version FROM public."user" WHERE id=$1',
        'SELECT * FROM public.account WHERE user_id=$1 ORDER BY id',
        'SELECT * FROM public.two_factor WHERE user_id=$1 ORDER BY id',
        'SELECT * FROM public.passkey WHERE user_id=$1 ORDER BY id',
      ];
      return Promise.all(queries.map(async sql => fingerprint((await client.query(sql, [saved.id])).rows)));
    }
    const setup = (await client.query(`SELECT two_factor_enabled,recovery_codes_version,recovery_codes_acknowledged_version
      FROM public."user" WHERE id=$1`, [saved.id])).rows[0];
    assert(setup.two_factor_enabled === true && typeof setup.recovery_codes_version === 'string'
      && setup.recovery_codes_acknowledged_version === setup.recovery_codes_version);
    const factor = (await client.query('SELECT secret,verified FROM public.two_factor WHERE user_id=$1', [saved.id])).rows[0];
    assert(factor.verified === true);
    assert.equal((await client.query('SELECT count(*)::int AS count FROM public.passkey WHERE user_id=$1', [saved.id])).rows[0].count, 1);
    const totp = createOTP(await symmetricDecrypt({ key: context.secretConfig, data: factor.secret }));
    const before = await credentialState();
    const oldJar = new CookieJar();
    oldJar.values = new Map(member.jar.values);
    const logout = await request('/sign-out', {}, member.jar);
    assert.equal(logout.status, 200);
    assert(logout.data.success === true && !member.jar.values.has(context.authCookies.sessionToken.name));
    assert.equal(await sessionCount(saved.id), 0);
    await assert.rejects(() => runtime.resolveCurrentSession(headersFor(oldJar)), error =>
      error.statusCode === 401 && error.body?.code === 'UNAUTHORIZED');

    const count = verificationEmails.length;
    const outstanding = fingerprint(await records(email));
    const duplicate = await request('/sign-up/email', { name: 'Synthetic Existing Account Retry', email,
      password: 'Synthetic-Duplicate-Not-A-Replacement-Password-57!' }, member.jar);
    assert.equal(duplicate.status, 200);
    assert(duplicate.data.emailVerification === 'requested' && duplicate.data.token === null);
    assert(duplicate.data.user.id !== saved.id, 'Duplicate signup retains the native neutral identity');
    assert.equal(duplicate.headers.getSetCookie().length, 0);
    assert.equal(verificationEmails.length, count);
    assert.equal(fingerprint(await records(email)), outstanding);
    assert.deepEqual(await credentialState(), before);

    const resend = await request('/email-otp/send-verification-otp', { email, type: 'email-verification' }, member.jar);
    assert.equal(resend.status, 200);
    assert(resend.data.success === true && verificationEmails.length === count + 1);
    const message = emailsFor(email).at(-1);
    assert(message?.type === 'email-verification' && /^[0-9]{6}$/.test(message.otp));
    assert.equal((await records(email)).length, 1);
    const verified = await request('/email-otp/verify-email', { email, otp: message.otp }, member.jar);
    assert.equal(verified.status, 200);
    assert(verified.data.status === true && verified.data.token === null && verified.data.user.id === saved.id);
    assert.equal(verified.headers.getSetCookie().length, 0);
    assert.equal((await records(email)).length, 0);
    assert.equal(await sessionCount(saved.id), 0);
    await assert.rejects(() => runtime.resolveCurrentSession(headersFor(member.jar)), error =>
      error.statusCode === 401 && error.body?.code === 'UNAUTHORIZED');
    assert.deepEqual(await credentialState(), before);

    const challenge = await request('/sign-in/email', { email, password }, member.jar);
    assert.equal(challenge.status, 200);
    assert(challenge.data.twoFactorRedirect === true, 'Repeat email proof cannot bypass the existing authenticator');
    const completed = await request('/two-factor/verify-totp', { code: await totp.totp() }, challenge.jar);
    assert.equal(completed.status, 200);
    assert((await runtime.resolveCurrentSession(headersFor(completed.jar))).userId === saved.id);
    assert.deepEqual(await credentialState(), before);
    return { existingAccountReverification: true, freshAccountCreation: false, capturedEmailOnly: true };
  });
}
