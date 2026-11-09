import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const source = await readFile(new URL('../../src/features/tax-filing-cases/conversation-client.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;
const { AbortController, DOMException, Response } = globalThis;

function fixture(fetch) {
  const compiledModule = { exports: {} };
  new Function('module', 'exports', 'fetch', 'DOMException', compiled)(compiledModule, compiledModule.exports, fetch, DOMException);
  return compiledModule.exports.createConversationHttpClient;
}
const response = (value, options = {}) => new Response(JSON.stringify(value), {
  headers: { 'content-type': 'application/json; charset=utf-8' }, ...options,
});
const signal = () => new AbortController().signal;

test('workspace HTTP port preserves the six operation payloads and native request security settings', async () => {
  const calls = [];
  const result = { viewerUserId: 'founder', workspace: { taxFilingCase: { id: 'case' } } };
  const port = fixture(async (...args) => { calls.push(args); return response(result); })();
  const abort = signal();
  const inputs = {
    read: { taxFilingCaseId: 'case', after: '25' },
    team: { taxFilingCaseId: 'case', cursor: { userId: 'staff', supportRole: 'primary' } },
    staff: { taxFilingCaseId: 'case', afterUserId: 'staff' },
    reply: { taxFilingCaseId: 'case', grantId: 'grant', clientRequestId: 'same-key', body: 'Same body' },
    revoke: { taxFilingCaseId: 'case', grantId: 'grant', expectedTaxFilingCaseRevision: 2, reason: 'Support complete', requestId: 'same-removal-key' },
    assign: { taxFilingCaseId: 'case', staffUserId: 'staff', kind: 'escalation',
      expectedTaxFilingCaseRevision: 2, reason: 'Additional support', requestId: 'same-assignment-key' },
  };
  for (const [operation, input] of Object.entries(inputs)) {
    assert.deepEqual(await port[operation](input, abort), result);
  }
  for (const [[operation, input], [endpoint, options]] of Object.entries(inputs).map((row, index) => [row, calls[index]])) {
    assert.equal(endpoint, '/api/tax-filing-cases/workspace');
    assert.equal(options.method, 'POST');
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'error');
    assert.equal(options.signal, abort);
    assert.deepEqual(options.headers, { 'content-type': 'application/json', accept: 'application/json' });
    assert.deepEqual(JSON.parse(options.body), { operation, input });
  }
});

test('only unambiguous same-origin root-relative endpoints are accepted', () => {
  const create = fixture(() => assert.fail('Endpoint validation must precede network access'));
  for (const endpoint of ['https://example.com/api', '//example.com/api', '/\\example.com/api',
    '/api?actor=other', '/api#fragment', '/api/../private', '/api%2fprivate', '/api//private',
    '/api\r\n', 'api/workspace', '', '/']) {
    assert.throws(() => create(endpoint), /same-origin absolute path/);
  }
  assert.doesNotThrow(() => create('/local-api/tax_filing/workspace'));
});

test('browser identity, credentials and role extras are omitted from every payload', async () => {
  const calls = [];
  const port = fixture(async (_endpoint, options) => {
    calls.push(JSON.parse(options.body));
    return response({ viewerUserId: 'guarded', workspace: {} });
  })('/local/workspace');
  const extras = { actorUserId: 'forged', viewerUserId: 'forged', sessionId: 'private', token: 'private', role: 'founder' };
  await port.read({ taxFilingCaseId: 'case', ...extras }, signal());
  await port.team({ taxFilingCaseId: 'case', cursor: { userId: 'staff', supportRole: 'primary', ...extras }, ...extras }, signal());
  await port.staff({ taxFilingCaseId: 'case', ...extras }, signal());
  await port.reply({ taxFilingCaseId: 'case', grantId: 'grant', clientRequestId: 'key', body: 'Reply', ...extras }, signal());
  await port.assign({ taxFilingCaseId: 'case', staffUserId: 'staff', kind: 'primary',
    expectedTaxFilingCaseRevision: 1, reason: 'Assign', requestId: 'key', ...extras }, signal());
  await port.revoke({ taxFilingCaseId: 'case', grantId: 'grant', expectedTaxFilingCaseRevision: 2,
    reason: 'Support complete', requestId: 'key', ...extras }, signal());
  for (const call of calls) {
    const payload = JSON.stringify(call);
    for (const name of Object.keys(extras)) assert.ok(!payload.includes(name));
    assert.ok(!payload.includes('private') && !payload.includes('forged'));
  }
});

test('HTTP failures retain only safe status codes and never expose response details', async () => {
  for (const status of [400, 401, 403, 409, 413, 429, 500, 503]) {
    const port = fixture(async () => response({ code: 'PRIVATE_DATABASE_DETAIL',
      message: 'secret SQL and credentials', stack: 'private stack' }, { status }))();
    await assert.rejects(port.read({ taxFilingCaseId: 'case' }, signal()), (error) => {
      assert.equal(error.statusCode, status);
      assert.equal(error.body.code, status === 401 ? 'UNAUTHORIZED'
        : status === 403 ? 'FORBIDDEN' : status === 409 ? 'TAX_FILING_CASE_CHANGED' : 'WORKSPACE_REQUEST_FAILED');
      assert.ok(!JSON.stringify(error).includes('PRIVATE') && !error.message.includes('secret'));
      return true;
    });
  }
});

test('malformed or unexpected successful responses fail safely', async () => {
  const malformed = [
    () => new Response('<html>private error</html>', { headers: { 'content-type': 'text/html' } }),
    () => new Response('{private invalid JSON', { headers: { 'content-type': 'application/json' } }),
    () => response(null), () => response([]), () => response('private'),
    () => response({ workspace: {} }), () => response({ viewerUserId: '', workspace: {} }),
    () => response({ viewerUserId: 'founder', workspace: null }),
  ];
  for (const makeResponse of malformed) {
    const port = fixture(async () => makeResponse())();
    await assert.rejects(port.read({ taxFilingCaseId: 'case' }, signal()), (error) => {
      assert.equal(error.statusCode, 502);
      assert.equal(error.message, 'Workspace request failed.');
      return true;
    });
  }
});

test('all successful operations require a native viewer identifier', async () => {
  const input = { taxFilingCaseId: 'case', cursor: { userId: 'staff', supportRole: 'primary' } };
  for (const operation of ['read', 'team', 'staff', 'reply', 'assign', 'revoke']) {
    for (const viewerUserId of [undefined, '', null, 42]) {
      const port = fixture(async () => response({ viewerUserId, workspace: {} }))();
      await assert.rejects(port[operation](input, signal()), error => error.statusCode === 502);
    }
  }
});

test('network errors become safe transient failures and cancellation preserves AbortError', async () => {
  const port = fixture(async () => { throw new Error('private network error'); })();
  await assert.rejects(port.read({ taxFilingCaseId: 'case' }, signal()), (error) => {
    assert.equal(error.statusCode, 503); assert.equal(error.message, 'Workspace request failed.'); return true;
  });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(port.read({ taxFilingCaseId: 'case' }, controller.signal), { name: 'AbortError' });
});
