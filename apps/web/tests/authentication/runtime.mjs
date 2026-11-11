import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkAuthenticatorRaces } from './authenticator-race-cases.mjs';
import { checkAuthenticatorDisable } from './authenticator-disable-cases.mjs';
import { checkPendingChallenges } from './pending-challenge-cases.mjs';
import { checkAuthenticatorVersions } from './authenticator-version-cases.mjs';
import { checkAuthenticatorReplacement } from './authenticator-replacement-cases.mjs';
import { checkCurrentSessions } from './current-session-cases.mjs';
import { checkLogoutConfirmation } from './logout-cases.mjs';
import { checkLogoutRotations } from './logout-rotation-cases.mjs';
import { checkLogoutFailures } from './logout-failure-cases.mjs';
import { checkPasskeyPolicy } from './passkey-policy-cases.mjs';
import { checkPasswordReset } from './password-reset-cases.mjs';
import { checkEmailVerificationOTP } from './email-verification-otp-cases.mjs';
import { checkAccountAccess } from './account-access-cases.mjs';
import { checkPasskeyManagement } from './passkey-management-cases.mjs';
import { checkRecoveryAuthorization } from './recovery-authorization-cases.mjs';
import { createSyntheticSignupPlan, installSyntheticSignupPolicy } from './synthetic-signup-policy.mjs';
import { buildNeonRuntimeGrantStatements, getNeonRuntimeProfile } from '../../scripts/neon-runtime-profile.mjs';

const { Headers, Request, queueMicrotask } = globalThis;

// Only the test runner's private disposable Unix-socket cluster is accepted.
// These tests never read development credentials or connect to an existing DB.
const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(testDirectory, '../..');
const root = path.resolve(app, '../..');
const appRequire = createRequire(path.join(app, 'package.json'));
const authRequire = createRequire(appRequire.resolve('better-auth'));
const kitRequire = createRequire(await fs.realpath(path.join(app, 'node_modules/drizzle-kit/bin.cjs')));
const { build, transform } = kitRequire('esbuild');
const { Pool } = appRequire('pg');
const { drizzle } = appRequire('drizzle-orm/node-postgres');
const { betterAuth } = await import(pathToFileURL(appRequire.resolve('better-auth/minimal')));
const { createAuthMiddleware, isAPIError } = await import(pathToFileURL(appRequire.resolve('better-auth/api')));
const { symmetricDecrypt } = await import(pathToFileURL(appRequire.resolve('better-auth/crypto')));
const { createOTP } = authRequire('@better-auth/utils/otp');
const packageVersion = JSON.parse(await fs.readFile(path.resolve(path.dirname(appRequire.resolve('better-auth')), '../package.json'), 'utf8')).version;
assert.equal(packageVersion, '1.7.19');
const modes = ['--authenticator-race', '--authenticator-disable', '--authenticator-replacement', '--pending-challenge', '--authenticator-version', '--current-session', '--logout-confirmation', '--exact-batch-disposable', '--passkey-policy', '--password-reset', '--email-verification-otp', '--account-access'];
const [mode, ...extraArguments] = process.argv.slice(2);
assert(modes.includes(mode) && extraArguments.length === 0, 'Choose one supported suite through the authentication test runner');
const authenticatorRace = mode === '--authenticator-race';
const authenticatorDisable = mode === '--authenticator-disable';
const authenticatorReplacement = mode === '--authenticator-replacement';
const pendingChallenge = mode === '--pending-challenge';
const authenticatorVersion = mode === '--authenticator-version';
const currentSession = mode === '--current-session';
const logoutConfirmation = mode === '--logout-confirmation';
const passkeyPolicy = mode === '--passkey-policy';
const passwordReset = mode === '--password-reset';
const emailVerificationOTP = mode === '--email-verification-otp';
const accountAccess = mode === '--account-access';
const recoveryCodes = mode === '--exact-batch-disposable';
const concurrentFixture = !recoveryCodes;
const usesApplicationGrants = emailVerificationOTP || accountAccess || recoveryCodes || authenticatorReplacement;
const usesRestrictedRuntime = passkeyPolicy || usesApplicationGrants;
const raceDirectory = process.env.AUTH_RACE_DATA_DIRECTORY;
const raceSocket = process.env.AUTH_RACE_SOCKET_DIRECTORY;
const racePort = process.env.AUTH_RACE_SOCKET_PORT;
const raceRole = 'auth_race_fixture';
const fixtureSchema = 'public';
assert(raceDirectory && raceSocket && racePort, 'Use the disposable authentication test runner');
assert(path.isAbsolute(raceSocket) && path.isAbsolute(raceDirectory));
assert.equal(raceDirectory, path.join(raceSocket, 'data'));
assert.match(path.basename(raceSocket), /^auth-race-/);
assert.match(racePort, /^\d+$/);
assert(Number(racePort) > 0 && Number(racePort) <= 65_535);
const fixtureDirectory = await fs.lstat(raceSocket);
assert(fixtureDirectory.isDirectory() && !fixtureDirectory.isSymbolicLink());
assert.equal(fixtureDirectory.mode & 0o077, 0, 'The disposable fixture directory must be private');
let reportDirectory;
if (process.env.AUTH_TEST_REPORT_DIRECTORY) {
  const requested = process.env.AUTH_TEST_REPORT_DIRECTORY;
  assert(path.isAbsolute(requested), 'The report directory must be absolute');
  const metadata = await fs.lstat(requested);
  assert(metadata.isDirectory() && !metadata.isSymbolicLink());
  reportDirectory = await fs.realpath(requested);
  assert.equal(reportDirectory, await fs.realpath(path.join(app, 'test-results/authentication')), 'Only the runner-owned report directory is allowed');
}
const sourceFiles = [
  ...(usesApplicationGrants ? ['apps/web/scripts/neon-runtime-profile.mjs'] : []),
  ...(await fs.readdir(path.join(app, 'src/server/authentication'))).filter((name) => name.endsWith('.ts')).sort().map((name) => `apps/web/src/server/authentication/${name}`),
  'apps/web/src/database/authentication.ts',
  'apps/web/src/database/session-references.ts',
  'apps/web/src/database/sign-in-policy.ts',
  'apps/web/src/database/staff-access.ts',
  'apps/web/src/database/staff-workspace.ts',
  'apps/web/src/server/staff-session/policy-selection.ts',
  'apps/web/src/server/staff-session/founder-evidence.ts',
  'apps/web/src/features/authentication/passkey-enrollment-contract.ts',
  'apps/web/src/features/authentication/passkey-management-contract.ts',
  ...(await fs.readdir(path.join(app, 'migrations'))).filter((name) => /^\d+_.+\.sql$/.test(name)).sort().map((name) => `apps/web/migrations/${name}`),
];
const hashes = async () => Object.fromEntries(await Promise.all(sourceFiles.map(async (name) => [name, createHash('sha256').update(await fs.readFile(path.join(root, name))).digest('hex')])));
const beforeHashes = await hashes();
const testFiles = (await fs.readdir(testDirectory)).filter((name) => name.endsWith('.mjs')).sort().map((name) => path.relative(root, path.join(testDirectory, name)).split(path.sep).join('/'));
const testHashes = async () => Object.fromEntries(await Promise.all(testFiles.map(async (name) => [name, createHash('sha256').update(await fs.readFile(path.join(root, name))).digest('hex')])));
const beforeTestHashes = await testHashes();
const fixtureName = authenticatorReplacement ? 'authenticator-replacement-library-postgresql-probe' : accountAccess ? 'account-access-library-postgresql-probe' : emailVerificationOTP ? 'email-verification-otp-library-postgresql-probe' : passwordReset ? 'password-reset-library-postgresql-probe' : passkeyPolicy ? 'passkey-policy-library-postgresql-probe' : logoutConfirmation ? 'logout-confirmation-library-postgresql-probe' : currentSession ? 'current-session-library-postgresql-probe' : authenticatorVersion ? 'authenticator-version-library-postgresql-probe' : pendingChallenge ? 'pending-challenge-library-postgresql-probe' : authenticatorDisable ? 'authenticator-disable-library-postgresql-probe' : authenticatorRace ? 'authenticator-race-library-postgresql-probe' : 'disposable-exact-batch-library-postgresql-probe';
const key = '__jamboAuthenticationTest';
const state = globalThis[key] = { captured: null, auth: null, emailAttempts: 0, networkAttempts: 0, failMetadata: false, failCiphertext: false, failAcknowledgement: false, metadataWrites: 0, ciphertextWrites: 0, generationBarrier: null, acknowledgementBarrier: null };
state.resetEmails = [];
state.verificationEmails = [];
state.sqlErrorCodes = [];
state.otpUpdateOverride = null;
state.otpDelivery = null;
if (emailVerificationOTP) state.getPlannedSignupEmails = createSyntheticSignupPlan([
  'otp-signup@example.invalid', 'otp-signup-failure@example.invalid', 'otp-signup-race@example.invalid',
  'otp-signup-direct-failure@example.invalid',
]);
// Inject skew only into the compiled evidence module. Native challenge/OTP and
// WebAuthn libraries retain their real clocks; the global Date is never changed.
state.proofClockSkewMilliseconds = 0;
state.proofDate = new Proxy(Date, {
  construct(target, arguments_) {
    return Reflect.construct(target, arguments_.length ? arguments_ : [Date.now() + state.proofClockSkewMilliseconds]);
  },
  get(target, property, receiver) {
    return property === 'now' ? () => Date.now() + state.proofClockSkewMilliseconds : Reflect.get(target, property, receiver);
  },
});
// The exact-batch suite intentionally uses one connection. Race suites use
// independent pooled connections and verify blocking through PostgreSQL.
const client = new Pool({
  host: raceSocket, port: Number(racePort), user: raceRole, database: 'postgres', statement_timeout: 10_000,
  connectionTimeoutMillis: 5_000,
  max: concurrentFixture ? 5 : 1,
});
const raceRequest = new AsyncLocalStorage();
function instrumentConnection(physicalClient) {
  const realQuery = physicalClient.query.bind(physicalClient);
  const recordError = error => {
    if (emailVerificationOTP && typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)) {
      state.sqlErrorCodes.push(error.code);
    }
  };
  const executeQuery = (query, ...args) => {
    if (!emailVerificationOTP) return realQuery(query, ...args);
    const callback = args.at(-1);
    if (typeof callback === 'function') return realQuery(query, ...args.slice(0, -1), (error, result) => {
      if (error) recordError(error);
      callback(error, result);
    });
    const result = realQuery(query, ...args);
    return result && typeof result.catch === 'function'
      ? result.catch(error => { recordError(error); throw error; }) : result;
  };
  physicalClient.query = function (query, ...args) {
    const sql = typeof query === 'string' ? query : query?.text ?? '';
    const fail = (message) => {
      const callback = args.at(-1);
      const error = new Error(message);
      if (typeof callback === 'function') { queueMicrotask(() => callback(error)); return; }
      return Promise.reject(error);
    };
    const setClause = sql.match(/^update "user" set (.+?) where /i)?.[1];
    if (state.failAcknowledgement && setClause?.includes('"recovery_codes_acknowledged_version"') && !setClause.includes('"recovery_codes_version"')) {
      state.failAcknowledgement = false;
      return fail('Synthetic acknowledgement SQL must not be exposed');
    }
    if (/^update "user" set/i.test(sql) && sql.includes('"recovery_codes_version"')) {
      state.metadataWrites++;
      if (state.failMetadata) { state.failMetadata = false; return fail('Synthetic metadata-write failure'); }
    }
    if (/^(?:insert into|update) "two_factor"/i.test(sql) && sql.includes('"backup_codes"')) {
      state.ciphertextWrites++;
      if (state.failCiphertext) { state.failCiphertext = false; return fail('Synthetic code-write failure'); }
    }
    const request = raceRequest.getStore();
    if (!request?.query) return executeQuery(query, ...args);
    const details = { sql, processId: physicalClient.processID, values: Array.isArray(args[0]) ? args[0] : query?.values };
    const callback = args.at(-1);
    // Drizzle calls an acquired client with a promise; Pool.query internally
    // calls the physical client with a callback. Observe both forms.
    if (typeof callback === 'function') {
      request.query(details, () => new Promise((resolve, reject) => {
        executeQuery(query, ...args.slice(0, -1), (error, result) => error ? reject(error) : resolve(result));
      })).then((result) => callback(null, result), callback);
      return;
    }
    return request.query(details, () => executeQuery(query, ...args));
  };
}
client.on('connect', instrumentConnection);
state.database = drizzle({ client });
let passkeyRuntimePool;
let nativeRuntimeIdentity;
const origin = 'https://recovery-fixture.example.test';
process.env.BETTER_AUTH_SECRET = 'synthetic-recovery-generation-fixture-secret-64-characters-only-12345';
process.env.BETTER_AUTH_URL = origin;
const runtimePath = path.join(raceSocket, 'authentication-runtime.mjs');
const cases = [];
let activeCase = 'temporary fixture and runtime initialization';
const tableNames = ['account', 'passkey', 'rate_limit', 'session', 'session_reference', 'sign_in_policy', 'two_factor', 'user', 'verification'];
let auth;
let context;
let counter = 0;
let passwordHash;
const password = 'Synthetic-Recovery-Password-For-Probe-92!';

class CookieJar {
  values = new Map();
  update(response) {
    for (const cookie of response.headers.getSetCookie()) {
      const first = cookie.split(';', 1)[0];
      const equal = first.indexOf('=');
      const name = first.slice(0, equal);
      const value = first.slice(equal + 1);
      if (!value || /max-age=0/i.test(cookie)) this.values.delete(name);
      else this.values.set(name, value);
    }
  }
  header() { return [...this.values].map(([name, value]) => `${name}=${value}`).join('; '); }
}
function headersFor(jar, additionalHeaders = {}) {
  return new Headers({ origin, cookie: jar.header(), 'user-agent': 'local-in-process-recovery-probe', ...additionalHeaders });
}
async function request(endpoint, body, jar = new CookieJar(), additionalHeaders = {}, directMethod) {
  const headers = headersFor(jar, { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...additionalHeaders });
  let response;
  try {
    response = directMethod
      ? await auth.api[directMethod]({ body, headers, asResponse: true })
      : await auth.handler(new Request(`${origin}/api/auth${endpoint}`, {
        method: body === undefined ? 'GET' : 'POST', headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
  } catch (error) {
    if (!(authenticatorVersion || passwordReset || emailVerificationOTP) || !directMethod || isAPIError(error)) throw error;
    // A non-API after-hook failure aborts direct dispatch rather than returning
    // a Response. Record that fact; no fixture response is sent to a browser.
    return { status: 500, data: { directDispatchRejected: true }, headers: new Headers(), jar, directThrown: true };
  }
  jar.update(response);
  const bodyText = await response.text();
  let data;
  try { data = JSON.parse(bodyText); }
  catch (error) {
    if ((passwordReset || emailVerificationOTP) && response.status >= 300 && response.status < 400) data = null;
    else if (!(authenticatorVersion || passwordReset || emailVerificationOTP) || response.status < 500) throw error;
    else data = { nonJsonServerError: true, bodyText };
  }
  return { status: response.status, data, headers: response.headers, jar };
}
async function seed() {
  passwordHash ??= await context.password.hash(password);
  const user = await context.internalAdapter.createUser({ name: 'Synthetic Recovery Fixture', email: `recovery-${++counter}@example.test`, emailVerified: true, twoFactorEnabled: false });
  await context.internalAdapter.createAccount({ userId: user.id, accountId: user.id, providerId: 'credential', password: passwordHash });
  const signIn = await request('/sign-in/email', { email: user.email, password });
  assert.equal(signIn.status, 200);
  return { user, jar: signIn.jar };
}
async function snapshot(userId) {
  const user = (await client.query(`SELECT recovery_codes_version, recovery_codes_acknowledged_version, xmin::text AS row_version FROM ${fixtureSchema}."user" WHERE id=$1`, [userId])).rows[0];
  const factors = (await client.query(`SELECT id,secret,backup_codes,verified FROM ${fixtureSchema}.two_factor WHERE user_id=$1 ORDER BY id`, [userId])).rows;
  return { user, factors };
}
async function acknowledge(userId) {
  await client.query(`UPDATE ${fixtureSchema}."user" SET recovery_codes_acknowledged_version=recovery_codes_version WHERE id=$1`, [userId]);
}
async function decryptCodes(ciphertext) {
  return JSON.parse(await symmetricDecrypt({ key: context.secretConfig, data: ciphertext }));
}
const batchUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
async function assertBatchResponse(data, saved, headers) {
  assert.equal(typeof data.recoveryCodesVersion, 'string');
  assert.match(data.recoveryCodesVersion, batchUuid);
  assert.equal(data.recoveryCodesVersion, saved.user.recovery_codes_version);
  assert(headers?.get('cache-control')?.split(',').some((part) => part.trim().toLowerCase() === 'no-store'), 'Code-bearing response must not be stored');

  assert.deepEqual(await decryptCodes(saved.factors[0].backup_codes), data.backupCodes);
}
async function enable(person) {
  const result = await request('/two-factor/enable', { password }, person.jar);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.backupCodes.length, 10);
  const saved = await snapshot(person.user.id);
  assert.equal(saved.factors.length, 1);
  assert(saved.user.recovery_codes_version);
  assert.equal(saved.user.recovery_codes_acknowledged_version, null);
  await assertBatchResponse(result.data, saved, result.headers);
  return result;
}
async function verifyEnrollment(person) {
  const saved = await snapshot(person.user.id);
  const secret = await symmetricDecrypt({ key: context.secretConfig, data: saved.factors[0].secret });
  const verification = await request('/two-factor/verify-totp', { code: await createOTP(secret).totp() }, person.jar);
  assert.equal(verification.status, 200, JSON.stringify(verification.data));
}
async function check(name, task) {
  activeCase = name;
  const detail = await task();
  cases.push({ name, passed: true, ...detail });
}
function expectAcknowledgementError(work, status, code) {
  return assert.rejects(work, (error) => isAPIError(error) && error.statusCode === status && error.body.code === code);
}

try {
  await client.query('SELECT 1');
  const target = (await client.query('SELECT current_database() AS database_name,current_user AS role_name')).rows[0];
  const cluster = (await client.query("SELECT current_setting('data_directory') AS data_directory, inet_server_addr() AS ip_address")).rows[0];
  const privilege = (await client.query('SELECT rolsuper AS is_superuser FROM pg_roles WHERE rolname=current_user')).rows[0];
  assert.equal(await fs.realpath(cluster.data_directory), await fs.realpath(raceDirectory));
  assert.equal(cluster.ip_address, null, 'The authentication fixture must use a Unix socket');
  assert.equal(target.database_name, 'postgres');
  assert.equal(target.role_name, raceRole);
  // Guard all test tables before constructing auth.
  const migrationNames = (await fs.readdir(path.join(app, 'migrations'))).filter((name) => /^\d+_.+\.sql$/.test(name)).sort();
  for (const name of migrationNames) {
    const migration = await fs.readFile(path.join(app, 'migrations', name), 'utf8');
    for (const statement of migration.split('--> statement-breakpoint').map((value) => value.trim()).filter(Boolean)) await client.query(statement);
  }
  for (const name of tableNames) {
    const result = await client.query("SELECT c.relnamespace='public'::regnamespace AS shared FROM pg_class c WHERE c.oid=to_regclass($1)", [`"${name}"`]);
    assert.equal(result.rows[0]?.shared, true, `${name} must resolve to the disposable public schema before auth initialization`);
  }
  if (usesRestrictedRuntime) {
    // Setup/inspection uses the owner; native handlers get only runtime grants.
    await client.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await client.query('CREATE ROLE auth_runtime_fixture LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS');
    await client.query('GRANT CONNECT ON DATABASE postgres TO auth_runtime_fixture');
    if (usesApplicationGrants) {
      // The real application profile uses column-level UPDATE, including no
      // email/password rewrite right. Broad fixture DML hid the native OTP bug.
      for (const statement of buildNeonRuntimeGrantStatements('auth_runtime_fixture', {
        pendingSetupCancellation: true, staffWorkspace: true, intake: true, passkeyManagement: accountAccess,
      })) await client.query(statement);
    } else {
      await client.query('GRANT USAGE ON SCHEMA public TO auth_runtime_fixture');
      for (const table of tableNames.filter((name) => !['session_reference', 'sign_in_policy'].includes(name))) {
        await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON public."${table}" TO auth_runtime_fixture`);
      }
      await client.query('GRANT SELECT, INSERT ON public.session_reference TO auth_runtime_fixture');
      await client.query('GRANT SELECT, INSERT, UPDATE ON public.sign_in_policy TO auth_runtime_fixture');
      await client.query('GRANT SELECT ON public.staff_access TO auth_runtime_fixture');
      await client.query('GRANT SELECT ON public.staff_workspace_membership TO auth_runtime_fixture');
    }
    passkeyRuntimePool = new Pool({ host: raceSocket, port: Number(racePort), user: 'auth_runtime_fixture',
      database: 'postgres', max: concurrentFixture ? 5 : 1, statement_timeout: 10_000, connectionTimeoutMillis: 5_000 });
    passkeyRuntimePool.on('connect', instrumentConnection);
    nativeRuntimeIdentity = (await passkeyRuntimePool.query(`SELECT current_user AS role_name, session_user AS login,
      rolsuper AS is_superuser, rolcreatedb AS can_create_databases, rolcreaterole AS can_manage_roles,
      rolreplication AS can_replicate, rolbypassrls AS can_bypass_rls,
      has_schema_privilege(current_user,'public','CREATE') AS can_create_objects,
      has_table_privilege(current_user,'public.session_reference','UPDATE') AS can_update_references,
      has_table_privilege(current_user,'public.session_reference','DELETE') AS can_delete_references
      FROM pg_roles WHERE rolname=current_user`)).rows[0];
    if (usesApplicationGrants) {
      for (const row of getNeonRuntimeProfile({ pendingSetupCancellation: true, staffWorkspace: true, intake: true, passkeyManagement: accountAccess }).tables) {
        const name = `${row.schema}.${row.table}`;
        const columns = (await passkeyRuntimePool.query(`SELECT a.attname AS name FROM pg_attribute a
          WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped
          AND has_column_privilege(current_user,a.attrelid,a.attnum,'UPDATE') ORDER BY a.attname`, [name])).rows.map(value => value.name);
        assert.deepEqual(columns, [...row.update].sort(), 'Native handlers must use the exact maintained column-update profile');
      }
      Object.assign(nativeRuntimeIdentity, (await passkeyRuntimePool.query(`SELECT
        has_column_privilege(current_user,'public.user','email','UPDATE') AS can_update_email,
        has_table_privilege(current_user,'public.user','UPDATE') AS can_update_all_user_columns`)).rows[0]);
    }
    assert.equal(nativeRuntimeIdentity.role_name, 'auth_runtime_fixture');
    assert.equal(nativeRuntimeIdentity.login, 'auth_runtime_fixture');
    for (const [name, value] of Object.entries(nativeRuntimeIdentity)) {
      if (!['role_name', 'login'].includes(name)) assert.equal(value, false, name);
    }
    state.database = drizzle({ client: passkeyRuntimePool });
  }
  globalThis.fetch = async () => { state.networkAttempts++; throw new Error('External network forbidden'); };
  for (const moduleName of ['node:http', 'node:https']) {
    const httpModule = createRequire(import.meta.url)(moduleName);
    for (const method of ['request', 'get']) httpModule[method] = () => { state.networkAttempts++; throw new Error('External network forbidden'); };
  }
  const authDirectory = path.join(app, 'src/server/authentication');
  await build({
    stdin: {
      contents: "export { getAuthentication } from './server'; export { acknowledgeRecoveryCodes } from './recovery-code-acknowledgement'; export { resolveCurrentSession, recheckCurrentSession } from './current-session'; export { readSessionPolicyStatus } from './session-access'; export { readOwnAccountProfile, readAccountSessionStatus, recordAccountSessionActivity, lockAccountSession } from './own-account'; export { handleAccountRequest } from './account-handler'; export { handlePasskeyManagementRequest } from './passkey-management-handler'; export { preparePasskeyEnrollment, recheckPasskeyEnrollmentAccess } from './passkey-enrollment-access';"
        + (authenticatorReplacement ? "export { beginAuthenticatorReplacement, confirmAuthenticatorReplacement, cancelAuthenticatorReplacement } from './authenticator-replacement';" : ''),
      resolveDir: authDirectory, sourcefile: 'authentication-test-entry.ts', loader: 'ts',
    }, outfile: runtimePath,
    bundle: true, format: 'esm', platform: 'node', target: 'node24', logLevel: 'silent',
    plugins: [{ name: 'isolate-server-infrastructure', setup(builder) {
      if (emailVerificationOTP) installSyntheticSignupPolicy(builder, { appDirectory: app, stateKey: key });
      builder.onLoad({ filter: /[/\\]factor-evidence\.ts$/ }, async ({ path: source }) => ({
        contents: (await transform(await fs.readFile(source, 'utf8'), {
          loader: 'ts', target: 'node24', define: { Date: `globalThis.${key}.proofDate` },
        })).code,
        loader: 'js', resolveDir: path.dirname(source),
      }));
      builder.onResolve({ filter: /^server-only$/ }, () => ({ path: 'server-only', namespace: 'probe' }));
      builder.onResolve({ filter: /^better-auth\/minimal$/ }, () => ({ path: 'better-auth', namespace: 'probe' }));
      builder.onResolve({ filter: /^next\/server$/ }, () => ({ path: 'next-server', namespace: 'probe' }));
      builder.onResolve({ filter: /^\.\.\/database$/ }, ({ importer }) => importer.includes('server/authentication/') ? ({ path: 'database', namespace: 'probe' }) : undefined);
      builder.onResolve({ filter: /^\.\/email$/ }, ({ importer }) => importer.includes('server/authentication/') ? ({ path: 'email', namespace: 'probe' }) : undefined);
      if (emailVerificationOTP) {
        builder.onResolve({ filter: /^better-auth\/plugins\/email-otp$/ }, ({ importer, namespace }) =>
          namespace === 'probe' ? { path: appRequire.resolve('better-auth/plugins/email-otp'), external: true }
            : importer.endsWith('/authentication/email-verification-otp.ts') ? { path: 'email-otp', namespace: 'probe' } : undefined);
      }
      builder.onLoad({ filter: /.*/, namespace: 'probe' }, ({ path: module }) => ({ contents: {
        'server-only': '',
        'better-auth': `export function betterAuth(options){globalThis.${key}.captured=options;return {fixture:true,get api(){return globalThis.${key}.auth.api;},get $context(){return globalThis.${key}.auth.$context;},handler(request){return globalThis.${key}.auth.handler(request);}};}`,
        'next-server': 'export function after(promise){return promise;}',
        database: `export function getDatabase(){return globalThis.${key}.database;}`,
        email: `export async function sendVerificationEmail(){globalThis.${key}.emailAttempts++;throw new Error('Email forbidden');}
          export async function sendPasswordResetEmail({user,url,token},request){globalThis.${key}.resetEmails.push({userId:user.id,email:user.email,url,token,locale:request?.headers.get('x-jambo-finance-locale')});}
          export async function sendEmailVerificationOTP({email,otp,type},request){await globalThis.${key}.otpDelivery?.({email,otp,type});globalThis.${key}.verificationEmails.push({email,otp,type,locale:request?.headers.get('x-jambo-finance-locale')==='sw'?'sw':'en'});}`,
        // In two negative cases only, corrupt the installed verifier's final
        // adapter arguments AFTER its actual OTP consume/compare. The saved
        // application guard must reject and roll the PostgreSQL consume back.
        'email-otp': `import {emailOTP as nativeEmailOTP} from 'better-auth/plugins/email-otp';
          export function emailOTP(options){
            const plugin=nativeEmailOTP(options), verify=plugin.endpoints.verifyEmailOTP;
            plugin.endpoints.verifyEmailOTP=Object.assign(async(input)=>{
              const override=globalThis.${key}.otpUpdateOverride;
              if(!override)return verify(input);
              const adapter=input.context.internalAdapter;
              return verify({...input,context:{...input.context,internalAdapter:{...adapter,
                updateUser(id,changes){return adapter.updateUser(override.userId??id,
                  Object.hasOwn(override,'email')?{...changes,email:override.email}:changes);}
              }}});
            },{path:verify.path,options:verify.options});
            return plugin;
          }`,
      }[module], loader: 'js' }));
      builder.onResolve({ filter: /^[^./]/ }, ({ path: module, namespace, importer }) => {
        if (namespace === 'probe' || module.startsWith('node:')) return undefined;
        return { path: createRequire(importer || path.join(app, 'package.json')).resolve(module), external: true };
      });
    } }],
  });
  const runtime = await import(pathToFileURL(runtimePath));
  runtime.getAuthentication();
  assert(state.captured?.database);
  const responseBarrierPlugin = {
    id: 'fixture-generation-response-barrier',
    hooks: {
      after: [{
        matcher: (context) => context.path === '/two-factor/enable' && context.headers?.get('x-probe-hold-generation-response') === '1',
        handler: createAuthMiddleware(async () => {
          const barrier = state.generationBarrier;
          assert(barrier);
          barrier.entered.resolve();
          await barrier.release.promise;
        }),
      }, {
        matcher: (context) => context.path === '/get-session' && context.headers?.get('x-probe-hold-acknowledgement') === '1',
        handler: createAuthMiddleware(async () => {
          const barrier = state.acknowledgementBarrier;
          assert(barrier);
          barrier.entered.resolve();
          await barrier.release.promise;
        }),
      }, {
        matcher: (context) => context.path === '/two-factor/enable' && context.headers?.get('x-probe-drop-committed-version') === '1',
        handler: createAuthMiddleware(async (context) => {
          delete context.context.readCommittedRecoveryCodesVersion;
        }),
      }],
    },
  };
  auth = betterAuth({ ...state.captured,
    plugins: [responseBarrierPlugin, ...state.captured.plugins],
    rateLimit: { ...state.captured.rateLimit, enabled: false }, logger: { disabled: true },
  });
  state.auth = auth;
  context = await auth.$context;

  if (authenticatorReplacement) {
    await checkAuthenticatorReplacement({ check, client, context, request, seed, enable, verifyEnrollment, acknowledge,
      headersFor, runtime, CookieJar, origin, password, createOTP, raceRequest,
      async expireReplacement(id) {
        const result = await client.query("UPDATE public.verification SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [id]);
        assert.equal(result.rowCount, 1);
      },
      async failRevocation(work) {
        let injected = false;
        try {
          return await raceRequest.run({ async query({ sql }, run) {
            if (/^delete from "session".*"user_id"/i.test(sql)) {
              injected = true;
              throw new Error('Synthetic replacement session revocation failure');
            }
            return run();
          } }, work);
        } finally {
          assert.equal(injected, true, 'The failure must reach the attempted session revocation.');
        }
      },
    });
  } else if (accountAccess) {
    await checkAccountAccess({ check, client, context, raceRequest, request, seed, enable, verifyEnrollment,
      runtime, headersFor, CookieJar, auth, origin, password, createOTP, symmetricDecrypt, nativeRuntimeIdentity });
    await checkPasskeyManagement({ check, client, context, raceRequest, request, seed, enable, verifyEnrollment,
      runtime, headersFor, CookieJar, origin, password, createOTP, symmetricDecrypt,
      makeRateLimitedAuth: () => betterAuth({ ...state.captured,
        rateLimit: { ...state.captured.rateLimit, enabled: true, window: 60, max: 2 }, logger: { disabled: true } }),
      async withAuthentication(instance, work) {
        const previous = state.auth;
        try { state.auth = instance; return await work(); } finally { state.auth = previous; }
      } });
  } else if (emailVerificationOTP) {
    await checkEmailVerificationOTP({ check, client, context, raceRequest, request, seed, CookieJar,
      auth, runtime, headersFor, origin, password, nativeRuntimeIdentity, verificationEmails: state.verificationEmails,
      createOTP, symmetricDecrypt, enable, verifyEnrollment,
      setOTPUpdateOverride: value => { state.otpUpdateOverride = value; },
      setOTPDelivery: value => { state.otpDelivery = value; },
      makeRateLimitedAuth: () => betterAuth({ ...state.captured, logger: { disabled: true } }) });
  } else if (passwordReset) {
    await checkPasswordReset({ check, client, context, raceRequest, request, seed, enable, snapshot,
      CookieJar, auth, runtime, headersFor, origin, password, createOTP, symmetricDecrypt, verifyEnrollment,
      resetEmails: state.resetEmails });
  } else if (passkeyPolicy) {
    await checkPasskeyPolicy({ check, client, context, raceRequest, request, seed, CookieJar, auth, runtime,
      headersFor, origin, enable, verifyEnrollment, nativeRuntimeIdentity, password, createOTP, symmetricDecrypt,
      setEvidenceClockSkew: value => { state.proofClockSkewMilliseconds = value; } });
  } else if (logoutConfirmation) {
    const acknowledgeExact = (person, version, extra = {}) => runtime.acknowledgeRecoveryCodes(headersFor(person?.jar ?? new CookieJar(), extra), version);
    const logoutChecks = { check, client, context, raceRequest, request, seed, enable, snapshot, CookieJar, password, acknowledgeExact, runtime, headersFor, createOTP, symmetricDecrypt, verifyEnrollment };
    await checkLogoutConfirmation(logoutChecks);
    await checkLogoutRotations(logoutChecks);
    await checkLogoutFailures(logoutChecks);
  } else if (currentSession) {
    const acknowledgeExact = (person, version, extra = {}) => runtime.acknowledgeRecoveryCodes(headersFor(person?.jar ?? new CookieJar(), extra), version);
    await checkCurrentSessions({ check, client, context, raceRequest, request, seed, enable, snapshot, CookieJar, password, acknowledgeExact, runtime, headersFor, database: state.database });
  } else if (authenticatorVersion) {
    await checkAuthenticatorVersions({ check, client, context, raceRequest, request, seed, enable, snapshot, CookieJar, createOTP, symmetricDecrypt, password, verifyEnrollment });
  } else if (pendingChallenge) {
    await checkPendingChallenges({ check, client, context, raceRequest, request, seed, enable, snapshot, CookieJar, createOTP, symmetricDecrypt, password, verifyEnrollment });
  } else if (authenticatorDisable) {
    await checkAuthenticatorDisable({ check, client, context, raceRequest, request, seed, enable, snapshot, CookieJar, createOTP, symmetricDecrypt, password, acknowledge, verifyEnrollment });
  } else if (authenticatorRace) {
    await checkAuthenticatorRaces({ check, client, context, raceRequest, request, seed, enable, snapshot, CookieJar, createOTP, symmetricDecrypt, password });
  } else {

  await check('initial TOTP setup generates encrypted codes and a fresh unacknowledged batch', async () => {
    const person = await seed();
    const initial = await snapshot(person.user.id);
    assert.equal(initial.user.recovery_codes_version, null);
    await enable(person);
  });
  await check('unauthenticated generation is rejected without any batch writes', async () => {
    const writes = state.metadataWrites + state.ciphertextWrites;
    const result = await request('/two-factor/enable', { password });
    assert.equal(result.status, 401);
    assert.equal(state.metadataWrites + state.ciphertextWrites, writes);
  });
  await check('invalid initial setup password leaves code rows and batch markers untouched', async () => {
    const person = await seed();
    const before = await snapshot(person.user.id);
    const result = await request('/two-factor/enable', { password: 'incorrect-fixture-password' }, person.jar);
    assert.equal(result.status, 400);
    assert.equal(result.data.code, 'INVALID_PASSWORD');
    assert.deepEqual(await snapshot(person.user.id), before);
  });
  await check('pending TOTP setup replacement rotates batch identity and clears acknowledgement', async () => {
    const person = await seed();
    await enable(person);
    await acknowledge(person.user.id);
    const before = await snapshot(person.user.id);
    await enable(person);
    const after = await snapshot(person.user.id);
    assert.notEqual(after.user.recovery_codes_version, before.user.recovery_codes_version);
    assert.notEqual(after.factors[0].backup_codes, before.factors[0].backup_codes);
    assert.equal(after.factors[0].id, before.factors[0].id);
  });
  await check('verified-user regeneration rotates batch and clears acknowledgement', async () => {
    const person = await seed();
    await enable(person);
    await verifyEnrollment(person);
    await acknowledge(person.user.id);
    const before = await snapshot(person.user.id);
    const result = await request('/two-factor/generate-backup-codes', { password }, person.jar);
    assert.equal(result.status, 200, 'Valid recovery-code regeneration must succeed');
    const after = await snapshot(person.user.id);
    assert.notEqual(after.user.recovery_codes_version, before.user.recovery_codes_version);
    assert.equal(after.user.recovery_codes_acknowledged_version, null);
    await assertBatchResponse(result.data, after, result.headers);
  });
  await check('invalid regeneration password preserves the acknowledged batch', async () => {
    const person = await seed();
    await enable(person);
    await verifyEnrollment(person);
    await acknowledge(person.user.id);
    const before = await snapshot(person.user.id);
    const result = await request('/two-factor/generate-backup-codes', { password: 'incorrect-fixture-password' }, person.jar);
    assert.equal(result.status, 400);
    assert.equal(result.data.code, 'INVALID_PASSWORD');
    assert.deepEqual(await snapshot(person.user.id), before);
  });
  await check('consuming one code preserves batch identity and acknowledgement; replay fails', async () => {
    const person = await seed();
    const codes = await enable(person);
    await verifyEnrollment(person);
    await acknowledge(person.user.id);
    const before = await snapshot(person.user.id);
    const pending = await request('/sign-in/email', { email: person.user.email, password });
    assert.equal(pending.data.twoFactorRedirect, true);
    const result = await request('/two-factor/verify-backup-code', { code: codes.data.backupCodes[0], disableSession: true }, pending.jar);
    assert.equal(result.status, 200, 'Native pending code-only verification must succeed');
    const after = await snapshot(person.user.id);
    assert.deepEqual(after.user, before.user);
    assert.equal((await decryptCodes(after.factors[0].backup_codes)).length, 9);
    // Code-only success consumes that challenge's attempt record. Obtain a
    // separate real challenge so this assertion tests code replay, not a spent
    // challenge cookie or the now-forbidden authenticated-session branch.
    const retry = await request('/sign-in/email', { email: person.user.email, password });
    assert.equal(retry.data.twoFactorRedirect, true);
    const replay = await request('/two-factor/verify-backup-code', { code: codes.data.backupCodes[0], disableSession: true }, retry.jar);
    assert.equal(replay.status, 401, 'Native pending code-only replay must be rejected');
    assert.equal(replay.data.code, 'INVALID_BACKUP_CODE', 'Native replay must report the consumed code');
    assert.deepEqual((await snapshot(person.user.id)).user, before.user);
  });
  await check('metadata write failure prevents initial ciphertext insertion', async () => {
    const person = await seed();
    const before = await snapshot(person.user.id);
    state.failMetadata = true;
    const result = await request('/two-factor/enable', { password }, person.jar);
    assert.equal(result.status, 500);
    assert.equal(Object.hasOwn(result.data, 'recoveryCodesVersion'), false);
    assert.equal(state.failMetadata, false, 'Failure injection must reach metadata SQL');
    assert.deepEqual(await snapshot(person.user.id), before);
  });
  await check('metadata write failure prevents replacement and preserves old acknowledgement', async () => {
    const person = await seed();
    await enable(person);
    await verifyEnrollment(person);
    await acknowledge(person.user.id);
    const before = await snapshot(person.user.id);
    state.failMetadata = true;
    const result = await request('/two-factor/generate-backup-codes', { password }, person.jar);
    assert.equal(result.status, 500);
    assert.equal(Object.hasOwn(result.data, 'recoveryCodesVersion'), false);
    assert.equal(state.failMetadata, false);
    assert.deepEqual(await snapshot(person.user.id), before);
  });
  await check('ciphertext insertion failure rolls the already-written batch marker back', async () => {
    const person = await seed();
    const before = await snapshot(person.user.id);
    state.failCiphertext = true;
    const result = await request('/two-factor/enable', { password }, person.jar);
    assert.equal(result.status, 500);
    assert.equal(Object.hasOwn(result.data, 'recoveryCodesVersion'), false);
    assert.equal(state.failCiphertext, false);
    assert.deepEqual(await snapshot(person.user.id), before);
  });
  await check('ciphertext write failure leaves batch marker and acknowledgement intact', async () => {
    const person = await seed();
    await enable(person);
    await verifyEnrollment(person);
    await acknowledge(person.user.id);
    const before = await snapshot(person.user.id);
    state.failCiphertext = true;
    const result = await request('/two-factor/generate-backup-codes', { password }, person.jar);
    assert.equal(result.status, 500);
    assert.equal(Object.hasOwn(result.data, 'recoveryCodesVersion'), false);
    assert.equal(state.failCiphertext, false);
    assert.deepEqual(await snapshot(person.user.id), before);
  });
  await check('regeneration before completed enrollment leaves pending batch unchanged', async () => {
    const person = await seed();
    await enable(person);
    const before = await snapshot(person.user.id);
    const result = await request('/two-factor/generate-backup-codes', { password }, person.jar);
    assert.equal(result.status, 400);
    assert.equal(result.data.code, 'TWO_FACTOR_NOT_ENABLED');
    assert.deepEqual(await snapshot(person.user.id), before);
  });
  await check('duplicate factor rows fail closed and roll batch marker change back', async () => {
    const person = await seed();
    await enable(person);
    await verifyEnrollment(person);
    await acknowledge(person.user.id);
    await client.query(`INSERT INTO ${fixtureSchema}.two_factor (id,secret,backup_codes,user_id,verified,failed_verification_count)
      SELECT id||'-duplicate-fixture',secret,backup_codes,user_id,verified,failed_verification_count
      FROM ${fixtureSchema}.two_factor WHERE user_id=$1`, [person.user.id]);
    const before = await snapshot(person.user.id);
    assert.equal(before.factors.length, 2);
    const result = await request('/two-factor/generate-backup-codes', { password }, person.jar);
    assert.equal(result.status, 409);
    assert.equal(result.data.code, 'RECOVERY_CODES_CHANGED');
    assert.deepEqual(await snapshot(person.user.id), before);
  });
  await check('simultaneous initial setup requests cannot leave duplicate factor rows or mismatched batch', async () => {
    const person = await seed();
    const results = await Promise.all([
      request('/two-factor/enable', { password }, person.jar),
      request('/two-factor/enable', { password }, person.jar),
    ]);
    const successes = results.filter((result) => result.status === 200);
    assert.equal(successes.length, 1, 'Only one stale-snapshot enrollment may commit');
    assert(results.some((result) => result.status >= 400));
    const after = await snapshot(person.user.id);
    assert.equal(after.factors.length, 1);
    assert(after.user.recovery_codes_version);
    assert.equal(after.user.recovery_codes_acknowledged_version, null);
    await assertBatchResponse(successes[0].data, after, successes[0].headers);
    return { responseStatuses: results.map((result) => result.status) };
  });
  await check('simultaneous replacements keep saved marker and ciphertext tied to the committed response', async () => {
    const person = await seed();
    await enable(person);
    await verifyEnrollment(person);
    await acknowledge(person.user.id);
    const before = await snapshot(person.user.id);
    const results = await Promise.all([
      request('/two-factor/generate-backup-codes', { password }, person.jar),
      request('/two-factor/generate-backup-codes', { password }, person.jar),
    ]);
    const successes = results.filter((result) => result.status === 200);
    assert.equal(successes.length, 1, 'Only one stale-snapshot generation may commit');
    assert(results.some((result) => result.status >= 400));
    const after = await snapshot(person.user.id);
    assert.notEqual(after.user.recovery_codes_version, before.user.recovery_codes_version);
    assert.equal(after.user.recovery_codes_acknowledged_version, null);
    await assertBatchResponse(successes[0].data, after, successes[0].headers);
    return { responseStatuses: results.map((result) => result.status) };
  });
  await check('simultaneous independent-user setups both complete with distinct batch identities', async () => {
    const first = await seed();
    const second = await seed();
    const results = await Promise.all([
      request('/two-factor/enable', { password }, first.jar),
      request('/two-factor/enable', { password }, second.jar),
    ]);
    assert.deepEqual(results.map((result) => result.status), [200, 200]);
    const firstSaved = await snapshot(first.user.id);
    const secondSaved = await snapshot(second.user.id);
    assert.notEqual(firstSaved.user.recovery_codes_version, secondSaved.user.recovery_codes_version);
    await assertBatchResponse(results[0].data, firstSaved, results[0].headers);
    await assertBatchResponse(results[1].data, secondSaved, results[1].headers);
  });

  await check('direct server generation pairs the batch version and codes from the same commit', async () => {
    const person = await seed();
    const result = await auth.api.enableTwoFactor({ headers: headersFor(person.jar), body: { password }, returnHeaders: true });
    await assertBatchResponse(result.response, await snapshot(person.user.id), result.headers);
  });
  await check('an invalid generation success invariant becomes HTTP 500 without codes or a batch version', async () => {
    const person = await seed();
    const response = await auth.handler(new Request(`${origin}/api/auth/two-factor/enable`, {
      method: 'POST', headers: headersFor(person.jar, { 'content-type': 'application/json', 'x-probe-drop-committed-version': '1' }),
      body: JSON.stringify({ password }),
    }));
    assert.equal(response.status, 500);
    const body = await response.text();
    const saved = await snapshot(person.user.id);
    assert.equal(saved.factors.length, 1, 'The response invariant test occurs after the generation commit');
    assert.equal(saved.user.recovery_codes_acknowledged_version, null);
    for (const sensitive of ['backupCodes', 'recoveryCodesVersion', saved.user.recovery_codes_version, ...await decryptCodes(saved.factors[0].backup_codes)]) {
      assert.equal(body.includes(sensitive), false, 'Unconfirmed response must not contain code material or the batch ID');
    }
  });
  await check('delayed older response retains its batch version after a newer enrollment commits', async () => {
    const person = await seed();
    const barrier = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    state.generationBarrier = barrier;
    const firstRequest = request('/two-factor/enable', { password }, person.jar, { 'x-probe-hold-generation-response': '1' });
    let firstSaved;
    try {
      await Promise.race([
        barrier.entered.promise,
        firstRequest.then(() => assert.fail('First response returned before reaching the response barrier')),
      ]);
      firstSaved = await snapshot(person.user.id);
      const newer = await enable(person);
      assert.notEqual(newer.data.recoveryCodesVersion, firstSaved.user.recovery_codes_version);
    } finally {
      barrier.release.resolve();
      state.generationBarrier = null;
    }
    const older = await firstRequest;
    assert.equal(older.status, 200);
    await assertBatchResponse(older.data, firstSaved, older.headers);
    assert.notEqual(older.data.recoveryCodesVersion, (await snapshot(person.user.id)).user.recovery_codes_version);
  });
  const acknowledgeExact = (person, version, extra = {}) => runtime.acknowledgeRecoveryCodes(headersFor(person?.jar ?? new CookieJar(), extra), version);
  await check('the signed-in account acknowledges its exact pending-enrollment batch', async () => {
    const person = await seed();
    const { data } = await enable(person);
    const before = await snapshot(person.user.id);
    assert.equal(before.factors[0].verified, false);
    await acknowledgeExact(person, data.recoveryCodesVersion);
    const after = await snapshot(person.user.id);
    assert.equal(after.user.recovery_codes_acknowledged_version, data.recoveryCodesVersion);
    assert.equal(after.user.recovery_codes_version, data.recoveryCodesVersion);
    assert.deepEqual(after.factors, before.factors);
  });
  await check('repeating acknowledgement is successful without rewriting the user row', async () => {
    const person = await seed();
    const { data } = await enable(person);
    await acknowledgeExact(person, data.recoveryCodesVersion);
    const before = await snapshot(person.user.id);
    await acknowledgeExact(person, data.recoveryCodesVersion);
    assert.deepEqual(await snapshot(person.user.id), before);
  });
  await check('replacing acknowledged codes clears the acknowledgement and rejects an old confirmation', async () => {
    const person = await seed();
    const { data: older } = await enable(person);
    await acknowledgeExact(person, older.recoveryCodesVersion);
    const { data: newer } = await enable(person);
    const before = await snapshot(person.user.id);
    assert.equal(before.user.recovery_codes_acknowledged_version, null);
    await expectAcknowledgementError(() => acknowledgeExact(person, older.recoveryCodesVersion), 409, 'RECOVERY_CODES_CHANGED');
    assert.deepEqual(await snapshot(person.user.id), before);
    await acknowledgeExact(person, newer.recoveryCodesVersion);
    assert.equal((await snapshot(person.user.id)).user.recovery_codes_acknowledged_version, newer.recoveryCodesVersion);
  });
  await check('a different signed-in account cannot acknowledge another account’s batch', async () => {
    const first = await seed();
    const second = await seed();
    const { data } = await enable(first);
    await enable(second);
    const firstBefore = await snapshot(first.user.id);
    const secondBefore = await snapshot(second.user.id);
    await expectAcknowledgementError(() => acknowledgeExact(second, data.recoveryCodesVersion), 409, 'RECOVERY_CODES_CHANGED');
    assert.deepEqual(await snapshot(first.user.id), firstBefore);
    assert.deepEqual(await snapshot(second.user.id), secondBefore);
  });
  await check('malformed batch IDs fail without changing the signed-in account', async () => {
    const person = await seed();
    await enable(person);
    const before = await snapshot(person.user.id);
    for (const malformed of [undefined, null, {}, 42, '', 'not-a-version']) {
      await expectAcknowledgementError(() => acknowledgeExact(person, malformed), 400, 'INVALID_RECOVERY_CODES_VERSION');
    }
    assert.deepEqual(await snapshot(person.user.id), before);
  });
  await check('anonymous and revoked sessions cannot acknowledge a known batch', async () => {
    const person = await seed();
    const { data } = await enable(person);
    const before = await snapshot(person.user.id);
    await expectAcknowledgementError(() => acknowledgeExact(null, data.recoveryCodesVersion), 401, 'UNAUTHORIZED');
    await client.query(`DELETE FROM ${fixtureSchema}.session WHERE user_id=$1`, [person.user.id]);
    await expectAcknowledgementError(() => acknowledgeExact(person, data.recoveryCodesVersion), 401, 'UNAUTHORIZED');
    assert.deepEqual(await snapshot(person.user.id), before);
  });
  await check('a batch with its factor removed cannot be acknowledged', async () => {
    const person = await seed();
    const { data } = await enable(person);
    await client.query(`DELETE FROM ${fixtureSchema}.two_factor WHERE user_id=$1`, [person.user.id]);
    const before = await snapshot(person.user.id);
    await expectAcknowledgementError(() => acknowledgeExact(person, data.recoveryCodesVersion), 409, 'RECOVERY_CODES_CHANGED');
    assert.deepEqual(await snapshot(person.user.id), before);
  });
  await check('an acknowledgement SQL failure leaves the batch untouched and returns a controlled error', async () => {
    const person = await seed();
    const { data } = await enable(person);
    const before = await snapshot(person.user.id);
    state.failAcknowledgement = true;
    await assert.rejects(() => acknowledgeExact(person, data.recoveryCodesVersion), (error) =>
      isAPIError(error) && error.statusCode === 500 && error.body.code === 'RECOVERY_CODES_ACKNOWLEDGEMENT_NOT_SAVED' && !JSON.stringify(error.body).includes('Synthetic acknowledgement SQL'),
    );
    assert.equal(state.failAcknowledgement, false, 'Failure injection must reach acknowledgement SQL');
    assert.deepEqual(await snapshot(person.user.id), before);
  });
  await check('a replacement committed after session lookup defeats the stale guarded acknowledgement', async () => {
    const person = await seed();
    const { data: older } = await enable(person);
    const barrier = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    state.acknowledgementBarrier = barrier;
    const pending = acknowledgeExact(person, older.recoveryCodesVersion, { 'x-probe-hold-acknowledgement': '1' }).then(
      () => null,
      (error) => error,
    );
    let newer;
    try {
      await Promise.race([
        barrier.entered.promise,
        pending.then(() => assert.fail('Acknowledgement returned before reaching its session lookup barrier')),
      ]);
      ({ data: newer } = await enable(person));
    } finally {
      barrier.release.resolve();
      state.acknowledgementBarrier = null;
    }
    const failure = await pending;
    assert(isAPIError(failure));
    assert.equal(failure.statusCode, 409);
    assert.equal(failure.body.code, 'RECOVERY_CODES_CHANGED');
    const after = await snapshot(person.user.id);
    assert.equal(after.user.recovery_codes_version, newer.recoveryCodesVersion);
    assert.equal(after.user.recovery_codes_acknowledged_version, null);
  });
  await check('the Better Auth HTTP router exposes no recovery-code acknowledgement endpoint', async () => {
    const person = await seed();
    const { data } = await enable(person);
    const before = await snapshot(person.user.id);
    const response = await auth.handler(new Request(`${origin}/api/auth/two-factor/acknowledge-recovery-codes`, {
      method: 'POST', headers: headersFor(person.jar, { 'content-type': 'application/json' }),
      body: JSON.stringify({ recoveryCodesVersion: data.recoveryCodesVersion }),
    }));
    assert.equal(response.status, 404);
    assert.deepEqual(await snapshot(person.user.id), before);
  });

  await checkRecoveryAuthorization({ check, client, context, request, seed, enable, verifyEnrollment, snapshot,
    acknowledge, assertBatchResponse, CookieJar, origin, createOTP, symmetricDecrypt, password, raceRequest,
    headersFor, readSessionPolicyStatus: runtime.readSessionPolicyStatus,
    createObserver: () => new Pool({ ...client.options, max: 2 }) });
  }
  assert.equal(state.emailAttempts, 0);
  assert.equal(state.networkAttempts, 0);
  assert.deepEqual(await hashes(), beforeHashes, 'Application source changed during probe');
  assert.deepEqual(await testHashes(), beforeTestHashes, 'Authentication test source changed during execution');
  await client.query(`DROP TABLE ${tableNames.map((name) => `${fixtureSchema}."${name}"`).join(',')} CASCADE`);
  for (const name of tableNames) assert.equal((await client.query('SELECT to_regclass($1) AS fixture', [`${fixtureSchema}."${name}"`])).rows[0].fixture, null);
  const remainingPublicTables = (await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map((row) => row.tablename);
  const receipt = {
    status: 'PASS', checkedAt: new Date().toISOString(), node: process.version, betterAuth: packageVersion,
    suite: mode.slice(2), target, count: cases.length, cases, hashes: beforeHashes, testHashes: beforeTestHashes,
    metadataWrites: state.metadataWrites, ciphertextWrites: state.ciphertextWrites,
    emailAttempts: state.emailAttempts, externalNetworkAttempts: state.networkAttempts, fixtureTablesRemoved: true,
    capturedResetEmailCount: state.resetEmails.length,
    capturedVerificationCodeEmailCount: state.verificationEmails.length,
    removedAuthTables: tableNames,
    remainingPublicTablesBeforeClusterShutdown: remainingPublicTables,
    fixture: { dataDirectory: cluster.data_directory, socketDirectory: raceSocket, tcpAddress: cluster.ip_address, roleIsSuperuser: privilege.is_superuser },
    appliedFixtureMigrations: migrationNames,
    nativeRuntimeIdentity,
    ...(emailVerificationOTP ? { sqlErrorCodes: [...new Set(state.sqlErrorCodes)].sort() } : {}),
    poolConnections: concurrentFixture ? 5 : 1,
    observedIndependentLockWaitCases: cases.filter((test) => test.postgresConfirmedIndependentLockWait === true).length,
    method: 'Installed Better Auth handlers, saved application adapters/hooks and real PostgreSQL on a guarded disposable Unix-socket cluster. Individual cases identify client-boundary injected failures or real PostgreSQL trigger errors; application transactions perform actual commit and rollback.',
    limitations: [
      'Synthetic accounts and fixture data only; no existing development, Neon or production database is accessed.',
      'Next request lifecycle is isolated, and HTTP dispatch runs in process.',
      emailVerificationOTP
        ? 'Rate limiting is disabled for deterministic races; the named OTP quota cases separately enable the saved database-backed limiter across native instances. This is not browser/device, load or deployment acceptance.'
        : 'Rate limiting is disabled for deterministic endpoint checks; this is not browser/device, enabled-rate-limit, load or deployment acceptance.',
      'The exact-batch runtime uses one application connection. Independent lock waits are reported only by race cases that observe pg_blocking_pids.',
      'No real email, public Auth route, external provider or network request is used.',
      'Fixture SQL is applied directly, not through the Drizzle migration journal; this does not replace migration-chain acceptance.',
      usesRestrictedRuntime ? 'Native handlers run as the restricted fixture runtime login; the owner only sets up/inspects fixtures and race triggers. No existing database grants are installed.' : 'Handlers run as the disposable cluster owner. This does not establish production runtime permissions.',
      'Only the named Auth tables are explicitly dropped here. The runner separately confirms PostgreSQL shutdown before removing the entire private cluster.',
    ],
  };
  if (authenticatorDisable) receipt.limitations.push('Only consistently pending unverified setup cancellation is allowed. Active removal is denied. Replacement/recovery step-up and explicit cancellation-target binding remain separate gates.');
  if (pendingChallenge) receipt.limitations.push('Challenges complete against denied active-removal requests. This suite does not authorize a complete replacement/recovery workflow or solve every established-session assurance policy.');
  if (authenticatorVersion) receipt.limitations.push('Some invalidation cases explicitly use fixture-only database transitions because ordinary active removal is forbidden. Migrations apply only to this disposable fixture.');
  if (currentSession) receipt.limitations.push('The current-session boundary protects enrollment acknowledgement. It grants no action step-up, current-factor, idle/recovery, business or signing authority.');
  if (logoutConfirmation) receipt.limitations.push('Group/rotation results cover only the tested enrollment and pending-cancellation interleavings. The five trigger-error cases use in-process HTTP; the race matrix covers HTTP and direct API. In-process late-response and lost-response controls are not browser/network acceptance; all-device logout and provider guarantees remain outside scope.');
  if (passwordReset) receipt.limitations.push('Reset emails are captured in memory before transport; native tokens/password hashes are tested without a real inbox. Session/factor assertions and reported lock waits cover the named cases only, not physical devices or all possible authorization paths.');
  if (emailVerificationOTP) receipt.limitations.push('Email codes are captured in memory after transaction commit; no SES delivery or physical-device autofill is established. Rate limits are tested separately from deterministic native races.');
  if (accountAccess) receipt.limitations.push('Account/session handlers run in process with native signed cookies; software WebAuthn fixtures establish server rules, not physical-device support or final C1 page/browser acceptance. Workspace membership is timing evidence only.');
  if (reportDirectory) await fs.writeFile(path.join(reportDirectory, `${fixtureName}.json`), JSON.stringify(receipt, null, 2) + '\n');
  console.log(JSON.stringify({ status: receipt.status, suite: receipt.suite, count: receipt.count, fixtureTablesRemoved: true }));
} catch (error) {
  console.error(JSON.stringify({ status: 'FAIL', activeCase, passedCases: cases.length,
    error: error.name === 'AssertionError' ? 'Assertion failed; private values suppressed.' : 'Probe failed; private details suppressed.',
    code: typeof error.code === 'string' ? error.code : error.name,
    assertionLocation: error.stack?.split('\n').find(line => line.includes('/tests/authentication/') && /:\d+:\d+/.test(line))?.trim(),
    assertionOperator: typeof error.operator === 'string' ? error.operator : undefined,
    actualNumber: typeof error.actual === 'number' ? error.actual : undefined,
    expectedNumber: typeof error.expected === 'number' ? error.expected : undefined,
    ...(emailVerificationOTP ? { sqlErrorCodes: [...new Set(state.sqlErrorCodes)].sort() } : {}),
  }));
  process.exitCode = 1;
} finally {
  await passkeyRuntimePool?.end().catch(() => {});
  await client.end().catch(() => {});
  await fs.rm(runtimePath, { force: true }).catch(() => {});
}
