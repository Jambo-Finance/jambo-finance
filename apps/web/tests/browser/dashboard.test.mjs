import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { URL } from 'node:url';

async function compileEvaluator(file) {
  const ts = createRequire(import.meta.url)('typescript');
  const source = await readFile(new URL(`../../src/${file}`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    },
  });
  return new Function('module', 'exports', 'require', 'fetch', outputText);
}

async function compileSource(file) {
  const evaluate = await compileEvaluator(file);
  return imports => {
    const entry = { exports: {} };
    evaluate(entry, entry.exports, name => {
      assert.ok(Object.hasOwn(imports, name), `Unexpected import: ${name}`);
      return imports[name];
    }, globalThis.fetch);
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

  test('the Staff Workspace link appears above Dashboard content only with current admission', async () => {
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
    let context;
    const navigation = { useRouter: () => ({}), usePathname: () => '/dashboard',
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
    const { ClientAccountFrame } = loadFrame({ ...shared, 'next-intl': {}, '@/components/controls/button': button,
      '@/localization/navigation': navigation, '../authentication/flow-provider': {}, '../authentication/authentication-flow': {},
      '../authentication/use-session-redirect': { useSessionRedirect() {} }, '../authentication/reauthentication-dialog': {},
      '../authentication/continuation': { authenticationContinuationForPathname: () => '/dashboard',
        defaultAuthenticationContinuation: '/dashboard', withAuthenticationContinuation: href => href, withClientRecovery: href => href },
      '../authentication/client-session-recovery': {},
      '../client-dashboard/dashboard': { ClientDashboardSkeleton: () => null }, '../client-dashboard/labels': { dashboardLabels },
      '../client-dashboard/navigation': { ...workspace, ClientAccountNavigation: () => null },
      '../client-dashboard/session-lock': { dashboardSessionRecovery, ClientDashboardSessionLock: () => null },
      '../general-support/customer-support-skeleton': { CustomerSupportSkeleton: () => null },
      '../tax-filing-cases/client-conversation-skeleton': { ClientConversationSkeleton: () => null },
      '../tax-filing-cases/client-routes': clientRoutes,
      './page-skeletons': { AccountOverviewSkeleton: () => null, IntakePageSkeleton: () => null },
      '../staff-session/session-panel': { StaffSessionPanel: () => null }, './context': { useClientAccount: () => context },
      './account.css': {}, '../client-dashboard/shell.css': {}, '../authentication/screens.css': {},
    });
    const store = snapshot => ({ subscribe: () => () => {}, getServerSnapshot: () => snapshot, getSnapshot: () => snapshot });
    function render(policy, staffAccess, sessionPhase = 'ready', intakePhase = 'summary') {
      const profile = confirmed().profile;
      context = { locale, labels: { session: {}, access: {} }, intakeLabels: intakeLabels[locale],
        controller: { intake: store({ phase: intakePhase, drafts: [] }), session: store({ phase: sessionPhase }) },
        state: { phase: 'active', profile: { ...profile, session: { ...profile.session, policy } },
          reauthenticationKey: null, staffAccess },
      };
      return renderToStaticMarkup(react.createElement(ClientAccountFrame, null, react.createElement('section', { id: 'draft-content' })));
    }

    for (locale of ['en', 'sw']) {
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
  draftFailure, draftLockTimeouts = 0, draftAccessLock, retryLock, workspaceAllowed = false, workspaceFailure, onRollback } = {}) {
  const require = createRequire(import.meta.url);
  const { APIError, isAPIError } = require('better-auth/api');
  const auth = { isAPIError };
  const databaseSchema = { user: { id: 'id', name: 'name', email: 'email', emailVerified: 'email_verified' },
    passkey: { userId: 'user_id' } };
  const projections = [], proofChecks = [], finalChecks = [], rollbacks = [], statusRechecks = [];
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
    '../../database/authentication': databaseSchema,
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
    } },
    '../tax-filing-cases/intake-guided': { createQuestionsOnlyGuidedIntakeAdapter: () => undefined },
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
  });
  const { handleDashboardRequest } = loadDashboardHandler({
    'server-only': {}, './own-dashboard': { readOwnDashboard },
    './session-policy-handler': loadSessionHandler({ 'server-only': {}, 'better-auth/api': auth }),
  });
  return { projections, proofChecks, finalChecks, rollbacks, statusRechecks, get attempts() { return attempts; },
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
      }, fetch);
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

describe('Dashboard draft actions', () => {
  const { load, draft, caseA, caseB, userId, fixture, ready, intake, timestamp } = fixtures;

  test('the Resume service checks access after both row locks and again before returning the draft', async () => {
    const require = createRequire(import.meta.url);
    const { APIError, isAPIError } = require('better-auth/api');
    const loadIntake = await compileSource('server/tax-filing-cases/intake.ts');
    const answer = intake(caseA);
    const binding = fixtures.confirmed().profile.viewer;
    const accountTable = { id: 'user-id' };
    const caseTable = { id: 'case-id', createdByUserId: 'creator', taxYear: 'tax-year', serviceCode: 'service', workflowState: 'workflow' };
    const intakeTable = { taxFilingCaseId: 'case-id' };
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
        '../../database/tax-filing-case-guided-intake': {}, '../../database/tax-filing-case-intake-versions': {},
        '../../database/tax-filing-case-intake-submissions': {},
        '../../database/tax-filing-cases': { taxFilingCase: caseTable, taxFilingCaseClientAccess: membershipTable },
        '../../features/client-account/intake-contracts': load()('client-account/intake-contracts'),
        '../../features/client-account/intake-review-model': {},
        './intake-guided': { isQuestionsOnlyGuidedIntakeAdapter: () => false,
          mockIntakeReview: guided => { assert.equal(guided, undefined); return undefined; } },
        './intake-versions': {},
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

  async function dashboardView(controller, initialLocale = 'sw') {
    const require = createRequire(import.meta.url);
    const dashboardLabels = Object.fromEntries(['en', 'sw'].map(locale => [locale,
      require(`../../message-catalogs/dashboard/${locale}.json`)]));
    const loadDashboard = await compileSource('features/client-dashboard/dashboard.tsx');
    let selectedAction = null, navigating = false, locale = initialLocale;
    const paths = [];
    const { ClientDashboard } = loadDashboard({
      'react/jsx-runtime': require('react/jsx-runtime'),
      react: {
        useLayoutEffect() {}, useRef: () => ({ current: null }), useSyncExternalStore: (_subscribe, read) => read(),
        useState: () => [selectedAction, next => { selectedAction = typeof next === 'function' ? next(selectedAction) : next; }],
        useTransition: () => [navigating, work => { navigating = true; work(); }],
      },
      './filing-artwork': { FilingArtwork: 'filing-artwork' }, '@/components/controls/button': { Button: 'button' },
      '@/localization/navigation': { Link: 'a', useRouter: () => ({ push: path => paths.push(path) }) },
      '../client-account/context': { useClientAccount: () => ({ controller, locale, state: controller.getSnapshot() }) },
      '../tax-filing-cases/case-reference': { shortCaseReference: id => id.slice(0, 8) },
      '../tax-filing-cases/client-conversation-link': { ClientConversationLink: 'filing-conversation-link' },
      '../tax-filing-cases/client-routes': load()('tax-filing-cases/client-routes'),
      './greeting': { useDashboardGreeting: () => null }, './labels': { dashboardLabels }, './dashboard.css': {},
    });
    function elements(node, match) {
      if (Array.isArray(node)) return node.flatMap(child => elements(child, match));
      if (!node?.props) return [];
      return [...(match(node) ? [node] : []), ...elements(node.props.children, match)];
    }
    return { ClientDashboard, elements, paths, dashboardLabels, setLocale: next => { locale = next; },
      finishNavigation() { navigating = false; } };
  }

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
    assert.equal(elements(page, node => node.type === 'filing-artwork').length, 0);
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
    assert.equal(elements(ClientDashboard(), node => node.type === 'filing-artwork').length, 0);
  });

  test('the filing summary links to its exact draft and opens it only after admission', async t => {
    const result = Promise.withResolvers();
    const { controller, calls, server } = fixture(t, { drafts: [], read: () => result.promise });
    await ready(controller);
    const { ClientDashboard, elements, paths, dashboardLabels } = await dashboardView(controller, 'en');
    const summaryLink = () => elements(ClientDashboard(), node => node.type === 'a'
      && node.props.className === 'dashboard-case-meta')[0];
    assert.equal(summaryLink(), undefined);

    server.drafts = [draft(caseA, 1)];
    assert.equal(await controller.retryDashboardIntake(), true);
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
