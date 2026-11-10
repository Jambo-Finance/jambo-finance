import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const typescript = requireApp('typescript');
const source = typescript.transpileModule(await readFile(path.join(app,
  'src/features/authentication/flow-provider.tsx'), 'utf8'), {
  compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022,
    jsx: typescript.JsxEmit.ReactJSX },
}).outputText;

function authenticated(sessionId = 'current-session', setupComplete = true) {
  return { state: 'authenticated', account: { id: 'current-account', email: 'synthetic@example.invalid', emailVerified: true },
    session: { id: sessionId, factorMethod: 'totp' }, authenticator: 'verified',
    recoveryCodesVersion: '11111111-1111-4111-8111-111111111111',
    recoveryCodesAcknowledgedVersion: setupComplete ? '11111111-1111-4111-8111-111111111111' : null,
    hasPasskey: false, setupComplete };
}

function fixture({ status = { state: 'signed-out' }, completeExistingSession = false, reauthenticationKey } = {}) {
  const effects = [], cleanups = [], completed = [], published = [];
  let snapshot = { status, screen: 'sign-in', loading: false, unavailable: false, busy: false,
    logoutUnconfirmed: false, reauthenticating: false, emailVerification: 'not-requested',
    totpURI: '', batch: null, resendAvailableAt: 0 };
  let result = { ok: true }, after = status, pending;
  let refreshStatus, refreshPending, refreshResult = { ok: true };
  const store = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    async refresh() {
      if (refreshPending) await refreshPending;
      if (refreshStatus) snapshot = { ...snapshot, status: refreshStatus };
      return refreshResult;
    },
    invalidate() {},
    startReauthentication() { snapshot = { ...snapshot, reauthenticating: true }; },
    navigate() {},
    progress: () => ({}),
  };
  async function finishOperation() {
    if (pending) await pending;
    snapshot = { ...snapshot, status: after, reauthenticating: result.ok ? false : snapshot.reauthenticating };
    return result;
  }
  for (const operation of ['signIn', 'verifyChallenge', 'signInWithPasskey']) store[operation] = finishOperation;
  const dependencies = {
    'react/jsx-runtime': requireApp('react/jsx-runtime'),
    react: {
      useRef: value => ({ current: value }),
      useState: value => [typeof value === 'function' ? value() : value],
      useCallback: callback => callback,
      useSyncExternalStore: () => snapshot,
      useEffect: callback => { effects.push(callback); },
    },
    'qrcode.react': { QRCodeSVG: () => null },
    './flow-context': { AuthenticationFlowContext: () => null },
    './authentication-client': { createAuthenticationClient: () => ({}) },
    './flow-store': { createAuthenticationFlowStore: () => store, authenticationServerSnapshot: snapshot },
  };
  const loaded = { exports: {} };
  const window = { location: { href: 'https://synthetic.example.invalid/en/sign-in' }, addEventListener() {}, removeEventListener() {} };
  const document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  new Function('module', 'exports', 'require', 'window', 'document', source)(loaded, loaded.exports, name => {
    assert(Object.hasOwn(dependencies, name), `Unexpected provider dependency: ${name}`);
    return dependencies[name];
  }, window, document);
  const element = loaded.exports.AuthenticationFlowProvider({ origin: 'https://synthetic.example.invalid', locale: 'en',
    children: null, initialScreen: 'sign-in', completeExistingSession, reauthenticationKey,
    onComplete: value => completed.push(value), onSessionChange: value => published.push(value) });
  const controller = element.props.value;
  for (const effect of effects) {
    const cleanup = effect();
    if (typeof cleanup === 'function') cleanups.push(cleanup);
  }
  return { controller, completed, published,
    operation(next, response = { ok: true }, patch = {}) { after = next; result = response; snapshot = { ...snapshot, ...patch }; },
    defer() { let release; pending = new Promise(resolve => { release = resolve; }); return release; },
    refreshTo(next, response = { ok: true }) { refreshStatus = next; refreshResult = response; },
    deferRefresh() { let release; refreshPending = new Promise(resolve => { release = resolve; }); return release; },
    unmount() { for (const cleanup of cleanups) cleanup(); },
  };
}

test('completed password, TOTP and passkey sign-in finish without a setup-complete click', async () => {
  for (const operation of ['signIn', 'verifyChallenge', 'signInWithPasskey']) {
    const f = fixture();
    f.operation(authenticated());
    assert.deepEqual(await f.controller.native[operation]('synthetic-value', 'totp'), { ok: true });
    assert.equal(f.completed.length, 1, operation);
    assert.equal(f.completed[0].session.id, 'current-session');
    assert.equal(f.published[0], null, 'Prior content is concealed before the native operation.');
    f.controller.native.finish();
    await Promise.resolve();
    assert.equal(f.completed.length, 1, 'A later completion click cannot duplicate navigation.');
    f.unmount();
  }
});

test('a password challenge, unfinished setup or failed sign-in cannot finish', async () => {
  for (const [status, response] of [[{ state: 'signed-out' }, { ok: true }],
    [authenticated('setup-session', false), { ok: true }],
    [authenticated('old-session'), { ok: false, message: 'native.invalidCredentials' }]]) {
    const f = fixture();
    f.operation(status, response);
    await f.controller.native.signIn('synthetic@example.invalid', 'synthetic-password');
    assert.deepEqual(f.completed, []);
    f.unmount();
  }
});

test('unavailable, busy and unconfirmed-logout state cannot announce completion', async () => {
  for (const name of ['unavailable', 'busy', 'logoutUnconfirmed']) {
    const f = fixture();
    f.operation(authenticated(), { ok: true }, { [name]: true });
    await f.controller.native.signInWithPasskey();
    assert.deepEqual(f.completed, [], name);
    f.unmount();
  }
});

test('an existing complete session may resume only when the routed host opts in', async () => {
  for (const optedIn of [false, true]) {
    const f = fixture({ status: authenticated(), completeExistingSession: optedIn });
    await Promise.resolve();
    assert.equal(f.completed.length, optedIn ? 1 : 0);
    f.unmount();
  }
});

test('a session-end entry cannot reuse the old cookie before fresh sign-in', async () => {
  const f = fixture({ status: authenticated('ended-session'), completeExistingSession: true,
    reauthenticationKey: 'session-ended' });
  await Promise.resolve();
  assert.deepEqual(f.completed, []);
  f.operation(authenticated('new-session'));
  await f.controller.native.verifyChallenge('synthetic-code', 'totp');
  assert.equal(f.completed.length, 1);
  assert.equal(f.completed[0].session.id, 'new-session');
  f.unmount();
});

test('late sign-in after the host unmounts cannot navigate', async () => {
  const f = fixture();
  f.operation(authenticated());
  const release = f.defer();
  const pending = f.controller.native.signInWithPasskey();
  f.unmount(); release(); await pending;
  assert.deepEqual(f.completed, []);
});

test('finishing optional passkey setup waits for authoritative status and needs no summary click', async () => {
  const f = fixture({ status: authenticated('onboarding-session') });
  f.refreshTo(authenticated('onboarding-session'));
  const release = f.deferRefresh();
  const finishing = f.controller.native.finish();
  await Promise.resolve();
  assert.deepEqual(f.completed, [], 'The previous setup snapshot cannot finish a pending refresh.');
  release();
  assert.deepEqual(await finishing, { ok: true });
  assert.equal(f.completed.length, 1);
  await f.controller.native.finish();
  assert.equal(f.completed.length, 1, 'Repeated Continue cannot duplicate completion.');
  f.unmount();
});

test('completion cannot bypass missing setup, a revoked session or a failed refresh', async () => {
  for (const [status, response] of [[authenticated('pending-setup', false), { ok: true }],
    [{ state: 'signed-out' }, { ok: true }], [authenticated(), { ok: false, message: 'native.unavailable' }]]) {
    const f = fixture();
    f.refreshTo(status, response);
    assert.deepEqual(await f.controller.native.finish(), response);
    assert.deepEqual(f.completed, []);
    f.unmount();
  }
});

test('a failed completion can be explicitly retried and late completion cannot navigate', async () => {
  const f = fixture();
  f.refreshTo(authenticated(), { ok: false, message: 'native.unavailable' });
  await f.controller.native.finish();
  assert.deepEqual(f.completed, []);
  f.refreshTo(authenticated());
  await f.controller.native.finish();
  assert.equal(f.completed.length, 1);
  f.unmount();

  const late = fixture();
  late.refreshTo(authenticated());
  const release = late.deferRefresh();
  const finishing = late.controller.native.finish();
  late.unmount(); release(); await finishing;
  assert.deepEqual(late.completed, []);
});
