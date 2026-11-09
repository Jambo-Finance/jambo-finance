import assert from 'node:assert/strict';
import test from 'node:test';
import { URL } from 'node:url';
import { createClientConversationRequestHandler } from '../browser/client-conversation-request.mjs';

const { Request, ReadableStream } = globalThis;

const origin = 'http://localhost:3417';
function fixture() {
  const calls = [], policy = { recheckResourceAccess: async () => {} };
  const snapshot = { taxFilingCase: { id: 'synthetic-case', taxYear: 2026, workflowState: 'DRAFT' },
    access: { kind: 'client', membershipRevision: 3 },
    permissions: { manageSupport: false, staffReply: null, clientReply: { membershipRevision: 3 }, pickSupportStaff: false },
    supportTeam: { privateStaff: 'must-not-return' }, messages: [{ id: 'message', number: '1',
      authorUserId: 'native-client', body: 'Synthetic reply', createdAt: '2026-11-08T00:00:00.000Z', secret: 'must-not-return' }], nextAfter: null };
  const runtime = {
    async resolveCurrentSession(headers) { calls.push(['resolve', headers]); return { userId: 'native-client' }; },
    async readTaxFilingCaseConversation(headers, input, selectedPolicy) { calls.push(['read', headers, input, selectedPolicy]); return snapshot; },
    async replyAsClient(headers, input, selectedPolicy) { calls.push(['reply', headers, input, selectedPolicy]); return snapshot.messages[0]; },
  };
  return { calls, policy, snapshot, runtime, handle: createClientConversationRequestHandler({ origin, runtime, policy }) };
}
function request(payload = { operation: 'read', input: { taxFilingCaseId: 'synthetic-case' } }, options = {}) {
  const { headers: overrides = {}, ...rest } = options;
  return new Request(origin + '/api/client-workspace', { method: 'POST',
    headers: { origin, host: new URL(origin).host, 'content-type': 'application/json', cookie: 'synthetic-cookie', ...overrides },
    body: JSON.stringify(payload), ...rest });
}

test('client-only read returns a server-derived viewer and omits internal projections', async () => {
  const { handle, calls, policy } = fixture();
  const response = await handle(request());
  assert.equal(response.status, 200);
  const value = await response.json();
  assert.equal(value.viewerUserId, 'native-client');
  assert.deepEqual(value.workspace.permissions, { manageSupport: false, staffReply: null, clientReply: { membershipRevision: 3 } });
  assert.equal(value.workspace.access.membershipRevision, 3);
  assert.ok(!JSON.stringify(value).includes('must-not-return'));
  assert.deepEqual(calls.map(call => call[0]), ['resolve', 'read']);
  assert.equal(calls[1][1].get('cookie'), 'synthetic-cookie');
  assert.deepEqual(calls[1][2], { taxFilingCaseId: 'synthetic-case' });
  assert.equal(calls[1][3].recheckResourceAccess, policy.recheckResourceAccess);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
});

test('reply delegates the exact client membership generation, body and retry key to its real service', async () => {
  const { handle, calls, policy } = fixture();
  const input = { taxFilingCaseId: 'synthetic-case', membershipRevision: 3, clientRequestId: 'synthetic-request', body: 'Original body' };
  const response = await handle(request({ operation: 'reply', input }));
  assert.equal(response.status, 200); assert.ok(!JSON.stringify(await response.json()).includes('must-not-return'));
  assert.equal((await handle(request({ operation: 'reply', input }))).status, 200);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call[0] === 'reply' && call[3].recheckResourceAccess === policy.recheckResourceAccess));
  assert.deepEqual(calls[0][2], input); assert.deepEqual(calls[1][2], input);
});

test('staff/manager snapshots and raw service errors never become client responses', async () => {
  for (const kind of ['staff', 'manager']) {
    const { handle, snapshot } = fixture(); snapshot.access.kind = kind;
    const response = await handle(request());
    assert.equal(response.status, 403); assert.deepEqual(await response.json(), { code: 'FORBIDDEN' });
  }
  for (const statusCode of [400, 401, 403, 409, 429, 500, 502]) {
    const { handle, runtime } = fixture();
    runtime.readTaxFilingCaseConversation = async () => { throw Object.assign(new Error('private SQL token details'), { statusCode }); };
    const response = await handle(request());
    assert.equal(response.status, [400, 401, 403, 409, 429].includes(statusCode) ? statusCode : 500);
    assert.ok(!JSON.stringify(await response.json()).includes('private'));
  }
});

test('origin/host/method/encoding guards reject before any native service access', async () => {
  const variants = [
    [{ headers: { origin: 'https://foreign.invalid' } }, 403], [{ headers: { host: 'foreign.invalid' } }, 403],
    [{ headers: { 'sec-fetch-site': 'cross-site' } }, 403], [{ headers: { 'sec-fetch-site': 'none' } }, 403],
    [{ method: 'PUT' }, 405], [{ headers: { 'content-type': 'text/plain' } }, 415],
    [{ headers: { 'content-encoding': 'gzip' } }, 415], [{ headers: { 'content-length': '204801' } }, 413],
  ];
  for (const [options, status] of variants) {
    const { handle, calls } = fixture();
    assert.equal((await handle(request(undefined, options))).status, status); assert.equal(calls.length, 0);
  }
});

test('unknown operations, browser authority fields and oversized chunked bodies are rejected before delegation', async () => {
  for (const payload of [null, [], { operation: 'assign', input: {} },
    { operation: 'read', userId: 'founder', input: { taxFilingCaseId: 'synthetic-case' } },
    { operation: 'read', input: { taxFilingCaseId: 'synthetic-case', role: 'manager' } },
    { operation: 'reply', input: { taxFilingCaseId: 'synthetic-case', grantId: 'staff-grant', membershipRevision: 3, clientRequestId: 'r', body: 'b' } },
    { operation: 'reply', input: { taxFilingCaseId: 'synthetic-case', membershipRevision: 3, body: 'b' } }]) {
    const { handle, calls } = fixture();
    assert.equal((await handle(request(payload))).status, 400); assert.equal(calls.length, 0);
  }
  const { handle, calls } = fixture();
  const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(204_801)); controller.close(); } });
  assert.equal((await handle(request(undefined, { body, duplex: 'half' }))).status, 400);
  assert.equal(calls.length, 0);
});
