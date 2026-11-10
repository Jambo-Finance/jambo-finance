import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const ts = requireApp('typescript');
const { APIError, isAPIError } = requireApp('better-auth/api');
const { queueMicrotask, setTimeout, clearTimeout, Headers, Request, ReadableStream, AbortController } = globalThis;
const files = ['configuration/authentication-access', 'server/general-support/http-handler',
  'server/general-support/route-handler', 'app/api/general-support/route'];
const source = new Map(await Promise.all(files.map(async file => [file,
  ts.transpileModule(await readFile(path.join(app, 'src', `${file}.ts`), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText])));
const profiles = {
  local: { origin: 'http://localhost:3000', transport: 'http://localhost:3000', env: {
    NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: 'http://localhost:3000',
  }, forwarding: {} },
  ngrok: { origin: 'https://support-fixture.ngrok-free.dev', transport: 'https://localhost:3000', env: {
    NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: 'https://support-fixture.ngrok-free.dev',
    JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: 'http://localhost:3000',
  }, forwarding: { 'x-forwarded-host': 'support-fixture.ngrok-free.dev', 'x-forwarded-proto': 'https',
    'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::19' } },
  deployed: { origin: 'https://jambofinance.com', transport: 'http://0.0.0.0:3000', env: {
    NODE_ENV: 'production', BETTER_AUTH_URL: 'https://jambofinance.com', HOSTNAME: '0.0.0.0', PORT: '3000',
  }, forwarding: { 'x-forwarded-host': 'jambofinance.com', 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
    'x-forwarded-for': '203.0.113.19', 'x-real-ip': '203.0.113.19' } },
};

// Actual route entries, configured transport, HTTP handler and streamed body
// reader execute. Recording domain services replace native Auth/database work;
// their real transactions are exercised separately in the disposable suite.
function fixture(profile = 'local', { environment = {}, service, privateImportError, immediateDeadline = false } = {}) {
  const configuration = { ...profiles[profile].env, ...environment };
  for (const key of ['DATABASE_URL', 'MIGRATION_DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE', 'AWS_SECRET_ACCESS_KEY']) {
    Object.defineProperty(configuration, key, { get() { return assert.fail(`Transport must not read ${key}`); } });
  }
  const state = { privateImports: 0, calls: [], canceled: 0 };
  function evaluate(file, require) {
    const loaded = { exports: {} };
    new Function('module', 'exports', 'require', 'process', 'setTimeout', 'clearTimeout', source.get(file))(
      loaded, loaded.exports, require, { env: configuration }, immediateDeadline ? (callback, delay) => {
        assert.equal(delay, 5000); queueMicrotask(callback); return 0;
      } : setTimeout, immediateDeadline ? () => {} : clearTimeout);
    return loaded.exports;
  }
  const config = evaluate('configuration/authentication-access', specifier => { assert.equal(specifier, 'node:net'); return { isIP }; });
  const methods = ['createTicket', 'listOwnTickets', 'listStaffTickets', 'readTicket', 'readStaffTicket', 'replyAsRequester',
    'replyAsStaff', 'assignTicket', 'resolveTicket', 'reopenTicket', 'listAssignableStaff', 'listAccess', 'setAccess'];
  const services = Object.fromEntries(methods.map(method => [method, async (headers, input) => {
    state.calls.push({ method, input, cookie: headers.get('cookie') });
    return service ? service(method, input) : { viewerUserId: 'native-viewer', viewerSessionId: 'native-session', method };
  }]));
  const http = evaluate('server/general-support/http-handler', specifier => {
    if (specifier === 'server-only') return {};
    if (specifier === 'better-auth/api') return { isAPIError };
    if (specifier === './tickets') return { createGeneralSupportServices: () => services };
    assert.fail(`Unexpected HTTP dependency ${specifier}`);
  });
  const route = evaluate('server/general-support/route-handler', specifier => {
    if (specifier === 'server-only') return {};
    if (specifier === '@/configuration/authentication-access') return config;
    if (specifier === './http-handler') {
      state.privateImports++;
      if (privateImportError) throw new Error('PRIVATE_CONFIGURATION_MUST_NOT_ESCAPE');
      return http;
    }
    assert.fail(`Unexpected route dependency ${specifier}`);
  });
  const entries = evaluate('app/api/general-support/route', specifier => {
    assert.equal(specifier, '@/server/general-support/route-handler'); return route;
  });
  return { state, entries, http, async handle(options = {}) {
    const method = options.method ?? 'POST', spec = profiles[profile];
    const headers = new Headers({ host: new URL(spec.origin).host, origin: spec.origin, 'sec-fetch-site': 'same-origin',
      'content-type': 'application/json', cookie: 'synthetic-native-cookie=opaque', ...spec.forwarding, ...options.headers });
    for (const key of options.omit ?? []) headers.delete(key);
    const body = ['GET', 'HEAD'].includes(method) ? undefined : options.body ?? JSON.stringify({ operation: 'listOwn', input: {} });
    const request = new Request(`${options.transport ?? spec.transport}${options.path ?? '/api/general-support'}`, {
      method, headers, body, signal: options.signal, ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
    });
    return entries[method](request);
  } };
}

test('real route canonicalizes local/ngrok/deployed transport and preserves the request cookie', async () => {
  for (const profile of Object.keys(profiles)) {
    const value = fixture(profile), response = await value.handle();
    assert.equal(response.status, 200, profile); assert.equal(value.state.privateImports, 1);
    assert.equal(value.state.calls[0].cookie, 'synthetic-native-cookie=opaque');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await response.json()).data.viewerUserId, 'native-viewer');
  }
});

test('unselected methods/paths, invalid configuration and cross-site transport close before private service import', async () => {
  for (const profile of Object.keys(profiles)) {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']) {
      const value = fixture(profile); assert.equal((await value.handle({ method })).status, 404); assert.equal(value.state.privateImports, 0);
    }
    for (const options of [{ path: '/api/general-support/extra' }, { path: '/api/general-support?private=yes' },
      { path: '/api/general-support#fragment' }, { headers: { origin: 'https://foreign.invalid' } },
      { headers: { 'sec-fetch-site': 'cross-site' } }, { headers: { host: 'foreign.invalid' } }, { omit: ['origin'] }]) {
      const value = fixture(profile); assert.equal((await value.handle(options)).status, 404); assert.equal(value.state.privateImports, 0);
    }
    const unavailable = fixture(profile, { environment: { BETTER_AUTH_URL: undefined } });
    assert.equal((await unavailable.handle()).status, 404); assert.equal(unavailable.state.privateImports, 0);
  }
  const value = fixture('deployed', { privateImportError: true }), response = await value.handle();
  assert.equal(response.status, 503); assert.ok(!(await response.text()).includes('PRIVATE_CONFIGURATION'));
});

test('every public operation delegates only its selected input and requires viewer-bound service output', async () => {
  const reference = fixture();
  for (const [operation, method] of Object.entries(reference.http.generalSupportOperations)) {
    const input = { synthetic: operation }, value = fixture();
    const response = await value.handle({ body: JSON.stringify({ operation, input }) });
    assert.equal(response.status, 200); assert.deepEqual(value.state.calls.map(call => [call.method, call.input]), [[method, input]]);
    const data = (await response.json()).data;
    assert.equal(data.viewerUserId, 'native-viewer'); assert.equal(data.viewerSessionId, 'native-session');
    for (const unbound of [{}, { viewerUserId: 'native-viewer' }, { viewerSessionId: 'native-session' },
      { viewerUserId: '', viewerSessionId: 'native-session' }]) {
      const closed = fixture('local', { service: () => unbound });
      assert.equal((await closed.handle({ body: JSON.stringify({ operation, input: {} }) })).status, 503);
    }
  }
});

test('guest operations, forged envelopes, malformed JSON/UTF8 and excessive streamed bodies do not dispatch', async () => {
  for (const payload of [null, [], {}, { operation: 'createGuest', input: {} }, { operation: '__proto__', input: {} },
    { operation: 'listOwn', input: [] }, { operation: 'listOwn', input: {}, actorUserId: 'forged' }]) {
    const value = fixture(); assert.equal((await value.handle({ body: JSON.stringify(payload) })).status, 400); assert.equal(value.state.calls.length, 0);
  }
  for (const body of ['{invalid', new Uint8Array([0xc3, 0x28]), 'x'.repeat(204801)]) {
    const value = fixture(); assert.equal((await value.handle({ body })).status, 400); assert.equal(value.state.calls.length, 0);
  }
  for (const [headers, status] of [[{ 'content-length': '204801' }, 413], [{ 'content-length': 'bad' }, 413],
    [{ 'content-type': 'text/plain' }, 415], [{ 'content-encoding': 'gzip' }, 415]]) {
    const value = fixture(); assert.equal((await value.handle({ headers })).status, status); assert.equal(value.state.calls.length, 0);
  }
});

test('stalled bodies use the actual five-second policy and cancel without domain work', async () => {
  const value = fixture('local', { immediateDeadline: true });
  const stream = new ReadableStream({ cancel() { value.state.canceled++; } });
  assert.equal((await value.handle({ body: stream })).status, 400);
  assert.equal(value.state.calls.length, 0); assert.ok(value.state.canceled > 0);
});

test('canceled requests never dispatch and service failures expose safe codes only', async () => {
  const abort = new AbortController(); abort.abort();
  const canceled = fixture(); assert.equal((await canceled.handle({ signal: abort.signal })).status, 400);
  assert.equal(canceled.state.calls.length, 0);
  for (const [error, status, code] of [[new APIError('FORBIDDEN', { code: 'GENERAL_SUPPORT_ACCESS_DENIED', message: 'SECRET_SQL_TEXT' }), 403, 'GENERAL_SUPPORT_ACCESS_DENIED'],
    [new APIError('CONFLICT', { code: 'REQUEST_KEY_REUSED' }), 409, 'REQUEST_KEY_REUSED'],
    [new Error('SECRET_SQL_TEXT'), 503, 'GENERAL_SUPPORT_UNAVAILABLE']]) {
    const value = fixture('local', { service: () => { throw error; } });
    const response = await value.handle(); assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { code });
  }
  const value = fixture();
  for (const origin of ['https://foreign.invalid/path', 'http://localhost:3000/', 'file:///private']) {
    assert.throws(() => value.http.createGeneralSupportRequestHandler({ origin }));
  }
});
