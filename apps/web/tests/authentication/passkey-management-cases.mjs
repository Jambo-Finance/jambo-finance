import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';
import { createSoftwareAuthenticator } from './passkey-authenticator.mjs';

const { Request, AbortController } = globalThis;
const viewerHeaders = viewer => Object.fromEntries([
  ['x-jambo-finance-enrollment-user', viewer.userId],
  ['x-jambo-finance-enrollment-session', viewer.sessionId],
].filter(([, value]) => value !== undefined));
const passkeySignalHeaders = { 'x-jambo-finance-passkey-signal': 'unknown-credential' };

function deadline(work, message) {
  const controller = new AbortController();
  return Promise.race([work, delay(8_000, undefined, { signal: controller.signal }).then(() => assert.fail(message))])
    .finally(() => controller.abort());
}

/** Real native credentials/cookies with exact opt-in runtime grants; no retained accounts. */
export async function checkPasskeyManagement({
  check, client, context, raceRequest, request, seed, enable, verifyEnrollment, runtime,
  headersFor, CookieJar, password, createOTP, symmetricDecrypt, origin, makeRateLimitedAuth, withAuthentication,
}) {
  async function accountRequest(person, path, input) {
    const response = await runtime.handleAccountRequest(new Request(origin + path, {
      method: input === undefined ? 'GET' : 'POST',
      headers: headersFor(person.jar, { host: new URL(origin).host, 'sec-fetch-site': 'same-origin',
        ...(input === undefined ? {} : { 'content-type': 'application/json' }) }),
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    }), { origin });
    return { status: response.status, data: await response.json() };
  }
  const profile = person => accountRequest(person, '/api/account/profile');
  const postHeartbeat = (person, intent) => accountRequest(person, '/api/account/session/activity', intent);
  async function setup() {
    const person = await seed();
    const codes = (await enable(person)).data.backupCodes;
    await verifyEnrollment(person);
    const factor = (await client.query('SELECT secret FROM public.two_factor WHERE user_id=$1', [person.user.id])).rows[0];
    const account = (await client.query('SELECT recovery_codes_version FROM public."user" WHERE id=$1', [person.user.id])).rows[0];
    await runtime.acknowledgeRecoveryCodes(headersFor(person.jar), account.recovery_codes_version);
    const secret = await symmetricDecrypt({ key: context.secretConfig, data: factor.secret });
    const actor = { ...person, codes, otp: createOTP(secret) };
    actor.viewer = (await profile(actor)).data.viewer;
    return actor;
  }
  async function register(person, name = 'Synthetic saved passkey') {
    const credential = createSoftwareAuthenticator();
    const extra = viewerHeaders(person.viewer);
    const options = await request('/passkey/generate-register-options', undefined, person.jar, extra);
    assert.equal(options.status, 200);
    const result = await request('/passkey/verify-registration', {
      response: credential.registration(options.data, { origin }), name,
    }, person.jar, extra);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    const row = (await client.query('SELECT * FROM public.passkey WHERE user_id=$1 ORDER BY created_at DESC,id DESC', [person.user.id])).rows[0];
    assert(row);
    return { credential, row };
  }
  async function management(person, { method = 'GET', id, name, after, headers = {}, expected = person.viewer } = {}) {
    const path = id ? `/api/account/passkeys/${id}` : '/api/account/passkeys';
    const response = await runtime.handlePasskeyManagementRequest(new Request(origin + path + (after ? `?after=${after}` : ''), {
      method, headers: headersFor(person.jar, { host: new URL(origin).host, 'sec-fetch-site': 'same-origin',
        ...(expected ? viewerHeaders(expected) : {}), ...(method === 'PATCH' ? { 'content-type': 'application/json' } : {}), ...headers }),
      ...(method === 'PATCH' ? { body: JSON.stringify({ name }) } : {}),
    }), { origin });
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.getSetCookie().length, 0, 'The facade never forwards staged native cookies.');
    return { status: response.status, data: await response.json(), headers: response.headers };
  }
  const rows = async person => (await client.query('SELECT id,name,user_id,credential_id,public_key,counter FROM public.passkey WHERE user_id=$1 ORDER BY id', [person.user.id])).rows;
  const policy = async person => (await client.query('SELECT * FROM public.sign_in_policy WHERE user_id=$1 ORDER BY sign_in_id', [person.user.id])).rows;
  async function signInAgain(person) {
    const pending = await request('/sign-in/email', { email: person.user.email, password });
    assert.equal(pending.data.twoFactorRedirect, true);
    const verified = await request('/two-factor/verify-totp', { code: await person.otp.totp(), trustDevice: false }, pending.jar);
    assert.equal(verified.status, 200);
    const actor = { ...person, jar: verified.jar };
    actor.viewer = (await profile(actor)).data.viewer;
    return actor;
  }
  async function signInWithSavedPasskey(person, key) {
    const options = await request('/passkey/generate-authenticate-options', undefined, new CookieJar());
    const verified = await request('/passkey/verify-authentication', { response: key.credential.authentication(options.data, { origin }) }, options.jar);
    assert.equal(verified.status, 200);
    assert.equal(verified.data.session.factorMethod, 'passkey');
    const actor = { ...person, jar: verified.jar };
    actor.viewer = (await profile(actor)).data.viewer;
    return actor;
  }
  async function ageGroup(person, seconds) {
    await client.query(`UPDATE public.sign_in_policy SET signed_in_at=clock_timestamp()-$2*interval '1 second',
      last_activity_at=clock_timestamp()-interval '1 second', absolute_expires_at=clock_timestamp()+interval '7 hours' WHERE user_id=$1`, [person.user.id, seconds]);
    await client.query('UPDATE public.session SET factor_verified_at=clock_timestamp() WHERE user_id=$1', [person.user.id]);
  }
  function observed(work, observeQuery = (_details, run) => run()) {
    const pids = new Set();
    const attempt = raceRequest.run({ async query(details, run) { pids.add(details.processId); return observeQuery(details, run); } }, work);
    return { pids, attempt };
  }
  function pauseAfterQuery(work, matches, label) {
    const reached = Promise.withResolvers(), resume = Promise.withResolvers();
    let paused = false;
    const operation = observed(work, async (details, run) => {
      const result = await run();
      if (!paused && matches(details.sql)) {
        paused = true;
        reached.resolve({ processId: details.processId, rowCount: result.rowCount });
        await resume.promise;
      }
      return result;
    });
    return {
      ...operation,
      reached: () => deadline(Promise.race([
        reached.promise,
        operation.attempt.then(() => assert.fail(`${label} returned before reaching its query barrier.`)),
      ]), `${label} did not reach its query barrier.`),
      release: resume.resolve,
    };
  }
  const heartbeatWrite = sql => /\bupdate "sign_in_policy"\s+set last_activity_at\b/i.test(sql);
  const signInPolicyLock = sql => sql.match(/\bfor (key share|share) of "sign_in_policy"(?=\s|$)/i)?.[1];
  async function activityIntent(person) {
    const status = await runtime.readAccountSessionStatus(headersFor(person.jar));
    assert.equal(status.policy, 'client');
    assert.equal(status.reason, null);
    assert(status.signInId && status.revision);
    return { signInId: status.signInId, revision: status.revision };
  }
  async function waitForBlock(operation, blockerPid) {
    const controller = new AbortController();
    try {
      return await deadline(Promise.race([(async () => {
        while (!controller.signal.aborted) {
          for (const pid of operation.pids) if (pid !== blockerPid
            && (await client.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [blockerPid, pid])).rows[0].blocked) return pid;
          await delay(10, undefined, { signal: controller.signal }).catch(() => {});
        }
      })(), operation.attempt.then(() => assert.fail('The request completed before its intended database wait.'))]),
      'PostgreSQL did not confirm the independent passkey-management wait.');
    } finally { controller.abort(); }
  }
  async function underUserLock(person, work, change) {
    const holder = await client.connect(); let operation;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM public."user" WHERE id=$1 FOR UPDATE', [person.user.id]);
      operation = observed(work);
      const waiter = await waitForBlock(operation, holder.processID);
      await change(holder);
      await holder.query('COMMIT');
      return { result: await deadline(operation.attempt, 'The passkey-management waiter did not finish.'), waiter };
    } finally {
      await holder.query('ROLLBACK').catch(() => {}); holder.release();
      if (operation) await deadline(operation.attempt, 'The passkey-management waiter did not settle.').catch(() => {});
    }
  }
  function denied(result, code, status = 401) {
    assert.equal(result.status, status, JSON.stringify(result.data));
    assert.deepEqual(result.data, { code });
    assert.equal(result.headers.getSetCookie().length, 0);
  }

  await check('passkey management has exact name/counter updates and deletion without credential/schema powers', async () => {
    const privilege = (await client.query(`SELECT
      has_column_privilege('auth_runtime_fixture','public.passkey','name','UPDATE') AS name,
      has_column_privilege('auth_runtime_fixture','public.passkey','counter','UPDATE') AS counter,
      has_table_privilege('auth_runtime_fixture','public.passkey','DELETE') AS remove,
      has_table_privilege('auth_runtime_fixture','public.passkey','UPDATE') AS whole_update,
      has_column_privilege('auth_runtime_fixture','public.passkey','credential_id','UPDATE') AS credential,
      has_column_privilege('auth_runtime_fixture','public.passkey','public_key','UPDATE') AS public_key,
      has_column_privilege('auth_runtime_fixture','public.passkey','user_id','UPDATE') AS owner,
      has_schema_privilege('auth_runtime_fixture','public','CREATE') AS schema_create,
      CASE WHEN to_regnamespace('drizzle') IS NULL THEN false
        ELSE has_schema_privilege('auth_runtime_fixture','drizzle','USAGE') END AS journal,
      rolcreatedb,rolcreaterole,rolsuper,rolreplication,rolbypassrls
      FROM pg_roles WHERE rolname='auth_runtime_fixture'`)).rows[0];
    for (const [name, allowed] of Object.entries(privilege)) assert.equal(allowed, ['name', 'counter', 'remove'].includes(name), name);
    return { exactOptInRuntimeProfile: true };
  });
  await check('saved passkeys expose only exact-viewer names/dates and no native credential material', async () => {
    const person = await setup(), key = await register(person), before = await policy(person);
    const result = await management(person, { headers: passkeySignalHeaders });
    assert.equal(result.status, 200);
    assert.deepEqual(Object.keys(result.data).sort(), ['nextCursor', 'passkeys', 'viewer']);
    assert.deepEqual(result.data.viewer, person.viewer);
    assert.deepEqual(result.data.passkeys, [{ id: key.row.id, name: key.row.name, createdAt: key.row.created_at.toISOString() }]);
    assert.equal(result.data.nextCursor, null);
    for (const field of ['public_key', 'credential_id', 'aaguid']) if (key.row[field]) assert(!JSON.stringify(result.data).includes(key.row[field]));
    assert.deepEqual(await policy(person), before, 'A list read cannot renew activity.');
  });
  await check('saved-passkey refresh and same-session heartbeat complete across held transactions in both orders', async () => {
    const person = await setup(), key = await register(person);
    const actor = await signInWithSavedPasskey(person, key);
    const firstIntent = await activityIntent(actor);
    const heartbeat = pauseAfterQuery(() => postHeartbeat(actor, firstIntent), heartbeatWrite, 'Heartbeat');
    let refresh;
    try {
      assert.equal((await heartbeat.reached()).rowCount, 1);
      refresh = management(actor);
      const result = await deadline(refresh, 'The list waited for the uncommitted heartbeat update.');
      assert.equal(result.status, 200);
      assert.deepEqual(result.data.passkeys.map(({ id }) => id), [key.row.id]);
      const visible = (await policy(actor)).find(row => row.sign_in_id === firstIntent.signInId);
      assert.equal(visible.revision, firstIntent.revision, 'The heartbeat update is still uncommitted.');
    } finally {
      heartbeat.release();
      await deadline(heartbeat.attempt, 'The held heartbeat did not settle.').catch(() => {});
      if (refresh) await deadline(refresh, 'The waiting list did not settle.').catch(() => {});
    }
    const saved = await deadline(heartbeat.attempt, 'The held heartbeat did not finish.');
    assert.equal(saved.status, 200);
    assert.notEqual(saved.data.revision, firstIntent.revision);

    const nextIntent = await activityIntent(actor);
    const list = pauseAfterQuery(() => management(actor), sql => signInPolicyLock(sql) === 'key share', 'Passkey list');
    let nextHeartbeat;
    try {
      assert.equal((await list.reached()).rowCount, 1);
      nextHeartbeat = postHeartbeat(actor, nextIntent);
      const result = await deadline(nextHeartbeat, 'The heartbeat waited for the held list policy lock.');
      assert.equal(result.status, 200);
      assert.notEqual(result.data.revision, nextIntent.revision);
    } finally {
      list.release();
      await deadline(list.attempt, 'The held list did not settle.').catch(() => {});
      if (nextHeartbeat) await deadline(nextHeartbeat, 'The waiting heartbeat did not settle.').catch(() => {});
    }
    assert.equal((await deadline(list.attempt, 'The held list did not finish.')).status, 200);
    return { sameSession: true, listCompletedDuringUncommittedHeartbeat: true, heartbeatCommittedDuringHeldList: true };
  });
  await check('saved-passkey refresh waits at the old idle deadline and admits a heartbeat committed during its wait', async () => {
    const person = await setup(), key = await register(person);
    const actor = await signInWithSavedPasskey(person, key);
    const intent = await activityIntent(actor);
    const { rows: [{ idle_deadline: idleDeadline }] } = await client.query(`WITH policy_clock AS MATERIALIZED (SELECT clock_timestamp() AS checked_at)
      UPDATE public.sign_in_policy SET signed_in_at=policy_clock.checked_at-interval '16 minutes',
        last_activity_at=policy_clock.checked_at-interval '15 minutes'+interval '2 seconds',
        absolute_expires_at=policy_clock.checked_at+interval '7 hours'
      FROM policy_clock WHERE sign_in_id=$1 RETURNING last_activity_at+interval '15 minutes' AS idle_deadline`, [intent.signInId]);
    const heartbeat = pauseAfterQuery(() => postHeartbeat(actor, intent), heartbeatWrite, 'Near-deadline heartbeat');
    let list;
    try {
      const { processId, rowCount } = await heartbeat.reached();
      assert.equal(rowCount, 1);
      await client.query('SELECT pg_sleep(GREATEST(0, extract(epoch FROM ($1::timestamptz-clock_timestamp()))) + 0.02)', [idleDeadline]);
      const policyLocks = [];
      list = observed(() => management(actor), (details, run) => {
        const lock = signInPolicyLock(details.sql);
        if (lock) policyLocks.push(lock);
        return run();
      });
      await waitForBlock(list, processId);
      assert.deepEqual(policyLocks, ['key share', 'share'], 'Only the expired idle checkpoint may fall back to the stronger policy lock.');
      heartbeat.release();
      assert.equal((await deadline(heartbeat.attempt, 'The near-deadline heartbeat did not finish.')).status, 200);
      const result = await deadline(list.attempt, 'The list did not recheck the committed heartbeat.');
      assert.equal(result.status, 200);
      assert.deepEqual(result.data.passkeys.map(({ id }) => id), [key.row.id]);
      await client.query('UPDATE public.sign_in_policy SET last_activity_at=signed_in_at WHERE sign_in_id=$1', [intent.signInId]);
      denied(await management(actor), 'SESSION_REQUIRED');
    } finally {
      heartbeat.release();
      await deadline(heartbeat.attempt, 'The held heartbeat did not settle.').catch(() => {});
      if (list) await deadline(list.attempt, 'The waiting list did not settle.').catch(() => {});
    }
    return { postgresConfirmedIndependentLockWait: true, admittedAfterCommittedHeartbeat: true, deniedWithoutLiveHeartbeat: true };
  });
  await check('owned keyset pages remain bounded to25 and cannot contain another account', async () => {
    const person = await setup(), key = await register(person), other = await setup(), foreign = await register(other);
    // Inventory-only rows copy a valid public key; these labels are not WebAuthn ceremonies.
    for (let index = 0; index < 27; index++) await client.query(`INSERT INTO public.passkey
      (id,name,user_id,public_key,credential_id,counter,device_type,backed_up,created_at)
      VALUES($1,$2,$3,$4,$5,0,'singleDevice',false,clock_timestamp())`,
    [`manager-page-${index.toString().padStart(2, '0')}`, `Synthetic inventory ${index}`, person.user.id, key.row.public_key, `manager-credential-${index}`]);
    const first = await management(person), second = await management(person, { after: first.data.nextCursor });
    assert.equal(first.status, 200); assert.equal(first.data.passkeys.length, 25);
    assert.equal(first.data.nextCursor, first.data.passkeys.at(-1).id);
    assert.equal(second.status, 200); assert.equal(second.data.passkeys.length, 3); assert.equal(second.data.nextCursor, null);
    const ids = [...first.data.passkeys, ...second.data.passkeys].map(row => row.id);
    assert.deepEqual(ids, (await rows(person)).map(row => row.id));
    assert(!ids.includes(foreign.row.id));
  });
  await check('fresh removal signals only its deleted credential and preserves both accounts’ sign-in options', async () => {
    const person = await setup(), key = await register(person);
    const other = await setup(), otherKey = await register(other);
    const credentials = (await client.query(`SELECT a.password,t.secret,t.backup_codes,u.authenticator_version,u.recovery_codes_version
      FROM public.account a JOIN public.two_factor t ON t.user_id=a.user_id JOIN public."user" u ON u.id=a.user_id
      WHERE a.user_id=$1 AND a.provider_id='credential'`, [person.user.id])).rows;
    const renamed = await management(person, { method: 'PATCH', id: key.row.id, name: 'Personal security key',
      headers: passkeySignalHeaders });
    assert.equal(renamed.status, 200);
    assert.deepEqual(renamed.data, { viewer: person.viewer, passkeyId: key.row.id, operation: 'rename', confirmed: true });
    assert.equal((await management(person)).data.passkeys[0].name, 'Personal security key');
    const removed = await management(person, { method: 'DELETE', id: key.row.id, headers: passkeySignalHeaders });
    assert.equal(removed.status, 200);
    assert.notEqual(key.row.id, key.credential.credentialId);
    assert.equal(key.row.credential_id, key.credential.credentialId);
    assert.deepEqual(removed.data, { viewer: person.viewer, passkeyId: key.row.id, operation: 'remove', confirmed: true,
      credentialSignal: { rpId: new URL(origin).hostname, credentialId: key.credential.credentialId } });
    assert.deepEqual((await management(person)).data.passkeys, []);
    assert.deepEqual((await client.query(`SELECT a.password,t.secret,t.backup_codes,u.authenticator_version,u.recovery_codes_version
      FROM public.account a JOIN public.two_factor t ON t.user_id=a.user_id JOIN public."user" u ON u.id=a.user_id
      WHERE a.user_id=$1 AND a.provider_id='credential'`, [person.user.id])).rows, credentials);
    assert.equal((await profile(await signInAgain(person))).status, 200, 'The last optional passkey never removes password/TOTP access.');
    const otherSignIn = await signInWithSavedPasskey(other, otherKey);
    assert.equal(otherSignIn.viewer.userId, other.user.id);
    assert.deepEqual((await management(otherSignIn)).data.passkeys, [
      { id: otherKey.row.id, name: otherKey.row.name, createdAt: otherKey.row.created_at.toISOString() },
    ]);
  });
  await check('an older active sign-in can list but fresh factor timestamps cannot authorize rename/removal', async () => {
    const person = await setup(), key = await register(person), before = await rows(person);
    await ageGroup(person, 360);
    assert.equal((await management(person)).status, 200);
    denied(await management(person, { method: 'PATCH', id: key.row.id, name: 'Too old' }), 'FRESH_SIGN_IN_REQUIRED');
    denied(await management(person, { method: 'DELETE', id: key.row.id }), 'FRESH_SIGN_IN_REQUIRED');
    assert.deepEqual(await rows(person), before);
  });
  await check('missing/partial viewer assertions and switched-account cookies cannot manage saved keys', async () => {
    const person = await setup(), key = await register(person), other = await setup(), before = await rows(person);
    for (const expected of [null, { userId: person.viewer.userId }, { sessionId: person.viewer.sessionId }]) {
      denied(await management(person, { expected }), 'INVALID_REQUEST', 400);
      denied(await management(person, { expected, method: 'PATCH', id: key.row.id, name: 'No assertion' }), 'INVALID_REQUEST', 400);
      denied(await management(person, { expected, method: 'DELETE', id: key.row.id }), 'INVALID_REQUEST', 400);
    }
    denied(await management(other, { expected: person.viewer }), 'SESSION_CHANGED', 409);
    denied(await management(other, { expected: person.viewer, method: 'PATCH', id: key.row.id, name: 'Wrong account' }), 'SESSION_CHANGED', 409);
    assert.deepEqual(await rows(person), before);
  });
  await check('a replacement session cannot reuse the same account form earlier session assertion', async () => {
    const person = await setup(), key = await register(person), replacement = await signInAgain(person), before = await rows(person);
    assert.notEqual(replacement.viewer.sessionId, person.viewer.sessionId);
    denied(await management(replacement, { expected: person.viewer }), 'SESSION_CHANGED', 409);
    denied(await management(replacement, { expected: person.viewer, method: 'PATCH', id: key.row.id, name: 'Old session form' }), 'SESSION_CHANGED', 409);
    denied(await management(replacement, { expected: person.viewer, method: 'DELETE', id: key.row.id }), 'SESSION_CHANGED', 409);
    assert.deepEqual(await rows(person), before);
  });
  await check('foreign and absent passkey targets share not-found without changing either account', async () => {
    const person = await setup(), other = await setup(), key = await register(other), before = await rows(other);
    for (const id of [key.row.id, 'missing-passkey']) {
      denied(await management(person, { method: 'PATCH', id, name: 'Not owned' }), 'PASSKEY_NOT_FOUND', 404);
      denied(await management(person, { method: 'DELETE', id, headers: passkeySignalHeaders }), 'PASSKEY_NOT_FOUND', 404);
    }
    assert.deepEqual(await rows(other), before);
  });
  await check('removing the key used for current sign-in commits then denies protected access until full sign-in', async () => {
    const person = await setup(), key = await register(person);
    const actor = await signInWithSavedPasskey(person, key);
    const removed = await management(actor, { method: 'DELETE', id: key.row.id });
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.data, { viewer: actor.viewer, passkeyId: key.row.id, operation: 'remove', confirmed: true });
    assert.deepEqual(await rows(person), []);
    denied(await management(actor), 'SESSION_REQUIRED');
    assert.equal((await profile(actor)).status, 403);
    assert.deepEqual((await management(await signInAgain(person))).data.passkeys, []);
  });
  await check('native revocation during an observed user-lock wait prevents rename and list disclosure', async () => {
    for (const method of ['GET', 'PATCH']) {
      const person = await setup(), key = await register(person), before = await rows(person);
      const result = await underUserLock(person,
        () => management(person, { method, ...(method === 'PATCH' ? { id: key.row.id, name: 'Revoked wait' } : {}) }),
        holder => holder.query('DELETE FROM public.session WHERE id=$1', [person.viewer.sessionId]));
      denied(result.result, 'SESSION_REQUIRED'); assert.deepEqual(await rows(person), before);
    }
    return { postgresConfirmedIndependentLockWait: true };
  });
  await check('rename freshness is checked after an independently observed user-lock wait', async () => {
    const person = await setup(), key = await register(person), before = await rows(person);
    await ageGroup(person, 298);
    const result = await underUserLock(person, () => management(person, { method: 'PATCH', id: key.row.id, name: 'Expired in queue' }), async () => {
      const remaining = Number((await client.query(`SELECT extract(epoch FROM (signed_in_at+interval '5 minutes'-clock_timestamp()))*1000 AS remaining
        FROM public.sign_in_policy WHERE user_id=$1`, [person.user.id])).rows[0].remaining);
      assert(remaining < 3500); await delay(Math.max(0, remaining) + 120);
    });
    denied(result.result, 'FRESH_SIGN_IN_REQUIRED'); assert.deepEqual(await rows(person), before);
    return { postgresConfirmedIndependentLockWait: true, afterWaitWallTime: true };
  });
  await check('rename freshness expiry inside the native key write rolls the changed label back', async () => {
    const person = await setup(), key = await register(person), before = await rows(person);
    await ageGroup(person, 298);
    await client.query(`CREATE FUNCTION public.passkey_management_wait() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(746221); RETURN NEW; END $$`);
    await client.query('CREATE TRIGGER passkey_management_wait BEFORE UPDATE ON public.passkey FOR EACH ROW EXECUTE FUNCTION public.passkey_management_wait()');
    const holder = await client.connect(); let operation;
    try {
      await holder.query('BEGIN'); await holder.query('SELECT pg_advisory_xact_lock(746221)');
      operation = observed(() => management(person, { method: 'PATCH', id: key.row.id, name: 'Must roll back after expiry' }));
      await waitForBlock(operation, holder.processID);
      const remaining = Number((await client.query(`SELECT extract(epoch FROM (signed_in_at+interval '5 minutes'-clock_timestamp()))*1000 AS remaining
        FROM public.sign_in_policy WHERE user_id=$1`, [person.user.id])).rows[0].remaining);
      assert(remaining < 3500); await delay(Math.max(0, remaining) + 120);
      await holder.query('COMMIT');
      denied(await deadline(operation.attempt, 'The native rename waiter did not finish.'), 'FRESH_SIGN_IN_REQUIRED');
      assert.deepEqual(await rows(person), before);
    } finally {
      await holder.query('ROLLBACK').catch(() => {}); holder.release();
      if (operation) await deadline(operation.attempt, 'The native rename waiter did not settle.').catch(() => {});
      await client.query('DROP TRIGGER passkey_management_wait ON public.passkey');
      await client.query('DROP FUNCTION public.passkey_management_wait()');
    }
    return { postgresConfirmedIndependentLockWait: true, nativeRenameRolledBackAfterFreshnessExpiry: true };
  });
  for (const method of ['totp', 'passkey']) await check(`native deletion freshness expiry rolls back for ${method} proof after an observed key-write wait`, async () => {
    const person = await setup(), key = await register(person);
    const actor = method === 'passkey' ? await signInWithSavedPasskey(person, key) : person;
    const before = await rows(person);
    await ageGroup(person, 298);
    await client.query(`CREATE FUNCTION public.passkey_management_delete_wait() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(746222); RETURN OLD; END $$`);
    await client.query('CREATE TRIGGER passkey_management_delete_wait BEFORE DELETE ON public.passkey FOR EACH ROW EXECUTE FUNCTION public.passkey_management_delete_wait()');
    const holder = await client.connect(); let operation;
    try {
      await holder.query('BEGIN'); await holder.query('SELECT pg_advisory_xact_lock(746222)');
      operation = observed(() => management(actor, { method: 'DELETE', id: key.row.id }));
      await waitForBlock(operation, holder.processID);
      const remaining = Number((await client.query(`SELECT extract(epoch FROM (signed_in_at+interval '5 minutes'-clock_timestamp()))*1000 AS remaining
        FROM public.sign_in_policy WHERE user_id=$1`, [person.user.id])).rows[0].remaining);
      assert(remaining < 3500); await delay(Math.max(0, remaining) + 120);
      await holder.query('COMMIT');
      denied(await deadline(operation.attempt, 'The native deletion waiter did not finish.'), 'FRESH_SIGN_IN_REQUIRED');
      assert.deepEqual(await rows(person), before, 'Expired deletion must restore the exact key.');
      assert.equal((await management(actor)).status, 200, 'The rolled-back deletion leaves current resource proof usable.');
    } finally {
      await holder.query('ROLLBACK').catch(() => {}); holder.release();
      if (operation) await deadline(operation.attempt, 'The native deletion waiter did not settle.').catch(() => {});
      await client.query('DROP TRIGGER passkey_management_delete_wait ON public.passkey');
      await client.query('DROP FUNCTION public.passkey_management_delete_wait()');
    }
    return { postgresConfirmedIndependentLockWait: true, nativeDeletionRolledBackAfterFreshnessExpiry: true, proofMethod: method };
  });
  for (const change of ['idle', 'lock', 'authenticator-version', 'recovery-acknowledgement']) await check(`queued rename rejects changed ${change} policy after its user-lock wait`, async () => {
    const person = await setup(), key = await register(person), before = await rows(person);
    const result = await underUserLock(person, () => management(person, { method: 'PATCH', id: key.row.id, name: 'Rejected queued edit' }), holder => {
      if (change === 'idle') return holder.query(`UPDATE public.sign_in_policy
        SET signed_in_at=clock_timestamp()-interval '17 minutes',
          last_activity_at=clock_timestamp()-interval '16 minutes',
          absolute_expires_at=clock_timestamp()+interval '7 hours' WHERE user_id=$1`, [person.user.id]);
      if (change === 'lock') return holder.query('UPDATE public.sign_in_policy SET locked_at=clock_timestamp() WHERE user_id=$1', [person.user.id]);
      if (change === 'authenticator-version') return holder.query('UPDATE public."user" SET authenticator_version=$2 WHERE id=$1', [person.user.id, randomUUID()]);
      return holder.query('UPDATE public."user" SET recovery_codes_version=$2,recovery_codes_acknowledged_version=NULL WHERE id=$1', [person.user.id, randomUUID()]);
    });
    denied(result.result, 'SESSION_REQUIRED'); assert.deepEqual(await rows(person), before);
    if (change === 'idle') {
      const status = await runtime.readAccountSessionStatus(headersFor(person.jar));
      assert.equal(status.state, 'locked');
      assert.equal(status.reason, 'SESSION_IDLE_EXPIRED', 'The fixture must establish an actual idle timeout.');
    }
    if (change === 'recovery-acknowledgement') {
      const status = await runtime.readAccountSessionStatus(headersFor(person.jar));
      assert.equal(status.state, 'setup-required');
      assert.equal(status.reason, 'ACCOUNT_SETUP_REQUIRED', 'Regeneration clears acknowledgement; a new matching acknowledged version alone does not invalidate TOTP proof.');
    }
    return { postgresConfirmedIndependentLockWait: true };
  });
  for (const operation of ['rename', 'remove']) await check(`native ${operation} SQL failure rolls back without a receipt, cookie or private error`, async () => {
    const person = await setup(), key = await register(person), before = await rows(person);
    await client.query(`CREATE FUNCTION public.passkey_management_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Synthetic private passkey SQL failure'; END $$`);
    await client.query(`CREATE TRIGGER passkey_management_fail BEFORE ${operation === 'rename' ? 'UPDATE' : 'DELETE'} ON public.passkey
      FOR EACH ROW EXECUTE FUNCTION public.passkey_management_fail()`);
    try {
      const result = await management(person, { method: operation === 'rename' ? 'PATCH' : 'DELETE', id: key.row.id, name: 'Must roll back' });
      denied(result, 'PASSKEY_MANAGEMENT_UNAVAILABLE', 503);
      assert(!JSON.stringify(result.data).includes('Synthetic private'));
      assert.deepEqual(await rows(person), before);
    } finally {
      await client.query('DROP TRIGGER passkey_management_fail ON public.passkey');
      await client.query('DROP FUNCTION public.passkey_management_fail()');
    }
  });
  await check('facade rename preserves enabled database quotas shared across native instances', async () => {
    const person = await setup(), key = await register(person);
    const first = makeRateLimitedAuth(), second = makeRateLimitedAuth();
    const limited = await first.$context;
    assert.equal(limited.rateLimit.enabled, true); assert.equal(limited.rateLimit.storage, 'database');
    for (const [instance, name] of [[first, 'Quota one'], [second, 'Quota two']]) {
      const result = await withAuthentication(instance, () => management(person,
        { method: 'PATCH', id: key.row.id, name, headers: { 'x-forwarded-for': '192.0.2.224' } }));
      assert.equal(result.status, 200);
    }
    const result = await withAuthentication(first, () => management(person,
      { method: 'PATCH', id: key.row.id, name: 'Quota denied', headers: { 'x-forwarded-for': '192.0.2.224' } }));
    denied(result, 'RATE_LIMITED', 429);
    assert(Number(result.headers.get('retry-after')) > 0);
    assert.equal((await rows(person))[0].name, 'Quota two');
    return { databaseRateLimitingEnabled: true, nativeInstances: 2 };
  });
}
