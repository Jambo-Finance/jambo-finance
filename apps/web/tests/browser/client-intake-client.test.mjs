import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { clearTimeout, setTimeout } from 'node:timers';
import { URL } from 'node:url';

const { AbortController, AbortSignal, Response, ReadableStream, TextEncoder, queueMicrotask } = globalThis;

const ts = createRequire(import.meta.url)('typescript');
const compiled = ts.transpileModule(await readFile(new URL('../../src/features/client-account/intake-client.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const requestId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const signal = () => new AbortController().signal;
const answers = () => ({ filingStatus: 'single', residenceState: 'CA', dependentCount: 0 });
const intake = () => ({ taxFilingCaseId: caseId, taxYear: 2026, revision: 0, answers: answers(), updatedAt: '2026-11-09T12:00:00.000Z' });
const result = () => ({ viewerUserId: 'client-a', intake: intake() });
const list = () => ({ viewerUserId: 'client-a', drafts: [{ taxFilingCaseId: caseId, taxYear: 2026, revision: 0, updatedAt: intake().updatedAt }] });
const response = (data, options = {}) => Response.json({ data }, options);
function fixture(fetch) {
  const loaded = { exports: {} };
  new Function('module', 'exports', 'fetch', compiled)(loaded, loaded.exports, fetch);
  return loaded.exports;
}
function safeFailure(statusCode, code) {
  return error => {
    assert.equal(error.statusCode, statusCode); if (code) assert.equal(error.code, code);
    assert.equal(error.message, 'Intake request failed.'); assert.ok(!JSON.stringify(error).includes('PRIVATE')); return true;
  };
}

test('client projects the four exact operations without actor/credential fields', async () => {
  const calls = [];
  const client = fixture(async (endpoint, options) => { calls.push({ endpoint, options });
    return response(JSON.parse(options.body).operation === 'list' ? list() : result());
  }).createIntakeClient();
  const extras = { viewerUserId: 'forged', actorUserId: 'forged', role: 'founder', token: 'PRIVATE_TOKEN' };
  await client.list(extras, signal());
  await client.read({ taxFilingCaseId: caseId, ...extras }, signal());
  await client.createOrResume({ taxYear: 2026, requestId, ...extras }, signal());
  await client.save({ taxFilingCaseId: caseId, expectedRevision: 0, requestId, answers: answers(), ...extras }, signal());
  assert.deepEqual(calls.map(call => JSON.parse(call.options.body)), [
    { operation: 'list', input: {} }, { operation: 'read', input: { taxFilingCaseId: caseId } },
    { operation: 'create-or-resume', input: { taxYear: 2026, requestId } },
    { operation: 'save', input: { taxFilingCaseId: caseId, expectedRevision: 0, requestId, answers: answers() } },
  ]);
  for (const { endpoint, options } of calls) {
    assert.equal(endpoint, '/api/account/intake'); assert.equal(options.method, 'POST');
    assert.equal(options.credentials, 'same-origin'); assert.equal(options.cache, 'no-store'); assert.equal(options.redirect, 'error');
    assert.deepEqual(options.headers, { accept: 'application/json', 'content-type': 'application/json' });
    assert.ok(options.signal instanceof AbortSignal); assert.ok(!options.body.includes('PRIVATE'));
  }
});

test('external and ambiguous endpoint paths and unbounded deadlines fail before fetch', () => {
  const create = fixture(() => assert.fail('No fetch')).createIntakeClient;
  for (const endpoint of ['https://example.invalid/api', '//example.invalid/api', '/\\example/api', '/api//intake', '/api/../private',
    '/api%2fintake', '/api?role=founder', '/api#fragment', '/api/', 'api/intake', '/', '']) assert.throws(() => create(endpoint), /same-origin/);
  for (const timeoutMilliseconds of [0, -1, 30_001, Infinity, 1.5]) assert.throws(() => create(undefined, { timeoutMilliseconds }), /bounded/);
});

test('invalid outgoing answers/IDs/revisions are rejected locally', () => {
  const client = fixture(() => assert.fail('No fetch for invalid input')).createIntakeClient();
  for (const input of [{ taxFilingCaseId: 'wrong' }, { taxFilingCaseId: ' ' + caseId }]) {
    assert.throws(() => client.read(input, signal()), safeFailure(400, 'INVALID_REQUEST'));
  }
  for (const patch of [{ expectedRevision: -1 }, { expectedRevision: 1.5 }, { requestId: 'wrong' },
    { answers: { ...answers(), filingStatus: 'joint' } }, { answers: { ...answers(), residenceState: 'XX' } },
    { answers: { ...answers(), dependentCount: 100 } }, { answers: { ...answers(), dependentCount: -1 } },
    { answers: { ...answers(), dependentCount: 1.2 } }, { answers: { ...answers(), ssn: 'PRIVATE' } }]) {
    assert.throws(() => client.save({ taxFilingCaseId: caseId, expectedRevision: 0, requestId, answers: answers(), ...patch }, signal()), safeFailure(400));
  }
  assert.throws(() => client.createOrResume({ taxYear: 2025, requestId }, signal()), safeFailure(400));
});

test('revision zero and nullable answers are valid without implying completed intake', async () => {
  const value = result(); value.intake.answers = { filingStatus: null, residenceState: null, dependentCount: null };
  const client = fixture(async () => response(value)).createIntakeClient();
  assert.deepEqual(await client.read({ taxFilingCaseId: caseId }, signal()), value);
});

test('only bounded known error codes escape; 401/403 discard even private non-JSON bodies', async () => {
  for (const statusCode of [400, 401, 403, 409, 413, 429, 500, 503]) {
    const client = fixture(async () => Response.json({ code: 'PRIVATE_CODE', message: 'PRIVATE_MESSAGE', stack: 'PRIVATE_STACK' }, { status: statusCode })).createIntakeClient();
    await assert.rejects(client.list({}, signal()), safeFailure(statusCode));
  }
  for (const statusCode of [401, 403]) {
    const client = fixture(async () => new Response('<html>PRIVATE</html>', { status: statusCode })).createIntakeClient();
    await assert.rejects(client.list({}, signal()), safeFailure(statusCode, statusCode === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN'));
  }
  const client = fixture(async () => Response.json({ code: 'INTAKE_SELECTION_REQUIRED', detail: 'PRIVATE' }, { status: 409 })).createIntakeClient();
  await assert.rejects(client.createOrResume({ taxYear: 2026, requestId }, signal()), safeFailure(409, 'INTAKE_SELECTION_REQUIRED'));
});

test('HTML, redirected, invalid UTF-8/JSON, oversized and unexpected envelopes fail closed', async () => {
  const redirect = response(result()); Object.defineProperty(redirect, 'redirected', { value: true });
  const values = [new Response('<html>PRIVATE</html>', { headers: { 'content-type': 'text/html' } }), redirect,
    new Response('{PRIVATE', { headers: { 'content-type': 'application/json' } }),
    new Response(new Uint8Array([0xff, 0xfe]), { headers: { 'content-type': 'application/json' } }),
    new Response('x'.repeat(65_537), { headers: { 'content-type': 'application/json' } }),
    response(result(), { headers: { 'content-length': '65537' } }),
    Response.json({ data: result(), secret: 'PRIVATE' })];
  for (const value of values) {
    const client = fixture(async () => value).createIntakeClient();
    await assert.rejects(client.read({ taxFilingCaseId: caseId }, signal()), safeFailure(502));
  }
});

test('malformed identity/intake fields and extra private fields never reach controllers', async () => {
  const malformed = [null, [], {}, { ...result(), viewerUserId: '' }, { ...result(), viewerUserId: 42 },
    { ...result(), secret: 'PRIVATE' }];
  for (const patch of [{ taxFilingCaseId: 'wrong' }, { taxYear: 2025 }, { revision: -1 }, { revision: 0.5 },
    { updatedAt: 'not a date' }, { answers: [] }, { answers: { ...answers(), dependentCount: 100 } },
    { answers: { ...answers(), residenceState: 'ca' } }, { answers: { ...answers(), filingStatus: 'unsupported' } },
    { answers: { ...answers(), hidden: 'PRIVATE' } }, { internal: 'PRIVATE' }]) malformed.push({ ...result(), intake: { ...intake(), ...patch } });
  for (const field of ['taxFilingCaseId', 'taxYear', 'revision', 'answers', 'updatedAt']) {
    const value = result(); delete value.intake[field]; malformed.push(value);
  }
  for (const value of malformed) {
    const client = fixture(async () => response(value)).createIntakeClient();
    await assert.rejects(client.read({ taxFilingCaseId: caseId }, signal()), safeFailure(502));
  }
  for (const value of [{ ...list(), drafts: Array(51).fill(list().drafts[0]) }, { ...list(), drafts: [...list().drafts, ...list().drafts] },
    { ...list(), drafts: [{ ...list().drafts[0], answers: answers() }] }]) {
    const client = fixture(async () => response(value)).createIntakeClient();
    await assert.rejects(client.list({}, signal()), safeFailure(502));
  }
});

test('parent abort is preserved before fetch and while reading a body', async () => {
  const parent = new AbortController(); parent.abort();
  const first = fixture(() => assert.fail('Aborted calls cannot fetch')).createIntakeClient();
  await assert.rejects(first.list({}, parent.signal), { name: 'AbortError' });
  const active = new AbortController(); let cancelled = false;
  const client = fixture(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"data":')); queueMicrotask(() => active.abort()); },
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'application/json' } })).createIntakeClient();
  await assert.rejects(client.list({}, active.signal), { name: 'AbortError' }); assert.equal(cancelled, true);
});

test('deadline bounds an ignoring fetch and an unfinished response body', async () => {
  const keepAlive = setTimeout(() => {}, 100);
  try {
    const pendingFetch = fixture(() => new Promise(() => {})).createIntakeClient(undefined, { timeoutMilliseconds: 5 });
    await assert.rejects(pendingFetch.list({}, signal()), safeFailure(503));
    let cancelled = false;
    const pendingBody = fixture(async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }),
      { headers: { 'content-type': 'application/json' } })).createIntakeClient(undefined, { timeoutMilliseconds: 5 });
    await assert.rejects(pendingBody.list({}, signal()), safeFailure(503)); assert.equal(cancelled, true);
  } finally { clearTimeout(keepAlive); }
});
