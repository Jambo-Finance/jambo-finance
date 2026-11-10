import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const { Response, AbortController, TextEncoder } = globalThis;

const ts = createRequire(import.meta.url)('typescript');
const output = ts.transpileModule(await readFile(new URL('../../src/features/general-support/http-client.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const loaded = { exports: {} };
new Function('module', 'exports', output)(loaded, loaded.exports);
const { createGeneralSupportClient, GeneralSupportRequestError } = loaded.exports;
const viewer = { viewerUserId: 'synthetic-requester', viewerSessionId: 'synthetic-session' };
const list = () => ({ ...viewer, tickets: [], nextAfterId: null });
async function withFetch(fetch, work) {
  const previous = globalThis.fetch; globalThis.fetch = fetch;
  try { await work(); } finally { globalThis.fetch = previous; }
}
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

test('support transport keeps cookies on an exact local endpoint and projects operation fields', async () => {
  for (const endpoint of ['https://example.invalid/api', '//example.invalid/api', '/api/../support', '/api/support?x=1', '/api/support#x']) {
    assert.throws(() => createGeneralSupportClient(endpoint));
  }
  await withFetch(async (url, options) => {
    assert.equal(url, '/api/general-support');
    assert.equal(options.credentials, 'same-origin'); assert.equal(options.cache, 'no-store'); assert.equal(options.redirect, 'error');
    assert.deepEqual(JSON.parse(options.body), { operation: 'listOwn', input: { limit: 25 } });
    return json({ data: list() });
  }, async () => {
    const result = await createGeneralSupportClient().request('listOwn', { limit: 25, actorUserId: 'forged', emailVerified: true, role: 'admin' });
    assert.deepEqual(result, list());
  });
});

test('every result requires actual viewer user and session binding and the expected DTO', async () => {
  for (const result of [{ tickets: [], nextAfterId: null }, { ...list(), viewerSessionId: '' },
    { ...list(), tickets: [{ id: 'malformed' }] }, { ...list(), nativeToken: 'must-not-enter-the-store' }]) {
    await withFetch(async () => json({ data: result }), async () => {
      await assert.rejects(createGeneralSupportClient().request('listOwn', {}), error => error.statusCode === 502);
    });
  }
});

test('remote error prose never replaces local catalog copy; redirects and HTML fail closed', async () => {
  await withFetch(async () => json({ code: 'GENERAL_SUPPORT_CHANGED', message: 'untrusted remote prose' }, 409), async () => {
    await assert.rejects(createGeneralSupportClient().request('listOwn', {}), error => {
      assert.ok(error instanceof GeneralSupportRequestError); assert.equal(error.statusCode, 409);
      assert.equal(error.code, 'GENERAL_SUPPORT_CHANGED'); assert.doesNotMatch(error.message, /untrusted/); return true;
    });
  });
  for (const response of [new Response('<p>not JSON</p>', { headers: { 'content-type': 'text/html' } }),
    Object.defineProperty(json({ data: list() }), 'redirected', { value: true })]) {
    await withFetch(async () => response, async () => {
      await assert.rejects(createGeneralSupportClient().request('listOwn', {}), error => error.statusCode === 502);
    });
  }
});

test('the response reader enforces its JSON expansion budget and honors cancellation', async () => {
  await withFetch(async () => new Response(new Uint8Array(12_582_913), { headers: { 'content-type': 'application/json' } }), async () => {
    await assert.rejects(createGeneralSupportClient().request('listOwn', {}), error => error.statusCode === 502);
  });
  const abort = new AbortController();
  await withFetch(async () => { abort.abort(); return json({ data: list() }); }, async () => {
    await assert.rejects(createGeneralSupportClient().request('listOwn', {}, abort.signal), error => error.name === 'AbortError');
  });
});

test('a full valid message page remains readable when JSON escapes expand its wire size', async () => {
  const now = '2026-11-09T12:00:00.000Z';
  const body = '\u0001'.repeat(32767) + 'x';
  const author = { userId: viewer.viewerUserId, fullName: '\u0001'.repeat(4095) + 'x', role: 'requester' };
  const data = { ...viewer,
    ticket: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', subject: 'Synthetic response size check',
      status: 'open', revision: 50, requester: author, assignee: null,
      createdAt: now, updatedAt: now, resolvedAt: null },
    messages: Array.from({ length: 50 }, (_, index) => ({
      id: `cccccccc-cccc-4ccc-8ccc-${String(index + 1).padStart(12, '0')}`,
      number: String(index + 1), body, author, createdAt: now,
    })), nextAfter: null,
    permissions: { requester: true, staffRevision: null, membershipRevision: null, assign: false, resolve: false },
  };
  const wire = JSON.stringify({ data });
  assert.ok(new TextEncoder().encode(wire).length > 11_000_000);
  await withFetch(async () => new Response(wire, { headers: { 'content-type': 'application/json' } }), async () => {
    const read = await createGeneralSupportClient().request('read', { ticketId: data.ticket.id, limit: 50 });
    assert.equal(read.messages.length, 50);
    assert.equal(read.messages[49].body, body);
  });
});
