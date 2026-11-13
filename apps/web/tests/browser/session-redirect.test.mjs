import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL, URLSearchParams } from 'node:url';

const ts = createRequire(new URL('../../package.json', import.meta.url))('typescript');
async function compile(relative) {
  return ts.transpileModule(await readFile(new URL('../../src/features/' + relative, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}
function load(source, dependencies = {}) {
  const entry = { exports: {} };
  new Function('module', 'exports', 'require', source)(entry, entry.exports, name => {
    assert(Object.hasOwn(dependencies, name), 'Unexpected dependency: ' + name); return dependencies[name];
  });
  return entry.exports;
}
const policy = load(await compile('authentication/session-redirect.ts'));
const identifiers = load(await compile('../lib/route-identifiers.ts'));
const clientRoutes = load(await compile('tax-filing-cases/client-routes.ts'), { '../../lib/route-identifiers': identifiers });
const continuation = load(await compile('authentication/continuation.ts'), { '../tax-filing-cases/client-routes': clientRoutes });
const controllers = load(await compile('staff-session/controller.ts'));
const hook = await compile('authentication/use-session-redirect.ts');
const base = Date.parse('2026-11-09T12:00:00.000Z');
const iso = elapsed => new Date(base + elapsed).toISOString();
function status(patch = {}) {
  return { state: 'active', policy: 'staff', reason: null,
    signInId: '11111111-1111-4111-8111-111111111111', revision: '22222222-2222-4222-8222-222222222222',
    serverNow: iso(0), warningAt: iso(240_000), idleExpiresAt: iso(300_000), absoluteExpiresAt: iso(28_800_000), ...patch };
}
const signedOut = () => status({ state: 'signed-out', reason: 'SESSION_REQUIRED', signInId: null, revision: null,
  serverNow: null, warningAt: null, idleExpiresAt: null, absoluteExpiresAt: null });
const absolute = () => status({ state: 'reauthentication-required', reason: 'SESSION_ABSOLUTE_EXPIRED', serverNow: iso(28_800_000) });
const failure = statusCode => Object.assign(new Error('Private transport detail'), { statusCode });
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }

function fixture({ client = false, locale = 'en', pathname = '/staff/account', modal = false, sessionEndedHref } = {}) {
  let read = async () => status({ policy: client ? 'client' : 'staff' });
  const events = [], refs = [], effects = [], checkedPaths = [];
  const port = { status: () => read(), activity: () => read(), lock: () => read() };
  const controller = (client ? controllers.createAccountSessionController : controllers.createStaffSessionController)(port,
    { now: () => 0, onConceal: () => events.push({ type: 'conceal' }) });
  let cursor = 0;
  const router = { replace(destination) { events.push({ type: 'navigate', destination, locale }); } };
  const { useSessionRedirect } = load(hook, {
    react: {
      useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
      useRef(value) { const position = cursor++; return refs[position] ??= { current: value }; },
      useEffect(effect) { effects.push(effect); },
    },
    '@/localization/navigation': { usePathname: () => pathname, useRouter: () => router },
    './session-redirect': policy,
    './continuation': {
      ...continuation,
      authenticationContinuationForPathname(value) {
        checkedPaths.push(value); return continuation.authenticationContinuationForPathname(value);
      },
    },
  });
  function SessionRedirectFixture({ disabled }) {
    useSessionRedirect({ controller, disabled, sessionEndedHref, onReauthenticate: modal ? () => events.push({ type: 'reauthenticate' }) : undefined });
    return null;
  }
  return { controller, port, events, checkedPaths,
    setRead(value) { read = value; },
    render(disabled = false) { cursor = 0; SessionRedirectFixture({ disabled }); for (const effect of effects.splice(0)) effect(); },
    navigations: () => events.filter(event => event.type === 'navigate'),
  };
}

test('redirect classification requires confirmed absolute/idle expiry or session absence, never manual lock/setup/recovery or unavailable phases', () => {
  const snapshot = { phase: 'reauthenticate', status: absolute(), busy: false, changeSequence: 0, sessionRequired: false };
  assert.equal(policy.sessionRedirectReason(snapshot, false), 'session-ended');
  assert.equal(policy.sessionRedirectReason({ ...snapshot, phase: 'locked',
    status: status({ state: 'locked', reason: 'SESSION_IDLE_EXPIRED' }) }, false), 'session-ended');
  assert.equal(policy.sessionRedirectReason({ ...snapshot, status: signedOut(), sessionRequired: true }, false), 'sign-in-required');
  assert.equal(policy.sessionRedirectReason({ ...snapshot, status: signedOut(), sessionRequired: true }, true), 'session-ended');
  for (const phase of ['checking', 'concealed', 'denied', 'unavailable', 'locking', 'lock-unconfirmed', 'locked', 'ready', 'warning']) {
    assert.equal(policy.sessionRedirectReason({ ...snapshot, phase, sessionRequired: true }, true), null);
  }
  for (const reason of ['SESSION_IDLE_EXPIRED', 'SESSION_LOCKED', 'ACCOUNT_SETUP_REQUIRED', 'SESSION_FACTOR_REQUIRED',
    'SESSION_FACTOR_CHANGED', 'RECOVERY_SESSION_RESTRICTED', 'STEP_UP_REQUIRED', 'SESSION_POLICY_REQUIRED']) {
    assert.equal(policy.sessionRedirectReason({ ...snapshot, status: status({ state: 'reauthentication-required', reason }) }, true), null);
  }
});

test('Admin idle/absolute expiry selects one concealed modal intent while ordinary sessions still redirect', async () => {
  for (const outcome of ['idle', 'absolute', 'missing']) {
    const f = fixture({ modal: true });
    f.setRead(async () => status({ policy: 'admin' })); await f.controller.resume(); f.render();
    f.setRead(async () => outcome === 'idle' ? status({ policy: 'admin', state: 'locked', reason: 'SESSION_IDLE_EXPIRED' })
      : outcome === 'absolute' ? { ...absolute(), policy: 'admin' } : signedOut());
    await f.controller.refresh(); f.render(); f.render();
    assert.deepEqual(f.navigations(), []);
    assert.equal(f.events.filter(event => event.type === 'reauthenticate').length, 1);
    // Close keeps its host intent disabled. Even a focus/read of the same ended
    // group cannot automatically reopen it; Reopen is an explicit host action.
    await f.controller.refresh(); f.render(true);
    assert.equal(f.events.filter(event => event.type === 'reauthenticate').length, 1);
    f.setRead(async () => status({ policy: 'admin', signInId: '33333333-3333-4333-8333-333333333333' }));
    await f.controller.refresh(); f.render();
    f.setRead(async () => ({ ...absolute(), policy: 'admin' })); await f.controller.refresh(); f.render();
    assert.equal(f.events.filter(event => event.type === 'reauthenticate').length, 2);
  }
});

test('Admin presentation hint cannot infer expiry from permission/network failure or an initial missing cookie', async () => {
  const initial = fixture({ modal: true }); initial.setRead(async () => signedOut()); await initial.controller.resume(); initial.render();
  assert.equal(initial.navigations()[0].destination, '/sign-in?next=%2Fstaff%2Faccount');
  for (const outcome of ['manual', '403', '503', 'setup', 'recovery']) {
    const f = fixture({ modal: true }); f.setRead(async () => status({ policy: 'admin' })); await f.controller.resume(); f.render();
    f.setRead(async () => {
      if (outcome === '403' || outcome === '503') throw failure(Number(outcome));
      return status({ policy: 'admin', state: outcome === 'manual' ? 'locked' : outcome === 'setup' ? 'setup-required' : 'recovery-restricted',
        reason: outcome === 'manual' ? 'SESSION_LOCKED' : outcome === 'setup' ? 'ACCOUNT_SETUP_REQUIRED' : 'RECOVERY_SESSION_RESTRICTED' });
    });
    await f.controller.refresh(); f.render(); assert.deepEqual(f.navigations(), []);
    assert.equal(f.events.filter(event => event.type === 'reauthenticate').length, 0);
  }
});

test('client/staff absolute expiry redirects through locale navigation and preserves only the known pathname continuation', async () => {
  for (const locale of ['en', 'sw']) for (const pathname of ['/dashboard/intake',
    '/dashboard/tax-filing-cases/11111111-1111-4111-8111-111111111111/intake', '/staff/account',
    '/staff/work/conversations/33333333-3333-4333-8333-333333333333']) {
    const f = fixture({ locale, pathname, client: pathname.startsWith('/dashboard') });
    f.setRead(async () => absolute()); await f.controller.resume(); f.render();
    const [navigation] = f.navigations();
    assert.equal(navigation.locale, locale);
    const parameters = new URLSearchParams(new URL(navigation.destination, 'https://fixture.invalid').search);
    assert.equal(parameters.get('notice'), 'session-ended'); assert.equal(parameters.get('next'), pathname);
    assert.deepEqual(f.checkedPaths, [pathname]);
    assert.equal(f.events[0].type, 'conceal');
    f.render(); assert.equal(f.navigations().length, 1, 'Repeated renders cannot navigate or announce twice.');
  }
});

test('initial signed-out visits request sign-in without falsely claiming expiry', async () => {
  for (const transport of ['status', '401']) {
    const f = fixture();
    f.setRead(async () => { if (transport === '401') throw failure(401); return signedOut(); });
    await f.controller.resume(); f.render();
    assert.equal(f.navigations().length, 1);
    assert.equal(f.navigations()[0].destination, '/sign-in?next=%2Fstaff%2Faccount');
  }
});

test('session recovery from My Account defaults to Dashboard, while direct sign-in can still return to Settings', async () => {
  for (const locale of ['en', 'sw']) {
    const ended = fixture({ client: true, pathname: '/account', locale });
    await ended.controller.resume(); ended.render();
    ended.setRead(async () => signedOut());
    await ended.controller.refresh(); ended.render();
    assert.deepEqual(ended.navigations(), [{ type: 'navigate', destination: '/sign-in?notice=session-ended&next=%2Fdashboard', locale }]);

    const direct = fixture({ client: true, pathname: '/account', locale });
    direct.setRead(async () => signedOut());
    await direct.controller.resume(); direct.render();
    assert.deepEqual(direct.navigations(), [{ type: 'navigate', destination: '/sign-in?next=%2Faccount', locale }]);
  }
});

test('confirmed client expiry prepares one same-tab recovery handoff before navigation', async () => {
  let preparations = 0;
  const f = fixture({ client: true, pathname: '/account/intake', locale: 'sw', sessionEndedHref() {
    preparations++;
    return '/sign-in?notice=session-ended&resume=1';
  } });
  await f.controller.resume(); f.render();
  f.setRead(async () => absolute());
  await f.controller.refresh(); f.render(); f.render();
  assert.equal(preparations, 1);
  assert.deepEqual(f.navigations(), [{ type: 'navigate', destination: '/sign-in?notice=session-ended&resume=1', locale: 'sw' }]);
  assert.equal(f.events[0].type, 'conceal');
});

test('server-confirmed session loss after admission redirects once despite a retained earlier active DTO', async () => {
  for (const transport of ['status', '401']) {
    const f = fixture(); await f.controller.resume(); f.render();
    f.setRead(async () => { if (transport === '401') throw failure(401); return signedOut(); });
    await f.controller.refresh(); f.render();
    assert.equal(f.controller.getSnapshot().sessionRequired, true);
    assert.equal(f.navigations()[0].destination, '/sign-in?notice=session-ended&next=%2Fstaff%2Faccount');
    f.render(); assert.equal(f.navigations().length, 1);
  }
});

test('server-confirmed inactivity expiry redirects while a local deadline still requires its authoritative recheck', async () => {
  const f = fixture({ client: true, pathname: '/account/intake' }); await f.controller.resume(); f.render();
  f.setRead(async () => status({ policy: 'client', state: 'locked', reason: 'SESSION_IDLE_EXPIRED' }));
  await f.controller.refresh(); f.render();
  assert.equal(f.controller.getSnapshot().phase, 'locked');
  assert.equal(f.navigations()[0].destination, '/sign-in?notice=session-ended&next=%2Fdashboard%2Fintake');
});

test('manual lock, incomplete setup, recovery and factor changes preserve their existing local flows', async () => {
  for (const [state, reason] of [['locked', 'SESSION_LOCKED'],
    ['setup-required', 'ACCOUNT_SETUP_REQUIRED'], ['recovery-restricted', 'RECOVERY_SESSION_RESTRICTED'],
    ['reauthentication-required', 'SESSION_FACTOR_CHANGED'], ['reauthentication-required', 'SESSION_FACTOR_REQUIRED']]) {
    const f = fixture(); await f.controller.resume(); f.render();
    f.setRead(async () => status({ state, reason })); await f.controller.refresh(); f.render();
    assert.deepEqual(f.navigations(), []);
  }
});

test('permission denial, network/malformed responses and an uncertain lock never become expiry navigation', async () => {
  for (const code of [403, 409, 429, 500, 502, 503]) {
    const f = fixture(); await f.controller.resume(); f.render();
    f.setRead(async () => { throw failure(code); }); await f.controller.refresh(); f.render();
    assert.equal(f.controller.getSnapshot().sessionRequired, false); assert.deepEqual(f.navigations(), []);
  }
  const f = fixture(); await f.controller.resume(); f.render();
  f.port.lock = async () => { throw failure(401); };
  await f.controller.lockNow(); f.render();
  assert.equal(f.controller.getSnapshot().phase, 'lock-unconfirmed'); assert.deepEqual(f.navigations(), []);
});

test('concealed stale expiry/401 responses cannot publish a redirect or authenticated-session loss', async () => {
  for (const outcome of ['expired', '401']) {
    const f = fixture(), gate = deferred(); await f.controller.resume(); f.render();
    f.setRead(() => gate.promise); const pending = f.controller.refresh();
    f.controller.conceal();
    if (outcome === 'expired') gate.resolve(absolute()); else gate.reject(failure(401));
    await pending; f.render();
    assert.equal(f.controller.getSnapshot().phase, 'concealed');
    assert.equal(f.controller.getSnapshot().sessionRequired, false); assert.deepEqual(f.navigations(), []);
  }
});

test('logout uncertainty and explicit embedded reauthentication suppress automatic navigation', async () => {
  const f = fixture(); await f.controller.resume(); f.render();
  f.setRead(async () => absolute()); await f.controller.refresh(); f.render(true);
  assert.deepEqual(f.navigations(), []);
  f.controller.invalidate(); f.setRead(async () => status()); await f.controller.resume(); f.render();
  assert.deepEqual(f.navigations(), []);
});

test('a fresh successful server check clears a prior session-required result and unrecognized routes are ignored', async () => {
  const f = fixture({ pathname: '/unrelated-public-page' });
  f.setRead(async () => { throw failure(401); }); await f.controller.resume(); f.render();
  assert.deepEqual(f.navigations(), []);
  f.setRead(async () => status()); await f.controller.refresh(); f.render();
  assert.equal(f.controller.getSnapshot().sessionRequired, false); assert.deepEqual(f.navigations(), []);
});

test('shared continuation validation prevents unexpected routes, queries or token-bearing paths from becoming return URLs', async () => {
  for (const pathname of ['/staff/unimplemented', '/account?token=private', '/staff-invitation', '/reset-password',
    '/staff/work/conversations/not-a-case-id', 'https://foreign.invalid/account', '//foreign.invalid/account']) {
    const f = fixture({ pathname }); f.setRead(async () => absolute()); await f.controller.resume(); f.render();
    assert.deepEqual(f.navigations(), []); assert.deepEqual(f.checkedPaths, [pathname]);
  }
});
