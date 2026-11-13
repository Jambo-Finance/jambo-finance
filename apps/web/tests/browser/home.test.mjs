import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { URL, URLSearchParams } from 'node:url';

const { Event, EventTarget } = globalThis;
const require = createRequire(import.meta.url);
const ts = require('typescript');
const filename = 'get-started-button.tsx';
const source = await readFile(new URL(
  '../../src/app/[locale]/(public)/_components/' + filename, import.meta.url,
), 'utf8');
const compiled = ts.transpileModule(source, {
  fileName: filename,
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const evaluate = new Function('module', 'exports', 'require', 'document', 'BroadcastChannel', compiled);
const labels = { registration: 'Get started', dashboard: 'Go to dashboard', setup: 'Finish account setup', signIn: 'Sign in again' };

function fixture() {
  let entry;
  let effect;
  const requests = [];
  const document = new EventTarget();
  document.hidden = false;
  const context = {};
  const loaded = { exports: {} };
  const imports = {
    react: {
      createContext: () => context,
      useState(initial) { entry ??= initial; return [entry, value => { entry = value; }]; },
      useEffect(callback) { effect = callback; },
      useContext: () => context.value,
    },
    'react/jsx-runtime': require('react/jsx-runtime'),
    '@/components/controls/button': { Button: () => null },
    '@/features/authentication/continuation': {
      defaultAuthenticationContinuation: '/dashboard',
      withAuthenticationContinuation: (href, next) => href + (href.includes('?') ? '&' : '?') + new URLSearchParams({ next }),
    },
    '@/features/staff-session/controller': { sessionChangeChannel: 'test-session-change' },
    '@/features/staff-session/http-client': {
      createAccountSessionHttpPort: () => ({ status(signal) {
        return new Promise((resolve, reject) => requests.push({ resolve, reject, signal }));
      } }),
    },
    '@/localization/navigation': { Link: () => null },
  };
  evaluate(loaded, loaded.exports, name => {
    assert.ok(Object.hasOwn(imports, name), name);
    return imports[name];
  }, document, undefined);
  const { LandingEntryProvider, GetStartedButton } = loaded.exports;
  function buttons() {
    context.value = LandingEntryProvider({ labels }).props.value;
    return ['Hero signup helper', 'Closing signup helper'].map(registrationHelper => {
      const [control, helper] = GetStartedButton({ registrationHelper }).props.children;
      const link = control.props.children.props.children;
      const labelOptions = link.props.children[0].props.children;
      assert.deepEqual(labelOptions.map(option => option.props.children), Object.values(labels));
      const visibleLabels = labelOptions.filter(option => !option.props['aria-hidden']);
      assert.equal(visibleLabels.length, 1);
      return { href: link.props.href, label: visibleLabels[0].props.children, signupHidden: Boolean(helper.props['aria-hidden']) };
    });
  }
  buttons();
  return { buttons, document, requests, unmount: effect() };
}

describe('Homepage entry', () => {
  test('both actions share one read and use confirmed access to choose the destination', async t => {
    for (const [state, href, label, signupHidden] of [
      ['active', '/dashboard', labels.dashboard, true],
      ['warning', '/dashboard', labels.dashboard, true],
      ['setup-required', '/sign-in?next=%2Fdashboard', labels.setup, true],
      ['signed-out', '/register', labels.registration, false],
      ['locked', '/sign-in?notice=session-ended&next=%2Fdashboard', labels.signIn, true],
      ['reauthentication-required', '/sign-in?notice=session-ended&next=%2Fdashboard', labels.signIn, true],
      ['recovery-restricted', '/sign-in?notice=session-ended&next=%2Fdashboard', labels.signIn, true],
      ['unavailable', '/register', labels.registration, false],
    ]) {
      const f = fixture();
      t.after(f.unmount);
      assert.deepEqual(f.buttons(), Array(2).fill({ href: '/register', label: labels.registration, signupHidden: false }));
      assert.equal(f.requests.length, 1);
      f.requests[0].resolve({ state });
      await setImmediate();
      assert.deepEqual(f.buttons(), Array(2).fill({ href, label, signupHidden }));
      assert.equal(f.requests.length, 1);
    }
  });

  test('foreground refresh ignores a stale admitted response and falls back when access cannot be checked', async t => {
    const f = fixture();
    t.after(f.unmount);
    f.document.hidden = true;
    f.document.dispatchEvent(new Event('visibilitychange'));
    assert.equal(f.requests[0].signal.aborted, true);
    f.document.hidden = false;
    f.document.dispatchEvent(new Event('visibilitychange'));
    f.requests[1].reject(new Error('Unavailable'));
    f.requests[0].resolve({ state: 'active' });
    await setImmediate();
    assert.equal(f.buttons()[0].href, '/register');
  });
});
