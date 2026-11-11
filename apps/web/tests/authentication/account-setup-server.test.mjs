import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { createFixture } from '../database/fixture.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const typescript = require('typescript');
const { Pool } = require('pg');
const { drizzle } = require('drizzle-orm/node-postgres');
const { drizzleAdapter } = require('better-auth/adapters/drizzle');
const { betterAuth } = require('better-auth/minimal');
const { Headers, Request, fetch: nativeFetch } = globalThis;
const origin = 'https://onboarding-fixture.example.test';
const password = 'Synthetic-Onboarding-Only-Password-92!';
const role = 'onboarding_runtime_fixture';
const names = [
  'database/authentication', 'server/authentication/options',
  'server/authentication/session-policy', 'server/authentication/current-session',
  'server/authentication/account-setup', 'server/authentication/account-setup-handler',
  'server/authentication/recovery-code-acknowledgement',
];

// Only infrastructure is substituted. The saved resolver, snapshot, HTTP and
// acknowledgement modules execute against real PostgreSQL and native cookies.
async function loadRuntime(pool) {
  const database = drizzle({ client: pool });
  const compiled = new Map();
  const loaded = new Map();
  const hashes = {};
  let auth;
  for (const name of names) {
    const filename = path.join(app, 'src', `${name}.ts`);
    const source = await readFile(filename, 'utf8');
    hashes[`apps/web/src/${name}.ts`] = createHash('sha256').update(source).digest('hex');
    compiled.set(filename, typescript.transpileModule(source, {
      compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022,
        esModuleInterop: true }, fileName: filename,
    }).outputText);
  }
  function load(filename) {
    if (filename === path.join(app, 'src/server/database.ts')) return { getDatabase: () => database };
    if (filename === path.join(app, 'src/server/authentication/server.ts')) return { getAuthentication: () => auth };
    if (loaded.has(filename)) return loaded.get(filename).exports;
    assert.ok(compiled.has(filename), `Unexpected onboarding fixture import: ${filename}`);
    const entry = { exports: {} };
    loaded.set(filename, entry);
    const requireSource = (specifier) => {
      if (specifier === 'server-only') return {};
      return specifier.startsWith('.') ? load(path.resolve(path.dirname(filename), `${specifier}.ts`)) : require(specifier);
    };
    new Function('require', 'module', 'exports', compiled.get(filename))(requireSource, entry, entry.exports);
    return entry.exports;
  }
  const named = (name) => load(path.join(app, 'src', `${name}.ts`));
  const schema = named('database/authentication');
  const { authenticationOptions } = named('server/authentication/options');
  auth = betterAuth({
    ...authenticationOptions,
    baseURL: origin, secret: 'synthetic-onboarding-fixture-secret-with-no-production-use-1234567890',
    database: drizzleAdapter(database, { provider: 'pg', schema, transaction: true }),
    rateLimit: { enabled: false }, logger: { disabled: true },
    emailVerification: { ...authenticationOptions.emailVerification,
      sendVerificationEmail: async () => { throw new Error('Fixture mail is forbidden'); } },
  });
  const context = await auth.$context;
  let passwordHash;
  async function person() {
    passwordHash ??= await context.password.hash(password);
    const id = randomUUID(), email = `onboarding-${id}@example.invalid`;
    await database.insert(schema.user).values({ id, name: 'Synthetic Onboarding Person', email, emailVerified: true });
    await context.internalAdapter.createAccount({ userId: id, accountId: id, providerId: 'credential', password: passwordHash });
    const response = await auth.api.signInEmail({ headers: new Headers({ origin }), body: { email, password }, asResponse: true });
    assert.equal(response.status, 200);
    const result = await response.json();
    const [session] = (await pool.query('SELECT id,token FROM session WHERE token=$1', [result.token])).rows;
    const cookie = response.headers.getSetCookie().map((entry) => entry.split(';', 1)[0]).join('; ');
    return { id, email, session, headers: new Headers({ origin, host: new URL(origin).host, cookie }) };
  }
  return { ...named('server/authentication/account-setup'),
    ...named('server/authentication/account-setup-handler'), auth, person, hashes };
}

test('onboarding status and acknowledgement use a restricted live session without exposing secrets', { timeout: 120_000 }, async (t) => {
  const fixture = await createFixture();
  const owner = fixture.pool;
  let pool;
  let runtime;
  const cases = [];
  const observedLockWaits = [];
  const requests = new AsyncLocalStorage();
  let complete = false;
  t.after(async () => {
    globalThis.fetch = nativeFetch;
    try { if (pool) await pool.end(); }
    finally {
      await fixture.close();
      await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
      await mkdir(path.join(app, 'test-results/authentication'), { recursive: true });
      await writeFile(path.join(app, 'test-results/authentication/onboarding-server-postgresql.json'), JSON.stringify({
        checkedAt: new Date().toISOString(), status: complete ? 'PASS' : 'FAIL', count: cases.length, cases,
        sourceSha256: runtime?.hashes, fixtureDirectory: fixture.directory, fixtureStoppedAndRemoved: true,
        observedIndependentLockWaits: observedLockWaits,
        method: 'Current saved status/HTTP/acknowledgement and session resolver, native signed cookies, restricted login and real disposable PostgreSQL; factor/passkey rows are synthetic status fixtures, not WebAuthn/TOTP ceremonies.',
        limits: ['No existing database, environment files, public routes, SES or Neon.',
          'Rate limiting disabled; no browser/device, resource/idle/signing policy or migration-journal acceptance.'],
      }, null, 2) + '\n');
    }
  });
  t.diagnostic(`Disposable onboarding fixture: ${fixture.directory}; private Unix socket, no application settings`);
  await owner.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
  await owner.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
  await owner.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  for (const table of ['user', 'session', 'account', 'two_factor', 'passkey', 'rate_limit', 'verification']) {
    await owner.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON public."${table}" TO ${role}`);
  }
  pool = new Pool({ ...owner.options, user: role, max: 3, statement_timeout: 10_000 });
  function instrument(client) {
    const realQuery = client.query;
    client.query = function (query, ...args) {
      const observation = requests.getStore();
      if (!observation) return realQuery.call(client, query, ...args);
      const details = { sql: typeof query === 'string' ? query : query?.text ?? '', processId: client.processID };
      observation.pids.add(details.processId); observation.queries.push(details);
      const callback = args.at(-1);
      const run = () => requests.exit(() => typeof callback !== 'function'
        ? realQuery.call(client, query, ...args)
        : new Promise((resolve, reject) => realQuery.call(client, query, ...args.slice(0, -1),
          (error, result) => error ? reject(error) : resolve(result))));
      const result = requests.exit(() => Promise.resolve().then(() => observation.query ? observation.query(details, run) : run()));
      if (typeof callback === 'function') { result.then((value) => callback(null, value), callback); return; }
      return result;
    };
  }
  pool.on('connect', instrument);
  globalThis.fetch = () => { throw new Error('External HTTP is forbidden in onboarding fixture'); };
  runtime = await loadRuntime(pool);
  async function check(name, work) {
    await t.test(name, async () => { await work(); cases.push({ name, passed: true }); });
  }
  function observe(work, query) {
    const observation = { pids: new Set(), queries: [], query };
    const done = requests.run(observation, () => Promise.resolve().then(work))
      .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
    return { done, ...observation };
  }
  async function waitForBlock(operation, blockerPid) {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      for (const pid of operation.pids) {
        if (pid !== blockerPid && (await owner.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [blockerPid, pid])).rows[0].blocked) {
          observedLockWaits.push({ blockerPid, blockedPid: pid });
          return;
        }
      }
      await delay(10);
    }
    assert.fail('PostgreSQL did not confirm the intended independent lock wait');
  }
  async function factor(person, verified = false, acknowledged = false) {
    const version = randomUUID();
    await owner.query(`UPDATE "user" SET authenticator_version=$2,recovery_codes_version=$3,
      recovery_codes_acknowledged_version=$4,two_factor_enabled=$5 WHERE id=$1`,
    [person.id, randomUUID(), version, acknowledged ? version : null, verified]);
    await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'SYNTHETIC_TOTP_SECRET_NOT_FOR_OUTPUT','SYNTHETIC_CODES_NOT_FOR_OUTPUT',$3)`, [randomUUID(), person.id, verified]);
    return version;
  }
  function request(pathname, { person, method = 'GET', body, headers = {} } = {}) {
    const nextHeaders = new Headers(person?.headers ?? { origin, host: new URL(origin).host });
    for (const [name, value] of Object.entries(headers)) {
      if (value === null) nextHeaders.delete(name);
      else nextHeaders.set(name, value);
    }
    if (body !== undefined && !nextHeaders.has('content-type')) nextHeaders.set('content-type', 'application/json');
    return new Request(origin + '/api/onboarding/' + pathname, { method, headers: nextHeaders,
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
  }
  const handle = (value) => runtime.handleAccountSetupRequest(value, { origin });
  async function expectError(value, status, code) {
    const response = await handle(value);
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { code });
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
  await check('native session and status execute as the restricted login', async () => {
    const flags = (await pool.query(`SELECT current_user AS name,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,
      has_schema_privilege(current_user,'public','CREATE') AS can_create FROM pg_roles WHERE rolname=current_user`)).rows[0];
    assert.deepEqual(flags, { name: role, rolsuper: false, rolcreatedb: false, rolcreaterole: false,
      rolreplication: false, rolbypassrls: false, can_create: false });
  });
  await check('missing and invalid signed cookies return only signed-out', async () => {
    for (const headers of [new Headers(), new Headers({ cookie: 'better-auth.session_token=forged' })]) {
      assert.deepEqual(await runtime.readAccountSetupStatus(headers), { state: 'signed-out' });
    }
  });
  await check('absent setup returns only the bounded DTO, never cookie, token or credential fields', async () => {
    const person = await runtime.person();
    const operation = observe(() => runtime.readAccountSetupStatus(person.headers));
    const result = await operation.done;
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, { state: 'authenticated', account: { id: person.id, email: person.email, emailVerified: true },
      session: { id: person.session.id, factorMethod: null }, authenticator: 'absent',
      recoveryCodesVersion: null, recoveryCodesAcknowledgedVersion: null, hasPasskey: false, setupComplete: false });
    assert.equal(JSON.stringify(result.value).includes(person.session.token), false);
    const userLock = operation.queries.findIndex(({ sql }) => /from "user".*for share/i.test(sql));
    const sessionLock = operation.queries.findIndex(({ sql }) => /for share of "session"/i.test(sql));
    assert.ok(userLock >= 0 && sessionLock > userLock);
    const begin = operation.queries.findIndex(({ sql }) => /^begin/i.test(sql));
    const commit = operation.queries.findIndex(({ sql }) => /^commit/i.test(sql));
    const snapshot = operation.queries.findIndex(({ sql }) => /SELECT count\(\*\)::int FROM "two_factor"/i.test(sql));
    const finalClock = operation.queries.findIndex(({ sql }) => /with session_clock as materialized/i.test(sql));
    assert.ok(begin >= 0 && commit > sessionLock);
    assert.equal(operation.queries.filter(({ sql }) => /for share of "session"/i.test(sql)).length, 1);
    assert.ok(sessionLock < snapshot && snapshot < finalClock && finalClock < commit);
    assert.ok(operation.queries.slice(begin, commit + 1).every(({ processId }) => processId === operation.queries[begin].processId));
    assert.ok(!operation.queries.slice(begin, commit + 1).some(({ sql }) => /^delete/i.test(sql)));
  });
  await check('unverified email remains incomplete', async () => {
    const person = await runtime.person();
    await owner.query('UPDATE "user" SET email_verified=false WHERE id=$1', [person.id]);
    const result = await runtime.readAccountSetupStatus(person.headers);
    assert.equal(result.account.emailVerified, false); assert.equal(result.setupComplete, false);
  });
  await check('pending enrollment and exact acknowledgement are resumable without claiming completed setup', async () => {
    const person = await runtime.person(), version = await factor(person);
    let result = await runtime.readAccountSetupStatus(person.headers);
    assert.equal(result.authenticator, 'pending'); assert.equal(result.recoveryCodesVersion, version);
    assert.equal(result.setupComplete, false);
    const response = await handle(request('acknowledge-recovery-codes', { person, method: 'POST', body: { recoveryCodesVersion: version } }));
    assert.equal(response.status, 200); assert.deepEqual(await response.json(), { ok: true });
    result = await runtime.readAccountSetupStatus(person.headers);
    assert.equal(result.recoveryCodesAcknowledgedVersion, version); assert.equal(result.setupComplete, false);
  });
  await check('verified factor needs current acknowledgement; completion remains account facts rather than session assurance', async () => {
    const person = await runtime.person(), version = await factor(person, true);
    assert.equal((await runtime.readAccountSetupStatus(person.headers)).setupComplete, false);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await handle(request('acknowledge-recovery-codes', { person, method: 'POST', body: { recoveryCodesVersion: version } }));
      assert.equal(response.status, 200);
    }
    const result = await runtime.readAccountSetupStatus(person.headers);
    assert.equal(result.setupComplete, true); assert.equal(result.session.factorMethod, null);
    assert.equal(JSON.stringify(result).includes('SYNTHETIC_'), false);
  });
  await check('passkey presence and recorded recovery method remain separate safe facts', async () => {
    const person = await runtime.person(); await factor(person, true, true);
    await owner.query(`UPDATE session SET factor_method='recovery-code',factor_verified_at=clock_timestamp(),
      factor_authenticator_version="user".authenticator_version,factor_recovery_codes_version="user".recovery_codes_version
      FROM "user" WHERE session.id=$1 AND "user".id=session.user_id`, [person.session.id]);
    await owner.query(`INSERT INTO passkey(id,user_id,public_key,credential_id,counter,device_type,backed_up)
      VALUES($1,$2,'SYNTHETIC_PUBLIC_KEY', $3,0,'singleDevice',false)`, [randomUUID(), person.id, randomUUID()]);
    const result = await runtime.readAccountSetupStatus(person.headers);
    assert.equal(result.hasPasskey, true); assert.equal(result.session.factorMethod, 'recovery-code');
    assert.equal(result.setupComplete, true); // Does not authorize protected resources.
    assert.equal(JSON.stringify(result).includes('PUBLIC_KEY'), false);
  });
  await check('contradictory factor state returns a fixed unavailable response', async () => {
    const person = await runtime.person(); await factor(person);
    await owner.query('UPDATE "user" SET two_factor_enabled=true WHERE id=$1', [person.id]);
    await expectError(request('status', { person }), 503, 'UNAVAILABLE');
    await owner.query('UPDATE "user" SET two_factor_enabled=false WHERE id=$1', [person.id]);
    await owner.query('UPDATE two_factor SET verified=null WHERE user_id=$1', [person.id]);
    await expectError(request('status', { person }), 503, 'UNAVAILABLE');
  });
  await check('stale batches and malformed acknowledgements cannot write the current marker', async () => {
    const person = await runtime.person(); await factor(person, true);
    await expectError(request('acknowledge-recovery-codes', { person, method: 'POST', body: { recoveryCodesVersion: randomUUID() } }), 409, 'RECOVERY_CODES_CHANGED');
    for (const body of [{ recoveryCodesVersion: 'invalid' }, { recoveryCodesVersion: randomUUID(), userId: person.id }, [], 'not-json']) {
      await expectError(request('acknowledge-recovery-codes', { person, method: 'POST', body }), 400, 'INVALID_REQUEST');
    }
    assert.equal((await owner.query('SELECT recovery_codes_acknowledged_version AS ack FROM "user" WHERE id=$1', [person.id])).rows[0].ack, null);
  });
  await check('exact origin, host and fetch-site checks reject cross-site requests before service work', async () => {
    for (const headers of [{ origin: 'https://outside.example.test' }, { host: 'wrong.example.test' },
      { 'sec-fetch-site': 'cross-site' }, { origin: null }]) {
      await expectError(request('status', { headers }), 403, 'FORBIDDEN');
    }
    const response = await handle(request('status', { headers: { origin: null, 'sec-fetch-site': 'same-origin' } }));
    assert.equal(response.status, 200); assert.deepEqual(await response.json(), { state: 'signed-out' });
    await expectError(request('acknowledge-recovery-codes', { method: 'POST', body: {}, headers: { origin: null, 'sec-fetch-site': 'same-origin' } }), 403, 'FORBIDDEN');
  });
  await check('HTTP methods, paths, content type, encoding and bounded bodies fail safely', async () => {
    await expectError(request('status', { method: 'POST', body: {} }), 405, 'INVALID_REQUEST');
    await expectError(request('unknown'), 404, 'INVALID_REQUEST');
    await expectError(request('status?token=not-accepted'), 400, 'INVALID_REQUEST');
    await expectError(request('acknowledge-recovery-codes'), 405, 'INVALID_REQUEST');
    for (const headers of [{ 'content-type': 'text/plain' }, { 'content-encoding': 'gzip' }]) {
      await expectError(request('acknowledge-recovery-codes', { method: 'POST', body: {}, headers }), 415, 'INVALID_REQUEST');
    }
    await expectError(request('acknowledge-recovery-codes', { method: 'POST', body: {}, headers: { 'content-length': '1025' } }), 413, 'INVALID_REQUEST');
    await expectError(request('acknowledge-recovery-codes', { method: 'POST', body: 'x'.repeat(1025) }), 400, 'INVALID_REQUEST');
    await expectError(request('acknowledge-recovery-codes', { method: 'POST', body: { recoveryCodesVersion: randomUUID() } }), 401, 'UNAUTHORIZED');
  });
  await check('database read failures never masquerade as signed-out or expose native SQL', async () => {
    const person = await runtime.person();
    await owner.query(`REVOKE SELECT ON public.two_factor FROM ${role}`);
    try { await expectError(request('status', { person }), 503, 'UNAVAILABLE'); }
    finally { await owner.query(`GRANT SELECT ON public.two_factor TO ${role}`); }
  });
  await check('native logout and expiry return signed-out instead of stale snapshots', async () => {
    const person = await runtime.person();
    const revoked = await runtime.auth.api.signOut({ headers: person.headers, body: {}, asResponse: true });
    assert.equal(revoked.status, 200);
    assert.deepEqual(await runtime.readAccountSetupStatus(person.headers), { state: 'signed-out' });
    const expired = await runtime.person();
    await owner.query("UPDATE session SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [expired.session.id]);
    assert.deepEqual(await runtime.readAccountSetupStatus(expired.headers), { state: 'signed-out' });
  });
  await check('a waited account update returns one coherent new batch/factor snapshot', async () => {
    const person = await runtime.person(); await factor(person);
    const gate = await owner.connect(); let operation;
    const version = randomUUID();
    try {
      await gate.query('BEGIN'); await gate.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [person.id]);
      operation = observe(() => runtime.readAccountSetupStatus(person.headers));
      await waitForBlock(operation, gate.processID);
      await gate.query(`UPDATE "user" SET two_factor_enabled=true,recovery_codes_version=$2,recovery_codes_acknowledged_version=$2 WHERE id=$1`, [person.id, version]);
      await gate.query('UPDATE two_factor SET verified=true WHERE user_id=$1', [person.id]);
      await gate.query('COMMIT');
      const result = await operation.done; assert.equal(result.ok, true);
      assert.equal(result.value.authenticator, 'verified'); assert.equal(result.value.recoveryCodesVersion, version);
      assert.equal(result.value.recoveryCodesAcknowledgedVersion, version); assert.equal(result.value.setupComplete, true);
    } finally { await gate.query('ROLLBACK'); gate.release(); await operation?.done; }
  });
  await check('native revocation after resolution defeats a status waiting on the user lock', async () => {
    const person = await runtime.person(), gate = await owner.connect(); let operation;
    try {
      await gate.query('BEGIN'); await gate.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [person.id]);
      operation = observe(() => runtime.readAccountSetupStatus(person.headers));
      await waitForBlock(operation, gate.processID);
      assert.equal((await runtime.auth.api.signOut({ headers: person.headers, body: {}, asResponse: true })).status, 200);
      await gate.query('COMMIT');
      assert.deepEqual(await operation.done, { ok: true, value: { state: 'signed-out' } });
    } finally { await gate.query('ROLLBACK'); gate.release(); await operation?.done; }
  });
  await check('post-lock database wall time rejects a session that expires during an actual user-lock wait', async () => {
    const person = await runtime.person(), gate = await owner.connect(); let operation;
    await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [person.session.id]);
    try {
      await gate.query('BEGIN'); await gate.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [person.id]);
      operation = observe(() => runtime.readAccountSetupStatus(person.headers));
      await waitForBlock(operation, gate.processID); await delay(1100);
      await gate.query('COMMIT');
      assert.deepEqual(await operation.done, { ok: true, value: { state: 'signed-out' } });
    } finally { await gate.query('ROLLBACK'); gate.release(); await operation?.done; }
  });
  await check('expiry after the DTO snapshot is caught by the final session recheck', async () => {
    const person = await runtime.person();
    await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [person.session.id]);
    let snapshotDelayed = false;
    const operation = observe(() => runtime.readAccountSetupStatus(person.headers), async ({ sql }, run) => {
      const result = await run();
      if (/SELECT count\(\*\)::int FROM "two_factor"/i.test(sql)) {
        snapshotDelayed = true;
        await delay(1100); // Real wall time passes after reading, while locks remain held.
      }
      return result;
    });
    assert.deepEqual(await operation.done, { ok: true, value: { state: 'signed-out' } });
    assert.equal(snapshotDelayed, true);
  });
  await check('acknowledgement queued behind batch replacement cannot acknowledge the replaced version', async () => {
    const person = await runtime.person(), version = await factor(person, true), gate = await owner.connect(); let operation;
    try {
      await gate.query('BEGIN'); await gate.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [person.id]);
      operation = observe(() => handle(request('acknowledge-recovery-codes', { person, method: 'POST', body: { recoveryCodesVersion: version } })));
      await waitForBlock(operation, gate.processID);
      await gate.query('UPDATE "user" SET recovery_codes_version=$2,recovery_codes_acknowledged_version=null WHERE id=$1', [person.id, randomUUID()]);
      await gate.query('COMMIT');
      const outcome = await operation.done; assert.equal(outcome.ok, true);
      assert.equal(outcome.value.status, 409); assert.deepEqual(await outcome.value.json(), { code: 'RECOVERY_CODES_CHANGED' });
      assert.equal((await owner.query('SELECT recovery_codes_acknowledged_version AS ack FROM "user" WHERE id=$1', [person.id])).rows[0].ack, null);
    } finally { await gate.query('ROLLBACK'); gate.release(); await operation?.done; }
  });
  complete = cases.length === 18;
  assert.equal(complete, true);
});
