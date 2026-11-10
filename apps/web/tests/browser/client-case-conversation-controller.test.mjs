import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';
import { setImmediate } from 'node:timers';

const ts = createRequire(import.meta.url)('typescript');
async function load(file) {
  const loaded = { exports: {} };
  new Function('module', 'exports', ts.transpileModule(await readFile(new URL(`../../src/features/tax-filing-cases/${file}.ts`, import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(loaded, loaded.exports);
  return loaded.exports;
}
const { createClientConversationController } = await load('client-conversation-controller');
const { connectClientConversationBoundary } = await load('client-conversation-boundary');
const binding = { userId: 'synthetic-client', sessionId: 'synthetic-sign-in', generation: 'synthetic-generation' };
const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', requestId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const message = (number = '1') => ({ id: `bbbbbbbb-bbbb-4bbb-8bbb-${number.padStart(12, '0')}`, number,
  authorUserId: binding.userId, authorName: 'Synthetic Client Full Name', body: 'A synthetic question.', createdAt: '2026-11-09T12:00:00.000Z' });
const view = (patch = {}) => ({ viewerUserId: binding.userId, viewerSessionId: binding.sessionId,
  workspace: { taxFilingCase: { id: caseId, taxYear: 2026, workflowState: 'DRAFT', revision: 1 },
    membershipRevision: 1, messages: [], nextAfter: null, ...patch } });
const failure = statusCode => Object.assign(new Error('Synthetic request failure'), { statusCode });
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const tick = () => new Promise(resolve => setImmediate(resolve));

test('client read carries current native-viewer preconditions and SSR snapshot stays stable', async () => {
  let read;
  const controller = createClientConversationController({ read: async input => { read = input; return view(); }, reply: async () => assert.fail() });
  assert.equal(controller.getServerSnapshot(), controller.getServerSnapshot());
  await controller.open(caseId, binding);
  assert.deepEqual(read, { taxFilingCaseId: caseId, expectedViewerUserId: binding.userId, expectedViewerSessionId: binding.sessionId });
  assert.equal(controller.getSnapshot().phase, 'ready');
});

test('concealment drops visible history/draft and ignores an old request completing afterward', async () => {
  const pending = deferred();
  const controller = createClientConversationController({ read: () => pending.promise, reply: async () => assert.fail() });
  const opening = controller.open(caseId, binding);
  controller.conceal(); pending.resolve(view({ messages: [message()] })); await opening;
  assert.equal(controller.getSnapshot().phase, 'concealed'); assert.equal(controller.getSnapshot().workspace, null);
  assert.equal(controller.getSnapshot().draft, '');
});

test('another viewer or same-user replacement session is rejected without exposing its data', async () => {
  for (const delta of [{ viewerUserId: 'other-client' }, { viewerSessionId: 'replacement-sign-in' }]) {
    let denials = 0;
    const controller = createClientConversationController({ read: async () => ({ ...view(), ...delta }), reply: async () => assert.fail() },
      { onViewerChanged() { denials++; } });
    await controller.open(caseId, binding);
    assert.equal(controller.getSnapshot().phase, 'unavailable'); assert.equal(controller.getSnapshot().workspace, null); assert.equal(denials, 1);
  }
});

test('one stable frozen request survives an uncertain send and explicit retry', async () => {
  const inputs = [];
  const controller = createClientConversationController({ read: async () => view(), reply: async input => {
    inputs.push(input); if (inputs.length === 1) throw failure(503);
    return { viewerUserId: binding.userId, viewerSessionId: binding.sessionId, message: { ...message(), body: input.body } };
  } }, { newId: () => requestId });
  await controller.open(caseId, binding); controller.setDraft('  A synthetic question.\r\nSecond line.  '); await controller.send();
  assert.equal(controller.getSnapshot().uncertain, true);
  controller.setDraft('Cannot replace an uncertain command'); await controller.send();
  assert.equal(inputs.length, 2); assert.equal(inputs[0], inputs[1]);
  assert.equal(inputs[0].body, 'A synthetic question.\nSecond line.'); assert.equal(inputs[0].clientRequestId, requestId);
  assert.equal(inputs[0].expectedViewerSessionId, binding.sessionId);
  assert.equal(controller.getSnapshot().notice, 'replySaved'); assert.equal(controller.getSnapshot().draft, '');
});

test('checking the first page cannot discard an uncertain reply committed beyond that page', async () => {
  const inputs = [];
  const controller = createClientConversationController({ read: async () => view({ messages: [message('1')], nextAfter: '1' }), reply: async input => {
    inputs.push(input); if (inputs.length === 1) throw failure(503);
    return { viewerUserId: binding.userId, viewerSessionId: binding.sessionId, message: { ...message('40'), body: input.body } };
  } }, { newId: () => requestId });
  await controller.open(caseId, binding); controller.setDraft('A synthetic later reply.'); await controller.send();
  await controller.checkConversation();
  assert.equal(controller.getSnapshot().uncertain, true);
  controller.setDraft('Must remain frozen'); await controller.send();
  assert.equal(inputs[0], inputs[1]); assert.equal(inputs[1].body, 'A synthetic later reply.');
});

test('conceal/reopen in the same sign-in keeps exact retry, another account gets no retained text or command', async () => {
  const inputs = []; let result = view();
  const controller = createClientConversationController({ read: async () => result, reply: async input => { inputs.push(input); throw failure(503); } }, { newId: () => requestId });
  await controller.open(caseId, binding); controller.setDraft('Synthetic private pending text'); await controller.send();
  controller.conceal(); await controller.open(caseId, { ...binding, generation: 'refreshed-policy' });
  assert.equal(controller.getSnapshot().uncertain, true); await controller.send(); assert.equal(inputs[0], inputs[1]);
  controller.conceal(); const other = { userId: 'other-client', sessionId: 'other-sign-in', generation: 'other' };
  result = { ...view(), viewerUserId: other.userId, viewerSessionId: other.sessionId };
  await controller.open(caseId, other);
  assert.equal(controller.getSnapshot().draft, ''); assert.equal(controller.getSnapshot().uncertain, false);
});

test('a changed membership generation cannot adopt an old pending reply', async () => {
  let revision = 1;
  const controller = createClientConversationController({ read: async () => view({ membershipRevision: revision }), reply: async () => { throw failure(503); } });
  await controller.open(caseId, binding); controller.setDraft('Synthetic old membership'); await controller.send();
  controller.conceal(); revision = 2; await controller.open(caseId, binding);
  assert.equal(controller.getSnapshot().notice, 'changed'); assert.equal(controller.getSnapshot().draft, ''); assert.equal(controller.getSnapshot().uncertain, false);
});

test('permission loss on send removes all private content and cannot be retried', async () => {
  let sends = 0;
  const controller = createClientConversationController({ read: async () => view(), reply: async () => { sends++; throw failure(403); } });
  await controller.open(caseId, binding); controller.setDraft('Synthetic denied reply'); await controller.send(); await controller.send();
  assert.equal(controller.getSnapshot().phase, 'unavailable'); assert.equal(controller.getSnapshot().workspace, null);
  assert.equal(controller.getSnapshot().draft, ''); assert.equal(sends, 1);
});

test('paging merges ordered unique messages and refuses a changed membership', async () => {
  let revision = 1;
  const controller = createClientConversationController({ read: async input => input.after
    ? view({ membershipRevision: revision, messages: [message('2'), message('3')] })
    : view({ messages: [message('1')], nextAfter: '1' }), reply: async () => assert.fail() });
  await controller.open(caseId, binding); await controller.more();
  assert.deepEqual(controller.getSnapshot().workspace.messages.map(message => message.number), ['1', '2', '3']);
  await controller.refresh(); revision = 2; await controller.more();
  assert.equal(controller.getSnapshot().phase, 'unavailable'); assert.equal(controller.getSnapshot().workspace, null);
});

test('reentrant concealment before read/send dispatch starts no protected operation', async () => {
  let reads = 0, sends = 0, concealOn = 'loading';
  const controller = createClientConversationController({ read: async () => { reads++; return view(); }, reply: async () => { sends++; return {}; } });
  const stop = controller.subscribe(() => {
    const state = controller.getSnapshot();
    if ((concealOn === 'loading' && state.phase === 'loading') || (concealOn === 'sending' && state.sending)) controller.conceal();
  });
  await controller.open(caseId, binding); assert.equal(reads, 0);
  concealOn = 'none'; await controller.open(caseId, binding); controller.setDraft('Synthetic not dispatched');
  concealOn = 'sending'; await controller.send(); assert.equal(sends, 0); assert.equal(controller.getSnapshot().phase, 'concealed'); stop();
});

test('hidden-tab boundary conceals immediately and waits for fresh Account admission before reopening', async () => {
  let current = binding, resume = 0; const listeners = new Set(), events = new Map();
  const parent = { binding: () => current, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    conceal() { current = null; listeners.forEach(listener => listener()); }, async resume() { resume++; }, deny() {} };
  const page = { hidden: false, addEventListener(name, listener) { events.set(name, listener); }, removeEventListener(name) { events.delete(name); } };
  const controller = createClientConversationController({ read: async () => view(), reply: async () => assert.fail() });
  const stop = connectClientConversationBoundary(parent, controller, caseId, page); await tick();
  assert.equal(controller.getSnapshot().phase, 'ready');
  page.hidden = true; events.get('visibilitychange')(); assert.equal(controller.getSnapshot().phase, 'concealed');
  page.hidden = false; events.get('visibilitychange')(); await tick(); assert.equal(resume, 1); assert.equal(controller.getSnapshot().phase, 'concealed');
  current = binding; listeners.forEach(listener => listener()); await tick(); assert.equal(controller.getSnapshot().phase, 'ready');
  stop(); assert.equal(events.size, 0); assert.equal(controller.getSnapshot().workspace, null);
});
