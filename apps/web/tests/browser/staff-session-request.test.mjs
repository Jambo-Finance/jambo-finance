import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { pathToFileURL, URL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { APIError, isAPIError } = await import(pathToFileURL(require.resolve('better-auth/api')));
const source = await readFile(new URL('../../src/server/staff-session/http-handler.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;
const transportSource = ts.transpileModule(await readFile(new URL('../../src/server/authentication/session-policy-handler.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { Headers, Request, Response, ReadableStream, TextDecoder, TextEncoder,
  Uint8Array, AbortController, setTimeout, clearTimeout } = globalThis;
const origin = 'http://localhost:59000';
const intent = { signInId: randomUUID(), revision: randomUUID() };

function fixture({ authorize, service } = {}) {
  const calls = [];
  const dto = { state: 'active', policy: 'staff', reason: null, signInId: intent.signInId,
    revision: intent.revision, serverNow: '2026-11-08T04:00:00.000Z',
    warningAt: '2026-11-08T04:04:00.000Z', idleExpiresAt: '2026-11-08T04:05:00.000Z',
    absoluteExpiresAt: '2026-11-08T12:00:00.000Z' };
  const operations = Object.fromEntries(['readSessionPolicyStatus', 'recordSessionActivity', 'lockCurrentSignIn']
    .map(name => [name, async (headers, input) => {
      calls.push({ name, cookie: headers.get('cookie'), input });
      return service ? service(name, input) : dto;
    }]));
  const dependencies = { 'server-only': {}, 'better-auth/api': { isAPIError },
    '../authentication/session-access': operations };
  const transport = { exports: {} };
  new Function('module', 'exports', 'require', transportSource)(transport, transport.exports, name => {
    assert(Object.hasOwn(dependencies, name), `Unexpected transport import ${name}`);
    return dependencies[name];
  });
  dependencies['../authentication/session-policy-handler'] = transport.exports;
  const loadedModule = { exports: {} };
  const load = name => { assert.ok(Object.hasOwn(dependencies, name), `Unexpected import ${name}`); return dependencies[name]; };
  new Function('module', 'exports', 'require', 'Response', 'Headers', 'TextDecoder', 'Uint8Array',
    'setTimeout', 'clearTimeout', compiled)(loadedModule, loadedModule.exports, load, Response, Headers, TextDecoder,
    Uint8Array, setTimeout, clearTimeout);
  const create = loadedModule.exports.createStaffSessionRequestHandler;
  const handle = create({ origin, async assertStaff(headers) {
    calls.push({ name: 'authorize', cookie: headers.get('cookie') });
    if (authorize) await authorize();
  } });
  return { calls, dto, create, handle };
}
function request({ action = 'status', method = action === 'status' ? 'GET' : 'POST', body = intent,
  headers: extra = {}, omit = [], url = `${origin}/api/session-policy/${action}`, signal } = {}) {
  const headers = new Headers({ host: new URL(url).host, origin,
    'content-type': 'application/json', cookie: 'synthetic-native-cookie=private', ...extra });
  for (const name of omit) headers.delete(name);
  return new Request(url, { method, headers, signal, ...(['GET', 'HEAD'].includes(method) ? {}
    : { body: typeof body === 'object' && !(body instanceof Uint8Array) ? JSON.stringify(body) : body }) });
}
function privateResponse(result) {
  assert.equal(result.headers.get('cache-control'), 'private, no-store');
  assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(result.headers.get('vary'), 'Cookie, Origin, Sec-Fetch-Site');
  assert.equal(result.headers.get('access-control-allow-origin'), null);
}

test('staff session transport requires a fixed exact origin and application staff authorizer', () => {
  const { create } = fixture();
  assert.throws(() => create({ origin }));
  for (const value of [origin + '/', origin + '/path', 'file:///tmp', origin + '?test']) {
    assert.throws(() => create({ origin: value, assertStaff: async () => {} }));
  }
});
test('each exact action authorizes current staff and passes only its native cookie and bounded intent', async () => {
  for (const [action, name, body] of [['status', 'readSessionPolicyStatus', undefined],
    ['activity', 'recordSessionActivity', intent], ['lock', 'lockCurrentSignIn', { signInId: intent.signInId }]]) {
    const f = fixture(); const result = await f.handle(request({ action, body }));
    assert.equal(result.status, 200); assert.deepEqual(await result.json(), f.dto); privateResponse(result);
    assert.deepEqual(f.calls, [{ name: 'authorize', cookie: 'synthetic-native-cookie=private' },
      { name, cookie: 'synthetic-native-cookie=private', input: body }]);
  }
});
test('same-origin browser GET works without Origin only with same-origin Fetch Metadata', async () => {
  const f = fixture();
  assert.equal((await f.handle(request({ omit: ['origin'], headers: { 'sec-fetch-site': 'same-origin' } }))).status, 200);
  const denied = fixture(); assert.equal((await denied.handle(request({ omit: ['origin'] }))).status, 403);
  assert.deepEqual(denied.calls, []);
});
test('foreign/missing/null origins, wrong Host, cross-site metadata and ambiguous URLs deny before authorization', async () => {
  for (const attempt of [{ headers: { origin: 'null' } }, { headers: { origin: 'https://foreign.invalid' } },
    { headers: { host: 'foreign.invalid' } }, { headers: { 'sec-fetch-site': 'cross-site' } },
    { url: 'http://foreign.invalid/api/session-policy/status' }, { action: 'activity', omit: ['origin'] }]) {
    const f = fixture(); const result = await f.handle(request(attempt));
    assert.equal(result.status, 403); assert.deepEqual(f.calls, []); privateResponse(result);
  }
  for (const suffix of ['?role=founder', '#fragment']) {
    const f = fixture(); assert.equal((await f.handle(request({ url: `${origin}/api/session-policy/status${suffix}` }))).status, 400);
    assert.deepEqual(f.calls, []);
  }
});
test('unknown routes, wrong methods, form content and encoded bodies cannot dispatch', async () => {
  for (const [attempt, status] of [[{ action: 'unknown' }, 404], [{ method: 'POST' }, 405],
    [{ action: 'activity', method: 'GET' }, 405], [{ action: 'activity', headers: { 'content-type': 'text/plain' } }, 415],
    [{ action: 'activity', headers: { 'content-encoding': 'gzip' } }, 415]]) {
    const f = fixture(); assert.equal((await f.handle(request(attempt))).status, status); assert.deepEqual(f.calls, []);
  }
});
test('role, timestamp, group and proof substitutions or malformed bodies never reach policy services', async () => {
  for (const body of [null, [], {}, { ...intent, role: 'founder' }, { ...intent, now: Date.now() },
    { ...intent, mfaVerified: true }, { signInId: 'not-a-group', revision: intent.revision },
    { ...intent, revision: 1 }, 'not-json', new Uint8Array([0xc3, 0x28]), { padding: 'x'.repeat(2000) }]) {
    const f = fixture(); assert.equal((await f.handle(request({ action: 'activity', body }))).status, 400);
    assert.deepEqual(f.calls, []);
  }
  const f = fixture(); assert.equal((await f.handle(request({ action: 'lock', body: intent }))).status, 400);
  assert.deepEqual(f.calls, []);
});
test('declared oversized and invalid lengths fail independently of streamed body size', async () => {
  for (const length of ['-1', 'invalid', '1025', '999999999999999999999999']) {
    const f = fixture(); assert.equal((await f.handle(request({ action: 'activity', headers: { 'content-length': length } }))).status, 413);
    assert.deepEqual(f.calls, []);
  }
});
test('staff denial and policy failures retain only fixed codes, never private errors', async () => {
  for (const [error, status, code] of [[new APIError('UNAUTHORIZED', { code: 'PRIVATE_SECRET' }), 401, 'SESSION_REQUIRED'],
    [new APIError('FORBIDDEN', { message: 'private taxpayer text' }), 403, 'FORBIDDEN'],
    [new APIError('CONFLICT', { code: 'PRIVATE_SECRET' }), 409, 'SESSION_POLICY_CHANGED'],
    [new Error('private SQL and token'), 503, 'SESSION_POLICY_UNAVAILABLE']]) {
    const f = fixture({ authorize: async () => { throw error; } }); const result = await f.handle(request());
    assert.equal(result.status, status); assert.deepEqual(await result.json(), { code }); assert.equal(f.calls.length, 1);
    privateResponse(result);
  }
});
test('a canceled request cannot reach staff authorization or policy services', async () => {
  const abort = new AbortController(); abort.abort();
  const f = fixture(); assert.equal((await f.handle(request({ signal: abort.signal }))).status, 503);
  assert.deepEqual(f.calls, []);
});
test('a stalled streaming request is canceled within the body deadline before any service runs', async () => {
  let canceled = false;
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')); }, cancel() { canceled = true; } });
  const req = new Request(`${origin}/api/session-policy/activity`, { method: 'POST', headers: {
    host: new URL(origin).host, origin, 'content-type': 'application/json',
  }, body: stream, duplex: 'half' });
  const f = fixture(); const result = await f.handle(req);
  assert.equal(result.status, 400); assert.equal(canceled, true); assert.deepEqual(f.calls, []);
});
