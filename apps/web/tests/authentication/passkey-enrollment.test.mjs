import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const require = createRequire(new URL('../../package.json', import.meta.url));
const ts = require('typescript');
const modules = new Map();
for (const name of ['passkey-enrollment-state', 'authentication-client', 'passkey-enrollment-contract']) {
  const source = await readFile(new URL(`../../src/features/authentication/${name}.ts`, import.meta.url), 'utf8');
  modules.set(`./${name}`, { source: ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText });
}
function load(name) {
  if (name === '@better-auth/passkey/client') return { passkeyClient: () => ({}) };
  if (name === 'better-auth/client/plugins') return { twoFactorClient: () => ({}), emailOTPClient: () => ({}) };
  if (name === 'better-auth/react') return { createAuthClient() { throw new Error('No native transport in enrollment unit tests.'); } };
  const record = modules.get(name); assert(record, `Unexpected dependency: ${name}`);
  if (!record.exports) {
    record.exports = {};
    new Function('module', 'exports', 'require', record.source)(record, record.exports, load);
  }
  return record.exports;
}
const { enrollAccountPasskey } = load('./passkey-enrollment-state');
const viewer = { userId: 'synthetic-account', sessionId: 'synthetic-session' };
const saved = { data: { id: 'new-native-credential', userId: viewer.userId } };
const uncertain = { state: 'error', message: 'native.requestUnconfirmed' };
function fixture() {
  let current = true, reloads = 0, writes = 0;
  const options = { expectedViewer: viewer, name: 'Fixture device', isCurrent: () => current,
    client: { async addPasskey() { writes++; return saved; } },
    async onEnrolled() { reloads++; return true; } };
  return { options, stale() { current = false; }, reloads: () => reloads, writes: () => writes };
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

test('account enrollment needs native saved-key evidence followed by authoritative same-viewer reload', async () => {
  const f = fixture();
  assert.deepEqual(await enrollAccountPasskey(f.options), { state: 'added' });
  assert.equal(f.writes(), 1); assert.equal(f.reloads(), 1);
});

test('settings enrollment passes a copied expected user and session to the native client', async () => {
  const f = fixture();
  const displayedViewer = { ...viewer };
  f.options.expectedViewer = displayedViewer;
  let dispatched;
  f.options.client.addPasskey = async (name, expectedViewer) => {
    dispatched = expectedViewer;
    assert.equal(name, f.options.name);
    assert.notEqual(expectedViewer, displayedViewer);
    assert.deepEqual(expectedViewer, viewer);
    displayedViewer.userId = 'changed-after-dispatch';
    displayedViewer.sessionId = 'replaced-after-dispatch';
    assert.deepEqual(expectedViewer, viewer, 'Mutable host state cannot change the dispatched assertion.');
    return saved;
  };
  // A changed host viewer must also invalidate its operation; copied assertions
  // narrow the server write while isCurrent suppresses this stale UI result.
  f.options.isCurrent = () => displayedViewer.userId === viewer.userId;
  assert.deepEqual(await enrollAccountPasskey(f.options), { state: 'discarded' });
  assert.deepEqual(dispatched, viewer);
  assert.equal(f.reloads(), 0);
});

test('missing credential ID, wrong user or success-shaped profile flags cannot substitute for this native receipt', async () => {
  for (const data of [null, {}, { hasPasskey: true }, { id: '', userId: viewer.userId },
    { id: 'new-key', userId: 'another-account' }, { id: 'new-key' }, { id: 'x'.repeat(513), userId: viewer.userId }]) {
    const f = fixture(); f.options.client.addPasskey = async () => ({ data });
    assert.deepEqual(await enrollAccountPasskey(f.options), uncertain);
    assert.equal(f.reloads(), 0);
  }
});

test('failed or false host reload keeps a confirmed native write uncertain rather than reusing old hasPasskey facts', async () => {
  for (const callback of [async () => false, async () => { throw new Error('private network detail'); }]) {
    const f = fixture(); f.options.onEnrolled = callback;
    assert.deepEqual(await enrollAccountPasskey(f.options), uncertain);
  }
});

test('freshness failures request explicit reauthentication without attempting an authoritative success reload', async () => {
  for (const error of [{ code: 'FRESH_SIGN_IN_REQUIRED', status: 403 }, { code: 'SESSION_NOT_FRESH', status: 403 }, { code: 'UNAUTHORIZED', status: 401 }, { code: 'SESSION_CHANGED', status: 401 }]) {
    const f = fixture(); f.options.client.addPasskey = async () => ({ error });
    assert.deepEqual(await enrollAccountPasskey(f.options), { state: 'reauthenticate', message: 'native.signInRequired' });
    assert.equal(f.reloads(), 0);
  }
});

test('expected local refusal/unavailability is neutral while server/network uncertainty remains an error', async () => {
  for (const [error, expected] of [
    [{ code: 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY', status: 400 }, { state: 'notice', message: 'native.passkeyCancelled' }],
    [{ code: 'PASSKEY_UNAVAILABLE', status: 400 }, { state: 'notice', message: 'native.passkeyUnavailable' }],
    [{ code: 'UNKNOWN_ERROR', status: 500 }, uncertain],
    [{ code: 'TOO_MANY_REQUESTS', status: 429 }, { state: 'error', message: 'native.rateLimited' }],
    [{ code: 'PASSKEY_ALREADY_REGISTERED', status: 409 }, { state: 'error', message: 'native.passkeyDuplicate' }],
  ]) {
    const f = fixture(); f.options.client.addPasskey = async () => ({ error });
    assert.deepEqual(await enrollAccountPasskey(f.options), expected);
    assert.equal(f.reloads(), 0);
  }
});

test('account switch/unmount before native completion prevents reload and before host completion prevents success', async () => {
  const f = fixture(); const native = deferred();
  f.options.client.addPasskey = () => native.promise;
  const pending = enrollAccountPasskey(f.options); f.stale(); native.resolve(saved);
  assert.deepEqual(await pending, { state: 'discarded' }); assert.equal(f.reloads(), 0);
  const second = fixture(); const host = deferred();
  second.options.onEnrolled = () => host.promise;
  const refreshing = enrollAccountPasskey(second.options);
  await Promise.resolve(); second.stale(); host.resolve(true);
  assert.deepEqual(await refreshing, { state: 'discarded' });
});

test('already invalidated enrollment dispatches nothing and private thrown transport detail is never retained', async () => {
  const f = fixture(); f.stale();
  assert.deepEqual(await enrollAccountPasskey(f.options), { state: 'discarded' }); assert.equal(f.writes(), 0);
  const second = fixture(); second.options.client.addPasskey = async () => { throw new Error('private credential details'); };
  assert.deepEqual(await enrollAccountPasskey(second.options), uncertain);
});
