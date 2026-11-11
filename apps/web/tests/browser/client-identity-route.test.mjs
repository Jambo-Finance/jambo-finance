import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { pathToFileURL, URL } from 'node:url';

const require = createRequire(import.meta.url), ts = require('typescript');
const { APIError, isAPIError } = await import(pathToFileURL(require.resolve('better-auth/api')));
const { AbortController, Headers, Request } = globalThis;
const origin = 'http://localhost:59000';
const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const state = () => ({ viewerUserId: 'synthetic-identity-viewer', taxFilingCaseId: caseId, taxYear: 2026,
  subjectId: null, inputRevision: 0, state: 'not-submitted', submission: null,
  collectionEnabled: false, taxDocumentUploadEnabled: false });
const sourceFiles = {
  transport: '../../src/server/identity-review/handler.ts',
  privacy: '../../src/server/authentication/session-policy-handler.ts',
  body: '../../src/server/tax-filing-cases/request.ts',
  route: '../../src/app/api/account/identity-review/route.ts',
  staffRoute: '../../src/app/api/staff/identity-review/route.ts',
};
const compiled = Object.fromEntries(await Promise.all(Object.entries(sourceFiles).map(async ([key, file]) => [key,
  ts.transpileModule(await readFile(new URL(file, import.meta.url), 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText,
])));
function load(source, resolve) {
  const loadedModule = { exports: {} };
  new Function('module', 'exports', 'require', source)(loadedModule, loadedModule.exports, resolve);
  return loadedModule.exports;
}
const privacy = load(compiled.privacy, name => {
  if (name === 'server-only') return {};
  assert.equal(name, 'better-auth/api'); return { isAPIError };
});
const body = load(compiled.body, name => { assert.equal(name, 'server-only'); return {}; });
const transport = load(compiled.transport, name => {
  if (name === 'server-only') return {};
  if (name === 'better-auth/api') return { isAPIError };
  if (name === '../authentication/session-policy-handler') return privacy;
  if (name === '../tax-filing-cases/request') return body;
  assert.equal(name, './services'); return { identityReviewService: {} };
});
function fixture({ audience = 'client', collectionReady = false, implementation } = {}) {
  const calls = [];
  const services = Object.fromEntries(['readOwnIdentityAccess', 'bindOwnTaxpayer', 'submitOwnIdentity',
    'listIdentityReviews', 'readIdentityReview', 'claimIdentityReview', 'releaseIdentityReview', 'decideIdentityReview']
    .map(name => [name, async (headers, input) => {
      calls.push({ name, headers, input });
      return implementation ? implementation(name, headers, input) : state();
    }]));
  services.collectionReady = async () => { calls.push({ name: 'collectionReady' }); return collectionReady; };
  return { calls, services, handle: transport.createIdentityRequestHandler({ origin, audience, services }) };
}
function request({ method = 'GET', path = '/api/account/identity-review', query = `?taxFilingCaseId=${caseId}`,
  headers: extra = {}, omit = [], body: input = { operation: 'submit', input: { synthetic: true } }, signal } = {}) {
  const headers = new Headers({ host: new URL(origin).host, origin, 'sec-fetch-site': 'same-origin',
    'content-type': 'application/json', cookie: 'synthetic-session=not-a-credential', ...extra });
  for (const name of omit) headers.delete(name);
  const encoded = typeof input === 'string' || input instanceof Uint8Array ? input : JSON.stringify(input);
  return new Request(origin + path + query, { method, headers, signal,
    ...(['GET', 'HEAD'].includes(method) ? {} : { body: encoded }) });
}
function privateResponse(response) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('vary'), 'Cookie, Origin, Sec-Fetch-Site');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
}

test('actual handler accepts safe same-origin GET and forwards only case input to the injected protected service', async () => {
  for (const omit of [[], ['origin']]) {
    const f = fixture(); const input = request({ omit }); const response = await f.handle(input);
    assert.equal(response.status, 200); assert.deepEqual(await response.json(), { data: state() });
    assert.deepEqual(f.calls.map(call => call.name), ['readOwnIdentityAccess']);
    assert.deepEqual(f.calls[0].input, { taxFilingCaseId: caseId });
    assert.equal(f.calls[0].headers.get('cookie'), 'synthetic-session=not-a-credential');
    privateResponse(response);
  }
});

test('foreign/missing origin evidence or mismatched host fails before service or body consumption', async () => {
  for (const options of [{ headers: { origin: 'https://foreign.invalid' } }, { headers: { origin: 'null' } },
    { headers: { host: 'foreign.invalid' } }, { headers: { 'sec-fetch-site': 'cross-site' } },
    { omit: ['origin', 'sec-fetch-site'] }]) {
    const f = fixture(); const input = request(options), response = await f.handle(input);
    assert.equal(response.status, 403); assert.deepEqual(f.calls, []); assert.equal(input.bodyUsed, false);
    privateResponse(response);
  }
});

test('GET rejects duplicate case, extra actor/audience fields, wrong path and fragment without dispatch', async () => {
  for (const options of [{ query: '' }, { query: `?taxFilingCaseId=${caseId}&taxFilingCaseId=${caseId}` },
    { query: `?taxFilingCaseId=${caseId}&viewerUserId=forged` }, { query: `?taxFilingCaseId=${caseId}&audience=reviewer` },
    { path: '/api/staff/identity-review' }, { query: `?taxFilingCaseId=${caseId}#fragment` }]) {
    const f = fixture(); const response = await f.handle(request(options));
    assert.ok([400, 404].includes(response.status)); assert.deepEqual(f.calls, []); privateResponse(response);
  }
});

test('disabled real collection refuses POST before reading any identity payload', async () => {
  const f = fixture(); const input = request({ method: 'POST', query: '', body: 'synthetic unread marker' });
  const response = await f.handle(input);
  assert.equal(response.status, 503); assert.equal(input.bodyUsed, false);
  assert.deepEqual(await response.json(), { code: 'IDENTITY_COLLECTION_UNAVAILABLE' });
  assert.deepEqual(f.calls.map(call => call.name), ['collectionReady']); privateResponse(response);
});

test('even a closed collection endpoint rejects a foreign POST before readiness work', async () => {
  const f = fixture(); const input = request({ method: 'POST', query: '', omit: ['origin'] });
  assert.equal((await f.handle(input)).status, 403); assert.equal(input.bodyUsed, false); assert.deepEqual(f.calls, []);
});

test('injected ready-only transport still enforces methods, encoding and advertised byte bound', async () => {
  for (const [options, expected] of [
    [{ method: 'PATCH', query: '' }, 405], [{ method: 'POST' }, 405],
    [{ method: 'POST', query: '', headers: { 'content-type': 'text/plain' } }, 415],
    [{ method: 'POST', query: '', headers: { 'content-encoding': 'gzip' } }, 415],
    [{ method: 'POST', query: '', headers: { 'content-length': '8193' } }, 413],
    [{ method: 'POST', query: '', headers: { 'content-length': '-1' } }, 413],
  ]) {
    const f = fixture({ collectionReady: true }), input = request(options), response = await f.handle(input);
    assert.equal(response.status, expected); assert.equal(input.bodyUsed, false);
    assert.ok(f.calls.every(call => call.name === 'collectionReady')); privateResponse(response);
  }
});

test('injected ready-only transport rejects actual oversize, malformed UTF8/JSON and forged envelopes', async () => {
  for (const input of ['x'.repeat(8193), new Uint8Array([255]), '{', 'null', '[]',
    { operation: 'submit', input: {}, actorUserId: 'forged' }, { operation: 'claim', input: {} },
    { operation: 'submit' }, { operation: 'submit', input: {}, audience: 'reviewer' }]) {
    const f = fixture({ collectionReady: true });
    const response = await f.handle(request({ method: 'POST', query: '', body: input }));
    assert.equal(response.status, 400); assert.deepEqual(f.calls.map(call => call.name), ['collectionReady']); privateResponse(response);
  }
});

test('explicit client operation dispatch stays separate from reviewer operations in DI transport', async () => {
  for (const [operation, expected] of [['bind-self', 'bindOwnTaxpayer'], ['submit', 'submitOwnIdentity']]) {
    const f = fixture({ collectionReady: true });
    const response = await f.handle(request({ method: 'POST', query: '', body: { operation, input: { synthetic: true } } }));
    assert.equal(response.status, 200); assert.deepEqual(f.calls.map(call => call.name), ['collectionReady', expected]);
    assert.deepEqual(f.calls.at(-1).input, { synthetic: true }); privateResponse(response);
  }
  const reviewer = fixture({ audience: 'reviewer' });
  assert.equal((await reviewer.handle(request({ path: '/api/staff/identity-review', query: '' }))).status, 200);
  assert.deepEqual(reviewer.calls.map(call => call.name), ['listIdentityReviews']);
});

test('fixed safe service error codes contain no private exception, query or synthetic cookie', async () => {
  for (const [error, expected, code] of [
    [new APIError('UNAUTHORIZED', { message: 'Synthetic private native detail' }), 401, 'UNAUTHORIZED'],
    [new APIError('FORBIDDEN', { message: 'Synthetic private access detail' }), 403, 'FORBIDDEN'],
    [new APIError('BAD_REQUEST', { code: 'PRIVATE_INPUT' }), 400, 'INVALID_REQUEST'],
    [new APIError('CONFLICT', { code: 'PRIVATE_REVISION' }), 409, 'IDENTITY_CHANGED'],
    [new APIError('CONFLICT', { code: 'REQUEST_KEY_REUSED' }), 409, 'REQUEST_KEY_REUSED'],
    [new APIError('SERVICE_UNAVAILABLE', { code: 'IDENTITY_COLLECTION_UNAVAILABLE' }), 503, 'IDENTITY_COLLECTION_UNAVAILABLE'],
    [new Error('Synthetic private SQL detail'), 503, 'IDENTITY_UNAVAILABLE'],
  ]) {
    const f = fixture({ implementation: async () => { throw error; } });
    const response = await f.handle(request()); assert.equal(response.status, expected);
    assert.deepEqual(await response.json(), { code }); privateResponse(response);
  }
});

test('abort before dispatch or after a service wait never returns a status receipt', async () => {
  const before = new AbortController(); before.abort(); const f = fixture();
  assert.equal((await f.handle(request({ signal: before.signal }))).status, 503); assert.deepEqual(f.calls, []);
  const after = new AbortController(); const delayed = fixture({ implementation: async () => { after.abort(); return state(); } });
  const response = await delayed.handle(request({ signal: after.signal }));
  assert.equal(response.status, 503); assert.deepEqual(await response.json(), { code: 'IDENTITY_UNAVAILABLE' });
});

test('actual route wrapper denies closed methods and denied resource admission before handler import', async () => {
  let admitted = 0, imports = 0;
  const route = load(compiled.route, name => {
    if (name === '@/configuration/authentication-access') return { validateResourceRequest() { admitted++; return null; } };
    imports++; assert.fail(`Denied route imported ${name}`);
  });
  assert.equal((await route.GET(request())).status, 404); assert.equal(admitted, 1); assert.equal(imports, 0);
  assert.equal(route.HEAD().status, 404); assert.equal(admitted, 1);
});

test('actual admitted route passes only server-selected client audience and safe unavailable fallback', async () => {
  let options;
  const route = load(compiled.route, name => {
    if (name === '@/configuration/authentication-access') return { validateResourceRequest: input => input };
    assert.equal(name, '@/server/identity-review/handler');
    return { createIdentityRequestHandler(input) { options = input; return async () => { throw new Error('Synthetic private configuration'); }; } };
  });
  const response = await route.GET(request()); assert.deepEqual(options, { origin, audience: 'client' });
  assert.equal(response.status, 503); assert.deepEqual(await response.json(), { code: 'IDENTITY_UNAVAILABLE' }); privateResponse(response);
});

test('Staff route closes unsupported requests before admission and rejected admission before handler import', async () => {
  const admitted = [];
  const route = load(compiled.staffRoute, name => {
    if (name === '@/configuration/authentication-access') return { validateResourceRequest(input) {
      admitted.push(input);
      return null;
    } };
    assert.fail(`Closed Staff route imported ${name}`);
  });
  const path = '/api/staff/identity-review';
  for (const method of ['HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']) {
    const response = route[method]();
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  for (const options of [{ path: '/api/account/identity-review' }, { query: '?audience=client' },
    { query: '#fragment' }, { method: 'PATCH' }]) {
    assert.equal((await route.GET(request({ path, query: '', ...options }))).status, 404);
  }
  assert.deepEqual(admitted, []);
  const input = request({ path, query: '' });
  const response = await route.GET(input);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(admitted, [input]);
});

test('Staff route selects reviewer dispatch and preserves a private service denial', async () => {
  const f = fixture({
    implementation(name) {
      if (name === 'claimIdentityReview') throw new APIError('FORBIDDEN', { message: 'Synthetic private reviewer detail' });
      return { viewerUserId: 'synthetic-reviewer', items: [], hasMore: false };
    },
  });
  const handlerOptions = [];
  const route = load(compiled.staffRoute, name => {
    if (name === '@/configuration/authentication-access') return { validateResourceRequest: input => input };
    assert.equal(name, '@/server/identity-review/handler');
    return { createIdentityRequestHandler(options) {
      handlerOptions.push(options);
      return transport.createIdentityRequestHandler({ ...options, services: f.services });
    } };
  });
  const path = '/api/staff/identity-review';
  const list = await route.GET(request({ path, query: '' }));
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), { data: { viewerUserId: 'synthetic-reviewer', items: [], hasMore: false } });
  privateResponse(list);
  const claimInput = { taxFilingCaseId: caseId };
  const claim = await route.POST(request({ method: 'POST', path, query: '', body: { operation: 'claim', input: claimInput } }));
  assert.equal(claim.status, 403);
  assert.deepEqual(await claim.json(), { code: 'FORBIDDEN' });
  privateResponse(claim);
  assert.deepEqual(handlerOptions, [{ origin, audience: 'reviewer' }, { origin, audience: 'reviewer' }]);
  assert.deepEqual(f.calls.map(({ name, input }) => ({ name, input })), [
    { name: 'listIdentityReviews', input: undefined },
    { name: 'claimIdentityReview', input: claimInput },
  ]);
});
