import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { clearTimeout, setTimeout } from 'node:timers';
import { pathToFileURL, URL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { APIError, isAPIError } = await import(pathToFileURL(require.resolve('better-auth/api')));
const { AbortController, Headers, ReadableStream, Request, Uint8Array } = globalThis;
const origin = 'http://localhost:59000';
const files = ['list-handler', 'request'];
const sources = Object.fromEntries(await Promise.all(files.map(async name => [name,
  ts.transpileModule(await readFile(new URL(`../../src/server/tax-filing-cases/${name}.ts`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText,
])));
function evaluate(source, require, timers = { setTimeout, clearTimeout }) {
  const loadedModule = { exports: {} };
  new Function('module', 'exports', 'require', 'setTimeout', 'clearTimeout', source)(
    loadedModule, loadedModule.exports, require, timers.setTimeout, timers.clearTimeout);
  return loadedModule.exports;
}
function fixture({ authorize, identify, service, expireBody = false } = {}) {
  const calls = [];
  const timers = [];
  const recheck = async () => {};
  const body = evaluate(sources.request, name => {
    assert.equal(name, 'server-only'); return {};
  }, { setTimeout(work, delay) {
    timers.push(delay);
    return setTimeout(work, expireBody ? 1 : delay);
  }, clearTimeout });
  const facade = evaluate(sources['list-handler'], name => {
    if (name === 'server-only') return {};
    if (name === 'better-auth/api') return { isAPIError };
    if (name === './request') return body;
    if (name === '../authentication/current-session') return { async resolveCurrentSession(headers) {
      calls.push({ edge: 'identity', cookie: headers.get('cookie') });
      await identify?.();
      return { userId: 'server-viewer', sessionId: 'private-session' };
    } };
    if (name === './case-lists') return { async listTaxFilingCases(headers, input, policy) {
      calls.push({ edge: 'service', cookie: headers.get('cookie'), input, policy });
      if (service) return service(input, policy);
      return { taxFilingCases: [{ id: 'synthetic-case', taxYear: 2026, revision: 2,
        workflowState: 'DRAFT', createdAt: '2026-11-08T01:00:00.000001Z' }], nextCursor: null };
    } };
    assert.fail(`Unexpected list handler dependency ${name}`);
  });
  const options = { origin, recheckResourceAccess: recheck, async assertResourceAccess(headers) {
    calls.push({ edge: 'staff', cookie: headers.get('cookie') });
    await authorize?.(headers);
  } };
  return { calls, timers, recheck, options, create: facade.createCaseListRequestHandler,
    handle: facade.createCaseListRequestHandler(options) };
}
function request({ method = 'POST', body = { scope: 'staff' }, headers: extra = {}, omit = [],
  url = origin + '/api/tax-filing-cases/inbox', signal } = {}) {
  const headers = new Headers({ host: new URL(url).host, origin, 'content-type': 'application/json',
    'sec-fetch-site': 'same-origin', cookie: 'native-session=opaque', ...extra });
  for (const name of omit) headers.delete(name);
  const input = typeof body === 'string' || body instanceof Uint8Array || body instanceof ReadableStream
    ? body : JSON.stringify(body);
  return new Request(url, { method, headers, signal,
    ...(['GET', 'HEAD'].includes(method) ? {} : { body: input, ...(body instanceof ReadableStream ? { duplex: 'half' } : {}) }),
  });
}
function privateResponse(response) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('vary'), 'Cookie, Origin');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
}

test('list factory requires exact origin, a staff guard and a transaction access guard', () => {
  const { create, options } = fixture();
  for (const input of [undefined, null, 'not-a-function']) {
    assert.throws(() => create({ ...options, recheckResourceAccess: input }));
    assert.throws(() => create({ ...options, assertResourceAccess: input }));
  }
  for (const invalid of [origin + '/', origin + '/path', 'file:///tmp', origin + '?role=founder']) {
    assert.throws(() => create({ ...options, origin: invalid }));
  }
});

test('both internal list scopes use server identity and immutable policy with bounded cursor inputs', async () => {
  for (const scope of ['staff', 'manager']) {
    const f = fixture();
    const cursor = { createdAt: '2026-11-08T01:00:00.123456Z', id: 'b2222222-2222-4222-8222-222222222222' };
    const response = await f.handle(request({ body: { scope, cursor, limit: 25 } }));
    assert.equal(response.status, 200);
    const value = await response.json();
    assert.equal(value.viewerUserId, 'server-viewer');
    assert.equal(value.scope, scope);
    assert.equal(value.taxFilingCases.length, 1);
    assert.equal(value.nextCursor, null);
    assert.deepEqual(f.calls.map(call => call.edge), ['staff', 'identity', 'service']);
    assert.ok(f.calls.every(call => call.cookie === 'native-session=opaque'));
    assert.deepEqual(f.calls.at(-1).input, { scope, cursor, limit: 25 });
    assert.equal(f.calls.at(-1).policy.recheckResourceAccess, f.recheck);
    assert.equal(Object.isFrozen(f.calls.at(-1).policy), true);
    assert.doesNotMatch(JSON.stringify(value), /opaque|private-session/);
    privateResponse(response);
  }
});

test('later factory option mutation cannot switch staff or transaction guards', async () => {
  const f = fixture();
  f.options.recheckResourceAccess = async () => assert.fail('guard replaced');
  f.options.assertResourceAccess = async () => assert.fail('staff guard replaced');
  assert.equal((await f.handle(request())).status, 200);
  assert.equal(f.calls.at(-1).policy.recheckResourceAccess, f.recheck);
  assert.equal(f.calls[0].edge, 'staff');
});

test('client/default scopes, actor claims and unknown envelope fields never reach identity or lists', async () => {
  for (const body of [
    {}, { scope: 'client' }, { scope: 'admin' }, { scope: null }, { scope: ['staff'] },
    { scope: 'staff', actorUserId: 'forged' }, { scope: 'manager', viewerUserId: 'forged' },
    { scope: 'staff', role: 'founder' }, { scope: 'staff', input: {} },
    { scope: 'staff', operation: 'list' }, { scope: 'staff', now: 'forged-clock' },
  ]) {
    const f = fixture(); const response = await f.handle(request({ body }));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { code: 'INVALID_REQUEST' });
    assert.deepEqual(f.calls, []);
    privateResponse(response);
  }
});

test('missing/foreign Origin, mismatched Host and cross-site requests fail before body consumption', async () => {
  for (const options of [
    { omit: ['origin'] }, { headers: { origin: 'null' } },
    { headers: { origin: 'https://foreign.invalid' } }, { headers: { host: 'foreign.invalid' } },
    { headers: { 'sec-fetch-site': 'cross-site' } }, { headers: { 'sec-fetch-site': 'none' } },
    { url: 'https://foreign.invalid/api/tax-filing-cases/inbox' },
  ]) {
    const f = fixture(); const input = request(options);
    const response = await f.handle(input);
    assert.equal(response.status, 403);
    assert.equal(input.bodyUsed, false);
    assert.deepEqual(f.calls, []);
    privateResponse(response);
  }
});

test('method, content type/encoding and claimed oversize are rejected before reading or staff work', async () => {
  for (const [options, status] of [
    [{ method: 'GET' }, 405], [{ method: 'DELETE' }, 405],
    [{ headers: { 'content-type': 'text/plain' } }, 415],
    [{ headers: { 'content-type': 'application/x-www-form-urlencoded' } }, 415],
    [{ headers: { 'content-encoding': 'gzip' } }, 415],
    [{ headers: { 'content-length': '4097' } }, 413],
    [{ headers: { 'content-length': '-1' } }, 413],
    [{ headers: { 'content-length': 'not-a-number' } }, 413],
  ]) {
    const f = fixture(); const input = request(options);
    const response = await f.handle(input);
    assert.equal(response.status, status);
    assert.equal(input.bodyUsed, false);
    assert.deepEqual(f.calls, []);
    privateResponse(response);
  }
});

test('JSON, object envelopes, raw UTF-8 and actual body bytes are bounded without Content-Length', async () => {
  for (const body of ['not-json', 'null', '[]', '42', '', new Uint8Array([0xc3, 0x28]),
    JSON.stringify({ scope: 'staff', padding: 'x'.repeat(4096) })]) {
    const f = fixture(); const response = await f.handle(request({ body }));
    assert.equal(response.status, 400);
    assert.deepEqual(f.calls, []);
    privateResponse(response);
  }
  let canceled = false;
  const body = new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array(3000)); controller.enqueue(new Uint8Array(3000));
  }, cancel() { canceled = true; } });
  const f = fixture(); const response = await f.handle(request({ body }));
  assert.equal(response.status, 400);
  assert.equal(canceled, true);
  assert.deepEqual(f.calls, []);
});

test('slow streaming upload has a five-second deadline and cancels before identity work', async () => {
  let canceled = false;
  const body = new ReadableStream({ cancel() { canceled = true; } });
  const f = fixture({ expireBody: true });
  const response = await f.handle(request({ body }));
  assert.equal(response.status, 400);
  assert.deepEqual(f.timers, [5000], 'Only wall-clock waiting is accelerated; the saved deadline remains five seconds');
  assert.equal(canceled, true);
  assert.deepEqual(f.calls, []);
  privateResponse(response);
});

test('a pre-aborted request never runs identity, staff eligibility or list services', async () => {
  const abort = new AbortController(); abort.abort();
  const f = fixture(); const response = await f.handle(request({ signal: abort.signal }));
  assert.equal(response.status, 400);
  assert.deepEqual(f.calls, []);
  privateResponse(response);
});

test('staff, identity and list-service failures expose only fixed safe errors', async () => {
  for (const [error, status, code] of [
    [new APIError('BAD_REQUEST', { code: 'PRIVATE_INPUT' }), 400, 'INVALID_REQUEST'],
    [new APIError('UNAUTHORIZED', { code: 'PRIVATE_NATIVE' }), 401, 'UNAUTHORIZED'],
    [new APIError('FORBIDDEN', { message: 'private eligibility or grants' }), 403, 'FORBIDDEN'],
    [new APIError('CONFLICT', { code: 'PRIVATE_CURSOR' }), 409, 'CONFLICT'],
    [new APIError('TOO_MANY_REQUESTS', { code: 'PRIVATE_LIMITER' }), 429, 'INVALID_REQUEST'],
    [new Error('private SQL and credentials'), 500, 'UNAVAILABLE'],
  ]) for (const edge of ['authorize', 'identify', 'service']) {
    const f = fixture({ [edge]: async () => { throw error; } });
    const response = await f.handle(request());
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { code });
    assert.equal(f.calls.length, edge === 'authorize' ? 1 : edge === 'identify' ? 2 : 3);
    privateResponse(response);
  }
});
