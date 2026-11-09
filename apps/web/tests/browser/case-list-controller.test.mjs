import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const source = await readFile(new URL('../../src/features/tax-filing-cases/list-controller.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;
const loaded = { exports: {} };
new Function('module', 'exports', compiled)(loaded, loaded.exports);
const { createConversationListController } = loaded.exports;
const { structuredClone } = globalThis;
const cursor = { id: 'case-a', createdAt: '2026-11-08T12:00:00.123456Z' };
const row = (id = 'case-a') => ({ id, taxYear: 2026, workflowState: 'DRAFT', revision: 1,
  createdAt: cursor.createdAt, primarySupport: null });
const page = ({ scope = 'staff', viewer = 'staff-a', id = 'case-a', nextCursor = null } = {}) =>
  ({ viewerUserId: viewer, scope, taxFilingCases: [row(id)], nextCursor });
const failure = (statusCode) => Object.assign(new Error('PRIVATE_FAILURE_DETAIL'), { statusCode });
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
function fixture(list = async ({ scope }) => page({ scope })) {
  const calls = [];
  let conceals = 0, changes = 0;
  const port = { list: async (input, signal) => { calls.push({ input: structuredClone(input), signal }); return list(input, signal); } };
  const controller = createConversationListController(port, {
    onConceal: () => { conceals++; }, onViewerChanged: () => { changes++; },
  });
  return { controller, calls, conceals: () => conceals, changes: () => changes };
}
function empty(state, phase) {
  assert.equal(state.phase, phase);
  assert.deepEqual(state.rows, []);
  assert.equal(state.viewerUserId, null);
  assert.equal(state.nextCursor, null);
  assert.ok(!JSON.stringify(state).includes('PRIVATE_FAILURE_DETAIL'));
}

test('list controller defaults to assigned staff scope and exposes stable subscriber state', async () => {
  const f = fixture(); const snapshots = [];
  empty(f.controller.getSnapshot(), 'idle');
  const initial = f.controller.getSnapshot();
  assert.equal(f.controller.getSnapshot(), initial);
  const unsubscribe = f.controller.subscribe(() => snapshots.push(f.controller.getSnapshot()));
  await f.controller.open();
  assert.equal(f.calls[0].input.scope, 'staff');
  assert.equal(f.controller.getSnapshot().phase, 'ready');
  assert.equal(f.controller.getSnapshot().rows[0].id, 'case-a');
  assert.deepEqual(snapshots.map((state) => state.phase), ['loading', 'ready']);
  unsubscribe(); const count = snapshots.length; f.controller.conceal();
  assert.equal(snapshots.length, count);
});

test('older success and denial cannot replace a newer scope/read', async () => {
  for (const denied of [false, true]) {
    const gate = deferred(); let reads = 0;
    const f = fixture(async ({ scope }) => ++reads === 1 ? gate.promise : page({ scope, id: 'current-case' }));
    const old = f.controller.open('staff');
    await f.controller.open('manager');
    assert.equal(f.calls[0].signal.aborted, true);
    if (denied) gate.reject(failure(401)); else gate.resolve(page({ id: 'old-case' }));
    await old;
    const state = f.controller.getSnapshot();
    assert.equal(state.phase, 'ready'); assert.equal(state.scope, 'manager');
    assert.equal(state.rows[0].id, 'current-case'); assert.equal(f.changes(), 0);
  }
});

test('conceal clears visible rows synchronously and ignores an in-flight result', async () => {
  const gate = deferred(); let reads = 0;
  const f = fixture(async () => ++reads === 1 ? page({ nextCursor: cursor }) : gate.promise);
  await f.controller.open();
  const pending = f.controller.refresh();
  empty(f.controller.getSnapshot(), 'loading');
  f.controller.conceal(); empty(f.controller.getSnapshot(), 'concealed');
  assert.equal(f.calls[1].signal.aborted, true);
  gate.resolve(page()); await pending;
  empty(f.controller.getSnapshot(), 'concealed');
  assert.ok(f.conceals() >= 3);
});

test('a restored different viewer invalidates the selected conversation before publishing rows', async () => {
  let viewer = 'staff-a';
  const f = fixture(async () => page({ viewer }));
  await f.controller.open(); assert.equal(f.changes(), 0);
  f.controller.conceal(); viewer = 'staff-b'; await f.controller.refresh();
  assert.equal(f.changes(), 1);
  assert.equal(f.controller.getSnapshot().viewerUserId, 'staff-b');
  await f.controller.refresh(); assert.equal(f.changes(), 1);
});

test('all active failures clear rows and map only safe notices', async () => {
  for (const [status, phase, notice] of [[401, 'unavailable', 'sessionExpired'],
    [403, 'unavailable', 'accessLost'], [409, 'error', 'changed'], [500, 'error', 'loadFailed'],
    [undefined, 'error', 'loadFailed']]) {
    let reject = false;
    const f = fixture(async () => { if (reject) throw failure(status); return page({ nextCursor: cursor }); });
    await f.controller.open(); reject = true; await f.controller.refresh();
    empty(f.controller.getSnapshot(), phase);
    assert.equal(f.controller.getSnapshot().notice, notice);
    assert.equal(f.changes(), status === 401 || status === 403 ? 1 : 0);
  }
});

test('pagination replaces the bounded page and refresh/firstPage use explicit cursors', async () => {
  const pages = [page({ nextCursor: cursor }), page({ id: 'case-b', nextCursor: null })];
  pages[0].taxFilingCases = Array.from({ length: 50 }, (_, i) => row('first-' + i));
  pages[1].taxFilingCases = Array.from({ length: 50 }, (_, i) => row('next-' + i));
  const f = fixture(async ({ cursor: next }) => structuredClone(pages[next ? 1 : 0]));
  await f.controller.open(); await f.controller.nextPage();
  assert.deepEqual(f.calls[1].input.cursor, cursor);
  assert.equal(f.controller.getSnapshot().rows.length, 50);
  assert.equal(f.controller.getSnapshot().rows[0].id, 'next-0');
  await f.controller.refresh(); assert.deepEqual(f.calls[2].input.cursor, cursor);
  await f.controller.firstPage(); assert.equal(f.calls[3].input.cursor, undefined);
  assert.equal(f.controller.getSnapshot().rows[0].id, 'first-0');
});

test('nextPage does not send extra reads without a current continuation', async () => {
  const f = fixture(); await f.controller.nextPage(); assert.equal(f.calls.length, 0);
  await f.controller.open(); await f.controller.nextPage(); assert.equal(f.calls.length, 1);
  f.controller.conceal(); await f.controller.nextPage(); assert.equal(f.calls.length, 1);
});

test('wrong-scope or missing-viewer envelopes cannot publish internal data', async () => {
  for (const value of [page({ scope: 'manager' }), page({ viewer: '' })]) {
    const f = fixture(async () => value); await f.controller.open('staff');
    empty(f.controller.getSnapshot(), 'error'); assert.equal(f.controller.getSnapshot().notice, 'loadFailed');
  }
});

test('invalidate and dispose abort work and remove protected state/listeners', async () => {
  for (const operation of ['invalidate', 'dispose']) {
    const gate = deferred(); const f = fixture(async () => gate.promise); let notifications = 0;
    f.controller.subscribe(() => { notifications++; });
    const pending = f.controller.open('manager'); f.controller[operation]();
    empty(f.controller.getSnapshot(), operation === 'dispose' ? 'idle' : 'unavailable');
    assert.equal(f.calls[0].signal.aborted, true);
    const count = notifications; gate.resolve(page({ scope: 'manager' })); await pending;
    assert.equal(notifications, count);
    if (operation === 'dispose') { f.controller.conceal(); assert.equal(notifications, count); }
    else { assert.equal(f.changes(), 1); assert.equal(f.conceals(), 2); }
  }
});

test('onConceal may synchronously replace admission before the outgoing read starts', async () => {
  for (const action of ['invalidate', 'conceal', 'newScope']) {
    let controller, replacement; let enabled = true; const calls = [];
    controller = createConversationListController({ async list(input) {
      calls.push(input); return page({ scope: input.scope, id: 'replacement-case' });
    } }, { onConceal() {
      if (!enabled) return; enabled = false;
      if (action === 'newScope') replacement = controller.open('manager');
      else controller[action]();
    } });
    await controller.open('staff'); await replacement;
    if (action === 'newScope') {
      assert.equal(controller.getSnapshot().phase, 'ready');
      assert.equal(controller.getSnapshot().scope, 'manager');
      assert.equal(controller.getSnapshot().rows[0].id, 'replacement-case');
      assert.deepEqual(calls.map((input) => input.scope), ['manager']);
    } else {
      empty(controller.getSnapshot(), action === 'conceal' ? 'concealed' : 'unavailable');
      assert.equal(calls.length, 0, 'The replaced outer request must not start');
    }
  }
});

test('a viewer-change hook may replace the operation without its old success being published', async () => {
  for (const action of ['invalidate', 'conceal', 'newScope']) {
    let controller, replacement; let reads = 0, enabled = false;
    const snapshots = [];
    controller = createConversationListController({ async list({ scope }) {
      reads++;
      return page({ scope, viewer: reads === 1 ? 'staff-a' : 'staff-b',
        id: scope === 'manager' ? 'replacement-case' : reads === 1 ? 'initial-case' : 'obsolete-case' });
    } }, { onViewerChanged() {
      if (!enabled) return; enabled = false;
      if (action === 'newScope') replacement = controller.open('manager');
      else controller[action]();
    } });
    controller.subscribe(() => snapshots.push(controller.getSnapshot()));
    await controller.open('staff'); enabled = true;
    await controller.refresh(); await replacement;
    assert.ok(!snapshots.some((state) => state.rows.some((entry) => entry.id === 'obsolete-case')));
    if (action === 'newScope') {
      assert.equal(controller.getSnapshot().phase, 'ready');
      assert.equal(controller.getSnapshot().scope, 'manager');
      assert.equal(controller.getSnapshot().rows[0].id, 'replacement-case');
    } else empty(controller.getSnapshot(), action === 'conceal' ? 'concealed' : 'unavailable');
  }
});

test('an access-loss hook may replace the operation without its old denial overwriting new state', async () => {
  for (const status of [401, 403]) for (const action of ['invalidate', 'conceal', 'newScope']) {
    let controller, replacement; let reads = 0, enabled = false;
    controller = createConversationListController({ async list({ scope }) {
      reads++;
      if (reads === 2) throw failure(status);
      return page({ scope, id: scope === 'manager' ? 'replacement-case' : 'initial-case' });
    } }, { onViewerChanged() {
      if (!enabled) return; enabled = false;
      if (action === 'newScope') replacement = controller.open('manager');
      else controller[action]();
    } });
    await controller.open('staff'); enabled = true;
    await controller.refresh(); await replacement;
    const state = controller.getSnapshot();
    assert.equal(state.notice, null, 'The obsolete denial must not publish its notice');
    if (action === 'newScope') {
      assert.equal(state.phase, 'ready'); assert.equal(state.scope, 'manager');
      assert.equal(state.rows[0].id, 'replacement-case');
    } else empty(state, action === 'conceal' ? 'concealed' : 'unavailable');
  }
});

test('a different viewer encountered on nextPage restarts without the previous viewer cursor', async () => {
  const calls = [], snapshots = []; let controller;
  controller = createConversationListController({ async list(input) {
    calls.push(structuredClone(input));
    if (calls.length === 1) return page({ viewer: 'staff-a', nextCursor: cursor });
    if (input.cursor) return page({ viewer: 'staff-b', id: 'wrong-account-continuation' });
    return page({ viewer: 'staff-b', id: 'new-account-first-page' });
  } });
  controller.subscribe(() => snapshots.push(controller.getSnapshot()));
  await controller.open('staff'); await controller.nextPage();
  assert.deepEqual(calls, [{ scope: 'staff', cursor: undefined }, { scope: 'staff', cursor }, { scope: 'staff', cursor: undefined }]);
  assert.equal(controller.getSnapshot().viewerUserId, 'staff-b');
  assert.equal(controller.getSnapshot().rows[0].id, 'new-account-first-page');
  assert.ok(!snapshots.some((state) => state.rows.some((entry) => entry.id === 'wrong-account-continuation')));
  await controller.refresh();
  assert.equal(calls.at(-1).cursor, undefined);
});
