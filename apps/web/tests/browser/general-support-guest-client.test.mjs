import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const ts = createRequire(path.join(app, 'package.json'))('typescript');
const loaded = { exports: {} };
const source = await readFile(path.join(app, 'src/features/general-support/guest-http-client.ts'), 'utf8');
new Function('module', 'exports', ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText)(loaded, loaded.exports);
const { createGuestSupportClient, validateGuestSupportResult, GuestSupportRequestError } = loaded.exports;
const { AbortController, Response, ReadableStream, Headers } = globalThis;
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const binding = { viewerId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', ticketId: id, revision: 1, expiresAt: '2026-11-09T12:30:00.000Z' };
const status = (state = 'active') => ({ scope: 'general-support-guest', state, serverNow: '2026-11-09T12:00:00.000Z',
  binding: state === 'active' ? { ...binding } : null,
  challenge: state === 'challenge' ? { id: otherId, expiresAt: '2026-11-09T12:10:00.000Z', resendAt: '2026-11-09T12:01:00.000Z' } : null,
  ticketCreated: state === 'active' });
const message = () => ({ id: otherId, number: '1', body: 'A synthetic guest message', author: { fullName: null, role: 'guest' },
  createdAt: '2026-11-09T12:00:00.000Z' });
const ticket = () => ({ id, subject: 'Synthetic technical request', status: 'open', revision: 1,
  requester: { fullName: null, role: 'guest' }, assignee: null, createdAt: '2026-11-09T12:00:00.000Z',
  updatedAt: '2026-11-09T12:00:00.000Z', resolvedAt: null });
const view = () => ({ ...status(), ticket: ticket(), messages: [message()], nextAfter: null });
const receipt = () => ({ ...status(), ticketId: id, eventId: otherId, revision: 2, action: 'message.created',
  occurredAt: '2026-11-09T12:00:00.000Z', message: message() });

function fakeFetch(t, handler) {
  const original = globalThis.fetch; globalThis.fetch = handler; t.after(() => { globalThis.fetch = original; });
}

test('guest results have a distinct scope, exact private boundary and no native identity fields', () => {
  for (const state of ['required', 'challenge', 'active']) validateGuestSupportResult('status', status(state));
  validateGuestSupportResult('read', view()); validateGuestSupportResult('reply', receipt());
  for (const value of [{ ...status(), scope: 'account' }, { ...status(), viewerUserId: 'native-user' },
    { ...status(), binding: { ...binding, sessionId: 'native-session' } },
    { ...status('required'), binding }, { ...status('active'), challenge: status('challenge').challenge }]) {
    assert.throws(() => validateGuestSupportResult('status', value), GuestSupportRequestError);
  }
  for (const value of [
    { ...view(), ticket: { ...ticket(), requester: { fullName: null, role: 'guest', userId: 'native-user' } } },
    { ...view(), messages: [{ ...message(), author: { ...message().author, userId: 'native-user' } }] },
    { ...view(), ticket: { ...ticket(), id: otherId } }, { ...view(), ticketCreated: false },
    { ...view(), messages: [{ ...message(), number: '9223372036854775808' }] },
  ]) assert.throws(() => validateGuestSupportResult('read', value), GuestSupportRequestError);
  assert.throws(() => validateGuestSupportResult('reply', { ...receipt(), action: 'ticket.created' }), GuestSupportRequestError);
});

test('guest transport projects its own input fields and binds locale without a native viewer', async t => {
  const calls = [];
  fakeFetch(t, async (url, options) => { calls.push({ url, options }); return Response.json({ data: receipt() }); });
  await createGuestSupportClient('/api/general-support/guest', 'sw').request('reply', { ticketId: id, body: message().body,
    requestId: otherId, expectedBinding: { ...binding, nativeUserId: 'forged' }, actorUserId: 'forged', role: 'admin' });
  assert.equal(calls.length, 1); assert.equal(calls[0].url, '/api/general-support/guest');
  assert.equal(calls[0].options.credentials, 'same-origin'); assert.equal(calls[0].options.cache, 'no-store');
  assert.equal(calls[0].options.redirect, 'error'); assert.equal(calls[0].options.headers['x-jambo-finance-locale'], 'sw');
  assert.deepEqual(JSON.parse(calls[0].options.body), { operation: 'reply', input: { ticketId: id, body: message().body,
    requestId: otherId, expectedBinding: binding } });
  for (const endpoint of ['https://other.invalid/api/general-support/guest', '//other.invalid', '/api/general-support/guest?token=private', '/api/../guest']) {
    assert.throws(() => createGuestSupportClient(endpoint));
  }
});

test('the maximum escaped guest message page fits the bounded wire reader', async t => {
  const value = view();
  value.messages = Array.from({ length: 50 }, (_, index) => ({ ...message(),
    id: `dddddddd-dddd-4ddd-8ddd-${String(index + 1).padStart(12, '0')}`, number: String(index + 1),
    body: '\u0001'.repeat(32767) + 'x', author: { fullName: '\u0001'.repeat(4095) + 'N', role: 'staff' } }));
  fakeFetch(t, async () => Response.json({ data: value }));
  const result = await createGuestSupportClient().request('read', { ticketId: id });
  assert.equal(result.messages.length, 50); assert.equal(result.messages[49].number, '50');
});

test('bad JSON, content types, redirects and oversized responses fail closed', async t => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  for (const response of [new Response('not-json', { headers: { 'content-type': 'application/json' } }),
    new Response(new Uint8Array([255]), { headers: { 'content-type': 'application/json' } }),
    new Response(JSON.stringify({ data: status() }), { headers: { 'content-type': 'text/html' } }),
    { redirected: true, headers: new Headers({ 'content-type': 'application/json' }), body: null },
    new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(12_582_913)); controller.close(); } }),
      { headers: { 'content-type': 'application/json' } }),
  ]) {
    globalThis.fetch = async () => response;
    await assert.rejects(createGuestSupportClient().request('status', {}), error => error instanceof GuestSupportRequestError && error.statusCode === 502);
  }
});

test('rate limits retain only bounded retry metadata and safe public errors', async t => {
  fakeFetch(t, async () => Response.json({ code: 'GENERAL_GUEST_RATE_LIMITED' }, { status: 429, headers: { 'retry-after': '60' } }));
  await assert.rejects(createGuestSupportClient().request('status', {}), error => error.code === 'GENERAL_GUEST_RATE_LIMITED'
    && error.retryAfterMs === 60000 && error.message === 'The support action could not be confirmed.');
});

test('aborted reads cannot publish a late guest context', async t => {
  let resolve; const gate = new Promise(done => { resolve = done; });
  fakeFetch(t, async () => { await gate; return Response.json({ data: status() }); });
  const abort = new AbortController(), request = createGuestSupportClient().request('status', {}, abort.signal);
  abort.abort(); resolve(); await assert.rejects(request, error => error.name === 'AbortError');
});
