import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const typescript = requireApp('typescript');
const { APIError, isAPIError } = await import(pathToFileURL(requireApp.resolve('better-auth/api')));
const { AbortController, Headers, Request } = globalThis;
const methods = ['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'];
const operations = { status: 'GET', activity: 'POST', lock: 'POST' };
const intent = {
  signInId: '8d131288-6962-4f4c-a7ea-37c09bc06ead',
  revision: 'c88f88c5-2bc2-4763-8f27-d0137b9cdfa3',
};
const localOrigin = 'http://localhost:3000';
const tunnelOrigin = 'https://nondistortive-aleah-unsafely.ngrok-free.dev';
const publicOrigin = 'https://jambofinance.com';
const profiles = {
  local: { origin: localOrigin, transportOrigin: localOrigin, environment: {
    NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: localOrigin,
  }, forwarding: {} },
  ngrok: { origin: tunnelOrigin, transportOrigin: 'https://localhost:3000', environment: {
    NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: tunnelOrigin,
    JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: localOrigin,
  }, forwarding: {
    'x-forwarded-host': new URL(tunnelOrigin).host, 'x-forwarded-proto': 'https',
    'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::8',
  } },
  deployed: { origin: publicOrigin, transportOrigin: 'http://0.0.0.0:3000', environment: {
    NODE_ENV: 'production', BETTER_AUTH_URL: publicOrigin, HOSTNAME: '0.0.0.0', PORT: '3000',
  }, forwarding: {
    'x-forwarded-host': new URL(publicOrigin).host, 'x-forwarded-proto': 'https',
    'x-forwarded-port': '443', 'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8',
  } },
};
const filenames = [
  'src/configuration/authentication-access.ts',
  'src/server/staff-session/route-handler.ts',
  'src/server/staff-session/http-handler.ts',
  ...Object.keys(operations).map(action => `src/app/api/session-policy/${action}/route.ts`),
  'src/server/authentication/session-policy-handler.ts',
];
const sources = await Promise.all(filenames.map(async filename => typescript.transpileModule(
  await readFile(path.join(app, filename), 'utf8'), {
    compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
  },
).outputText));

function evaluate(source, environment, require) {
  const loaded = { exports: {} };
  new Function('module', 'exports', 'process', 'require', source)(loaded, loaded.exports, { env: environment }, require);
  return loaded.exports;
}

// Execute the saved route, origin checker and HTTP facade. Only the staff and
// policy-service edges are replaced: no Auth instance, database or network opens.
function fixture(profile = 'local', { environment = {}, authorize, service, runtimeError, factoryError } = {}) {
  const configuration = { ...profiles[profile].environment, ...environment };
  for (const name of ['DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE', 'AWS_REGION']) {
    Object.defineProperty(configuration, name, { get() { return assert.fail(`${name} must not be read by route admission.`); } });
  }
  const state = { runtimeImports: [], requests: [], factories: [], calls: [] };
  const status = { state: 'active', policy: 'staff', reason: null,
    signInId: intent.signInId, revision: intent.revision, serverNow: '2026-11-08T04:00:00.000Z',
    warningAt: '2026-11-08T04:04:00.000Z', idleExpiresAt: '2026-11-08T04:05:00.000Z',
    absoluteExpiresAt: '2026-11-08T12:00:00.000Z' };
  const boundary = evaluate(sources[0], configuration, name => {
    assert.equal(name, 'node:net'); return { isIP };
  });
  const policyServices = Object.fromEntries([
    'readSessionPolicyStatus', 'recordSessionActivity', 'lockCurrentSignIn',
  ].map(name => [name, async (headers, input) => {
    state.calls.push({ name, cookie: headers.get('cookie'), input });
    return service ? service(name, input) : status;
  }]));
  const sessionTransport = evaluate(sources.at(-1), configuration, name => {
    if (name === 'server-only') return {};
    if (name === 'better-auth/api') return { isAPIError };
    assert.fail(`Unexpected session transport dependency: ${name}`);
  });
  const facade = evaluate(sources[2], configuration, name => {
    if (name === 'server-only') return {};
    if (name === 'better-auth/api') return { isAPIError };
    if (name === '../authentication/session-access') return policyServices;
    if (name === '../authentication/session-policy-handler') return sessionTransport;
    assert.fail(`Unexpected facade dependency: ${name}`);
  });
  const staffAuthorizer = async headers => {
    state.calls.push({ name: 'assertCurrentSupportStaff', cookie: headers.get('cookie') });
    if (authorize) await authorize(headers);
  };
  const dispatcher = evaluate(sources[1], configuration, name => {
    if (name === 'server-only') return {};
    if (name === '@/configuration/authentication-access') return boundary;
    if (name === './http-handler') {
      state.runtimeImports.push(name);
      if (runtimeError) throw runtimeError;
      return { createStaffSessionRequestHandler(options) {
        if (factoryError) throw factoryError;
        assert.equal(options.assertStaff, staffAuthorizer);
        state.factories.push({ origin: options.origin });
        const handle = facade.createStaffSessionRequestHandler(options);
        return request => { state.requests.push(request); return handle(request); };
      } };
    }
    if (name === './support-eligibility') {
      state.runtimeImports.push(name);
      return { assertCurrentSupportStaff: staffAuthorizer };
    }
    assert.fail(`Unexpected dispatcher dependency: ${name}`);
  });
  const routes = Object.fromEntries(Object.keys(operations).map((action, index) => [action,
    evaluate(sources[index + 3], configuration, name => {
      assert.equal(name, '@/server/staff-session/route-handler'); return dispatcher;
    }),
  ]));
  return { routes, dispatcher, state, status };
}

function request(profile, action = 'status', options = {}) {
  const selected = profiles[profile];
  const method = options.method ?? operations[action] ?? 'GET';
  const pathname = options.pathname ?? `/api/session-policy/${action}`;
  const headers = new Headers({
    host: new URL(selected.origin).host, 'sec-fetch-site': 'same-origin',
    cookie: 'synthetic-native-session=opaque', ...selected.forwarding,
    ...(!['GET', 'HEAD'].includes(method) ? { origin: selected.origin, 'content-type': 'application/json' } : {}),
    ...options.headers,
  });
  for (const name of options.omit ?? []) headers.delete(name);
  const body = options.body === undefined ? action === 'lock' ? { signInId: intent.signInId } : intent : options.body;
  return new Request(`${selected.transportOrigin}${pathname}`, { method, headers, signal: options.signal,
    ...(!['GET', 'HEAD'].includes(method) ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

function privateResponse(response) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
}

for (const profile of Object.keys(profiles)) {
  test(`${profile}: the three saved route files dispatch to current staff and the existing policy services`, async () => {
    for (const [action, method] of Object.entries(operations)) {
      const { routes, state, status } = fixture(profile);
      const input = request(profile, action);
      const originalUrl = input.url;
      const response = await routes[action][method](input);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), status);
      privateResponse(response);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('vary'), 'Cookie, Origin, Sec-Fetch-Site');
      assert.deepEqual(state.runtimeImports.sort(), ['./http-handler', './support-eligibility']);
      assert.deepEqual(state.factories, [{ origin: profiles[profile].origin }]);
      const [delivered] = state.requests;
      assert.equal(delivered.url, `${profiles[profile].origin}/api/session-policy/${action}`);
      assert.equal(delivered.method, method);
      assert.equal(delivered.headers.get('cookie'), 'synthetic-native-session=opaque');
      assert.equal(input.url, originalUrl);
      assert.deepEqual(state.calls, [
        { name: 'assertCurrentSupportStaff', cookie: 'synthetic-native-session=opaque' },
        { name: action === 'status' ? 'readSessionPolicyStatus' : action === 'activity' ? 'recordSessionActivity' : 'lockCurrentSignIn',
          cookie: 'synthetic-native-session=opaque', input: action === 'status' ? undefined
            : action === 'activity' ? intent : { signInId: intent.signInId } },
      ]);
      assert.equal(routes[action].runtime, 'nodejs');
      assert.equal(routes[action].dynamic, 'force-dynamic');
    }
  });

  test(`${profile}: unsupported methods and paths stay closed before runtime imports or body consumption`, async () => {
    for (const [action, method] of Object.entries(operations)) {
      const { routes, state } = fixture(profile);
      for (const unsupported of methods.filter(value => value !== method)) {
        const input = request(profile, action, { method: unsupported });
        const response = await routes[action][unsupported](input);
        assert.equal(response.status, 404);
        privateResponse(response);
        assert.equal(input.bodyUsed, false);
      }
      const input = request(profile, action, { pathname: '/api/session-policy/unlock' });
      assert.equal((await routes[action][method](input)).status, 404);
      assert.equal(input.bodyUsed, false);
      assert.deepEqual(state.runtimeImports, []);
      assert.deepEqual(state.calls, []);
    }
  });

  test(`${profile}: wrong Host, Origin or Fetch Metadata never imports session services`, async () => {
    for (const action of Object.keys(operations)) for (const headers of [
      { host: 'foreign.invalid' }, { origin: 'https://foreign.invalid' }, { origin: 'null' },
      { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'none' },
    ]) {
      const { routes, state } = fixture(profile);
      const input = request(profile, action, { headers });
      const response = await routes[action][operations[action]](input);
      assert.equal(response.status, 404);
      privateResponse(response);
      assert.equal(input.bodyUsed, false);
      assert.deepEqual(state.runtimeImports, []);
      assert.deepEqual(state.calls, []);
    }
    for (const action of ['activity', 'lock']) {
      const { routes, state } = fixture(profile);
      const input = request(profile, action, { omit: ['origin'] });
      assert.equal((await routes[action].POST(input)).status, 404);
      assert.equal(input.bodyUsed, false);
      assert.deepEqual(state.runtimeImports, []);
    }
  });
}

test('missing/disabled/invalid instance configuration rejects without reading any private setting', async () => {
  for (const [profile, environment] of [
    ['local', { BETTER_AUTH_URL: undefined }], ['local', { JAMBO_LOCAL_AUTH_ENABLED: 'false' }],
    ['local', { NODE_ENV: 'production' }], ['ngrok', { JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: undefined }],
    ['ngrok', { JAMBO_LOCAL_AUTH_ENABLED: undefined }], ['deployed', { BETTER_AUTH_URL: 'http://jambofinance.com' }],
    ['deployed', { PORT: 'not-a-port' }], ['deployed', { BETTER_AUTH_URL: 'https://jambofinance.com/' }],
  ]) {
    const { routes, state } = fixture(profile, { environment });
    for (const [action, method] of Object.entries(operations)) {
      const input = request(profile, action);
      assert.equal((await routes[action][method](input)).status, 404);
      assert.equal(input.bodyUsed, false);
    }
    assert.deepEqual(state.runtimeImports, []);
  }
});

test('forged forwarding combinations cannot be normalized into an admitted resource request', async () => {
  for (const [profile, attempts] of [
    ['local', [{ 'x-forwarded-for': '203.0.113.8' }, { 'x-forwarded-proto': 'https' }, { forwarded: 'host=localhost:3000' }]],
    ['ngrok', [{ 'x-forwarded-host': 'foreign.ngrok-free.dev' }, { 'x-forwarded-port': '443' },
      { 'x-forwarded-proto': 'http' }, { 'x-forwarded-for': '127.0.0.1,2001:db8::8' }, { 'x-real-ip': '203.0.113.1' }]],
    ['deployed', [{ 'x-forwarded-host': 'www.jambofinance.com' }, { 'x-forwarded-port': '3000' },
      { 'x-forwarded-proto': 'http' }, { 'x-forwarded-for': '203.0.113.8,203.0.113.9' },
      { 'x-real-ip': '203.0.113.9' }, { 'cf-connecting-ip': '203.0.113.8' }, { 'true-client-ip': '203.0.113.8' }]],
  ]) for (const headers of attempts) {
    const { routes, state } = fixture(profile);
    const input = request(profile, 'activity', { headers });
    assert.equal((await routes.activity.POST(input)).status, 404);
    assert.equal(input.bodyUsed, false);
    assert.deepEqual(state.runtimeImports, []);
  }
});

test('status reads require same-origin evidence through Origin or Fetch Metadata', async () => {
  for (const profile of Object.keys(profiles)) {
    const denied = fixture(profile);
    assert.equal((await denied.routes.status.GET(request(profile, 'status', { omit: ['sec-fetch-site'] }))).status, 404);
    assert.deepEqual(denied.state.runtimeImports, []);
    const allowed = fixture(profile);
    assert.equal((await allowed.routes.status.GET(request(profile, 'status', {
      omit: ['sec-fetch-site'], headers: { origin: profiles[profile].origin },
    }))).status, 200);
  }
});

test('canonicalization preserves the native request abort signal without copying credentials into DTOs', async () => {
  for (const profile of ['ngrok', 'deployed']) {
    const { routes, state } = fixture(profile);
    const abort = new AbortController();
    assert.equal((await routes.activity.POST(request(profile, 'activity', { signal: abort.signal }))).status, 200);
    const [delivered] = state.requests;
    assert.equal(delivered.signal.aborted, false);
    abort.abort();
    assert.equal(delivered.signal.aborted, true);
  }
});

test('the real facade bounds JSON and rejects browser role, timestamp and proof substitutions', async () => {
  for (const [options, expectedStatus] of [
    [{ body: { ...intent, role: 'founder' } }, 400], [{ body: { ...intent, now: Date.now() } }, 400],
    [{ body: { ...intent, mfaVerified: true } }, 400], [{ body: { ...intent, revision: 'old-revision' } }, 400],
    [{ body: 'not-json' }, 400], [{ body: { padding: 'x'.repeat(2048) } }, 400],
    [{ headers: { 'content-length': '1025' } }, 413], [{ headers: { 'content-encoding': 'gzip' } }, 415],
    [{ headers: { 'content-type': 'text/plain' } }, 415],
  ]) {
    const { routes, state } = fixture();
    const response = await routes.activity.POST(request('local', 'activity', options));
    assert.equal(response.status, expectedStatus);
    assert.deepEqual(await response.json(), { code: 'INVALID_REQUEST' });
    assert.deepEqual(state.calls, []);
    privateResponse(response);
  }
});

test('staff denial and stale policy failures expose only fixed safe status codes', async () => {
  for (const [error, status, code] of [
    [new APIError('UNAUTHORIZED', { code: 'PRIVATE_NATIVE_DETAIL' }), 401, 'SESSION_REQUIRED'],
    [new APIError('FORBIDDEN', { message: 'private staff record' }), 403, 'FORBIDDEN'],
    [new APIError('CONFLICT', { code: 'PRIVATE_REVISION_DETAIL' }), 409, 'SESSION_POLICY_CHANGED'],
    [new Error('private SQL and credentials'), 503, 'SESSION_POLICY_UNAVAILABLE'],
  ]) {
    const { routes, state } = fixture('deployed', { authorize: async () => { throw error; } });
    const response = await routes.status.GET(request('deployed'));
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { code });
    assert.equal(state.calls.length, 1);
    privateResponse(response);
  }
  const stale = fixture('ngrok', { service: async () => {
    throw new APIError('CONFLICT', { message: 'private old revision' });
  } });
  const response = await stale.routes.activity.POST(request('ngrok', 'activity'));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { code: 'SESSION_POLICY_CHANGED' });
  assert.deepEqual(stale.state.calls.at(-1).input, intent);
  privateResponse(response);
});

test('queries and fragment substitutions cannot reach staff authorization or policy services', async () => {
  for (const pathname of ['/api/session-policy/status?role=founder', '/api/session-policy/status#private']) {
    const { routes, state } = fixture();
    const response = await routes.status.GET(request('local', 'status', { pathname }));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { code: 'INVALID_REQUEST' });
    assert.deepEqual(state.calls, []);
  }
});

test('a pre-aborted admitted request stays unavailable and never runs staff or policy services', async () => {
  const { routes, state } = fixture('deployed');
  const abort = new AbortController(); abort.abort();
  const response = await routes.status.GET(request('deployed', 'status', { signal: abort.signal }));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { code: 'SESSION_POLICY_UNAVAILABLE' });
  assert.deepEqual(state.calls, []);
  privateResponse(response);
});

test('lazy import and handler initialization failures return a fixed unavailable response', async () => {
  for (const failure of [
    { runtimeError: new Error('private module initialization and credentials') },
    { factoryError: new Error('private handler initialization and SQL') },
  ]) {
    const { routes, state } = fixture('deployed', failure);
    const response = await routes.status.GET(request('deployed'));
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { code: 'SESSION_POLICY_UNAVAILABLE' });
    privateResponse(response);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('vary'), 'Cookie, Origin, Sec-Fetch-Site');
    assert.deepEqual(state.calls, []);
    assert.deepEqual(state.requests, []);
  }
});
