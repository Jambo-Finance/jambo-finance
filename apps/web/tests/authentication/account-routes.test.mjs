import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import test from 'node:test';
import { URL } from 'node:url';

const require = createRequire(import.meta.url), ts = require('typescript');
const { APIError, isAPIError } = require('better-auth/api');
const { AbortController, Headers, Request } = globalThis;
const methods = ['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'];
const operations = { profile: 'GET', 'session/status': 'GET', 'session/activity': 'POST', 'session/lock': 'POST' };
const intent = { signInId: 'a17de81b-2162-4123-aa62-a6f1d36831b3', revision: '496833db-64c4-4e41-9308-73db35153d06' };
const localOrigin = 'http://localhost:3000', tunnelOrigin = 'https://nondistortive-aleah-unsafely.ngrok-free.dev';
const profiles = {
  local: { origin: localOrigin, transport: localOrigin, settings: {
    NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: localOrigin,
  }, forwarding: {} },
  ngrok: { origin: tunnelOrigin, transport: 'https://localhost:3000', settings: {
    NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: tunnelOrigin,
    JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: localOrigin,
  }, forwarding: { 'x-forwarded-host': new URL(tunnelOrigin).host, 'x-forwarded-proto': 'https',
    'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::8' } },
  deployed: { origin: 'https://jambofinance.com', transport: 'http://0.0.0.0:3000', settings: {
    NODE_ENV: 'production', BETTER_AUTH_URL: 'https://jambofinance.com', HOSTNAME: '0.0.0.0', PORT: '3000',
  }, forwarding: { 'x-forwarded-host': 'jambofinance.com', 'x-forwarded-proto': 'https',
    'x-forwarded-port': '443', 'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8' } },
};
const names = ['configuration/authentication-access', 'server/authentication/account-handler',
  'server/authentication/session-policy-handler', ...Object.keys(operations).map(path => `app/api/account/${path}/route`)];
const sources = Object.fromEntries(await Promise.all(names.map(async name => [name,
  ts.transpileModule(await readFile(new URL(`../../src/${name}.ts`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText,
])));
function evaluate(name, settings, load) {
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', 'process', sources[name])(load, loaded, loaded.exports, { env: settings });
  return loaded.exports;
}
const status = { state: 'active', policy: 'client', reason: null, ...intent,
  serverNow: '2026-11-09T12:00:00.000Z', warningAt: '2026-11-09T12:14:00.000Z',
  idleExpiresAt: '2026-11-09T12:15:00.000Z', absoluteExpiresAt: '2026-11-09T20:00:00.000Z' };
const profileDTO = { viewer: { userId: 'own-user', sessionId: 'own-session' },
  account: { id: 'own-user', name: 'Synthetic Account', email: 'synthetic@example.invalid', emailVerified: true },
  security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: false }, session: status };

// Saved route/configuration/facade/shared-parser code runs. Only account and
// session services are substituted; no native runtime, DB or network opens.
function fixture(profile = 'local', options = {}) {
  const settings = { ...profiles[profile].settings, ...options.settings };
  for (const name of ['DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE', 'AWS_REGION']) {
    Object.defineProperty(settings, name, { get() { return assert.fail(`${name} is not an admission input`); } });
  }
  const state = { imports: [], calls: [], delivered: [] };
  const boundary = evaluate('configuration/authentication-access', settings, name => {
    assert.equal(name, 'node:net'); return { isIP };
  });
  const transport = evaluate('server/authentication/session-policy-handler', settings, name => {
    if (name === 'server-only') return {};
    if (name === 'better-auth/api') return { isAPIError };
    assert.fail(`Unexpected shared transport dependency ${name}`);
  });
  const services = Object.fromEntries(['readOwnAccountProfile', 'readAccountSessionStatus', 'recordAccountSessionActivity', 'lockAccountSession']
    .map(name => [name, async (headers, input) => {
      state.calls.push({ name, cookie: headers.get('cookie'), input });
      if (options.serviceError) throw options.serviceError;
      return name === 'readOwnAccountProfile' ? profileDTO : options.status ?? status;
    }]));
  const facade = evaluate('server/authentication/account-handler', settings, name => {
    if (name === 'server-only') return {};
    if (name === 'better-auth/api') return { isAPIError };
    if (name === './own-account') return services;
    if (name === './session-policy-handler') return transport;
    assert.fail(`Unexpected account facade dependency ${name}`);
  });
  const routes = Object.fromEntries(Object.keys(operations).map(path => [path,
    evaluate(`app/api/account/${path}/route`, settings, name => {
      if (name === '@/configuration/authentication-access') return boundary;
      if (name === '@/server/authentication/account-handler') {
        state.imports.push(name);
        if (options.importError) throw options.importError;
        return { async handleAccountRequest(request, configuration) {
          state.delivered.push({ request, configuration });
          return facade.handleAccountRequest(request, configuration);
        } };
      }
      assert.fail(`Unexpected account route dependency ${name}`);
    }),
  ]));
  return { routes, state, facade };
}
function request(profile = 'local', path = 'profile', options = {}) {
  const selected = profiles[profile], method = options.method ?? operations[path];
  const headers = new Headers({ host: new URL(selected.origin).host, 'sec-fetch-site': 'same-origin',
    cookie: 'synthetic-private-cookie', ...selected.forwarding,
    ...(['GET', 'HEAD'].includes(method) ? {} : { origin: selected.origin, 'content-type': 'application/json' }),
    ...options.headers,
  });
  for (const name of options.omit ?? []) headers.delete(name);
  const body = Object.hasOwn(options, 'body') ? options.body : path === 'session/lock' ? { signInId: intent.signInId } : intent;
  return new Request(selected.transport + (options.pathname ?? `/api/account/${path}`), { method, headers, signal: options.signal,
    ...(['GET', 'HEAD'].includes(method) ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}
function privateResponse(response) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
}

for (const profile of Object.keys(profiles)) {
  test(`${profile}: standard account route entries dispatch through configured-origin admission and the bounded facade`, async () => {
    for (const [path, method] of Object.entries(operations)) {
      const f = fixture(profile), input = request(profile, path);
      const result = await f.routes[path][method](input);
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), path === 'profile' ? profileDTO : status);
      privateResponse(result);
      assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(result.headers.get('vary'), 'Cookie, Origin, Sec-Fetch-Site');
      assert.deepEqual(f.state.imports, ['@/server/authentication/account-handler']);
      assert.equal(f.state.delivered[0].request.url, `${profiles[profile].origin}/api/account/${path}`);
      assert.deepEqual(f.state.delivered[0].configuration, { origin: profiles[profile].origin });
      const expected = path === 'profile' ? 'readOwnAccountProfile' : path === 'session/status' ? 'readAccountSessionStatus'
        : path === 'session/activity' ? 'recordAccountSessionActivity' : 'lockAccountSession';
      assert.deepEqual(f.state.calls, [{ name: expected, cookie: 'synthetic-private-cookie',
        input: method === 'GET' ? undefined : path === 'session/activity' ? intent : { signInId: intent.signInId } }]);
      assert.equal(f.routes[path].runtime, 'nodejs');
      assert.equal(f.routes[path].dynamic, 'force-dynamic');
    }
  });

  test(`${profile}: wrong methods, paths and query/fragment substitutions reject before private imports`, async () => {
    for (const [path, method] of Object.entries(operations)) {
      const f = fixture(profile);
      for (const unsupported of methods.filter(value => value !== method)) {
        const input = request(profile, path, { method: unsupported });
        const result = await f.routes[path][unsupported](input);
        assert.equal(result.status, 404); privateResponse(result); assert.equal(input.bodyUsed, false);
      }
      for (const pathname of ['/api/account/unknown', `/api/account/${path}?policy=client`, `/api/account/${path}#private`]) {
        const input = request(profile, path, { pathname });
        assert.equal((await f.routes[path][method](input)).status, 404);
        assert.equal(input.bodyUsed, false);
      }
      assert.deepEqual(f.state.imports, []); assert.deepEqual(f.state.calls, []);
    }
  });

  test(`${profile}: foreign or ambiguous request metadata never loads private account services`, async () => {
    for (const path of Object.keys(operations)) for (const headers of [{ host: 'foreign.invalid' }, { origin: 'https://foreign.invalid' },
      { origin: 'null' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'none' }]) {
      const f = fixture(profile), input = request(profile, path, { headers });
      assert.equal((await f.routes[path][operations[path]](input)).status, 404);
      assert.equal(input.bodyUsed, false); assert.deepEqual(f.state.imports, []); assert.deepEqual(f.state.calls, []);
    }
  });
}

test('missing instance configuration never reads private settings or loads account services', async () => {
  for (const [profile, settings] of [['local', { BETTER_AUTH_URL: undefined }], ['local', { JAMBO_LOCAL_AUTH_ENABLED: 'false' }],
    ['local', { NODE_ENV: 'production' }], ['ngrok', { JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: undefined }],
    ['deployed', { PORT: 'not-a-port' }]]) {
    const f = fixture(profile, { settings });
    for (const [path, method] of Object.entries(operations)) assert.equal((await f.routes[path][method](request(profile, path))).status, 404);
    assert.deepEqual(f.state.imports, []);
  }
});

test('activity and lock bodies reject policy, role, timestamp and assurance substitutions', async () => {
  for (const [path, body, headers, expected] of [
    ['session/activity', { ...intent, policy: 'client' }, {}, 400],
    ['session/activity', { ...intent, role: 'admin' }, {}, 400],
    ['session/activity', { ...intent, now: Date.now() }, {}, 400],
    ['session/activity', { ...intent, factorMethod: 'passkey' }, {}, 400],
    ['session/activity', { ...intent, revision: 'stale' }, {}, 400],
    ['session/lock', intent, {}, 400], ['session/activity', 'invalid-json', {}, 400],
    ['session/activity', { padding: 'x'.repeat(2048) }, {}, 400],
    ['session/activity', intent, { 'content-length': '1025' }, 413],
    ['session/activity', intent, { 'content-encoding': 'gzip' }, 415],
  ]) {
    const f = fixture(), result = await f.routes[path].POST(request('local', path, { body, headers }));
    assert.equal(result.status, expected); assert.deepEqual(await result.json(), { code: 'INVALID_REQUEST' });
    assert.deepEqual(f.state.calls, []); privateResponse(result);
  }
});

test('profile denials and failures reveal only fixed account error codes', async () => {
  for (const [error, expected, code] of [[new APIError('UNAUTHORIZED', { message: 'private native detail' }), 401, 'SESSION_REQUIRED'],
    [new APIError('FORBIDDEN', { code: 'private factor detail' }), 403, 'FORBIDDEN'],
    [new Error('private SQL and credentials'), 503, 'ACCOUNT_UNAVAILABLE']]) {
    const f = fixture('deployed', { serviceError: error });
    const result = await f.routes.profile.GET(request('deployed'));
    assert.equal(result.status, expected); assert.deepEqual(await result.json(), { code }); privateResponse(result);
  }
});

test('neutral session facade returns locked/setup/recovery status without substituting staff admission', async () => {
  for (const [state, reason] of [['locked', 'SESSION_LOCKED'], ['setup-required', 'ACCOUNT_SETUP_REQUIRED'],
    ['recovery-restricted', 'RECOVERY_SESSION_RESTRICTED']]) {
    const dto = { ...status, policy: 'staff', state, reason };
    const f = fixture('local', { status: dto });
    const result = await f.routes['session/status'].GET(request('local', 'session/status'));
    assert.equal(result.status, 200); assert.deepEqual(await result.json(), dto);
    assert.deepEqual(f.state.calls.map(call => call.name), ['readAccountSessionStatus']);
  }
});

test('session stale-revision and unavailable responses remain fixed and credential-free', async () => {
  for (const [error, expected, code] of [[new APIError('CONFLICT', { message: 'private revision' }), 409, 'SESSION_POLICY_CHANGED'],
    [new APIError('FORBIDDEN', { message: 'private lock' }), 403, 'FORBIDDEN'],
    [new Error('private SQL'), 503, 'SESSION_POLICY_UNAVAILABLE']]) {
    const f = fixture('ngrok', { serviceError: error });
    const result = await f.routes['session/activity'].POST(request('ngrok', 'session/activity'));
    assert.equal(result.status, expected); assert.deepEqual(await result.json(), { code }); privateResponse(result);
  }
});

test('lazy import errors fail closed with the correct account/session classification', async () => {
  for (const [path, method] of Object.entries(operations)) {
    const f = fixture('deployed', { importError: new Error('private initialization failure') });
    const result = await f.routes[path][method](request('deployed', path));
    assert.equal(result.status, 503);
    assert.deepEqual(await result.json(), { code: path === 'profile' ? 'ACCOUNT_UNAVAILABLE' : 'SESSION_POLICY_UNAVAILABLE' });
    assert.deepEqual(f.state.calls, []); privateResponse(result);
  }
});

test('an aborted admitted request calls no private service and canonicalization retains its signal', async () => {
  const controller = new AbortController(); controller.abort();
  const f = fixture('ngrok'), result = await f.routes.profile.GET(request('ngrok', 'profile', { signal: controller.signal }));
  assert.equal(result.status, 503); assert.deepEqual(await result.json(), { code: 'ACCOUNT_UNAVAILABLE' });
  assert.equal(f.state.delivered[0].request.signal.aborted, true); assert.deepEqual(f.state.calls, []);
});
