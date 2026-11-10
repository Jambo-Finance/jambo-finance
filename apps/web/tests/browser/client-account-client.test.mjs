import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { clearTimeout, setTimeout } from 'node:timers';
import { URL } from 'node:url';

const { AbortController, AbortSignal, Response, ReadableStream, TextEncoder, queueMicrotask } = globalThis;
const ts = createRequire(import.meta.url)('typescript');
const compiled = ts.transpileModule(await readFile(new URL('../../src/features/client-account/account-client.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const groupId = '11111111-1111-4111-8111-111111111111';
const revision = '22222222-2222-4222-8222-222222222222';
function profile() {
  return {
    viewer: { userId: 'client-a', sessionId: 'native-session-a' },
    account: { id: 'client-a', name: 'Example Client', email: 'client-a@example.invalid', emailVerified: true },
    security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: false },
    session: { state: 'active', policy: 'client', reason: null, signInId: groupId, revision,
      serverNow: '2026-11-09T12:00:00.000Z', warningAt: '2026-11-09T12:14:00.000Z',
      idleExpiresAt: '2026-11-09T12:15:00.000Z', absoluteExpiresAt: '2026-11-09T20:00:00.000Z' },
  };
}
function fixture(fetch, signals = AbortSignal) {
  const entry = { exports: {} };
  new Function('module', 'exports', 'fetch', 'AbortSignal', compiled)(entry, entry.exports, fetch, signals);
  return entry.exports;
}
function failure(statusCode, code = 'ACCOUNT_UNAVAILABLE') {
  return error => {
    assert.equal(error.code, code); assert.equal(error.statusCode, statusCode);
    assert.equal(error.message, 'The account request could not be confirmed.');
    assert.ok(!JSON.stringify(error).includes('PRIVATE')); return true;
  };
}

test('own profile uses a bounded same-origin GET and accepts the raw safe DTO', async () => {
  const calls = [];
  const expected = profile();
  const client = fixture(async (endpoint, options) => {
    calls.push({ endpoint, options }); return Response.json(expected);
  }).createAccountClient();
  const value = await client.profile();
  assert.deepEqual(value, expected); assert.equal(calls.length, 1);
  const { endpoint, options } = calls[0];
  assert.equal(endpoint, '/api/account/profile'); assert.equal(options.method ?? 'GET', 'GET');
  assert.equal(options.credentials, 'same-origin'); assert.equal(options.cache, 'no-store'); assert.equal(options.redirect, 'error');
  assert.deepEqual(options.headers, { accept: 'application/json' }); assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.body, undefined);
  for (const section of [value, value.viewer, value.account, value.security, value.session]) assert.equal(Object.isFrozen(section), true);
});

test('ambiguous or external endpoint paths fail before a request', () => {
  const create = fixture(() => assert.fail('Invalid endpoint must not fetch')).createAccountClient;
  for (const endpoint of ['https://example.invalid/api', '//example.invalid/api', '/api//profile', '/api/../private',
    '/api%2fprofile', '/api?token=PRIVATE', '/api#fragment', '/api/', 'api/profile', '/', '']) {
    assert.throws(() => create(endpoint), /same-origin/);
  }
});

test('credential/private fields and response envelopes cannot be published as profile data', async () => {
  const malformed = [null, [], {}, { data: profile() }, { ...profile(), token: 'PRIVATE_SESSION_TOKEN' }];
  for (const [section, field] of [['viewer', 'token'], ['account', 'password'], ['security', 'backupCodes'], ['session', 'token']]) {
    const value = profile(); value[section][field] = 'PRIVATE_SECRET'; malformed.push(value);
  }
  for (const field of ['viewer', 'account', 'security', 'session']) {
    const value = profile(); delete value[field]; malformed.push(value);
  }
  for (const value of malformed) {
    await assert.rejects(fixture(async () => Response.json(value)).createAccountClient().profile(), failure(502));
  }
});

test('mismatched identity, incomplete security and invalid/dead timing are rejected', async () => {
  const patches = [
    ['viewer', { userId: '' }], ['viewer', { sessionId: 1 }], ['account', { id: 'client-b' }],
    ['account', { name: 'x'.repeat(4097) }], ['account', { email: '' }], ['account', { emailVerified: false }],
    ['security', { authenticator: 'pending' }], ['security', { recoveryCodesSaved: false }], ['security', { hasPasskey: 'yes' }],
    ['session', { state: 'locked' }], ['session', { policy: 'founder' }], ['session', { reason: 'STEP_UP_REQUIRED' }],
    ['session', { signInId: '' }], ['session', { revision: '' }], ['session', { serverNow: 'not a date' }],
    ['session', { idleExpiresAt: '2026-11-09T11:59:59.000Z' }],
    ['session', { absoluteExpiresAt: '2026-11-09T12:00:00.000Z' }],
    ['session', { warningAt: '2026-11-09T12:16:00.000Z' }],
  ];
  for (const [section, patch] of patches) {
    const value = profile(); Object.assign(value[section], patch);
    await assert.rejects(fixture(async () => Response.json(value)).createAccountClient().profile(), failure(502));
  }
  const warning = profile(); warning.session.state = 'warning'; warning.session.policy = 'staff'; warning.security.hasPasskey = true;
  assert.deepEqual(await fixture(async () => Response.json(warning)).createAccountClient().profile(), warning);
});

test('redirects, non-JSON, invalid UTF-8/JSON, null and oversized bodies fail closed', async () => {
  const redirected = Response.json(profile()); Object.defineProperty(redirected, 'redirected', { value: true });
  const responses = [[redirected, 502], [new Response('PRIVATE_HTML', { headers: { 'content-type': 'text/html' } }), 502],
    [new Response('{PRIVATE', { headers: { 'content-type': 'application/json' } }), 503],
    [new Response(new Uint8Array([0xff, 0xfe]), { headers: { 'content-type': 'application/json' } }), 503],
    [new Response(null, { headers: { 'content-type': 'application/json' } }), 502],
    [new Response('x'.repeat(16_385), { headers: { 'content-type': 'application/json' } }), 502]];
  for (const [response, statusCode] of responses) {
    await assert.rejects(fixture(async () => response).createAccountClient().profile(), failure(statusCode));
  }
});

test('the byte limit accepts an exact-size safe DTO and cancels an oversized stream', async () => {
  const json = JSON.stringify(profile());
  const bounded = json + ' '.repeat(16_384 - new TextEncoder().encode(json).byteLength);
  assert.deepEqual(await fixture(async () => new Response(bounded, { headers: { 'content-type': 'application/json' } }))
    .createAccountClient().profile(), profile());
  let cancelled = false;
  const oversized = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(9_000)); controller.enqueue(new Uint8Array(9_000)); },
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'application/json' } });
  await assert.rejects(fixture(async () => oversized).createAccountClient().profile(), failure(502));
  assert.equal(cancelled, true);
});

test('only a fixed-shape error code and status escape native or transport failures', async () => {
  for (const status of [401, 403, 409, 429, 500, 503]) {
    await assert.rejects(fixture(async () => Response.json({ code: 'SESSION_REQUIRED', message: 'PRIVATE_DETAIL', token: 'PRIVATE_TOKEN' }, { status }))
      .createAccountClient().profile(), failure(status, 'SESSION_REQUIRED'));
  }
  for (const code of ['private detail', '', 'A'.repeat(65), null, 123]) {
    await assert.rejects(fixture(async () => Response.json({ code, message: 'PRIVATE_DETAIL' }, { status: 503 }))
      .createAccountClient().profile(), failure(503));
  }
  await assert.rejects(fixture(async () => { throw new Error('PRIVATE_DATABASE_CONNECTION'); }).createAccountClient().profile(), failure(503));
});

test('parent abort remains an abort before fetch completion and during streamed reads', async () => {
  const parent = new AbortController(); parent.abort();
  const before = fixture(async (_endpoint, options) => { options.signal.throwIfAborted(); return Response.json(profile()); }).createAccountClient();
  await assert.rejects(before.profile(parent.signal), { name: 'AbortError' });
  const active = new AbortController(); let cancelled = false;
  const during = fixture(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"viewer":')); queueMicrotask(() => active.abort()); },
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'application/json' } })).createAccountClient();
  await assert.rejects(during.profile(active.signal), { name: 'AbortError' }); assert.equal(cancelled, true);
});

test('the fifteen-second request deadline reaches fetch and its expiry stays a safe failure', async () => {
  const deadlines = [];
  const signals = { any: values => AbortSignal.any(values), timeout(milliseconds) {
    deadlines.push(milliseconds); return AbortSignal.timeout(5);
  } };
  const keepAlive = setTimeout(() => {}, 100);
  try {
    const client = fixture(async (_endpoint, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    }), signals).createAccountClient();
    await assert.rejects(client.profile(), failure(503)); assert.deepEqual(deadlines, [15_000]);
  } finally { clearTimeout(keepAlive); }
});
