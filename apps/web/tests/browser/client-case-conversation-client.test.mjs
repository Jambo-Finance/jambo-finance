import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const { Response, AbortController } = globalThis;

const ts = createRequire(import.meta.url)('typescript');
const stateModule = { exports: {} };
new Function('module', 'exports', ts.transpileModule(await readFile(new URL('../../src/features/tax-filing-cases/email-delivery.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(stateModule, stateModule.exports);
const source = await readFile(new URL('../../src/features/tax-filing-cases/client-conversation-client.ts', import.meta.url), 'utf8');
const loaded = { exports: {} };
new Function('module', 'exports', 'require', ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText)(loaded, loaded.exports, name => { assert.equal(name, './email-delivery'); return stateModule.exports; });
const { createClientConversationClient } = loaded.exports;
const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', messageId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const binding = { expectedViewerUserId: 'synthetic-client', expectedViewerSessionId: 'synthetic-session' };
const message = { id: messageId, number: '1', authorUserId: binding.expectedViewerUserId,
  authorName: 'Synthetic Client Full Name', body: 'A synthetic case question.', createdAt: '2026-11-09T12:00:00.000Z' };
const read = () => ({ viewerUserId: binding.expectedViewerUserId, viewerSessionId: binding.expectedViewerSessionId,
  workspace: { taxFilingCase: { id: caseId, taxYear: 2026, workflowState: 'DRAFT', revision: 1 },
    membershipRevision: 1, messages: [message], nextAfter: null } });
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
async function withFetch(fetch, work) { const previous = globalThis.fetch; globalThis.fetch = fetch; try { await work(); } finally { globalThis.fetch = previous; } }

test('client conversation uses an exact local endpoint and explicit viewer preconditions without actor fields', async () => {
  for (const endpoint of ['https://example.invalid/api', '//example.invalid/api', '/api/../conversation', '/api/conversation?x=1', '/api/conversation#x']) {
    assert.throws(() => createClientConversationClient(endpoint));
  }
  await withFetch(async (url, options) => {
    assert.equal(url, '/api/tax-filing-cases/conversation');
    assert.equal(options.credentials, 'same-origin'); assert.equal(options.cache, 'no-store'); assert.equal(options.redirect, 'error');
    assert.equal(options.headers['x-jambo-finance-locale'], 'sw');
    assert.deepEqual(JSON.parse(options.body), { operation: 'read', input: { taxFilingCaseId: caseId, ...binding } });
    return json(read());
  }, async () => {
    const client = createClientConversationClient(); client.setLocale('sw');
    assert.deepEqual(await client.read({ taxFilingCaseId: caseId, ...binding, role: 'admin', actorUserId: 'forged' }, new AbortController().signal), read());
    assert.throws(() => client.setLocale('ar'));
  });
});

test('reply transport projects only the immutable client command and returns its nested message', async () => {
  const input = { taxFilingCaseId: caseId, ...binding, membershipRevision: 3, clientRequestId: messageId, body: message.body };
  await withFetch(async (_url, options) => {
    assert.deepEqual(JSON.parse(options.body), { operation: 'reply', input });
    return json({ viewerUserId: binding.expectedViewerUserId, viewerSessionId: binding.expectedViewerSessionId, message });
  }, async () => {
    const value = await createClientConversationClient().reply({ ...input, grantId: 'forged', actorSessionId: 'forged' }, new AbortController().signal);
    assert.deepEqual(value.message, message);
  });
});

test('strict client DTO rejects leaked staff controls, unknown credentials and malformed page ordering', async () => {
  const invalid = [
    { ...read(), viewerSessionId: '' }, { ...read(), nativeToken: 'not-permitted' },
    { ...read(), workspace: { ...read().workspace, supportTeam: [] } },
    { ...read(), workspace: { ...read().workspace, membershipRevision: 0 } },
    { ...read(), workspace: { ...read().workspace, messages: [{ ...message, body: '\0' }] } },
    { ...read(), workspace: { ...read().workspace, messages: [message, message] } },
    { ...read(), workspace: { ...read().workspace, nextAfter: '2' } },
  ];
  for (const value of invalid) await withFetch(async () => json(value), async () => {
    await assert.rejects(createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, new AbortController().signal), error => error.statusCode === 502);
  });
});

test('remote prose, redirects and non-JSON cannot enter client conversation state', async () => {
  await withFetch(async () => json({ message: 'Untrusted provider detail', code: 'FORBIDDEN' }, 403), async () => {
    await assert.rejects(createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, new AbortController().signal), error => {
      assert.equal(error.statusCode, 403); assert.doesNotMatch(error.message, /Untrusted/); return true;
    });
  });
  for (const response of [new Response('<p>private HTML</p>', { headers: { 'content-type': 'text/html' } }),
    Object.defineProperty(json(read()), 'redirected', { value: true })]) {
    await withFetch(async () => response, async () => {
      await assert.rejects(createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, new AbortController().signal), error => error.statusCode === 502);
    });
  }
});

test('response byte limit and caller abort stop oversized or late reads', async () => {
  await withFetch(async () => new Response(new Uint8Array(12_582_913), { headers: { 'content-type': 'application/json' } }), async () => {
    await assert.rejects(createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, new AbortController().signal), error => error.statusCode === 502);
  });
  const abort = new AbortController();
  await withFetch(async () => { abort.abort(); return json(read()); }, async () => {
    await assert.rejects(createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, abort.signal), error => error.name === 'AbortError');
  });
});

test('a full escaped Unicode page remains valid within the bounded response budget', async () => {
  const body = '\u0001'.repeat(32767) + 'x';
  const value = read();
  value.workspace.messages = Array.from({ length: 50 }, (_item, index) => ({ ...message,
    id: `bbbbbbbb-bbbb-4bbb-8bbb-${String(index + 1).padStart(12, '0')}`, number: String(index + 1), body }));
  await withFetch(async () => json(value), async () => {
    const result = await createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, new AbortController().signal);
    assert.equal(result.workspace.messages.length, 50); assert.equal(result.workspace.messages[49].body, body);
  });
});

test('email service acceptance is an explicit optional state; unknown delivered claims are rejected', async () => {
  const value = read(); value.workspace.messages[0] = { ...message, emailDelivery: 'accepted' };
  await withFetch(async () => json(value), async () => {
    const result = await createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, new AbortController().signal);
    assert.equal(result.workspace.messages[0].emailDelivery, 'accepted');
  });
  value.workspace.messages[0].emailDelivery = 'delivered';
  await withFetch(async () => json(value), async () => {
    await assert.rejects(createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, new AbortController().signal), error => error.statusCode === 502);
  });
});
