import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const appRequire = createRequire(new URL('../../package.json', import.meta.url));
const ts = appRequire('typescript');
const jsx = appRequire('react/jsx-runtime');
const source = ts.transpileModule(await readFile(new URL(
  '../../src/features/tax-filing-cases/conversation-workspace.tsx', import.meta.url), 'utf8'), {
  fileName: 'conversation-workspace.tsx', compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  },
}).outputText;
const labels = JSON.parse(await readFile(new URL(
  '../../message-catalogs/tax-filing-cases/workspace/en.json', import.meta.url), 'utf8'));
const component = () => null;
const clientConversationLabels = Object.fromEntries(await Promise.all(['en', 'sw'].map(async locale => [locale,
  JSON.parse(await readFile(new URL(`../../message-catalogs/tax-filing-cases/client-conversation/${locale}.json`, import.meta.url), 'utf8')),
])));
const deliveryState = { exports: {} };
new Function('module', 'exports', ts.transpileModule(await readFile(new URL(
  '../../src/features/tax-filing-cases/email-delivery.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(deliveryState, deliveryState.exports);
const deliveryView = { exports: {} };
new Function('module', 'exports', 'require', ts.transpileModule(await readFile(new URL(
  '../../src/features/tax-filing-cases/message-email-delivery.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText)(deliveryView, deliveryView.exports, name => {
  if (name === 'react/jsx-runtime') return jsx;
  if (name === './email-delivery') return deliveryState.exports;
  assert.equal(name, './message-email-delivery.css'); return {};
});

/** Runs the actual component's lifecycle wiring with a controlled document and
 * hook schedule. It does not emulate React rendering, a browser or admission. */
function fixture({ embedded = false, phase = 'concealed', visibility = 'visible' } = {}) {
  const slots = [], pendingEffects = [], calls = [], added = [], removed = [];
  const listeners = new Set();
  let cursor = 0;
  let snapshot = {
    phase, taxFilingCaseId: 'b44d0020-78c1-4040-9701-000000000001', viewerUserId: 'fixture-viewer',
    workspace: { taxFilingCase: { id: 'b44d0020-78c1-4040-9701-000000000001', taxYear: 2026,
      workflowState: 'DRAFT', revision: 1 }, permissions: { staffReply: null }, messages: [], nextAfter: null },
    draft: '', sending: false, replyUncertain: false, notice: null, loadingMessages: false,
    picker: { open: false, submitting: false, uncertain: false },
    revocation: { target: null, submitting: false, uncertain: false },
  };
  const controller = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    conceal() { calls.push('conceal'); snapshot = { ...snapshot, phase: 'concealed', workspace: null }; },
    async refresh() { calls.push('refresh'); snapshot = { ...snapshot, phase: 'loading', workspace: null }; },
  };
  const document = {
    visibilityState: visibility,
    addEventListener(name, listener) {
      assert.equal(name, 'visibilitychange'); added.push(listener); listeners.add(listener);
    },
    removeEventListener(name, listener) {
      assert.equal(name, 'visibilitychange'); removed.push(listener); listeners.delete(listener);
    },
  };
  const react = {
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); },
    useId() { return 'fixture-workspace'; },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useEffect(effect, deps) {
      const index = cursor++, previous = slots[index];
      if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        pendingEffects.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: effect() }; });
      }
    },
  };
  const dependencies = { react, 'react/jsx-runtime': jsx,
    '@/components/controls/button': { Button: component }, './case-reference': { CaseReference: component },
    './support-team': { SupportTeam: component }, './support-staff-picker': { SupportStaffPicker: component },
    './message-email-delivery': deliveryView.exports, './client-conversation-labels': { clientConversationLabels },
    './conversation-workspace.css': {},
  };
  const entry = { exports: {} };
  new Function('module', 'exports', 'require', 'document', source)(entry, entry.exports, name => {
    assert.ok(Object.hasOwn(dependencies, name), 'Unexpected workspace dependency: ' + name);
    return dependencies[name];
  }, document);
  const props = { controller, labels, embedded };
  return {
    calls, added, removed, listeners,
    setPhase(next) { snapshot = { ...snapshot, phase: next }; },
    setMessages(messages) { snapshot = { ...snapshot, workspace: { ...snapshot.workspace, messages } }; },
    render(patch = {}) {
      Object.assign(props, patch); cursor = 0;
      const tree = entry.exports.CaseConversationWorkspace(props);
      for (const effect of pendingEffects.splice(0)) effect();
      return tree;
    },
    visibility(next) { document.visibilityState = next; for (const listener of [...listeners]) listener(); },
    unmount() { for (const slot of slots) slot?.cleanup?.(); },
  };
}

test('embedded visible mount and visibility restoration leave fresh reads to the inbox', () => {
  const f = fixture({ embedded: true }); f.render();
  assert.deepEqual(f.calls, []);
  assert.equal(f.listeners.size, 1);
  f.visibility('visible');
  assert.deepEqual(f.calls, [], 'A concealed embedded mount must not race the parent-selected read.');
});

test('Staff message presentation uses the same truthful email acceptance label without changing access behavior', () => {
  const f = fixture({ embedded: true, phase: 'ready' });
  f.setMessages([{ id: 'synthetic-message', number: '1', authorUserId: 'fixture-viewer',
    body: 'Synthetic reply', createdAt: '2026-11-09T12:00:00.000Z', emailDelivery: 'accepted' }]);
  function find(element) {
    if (!element || typeof element !== 'object') return null;
    if (element.type === deliveryView.exports.MessageEmailDelivery) return element;
    for (const child of [element.props?.children].flat(Infinity)) { const result = find(child); if (result) return result; }
    return null;
  }
  const badge = find(f.render());
  assert.ok(badge); assert.equal(badge.props.value, 'accepted');
  const rendered = deliveryView.exports.MessageEmailDelivery(badge.props);
  assert.equal(rendered.props.children, 'Email copy accepted by the email service');
  assert.deepEqual(f.calls, []);
});

test('standalone concealed workspace restores on visible mount and a later visibility event', () => {
  const f = fixture(); f.render();
  assert.deepEqual(f.calls, ['refresh']);
  f.visibility('visible');
  assert.deepEqual(f.calls, ['refresh'], 'An already loading workspace does not dispatch another read.');
  f.setPhase('concealed'); f.visibility('visible');
  assert.deepEqual(f.calls, ['refresh', 'refresh']);
});

test('hidden ready or loading workspaces conceal in embedded and standalone modes', () => {
  for (const embedded of [false, true]) for (const phase of ['ready', 'loading']) {
    const f = fixture({ embedded, phase }); f.render();
    assert.deepEqual(f.calls, []);
    f.visibility('hidden');
    assert.deepEqual(f.calls, ['conceal'], `${embedded ? 'embedded' : 'standalone'} ${phase}`);
    f.visibility('visible');
    assert.deepEqual(f.calls, embedded ? ['conceal'] : ['conceal', 'refresh']);
  }
});

test('mounting while hidden requests concealment and never starts a refresh', () => {
  for (const embedded of [false, true]) for (const phase of ['ready', 'loading']) {
    const f = fixture({ embedded, phase, visibility: 'hidden' }); f.render();
    assert.ok(f.calls.includes('conceal'));
    assert.ok(!f.calls.includes('refresh'));
    // The second concealment check handles a render that became ready while
    // hidden; repeat concealment is harmless and is not another network read.
    f.render();
    assert.ok(!f.calls.includes('refresh'));
  }
});

test('mode changes replace the visibility listener and unmount removes the exact listener', () => {
  const f = fixture({ embedded: true }); f.render();
  const original = f.added[0];
  f.render({ embedded: false });
  assert.equal(f.listeners.size, 1);
  assert.equal(f.added.length, 2);
  assert.equal(f.removed[0], original);
  assert.deepEqual(f.calls, ['refresh']);
  f.setPhase('concealed'); f.render({ embedded: true });
  assert.equal(f.listeners.size, 1);
  assert.deepEqual(f.calls, ['refresh']);
  f.unmount();
  assert.equal(f.listeners.size, 0);
  assert.equal(f.removed.at(-1), f.added.at(-1));
  f.visibility('visible');
  assert.deepEqual(f.calls, ['refresh'], 'An unmounted workspace cannot refresh from a stale listener.');
});
