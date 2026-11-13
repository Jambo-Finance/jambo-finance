import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath, URL, URLSearchParams } from 'node:url';
import { BroadcastChannel } from 'node:worker_threads';

const app = fileURLToPath(new URL('../../', import.meta.url));
const requireApp = createRequire(path.join(app, 'package.json'));
const typescript = requireApp('typescript');

describe('Route provider', async () => {
  const jsxRuntime = requireApp('react/jsx-runtime');

  async function compiled(relative) {
    const source = await readFile(path.join(app, relative), 'utf8');
    return typescript.transpileModule(source, { fileName: relative, compilerOptions: {
      module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022,
      jsx: typescript.JsxEmit.ReactJSX,
    } }).outputText;
  }
  function evaluate(source, dependencies, window = {}, BroadcastChannel = undefined) {
    const loaded = { exports: {} };
    new Function('module', 'exports', 'require', 'window', 'BroadcastChannel', source)(loaded, loaded.exports, name => {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected route dependency: ${name}`);
      return dependencies[name];
    }, window, BroadcastChannel);
    return loaded.exports;
  }

  const identifiers = evaluate(await compiled('src/lib/route-identifiers.ts'), {});
  const clientRoutes = evaluate(await compiled('src/features/tax-filing-cases/client-routes.ts'), {
    '../../lib/route-identifiers': identifiers,
  });
  const continuation = evaluate(await compiled('src/features/authentication/continuation.ts'), {
    '../tax-filing-cases/client-routes': clientRoutes,
  });
  const recoverySource = await compiled('src/features/authentication/client-session-recovery.ts');
  const reauthenticationState = evaluate(await compiled('src/features/authentication/reauthentication-state.ts'), {});
  const setup = evaluate(await compiled('src/features/authentication/setup-state.ts'), {});
  const routes = evaluate(await compiled('src/features/authentication/routes.ts'), { './setup-state': setup });
  const reset = evaluate(await compiled('src/features/authentication/password-reset-state.ts'), {});
  const replacement = evaluate(await compiled('src/features/authentication/authenticator-replacement-contract.ts'), {});
  const sessionController = evaluate(await compiled('src/features/staff-session/controller.ts'), {});
  const sessionChangeSource = await compiled('src/features/authentication/session-change.ts');
  const routeSource = await compiled('src/features/authentication/route-content.tsx');
  const selectorSource = await compiled('src/components/navigation/language-selector.tsx');
  const experienceSource = await compiled('src/features/authentication/authentication-flow.tsx');

  function fixture({ pathname = '/sign-in', search = '', locale = 'en', broadcast = 'available' } = {}) {
    const state = { pathname, search, locale,
      native: { screen: 'sign-in', loading: false, busy: false, unavailable: false, logoutUnconfirmed: false } };
    const calls = [];
    const effects = [];
    const channels = [];
    const sequence = [];
    const toasts = [];
    const storage = new Map();
    const recovery = evaluate(recoverySource, { './continuation': continuation, '../../lib/route-identifiers': identifiers,
      '../tax-filing-cases/client-routes': clientRoutes }, {
      sessionStorage: {
        getItem: key => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value),
        removeItem: key => storage.delete(key),
      },
    });
    class HintChannel {
      constructor(name) {
        sequence.push(['open', name]);
        if (broadcast === 'constructor-error') throw new Error('Synthetic channel unavailable.');
        this.state = { name, messages: [], closed: false };
        channels.push(this.state);
      }
      postMessage(message) {
        sequence.push(['post', message]);
        if (broadcast === 'post-error') throw new Error('Synthetic post failure.');
        this.state.messages.push(message);
      }
      close() {
        sequence.push(['close']);
        this.state.closed = true;
        if (broadcast === 'close-error') throw new Error('Synthetic close failure.');
      }
    }
    const router = {
      push(destination) {
        sequence.push(['navigate', destination]);
        calls.push({ method: 'push', destination, locale: state.locale });
      },
      replace(destination, options) {
        calls.push({ method: 'replace', destination, options, locale: options?.locale ?? state.locale });
        const url = new URL(destination, 'https://fixture.example.test');
        state.pathname = url.pathname;
        state.search = url.search;
        if (options?.locale) state.locale = options.locale;
      },
    };
    const FlowProvider = () => null;
    const dependencies = {
      'react/jsx-runtime': jsxRuntime,
      react: { useEffect(effect) { effects.push(effect); } },
      'next-intl': { NextIntlClientProvider: () => null, useTranslations: () => key => key },
      'next/navigation': { useSearchParams: () => new URLSearchParams(state.search) },
      '@/localization/navigation': { usePathname: () => state.pathname, useRouter: () => router },
      '@/components/feedback/toast': { useToast: () => ({ toast: input => { toasts.push(input); return input.id; } }) },
      './session-change': evaluate(sessionChangeSource, { '@/features/staff-session/controller': sessionController },
        {}, broadcast === 'missing' ? undefined : HintChannel),
      './flow-context': { useAuthenticationFlow: () => ({ native: state.native }) },
      './authentication-flow': { AuthenticationContent: () => null },
      './flow-provider': { AuthenticationFlowProvider: FlowProvider },
      './routes': routes,
      './password-reset-state': reset,
      './authenticator-replacement-contract': replacement,
      './continuation': continuation,
      './client-session-recovery': recovery,
      './reauthentication-state': reauthenticationState,
      '@/features/general-support/sign-in-entry': { GeneralSupportSignInEntry: () => null },
    };
    const loaded = evaluate(routeSource, dependencies, {}, broadcast === 'missing' ? undefined : HintChannel);
    const messages = { common: {}, pages: { 'email-verification': {} } };
    function provider() {
      return loaded.AuthenticationRouteProvider({ origin: 'https://fixture.example.test', locale: state.locale, children: 'route-child',
        sessionEndedNotice: { title: 'Session ended', body: 'Sign in again.' } });
    }
    function navigate() {
      const content = loaded.AuthenticationRouteContent({ locale: state.locale, messages });
      const navigation = content.props.children[0];
      navigation.type(navigation.props);
      for (const effect of effects.splice(0)) effect();
    }
    function switchLocale(locale) {
      const selector = evaluate(selectorSource, {
        'react/jsx-runtime': jsxRuntime,
        'next-intl': { hasLocale: (locales, value) => locales.includes(value) },
        '@/localization/navigation': dependencies['@/localization/navigation'],
        '@/localization/routing': { routing: { locales: ['en', 'sw'] } },
      }, { location: { search: state.search } });
      // Execute the actual selector with its existing query-preservation setting.
      const element = selector.LanguageSelector({ currentLocale: state.locale, label: 'Language', className: '', preserveSearchParams: true });
      element.props.children[0].props.onChange({ target: { value: locale } });
    }
    return { state, calls, channels, sequence, toasts, provider, navigate, switchLocale, FlowProvider, dependencies, messages, recovery, storage,
      flushEffects() { for (const effect of effects.splice(0)) effect(); } };
  }

  test('session-end arrival forces fresh sign-in, shows a shared toast and consumes only the notice', () => {
    for (const locale of ['en', 'sw']) {
      const f = fixture({ locale, search: 'notice=session-ended&next=%2Faccount%2Fintake&token=private' });
      const provider = f.provider();
      assert.equal(provider.props.reauthenticationKey, 'session-ended');
      assert.equal(provider.props.completeExistingSession, true);
      f.flushEffects();
      assert.deepEqual(f.toasts, [{ id: 'session-ended', title: 'Session ended', description: 'Sign in again.' }]);
      assert.equal(f.calls[0].destination, '/sign-in?next=%2Fdashboard%2Fintake');
      assert.equal(f.calls[0].locale, locale);
      f.provider(); f.flushEffects();
      assert.equal(f.toasts.length, 1, 'A consumed notice cannot reappear on rerender.');
    }
  });

  test('unknown, repeated or reset-page notices do not force expiry or show a toast', () => {
    for (const [pathname, search] of [['/sign-in', 'notice=other'],
      ['/sign-in', 'notice=session-ended&notice=session-ended'], ['/reset-password', 'notice=session-ended&token=private']]) {
      const f = fixture({ pathname, search });
      const provider = f.provider();
      f.flushEffects();
      assert.equal(provider.props?.reauthenticationKey, undefined);
      assert.deepEqual(f.toasts, []);
      assert.deepEqual(f.calls, []);
    }
  });

  test('routed Auth completion uses the locale-aware Dashboard by default', () => {
    for (const locale of ['en', 'sw']) {
      const f = fixture({ locale });
      const provider = f.provider();
      assert.equal(provider.type, f.FlowProvider);
      provider.props.onComplete({ state: 'authenticated' });
      assert.deepEqual(f.calls, [{ method: 'push', destination: '/dashboard', locale }]);
    }
  });

  test('same-tab recovery reaches only the previous viewer’s selected work after strong sign-in', () => {
    const draftId = '11111111-1111-4111-8111-111111111111';
    const pathname = clientRoutes.clientCaseIntakePath(draftId);
    for (const [viewer, factorMethod, expected] of [
      ['client-a', 'passkey', pathname],
      ['client-b', 'totp', '/dashboard'],
      ['client-a', 'recovery-code', '/dashboard'],
    ]) {
      const f = fixture({ locale: 'sw', search: 'notice=session-ended&resume=1&next=/account&token=private' });
      assert.equal(f.recovery.rememberClientRecovery({ pathname, draftId, viewerUserId: 'client-a' }), true);
      const provider = f.provider();
      assert.equal(provider.props.verificationReturnPath, '/sw/verify-email?onboarding=sign-in&resume=1');
      assert.equal(provider.props.reauthenticationKey, 'session-ended');
      assert.equal(f.recovery.readAdmittedClientRecovery(pathname, 'client-a'), null);
      f.flushEffects();
      assert.equal(f.calls[0].destination, '/sign-in?resume=1');
      f.state.native.screen = 'challenge';
      f.navigate();
      assert.deepEqual([...new URLSearchParams(f.state.search)], [['resume', '1']]);
      f.provider().props.onComplete({ state: 'authenticated', setupComplete: true,
        account: { id: viewer }, session: { id: 'fresh-native-session', factorMethod } });
      assert.deepEqual(f.calls.at(-1), { method: 'push', destination: expected, locale: 'sw' });
      const admitted = f.recovery.readAdmittedClientRecovery(pathname, 'client-a');
      if (expected === pathname) {
        assert.equal(admitted.draftId, draftId);
        assert.equal(f.recovery.readAdmittedClientRecovery(pathname, 'client-b'), null);
        assert.deepEqual(Object.keys(JSON.parse([...f.storage.values()][0])).sort(),
          ['draftId', 'expiresAt', 'pathname', 'state', 'viewerUserId'].sort());
        f.recovery.clearClientRecovery(admitted);
      } else assert.equal(admitted, null);
      assert.equal(f.storage.size, 0);
    }
  });

  test('stored legacy recovery preserves the selected draft and rejects a mismatched exact case', () => {
    const draftId = '11111111-1111-4111-8111-111111111111';
    const f = fixture({ search: 'resume=1', locale: 'sw' });
    const pathname = clientRoutes.clientCaseIntakePath(draftId);
    const viewerUserId = 'client-a';
    assert.equal(f.recovery.rememberClientRecovery({ pathname, viewerUserId }), true);
    const [key, encoded] = [...f.storage.entries()][0];
    f.storage.set(key, JSON.stringify({ ...JSON.parse(encoded), pathname: '/account/intake' }));
    assert.equal(f.recovery.completeClientRecovery(viewerUserId), '/dashboard/intake');
    assert.equal(f.recovery.readAdmittedClientRecovery('/dashboard/intake', viewerUserId)?.draftId, draftId);
    assert.equal(f.recovery.rememberClientRecovery({ pathname, viewerUserId,
      draftId: '22222222-2222-4222-8222-222222222222' }), false);
    assert.equal(f.storage.size, 0);
  });

  test('missing, malformed and expired same-tab return targets fall back to Dashboard', () => {
    for (const scenario of ['missing', 'malformed', 'expired', 'invalid path', 'invalid draft']) {
      const f = fixture({ search: 'resume=1&next=/account/intake' });
      assert.equal(f.recovery.rememberClientRecovery({ pathname: '/account/intake',
        viewerUserId: 'client-a', draftId: '11111111-1111-4111-8111-111111111111' }), true);
      const [key, encoded] = [...f.storage.entries()][0];
      const record = JSON.parse(encoded);
      if (scenario === 'missing') f.storage.delete(key);
      if (scenario === 'malformed') f.storage.set(key, '{');
      if (scenario === 'expired') f.storage.set(key, JSON.stringify({ ...record, expiresAt: Date.now() - 1 }));
      if (scenario === 'invalid path') f.storage.set(key, JSON.stringify({ ...record, pathname: '/account' }));
      if (scenario === 'invalid draft') f.storage.set(key, JSON.stringify({ ...record, draftId: 'another-draft' }));
      f.provider().props.onComplete({ state: 'authenticated', setupComplete: true,
        account: { id: 'client-a' }, session: { id: 'fresh-native-session', factorMethod: 'totp' } });
      assert.deepEqual(f.calls, [{ method: 'push', destination: '/dashboard', locale: 'en' }], scenario);
      assert.equal(f.storage.size, 0, scenario);
    }
  });

  test('terminal setup state does not navigate through the retired summary page', () => {
    for (const locale of ['en', 'sw']) {
      const f = fixture({ pathname: '/setup-passkey', locale, search: 'next=/account/intake' });
      f.state.native.screen = 'setup-complete';
      f.navigate();
      assert.deepEqual(f.calls, []);
      f.provider().props.onComplete({ state: 'authenticated' });
      assert.deepEqual(f.calls, [{ method: 'push', destination: '/dashboard/intake', locale }]);
    }
  });

  test('routed completion publishes one fact-free session hint and closes its channel before navigating', () => {
    const f = fixture({ search: '?next=/staff/account' });
    const provider = f.provider();
    assert.deepEqual(f.channels, [], 'Rendering cannot announce a successful session transition.');
    provider.props.onComplete({ state: 'authenticated', account: { id: 'private-account' }, session: { id: 'private-session' } });
    assert.deepEqual(f.sequence, [['open', sessionController.sessionChangeChannel], ['post', 'changed'],
      ['close'], ['navigate', '/staff/account']]);
    assert.deepEqual(f.channels, [{ name: sessionController.sessionChangeChannel, messages: ['changed'], closed: true }]);
  });

  test('missing or failed broadcast support does not block successful routed completion', () => {
    for (const broadcast of ['missing', 'constructor-error', 'post-error', 'close-error']) {
      const f = fixture({ broadcast });
      f.provider().props.onComplete({ state: 'authenticated' });
      assert.deepEqual(f.calls, [{ method: 'push', destination: '/dashboard', locale: 'en' }], broadcast);
      if (broadcast === 'post-error') assert.equal(f.channels[0].closed, true);
    }
  });

  test('a session-change notification reaches the peer without refreshing its source', { timeout: 2000 }, async () => {
    const { connectSessionChanges } = evaluate(sessionChangeSource, { '@/features/staff-session/controller': sessionController },
      {}, BroadcastChannel);
    const received = Promise.withResolvers();
    const answered = Promise.withResolvers();
    let sourceReads = 0;
    const source = connectSessionChanges(() => { sourceReads++; answered.resolve(); });
    const peer = connectSessionChanges(() => received.resolve());
    try {
      source.notify();
      await received.promise;
      peer.notify();
      await answered.promise;
      assert.equal(sourceReads, 1, 'Only the peer broadcast triggers the source to reread.');
    } finally {
      source.close();
      peer.close();
    }
  });

  test('each selected internal continuation is used only after routed Auth completion', () => {
    for (const next of ['/account', '/staff', '/staff/account']) {
      const f = fixture({ search: new URLSearchParams({ next }).toString() });
      const provider = f.provider();
      assert.deepEqual(f.calls, [], 'A continuation alone must not redirect or authorize access.');
      provider.props.onComplete({ state: 'authenticated' });
      assert.equal(f.calls[0].destination, next);
      const callback = new URL(provider.props.verificationReturnPath, 'https://fixture.example.test');
      assert.deepEqual([...callback.searchParams], [['onboarding', 'sign-in'], ['next', next]]);
    }
  });

  test('invalid or duplicate continuation input falls back to Dashboard without copying other query values', () => {
    for (const search of ['next=https://foreign.invalid', 'next=/staff&next=/account',
      'next=%252Fstaff', 'next=/staff?role=admin', 'token=reset-private&invitation=invite-private']) {
      const f = fixture({ search });
      const provider = f.provider();
      provider.props.onComplete({ state: 'authenticated' });
      assert.equal(f.calls[0].destination, '/dashboard');
      assert.equal(provider.props.verificationReturnPath, '/en/verify-email?onboarding=sign-in');
    }
  });

  test('normal Auth transitions preserve only the selected continuation across all routed screens', () => {
    const f = fixture({ pathname: '/register', search: 'next=%2Fstaff%2Faccount&token=private&invitation=private' });
    for (const screen of ['email-verification', 'sign-in', 'challenge', 'authenticator-setup', 'recovery-codes', 'passkey-setup']) {
      f.state.native.screen = screen;
      f.navigate();
      assert.equal(f.state.pathname, routes.authenticationRoutes[screen]);
      assert.deepEqual([...new URLSearchParams(f.state.search)], [['next', '/staff/account']]);
    }
    const provider = f.provider();
    assert.equal(provider.props.refreshOncePerReturn, true);
    assert.deepEqual(f.channels, [], 'Screen transitions cannot announce a completed sign-in.');
    provider.props.onComplete({ state: 'authenticated' });
    assert.equal(f.calls.at(-1).destination, '/staff/account');
  });

  test('pending, unavailable or unconfirmed logout states cannot navigate to another screen', () => {
    for (const key of ['loading', 'busy', 'unavailable', 'logoutUnconfirmed']) {
      const f = fixture({ pathname: '/register', search: 'next=/staff' });
      f.state.native[key] = true;
      f.navigate();
      assert.deepEqual(f.calls, [], key);
    }
  });

  test('the existing Auth language selector retains a safe continuation through a locale switch', () => {
    const f = fixture({ pathname: '/challenge', search: '?next=%2Fstaff&onboarding=sign-in' });
    f.switchLocale('sw');
    assert.equal(f.state.locale, 'sw');
    assert.equal(new URLSearchParams(f.state.search).get('next'), '/staff');
    const provider = f.provider();
    assert.equal(provider.props.verificationReturnPath, '/sw/verify-email?onboarding=sign-in&next=%2Fstaff');
    provider.props.onComplete({ state: 'authenticated' });
    assert.deepEqual(f.calls.at(-1), { method: 'push', destination: '/staff', locale: 'sw' });
  });

  test('duplicate continuation values remain rejected after switching language', () => {
    const f = fixture({ search: '?next=/staff&next=/account' });
    f.switchLocale('sw');
    assert.deepEqual(new URLSearchParams(f.state.search).getAll('next'), ['/staff', '/account']);
    const provider = f.provider();
    provider.props.onComplete({ state: 'authenticated' });
    assert.deepEqual(f.calls.at(-1), { method: 'push', destination: '/dashboard', locale: 'sw' });
    assert.equal(provider.props.verificationReturnPath, '/sw/verify-email?onboarding=sign-in');
  });

  test('password reset and authenticator replacement keep their independent children', () => {
    for (const pathname of ['/forgot-password', '/reset-password', '/replace-authenticator']) {
      const f = fixture({ pathname, search: 'next=/staff&token=reset-private' });
      assert.equal(f.provider(), 'route-child');
      assert.deepEqual(f.calls, []);
    }
  });

  test('embedded AuthenticationFlow keeps its host completion callback', () => {
    const f = fixture();
    const hostComplete = () => 'host-owned';
    const embedded = evaluate(experienceSource, {
      ...f.dependencies,
      '@/components/controls/button': { Button: () => null },
      './screens': { OnboardingScreenContent: () => null },
    });
    const element = embedded.AuthenticationFlow({ locale: 'en', origin: 'https://fixture.example.test',
      messages: f.messages, onComplete: hostComplete });
    assert.equal(element.props.onComplete, hostComplete);
    assert.equal(element.props.onComplete(), 'host-owned');
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.channels, []);
  });

  test('only routed completion conceals the retired summary; embedded hosts keep explicit confirmation', () => {
    const f = fixture();
    f.state.native = { ...f.state.native, screen: 'setup-complete', busy: false,
      status: { state: 'authenticated', account: { id: 'synthetic-account' }, session: { id: 'synthetic-session' } } };
    const Panel = () => null;
    const embedded = evaluate(experienceSource, {
      ...f.dependencies,
      react: { ...f.dependencies.react, useState: value => [value, () => {}], useRef: value => ({ current: value }) },
      '@/components/controls/button': { Button: () => null },
      './screens': { OnboardingScreenContent: Panel },
    });
    const automatic = embedded.AuthenticationContent({ locale: 'en', messages: f.messages, completeAutomatically: true });
    assert.equal(automatic.type, 'p');
    assert.equal(automatic.props.role, 'status');
    const confirmation = embedded.AuthenticationContent({ locale: 'en', messages: f.messages });
    assert.equal(confirmation.props.children.props.children[0].type, Panel,
      'An existing Staff invitation cannot be silently accepted or left without its explicit action.');
    assert.deepEqual(f.calls, []);
  });
});

describe('Page origin', async () => {
  const ts = typescript;
  const source = await readFile(path.join(app, 'src/features/authentication/page-origin.ts'), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;

  function fixture() {
    const state = { origin: undefined, reads: 0 };
    let release;
    const connection = new Promise(resolve => { release = resolve; });
    const dependencies = {
      'server-only': {},
      'next/server': { connection: () => connection },
      'next/navigation': { notFound() { throw new Error('NEXT_NOT_FOUND'); } },
      '@/configuration/authentication-access': {
        getAuthenticationOrigin() { state.reads++; return state.origin; },
      },
    };
    const loaded = { exports: {} };
    new Function('require', 'exports', 'module', compiled)(name => {
      assert(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
      return dependencies[name];
    }, loaded.exports, loaded);
    return { state, release, requireOrigin: loaded.exports.requireOnboardingOrigin };
  }

  test('onboarding waits for a request before reading the current runtime origin', async () => {
    const f = fixture();
    const pending = f.requireOrigin();
    assert.equal(f.state.reads, 0);
    f.state.origin = 'https://jambofinance.com';
    f.release();
    assert.equal(await pending, f.state.origin);
    assert.equal(f.state.reads, 1);
  });

  test('a missing runtime origin closes onboarding after request-time resolution', async () => {
    const f = fixture();
    const pending = f.requireOrigin();
    assert.equal(f.state.reads, 0);
    f.release();
    await assert.rejects(pending, { message: 'NEXT_NOT_FOUND' });
    assert.equal(f.state.reads, 1);
  });
});

describe('Sign-in completion', async () => {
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

  function fixture({ status = { state: 'signed-out' }, completeExistingSession = false, reauthenticationKey,
    refreshOncePerReturn = false, initiallyFocused = true, refreshOnForeground = true, reauthenticationBaseline } = {}) {
    const effects = [], cleanups = [], completed = [], published = [];
    let snapshot = { status, screen: 'sign-in', loading: false, unavailable: false, busy: false,
      logoutUnconfirmed: false, reauthenticating: false, emailVerification: 'not-requested',
      totpURI: '', batch: null, resendAvailableAt: 0 };
    let result = { ok: true }, after = status, pending;
    let refreshStatus, refreshPending, refreshResult = { ok: true }, statusReads = 0;
    const store = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      async refresh() {
        statusReads++;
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
        useState: value => [typeof value === 'function' ? value() : value, () => {}],
        useCallback: callback => callback,
        useSyncExternalStore: () => snapshot,
        useEffect: callback => { effects.push(callback); },
      },
      'qrcode.react': { QRCodeSVG: () => null },
      './flow-context': { AuthenticationFlowContext: () => null },
      './authentication-client': { createAuthenticationClient: () => ({}) },
      './authentication-response': { readAuthenticationResponse: response => response.json() },
      './flow-store': { createAuthenticationFlowStore: () => store, authenticationServerSnapshot: snapshot },
    };
    const loaded = { exports: {} };
    const window = Object.assign(new globalThis.EventTarget(), { location: { href: 'https://synthetic.example.invalid/en/sign-in' } });
    const document = Object.assign(new globalThis.EventTarget(), { visibilityState: 'visible', hasFocus: () => initiallyFocused });
    new Function('module', 'exports', 'require', 'window', 'document', source)(loaded, loaded.exports, name => {
      assert(Object.hasOwn(dependencies, name), `Unexpected provider dependency: ${name}`);
      return dependencies[name];
    }, window, document);
    const element = loaded.exports.AuthenticationFlowProvider({ origin: 'https://synthetic.example.invalid', locale: 'en',
      children: null, initialScreen: 'sign-in', completeExistingSession, reauthenticationKey, refreshOncePerReturn, refreshOnForeground,
      reauthenticationBaseline,
      onComplete: value => completed.push(value), onSessionChange: value => published.push(value) });
    const controller = element.props.value;
    function mountEffects() {
      for (const effect of effects) {
        const cleanup = effect();
        if (typeof cleanup === 'function') cleanups.push(cleanup);
      }
    }
    function unmountEffects() { for (const cleanup of cleanups.splice(0)) cleanup(); }
    mountEffects();
    return { controller, completed, published,
      statusReads: () => statusReads,
      windowEvent(name) { window.dispatchEvent(new globalThis.Event(name)); },
      visibility(state, notify = true) {
        document.visibilityState = state;
        if (notify) document.dispatchEvent(new globalThis.Event('visibilitychange'));
      },
      replayEffects() { unmountEffects(); mountEffects(); },
      operation(next, response = { ok: true }, patch = {}) { after = next; result = response; snapshot = { ...snapshot, ...patch }; },
      defer() { let release; pending = new Promise(resolve => { release = resolve; }); return release; },
      refreshTo(next, response = { ok: true }) { refreshStatus = next; refreshResult = response; },
      deferRefresh() { let release; refreshPending = new Promise(resolve => { release = resolve; }); return release; },
      unmount: unmountEffects,
    };
  }

  test('inline replacement sign-in does not refresh a pending challenge on foreground return', async () => {
    const f = fixture({ reauthenticationKey: 'replace-authenticator', refreshOnForeground: false, refreshOncePerReturn: true });
    await Promise.resolve();
    assert.equal(f.statusReads(), 1);
    f.visibility('hidden');
    f.visibility('visible');
    f.windowEvent('focus');
    assert.equal(f.statusReads(), 1);
    f.operation(authenticated('new-session'));
    await f.controller.native.verifyChallenge('123456', 'totp');
    assert.equal(f.completed[0].session.id, 'new-session');
  });

  test('inline reauthentication can reuse the host entry receipt without another status fetch', async () => {
    const f = fixture({ reauthenticationKey: 'replace-authenticator', reauthenticationBaseline: authenticated('old-session'),
      refreshOnForeground: false, refreshOncePerReturn: true });
    f.replayEffects();
    await Promise.resolve();
    f.windowEvent('focus');
    assert.equal(f.statusReads(), 0);
    assert.deepEqual(f.completed, []);
  });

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

  test('routed Auth reads once when focus and visibility report the same foreground return', async () => {
    for (const focusFirst of [true, false]) {
      const f = fixture({ refreshOncePerReturn: true });
      await Promise.resolve();
      const release = f.deferRefresh();
      assert.equal(f.statusReads(), 1, 'Entry status is a single read.');
      f.windowEvent('focus');
      assert.equal(f.statusReads(), 1, 'An entry focus event must not supersede the entry read.');
      f.windowEvent('blur');
      f.visibility('hidden');
      f.windowEvent('focus');
      assert.equal(f.statusReads(), 1, 'A focus event while hidden must wait for visibility.');
      if (focusFirst) {
        f.visibility('visible', false);
        f.windowEvent('focus');
      }
      f.visibility('visible');
      if (!focusFirst) f.windowEvent('focus');
      assert.equal(f.statusReads(), 2, 'The two return signals must produce one new read.');
      f.windowEvent('blur');
      f.windowEvent('focus');
      assert.equal(f.statusReads(), 3, 'A later window-only return must read even while the first is in flight.');
      release();
      await Promise.resolve();
      f.unmount();
      f.windowEvent('blur');
      f.windowEvent('focus');
      f.visibility('hidden');
      f.visibility('visible');
      assert.equal(f.statusReads(), 3, 'An unmounted Auth provider must not refresh.');
    }
  });

  test('routed Auth skips a replayed entry read and checks on first focus if mounted unfocused', async () => {
    const f = fixture({ refreshOncePerReturn: true, initiallyFocused: false });
    f.replayEffects();
    await Promise.resolve();
    assert.equal(f.statusReads(), 1, 'Only the active effect sends the entry request.');
    f.windowEvent('focus');
    assert.equal(f.statusReads(), 2, 'An initially unfocused page still checks on a genuine first focus.');
    f.windowEvent('focus');
    assert.equal(f.statusReads(), 2);
    f.unmount();
  });

  test('embedded Auth keeps its existing focus and visibility refresh behavior', () => {
    const f = fixture();
    f.visibility('hidden');
    f.visibility('visible');
    f.windowEvent('focus');
    assert.equal(f.statusReads(), 3);
    f.unmount();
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
});
