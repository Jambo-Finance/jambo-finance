import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';
import { createSoftwareAuthenticator } from './passkey-authenticator.mjs';

const appRequire = createRequire(new URL('../../package.json', import.meta.url));
const authRequire = createRequire(appRequire.resolve('better-auth'));
const { base32 } = authRequire('@better-auth/utils/base32');

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export async function checkAuthenticatorReplacement({
  check, client, request, seed, enable, verifyEnrollment, acknowledge,
  headersFor, runtime, CookieJar, origin, password, createOTP, raceRequest, expireReplacement, failRevocation,
}) {
  function otpFromURI(totpURI) {
    const uri = new URL(totpURI);
    assert.equal(uri.protocol, 'otpauth:');
    assert.equal(uri.hostname, 'totp');
    const secret = uri.searchParams.get('secret');
    assert.ok(secret, 'The authenticator URI must carry a candidate secret.');
    return createOTP(base32.decode(secret), {
      digits: Number(uri.searchParams.get('digits') ?? 6),
      period: Number(uri.searchParams.get('period') ?? 30),
    });
  }

  async function setup() {
    const person = await seed();
    const enrollment = await enable(person);
    await verifyEnrollment(person);
    await acknowledge(person.user.id);
    return { ...person, oldOTP: otpFromURI(enrollment.data.totpURI), recoveryCode: enrollment.data.backupCodes[0] };
  }

  async function stateFor(person) {
    const id = person.user.id;
    const account = (await client.query(`SELECT two_factor_enabled, authenticator_version,
      recovery_codes_version, recovery_codes_acknowledged_version FROM public."user" WHERE id=$1`, [id])).rows[0];
    const factors = (await client.query(`SELECT id, secret, backup_codes, verified FROM public.two_factor
      WHERE user_id=$1 ORDER BY id`, [id])).rows.map(({ secret, backup_codes: codes, ...factor }) => ({
      ...factor, secretDigest: digest(secret), recoveryDigest: digest(codes),
    }));
    const sessions = (await client.query(`SELECT id, factor_method, factor_authenticator_version
      FROM public.session WHERE user_id=$1 ORDER BY id`, [id])).rows;
    const passkeys = (await client.query(`SELECT id, credential_id, counter FROM public.passkey
      WHERE user_id=$1 ORDER BY id`, [id])).rows;
    return { account, factors, sessions, passkeys };
  }

  async function start(jar) {
    const attempt = await runtime.beginAuthenticatorReplacement(headersFor(jar), password);
    assert.equal(typeof attempt.attemptId, 'string');
    assert.ok(attempt.attemptId.length > 0);
    assert.ok(Number.isFinite(new Date(attempt.expiresAt).getTime()));
    assert.equal(Object.hasOwn(attempt, 'backupCodes'), false);
    return { id: attempt.attemptId, otp: otpFromURI(attempt.totpURI) };
  }

  function confirm(jar, attemptId, code) {
    return runtime.confirmAuthenticatorReplacement(headersFor(jar), attemptId, code);
  }

  async function incorrectCode(otp) {
    const candidates = ['000000', '000001', '000002', '000003'];
    const matching = await Promise.all(candidates.map(code => otp.verify(code)));
    const wrongCode = candidates.find((_code, index) => !matching[index]);
    assert.ok(wrongCode, 'The fixture must select a code outside the verification window.');
    return wrongCode;
  }

  function rejectsWith(status, code) {
    return error => error?.statusCode === status && error.body?.code === code;
  }
  const changed = rejectsWith(409, 'AUTHENTICATOR_REPLACEMENT_CHANGED');
  const unauthorized = rejectsWith(401, 'UNAUTHORIZED');

  async function passwordChallenge(person) {
    const result = await request('/sign-in/email', { email: person.user.email, password }, new CookieJar());
    assert.equal(result.status, 200);
    assert.equal(result.data.twoFactorRedirect, true);
    return result.jar;
  }

  async function signInWithTOTP(person, otp) {
    const jar = await passwordChallenge(person);
    const result = await request('/two-factor/verify-totp', { code: await otp.totp() }, jar);
    assert.equal(result.status, 200);
    return jar;
  }

  async function signInWithPasskey(credential) {
    const jar = new CookieJar();
    const challenge = await request('/passkey/generate-authenticate-options', undefined, jar);
    assert.equal(challenge.status, 200);
    assert.equal(challenge.data.userVerification, 'required');
    const result = await request('/passkey/verify-authentication', {
      response: credential.authentication(challenge.data, { origin }),
    }, jar);
    assert.equal(result.status, 200);
    return jar;
  }

  async function assertCommitted(person, before) {
    const after = await stateFor(person);
    assert.equal(after.account.two_factor_enabled, true);
    assert.ok(after.account.authenticator_version);
    assert.notEqual(after.account.authenticator_version, before.account.authenticator_version);
    assert.equal(after.account.recovery_codes_version, before.account.recovery_codes_version);
    assert.equal(after.account.recovery_codes_acknowledged_version, before.account.recovery_codes_acknowledged_version);
    assert.equal(after.factors.length, 1);
    assert.equal(after.factors[0].verified, true);
    assert.notEqual(after.factors[0].secretDigest, before.factors[0].secretDigest);
    assert.equal(after.factors[0].recoveryDigest, before.factors[0].recoveryDigest);
    assert.deepEqual(after.sessions, []);
    assert.deepEqual(after.passkeys, before.passkeys);
  }

  await check('starting replacement preserves the active authenticator and recovery batch', async () => {
    const person = await setup();
    const before = await stateFor(person);
    const attempt = await start(person.jar);
    assert.deepEqual(await stateFor(person), before);
    await signInWithTOTP(person, person.oldOTP);
    const recovery = await request('/two-factor/verify-backup-code', { code: person.recoveryCode },
      await passwordChallenge(person));
    assert.equal(recovery.status, 200);
    await runtime.cancelAuthenticatorReplacement(headersFor(person.jar), attempt.id);
  });

  await check('a wrong code and cancellation leave the active authenticator and sessions intact', async () => {
    const person = await setup();
    const before = await stateFor(person);
    const attempt = await start(person.jar);
    const wrongCode = await incorrectCode(attempt.otp);
    await assert.rejects(confirm(person.jar, attempt.id, wrongCode),
      rejectsWith(400, 'AUTHENTICATOR_REPLACEMENT_CODE_INVALID'));
    assert.deepEqual(await stateFor(person), before);
    await runtime.cancelAuthenticatorReplacement(headersFor(person.jar), attempt.id);
    await assert.rejects(confirm(person.jar, attempt.id, await attempt.otp.totp()), changed);
    assert.deepEqual(await stateFor(person), before);
  });

  await check('an expired candidate cannot be committed with a valid replacement code', async () => {
    const person = await setup();
    const before = await stateFor(person);
    const attempt = await start(person.jar);
    await expireReplacement(attempt.id);
    await assert.rejects(confirm(person.jar, attempt.id, await attempt.otp.totp()), changed);
    assert.deepEqual(await stateFor(person), before);
  });

  await check('expiry during staging rolls back the pending secret before returning a QR code', async () => {
    const person = await setup();
    const before = await stateFor(person);
    const [initiating] = before.sessions;
    const expiry = await client.query("UPDATE public.session SET expires_at=clock_timestamp()+interval '3 seconds' WHERE id=$1",
      [initiating.id]);
    assert.equal(expiry.rowCount, 1);
    let staged = false;
    await assert.rejects(raceRequest.run({ async query({ sql }, run) {
      const result = await run();
      if (/^insert into "verification"/i.test(sql)) {
        staged = true;
        await delay(3_100);
      }
      return result;
    } }, () => runtime.beginAuthenticatorReplacement(headersFor(person.jar), password)), changed);
    assert.ok(staged, 'The wait must follow the actual staging write.');
    const saved = await client.query('SELECT id FROM public.verification WHERE identifier=$1',
      [`authenticator-replacement:${person.user.id}`]);
    assert.equal(saved.rowCount, 0);
    assert.deepEqual(await stateFor(person), before);
  });

  await check('five incorrect codes exhaust the pending attempt without changing the active authenticator', async () => {
    const person = await setup();
    const before = await stateFor(person);
    const attempt = await start(person.jar);
    const wrongCode = await incorrectCode(attempt.otp);
    for (let attemptNumber = 0; attemptNumber < 5; attemptNumber++) {
      await assert.rejects(confirm(person.jar, attempt.id, wrongCode),
        rejectsWith(400, 'AUTHENTICATOR_REPLACEMENT_CODE_INVALID'));
    }
    await assert.rejects(confirm(person.jar, attempt.id, await attempt.otp.totp()), changed);
    assert.deepEqual(await stateFor(person), before);
  });

  await check('a manual lock after staging blocks confirmation and preserves active credentials', async () => {
    const person = await setup();
    const before = await stateFor(person);
    const [initiating] = before.sessions;
    assert.equal(before.sessions.length, 1);
    const attempt = await start(person.jar);
    const locked = await client.query(`UPDATE public.sign_in_policy p SET locked_at=clock_timestamp()
      FROM public.session_reference r WHERE r.sign_in_id=p.sign_in_id AND r.native_session_id=$1`, [initiating.id]);
    assert.equal(locked.rowCount, 1);
    await assert.rejects(confirm(person.jar, attempt.id, await attempt.otp.totp()),
      rejectsWith(403, 'FRESH_SIGN_IN_REQUIRED'));
    assert.deepEqual(await stateFor(person), before);
  });

  await check('another proven session for the same user cannot confirm the initiating session’s candidate', async () => {
    const person = await setup();
    const other = await signInWithTOTP(person, person.oldOTP);
    const before = await stateFor(person);
    const attempt = await start(person.jar);
    await assert.rejects(confirm(other, attempt.id, await attempt.otp.totp()), changed);
    assert.deepEqual(await stateFor(person), before);
    await runtime.cancelAuthenticatorReplacement(headersFor(person.jar), attempt.id);
  });

  await check('a recovery-code session cannot stage an authenticator replacement', async () => {
    const person = await setup();
    const jar = await passwordChallenge(person);
    const recovery = await request('/two-factor/verify-backup-code', { code: person.recoveryCode }, jar);
    assert.equal(recovery.status, 200);
    const before = await stateFor(person);
    await assert.rejects(runtime.beginAuthenticatorReplacement(headersFor(jar), password),
      rejectsWith(403, 'FRESH_SIGN_IN_REQUIRED'));
    assert.deepEqual(await stateFor(person), before);
  });

  await check('replacement staging requires the account password alongside recent proof', async () => {
    const person = await setup();
    const before = await stateFor(person);
    await assert.rejects(runtime.beginAuthenticatorReplacement(headersFor(person.jar), 'wrong fixture password'),
      rejectsWith(400, 'INVALID_PASSWORD'));
    assert.deepEqual(await stateFor(person), before);
  });

  await check('starting again supersedes only the earlier candidate', async () => {
    const person = await setup();
    const before = await stateFor(person);
    const earlier = await start(person.jar);
    const latest = await start(person.jar);
    assert.notEqual(latest.id, earlier.id);
    await assert.rejects(confirm(person.jar, earlier.id, await earlier.otp.totp()), changed);
    assert.deepEqual(await stateFor(person), before);
    await confirm(person.jar, latest.id, await latest.otp.totp());
    await assertCommitted(person, before);
  });

  await check('verified passkey replacement revokes sessions, rejects old TOTP challenges, and preserves recovery and passkeys', async () => {
    const person = await setup();
    const credential = createSoftwareAuthenticator();
    const options = await request('/passkey/generate-register-options', undefined, person.jar);
    assert.equal(options.status, 200);
    const registered = await request('/passkey/verify-registration', {
      response: credential.registration(options.data, { origin }),
    }, person.jar);
    assert.equal(registered.status, 200);
    const initiatingJar = await signInWithPasskey(credential);
    const oldTOTPChallenge = await passwordChallenge(person);
    const oldRecoveryChallenge = await passwordChallenge(person);
    const before = await stateFor(person);
    assert.ok(before.sessions.length >= 2);
    assert.equal(before.passkeys.length, 1);

    const attempt = await start(initiatingJar);
    await confirm(initiatingJar, attempt.id, await attempt.otp.totp());
    await assertCommitted(person, before);

    const staleTOTP = await request('/two-factor/verify-totp', { code: await attempt.otp.totp() }, oldTOTPChallenge);
    assert.equal(staleTOTP.status, 401);
    const staleRecovery = await request('/two-factor/verify-backup-code', { code: person.recoveryCode }, oldRecoveryChallenge);
    assert.equal(staleRecovery.status, 401);
    const oldCode = await person.oldOTP.totp();
    assert.equal(await attempt.otp.verify(oldCode), false, 'The fixture must exercise distinct TOTP codes.');
    const oldTOTP = await request('/two-factor/verify-totp', { code: oldCode }, await passwordChallenge(person));
    assert.equal(oldTOTP.status, 401);
    await signInWithTOTP(person, attempt.otp);
    await signInWithPasskey(credential);
    const recovery = await request('/two-factor/verify-backup-code', { code: person.recoveryCode },
      await passwordChallenge(person));
    assert.equal(recovery.status, 200);
  });

  await check('concurrent confirmation of one candidate commits once and rejects replay', async () => {
    const person = await setup();
    const before = await stateFor(person);
    const attempt = await start(person.jar);
    const code = await attempt.otp.totp();
    const results = await Promise.allSettled([
      confirm(person.jar, attempt.id, code),
      confirm(person.jar, attempt.id, code),
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const [denied] = results.filter(result => result.status === 'rejected');
    assert.ok(changed(denied.reason) || unauthorized(denied.reason), 'The second confirmation must fail closed.');
    await assertCommitted(person, before);
    await assert.rejects(confirm(person.jar, attempt.id, code), unauthorized);
  });

  if (failRevocation) {
    await check('a session revocation failure rolls back replacement and leaves a usable candidate', async () => {
      const person = await setup();
      const before = await stateFor(person);
      const attempt = await start(person.jar);
      await assert.rejects(failRevocation(async () => confirm(person.jar, attempt.id, await attempt.otp.totp())),
        rejectsWith(500, 'AUTHENTICATOR_REPLACEMENT_UNAVAILABLE'));
      assert.deepEqual(await stateFor(person), before);
      await confirm(person.jar, attempt.id, await attempt.otp.totp());
      await assertCommitted(person, before);
    });
  }
}
