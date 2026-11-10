import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';
import { loadClientConversationHandler } from './client-case-conversation-runtime.mjs';

const require = createRequire(new URL('../../package.json', import.meta.url));
const { APIError } = require('better-auth/api');
const { Headers, Request } = globalThis;
const origin = 'https://client-case.example.test';
const path = '/api/tax-filing-cases/conversation';
function request(payload = { operation: 'read', input: {} }, options = {}) {
  return new Request(origin + (options.path ?? path), {
    method: options.method ?? 'POST',
    headers: { host: new URL(origin).host, origin, 'sec-fetch-site': 'same-origin',
      'content-type': 'application/json', ...options.headers },
    ...((options.method ?? 'POST') !== 'GET' ? { body: options.body ?? JSON.stringify(payload) } : {}),
  });
}
async function fixture() {
  const calls = [];
  const create = await loadClientConversationHandler({
    async readClientCaseConversation(headers, input) {
      calls.push({ operation: 'read', headers: new Headers(headers), input });
      return { viewerUserId: 'native-user', viewerSessionId: 'native-session', workspace: { messages: [] } };
    },
    async replyToClientCaseConversation(headers, input) {
      calls.push({ operation: 'reply', headers: new Headers(headers), input });
      return { viewerUserId: 'native-user', viewerSessionId: 'native-session', message: { id: 'saved' } };
    },
  });
  return { create, calls, handle: create({ origin }) };
}
function privateResponse(response) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
}

test('client conversation transport dispatches only read/reply with copied private headers', async () => {
  const { handle, calls } = await fixture();
  for (const operation of ['read', 'reply']) {
    const input = { taxFilingCaseId: 'case', expectedViewerUserId: 'native-user', expectedViewerSessionId: 'native-session' };
    const response = await handle(request({ operation, input }, { headers: { cookie: 'synthetic-private-cookie' } }));
    assert.equal(response.status, 200); privateResponse(response);
    const result = await response.json();
    assert.equal(result.viewerUserId, 'native-user'); assert.equal(result.viewerSessionId, 'native-session');
    assert.ok(!JSON.stringify(result).includes('synthetic-private-cookie'));
    assert.equal(calls.at(-1).headers.get('cookie'), 'synthetic-private-cookie');
    assert.deepEqual(calls.at(-1).input, input);
  }
  assert.deepEqual(calls.map(value => value.operation), ['read', 'reply']);
});

test('client conversation transport refuses authority modes, malformed envelopes and origin bypasses before service dispatch', async () => {
  const { handle, calls } = await fixture();
  for (const [payload, options, status] of [
    [{ operation: 'assign', input: {} }, {}, 400],
    [{ operation: 'team', input: {} }, {}, 400],
    [{ operation: 'read', input: {}, viewerUserId: 'forged' }, {}, 400],
    [{ operation: 'read', input: [] }, {}, 400],
    [{ operation: 'read' }, {}, 400],
    [null, {}, 400],
    [{ operation: 'read', input: {} }, { headers: { origin: 'https://other.example.test' } }, 403],
    [{ operation: 'read', input: {} }, { headers: { host: 'other.example.test' } }, 403],
    [{ operation: 'read', input: {} }, { headers: { 'sec-fetch-site': 'same-site' } }, 403],
    [{ operation: 'read', input: {} }, { path: `${path}?mode=staff` }, 400],
    [{ operation: 'read', input: {} }, { path: '/api/tax-filing-cases/workspace' }, 404],
    [{ operation: 'read', input: {} }, { method: 'PUT' }, 405],
    [{ operation: 'read', input: {} }, { headers: { 'content-type': 'text/plain' } }, 415],
    [{ operation: 'read', input: {} }, { headers: { 'content-encoding': 'gzip' } }, 415],
    [{ operation: 'read', input: {} }, { headers: { 'content-length': '204801' } }, 413],
    [{ operation: 'read', input: {} }, { headers: { 'content-length': '-1' } }, 413],
    [{ operation: 'read', input: {} }, { body: '{' }, 400],
    [{ operation: 'read', input: {} }, { body: ' '.repeat(204801) }, 400],
  ]) {
    const response = await handle(request(payload, options));
    assert.equal(response.status, status); privateResponse(response);
  }
  assert.equal(calls.length, 0);
});

test('client conversation transport sanitizes session, permission, retry and internal failures', async () => {
  for (const [error, status, code] of [
    [new APIError('UNAUTHORIZED', { code: 'PRIVATE_SESSION_FACT' }), 401, 'UNAUTHORIZED'],
    [new APIError('FORBIDDEN', { code: 'PRIVATE_CASE_FACT' }), 403, 'FORBIDDEN'],
    [new APIError('CONFLICT', { code: 'REQUEST_KEY_REUSED' }), 409, 'CONFLICT'],
    [new APIError('TOO_MANY_REQUESTS', { code: 'PRIVATE_RATE_FACT' }), 429, 'INVALID_REQUEST'],
    [new Error('private SQL / token / body'), 503, 'UNAVAILABLE'],
  ]) {
    const create = await loadClientConversationHandler({ readClientCaseConversation: async () => { throw error; },
      replyToClientCaseConversation: async () => { throw error; } });
    const response = await create({ origin })(request());
    assert.equal(response.status, status); privateResponse(response);
    assert.deepEqual(await response.json(), { code });
  }
});

test('client conversation handler requires an exact origin', async () => {
  const { create } = await fixture();
  for (const value of [`${origin}/`, 'https://name:password@client-case.example.test', 'ftp://client-case.example.test']) {
    assert.throws(() => create({ origin: value }));
  }
});
