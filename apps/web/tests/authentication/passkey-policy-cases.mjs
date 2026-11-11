import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';
import { createSoftwareAuthenticator } from './passkey-authenticator.mjs';

export async function checkPasskeyPolicy({
  check, client, context, raceRequest, request, seed, CookieJar, auth,
  runtime, headersFor, origin, enable, verifyEnrollment, nativeRuntimeIdentity, password, createOTP, symmetricDecrypt, setEvidenceClockSkew,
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
    const account = (await client.query('SELECT two_factor_enabled,recovery_codes_version FROM "user" WHERE id=$1', [person.user.id])).rows[0];
    if (!account.two_factor_enabled) { await enable(person); await verifyEnrollment(person); }
    const version = (await client.query('SELECT recovery_codes_version FROM "user" WHERE id=$1', [person.user.id])).rows[0].recovery_codes_version;
    await runtime.acknowledgeRecoveryCodes(headersFor(person.jar), version);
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
  const initialEnrollment = await enable(person);
  await verifyEnrollment(person);
  const originalRecoveryVersion = (await client.query('SELECT recovery_codes_version FROM "user" WHERE id=$1', [person.user.id])).rows[0].recovery_codes_version;
  await runtime.acknowledgeRecoveryCodes(headersFor(person.jar), originalRecoveryVersion);
  const credential = createSoftwareAuthenticator();
  let savedCredential;
  await check('registration still rejects a valid UV-false packet before credential or session writes', async () => {
    const jar = new CookieJar(); jar.values = new Map(person.jar.values);
    const challenge = await options(registrations, jar, false);
    const before = await snapshot();
    const result = await registerCredential(credential.registration(challenge.data, { origin, userVerified: false }), jar, false);
    // Better Auth now rejects missing device verification before the application hook.
    assert.equal(result.status, 400);
    assert.equal(result.data.code, 'FAILED_TO_VERIFY_REGISTRATION');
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
    assert.equal(result.status, 400);
    assert.equal(result.data.code, 'AUTHENTICATION_FAILED');
    assert.deepEqual(await snapshot(), before);
  });
  await check('UV-true passkey sign-in creates a fresh tracked session and preserves enabled TOTP', async () => {
    const jar = new CookieJar(), challenge = await options(authentications, jar, false);
    const result = await request(authenticate, { response: credential.authentication(challenge.data, { origin }) }, jar);
    assert.equal(result.status, 200);
    assert.equal(result.data.user.id, person.user.id);
    assert.equal(result.data.twoFactorRedirect, undefined);
    const session = (await client.query(`SELECT s.factor_method,s.factor_verified_at,s.factor_passkey_id,
      s.factor_authenticator_version,s.factor_recovery_codes_version,r.sign_in_id
      FROM session s JOIN session_reference r ON r.native_session_id=s.id WHERE s.id=$1`, [result.data.session.id])).rows[0];
    assert.equal(session.factor_method, 'passkey');
    assert.ok(session.factor_verified_at instanceof Date);
    assert.ok(session.sign_in_id);
    assert.equal(session.factor_passkey_id, savedCredential.id);
    assert.equal(session.factor_authenticator_version, null);
    assert.equal(session.factor_recovery_codes_version, null);
    for (const field of ['factorAuthenticatorVersion','factorRecoveryCodesVersion','factorPasskeyId']) {
      assert.equal(Object.hasOwn(result.data.session, field), false, `${field} stays private`);
    }
    assert.equal(Object.hasOwn(result.data.user, 'authenticatorVersion'), false);
    assert.equal((await client.query('SELECT two_factor_enabled FROM "user" WHERE id=$1', [person.user.id])).rows[0].two_factor_enabled, true);
    assert.ok((await client.query('SELECT counter FROM passkey WHERE id=$1', [savedCredential.id])).rows[0].counter > 0);
    await runtime.resolveCurrentSession(headersFor(jar));
    assert.equal((await request('/sign-out', {}, jar)).status, 200);
  });

  await check('native TOTP proof binds the active authenticator version without returning its private binding', async () => {
    const current = await request('/get-session', undefined, person.jar);
    const proof = (await client.query(`SELECT s.factor_authenticator_version,s.factor_recovery_codes_version,
      s.factor_passkey_id,u.authenticator_version FROM session s JOIN "user" u ON u.id=s.user_id WHERE s.id=$1`,
    [current.data.session.id])).rows[0];
    assert.equal(proof.factor_authenticator_version, proof.authenticator_version);
    assert.equal(proof.factor_recovery_codes_version, null); assert.equal(proof.factor_passkey_id, null);
    assert.equal(Object.hasOwn(current.data.session, 'factorAuthenticatorVersion'), false);
  });
  for (const skew of [-60 * 60_000, 60 * 60_000]) {
    await check(`native passkey proof uses PostgreSQL time when only the evidence module's Node clock is ${skew < 0 ? 'one hour behind' : 'one hour ahead'}`, async () => {
      const jar = new CookieJar(), challenge = await options(authentications, jar, false);
      const before = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now;
      setEvidenceClockSkew(skew);
      try {
        const result = await request(authenticate, { response: credential.authentication(challenge.data, { origin }) }, jar);
        assert.equal(result.status, 200, JSON.stringify(result.data));
        const proof = (await client.query('SELECT factor_verified_at,clock_timestamp() AS now FROM session WHERE id=$1', [result.data.session.id])).rows[0];
        assert(proof.factor_verified_at >= before && proof.factor_verified_at <= proof.now,
          'Proof must lie within the caller PostgreSQL verification interval, independent of injected Node skew');
        const status = await runtime.readSessionPolicyStatus(headersFor(jar));
        assert(['active', 'warning'].includes(status.state));
      } finally { setEvidenceClockSkew(0); }
    });
  }
  let recoverySession;
  await check('native recovery proof binds both the active authenticator and exact recovery batch', async () => {
    const pending = await request('/sign-in/email', { email: person.user.email, password });
    assert.equal(pending.data.twoFactorRedirect, true);
    recoverySession = await request('/two-factor/verify-backup-code', { code: initialEnrollment.data.backupCodes[0] }, pending.jar);
    assert.equal(recoverySession.status, 200);
    const resolved = await request('/get-session', undefined, recoverySession.jar);
    const proof = (await client.query(`SELECT s.factor_method,s.factor_authenticator_version,
      s.factor_recovery_codes_version,s.factor_passkey_id,u.authenticator_version,u.recovery_codes_version
      FROM session s JOIN "user" u ON u.id=s.user_id WHERE s.id=$1`, [resolved.data.session.id])).rows[0];
    assert.equal(proof.factor_method, 'recovery-code');
    assert.equal(proof.factor_authenticator_version, proof.authenticator_version);
    assert.equal(proof.factor_recovery_codes_version, proof.recovery_codes_version);
    assert.equal(proof.factor_passkey_id, null);
  });
  await check('a recovery session cannot issue passkey registration options', async () => {
    const attempt = await request(registrations, undefined, recoverySession.jar);
    assert.equal(attempt.status, 403); assert.equal(attempt.data.code, 'RECOVERY_SESSION_RESTRICTED');
  });
  await check('a recovery session cannot use an already issued registration challenge to create a stronger credential', async () => {
    const software = createSoftwareAuthenticator();
    const prepared = await prepare(person, software, false);
    const jar = new CookieJar(); jar.values = new Map(recoverySession.jar.values);
    const name = context.createAuthCookie('better-auth-passkey').name;
    jar.values.set(name, prepared.jar.values.get(name));
    const before = await snapshot();
    const attempt = await registerCredential(prepared.response, jar, false);
    assert.equal(attempt.status, 403); assert.equal(attempt.data.code, 'RECOVERY_SESSION_RESTRICTED');
    assert.deepEqual(await snapshot(), before);
  });
  await check('password plus recovery cannot disclose the active authenticator secret', async () => {
    const attempt = await request('/two-factor/get-totp-uri', { password }, recoverySession.jar);
    assert.equal(attempt.status, 403); assert.equal(attempt.data.code, 'AUTHENTICATOR_SECRET_NOT_AVAILABLE');
    assert.equal(Object.hasOwn(attempt.data, 'totpURI'), false);
  });
  for (const recovery of [false, true]) for (const backup of [false, true]) for (const direct of [false, true]) {
    await check(`${direct ? 'direct' : 'HTTP'} established ${recovery ? 'recovery' : 'TOTP'} session cannot use ${backup ? 'recovery' : 'TOTP'} verification as in-place reauthentication`, async () => {
      const jar = recovery ? recoverySession.jar : person.jar;
      const factor = (await client.query('SELECT secret,backup_codes FROM two_factor WHERE user_id=$1', [person.user.id])).rows[0];
      const code = backup ? initialEnrollment.data.backupCodes[1]
        : await createOTP(await symmetricDecrypt({ key: context.secretConfig, data: factor.secret })).totp();
      const before = await snapshot();
      const result = await request(backup ? '/two-factor/verify-backup-code' : '/two-factor/verify-totp',
        { code }, jar, {}, direct ? backup ? 'verifyBackupCode' : 'verifyTOTP' : undefined);
      assert.equal(result.status, 403); assert.equal(result.data.code, 'FRESH_SIGN_IN_REQUIRED');
      assert.equal(result.headers.getSetCookie().length, 0);
      assert.deepEqual(await snapshot(), before);
      assert.equal((await client.query('SELECT backup_codes FROM two_factor WHERE user_id=$1', [person.user.id])).rows[0].backup_codes, factor.backup_codes);
    });
  }
  await check('pending enrollment rotation inherits its locked policy without renewing activity or absolute time', async () => {
    const pending = await seed(); await enable(pending);
    const beforeSession = await request('/get-session', undefined, pending.jar);
    const policy = (await client.query(`UPDATE sign_in_policy SET locked_at=last_activity_at
      WHERE sign_in_id=(SELECT sign_in_id FROM session_reference WHERE native_session_id=$1) RETURNING *`,
    [beforeSession.data.session.id])).rows[0];
    await verifyEnrollment(pending);
    const afterSession = await request('/get-session', undefined, pending.jar);
    assert.notEqual(afterSession.data.session.id, beforeSession.data.session.id);
    const after = (await client.query(`SELECT p.* FROM sign_in_policy p JOIN session_reference r USING(sign_in_id)
      WHERE r.native_session_id=$1`, [afterSession.data.session.id])).rows[0];
    assert.deepEqual(after, policy);
  });

  await check('a passkey proof write failure rolls back native counter, challenge, session, reference and policy writes', async () => {
    const jar = new CookieJar(), challenge = await options(authentications, jar, false);
    const before = await snapshot();
    const policies = (await client.query('SELECT * FROM sign_in_policy ORDER BY sign_in_id')).rows;
    const challenges = (await client.query('SELECT * FROM verification ORDER BY id')).rows;
    await client.query(`CREATE FUNCTION fixture_fail_passkey_proof() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.factor_method='passkey' THEN RAISE EXCEPTION 'PRIVATE_PROOF_DRIVER_SENTINEL'; END IF; RETURN NEW; END $$`);
    await client.query('CREATE TRIGGER fixture_fail_passkey_proof BEFORE UPDATE ON session FOR EACH ROW EXECUTE FUNCTION fixture_fail_passkey_proof()');
    try {
      const attempt = await request(authenticate, { response: credential.authentication(challenge.data, { origin }) }, jar);
      assert.equal(attempt.status, 500); assert.equal(attempt.data.code, 'FACTOR_EVIDENCE_NOT_SAVED');
      assert.deepEqual(await snapshot(), before);
      assert.deepEqual((await client.query('SELECT * FROM sign_in_policy ORDER BY sign_in_id')).rows, policies);
      assert.deepEqual((await client.query('SELECT * FROM verification ORDER BY id')).rows, challenges);
      assert(!attempt.headers.getSetCookie().some(cookie => cookie.startsWith(context.authCookies.sessionToken.name + '=')));
      assert(!JSON.stringify(attempt.data).includes('PRIVATE_PROOF_DRIVER_SENTINEL'));
    } finally {
      await client.query('DROP TRIGGER fixture_fail_passkey_proof ON session');
      await client.query('DROP FUNCTION fixture_fail_passkey_proof()');
    }
  });

  for (const authenticationWins of [true, false]) {
    await check(`native passkey ${authenticationWins ? 'authentication' : 'removal'} wins an observed independent-backend credential race`, async () => {
      const software = createSoftwareAuthenticator();
      const prepared = await prepare(person, software, false);
      const registration = await registerCredential(prepared.response, prepared.jar, false);
      assert.equal(registration.status, 200);
      const keyId = registration.data.id;
      const authJar = new CookieJar(), challenge = await options(authentications, authJar, false);
      const assertion = software.authentication(challenge.data, { origin });
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const loserPids = new Set(); let paused = false, loser;
      const authentication = () => request(authenticate, { response: assertion }, authJar);
      const removal = () => request('/passkey/delete-passkey', { id: keyId }, person.jar);
      const pause = authenticationWins ? /^update "passkey" set/i : /^delete from "passkey"/i;
      const winner = raceRequest.run({ async query(detail, execute) {
        const result = await execute();
        if (!paused && pause.test(detail.sql)) {
          paused = true; entered.resolve(detail.processId); await release.promise;
        }
        return result;
      } }, authenticationWins ? authentication : removal);
      winner.catch(() => {});
      try {
        const winnerPid = await Promise.race([entered.promise, winner.then(() => assert.fail('Native winner completed before its guarded write'))]);
        loser = raceRequest.run({ query(detail, execute) { loserPids.add(detail.processId); return execute(); } },
          authenticationWins ? removal : authentication);
        loser.catch(() => {});
        let confirmed = false;
        const deadline = Date.now() + 5_000;
        while (!confirmed && Date.now() < deadline) {
          for (const pid of loserPids) {
            if (pid !== winnerPid && (await client.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [winnerPid, pid])).rows[0].blocked) confirmed = true;
          }
          if (!confirmed) await delay(10);
        }
        assert(confirmed, 'PostgreSQL must report an independent native request waiting');
        release.resolve();
        const [won, lost] = await Promise.all([winner, loser]);
        assert.equal(won.status, 200, JSON.stringify(won.data));
        assert.equal(lost.status, authenticationWins ? 200 : 401, JSON.stringify(lost.data));
        assert.equal((await client.query('SELECT count(*)::int AS n FROM passkey WHERE id=$1', [keyId])).rows[0].n, 0);
        if (authenticationWins) {
          const status = await runtime.readSessionPolicyStatus(headersFor(authJar));
          assert.equal(status.reason, 'SESSION_FACTOR_CHANGED');
        } else {
          assert.equal(lost.data.code, 'PASSKEY_NOT_FOUND');
          assert(!lost.headers.getSetCookie().some(cookie => cookie.startsWith(context.authCookies.sessionToken.name + '=')));
        }
        return { postgresConfirmedIndependentLockWait: true, authenticationWins };
      } finally {
        release.resolve(); await Promise.allSettled([winner, loser]);
      }
    });
  }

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
  async function waitForObservedBlock(blocker, pids) {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      for (const pid of pids) {
        if (pid !== blocker && (await client.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [blocker, pid])).rows[0].blocked) return pid;
      }
      await delay(10);
    }
    assert.fail('PostgreSQL did not confirm the native account-lock wait');
  }
  for (const direct of [false, true]) for (const sameAccount of [true, false]) {
    await check(`${direct ? 'direct' : 'HTTP'} concurrent native duplicate ${sameAccount ? 'same' : 'different'} account has one winner after a confirmed ${sameAccount ? 'account-lock' : 'unique-index'} wait`, async () => {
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
        const loserPid = sameAccount ? await waitForObservedBlock(winnerPid, loser.pids) : await loser.insert;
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
