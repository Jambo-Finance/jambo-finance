import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { URL } from 'node:url';

async function compileSource(file) {
  const ts = createRequire(import.meta.url)('typescript');
  const source = await readFile(new URL(`../../src/${file}`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const evaluate = new Function('module', 'exports', 'require', outputText);
  return imports => {
    const entry = { exports: {} };
    evaluate(entry, entry.exports, name => {
      assert.ok(Object.hasOwn(imports, name), `Unexpected import: ${name}`);
      return imports[name];
    });
    return entry.exports;
  };
}

describe('Dashboard entry', async () => {
  const load = await compileSource('app/route.ts');
  const cookies = createRequire(import.meta.url)('better-auth/cookies');
  function fixture({ admitted = true, cookie = '__Secure-better-auth.session_token=fixture',
    state = 'active', locale = 'sw' } = {}) {
    let reads = 0;
    const headers = new globalThis.Headers(cookie ? { cookie } : {});
    const request = { headers, cookies: { get(name) {
      assert.equal(name, 'JAMBO_FINANCE_LOCALE');
      return { value: locale };
    } } };
    const handlers = load({
      'better-auth/cookies': cookies,
      'next-intl': { hasLocale: (locales, value) => locales.includes(value) },
      '@/configuration/authentication-access': { isAuthenticationRequest: () => admitted },
      '@/localization/routing': { routing: { defaultLocale: 'en', locales: ['en', 'sw'] }, localeCookieName: 'JAMBO_FINANCE_LOCALE' },
      '@/server/authentication/own-account': { async readAccountSessionStatus(value) {
        assert.equal(value, headers);
        reads++;
        if (state === 'throws') throw new Error('Synthetic status failure');
        return { state };
      } },
    });
    return { request, handlers, reads: () => reads };
  }

  test('anonymous and non-admitted root requests redirect to the public homepage without a session read', async () => {
    for (const options of [{ cookie: '' }, { cookie: 'other=fixture' }, { admitted: false }]) {
      const { request, handlers, reads } = fixture(options);
      const response = await handlers.GET(request);
      assert.equal(response.status, 307);
      assert.equal(response.headers.get('location'), '/en');
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('vary'), 'Cookie');
      assert.equal(reads(), 0);
    }
  });

  test('active and warning sessions go directly to a supported localized Dashboard', async () => {
    for (const [state, locale, expected] of [
      ['active', 'sw', '/sw/dashboard'], ['warning', '//invalid.example', '/en/dashboard'],
    ]) {
      const { request, handlers, reads } = fixture({ state, locale });
      const response = await handlers.HEAD(request);
      assert.equal(response.status, 307);
      assert.equal(response.headers.get('location'), expected);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(reads(), 1);
    }
  });

  test('a session without confirmed Dashboard access goes to the public homepage', async () => {
    for (const state of ['locked', 'signed-out', 'setup-required', 'unavailable', 'throws']) {
      const { request, handlers, reads } = fixture({ state });
      assert.equal((await handlers.GET(request)).headers.get('location'), '/en');
      assert.equal(reads(), 1);
    }
  });
});

describe('Dashboard session recovery', async () => {
  const load = await compileSource('features/client-dashboard/session-lock.tsx');
  const { dashboardSessionRecovery } = load({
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
});

describe('Dashboard draft actions', async () => {
  const ts = createRequire(import.meta.url)('typescript');
  const modules = await Promise.all([
    'client-account/controller',
    'client-account/account-client',
    'client-account/intake-client',
    'client-account/intake-controller',
    'staff-session/controller',
    'authentication/reauthentication-state',
  ].map(async name => {
    const source = await readFile(new URL(`../../src/features/${name}.ts`, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    return [name, new Function('module', 'exports', 'require', 'fetch', outputText)];
  }));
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
        if (dependency === 'staff-session/http-client') return {};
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
  function fixture(t, options = {}) {
    const get = load();
    const { createClientAccountController } = get('client-account/controller');
    const { IntakeRequestError } = get('client-account/intake-client');
    const calls = { list: [], read: [], create: [], save: [] };
    const server = { drafts: options.drafts ?? [draft(caseA, 1), draft(caseB, 2)] };
    const controller = createClientAccountController({
      origin: 'https://dashboard.example.invalid',
      account: { async profile() {
        return { viewer, session: sessionPolicy, account: { id: userId, emailVerified: true },
          security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: false } };
      } },
      session: {
        async status() { return sessionPolicy; },
        async activity() { return sessionPolicy; },
        async lock() { assert.fail('Unexpected session lock'); },
      },
      async signOut() { assert.fail('Unexpected sign-out'); },
      intake: {
        async list(input) {
          calls.list.push(input);
          return { viewerUserId: userId, drafts: globalThis.structuredClone(server.drafts) };
        },
        async read(input, signal) {
          calls.read.push({ input, signal });
          if (options.read) return options.read(input, signal);
          return { viewerUserId: userId, intake: intake(input.taxFilingCaseId) };
        },
        async createOrResume(input) {
          calls.create.push(input);
          assert.ok(options.create, 'Dashboard opening must not create a draft');
          return options.create(input, server, IntakeRequestError);
        },
        async save(input) {
          calls.save.push(input);
          assert.ok(options.save, 'Unexpected save');
          return options.save(input, IntakeRequestError);
        },
      },
    });
    t.after(() => controller.dispose());
    controller.setIntakeView('dashboard');
    return { controller, calls };
  }
  async function ready(controller) {
    await controller.refresh();
    await setImmediate();
    assert.equal(controller.getSnapshot().phase, 'active');
  }

  test('Dashboard asks for progress and does not open or create the only listed draft', async t => {
    const { controller, calls } = fixture(t, { drafts: [draft(caseA, 0)] });
    await ready(controller);
    assert.deepEqual(calls, { list: [{ includeProgress: true }], read: [], create: [], save: [] });
    const view = controller.intake.getSnapshot();
    assert.equal(view.phase, 'summary');
    assert.equal(view.drafts[0].answeredCount, 0);
    assert.equal(view.intake, null);
    assert.equal(view.answers, null);
    assert.equal(await controller.openDashboardIntake(), false);
    assert.equal(calls.create.length, 0);
  });

  test('Resume reads the chosen case once and restores focus to the same row on return', async t => {
    const { controller, calls } = fixture(t);
    await ready(controller);
    assert.equal(await controller.openDashboardIntake(caseB), true);
    assert.deepEqual(calls.read.map(call => call.input), [{ taxFilingCaseId: caseB }]);
    assert.equal(controller.intake.getSnapshot().phase, 'summary');
    assert.equal(controller.intake.getSnapshot().intake, null);
    controller.setIntakeView('intake');
    assert.equal(controller.intake.getSnapshot().intake.taxFilingCaseId, caseB);
    assert.equal(controller.intake.getSnapshot().answers.dependentCount, 0);
    assert.equal(calls.list.length, 1);
    assert.equal(calls.read.length, 1);
    assert.equal(calls.create.length, 0);
    assert.equal(controller.takeDashboardIntakeEntry(), true);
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
    assert.equal(await controller.openDashboardIntake(), false);
    const pending = controller.intake.getSnapshot();
    assert.equal(pending.phase, 'summary');
    assert.equal(pending.saveState, 'unconfirmed');
    assert.equal(pending.pendingOperation, 'create');

    assert.equal(await controller.retryDashboardIntake(), true);
    assert.equal(controller.intake.getSnapshot().drafts[0].taxFilingCaseId, caseA);
    assert.equal(calls.create.length, 1);
    assert.equal(await controller.openDashboardIntake(caseA), false);
    assert.equal(await controller.openDashboardIntake(), true);
    assert.equal(calls.create.length, 2);
    assert.deepEqual(calls.create[0], calls.create[1]);
    controller.setIntakeView('intake');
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
    assert.equal(await controller.openDashboardIntake(), false);
    assert.equal(controller.intake.getSnapshot().phase, 'summary');
    assert.equal(controller.intake.getSnapshot().pendingOperation, null);
    assert.equal(controller.intake.getSnapshot().drafts.length, 2);
    assert.deepEqual(calls.list, [{ includeProgress: true }, { includeProgress: true }]);
    assert.deepEqual(calls.read, []);
    assert.equal(calls.create.length, 1);
  });

  test('concealment aborts a selected read and suppresses a late result and focus intent', async t => {
    const gate = Promise.withResolvers();
    const { controller, calls } = fixture(t, { read: () => gate.promise });
    await ready(controller);
    const opening = controller.openDashboardIntake(caseB);
    assert.equal(controller.intake.getSnapshot().busy, true);
    assert.equal(controller.intake.getSnapshot().drafts.length, 2);
    controller.session.conceal();
    assert.equal(calls.read[0].signal.aborted, true);
    gate.resolve({ viewerUserId: userId, intake: intake(caseB) });
    assert.equal(await opening, false);
    assert.equal(controller.intake.getSnapshot().phase, 'concealed');
    assert.equal(controller.intake.getSnapshot().intake, null);
    assert.deepEqual(controller.intake.getSnapshot().drafts, []);
    assert.equal(controller.takeDashboardIntakeEntry(), false);
    assert.equal(controller.takeDashboardIntakeReturn(), null);
  });

  test('ordinary discard preserves an unconfirmed save and binds Dashboard recovery to its case', async t => {
    let attempts = 0;
    const { controller, calls } = fixture(t, { save(input, IntakeRequestError) {
      if (++attempts === 1) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 503);
      return { viewerUserId: userId, intake: { ...intake(caseB), revision: 3, answers: input.answers } };
    } });
    await ready(controller);
    assert.equal(await controller.openDashboardIntake(caseB), true);
    controller.setIntakeView('intake');
    controller.intake.edit({ dependentCount: 3 });
    await controller.intake.save();
    controller.intake.discardUnsavedAnswers();
    assert.equal(controller.intake.getSnapshot().pendingOperation, 'save');
    controller.setIntakeView('dashboard');
    await setImmediate();
    assert.equal(controller.dashboardPendingSaveCaseId(), caseB);
    assert.equal(await controller.openDashboardIntake(caseA), false);
    assert.equal(await controller.openDashboardIntake(caseB), true);
    controller.setIntakeView('intake');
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
