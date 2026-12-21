import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { URL, URLSearchParams } from 'node:url';

async function compileEvaluator(file) {
  const ts = createRequire(import.meta.url)('typescript');
  const source = await readFile(new URL(`../../src/${file}`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    },
  });
  return new Function('module', 'exports', 'require', 'fetch', 'process', outputText);
}

async function compileSource(file) {
  const evaluate = await compileEvaluator(file);
  return (imports, runtimeProcess = process) => {
    const entry = { exports: {} };
    evaluate(entry, entry.exports, name => {
      assert.ok(Object.hasOwn(imports, name), `Unexpected import: ${name}`);
      return imports[name];
    }, globalThis.fetch, runtimeProcess);
    return entry.exports;
  };
}

const [loadSessionLock, loadDashboardService, loadAccountService, loadDashboardHandler, loadSessionHandler, fixtures] = await Promise.all([
  compileSource('features/client-dashboard/session-lock.tsx'),
  compileSource('server/authentication/own-dashboard.ts'),
  compileSource('server/authentication/own-account.ts'),
  compileSource('server/authentication/dashboard-handler.ts'),
  compileSource('server/authentication/session-policy-handler.ts'),
  dashboardFixtures(),
]);

describe('Dashboard session recovery', () => {
  const { dashboardSessionRecovery } = loadSessionLock({
    react: {}, 'react/jsx-runtime': {}, '@/components/controls/button': {}, '@/localization/navigation': {},
    './lock-slideshow': {},
  });

  test('confirmed locks and absolute expiry keep recovery visible during a recheck', () => {
    for (const phase of ['reauthenticate', 'checking', 'concealed', 'unavailable']) {
      assert.equal(dashboardSessionRecovery({ phase, status: { state: 'locked', reason: 'SESSION_IDLE_EXPIRED' } }), true);
      assert.equal(dashboardSessionRecovery({ phase, status: { state: 'signed-out', reason: 'SESSION_ABSOLUTE_EXPIRED' } }), true);
    }
  });

  test('a manual lock has a recovery surface while an initial access check has its own state', () => {
    for (const phase of ['locking', 'lock-unconfirmed', 'locked']) {
      assert.equal(dashboardSessionRecovery({ phase, status: null }), true);
    }
    for (const phase of ['active', 'checking', 'reauthenticate']) {
      assert.equal(dashboardSessionRecovery({ phase, status: null }), false);
    }
  });

  const { loadClient, fixture, ready, confirmed, draft, caseA, caseB, sessionPolicy } = fixtures;

  test('the Dashboard server returns no private fields on an initial or late lock', async () => {
    const admitted = confirmed([draft(caseA, 2)]);
    const locked = { ...sessionPolicy, state: 'locked', reason: 'SESSION_IDLE_EXPIRED' };
    const expected = { session: locked, profile: null, drafts: null, staffAccess: false };
    const initial = dashboardServerFixture(admitted, { initialLock: locked });
    assert.deepEqual(await initial.read(), expected);
    assert.deepEqual(initial.projections, []);
    assert.deepEqual(initial.proofChecks, []);
    assert.deepEqual(initial.finalChecks, []);

    for (const draftFailure of [false, true]) {
      const late = dashboardServerFixture(admitted, { finalLock: locked, draftFailure });
      assert.deepEqual(await late.read(), expected);
      assert.deepEqual(late.projections, ['drafts', 'profile']);
      assert.deepEqual(late.proofChecks, [1]);
      assert.deepEqual(late.finalChecks, [draftFailure ? 2 : 1]);
    }
  });

  test('the Dashboard publishes the fresh status from its bound check after reading the profile', async () => {
    const admitted = confirmed([draft(caseA, 2)]);
    const finalStatus = { ...admitted.session, serverNow: new Date(Date.parse(admitted.session.serverNow) + 100).toISOString() };
    const server = dashboardServerFixture(admitted, { finalStatus });
    assert.deepEqual(await server.read(), { ...admitted, session: finalStatus, profile: { ...admitted.profile, session: finalStatus } });
    assert.deepEqual(server.proofChecks, [1]);
    assert.deepEqual(server.finalChecks, [1]);
  });

  test('the Dashboard checks active Workspace membership separately from admin session timing', async () => {
    const base = confirmed([draft(caseA, 2)]);
    const session = { ...base.session, policy: 'admin' };
    const admitted = { ...base, session, profile: { ...base.profile, session } };
    for (const workspaceAllowed of [true, false]) {
      const server = dashboardServerFixture(admitted, { workspaceAllowed });
      assert.deepEqual(await server.read(), { ...admitted, staffAccess: workspaceAllowed });
      assert.deepEqual(server.projections, ['workspace', 'drafts', 'profile']);
      assert.deepEqual(server.proofChecks, [1]);
      assert.deepEqual(server.finalChecks, [1]);
      assert.equal(server.attempts, 1);
    }
    const finalLock = { ...session, state: 'locked', reason: 'SESSION_IDLE_EXPIRED' };
    const late = dashboardServerFixture(admitted, { workspaceAllowed: true, finalLock });
    assert.deepEqual(await late.read(), { session: finalLock, profile: null, drafts: null, staffAccess: false });
  });

  test('a failed Workspace query rolls back before the other Dashboard reads', async () => {
    const base = confirmed([draft(caseA, 2)]);
    const session = { ...base.session, policy: 'admin' };
    const admitted = { ...base, session, profile: { ...base.profile, session } };
    const server = dashboardServerFixture(admitted, { workspaceFailure: true });
    assert.deepEqual(await server.read(), { ...admitted, staffAccess: false });
    assert.deepEqual(server.projections, ['workspace', 'drafts', 'profile']);
    assert.deepEqual(server.rollbacks, [1]);
    assert.deepEqual(server.proofChecks, [2]);
    assert.deepEqual(server.finalChecks, [2]);
  });

  test('the Dashboard server keeps the profile on a failed draft read after confirming access again', async () => {
    const admitted = confirmed([draft(caseA, 2)]);
    const server = dashboardServerFixture(admitted, { draftFailure: true });
    assert.deepEqual(await server.read(), { ...admitted, drafts: null });
    assert.equal(server.attempts, 2);
    assert.deepEqual(server.rollbacks, [1]);
    assert.deepEqual(server.finalChecks, [2]);
  });

  test('a draft lock timeout retries once in a fresh Dashboard transaction', async () => {
    const admitted = confirmed([draft(caseA, 2)]);
    const transient = dashboardServerFixture(admitted, { draftLockTimeouts: 1 });
    assert.deepEqual(await transient.read(), admitted);
    assert.equal(transient.attempts, 2);
    assert.deepEqual(transient.proofChecks, [1, 2]);
    assert.deepEqual(transient.finalChecks, [2]);

    const persistent = dashboardServerFixture(admitted, { draftLockTimeouts: 2 });
    assert.deepEqual(await persistent.read(), { ...admitted, drafts: null });
    assert.equal(persistent.attempts, 3);
    assert.deepEqual(persistent.proofChecks, [1, 2]);
    assert.deepEqual(persistent.rollbacks, [1, 2]);
    assert.deepEqual(persistent.finalChecks, [3]);
  });

  test('a lock confirmed before the retry keeps drafts concealed', async () => {
    const admitted = confirmed([draft(caseA, 2)]);
    const locked = { ...sessionPolicy, state: 'locked', reason: 'SESSION_LOCKED' };
    for (const failure of [{ draftLockTimeouts: 1 }, { draftAccessLock: locked }]) {
      const server = dashboardServerFixture(admitted, { ...failure, retryLock: locked });
      assert.deepEqual(await server.read(), { session: locked, profile: null, drafts: null, staffAccess: false });
      assert.equal(server.attempts, 2);
      assert.deepEqual(server.projections, ['drafts']);
      assert.deepEqual(server.proofChecks, [1]);
      assert.deepEqual(server.finalChecks, []);
    }
  });

  test('an abandoned Dashboard request does not start a new transaction', async () => {
    const admitted = confirmed([draft(caseA, 2)]);
    const locked = { ...sessionPolicy, state: 'locked', reason: 'SESSION_IDLE_EXPIRED' };
    for (const failure of [{ draftFailure: true }, { finalLock: locked }]) {
      const request = new globalThis.AbortController();
      const server = dashboardServerFixture(admitted, { ...failure, onRollback: () => request.abort() });
      assert.deepEqual(await server.read({ signal: request.signal, status: 503 }), { code: 'ACCOUNT_UNAVAILABLE' });
      assert.deepEqual(server.rollbacks, [1]);
      assert.equal(server.attempts, 1);
      assert.equal(server.statusRechecks.length, 0);
    }
  });

  test('entry and visible return each confirm access and drafts with one Dashboard read', async t => {
    const foreground = Promise.withResolvers();
    const { controller, calls, requests, server } = fixture(t, {
      drafts: [draft(caseA, 0)],
      dashboard({ requestNumber, confirmed }) {
        return requestNumber === 2 ? foreground.promise : confirmed();
      },
    });
    assertDashboardHidden(controller);
    await ready(controller);
    assert.equal(requests.dashboard.length, 1);
    assert.equal(controller.intake.getSnapshot().drafts[0].taxFilingCaseId, caseA);

    controller.session.conceal();
    assertDashboardHidden(controller);
    assert.equal(controller.getSnapshot().staffAccess, null);
    const restoring = controller.session.resume();
    await setImmediate();
    assert.equal(requests.dashboard.length, 2);
    assertDashboardHidden(controller);
    server.drafts = [draft(caseB, 3)];
    foreground.resolve(server.confirmed());
    await restoring;
    assert.equal(controller.getSnapshot().phase, 'active');
    assert.deepEqual(controller.intake.getSnapshot().drafts, server.drafts);
    assert.equal(controller.intake.getSnapshot().answers, null);
    assert.deepEqual(calls, { list: [], read: [], create: [], save: [] });
    assert.deepEqual([requests.status, requests.profile, requests.lock], [[], [], []]);
  });

  test('concealing a pending Dashboard check prevents an ignored abort from restoring private content', async t => {
    const gate = Promise.withResolvers();
    const { controller, requests, server } = fixture(t, { dashboard: () => gate.promise });
    const refreshing = controller.refresh();
    await setImmediate();
    assert.equal(requests.dashboard.length, 1);
    assertDashboardHidden(controller);
    controller.session.conceal();
    assert.equal(requests.dashboard[0].aborted, true);
    gate.resolve(server.confirmed());
    await refreshing;
    assertDashboardHidden(controller);
    assert.equal(controller.session.getSnapshot().phase, 'concealed');
  });

  test('a lock overtakes a delayed Dashboard response and never restores the draft list', async t => {
    const foreground = Promise.withResolvers(), locking = Promise.withResolvers();
    const { controller, requests, server } = fixture(t, {
      dashboard({ requestNumber, confirmed }) { return requestNumber === 2 ? foreground.promise : confirmed(); },
      lock: () => locking.promise,
    });
    await ready(controller);
    controller.session.conceal();
    const restoring = controller.session.resume();
    await setImmediate();
    const lock = controller.session.lockNow();
    await setImmediate();
    assert.equal(requests.dashboard[1].aborted, true);
    assert.deepEqual(requests.lock.map(call => call.input), [{ signInId: sessionPolicy.signInId }]);
    assert.equal(controller.session.getSnapshot().phase, 'locking');
    assertDashboardHidden(controller);
    foreground.resolve(server.confirmed());
    await restoring;
    assertDashboardHidden(controller);
    locking.resolve({ ...sessionPolicy, state: 'locked', reason: 'SESSION_LOCKED' });
    await lock;
    assert.equal(controller.session.getSnapshot().phase, 'locked');
    assert.equal(dashboardSessionRecovery(controller.session.getSnapshot()), true);
    assertDashboardHidden(controller);
  });

  test('server-confirmed lock is shown directly from a Dashboard response', async t => {
    const { controller, requests, calls } = fixture(t, { dashboard: () => ({
      session: { ...sessionPolicy, state: 'locked', reason: 'SESSION_IDLE_EXPIRED' }, profile: null, drafts: null,
      staffAccess: false,
    }) });
    await controller.refresh();
    assert.equal(requests.dashboard.length, 1);
    assert.deepEqual([requests.status, requests.profile, calls.list], [[], [], []]);
    assert.equal(controller.session.getSnapshot().phase, 'locked');
    assert.equal(dashboardSessionRecovery(controller.session.getSnapshot()), true);
    assertDashboardHidden(controller);
  });

  test('a foreground read confirms current Staff access again for the admitted viewer', async t => {
    const { controller, requests, calls } = fixture(t, { dashboard({ requestNumber, confirmed }) {
      const response = confirmed();
      const session = { ...response.session, policy: 'admin' };
      return { ...response, session, profile: { ...response.profile, session }, staffAccess: requestNumber === 1 };
    } });
    await ready(controller);
    assert.equal(controller.getSnapshot().staffAccess, true);
    controller.session.conceal();
    assertDashboardHidden(controller);
    await controller.session.resume();
    assert.equal(controller.getSnapshot().staffAccess, false);
    assert.equal(requests.dashboard.length, 2);
    assert.deepEqual([requests.status, requests.profile, calls.list], [[], [], []]);
  });

  async function dashboardFrameFixture() {
    const require = createRequire(import.meta.url);
    const react = require('react');
    const { renderToStaticMarkup } = require('react-dom/server');
    const shared = { react, 'react/jsx-runtime': require('react/jsx-runtime') };
    const [loadFrame, loadNavigation, loadButton, loadPrimitive, loadClientRoutes, loadRouteIdentifiers] = await Promise.all([
      compileSource('features/client-account/frame.tsx'),
      compileSource('features/client-dashboard/navigation.tsx'),
      compileSource('components/controls/button.tsx'),
      compileSource('components/ui/button.tsx'),
      compileSource('features/tax-filing-cases/client-routes.ts'),
      compileSource('lib/route-identifiers.ts'),
    ]);
    const cva = require('class-variance-authority');
    const cn = require('cn');
    const button = loadButton({ ...shared, 'class-variance-authority': cva,
      '@/components/ui/button': loadPrimitive({ ...shared, 'class-variance-authority': cva, cn, 'radix-ui': require('radix-ui') }),
      '@/lib/tailwind-class-names': { mergeTailwindClassNames: cn.cn },
    });
    const dashboardLabels = Object.fromEntries(['en', 'sw'].map(locale => [locale,
      require(`../../message-catalogs/dashboard/${locale}.json`)]));
    const intakeLabels = Object.fromEntries(['en', 'sw'].map(locale => [locale,
      require(`../../message-catalogs/account/intake/${locale}.json`)]));
    let locale = 'en';
    let context, navigationProps;
    let pathname = '/dashboard';
    let parameters = new URLSearchParams();
    const navigation = { useRouter: () => ({}), usePathname: () => pathname,
      Link({ href, onNavigate, prefetch, ...props }) {
        if (href === '/staff') {
          assert.equal(prefetch, false);
          assert.equal(typeof onNavigate, 'function');
        }
        return react.createElement('a', { ...props, href: `/${locale}${href}` });
      },
    };
    const clientRoutes = loadClientRoutes({ '../../lib/route-identifiers': loadRouteIdentifiers({}) });
    const workspace = loadNavigation({ ...shared, '@/components/controls/button': button,
      '@/localization/navigation': navigation, '@/components/branding/logo': {},
      '@/components/navigation/language-selector': {}, '@/components/theme/theme-switch': {},
      '../staff-workspace/http-client': {}, '../tax-filing-cases/client-routes': clientRoutes, './navigation.css': {},
    });
    const { ClientAccountFrame } = loadFrame({ ...shared, 'next-intl': {}, 'next/navigation': { useSearchParams: () => parameters },
      'lucide-react': { LockKeyhole: () => null },
      '@/components/controls/button': button,
      '@/localization/navigation': navigation, '../authentication/flow-provider': {}, '../authentication/authentication-flow': {},
      '../authentication/use-session-redirect': { useSessionRedirect() {} }, '../authentication/reauthentication-dialog': {},
      '../authentication/continuation': fixtures.load()('authentication/continuation'),
      '../authentication/client-session-recovery': {},
      '../client-dashboard/dashboard': { ClientDashboardSkeleton: () => null }, '../client-dashboard/labels': { dashboardLabels },
      '../client-dashboard/navigation': { ...workspace, ClientAccountNavigation(props) { navigationProps = props; return null; } },
      '../client-dashboard/session-lock': { dashboardSessionRecovery, ClientDashboardSessionLock: () => null },
      '../general-support/customer-support-skeleton': { CustomerSupportSkeleton: () => null },
      '../tax-filing-cases/client-conversation-skeleton': { ClientConversationSkeleton: () => null },
      '../tax-filing-cases/client-routes': clientRoutes,
      './page-skeletons': { AccountOverviewSkeleton: () => null, IntakePageLoading: () => null },
      '../staff-session/session-panel': { ClientSessionLockButton: () => null, StaffSessionPanel: () => null },
      './context': { useClientAccount: () => context },
      './account.css': {}, '../client-dashboard/shell.css': {}, '../authentication/screens.css': {},
    });
    const store = snapshot => ({ subscribe: () => () => {}, getServerSnapshot: () => snapshot, getSnapshot: () => snapshot });
    function render(policy, staffAccess, sessionPhase = 'ready', intakePhase = 'summary', hasUnsavedWork = false) {
      const profile = confirmed().profile;
      context = { locale, labels: { session: {}, access: {} }, intakeLabels: intakeLabels[locale],
        controller: { intake: store({ phase: intakePhase, drafts: [], hasUnsavedWork }), session: store({ phase: sessionPhase }) },
        state: { phase: 'active', profile: { ...profile, session: { ...profile.session, policy } },
          reauthenticationKey: null, staffAccess },
      };
      return renderToStaticMarkup(react.createElement(ClientAccountFrame, null, react.createElement('section', { id: 'draft-content' })));
    }
    return { dashboardLabels, intakeLabels, render, get navigationProps() { return navigationProps; },
      setLocation(path, search, language) { pathname = path; parameters = new URLSearchParams(search); locale = language; } };
  }

  test('the Staff Workspace link appears above Dashboard content only with current admission', async () => {
    const frame = await dashboardFrameFixture();
    const { dashboardLabels, intakeLabels, render } = frame;
    for (const locale of ['en', 'sw']) {
      frame.setLocation('/dashboard', '', locale);
      const staffHref = `href="/${locale}/staff"`;
      const loading = render('client', false, 'ready', 'checking');
      assert.ok(loading.includes(`role="status" class="sr-only">${intakeLabels[locale].loading}</p>`));
      assert.equal(loading.includes('id="draft-content"'), false);
      for (const policy of ['staff', 'admin']) {
        const html = render(policy, true);
        assert.equal(html.split(staffHref).length - 1, 1);
        assert.ok(html.indexOf(staffHref) < html.indexOf('id="draft-content"'));
        assert.match(html, /<a [^>]*data-jambo-finance-button-appearance="secondary"[^>]*>/);
        assert.ok(html.includes(`>${dashboardLabels[locale].navigation.staff}</a>`));
        assert.ok(html.indexOf(`href="/${locale}/home"`) > html.indexOf('id="draft-content"'));
        assert.ok(html.includes('role="status" class="sr-only"></p>'));
      }
      for (const [policy, staffAccess, phase] of [['client', false], ['staff', false], ['admin', false],
        ['admin', true, 'checking'], ['staff', true, 'locked']]) {
        assert.equal(render(policy, staffAccess, phase).includes(staffHref), false);
      }
    }
  });

  test('Dashboard language switching preserves only the exact practice signing invitation', async t => {
    const frame = await dashboardFrameFixture();
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { confirm: () => false } });
    t.after(() => originalWindow ? Object.defineProperty(globalThis, 'window', originalWindow) : Reflect.deleteProperty(globalThis, 'window'));

    const changes = [];
    let pathname = '/dashboard';
    const loadSelector = await compileSource('components/navigation/language-selector.tsx');
    const { useLocaleChange: createLocaleChange } = loadSelector({
      'react/jsx-runtime': createRequire(import.meta.url)('react/jsx-runtime'),
      'next-intl': { hasLocale: (locales, locale) => locales.includes(locale) },
      '@/components/controls/native-select': {},
      '@/localization/navigation': { usePathname: () => pathname, useRouter: () => ({ replace: (...args) => changes.push(args) }) },
      '@/localization/routing': { routing: { locales: ['en', 'sw'] } },
    });
    const version = '22222222-2222-4222-8222-222222222222';
    const receipt = '33333333-3333-4333-8333-333333333333';
    const search = `?practiceReturn=${caseA}&returnVersionId=${version}&reviewRevision=3`;
    const invitation = `/dashboard${search}`;
    const switchLanguage = (path, query, currentLocale, nextLocale, hasUnsavedWork = false) => {
      pathname = path;
      frame.setLocation(path, query, currentLocale);
      frame.render('client', false, 'ready', 'summary', hasUnsavedWork);
      const { localeDestination: destination, beforeNavigate: beforeChange } = frame.navigationProps;
      createLocaleChange({ currentLocale, destination, beforeChange })(nextLocale);
      return changes.pop();
    };
    const navigation = (destination, locale) => [destination, { locale, scroll: false }];

    assert.deepEqual(switchLanguage('/dashboard', search, 'en', 'sw'), navigation(invitation, 'sw'));
    assert.deepEqual(switchLanguage('/dashboard', search, 'sw', 'en'), navigation(invitation, 'en'));
    assert.equal(switchLanguage('/dashboard', search, 'en', 'sw', true), undefined);

    for (const invalid of [`${search}&practiceReturn=${caseB}`, `${search}&receiptId=${receipt}`,
      search.replace(version, 'invalid'), search.replace('&reviewRevision=3', ''), '?notice=example', '']) {
      assert.deepEqual(switchLanguage('/dashboard', invalid, 'en', 'sw'), navigation('/dashboard', 'sw'));
    }
    assert.deepEqual(switchLanguage('/account', search, 'sw', 'en'), navigation('/account', 'en'));
    const intakePath = `/dashboard/tax-filing-cases/${caseA}/intake`;
    assert.deepEqual(switchLanguage(intakePath, `?receiptId=${receipt}`, 'en', 'sw'), navigation(`${intakePath}?receiptId=${receipt}`, 'sw'));
  });

  test('Dashboard transport makes one private read and checks the viewer, policy and draft projection together', async () => {
    const expected = confirmed([draft(caseA, 0)]);
    let response = expected;
    const requests = [];
    const client = loadClient(async (endpoint, init) => {
      requests.push({ endpoint, init });
      return globalThis.Response.json(response);
    });
    const signal = new globalThis.AbortController().signal;
    assert.deepEqual(await client.read(signal), expected);
    assert.equal(requests.length, 1);
    const [{ endpoint, init }] = requests;
    assert.equal(endpoint, '/api/account/dashboard');
    assert.equal(init.method ?? 'GET', 'GET');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, 'error');
    assert.equal(init.body, undefined);

    const locked = { ...expected, session: { ...sessionPolicy, state: 'locked', reason: 'SESSION_LOCKED' },
      profile: null, drafts: null };
    for (response of [locked, { ...expected, drafts: null }]) {
      assert.deepEqual(await client.read(signal), response);
    }
    const otherSignIn = { ...sessionPolicy, signInId: '33333333-3333-4333-8333-333333333333' };
    for (response of [
      { ...locked, profile: expected.profile },
      { ...locked, drafts: expected.drafts },
      { ...locked, staffAccess: true },
      { ...expected, staffAccess: true },
      { ...expected, profile: { ...expected.profile, session: otherSignIn } },
      { ...expected, drafts: { viewerUserId: 'different-viewer', drafts: expected.drafts.drafts } },
      { ...expected, drafts: { ...expected.drafts, drafts: [draft(caseA, 4)] } },
      { ...expected, profile: null },
      { ...expected, nativeSessionToken: 'synthetic-unsupported-field' },
    ]) {
      await assert.rejects(client.read(signal));
    }
  });
});

function dashboardServerFixture(admitted, { initialLock, finalLock, finalStatus = admitted.session,
  draftFailure, draftLockTimeouts = 0, draftAccessLock, retryLock, workspaceAllowed = false, workspaceFailure,
  reviewedCase, caseFailure, deployedReview, feeCheckoutCaseId, officePreparationFee, reviewedScopeKey, readOfficeStatus,
  practiceNextStepsEnabled, requestedPage, replacementOff, replacementRuntime, replacementFailure,
  sentSubmission = null, receiptFailure, privateFileRequestCaseId, privateFileRequest, privateFileRequestFailure, ordinaryPrivateFilePolicy,
  privateFileLocalOrigin = 'https://dashboard.example.invalid', onRollback } = {}) {
  const require = createRequire(import.meta.url);
  const { APIError, isAPIError } = require('better-auth/api');
  const auth = { isAPIError };
  const databaseSchema = { user: { id: 'id', name: 'name', email: 'email', emailVerified: 'email_verified' },
    passkey: { userId: 'user_id' } };
  const projections = [], proofChecks = [], finalChecks = [], rollbacks = [], statusRechecks = [];
  let replacementRuntimeReads = 0;
  const runtime = replacementRuntime ?? (requestedPage ? { configuration: { caseIds: [requestedPage.taxFilingCaseId],
    replacementReceipts: true }, guided: {}, documentSafety: {} } : undefined);
  let aborted = false;
  let attempts = 0, open = false;
  let profileRead = false;
  const transaction = {
    execute: async () => {},
    select(fields) {
      const query = { from: () => query, where: () => query,
        for: async () => [{ id: admitted.profile.viewer.userId }],
        then(resolve, reject) {
          return Promise.resolve().then(() => {
            assert.ok(Object.hasOwn(fields, 'hasPasskey'));
            assert.equal(aborted, false, 'The failed Dashboard transaction must roll back before the profile read.');
            projections.push('profile');
            profileRead = true;
            return [{ ...admitted.profile.account, hasPasskey: admitted.profile.security.hasPasskey }];
          }).then(resolve, reject);
        },
      };
      return query;
    },
  };
  const { readOwnDashboard } = loadDashboardService({
    'server-only': {}, 'better-auth/api': auth, 'drizzle-orm': require('drizzle-orm'),
    '../../configuration/authentication-access': { getLocalAuthenticationOrigin: () => privateFileLocalOrigin },
    '../../database/authentication': databaseSchema,
    '../../features/client-dashboard/case-view-contract': fixtures.load()('client-dashboard/case-view-contract'),
    '../database': { getDatabase: () => ({ async transaction(work) {
      assert.equal(open, false, 'The prior Dashboard transaction must finish before retrying.');
      open = true;
      attempts++;
      profileRead = false;
      try { return await work(transaction); }
      catch (error) {
        aborted = false;
        rollbacks.push(attempts);
        onRollback?.();
        throw error;
      }
      finally { open = false; }
    } }) },
    '../staff-workspace/access': { async lockWorkspaceMembershipForAdmittedDashboard(connection, binding) {
      assert.equal(connection, transaction);
      assert.deepEqual(binding, admitted.profile.viewer);
      assert.equal(open, true);
      projections.push('workspace');
      if (workspaceFailure) {
        aborted = true;
        throw new Error('Workspace query failed.');
      }
      if (!workspaceAllowed) throw new APIError('FORBIDDEN', { code: 'WORKSPACE_REQUIRED' });
    } },
    '../tax-filing-cases/intake': { async listOwnDashboardDrafts(connection, binding, assertCurrent) {
      assert.equal(connection, transaction);
      assert.deepEqual(binding, admitted.profile.viewer);
      projections.push('drafts');
      await assertCurrent();
      if (attempts <= draftLockTimeouts) {
        aborted = true;
        throw new Error('Draft query timed out waiting for a lock.', { cause: { code: '55P03' } });
      }
      if (draftFailure) { aborted = true; throw new Error('Draft query failed.'); }
      return admitted.drafts;
    }, async readDashboardRequestedPageInTransaction(connection, binding, assertCurrent, options) {
      assert.equal(connection, transaction);
      assert.deepEqual(binding, admitted.profile.viewer);
      assert.deepEqual(options, { caseIds: runtime.configuration.caseIds, guided: runtime.guided, replacementReceipts: true });
      projections.push('requestedPage');
      await assertCurrent();
      if (replacementFailure) { aborted = true; throw new Error('Replacement query failed.'); }
      return requestedPage;
    }, async readDashboardSubmissionReceiptInTransaction(connection, binding, assertCurrent) {
      assert.equal(connection, transaction);
      assert.deepEqual(binding, admitted.profile.viewer);
      projections.push('sentSubmission');
      if (receiptFailure) { aborted = true; throw new Error('Send receipt query failed.'); }
      if (sentSubmission) await assertCurrent();
      return sentSubmission;
    } },
    '../tax-filing-cases/intake-document-runtime': { async getIntakeDocumentRuntime() {
      replacementRuntimeReads++;
      return runtime ?? (privateFileRequestCaseId ? { configuration: { caseIds: [privateFileRequestCaseId] }, documentSafety: {} } : undefined);
    } },
    '../tax-filing-cases/private-file-requests': {
      async getOrdinaryPrivateFileRequestPolicy(origin) {
        assert.equal(origin, 'https://dashboard.example.invalid');
        assert.equal(open, false, 'Resolve deployment authority before taking the Dashboard locks.');
        return ordinaryPrivateFilePolicy;
      },
      configuredPrivateFileRequestCaseId(origin, localOrigin, caseIds) {
        return origin === localOrigin && caseIds.includes(privateFileRequestCaseId) ? privateFileRequestCaseId : undefined;
      },
      async readDashboardPrivateFileRequestInTransaction(connection, binding, assertCurrent, caseId, ordinary) {
        assert.equal(connection, transaction);
        assert.deepEqual(binding, admitted.profile.viewer);
        if (ordinary) {
          assert.equal(ordinary, ordinaryPrivateFilePolicy);
          assert.equal(caseId, reviewedCase?.review.taxFilingCaseId ?? sentSubmission?.confirmation.taxFilingCaseId);
        } else assert.equal(caseId, privateFileRequestCaseId);
        projections.push('privateFileRequest');
        if (privateFileRequestFailure) { aborted = true; throw new Error('Private request query failed.'); }
        if (privateFileRequest) await assertCurrent();
        return privateFileRequest ?? null;
      },
    },
    '../tax-filing-cases/intake-guided': { createQuestionsOnlyGuidedIntakeAdapter: () => undefined },
    '../tax-filing-cases/preparation-pilot': { isLocalPreparationPilotEnabled: () => Boolean(reviewedCase) && !deployedReview },
    '../tax-filing-cases/reviewed-return-handler': { async getReviewedReturnRuntime() {
      if (!reviewedCase) return;
      return { policy: deployedReview ? { deployment: deployedReview === true ? {} : deployedReview, practiceCases: [] }
        : { practiceCases: [{ taxFilingCaseId: reviewedCase.review.taxFilingCaseId }] },
      ...(officePreparationFee && { officePreparationFee }),
      ...(feeCheckoutCaseId && { clientOperations: { preparationFee: { caseId: feeCheckoutCaseId } } }) };
    } },
    '../tax-filing-cases/reviewed-return': { async readDashboardReviewedReturnInTransaction(connection, binding, assertCurrent, policy, officeFeeForScope) {
      assert.equal(connection, transaction);
      assert.deepEqual(binding, admitted.profile.viewer);
      if (deployedReview) assert.ok(policy.deployment);
      else assert.equal(policy.practiceCases[0].taxFilingCaseId, reviewedCase.review.taxFilingCaseId);
      projections.push('caseView');
      await assertCurrent();
      if (caseFailure) { aborted = true; throw new Error('Reviewed return query failed.'); }
      const office = reviewedScopeKey && officeFeeForScope?.(reviewedCase.review.taxFilingCaseId, reviewedScopeKey);
      if (office) return { ...reviewedCase, preparationFee: await readOfficeStatus?.(office.read),
        preparationFeeCheckoutReady: office.checkoutAvailable };
      return reviewedCase;
    } },
    './current-session': { resolveCurrentSession: async () => admitted.profile.viewer },
    './own-account': loadAccountService({
      'server-only': {}, 'better-auth/api': { APIError, isAPIError }, 'drizzle-orm': require('drizzle-orm'),
      '../../database/authentication': databaseSchema, '../database': {}, './current-session': {},
      './account-session-policy': { selectAccountSessionPolicy() { assert.fail('Dashboard must reuse its bound proof.'); } },
      './session-access': { async readSessionPolicyStatus() {
        assert.equal(open, false, 'Classify a denial after releasing the Dashboard locks.');
        statusRechecks.push(attempts);
        return finalLock;
      } },
    }),
    './session-access': { async lockDashboardSessionAccess() {
      const attempt = attempts;
      const status = (attempt > 1 ? retryLock : initialLock) ?? admitted.session;
      return { status, assertCurrent: status.reason ? null : async () => {
        assert.ok(open && attempt === attempts, 'The Dashboard proof must belong to the current transaction.');
        if (!profileRead) {
          proofChecks.push(attempt);
          if (draftAccessLock) throw new APIError('FORBIDDEN', { code: draftAccessLock.reason });
          return status;
        }
        finalChecks.push(attempt);
        if (finalLock) throw new APIError('FORBIDDEN', { code: finalLock.reason });
        return finalStatus;
      } };
    } },
  }, { env: { ...process.env,
    JAMBO_INTAKE_REPLACEMENT_REQUESTS_ENABLED: replacementOff || !runtime ? undefined : 'true',
    JAMBO_REVIEWED_RETURN_DEPLOYMENT: deployedReview ? 'fixture' : undefined,
    JAMBO_LOCAL_REVIEWED_RETURN_NEXT_STEPS: practiceNextStepsEnabled ? 'true' : undefined,
    JAMBO_LOCAL_PRIVATE_FILE_REQUEST_CASE_ID: privateFileRequestCaseId,
    JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID: ordinaryPrivateFilePolicy ? 'fictional-approval' : undefined,
    JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED: ordinaryPrivateFilePolicy ? 'false' : undefined,
    NODE_ENV: privateFileRequestCaseId ? 'development' : process.env.NODE_ENV } });
  const { handleDashboardRequest } = loadDashboardHandler({
    'server-only': {}, './own-dashboard': { readOwnDashboard },
    './session-policy-handler': loadSessionHandler({ 'server-only': {}, 'better-auth/api': auth }),
  });
  return { projections, proofChecks, finalChecks, rollbacks, statusRechecks, get attempts() { return attempts; },
  get replacementRuntimeReads() { return replacementRuntimeReads; },
  async read({ signal, status = 200 } = {}) {
    const origin = 'https://dashboard.example.invalid';
    const response = await handleDashboardRequest(new globalThis.Request(`${origin}/api/account/dashboard`, {
      headers: { host: new URL(origin).host, 'sec-fetch-site': 'same-origin' },
      signal,
    }), { origin });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    return response.json();
  } };
}

function assertDashboardHidden(controller) {
  assert.notEqual(controller.getSnapshot().phase, 'active');
  assert.equal(controller.getSnapshot().profile, null);
  assert.notEqual(controller.getSnapshot().staffAccess, true);
  assert.equal(controller.getSnapshot().caseView, null);
  const intake = controller.intake.getSnapshot();
  assert.deepEqual(intake.drafts, []);
  assert.equal(intake.intake, null);
  assert.equal(intake.answers, null);
}

async function dashboardFixtures() {
  const modules = await Promise.all([
    'client-account/controller',
    'client-account/account-client',
    'client-account/intake-client',
    'client-account/intake-controller',
    'client-account/intake-contracts',
    'client-account/residence-states',
    'client-identity/practice-authorization-contracts',
    'client-dashboard/case-view-contract',
    'client-dashboard/dashboard-client',
    'staff-session/controller',
    'staff-session/http-client',
    'authentication/reauthentication-state',
    'authentication/client-session-recovery',
    'authentication/continuation',
    'tax-filing-cases/client-routes',
    '../lib/route-identifiers',
  ].map(async name => [name, await compileEvaluator(`features/${name}.ts`)]));
  const compiled = new Map(modules);
  function load(fetch = () => assert.fail('Unexpected Dashboard network request')) {
    const cache = new Map();
    function get(name) {
      if (cache.has(name)) return cache.get(name).exports;
      const evaluate = compiled.get(name);
      assert.ok(evaluate, `Unexpected Dashboard fixture import: ${name}`);
      const entry = { exports: {} };
      cache.set(name, entry);
      evaluate(entry, entry.exports, request => {
        const dependency = path.posix.join(path.posix.dirname(name), request);
        if (dependency === 'authentication/authentication-client') return {};
        if (dependency === 'authentication/session-change') return {};
        return get(dependency);
      }, fetch, process);
      return entry.exports;
    }
    return get;
  }

  const caseA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const caseB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const userId = 'dashboard-client';
  const viewer = { userId, sessionId: 'dashboard-native-session' };
  const now = Date.now();
  const timestamp = (offset = 0) => new Date(now + offset).toISOString();
  const sessionPolicy = {
    state: 'active', policy: 'client', reason: null,
    signInId: '11111111-1111-4111-8111-111111111111',
    revision: '22222222-2222-4222-8222-222222222222',
    serverNow: timestamp(), warningAt: timestamp(840_000), idleExpiresAt: timestamp(900_000),
    absoluteExpiresAt: timestamp(28_800_000),
  };
  function draft(taxFilingCaseId, answeredCount) {
    return { taxFilingCaseId, taxYear: 2026, revision: 2, updatedAt: timestamp(), answeredCount };
  }
  function intake(taxFilingCaseId) {
    return { taxFilingCaseId, taxYear: 2026, revision: 2, updatedAt: timestamp(),
      answers: { filingStatus: 'single', residenceState: null, dependentCount: 0 } };
  }
  function confirmed(drafts, binding = { viewer, session: sessionPolicy }) {
    const currentViewer = { ...binding.viewer }, currentSession = { ...binding.session };
    const profile = { viewer: currentViewer, session: currentSession,
      account: { id: currentViewer.userId, name: 'Synthetic dashboard user', email: 'dashboard@example.invalid', emailVerified: true },
      security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: false } };
    return { session: currentSession, profile,
      drafts: { viewerUserId: currentViewer.userId, drafts: globalThis.structuredClone(drafts) }, staffAccess: false };
  }
  function fixture(t, options = {}) {
    const get = load();
    const { createClientAccountController } = get('client-account/controller');
    const { IntakeRequestError } = get('client-account/intake-client');
    const calls = { list: [], read: [], create: [], save: [] };
    const requests = { dashboard: [], profile: [], status: [], activity: [], lock: [], admit: [] };
    const server = { drafts: options.drafts ?? [draft(caseA, 1), draft(caseB, 2)],
      viewer: { ...viewer }, session: { ...sessionPolicy }, staffAccess: false, records: new Map(),
    };
    server.confirmed = () => ({ ...confirmed(server.drafts, server), staffAccess: server.staffAccess });
    const selected = taxFilingCaseId => ({ viewerUserId: server.viewer.userId,
      intake: globalThis.structuredClone(server.records.get(taxFilingCaseId) ?? intake(taxFilingCaseId)) });
    const controller = createClientAccountController({
      origin: 'https://dashboard.example.invalid',
      account: { async profile(signal) {
        requests.profile.push(signal);
        return options.profile ? options.profile(signal, server, requests.profile.length) : server.confirmed().profile;
      } },
      ...(options.dashboard && { dashboard: { async read(signal) {
        requests.dashboard.push(signal);
        return options.dashboard({ requestNumber: requests.dashboard.length, signal, confirmed: server.confirmed });
      } } }),
      session: {
        async status(signal) { requests.status.push(signal); return options.status ? options.status(signal) : server.session; },
        async activity(input, signal) {
          requests.activity.push({ input, signal });
          return options.activity ? options.activity(input, signal, server) : server.session;
        },
        async lock(input, signal) {
          requests.lock.push({ input, signal });
          assert.ok(options.lock, 'Unexpected session lock');
          return options.lock(input, signal);
        },
      },
      async signOut() { assert.fail('Unexpected sign-out'); },
      intake: {
        async admit(input, signal) {
          requests.admit.push({ input: globalThis.structuredClone(input), signal });
          const admitted = server.confirmed();
          const exact = input.open.exactTaxFilingCaseId;
          const chosen = exact ?? input.open.preferredTaxFilingCaseId
            ?? (server.drafts.length === 1 ? server.drafts[0].taxFilingCaseId : null);
          const found = chosen && server.drafts.some(row => row.taxFilingCaseId === chosen);
          const draft = found ? { kind: 'selected', ...selected(chosen) }
            : exact ? { kind: 'unavailable', code: 'FORBIDDEN' }
              : { kind: 'chooser', viewerUserId: server.viewer.userId, drafts: globalThis.structuredClone(server.drafts) };
          const result = { session: admitted.session, profile: admitted.profile, draft };
          return options.admit ? options.admit(input, signal, result, server) : result;
        },
        async list(input) {
          calls.list.push(input);
          return { viewerUserId: server.viewer.userId, drafts: globalThis.structuredClone(server.drafts) };
        },
        async read(input, signal) {
          calls.read.push({ input, signal });
          if (options.read) return options.read(input, signal, server);
          return selected(input.taxFilingCaseId);
        },
        async createOrResume(input) {
          calls.create.push(input);
          assert.ok(options.create, 'Dashboard opening must not create a draft');
          const result = await options.create(input, server, IntakeRequestError);
          if (result?.intake) server.records.set(result.intake.taxFilingCaseId, globalThis.structuredClone(result.intake));
          return result;
        },
        async save(input) {
          calls.save.push(input);
          assert.ok(options.save, 'Unexpected save');
          const result = await options.save(input, IntakeRequestError);
          if (result?.intake) server.records.set(result.intake.taxFilingCaseId, globalThis.structuredClone(result.intake));
          return result;
        },
      },
    });
    t.after(() => controller.dispose());
    controller.setIntakeView(options.initialView === undefined ? 'dashboard' : options.initialView);
    return { controller, calls, requests, server };
  }
  async function ready(controller) {
    await controller.refresh();
    await setImmediate();
    assert.equal(controller.getSnapshot().phase, 'active');
  }
  function loadClient(fetch) { return load(fetch)('client-dashboard/dashboard-client').createDashboardClient(); }
  return { load, loadClient, confirmed, draft, caseA, caseB, userId, fixture, ready, intake, sessionPolicy, timestamp };
}

async function dashboardView(controller, initialLocale = 'sw') {
  const require = createRequire(import.meta.url);
  const { load } = fixtures;
  const dashboardLabels = Object.fromEntries(['en', 'sw'].map(locale => [locale,
    require(`../../message-catalogs/dashboard/${locale}.json`)]));
  const loadDashboard = await compileSource('features/client-dashboard/dashboard.tsx');
  let selectedAction = null, navigating = false, locale = initialLocale, search = new URLSearchParams();
  const paths = [];
  const { ClientDashboard: Dashboard, ClientDashboardSkeleton } = loadDashboard({
    'react/jsx-runtime': require('react/jsx-runtime'),
    'next/dynamic': { __esModule: true, default: () => 'client-practice-authorization-panel' },
    'next/navigation': { useSearchParams: () => search },
    react: {
      useLayoutEffect() {}, useRef: () => ({ current: null }), useSyncExternalStore: (_subscribe, read) => read(),
      useState: () => [selectedAction, next => { selectedAction = typeof next === 'function' ? next(selectedAction) : next; }],
      useTransition: () => [navigating, work => { navigating = true; work(); }],
    },
    '../client-account/intake-chapter-artwork': { WindowArtwork: 'window-artwork' },
    '@/components/controls/button': { Button: 'button' },
    '@/localization/navigation': { Link: 'a', useRouter: () => ({ push: path => paths.push(path) }) },
    '../client-account/context': { useClientAccount: () => ({ controller, locale, state: controller.getSnapshot() }) },
    '../tax-filing-cases/case-reference': { shortCaseReference: id => id.slice(0, 8) },
    '../tax-filing-cases/client-conversation-link': { ClientConversationLink: 'filing-conversation-link' },
    '../tax-filing-cases/client-routes': load()('tax-filing-cases/client-routes'),
    './greeting': { useDashboardGreeting: () => null }, './labels': { dashboardLabels }, './dashboard.css': {},
    './case-view': { ClientCaseView: 'client-case-view', ClientCaseViewSkeleton: 'client-case-view-skeleton', PracticeSigningProgress: 'practice-signing-progress' },
    './case-view-contract': load()('client-dashboard/case-view-contract'),
  });
  function elements(node, match) {
    if (Array.isArray(node)) return node.flatMap(child => elements(child, match));
    if (!node?.props) return [];
    return [...(match(node) ? [node] : []), ...elements(node.props.children, match)];
  }
  function ClientDashboard() {
    const overview = Dashboard();
    return overview.type(overview.props);
  }
  return { ClientDashboard, ClientDashboardSkeleton, elements, paths, dashboardLabels, setLocale: next => { locale = next; },
    setSearch: value => { search = new URLSearchParams(value); },
    finishNavigation() { navigating = false; } };
}


describe('Dashboard case views', async () => {
  const require = createRequire(import.meta.url);
  const react = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const dashboardLabels = Object.fromEntries(['en', 'sw'].map(locale => [locale,
    require(`../../message-catalogs/dashboard/${locale}.json`)]));
  const { caseA, fixture, ready } = fixtures;
  const casePath = `/dashboard/tax-filing-cases/${caseA}`;
  const returnVersionId = '22222222-2222-4222-8222-222222222222';
  const artifactVersionId = '33333333-3333-4333-8333-333333333333';
  const submissionId = '44444444-4444-4444-8444-444444444444';
  const copyHref = `/api/tax-filing-cases/reviewed-return?taxFilingCaseId=${caseA}&returnVersionId=${returnVersionId}&reviewRevision=3&artifactVersionId=${artifactVersionId}`;
  const sentAt = '2026-12-06T16:00:00.000Z';
  const receiptHref = `${casePath}/intake?receiptId=${submissionId}`;
  let currentLocale = 'en';
  function Button({ asChild, children, ...props }) {
    delete props.variant;
    return asChild ? react.cloneElement(react.Children.only(children), props)
      : react.createElement('button', { type: 'button', ...props }, children);
  }
  function Link({ href, prefetch, children, ...props }) {
    assert.equal(prefetch, false, 'An authorized action waits for explicit activation.');
    return react.createElement('a', { ...props, href: href.startsWith('#') ? href : `/${currentLocale}${href}` }, children);
  }
  const loadCaseView = await compileSource('features/client-dashboard/case-view.tsx');
  const projection = fixtures.load()('client-dashboard/case-view-contract');
  const { projectClientReturnReview, projectDashboardRequestedPage, projectDashboardReviewedCase, projectDashboardSentSubmission } = projection;
  let practiceOpen, practiceStep;
  const { ClientCaseView } = loadCaseView({
    'react/jsx-runtime': require('react/jsx-runtime'),
    react: { useState(initial) {
      if (practiceOpen === undefined) return react.useState(initial);
      if (initial === null) return [practiceStep ?? null, next => { practiceStep = next; }];
      return [practiceOpen, next => { practiceOpen = next; }];
    } },
    'next/dynamic': { __esModule: true, default: () => 'client-practice-authorization-panel' },
    '@/components/controls/button': { Button }, '@/localization/navigation': { Link },
    '../client-identity/labels': { clientIdentityLabels: Object.fromEntries(['en', 'sw'].map(locale => [locale,
      require(`../../message-catalogs/client-identity/${locale}.json`)])) },
    '../client-account/intake-chapter-artwork': { WindowArtwork: ({ section, compact }) =>
      react.createElement('span', { 'data-window-artwork': section, 'data-compact': compact }) },
    '../tax-filing-cases/client-routes': fixtures.load()('tax-filing-cases/client-routes'),
    './return-correction': { ReturnCorrectionAction: 'return-correction-action' },
    './preparation-fee-actions': { PreparationFeeActions: 'preparation-fee-actions' },
    './case-view-contract': projection, './case-view.css': {},
  });
  function readyRecord() {
    return {
      taxYear: 2026,
      nextAction: 'review',
      savedSubmission: null,
      returnReview: {
        state: 'ready', approvedOn: '2026-12-05T12:00:00.000Z',
        results: [
          { jurisdiction: 'federal', outcome: 'refund', amountCents: 90_000 },
          { jurisdiction: 'state', stateName: 'California', outcome: 'due', amountCents: 12_500 },
        ],
        agreedPreparationFeeCents: 25_000,
        protectedCopyHref: copyHref,
      },
      actions: [{ kind: 'review', href: `${casePath}/return-review` }],
      filingUpdates: [],
    };
  }
  function elements(node, match) {
    if (Array.isArray(node)) return node.flatMap(child => elements(child, match));
    if (!node?.props) return [];
    return [...(match(node) ? [node] : []), ...elements(node.props.children, match)];
  }
  function render(record, locale = 'en', onRetry, viewer, correction) {
    currentLocale = locale;
    const labels = dashboardLabels[locale].caseView;
    const tree = ClientCaseView({ record, locale, labels, onRetry, viewer, correction });
    return { tree, labels, html: renderToStaticMarkup(tree) };
  }
  function hrefs(html) {
    return [...html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/gu)].map(match => match[1].replaceAll('&amp;', '&'));
  }

  const authorizedReturn = {
    taxFilingCaseId: caseA, returnVersionId, reviewRevision: 3, phase: 'approved',
    published: {
      approvedAt: sentAt,
      results: [
        { jurisdiction: 'federal', outcome: 'refund', amountCents: 90_000 },
        { jurisdiction: 'state', stateCode: 'CA', outcome: 'due', amountCents: 12_500 },
      ],
      agreedPreparationFeeCents: 25_000,
      returnCopy: { artifactVersionId, sha256: 'private-digest' },
    },
  };
  const authorizedCopy = {
    taxFilingCaseId: caseA, returnVersionId, reviewRevision: 3, artifactVersionId,
  };
  const filingSummary = { taxFilingCaseId: caseA, jurisdictions: [
    { jurisdiction: { kind: 'federal' }, status: 'ACCEPTED', attemptNumber: 1, recordedAt: sentAt, nextAction: 'none' },
    { jurisdiction: { kind: 'state', stateCode: 'CA' }, status: 'REJECTED_RETRYABLE', attemptNumber: 1,
      recordedAt: sentAt, nextAction: 'staff-correction' },
  ] };

  test('the approved record projects display figures and only its exact admitted copy', () => {
    const projected = projectClientReturnReview(authorizedReturn, authorizedCopy);
    assert.deepEqual(projected, {
      ...readyRecord().returnReview,
      approvedOn: sentAt,
    });
    assert.equal(projectClientReturnReview(authorizedReturn).protectedCopyHref, null);
    for (const key of ['taxFilingCaseId', 'returnVersionId', 'reviewRevision', 'artifactVersionId']) {
      assert.equal(projectClientReturnReview(authorizedReturn, { ...authorizedCopy, [key]: 'old' }).protectedCopyHref, null);
    }
  });

  test('changed, declined and unavailable source records cannot publish old results', () => {
    for (const [phase, state] of [['changes-requested', 'changed'], ['declined', 'withdrawn'], ['unavailable', 'unavailable']]) {
      assert.deepEqual(projectClientReturnReview({ ...authorizedReturn, phase }, authorizedCopy), { state });
    }
    assert.deepEqual(projectClientReturnReview({ ...authorizedReturn, published: null }, authorizedCopy), { state: 'unavailable' });
    assert.equal(projectClientReturnReview({ ...authorizedReturn, phase: 'not-prepared' }, authorizedCopy), null);
  });

  test('only the admitted approved version can offer a correction before filing release', () => {
    const review = { ...authorizedReturn, caseRevision: 7, taxYear: 2026, allowedActions: ['request-changes'] };
    const submission = { id: submissionId, taxFilingCaseId: caseA, sentAt };
    const project = review => projectDashboardReviewedCase({ review, submission, receivedFileCount: 2 });
    const offered = project(review);
    const binding = { taxFilingCaseId: caseA, caseRevision: 7, returnVersionId, reviewRevision: 3 };
    assert.deepEqual(offered.returnReview.correctionRequest, binding);
    assert.equal(projection.isClientCaseViewRecord(offered), true);
    for (const correctionRequest of [{ ...binding, caseRevision: -1 }, { ...binding, reason: 'private text' }]) {
      assert.equal(projection.isClientCaseViewRecord({
        ...offered, returnReview: { ...offered.returnReview, correctionRequest },
      }), false);
    }

    const viewer = fixtures.confirmed([]).profile.viewer;
    const correction = { isCurrent: () => true, refresh: () => assert.fail('Rendering cannot refresh Dashboard') };
    const denied = project({ ...review, allowedActions: [] });
    const released = project({ ...review, filingReleased: true });
    assert.equal(released.returnReview.protectedCopyHref, copyHref);
    assert.ok(released.actions.some(action => action.kind === 'conversation' && action.href === `${casePath}/conversation`));
    for (const locale of ['en', 'sw']) {
      const { tree } = render(offered, locale, undefined, viewer, correction);
      const [actions] = elements(tree, node => node.props.className === 'dashboard-copy-actions');
      const [action] = elements(actions, node => node.type === 'return-correction-action');
      assert.deepEqual(action.props.binding, binding);
      assert.equal(action.props.viewer, viewer);
      for (const record of [denied, released]) {
        assert.equal(record.returnReview.correctionRequest, undefined);
        assert.equal(elements(render(record, locale, undefined, viewer, correction).tree,
          node => node.type === 'return-correction-action').length, 0);
      }
      assert.ok(hrefs(render(released, locale).html).includes(`/${locale}${casePath}/conversation`));
    }
  });

  test('a fresh changed view shows only the current client correction confirmation', () => {
    const currentClientChangeRequestedAt = '2026-12-07T16:00:00.000Z';
    const review = { ...authorizedReturn, phase: 'changes-requested', taxYear: 2026, allowedActions: [] };
    const submission = { id: submissionId, taxFilingCaseId: caseA, sentAt };
    const project = review => projectDashboardReviewedCase({ review, submission, receivedFileCount: 2 });
    const saved = project({ ...review, currentClientChangeRequestedAt });
    assert.deepEqual(saved.returnReview, { state: 'changed', requestedChangeAt: currentClientChangeRequestedAt });
    assert.equal(projection.isClientCaseViewRecord(saved), true);
    assert.equal(projection.isClientCaseViewRecord({
      ...saved, returnReview: { state: 'changed', requestedChangeAt: 'invalid' },
    }), false);
    for (const locale of ['en', 'sw']) {
      const { html, tree, labels } = render(saved, locale);
      const [confirmation] = elements(tree, node => node.props.id === 'dashboard-correction-confirmation');
      assert.equal(confirmation.props.role, 'status');
      assert.ok(renderToStaticMarkup(confirmation).includes(labels.correction.saved.split('{date}')[0]));
      assert.equal(hrefs(html).includes(copyHref) || /\$\d/u.test(html), false);
      const generic = render(project(review), locale);
      assert.equal(elements(generic.tree, node => node.props.id === 'dashboard-correction-confirmation').length, 0);
      assert.ok(generic.html.includes(labels.state.changed.body));
    }
  });

  test('private file requests open and reopen the admitted case beside the existing return actions', () => {
    const { clientRequestedFilesPath } = fixtures.load()('tax-filing-cases/client-routes');
    const approved = projectDashboardReviewedCase({
      review: { ...authorizedReturn, caseRevision: 7, taxYear: 2026, allowedActions: ['request-changes'] },
      submission: { id: submissionId, taxFilingCaseId: caseA, sentAt }, receivedFileCount: 2,
    });
    const requestId = '55555555-5555-4555-8555-555555555555';
    const destination = `${casePath}/requested-files/${requestId}`;
    const request = { taxFilingCaseId: caseA, requestId, requestedFileCount: 2 };
    assert.equal(clientRequestedFilesPath(caseA.toUpperCase(), requestId), destination);
    assert.equal(clientRequestedFilesPath(caseA, `${requestId}?other=1`), null);
    assert.equal(clientRequestedFilesPath('https://example.invalid', requestId), null);

    const viewer = fixtures.confirmed([]).profile.viewer;
    const admission = { viewerUserId: viewer.userId, taxFilingCaseId: caseA };
    const correction = { isCurrent: () => true, refresh: () => assert.fail('Rendering cannot refresh Dashboard') };
    for (const [status, receivedFileCount, action] of [
      ['awaiting-files', 0, 'upload'], ['awaiting-files', 1, 'upload'], ['files-received', 2, 'view'],
    ]) {
      const projected = projection.projectDashboardPrivateFileRequest({ ...request, status, receivedFileCount,
        viewerUserId: viewer.userId, instructions: 'Keep private instructions on the request page.' }, admission);
      assert.deepEqual(projected, { ...request, status, receivedFileCount });
      const record = { ...approved, privateFileRequest: projected };
      assert.equal(projection.isClientCaseViewRecord(record), true);
      for (const locale of ['en', 'sw']) {
        const { html, tree, labels } = render(record, locale, undefined, viewer, correction);
        const [heading] = elements(tree, node => node.type === 'h1');
        const [nextHeading] = elements(tree, node => node.props.className === 'dashboard-case-next-title');
        const remaining = request.requestedFileCount - receivedFileCount;
        const title = remaining === 1 ? labels.fileRequest.remainingOne
          : labels.fileRequest.remainingMany.replace('{count}', String(remaining));
        assert.equal(nextHeading.props.children, remaining ? title : labels.action.review);
        assert.equal(heading.props.children, remaining ? labels.fileRequest.awaiting : labels.state.ready.title);
        assert.equal(nextHeading.props['data-remaining-files'], remaining || undefined);
        assert.ok(html.includes(remaining ? title : labels.fileRequest.received) && html.includes(labels.fileRequest[action]));
        assert.equal(html.includes(labels.fileRequest.receivedHelp), remaining === 0);
        assert.ok(hrefs(html).includes(`/${locale}${destination}`));
        assert.ok(hrefs(html).includes(`/${locale}${receiptHref}`));
        assert.ok(hrefs(html).includes(copyHref));
        assert.equal(elements(tree, node => node.type === 'return-correction-action').length, 1);
      }
    }
    assert.ok(!hrefs(render(approved).html).some(href => href.includes('/requested-files/')));
    const waiting = { ...request, status: 'awaiting-files', receivedFileCount: 1 };
    const sent = projectDashboardSentSubmission({ confirmation: { id: submissionId, taxFilingCaseId: caseA, sentAt },
      receivedFileCount: 1, taxYear: 2026 });
    for (const locale of ['en', 'sw']) {
      const { html, labels, tree } = render({ ...sent, privateFileRequest: waiting }, locale);
      assert.equal(elements(tree, node => node.type === 'h1')[0].props.children, labels.fileRequest.awaiting);
      assert.equal(html.includes(labels.state.sent.body), false);
      assert.ok(hrefs(html).includes(`/${locale}${receiptHref}`));
      const changed = render({ ...sent, returnReview: { state: 'changed' }, privateFileRequest: waiting }, locale);
      assert.equal(elements(changed.tree, node => node.type === 'h1')[0].props.children, labels.state.changed.title);
      assert.ok(changed.html.includes(labels.state.changed.body));
    }
    assert.equal(projection.projectDashboardPrivateFileRequest({ ...waiting, viewerUserId: 'another-viewer' }, admission), undefined);
    assert.equal(projection.projectDashboardPrivateFileRequest({ ...waiting, viewerUserId: viewer.userId,
      taxFilingCaseId: requestId }, admission), undefined);
    for (const privateFileRequest of [
      { ...waiting, requestId: '../wrong' }, { ...waiting, status: 'closed' },
      { ...waiting, receivedFileCount: 2 }, { ...waiting, receivedFileCount: -1 },
      { ...waiting, instructions: 'Private instructions' },
    ]) assert.equal(projection.isClientCaseViewRecord({ ...approved, privateFileRequest }), false);
  });

  test('Dashboard joins private files only after selecting the same case and preserves the return on failure', async () => {
    const expected = fixtures.confirmed([]);
    const confirmation = { id: submissionId, taxFilingCaseId: caseA, revision: 2, sentAt };
    const reviewedCase = { review: { ...authorizedReturn, caseRevision: 7, taxYear: 2026, allowedActions: ['request-changes'] },
      submission: confirmation, receivedFileCount: 2 };
    const privateFileRequest = { viewerUserId: fixtures.userId, taxFilingCaseId: caseA, requestId: artifactVersionId,
      status: 'awaiting-files', requestedFileCount: 2, receivedFileCount: 0 };
    const options = { reviewedCase, privateFileRequest, privateFileRequestCaseId: caseA };
    const attached = dashboardServerFixture(expected, options);
    const { caseView } = await attached.read();
    assert.equal(attached.attempts, 1);
    assert.deepEqual(attached.projections, ['drafts', 'caseView', 'privateFileRequest', 'profile']);
    assert.deepEqual(attached.finalChecks, [1]);
    assert.deepEqual(caseView.privateFileRequest, { taxFilingCaseId: caseA, requestId: artifactVersionId,
      status: 'awaiting-files', requestedFileCount: 2, receivedFileCount: 0 });
    assert.equal(caseView.savedSubmission.receiptHref, receiptHref);
    assert.equal(caseView.returnReview.protectedCopyHref, copyHref);
    assert.equal(caseView.returnReview.correctionRequest.returnVersionId, returnVersionId);

    const sent = dashboardServerFixture(expected, { ...options, reviewedCase: undefined,
      sentSubmission: { confirmation, taxYear: 2026, receivedFileCount: 2 } });
    const sentView = (await sent.read()).caseView;
    assert.deepEqual(sentView.privateFileRequest, caseView.privateFileRequest);
    assert.equal(sentView.savedSubmission.receiptHref, receiptHref);
    assert.deepEqual(sent.projections, ['drafts', 'sentSubmission', 'privateFileRequest', 'profile']);

    for (const inactive of [{ privateFileRequestCaseId: fixtures.caseB }, { privateFileLocalOrigin: 'http://localhost:4001' },
      { privateFileRequestCaseId: undefined }]) {
      const skipped = dashboardServerFixture(expected, { ...options, ...inactive });
      const result = await skipped.read();
      assert.equal(result.caseView.privateFileRequest, undefined);
      assert.deepEqual(skipped.projections, ['drafts', 'caseView', 'profile']);
    }
    const failed = dashboardServerFixture(expected, { ...options, privateFileRequestFailure: true });
    const fallback = (await failed.read()).caseView;
    assert.equal(fallback.privateFileRequest, undefined);
    assert.deepEqual({ ...fallback, privateFileRequest: caseView.privateFileRequest }, caseView);
    assert.deepEqual(failed.rollbacks, [1]);
    assert.deepEqual(failed.projections, ['drafts', 'caseView', 'privateFileRequest', 'drafts', 'caseView', 'profile']);
    assert.deepEqual(failed.finalChecks, [2]);
  });

  test('Dashboard joins a current ordinary saved request while request creation is off', async () => {
    const admitted = fixtures.confirmed([]);
    const confirmation = { id: submissionId, taxFilingCaseId: caseA, revision: 2, sentAt };
    const privateFileRequest = { viewerUserId: admitted.profile.viewer.userId, taxFilingCaseId: caseA, requestId: artifactVersionId,
      status: 'awaiting-files', requestedFileCount: 2, receivedFileCount: 1, instructions: 'Private instructions' };
    const options = { sentSubmission: { confirmation, taxYear: 2026, receivedFileCount: 2 },
      ordinaryPrivateFilePolicy: { canCreate: false, reservedPracticeCaseIds: [] } };
    const available = dashboardServerFixture(admitted, { ...options, privateFileRequest });
    const { caseView } = await available.read();
    assert.deepEqual(available.projections, ['drafts', 'sentSubmission', 'privateFileRequest', 'profile']);
    assert.deepEqual(available.finalChecks, [1]);
    assert.equal(caseView.savedSubmission.receiptHref, receiptHref);
    assert.deepEqual(caseView.privateFileRequest, { taxFilingCaseId: caseA, requestId: artifactVersionId,
      status: 'awaiting-files', requestedFileCount: 2, receivedFileCount: 1 });

    for (const denied of [null, { ...privateFileRequest, viewerUserId: 'other-client' }]) {
      const result = await dashboardServerFixture(admitted, { ...options, privateFileRequest: denied }).read();
      assert.equal(result.caseView.privateFileRequest, undefined);
      assert.equal(result.caseView.savedSubmission.receiptHref, receiptHref);
    }
  });

  test('correction uses the exact version and accepts only the matching saved receipt', async () => {
    const viewer = fixtures.confirmed([]).profile.viewer;
    const command = { action: 'request-changes', taxFilingCaseId: caseA, reason: 'Review my withholding.',
      expectedCaseRevision: 7, expectedReviewRevision: 3, expectedReturnVersionId: returnVersionId,
      expectedViewerUserId: viewer.userId, expectedViewerSessionId: viewer.sessionId,
      requestId: '55555555-5555-4555-8555-555555555555' };
    const recordedAt = '2026-12-07T16:00:00.000Z';
    const receipt = { eventId: '66666666-6666-4666-8666-666666666666', requestId: command.requestId,
      taxFilingCaseId: caseA, returnVersionId, reviewRevision: 4, action: command.action, phase: 'changes-requested',
      actorKind: 'client', actorUserId: viewer.userId, reason: command.reason, recordedAt };
    let response;
    const calls = [];
    const load = fixtures.load(async (url, init) => {
      calls.push({ url, method: init.method, credentials: init.credentials, body: JSON.parse(init.body) });
      return response;
    });
    const { sendReturnCorrection } = load('client-dashboard/dashboard-client');
    const { AccountRequestError } = load('client-account/account-client');
    const signal = new globalThis.AbortController().signal;
    response = globalThis.Response.json({ code: 'REVIEWED_RETURN_UNAVAILABLE' }, { status: 503 });
    await assert.rejects(sendReturnCorrection(command, signal), error => error instanceof AccountRequestError && error.statusCode === 503);
    response = globalThis.Response.json({ data: { receipt, matchesCurrent: false } });
    assert.deepEqual(await sendReturnCorrection(command, signal), { recordedAt, matchesCurrent: false });
    const attempt = { url: '/api/tax-filing-cases/reviewed-return', method: 'POST', credentials: 'same-origin',
      body: { operation: 'clientRespond', input: command } };
    assert.deepEqual(calls, [attempt, attempt]);

    for (const changed of [{ requestId: artifactVersionId }, { returnVersionId: artifactVersionId }, { reviewRevision: 3 },
      { actorKind: 'staff' }, { actorUserId: 'another-client' }, { recordedAt: 'invalid' }]) {
      response = globalThis.Response.json({ data: { receipt: { ...receipt, ...changed }, matchesCurrent: true } });
      await assert.rejects(sendReturnCorrection(command, signal), AccountRequestError);
    }
    response = globalThis.Response.json({ code: 'RETURN_FILING_RELEASED' }, { status: 409 });
    await assert.rejects(sendReturnCorrection(command, signal), error => error instanceof AccountRequestError
      && error.statusCode === 409 && error.code === 'RETURN_FILING_RELEASED');
  });

  test('opening a correction is passive and an uncertain correction retries the same command', async () => {
    const loadCorrection = await compileSource('features/client-dashboard/return-correction.tsx');
    const { AccountRequestError } = fixtures.load()('client-account/account-client');
    const states = [], refs = [];
    let stateCursor = 0, refCursor = 0;
    const attempts = [], refreshes = [];
    const delayed = Promise.withResolvers();
    const { ReturnCorrectionAction } = loadCorrection({
      'react/jsx-runtime': require('react/jsx-runtime'),
      react: {
        useState(initial) {
          const index = stateCursor++;
          if (!(index in states)) states[index] = initial;
          return [states[index], next => { states[index] = next; }];
        },
        useRef(initial) { return refs[refCursor++] ??= { current: initial }; },
        useEffect() {},
        useId: () => 'return-correction-reason',
      },
      '@/components/controls/button': { Button },
      '@/components/controls/dialog': { Dialog: 'dialog', DialogContent: 'dialog-content', DialogTitle: 'dialog-title' },
      '../client-account/account-client': { AccountRequestError },
      './dashboard-client': { async sendReturnCorrection(command) {
        attempts.push(command);
        if (attempts.length === 1) throw new AccountRequestError('REVIEWED_RETURN_UNAVAILABLE', 503);
        return delayed.promise;
      } },
    });
    const labels = dashboardLabels.en.caseView;
    const viewer = fixtures.confirmed([]).profile.viewer;
    const binding = { taxFilingCaseId: caseA, caseRevision: 7, returnVersionId, reviewRevision: 3 };
    let current = true;
    function draw() {
      stateCursor = 0;
      refCursor = 0;
      return ReturnCorrectionAction({ binding, viewer, labels, isCurrent: () => current,
        refresh: date => refreshes.push(date), onAccessDenied: () => assert.fail('Unexpected access denial') });
    }
    const container = { querySelector: () => null };
    const [open] = elements(draw(), node => node.props['aria-haspopup'] === 'dialog');
    open.props.onClick({ currentTarget: { closest: () => container } });
    const [dialog] = elements(draw(), node => node.type === 'dialog-content');
    assert.equal(dialog.props.container, container);
    assert.deepEqual(attempts, []);

    const [reason] = elements(dialog, node => node.type === 'textarea');
    reason.props.onChange({ target: { value: '  Review my withholding.  ' } });
    const submit = () => elements(draw(), node => node.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await submit();
    const [notice] = elements(draw(), node => node.props.role === 'alert');
    assert.equal(notice.props.children, labels.correction.uncertain);
    const [retryButton] = elements(draw(), node => node.type === Button && node.props.type === 'submit');
    assert.equal(retryButton.props.children, labels.actions.retry);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].reason, 'Review my withholding.');
    assert.match(attempts[0].requestId, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);

    const retry = submit();
    assert.deepEqual(attempts, [attempts[0], attempts[0]]);
    current = false;
    delayed.resolve({ recordedAt: sentAt, matchesCurrent: true });
    await retry;
    assert.deepEqual(refreshes, []);
  });

  test('an admitted Send retains its exact receipt link before and after return review', () => {
    const confirmation = { id: submissionId, taxFilingCaseId: caseA, sentAt };
    const pending = projectDashboardSentSubmission({ confirmation, receivedFileCount: 2, taxYear: 2026 });
    assert.deepEqual(pending, {
      taxYear: 2026, nextAction: 'wait', receivedFileCount: 2,
      savedSubmission: { sentAt, matchesCurrentPackage: true, receiptHref },
      returnReview: { state: 'sent' }, actions: [], filingUpdates: [],
    });
    const review = { ...authorizedReturn, taxYear: 2026 };
    const approved = projectDashboardReviewedCase({ review, submission: confirmation, receivedFileCount: 2 });
    assert.deepEqual(approved.savedSubmission, pending.savedSubmission);
    assert.equal(projection.isClientCaseViewRecord(pending), true);
    assert.equal(projection.isClientCaseViewRecord(approved), true);
    assert.equal(projectDashboardReviewedCase({ review, submission: { ...confirmation, taxFilingCaseId: artifactVersionId },
      receivedFileCount: 2 }).savedSubmission.receiptHref, null);
    for (const locale of ['en', 'sw']) {
      const { html, labels } = render(pending, locale);
      assert.ok(html.includes(labels.state.sent.title));
      assert.deepEqual(hrefs(html), [`/${locale}${receiptHref}`]);
    }
  });

  test('an empty draft list uses the admitted Send and a failed receipt lookup never claims Not started', async () => {
    const expected = fixtures.confirmed([]);
    const sentSubmission = {
      viewerUserId: fixtures.userId, taxYear: 2026, receivedFileCount: 1,
      confirmation: { id: submissionId, taxFilingCaseId: caseA, revision: 2, sentAt },
    };
    const server = dashboardServerFixture(expected, { sentSubmission });
    const first = await server.read();
    assert.equal(first.caseView.returnReview.state, 'sent');
    assert.deepEqual(first.caseView.savedSubmission, { sentAt, matchesCurrentPackage: true, receiptHref });
    assert.deepEqual(server.projections, ['drafts', 'sentSubmission', 'profile']);
    assert.deepEqual(server.finalChecks, [1]);
    assert.equal(server.attempts, 1);
    assert.deepEqual(await server.read(), first);
    assert.equal(server.attempts, 2);

    const failed = dashboardServerFixture(expected, { receiptFailure: true });
    assert.deepEqual(await failed.read(), { ...expected, drafts: null });
    assert.deepEqual(failed.projections, ['drafts', 'sentSubmission', 'drafts', 'profile']);
    assert.deepEqual(failed.rollbacks, [1]);
  });

  test('Dashboard hands the named payer the exact ordinary Send receipt without publishing the preparation quote', async () => {
    const admitted = fixtures.confirmed([]);
    const { viewer } = admitted.profile;
    const confirmation = { id: submissionId, taxFilingCaseId: caseA, revision: 2, sentAt, mode: 'ordinary' };
    const receipt = { viewerUserId: viewer.userId, receivedFileCount: 2, confirmation };
    const server = dashboardServerFixture(admitted, { sentSubmission: { ...receipt, taxYear: 2026,
      quote: { id: artifactVersionId, amountCents: 15_000, termsText: 'Private fictional terms' } } });
    const { caseView, profile } = await server.read();
    assert.deepEqual(profile.viewer, viewer);
    assert.deepEqual(server.finalChecks, [1]);
    assert.deepEqual(server.projections, ['drafts', 'sentSubmission', 'profile']);
    assert.deepEqual(caseView.returnReview, { state: 'sent' });
    assert.deepEqual(caseView.actions, []);
    assert.doesNotMatch(JSON.stringify(caseView), /quote|amountCents|termsText|checkout|Private fictional terms/u);

    const requests = [];
    const load = fixtures.load(async (path, request) => {
      assert.equal(path, '/api/account/intake');
      assert.equal(request.credentials, 'same-origin');
      requests.push(JSON.parse(request.body));
      return globalThis.Response.json({ data: receipt });
    });
    const { readClientCasePath, readIntakeReceiptSelection } = load('tax-filing-cases/client-routes');
    const { readIntakeSubmissionReceipt } = load('client-account/intake-client');
    const selected = new URL(caseView.savedSubmission.receiptHref, 'https://dashboard.example.invalid');
    const route = readClientCasePath(selected.pathname);
    const link = readIntakeReceiptSelection(selected.searchParams);
    assert.equal(route.page, 'intake');
    assert.equal(link.valid, true);
    assert.deepEqual(await readIntakeSubmissionReceipt({ taxFilingCaseId: route.caseId, submissionId: link.receiptId },
      new globalThis.AbortController().signal), receipt);
    assert.deepEqual(requests, [{ operation: 'read-submission-receipt', input: { taxFilingCaseId: caseA, submissionId } }]);

    const noOwnReceipt = dashboardServerFixture(admitted);
    assert.equal((await noOwnReceipt.read()).caseView, undefined);
  });

  test('practice authorization carries only the admitted case and return version from an approved pilot review', () => {
    const reviewedCase = { review: { ...authorizedReturn, taxYear: 2026 }, submission: { sentAt }, receivedFileCount: 2 };
    const expected = { taxFilingCaseId: caseA, returnVersionId, reviewRevision: 3 };
    assert.equal(projectDashboardReviewedCase(reviewedCase).returnReview.practiceAuthorization, undefined);

    const admitted = projectDashboardReviewedCase(reviewedCase, { practiceAuthorizationEnabled: true });
    assert.deepEqual(admitted.returnReview.practiceAuthorization, expected);
    assert.equal(projection.isClientCaseViewRecord(admitted), true);
    assert.equal(projection.isClientCaseViewRecord({
      ...admitted,
      returnReview: { ...admitted.returnReview, practiceAuthorization: { ...expected, signerGrantId: 'unsafe-extra-field' } },
    }), false);
    const changed = projectDashboardReviewedCase({ ...reviewedCase, review: { ...reviewedCase.review, phase: 'changes-requested' } },
      { practiceAuthorizationEnabled: true });
    assert.deepEqual(changed.returnReview, { state: 'changed' });
    assert.equal(projection.isClientCaseViewRecord({
      ...changed, returnReview: { ...changed.returnReview, practiceAuthorization: expected },
    }), false);
  });

  test('the approved pilot case offers a disclosure before loading practice authorization', () => {
    const reviewedCase = { review: { ...authorizedReturn, taxYear: 2026 }, submission: { sentAt }, receivedFileCount: 2 };
    const admitted = projectDashboardReviewedCase(reviewedCase, { practiceAuthorizationEnabled: true });
    const viewer = fixtures.confirmed([]).profile.viewer;
    for (const locale of ['en', 'sw']) {
      const { tree, html, labels } = render(admitted, locale, undefined, viewer);
      const [disclosure] = elements(tree, node => node.props.binding === admitted.returnReview.practiceAuthorization);
      const [nextPanel] = elements(tree, node => node.props.className === 'dashboard-case-next');
      assert.equal(elements(nextPanel, node => node === disclosure).length, 1);
      assert.equal(disclosure.props.viewer, viewer);
      assert.equal(disclosure.props.locale, locale);
      assert.ok(html.includes(`<summary>${labels.practiceAuthorization}</summary>`));
      assert.equal(html.includes('client-practice-authorization-panel'), false);
      assert.equal(render(admitted, locale).html.includes(labels.practiceAuthorization), false);
      assert.equal(render(projectDashboardReviewedCase(reviewedCase), locale, undefined, viewer)
        .html.includes(labels.practiceAuthorization), false);
      try {
        practiceOpen = false;
        disclosure.type(disclosure.props).props.onToggle({ currentTarget: { open: true } });
        const opened = disclosure.type(disclosure.props);
        const [panel] = elements(opened, node => node.type === 'client-practice-authorization-panel');
        assert.equal(panel.props.viewerUserId, viewer.userId);
        assert.equal(panel.props.viewerSessionId, viewer.sessionId);
        assert.deepEqual(panel.props.binding, admitted.returnReview.practiceAuthorization);
        assert.equal(panel.props.locale, locale);
        const progress = () => elements(disclosure.type(disclosure.props), node => node.type.name === 'PracticeSigningProgress')[0];
        for (const step of ['review', 'verify', 'sign', 'waiting-spouse', 'waiting-officer', 'complete']) {
          panel.props.onSigningStepChange({ ...panel.props.binding, step });
          const current = progress();
          assert.ok(renderToStaticMarkup(current.type(current.props)).includes(labels.practiceSigningStep[step]));
        }
        for (const wrong of [
          { taxFilingCaseId: fixtures.caseB }, { returnVersionId: submissionId }, { reviewRevision: 1 },
        ]) {
          panel.props.onSigningStepChange({ ...panel.props.binding, step: 'waiting-spouse', ...wrong });
          assert.equal(progress().props.step, null);
        }
        panel.props.onSigningStepChange({ ...panel.props.binding, step: 'waiting-officer' });
        panel.props.onSigningStepChange(null);
        assert.equal(progress().props.step, null);
        opened.props.onToggle({ currentTarget: { open: false } });
        assert.equal(elements(disclosure.type(disclosure.props), node => node.type === 'client-practice-authorization-panel').length, 0);
      } finally { practiceOpen = undefined; practiceStep = undefined; }
    }
  });

  test('the exact practice invitation shows only the admitted current signing step and clears it on concealment', async t => {
    const { controller } = fixture(t, { drafts: [] });
    const { ClientDashboard, elements, setSearch } = await dashboardView(controller, 'en');
    const binding = { taxFilingCaseId: caseA, returnVersionId, reviewRevision: 3 };
    setSearch(`practiceReturn=${caseA}&returnVersionId=${returnVersionId}&reviewRevision=3`);
    const entry = () => elements(ClientDashboard(), node => node.props.binding && node.props.viewer)[0];
    assert.equal(entry(), undefined);
    await ready(controller);
    const admitted = entry();
    assert.deepEqual(admitted.props.binding, binding);
    const mount = () => admitted.type(admitted.props);
    const [panel] = elements(mount(), node => node.type === 'client-practice-authorization-panel');
    const progress = () => elements(mount(), node => node.type === 'practice-signing-progress')[0].props.step;
    assert.equal(progress(), null);
    panel.props.onSigningStepChange({ ...binding, step: 'waiting-spouse' });
    assert.equal(progress(), 'waiting-spouse');
    panel.props.onSigningStepChange({ ...binding, returnVersionId: submissionId, step: 'complete' });
    assert.equal(progress(), null);
    panel.props.onSigningStepChange({ ...binding, step: 'waiting-officer' });
    assert.equal(progress(), 'waiting-officer');
    setSearch(`practiceReturn=${caseA}&returnVersionId=${returnVersionId}&reviewRevision=4`);
    assert.notEqual(entry().key, admitted.key);
    controller.session.conceal();
    assert.equal(entry(), undefined);
  });

  test('the current page request is the only replacement link and uses the exact local Intake route', () => {
    const admission = { taxYear: 2026, viewerUserId: fixtures.userId, replacementEnabled: true };
    const request = { viewerUserId: fixtures.userId, taxFilingCaseId: caseA, replacementRequestId: artifactVersionId, status: 'requested' };
    const destination = `${casePath}/intake?replacementRequestId=${artifactVersionId}`;
    for (const status of ['requested', 'received']) {
      const record = projectDashboardRequestedPage({ ...request, status }, admission);
      for (const locale of ['en', 'sw']) {
        const { html, labels } = render(record, locale);
        assert.deepEqual(hrefs(html), [`/${locale}${destination}`]);
        assert.ok(html.includes(labels.openReplacement));
        assert.equal(html.includes(labels.openCopy) || html.includes(labels.submissionReceipt), false);
      }
    }
    assert.equal(projectDashboardRequestedPage(request, { ...admission, replacementEnabled: false }), null);
    for (const inactive of [null, { ...request, status: 'sent' }, { ...request, viewerUserId: 'another-user' },
      { ...request, replacementRequestId: 'current' }, { ...request, taxFilingCaseId: 'wrong-case' }]) {
      assert.equal(projectDashboardRequestedPage(inactive, admission), null);
    }
    const record = projectDashboardRequestedPage(request, admission);
    for (const href of [destination.replace(artifactVersionId, 'current'), `${destination}&extra=1`, '/dashboard/intake']) {
      const changed = { ...record, actions: [{ kind: 'correct', href }] };
      assert.equal(projection.isClientCaseViewRecord(changed), false);
      assert.deepEqual(hrefs(render(changed).html), []);
    }
  });

  test('Dashboard reads a current requested page on its admitted connection only with replacement and document safety enabled', async () => {
    const expected = fixtures.confirmed([]);
    const requestedPage = { viewerUserId: fixtures.userId, taxFilingCaseId: caseA,
      replacementRequestId: artifactVersionId, status: 'requested' };
    const server = dashboardServerFixture(expected, { requestedPage });
    const active = await server.read();
    assert.deepEqual(server.projections, ['drafts', 'requestedPage', 'profile']);
    assert.equal(server.attempts, 1);
    assert.equal(active.caseView.returnReview.state, 'replacement');
    assert.deepEqual(active.caseView.actions, [{ kind: 'correct', href: `${casePath}/intake?replacementRequestId=${artifactVersionId}` }]);
    assert.deepEqual(Object.keys(active.caseView.actions[0]), ['kind', 'href']);

    const off = dashboardServerFixture(expected, { requestedPage, replacementOff: true });
    assert.deepEqual(await off.read(), expected);
    assert.equal(off.replacementRuntimeReads, 0);

    const withDraft = fixtures.confirmed([fixtures.draft(fixtures.caseB, 1)]);
    const openDraft = dashboardServerFixture(withDraft, { requestedPage });
    assert.deepEqual(await openDraft.read(), withDraft);
    assert.equal(openDraft.replacementRuntimeReads, 0);

    const failedDrafts = dashboardServerFixture(expected, { requestedPage, draftFailure: true });
    assert.deepEqual(await failedDrafts.read(), { ...expected, drafts: null });
    assert.equal(failedDrafts.replacementRuntimeReads, 0);

    for (const replacementRuntime of [
      { configuration: { caseIds: [caseA] }, guided: {}, documentSafety: {} },
      { configuration: { caseIds: [caseA], replacementReceipts: true }, guided: {} },
    ]) {
      const disabled = dashboardServerFixture(expected, { requestedPage, replacementRuntime });
      assert.deepEqual(await disabled.read(), expected);
      assert.deepEqual(disabled.projections, ['drafts', 'sentSubmission', 'profile']);
    }

    const noRequest = dashboardServerFixture(expected, { replacementRuntime: {
      configuration: { caseIds: [caseA], replacementReceipts: true }, guided: {}, documentSafety: {},
    } });
    assert.deepEqual(await noRequest.read(), expected);
    assert.deepEqual(noRequest.projections, ['drafts', 'requestedPage', 'sentSubmission', 'profile']);

    const locked = { ...expected.session, state: 'locked', reason: 'SESSION_LOCKED' };
    const concealed = dashboardServerFixture(expected, { requestedPage, initialLock: locked });
    assert.deepEqual(await concealed.read(), { session: locked, profile: null, drafts: null, staffAccess: false });
    assert.equal(concealed.replacementRuntimeReads, 0);
  });

  test('a failed optional replacement read rolls back before serving the admitted reviewed return', async () => {
    const expected = fixtures.confirmed([]);
    const reviewedCase = { review: { ...authorizedReturn, taxYear: 2026 }, submission: { sentAt }, receivedFileCount: 2 };
    const server = dashboardServerFixture(expected, { reviewedCase, replacementFailure: true, requestedPage: {
      viewerUserId: fixtures.userId, taxFilingCaseId: caseA, replacementRequestId: artifactVersionId, status: 'requested',
    } });
    const result = await server.read();
    assert.deepEqual(server.projections, ['drafts', 'requestedPage', 'drafts', 'caseView', 'profile']);
    assert.deepEqual(server.rollbacks, [1]);
    assert.equal(result.caseView.returnReview.protectedCopyHref, copyHref);
  });

  test('Dashboard projects the current confirmed case on its admitted transaction and drops a failed optional view', async () => {
    const expected = fixtures.confirmed([]);
    const review = { ...authorizedReturn, taxYear: 2026 };
    const reviewedCase = { review, submission: { sentAt }, receivedFileCount: 2, filingSummary };
    const server = dashboardServerFixture(expected, { reviewedCase });
    const admitted = await server.read();
    assert.deepEqual(server.projections, ['drafts', 'caseView', 'profile']);
    assert.equal(server.attempts, 1);
    assert.equal(admitted.caseView.returnReview.protectedCopyHref, copyHref);
    assert.deepEqual(admitted.caseView.savedSubmission, { sentAt, matchesCurrentPackage: true, receiptHref: null });
    assert.deepEqual(admitted.caseView.returnReview.practiceAuthorization, { taxFilingCaseId: caseA, returnVersionId, reviewRevision: 3 });
    assert.equal(admitted.caseView.returnReview.practiceNextSteps, undefined);
    assert.equal(admitted.caseView.filingMode, 'practice');
    assert.deepEqual(admitted.caseView.filingUpdates, [
      { jurisdiction: 'federal', status: 'accepted' },
      { jurisdiction: 'state', stateName: 'California', status: 'rejected', needsCorrection: true },
    ]);
    assert.equal(JSON.stringify(admitted.caseView).includes('private-digest'), false);

    let response = admitted;
    const client = fixtures.loadClient(async () => globalThis.Response.json(response));
    assert.deepEqual(await client.read(new globalThis.AbortController().signal), admitted);
    for (response of [
      { ...admitted, caseView: { ...admitted.caseView, returnReview: { state: 'ready' } } },
      { ...admitted, caseView: { ...admitted.caseView, filingMode: 'live' } },
      { ...admitted, session: { ...admitted.session, state: 'locked', reason: 'SESSION_LOCKED' }, profile: null, drafts: null },
    ]) await assert.rejects(client.read(new globalThis.AbortController().signal));

    const failed = dashboardServerFixture(expected, { reviewedCase, caseFailure: true });
    assert.deepEqual(await failed.read(), expected);
    assert.deepEqual(failed.projections, ['drafts', 'caseView', 'drafts', 'sentSubmission', 'profile']);
    assert.deepEqual(failed.rollbacks, [1]);
  });

  test('approved federal refund, state amount due and agreed fee stay separate in both languages', () => {
    for (const locale of ['en', 'sw']) {
      const { tree, html, labels } = render(readyRecord(), locale);
      const [scene] = elements(tree, node => node.props.className === 'dashboard-window-scene');
      assert.ok(renderToStaticMarkup(scene).includes('data-window-artwork="review"'));
      const [panel] = elements(tree, node => node.props.className?.includes('dashboard-window-panel'));
      assert.ok(renderToStaticMarkup(panel).includes(labels.state.ready.title));
      assert.ok(renderToStaticMarkup(panel).includes(labels.actions.review));
      assert.equal(renderToStaticMarkup(panel).includes('data-window-artwork='), false);
      const results = elements(tree, node => node.props.className === 'dashboard-result').map(renderToStaticMarkup);
      const format = cents => new Intl.NumberFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
        style: 'currency', currency: 'USD', minimumFractionDigits: 2,
      }).format(cents / 100);
      assert.equal(results.length, 2);
      assert.ok(results[0].includes(labels.federal) && results[0].includes(format(90_000)) && results[0].includes(labels.refund));
      assert.equal(results[0].includes(format(12_500)), false);
      assert.ok(results[1].includes('California') && results[1].includes(format(12_500)) && results[1].includes(labels.due));
      assert.equal(results[1].includes(format(90_000)), false);
      const [fee] = elements(tree, node => node.props.className === 'dashboard-preparation-fee').map(renderToStaticMarkup);
      assert.ok(fee.includes(labels.preparationFee) && fee.includes(format(25_000)) && fee.includes(labels.feesBody));
      assert.equal(fee.includes(format(90_000)) || fee.includes(format(12_500)), false);
      assert.equal(html.includes(format(77_500)) || html.includes(format(52_500)), false);
      assert.ok(hrefs(html).includes(copyHref));
      assert.equal(elements(tree, node => node.props['data-filing-scope'] === 'current-unavailable').length, 2);
      assert.ok(html.includes(labels.filingVersion.unavailable));
      assert.equal(elements(tree, node => node.props.className?.includes('dashboard-submission-receipt')).length, 0);
    }
  });

  test('practice next steps show the matching jurisdiction and a static fee preview in both languages', async () => {
    const expected = fixtures.confirmed([]);
    const review = { ...authorizedReturn, taxYear: 2026 };
    const submission = { id: submissionId, taxFilingCaseId: caseA, sentAt };
    const server = dashboardServerFixture(expected, {
      reviewedCase: { review, submission, receivedFileCount: 2 }, practiceNextStepsEnabled: true,
    });
    const { caseView } = await server.read();
    assert.deepEqual(server.projections, ['drafts', 'caseView', 'profile']);
    assert.equal(caseView.returnReview.practiceNextSteps, true);
    assert.equal(projection.isClientCaseViewRecord(caseView), true);

    for (const locale of ['en', 'sw']) {
      const { tree, html, labels } = render(caseView, locale);
      const copy = labels.practiceNextSteps;
      const [federal, state] = elements(tree, node => node.props.className === 'dashboard-result').map(renderToStaticMarkup);
      assert.ok(federal.includes(copy.refund));
      assert.ok(state.includes(copy.stateDue));
      assert.equal(federal.includes(copy.stateDue) || state.includes(copy.refund) || html.includes(copy.federalDue), false);
      assert.ok(html.includes(labels.sample));
      const [fee] = elements(tree, node => node.props.className === 'dashboard-preparation-fee');
      const [preview] = elements(fee, node => node.props.className === 'dashboard-fee-preview').map(renderToStaticMarkup);
      assert.ok(preview.includes(copy.feePreview) && preview.includes(copy.feePreviewBody));
      assert.doesNotMatch(preview, /<(?:a|button|form|input)\b/u);
      assert.deepEqual(hrefs(html).sort(), [`/${locale}${receiptHref}`, '#dashboard-results-heading', copyHref].sort());

      const refundOnly = projectDashboardReviewedCase({ review: { ...review, published: { ...review.published,
        results: [review.published.results[0]], agreedPreparationFeeCents: null } }, submission, receivedFileCount: 2 },
      { practiceNextStepsEnabled: true });
      const simple = render(refundOnly, locale).html;
      assert.ok(simple.includes(copy.refund));
      assert.equal(simple.includes(copy.stateDue) || simple.includes(copy.federalDue) || simple.includes(copy.feePreview), false);

      const federalDue = { ...caseView, returnReview: { ...caseView.returnReview, results: [
        { jurisdiction: 'federal', outcome: 'due', amountCents: 12_500 },
      ] } };
      assert.ok(render(federalDue, locale).html.includes(copy.federalDue));
    }
  });

  test('practice next steps withhold payment cues for unavailable figures, fees and approvals', () => {
    const review = { ...authorizedReturn, taxYear: 2026 };
    const submission = { id: submissionId, taxFilingCaseId: caseA, sentAt };
    const project = current => projectDashboardReviewedCase({ review: current, submission, receivedFileCount: 2 },
      { practiceNextStepsEnabled: true });
    const ready = project(review);
    for (const returnReview of [{ ...ready.returnReview, practiceNextSteps: false },
      { ...ready.returnReview, protectedCopyHref: null }, { state: 'changed', practiceNextSteps: true }]) {
      assert.equal(projection.isClientCaseViewRecord({ ...ready, returnReview }), false);
    }
    for (const update of [{ phase: 'changes-requested' }, { phase: 'declined' }, { published: null },
      { returnVersionId: 'stale' }, { filingReleased: true }]) {
      const record = project({ ...review, ...update });
      assert.equal(record.returnReview.practiceNextSteps, undefined);
      assert.doesNotMatch(render(record).html, /dashboard-result-next-step|dashboard-fee-preview/u);
    }
    for (const result of [{ outcome: 'unknown', amountCents: null }, { outcome: 'refund', amountCents: null },
      { outcome: 'even', amountCents: 0 }, { outcome: 'due', amountCents: 0 }]) {
      const record = project({ ...review, published: { ...review.published, results: [{ jurisdiction: 'federal', ...result }] } });
      const { html, labels } = render(record);
      assert.doesNotMatch(html, /dashboard-result-next-step|dashboard-fee-preview/u);
      assert.ok(html.includes(result.outcome === 'even' ? labels.even : labels.unknown));
    }
    const noFee = project({ ...review, published: { ...review.published, agreedPreparationFeeCents: 0 } });
    const { html, labels } = render(noFee);
    assert.ok(html.includes(labels.practiceNextSteps.stateDue));
    assert.doesNotMatch(html, /dashboard-fee-preview/u);

    const incomplete = project({ ...review, published: { ...review.published, results: [review.published.results[0],
      { jurisdiction: 'state', stateCode: 'CA', outcome: 'unknown', amountCents: null },
    ] } });
    const partial = render(incomplete).html;
    assert.ok(partial.includes(labels.practiceNextSteps.refund) && partial.includes(labels.unknown));
    assert.equal(partial.includes(labels.practiceNextSteps.stateDue), false);
    assert.doesNotMatch(partial, /dashboard-fee-preview/u);
  });

  test('customer return shows the approved copy and agreed fee without assuming filing or payment', () => {
    const submission = { id: submissionId, taxFilingCaseId: caseA, sentAt };
    for (const agreedPreparationFeeCents of [null, 0, 25_000]) {
      const review = { ...authorizedReturn, taxYear: 2026, published: { ...authorizedReturn.published,
        results: [{ jurisdiction: 'federal', outcome: 'even', amountCents: 0 }], agreedPreparationFeeCents } };
      const record = projectDashboardReviewedCase({ review, submission, receivedFileCount: 2, filingSummary },
        { customer: {}, practiceAuthorizationEnabled: true, practiceNextStepsEnabled: true });
      assert.equal(record.filingMode, 'customer');
      assert.deepEqual(record.filingUpdates, []);
      assert.equal(projection.isClientCaseViewRecord(record), true);
      assert.equal(record.returnReview.practiceAuthorization, undefined);
      assert.equal(record.returnReview.practiceNextSteps, undefined);
      for (const locale of ['en', 'sw']) {
        const { tree, html, labels } = render(record, locale);
        const [fee] = elements(tree, node => node.props.className === 'dashboard-preparation-fee').map(renderToStaticMarkup);
        const amount = agreedPreparationFeeCents === null ? labels.customer.noAgreedFee
          : new Intl.NumberFormat(locale === 'en' ? 'en-US' : 'sw-TZ', { style: 'currency', currency: 'USD' })
            .format(agreedPreparationFeeCents / 100);
        assert.ok(fee.includes(amount));
        assert.equal(fee.includes(labels.customer.feeStatusUnavailable), agreedPreparationFeeCents > 0);
        assert.ok(html.includes(labels.filingVersion.unavailable) && html.includes(labels.openCopy) && html.includes(labels.even));
        assert.equal(html.includes(labels.feesBody), agreedPreparationFeeCents !== null);
        assert.doesNotMatch(fee, /<(?:a|button|form|input)\b/u);
        assert.deepEqual(hrefs(html).sort(), [`/${locale}${receiptHref}`, '#dashboard-results-heading', copyHref].sort());
      }
    }
  });

  test('customer filing references require matching verified transmission and go only to that agency', () => {
    const review = { ...authorizedReturn, taxYear: 2026 };
    const submission = { id: submissionId, taxFilingCaseId: caseA, sentAt };
    const transmission = { returnVersionId, reviewRevision: 3, transmittedAt: sentAt };
    const jurisdictions = filingSummary.jurisdictions.map((entry, index) => ({
      ...entry, status: index === 0 ? 'ACCEPTED' : 'SUBMITTED', transmission, nextAction: 'none',
    }));
    const evidence = { taxFilingCaseId: caseA, source: 'verified-agency', jurisdictions };
    const project = (summary = evidence, current = review) => projectDashboardReviewedCase({
      review: current, submission, receivedFileCount: 2, filingSummary,
    }, { customer: { filingSummary: summary } });
    const record = project();
    const official = projection.officialFilingReferences;
    assert.equal(projection.isClientCaseViewRecord(record), true);
    for (const locale of ['en', 'sw']) {
      const { tree, labels, html } = render(record, locale);
      assert.equal(elements(tree, node => node.type === 'h1')[0].props.children, labels.filingTitle);
      assert.equal(html.includes(labels.state.ready.body), false);
      const rows = elements(tree, node => node.props['data-filing-status']);
      assert.deepEqual(rows.map(row => row.props['data-filing-status']), ['accepted', 'pending']);
      const results = elements(tree, node => node.props.className === 'dashboard-result');
      assert.deepEqual(results.map(result => elements(result, node => node.props['data-filing-scope'] === 'current')[0].props['data-filing-status']),
        ['accepted', 'pending']);
      assert.equal(elements(tree, node => node.props['data-filing-scope'] === 'history').length, 0);
      for (const [row, key] of [[rows[0], 'irsRefund'], [rows[1], 'californiaPayments']]) {
        const [link] = elements(row, node => node.type === 'a');
        assert.equal(link.props.href, official[key]);
        assert.equal(link.props.children, labels.customer.official[key]);
        assert.equal(link.props.referrerPolicy, 'no-referrer');
        assert.equal(new URL(link.props.href).search, '');
      }
      assert.ok(hrefs(html).includes(copyHref));
      assert.doesNotMatch(html, /dashboard-fee-preview|practice-authorization-panel/u);
    }
    assert.equal(JSON.stringify(record).includes('transmittedAt'), false);
    assert.equal(projection.isClientCaseViewRecord({ ...record, filingMode: 'practice' }), false);
    assert.equal(projection.isClientCaseViewRecord({ ...record, filingUpdates: [{ ...record.filingUpdates[0],
      officialReference: 'https://example.invalid/pay' }] }), false);
    for (const invalid of [
      { ...record.filingUpdates[0], resultIndex: 1 },
      { ...record.filingUpdates[0], earlierVersion: true },
      { ...record.filingUpdates[0], officialReference: 'irsPayments' },
    ]) assert.equal(projection.isClientCaseViewRecord({ ...record, filingUpdates: [invalid] }), false);
    assert.equal(projection.isClientCaseViewRecord({ ...record, filingUpdates: [record.filingUpdates[0], record.filingUpdates[0]] }), false);
    assert.deepEqual(project({ ...evidence, taxFilingCaseId: fixtures.caseB }).filingUpdates, []);
    assert.deepEqual(project({ ...evidence, source: 'practice' }).filingUpdates, []);

    const absentEvidence = project({ ...evidence, jurisdictions: [{ ...jurisdictions[0], transmission: null }] });
    assert.deepEqual(absentEvidence.filingUpdates, [{ jurisdiction: 'federal', status: 'unknown' }]);
    for (const override of [{ status: 'REJECTED_RETRYABLE' }, { status: 'VALIDATION_FAILED', transmission: null },
      { transmission: { ...transmission, reviewRevision: 2 } },
      { transmission: { ...transmission, returnVersionId: submissionId } }]) {
      const changed = project({ ...evidence, jurisdictions: [{ ...jurisdictions[0], ...override }] });
      assert.equal(changed.filingUpdates[0].officialReference, undefined);
    }
    const stale = project(evidence, { ...review, phase: 'changes-requested' });
    assert.equal(stale.filingUpdates[0].status, 'accepted');
    assert.ok(stale.filingUpdates.every(row => row.officialReference === undefined));
    assert.equal(hrefs(render(stale).html).includes(copyHref), false);
    const notTransmitted = project({ ...evidence, jurisdictions: [{ ...jurisdictions[0], status: 'VALIDATION_FAILED',
      nextAction: 'staff-correction', approval: { returnVersionId, reviewRevision: 3 }, transmission: null }] });
    assert.deepEqual(notTransmitted.filingUpdates, [{ jurisdiction: 'federal', status: 'notFiled', needsCorrection: true,
      resultIndex: 0, nextAction: 'staff-correction' }]);
    const conflict = project({ ...evidence, jurisdictions: [{ ...jurisdictions[0],
      approval: { returnVersionId, reviewRevision: 2 } }] });
    assert.equal(conflict.filingUpdates[0].resultIndex, undefined);
    assert.equal(conflict.filingUpdates[0].officialReference, undefined);

    const alternate = (results, summary = evidence) => project(summary, { ...review, published: { ...review.published, results } });
    const flipped = alternate([{ jurisdiction: 'federal', outcome: 'due', amountCents: 100 },
      { jurisdiction: 'state', stateCode: 'CA', outcome: 'refund', amountCents: 200 }]);
    assert.deepEqual(flipped.filingUpdates.map(row => row.officialReference), ['irsPayments', 'californiaRefund']);
    const unsupported = alternate([{ jurisdiction: 'federal', outcome: 'unknown', amountCents: null },
      { jurisdiction: 'state', stateCode: 'NY', outcome: 'refund', amountCents: 200 }], { ...evidence, jurisdictions: [jurisdictions[0],
      { ...jurisdictions[1], jurisdiction: { kind: 'state', stateCode: 'NY' } }] });
    assert.ok(unsupported.filingUpdates.every(row => row.officialReference === undefined));
  });

  function customerCaseWithVerifiedEvidence() {
    const transmission = { returnVersionId, reviewRevision: 3, transmittedAt: sentAt };
    return {
      review: { ...authorizedReturn, taxYear: 2026, filingReleased: true },
      submission: { id: submissionId, taxFilingCaseId: caseA, sentAt },
      receivedFileCount: 2,
      verifiedFiling: { source: 'verified-agency', taxFilingCaseId: caseA,
        jurisdictions: [{ ...filingSummary.jurisdictions[0], transmission, providerTransmissionId: 'private-transmission-reference' },
          { ...filingSummary.jurisdictions[1], transmission }] },
      preparationFee: { amountCents: 25_000, currency: 'USD', status: 'settled', providerInvoiceRef: 'private-invoice-reference' },
    };
  }

  test('restricted customer evidence includes only admitted filing and fee status in the Dashboard response', async () => {
    const server = dashboardServerFixture(fixtures.confirmed([]), { deployedReview: true, reviewedCase: customerCaseWithVerifiedEvidence() });
    const { caseView } = await server.read();
    assert.deepEqual(server.projections, ['drafts', 'caseView', 'profile']);
    assert.deepEqual(server.finalChecks, [1]);
    assert.equal(projection.isClientCaseViewRecord(caseView), true);
    assert.equal(caseView.returnReview.feePaymentStatus, 'settled');
    assert.equal(caseView.returnReview.agreedPreparationFeeCents, 25_000);
    assert.deepEqual(caseView.filingUpdates, [
      { jurisdiction: 'federal', status: 'accepted', resultIndex: 0, officialReference: 'irsRefund' },
      { jurisdiction: 'state', stateName: 'California', status: 'rejected', needsCorrection: true, resultIndex: 1, nextAction: 'staff-correction' },
    ]);
    assert.doesNotMatch(JSON.stringify(caseView), /private-transmission-reference|private-invoice-reference|transmittedAt/u);
    for (const locale of ['en', 'sw']) {
      const { html, labels } = render(caseView, locale);
      assert.ok(html.includes(labels.customer.feeStatus.settled));
      assert.ok(html.includes(labels.actionBody.followUp));
      assert.equal(html.includes(labels.correction.followUp), false);
      assert.ok(hrefs(html).includes(copyHref));
      assert.doesNotMatch(html, /dashboard-fee-preview/u);
    }
  });

  test('restricted customer evidence preserves earlier filing history without applying it or the old invoice to a new approval', async () => {
    const previous = customerCaseWithVerifiedEvidence();
    const server = dashboardServerFixture(fixtures.confirmed([]), { deployedReview: true, reviewedCase: {
      ...previous, review: { ...previous.review, returnVersionId: fixtures.caseB, reviewRevision: 5 }, preparationFee: undefined,
    } });
    const { caseView } = await server.read();
    assert.equal(projection.isClientCaseViewRecord(caseView), true);
    assert.equal(caseView.returnReview.agreedPreparationFeeCents, previous.preparationFee.amountCents);
    assert.equal(caseView.returnReview.feePaymentStatus, undefined);
    assert.equal(caseView.filingUpdates[0].status, 'accepted');
    assert.ok(caseView.filingUpdates.every(update => !update.officialReference && update.earlierVersion && update.resultIndex === undefined));
    assert.equal(caseView.nextAction, 'review');
    for (const locale of ['en', 'sw']) {
      const { html, labels, tree } = render(caseView, locale);
      assert.ok(html.includes(labels.customer.feeStatusUnavailable));
      assert.equal(elements(tree, node => node.props['data-filing-scope'] === 'current').length, 0);
      assert.equal(elements(tree, node => node.props['data-filing-scope'] === 'current-unavailable').length, 2);
      assert.equal(elements(tree, node => node.props['data-filing-scope'] === 'history').length, 2);
      assert.ok(html.includes(labels.filingVersion.earlier));
      assert.ok(hrefs(html).some(href => href.includes(`returnVersionId=${fixtures.caseB}&reviewRevision=5`)));
      assert.equal(hrefs(html).includes(copyHref), false);
    }
  });

  test('office fee destination resolver keeps admitted invoices separate and refuses withdrawn checkout proof', async () => {
    const orm = require('drizzle-orm');
    const pg = require('drizzle-orm/pg-core');
    const columns = ['id', 'kind', 'action', 'previousId', 'agreementId', 'invoiceId', 'providerAccountId', 'providerInvoiceRef',
      'providerEvidenceRef', 'amountCents', 'currency', 'status', 'occurredAt', 'verifiedAt', 'checkoutOrigin', 'checkoutLocator', 'checkoutExpiresAt'];
    const evidence = pg.pgTable('fee_evidence', Object.fromEntries(columns.map(name => [name, pg.text(name)])));
    const loadFee = await compileSource('server/tax-filing-cases/preparation-fee.ts');
    const now = new Date('2026-12-14T20:00:00Z');
    const { resolveOfficeCheckoutFromEvidence } = loadFee({
      'server-only': {}, 'better-auth/api': {}, 'drizzle-orm': orm, 'drizzle-orm/pg-core': pg,
      '../../database/authentication': {}, '../../database/tax-filing-case-preparation-fee': { preparationFeeEvidence: evidence },
      '../../database/tax-filing-cases': {}, '../authentication/account-session-policy': {}, '../authentication/session-access': {},
      '../staff-session/policy-selection': {}, '../staff-workspace/access': { databaseNow: async () => now },
      './reviewed-return': {}, './transactions': {},
    });
    const providerAccountId = 'fictional-merchant';
    const checkoutOrigin = 'https://checkout.fixture.invalid';
    const issuedAt = new Date('2026-12-14T18:00:00Z');
    const verifiedAt = new Date('2026-12-14T19:00:00Z');
    const checkoutExpiresAt = new Date('2026-12-14T21:00:00Z');
    const payers = ['first', 'second'].map((name, index) => {
      const binding = { providerAccountId, invoiceId: `${name}-invoice`, agreementId: `${name}-agreement`,
        providerInvoiceRef: `${name}-provider-invoice`, amountCents: (index + 1) * 15_000, currency: 'USD' };
      const proof = { id: `${name}-proof`, action: 'verify', verifiedAt, checkoutOrigin, checkoutLocator: `${name}-locator`,
        checkoutExpiresAt, amountCents: binding.amountCents, currency: binding.currency };
      const selection = { ...binding, checkoutEvidenceId: proof.id, checkoutLocator: proof.checkoutLocator };
      const destination = { ...selection, checkoutUrl: `${checkoutOrigin}/${name}-checkout` };
      return { source: { ...binding, issuedAt }, proof, selection, destination };
    });
    const builder = new pg.QueryBuilder();
    const transaction = { select(selection) { return { from(table) {
      const query = builder.select(selection).from(table);
      if (table !== evidence) return query;
      return { where(predicate) { return { async limit(limit) {
        assert.equal(limit, 2);
        const { params } = query.where(predicate).toSQL();
        const owner = payers.find(({ source }) => source.invoiceId === params[2]);
        assert.ok(owner, 'The proof read selects one known fictional invoice');
        const { agreementId, invoiceId, providerInvoiceRef } = owner.source;
        assert.deepEqual(params, ['checkout', agreementId, invoiceId, providerAccountId, providerInvoiceRef]);
        return [owner.proof];
      } }; } };
    } }; } };
    const lookups = [];
    let requestedDestination;
    const policy = { providerAccountId, checkoutOrigin, async readDestination(connection, selection) {
      assert.equal(connection, transaction);
      lookups.push(selection);
      const owner = payers.find(payer => payer.selection.checkoutEvidenceId === selection.checkoutEvidenceId);
      assert.deepEqual(selection, owner.selection);
      return requestedDestination === undefined ? owner.destination : requestedDestination;
    } };

    for (const { source, destination } of payers) {
      assert.deepEqual(await resolveOfficeCheckoutFromEvidence(transaction, source, policy), { href: destination.checkoutUrl, expiresAt: checkoutExpiresAt });
    }
    const [firstPayer, secondPayer] = payers;
    for (const destination of [secondPayer.destination, null,
      { ...firstPayer.destination, checkoutEvidenceId: 'older-proof' },
      { ...firstPayer.destination, amountCents: secondPayer.source.amountCents },
      { ...firstPayer.destination, checkoutUrl: `${checkoutOrigin}/old/../first-checkout` },
      { ...firstPayer.destination, checkoutUrl: 'https://different.fixture.invalid/checkout' }]) {
      requestedDestination = destination;
      assert.equal(await resolveOfficeCheckoutFromEvidence(transaction, firstPayer.source, policy), null);
    }
    requestedDestination = undefined;
    firstPayer.proof.checkoutExpiresAt = now;
    assert.equal(await resolveOfficeCheckoutFromEvidence(transaction, firstPayer.source, policy), null);
    firstPayer.proof.action = 'withdraw';
    firstPayer.proof.verifiedAt = null;
    const previousLookups = lookups.length;
    assert.equal(await resolveOfficeCheckoutFromEvidence(transaction, firstPayer.source, policy), null);
    assert.equal(await resolveOfficeCheckoutFromEvidence(transaction, { ...secondPayer.source, providerAccountId: 'wrong-merchant' }, policy), null);
    assert.equal(lookups.length, previousLookups);
    assert.deepEqual(await resolveOfficeCheckoutFromEvidence(transaction, secondPayer.source, policy),
      { href: secondPayer.destination.checkoutUrl, expiresAt: checkoutExpiresAt });
  });

  async function officeCheckoutFixture() {
    const orm = require('drizzle-orm');
    const pg = require('drizzle-orm/pg-core');
    const { drizzle } = require('drizzle-orm/pg-proxy');
    const auth = require('better-auth/api');
    const loadFixture = fixtures.load();
    const residence = loadFixture('client-account/residence-states');
    const files = ['configuration/authentication-access.ts', 'configuration/reviewed-return-deployment.ts',
      'lib/route-identifiers.ts', 'database/tax-filing-case-preparation-fee.ts', 'server/tax-filing-cases/transactions.ts',
      'server/tax-filing-cases/preparation-fee.ts', 'server/tax-filing-cases/request.ts', 'server/tax-filing-cases/reviewed-return-handler.ts',
      'server/tax-filing-cases/route-handler.ts', 'app/api/tax-filing-cases/reviewed-return/route.ts'];
    const [loadAuth, loadDeployment, loadIds, loadSchema, loadTransactions, loadFee, loadRequest, loadHandler, loadCaseRoute, loadRoute] =
      await Promise.all(files.map(compileSource));
    const identifiers = loadIds({});
    const id = index => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
    const origin = 'http://localhost:31337';
    const checkoutOrigin = 'https://checkout.fixture.invalid';
    const termsId = id(100), providerAccountId = id(101), termsText = 'Fictional preparation terms.';
    const issuedAt = '2026-12-14T18:00:00.000Z', verifiedAt = '2026-12-14T19:00:00.000Z';
    const checkoutExpiresAt = '2026-12-14T21:00:00.000Z', now = new Date('2026-12-14T20:00:00Z');
    const customers = [1, 2, 3].map(index => {
      const base = index * 10;
      const selection = { invoiceId: id(base + 3), agreementId: id(base + 4), checkoutEvidenceId: id(base + 5),
        providerAccountId, providerInvoiceRef: `invoice-${index}`, checkoutLocator: `locator-${index}`,
        amountCents: index * 15_000, currency: 'USD' };
      return { caseId: id(base), actor: { userId: id(base + 1), sessionId: `fictional-session-${index}` },
        returnVersionId: id(base + 2), scopeKey: index === 3 ? 'other-office' : 'fee-office',
        destination: { ...selection, checkoutUrl: `${checkoutOrigin}/fictional-${index}` }, withdrawn: false };
    });
    const [first, second, otherOffice] = customers;
    const settings = JSON.stringify({ scopes: ['fee-office', 'other-office'].map(scopeKey => ({ scopeKey, taxYear: 2026, requiredStateCodes: [] })),
      storage: { bucket: 'fictional-return-bucket', expectedBucketOwner: '000000000000', region: 'us-east-2',
        kmsKeyArn: `arn:aws:kms:us-east-2:000000000000:key/${id(102)}` },
      officePreparationFee: { scopeKeys: ['fee-office'], termsId, providerAccountId, termsText, checkoutOrigin } });
    const deployment = loadDeployment({ '../features/client-account/residence-states.ts': residence });
    const validSettings = JSON.parse(settings);
    for (const fee of [{ scopeKeys: ['fee-office', 'fee-office'] }, { scopeKeys: ['unknown-office'] },
      { caseId: first.caseId, checkoutLinks: [] }]) {
      assert.equal(deployment.readReviewedReturnDeploymentProfile(JSON.stringify({ ...validSettings,
        officePreparationFee: { ...validSettings.officePreparationFee, ...fee } })), undefined);
    }
    const runtimeProcess = { env: { NODE_ENV: 'development', BETTER_AUTH_URL: origin, JAMBO_LOCAL_AUTH_ENABLED: 'true',
      JAMBO_REVIEWED_RETURN_DEPLOYMENT: settings } };

    const taxFilingCase = pg.pgTable('case_fixture', { id: pg.uuid('id'), createdByUserId: pg.text('created_by_user_id') });
    const taxFilingCaseClientAccess = pg.pgTable('payer_fixture', { userId: pg.text('user_id'), revision: pg.integer('revision'),
      taxFilingCaseId: pg.uuid('case_id'), revokedAt: pg.timestamp('revoked_at') });
    const caseSchema = { taxFilingCase, taxFilingCaseClientAccess };
    const feeSchema = loadSchema({ 'drizzle-orm': orm, 'drizzle-orm/pg-core': pg, './authentication': {},
      './tax-filing-cases': caseSchema, './tax-filing-case-reviewed-return': {} });
    const deny = () => { throw new auth.APIError('FORBIDDEN', { code: 'FORBIDDEN' }); };
    const changed = code => { throw new auth.APIError('CONFLICT', { code }); };
    const invalidInput = () => { throw new auth.APIError('BAD_REQUEST', { code: 'INVALID_REQUEST' }); };
    const documentModel = { accessDenied: deny, changed, invalidInput, uuid(value) {
      if (typeof value !== 'string' || !identifiers.isUuidV4(value)) invalidInput();
      return value;
    } };
    const transactions = loadTransactions({ 'server-only': {}, './document-model': documentModel, 'better-auth/api': auth,
      'drizzle-orm': orm, '../../database/authentication': {}, '../../database/tax-filing-cases': caseSchema,
      '../../database/staff-access': {}, '../authentication/current-session': {}, '../database': {} });
    const { sql } = orm;
    const dialect = new pg.PgDialect();
    const lookupIds = [], finalChecks = [];
    const transactionOwners = new WeakMap();
    const review = {
      async readCurrentReviewedReturnClientGrantInTransaction(transaction, caseId, userId) {
        const customer = transactionOwners.get(transaction);
        return customer.caseId === caseId && customer.actor.userId === userId ? id(103) : null;
      },
      reviewedReturnClientGrantPredicate: () => sql`true`,
      async readApprovedReturnInTransaction(transaction, input, narrowed) {
        const customer = transactionOwners.get(transaction);
        assert.deepEqual(narrowed.deployment.scopes.map(scope => scope.scopeKey), ['fee-office']);
        if (!narrowed.deployment.scopes.some(scope => scope.scopeKey === customer.scopeKey)) deny();
        assert.equal(input.taxFilingCaseId, customer.caseId);
        assert.equal(input.returnVersionId, customer.returnVersionId);
        return { record: { version: { agreedPreparationFeeCents: customer.destination.amountCents } }, currentSourcePredicate: sql`true` };
      },
    };
    const feeTransactions = { ...transactions,
      async lockTaxFilingCase(transaction, caseId, write) {
        assert.equal(transactionOwners.get(transaction).caseId, caseId);
        assert.equal(write, false);
      },
      async withTaxFilingCase(headers, caseId, access, operation) {
        const customer = customers.find(candidate => candidate.caseId === caseId);
        const actor = customers.find(candidate => candidate.actor.sessionId === headers.get('x-fictional-session'))?.actor;
        if (!customer || !actor) deny();
        const { agreementId, invoiceId, providerInvoiceRef, amountCents, checkoutEvidenceId, checkoutLocator } = customer.destination;
        const transaction = drizzle(async (query, params, method) => {
          assert.equal(method, 'all');
          if (query.includes('from "case_fixture"')) {
            assert.deepEqual(params, [caseId, actor.userId]);
            return { rows: actor.userId === customer.actor.userId ? [[actor.userId, 1]] : [] };
          }
          if (query.startsWith('select "tax_filing_case_preparation_fee_invoice"."id" from')) {
            assert.ok(params.includes(caseId) && params.includes(agreementId) && params.includes(invoiceId));
            return { rows: [] };
          }
          if (query.includes('from "tax_filing_case_preparation_fee_invoice" inner join')) {
            for (const binding of [caseId, customer.returnVersionId, actor.userId, termsId, providerAccountId]) assert.ok(params.includes(binding));
            return { rows: [[String(amountCents), 'USD', agreementId, invoiceId, providerAccountId, providerInvoiceRef, issuedAt,
              null, null, null, null, null]] };
          }
          if (query.startsWith('select "tax_filing_case_preparation_fee_agreement".')) {
            for (const binding of [caseId, customer.returnVersionId, actor.userId, termsId, providerAccountId]) assert.ok(params.includes(binding));
            return { rows: [[agreementId, String(amountCents), 'USD', issuedAt, invoiceId, providerAccountId, providerInvoiceRef, issuedAt,
              null, null, null, null, null]] };
          }
          assert.ok(query.includes('from "tax_filing_case_preparation_fee_evidence"'));
          const [kind] = params;
          if (kind === 'invoice') {
            assert.deepEqual(params, ['invoice', agreementId, providerAccountId, providerInvoiceRef, providerInvoiceRef, 2]);
            if (customer.invoiceWithdrawn) return { rows: [] };
            return { rows: [[id(104), 'verify', 'invoice', null, providerAccountId, providerInvoiceRef,
              providerInvoiceRef, String(amountCents), 'USD', null, issuedAt, verifiedAt, null, null, null]] };
          }
          assert.deepEqual(params, ['checkout', agreementId, invoiceId, providerAccountId, providerInvoiceRef, 2]);
          return { rows: [[checkoutEvidenceId, customer.withdrawn ? 'withdraw' : 'verify', 'checkout', invoiceId, providerAccountId,
            providerInvoiceRef, 'checkout-proof', String(amountCents), 'USD', null, issuedAt, customer.withdrawn ? null : verifiedAt,
            checkoutOrigin, checkoutLocator, checkoutExpiresAt]] };
        });
        transactionOwners.set(transaction, customer);
        await access.recheckResourceAccess(transaction, actor);
        return operation({ transaction, actor });
      },
    };
    const fee = loadFee({ 'server-only': {}, 'better-auth/api': auth, 'drizzle-orm': orm, 'drizzle-orm/pg-core': pg,
      '../../database/authentication': {}, '../../database/tax-filing-case-preparation-fee': feeSchema, '../../database/tax-filing-cases': caseSchema,
      '../authentication/account-session-policy': {}, '../staff-session/policy-selection': {},
      '../staff-workspace/access': { databaseNow: async () => now }, './reviewed-return': review,
      '../authentication/session-access': { async lockResourceSessionAccess(transaction) {
        return { async assertCurrent(predicate) {
          if (predicate && dialect.sqlToQuery(predicate).sql.includes('clock_timestamp()')) finalChecks.push(transactionOwners.get(transaction).caseId);
        } };
      } },
      './transactions': feeTransactions,
    });
    const validate = loadAuth({ 'node:net': require('node:net') }, runtimeProcess);
    const pilot = { isLocalPreparationPilotEnabled: () => false };
    const handler = loadHandler({ 'server-only': {}, 'node:fs': require('node:fs'), 'node:fs/promises': require('node:fs/promises'),
      'node:path': require('node:path'), 'better-auth/api': auth, 'drizzle-orm': orm, '../../features/client-account/residence-states': residence,
      '../../lib/route-identifiers': identifiers, './preparation-pilot': pilot, './request': loadRequest({ 'server-only': {} }),
      '../../configuration/customer-release': { readCustomerReleaseStatus: () => 'ready' }, '../../configuration/authentication-access': validate,
      '../../configuration/reviewed-return-deployment': deployment,
      '@aws-sdk/client-s3': { S3Client: class UnusedStorageClient {} }, './reviewed-return-custody': { createReviewedReturnS3Custody: () => ({}) },
      './reviewed-return': review, './preparation-fee': fee }, runtimeProcess);
    const readDestination = async (transaction, selection) => {
      const { destination } = transactionOwners.get(transaction);
      const { checkoutUrl, ...exact } = destination;
      assert.deepEqual(selection, exact);
      lookupIds.push(selection.invoiceId);
      return { ...exact, checkoutUrl };
    };
    const makeRoute = destinationReader => loadRoute({ '@/configuration/authentication-access': validate,
        '@/server/tax-filing-cases/route-handler': loadCaseRoute({ 'server-only': {}, '@/configuration/authentication-access': validate }),
        '@/server/tax-filing-cases/preparation-pilot': pilot,
        '@/server/tax-filing-cases/reviewed-return-handler': { ...handler,
          getReviewedReturnRuntime: admittedOrigin => handler.getReviewedReturnRuntime(admittedOrigin, destinationReader) },
      }, runtimeProcess).POST;
    const post = makeRoute(readDestination);
    async function send(customer, { actor = customer.actor, invoiceId = customer.destination.invoiceId,
      operation = 'preparationFeeClientOpen', route = post } = {}) {
      const input = { taxFilingCaseId: customer.caseId, returnVersionId: customer.returnVersionId, reviewRevision: 3,
        expectedViewerUserId: actor.userId, expectedViewerSessionId: actor.sessionId,
        ...(operation === 'preparationFeeClientOpen' && { invoiceId }) };
      const response = await route(new globalThis.Request(`${origin}/api/tax-filing-cases/reviewed-return`, { method: 'POST',
        headers: { host: new URL(origin).host, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
          'x-fictional-session': actor.sessionId }, body: JSON.stringify({ operation, input }) }));
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.has('location'), false);
      return { status: response.status, body: await response.json() };
    }

    async function readStatus(customer, policy, actor = customer.actor) {
      const headers = new globalThis.Headers({ 'x-fictional-session': actor.sessionId });
      return feeTransactions.withTaxFilingCase(headers, customer.caseId, { async recheckResourceAccess() {} },
        ({ transaction }) => fee.readDashboardPreparationFeeInTransaction(transaction, actor, async predicate => assert.ok(predicate),
          { taxFilingCaseId: customer.caseId, returnVersionId: customer.returnVersionId, reviewRevision: 3 }, policy));
    }
    return { first, second, otherOffice, finalChecks, lookupIds, send, makeRoute, readStatus, termsId, termsText,
      issuedAt, checkoutOrigin, handler, origin, runtimeProcess, validSettings };
  }

  test('held office checkout preserves verified payer status without exposing a payment action', async () => {
    const { handler, origin, first, second, otherOffice, readStatus, lookupIds, makeRoute, send } = await officeCheckoutFixture();
    const { policy, officePreparationFee } = await handler.getReviewedReturnRuntime(origin);
    const admitted = fixtures.confirmed([]);
    const options = (customer, actor = customer.actor) => {
      const { caseId, returnVersionId, scopeKey, destination } = customer;
      const review = { ...authorizedReturn, taxYear: 2026, taxFilingCaseId: caseId, returnVersionId,
        published: { ...authorizedReturn.published, agreedPreparationFeeCents: destination.amountCents } };
      return { reviewedCase: { review, submission: { id: submissionId, taxFilingCaseId: caseId, sentAt }, receivedFileCount: 2 },
        deployedReview: policy.deployment, officePreparationFee, reviewedScopeKey: scopeKey,
        readOfficeStatus: read => readStatus(customer, read, actor) };
    };
    for (const customer of [first, second]) {
      const { caseView } = await dashboardServerFixture(admitted, options(customer)).read();
      assert.equal(caseView.returnReview.feePaymentStatus, 'issued');
      assert.equal(caseView.returnReview.preparationFeeCheckout, undefined);
      assert.doesNotMatch(JSON.stringify(caseView), /checkout.fixture|invoice-|locator-/u);
      assert.equal(officePreparationFee.forCase(customer.caseId, policy).checkout, undefined);
    }
    const route = makeRoute(undefined);
    for (const operation of ['preparationFeeClientRead', 'preparationFeeClientAccept', 'preparationFeeClientOpen']) {
      assert.equal((await send(first, { operation, route })).status, 403);
    }
    for (const denied of [options(first, second.actor), options(otherOffice)]) {
      const { caseView } = await dashboardServerFixture(admitted, denied).read();
      assert.equal(caseView.returnReview.feePaymentStatus, undefined);
    }
    first.invoiceWithdrawn = true;
    const { caseView } = await dashboardServerFixture(admitted, options(first)).read();
    assert.equal(caseView.returnReview.feePaymentStatus, undefined);
    assert.deepEqual(lookupIds, []);
  });

  test('checkout stays closed without a direct provider even with a matching saved URL', async () => {
    const { first, finalChecks, lookupIds, send, makeRoute, handler, origin, runtimeProcess, validSettings } =
      await officeCheckoutFixture();
    const { scopeKeys, ...office } = validSettings.officePreparationFee;
    assert.deepEqual(scopeKeys, [first.scopeKey]);
    const { invoiceId, agreementId, providerInvoiceRef, checkoutLocator, checkoutUrl } = first.destination;
    runtimeProcess.env.JAMBO_REVIEWED_RETURN_DEPLOYMENT = JSON.stringify({ ...validSettings,
      officePreparationFee: { ...office, caseId: first.caseId,
        checkoutLinks: [{ invoiceId, agreementId, providerInvoiceRef, checkoutLocator, checkoutUrl }] } });
    const runtime = await handler.getReviewedReturnRuntime(origin);
    assert.equal(runtime.staffOperations.preparationFee.caseId, first.caseId);
    assert.equal(runtime.policy.dashboardOffice.preparationFee.caseId, first.caseId);
    assert.equal(runtime.clientOperations, undefined);
    assert.equal(runtime.officePreparationFee, undefined);
    const route = makeRoute(undefined);
    for (const operation of ['preparationFeeClientRead', 'preparationFeeClientAccept', 'preparationFeeClientOpen']) {
      assert.deepEqual(await send(first, { operation, route }), { status: 403, body: { code: 'FORBIDDEN' } });
    }
    assert.deepEqual([finalChecks, lookupIds], [[], []]);
  });

  test('office-wide fee route keeps fictional payer destinations private and refuses withdrawn proof', async () => {
    const { first, second, otherOffice, finalChecks, lookupIds, send, makeRoute, termsId, termsText, issuedAt, checkoutOrigin } =
      await officeCheckoutFixture();
    for (const customer of [first, second]) {
      const { status, body } = await send(customer, { operation: 'preparationFeeClientRead' });
      assert.equal(status, 200);
      assert.deepEqual(body, { data: { amountCents: customer.destination.amountCents, currency: 'USD', terms: { id: termsId, text: termsText },
        agreement: { acceptedAt: new Date(issuedAt).toISOString() },
        invoice: { invoiceId: customer.destination.invoiceId, status: 'issued', receipt: null, canOpenCheckout: true } } });
      assert.deepEqual(await send(customer), { status: 200, body: { data: { checkoutUrl: customer.destination.checkoutUrl } } });
    }
    assert.deepEqual(finalChecks, [first.caseId, first.caseId, second.caseId, second.caseId]);
    const authorizedLookupCount = lookupIds.length;
    const refused = await Promise.all([send(first, { actor: second.actor }), send(first, { invoiceId: second.destination.invoiceId }),
      send(otherOffice), send(first, { route: makeRoute(undefined) })]);
    assert.deepEqual(refused.map(response => response.status), [403, 409, 403, 403]);
    assert.equal(refused.some(({ body }) => JSON.stringify(body).includes(checkoutOrigin)), false);
    assert.equal(lookupIds.length, authorizedLookupCount);

    first.withdrawn = true;
    const withdrawnRead = await send(first, { operation: 'preparationFeeClientRead' });
    assert.equal(withdrawnRead.status, 200);
    assert.equal(withdrawnRead.body.data.invoice.canOpenCheckout, false);
    assert.deepEqual(await send(first), { status: 409, body: { code: 'PREPARATION_FEE_CHECKOUT_UNAVAILABLE' } });
    assert.equal(lookupIds.length, authorizedLookupCount);
    assert.deepEqual(await send(second), { status: 200, body: { data: { checkoutUrl: second.destination.checkoutUrl } } });
  });

  test('checkout stays closed for a legacy Dashboard case even with a matching approval', async () => {
    const review = { ...authorizedReturn, taxYear: 2026 };
    const reviewedCase = { review, submission: { id: submissionId, taxFilingCaseId: caseA, sentAt }, receivedFileCount: 2,
      preparationFeeCheckoutReady: true };
    const admitted = fixtures.confirmed([]);
    for (const options of [{ deployedReview: true, feeCheckoutCaseId: caseA }, { deployedReview: true, feeCheckoutCaseId: fixtures.caseB },
      { deployedReview: false, feeCheckoutCaseId: caseA }]) {
      const { caseView } = await dashboardServerFixture(admitted, { reviewedCase, ...options }).read();
      assert.equal(caseView.returnReview.preparationFeeCheckout, undefined);
      assert.equal(caseView.returnReview.protectedCopyHref, copyHref);
    }
  });

  test('preparation fee checkout is offered only for an admitted matching approval and configured case', async () => {
    const review = { ...authorizedReturn, taxYear: 2026 };
    const reviewedCase = { review, submission: { id: submissionId, taxFilingCaseId: caseA, sentAt }, receivedFileCount: 2 };
    const admitted = fixtures.confirmed([]);
    const officePreparationFee = { forCase: () => ({ checkout: {}, reviewedReturn: { deployment: { scopes: [{ scopeKey: 'designated-office' }] } } }) };
    const options = { reviewedCase, deployedReview: true, officePreparationFee };
    const offered = await dashboardServerFixture(admitted, { ...options, reviewedScopeKey: 'designated-office' }).read();
    assert.equal(projection.isClientCaseViewRecord(offered.caseView), true);
    const stale = { ...offered.caseView, returnReview: { ...offered.caseView.returnReview, preparationFeeCheckout: {
      taxFilingCaseId: caseA, returnVersionId, reviewRevision: 2,
    } } };
    assert.equal(projection.isClientCaseViewRecord(stale), false);
    const noReadiness = await dashboardServerFixture(admitted, options).read();
    assert.equal(noReadiness.caseView.returnReview.preparationFeeCheckout, undefined);
    for (const locale of ['en', 'sw']) {
      const { tree, labels, html } = render(offered.caseView, locale, undefined, admitted.profile.viewer, {
        isCurrent: () => true, refresh: () => assert.fail('Rendering cannot refresh Dashboard'),
      });
      const [entry] = elements(tree, node => node.type === 'preparation-fee-actions');
      assert.equal(entry.props.viewer.returnVersionId, returnVersionId);
      assert.ok(html.includes(labels.customer.feeTerms.fee));
      assert.ok(hrefs(html).includes(copyHref));
    }
  });

  test('Dashboard offers office-wide preparation fee only for the admitted scope and approval', async () => {
    const review = { ...authorizedReturn, taxYear: 2026 };
    const reviewedCase = { review, submission: { id: submissionId, taxFilingCaseId: caseA, sentAt }, receivedFileCount: 2 };
    const admitted = fixtures.confirmed([]);
    const officePreparationFee = { forCase(caseId, policy) {
      assert.equal(caseId, caseA);
      assert.ok(policy.deployment);
      return { checkout: {}, reviewedReturn: { deployment: { scopes: [{ scopeKey: 'designated-office' }] } } };
    } };
    const options = { reviewedCase, deployedReview: true, reviewedScopeKey: 'designated-office', officePreparationFee };
    const allowed = dashboardServerFixture(admitted, options);
    const { caseView } = await allowed.read();
    assert.deepEqual(caseView.returnReview.preparationFeeCheckout, { taxFilingCaseId: caseA, returnVersionId, reviewRevision: 3 });
    assert.deepEqual(allowed.finalChecks, [1]);
    assert.equal(caseView.returnReview.protectedCopyHref, copyHref);

    for (const override of [{ reviewedScopeKey: 'other-office' }, { officePreparationFee: undefined },
      { reviewedCase: { ...reviewedCase, review: { ...review, published: null, phase: 'changes-requested', allowedActions: [] } } },
      { reviewedCase: { ...reviewedCase, review: { ...review, published: { ...review.published, agreedPreparationFeeCents: 0 } } } }]) {
      const result = await dashboardServerFixture(admitted, { ...options, ...override }).read();
      assert.equal(result.caseView.returnReview.preparationFeeCheckout, undefined);
    }
  });

  async function preparationFeeActionsFixture(client, props) {
    let states = [], refs = [], effects = [], stateCursor = 0, refCursor = 0;
    const loadFee = await compileSource('features/client-dashboard/preparation-fee-actions.tsx');
    const { PreparationFeeActions } = loadFee({ 'react/jsx-runtime': require('react/jsx-runtime'), react: {
      useState(initial) {
        const index = stateCursor++;
        if (!(index in states)) states[index] = initial;
        return [states[index], value => { states[index] = value; }];
      },
      useRef(initial) { return refs[refCursor++] ??= { current: initial }; },
      useCallback(callback) { return callback; },
      useEffect(setup) { effects.push(setup); },
    }, '@/components/controls/button': { Button }, '../client-account/account-client': fixtures.load()('client-account/account-client'),
    './dashboard-client': client });
    function draw() {
      stateCursor = refCursor = 0;
      effects = [];
      return PreparationFeeActions(props);
    }
    return { draw, button(caption) {
      return elements(draw(), node => node.type === Button && node.props.children === caption)[0];
    }, mount() {
      states = [];
      refs = [];
      draw();
      const cleanup = effects.map(setup => setup());
      return () => { for (const stop of cleanup) stop?.(); };
    } };
  }

  test('preparation fee checkout keeps exact acceptance, explicit navigation and verified return status separate', async t => {
    const calls = [], navigations = [], storage = new Map();
    let agreement = null, status = 'issued', checkoutUrl = 'https://user@merchant.example.invalid/invoice';
    const terms = { id: artifactVersionId, text: 'Fictional terms for this preparation fee.' };
    const viewer = { taxFilingCaseId: caseA, returnVersionId, reviewRevision: 3,
      expectedViewerUserId: fixtures.userId, expectedViewerSessionId: 'the-current-session' };
    const client = fixtures.load(async (url, options) => {
      assert.equal(url, '/api/tax-filing-cases/reviewed-return');
      assert.equal(options.credentials, 'same-origin');
      const command = JSON.parse(options.body);
      calls.push(command);
      for (const [key, value] of Object.entries(viewer)) assert.equal(command.input[key], value);
      if (command.operation === 'preparationFeeClientRead') return globalThis.Response.json({ data: { amountCents: 25_000, currency: 'USD', terms,
        agreement, invoice: agreement ? { invoiceId: submissionId, status, canOpenCheckout: status === 'issued',
          receipt: status === 'settled' ? { status, amountCents: 25_000, currency: 'USD', occurredAt: sentAt } : null } : null } });
      if (command.operation === 'preparationFeeClientAccept') {
        assert.equal(command.input.termsId, terms.id);
        assert.equal(command.input.amountCents, 25_000);
        assert.equal(command.input.currency, 'USD');
        assert.equal(command.input.accepted, true);
        if (!agreement) {
          agreement = { acceptedAt: sentAt };
          return globalThis.Response.json({ code: 'UNAVAILABLE' }, { status: 503 });
        }
        return globalThis.Response.json({ data: { agreementId: command.input.requestId, returnVersionId, reviewRevision: 3,
          amountCents: 25_000, currency: 'USD', acceptedAt: sentAt } });
      }
      assert.equal(command.operation, 'preparationFeeClientOpen');
      assert.equal(command.input.invoiceId, submissionId);
      return globalThis.Response.json({ data: { checkoutUrl } });
    })('client-dashboard/dashboard-client');
    const surfaces = { sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key) }, document: { createElement(tag) {
      assert.equal(tag, 'a');
      return { click() { navigations.push({ href: this.href, referrerPolicy: this.referrerPolicy }); } };
    } } };
    for (const [name, value] of Object.entries(surfaces)) {
      const original = Object.getOwnPropertyDescriptor(globalThis, name);
      Object.defineProperty(globalThis, name, { configurable: true, value });
      t.after(() => original ? Object.defineProperty(globalThis, name, original) : Reflect.deleteProperty(globalThis, name));
    }
    const labels = dashboardLabels.en.caseView;
    const copy = labels.customer.feeTerms;
    const { draw, button, mount } = await preparationFeeActionsFixture(client, { viewer, amountCents: 25_000, formattedAmount: '$250.00',
      locale: 'en', labels, isCurrent: () => true, refresh: () => assert.fail('Current fee detail should refresh through its read operation') });
    const cleanup = mount();
    await setImmediate();
    assert.deepEqual(calls, []);
    elements(draw(), node => node.type === 'details')[0].props.onToggle({ currentTarget: { open: true } });
    await setImmediate();
    assert.deepEqual(calls.map(entry => entry.operation), ['preparationFeeClientRead']);
    assert.ok(renderToStaticMarkup(draw()).includes(terms.text));
    const submit = () => elements(draw(), node => node.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await submit();
    assert.ok(button(labels.actions.retry));
    await submit();
    assert.deepEqual(calls[1], calls[2]);
    assert.equal(calls[3].operation, 'preparationFeeClientRead');
    assert.deepEqual(navigations, []);
    await button(copy.checkout).props.onClick();
    assert.deepEqual(navigations, []);
    checkoutUrl = 'https://merchant.example.invalid/invoice';
    await button(copy.checkout).props.onClick();
    assert.deepEqual(navigations, [{ href: checkoutUrl, referrerPolicy: 'no-referrer' }]);
    assert.equal(storage.size, 1);

    cleanup();
    status = 'pending';
    const callsBeforeReturn = calls.length;
    t.after(mount());
    await setImmediate();
    assert.equal(storage.size, 0);
    assert.deepEqual(calls.slice(callsBeforeReturn).map(entry => entry.operation), ['preparationFeeClientRead']);
    const pending = renderToStaticMarkup(draw());
    assert.ok(pending.includes(labels.customer.feeStatus.pending));
    assert.equal(pending.includes(copy.receipt), false);
    assert.equal(button(copy.checkout), undefined);
    status = 'settled';
    button(copy.checkStatus).props.onClick();
    await setImmediate();
    const settled = renderToStaticMarkup(draw());
    assert.ok(settled.includes(labels.customer.feeStatus.settled) && settled.includes(copy.receipt) && settled.includes('$250.00'));
    assert.equal(calls.at(-1).operation, 'preparationFeeClientRead');
  });

  test('preparation fee checkout refreshes a saved receipt after a bank return or withdrawn proof', async () => {
    const reads = [];
    let status = 'settled';
    const amountCents = 25_000;
    const viewer = { taxFilingCaseId: caseA, returnVersionId, reviewRevision: 3,
      expectedViewerUserId: fixtures.userId, expectedViewerSessionId: 'the-current-session' };
    const client = fixtures.load(async (url, options) => {
      assert.equal(url, '/api/tax-filing-cases/reviewed-return');
      const input = JSON.parse(options.body);
      assert.deepEqual(input, { operation: 'preparationFeeClientRead', input: viewer });
      reads.push(status);
      const data = status === null ? null : {
        amountCents, currency: 'USD', terms: { id: artifactVersionId, text: 'Fictional preparation fee terms.' },
        agreement: { acceptedAt: sentAt }, invoice: { invoiceId: submissionId, status, canOpenCheckout: false,
          receipt: { status, amountCents, currency: 'USD', occurredAt: status === 'settled' ? sentAt : '2026-12-10T19:00:00.000Z' } },
      };
      return globalThis.Response.json({ data });
    })('client-dashboard/dashboard-client');
    const labels = dashboardLabels.en.caseView;
    const copy = labels.customer.feeTerms;
    const { draw, button } = await preparationFeeActionsFixture(client, { viewer, amountCents, formattedAmount: '$250.00', locale: 'en',
      initialStatus: 'settled', labels, isCurrent: () => true, refresh: () => assert.fail('Status check must not refresh the entire Dashboard') });
    elements(draw(), node => node.type === 'details')[0].props.onToggle({ currentTarget: { open: true } });
    await setImmediate();
    const paid = renderToStaticMarkup(draw());
    assert.ok(paid.includes('data-fee-status="settled"') && paid.includes(copy.receipt));

    status = 'returned';
    button(copy.checkStatus).props.onClick();
    await setImmediate();
    const returned = renderToStaticMarkup(draw());
    assert.ok(returned.includes('data-fee-status="returned"') && returned.includes(copy.receipt));
    assert.ok(returned.includes('2026-12-10T19:00:00.000Z'));
    assert.doesNotMatch(returned, /data-fee-status="settled"/u);
    assert.equal(button(copy.checkout), undefined);

    status = null;
    button(copy.checkStatus).props.onClick();
    await setImmediate();
    const withdrawn = renderToStaticMarkup(draw());
    assert.ok(withdrawn.includes(copy.unavailable));
    assert.equal(withdrawn.includes(copy.receipt), false);
    assert.doesNotMatch(withdrawn, /data-fee-status/u);
    assert.deepEqual(reads, ['settled', 'returned', null]);
  });

  test('approval displays the browser calendar day and retains the saved instant', () => {
    const originalTimeZone = process.env.TZ;
    const approvedOn = '2026-12-09T07:45:09.932Z';
    const record = readyRecord();
    record.returnReview.approvedOn = approvedOn;
    process.env.TZ = 'America/Los_Angeles';
    try {
      for (const [locale, dateLocale] of [['en', 'en-US'], ['sw', 'sw-TZ']]) {
        const { tree, labels } = render(record, locale);
        const [approvalTime] = elements(tree, node => node.type === 'time');
        const localDate = new Intl.DateTimeFormat(dateLocale, { dateStyle: 'long', timeZone: 'America/Los_Angeles' })
          .format(new Date(approvedOn));
        assert.equal(approvalTime.props.dateTime, approvedOn);
        assert.equal(approvalTime.props.children, labels.approvedOn.replace('{date}', localDate));
      }
    } finally {
      if (originalTimeZone === undefined) delete process.env.TZ;
      else process.env.TZ = originalTimeZone;
    }
  });

  test('zero is an approved figure while missing and invalid cents remain unknown', () => {
    const zero = readyRecord();
    zero.returnReview.results = [{ jurisdiction: 'federal', outcome: 'even', amountCents: 0 }];
    zero.returnReview.agreedPreparationFeeCents = 0;
    const { html: zeroHtml, labels } = render(zero);
    assert.equal(zeroHtml.match(/\$0\.00/gu)?.length, 2);
    assert.ok(zeroHtml.includes(labels.even));

    for (const amount of [null, undefined, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '90000']) {
      const record = readyRecord();
      record.returnReview.results = [{ jurisdiction: 'federal', outcome: 'refund', amountCents: amount }];
      record.returnReview.agreedPreparationFeeCents = amount;
      const { tree, html } = render(record);
      const [result] = elements(tree, node => node.props.className === 'dashboard-result').map(renderToStaticMarkup);
      const [fee] = elements(tree, node => node.props.className === 'dashboard-preparation-fee').map(renderToStaticMarkup);
      assert.ok(result.includes(labels.unknown), `Invalid result cents must remain unknown: ${String(amount)}`);
      assert.ok(fee.includes(labels.unknown), `Invalid fee cents must remain unknown: ${String(amount)}`);
      assert.equal(result.includes(labels.refund), false);
      assert.equal(/\$\d/u.test(html), false);
    }
    for (const result of [
      { jurisdiction: 'federal', outcome: 'unknown', amountCents: 90_000 },
      { jurisdiction: 'federal', outcome: 'even', amountCents: 1 },
    ]) {
      const record = readyRecord();
      record.returnReview.results = [result];
      const { tree } = render(record);
      const [amount] = elements(tree, node => node.props.className === 'dashboard-result-amount').map(renderToStaticMarkup);
      assert.ok(amount.includes(labels.unknown));
      assert.equal(/\$\d/u.test(amount), false);
    }
  });

  test('sent information shows its next step without approved figures or a return copy', () => {
    const record = readyRecord();
    record.returnReview = { state: 'sent' };
    record.nextAction = 'wait';
    record.savedSubmission = { sentAt, matchesCurrentPackage: true, receiptHref: null };
    record.actions = [{ kind: 'conversation', href: `${casePath}/conversation` }];
    const { tree, html, labels } = render(record);
    assert.ok(html.includes(labels.state.sent.title) && html.includes(labels.action.wait));
    assert.equal(elements(tree, node => node.props.className === 'dashboard-return-summary').length, 0);
    assert.equal(/\$\d/u.test(html), false);
    assert.equal(html.includes(labels.openCopy) || html.includes(labels.preparationFee), false);
    assert.deepEqual(hrefs(html), [`/en${casePath}/conversation`]);
  });

  test('received files need an acknowledged Send before showing the current package as sent', () => {
    for (const locale of ['en', 'sw']) {
      const record = readyRecord();
      record.returnReview = { state: 'documents' };
      record.nextAction = 'documents';
      record.receivedFileCount = 2;
      record.actions = [{ kind: 'documents', href: `${casePath}/documents` }];
      const { tree, html, labels } = render(record, locale);
      assert.equal(tree.props['data-return-state'], 'documents');
      assert.equal(elements(tree, node => node.type === 'h1')[0].props.children, labels.state.documents.title);
      const [received] = elements(tree, node => node.type === 'section'
        && elements(node, item => item.type === 'dt' && item.props.children === labels.filesReceived).length === 1
        && node.props.className === 'dashboard-filing-updates');
      assert.deepEqual(elements(received, node => node.type === 'dd').map(node => node.props.children), [2]);
      assert.ok(html.includes(labels.documentsBody) && html.includes(labels.actions.documents));
      assert.deepEqual(hrefs(html), [`/${locale}${casePath}/documents`]);
      assert.equal(elements(tree, node => node.props.className?.includes('dashboard-submission-receipt')).length, 0);
      assert.equal(elements(tree, node => node.props.className === 'dashboard-return-summary').length, 0);
      assert.equal(html.includes(labels.state.sent.title) || /\$\d/u.test(html), false);

      record.receivedFileCount = 0;
      assert.ok(render(record, locale).html.includes(`<dt>${labels.filesReceived}</dt><dd>0</dd>`));
      for (const receivedFileCount of [undefined, -1, 1.5, Number.NaN]) {
        record.receivedFileCount = receivedFileCount;
        assert.equal(render(record, locale).html.includes(labels.filesReceived), false);
      }
      record.actions = [];
      const withoutAction = render(record, locale);
      assert.equal(elements(withoutAction.tree, node => node.props.className === 'dashboard-case-next-title')[0].props.children,
        labels.action.wait);
      assert.deepEqual(hrefs(withoutAction.html), []);
    }
  });

  test('an absent or invalid Send receipt cannot support a sent heading or invented progress', () => {
    for (const locale of ['en', 'sw']) {
      for (const submission of [null, ...[undefined, null, '', ' ', 'invalid date', '2026-13-01'].map(invalidDate => ({
        sentAt: invalidDate, matchesCurrentPackage: true, receiptHref,
      }))]) {
        const record = readyRecord();
        record.returnReview.state = 'sent'; // Old approval fields cannot substitute for the Send receipt.
        record.nextAction = 'wait';
        record.savedSubmission = submission;
        record.actions = [{ kind: 'conversation', href: `${casePath}/conversation` }];
        const { tree, html, labels } = render(record, locale);
        assert.equal(tree.props['data-return-state'], 'unavailable');
        assert.equal(elements(tree, node => node.type === 'h1')[0].props.children, labels.state.unavailable.title);
        assert.equal(elements(tree, node => node.props.className === 'dashboard-case-next-title').length, 0);
        assert.equal(elements(tree, node => node.props.className?.includes('dashboard-submission-receipt')).length, 0);
        assert.equal(html.includes(receiptHref) || hrefs(html).includes(copyHref) || /\$\d/u.test(html), false);
        assert.deepEqual(hrefs(html), [`/${locale}${casePath}/conversation`]);
      }
    }
  });

  test('an earlier receipt stays separate from later documents and changes to the package', () => {
    for (const locale of ['en', 'sw']) {
      for (const state of ['documents', 'changed', 'sent']) {
        const record = readyRecord();
        record.returnReview.state = state;
        record.nextAction = 'documents';
        record.receivedFileCount = 3;
        record.savedSubmission = { sentAt, matchesCurrentPackage: false, receiptHref };
        record.actions = [{ kind: 'documents', href: `${casePath}/documents` }];
        const { tree, html, labels } = render(record, locale);
        assert.equal(tree.props['data-return-state'], state === 'sent' ? 'unavailable' : state);
        const [receipt] = elements(tree, node => node.props.className?.includes('dashboard-submission-receipt'));
        assert.equal(elements(receipt, node => node.type === 'h2')[0].props.children, labels.previousReceipt);
        assert.equal(elements(receipt, node => node.type === 'time')[0].props.dateTime, sentAt);
        assert.equal(html.includes(labels.state.sent.title), false);
        assert.equal(elements(tree, node => node.props.className === 'dashboard-return-summary').length, 0);
        assert.equal(hrefs(html).includes(copyHref) || /\$\d/u.test(html), false);
        assert.deepEqual(hrefs(html).sort(), [`/${locale}${receiptHref}`, `/${locale}${casePath}/documents`].sort());
      }
    }
  });

  test('a valid current Send acknowledgment keeps its date even without a receipt link', () => {
    for (const locale of ['en', 'sw']) {
      for (const link of [receiptHref, null, undefined, 'https://storage.example.invalid/send-receipt',
        `${receiptHref}&receiptId=${artifactVersionId}`, `${receiptHref}&replacementRequestId=current`,
        `${receiptHref}#send`, `${casePath}/conversation?receiptId=${submissionId}`, `${casePath}/send-receipt`,
        `${casePath}/intake?receiptId=invalid`]) {
        const record = readyRecord();
        record.returnReview = { state: 'sent' };
        record.nextAction = 'wait';
        record.savedSubmission = { sentAt, matchesCurrentPackage: true, receiptHref: link };
        record.actions = [];
        const { tree, html, labels } = render(record, locale);
        assert.equal(tree.props['data-return-state'], 'sent');
        assert.equal(elements(tree, node => node.type === 'h1')[0].props.children, labels.state.sent.title);
        const [receipt] = elements(tree, node => node.props.className?.includes('dashboard-submission-receipt'));
        assert.equal(elements(receipt, node => node.type === 'h2')[0].props.children, labels.submissionReceipt);
        assert.equal(elements(receipt, node => node.type === 'time')[0].props.dateTime, sentAt);
        const expectedDate = new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
          dateStyle: 'long', timeZone: 'UTC',
        }).format(new Date(sentAt));
        assert.ok(html.includes(expectedDate));
        assert.deepEqual(hrefs(html), link === receiptHref ? [`/${locale}${receiptHref}`] : []);
        assert.equal(html.includes(labels.openReceipt), link === receiptHref);
        assert.equal(projection.isClientCaseViewRecord(record), link === receiptHref || link === null);
        assert.equal(elements(tree, node => node.props.className === 'dashboard-return-summary').length, 0);
        assert.equal(/\$\d/u.test(html), false);
      }
    }
  });

  test('changed, withdrawn and unavailable approvals suppress poisoned old figures, copy and signing actions', () => {
    for (const state of ['changed', 'withdrawn', 'unavailable']) {
      for (const locale of ['en', 'sw']) {
        const record = readyRecord();
        record.returnReview.state = state; // Deliberately retain stale fields from the earlier approval.
        record.nextAction = 'sign';
        record.actions = [
          { kind: 'review', href: `${casePath}/return-review` },
          { kind: 'change', href: `${casePath}/change` },
          { kind: 'sign', href: `${casePath}/sign` },
          { kind: 'conversation', href: `${casePath}/conversation` },
        ];
        const { tree, html, labels } = render(record, locale);
        assert.ok(html.includes(labels.state[state].title));
        const guidance = elements(tree, node => node.props.className === 'dashboard-case-next-title');
        assert.equal(guidance[0]?.props.children, state === 'unavailable' ? undefined : labels.action.wait);
        assert.equal(elements(tree, node => node.props.className === 'dashboard-return-summary').length, 0);
        assert.equal(/\$\d/u.test(html), false);
        assert.equal(hrefs(html).includes(copyHref) || html.includes(labels.openCopy) || html.includes(labels.actions.sign), false);
        assert.equal(html.includes(record.returnReview.approvedOn), false);
        assert.deepEqual(hrefs(html), [`/${locale}${casePath}/conversation`]);
      }
    }
  });

  test('raw external, bank and malformed links cannot become copy or action links', () => {
    for (const href of [
      'https://bank.example.invalid/pay', 'https://storage.example.invalid/approved-return.pdf',
      '//bank.example.invalid/pay', 'javascript:alert(1)', '/dashboard\\external', '/dashboard/unsafe path',
      '/dashboard/return?url=https://bank.example.invalid/pay',
      '/api/tax-filing-cases/copy?download=https%3A%2F%2Fstorage.example.invalid',
      copyHref.replace('reviewRevision=3', 'reviewRevision=0'),
      copyHref.replace(`&artifactVersionId=${artifactVersionId}`, '&reviewRevision=3'),
      `${copyHref}&download=true`, `${copyHref}#copy`,
    ]) {
      const record = readyRecord();
      record.nextAction = 'sign';
      record.returnReview.protectedCopyHref = href;
      record.actions = [{ kind: 'sign', href }, { kind: 'conversation', href: `${casePath}/conversation` }];
      const { html, labels } = render(record);
      assert.deepEqual(hrefs(html), [`/en${casePath}/conversation`]);
      assert.ok(html.includes(labels.copyUnavailable) && html.includes(labels.action.wait));
      assert.equal(html.includes(href) || html.includes(labels.actions.sign), false);
    }
  });

  test('signing requires complete known federal and supplied state figures and an authorized sign action', () => {
    const federal = { jurisdiction: 'federal', outcome: 'refund', amountCents: 90_000 };
    const state = { jurisdiction: 'state', stateName: 'California', outcome: 'due', amountCents: 12_500 };
    for (const results of [[], [state], [{ ...federal, amountCents: null }], [federal, { ...state, amountCents: null }],
      [{ ...federal, outcome: 'unknown' }], [{ ...federal, outcome: 'even', amountCents: 1 }]]) {
      const record = readyRecord();
      record.nextAction = 'sign';
      record.returnReview.results = results;
      record.actions = [{ kind: 'sign', href: `${casePath}/sign` }];
      const { html, labels } = render(record);
      assert.ok(html.includes(labels.action.wait));
      assert.equal(html.includes(labels.actions.sign) || hrefs(html).includes(`/en${casePath}/sign`), false);
    }
    const record = readyRecord();
    record.nextAction = 'sign';
    record.actions = [];
    assert.ok(render(record).html.includes(dashboardLabels.en.caseView.action.wait));
    record.actions = [{ kind: 'sign', href: `${casePath}/sign` }];
    const { html, labels } = render(record);
    assert.ok(html.includes(labels.action.sign) && hrefs(html).includes(`/en${casePath}/sign`));
  });

  test('the page renders only actions supplied by its authorized record', () => {
    const record = readyRecord();
    record.returnReview.protectedCopyHref = null;
    record.actions = [];
    assert.deepEqual(hrefs(render(record).html), []);
    record.nextAction = 'correct';
    record.actions = ['review', 'correct', 'decline', 'sign', 'conversation', 'followUp'].map(kind => ({
      kind, href: `${casePath}/${kind}`,
    }));
    const { html, labels } = render(record);
    assert.deepEqual(hrefs(html).sort(), record.actions.map(action => `/en${action.href}`).sort());
    for (const action of record.actions) assert.ok(html.includes(labels.actions[action.kind]));
    assert.equal(html.includes(labels.actions.change), false, 'A correction needs the versioned form binding.');
    record.actions = [{ kind: 'conversation', href: `${casePath}/conversation` }];
    assert.deepEqual(hrefs(render(record).html), [`/en${casePath}/conversation`]);
  });

  test('supplied correction, decline and follow-up actions stay available outside the ready state', () => {
    for (const state of ['sent', 'changed', 'withdrawn', 'unavailable']) {
      for (const locale of ['en', 'sw']) {
        const record = readyRecord();
        record.returnReview = { state };
        record.nextAction = 'wait';
        record.actions = ['correct', 'decline', 'followUp'].map(kind => ({ kind, href: `${casePath}/${kind}` }));
        const { tree, html, labels } = render(record, locale);
        const [nextActions] = elements(tree, node => node.props.className === 'dashboard-case-actions').map(renderToStaticMarkup);
        assert.deepEqual(hrefs(nextActions).sort(), record.actions.map(action => `/${locale}${action.href}`).sort());
        for (const action of record.actions) assert.ok(nextActions.includes(labels.actions[action.kind]));
        assert.equal(elements(tree, node => node.props.className === 'dashboard-return-summary').length, 0);
        assert.equal(hrefs(html).includes(copyHref) || /\$\d/u.test(html), false);
      }
    }
  });

  test('review and correction guidance waits when its matching allowed action is absent', () => {
    for (const nextAction of ['review', 'correct']) {
      for (const state of ['ready', 'sent', 'changed', 'withdrawn', 'unavailable']) {
        for (const locale of ['en', 'sw']) {
          const record = readyRecord();
          record.returnReview.state = state;
          record.returnReview.protectedCopyHref = null;
          record.nextAction = nextAction;
          if (state === 'sent') record.savedSubmission = { sentAt, matchesCurrentPackage: true, receiptHref: null };
          record.actions = [{ kind: 'conversation', href: `${casePath}/conversation` }];
          const { tree, html, labels } = render(record, locale);
          const [next] = elements(tree, node => node.props.className === 'dashboard-case-next-title');
          assert.equal(next?.props.children, state === 'unavailable' ? undefined : labels.action.wait);
          assert.equal(html.includes(labels.actionBody.wait), state !== 'unavailable');
          assert.deepEqual(hrefs(html), [`/${locale}${casePath}/conversation`]);
        }
      }
    }
  });

  test('federal acceptance and state rejection are displayed independently of return approval', () => {
    const reviewedCase = { review: { ...authorizedReturn, taxYear: 2026 }, submission: { sentAt }, receivedFileCount: 2,
      filingSummary };
    for (const locale of ['en', 'sw']) {
      const record = projectDashboardReviewedCase(reviewedCase);
      const { tree, html, labels } = render(record, locale);
      const [section] = elements(tree, node => node.props['aria-labelledby'] === 'dashboard-filing-heading');
      const [list] = elements(section, node => node.props.className === 'dashboard-filing-list');
      const updates = react.Children.toArray(list.props.children).map(renderToStaticMarkup);
      assert.equal(updates.length, 2);
      assert.ok(renderToStaticMarkup(section).includes(labels.practiceFilingTitle));
      assert.ok(updates[0].includes(labels.federal) && updates[0].includes('data-filing-status="accepted"')
        && updates[0].includes(labels.statuses.accepted));
      assert.equal(updates[0].includes(labels.statuses.rejected), false);
      assert.equal(updates[0].includes(labels.filingVersion.historyCorrection), false);
      assert.ok(updates[1].includes('California') && updates[1].includes('data-filing-status="rejected"')
        && updates[1].includes(labels.statuses.rejected));
      assert.equal(updates[1].includes(labels.statuses.accepted), false);
      assert.ok(updates[1].includes(labels.filingVersion.historyCorrection));
      assert.equal(elements(tree, node => node.props.className === 'dashboard-filing-correction').length, 1);
      assert.ok(html.includes(labels.action.review));
      assert.ok(html.includes(labels.filingVersion.unconfirmed));
      assert.deepEqual(hrefs(html).filter(href => href === '#dashboard-filing-heading'), ['#dashboard-filing-heading']);
      assert.ok(html.includes(labels.actions.followUp));
      for (const needsCorrection of [false, undefined]) {
        record.filingUpdates[1].needsCorrection = needsCorrection;
        const unflagged = render(record, locale);
        assert.equal(unflagged.html.includes(labels.filingVersion.historyCorrection), false,
          'Rejection alone does not invent a correction request from Case.');
        assert.ok(unflagged.html.includes(labels.statuses.rejected));
      }
      const withoutHistory = projectDashboardReviewedCase({ ...reviewedCase,
        filingSummary: { ...filingSummary, taxFilingCaseId: fixtures.caseB } });
      assert.deepEqual(withoutHistory.filingUpdates, []);
      assert.ok(render(withoutHistory, locale).html.includes(labels.filingVersion.unavailable));
      const approval = { returnVersionId, reviewRevision: 3 };
      const matched = projectDashboardReviewedCase({ ...reviewedCase, filingSummary: { ...filingSummary,
        jurisdictions: filingSummary.jurisdictions.map(row => ({ ...row, approval })) } });
      assert.equal(projection.isClientCaseViewRecord(matched), true);
      assert.deepEqual(matched.filingUpdates.map(update => update.resultIndex), [0, 1]);
      assert.equal(matched.nextAction, 'followUp');
      const paired = render(matched, locale);
      assert.equal(elements(paired.tree, node => node.type === 'h1')[0].props.children, labels.practiceFilingTitle);
      assert.equal(paired.html.includes(labels.state.ready.body), false);
      const resultRows = elements(paired.tree, node => node.props.className === 'dashboard-result');
      assert.deepEqual(resultRows.map(result => elements(result, node => node.props['data-filing-scope'] === 'current')[0]
        .props['data-filing-status']), ['accepted', 'rejected']);
      assert.ok(paired.html.includes(labels.filingVersion.practiceCurrent));
      assert.equal(hrefs(paired.html).filter(href => href === '#dashboard-results-heading').length, 1);
      assert.ok(paired.html.includes(labels.correctionNeeded));
      assert.equal(elements(paired.tree, node => node.props['data-filing-scope'] === 'history').length, 0);
      assert.equal(hrefs(paired.html).some(href => href.startsWith('https://')), false);
      const corrected = projectDashboardReviewedCase({ ...reviewedCase, filingSummary: { ...filingSummary,
        jurisdictions: [{ ...filingSummary.jurisdictions[0], approval: { ...approval, reviewRevision: 2 } },
          { ...filingSummary.jurisdictions[1], approval }] } });
      const mixed = render(corrected, locale);
      const [federal, california] = elements(mixed.tree, node => node.props.className === 'dashboard-result');
      assert.equal(elements(federal, node => node.props['data-filing-scope'] === 'current').length, 0);
      assert.equal(elements(california, node => node.props['data-filing-status'] === 'rejected').length, 1);
      const [prior] = elements(mixed.tree, node => node.props['data-filing-scope'] === 'history');
      assert.equal(prior.props['data-filing-status'], 'accepted');
      assert.ok(renderToStaticMarkup(prior).includes(labels.filingVersion.earlier));
    }
    for (const [status, nextAction, expected] of [
      ['VALIDATION_FAILED', 'staff-correction', { status: 'notFiled', needsCorrection: true }],
      ['SUBMITTED', 'await-acknowledgment', { status: 'pending' }],
      ['ACCEPTED', 'none', { status: 'accepted' }],
    ]) {
      const retried = projectDashboardReviewedCase({ ...reviewedCase,
        review: { ...reviewedCase.review, phase: 'changes-requested' },
        filingSummary: { ...filingSummary, jurisdictions: [filingSummary.jurisdictions[0],
          { ...filingSummary.jurisdictions[1], status, nextAction, attemptNumber: 2 }] } });
      assert.deepEqual(retried.returnReview, { state: 'changed' });
      assert.deepEqual(retried.filingUpdates, [{ jurisdiction: 'federal', status: 'accepted' },
        { jurisdiction: 'state', stateName: 'California', ...expected }]);
    }
  });

  test('unavailable cases retry only through the explicit supplied callback', () => {
    const record = readyRecord();
    record.returnReview = { state: 'unavailable' };
    record.actions = [];
    let retries = 0;
    const { tree, html, labels } = render(record, 'en', () => { retries++; });
    assert.equal(retries, 0);
    const retryButtons = elements(tree, node => node.type === Button && node.props.onClick);
    assert.equal(retryButtons.length, 1);
    assert.equal(retryButtons[0].props.children, labels.actions.retry);
    assert.ok(html.includes(labels.actions.retry));
    retryButtons[0].props.onClick();
    assert.equal(retries, 1);
    assert.equal(elements(render(record).tree, node => node.type === Button && node.props.onClick).length, 0);
    assert.equal(elements(render(readyRecord(), 'en', () => { retries++; }).tree,
      node => node.type === Button && node.props.onClick).length, 0);
    assert.equal(retries, 1);
  });

  test('Dashboard shows only the case from its current viewer, session and fresh read', async t => {
    let record = readyRecord();
    record.returnReview.practiceNextSteps = true;
    const { controller, server, requests } = fixture(t, { drafts: [],
      dashboard: ({ confirmed }) => ({ ...confirmed(), ...(record && { caseView: record }) }) });
    const { ClientDashboard, elements: dashboardElements } = await dashboardView(controller, 'en');
    function assertConcealed() {
      assert.equal(controller.getSnapshot().caseView, null);
      const page = ClientDashboard();
      assert.equal(dashboardElements(page, node => node.type === 'client-case-view').length, 0);
      if (controller.getSnapshot().phase !== 'active') {
        assert.equal(dashboardElements(page, node => node.type === 'window-artwork').length, 0);
      }
      assert.equal(JSON.stringify(page).includes(copyHref), false);
    }
    assertConcealed();
    await ready(controller);
    const active = ClientDashboard();
    assert.equal(active.type, 'client-case-view');
    assert.equal(active.props.record, record);
    assert.equal(active.props.locale, 'en');
    assert.deepEqual(active.props.viewer, server.viewer);
    assert.equal(active.props.onAccessDenied, controller.refreshAccess);
    assert.deepEqual(controller.getSnapshot().caseView.viewer, server.viewer);
    assert.equal(controller.getSnapshot().caseView.session.signInId, server.session.signInId);
    controller.session.conceal();
    assertConcealed();
    record = null;
    server.session = { ...server.session,
      serverNow: new Date(Date.parse(server.session.serverNow) + 1_000).toISOString() };
    await controller.session.resume();
    assert.equal(controller.getSnapshot().phase, 'active');
    assert.equal(requests.dashboard.length, 2);
    assert.equal(controller.getSnapshot().profile.session.serverNow, server.session.serverNow);
    assertConcealed();
    record = { ...readyRecord(), returnReview: { state: 'withdrawn' } };
    server.drafts = [fixtures.draft(fixtures.caseB, 1)];
    await controller.session.resume();
    const fresh = ClientDashboard();
    const [panel] = dashboardElements(fresh, node => node.type === 'client-case-view');
    assert.equal(panel.props.record, record);
    assert.equal(panel.props.embedded, true);
    assert.ok(dashboardElements(fresh, node => node.props['data-dashboard-draft'] === fixtures.caseB).length);
    assert.equal(dashboardElements(fresh, node => node.type === 'window-artwork').length, 0,
      'The admitted case owns the photo controls when a draft is also displayed.');
    assert.equal(requests.dashboard.length, 3, 'Rendering a case alongside a draft does not start another private request.');
  });
});

describe('Dashboard draft actions', () => {
  const { load, draft, caseA, caseB, userId, fixture, ready, intake, timestamp } = fixtures;

  test('the Resume service checks access after both row locks and again before returning the draft', async () => {
    const require = createRequire(import.meta.url);
    const { APIError, isAPIError } = require('better-auth/api');
    const [loadIntake, loadIntakeFlowModel] = await Promise.all([
      compileSource('server/tax-filing-cases/intake.ts'),
      compileSource('features/client-account/intake-flow-model.ts'),
    ]);
    const loadFixture = load();
    const intakeContracts = loadFixture('client-account/intake-contracts');
    const intakeFlowModel = loadIntakeFlowModel({
      zod: require('zod'), './intake-contracts': intakeContracts,
      './residence-states': loadFixture('client-account/residence-states'),
    });
    const answer = intake(caseA);
    const binding = fixtures.confirmed().profile.viewer;
    const accountTable = { id: 'user-id' };
    const caseTable = { id: 'case-id', createdByUserId: 'creator', taxYear: 'tax-year', serviceCode: 'service', workflowState: 'workflow' };
    const intakeTable = { taxFilingCaseId: 'case-id' };
    const guidedIntakeTable = { taxFilingCaseId: 'case-id', guidedAnswers: 'guided-answers', documentReceipts: 'document-receipts' };
    const membershipTable = { taxFilingCaseId: 'case-id', userId: 'member', revokedAt: 'revoked' };

    for (const denyAt of [null, 2, 3, 4]) {
      const events = [];
      let checks = 0;
      async function checkAccess(predicate) {
        if (predicate !== undefined) assert.equal(typeof predicate.getSQL, 'function');
        events.push(predicate === undefined ? 'access' : 'access and ownership');
        if (++checks === denyAt) throw new APIError('FORBIDDEN', { code: 'SESSION_IDLE_EXPIRED' });
      }
      const transaction = {
        async execute() {},
        select: () => ({ from: table => ({ where: () => ({
          async for(strength) {
            assert.equal(strength, 'share');
            if (table === accountTable) return [{ id: userId }];
            if (table === caseTable) { events.push('case lock'); return [{ id: caseA }]; }
            assert.equal(table, intakeTable);
            events.push('intake lock');
            return [{ ...answer.answers, revision: answer.revision, updatedAt: new Date(answer.updatedAt) }];
          },
          then(resolve, reject) {
            return Promise.resolve().then(() => assert.fail('Ordinary Resume checks draft scope with the bound session clock.'))
              .then(resolve, reject);
          },
        }) }) }),
      };
      const { readOwnIntake } = loadIntake({
        'server-only': {}, 'node:crypto': require('node:crypto'), 'better-auth/api': { APIError, isAPIError },
        'drizzle-orm': require('drizzle-orm'), '../../database/audit-events': {},
        '../../database/authentication': { user: accountTable }, '../../database/tax-filing-case-intake': { taxFilingCaseIntake: intakeTable },
        '../../database/tax-filing-case-guided-intake': { taxFilingCaseGuidedIntake: guidedIntakeTable }, '../../database/tax-filing-case-intake-versions': {},
        '../../database/tax-filing-case-intake-submissions': {}, '../../database/tax-filing-case-preparation': {},
        '../../database/staff-workspace': {},
        '../../database/tax-filing-cases': { taxFilingCase: caseTable, taxFilingCaseClientAccess: membershipTable },
        '../../features/client-account/intake-contracts': intakeContracts,
        '../../features/client-account/intake-flow-model': intakeFlowModel,
        '../../features/client-account/intake-review-model': {},
        './intake-guided': { isQuestionsOnlyGuidedIntakeAdapter: () => false,
          mockIntakeReview: guided => { assert.equal(guided, undefined); return undefined; } },
        './intake-versions': {}, './document-model': {},
        '../authentication/account-session-policy': { selectAccountSessionPolicy: async () => 'client' },
        '../authentication/current-session': { resolveCurrentSession: async () => binding },
        '../authentication/session-access': { async lockDashboardSessionAccess() {
          await checkAccess();
          return { assertCurrent: checkAccess };
        } },
        '../database': { getDatabase: () => ({ transaction: work => work(transaction) }) },
        './transactions': { lockActor() { assert.fail('The ordinary Intake read uses the bound Account guard.'); } },
      });
      const read = readOwnIntake(new globalThis.Headers(), { taxFilingCaseId: caseA });
      if (denyAt === null) assert.deepEqual(await read, { viewerUserId: userId, intake: answer });
      else await assert.rejects(read, { statusCode: 403 });
      const throughCase = ['access', 'case lock', 'access and ownership'];
      const throughIntake = [...throughCase, 'intake lock', 'access and ownership'];
      const expected = denyAt === 2 ? throughCase : denyAt === 3 ? throughIntake : [...throughIntake, 'access and ownership'];
      assert.deepEqual(events, expected);
    }
  });

  test('Navigating to the Dashboard supersedes an in-flight access read from Account', async t => {
    const previous = Promise.withResolvers();
    const { controller, calls, requests } = fixture(t, {
      initialView: null,
      status: () => previous.promise,
      dashboard: ({ confirmed }) => confirmed(),
    });
    const accountCheck = controller.refresh();
    assert.equal(requests.status.length, 1);
    controller.setIntakeView('dashboard');
    assert.equal(requests.status[0].aborted, true);
    await setImmediate();
    assert.equal(requests.dashboard.length, 1);
    previous.resolve(fixtures.sessionPolicy);
    await accountCheck;
    assert.deepEqual([requests.profile, calls.list], [[], []]);
    assert.equal(controller.intake.getSnapshot().phase, 'summary');
  });

  test('confirmed access keeps a failed draft projection recoverable through the current list action', async t => {
    const { controller, calls, requests, server } = fixture(t, {
      dashboard: ({ confirmed }) => ({ ...confirmed(), drafts: null }),
    });
    await ready(controller);
    assert.equal(controller.intake.getSnapshot().phase, 'unavailable');
    assert.equal(controller.intake.getSnapshot().answers, null);
    assert.deepEqual(calls.list, []);
    assert.equal(await controller.retryDashboardIntake(), true);
    assert.equal(controller.intake.getSnapshot().phase, 'summary');
    assert.deepEqual(controller.intake.getSnapshot().drafts, server.drafts);
    assert.deepEqual(calls, { list: [{ includeProgress: true }], read: [], create: [], save: [] });
    assert.equal(requests.dashboard.length, 1);
    assert.deepEqual([requests.status, requests.profile], [[], []]);
  });

  test('Dashboard asks for progress and does not open or create the only listed draft', async t => {
    const { controller, calls } = fixture(t, { drafts: [draft(caseA, 0)] });
    await ready(controller);
    assert.deepEqual(calls, { list: [{ includeProgress: true }], read: [], create: [], save: [] });
    const view = controller.intake.getSnapshot();
    assert.equal(view.phase, 'summary');
    assert.equal(view.drafts[0].answeredCount, 0);
    assert.equal(view.intake, null);
    assert.equal(view.answers, null);
    assert.equal(await controller.openDashboardIntake(), null);
    assert.equal(calls.create.length, 0);
  });

  test('Resume reads the chosen case once and restores focus to the same row on return', async t => {
    for (const routeFirst of [false, true]) for (const trusted of [false, true]) {
      const gate = Promise.withResolvers(), routes = [];
      const { controller, calls, requests } = fixture(t, { read: () => gate.promise });
      await ready(controller);
      const result = { viewerUserId: userId, intake: { ...intake(caseB), questionnaireMode: 'questions-only',
        documentReceipts: [], answers: { ...intake(caseB).answers, guided: { questionnaireVersion: 2 } } },
        documents: { viewerUserId: userId, taxFilingCaseId: caseB, revision: 2,
          actor: 'primary', onBehalfAllowed: false, items: [], failedUpload: null } };
      const gesture = trusted ? controller.recordActivity(false, caseB) : null;
      assert.equal(typeof gesture, trusted ? 'number' : 'object');
      const opening = controller.openDashboardIntake(caseB, id => routes.push(id));
      if (trusted) controller.cancelDashboardResumeActivity(gesture);
      if (trusted) {
        controller.recordActivity(false); // A second press can target the now-disabled Resume action.
        controller.recordActivity(true); // Ordinary input cannot restart the same overlap.
      }
      assert.equal(requests.activity.length, 0, 'An actual read retains its genuine renewal until it settles.');
      assert.deepEqual(routes, [caseB]);
      assert.deepEqual(calls.read.map(call => call.input), [{ taxFilingCaseId: caseB }]);
      assert.equal(controller.intake.getSnapshot().busy, true);
      assert.deepEqual([controller.intake.getSnapshot().intake, controller.intake.getSnapshot().answers,
        controller.intake.getSnapshot().documents], [null, null, null]);
      if (routeFirst) {
        controller.setIntakeView('intake', caseB);
        assert.equal(calls.read[0].signal.aborted, false);
        assert.equal(controller.takeDashboardIntakeEntry(), false);
      }
      gate.resolve(result);
      assert.equal(await opening, caseB);
      if (!routeFirst) {
        assert.equal(controller.intake.getSnapshot().phase, 'summary');
        assert.deepEqual([controller.intake.getSnapshot().answers, controller.intake.getSnapshot().documents], [null, null]);
        controller.setIntakeView('intake', caseB);
      }
      assert.equal(controller.intake.getSnapshot().phase, 'editing');
      assert.equal(controller.intake.getSnapshot().intake.taxFilingCaseId, caseB);
      assert.equal(controller.intake.getSnapshot().answers.dependentCount, 0);
      assert.deepEqual(controller.intake.getSnapshot().documents, result.documents);
      assert.equal(calls.read.length, 1);
      assert.equal(requests.admit.length, 0, 'A matching pending or completed handoff needs no second admission.');
      assert.equal(calls.create.length, 0);
      assert.equal(requests.activity.length, trusted ? 1 : 0, 'Programmatic Resume creates no activity; a genuine activation renews once.');
      assert.equal(controller.takeDashboardIntakeEntry(), true);
      assert.equal(controller.takeDashboardIntakeEntry(), false);
      controller.setIntakeView('intake', caseB);
      assert.equal(controller.takeDashboardIntakeEntry(), false);
      controller.intake.edit({ dependentCount: 3 });
      controller.intake.discardUnsavedAnswers();
      assert.equal(controller.intake.getSnapshot().answers.dependentCount, 0);
      assert.equal(controller.intake.getSnapshot().hasUnsavedWork, false);
      controller.setIntakeView('dashboard');
      await setImmediate();
      assert.equal(controller.takeDashboardIntakeReturn(), caseB);
      assert.equal(controller.takeDashboardIntakeReturn(), null);
      assert.deepEqual(calls.list, [{ includeProgress: true }, { includeProgress: true }]);
      assert.equal(calls.save.length, 0);
    }
  });

  test('a failed known-case handoff offers explicit retry before or after route entry', async t => {
    for (const routeFirst of [false, true]) {
      const gate = Promise.withResolvers();
      const { controller, calls, requests } = fixture(t, { read: () => gate.promise });
      await ready(controller);
      controller.recordActivity(false, caseB);
      const opening = controller.openDashboardIntake(caseB, () => {});
      if (routeFirst) controller.setIntakeView('intake', caseB);
      gate.reject(new Error('Synthetic read failure'));
      assert.equal(await opening, null);
      if (!routeFirst) controller.setIntakeView('intake', caseB);
      const failed = controller.intake.getSnapshot();
      assert.equal(failed.phase, 'unavailable');
      assert.equal(failed.error, 'INTAKE_UNAVAILABLE');
      assert.equal(failed.busy, false);
      assert.deepEqual([failed.intake, failed.answers, failed.documents], [null, null, null]);
      assert.equal(controller.takeDashboardIntakeEntry(), false);
      assert.equal(calls.read.length, 1);
      assert.equal(requests.activity.length, 1, 'A failed read still settles its genuine renewal once for the admitted viewer.');
      assert.equal(requests.admit.length, 0, 'Failure must not silently restart the request.');
      await controller.retryIntake();
      await setImmediate();
      assert.equal(requests.admit.length, 1);
      assert.deepEqual(requests.admit[0].input, { open: { exactTaxFilingCaseId: caseB }, expectedViewerUserId: userId });
      assert.equal(controller.intake.getSnapshot().phase, 'editing');
      assert.equal(controller.intake.getSnapshot().intake.taxFilingCaseId, caseB);
      assert.equal(calls.read.length, 1);
    }
  });

  test('the next explicit Resume replaces an unentered settled choice after canceled navigation', async t => {
    for (const failed of [false, true]) {
      const first = Promise.withResolvers(), second = Promise.withResolvers(), routes = [];
      let reads = 0;
      const { controller, calls, requests } = fixture(t, { read: () => ++reads === 1 ? first.promise : second.promise });
      await ready(controller);
      const old = controller.openDashboardIntake(caseA, id => routes.push(id));
      if (failed) first.reject(new Error('Synthetic canceled-route failure'));
      else first.resolve({ viewerUserId: userId, intake: intake(caseA) });
      assert.equal(await old, failed ? null : caseA);
      assert.equal(controller.intake.getSnapshot().phase, 'summary');
      assert.equal(controller.intake.getSnapshot().intake, null);
      const next = controller.openDashboardIntake(caseB, id => {
        routes.push(id); controller.setIntakeView('intake', id);
      });
      assert.deepEqual(routes, [caseA, caseB]);
      assert.equal(calls.read.length, 2);
      assert.equal(controller.intake.getSnapshot().answers, null);
      second.resolve({ viewerUserId: userId, intake: intake(caseB) });
      assert.equal(await next, caseB);
      assert.equal(controller.intake.getSnapshot().intake.taxFilingCaseId, caseB);
      assert.equal(requests.admit.length, 0);
      assert.equal(controller.takeDashboardIntakeEntry(), true);
      assert.equal(controller.takeDashboardIntakeEntry(), false);
    }
  });

  test('an older Resume cannot cross a changed epoch, sign-in group, policy or native session', async t => {
    for (const change of ['epoch', 'group', 'policy', 'native-session', 'heartbeat-revision']) {
      const gate = Promise.withResolvers();
      const { controller, calls, requests, server } = fixture(t, { read: () => gate.promise });
      await ready(controller);
      controller.recordActivity(false, caseB);
      const opening = controller.openDashboardIntake(caseB, id => controller.setIntakeView('intake', id));
      if (change === 'epoch') await controller.refreshProfile();
      else if (change === 'native-session') {
        server.viewer = { ...server.viewer, sessionId: 'replacement-native-session' };
        await controller.refreshProfile();
      } else {
        server.session = { ...server.session,
          ...(change === 'group' ? { signInId: '33333333-3333-4333-8333-333333333333' } : {}),
          ...(change === 'policy' ? { policy: 'staff', warningAt: timestamp(240_000), idleExpiresAt: timestamp(300_000) } : {}),
          ...(change === 'heartbeat-revision' ? { revision: '44444444-4444-4444-8444-444444444444' } : {}) };
        await controller.session.activity(true);
      }
      gate.resolve({ viewerUserId: userId, intake: { ...intake(caseB), answers: {
        ...intake(caseB).answers, dependentCount: 9 } } });
      const accepted = await opening;
      await setImmediate();
      assert.equal(calls.read.length, 1);
      assert.equal(requests.activity.length, ['group', 'policy', 'heartbeat-revision'].includes(change) ? 1 : 0,
        'An obsolete activation cannot renew a changed binding; a heartbeat revision keeps the ordinary throttle.');
      if (change === 'native-session') {
        assert.equal(accepted, null);
        assertDashboardHidden(controller);
        assert.equal(requests.admit.length, 0);
        assert.equal(controller.takeDashboardIntakeEntry(), false);
      } else if (change === 'heartbeat-revision') {
        assert.equal(accepted, caseB);
        assert.equal(controller.intake.getSnapshot().answers.dependentCount, 9);
        assert.equal(requests.admit.length, 0);
        assert.equal(controller.takeDashboardIntakeEntry(), true);
        assert.equal(controller.takeDashboardIntakeEntry(), false);
      } else {
        assert.equal(accepted, null);
        assert.equal(requests.admit.length, 1, 'The entered exact page needs a fresh bound admission.');
        assert.equal(controller.intake.getSnapshot().phase, 'editing');
        assert.equal(controller.intake.getSnapshot().answers.dependentCount, 0, 'Old answers cannot replace the fresh admission.');
        assert.equal(controller.takeDashboardIntakeEntry(), false);
      }
    }
  });


  test('opening feedback stays beside the selected draft during its read and route transition', async t => {
    let result = Promise.withResolvers();
    const { controller, calls } = fixture(t, { read: () => result.promise });
    await ready(controller);
    const { ClientDashboard, elements, paths, dashboardLabels, setLocale, finishNavigation } = await dashboardView(controller);

    function row(page, id) {
      const ownsCase = node => node.props['data-dashboard-draft'] === id;
      const [item] = elements(page, node => node.type === 'li' && elements(node, ownsCase).length === 1);
      const [button] = elements(item, ownsCase);
      const [status] = elements(item, node => node.props.role === 'status');
      return { button: button.props, status: status.props.children };
    }

    const page = ClientDashboard();
    const [windowScene] = elements(page, node => node.props.className === 'dashboard-window-scene');
    const [artwork] = elements(windowScene, node => node.type === 'window-artwork');
    assert.equal(artwork.props.compact, true);
    assert.equal(artwork.props.section, 'income');
    assert.equal(elements(page, node => node.type === 'window-artwork').length, 1);
    assert.equal(elements(page, node => node.props.className?.includes('dashboard-window-panel'))
      .flatMap(panel => elements(panel, node => node.type === 'window-artwork')).length, 0);
    row(page, caseB).button.onClick();
    row(page, caseA).button.onClick(); // A second click before rerender must not replace the selected feedback.
    const pending = ClientDashboard();
    assert.equal(row(pending, caseA).status, '');
    assert.equal(row(pending, caseB).status, dashboardLabels.sw.access.opening);
    assert.equal(row(pending, caseB).button.disabled, true);
    assert.deepEqual(calls.read.map(call => call.input), [{ taxFilingCaseId: caseB }]);
    assert.deepEqual(paths, ['/dashboard/tax-filing-cases/' + caseB + '/intake']);

    result.reject(new Error('Synthetic request failure'));
    await setImmediate();
    finishNavigation(); // The transition was canceled; the user is still on Dashboard.
    const failed = ClientDashboard();
    assert.equal(row(failed, caseB).status, '');
    assert.equal(row(failed, caseB).button.disabled, false);
    assert.deepEqual(elements(failed, node => node.props.role === 'alert').map(node => node.props.children),
      [dashboardLabels.sw.access.openFailed]);

    setLocale('en');
    result = Promise.withResolvers();
    row(ClientDashboard(), caseA).button.onClick();
    result.resolve({ viewerUserId: userId, intake: intake(caseA) });
    await setImmediate();
    assert.deepEqual(paths, ['/dashboard/tax-filing-cases/' + caseB + '/intake',
      '/dashboard/tax-filing-cases/' + caseA + '/intake']);
    assert.equal(row(ClientDashboard(), caseA).status, dashboardLabels.en.access.opening);
    assert.equal(row(ClientDashboard(), caseB).status, '');
    controller.session.conceal();
    assert.equal(elements(ClientDashboard(), node => node.type === 'li').length, 0);
    assert.equal(elements(ClientDashboard(), node => node.type === 'window-artwork').length, 0);
  });

  test('the filing summary links to its exact draft and opens it only after admission', async t => {
    const result = Promise.withResolvers();
    const { controller, calls, server } = fixture(t, { drafts: [], read: () => result.promise });
    await ready(controller);
    const { ClientDashboard, ClientDashboardSkeleton, elements, paths, dashboardLabels } = await dashboardView(controller, 'en');
    const summaryLink = () => elements(ClientDashboard(), node => node.type === 'a'
      && node.props.className === 'dashboard-case-meta')[0];
    assert.equal(summaryLink(), undefined);
    const initialArtwork = elements(ClientDashboard(), node => node.type === 'window-artwork')[0];
    assert.equal(initialArtwork.props.section, 'filing');
    assert.equal(initialArtwork.props.compact, true);
    const [initialHeading] = elements(ClientDashboard(), node => node.type === 'h1');
    assert.equal(initialHeading.props.children, dashboardLabels.en.greetings.welcome);
    assert.equal(elements(ClientDashboard(), node => node.props.className === 'dashboard-hero-description')[0].props.children,
      dashboardLabels.en.filing.firstBody);

    server.drafts = [draft(caseA, 0)];
    assert.equal(await controller.retryDashboardIntake(), true);
    const welcome = ClientDashboard();
    const [progress] = elements(welcome, node => node.props.className === 'dashboard-progress');
    assert.equal(progress.props.children[0].props.children, dashboardLabels.en.filing.progress.zero);
    assert.equal(elements(welcome, node => node.props.className === 'dashboard-hero-description').length, 0);

    server.drafts = [draft(caseA, 1)];
    assert.equal(await controller.retryDashboardIntake(), true);
    const resumed = ClientDashboard();
    const [resumedArtwork] = elements(resumed, node => node.type === 'window-artwork');
    assert.equal(resumedArtwork.props.section, 'income');
    assert.equal(resumedArtwork.props.compact, true);
    assert.equal(elements(resumed, node => node.type === 'h1')[0].props.children, dashboardLabels.en.drafts.resume);
    const [hero] = elements(resumed, node => node.props.className === 'dashboard-hero dashboard-window');
    assert.equal(elements(hero, node => node.props.className === 'dashboard-case-meta').length, 0);
    const skeleton = ClientDashboardSkeleton({ title: dashboardLabels.en.title, description: dashboardLabels.en.filing.firstBody, draftRows: 1 });
    assert.equal(skeleton.props['aria-busy'], 'true');
    assert.equal(elements(skeleton, node => node.type === 'window-artwork' || node.type === 'button' || node.type === 'a').length, 0);
    const [skeletonHero] = elements(skeleton, node => node.props.className === 'dashboard-hero dashboard-window');
    assert.equal(elements(skeletonHero, node => node.props.className === 'dashboard-case-meta').length, 0);
    assert.equal(elements(skeleton, node => node.props.className === 'dashboard-case-meta').length, 1);
    const link = summaryLink();
    assert.equal(link.props.href, `/dashboard/tax-filing-cases/${caseA}/intake`);
    assert.equal(link.props.prefetch, false);
    assert.equal(link.props['data-dashboard-draft'], caseA);
    assert.equal(link.props['aria-disabled'], undefined);
    assert.equal(elements(link, node => node.props.className === 'sr-only')[0].props.children, dashboardLabels.en.drafts.resume);
    assert.deepEqual(calls.read, []);

    let prevented = 0;
    const event = { preventDefault() { prevented++; } };
    link.props.onNavigate(event);
    assert.equal(prevented, 1);
    assert.equal(summaryLink().props['aria-disabled'], true);
    summaryLink().props.onNavigate(event);
    assert.equal(prevented, 2);
    const statuses = elements(ClientDashboard(), node => node.props.role === 'status');
    assert.equal(statuses.filter(node => node.props.children === dashboardLabels.en.access.opening).length, 1);
    assert.equal(statuses.find(node => node.props.children === dashboardLabels.en.access.opening).props.className, 'sr-only');
    assert.deepEqual(calls.read.map(call => call.input), [{ taxFilingCaseId: caseA }]);
    assert.deepEqual(paths, [link.props.href], 'The known route starts before its read completes.');

    result.resolve({ viewerUserId: userId, intake: intake(caseA) });
    await setImmediate();
    assert.deepEqual(paths, [link.props.href]);
    assert.equal(calls.create.length, 0);
    controller.session.conceal();
    assert.equal(summaryLink(), undefined);
  });

  test('filing artwork uses distinct prepared responsive sources and does not compete with the draft', async () => {
    const require = createRequire(import.meta.url);
    const { renderToStaticMarkup } = require('react-dom/server');
    const loadArtwork = await compileSource('features/client-dashboard/filing-artwork.tsx');
    const { FilingArtwork } = loadArtwork({
      'react/jsx-runtime': require('react/jsx-runtime'),
      'next/image': require('next/image'),
      './filing-artwork.css': {},
    });
    for (const [stage, loading] of [['tax-questions', 'eager'], ['documents', 'lazy']]) {
      const markup = renderToStaticMarkup(FilingArtwork({ stage }));
      assert.match(markup, /<picture[^>]+aria-hidden="true"/);
      assert.match(markup, /type="image\/avif".*288w.*384w.*576w.*756w/);
      assert.match(markup, /type="image\/webp".*288w.*384w.*576w.*756w/);
      assert.match(markup, new RegExp(`loading="${loading}"`));
      assert.match(markup, /fetchPriority="low"/i);
      assert.match(markup, /alt=""/);
      assert.ok(!markup.includes('/_next/image') && !markup.includes('rel="preload"'));
      const sources = [...new Set(markup.match(/\/images\/client-dashboard\/neighborhood-moments\/[\w-]+\.(avif|webp)/g))];
      assert.equal(sources.length, 8);
      for (const source of sources) {
        assert.ok(source.includes(`/${stage}-`));
        const content = await readFile(new URL(`../../public${source}`, import.meta.url));
        assert.ok(content.byteLength < 32 * 1024);
      }
    }

    const loadWindow = await compileSource('features/client-account/intake-chapter-artwork.tsx');
    const react = require('react');
    const { WindowArtwork } = loadWindow({
      'react/jsx-runtime': require('react/jsx-runtime'), react, 'react-dom': require('react-dom'),
      'lucide-react': require('lucide-react'), 'next/image': require('next/image'),
      '@/components/controls/button': { Button: 'button' },
      './context': { useClientAccount: () => ({ intakeLabels: require('../../message-catalogs/account/intake/en.json') }) },
    });
    for (const [section, compact, expected] of [['filing', true, 'family'], ['income', true, 'work'],
      ['review', true, 'family'], ['review', false, 'records']]) {
      const markup = renderToStaticMarkup(react.createElement(WindowArtwork, { section, compact }));
      assert.equal(markup.match(/<picture /g)?.length, 1);
      assert.ok(markup.includes(`data-photo-id="${expected}"`));
      const urls = [...new Set(markup.match(/\/images\/[^" ]+\.(?:avif|webp)/g))];
      const widths = compact ? [1186, 1586] : [886, 1186, 1586];
      assert.deepEqual(urls, widths.flatMap(width => ['avif', 'webp'].map(format =>
        `/images/intake-chapters/${expected}-window-${width}.${format}`)));
      assert.match(markup, /<img[^>]*alt=""/);
      assert.match(markup, /data-photo-playing="false"/);
    }
  });

  test('Returning from questions uses one fresh Dashboard read and restores focus to the chosen draft', async t => {
    const { controller, calls, requests, server } = fixture(t, { dashboard: ({ confirmed }) => confirmed() });
    await ready(controller);
    assert.equal(await controller.openDashboardIntake(caseB), caseB);
    controller.setIntakeView('intake', caseB);
    server.drafts = [draft(caseA, 1), draft(caseB, 3)];

    controller.setIntakeView('dashboard');
    assert.equal(controller.takeDashboardIntakeReturn(), null);
    await setImmediate();
    assert.equal(requests.dashboard.length, 2);
    assert.deepEqual([requests.status, requests.profile, calls.list], [[], [], []]);
    assert.deepEqual(controller.intake.getSnapshot().drafts, server.drafts);
    assert.equal(controller.takeDashboardIntakeReturn(), caseB);
  });

  test('a lost Start response keeps the exact key when a later read sees the created draft', async t => {
    let attempts = 0;
    const { controller, calls } = fixture(t, {
      drafts: [],
      create(_input, server, IntakeRequestError) {
        if (++attempts === 1) {
          server.drafts = [draft(caseA, 0)];
          throw new IntakeRequestError('INTAKE_UNAVAILABLE', 503);
        }
        return { viewerUserId: userId, intake: { ...intake(caseA),
          answers: { filingStatus: null, residenceState: null, dependentCount: null } } };
      },
    });
    await ready(controller);
    assert.deepEqual(calls.create, []);
    const destinations = [];
    assert.equal(await controller.openDashboardIntake(undefined, id => destinations.push(id)), null);
    assert.deepEqual(destinations, [], 'Start does not guess its case route before acknowledgement.');
    const pending = controller.intake.getSnapshot();
    assert.equal(pending.phase, 'summary');
    assert.equal(pending.saveState, 'unconfirmed');
    assert.equal(pending.pendingOperation, 'create');

    assert.equal(await controller.retryDashboardIntake(), true);
    assert.equal(controller.intake.getSnapshot().drafts[0].taxFilingCaseId, caseA);
    assert.equal(calls.create.length, 1);
    assert.equal(await controller.openDashboardIntake(caseA), null);
    assert.equal(await controller.openDashboardIntake(undefined, id => destinations.push(id)), caseA);
    assert.deepEqual(destinations, [], 'The overlap hook does not change Start acknowledgement behavior.');
    assert.equal(calls.create.length, 2);
    assert.deepEqual(calls.create[0], calls.create[1]);
    controller.setIntakeView('intake', caseA);
    assert.equal(controller.intake.getSnapshot().intake.taxFilingCaseId, caseA);
    assert.deepEqual(calls.read, []);
    assert.equal(calls.list.length, 2);
  });

  test('Start finding several eligible drafts refreshes the list and waits for a choice', async t => {
    const { controller, calls } = fixture(t, {
      drafts: [],
      create(_input, server, IntakeRequestError) {
        server.drafts = [draft(caseA, 1), draft(caseB, 2)];
        throw new IntakeRequestError('INTAKE_SELECTION_REQUIRED', 409);
      },
    });
    await ready(controller);
    const destinations = [];
    assert.equal(await controller.openDashboardIntake(undefined, id => destinations.push(id)), null);
    assert.deepEqual(destinations, []);
    assert.equal(controller.intake.getSnapshot().phase, 'summary');
    assert.equal(controller.intake.getSnapshot().pendingOperation, null);
    assert.equal(controller.intake.getSnapshot().drafts.length, 2);
    assert.deepEqual(calls.list, [{ includeProgress: true }, { includeProgress: true }]);
    assert.deepEqual(calls.read, []);
    assert.equal(calls.create.length, 1);
  });

  test('concealment aborts a selected read and suppresses a late result and focus intent', async t => {
    for (const back of [false, true]) for (const rejection of [false, true]) {
      const gate = Promise.withResolvers();
      const { controller, calls, requests } = fixture(t, {
        read: () => gate.promise, dashboard: ({ confirmed }) => confirmed(),
      });
      await ready(controller);
      controller.recordActivity(false, caseB);
      const opening = controller.openDashboardIntake(caseB, id => controller.setIntakeView('intake', id));
      assert.equal(controller.intake.getSnapshot().busy, true);
      assert.equal(controller.intake.getSnapshot().answers, null);
      if (back) controller.setIntakeView('dashboard');
      else controller.session.conceal();
      assert.equal(calls.read[0].signal.aborted, true);
      await setImmediate();
      const afterAction = controller.intake.getSnapshot();
      if (back) {
        assert.equal(afterAction.phase, 'summary');
        assert.equal(requests.dashboard.length, 2);
      }
      if (rejection) gate.reject(new Error('Synthetic late failure after abort'));
      else gate.resolve({ viewerUserId: userId, intake: intake(caseB) });
      assert.equal(await opening, null);
      assert.equal(controller.intake.getSnapshot(), afterAction,
        'An ignored abort cannot erase the newer page or restore private content.');
      assert.equal(requests.activity.length, 0, 'Back and concealment discard the prior activation before its read settles.');
      assert.deepEqual([afterAction.intake, afterAction.answers, afterAction.documents], [null, null, null]);
      assert.equal(controller.takeDashboardIntakeEntry(), false);
      if (back) {
        assert.equal(controller.takeDashboardIntakeReturn(), caseB);
        assert.equal(controller.takeDashboardIntakeReturn(), null);
      } else {
        assert.equal(afterAction.phase, 'concealed');
        assert.deepEqual(afterAction.drafts, []);
        assert.equal(controller.takeDashboardIntakeReturn(), null);
      }
      assert.equal(calls.read.length, 1);
      assert.equal(requests.admit.length, 0);
    }
  });

  test('ordinary discard and Dashboard foreground confirmation preserve an unconfirmed save for its case', async t => {
    let attempts = 0;
    const { controller, calls, requests } = fixture(t, {
      dashboard: ({ confirmed }) => confirmed(),
      save(input, IntakeRequestError) {
        if (++attempts === 1) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 503);
        return { viewerUserId: userId, intake: { ...intake(caseB), revision: 3, answers: input.answers } };
      },
    });
    await ready(controller);
    assert.equal(await controller.openDashboardIntake(caseB), caseB);
    controller.setIntakeView('intake', caseB);
    controller.intake.edit({ dependentCount: 3 });
    await controller.intake.save();
    controller.intake.discardUnsavedAnswers();
    assert.equal(controller.intake.getSnapshot().pendingOperation, 'save');
    controller.setIntakeView('dashboard');
    await setImmediate();
    assert.equal(requests.dashboard.length, 2);
    controller.session.conceal();
    assertDashboardHidden(controller);
    await controller.session.resume();
    assert.equal(requests.dashboard.length, 3);
    assert.equal(calls.save.length, 1);
    assert.equal(controller.dashboardPendingSaveCaseId(), caseB);
    assert.equal(await controller.openDashboardIntake(caseA), null);
    assert.equal(await controller.openDashboardIntake(caseB, () => {}), caseB);
    // Canceling presentation and choosing another case must preserve the exact uncertain write.
    assert.equal(await controller.openDashboardIntake(caseA), null);
    assert.equal(controller.dashboardPendingSaveCaseId(), caseB);
    assert.equal(controller.intake.getSnapshot().pendingOperation, 'save');
    assert.equal(calls.save.length, 1);
    assert.equal(await controller.openDashboardIntake(caseB), caseB);
    controller.setIntakeView('intake', caseB);
    assert.equal(controller.intake.getSnapshot().answers.dependentCount, 3);
    await controller.intake.retrySave();
    assert.equal(controller.intake.getSnapshot().saveState, 'saved');
    assert.deepEqual(calls.save[0], calls.save[1]);
  });

  test('list transport keeps the legacy projection and validates opted-in count shape', async () => {
    const requests = [];
    const { answeredCount: zero, ...legacy } = draft(caseA, 0);
    let row = legacy;
    const { createIntakeClient } = load(async (endpoint, init) => {
      assert.equal(endpoint, '/api/account/intake');
      assert.equal(init.credentials, 'same-origin');
      requests.push(JSON.parse(init.body));
      return globalThis.Response.json({ data: { viewerUserId: userId, drafts: [row] } });
    })('client-account/intake-client');
    const client = createIntakeClient();
    const signal = new globalThis.AbortController().signal;
    assert.deepEqual((await client.list({}, signal)).drafts, [legacy]);
    row = { ...legacy, answeredCount: zero };
    assert.deepEqual((await client.list({ includeProgress: true }, signal)).drafts, [row]);
    assert.deepEqual(requests, [
      { operation: 'list', input: {} },
      { operation: 'list', input: { includeProgress: true } },
    ]);
    const malformed = { code: 'INTAKE_UNAVAILABLE', statusCode: 502 };
    await assert.rejects(client.list({}, signal), malformed);
    row = legacy;
    await assert.rejects(client.list({ includeProgress: true }, signal), malformed);
    for (const answeredCount of [-1, 4, 1.5, '2']) {
      row = { ...legacy, answeredCount };
      await assert.rejects(client.list({ includeProgress: true }, signal), malformed);
    }
  });
});
