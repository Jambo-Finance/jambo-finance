import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { URL } from 'node:url';

const requireApp = createRequire(new URL('../../package.json', import.meta.url));
const ts = requireApp('typescript'), jsx = requireApp('react/jsx-runtime');
async function compile(name) {
  return ts.transpileModule(await readFile(new URL('../../src/features/authentication/' + name, import.meta.url), 'utf8'), {
    fileName: name, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
}
function evaluate(source, dependencies, document = {}, window = {}) {
  const entry = { exports: {} };
  new Function('module', 'exports', 'require', 'document', 'window', source)(entry, entry.exports, name => {
    assert.ok(Object.hasOwn(dependencies, name), 'Unexpected dialog dependency: ' + name); return dependencies[name];
  }, document, window);
  return entry.exports;
}
const state = evaluate(await compile('reauthentication-state.ts'), {});
const dialogSource = await compile('reauthentication-dialog.tsx');
const labels = Object.fromEntries(['title', 'description', 'close', 'reopen', 'fullSignIn', 'unavailable',
  'retry', 'setupRequired', 'recoveryRestricted', 'accessDenied'].map(key => [key, key]));
const receipt = (method = 'totp', complete = true) => ({ state: 'authenticated', account: { id: 'user-a' },
  session: { id: 'new-native-session', factorMethod: method }, setupComplete: complete });
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const component = () => null;
const FlowProvider = () => null;
const FormSkeleton = () => null;
const dialogComponents = Object.fromEntries(['Dialog', 'DialogContent', 'DialogTitle', 'DialogDescription', 'DialogClose'].map(key => [key, () => null]));
function find(element, type, predicate = () => true) {
  if (!element || typeof element !== 'object') return null;
  if (element.type === type && predicate(element.props)) return element;
  for (const child of [element.props?.children].flat(Infinity)) { const result = find(child, type, predicate); if (result) return result; }
  return null;
}
function fixture(confirm = async () => 'unavailable') {
  const slots = [], effects = [], calls = []; let cursor = 0, tree;
  const native = { status: { state: 'signed-out' }, reauthenticating: true, busy: false, loading: false };
  function target() {
    const listeners = new Map();
    return {
      addEventListener(name, callback) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(callback);
      },
      removeEventListener(name, callback) { listeners.get(name)?.delete(callback); },
      dispatch(name, event = {}) { for (const listener of [...(listeners.get(name) ?? [])]) listener(event); },
    };
  }
  const document = { visibilityState: 'visible', ...target() }, window = target();
  const react = {
    useState(initial) { const i = cursor++; slots[i] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slots[i].value, value => { slots[i].value = typeof value === 'function' ? value(slots[i].value) : value; }]; },
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; },
    useCallback(callback, deps) { const i = cursor++, previous = slots[i];
      if (!previous || deps.some((value, index) => value !== previous.deps[index])) slots[i] = { callback, deps };
      return slots[i].callback;
    },
    useEffect(effect, deps) { const i = cursor++, previous = slots[i];
      if (!previous || deps.some((value, index) => value !== previous.deps[index])) {
        effects.push(() => { previous?.cleanup?.(); slots[i] = { deps, cleanup: effect() }; });
      }
    },
  };
  const { ReauthenticationDialog } = evaluate(dialogSource, {
    'react/jsx-runtime': jsx, react, '@/components/controls/dialog': dialogComponents, 'next-intl': { NextIntlClientProvider: component },
    '@/components/controls/button': { Button: component }, '@/localization/navigation': { Link: component },
    './flow-provider': { AuthenticationFlowProvider: FlowProvider }, './authentication-flow': { AuthenticationContent: component },
    './form-skeleton': { AuthenticationFormSkeleton: FormSkeleton },
    './flow-context': { useAuthenticationFlow: () => ({ native }) }, './reauthentication-state': state, './reauthentication-dialog.css': {},
  }, document, window);
  const props = { open: true, intentKey: 1, origin: 'https://fixture.invalid', locale: 'en', messages: { common: {}, reauthentication: labels },
    fullSignInHref: '/sign-in?notice=session-ended&next=%2Faccount', onClose: () => calls.push('close'), onExit: () => calls.push('exit'),
    onSuspend: () => calls.push('suspend'),
    async onAuthenticated(value) { calls.push(value); return confirm(value); } };
  return { props, calls, native, document, window,
    render(patch = {}) { Object.assign(props, patch); cursor = 0; tree = ReauthenticationDialog(props);
      for (const effect of effects.splice(0)) effect(); return tree; },
    visibility(value) { document.visibilityState = value; document.dispatch('visibilitychange'); },
    pagehide() { window.dispatch('pagehide', { persisted: true }); },
    pageshow(visibility = document.visibilityState) {
      document.visibilityState = visibility; window.dispatch('pageshow', { persisted: true });
    },
    proofs: () => calls.filter(value => value && typeof value === 'object'),
    content: () => find(tree, dialogComponents.DialogContent),
    provider: () => find(tree, FlowProvider),
    tree: () => tree,
  };
}

test('modal reuses full native sign-in, has explicit close/exit and requires strong completed proof', async () => {
  const f = fixture(); const tree = f.render(), provider = f.provider();
  assert.equal(provider.props.reauthenticationKey, 1); assert.equal(provider.props.initialScreen, 'sign-in');
  assert.equal(provider.props.origin, 'https://fixture.invalid');
  tree.props.onOpenChange(false); assert.deepEqual(f.calls, ['close']);
  provider.props.onComplete(receipt('recovery-code')); provider.props.onComplete(receipt('totp', false));
  await Promise.resolve(); assert.deepEqual(f.calls, ['close']);
  assert.equal(find(tree, dialogComponents.DialogContent).props.onCloseAutoFocus !== undefined, true);
  f.props.onExit(); assert.equal(f.calls.at(-1), 'exit');
});

test('Close/Escape invalidates a pending completion; reopening starts a separate native sign-in intent', async () => {
  const gate = deferred(), f = fixture(() => gate.promise); f.render();
  const findBody = tree => find(tree, 'div', props => props.className === 'reauthentication-body');
  findBody(f.tree()).props.ref.current = { getBoundingClientRect: () => ({ height: 246 }) };
  const complete = f.provider().props.onComplete;
  complete(receipt()); await Promise.resolve();
  const pending = findBody(f.render());
  assert.equal(pending.props['aria-busy'], true);
  assert.equal(pending.props.style.blockSize, 246);
  assert.equal(pending.props.children.type, FormSkeleton);
  f.render({ open: false }); gate.resolve('unavailable'); await Promise.resolve(); await Promise.resolve();
  complete(receipt()); await setImmediate();
  assert.equal(f.provider(), null);
  // React remounts the keyed host for the explicit new intent.
  const reopened = fixture(); reopened.render({ intentKey: 2 });
  assert.equal(reopened.provider().props.reauthenticationKey, 2);
  assert.equal(f.calls.filter(value => typeof value === 'object').length, 1);
});

test('a brief hidden interval suspends once and preserves the same pending native sign-in intent', () => {
  const f = fixture(); f.render();
  const provider = f.provider();
  // Model the existing native provider after password acceptance; this review
  // asserts its mounted identity, not the native challenge's cryptography.
  f.native.screen = 'challenge'; f.native.status = { state: 'signed-out' };
  f.window.dispatch('blur'); f.render();
  assert.deepEqual(f.calls, [], 'Focus loss alone must not cancel or suspend sign-in.');
  f.visibility('hidden'); f.visibility('hidden'); f.pagehide(); f.render();
  assert.deepEqual(f.calls, ['suspend']);
  assert.equal(f.tree().props.open, true);
  assert.equal(f.content().props.style.visibility, 'hidden');
  assert.equal(f.content().props.inert, true);
  const current = f.provider();
  assert.equal(current.type, provider.type); assert.equal(current.key, provider.key);
  for (const key of ['origin', 'locale', 'initialScreen', 'reauthenticationKey']) assert.equal(current.props[key], provider.props[key]);
  f.visibility('visible'); f.render();
  assert.equal(f.content().props.inert === true, false);
  assert.notEqual(f.content().props.style?.visibility, 'hidden');
  assert.equal(f.provider().key, provider.key);
  assert.equal(f.provider().props.reauthenticationKey, provider.props.reauthenticationKey);
  assert.equal(f.native.screen, 'challenge');
  assert.deepEqual(f.calls, ['suspend'], 'Returning without completed proof must not restart or complete sign-in.');
});

test('a strong native completion received while hidden waits for foreground admission', async () => {
  const f = fixture(); f.render(); const complete = f.provider().props.onComplete;
  f.visibility('hidden'); f.render();
  complete(receipt('recovery-code')); complete(receipt('totp', false)); complete(receipt());
  await setImmediate(); f.render();
  assert.deepEqual(f.proofs(), [], 'Hidden native proof must not invoke the protected host completion.');
  assert.equal(f.content().props.inert, true);
  f.visibility('visible'); await setImmediate(); f.render();
  assert.deepEqual(f.proofs(), [receipt()]);
  assert.equal(f.calls.includes('close'), false);
});

test('suspending an in-flight admission discards its result and foreground retries only the retained receipt', async () => {
  const first = deferred(), second = deferred(); let checks = 0;
  const f = fixture(() => ++checks === 1 ? first.promise : second.promise);
  f.render(); f.provider().props.onComplete(receipt()); await setImmediate(); f.render();
  assert.equal(f.proofs().length, 1);
  f.visibility('hidden'); f.render(); first.resolve('forbidden'); await setImmediate();
  assert.equal(JSON.stringify(f.render()).includes('accessDenied'), false, 'A suspended access result is stale.');
  assert.equal(f.proofs().length, 1);
  f.pageshow('hidden'); f.render();
  assert.equal(f.content().props.inert, true);
  assert.equal(f.proofs().length, 1, 'A pageshow while hidden must not retry protected completion.');
  f.pageshow('visible'); await setImmediate(); f.render();
  assert.deepEqual(f.proofs(), [receipt(), receipt()]);
  second.resolve('unavailable'); await setImmediate();
  const tree = f.render();
  assert.ok(JSON.stringify(tree).includes('unavailable'));
  assert.equal(JSON.stringify(tree).includes('accessDenied'), false);
  assert.equal(f.calls.filter(value => value === 'suspend').length, 1);
  assert.equal(f.calls.includes('close'), false);
});

test('page lifecycle suspension keeps a challenge mounted, while explicit Close cancels a queued completion', async () => {
  const f = fixture(); f.render(); const provider = f.provider();
  f.pagehide(); f.render();
  assert.equal(f.content().props.inert, true);
  assert.equal(f.provider().key, provider.key);
  f.pageshow('hidden'); f.render();
  assert.equal(f.content().props.style.visibility, 'hidden');
  assert.deepEqual(f.calls, ['suspend']);
  provider.props.onComplete(receipt()); await setImmediate();
  assert.deepEqual(f.proofs(), []);
  f.tree().props.onOpenChange(false); f.render({ open: false });
  f.pageshow('visible'); f.visibility('visible'); await setImmediate(); f.render();
  assert.equal(f.provider(), null);
  assert.deepEqual(f.proofs(), []);
  assert.equal(f.calls.filter(value => value === 'close').length, 1);
});

test('rejected or ignored current admission becomes recoverable unavailable rather than permanent checking', async () => {
  for (const result of ['throw', 'ignored']) {
    const f = fixture(async () => { if (result === 'throw') throw new Error('PRIVATE_DETAIL'); return result; }); f.render();
    f.provider().props.onComplete(receipt()); await setImmediate();
    const tree = f.render(); assert.equal(f.provider(), null);
    assert.ok(JSON.stringify(tree).includes('unavailable')); assert.ok(!JSON.stringify(tree).includes('PRIVATE_DETAIL'));
    const retry = find(tree, component, props => props.children === labels.retry); assert.equal(typeof retry.props.onClick, 'function');
    retry.props.onClick(); await Promise.resolve();
    assert.equal(f.calls.filter(value => typeof value === 'object').length, 2, 'Retry rereads access using the receipt; no native form is remounted.');
  }
});

test('recovery and unfinished setup stay concealed with specific guidance instead of an onboarding wizard', () => {
  for (const [status, expected] of [[receipt('recovery-code'), 'recoveryRestricted'], [receipt('totp', false), 'setupRequired']]) {
    const f = fixture(); f.native.status = status; f.native.reauthenticating = false; f.render();
    const content = f.provider().props.children.props.children;
    const rendered = content.type(content.props);
    assert.equal(rendered.props.role, 'alert'); assert.equal(rendered.props.children, expected);
  }
});
