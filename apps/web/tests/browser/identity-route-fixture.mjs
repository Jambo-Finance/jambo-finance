import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL, URL } from 'node:url';


export async function loadIdentityRouteFixture(audience) {
  const require = createRequire(import.meta.url);
  const ts = require('typescript');
  const { APIError, isAPIError } = await import(pathToFileURL(require.resolve('better-auth/api')));
  const otherRoute = audience === 'reviewer' ? 'route' : 'staffRoute';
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
  const compiled = Object.fromEntries(await Promise.all(Object.entries(sourceFiles).filter(([key]) => key !== otherRoute).map(async ([key, file]) => [key,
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
  return { APIError, AbortController, caseId, compiled, fixture, load, origin, privateResponse, request, state, transport };
}
