import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const source = await readFile(new URL('../../src/components/feedback/toast.tsx', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  fileName: 'toast.tsx',
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});
const evaluate = new Function('module', 'exports', 'require', outputText);

function fixture() {
  const queue = new Map();
  const calls = [];
  const Toaster = () => null;
  const sonner = {
    getToasts: () => [...queue.values()],
    dismiss(id) {
      calls.push({ operation: 'dismiss', id });
      queue.delete(id);
    },
    ...Object.fromEntries(['info', 'success', 'error'].map(type => [type, (title, options) => {
      const notice = { type, title, ...options };
      queue.set(notice.id, notice);
      calls.push({ operation: 'show', notice });
    }])),
  };
  let provider = 0;
  let cursor = 0;
  let slots;
  let effect;
  let cleanup;
  const react = {
    createContext() { return function Context() {}; },
    useContext: context => context.current,
    useEffect(fn) { effect = fn; },
    useId: () => `scope-${provider}`,
    useMemo(fn) { const index = cursor++; return slots[index] ??= fn(); },
    useRef(value) { const index = cursor++; return slots[index] ??= { current: value }; },
    useState(value) { return [value]; },
    useSyncExternalStore() { return true; },
  };
  const dependencies = {
    react,
    'react/jsx-runtime': require('react/jsx-runtime'),
    sonner: { toast: sonner, useSonner: () => ({ toasts: sonner.getToasts() }) },
    '@/components/ui/sonner': { Toaster },
    './toast.css': {},
  };
  const loaded = { exports: {} };
  evaluate(loaded, loaded.exports, name => {
    assert(Object.hasOwn(dependencies, name), `Unexpected toast dependency: ${name}`);
    return dependencies[name];
  });

  function mount() {
    const scope = ++provider;
    const providerSlots = [];
    function render(children = 'Current route') {
      provider = scope;
      slots = providerSlots;
      cursor = 0;
      const tree = loaded.exports.ToastProvider({ children, dismissLabel: 'Dismiss notice', viewportLabel: 'Notifications' });
      tree.type.current = tree.props.value;
      const [host, page] = tree.props.children;
      cleanup = effect();
      return { host, page, controller: tree.props.value, unmount: cleanup };
    }
    return render;
  }

  return { mount, Toaster, queue, calls, useToast: loaded.exports.useToast,
    renderHost(host) { slots = []; cursor = 0; return host.type(host.props).props.children; } };
}

test('the shared host uses shadcn Sonner with localized dismissal, theme wrapper and the F8 shortcut', () => {
  const f = fixture();
  const { host, page } = f.mount()('Account page');
  const toaster = f.renderHost(host);
  assert.equal(page, 'Account page');
  assert.equal(toaster.type, f.Toaster);
  assert.equal(toaster.props.id, host.props.scope);
  assert.equal(toaster.props.position, 'top-right');
  assert.equal(toaster.props.visibleToasts, 3);
  assert.deepEqual(toaster.props.hotkey, ['F8']);
  assert.equal(toaster.props.customAriaLabel, 'Notifications (F8)');
  assert.equal(toaster.props.toastOptions.closeButtonAriaLabel, 'Dismiss notice');
  assert.equal(toaster.props.closeButton, true);
});

test('the same active notice deduplicates across route renders and can be shown again after dismissal', () => {
  const f = fixture();
  const render = f.mount();
  const { controller } = render('Account page');
  const notice = { id: 'session-ended', title: 'Session ended', description: 'Sign in again.' };
  assert.equal(controller.toast(notice), 'session-ended');
  const routed = render('Sign-in page');
  assert.equal(routed.controller, controller);
  routed.controller.toast(notice);
  assert.equal(f.calls.length, 1);
  assert.equal(f.queue.size, 1);
  controller.dismiss('session-ended');
  controller.toast(notice);
  assert.equal(f.calls.length, 3);
  assert.equal(f.queue.size, 1);
  assert.notEqual(f.calls[0].notice.id, f.calls[2].notice.id);
});

test('unmount clears only its own locale notices and scopes independent IDs', () => {
  const f = fixture();
  const first = f.mount()();
  const second = f.mount()();
  first.controller.toast({ id: 'notice', title: 'First scope' });
  second.controller.toast({ id: 'notice', title: 'Second scope' });
  assert.equal(f.queue.size, 2);
  first.unmount();
  assert.deepEqual([...f.queue.values()].map(entry => entry.title), ['Second scope']);
  first.controller.dismiss('notice');
  assert.equal(f.queue.size, 1);
});

test('the shared clock owns a six-second default and clamps explicit durations', () => {
  const f = fixture();
  const { host, controller } = f.mount()();
  controller.toast({ title: '  ' });
  assert.equal(f.queue.size, 0);
  for (const [duration, expected] of [[undefined, 6000], [NaN, 6000], [Infinity, 6000], [1, 6000], [8000, 8000], [99000, 30000]]) {
    const input = Object.freeze({ title: 'Safe notice', duration });
    const id = controller.toast(input);
    const entry = f.queue.get(id);
    assert.equal(entry.duration, Infinity, 'Sonner and the shared clock must not both count down');
    assert.equal(host.props.durations.current.get(id), expected);
    assert.equal(input.duration, duration);
  }
});

test('Sonner receives the variant and optional action without running it on creation', () => {
  const f = fixture();
  const { controller } = f.mount()();
  let actions = 0;
  const id = controller.toast({ title: 'Action failed', variant: 'error', action: { label: 'Try again', onClick() { actions++; } } });
  const entry = f.queue.get(id);
  assert.equal(entry.type, 'error');
  assert.equal(entry.action.label, 'Try again');
  assert.equal(actions, 0);
  entry.action.onClick();
  assert.equal(actions, 1);
});

test('useToast reads the shared provider', () => {
  const f = fixture();
  assert.throws(() => f.useToast(), /ToastProvider/);
  const { controller } = f.mount()();
  assert.equal(f.useToast(), controller);
});
