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
const caseId = 'b2222222-2222-4222-8222-222222222222';
const profiles = {
  local: { origin: 'http://localhost:3000', transport: 'http://localhost:3000', environment: {
    NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: 'http://localhost:3000',
  }, forwarding: {} },
  ngrok: { origin: 'https://nondistortive-aleah-unsafely.ngrok-free.dev', transport: 'https://localhost:3000', environment: {
    NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: 'https://nondistortive-aleah-unsafely.ngrok-free.dev',
    JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: 'http://localhost:3000',
  }, forwarding: {
    'x-forwarded-host': 'nondistortive-aleah-unsafely.ngrok-free.dev', 'x-forwarded-proto': 'https',
    'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::8',
  } },
  deployed: { origin: 'https://jambofinance.com', transport: 'http://0.0.0.0:3000', environment: {
    NODE_ENV: 'production', BETTER_AUTH_URL: 'https://jambofinance.com', HOSTNAME: '0.0.0.0', PORT: '3000',
  }, forwarding: {
    'x-forwarded-host': 'jambofinance.com', 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
    'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8',
  } },
};
const filenames = [
  'src/configuration/authentication-access.ts',
  'src/server/tax-filing-cases/route-handler.ts',
  'src/server/tax-filing-cases/conversation-handler.ts',
  'src/server/tax-filing-cases/conversation-operations.ts',
  'src/server/tax-filing-cases/list-handler.ts',
  'src/server/tax-filing-cases/request.ts',
  'src/app/api/tax-filing-cases/workspace/route.ts',
  'src/app/api/tax-filing-cases/inbox/route.ts',
];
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

// Actual configuration, entries, dispatcher, HTTP handlers, body reader and
// conversation facade execute. Only native identity, eligibility and DB services
// are replaced. No real Auth instance, email, environment file or database opens.
function fixture(profile = 'local', { environment = {}, authorize, service, importError, factoryError } = {}) {
  const configuration = { ...profiles[profile].environment, ...environment };
  for (const name of ['DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE', 'AWS_REGION']) {
    Object.defineProperty(configuration, name, { get() { return assert.fail(`${name} is not an admission input`); } });
  }
  const state = { imports: [], delivered: [], calls: [], policies: [] };
  const transaction = {};
  const binding = { userId: 'server-viewer', sessionId: 'private-session' };
  const check = async (tx, actor) => { state.policies.push({ tx, actor }); };
  const identity = { async resolveCurrentSession(headers) {
    state.calls.push({ name: 'resolveCurrentSession', cookie: headers.get('cookie') });
    return binding;
  } };
  const staff = { async assertCurrentSupportStaff(headers) {
    state.calls.push({ name: 'assertCurrentSupportStaff', cookie: headers.get('cookie') });
    await authorize?.(headers);
  } };
  const call = name => async (headers, input, policy) => {
    state.calls.push({ name, cookie: headers.get('cookie'), input });
    if (name === 'list') assert.equal(policy.recheckResourceAccess, check);
    else assert.equal(typeof policy.recheckResourceAccess, 'function');
    assert.equal(Object.isFrozen(policy), true);
    const checksBefore = state.policies.length;
    await policy.recheckResourceAccess(transaction, binding);
    // The conversation facade wraps the guard to capture its exact native
    // transaction actor. Delegation, connection and binding must still be exact.
    assert.deepEqual(state.policies.slice(checksBefore), [{ tx: transaction, actor: binding }]);
    return service ? service(name, input) : { saved: name };
  };
  const reader = evaluate('src/server/tax-filing-cases/request.ts', configuration, name => {
    assert.equal(name, 'server-only'); return {};
  });
  const operations = evaluate('src/server/tax-filing-cases/conversation-operations.ts', configuration, name => {
    if (name === 'server-only') return {};
    if (name === '../authentication/current-session') return identity;
    if (name === './conversations') return { readTaxFilingCaseConversation: call('read'), replyAsStaff: call('reply') };
    if (name === './support-team') return { readTaxFilingCaseSupportTeam: call('team'), listAssignableSupportStaff: call('staff') };
    if (name === './support-assignments') return { assignSupport: call('assign'), revokeSupport: call('revoke') };
    assert.fail(`Unexpected facade dependency ${name}`);
  });
  const common = name => {
    if (name === 'server-only') return {};
    if (name === 'better-auth/api') return { isAPIError };
    if (name === './request') return reader;
    if (name === './conversation-operations') return operations;
    if (name === '../authentication/current-session') return identity;
    if (name === './case-lists') return { listTaxFilingCases: call('list') };
    assert.fail(`Unexpected handler dependency ${name}`);
  };
  const conversation = evaluate('src/server/tax-filing-cases/conversation-handler.ts', configuration, common);
  const listing = evaluate('src/server/tax-filing-cases/list-handler.ts', configuration, common);
  const boundary = evaluate('src/configuration/authentication-access.ts', configuration, name => {
    assert.equal(name, 'node:net'); return { isIP };
  });
  const dispatcher = evaluate('src/server/tax-filing-cases/route-handler.ts', configuration, name => {
    if (name === 'server-only') return {};
    if (name === '@/configuration/authentication-access') return boundary;
    state.imports.push(name);
    if (importError) throw importError;
    if (name === '../staff-session/support-eligibility') return staff;
    if (name === './session-access') return { recheckTaxFilingCaseSessionAccess: check };
    const actual = name === './conversation-handler' ? conversation
      : name === './list-handler' ? listing : assert.fail(`Unexpected dispatcher dependency ${name}`);
    const factory = name === './conversation-handler' ? 'createCaseConversationRequestHandler' : 'createCaseListRequestHandler';
    return { [factory](options) {
      assert.equal(options.origin, profiles[profile].origin);
      assert.equal(options.assertResourceAccess, staff.assertCurrentSupportStaff);
      assert.equal(options.recheckResourceAccess, check);
      if (factoryError) throw factoryError;
      const handle = actual[factory](options);
      return request => { state.delivered.push(request); return handle(request); };
    } };
  });
  const entries = Object.fromEntries(['workspace', 'inbox'].map(name => [name,
    evaluate(`src/app/api/tax-filing-cases/${name}/route.ts`, configuration, dependency => {
      assert.equal(dependency, '@/server/tax-filing-cases/route-handler'); return dispatcher;
    }),
  ]));
  return { entries, state, transaction, binding };
}
function request(profile = 'local', resource = 'workspace', options = {}) {
  const p = profiles[profile];
  const method = options.method ?? 'POST';
  const headers = new Headers({ host: new URL(p.origin).host, origin: p.origin,
    'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
    cookie: 'synthetic-native-session=opaque', ...p.forwarding, ...options.headers });
  for (const name of options.omit ?? []) headers.delete(name);
  const body = options.body ?? (resource === 'inbox' ? { scope: 'staff' }
    : { operation: 'read', input: { taxFilingCaseId: caseId } });
  return new Request(p.transport + (options.pathname ?? `/api/tax-filing-cases/${resource}`), {
    method, headers, signal: options.signal,
    ...(['GET', 'HEAD'].includes(method) ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}
function privateResponse(response) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
}
for (const profile of Object.keys(profiles)) {
  test(`${profile}: mounted conversation entry delegates all six operations with the transaction guard`, async () => {
    for (const operation of ['read', 'team', 'staff', 'reply', 'assign', 'revoke']) {
      const f = fixture(profile);
      const input = { taxFilingCaseId: caseId, requestId: 'synthetic-request' };
      const response = await f.entries.workspace.POST(request(profile, 'workspace', { body: { operation, input } }));
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), operation === 'read'
        ? { viewerUserId: 'server-viewer', workspace: { saved: operation } }
        : { saved: operation, viewerUserId: 'server-viewer' });
      assert.deepEqual(f.state.policies, [{ tx: f.transaction, actor: f.binding }]);
      const calls = f.state.calls;
      assert.equal(calls[0].name, 'assertCurrentSupportStaff');
      assert.equal(calls.at(-1).name, operation);
      assert.deepEqual(calls.at(-1).input, input);
      assert.ok(calls.every(row => row.cookie === 'synthetic-native-session=opaque'));
      assert.equal(f.state.delivered[0].url, `${profiles[profile].origin}/api/tax-filing-cases/workspace`);
      assert.equal(f.entries.workspace.runtime, 'nodejs');
      assert.equal(f.entries.workspace.dynamic, 'force-dynamic');
      privateResponse(response);
    }
  });
  test(`${profile}: mounted list entry resolves its viewer and preserves explicit staff/manager scope`, async () => {
    for (const scope of ['staff', 'manager']) {
      const f = fixture(profile);
      const response = await f.entries.inbox.POST(request(profile, 'inbox', { body: { scope, limit: 25 } }));
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { viewerUserId: 'server-viewer', scope, saved: 'list' });
      assert.deepEqual(f.state.calls.map(row => row.name), ['assertCurrentSupportStaff', 'resolveCurrentSession', 'list']);
      assert.deepEqual(f.state.policies, [{ tx: f.transaction, actor: f.binding }]);
      assert.equal(f.entries.inbox.runtime, 'nodejs');
      assert.equal(f.entries.inbox.dynamic, 'force-dynamic');
      privateResponse(response);
    }
  });
  test(`${profile}: unsupported paths, queries, fragments and methods do no runtime work`, async () => {
    const paths = ['/api/tax-filing-cases/unknown', '/api/tax-filing-cases/workspace/',
      '/api/tax-filing-cases/workspace?role=founder', '/api/tax-filing-cases/inbox#private',
      '//foreign.invalid/api/tax-filing-cases/workspace'];
    for (const resource of ['workspace', 'inbox']) {
      const f = fixture(profile);
      for (const method of methods.filter(value => value !== 'POST')) {
        const input = request(profile, resource, { method });
        assert.equal((await f.entries[resource][method](input)).status, 404);
        assert.equal(input.bodyUsed, false);
      }
      for (const pathname of paths) {
        const input = request(profile, resource, { pathname });
        const response = await f.entries[resource].POST(input);
        assert.equal(response.status, 404);
        assert.equal(input.bodyUsed, false);
        privateResponse(response);
      }
      assert.deepEqual(f.state.imports, []);
      assert.deepEqual(f.state.calls, []);
    }
  });
  test(`${profile}: Host, Origin and Fetch Metadata failures close before imports or body reads`, async () => {
    for (const headers of [{ host: 'foreign.invalid' }, { origin: 'null' }, { origin: 'https://foreign.invalid' },
      { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'none' }]) {
      const f = fixture(profile);
      const input = request(profile, 'workspace', { headers });
      assert.equal((await f.entries.workspace.POST(input)).status, 404);
      assert.equal(input.bodyUsed, false);
      assert.deepEqual(f.state.imports, []);
    }
    const f = fixture(profile);
    const input = request(profile, 'inbox', { omit: ['origin'] });
    assert.equal((await f.entries.inbox.POST(input)).status, 404);
    assert.equal(input.bodyUsed, false);
    assert.deepEqual(f.state.imports, []);
  });
}

test('malformed forwarding is never converted to a valid case request', async () => {
  for (const [profile, values] of [
    ['local', [{ 'x-forwarded-for': '203.0.113.8' }, { 'x-forwarded-proto': 'https' }, { forwarded: 'host=localhost:3000' }]],
    ['ngrok', [{ 'x-forwarded-host': 'foreign.ngrok-free.dev' }, { 'x-forwarded-port': '443' },
      { 'x-forwarded-for': '127.0.0.1,2001:db8::8' }, { 'x-real-ip': '203.0.113.1' }]],
    ['deployed', [{ 'x-forwarded-host': 'www.jambofinance.com' }, { 'x-forwarded-port': '3000' },
      { 'x-forwarded-for': '203.0.113.8,203.0.113.9' }, { 'x-real-ip': '203.0.113.9' },
      { 'cf-connecting-ip': '203.0.113.8' }, { 'true-client-ip': '203.0.113.8' }]],
  ]) for (const headers of values) {
    const f = fixture(profile); const input = request(profile, 'workspace', { headers });
    assert.equal((await f.entries.workspace.POST(input)).status, 404);
    assert.equal(input.bodyUsed, false);
    assert.deepEqual(f.state.imports, []);
  }
});

test('invalid instance configuration stays closed without accessing private settings', async () => {
  for (const [profile, environment] of [
    ['local', { BETTER_AUTH_URL: undefined }], ['local', { JAMBO_LOCAL_AUTH_ENABLED: 'false' }],
    ['ngrok', { JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: undefined }], ['deployed', { PORT: 'invalid' }],
    ['deployed', { BETTER_AUTH_URL: 'http://jambofinance.com' }],
  ]) {
    const f = fixture(profile, { environment }); const input = request(profile);
    assert.equal((await f.entries.workspace.POST(input)).status, 404);
    assert.equal(input.bodyUsed, false);
    assert.deepEqual(f.state.imports, []);
  }
});

test('normalization retains cookies, JSON bodies and linked abort without serializing credentials', async () => {
  for (const profile of ['ngrok', 'deployed']) {
    const abort = new AbortController(); const f = fixture(profile);
    const input = request(profile, 'workspace', { signal: abort.signal,
      body: { operation: 'revoke', input: { taxFilingCaseId: caseId, reason: 'Synthetic reason' } } });
    const original = input.url;
    const response = await f.entries.workspace.POST(input);
    assert.equal(response.status, 200);
    assert.equal(input.url, original);
    assert.equal(f.state.delivered[0].signal.aborted, false);
    abort.abort();
    assert.equal(f.state.delivered[0].signal.aborted, true);
    assert.equal(f.state.calls.at(-1).input.reason, 'Synthetic reason');
    assert.doesNotMatch(JSON.stringify(await response.json()), /opaque|private-session|cookie/);
  }
});

test('native and service errors keep safe fixed responses on both case surfaces', async () => {
  for (const resource of ['workspace', 'inbox']) for (const [error, status, code] of [
    [new APIError('UNAUTHORIZED', { code: 'PRIVATE_IDENTITY' }), 401, 'UNAUTHORIZED'],
    [new APIError('FORBIDDEN', { message: 'private grants' }), 403, 'FORBIDDEN'],
    [new APIError('CONFLICT', { code: 'PRIVATE_REVISION' }), 409, 'CONFLICT'],
    [new Error('private SQL and credentials'), 500, 'UNAVAILABLE'],
  ]) for (const edge of ['authorize', 'service']) {
    const f = fixture('deployed', { [edge]: async () => { throw error; } });
    const response = await f.entries[resource].POST(request('deployed', resource));
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { code });
    privateResponse(response);
  }
});

test('lazy imports and factory initialization failures return fixed unavailable errors', async () => {
  for (const option of ['importError', 'factoryError']) {
    const f = fixture('deployed', { [option]: new Error('private secret in initialization') });
    const response = await f.entries.workspace.POST(request('deployed'));
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { code: 'UNAVAILABLE' });
    privateResponse(response);
    assert.deepEqual(f.state.calls, []);
  }
});

test('actual mounted handlers reject malformed envelopes before identity or services', async () => {
  for (const resource of ['workspace', 'inbox']) for (const [options, status] of [
    [{ body: 'not-json' }, 400], [{ body: '[]' }, 400],
    [{ headers: { 'content-type': 'text/plain' } }, 415],
    [{ headers: { 'content-encoding': 'gzip' } }, 415],
    [{ headers: { 'content-length': '204801' } }, 413],
    [{ body: resource === 'workspace' ? { operation: 'read', input: {}, actorUserId: 'forged' }
      : { scope: 'staff', actorUserId: 'forged' } }, 400],
  ]) {
    const f = fixture(); const response = await f.entries[resource].POST(request('local', resource, options));
    assert.equal(response.status, status);
    assert.deepEqual(f.state.calls, []);
    privateResponse(response);
  }
});
