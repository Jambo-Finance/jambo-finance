import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const require = createRequire(import.meta.url); const ts = require('typescript');
const source = await readFile(new URL('../../src/features/staff-session/http-client.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const { Response, AbortController, DOMException } = globalThis;
const group = '0597cd38-1dd8-4b10-a345-a17068691da1';
const revision = '18399bb4-e9b7-427c-8891-808dcaa29e2f';
const valid = () => ({ state: 'active', policy: 'staff', reason: null, signInId: group, revision,
  serverNow: '2026-11-07T12:00:00.000Z', warningAt: '2026-11-07T12:04:00.000Z',
  idleExpiresAt: '2026-11-07T12:05:00.000Z', absoluteExpiresAt: '2026-11-07T20:00:00.000Z' });
const response = (body, options = {}) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' }, ...options });
const signal = () => new AbortController().signal;
function factory(fetch, scope = 'staff') { const compiledModule = { exports: {} }; new Function('module', 'exports', 'fetch', 'DOMException', compiled)(compiledModule, compiledModule.exports, fetch, DOMException); return scope === 'account' ? compiledModule.exports.createAccountSessionHttpPort : compiledModule.exports.createStaffSessionHttpPort; }

test('status is read-only GET and writes project only the expected current-group fields', async () => {
  const calls = []; const port = factory(async (...args) => { calls.push(args); return response(valid()); })();
  const abort = signal(); await port.status(abort);
  await port.activity({ signInId: group, revision, actorUserId: 'forged', role: 'founder', timestamp: 'forged' }, abort);
  await port.lock({ signInId: group, token: 'private', revision: '8' }, abort);
  assert.deepEqual(calls.map(([url, input]) => [url, input.method]), [
    ['/api/session-policy/status', 'GET'], ['/api/session-policy/activity', 'POST'], ['/api/session-policy/lock', 'POST']]);
  assert.equal(calls[0][1].body, undefined);
  assert.deepEqual(JSON.parse(calls[1][1].body), { signInId: group, revision });
  assert.deepEqual(JSON.parse(calls[2][1].body), { signInId: group });
  for (const [, input] of calls) {
    assert.equal(input.credentials, 'same-origin'); assert.equal(input.cache, 'no-store'); assert.equal(input.redirect, 'error'); assert.equal(input.signal, abort);
    assert.ok(!JSON.stringify(input).includes('forged') && !JSON.stringify(input).includes('private'));
  }
});

test('foreign and ambiguous base paths fail before cookies or network are used', () => {
  const create = factory(() => assert.fail('No network expected'));
  for (const base of ['https://other.invalid/api', '//other.invalid', '/api/../other', '/api?role=founder', '/api#x',
    '/api%2fother', '/api//policy', '/api\\policy', 'api/policy', '/', '/api/']) assert.throws(() => create(base), /same-origin absolute path/);
  assert.doesNotThrow(() => create('/local-policy'));
});

test('all declared denial states remain safe DTOs and cannot be mistaken for active admission', async () => {
  for (const state of ['signed-out', 'unavailable', 'setup-required', 'recovery-restricted', 'reauthentication-required', 'locked']) {
    const value = { state, policy: 'staff', reason: 'SESSION_REQUIRED', signInId: null, revision: null,
      serverNow: null, warningAt: null, idleExpiresAt: null, absoluteExpiresAt: null };
    const port = factory(async () => response(value))(); assert.deepEqual(await port.status(signal()), value);
  }
});

test('malformed active state, wrong policy, hidden credentials and impossible deadlines fail closed', async () => {
  const values = [null, [], 'private', {}, { ...valid(), token: 'private' }, { ...valid(), policy: 'client' },
    { ...valid(), state: 'unknown' }, { ...valid(), reason: 'PRIVATE_DB_ERROR' }, { ...valid(), signInId: '' },
    { ...valid(), revision: 7 }, { ...valid(), revision: '0' }, { ...valid(), serverNow: 'not a date' },
    { ...valid(), idleExpiresAt: null }, { ...valid(), absoluteExpiresAt: '2020-01-01T00:00:00.000Z' },
    { ...valid(), warningAt: '2027-01-01T00:00:00.000Z' }];
  for (const value of values) {
    const port = factory(async () => response(value))();
    await assert.rejects(port.status(signal()), (error) => error.statusCode === 502 && !error.message.includes('private'));
  }
});

test('HTML, malformed JSON and mismatched response MIME are not accepted as policy facts', async () => {
  const makers = [() => new Response('<html>secret</html>'), () => new Response('{broken', { headers: { 'content-type': 'application/json' } })];
  for (const make of makers) await assert.rejects(factory(async () => make())().status(signal()), (error) => error.statusCode === 502);
});

test('HTTP errors preserve only the status for safe catalog feedback', async () => {
  for (const status of [400, 401, 403, 409, 413, 415, 429, 503]) {
    const port = factory(async () => response({ code: 'SECRET', message: 'private credentials and SQL' }, { status }))();
    await assert.rejects(port.status(signal()), (error) => error.statusCode === status
      && error.message === 'Session policy request failed.' && !JSON.stringify(error).includes('SECRET'));
  }
});

test('network uncertainty and canceled observations remain distinct without leaking underlying text', async () => {
  const port = factory(async () => { throw new Error('private connection string'); })();
  await assert.rejects(port.status(signal()), (error) => error.statusCode === 503 && !error.message.includes('private'));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(port.status(controller.signal), { name: 'AbortError' });
});

test('own-account transport uses its facade and accepts only server-selected client/staff/Admin policy', async () => {
  for (const policy of ['client', 'staff', 'admin']) {
    const calls = [];
    const port = factory(async (...args) => { calls.push(args); return response({ ...valid(), policy }); }, 'account')();
    const abort = signal();
    assert.equal((await port.status(abort)).policy, policy);
    await port.activity({ signInId: group, revision }, abort); await port.lock({ signInId: group }, abort);
    assert.deepEqual(calls.map(([url, input]) => [url, input.method]), [
      ['/api/account/session/status', 'GET'], ['/api/account/session/activity', 'POST'], ['/api/account/session/lock', 'POST']]);
  }
  for (const policy of ['forged', null, undefined]) {
    const port = factory(async () => response({ ...valid(), policy }), 'account')();
    await assert.rejects(port.status(signal()), error=>error.statusCode === 502);
  }
});

test('staff transport accepts server-selected Admin deadlines without choosing timing or granting membership', async () => {
  const value = { ...valid(), policy: 'admin', warningAt: '2026-11-07T12:29:00.000Z', idleExpiresAt: '2026-11-07T12:30:00.000Z' };
  assert.deepEqual(await factory(async () => response(value))().status(signal()), value);
});
