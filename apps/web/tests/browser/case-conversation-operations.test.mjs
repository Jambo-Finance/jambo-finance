import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const source = await readFile(new URL('../../src/server/tax-filing-cases/conversation-operations.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;
const { AbortController, AbortSignal, Headers } = globalThis;
const operations = ['read', 'team', 'staff', 'reply', 'assign', 'revoke'];
function fixture(work, policy = {}) {
  const compiledModule = { exports: {} };
  const service = async (headers, input, requestPolicy) => work(headers, input, requestPolicy);
  const dependencies = {
    'server-only': {},
    './conversations': { readTaxFilingCaseConversation: service, replyAsStaff: service },
    './support-team': { readTaxFilingCaseSupportTeam: service, listAssignableSupportStaff: service },
    './support-assignments': { assignSupport: service, revokeSupport: service },
  };
  new Function('module', 'exports', 'require', compiled)(compiledModule, compiledModule.exports, name => {
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
    return dependencies[name];
  });
  const headers = new Headers({ cookie: 'synthetic-founder' });
  return { headers, port: compiledModule.exports.createCaseConversationOperations(headers, policy) };
}
const signal = () => new AbortController().signal;

test('every operation binds its response to the actor checked on the service transaction', async () => {
  for (const operation of operations) {
    const transaction = {}, binding = { userId: 'transaction-actor', sessionId: 'synthetic-session' };
    const seen = [];
    const f = fixture(async (headers, _input, policy) => {
      assert.equal(headers.get('cookie'), 'synthetic-founder');
      await policy.recheckResourceAccess(transaction, binding);
      await policy.recheckResourceAccess(transaction, binding);
      return { retained: 'service-result' };
    }, { async recheckResourceAccess(tx, actor) { seen.push([tx, actor]); } });
    f.headers.set('cookie', 'later-unrelated-account');
    const response = await f.port[operation]({}, signal());
    assert.equal(response.viewerUserId, binding.userId);
    assert.deepEqual(seen, [[transaction, binding], [transaction, binding]]);
    assert.deepEqual(operation === 'read' ? response.workspace : { retained: response.retained }, { retained: 'service-result' });
    assert.ok(!JSON.stringify(response).includes('synthetic-founder'));
  }
});

test('viewer capture also runs without an additional host policy and fails closed if a service omits its guard', async () => {
  const f = fixture(async (_headers, _input, policy) => {
    await policy.recheckResourceAccess({}, { userId: 'native-actor' });
    return { saved: true };
  });
  assert.equal((await f.port.reply({}, signal())).viewerUserId, 'native-actor');
  const unguarded = fixture(async () => ({ saved: true }));
  await assert.rejects(unguarded.port.reply({}, signal()), /did not establish its viewer/);
});

test('overlapping operations keep independent transaction viewer captures', async () => {
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const f = fixture(async (_headers, input, policy) => {
    await policy.recheckResourceAccess({}, { userId: input.syntheticViewer });
    if (input.syntheticViewer === 'first-actor') await firstGate;
    return { saved: true };
  });
  const first = f.port.assign({ syntheticViewer: 'first-actor' }, signal());
  const second = await f.port.assign({ syntheticViewer: 'second-actor' }, signal());
  releaseFirst();
  assert.equal((await first).viewerUserId, 'first-actor');
  assert.equal(second.viewerUserId, 'second-actor');
});

test('denied host policy and pre-aborted operations produce no successful response', async () => {
  let calls = 0;
  const denial = Object.assign(new Error('Synthetic policy denial'), { statusCode: 403 });
  const f = fixture(async (_headers, _input, policy) => {
    calls++;
    await policy.recheckResourceAccess({}, { userId: 'native-actor' });
    return { saved: true };
  }, { async recheckResourceAccess() { throw denial; } });
  for (const operation of operations) await assert.rejects(f.port[operation]({}, signal()), error => error === denial);
  const count = calls;
  for (const operation of operations) await assert.rejects(f.port[operation]({}, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(calls, count);
});
