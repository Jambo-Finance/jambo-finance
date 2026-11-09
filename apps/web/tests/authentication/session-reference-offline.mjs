import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import console from 'node:console';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Offline contract checks only. Drizzle builds the real SQL, but a recording
// client simulates returned rows and transaction/savepoint rollback. No database,
// private settings, migrations, network listeners or cloud services are used.
const { Headers, structuredClone } = globalThis;
const directory = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(directory, '../..');
const require = createRequire(path.join(app, 'package.json'));
const kitRequire = createRequire(await fs.realpath(path.join(app, 'node_modules/drizzle-kit/bin.cjs')));
const { build } = kitRequire('esbuild');
const { drizzle } = require('drizzle-orm/node-postgres');
const apiUrl = pathToFileURL(require.resolve('better-auth/api')).href;
const { isAPIError } = await import(apiUrl);
let networkAttempts = 0;
const rejectNetwork = () => {
  networkAttempts++;
  throw new Error('Network is forbidden in offline session-reference checks');
};
globalThis.fetch = rejectNetwork;
for (const name of ['node:net', 'node:tls', 'node:http', 'node:https', 'node:dgram']) {
  const builtin = require(name);
  for (const method of ['connect', 'createConnection', 'createServer', 'request', 'get', 'createSocket']) {
    if (typeof builtin[method] === 'function') builtin[method] = rejectNetwork;
  }
}
require('node:net').Socket.prototype.connect = rejectNetwork;
const source = path.join(app, 'src/server/authentication/session-references.ts');
const sourceHash = createHash('sha256').update(await fs.readFile(source)).digest('hex');
async function loadModule(realMiddleware = false) {
  const result = await build({
  stdin: {
    contents: "export { createSessionReferences } from './session-references'; export { createAuthenticationTransactionScope } from './transaction-scope'; export { sessionLifetimeSeconds, sessionReferenceRetryWindowSeconds } from './session-policy';",
    sourcefile: 'session-reference-offline-entry.ts', loader: 'ts',
    resolveDir: path.dirname(source),
  },
  write: false, bundle: true, format: 'esm', platform: 'node', target: 'node24', logLevel: 'silent',
  plugins: [{ name: 'offline-auth-middleware', setup(builder) {
    builder.onResolve({ filter: /^server-only$/ }, () => ({ path: 'server-only', namespace: 'offline' }));
    builder.onResolve({ filter: /^better-auth\/api$/ }, () => ({ path: 'auth-api', namespace: 'offline' }));
    builder.onLoad({ filter: /.*/, namespace: 'offline' }, ({ path: name }) => ({
      contents: name === 'server-only' ? '' : realMiddleware
        ? `export { APIError, isAPIError, createAuthMiddleware } from ${JSON.stringify(apiUrl)};`
        : `export { APIError, isAPIError } from ${JSON.stringify(apiUrl)}; export const createAuthMiddleware = handler => handler;`, loader: 'js',
    }));
    builder.onResolve({ filter: /^[^./]/ }, ({ path: name, importer, namespace }) => {
      if (name.startsWith('node:') || name.startsWith('file:') || namespace === 'offline') return undefined;
      return { path: pathToFileURL(createRequire(importer || path.join(app, 'package.json')).resolve(name)).href, external: true };
    });
    builder.onResolve({ filter: /^file:/ }, ({ path: name }) => ({ path: name, external: true }));
  } }],
});
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}`);
}
const { createSessionReferences, createAuthenticationTransactionScope, sessionLifetimeSeconds, sessionReferenceRetryWindowSeconds } = await loadModule();
const lifetime = sessionLifetimeSeconds * 1_000;
const retainedAfterExpiry = (sessionLifetimeSeconds + sessionReferenceRetryWindowSeconds) * 1_000;
const fingerprint = (token) => createHash('sha256').update(token).digest('hex');
const groupPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fixedTime = new Date('2026-11-07T18:00:00.000Z');
const priorGroup = '9fd2f987-5e76-4dc8-8e6b-b73e819cbb24';
const cases = [];

function fixture(referenceFactory = createSessionReferences) {
  const state = {
    tables: { users: [{ id: 'account-fixture' }], sessions: [], references: [], policies: [] },
    current: null, savepoints: [], queries: [], nativeWrites: [],
    clock: new Date(fixedTime), failReference: false, failPolicy: false, failNative: false,
    malformedNative: null, afterUserLock: null,
  };
  const tables = () => state.current ?? state.tables;
  const client = {
    async query(query, values = []) {
      const sql = typeof query === 'string' ? query : query.text;
      state.queries.push({ sql, values: structuredClone(values) });
      const response = (rows = []) => ({ rows, rowCount: rows.length });
      if (/^begin\b/i.test(sql)) {
        assert.equal(state.current, null, 'Nested work must use a savepoint rather than BEGIN');
        state.current = structuredClone(state.tables);
        return response();
      }
      if (/^savepoint /i.test(sql)) {
        state.savepoints.push({ name: sql.slice('savepoint '.length), tables: structuredClone(tables()) });
        return response();
      }
      if (/^release savepoint /i.test(sql)) {
        const name = sql.slice('release savepoint '.length);
        const index = state.savepoints.findIndex((point) => point.name === name);
        assert(index >= 0);
        state.savepoints.splice(index);
        return response();
      }
      if (/^rollback to savepoint /i.test(sql)) {
        const name = sql.slice('rollback to savepoint '.length);
        const index = state.savepoints.findIndex((point) => point.name === name);
        assert(index >= 0);
        state.current = structuredClone(state.savepoints[index].tables);
        state.savepoints.splice(index + 1);
        return response();
      }
      if (/^commit\b/i.test(sql)) {
        assert(state.current);
        state.tables = state.current;
        state.current = null;
        state.savepoints = [];
        return response();
      }
      if (/^rollback\b/i.test(sql)) {
        state.current = null;
        state.savepoints = [];
        return response();
      }
      if (/^select clock_timestamp\(\)/i.test(sql)) {
        // The actual node-postgres Drizzle driver leaves raw TIMESTAMPTZ
        // text undecoded; the module must supply a decoder for this SQL field.
        return response(tables().users.some((row) => values.includes(row.id)) ? [[state.clock.toISOString()]] : []);
      }
      if (/^select .* from "user"/i.test(sql)) {
        assert.match(sql, /for no key update/i);
        const rows = tables().users.filter((row) => values.includes(row.id)).map((row) => [row.id]);
        await state.afterUserLock?.();
        return response(rows);
      }
      if (/^select .* from "session"/i.test(sql)) {
        assert.match(sql, /inner join "session_reference"/i);
        assert.match(sql, /"session_reference"\."native_session_id" = "session"\."id"/);
        assert.match(sql, /"session_reference"\."user_id" = "session"\."user_id"/);
        assert.match(sql, /"session_reference"\."token_fingerprint" = \$/);
        assert.match(sql, /"session"\."id" = \$/);
        assert.match(sql, /"session"\."user_id" = \$/);
        assert.match(sql, /"session"\."token" = \$/);
        assert.match(sql, /for update of "session"/i);
        const parent = tables().sessions.find((row) => [row.id, row.userId, row.token].every((value) => values.includes(value)));
        const reference = parent && tables().references.find((row) => row.nativeSessionId === parent.id && row.userId === parent.userId && row.tokenFingerprint === fingerprint(parent.token) && values.includes(row.tokenFingerprint));
        return response(reference ? [[parent.expiresAt.toISOString(), reference.signInId, reference.retainUntil.toISOString()]] : []);
      }
      if (/^insert into "session_reference"/i.test(sql)) {
        if (state.failReference) throw new Error('Synthetic reference failure with token parameter: MUST-NOT-LEAK');
        const row = {
          tokenFingerprint: values[0], nativeSessionId: values[1], userId: values[2],
          signInId: values[3], retainUntil: new Date(values[4]),
        };
        assert.equal(tables().references.some((existing) => existing.tokenFingerprint === row.tokenFingerprint || existing.nativeSessionId === row.nativeSessionId), false, 'Reference uniqueness must hold');
        tables().references.push(row);
        return response();
      }
      if (/^select .* from "sign_in_policy"/i.test(sql)) {
        assert.match(sql, /for update/i);
        const row = tables().policies.find(row => values.includes(row.signInId) && values.includes(row.userId));
        return response(row ? [[row.absoluteExpiresAt.toISOString()]] : []);
      }
      if (/^insert into "sign_in_policy"/i.test(sql)) {
        if (state.failPolicy) throw new Error('Synthetic sign-in policy failure MUST-NOT-LEAK');
        tables().policies.push({ signInId: values[0], userId: values[1], signedInAt: new Date(values[2]),
          absoluteExpiresAt: new Date(values[3]), lastActivityAt: new Date(values[4]), lockedAt: values[5], revision: values[6] });
        return response();
      }
      throw new Error(`Unexpected offline query: ${sql}`);
    },
  };
  const database = drizzle({ client });
  const { databaseWithTransactionScope, runAuthenticationTransaction: runTransaction } = createAuthenticationTransactionScope(database);
  const references = referenceFactory(runTransaction);
  let sequence = 0;
  const nativeAdapter = {
    id: 'offline-native-adapter', options: {},
    async create(request) {
      if (request.model !== 'session') return { id: 'non-session-fixture', ...request.data };
      assert(state.current, 'Native session creation must join the same simulated transaction');
      if (state.failNative) throw new Error('Synthetic native-write failure MUST-NOT-LEAK');
      const created = { id: `session-created-${++sequence}`, ...structuredClone(request.data) };
      tables().sessions.push(created);
      state.nativeWrites.push(structuredClone(created));
      return state.malformedNative ? state.malformedNative(created) : structuredClone(created);
    },
    transaction: (work) => databaseWithTransactionScope.transaction(() => work(nativeAdapter)),
    findMany: async () => [], findOne: async () => null,
  };
  const wrappedFactory = references.wrapAdapter(() => nativeAdapter);
  const adapter = wrappedFactory({});
  const before = references.sessionReferenceTracking().hooks.before[0];
  async function request({ path: endpoint = '/sign-in/email', signedToken = null, body = {}, data = {}, nested = false, accountId = 'account-fixture', parent } = {}) {
    const context = {
      adapter,
      authCookies: { sessionToken: { name: 'synthetic-session-cookie' } },
      secret: 'offline-synthetic-signing-secret',
      internalAdapter: {
        createSession: async (userId, _dontRememberMe, originalParent) => {
          assert.equal(originalParent, parent, 'Native creator receives its parent argument unchanged');
          const createInput = { model: 'session', data: {
            token: `synthetic-new-token-${sequence + 1}`, userId,
            expiresAt: new Date(fixedTime.getTime() + lifetime * 2),
            factorMethod: 'totp', factorVerifiedAt: new Date(fixedTime),
            ...data,
          } };
          return nested ? adapter.transaction((transaction) => transaction.create(createInput)) : adapter.create(createInput);
        },
      },
    };
    const result = await before.handler({
      path: endpoint, body, context, headers: new Headers(),
      getSignedCookie: async (name, secret) => {
        assert.equal(name, context.authCookies.sessionToken.name);
        assert.equal(secret, context.secret);
        return signedToken;
      },
    });
    return result.context.context.internalAdapter.createSession(accountId, false, parent);
  }
  function seedParent(overrides = {}) {
    const parent = {
      id: 'parent-session-fixture', userId: 'account-fixture', token: 'synthetic-parent-token',
      expiresAt: new Date(fixedTime.getTime() + lifetime / 2),
      factorMethod: 'totp', factorVerifiedAt: new Date(fixedTime),
      ...overrides,
    };
    state.tables.sessions.push(structuredClone(parent));
    state.tables.references.push({
      tokenFingerprint: fingerprint(parent.token), nativeSessionId: parent.id,
      userId: parent.userId, signInId: priorGroup,
      retainUntil: new Date(parent.expiresAt.getTime() + retainedAfterExpiry),
    });
    state.tables.policies.push({ signInId: priorGroup, userId: parent.userId,
      absoluteExpiresAt: new Date(parent.expiresAt) });
    return parent;
  }
  return { state, adapter, request, seedParent, references, tables, runTransaction };
}

const rejects = (work, status = 401, code = 'SESSION_REFERENCE_REQUIRED') => assert.rejects(work, (error) => {
  assert(isAPIError(error));
  assert.equal(error.statusCode, status);
  assert.equal(error.body.code, code);
  assert.equal(JSON.stringify(error.body).includes('MUST-NOT-LEAK'), false);
  assert.equal(Object.hasOwn(error, 'cause'), false);
  return true;
});
async function check(name, work) {
  await work();
  cases.push({ name, passed: true });
}

await check('missing parent policy never creates a new activity or absolute window', async () => {
  const value = fixture(); const parent = value.seedParent(); value.state.tables.policies = [];
  const before = structuredClone(value.state.tables);
  await rejects(value.request({ path: '/two-factor/verify-totp', signedToken: parent.token, parent }));
  assert.deepEqual(value.state.tables, before); assert.equal(value.state.nativeWrites.length, 0);
});

await check('expired parent policy denies rotation even while the native parent remains live', async () => {
  const value = fixture(); const parent = value.seedParent();
  value.state.tables.policies[0].absoluteExpiresAt = new Date(fixedTime);
  const before = structuredClone(value.state.tables);
  await rejects(value.request({ path: '/two-factor/verify-totp', signedToken: parent.token, parent }));
  assert.deepEqual(value.state.tables, before); assert.equal(value.state.nativeWrites.length, 0);
});

await check('policy persistence failure rolls native session creation back before publishing a reference', async () => {
  const value = fixture(); value.state.failPolicy = true;
  const before = structuredClone(value.state.tables);
  await rejects(value.request(), 500, 'SESSION_REFERENCE_NOT_SAVED');
  assert.deepEqual(value.state.tables, before);
});

await check('fresh password and passkey creation assign distinct sign-in groups and bounded retention', async () => {
  const value = fixture();
  for (const endpoint of ['/sign-in/email', '/passkey/verify-authentication']) {
    const created = await value.request({ path: endpoint, signedToken: 'unrelated-old-cookie' });
    const reference = value.state.tables.references.at(-1);
    assert.equal(created.expiresAt.getTime(), fixedTime.getTime() + lifetime);
    assert.equal(created.factorMethod, null);
    assert.equal(created.factorVerifiedAt, null);
    assert.equal(reference.nativeSessionId, created.id);
    assert.equal(reference.userId, created.userId);
    assert.equal(reference.tokenFingerprint, fingerprint(created.token));
    assert.match(reference.signInId, groupPattern);
    assert.equal(reference.retainUntil.getTime(), created.expiresAt.getTime() + retainedAfterExpiry);
    assert.equal(Object.hasOwn(reference, 'token'), false);
  }
  assert.notEqual(value.state.tables.references[0].signInId, value.state.tables.references[1].signInId);
  const firstWrite = value.state.queries.findIndex(({ sql }) => /^insert into /i.test(sql));
  const accountLock = value.state.queries.findIndex(({ sql }) => /for no key update/i.test(sql));
  const clock = value.state.queries.findIndex(({ sql }) => /^select clock_timestamp\(\)/i.test(sql));
  assert(accountLock >= 0 && clock > accountLock && firstWrite > clock);
});

await check('an earlier native expiry is preserved for fresh authentication', async () => {
  const value = fixture();
  const earlier = new Date(fixedTime.getTime() + 60_000);
  const created = await value.request({ data: { expiresAt: earlier } });
  assert.equal(created.expiresAt.getTime(), earlier.getTime());
});

await check('a missing account cannot receive a native session or reference', async () => {
  const value = fixture();
  value.state.tables.users = [];
  await rejects(() => value.request());
  assert.equal(value.state.tables.sessions.length, 0);
  assert.equal(value.state.tables.references.length, 0);
});

await check('signed-in enrollment and cancellation inherit group, retention and parent deadline with fresh proof cleared', async () => {
  for (const endpoint of ['/two-factor/verify-totp', '/two-factor/disable']) {
    const value = fixture();
    const parent = value.seedParent();
    const inherited = structuredClone(value.state.tables.references[0]);
    const created = await value.request({ path: endpoint, signedToken: parent.token, parent });
    const child = value.state.tables.references.at(-1);
    assert.equal(child.signInId, inherited.signInId);
    assert.equal(child.retainUntil.getTime(), inherited.retainUntil.getTime());
    assert.equal(created.expiresAt.getTime(), parent.expiresAt.getTime());
    assert.equal(created.factorMethod, null);
    assert.equal(created.factorVerifiedAt, null);
    assert.notEqual(child.tokenFingerprint, inherited.tokenFingerprint);
  }
});

await check('pending TOTP and recovery-code challenge sessions are fresh only inside the checked account marker', async () => {
  for (const endpoint of ['/two-factor/verify-totp', '/two-factor/verify-backup-code']) {
    const value = fixture();
    await rejects(() => value.request({ path: endpoint }));
    const created = await value.references.withPendingSignIn('account-fixture', () => value.request({ path: endpoint }));
    assert.equal(value.state.tables.references[0].nativeSessionId, created.id);
    assert.match(value.state.tables.references[0].signInId, groupPattern);
    await rejects(() => value.references.withPendingSignIn('different-account', () => value.request({ path: endpoint })));
  }
});

await check('a pending challenge marker cannot be combined with an inherited parent', async () => {
  const value = fixture();
  const parent = value.seedParent();
  await rejects(() => value.references.withPendingSignIn('account-fixture', () => value.request({ path: '/two-factor/verify-totp', parent, signedToken: parent.token })));
});

await check('unknown, signup, OTP and unselected native creators cannot silently mint fresh sessions', async () => {
  for (const endpoint of [undefined, '/unknown', '/sign-up/email', '/two-factor/verify-otp', '/passkey/verify-registration', '/change-password']) {
    const value = fixture();
    await rejects(() => value.request({ path: endpoint ?? '/unknown' }));
    assert.equal(value.state.tables.sessions.length, 0);
    assert.equal(value.state.tables.references.length, 0);
  }
});

await check('unsafe optional password and passkey rotations are denied before native writes', async () => {
  for (const [endpoint, body] of [
    ['/change-password', { revokeOtherSessions: true }],
    ['/passkey/verify-registration', { createSession: true }],
  ]) {
    const value = fixture();
    await rejects(() => value.request({ path: endpoint, body }), 403, 'SESSION_ROTATION_NOT_AVAILABLE');
    assert.equal(value.state.queries.length, 0);
    assert.equal(value.state.nativeWrites.length, 0);
  }
});

await check('missing or mismatched signed parent credentials reject inheritance', async () => {
  for (const scenario of ['missing-cookie', 'wrong-cookie', 'wrong-owner', 'missing-id', 'missing-parent']) {
    const value = fixture();
    const parent = value.seedParent();
    const options = { path: '/two-factor/verify-totp', parent, signedToken: parent.token };
    if (scenario === 'missing-cookie') options.signedToken = null;
    if (scenario === 'wrong-cookie') options.signedToken = 'different-signed-token';
    if (scenario === 'wrong-owner') options.parent = { ...parent, userId: 'different-account' };
    if (scenario === 'missing-id') options.parent = { ...parent, id: '' };
    if (scenario === 'missing-parent') options.parent = undefined;
    await rejects(() => value.request(options));
    assert.equal(value.state.tables.sessions.length, 1);
    assert.equal(value.state.tables.references.length, 1);
  }
});

await check('revoked or differently owned parent rows and missing references reject after the account lock', async () => {
  for (const scenario of ['revoked', 'wrong-owner', 'wrong-id', 'missing-reference', 'wrong-fingerprint', 'wrong-reference-owner']) {
    const value = fixture();
    const parent = value.seedParent();
    if (scenario === 'revoked') value.state.tables.sessions = [];
    if (scenario === 'wrong-owner') value.state.tables.sessions[0].userId = 'different-account';
    if (scenario === 'wrong-id') value.state.tables.sessions[0].id = 'different-session';
    if (scenario === 'missing-reference') value.state.tables.references = [];
    if (scenario === 'wrong-fingerprint') value.state.tables.references[0].tokenFingerprint = fingerprint('wrong-token');
    if (scenario === 'wrong-reference-owner') value.state.tables.references[0].userId = 'different-account';
    const before = structuredClone(value.state.tables);
    await rejects(() => value.request({ path: '/two-factor/verify-totp', parent, signedToken: parent.token }));
    assert.deepEqual(value.state.tables, before);
    assert(value.state.queries.some(({ sql }) => /for no key update/i.test(sql)));
  }
});

await check('parent expiry is rechecked against the separate post-lock database clock', async () => {
  const value = fixture();
  const parent = value.seedParent({ expiresAt: new Date(fixedTime.getTime() + 1_000) });
  value.state.afterUserLock = () => { value.state.clock = new Date(fixedTime.getTime() + 1_001); };
  await rejects(() => value.request({ path: '/two-factor/verify-totp', parent, signedToken: parent.token }));
  assert.equal(value.state.tables.sessions.length, 1);
});

await check('invalid inherited sign-in IDs and insufficient retention reject without replacing the parent', async () => {
  for (const scenario of ['bad-group', 'short-retention', 'infinite-retention']) {
    const value = fixture();
    const parent = value.seedParent();
    if (scenario === 'bad-group') value.state.tables.references[0].signInId = 'not-a-group';
    if (scenario === 'short-retention') value.state.tables.references[0].retainUntil = new Date(parent.expiresAt);
    if (scenario === 'infinite-retention') value.state.tables.references[0].retainUntil = new Date(NaN);
    await rejects(() => value.request({ path: '/two-factor/verify-totp', parent, signedToken: parent.token }), scenario === 'infinite-retention' ? 500 : 401, scenario === 'infinite-retention' ? 'SESSION_REFERENCE_NOT_SAVED' : 'SESSION_REFERENCE_REQUIRED');
    assert.equal(value.state.tables.sessions.length, 1);
  }
});

await check('creation without a selected intent and wrong-account creation cannot bypass the global adapter', async () => {
  const value = fixture();
  await rejects(() => value.adapter.create({ model: 'session', data: { userId: 'account-fixture', token: 'unscoped-token', expiresAt: new Date(fixedTime.getTime() + lifetime) } }));
  assert.equal(value.state.queries.length, 0);
  await rejects(() => value.request({ data: { userId: 'different-account' } }));
  assert.equal(value.state.queries.length, 0);
  const nonSession = await value.adapter.create({ model: 'verification', data: { value: 'unrelated-data' } });
  assert.equal(nonSession.value, 'unrelated-data');
});

await check('reference persistence failure rolls native session and reference back together', async () => {
  const value = fixture();
  value.state.failReference = true;
  await rejects(() => value.request(), 500, 'SESSION_REFERENCE_NOT_SAVED');
  assert.equal(value.state.nativeWrites.length, 1, 'Failure must occur after native creation');
  assert.equal(value.state.tables.sessions.length, 0);
  assert.equal(value.state.tables.references.length, 0);
  assert(value.state.queries.some(({ sql }) => /^rollback$/i.test(sql)));
});

await check('native write failure and malformed native results leave no tracked or untracked session', async () => {
  for (const malformed of [null, (created) => ({ ...created, userId: 'wrong-account' }), (created) => ({ ...created, token: 'wrong-token' }), (created) => ({ ...created, expiresAt: new Date(fixedTime) })]) {
    const value = fixture();
    if (malformed) value.state.malformedNative = malformed;
    else value.state.failNative = true;
    await rejects(() => value.request(), 500, 'SESSION_REFERENCE_NOT_SAVED');
    assert.equal(value.state.tables.sessions.length, 0);
    assert.equal(value.state.tables.references.length, 0);
  }
});

await check('nested adapter transactions preserve tracking and use a simulated savepoint', async () => {
  const value = fixture();
  const created = await value.request({ nested: true });
  assert.equal(value.state.tables.sessions.length, 1);
  assert.equal(value.state.tables.references[0].nativeSessionId, created.id);
  assert(value.state.queries.some(({ sql }) => /^savepoint /i.test(sql)));
  assert(value.state.queries.some(({ sql }) => /^release savepoint /i.test(sql)));
});

await check('a caught reference failure inside an outer transaction cannot commit an untracked row', async () => {
  const value = fixture();
  await value.runTransaction(async () => {
    value.state.failReference = true;
    await rejects(() => value.request(), 500, 'SESSION_REFERENCE_NOT_SAVED');
    value.tables().users.push({ id: 'outer-work-survives' });
  });
  assert.equal(value.state.tables.sessions.length, 0);
  assert.equal(value.state.tables.references.length, 0);
  assert(value.state.tables.users.some((row) => row.id === 'outer-work-survives'));
  assert(value.state.queries.some(({ sql }) => /^rollback to savepoint /i.test(sql)));
});

await check('the pinned Better Auth request pipeline reaches the wrapped native session creator and global adapter', async () => {
  const actual = await loadModule(true);
  const value = fixture(actual.createSessionReferences);
  value.state.clock = new Date();
  const { betterAuth } = await import(pathToFileURL(require.resolve('better-auth/minimal')));
  const { memoryAdapter } = await import(pathToFileURL(require.resolve('better-auth/adapters/memory')));
  const nativeTables = { user: [], account: [], session: [], verification: [] };
  const origin = 'https://offline-session-fixture.example.test';
  const auth = betterAuth({
    baseURL: origin,
    secret: 'offline-session-reference-fixture-key-not-a-real-secret-64-characters',
    database: value.references.wrapAdapter(memoryAdapter(nativeTables)),
    emailAndPassword: { enabled: true },
    session: {
      expiresIn: sessionLifetimeSeconds,
      cookieCache: { enabled: false },
      additionalFields: {
        factorMethod: { type: 'string', required: false, input: false },
        factorVerifiedAt: { type: 'date', required: false, input: false },
      },
    },
    rateLimit: { enabled: false },
    plugins: [value.references.sessionReferenceTracking()],
    telemetry: { enabled: false },
    logger: { disabled: true },
  });
  const context = await auth.$context;
  const password = 'Synthetic-offline-session-password-94!';
  const account = await context.internalAdapter.createUser({ name: 'Offline Session Fixture', email: 'offline-session@example.test', emailVerified: true });
  value.state.tables.users.push({ id: account.id });
  await context.internalAdapter.createAccount({ accountId: account.id, userId: account.id, providerId: 'credential', password: await context.password.hash(password) });
  const signedIn = await auth.api.signInEmail({
    headers: new Headers({ origin }),
    body: { email: account.email, password }, returnHeaders: true,
  });
  assert.equal(nativeTables.session.length, 1);
  assert.equal(value.state.tables.references.length, 1);
  const native = nativeTables.session[0];
  const reference = value.state.tables.references[0];
  assert.equal(signedIn.response.token, native.token);
  assert.equal(reference.nativeSessionId, native.id);
  assert.equal(reference.userId, account.id);
  assert.equal(reference.tokenFingerprint, fingerprint(native.token));
  assert.equal(native.factorMethod, null);
  assert.equal(native.factorVerifiedAt, null);
  assert.match(reference.signInId, groupPattern);
  assert(signedIn.headers.get('set-cookie')?.includes('session_token'));
});

assert.equal(createHash('sha256').update(await fs.readFile(source)).digest('hex'), sourceHash, 'Source changed during offline checks');
assert.equal(networkAttempts, 0);
console.log(JSON.stringify({
  status: 'PASS', count: cases.length, cases, sourceHash, networkAttempts,
  method: 'Saved source bundled with real Drizzle SQL construction and APIErrors; pg-wire results are substituted. The saved transaction helper scopes simulated transactions/savepoints. One real pinned Better Auth sign-in uses its middleware, memory adapter and session-cookie generation to verify the framework integration.',
  limitations: ['No PostgreSQL, lock-contention, network, migration, browser/device or complete native Better Auth endpoint acceptance claim. Memory and recording-client infrastructure do not prove production database atomicity.'],
}, null, 2));
