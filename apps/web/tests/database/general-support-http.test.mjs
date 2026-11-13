import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const ts = requireApp('typescript');
const { APIError, isAPIError } = requireApp('better-auth/api');
const { queueMicrotask, setTimeout, clearTimeout, Headers, Request, Response, ReadableStream, AbortController } = globalThis;
const files = ['configuration/authentication-access', 'server/general-support/http-handler',
  'server/general-support/route-handler', 'app/api/general-support/route',
  'server/general-support/guest-handler', 'server/general-support/guest-route-handler',
  'app/api/general-support/guest/route', 'server/general-support/guest-proof',
  'server/general-support/mail-origin',
  'server/mail-worker/wake-relay', 'app/api/mail-worker/wake/route', 'server/mail-worker/admin-status', 'server/staff-workspace/access'];
const sourcePaths = files.map(file => [file, path.join(app, 'src', `${file}.ts`)]);
for (const file of ['config', 'wake']) {
  sourcePaths.push([`mail/${file}`, new URL(`../../../../packages/mail/src/${file}.ts`, import.meta.url)]);
}
const source = new Map(await Promise.all(sourcePaths.map(async ([name, file]) => [name,
  ts.transpileModule(await readFile(file, 'utf8'), {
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

const protectedSettings = ['DATABASE_URL', 'MIGRATION_DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE'];

function transportFixture(profile, environment, immediateDeadline, extraProtectedSettings) {
  const configuration = { ...profiles[profile].env, ...environment };
  for (const key of [...protectedSettings, ...extraProtectedSettings]) {
    Object.defineProperty(configuration, key, { get() { return assert.fail(`Transport must not read ${key}`); } });
  }
  function evaluate(file, require, fetch = globalThis.fetch) {
    const loaded = { exports: {} };
    new Function('module', 'exports', 'require', 'process', 'setTimeout', 'clearTimeout', 'fetch', source.get(file))(
      loaded, loaded.exports, require, { env: configuration }, immediateDeadline ? (callback, delay) => {
        assert.equal(delay, 5000); queueMicrotask(callback); return 0;
      } : setTimeout, immediateDeadline ? () => {} : clearTimeout, fetch);
    return loaded.exports;
  }
  const config = evaluate('configuration/authentication-access', specifier => { assert.equal(specifier, 'node:net'); return { isIP }; });
  return { config, evaluate };
}

describe('Mail origin', () => {
  const { evaluate } = transportFixture('local', {}, false, []);
  const mailConfig = evaluate('mail/config', specifier => assert.fail(`Unexpected mail configuration dependency ${specifier}`));
  const { generalSupportMailOrigin } = evaluate('server/general-support/mail-origin', specifier => {
    if (specifier === 'server-only') return {};
    if (specifier === '@jambo-finance/mail/config') return mailConfig;
    assert.fail(`Mail origin must not load Auth, a database or another dependency: ${specifier}`);
  });

  test('actual mail-origin helper reads only the explicit outbound portal setting', () => {
    for (const origin of ['https://shared-support-portal.example.invalid', 'http://localhost:43001']) {
      const environment = { PUBLIC_APP_ORIGIN: origin };
      for (const key of ['BETTER_AUTH_URL', 'BETTER_AUTH_SECRET', 'DATABASE_URL', 'MAIL_DELIVERY_KEY', 'AWS_PROFILE']) {
        Object.defineProperty(environment, key, { get() { return assert.fail(`Outbound origin must not read ${key}`); } });
      }
      assert.equal(generalSupportMailOrigin(environment), origin);
    }
  });

  test('actual mail-origin helper rejects missing and noncanonical outbound configuration without an Auth fallback', () => {
    for (const PUBLIC_APP_ORIGIN of [undefined, '', 'https://portal.example.invalid/', 'https://portal.example.invalid/support',
      'https://portal.example.invalid?ticket=1', 'https://portal.example.invalid#ticket', 'https://user:password@portal.example.invalid',
      'http://portal.example.invalid', 'file:///private']) {
      assert.throws(() => generalSupportMailOrigin({ PUBLIC_APP_ORIGIN, BETTER_AUTH_URL: 'https://otherwise-valid-auth.example.invalid' }));
    }
  });
});

function requestHandler(entries, profile, { pathname, operation, headers: defaults }) {
  return async (options = {}) => {
    const method = options.method ?? 'POST', spec = profiles[profile];
    const headers = new Headers({ host: new URL(spec.origin).host, origin: spec.origin, 'sec-fetch-site': 'same-origin',
      'content-type': 'application/json', ...defaults, ...spec.forwarding, ...options.headers });
    for (const key of options.omit ?? []) headers.delete(key);
    const body = ['GET', 'HEAD'].includes(method) ? undefined : options.body ?? JSON.stringify({ operation, input: {} });
    const request = new Request(`${options.transport ?? spec.transport}${options.path ?? pathname}`, {
      method, headers, body, signal: options.signal, ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
    });
    return entries[method](request);
  };
}

describe('Signed-in support HTTP', () => {
  // Actual route entries, configured transport, HTTP handler and streamed body
  // reader execute. Recording domain services replace native Auth/database work;
  // their real transactions are exercised separately in the disposable suite.
  function fixture(profile = 'local', { environment = {}, service, privateImportError, immediateDeadline = false } = {}) {
    const { config, evaluate } = transportFixture(profile, environment, immediateDeadline,
      ['AWS_SECRET_ACCESS_KEY']);
    const state = { privateImports: 0, calls: [], canceled: 0 };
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
    const handle = requestHandler(entries, profile, { pathname: '/api/general-support', operation: 'listOwn',
      headers: { cookie: 'synthetic-native-cookie=opaque' } });
    return { state, http, handle };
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
});

describe('Guest support HTTP', () => {
  const operations = ['challenge', 'verify', 'status', 'create', 'read', 'reply', 'reopen', 'close'];
  const required = () => ({ scope: 'general-support-guest', state: 'required', serverNow: '2026-11-09T12:00:00.000Z',
    binding: null, challenge: null, ticketCreated: false });

  // Actual configured transport, public route entry and streamed HTTP handler run.
  // Only the guest service factory is replaced: this pure test never starts a DB,
  // reads private configuration or invokes Auth/mail/provider work.
  function fixture(profile = 'local', { environment = {}, service, privateImportError, immediateDeadline = false } = {}) {
    const { config, evaluate } = transportFixture(profile, environment, immediateDeadline,
      ['GENERAL_SUPPORT_PROOF_KEY', 'MAIL_DELIVERY_KEY']);
    const state = { privateImports: 0, runtimeImports: 0, calls: [], canceled: 0 };
    const services = Object.fromEntries(operations.map(operation => [operation, async (headers, input, context) => {
      state.calls.push({ operation, input, context, cookie: headers.get('cookie'), locale: headers.get('x-jambo-finance-locale') });
      return service ? service(operation, input) : { data: required(), cookie: 'synthetic-guest-cookie=opaque; HttpOnly; Path=/' };
    }]));
    const http = evaluate('server/general-support/guest-handler', specifier => {
      if (specifier === 'server-only') return {};
      if (specifier === 'node:net') return { isIP };
      if (specifier === 'better-auth/api') return { isAPIError };
      assert.fail(`Unexpected guest HTTP dependency ${specifier}`);
    });
    const route = evaluate('server/general-support/guest-route-handler', specifier => {
      if (specifier === 'server-only') return {};
      if (specifier === '@/configuration/authentication-access') return config;
      if (specifier === './guest-handler') { state.privateImports++; return http; }
      if (specifier === './guest-runtime') {
        state.runtimeImports++;
        if (privateImportError) throw new Error('PRIVATE_CONFIGURATION_MUST_NOT_ESCAPE');
        return { createGuestRuntime: async () => services };
      }
      assert.fail(`Unexpected guest route dependency ${specifier}`);
    });
    const entries = evaluate('app/api/general-support/guest/route', specifier => {
      assert.equal(specifier, '@/server/general-support/guest-route-handler'); return route;
    });
    const handle = requestHandler(entries, profile, { pathname: '/api/general-support/guest', operation: 'status',
      headers: { cookie: 'synthetic-guest-cookie=opaque; better-auth.session_token=ignored', 'x-jambo-finance-locale': 'sw' } });
    return { state, http, handle };
  }

  test('guest route uses canonical local/ngrok/deployed transport and keeps the cookie out of JSON', async () => {
    for (const profile of Object.keys(profiles)) {
      const value = fixture(profile), response = await value.handle();
      assert.equal(response.status, 200, profile); assert.equal(value.state.privateImports, 1); assert.equal(value.state.runtimeImports, 1);
      assert.equal(value.state.calls[0].context.origin, profiles[profile].origin);
      assert.equal(value.state.calls[0].context.clientAddress, profile === 'local' ? 'loopback' : profiles[profile].forwarding['x-forwarded-for']);
      assert.equal(value.state.calls[0].locale, 'sw');
      assert.equal(value.state.calls[0].cookie, 'synthetic-guest-cookie=opaque; better-auth.session_token=ignored');
      assert.equal(response.headers.get('set-cookie'), 'synthetic-guest-cookie=opaque; HttpOnly; Path=/');
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(await response.json(), { data: required() });
    }
  });

  test('guest private runtime stays unloaded for unsupported methods/routes/configuration and foreign transport', async () => {
    for (const profile of Object.keys(profiles)) {
      for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']) {
        const value = fixture(profile); assert.equal((await value.handle({ method })).status, 404); assert.equal(value.state.runtimeImports, 0);
      }
      for (const options of [{ path: '/api/general-support/guest/extra' }, { path: '/api/general-support/guest?code=000000' },
        { path: '/api/general-support/guest#fragment' }, { headers: { origin: 'https://foreign.invalid' } },
        { headers: { 'sec-fetch-site': 'cross-site' } }, { headers: { host: 'foreign.invalid' } }, { omit: ['origin'] }]) {
        const value = fixture(profile); assert.equal((await value.handle(options)).status, 404); assert.equal(value.state.runtimeImports, 0);
      }
      const value = fixture(profile, { environment: { BETTER_AUTH_URL: undefined } });
      assert.equal((await value.handle()).status, 404); assert.equal(value.state.privateImports, 0); assert.equal(value.state.runtimeImports, 0);
    }
    const unavailable = fixture('deployed', { privateImportError: true }), response = await unavailable.handle();
    assert.equal(response.status, 503); assert.deepEqual(await response.json(), { code: 'GENERAL_GUEST_UNAVAILABLE' });
  });

  test('all eight guest operations retain exact input and never dispatch an account or recovery operation', async () => {
    for (const operation of operations) {
      const value = fixture(), input = { synthetic: operation }, response = await value.handle({ body: JSON.stringify({ operation, input }) });
      assert.equal(response.status, 200); assert.deepEqual(value.state.calls.map(call => [call.operation, call.input]), [[operation, input]]);
      for (const data of [undefined, {}, { scope: 'account', viewerUserId: 'forged' }]) {
        const invalid = fixture('local', { service: () => ({ data }) });
        assert.equal((await invalid.handle({ body: JSON.stringify({ operation, input: {} }) })).status, 503);
      }
    }
    for (const operation of ['sign-in', 'sign-up', 'recover', 'reset-password', 'listOwn', 'listStaff', '__proto__']) {
      const value = fixture(); assert.equal((await value.handle({ body: JSON.stringify({ operation, input: {} }) })).status, 400);
      assert.equal(value.state.calls.length, 0);
    }
  });

  test('an opted-in guest status keeps its explicit ticket and the private transport', async () => {
    const ticketId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const input = { ticketId, includeThread: true };
    const value = fixture('deployed', { service(operation, received) {
      assert.equal(operation, 'status'); assert.deepEqual(received, input);
      return { data: required() };
    } });
    const response = await value.handle({ body: JSON.stringify({ operation: 'status', input }) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.deepEqual(await response.json(), { data: required() });
    assert.deepEqual(value.state.calls.map(call => call.operation), ['status']);
  });

  test('guest malformed envelopes, UTF8, oversized bodies and unsupported representations never reach proof services', async () => {
    for (const payload of [null, [], {}, { operation: 'status', input: [] }, { operation: 'status', input: {}, nativeUserId: 'forged' }]) {
      const value = fixture(); assert.equal((await value.handle({ body: JSON.stringify(payload) })).status, 400); assert.equal(value.state.calls.length, 0);
    }
    for (const body of ['{invalid', new Uint8Array([0xc3, 0x28]), 'x'.repeat(204801)]) {
      const value = fixture(); assert.equal((await value.handle({ body })).status, 400); assert.equal(value.state.calls.length, 0);
    }
    for (const [headers, status] of [[{ 'content-length': '204801' }, 413], [{ 'content-length': 'bad' }, 413],
      [{ 'content-type': 'text/plain' }, 415], [{ 'content-encoding': 'gzip' }, 415]]) {
      const value = fixture(); assert.equal((await value.handle({ headers })).status, status); assert.equal(value.state.calls.length, 0);
    }
    for (const address of ['', '203.0.113.1, 203.0.113.2', '2001:db8::1%eth0', 'not-an-ip']) {
      const value = fixture('deployed'); assert.notEqual((await value.handle({ headers: { 'x-forwarded-for': address } })).status, 200);
      assert.equal(value.state.calls.length, 0);
    }
  });

  test('guest streamed deadline and request cancellation prevent private service dispatch', async () => {
    const value = fixture('local', { immediateDeadline: true }), stream = new ReadableStream({ cancel() { value.state.canceled++; } });
    assert.equal((await value.handle({ body: stream })).status, 400); assert.equal(value.state.calls.length, 0); assert.ok(value.state.canceled > 0);
    const abort = new AbortController(); abort.abort();
    const canceled = fixture(); assert.equal((await canceled.handle({ signal: abort.signal })).status, 400); assert.equal(canceled.state.calls.length, 0);
  });

  test('guest safe failures preserve current cookie on context rejection and bound rate-limit recovery', async () => {
    for (const [error, status, code] of [[new APIError('FORBIDDEN', { code: 'GENERAL_GUEST_ACCESS_REQUIRED', message: 'SECRET_SQL_TEXT' }), 403, 'GENERAL_GUEST_ACCESS_REQUIRED'],
      [new APIError('CONFLICT', { code: 'GENERAL_GUEST_CONTEXT_CHANGED' }), 409, 'GENERAL_GUEST_CONTEXT_CHANGED'],
      [new APIError('TOO_MANY_REQUESTS', { code: 'GENERAL_GUEST_RATE_LIMITED' }), 429, 'GENERAL_GUEST_RATE_LIMITED'],
      [new APIError('FORBIDDEN', { code: 'NATIVE_ACCOUNT_ERROR' }), 403, 'GENERAL_GUEST_UNAVAILABLE'],
      [new Error('SECRET_SQL_TEXT'), 503, 'GENERAL_GUEST_UNAVAILABLE']]) {
      const value = fixture('local', { service: () => { throw error; } }), response = await value.handle();
      assert.equal(response.status, status); assert.deepEqual(await response.json(), { code });
      assert.equal(response.headers.get('set-cookie'), null); assert.equal(response.headers.get('retry-after'), status === 429 ? '60' : null);
    }
    const value = fixture();
    for (const origin of ['https://foreign.invalid/path', 'http://localhost:3000/', 'file:///private']) {
      assert.throws(() => value.http.createGuestRequestHandler({ origin, services: {} }));
    }
  });
});

describe('Guest proof', () => {
  const loaded = { exports: {} };
  new Function('module', 'exports', 'require', source.get('server/general-support/guest-proof'))(loaded, loaded.exports, specifier => {
    if (specifier === 'server-only') return {};
    if (specifier === '../../database/general-support-access') return {};
    if (specifier === '../../database/general-support') return {};
    if (['node:crypto', 'better-auth/api', 'drizzle-orm'].includes(specifier)) return requireApp(specifier);
    assert.fail(`Unexpected ticket proof dependency ${specifier}`);
  });
  const proof = loaded.exports, key = 'synthetic-general-support-proof-key-32-characters';

  test('proof utilities never use Auth cookies; ticket cookies are host-only and HTTPS protected', () => {
    const nonce = proof.browserNonce();
    assert.match(nonce, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(proof.readBrowserNonce(new Headers({ cookie: 'better-auth.session_token=native-private-value' }), 'https://jambofinance.com'), undefined);
    const cookie = proof.guestCookie('https://jambofinance.com', nonce);
    assert.match(cookie, /^__Host-jambo-finance-general-support=/);
    for (const required of ['Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=1800', 'Secure']) assert.ok(cookie.includes(required));
    assert.ok(!cookie.includes('Domain='));
    assert.equal(proof.readBrowserNonce(new Headers({ cookie }), 'https://jambofinance.com'), nonce);
    const local = proof.guestCookie('http://localhost:3000', nonce);
    assert.ok(!local.startsWith('__Host-')); assert.ok(!local.includes('; Secure')); assert.ok(local.includes('HttpOnly'));
    assert.match(proof.guestCookie('https://jambofinance.com', '', 0), /Max-Age=0/);
    assert.throws(() => proof.readBrowserNonce(new Headers({ cookie: `${cookie}; __Host-jambo-finance-general-support=${proof.browserNonce()}` }),
      'https://jambofinance.com'), error => error.body.code === 'GENERAL_GUEST_BROWSER_REQUIRED');
  });

  test('HMAC domains separate codes, verification retries and hashed budgets', () => {
    const code = proof.proofHmac(key, 'code', 'challenge:123456');
    assert.match(code, /^[a-f0-9]{64}$/); assert.ok(!code.includes('123456'));
    assert.notEqual(code, proof.proofHmac(key, 'attempt', 'challenge:123456'));
    assert.notEqual(code, proof.proofHmac(key, 'code', 'other-challenge:123456'));
    assert.equal(proof.sameDigest(code, code), true); assert.equal(proof.sameDigest(code, 'bad'), false);
    assert.throws(() => proof.proofHmac('short', 'code', '123456'), error => error.statusCode === 503);
  });

  test('database proof clock preserves milliseconds and rejects unusable timestamps', async () => {
    const exact = new Date('2026-11-09T00:00:00.987Z');
    const read = await proof.guestNow({ execute: async () => ({ rows: [{ now: exact }] }) });
    assert.equal(read.getTime(), exact.getTime()); assert.notEqual(read, exact);
    assert.equal((await proof.guestNow({ execute: async () => ({ rows: [{ now: exact.toISOString() }] }) })).getTime(), exact.getTime());
    for (const now of [null, undefined, 'infinity', new Date(Number.NaN)]) {
      await assert.rejects(() => proof.guestNow({ execute: async () => ({ rows: [{ now }] }) }), error => error.body.code === 'GENERAL_GUEST_UNAVAILABLE');
    }
  });

  test('expected proof context is strict and cannot select another ticket/generation', () => {
    const binding = { viewerId: '11111111-1111-4111-8111-111111111111', ticketId: '22222222-2222-4222-8222-222222222222',
      revision: 2, expiresAt: '2026-11-09T00:30:00.000Z' };
    assert.deepEqual(proof.guestExpectedBinding(binding), binding);
    assert.throws(() => proof.guestExpectedBinding({ ...binding, verified: true }), error => error.statusCode === 400);
    assert.throws(() => proof.guestExpectedBinding({ ...binding, revision: 0 }), error => error.statusCode === 400);
    const access = { ...binding, expiresAt: new Date(binding.expiresAt) };
    proof.assertGuestBinding(access, binding);
    for (const changed of [{ ...binding, revision: 3 }, { ...binding, ticketId: binding.viewerId }, { ...binding, expiresAt: '2026-11-09T00:31:00.000Z' }]) {
      assert.throws(() => proof.assertGuestBinding(access, changed), error => error.body.code === 'GENERAL_GUEST_CONTEXT_CHANGED');
    }
  });
});

describe('Mail worker control', () => {
  const profile = profiles.deployed;
  const secret = Buffer.alloc(32, 51).toString('base64');
  const socketPath = '/private/fixture/worker.sock';

  function relayFixture({ armError = false } = {}) {
    const environment = { PUBLIC_APP_ORIGIN: profile.origin, MAIL_WAKE_RELAY_SECRET: secret, MAIL_WAKE_SOCKET_PATH: socketPath };
    const { evaluate, config } = transportFixture('deployed', environment, false, ['MAIL_DELIVERY_KEY', 'AWS_SECRET_ACCESS_KEY']);
    const mailConfig = evaluate('mail/config', specifier => assert.fail(`Unexpected mail configuration dependency ${specifier}`));
    let signed;
    const calls = [];
    const mail = evaluate('mail/wake', specifier => {
      if (specifier === './config.js') return mailConfig;
      if (specifier === 'node:net') return { createConnection() { assert.fail('The HTTP fixture must not dial a socket'); } };
      if (specifier === 'node:crypto' || specifier === 'node:path') return requireApp(specifier);
      assert.fail(`Unexpected mail wake dependency ${specifier}`);
    }, async (url, init) => {
      assert.equal(url.href, `${profile.origin}${mail.mailWakePath}`);
      assert.equal(init.method, 'POST');
      signed = init.headers;
      return new Response(null, { status: 204 });
    });
    const relay = evaluate('server/mail-worker/wake-relay', specifier => {
      if (specifier === 'server-only') return {};
      if (specifier === '@/configuration/authentication-access') return config;
      if (specifier === '@jambo-finance/mail/wake') return {
        ...mail,
        async sendMailWorkerArm(target) {
          calls.push(target);
          if (armError) throw new Error('PRIVATE_SOCKET_ERROR');
        },
      };
      assert.fail(`Unexpected wake relay dependency ${specifier}`);
    });
    const entries = evaluate('app/api/mail-worker/wake/route', specifier => {
      assert.equal(specifier, '@/server/mail-worker/wake-relay');
      return relay;
    });
    return {
      calls,
      async sign() {
        await mail.requestMailWake({ origin: profile.origin, secret });
        return signed;
      },
      handle(signature, { method = 'POST', route = mail.mailWakePath, body, headers = {} } = {}) {
        return entries[method](new Request(`${profile.transport}${route}`, {
          method, body, headers: { host: new URL(profile.origin).host, ...profile.forwarding, ...signature, ...headers },
        }));
      },
    };
  }

  test('the deployed proxy route accepts one signed empty arm and rejects a replay', async () => {
    const value = relayFixture(), signed = await value.sign();
    const response = await value.handle(signed, { body: '' });
    assert.equal(response.status, 204);
    assert.equal(await response.text(), '');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal((await value.handle(signed)).status, 404);
    assert.deepEqual(value.calls, [socketPath]);
  });

  test('invalid relay requests never arm the worker and a valid socket failure has a fixed response', async () => {
    const value = relayFixture(), signed = await value.sign();
    const rejected = [
      {},
      { ...signed, 'x-mail-wake-signature': '0'.repeat(64) },
      { ...signed, 'x-mail-wake-time': '1000000000000' },
    ];
    for (const signature of rejected) assert.equal((await value.handle(signature)).status, 404);
    for (const options of [
      { body: '{}' }, { method: 'GET' }, { method: 'OPTIONS' }, { route: '/api/mail-worker/wake?other=1' },
      { headers: { origin: 'https://foreign.invalid' } }, { headers: { 'sec-fetch-site': 'cross-site' } },
    ]) assert.equal((await value.handle(signed, options)).status, 404);
    assert.deepEqual(value.calls, []);

    const unavailable = relayFixture({ armError: true });
    const response = await unavailable.handle(await unavailable.sign());
    assert.equal(response.status, 503);
    assert.equal(await response.text(), '');
    assert.deepEqual(unavailable.calls, [socketPath]);
  });

  function adminFixture({ userId, role = 'admin', revokeOnRead = false }) {
    const { evaluate } = transportFixture('deployed', { MAIL_WAKE_SOCKET_PATH: socketPath }, false, ['MAIL_DELIVERY_KEY']);
    const user = { id: Symbol() }, workspaceMembership = { userId: Symbol() };
    const membership = { role, state: 'active' }, reads = [];
    const transaction = {
      async execute() {},
      select() {
        return { from: table => ({ where: () => ({ async for(mode) {
          assert.equal(mode, 'share');
          return table === workspaceMembership ? [membership] : [];
        } }) }) };
      },
    };
    const access = evaluate('server/staff-workspace/access', specifier => {
      switch (specifier) {
        case 'server-only': return {};
        case 'better-auth/api': return { isAPIError };
        case 'drizzle-orm': return { eq() {}, sql() {} };
        case '../../database/authentication': return { user };
        case '../../database/audit-events': return {};
        case '../../database/staff-workspace': return { workspaceMembership };
        case '../../database/staff-access':
        case '../staff-session/policy-selection':
        case '../general-support/capabilities': return {};
        case '../authentication/current-session': return {
          async resolveCurrentSession(headers) {
            assert.equal(headers.get('cookie'), `synthetic=${userId}`);
            return { userId };
          },
        };
        case '../authentication/session-access': return {
          async recheckSessionAccess(db, binding) {
            assert.equal(db, transaction); assert.equal(binding.userId, userId);
            return { policy: role };
          },
        };
        case '../staff-session/founder-evidence': return { async hasRetainedFounderEvidence() { return role === 'admin'; } };
        case '../database': return { getDatabase: () => ({ transaction: work => work(transaction) }) };
        case './validation': return { fail(code, status = 'FORBIDDEN') { throw new APIError(status, { code }); } };
        default: assert.fail(`Unexpected Workspace dependency ${specifier}`);
      }
    });
    const snapshot = { phase: 'idle', concurrency: 2, sendStartsPerSecond: 1,
      observedAt: null, queuedCount: null, oldestQueuedAt: null, nextDueAt: null, lastOutcome: null };
    const status = evaluate('server/mail-worker/admin-status', specifier => {
      if (specifier === 'server-only') return {};
      if (specifier === '../staff-workspace/access') return access;
      if (specifier === '@jambo-finance/mail/wake') return {
        async readMailWorkerSnapshot(target) {
          reads.push(target);
          if (revokeOnRead) membership.state = 'revoked';
          return snapshot;
        },
      };
      assert.fail(`Unexpected Admin status dependency ${specifier}`);
    });
    return { snapshot, reads, read: () => status.readAdminMailWorkerStatus(new Headers({ cookie: `synthetic=${userId}` })) };
  }

  test('both current Admins may read, while ordinary Staff or a revocation during the read cannot receive the snapshot', async () => {
    for (const userId of ['first-admin', 'second-admin']) {
      const value = adminFixture({ userId });
      assert.deepEqual(await value.read(), value.snapshot);
      assert.deepEqual(value.reads, [socketPath]);
    }
    const staff = adminFixture({ userId: 'ordinary-staff', role: 'staff' });
    await assert.rejects(staff.read, error => error.body.code === 'WORKSPACE_ADMIN_REQUIRED');
    assert.deepEqual(staff.reads, []);

    const revoked = adminFixture({ userId: 'revoked-admin', revokeOnRead: true });
    await assert.rejects(revoked.read, error => error.body.code === 'WORKSPACE_REQUIRED');
    assert.deepEqual(revoked.reads, [socketPath]);
  });
});
