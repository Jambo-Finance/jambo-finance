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
function evaluate(source, dependencies, document = {}) {
  const entry = { exports: {} };
  new Function('module', 'exports', 'require', 'document', source)(entry, entry.exports, name => {
    assert.ok(Object.hasOwn(dependencies, name), 'Unexpected dialog dependency: ' + name); return dependencies[name];
  }, document);
  return entry.exports;
}
const state = evaluate(await compile('reauthentication-state.ts'), {});
const dialogSource = await compile('reauthentication-dialog.tsx');
const labels = Object.fromEntries(['title', 'description', 'close', 'reopen', 'fullSignIn', 'checking', 'unavailable',
  'retry', 'setupRequired', 'recoveryRestricted', 'accessDenied'].map(key => [key, key]));
const receipt = (method = 'totp', complete = true) => ({ state: 'authenticated', account: { id: 'user-a' },
  session: { id: 'new-native-session', factorMethod: method }, setupComplete: complete });
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const component = () => null;
const FlowProvider = () => null;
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
  const document = { visibilityState: 'visible', addEventListener(_name, callback) { this.visibility = callback; }, removeEventListener() {} };
  const react = {
    useState(initial) { const i = cursor++; slots[i] ??= { value: initial }; return [slots[i].value, value => { slots[i].value = value; }]; },
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; },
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
    './flow-context': { useAuthenticationFlow: () => ({ native }) }, './reauthentication-state': state, './reauthentication-dialog.css': {},
  }, document);
  const props = { open: true, intentKey: 1, origin: 'https://fixture.invalid', locale: 'en', messages: { common: {}, reauthentication: labels },
    fullSignInHref: '/sign-in?notice=session-ended&next=%2Faccount', onClose: () => calls.push('close'), onExit: () => calls.push('exit'),
    async onAuthenticated(value) { calls.push(value); return confirm(value); } };
  return { props, calls, native, document,
    render(patch = {}) { Object.assign(props, patch); cursor = 0; tree = ReauthenticationDialog(props);
      for (const effect of effects.splice(0)) effect(); return tree; },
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
  f.document.visibilityState = 'hidden'; f.document.visibility(); assert.equal(f.calls.at(-1), 'close');
});

test('Close/Escape invalidates a pending completion; reopening starts a separate native sign-in intent', async () => {
  const gate = deferred(), f = fixture(() => gate.promise); f.render();
  f.provider().props.onComplete(receipt()); await Promise.resolve();
  assert.ok(JSON.stringify(f.render()).includes('checking'));
  f.render({ open: false }); gate.resolve('unavailable'); await Promise.resolve(); await Promise.resolve();
  assert.equal(f.provider(), null);
  // React remounts the keyed host for the explicit new intent.
  const reopened = fixture(); reopened.render({ intentKey: 2 });
  assert.equal(reopened.provider().props.reauthenticationKey, 2);
  assert.equal(f.calls.filter(value => typeof value === 'object').length, 1);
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
