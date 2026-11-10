import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const ts = requireApp('typescript');
const { APIError, isAPIError } = await import(pathToFileURL(requireApp.resolve('better-auth/api')));
const { AbortController, Headers, Request } = globalThis;
const methods = ['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'];
const paths = { workspace: '/api/staff-workspace', status: '/api/staff-workspace/session/status',
  activity: '/api/staff-workspace/session/activity', lock: '/api/staff-workspace/session/lock' };
const signInId = 'a1111111-1111-4111-8111-111111111111';
const revision = 'b2222222-2222-4222-8222-222222222222';
const token = 'synthetic-private-invitation-token'.padEnd(43, 'x');
const profiles = {
  local: { origin: 'http://localhost:3000', transport: 'http://localhost:3000', environment: {
    NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: 'http://localhost:3000',
  }, forwarding: {} },
  ngrok: { origin: 'https://nondistortive-aleah-unsafely.ngrok-free.dev', transport: 'https://localhost:3000', environment: {
    NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: 'https://nondistortive-aleah-unsafely.ngrok-free.dev',
    JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: 'http://localhost:3000',
  }, forwarding: { 'x-forwarded-host': 'nondistortive-aleah-unsafely.ngrok-free.dev', 'x-forwarded-proto': 'https',
    'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::8' } },
  deployed: { origin: 'https://jambofinance.com', transport: 'http://0.0.0.0:3000', environment: {
    NODE_ENV: 'production', BETTER_AUTH_URL: 'https://jambofinance.com', HOSTNAME: '0.0.0.0', PORT: '3000',
  }, forwarding: { 'x-forwarded-host': 'jambofinance.com', 'x-forwarded-proto': 'https',
    'x-forwarded-port': '443', 'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8' } },
};
const filenames = ['src/configuration/authentication-access.ts', 'src/server/staff-workspace/transport.ts',
  'src/server/staff-workspace/http-handler.ts', 'src/server/staff-session/http-handler.ts',
  'src/server/authentication/session-policy-handler.ts',
  ...Object.values(paths).map(value => `src/app${value}/route.ts`)];
const sources = Object.fromEntries(await Promise.all(filenames.map(async name => [name,
  ts.transpileModule(await readFile(path.join(app, name), 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText,
])));
function evaluate(name, environment, require) {
  const loaded = { exports: {} };
  new Function('module', 'exports', 'process', 'require', sources[name])(
    loaded, loaded.exports, { env: environment }, require);
  return loaded.exports;
}

// Actual route entries, public configuration, transport and HTTP facades run.
// Native session, domain services and email delivery are in-memory substitutes;
// no real Auth instance, environment file, database or mail provider is opened.
function fixture(profile = 'local', options = {}) {
  const configuration = { ...profiles[profile].environment, ...options.environment };
  for (const name of ['DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE', 'AWS_REGION']) {
    Object.defineProperty(configuration, name, { get() { return assert.fail(`${name} is not a transport admission input`); } });
  }
  const state = { imports: [], delivered: [], calls: [], emails: [], sessionOptions: [] };
  const call = name => async (headers, input) => {
    state.calls.push({ name, cookie: headers.get('cookie'), input });
    if (options.serviceError) throw options.serviceError;
    if (name === 'invite' || name === 'resendInvitation') return {
      invitation: { id: signInId, email: 'staff@example.invalid', state: 'pending', revision: 1 },
      replayed: options.replayed === true,
      delivery: options.replayed ? null : { token, email: 'staff@example.invalid', invitationId: signInId,
        expiresAt: '2026-11-10T12:00:00.000Z' },
    };
    return { saved: name };
  };
  const service = Object.fromEntries(['admission', 'overview', 'listMembers', 'listInvitations', 'invite', 'resendInvitation',
    'cancelInvitation', 'acceptInvitation', 'revokeStaff', 'listAdminRemovalRequests', 'requestAdminRemoval',
    'respondToAdminRemoval'].map(name => [name, call(name)]));
  const workspace = evaluate('src/server/staff-workspace/http-handler.ts', configuration, name => {
    if (name === 'server-only') return {};
    if (name === 'better-auth/api') return { isAPIError };
    if (name === './services') return { createStaffWorkspaceServices: () => service };
    assert.fail(`Unexpected workspace HTTP dependency ${name}`);
  });
  const native = Object.fromEntries(['readSessionPolicyStatus', 'recordSessionActivity', 'lockCurrentSignIn']
    .map(name => [name, call(name)]));
  const sessionTransport = evaluate('src/server/authentication/session-policy-handler.ts', configuration, name => {
    if (name === 'server-only') return {};
    if (name === 'better-auth/api') return { isAPIError };
    assert.fail(`Unexpected session transport dependency ${name}`);
  });
  const session = evaluate('src/server/staff-session/http-handler.ts', configuration, name => {
    if (name === 'server-only') return {};
    if (name === 'better-auth/api') return { isAPIError };
    if (name === '../authentication/session-access') return native;
    if (name === '../authentication/session-policy-handler') return sessionTransport;
    assert.fail(`Unexpected session HTTP dependency ${name}`);
  });
  const boundary = evaluate('src/configuration/authentication-access.ts', configuration, name => {
    assert.equal(name, 'node:net'); return { isIP };
  });
  const assertStaff = async headers => {
    state.calls.push({ name: 'assertCurrentWorkspaceStaff', cookie: headers.get('cookie') });
    if (options.authorizeError) throw options.authorizeError;
  };
  const transport = evaluate('src/server/staff-workspace/transport.ts', configuration, name => {
    if (name === 'server-only') return {};
    if (name === '@/configuration/authentication-access') return boundary;
    state.imports.push(name);
    if (options.importError) throw options.importError;
    if (name === './invitation-email') return { async deliverStaffInvitation(delivery, locale, origin) {
      state.emails.push({ delivery, locale, origin });
      if (options.deliveryError) throw options.deliveryError;
    } };
    if (name === './access') return { assertCurrentWorkspaceStaff: assertStaff };
    if (name === './http-handler') return { createStaffWorkspaceRequestHandler(settings) {
      assert.equal(settings.origin, profiles[profile].origin);
      assert.equal(typeof settings.deliverInvitation, 'function');
      if (options.factoryError) throw options.factoryError;
      const handle = workspace.createStaffWorkspaceRequestHandler(settings);
      return request => { state.delivered.push(request); return handle(request); };
    } };
    if (name === '../staff-session/http-handler') return { createStaffSessionRequestHandler(settings) {
      assert.equal(settings.origin, profiles[profile].origin);
      assert.equal(settings.assertStaff, assertStaff);
      assert.deepEqual(settings.paths, { status: paths.status, activity: paths.activity, lock: paths.lock });
      state.sessionOptions.push(settings);
      if (options.factoryError) throw options.factoryError;
      const handle = session.createStaffSessionRequestHandler(settings);
      return request => { state.delivered.push(request); return handle(request); };
    } };
    assert.fail(`Unexpected private transport dependency ${name}`);
  });
  const entries = Object.fromEntries(Object.entries(paths).map(([name, value]) => [name,
    evaluate(`src/app${value}/route.ts`, configuration, dependency => {
      assert.equal(dependency, '@/server/staff-workspace/transport'); return transport;
    }),
  ]));
  return { entries, state };
}
function request(profile = 'local', surface = 'workspace', options = {}) {
  const p = profiles[profile], method = options.method ?? (surface === 'status' ? 'GET' : 'POST');
  const headers = new Headers({ host: new URL(p.origin).host, origin: p.origin,
    'sec-fetch-site': 'same-origin', 'content-type': 'application/json', cookie: 'synthetic-native-cookie=opaque',
    ...p.forwarding, ...options.headers });
  for (const name of options.omit ?? []) headers.delete(name);
  const body = options.body ?? (surface === 'workspace' ? { operation: 'listMembers', input: { limit: 25 } }
    : surface === 'activity' ? { signInId, revision } : { signInId });
  return new Request(options.url ?? p.transport + (options.pathname ?? paths[surface]), {
    method, headers, signal: options.signal,
    ...(['GET', 'HEAD'].includes(method) ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}
function privateResponse(response) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
}
for (const profile of Object.keys(profiles)) {
  test(`${profile}: actual workspace entry dispatches domain operations without a production-only closure`, async () => {
    for (const operation of ['admission', 'overview', 'listMembers', 'listInvitations', 'cancelInvitation', 'acceptInvitation',
      'revokeStaff', 'listAdminRemovalRequests', 'requestAdminRemoval', 'respondToAdminRemoval']) {
      const f = fixture(profile), input = ['admission', 'overview'].includes(operation) ? {} : { requestId: signInId };
      const response = await f.entries.workspace.POST(request(profile, 'workspace', { body: { operation, input } }));
      assert.equal(response.status, 200); assert.deepEqual(await response.json(), { data: { saved: operation } });
      assert.deepEqual(f.state.calls, [{ name: operation, cookie: 'synthetic-native-cookie=opaque', input }]);
      assert.equal(f.state.delivered[0].url, profiles[profile].origin + paths.workspace);
      assert.equal(f.entries.workspace.runtime, 'nodejs'); assert.equal(f.entries.workspace.dynamic, 'force-dynamic');
      privateResponse(response);
    }
  });
  test(`${profile}: invitation delivery remains a server callback and raw tokens never enter HTTP DTOs`, async () => {
    for (const operation of ['invite', 'resendInvitation']) {
      const f = fixture(profile);
      const response = await f.entries.workspace.POST(request(profile, 'workspace', {
        headers: { 'x-jambo-finance-locale': 'sw' }, body: { operation, input: {} },
      }));
      assert.equal(response.status, 200);
      const value = await response.json();
      assert.equal(value.data.deliveryState, 'submitted'); assert.equal('delivery' in value.data, false);
      assert.equal(f.state.emails.length, 1); assert.equal(f.state.emails[0].delivery.token, token);
      assert.equal(f.state.emails[0].origin, profiles[profile].origin); assert.equal(f.state.emails[0].locale, 'sw');
      assert.doesNotMatch(JSON.stringify(value), new RegExp(token)); privateResponse(response);
    }
  });
  test(`${profile}: session entries pass explicit paths and current workspace eligibility to native facade`, async () => {
    for (const [surface, nativeName] of [['status', 'readSessionPolicyStatus'], ['activity', 'recordSessionActivity'], ['lock', 'lockCurrentSignIn']]) {
      const f = fixture(profile), method = surface === 'status' ? 'GET' : 'POST';
      const response = await f.entries[surface][method](request(profile, surface,
        surface === 'status' ? { omit: ['origin'] } : {}));
      assert.equal(response.status, 200); assert.deepEqual(await response.json(), { saved: nativeName });
      assert.deepEqual(f.state.calls.map(row => row.name), ['assertCurrentWorkspaceStaff', nativeName]);
      assert.ok(f.state.calls.every(row => row.cookie === 'synthetic-native-cookie=opaque'));
      assert.equal(f.state.sessionOptions.length, 1);
      assert.equal(f.state.delivered[0].url, profiles[profile].origin + paths[surface]);
      assert.equal(f.entries[surface].runtime, 'nodejs'); assert.equal(f.entries[surface].dynamic, 'force-dynamic');
      privateResponse(response);
    }
  });
  test(`${profile}: unsupported methods and ambiguous URLs close before private imports or body reads`, async () => {
    for (const surface of Object.keys(paths)) {
      const permitted = surface === 'status' ? 'GET' : 'POST', f = fixture(profile);
      for (const method of methods.filter(value => value !== permitted)) {
        const input = request(profile, surface, { method });
        assert.equal((await f.entries[surface][method](input)).status, 404); assert.equal(input.bodyUsed, false);
      }
      for (const pathname of ['/api/staff-workspace/unknown', paths[surface] + '/', paths[surface] + '?role=admin', paths[surface] + '#private']) {
        const input = request(profile, surface, { pathname });
        const response = await f.entries[surface][permitted](input);
        assert.equal(response.status, 404); assert.equal(input.bodyUsed, false); privateResponse(response);
      }
      assert.deepEqual(f.state.imports, []); assert.deepEqual(f.state.calls, []);
    }
  });
  test(`${profile}: foreign Host/Origin/Fetch Metadata is rejected before private imports`, async () => {
    for (const surface of ['workspace', 'status']) for (const headers of [{ host: 'foreign.invalid' }, { origin: 'null' },
      { origin: 'https://foreign.invalid' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'none' }]) {
      const f = fixture(profile), input = request(profile, surface, { headers });
      const response = await f.entries[surface][surface === 'status' ? 'GET' : 'POST'](input);
      assert.equal(response.status, 404); assert.equal(input.bodyUsed, false);
      assert.deepEqual(f.state.imports, []); assert.deepEqual(f.state.calls, []);
    }
    const f = fixture(profile), input = request(profile, 'workspace', { omit: ['origin'] });
    assert.equal((await f.entries.workspace.POST(input)).status, 404); assert.deepEqual(f.state.imports, []);
  });
}

test('malformed proxy forwarding and invalid instance configuration stay closed without private settings', async () => {
  for (const [profile, headers] of [['local', { 'x-forwarded-for': '203.0.113.8' }],
    ['ngrok', { 'x-forwarded-host': 'foreign.ngrok-free.dev' }], ['ngrok', { 'x-forwarded-port': '443' }],
    ['deployed', { 'x-forwarded-for': '203.0.113.8,203.0.113.9' }], ['deployed', { 'x-real-ip': '203.0.113.9' }],
    ['deployed', { forwarded: 'host=jambofinance.com' }]]) {
    const f = fixture(profile), input = request(profile, 'workspace', { headers });
    assert.equal((await f.entries.workspace.POST(input)).status, 404); assert.equal(input.bodyUsed, false);
    assert.deepEqual(f.state.imports, []);
  }
  for (const [profile, environment] of [['local', { BETTER_AUTH_URL: undefined }], ['local', { JAMBO_LOCAL_AUTH_ENABLED: 'false' }],
    ['ngrok', { JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: undefined }], ['deployed', { PORT: 'invalid' }],
    ['deployed', { BETTER_AUTH_URL: 'http://jambofinance.com' }]]) {
    const f = fixture(profile, { environment }), input = request(profile);
    assert.equal((await f.entries.workspace.POST(input)).status, 404); assert.equal(input.bodyUsed, false);
    assert.deepEqual(f.state.imports, []);
  }
});
test('normalization preserves cookies, locale, JSON and linked abort without changing caller URL', async () => {
  for (const profile of ['ngrok', 'deployed']) {
    const f = fixture(profile), abort = new AbortController(), input = request(profile, 'workspace', {
      signal: abort.signal, headers: { 'x-jambo-finance-locale': 'sw' }, body: { operation: 'revokeStaff', input: { reason: 'Synthetic reason' } },
    });
    const original = input.url, response = await f.entries.workspace.POST(input);
    assert.equal(response.status, 200); assert.equal(input.url, original);
    assert.equal(f.state.delivered[0].headers.get('x-jambo-finance-locale'), 'sw');
    assert.equal(f.state.delivered[0].signal.aborted, false); abort.abort();
    assert.equal(f.state.delivered[0].signal.aborted, true); assert.equal(f.state.calls.at(-1).input.reason, 'Synthetic reason');
    assert.doesNotMatch(JSON.stringify(await response.json()), /opaque|private-invitation-token/);
  }
});
test('email failure is separate from saved invitation and replay never resends private material', async () => {
  for (const options of [{ deliveryError: new Error('private SES diagnostics') }, { replayed: true }]) {
    const f = fixture('deployed', options), response = await f.entries.workspace.POST(request('deployed', 'workspace', {
      body: { operation: 'invite', input: {} },
    }));
    assert.equal(response.status, 200); const value = await response.json();
    assert.equal(value.data.deliveryState, options.replayed ? 'replayed' : 'failed');
    assert.equal(f.state.emails.length, options.replayed ? 0 : 1);
    assert.doesNotMatch(JSON.stringify(value), /private SES|synthetic-private-invitation-token/);
  }
});
test('session eligibility denial runs before any native session operation', async () => {
  const f = fixture('deployed', { authorizeError: new APIError('FORBIDDEN', { code: 'PRIVATE_WORKSPACE' }) });
  const response = await f.entries.status.GET(request('deployed', 'status'));
  assert.equal(response.status, 403); assert.deepEqual(await response.json(), { code: 'FORBIDDEN' });
  assert.deepEqual(f.state.calls.map(row => row.name), ['assertCurrentWorkspaceStaff']); privateResponse(response);
});
test('malformed workspace/session payloads do not reach identity or domain services', async () => {
  for (const surface of ['workspace', 'activity']) for (const [options, status] of [
    [{ body: 'not-json' }, 400], [{ body: '[]' }, 400], [{ headers: { 'content-type': 'text/plain' } }, 415],
    [{ headers: { 'content-encoding': 'gzip' } }, 415], [{ headers: { 'content-length': '8193' } }, 413],
    [{ body: surface === 'workspace' ? { operation: 'admission', input: {}, actorUserId: 'forged' }
      : { signInId, revision, role: 'admin' } }, 400],
  ]) {
    const f = fixture(), response = await f.entries[surface].POST(request('local', surface, options));
    assert.equal(response.status, status); assert.deepEqual(f.state.calls, []); privateResponse(response);
  }
});
test('private import/factory and unhandled service failures return fixed unavailable responses', async () => {
  for (const surface of ['workspace', 'status']) for (const option of ['importError', 'factoryError', 'serviceError']) {
    const f = fixture('deployed', { [option]: new Error('private credentials and SQL') });
    const response = await f.entries[surface][surface === 'status' ? 'GET' : 'POST'](request('deployed', surface));
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { code: surface === 'status' && option === 'serviceError'
      ? 'SESSION_POLICY_UNAVAILABLE' : 'WORKSPACE_UNAVAILABLE' });
    privateResponse(response);
  }
});
