import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import console from 'node:console';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Adapter error-boundary checks only. Native APIError and saved application
// source are real; adapter results and transaction outcomes are substituted.
const { Headers } = globalThis;
const directory = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(directory, '../..');
const require = createRequire(path.join(app, 'package.json'));
const kitRequire = createRequire(await fs.realpath(path.join(app, 'node_modules/drizzle-kit/bin.cjs')));
const { build } = kitRequire('esbuild');
const apiUrl = pathToFileURL(require.resolve('better-auth/api')).href;
const { APIError, isAPIError } = await import(apiUrl);
const source = path.join(app, 'src/server-adapters/authentication/passkey-credentials.ts');
const sourceHash = createHash('sha256').update(await fs.readFile(source)).digest('hex');
const compiled = await build({
  entryPoints: [source], write: false, bundle: true, format: 'esm', platform: 'node',
  target: 'node24', logLevel: 'silent',
  plugins: [{ name: 'offline-passkey-boundary', setup(builder) {
    builder.onResolve({ filter: /^server-only$/ }, () => ({ path: 'server-only', namespace: 'offline' }));
    builder.onLoad({ filter: /.*/, namespace: 'offline' }, () => ({ contents: '', loader: 'js' }));
    builder.onResolve({ filter: /^better-auth\/api$/ }, () => ({ path: apiUrl, external: true }));
  } }],
});
const { guardPasskeyCredentialWrites } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].contents).toString('base64')}`);
let networkAttempts = 0;
const rejectNetwork = () => { networkAttempts++; throw new Error('Network is forbidden in offline passkey checks'); };
globalThis.fetch = rejectNetwork;
for (const name of ['node:net', 'node:tls', 'node:http', 'node:https', 'node:dgram']) {
  const builtin = require(name);
  for (const method of ['connect', 'createConnection', 'createServer', 'request', 'get', 'createSocket']) {
    if (typeof builtin[method] === 'function') builtin[method] = rejectNetwork;
  }
}
require('node:net').Socket.prototype.connect = rejectNetwork;

const sentinel = 'PRIVATE_DRIVER_PARAMETERS_MUST_NOT_ESCAPE';
const uniqueConstraint = 'passkey_credential_id_unique';
const duplicate = () => Object.assign(new Error(sentinel), { code: '23505', constraint: uniqueConstraint });
const request = { model: 'passkey', data: { credentialID: 'fixture-id', publicKey: sentinel }, select: ['id'], forceAllowId: true };
const cases = [];

function fixture() {
  const state = { calls: [], transactions: 0, commits: 0, rollbacks: 0, normalFault: undefined, transactionFault: undefined };
  const metadata = { nativeOption: true };
  const options = { appName: 'Offline passkey fixture' };
  const created = { id: 'native-passkey-result' };
  function adapter(scope) {
    return {
      id: `recording-${scope}`,
      options: metadata,
      async create(input) {
        state.calls.push({ scope, input, receiver: this });
        const error = scope === 'normal' ? state.normalFault : state.transactionFault;
        if (error !== undefined) throw error;
        return created;
      },
      async findOne(input) { return { scope, input }; },
      async update(input) { return input; },
      async delete(input) { return input; },
    };
  }
  const transaction = adapter('transaction');
  const native = {
    ...adapter('normal'),
    async transaction(work) {
      state.transactions++;
      try {
        const result = await work(transaction);
        state.commits++;
        return result;
      } catch (error) {
        state.rollbacks++;
        throw error;
      }
    },
  };
  const wrapped = guardPasskeyCredentialWrites((received) => {
    assert.equal(received, options, 'The native factory receives the original options');
    return native;
  })(options);
  return { state, metadata, created, native, transaction, wrapped };
}

async function sanitizedFailure(work, status, code) {
  let caught;
  try { await work(); } catch (error) { caught = error; }
  assert(isAPIError(caught), 'A failed passkey write must return a native APIError');
  assert.equal(caught.statusCode, status);
  assert.equal(caught.body.code, code);
  assert.equal(caught.cause, undefined, 'Raw driver causes are never attached');
  assert(!JSON.stringify(caught).includes(sentinel));
  assert(!`${caught.message}\n${caught.stack}`.includes(sentinel));
  return caught;
}
async function check(name, work) { await work(); cases.push({ name, passed: true }); }
const originalConsole = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
const logs = [];
for (const name of Object.keys(originalConsole)) console[name] = (...arguments_) => logs.push({ name, arguments_ });
try {
  await check('normal passkey creates preserve factory options, native result and input identity', async () => {
    const { wrapped, state, created, native, metadata } = fixture();
    assert.equal(wrapped.id, native.id);
    assert.equal(wrapped.options, metadata);
    assert.equal(wrapped.findOne, native.findOne);
    assert.equal(wrapped.update, native.update);
    assert.equal(wrapped.delete, native.delete);
    assert.equal(await wrapped.create(request), created);
    assert.equal(state.calls.length, 1);
    assert.equal(state.calls[0].input, request);
    assert.equal(state.calls[0].receiver, native);
  });
  await check('non-passkey creates retain their native failure rather than being reclassified', async () => {
    const { wrapped, state } = fixture();
    const error = duplicate();
    state.normalFault = error;
    await assert.rejects(wrapped.create({ model: 'session', data: {} }), (caught) => caught === error);
    state.transactionFault = error;
    await assert.rejects(wrapped.transaction((adapter) => adapter.create({ model: 'user', data: {} })), (caught) => caught === error);
  });
  await check('direct PostgreSQL credential uniqueness errors become fixed409 responses', async () => {
    const { wrapped, state } = fixture();
    state.normalFault = duplicate();
    await sanitizedFailure(() => wrapped.create(request), 409, 'PASSKEY_ALREADY_REGISTERED');
  });
  await check('nested Drizzle causes retain the exact credential conflict classification', async () => {
    const { wrapped, state } = fixture();
    state.normalFault = new Error(sentinel, { cause: new Error(sentinel, { cause: duplicate() }) });
    await sanitizedFailure(() => wrapped.create(request), 409, 'PASSKEY_ALREADY_REGISTERED');
  });
  await check('transaction passkey failures use its adapter and propagate rollback without committing', async () => {
    const { wrapped, state, transaction } = fixture();
    state.normalFault = new Error('The default adapter must not be used');
    state.transactionFault = new Error(sentinel, { cause: duplicate() });
    await sanitizedFailure(() => wrapped.transaction((adapter) => {
      assert.equal(adapter.id, transaction.id);
      assert.equal(adapter.options, transaction.options);
      assert.equal(adapter.findOne, transaction.findOne);
      return adapter.create(request);
    }), 409, 'PASSKEY_ALREADY_REGISTERED');
    assert.equal(state.calls[0].scope, 'transaction');
    assert.equal(state.calls[0].receiver, transaction);
    assert.deepEqual([state.transactions, state.commits, state.rollbacks], [1, 0, 1]);
  });
  await check('successful transaction results and ordinary methods stay native', async () => {
    const { wrapped, state, created, transaction } = fixture();
    assert.equal(await wrapped.transaction((adapter) => {
      assert.equal(adapter.update, transaction.update);
      assert.equal(adapter.delete, transaction.delete);
      return adapter.create(request);
    }), created);
    assert.deepEqual([state.transactions, state.commits, state.rollbacks], [1, 1, 0]);
  });
  await check('native APIErrors preserve their status, headers and object identity in both paths', async () => {
    const { wrapped, state } = fixture();
    const error = new APIError('FORBIDDEN', { code: 'NATIVE_POLICY_DENIAL', message: 'Native policy denied this request.' });
    error.headers = new Headers({ 'retry-after': '5' });
    state.normalFault = error;
    state.transactionFault = error;
    await assert.rejects(wrapped.create(request), (caught) => caught === error);
    await assert.rejects(wrapped.transaction((adapter) => adapter.create(request)), (caught) => caught === error);
    assert.equal(error.headers.get('retry-after'), '5');
  });
  await check('unrelated unique constraints cannot masquerade as a duplicate credential', async () => {
    const { wrapped, state } = fixture();
    state.normalFault = Object.assign(new Error(sentinel), { code: '23505', constraint: 'passkey_pkey' });
    await sanitizedFailure(() => wrapped.create(request), 500, 'PASSKEY_REGISTRATION_NOT_SAVED');
  });
  await check('the expected constraint without the expected SQLSTATE remains an unknown failure', async () => {
    const { wrapped, state } = fixture();
    state.transactionFault = Object.assign(new Error(sentinel), { code: '23503', constraint: uniqueConstraint });
    await sanitizedFailure(() => wrapped.transaction((adapter) => adapter.create(request)), 500, 'PASSKEY_REGISTRATION_NOT_SAVED');
  });
  await check('cyclic causes are bounded and produce a sanitized internal failure', async () => {
    const { wrapped, state } = fixture();
    const first = new Error(sentinel);
    const second = new Error(sentinel, { cause: first });
    first.cause = second;
    state.normalFault = first;
    await sanitizedFailure(() => wrapped.create(request), 500, 'PASSKEY_REGISTRATION_NOT_SAVED');
  });
  await check('deep cause chains are inspected with a finite budget', async () => {
    const { wrapped, state } = fixture();
    let reads = 0;
    const endless = () => ({ get cause() { reads++; return endless(); } });
    state.normalFault = endless();
    await sanitizedFailure(() => wrapped.create(request), 500, 'PASSKEY_REGISTRATION_NOT_SAVED');
    assert.equal(reads, 8);
  });
  await check('unreadable cause properties cannot leak the inspection error', async () => {
    const { wrapped, state } = fixture();
    state.normalFault = Object.defineProperty(new Error(sentinel), 'cause', { get() { throw new Error(sentinel); } });
    await sanitizedFailure(() => wrapped.create(request), 500, 'PASSKEY_REGISTRATION_NOT_SAVED');
  });
  await check('an unreadable APIError discriminator also fails with a fixed internal response', async () => {
    const { wrapped, state } = fixture();
    state.normalFault = Object.defineProperty({}, 'name', { get() { throw new Error(sentinel); } });
    await sanitizedFailure(() => wrapped.create(request), 500, 'PASSKEY_REGISTRATION_NOT_SAVED');
  });
  await check('primitive and unclassified driver failures are sanitized without logging', async () => {
    for (const error of [null, sentinel, 23505, new Error(sentinel)]) {
      const { wrapped, state } = fixture();
      state.normalFault = error;
      await sanitizedFailure(() => wrapped.create(request), 500, 'PASSKEY_REGISTRATION_NOT_SAVED');
    }
    assert.deepEqual(logs, []);
  });
  assert.equal(createHash('sha256').update(await fs.readFile(source)).digest('hex'), sourceHash, 'Passkey boundary source changed during checks');
  assert.equal(networkAttempts, 0);
} finally { Object.assign(console, originalConsole); }
console.log(JSON.stringify({
  status: 'PASS', count: cases.length, cases, sourceHash, networkAttempts,
  method: 'Saved passkey-create error boundary bundled with native Better Auth APIErrors; recording adapters and simulated transaction completion.',
  limitations: ['No PostgreSQL, uniqueness/lock race, native registration endpoint, migration or browser/device acceptance.'],
}, null, 2));
