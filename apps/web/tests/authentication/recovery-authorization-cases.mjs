import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createSoftwareAuthenticator } from './passkey-authenticator.mjs';

export async function checkRecoveryAuthorization({
  check, client, context, request, seed, enable, verifyEnrollment, snapshot, acknowledge,
  assertBatchResponse, CookieJar, origin, createOTP, symmetricDecrypt, password, raceRequest,
  headersFor, readSessionPolicyStatus, createObserver,
}) {
  const rotate = jar => request('/two-factor/generate-backup-codes', { password }, jar);

  async function setup({ acknowledged = true } = {}) {
    const person = await seed();
    const enrollment = await enable(person);
    await verifyEnrollment(person);
    if (acknowledged) await acknowledge(person.user.id);
    return { ...person, codes: enrollment.data.backupCodes };
  }

  async function currentSession(jar, method) {
    const result = await request('/get-session', undefined, jar);
    assert.equal(result.status, 200);
    assert.ok(result.data?.session?.id, 'The fixture must present a live native session.');
    assert.equal(result.data.session.factorMethod ?? null, method);
    return result.data.session;
  }

  async function passwordChallenge(person) {
    const pending = await request('/sign-in/email', { email: person.user.email, password });
    assert.equal(pending.status, 200);
    assert.equal(pending.data.twoFactorRedirect, true);
    return pending.jar;
  }

  async function assertRotation(person, before, result) {
    assert.equal(result.status, 200);
    const after = await snapshot(person.user.id);
    assert.notEqual(after.user.recovery_codes_version, before.user.recovery_codes_version);
    assert.equal(after.user.recovery_codes_acknowledged_version, null);
    assert.notEqual(after.factors[0].backup_codes, before.factors[0].backup_codes);
    assert.deepEqual(after.factors, [{ ...before.factors[0], backup_codes: after.factors[0].backup_codes }]);
    await assertBatchResponse(result.data, after, result.headers);
  }

  async function assertDenied(person, before, result) {
    assert.ok([401, 403].includes(result.status), 'Regeneration must fail as an authorization denial.');
    assert.equal(Object.hasOwn(result.data, 'backupCodes'), false);
    assert.equal(Object.hasOwn(result.data, 'recoveryCodesVersion'), false);
    assert.deepEqual(await snapshot(person.user.id), before);
  }

  await check('recovery-code authorization permits recent TOTP proof for an unacknowledged onboarding batch', async () => {
    const person = await setup({ acknowledged: false });
    const session = await currentSession(person.jar, 'totp');
    // Older sign-in, recent authenticator verification. The latter is the
    // selected freshness measure, including after native enrollment rotation.
    const group = await client.query(`UPDATE public.sign_in_policy p
      SET signed_in_at=clock_timestamp()-interval '10 minutes',
          absolute_expires_at=clock_timestamp()+interval '7 hours'
      FROM public.session_reference r WHERE r.sign_in_id=p.sign_in_id AND r.native_session_id=$1`, [session.id]);
    assert.equal(group.rowCount, 1);
    const before = await snapshot(person.user.id);
    assert.equal(before.user.recovery_codes_acknowledged_version, null);
    await assertRotation(person, before, await rotate(person.jar));
    const admission = await readSessionPolicyStatus(headersFor(person.jar), 'client');
    assert.equal(admission.reason, 'ACCOUNT_SETUP_REQUIRED');
  });

  await check('recovery-code authorization permits a fresh native TOTP sign-in and invalidates the old batch', async () => {
    const person = await setup();
    const before = await snapshot(person.user.id);
    const secret = await symmetricDecrypt({ key: context.secretConfig, data: before.factors[0].secret });
    const jar = await passwordChallenge(person);
    const signedIn = await request('/two-factor/verify-totp', { code: await createOTP(secret).totp() }, jar);
    assert.equal(signedIn.status, 200);
    await currentSession(jar, 'totp');
    await assertRotation(person, before, await rotate(jar));

    const oldCode = await request('/two-factor/verify-backup-code', {
      code: person.codes[0], disableSession: true,
    }, await passwordChallenge(person));
    assert.equal(oldCode.status, 401);
    assert.equal(oldCode.data.code, 'INVALID_BACKUP_CODE');
  });

  await check('recovery-code authorization permits a fresh user-verified native passkey sign-in', async () => {
    const person = await setup();
    const key = createSoftwareAuthenticator();
    const registration = await request('/passkey/generate-register-options', undefined, person.jar);
    assert.equal(registration.status, 200);
    assert.equal(registration.data.authenticatorSelection.userVerification, 'required');
    const saved = await request('/passkey/verify-registration', {
      response: key.registration(registration.data, { origin }),
    }, person.jar);
    assert.equal(saved.status, 200);

    const jar = new CookieJar();
    const challenge = await request('/passkey/generate-authenticate-options', undefined, jar);
    assert.equal(challenge.status, 200);
    assert.equal(challenge.data.userVerification, 'required');
    const verified = await request('/passkey/verify-authentication', {
      response: key.authentication(challenge.data, { origin }),
    }, jar);
    assert.equal(verified.status, 200);
    const session = await currentSession(jar, 'passkey');
    const proof = (await client.query('SELECT factor_passkey_id FROM public.session WHERE id=$1', [session.id])).rows[0];
    assert.equal(proof.factor_passkey_id, saved.data.id);
    const before = await snapshot(person.user.id);
    await assertRotation(person, before, await rotate(jar));
  });

  await check('recovery-code authorization denies a live password-only session after another session enrolls TOTP', async () => {
    const person = await seed();
    const passwordOnly = await request('/sign-in/email', { email: person.user.email, password });
    assert.equal(passwordOnly.status, 200);
    assert.notEqual(passwordOnly.data.twoFactorRedirect, true);
    await enable(person);
    await verifyEnrollment(person);
    await acknowledge(person.user.id);
    await currentSession(passwordOnly.jar, null);
    const before = await snapshot(person.user.id);
    await assertDenied(person, before, await rotate(passwordOnly.jar));
  });

  await check('recovery-code authorization denies a live session created with a recovery code', async () => {
    const person = await setup();
    const jar = await passwordChallenge(person);
    const verified = await request('/two-factor/verify-backup-code', { code: person.codes[0] }, jar);
    assert.equal(verified.status, 200);
    await currentSession(jar, 'recovery-code');
    const before = await snapshot(person.user.id);
    await assertDenied(person, before, await rotate(jar));
  });

  await check('recovery-code authorization denies an unlocked session with stale TOTP proof', async () => {
    const person = await setup();
    const session = await currentSession(person.jar, 'totp');
    const group = await client.query(`UPDATE public.sign_in_policy p
      SET signed_in_at=clock_timestamp()-interval '10 minutes',
          absolute_expires_at=clock_timestamp()+interval '7 hours'
      FROM public.session_reference r WHERE r.sign_in_id=p.sign_in_id AND r.native_session_id=$1`, [session.id]);
    assert.equal(group.rowCount, 1);
    const aged = await client.query(`UPDATE public.session
      SET factor_verified_at=clock_timestamp()-interval '6 minutes' WHERE id=$1`, [session.id]);
    assert.equal(aged.rowCount, 1);
    const before = await snapshot(person.user.id);
    await assertDenied(person, before, await rotate(person.jar));
  });

  await check('recovery-code authorization denies a manually locked sign-in despite fresh TOTP proof', async () => {
    const person = await setup();
    const session = await currentSession(person.jar, 'totp');
    const locked = await client.query(`UPDATE public.sign_in_policy p
      SET locked_at=clock_timestamp() FROM public.session_reference r
      WHERE r.sign_in_id=p.sign_in_id AND r.native_session_id=$1`, [session.id]);
    assert.equal(locked.rowCount, 1);
    const before = await snapshot(person.user.id);
    await assertDenied(person, before, await rotate(person.jar));
  });

  await check('session revocation winning the account lock prevents recovery-code replacement', async () => {
    const person = await setup();
    const session = await currentSession(person.jar, 'totp');
    const before = await snapshot(person.user.id);
    const observer = createObserver();
    const blocker = await observer.connect();
    let pending;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM public."user" WHERE id=$1 FOR NO KEY UPDATE', [person.user.id]);
      let waitingPid;
      pending = raceRequest.run({ query({ sql, processId }, run) {
        if (/^select .*from "user".*for no key update/i.test(sql)) waitingPid = processId;
        return run();
      } }, () => rotate(person.jar));
      const deadline = Date.now() + 5_000;
      let blocked = false;
      while (!blocked && Date.now() < deadline) {
        if (waitingPid) {
          const { rows: [wait] } = await observer.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked',
            [blocker.processID, waitingPid]);
          blocked = wait.blocked;
        }
        if (!blocked) await delay(10);
      }
      assert.ok(blocked, 'PostgreSQL must observe the regeneration waiting on the account lock.');
      assert.equal((await blocker.query('DELETE FROM public.session WHERE id=$1', [session.id])).rowCount, 1);
      await blocker.query('COMMIT');
      await assertDenied(person, before, await pending);
      return { postgresConfirmedIndependentLockWait: true };
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      try { await pending; } finally { await observer.end(); }
    }
  });

  await check('recovery-code authorization rolls back the rotation if native expiry wins before completion', async () => {
    const person = await setup();
    const session = await currentSession(person.jar, 'totp');
    const before = await snapshot(person.user.id);
    const expires = await client.query(`UPDATE public.session SET expires_at=clock_timestamp()+interval '2 seconds'
      WHERE id=$1`, [session.id]);
    assert.equal(expires.rowCount, 1);
    let codeWriteWaited = false;
    const result = await raceRequest.run({ async query({ sql }, run) {
      const response = await run();
      if (!codeWriteWaited && /^update\s+"two_factor"\s+set/i.test(sql) && sql.includes('"backup_codes"')) {
        codeWriteWaited = true;
        assert.equal(response.rowCount, 1);
        // The native write has executed on the transaction connection. Let the
        // real PostgreSQL clock pass the deadline before final authorization.
        await delay(2_100);
      }
      return response;
    } }, () => rotate(person.jar));
    assert.equal(codeWriteWaited, true, 'The attempted ciphertext write must precede the expiry.');
    await assertDenied(person, before, result);
    return { nativeExpiryObservedAfterCodeWrite: true };
  });
}
