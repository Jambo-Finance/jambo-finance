import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';

const { AbortController, URL } = globalThis;

function deadline(promise, message) {
  const controller = new AbortController();
  return Promise.race([
    promise,
    delay(5_000, undefined, { signal: controller.signal }).then(() => assert.fail(message)),
  ]).finally(() => controller.abort());
}

export async function checkAuthenticatorVersions({ check, client, context, raceRequest, request, seed, enable, snapshot, CookieJar, createOTP, symmetricDecrypt, password, verifyEnrollment }) {
  async function account(person) {
    return (await client.query('SELECT id, two_factor_enabled, authenticator_version, recovery_codes_version, recovery_codes_acknowledged_version FROM public."user" WHERE id=$1', [person.user.id])).rows[0];
  }
  async function stateFor(person) {
    const sessions = (await client.query('SELECT id, token, factor_method, factor_verified_at, expires_at FROM public.session WHERE user_id=$1 ORDER BY id', [person.user.id])).rows;
    const factors = (await client.query('SELECT id, secret, backup_codes, verified FROM public.two_factor WHERE user_id=$1 ORDER BY id', [person.user.id])).rows;
    const challenges = (await client.query("SELECT identifier, value, expires_at, authenticator_version FROM public.verification WHERE value=$1 AND identifier LIKE '2fa-%' ORDER BY identifier", [person.user.id])).rows;
    return { account: await account(person), sessions, factors, challenges };
  }
  async function setup() {
    const person = await seed();
    const generated = await enable(person);
    await verifyEnrollment(person);
    const saved = await snapshot(person.user.id);
    const secret = await symmetricDecrypt({ key: context.secretConfig, data: saved.factors[0].secret });
    return { ...person, codes: generated.data.backupCodes, otp: createOTP(secret) };
  }
  async function issue(person, direct = false, extra = {}) {
    const response = await request('/sign-in/email', { email: person.user.email, password, ...extra }, new CookieJar(), {}, direct ? 'signInEmail' : undefined);
    assert.equal(response.status, 200, JSON.stringify(response.data));
    assert.equal(response.data.twoFactorRedirect, true);
    const rows = (await stateFor(person)).challenges;
    const pending = rows.find((row) => [...response.jar.values.values()].some((value) => decodeURIComponent(value).startsWith(row.identifier + '.')));
    assert(pending, 'Issued cookie must identify a persisted native challenge');
    return { ...pending, jar: response.jar, response };
  }
  async function complete(person, pending, method = 'totp', direct = false, extra = {}) {
    return request(method === 'totp' ? '/two-factor/verify-totp' : '/two-factor/verify-backup-code',
      { code: method === 'totp' ? await person.otp.totp() : person.codes[0], ...extra },
      pending.jar, {}, direct ? (method === 'totp' ? 'verifyTOTP' : 'verifyBackupCode') : undefined);
  }
  async function rejectActiveRemoval(person) {
    const before = await stateFor(person);
    const response = await request('/two-factor/disable', { password }, person.jar);
    assert.equal(response.status, 403, JSON.stringify(response.data));
    assert.equal(response.data.code, 'AUTHENTICATOR_REPLACEMENT_REQUIRED');
    assert.equal(response.headers.getSetCookie().length, 0);
    assert.deepEqual(await stateFor(person), before, 'Denied active removal must preserve every factor, generation, session and challenge');
    return response;
  }
  // Fixture-only invalidation represents a separately authorized future recovery
  // transition. Ordinary active removal is forbidden by the real endpoint. Keep
  // its user-first lock order without presenting this SQL as a product workflow.
  async function syntheticallyInvalidateAuthenticator(person) {
    const connection = await client.connect();
    try {
      await connection.query('BEGIN');
      await connection.query('SELECT id FROM public."user" WHERE id=$1 FOR NO KEY UPDATE', [person.user.id]);
      await connection.query('DELETE FROM public.two_factor WHERE user_id=$1', [person.user.id]);
      await connection.query('UPDATE public."user" SET two_factor_enabled=false, authenticator_version=NULL, recovery_codes_version=NULL, recovery_codes_acknowledged_version=NULL WHERE id=$1', [person.user.id]);
      await connection.query('COMMIT');
    } catch (error) {
      await connection.query('ROLLBACK');
      throw error;
    } finally {
      connection.release();
    }
  }
  async function syntheticallyReEnroll(person) {
    await syntheticallyInvalidateAuthenticator(person);
    const generated = await enable(person);
    await verifyEnrollment(person);
    const factor = (await snapshot(person.user.id)).factors[0];
    const secret = await symmetricDecrypt({ key: context.secretConfig, data: factor.secret });
    return { ...person, codes: generated.data.backupCodes, otp: createOTP(secret) };
  }
  function runAttempt({ endpoint = '/sign-in/email', body, jar = new CookieJar(), directMethod, query }) {
    const observedPids = new Set();
    const attempt = raceRequest.run({ async query(details, run) {
      observedPids.add(details.processId);
      return query ? query(details, run) : run();
    } }, () => request(endpoint, body, jar, {}, directMethod));
    attempt.observedPids = observedPids;
    return attempt;
  }
  const readsCredentialUser = (sql) => /^select\b/i.test(sql) && /\bfrom\s+"user"/i.test(sql) && /\bwhere\b[\s\S]*"email"/i.test(sql);
  const writesChallenge = (details) => /^insert into "verification"/i.test(details.sql) && details.values?.some((value) => typeof value === 'string' && /^2fa-(?!attempts-)/.test(value));
  const writesAttempts = (details) => /^insert into "verification"/i.test(details.sql) && details.values?.some((value) => typeof value === 'string' && value.startsWith('2fa-attempts-'));
  function assertNoSuccessfulResult(result) {
    assert([400, 401, 409, 500].includes(result.status), JSON.stringify(result.data));
    assert.equal(result.headers.getSetCookie().length, 0, 'Rejected issuance must not publish provisional session or challenge cookies');
    assert(!result.data?.token && !result.data?.session, 'Rejected issuance must not return provisional credentials');
    const bodyText = result.data?.nonJsonServerError ? result.data.bodyText : JSON.stringify(result.data);
    assert(!/"(?:token|session|totpURI|backupCodes)"\s*:|otpauth:\/\//i.test(bodyText), 'Raw failed response must contain no credential fields');
  }

  async function runContended({ winner, contender, pauseAfter }) {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let paused = false;
    let second;
    const first = runAttempt({ ...winner, async query(details, run) {
      const result = await run();
      if (!paused && pauseAfter(details)) {
        paused = true;
        entered.resolve(details.processId);
        await resume.promise;
      }
      return result;
    } });
    try {
      const firstPid = await deadline(Promise.race([entered.promise, first.then(() => assert.fail('Winning operation finished before pause'))]), 'Winner did not reach expected SQL pause');
      second = runAttempt(contender);
      const polling = new AbortController();
      try {
        await deadline(Promise.race([
          (async () => {
            while (!polling.signal.aborted) {
              for (const pid of second.observedPids) {
                if (pid === firstPid) continue;
                if ((await client.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [firstPid, pid])).rows[0].blocked) return;
              }
              await delay(10, undefined, { signal: polling.signal }).catch(() => {});
            }
          })(),
          second.then(() => assert.fail('Contender finished without a distinct backend wait')),
        ]), 'PostgreSQL did not confirm an independent account-lock wait');
      } finally { polling.abort(); }
    } finally {
      resume.resolve();
      await Promise.allSettled([first, second]);
    }
    return Promise.all([first, second]);
  }

  await check('reviewed migration backfills legacy factor owners without binding old challenges or overwriting versions', async () => {
    const active = await setup();
    const pending = await seed();
    await enable(pending);
    const empty = await seed();
    const stable = await setup();
    const stableVersion = (await account(stable)).authenticator_version;
    const oldChallenge = await issue(active);
    await client.query('UPDATE public."user" SET authenticator_version=NULL WHERE id=ANY($1)', [[active.user.id, pending.user.id]]);
    await client.query('UPDATE public.verification SET authenticator_version=NULL WHERE identifier=$1', [oldChallenge.identifier]);
    const migration = await readFile(new URL('../../../../apps/web/migrations/0002_authenticator_version.sql', import.meta.url), 'utf8');
    const backfill = migration.split('--> statement-breakpoint').find((statement) => /UPDATE "user"/.test(statement));
    assert(backfill, 'The reviewed migration must contain its explicit data backfill');
    await client.query(backfill);
    assert.match((await account(active)).authenticator_version, /^[0-9a-f-]{36}$/i);
    assert.match((await account(pending)).authenticator_version, /^[0-9a-f-]{36}$/i);
    assert.equal((await account(empty)).authenticator_version, null);
    assert.equal((await account(stable)).authenticator_version, stableVersion);
    assert.equal((await client.query('SELECT authenticator_version FROM public.verification WHERE identifier=$1', [oldChallenge.identifier])).rows[0].authenticator_version, null);
    const secondVersion = (await account(active)).authenticator_version;
    await client.query(backfill);
    assert.equal((await account(active)).authenticator_version, secondVersion, 'The backfill cannot change an assigned lifetime');
    const rejected = await complete(active, oldChallenge);
    assert([400, 401, 409].includes(rejected.status));
    return { generatedMigrationBackfillExercisedOnSyntheticRows: true };
  });

  await check('enrollment rotates authenticator version while recovery-only regeneration preserves it', async () => {
    const person = await seed();
    assert.equal((await account(person)).authenticator_version, null);
    await enable(person);
    const first = await account(person);
    assert.match(first.authenticator_version, /^[0-9a-f-]{36}$/i);
    await enable(person);
    const replaced = await account(person);
    assert.notEqual(replaced.authenticator_version, first.authenticator_version, 'A changed secret requires a fresh authenticator lifetime');
    await verifyEnrollment(person);
    const verified = await account(person);
    assert.equal(verified.authenticator_version, replaced.authenticator_version, 'Verification does not replace its secret');
    const regenerated = await request('/two-factor/generate-backup-codes', { password }, person.jar);
    assert.equal(regenerated.status, 200);
    const after = await account(person);
    assert.equal(after.authenticator_version, verified.authenticator_version);
    assert.notEqual(after.recovery_codes_version, verified.recovery_codes_version);
    await rejectActiveRemoval(person);
    assert.equal((await account(person)).authenticator_version, verified.authenticator_version);
  });

  await check('native pending cancellation clears its generation and later enrollment receives a new one', async () => {
    const person = await seed();
    await enable(person);
    const pending = await stateFor(person);
    assert.equal(pending.account.two_factor_enabled, false);
    assert.equal(pending.factors[0].verified, false);
    const cancelled = await request('/two-factor/disable', { password }, person.jar);
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
    const after = await stateFor(person);
    assert.equal(after.account.authenticator_version, null);
    assert.equal(after.account.recovery_codes_version, null);
    assert.equal(after.account.recovery_codes_acknowledged_version, null);
    assert.equal(after.factors.length, 0);
    assert.equal(after.sessions.length, pending.sessions.length);
    assert.notEqual(after.sessions[0].id, pending.sessions[0].id);
    assert.equal(after.sessions[0].factor_method, null);
    assert.equal(after.sessions[0].factor_verified_at, null);
    assert(after.sessions[0].expires_at <= pending.sessions[0].expires_at);
    await enable(person);
    const next = await account(person);
    assert.match(next.authenticator_version, /^[0-9a-f-]{36}$/i);
    assert.notEqual(next.authenticator_version, pending.account.authenticator_version);
    await verifyEnrollment(person);
    assert.equal((await account(person)).authenticator_version, next.authenticator_version);
    return { nativePendingCancellationAndReEnrollment: true };
  });

  for (const method of ['totp', 'recovery-code']) await check(method + ': current challenge carries trusted authenticator version and completes', async () => {
    const person = await setup();
    const pending = await issue(person, method === 'recovery-code', { authenticatorVersion: 'client-chosen-value' });
    const current = await account(person);
    assert.equal(pending.authenticator_version, current.authenticator_version);
    assert.notEqual(pending.authenticator_version, 'client-chosen-value');
    const response = await complete(person, pending, method, method === 'totp', { authenticatorVersion: 'client-chosen-value' });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    const resolved = await request('/get-session', undefined, response.jar);
    assert.equal(resolved.data?.session?.factorMethod, method);
    assert(!JSON.stringify(response.data).includes(current.authenticator_version), 'Internal version must not appear in sign-in DTOs');
    assert(!JSON.stringify(resolved.data).includes(current.authenticator_version), 'Internal version must not appear in browser session DTOs');
  });

  for (const method of ['totp', 'recovery-code']) await check(method + ': challenge predating synthetic fixture invalidation cannot accept a valid new-generation code', async () => {
    const person = await setup();
    const pending = await issue(person);
    const oldVersion = pending.authenticator_version;
    await rejectActiveRemoval(person);
    const replacement = await syntheticallyReEnroll(person);
    const before = await stateFor(replacement);
    assert.notEqual(before.account.authenticator_version, oldVersion);
    const denied = await complete(replacement, pending, method, method === 'recovery-code');
    assert([400, 401, 409].includes(denied.status));
    assert.equal(denied.headers.getSetCookie().length, 0);
    assert.deepEqual(await stateFor(replacement), before, 'Old challenge rejection must not consume new codes or create a session');
    const current = await issue(replacement);
    assert.equal((await complete(replacement, current, method)).status, 200, 'New challenge must remain usable');
    return { fixtureOnlyAuthenticatorInvalidation: true, nativeReEnrollmentAndChallengeCompletion: true };
  });

  await check('issuance holds the account lock before denied active removal and its current challenge remains usable', async () => {
    const person = await setup();
    const before = await stateFor(person);
    const [issued, removed] = await runContended({
      winner: { body: { email: person.user.email, password } },
      contender: { endpoint: '/two-factor/disable', body: { password }, jar: person.jar },
      pauseAfter: writesChallenge,
    });
    assert.equal(issued.status, 200);
    assert.equal(issued.data.twoFactorRedirect, true);
    assert.equal(removed.status, 403);
    assert.equal(removed.data.code, 'AUTHENTICATOR_REPLACEMENT_REQUIRED');
    assert.equal(removed.headers.getSetCookie().length, 0);
    const after = await stateFor(person);
    assert.deepEqual(after.account, before.account);
    assert.deepEqual(after.factors, before.factors);
    assert.deepEqual(after.sessions, before.sessions);
    const row = after.challenges.find((challenge) => [...issued.jar.values.values()].some((value) => decodeURIComponent(value).startsWith(challenge.identifier + '.')));
    assert(row);
    assert.equal(row.authenticator_version, before.account.authenticator_version);
    const verified = await complete(person, { ...row, jar: issued.jar });
    assert.equal(verified.status, 200, JSON.stringify(verified.data));
    return { postgresConfirmedIndependentLockWait: true };
  });

  await check('denied active removal holds the account lock and queued issuance retains the current generation', async () => {
    const person = await setup();
    const before = await stateFor(person);
    const [removed, issued] = await runContended({
      winner: { endpoint: '/two-factor/disable', body: { password }, jar: person.jar },
      contender: { body: { email: person.user.email, password } },
      pauseAfter: (details) => /^select\b/i.test(details.sql) && /\bfrom\s+"two_factor"/i.test(details.sql),
    });
    assert.equal(removed.status, 403);
    assert.equal(removed.data.code, 'AUTHENTICATOR_REPLACEMENT_REQUIRED');
    assert.equal(removed.headers.getSetCookie().length, 0);
    assert.equal(issued.status, 200, JSON.stringify(issued.data));
    assert.equal(issued.data.twoFactorRedirect, true);
    const after = await stateFor(person);
    assert.deepEqual(after.account, before.account);
    assert.deepEqual(after.factors, before.factors);
    assert.deepEqual(after.sessions, before.sessions);
    assert.equal(after.challenges.length, 1);
    assert.equal(after.challenges[0].authenticator_version, before.account.authenticator_version);
    assert.equal((await complete(person, { ...after.challenges[0], jar: issued.jar })).status, 200);
    return { postgresConfirmedIndependentLockWait: true, activeRemovalStatus: removed.status };
  });

  for (const reEnroll of [false, true]) await check('delayed credential snapshot is rejected after synthetic fixture invalidation' + (reEnroll ? ' and native re-enrollment' : ''), async () => {
    const person = await setup();
    const before = await stateFor(person);
    const reached = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let paused = false;
    const delayed = runAttempt({ body: { email: person.user.email, password }, async query(details, run) {
      const result = await run();
      if (!paused && readsCredentialUser(details.sql)) {
        paused = true;
        reached.resolve();
        await resume.promise;
      }
      return result;
    } });
    try {
      await deadline(Promise.race([reached.promise, delayed.then(() => assert.fail('Sign-in finished before credential snapshot pause'))]), 'No credential snapshot pause');
      if (reEnroll) await syntheticallyReEnroll(person);
      else await syntheticallyInvalidateAuthenticator(person);
    } finally { resume.resolve(); }
    const rejected = await delayed;
    assertNoSuccessfulResult(rejected);
    const after = await stateFor(person);
    assert.equal(after.sessions.length, before.sessions.length, 'No delayed provisional session may survive');
    assert.equal(after.challenges.length, 0, 'No delayed challenge may survive mismatch');
    return { fixtureOnlyAuthenticatorInvalidation: true, delayedNativeCredentialSnapshot: true, rejectedStatus: rejected.status };
  });

  await check('a captured MFA-disabled user cannot skip MFA after concurrent enrollment activation', async () => {
    const person = await seed();
    const reached = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let paused = false;
    const delayed = runAttempt({ body: { email: person.user.email, password }, async query(details, run) {
      const result = await run();
      if (!paused && readsCredentialUser(details.sql)) {
        paused = true;
        reached.resolve();
        await resume.promise;
      }
      return result;
    } });
    try {
      await deadline(Promise.race([reached.promise, delayed.then(() => assert.fail('Sign-in finished before snapshot pause'))]), 'No disabled-snapshot pause');
      await enable(person);
      await verifyEnrollment(person);
    } finally { resume.resolve(); }
    const rejected = await delayed;
    assertNoSuccessfulResult(rejected);
    const after = await stateFor(person);
    assert.equal(after.sessions.length, 1, 'Only the legitimate enrollment session may survive');
    assert.equal(after.challenges.length, 0);
    const current = await issue(person);
    assert.equal(current.authenticator_version, after.account.authenticator_version);
    return { delayedNativeCredentialSnapshot: true, rejectedStatus: rejected.status };
  });

  await check('recovery regeneration preserves a previously issued TOTP challenge binding', async () => {
    const person = await setup();
    const pending = await issue(person);
    const before = await account(person);
    const regenerated = await request('/two-factor/generate-backup-codes', { password }, person.jar);
    assert.equal(regenerated.status, 200);
    assert.equal((await account(person)).authenticator_version, before.authenticator_version);
    assert.equal((await complete(person, pending)).status, 200);
  });

  for (const [label, shouldFail, direct] of [
    ['native challenge insert', writesChallenge],
    ['attempt-counter insert after challenge insert', writesAttempts],
    ['native challenge insert through direct API', writesChallenge, true],
  ]) await check(label + ' failure emits no credentials and leaves no usable provisional session', async () => {
    const person = await setup();
    const before = await stateFor(person);
    let injected = false;
    const failed = await runAttempt({ body: { email: person.user.email, password }, ...(direct && { directMethod: 'signInEmail' }), query(details, run) {
      if (!injected && shouldFail(details)) {
        injected = true;
        return Promise.reject(new Error('Synthetic binding persistence failure must stay private'));
      }
      return run();
    } });
    assert.equal(injected, true);
    assertNoSuccessfulResult(failed);
    if (direct) assert.equal(failed.directThrown, true, 'Direct API must reject instead of returning a success response');
    assert(!JSON.stringify(failed.data).includes('Synthetic binding persistence failure'));
    const after = await stateFor(person);
    assert.equal(after.sessions.length, before.sessions.length);
    assert.equal(after.challenges.length, 0);
    const valid = await issue(person);
    assert.equal((await complete(person, valid)).status, 200);
  });

  for (const binding of [null, 'obsolete-authenticator-version']) await check('an ' + (binding === null ? 'unbound' : 'incorrectly bound') + ' challenge fails closed', async () => {
    const person = await setup();
    const pending = await issue(person);
    await client.query('UPDATE public.verification SET authenticator_version=$1 WHERE identifier=$2', [binding, pending.identifier]);
    const before = await stateFor(person);
    const rejected = await complete(person, pending);
    assert([400, 401, 409].includes(rejected.status));
    assert.equal(rejected.headers.getSetCookie().length, 0);
    assert.deepEqual(await stateFor(person), before);
  });
}
