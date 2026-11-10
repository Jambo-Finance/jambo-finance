// Native SQL acceptance for the candidate runtime role, never a release tool.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';
import { TextDecoder } from 'node:util';
import { getNeonRuntimeProfile, buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { createDisposableRestrictedCaseDatabase, getDisposableCaseDatabase,
  closeDisposableCaseDatabase, assertDisposableCaseDatabaseClosed } from '../browser/disposable-case-database.mjs';
import { createLocalAuthRuntime } from '../browser/local-auth-runtime.mjs';
import { findCapturedVerificationCode } from '../browser/captured-verification.mjs';
import { createSoftwareAuthenticator } from './passkey-authenticator.mjs';

const require = createRequire(import.meta.url);
const authRequire = createRequire(require.resolve('better-auth'));
const { createOTP } = authRequire('@better-auth/utils/otp');
const { base32 } = authRequire('@better-auth/utils/base32');
const { Headers, Request, fetch: savedFetch } = globalThis;
const origin = 'http://localhost:3497';
const password = 'Synthetic-Restricted-Profile-Password-92!';
const email = 'restricted-native-profile@example.invalid';
const pendingEmail = 'restricted-native-pending@example.invalid';
const profile = getNeonRuntimeProfile();

class CookieJar {
  values = new Map();
  update(headers) {
    for (const entry of headers.getSetCookie()) {
      const [first] = entry.split(';');
      const equal = first.indexOf('=');
      const name = first.slice(0, equal), value = first.slice(equal + 1);
      if (!value || /max-age=0/i.test(entry)) this.values.delete(name);
      else this.values.set(name, value);
    }
  }
  header() { return [...this.values].map(([name, value]) => `${name}=${value}`).join('; '); }
}

// Observe real driver errors without retaining SQL, bound values or messages.
// Native hooks may sanitize the response; the actual PostgreSQL SQLSTATE still
// proves that removing a grant caused the failure rather than a mocked adapter.
async function observeSqlErrors(pool) {
  const observed = [], instrumented = new WeakSet();
  function instrument(client) {
    if (instrumented.has(client)) return;
    instrumented.add(client);
    const query = client.query;
    const record = error => {
      if (typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)) {
        const name = error.message?.match(/^permission denied for (?:table|relation) ([a-z_]+)$/)?.[1];
        const table = profile.tables.some(row => row.table === name) ? name : null;
        observed.push({ code: error.code, table });
      }
      return error;
    };
    client.query = function (statement, ...args) {
      const callback = args.at(-1);
      if (typeof callback === 'function') {
        return query.call(client, statement, ...args.slice(0, -1), (error, result) => {
          if (error) record(error);
          callback(error, result);
        });
      }
      const result = query.call(client, statement, ...args);
      return result && typeof result.catch === 'function'
        ? result.catch(error => { record(error); throw error; }) : result;
    };
  }
  pool.on('connect', instrument);
  const client = await pool.connect();
  try { instrument(client); } finally { client.release(); }
  return observed;
}

test('actual native Auth accepts the shared restricted runtime profile and exposes missing grants',
  { timeout: 120_000 }, async t => {
    const handle = await createDisposableRestrictedCaseDatabase({ workspace: true });
    const target = getDisposableCaseDatabase(handle), owner = target.ownerPool;
    let local, externalAttempts = 0;
    t.after(async () => {
      globalThis.fetch = savedFetch;
      try { if (local) await local.close(); }
      finally {
        await closeDisposableCaseDatabase(handle);
        await assertDisposableCaseDatabaseClosed(handle);
      }
    });
    globalThis.fetch = async () => { externalAttempts++; throw new Error('External HTTP is forbidden in restricted native acceptance.'); };
    local = await createLocalAuthRuntime({ origin, plannedEmails: [email, pendingEmail], disposableDatabase: handle,
      acceptRecipient: recipient => [email, pendingEmail].includes(recipient),
      additionalExports: `
        export { acknowledgeRecoveryCodes } from './authentication/recovery-code-acknowledgement';
        export { readAccountSetupStatus } from './authentication/account-setup';
        export { readSessionPolicyStatus } from './authentication/session-access';
      `,
    });
    const pool = local.runtime.getDatabase().$client;
    const errors = await observeSqlErrors(pool);
    const context = await local.auth.$context;
    let requestNumber = 0, userId, primaryJar = new CookieJar(), enrollment, totpSecret, currentBatch, credential;
    const headersFor = (jar, ip) => new Headers({ origin, host: new URL(origin).host,
      cookie: jar.header(), 'user-agent': 'restricted-native-acceptance',
      // Every ordinary operation gets an independent documentation /64. The
      // dedicated limiter test alone intentionally repeats one IP/path bucket.
      'x-forwarded-for': ip ?? `2001:db8:cafe:${(++requestNumber).toString(16)}::1`,
    });
    async function call(endpoint, body, jar = new CookieJar(), { ip, url } = {}) {
      const headers = headersFor(jar, ip);
      if (body !== undefined) headers.set('content-type', 'application/json');
      const response = await local.native(() => local.auth.handler(new Request(url ?? `${origin}/api/auth${endpoint}`, {
        method: body === undefined ? 'GET' : 'POST', headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'manual',
      })));
      jar.update(response.headers);
      const text = await response.text();
      let data;
      try { data = JSON.parse(text); } catch { data = null; }
      return { response, status: response.status, data, jar };
    }
    const successful = result => assert.equal(result.status, 200,
      `Native request failed with status ${result.status}; safe code ${result.data?.code ?? 'none'}; PostgreSQL errors ${JSON.stringify(errors)}`);
    const status = jar => local.native(() => local.runtime.readSessionPolicyStatus(headersFor(jar), 'client'));
    async function verifyMailbox(recipient) {
      await local.settle();
      const message = local.messages.find(value => value.to === recipient);
      assert.ok(message, 'The configured email transport must capture the actual native verification message.');
      const otp = findCapturedVerificationCode(message);
      const verified = await call('/email-otp/verify-email', { email: recipient, otp });
      successful(verified);
      assert.equal(verified.data.status, true);
      assert.equal(verified.data.token, null);
      assert.equal(verified.data.user.email, recipient);
      assert.equal(verified.data.user.emailVerified, true);
      assert.equal(verified.response.headers.getSetCookie().length, 0);
    }
    async function signInWithTotp(jar = new CookieJar()) {
      const pending = await call('/sign-in/email', { email, password }, jar);
      successful(pending); assert.equal(pending.data.twoFactorRedirect, true);
      const verified = await call('/two-factor/verify-totp', { code: await createOTP(totpSecret).totp() }, jar);
      successful(verified);
      return jar;
    }

    await t.test('the actual login has only the explicit candidate table and column privileges', async () => {
      const identity = (await pool.query(`SELECT current_user AS role,session_user AS login,
        current_database() AS database,current_setting('server_version_num')::int AS version,
        inet_server_addr() AS address`)).rows[0];
      assert.equal(identity.role, target.settings.runtimeRole); assert.equal(identity.login, identity.role);
      assert.equal(identity.database, 'postgres'); assert.equal(identity.address, null);
      assert.equal(identity.version, target.metadata.serverVersionNum);
      assert.equal(target.metadata.runtimeProfile, 'restricted');
      t.diagnostic(`Native acceptance PostgreSQL server_version_num=${identity.version}; shared candidate profile version=${profile.version}.`);
      assert.equal(context.rateLimit.enabled, true); assert.equal(context.options.rateLimit.storage, 'database');
      for (const row of profile.tables) {
        const name = `${row.schema}.${row.table}`;
        const rights = (await pool.query(`SELECT has_table_privilege(current_user,$1,'SELECT') AS read,
          has_table_privilege(current_user,$1,'INSERT') AS insert,
          has_table_privilege(current_user,$1,'UPDATE') AS broad_update,
          has_table_privilege(current_user,$1,'DELETE') AS delete`, [name])).rows[0];
        assert.deepEqual(rights, { read: row.select, insert: row.insert, broad_update: false, delete: row.delete }, name);
        const columns = (await pool.query(`SELECT a.attname AS name FROM pg_attribute a
          WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped
          AND has_column_privilege(current_user,a.attrelid,a.attname,'UPDATE') ORDER BY a.attname`, [name])).rows.map(value => value.name);
        assert.deepEqual(columns, [...row.update].sort(), `${name} exact UPDATE columns`);
      }
      assert.equal((await pool.query(`SELECT has_schema_privilege(current_user,'public','CREATE') AS create,
        has_schema_privilege(current_user,'drizzle','USAGE') AS migration_schema`)).rows[0].create, false);
      assert.equal((await pool.query(`SELECT has_schema_privilege(current_user,'drizzle','USAGE') AS allowed`)).rows[0].allowed, false);
    });

    await t.test('native signup, captured verification and verified password login use the restricted role', async () => {
      successful(await call('/sign-up/email', { name: 'Synthetic Restricted Native Person', email, password }));
      assert.equal((await owner.query('SELECT email_verified FROM "user" WHERE email=$1', [email])).rows[0].email_verified, false);
      const denied = await call('/sign-in/email', { email, password });
      assert.equal(denied.status, 403); assert.equal(denied.data.code, 'EMAIL_NOT_VERIFIED');
      await verifyMailbox(email);
      const loggedIn = await call('/sign-in/email', { email, password }, primaryJar); successful(loggedIn);
      const current = await call('/get-session', undefined, primaryJar); successful(current);
      userId = current.data.user.id;
      assert.equal(current.data.user.emailVerified, true);
      assert.equal((await status(primaryJar)).reason, 'ACCOUNT_SETUP_REQUIRED');
      assert.equal(errors.length, 0, 'The normal native lifecycle must not rely on swallowed SQL permission errors.');
    });

    await t.test('a real missing reference INSERT privilege rolls native login back without a usable cookie', async () => {
      const ownedState = async () => (await owner.query(`SELECT
        (SELECT count(*)::int FROM session WHERE user_id=$1) AS sessions,
        (SELECT count(*)::int FROM session_reference WHERE user_id=$1) AS references,
        (SELECT count(*)::int FROM sign_in_policy WHERE user_id=$1) AS policies`, [userId])).rows[0];
      const before = await ownedState();
      const start = errors.length;
      await owner.query(`REVOKE INSERT ON public.session_reference FROM "${target.settings.runtimeRole}"`);
      let result;
      try { result = await call('/sign-in/email', { email, password }); }
      finally { await owner.query(`GRANT INSERT ON public.session_reference TO "${target.settings.runtimeRole}"`); }
      assert.equal(result.status, 503);
      assert.equal(result.data.code, 'PASSWORD_OPERATION_UNAVAILABLE');
      assert.equal(result.response.headers.getSetCookie().length, 0);
      assert.ok(errors.slice(start).some(error => error.code === '42501' && error.table === 'session_reference'));
      assert.deepEqual(await ownedState(), before);
      assert.equal((await call('/get-session', undefined, result.jar)).data, null);
    });

    await t.test('native TOTP enrollment, verification and exact-batch acknowledgement establish current proof', async () => {
      const start = errors.length;
      const enabled = await call('/two-factor/enable', { password }, primaryJar); successful(enabled);
      enrollment = enabled.data;
      assert.equal(enrollment.backupCodes.length, 10); assert.ok(enrollment.recoveryCodesVersion);
      const encodedSecret = new URL(enrollment.totpURI).searchParams.get('secret'); assert.ok(encodedSecret);
      // The pinned OTP helper takes the original UTF-8 string, while its QR
      // URI exposes that same string encoded as base32 for authenticator apps.
      totpSecret = new TextDecoder().decode(base32.decode(encodedSecret));
      successful(await call('/two-factor/verify-totp', { code: await createOTP(totpSecret).totp() }, primaryJar));
      await local.native(() => local.runtime.acknowledgeRecoveryCodes(headersFor(primaryJar), enrollment.recoveryCodesVersion));
      currentBatch = enrollment.recoveryCodesVersion;
      const state = await local.native(() => local.runtime.readAccountSetupStatus(headersFor(primaryJar)));
      assert.equal(state.authenticator, 'verified'); assert.equal(state.setupComplete, true);
      assert.equal(state.session.factorMethod, 'totp'); assert.equal(state.recoveryCodesAcknowledgedVersion, currentBatch);
      assert.ok(['active', 'warning'].includes((await status(primaryJar)).state));
      assert.deepEqual(errors.slice(start), []);
    });

    await t.test('native wrong-TOTP failures commit the counter, enforce account lockout and clear an expired lock', async () => {
      const start = errors.length, otp = createOTP(totpSecret);
      let wrongCode = '000000';
      while (await otp.verify(wrongCode)) wrongCode = String(Number(wrongCode) + 1).padStart(6, '0');
      for (let attempt = 1; attempt <= 10; attempt++) {
        const jar = new CookieJar();
        const pending = await call('/sign-in/email', { email, password }, jar);
        successful(pending); assert.equal(pending.data.twoFactorRedirect, true);
        const rejected = await call('/two-factor/verify-totp', { code: wrongCode }, jar);
        assert.equal(rejected.status, 401); assert.equal(rejected.data.code, 'INVALID_CODE');
        const factor = (await owner.query('SELECT failed_verification_count,locked_until FROM two_factor WHERE user_id=$1', [userId])).rows[0];
        assert.equal(factor.failed_verification_count, attempt);
        if (attempt < 10) assert.equal(factor.locked_until, null);
        else assert.ok(factor.locked_until.getTime() > Date.now());
      }
      const blockedJar = new CookieJar();
      successful(await call('/sign-in/email', { email, password }, blockedJar));
      const blocked = await call('/two-factor/verify-totp', { code: await otp.totp() }, blockedJar);
      assert.equal(blocked.status, 429); assert.equal(blocked.data.code, 'ACCOUNT_TEMPORARILY_LOCKED');
      // Only fixture time is aged; the next native handler performs the real
      // conditional expiry/reset writes through the restricted runtime role.
      await owner.query("UPDATE two_factor SET locked_until=clock_timestamp()-interval '1 second' WHERE user_id=$1", [userId]);
      successful(await call('/two-factor/verify-totp', { code: await otp.totp() }, blockedJar));
      assert.deepEqual((await owner.query('SELECT failed_verification_count,locked_until FROM two_factor WHERE user_id=$1', [userId])).rows[0],
        { failed_verification_count: 0, locked_until: null });
      assert.deepEqual(errors.slice(start), []);
    });

    await t.test('native recovery regeneration changes the exact batch; stale acknowledgement rejects and current acknowledgement succeeds', async () => {
      const start = errors.length;
      const generated = await call('/two-factor/generate-backup-codes', { password }, primaryJar); successful(generated);
      assert.notEqual(generated.data.recoveryCodesVersion, currentBatch);
      assert.equal(generated.data.backupCodes.length, 10);
      await assert.rejects(local.native(() => local.runtime.acknowledgeRecoveryCodes(headersFor(primaryJar), currentBatch)),
        error => error.statusCode === 409 && error.body.code === 'RECOVERY_CODES_CHANGED');
      currentBatch = generated.data.recoveryCodesVersion;
      enrollment.backupCodes = generated.data.backupCodes;
      await local.native(() => local.runtime.acknowledgeRecoveryCodes(headersFor(primaryJar), currentBatch));
      assert.ok(['active', 'warning'].includes((await status(primaryJar)).state));
      assert.deepEqual(errors.slice(start), []);
    });

    await t.test('native password plus TOTP and recovery sign-ins bind their actual current generations', async () => {
      const start = errors.length;
      const totpJar = await signInWithTotp();
      assert.ok(['active', 'warning'].includes((await status(totpJar)).state));
      const recoveryJar = new CookieJar();
      const pending = await call('/sign-in/email', { email, password }, recoveryJar); successful(pending);
      assert.equal(pending.data.twoFactorRedirect, true);
      successful(await call('/two-factor/verify-backup-code', { code: enrollment.backupCodes[0] }, recoveryJar));
      assert.equal((await status(recoveryJar)).reason, 'RECOVERY_SESSION_RESTRICTED');
      const current = await call('/get-session', undefined, recoveryJar); successful(current);
      const proof = (await owner.query(`SELECT s.factor_method,s.factor_authenticator_version,s.factor_recovery_codes_version,
        u.authenticator_version,u.recovery_codes_version FROM session s JOIN "user" u ON u.id=s.user_id WHERE s.id=$1`,
      [current.data.session.id])).rows[0];
      assert.equal(proof.factor_method, 'recovery-code');
      assert.equal(proof.factor_authenticator_version, proof.authenticator_version);
      assert.equal(proof.factor_recovery_codes_version, proof.recovery_codes_version);
      const reuseJar = new CookieJar();
      successful(await call('/sign-in/email', { email, password }, reuseJar));
      assert.notEqual((await call('/two-factor/verify-backup-code', { code: enrollment.backupCodes[0] }, reuseJar)).status, 200);
      assert.deepEqual(errors.slice(start), []);
    });

    await t.test('signed software WebAuthn registration and authentication write only the permitted credential fields', async () => {
      const start = errors.length;
      credential = createSoftwareAuthenticator();
      const options = await call('/passkey/generate-register-options', undefined, primaryJar); successful(options);
      assert.equal(options.data.authenticatorSelection.userVerification, 'required');
      const registered = await call('/passkey/verify-registration',
        { response: credential.registration(options.data, { origin }) }, primaryJar); successful(registered);
      const jar = new CookieJar();
      const challenge = await call('/passkey/generate-authenticate-options', undefined, jar); successful(challenge);
      assert.equal(challenge.data.userVerification, 'required');
      const signedIn = await call('/passkey/verify-authentication',
        { response: credential.authentication(challenge.data, { origin }) }, jar); successful(signedIn);
      const state = await status(jar); assert.ok(['active', 'warning'].includes(state.state));
      const proof = (await owner.query(`SELECT s.factor_method,s.factor_passkey_id,p.id,p.counter
        FROM session s JOIN passkey p ON p.id=s.factor_passkey_id WHERE s.id=$1`, [signedIn.data.session.id])).rows[0];
      assert.equal(proof.factor_method, 'passkey'); assert.equal(proof.factor_passkey_id, registered.data.id);
      assert.ok(proof.counter > 0);
      assert.deepEqual(errors.slice(start), []);
    });

    await t.test('native database limiter persists and enforces its actual repeated-path attempt cap', async () => {
      const start = errors.length, ip = '192.0.2.254';
      const results = [];
      // The planned address passes the fixture's signup policy; missing required
      // fields still exercise native validation and its database-backed limiter.
      for (let index = 0; index < 4; index++) results.push(await call('/sign-up/email', { email }, new CookieJar(), { ip }));
      assert.ok(results.slice(0, 3).every(result => result.status === 400));
      assert.equal(results[3].status, 429);
      assert.ok(Number(results[3].response.headers.get('x-retry-after')) > 0);
      assert.ok((await owner.query('SELECT count(*)::int AS n FROM rate_limit WHERE count>=3')).rows[0].n > 0);
      assert.deepEqual(errors.slice(start), []);
    });

    await t.test('native handlers clean expired verification, limiter and session rows without broader grants', async () => {
      const start = errors.length;
      const verificationBefore = new Set((await owner.query('SELECT id FROM verification')).rows.map(row => row.id));
      const expiredJar = new CookieJar();
      successful(await call('/sign-in/email', { email, password }, expiredJar));
      const challengeIds = (await owner.query('SELECT id FROM verification')).rows.map(row => row.id)
        .filter(id => !verificationBefore.has(id));
      assert.ok(challengeIds.length > 0);
      await owner.query("UPDATE verification SET expires_at=clock_timestamp()-interval '1 second' WHERE id=ANY($1::text[])", [challengeIds]);
      const rejected = await call('/two-factor/verify-totp', { code: await createOTP(totpSecret).totp() }, expiredJar);
      assert.equal(rejected.status, 401); assert.equal(rejected.data.code, 'INVALID_TWO_FACTOR_COOKIE');
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM verification WHERE id=ANY($1::text[])', [challengeIds])).rows[0].n, 0);

      const limiterBefore = new Set((await owner.query('SELECT id FROM rate_limit')).rows.map(row => row.id));
      for (const ip of ['192.0.2.252', '192.0.2.253']) successful(await call('/get-session', undefined, new CookieJar(), { ip }));
      const limiterIds = (await owner.query('SELECT id FROM rate_limit')).rows.map(row => row.id)
        .filter(id => !limiterBefore.has(id));
      assert.equal(limiterIds.length, 2);
      await owner.query(`UPDATE rate_limit SET last_request=floor(extract(epoch FROM clock_timestamp()-interval '4 hours')*1000)::bigint
        WHERE id=ANY($1::text[])`, [limiterIds]);
      successful(await call('/get-session', undefined, new CookieJar(), { ip: '192.0.2.252' }));
      await local.settle();
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM rate_limit WHERE id=ANY($1::text[])', [limiterIds])).rows[0].n, 1,
        'Native window rollover retains the reset row and prunes its expired peer.');

      const sessionJar = await signInWithTotp();
      const current = await call('/get-session', undefined, sessionJar); successful(current);
      const sessionId = current.data.session.id;
      await owner.query("UPDATE session SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [sessionId]);
      const expired = await call('/get-session', undefined, sessionJar); successful(expired); assert.equal(expired.data, null);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM session WHERE id=$1', [sessionId])).rows[0].n, 0);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM session_reference WHERE native_session_id=$1', [sessionId])).rows[0].n, 1);
      assert.deepEqual(errors.slice(start), []);
    });

    await t.test('pending authenticator cancellation requires the one explicit optional DELETE grant', async () => {
      successful(await call('/sign-up/email', { name: 'Synthetic Pending Native Person', email: pendingEmail, password }));
      await verifyMailbox(pendingEmail);
      const pendingJar = new CookieJar();
      successful(await call('/sign-in/email', { email: pendingEmail, password }, pendingJar));
      successful(await call('/two-factor/enable', { password }, pendingJar));
      const before = (await owner.query('SELECT id FROM two_factor WHERE user_id=(SELECT id FROM "user" WHERE email=$1)', [pendingEmail])).rows;
      const start = errors.length;
      const denied = await call('/two-factor/disable', { password }, pendingJar);
      assert.equal(denied.status, 500);
      assert.ok(errors.slice(start).some(error => error.code === '42501' && error.table === 'two_factor'));
      assert.deepEqual((await owner.query('SELECT id FROM two_factor WHERE user_id=(SELECT id FROM "user" WHERE email=$1)', [pendingEmail])).rows, before);
      // Apply the reviewed optional profile on this same fresh synthetic role.
      // It adds only DELETE(two_factor), never broad Auth CRUD or ownership.
      for (const statement of buildNeonRuntimeGrantStatements(target.settings.runtimeRole, { pendingSetupCancellation: true })) {
        await owner.query(statement);
      }
      const optionalStart = errors.length;
      successful(await call('/two-factor/disable', { password }, pendingJar));
      assert.deepEqual(errors.slice(optionalStart), []);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM two_factor WHERE user_id=(SELECT id FROM "user" WHERE email=$1)', [pendingEmail])).rows[0].n, 0);
      assert.equal((await local.native(() => local.runtime.readAccountSetupStatus(headersFor(pendingJar)))).authenticator, 'absent');
    });

    await t.test('the optional pending-cancellation grant never authorizes native removal of an active factor', async () => {
      const start = errors.length;
      const factorState = async () => (await owner.query(`SELECT id,verified,
        encode(sha256(secret::bytea),'hex') AS secret_hash,
        encode(sha256(backup_codes::bytea),'hex') AS codes_hash FROM two_factor WHERE user_id=$1`, [userId])).rows;
      const before = await factorState();
      const rejected = await call('/two-factor/disable', { password }, primaryJar);
      assert.equal(rejected.status, 403); assert.equal(rejected.data.code, 'AUTHENTICATOR_REPLACEMENT_REQUIRED');
      assert.deepEqual(await factorState(), before);
      assert.deepEqual(errors.slice(start), []);
    });

    await t.test('native group logout deletes live sessions, retains references and invalidates the presented cookie', async () => {
      const start = errors.length;
      const current = await call('/get-session', undefined, primaryJar); successful(current);
      const sessionId = current.data.session.id;
      successful(await call('/sign-out', {}, primaryJar));
      assert.equal((await call('/get-session', undefined, primaryJar)).data, null);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM session WHERE id=$1', [sessionId])).rows[0].n, 0);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM session_reference WHERE native_session_id=$1', [sessionId])).rows[0].n, 1);
      assert.deepEqual(errors.slice(start), []);
    });

    await t.test('native acceptance leaves unsupported administration, object creation and retained history rewriting denied', async () => {
      for (const statement of ['UPDATE "user" SET email=email', 'UPDATE account SET password=password',
        'UPDATE passkey SET user_id=user_id', 'UPDATE session SET user_id=user_id',
        'DELETE FROM "user"', 'DELETE FROM account', 'DELETE FROM passkey', 'DELETE FROM session_reference',
        'DELETE FROM sign_in_policy', 'UPDATE staff_access SET can_manage_support=true',
        'DELETE FROM tax_filing_case_message', 'UPDATE audit_event SET action=action',
        'TRUNCATE verification', 'CREATE TABLE public.unapproved_native_table(id integer)',
        'SELECT * FROM drizzle.__drizzle_migrations']) {
        await assert.rejects(pool.query(statement), error => error.code === '42501');
      }
      assert.equal(externalAttempts, 0);
      assert.ok(local.messages.every(message => [email, pendingEmail].includes(message.to)));
      await local.settle();
      await local.assertSourceUnchanged();
    });
    t.diagnostic('Actual server.ts + Better Auth 1.7.11; captured invalid-domain mail; software WebAuthn only; no browser/hardware/provider/Neon claim.');
  });
