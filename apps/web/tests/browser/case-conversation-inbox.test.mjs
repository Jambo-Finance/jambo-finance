import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const appRequire = createRequire(new URL('../../package.json', import.meta.url));
const ts = appRequire('typescript');
const jsx = appRequire('react/jsx-runtime');
const source = ts.transpileModule(await readFile(new URL(
  '../../src/features/tax-filing-cases/conversation-inbox.tsx', import.meta.url), 'utf8'), {
  fileName: 'conversation-inbox.tsx', compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  },
}).outputText;

const selectedId = 'b44d0020-78c1-4040-9701-000000000001';
const otherId = 'b44d0020-78c1-4040-9701-000000000002';
const List = () => null;
const Workspace = () => null;
function find(element, type) {
  if (!element || typeof element !== 'object') return null;
  if (element.type === type) return element;
  for (const child of [element.props?.children].flat(Infinity)) {
    const result = find(child, type);
    if (result) return result;
  }
  return null;
}
function store(initial) {
  let state = initial;
  return { getSnapshot: () => state, subscribe: () => () => {},
    set(patch) { state = { ...state, ...patch }; },
  };
}

/** Deterministic component-wiring checks, matching the existing dialog harness.
 * React/browser scheduling, rendering and subscriptions are verified separately
 * in the maintained browser fixture; these checks do not simulate a browser. */
function fixture() {
  const effects = [], slots = [], events = [];
  let cursor = 0, tree;
  const conversations = store({ phase: 'ready', viewerUserId: 'viewer-a', scope: 'staff',
    rows: [], nextCursor: null, notice: null });
  const conversation = { ...store({ phase: 'ready', viewerUserId: 'viewer-a', taxFilingCaseId: selectedId,
    workspace: { private: 'selected conversation' }, sending: false, replyUncertain: false,
    picker: { submitting: false, uncertain: false }, revocation: { submitting: false, uncertain: false, target: null } }),
  conceal() { events.push('conceal'); } };
  const react = {
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); },
    useEffect(effect, deps) {
      const index = cursor++, previous = slots[index];
      if (!previous || deps.length !== previous.deps.length
        || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        effects.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: effect() }; });
      }
    },
  };
  const dependencies = { react, 'react/jsx-runtime': jsx, './conversation-list': { CaseConversationList: List },
    './conversation-workspace': { CaseConversationWorkspace: Workspace }, './conversation-inbox.css': {} };
  const entry = { exports: {} };
  new Function('module', 'exports', 'require', source)(entry, entry.exports, name => {
    assert.ok(Object.hasOwn(dependencies, name), 'Unexpected inbox dependency: ' + name);
    return dependencies[name];
  });
  const props = { conversations, conversation, labels: { workspace: 'Tax filing case', concealed: 'Concealed',
    loading: 'Loading', workflowStates: {}, unknownStatus: 'Unknown' }, listLabels: { notices: {
    loadFailed: 'Could not load', accessLost: 'Access changed', sessionExpired: 'Sign in', changed: 'Refresh',
  } }, locale: 'en', selectedId, viewerUserId: 'viewer-a', admissionEpoch: 1, active: true,
  async onOpen(id) { events.push('open:' + id); }, onSelect(id) { events.push('select:' + id); },
  backNavigation(blocked) { return jsx.jsx('button', { disabled: blocked, children: 'Back' }); } };
  return { props, conversations, conversation, events,
    render(patch = {}) {
      Object.assign(props, patch); cursor = 0;
      tree = entry.exports.CaseConversationInbox(props);
      for (const effect of effects.splice(0)) effect();
      return tree;
    },
    list: () => find(tree, List), workspace: () => find(tree, Workspace),
    unmount() { for (const slot of slots) slot?.cleanup?.(); },
  };
}

test('a current successful page fresh-reads the selected route once, including an off-page case', () => {
  const f = fixture();
  f.render();
  assert.deepEqual(f.events, ['open:' + selectedId]);
  assert.ok(f.list()); assert.ok(f.workspace());
  assert.equal(f.list().props.selectedId, selectedId);
  assert.deepEqual(f.conversations.getSnapshot().rows, [], 'Page membership does not determine case access.');
  f.conversation.set({ notice: 'sent' }); f.render();
  assert.deepEqual(f.events, ['open:' + selectedId], 'An unrelated detail update does not repeat the read.');
});

test('each completed current page rereads detail even when no intermediate loading render was observed', () => {
  const f = fixture(); f.render();
  f.conversations.set({ rows: [{ id: otherId }], nextCursor: { id: otherId } });
  f.render();
  assert.deepEqual(f.events, ['open:' + selectedId, 'conceal', 'open:' + selectedId]);
  f.render();
  assert.equal(f.events.filter(event => event.startsWith('open:')).length, 2);
});

test('loading, errors, concealment, denial and wrong-viewer pages cannot restore selected detail', () => {
  for (const patch of [{ phase: 'loading' }, { phase: 'error', notice: 'loadFailed' },
    { phase: 'concealed' }, { phase: 'unavailable', notice: 'accessLost' },
    { phase: 'ready', viewerUserId: 'viewer-b' }]) {
    const f = fixture(); f.conversations.set(patch); f.render();
    assert.equal(f.workspace(), null);
    assert.deepEqual(f.events, []);
    if (patch.viewerUserId === 'viewer-b') assert.equal(f.list(), null, 'A different viewer page is never rendered.');
  }
  const inactive = fixture(); inactive.render({ active: false });
  assert.equal(inactive.list(), null); assert.equal(inactive.workspace(), null); assert.deepEqual(inactive.events, []);
  const anonymous = fixture(); anonymous.render({ viewerUserId: null });
  assert.equal(anonymous.list(), null); assert.equal(anonymous.workspace(), null); assert.deepEqual(anonymous.events, []);
});

test('detail from another case or viewer stays hidden even when the queue is current', () => {
  for (const patch of [{ taxFilingCaseId: otherId }, { viewerUserId: 'viewer-b' }]) {
    const f = fixture(); f.conversation.set(patch); f.render();
    assert.equal(f.workspace(), null); assert.ok(f.list());
    assert.deepEqual(f.events, ['open:' + selectedId]);
  }
});

test('route, viewer, admission and lifecycle changes conceal the previous detail before any fresh read', () => {
  const route = fixture(); route.render(); route.render({ selectedId: otherId });
  assert.deepEqual(route.events, ['open:' + selectedId, 'conceal', 'open:' + otherId]);
  route.unmount(); assert.equal(route.events.at(-1), 'conceal');
  const viewer = fixture(); viewer.render(); viewer.render({ viewerUserId: 'viewer-b' });
  assert.deepEqual(viewer.events, ['open:' + selectedId, 'conceal']); assert.equal(viewer.workspace(), null);
  const epoch = fixture(); epoch.render(); epoch.render({ admissionEpoch: 2 });
  assert.deepEqual(epoch.events, ['open:' + selectedId, 'conceal', 'open:' + selectedId]);
  epoch.render({ active: false }); assert.equal(epoch.events.at(-1), 'conceal'); assert.equal(epoch.workspace(), null);
});

test('list-to-detail restoration waits for the ready page and retains the selected route off page', () => {
  const f = fixture(); f.render();
  f.conversations.set({ phase: 'loading', rows: [], viewerUserId: null }); f.render();
  assert.equal(f.workspace(), null); assert.equal(f.events.at(-1), 'conceal');
  f.conversations.set({ phase: 'ready', viewerUserId: 'viewer-a', rows: [{ id: otherId }] }); f.render();
  assert.equal(f.events.at(-1), 'open:' + selectedId); assert.ok(f.workspace());
});

test('pending, uncertain and removal states block queue selection and Back', () => {
  const blockedStates = [{ sending: true }, { replyUncertain: true },
    { picker: { submitting: true, uncertain: false } }, { picker: { submitting: false, uncertain: true } },
    { revocation: { submitting: true, uncertain: false, target: null } },
    { revocation: { submitting: false, uncertain: true, target: null } },
    { revocation: { submitting: false, uncertain: false, target: { grantId: 'selected-grant' } } }];
  for (const patch of blockedStates) {
    const f = fixture(); f.conversation.set(patch); f.render();
    assert.equal(f.list().props.disabled, true);
    assert.equal(f.workspace().props.backNavigation.props.disabled, true);
    f.list().props.onSelect(otherId);
    assert.equal(f.events.some(event => event.startsWith('select:')), false);
  }
  const ready = fixture(); ready.render(); ready.list().props.onSelect(otherId);
  assert.equal(ready.events.at(-1), 'select:' + otherId);
});

test('a retained queue callback rereads current store authority before navigating', () => {
  for (const change of ['loading', 'viewer', 'pending']) {
    const f = fixture(); f.render(); const choose = f.list().props.onSelect;
    if (change === 'loading') f.conversations.set({ phase: 'loading', rows: [] });
    if (change === 'viewer') f.conversations.set({ viewerUserId: 'viewer-b' });
    if (change === 'pending') f.conversation.set({ replyUncertain: true });
    choose(otherId);
    assert.equal(f.events.some(event => event.startsWith('select:')), false, change);
  }
});
