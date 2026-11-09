import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const source = await readFile(new URL('../../src/features/tax-filing-cases/list-client.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;
const { AbortController, DOMException, Headers, Response, structuredClone } = globalThis;
const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const cursor = { id: caseId, createdAt: '2026-11-08T12:00:00.123456Z' };
const row = () => ({ id: caseId, taxYear: 2026, workflowState: 'DRAFT', revision: 1,
  createdAt: cursor.createdAt, primarySupport: { userId: 'staff-a', fullName: 'Neema Charles',
    role: 'supportStaff', supportRole: 'primary' } });
const page = (scope = 'staff') => ({ viewerUserId: 'staff-viewer', scope,
  taxFilingCases: [row()], nextCursor: null });
const response = (value, options = {}) => new Response(JSON.stringify(value), {
  headers: { 'content-type': 'application/json; charset=utf-8' }, ...options,
});
const signal = () => new AbortController().signal;
function fixture(fetch) {
  const loaded = { exports: {} };
  // Compile this trusted client only; no server, env, database or real network.
  new Function('module', 'exports', 'fetch', 'DOMException', compiled)(loaded, loaded.exports, fetch, DOMException);
  return loaded.exports.createConversationListHttpClient;
}
function safeFailure(statusCode) {
  return (error) => {
    assert.equal(error.statusCode, statusCode);
    assert.equal(error.message, 'Conversation list request failed.');
    assert.ok(!JSON.stringify(error).includes('PRIVATE'));
    return true;
  };
}

test('list client projects scope/cursor and uses native same-origin request controls', async () => {
  const calls = [];
  const port = fixture(async (...args) => { calls.push(args); return response(page('manager')); })();
  const abort = signal();
  const extras = { actorUserId: 'forged', viewerUserId: 'forged', role: 'founder', token: 'PRIVATE_TOKEN', cookie: 'PRIVATE_COOKIE' };
  assert.deepEqual(await port.list({ scope: 'manager', cursor: { ...cursor, ...extras }, ...extras }, abort), page('manager'));
  const [endpoint, options] = calls[0];
  assert.equal(endpoint, '/api/tax-filing-cases/inbox');
  assert.equal(options.method, 'POST');
  assert.equal(options.credentials, 'same-origin');
  assert.equal(options.cache, 'no-store');
  assert.equal(options.redirect, 'error');
  assert.equal(options.signal, abort);
  assert.deepEqual(options.headers, { 'content-type': 'application/json', accept: 'application/json' });
  assert.deepEqual(JSON.parse(options.body), { scope: 'manager', cursor });
  for (const key of Object.keys(extras)) assert.ok(!options.body.includes(key));
});

test('list endpoints reject ambiguous/external paths before any network call', () => {
  const create = fixture(() => assert.fail('No fetch before endpoint validation'));
  for (const endpoint of ['https://example.invalid/inbox', '//example.invalid/inbox', '/\\example.invalid/inbox',
    '/api?actor=founder', '/api#fragment', '/api/../private', '/api%2finbox', '/api//inbox',
    'api/inbox', '', '/', '/api\r\n']) assert.throws(() => create(endpoint), /same-origin absolute path/);
  assert.doesNotThrow(() => create('/custom/tax_cases/inbox'));
});

test('first page omits cursor and empty/internal pages preserve nullable primary names', async () => {
  let submitted;
  const expected = page();
  expected.taxFilingCases[0].primarySupport.fullName = null;
  expected.nextCursor = cursor;
  const port = fixture(async (_url, options) => { submitted = JSON.parse(options.body); return response(expected); })();
  assert.deepEqual(await port.list({ scope: 'staff' }, signal()), expected);
  assert.deepEqual(submitted, { scope: 'staff' });
  expected.taxFilingCases = [];
  expected.nextCursor = null;
  assert.deepEqual(await port.list({ scope: 'staff' }, signal()), expected);
});

test('HTTP denials expose status only, without server details or response-body parsing', async () => {
  for (const status of [400, 401, 403, 409, 413, 429, 500, 503]) {
    const port = fixture(async () => ({ ok: false, status,
      json() { assert.fail('Error bodies may contain private details'); } }))();
    await assert.rejects(port.list({ scope: 'staff' }, signal()), safeFailure(status));
  }
});

test('HTML, redirected and invalid JSON successful responses fail closed', async () => {
  const redirected = response(page());
  Object.defineProperty(redirected, 'redirected', { value: true });
  for (const value of [
    new Response('<html>PRIVATE_ERROR</html>', { headers: { 'content-type': 'text/html' } }),
    new Response('{PRIVATE_BAD_JSON', { headers: { 'content-type': 'application/json' } }),
    new Response(JSON.stringify(page())), redirected,
  ]) {
    const port = fixture(async () => value)();
    await assert.rejects(port.list({ scope: 'staff' }, signal()), safeFailure(502));
  }
});

test('malformed, client-scope and oversized list DTOs never reach the controller', async () => {
  const malformed = [null, [], 'PRIVATE_DATA', {},
    { ...page(), viewerUserId: '' }, { ...page(), viewerUserId: null },
    { ...page(), scope: 'client' }, { ...page(), scope: 'manager' },
    { ...page(), taxFilingCases: {} }, { ...page(), taxFilingCases: Array(51).fill(row()) },
    { ...page(), nextCursor: undefined }, { ...page(), nextCursor: {} },
    { ...page(), nextCursor: { id: 1, createdAt: cursor.createdAt } },
  ];
  for (const field of ['id', 'taxYear', 'workflowState', 'revision', 'createdAt', 'primarySupport']) {
    const value = page(); delete value.taxFilingCases[0][field]; malformed.push(value);
  }
  for (const primarySupport of [undefined, [], 'PRIVATE_DATA', {},
    { ...row().primarySupport, userId: null }, { ...row().primarySupport, fullName: 42 },
    { ...row().primarySupport, role: 'preparer' }, { ...row().primarySupport, supportRole: 'additional' }]) {
    const value = page(); value.taxFilingCases[0].primarySupport = primarySupport; malformed.push(value);
  }
  // A client metadata-only response is valid for a different service, never for this internal list.
  const client = structuredClone(page()); delete client.taxFilingCases[0].primarySupport; malformed.push(client);
  for (const value of malformed) {
    const port = fixture(async () => response(value))();
    await assert.rejects(port.list({ scope: 'staff' }, signal()), safeFailure(502));
  }
});

test('network errors are safe transient failures and aborted fetches remain AbortError', async () => {
  const port = fixture(async () => { throw new Error('PRIVATE_NETWORK_ERROR'); })();
  await assert.rejects(port.list({ scope: 'staff' }, signal()), safeFailure(503));
  const abort = new AbortController(); abort.abort();
  await assert.rejects(port.list({ scope: 'staff' }, abort.signal), { name: 'AbortError' });
});

test('aborting while reading a response body preserves cancellation', async () => {
  const abort = new AbortController();
  const port = fixture(async () => ({ ok: true, redirected: false,
    headers: new Headers({ 'content-type': 'application/json' }),
    async json() { abort.abort(); throw new DOMException('PRIVATE_ABORT_DETAIL', 'AbortError'); },
  }))();
  await assert.rejects(port.list({ scope: 'staff' }, abort.signal), { name: 'AbortError' });
});
