import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';
import { createSoftwareAuthenticator } from './passkey-authenticator.mjs';

export async function checkPasskeyPolicy({
  check, client, context, raceRequest, request, seed, CookieJar, auth,
  runtime, headersFor, origin, enable, verifyEnrollment, nativeRuntimeIdentity,
}) {
  const registrations = '/passkey/generate-register-options';
  const register = '/passkey/verify-registration';
  const authentications = '/passkey/generate-authenticate-options';
  const authenticate = '/passkey/verify-authentication';
  async function options(path, jar, direct) {
    const method = path === registrations ? 'generatePasskeyRegistrationOptions' : 'generatePasskeyAuthenticationOptions';
    const result = await request(path, undefined, jar, {}, direct ? method : undefined);
    assert.equal(result.status, 200);
    return result;
  }
  const registerCredential = (response, jar, direct) => request(register, { response }, jar, {}, direct ? 'verifyPasskeyRegistration' : undefined);
  async function snapshot() {
    return {
      credentials: (await client.query('SELECT id,credential_id,user_id,public_key,counter FROM passkey ORDER BY id')).rows,
      sessions: (await client.query('SELECT id,user_id,expires_at,factor_method,factor_verified_at FROM session ORDER BY id')).rows,
      references: (await client.query('SELECT * FROM session_reference ORDER BY native_session_id')).rows,
    };
  }
  async function prepare(person, credential, direct) {
    const jar = new CookieJar(); jar.values = new Map(person.jar.values);
    const challenge = await options(registrations, jar, direct);
    assert.equal(challenge.data.authenticatorSelection.userVerification, 'required');
    return { jar, response: credential.registration(challenge.data, { origin }) };
  }
  async function loggedOperation(work) {
    const original = context.logger.error;
    const logs = [];
    context.logger.error = (...values) => logs.push(values);
    try { return { response: await work(), logs }; }
    finally { context.logger.error = original; }
  }

  await check('passkey native handlers use the restricted runtime login and reference INSERT/SELECT profile', async () => {
    assert.equal(nativeRuntimeIdentity.role_name, 'auth_runtime_fixture');
    assert.equal(nativeRuntimeIdentity.is_superuser, false);
    assert.equal(nativeRuntimeIdentity.can_create_objects, false);
    assert.equal(nativeRuntimeIdentity.can_delete_references, false);
  });
  await check('native HTTP authentication options require user verification and preserve the challenge cookie', async () => {
    const result = await options(authentications, new CookieJar(), false);
    assert.equal(result.data.userVerification, 'required');
    assert.equal(result.data.rpId, new URL(origin).hostname);
    assert.ok(result.data.challenge);
    assert.ok(result.headers.getSetCookie().some((cookie) => cookie.startsWith(context.createAuthCookie('better-auth-passkey').name + '=')));
  });
  await check('native direct API authentication options require verification in raw and Response forms', async () => {
    const raw = await auth.api.generatePasskeyAuthenticationOptions({ headers: headersFor(new CookieJar()) });
    assert.equal(raw.userVerification, 'required');
    const response = await options(authentications, new CookieJar(), true);
    assert.equal(response.data.userVerification, 'required');
    assert.ok(response.headers.getSetCookie().length);
  });

  const person = await seed();
  await enable(person);
  await verifyEnrollment(person);
  const credential = createSoftwareAuthenticator();
  let savedCredential;
  await check('registration still rejects a valid UV-false packet before credential or session writes', async () => {
    const jar = new CookieJar(); jar.values = new Map(person.jar.values);
    const challenge = await options(registrations, jar, false);
    const before = await snapshot();
    const result = await registerCredential(credential.registration(challenge.data, { origin, userVerified: false }), jar, false);
    assert.equal(result.status, 403);
    assert.equal(result.data.code, 'PASSKEY_USER_VERIFICATION_REQUIRED');
    assert.deepEqual(await snapshot(), before);
  });
  await check('native registration persists one credential without rotating its MFA-proven session', async () => {
    const prepared = await prepare(person, credential, false);
    const before = await snapshot();
    const result = await registerCredential(prepared.response, prepared.jar, false);
    assert.equal(result.status, 200);
    savedCredential = (await client.query('SELECT * FROM passkey WHERE id=$1', [result.data.id])).rows[0];
    assert.equal(savedCredential.user_id, person.user.id);
    assert.equal(savedCredential.counter, 0);
    const after = await snapshot();
    assert.deepEqual(after.sessions, before.sessions);
    assert.deepEqual(after.references, before.references);
  });
  await check('a valid signed UV-false assertion is rejected before counter/session/proof writes', async () => {
    const jar = new CookieJar(), challenge = await options(authentications, jar, false);
    const before = await snapshot();
    const result = await request(authenticate, { response: credential.authentication(challenge.data, { origin, userVerified: false }) }, jar);
    assert.equal(result.status, 403);
    assert.equal(result.data.code, 'PASSKEY_USER_VERIFICATION_REQUIRED');
    assert.deepEqual(await snapshot(), before);
  });
  await check('UV-true passkey sign-in creates a fresh tracked session and preserves enabled TOTP', async () => {
    const jar = new CookieJar(), challenge = await options(authentications, jar, false);
    const result = await request(authenticate, { response: credential.authentication(challenge.data, { origin }) }, jar);
    assert.equal(result.status, 200);
    assert.equal(result.data.user.id, person.user.id);
    assert.equal(result.data.twoFactorRedirect, undefined);
    const session = (await client.query(`SELECT s.factor_method,s.factor_verified_at,r.sign_in_id
      FROM session s JOIN session_reference r ON r.native_session_id=s.id WHERE s.id=$1`, [result.data.session.id])).rows[0];
    assert.equal(session.factor_method, 'passkey');
    assert.ok(session.factor_verified_at instanceof Date);
    assert.ok(session.sign_in_id);
    assert.equal((await client.query('SELECT two_factor_enabled FROM "user" WHERE id=$1', [person.user.id])).rows[0].two_factor_enabled, true);
    assert.ok((await client.query('SELECT counter FROM passkey WHERE id=$1', [savedCredential.id])).rows[0].counter > 0);
    await runtime.resolveCurrentSession(headersFor(jar));
    assert.equal((await request('/sign-out', {}, jar)).status, 200);
  });

  for (const direct of [false, true]) for (const sameAccount of [true, false]) {
    await check(`${direct ? 'direct' : 'HTTP'} sequential duplicate ${sameAccount ? 'same' : 'different'} account returns409 without owner/key/session changes or native error logs`, async () => {
      const owner = await seed();
      const contender = sameAccount ? owner : await seed();
      const original = createSoftwareAuthenticator();
      const initial = await prepare(owner, original, direct);
      assert.equal((await registerCredential(initial.response, initial.jar, direct)).status, 200);
      const duplicate = createSoftwareAuthenticator({ credentialId: original.credentialId });
      const prepared = await prepare(contender, duplicate, direct);
      const before = await snapshot();
      const attempt = await loggedOperation(() => registerCredential(prepared.response, prepared.jar, direct));
      assert.equal(attempt.response.status, 409);
      assert.equal(attempt.response.data.code, 'PASSKEY_ALREADY_REGISTERED');
      assert.deepEqual(attempt.logs, [], 'The native plugin must receive an APIError before its driver-error logger');
      assert.deepEqual(await snapshot(), before);
    });
  }

  function observe(work) {
    const insert = Promise.withResolvers();
    const pids = new Set();
    const promise = raceRequest.run({ query: (detail, execute) => {
      pids.add(detail.processId);
      if (/^insert into "passkey"/i.test(detail.sql)) insert.resolve(detail.processId);
      return execute();
    } }, work);
    // Awaited below; attach a handler immediately so an early assertion error
    // cannot turn an independent native rejection into an unhandled promise.
    promise.catch(() => {});
    return { promise, insert: insert.promise, pids };
  }
  async function waitForBlock(blocker, blocked) {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      if ((await client.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [blocker, blocked])).rows[0].blocked) return;
      await delay(10);
    }
    assert.fail('PostgreSQL did not confirm the intended independent-backend wait');
  }
  for (const direct of [false, true]) for (const sameAccount of [true, false]) {
    await check(`${direct ? 'direct' : 'HTTP'} concurrent native duplicate ${sameAccount ? 'same' : 'different'} account has one winner after a confirmed unique-index wait`, async () => {
      const first = await seed(), second = sameAccount ? first : await seed();
      const firstKey = createSoftwareAuthenticator(), secondKey = createSoftwareAuthenticator({ credentialId: firstKey.credentialId });
      const firstInput = await prepare(first, firstKey, direct), secondInput = await prepare(second, secondKey, direct);
      const before = await snapshot();
      const gate = await client.connect();
      const gateKey = 701007;
      let winner, loser;
      try {
        await gate.query('SELECT pg_advisory_lock($1)', [gateKey]);
        const definition = (await client.query(`SELECT format($definition$
          CREATE FUNCTION fixture_hold_passkey() RETURNS trigger LANGUAGE plpgsql AS $body$
          BEGIN IF NEW.credential_id = %L THEN PERFORM pg_advisory_xact_lock(%s); END IF; RETURN NEW; END $body$
          $definition$, $1::text, $2::int) AS sql`, [firstKey.credentialId, gateKey])).rows[0].sql;
        await client.query(definition);
        await client.query('CREATE TRIGGER fixture_hold_passkey AFTER INSERT ON passkey FOR EACH ROW EXECUTE FUNCTION fixture_hold_passkey()');
        winner = observe(() => registerCredential(firstInput.response, firstInput.jar, direct));
        const winnerPid = await winner.insert;
        await waitForBlock(gate.processID, winnerPid);
        loser = observe(() => registerCredential(secondInput.response, secondInput.jar, direct));
        const loserPid = await loser.insert;
        assert.notEqual(winnerPid, loserPid);
        await waitForBlock(winnerPid, loserPid);
        await gate.query('SELECT pg_advisory_unlock($1)', [gateKey]);
        const [won, lost] = await Promise.all([winner.promise, loser.promise]);
        assert.equal(won.status, 200);
        assert.equal(lost.status, 409);
        assert.equal(lost.data.code, 'PASSKEY_ALREADY_REGISTERED');
        const rows = (await client.query('SELECT id,user_id,public_key FROM passkey WHERE credential_id=$1', [firstKey.credentialId])).rows;
        assert.equal(rows.length, 1);
        assert.equal(rows[0].id, won.data.id);
        assert.equal(rows[0].user_id, first.user.id);
        const after = await snapshot();
        assert.deepEqual(after.sessions, before.sessions);
        assert.deepEqual(after.references, before.references);
        return { postgresConfirmedIndependentLockWait: true, winnerStatus: 200, loserStatus: 409, oneCredentialOwner: true };
      } finally {
        await gate.query('SELECT pg_advisory_unlock($1)', [gateKey]).catch(() => {});
        await Promise.allSettled([winner?.promise, loser?.promise]);
        await client.query('DROP TRIGGER IF EXISTS fixture_hold_passkey ON passkey');
        await client.query('DROP FUNCTION IF EXISTS fixture_hold_passkey()');
        gate.release();
      }
    });
  }
  await check('real non-unique passkey SQL failure is sanitized before native logging', async () => {
    const owner = await seed(), software = createSoftwareAuthenticator(), prepared = await prepare(owner, software, false);
    const before = await snapshot();
    await client.query(`CREATE FUNCTION fixture_fail_passkey() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'PRIVATE_PASSKEY_DRIVER_SENTINEL'; END $$`);
    await client.query('CREATE TRIGGER fixture_fail_passkey BEFORE INSERT ON passkey FOR EACH ROW EXECUTE FUNCTION fixture_fail_passkey()');
    try {
      const attempt = await loggedOperation(() => registerCredential(prepared.response, prepared.jar, false));
      assert.equal(attempt.response.status, 500);
      assert.equal(attempt.response.data.code, 'PASSKEY_REGISTRATION_NOT_SAVED');
      assert.equal(JSON.stringify(attempt.response.data).includes('PRIVATE_PASSKEY_DRIVER_SENTINEL'), false);
      assert.deepEqual(attempt.logs, []);
      assert.deepEqual(await snapshot(), before);
    } finally {
      await client.query('DROP TRIGGER fixture_fail_passkey ON passkey');
      await client.query('DROP FUNCTION fixture_fail_passkey()');
    }
  });
}
