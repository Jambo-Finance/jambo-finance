import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const ts = require('typescript');
const jsxRuntime = require('react/jsx-runtime');
const compile = async name => ts.transpileModule(await readFile(path.join(app, `src/components/feedback/${name}`), 'utf8'), {
  fileName: name, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
function evaluate(source, dependencies = {}, document, HTMLElement) {
  const loaded = { exports: {} };
  new Function('module', 'exports', 'require', 'document', 'HTMLElement', source)(loaded, loaded.exports, name => {
    assert(Object.hasOwn(dependencies, name), `Unexpected toast dependency: ${name}`); return dependencies[name];
  }, document, HTMLElement);
  return loaded.exports;
}
const state = evaluate(await compile('toast-state.ts'));
const toastSource = await compile('toast.tsx');

test('a burst is bounded to three notices; visible IDs deduplicate and released IDs allow independent future events', () => {
  let queue = [];
  for (let i = 0; i < 100; i++) queue = state.enqueueToast(queue, { title: `Safe notice ${i}` }, `event-${i}`);
  assert.deepEqual(queue.map(entry => entry.id), ['event-97', 'event-98', 'event-99']);
  const duplicate = state.enqueueToast(queue, { title: 'Repeated effect' }, 'event-99');
  assert.equal(duplicate, queue, 'effect replay must not reannounce or reset the visible timer');
  queue = state.removeToast(queue, 'event-99');
  queue = state.enqueueToast(queue, { title: 'Future independent event' }, 'event-99');
  assert.equal(queue.at(-1).title, 'Future independent event');
  assert.equal(queue.length, 3);
});

test('queue pressure preserves the notice containing keyboard focus', () => {
  let queue = [];
  for (const id of ['focused', 'old', 'recent']) queue = state.enqueueToast(queue, { title: id }, id);
  queue = state.enqueueToast(queue, { title: 'New' }, 'new', 'focused');
  assert.deepEqual(queue.map(entry => entry.id), ['focused', 'recent', 'new']);
});

test('durations are finite and readable, empty notices are ignored and input state is not mutated', () => {
  const previous = Object.freeze([]);
  assert.equal(state.enqueueToast(previous, { title: '  ' }, 'empty'), previous);
  for (const [duration, expected] of [
    [undefined, 6_000], [NaN, 6_000], [Infinity, 6_000], [-1, 6_000], [0, 6_000], [1, 6_000], [8_000, 8_000], [99_000, 30_000],
  ]) {
    const input = Object.freeze({ title: 'Safe notice', duration });
    const queue = state.enqueueToast(previous, input, 'notice');
    assert.equal(queue[0].duration, expected);
    assert.equal(previous.length, 0); assert.equal(input.duration, duration);
  }
  assert.equal(state.removeToast(previous, 'absent'), previous);
});

// Browser-facing component contract without a browser/server: a tiny hook host
// supplies only React's local state boundaries. The real browser fixture checks
// the lifetime, actual DOM, keyboard behavior and gestures.
function componentFixture() {
  let cursor = 0, focused = 0;
  const slots = [];
  const document = { activeElement: null };
  class HTMLElement { closest() { return { dataset: { toastId: this.toastId } }; } }
  const react = {
    createContext() { function Context() {} Context.current = null; return Context; },
    useContext: context => context.current,
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], update => { slots[index] = typeof update === 'function' ? update(slots[index]) : update; }]; },
    useRef(initial) { const index = cursor++; if (!(index in slots)) slots[index] = { current: initial }; return slots[index]; },
    useId: () => ':toast-fixture:', useCallback: value => value, useMemo: fn => fn(), useEffect() {},
  };
  const primitive = name => Object.assign(function Primitive() {}, { displayName: name });
  const RadixToast = Object.fromEntries(['Provider', 'Root', 'Title', 'Description', 'Action', 'Close', 'Viewport'].map(name => [name, primitive(name)]));
  const loaded = evaluate(toastSource, { react, 'react/jsx-runtime': jsxRuntime, 'radix-ui': { Toast: RadixToast },
    '@/components/controls/button': { Button: primitive('Button') }, './toast-state': state, './toast.css': {} }, document, HTMLElement);
  function render(children = 'Current route') {
    cursor = 0;
    const tree = loaded.ToastProvider({ children, dismissLabel: 'Dismiss notice', viewportLabel: 'Notifications' });
    tree.type.current = tree.props.value;
    const provider = tree.props.children;
    const [page, entries, viewport] = provider.props.children;
    viewport.props.ref.current = { focus() { focused++; } };
    return { page, entries, viewport, provider, controller: tree.props.value };
  }
  return { ...loaded, render, document, HTMLElement, focusCount: () => focused };
}

test('provider is isolated, retains messages across route children and exposes visible localized dismissal', () => {
  const f = componentFixture(); let rendered = f.render('Account page');
  rendered.controller.toast({ id: 'session-ended', title: 'Session ended', description: 'Sign in again.' });
  rendered = f.render('Sign-in page');
  assert.equal(rendered.page, 'Sign-in page'); assert.equal(rendered.entries.length, 1);
  const notice = rendered.entries[0];
  assert.equal(notice.props.type, 'background');
  assert.equal(notice.props.duration, Infinity, 'Only the provider owns the auto-dismiss timer');
  const close = notice.props.children[1].props.children[2].props.children[1];
  assert.equal(close.props.children.props.children, 'Dismiss notice');
  assert.equal(rendered.viewport.props.label, 'Notifications (F8)');
  assert.equal(componentFixture().render().entries.length, 0, 'another provider/request never receives the first queue');
});

test('native close releases its ID and focused manual dismissal moves focus to the viewport', () => {
  const f = componentFixture(); let rendered = f.render();
  rendered.controller.toast({ id: 'active', title: 'Safe notice' }); rendered = f.render();
  const active = new f.HTMLElement(); active.toastId = 'active'; f.document.activeElement = active;
  rendered.entries[0].props.onOpenChange(false);
  assert.equal(f.focusCount(), 1); assert.equal(f.render().entries.length, 0);
  rendered.controller.toast({ id: 'active', title: 'Independent later event' });
  assert.equal(f.render().entries.length, 1);
});

test('error urgency and optional action are delegated to Radix without executing the action on creation', () => {
  const f = componentFixture(); let rendered = f.render(); let actions = 0;
  rendered.controller.toast({ title: 'Action failed', variant: 'error', action: { label: 'Try again', onClick() { actions++; } } });
  rendered = f.render(); assert.equal(actions, 0);
  const notice = rendered.entries[0]; assert.equal(notice.props.type, 'foreground');
  const action = notice.props.children[1].props.children[2].props.children[0];
  assert.equal(action.props.altText, 'Try again');
  action.props.children.props.onClick(); assert.equal(actions, 1);
});

test('useToast requires its provider rather than sharing an implicit global queue', () => {
  assert.throws(() => componentFixture().useToast(), /ToastProvider/);
});
