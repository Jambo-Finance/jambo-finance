import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { URL } from 'node:url';

const requireApp = createRequire(new URL('../../package.json', import.meta.url));
const ts = requireApp('typescript');
const labels = JSON.parse(await readFile(new URL('../../message-catalogs/staff-workspace/en.json', import.meta.url), 'utf8'));
const supportLabels = JSON.parse(await readFile(new URL('../../message-catalogs/general-support/en.json', import.meta.url), 'utf8'));
const source = ts.transpileModule(await readFile(new URL('../../src/features/staff-workspace/frame.tsx', import.meta.url), 'utf8'), {
  fileName: 'frame.tsx', compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const Button = () => null, component = () => null;
function find(element, predicate) {
  if (!element || typeof element !== 'object') return null;
  if (predicate(element)) return element;
  for (const child of [element.props?.children].flat(Infinity)) { const result = find(child, predicate); if (result) return result; }
  return null;
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function fixture() {
  const events = [], slots = []; let cursor = 0, tree, pending = deferred();
  const state = { phase: 'active', reauthenticationKey: null, reauthenticationMode: null, reauthenticationOpen: false,
    admission: { viewer: { userId: 'synthetic-staff', sessionId: 'synthetic-native', email: 'synthetic@example.invalid', fullName: 'Synthetic Staff' },
      membership: { role: 'staff' }, capabilities: { caseConversations: false } } };
  const controller = { conceal() { events.push('conceal'); state.phase = 'concealed'; state.admission = null; },
    session: { invalidate() { events.push('early-invalidate'); } } };
  const router = { replace(path) { events.push(['navigate', path]); } };
  const dependencies = {
    'react/jsx-runtime': requireApp('react/jsx-runtime'),
    react: { useEffect(callback) { callback(); }, useRef(value) { const i = cursor++; return slots[i] ??= { current: value }; },
      useState(value) { const i = cursor++; slots[i] ??= { value }; return [slots[i].value, next => { slots[i].value = next; }]; } },
    '@/components/controls/button': { Button }, '@/components/branding/logo': { Logo: component },
    '@/features/general-support/labels': { generalSupportLabels: { en: supportLabels } },
    '@/components/navigation/language-selector': { LanguageSelector: component }, '@/components/theme/theme-switch': { ThemeSwitch: component },
    '@/localization/navigation': { Link: component, usePathname: () => '/staff', useRouter: () => router },
    '@/features/authentication/authentication-client': { createAuthenticationClient(origin) {
      assert.equal(origin, 'https://fixture.invalid'); return { async signOut() {
        events.push('native-start'); const value = await pending.promise; events.push('native-confirmed-response'); return value;
      } };
    } },
    '@/features/authentication/session-change': { notifySessionChange() { events.push('confirmed-hint'); } },
    '@/features/staff-session/session-panel': { StaffSessionPanel: component }, '@/features/staff-session/labels': { staffSessionLabels: { en: {} } },
    '@/features/authentication/flow-provider': { AuthenticationFlowProvider: component },
    '@/features/authentication/authentication-flow': { AuthenticationContent: component },
    '@/features/authentication/use-session-redirect': { useSessionRedirect() {} },
    '@/features/authentication/reauthentication-dialog': { ReauthenticationDialog: component },
    '@/features/authentication/continuation': { authenticationContinuationForPathname: () => '/staff', withAuthenticationContinuation: path => path },
    'next-intl': { NextIntlClientProvider: component },
    './context': { useWorkspace: () => ({ controller, labels, locale: 'en', state, origin: 'https://fixture.invalid' }) },
    './workspace.css': {}, '@/features/authentication/screens.css': {},
  };
  const loaded = { exports: {} };
  new Function('module', 'exports', 'require', source)(loaded, loaded.exports, name => {
    assert.ok(Object.hasOwn(dependencies, name), 'Unexpected Workspace frame dependency: ' + name); return dependencies[name];
  });
  return { events,
    render() { cursor = 0; tree = loaded.exports.WorkspaceFrame({ children: 'PRIVATE_WORKSPACE',
      navigationLabels: { home: 'Home', language: 'Language', toNight: 'Dark', toDay: 'Light' }, authenticationMessages: {} }); return tree; },
    clickSignOut() { const button = find(tree, element => element.type === Button && element.props.children === labels.common.signOut);
      assert.ok(button, 'Current Workspace logout/retry control is rendered.'); button.props.onClick(); },
    resolve(value) { pending.resolve(value); }, retry() { pending = deferred(); },
  };
}

test('Workspace logout conceals while pending and never broadcasts confirmed success for failed/malformed results', async () => {
  for (const result of [{ error: { code: 'REQUEST_UNCONFIRMED' } }, { data: { success: false } }, { data: { status: true } }, { data: { success: 1 } }]) {
    const f = fixture(); f.render(); f.clickSignOut();
    assert.deepEqual(f.events, ['conceal', 'early-invalidate', 'native-start']);
    assert.equal(JSON.stringify(f.render()).includes('PRIVATE_WORKSPACE'), false);
    f.resolve(result); await setImmediate(); f.render();
    assert.equal(f.events.includes('confirmed-hint'), false); assert.equal(f.events.some(value => Array.isArray(value)), false);
    assert.equal(JSON.stringify(f.render()).includes(labels.account.signOutUnconfirmed), true);
  }
});

test('Workspace logout retry broadcasts exactly once after explicit native confirmation and before navigation', async () => {
  const f = fixture(); f.render(); f.clickSignOut(); f.resolve({ error: { code: 'REQUEST_UNCONFIRMED' } });
  await setImmediate(); f.render(); assert.equal(f.events.includes('confirmed-hint'), false);
  f.retry(); f.clickSignOut(); f.render(); assert.equal(f.events.includes('confirmed-hint'), false);
  f.resolve({ data: { success: true } }); await setImmediate();
  assert.deepEqual(f.events.slice(-3), ['native-confirmed-response', 'confirmed-hint', ['navigate', '/sign-in']]);
  assert.equal(f.events.filter(value => value === 'confirmed-hint').length, 1);
  assert.equal(f.events.filter(value => value === 'native-start').length, 2);
  assert.equal(JSON.stringify(f.render()).includes('PRIVATE_WORKSPACE'), false);
});
