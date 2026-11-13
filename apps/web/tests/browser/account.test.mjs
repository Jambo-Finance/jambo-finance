import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { describe } from 'node:test';
import { clearTimeout, setImmediate as scheduleImmediate, setTimeout } from 'node:timers';
import { setImmediate } from 'node:timers/promises';
import { URL, fileURLToPath } from 'node:url';
import { loadIdentityRouteFixture } from './identity-route-fixture.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 };

describe('Account home', async () => {
  const accountClientSource = ts.transpileModule(
    await readFile(new URL('../../src/features/client-account/account-client.ts', import.meta.url), 'utf8'),
    { compilerOptions },
  ).outputText;

  describe('Controller', async () => {
    const app = fileURLToPath(new URL('../../', import.meta.url));
    const names = ['client-account/controller', 'client-account/account-client', 'client-account/intake-client',
      'client-account/intake-controller', 'staff-session/controller', 'authentication/reauthentication-state',
      'authentication/continuation', 'authentication/client-session-recovery',
      'tax-filing-cases/client-routes', '../lib/route-identifiers'];
    const compiled = new Map(await Promise.all(names.map(async name => {
      const filename = path.join(app, 'src/features', name + '.ts');
      if (name === 'client-account/account-client') return [filename, accountClientSource];
      return [filename, ts.transpileModule(await readFile(filename, 'utf8'), {
        compilerOptions,
      }).outputText];
    })));
    function load(ports) {
      const cache = new Map();
      function read(filename) {
        if (cache.has(filename)) return cache.get(filename).exports;
        assert.ok(compiled.has(filename), 'Unexpected account fixture import: ' + filename);
        const entry = { exports: {} }; cache.set(filename, entry);
        function require(name) {
          if (name.endsWith('authentication/authentication-client')) return { createAuthenticationClient(origin) {
            assert.equal(origin, 'https://account.example.invalid'); return { signOut: ports.signOut };
          } };
          if (name.endsWith('authentication/session-change')) return { notifySessionChange: ports.notify };
          if (name.endsWith('staff-session/http-client')) return { createAccountSessionHttpPort: () => ports.session };
          return read(path.resolve(path.dirname(filename), name + '.ts'));
        }
        new Function('require', 'module', 'exports', 'window', 'Date', compiled.get(filename))(
          require, entry, entry.exports, ports.window, ports.clock ?? Date);
        return entry.exports;
      }
      return name => read(path.join(app, 'src/features', name + '.ts'));
    }
    const groups = { a: '11111111-1111-4111-8111-111111111111', b: '22222222-2222-4222-8222-222222222222' };
    const revision = '33333333-3333-4333-8333-333333333333';
    function policy(patch = {}) {
      const now = Date.now();
      return { state: 'active', policy: 'client', reason: null, signInId: groups.a, revision,
        serverNow: new Date(now).toISOString(), warningAt: new Date(now + 840_000).toISOString(),
        idleExpiresAt: new Date(now + 900_000).toISOString(), absoluteExpiresAt: new Date(now + 28_800_000).toISOString(), ...patch };
    }
    function profile(viewer = 'client-a', sessionPolicy = policy(), nativeSession = viewer + '-native-session') {
      return { viewer: { userId: viewer, sessionId: nativeSession },
        account: { id: viewer, name: 'Example ' + viewer, email: viewer + '@example.invalid', emailVerified: true },
        security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: false }, session: sessionPolicy };
    }
    function deferred() {
      let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject };
    }
    function fixture(options = {}) {
      const server = { viewer: 'client-a', policy: 'client', signInId: groups.a, nativeSession: 'client-a-native-session' };
      const calls = { profiles: [], status: [], activity: [], intake: [], intakeAdmissions: [], intakeReads: [], intakeSaves: [], logout: [], hints: [] };
      const events = [];
      const storage = new Map();
      const currentPolicy = () => policy({ policy: server.policy, signInId: server.signInId });
      const ports = {
        clock: options.clock,
        window: { sessionStorage: { getItem: key => storage.get(key) ?? null,
          setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) } },
        session: {
          async status(signal) { calls.status.push(signal); return options.status ? options.status(signal, calls.status.length, server) : currentPolicy(); },
          async activity(input) { calls.activity.push(input); return currentPolicy(); },
          async lock() { return { ...currentPolicy(), state: 'locked', reason: 'SESSION_LOCKED' }; },
        },
        async signOut() { calls.logout.push(true); events.push('native-logout-start');
          const result = options.signOut ? await options.signOut() : { data: { success: true } };
          events.push('native-logout-resolved'); return result; },
        notify() { calls.hints.push(true); events.push('hint'); },
      };
      const modules = load(ports);
      const { AccountRequestError } = modules('client-account/account-client');
      const account = { async profile(signal) {
        calls.profiles.push(signal);
        return options.profile ? options.profile(signal, calls.profiles.length, server, AccountRequestError)
          : profile(server.viewer, currentPolicy(), server.nativeSession);
      } };
      const intake = { async list(input, signal) {
        calls.intake.push({ input, signal, viewer: server.viewer });
        return options.intakeList ? options.intakeList(input, signal, server) : { viewerUserId: server.viewer, drafts: [] };
      }, async admit(input, signal) {
        calls.intakeAdmissions.push({ input, signal });
        const session = currentPolicy();
        const ownProfile = profile(server.viewer, session, server.nativeSession);
        if (options.intakeAdmission) return options.intakeAdmission(input, signal, { session, profile: ownProfile });
        const draft = options.intakeOpen ? options.intakeOpen(input.open, signal, server)
          : { viewerUserId: server.viewer, kind: 'chooser', drafts: [] };
        return { session, profile: ownProfile, draft };
      }, async read(input, signal) {
        calls.intakeReads.push({ input, signal });
        assert.ok(options.intakeRead, 'Unexpected full draft read');
        return options.intakeRead(input, signal, server);
      }, async save(input, signal) {
        calls.intakeSaves.push({ input, signal });
        assert.ok(options.intakeSave, 'Unexpected Intake write');
        return options.intakeSave(input, signal, server);
      } };
      const controller = modules('client-account/controller').createClientAccountController({ origin: 'https://account.example.invalid', account, intake });
      if (options.pathname) controller.setRecoveryPathname(options.pathname);
      controller.setIntakeView(options.view ?? 'summary', options.caseId);
      return { controller, server, calls, events, AccountRequestError, recovery: modules('authentication/client-session-recovery') };
    }
    async function settle() { await setImmediate(); }
    async function ready(controller) { await controller.refresh(); await settle(); }
    function hidden(controller, phase = 'concealed') {
      assert.equal(controller.getSnapshot().phase, phase); assert.equal(controller.getSnapshot().profile, null);
      const intake = controller.intake.getSnapshot();
      assert.equal(intake.viewerUserId, null); assert.equal(intake.intake, null); assert.equal(intake.answers, null); assert.deepEqual(intake.drafts, []);
    }

    test('client and stricter staff policy admit the same own-account feature without roles', async () => {
      for (const selection of ['client', 'staff', 'admin']) {
        const f = fixture(); f.server.policy = selection;
        await ready(f.controller);
        assert.equal(f.controller.getSnapshot().phase, 'active');
        assert.equal(f.controller.getSnapshot().profile.viewer.userId, 'client-a');
        assert.equal(f.controller.getSnapshot().profile.session.policy, selection);
        assert.deepEqual(f.calls.intake.map(value => value.input), [{}]);
        assert.equal('role' in f.controller.getSnapshot().profile, false); f.controller.dispose();
      }
    });

    test('Home loads summaries, Intake loads the draft, and unrelated views skip both', async () => {
      const draft = { taxFilingCaseId: groups.a, taxYear: 2026, revision: 0, updatedAt: new Date().toISOString() };
      const f = fixture({
        intakeList: (_input, _signal, server) => ({ viewerUserId: server.viewer, drafts: [draft] }),
        intakeOpen: (_input, _signal, server) => ({ viewerUserId: server.viewer, kind: 'selected',
          intake: { ...draft, answers: { filingStatus: null, residenceState: null, dependentCount: null } } }),
      });
      const { controller, calls } = f;
      await ready(controller);
      assert.equal(controller.intake.getSnapshot().phase, 'summary');
      assert.deepEqual(controller.intake.getSnapshot().drafts, [draft]);
      assert.equal(controller.intake.getSnapshot().answers, null);
      assert.equal(calls.intakeReads.length, 0);

      controller.setIntakeView('intake'); await settle();
      assert.deepEqual(calls.intakeAdmissions.map(call => call.input.open), [{}]);
      assert.equal(calls.intakeReads.length, 0);
      controller.intake.edit({ dependentCount: 2 });
      controller.setIntakeView('summary'); await settle();
      assert.equal(controller.intake.getSnapshot().answers, null);
      assert.equal(controller.intake.getSnapshot().hasUnsavedWork, true);
      assert.equal(calls.intakeAdmissions.length, 1);

      controller.setIntakeView(null); await ready(controller);
      assert.equal(controller.intake.getSnapshot().phase, 'concealed');
      assert.equal(calls.intake.length, 2);
      assert.equal(calls.intakeAdmissions.length, 1);

      controller.setIntakeView('intake'); await settle();
      assert.equal(controller.intake.getSnapshot().answers.dependentCount, 2);
      assert.deepEqual(calls.intakeAdmissions.map(call => call.input.open), [{}, { preferredTaxFilingCaseId: groups.a }]);
      assert.equal(calls.intakeReads.length, 0);
      controller.dispose();
    });

    test('Intake recovery uses the selected draft and viewer in the combined admission, keeping only transient failures retryable', async () => {
      for (const scenario of ['same viewer', 'draft revoked', 'viewer changed', 'temporary failure']) {
        let failing = scenario === 'temporary failure';
        const f = fixture({ view: 'intake', intakeAdmission(_input, _signal, admission) {
          if (failing) return { ...admission, draft: { kind: 'unavailable', code: 'INTAKE_UNAVAILABLE' } };
          if (scenario === 'draft revoked') return { ...admission, draft: { kind: 'unavailable', code: 'FORBIDDEN' } };
          return { ...admission, draft: { kind: 'selected', viewerUserId: admission.profile.viewer.userId,
            intake: { taxFilingCaseId: scenario === 'viewer changed' ? groups.a : groups.b, taxYear: 2026,
              revision: 0, updatedAt: admission.session.serverNow, answers: { filingStatus: null, residenceState: null, dependentCount: 2 } } } };
        } });
        const { controller, calls, recovery } = f;
        const pathname = '/dashboard/intake';
        const exactAdmission = { open: { exactTaxFilingCaseId: groups.b }, expectedViewerUserId: 'client-a' };
        assert.equal(recovery.rememberClientRecovery({ pathname, viewerUserId: 'client-a', draftId: groups.b }), true);
        assert.equal(recovery.completeClientRecovery('client-a'), pathname);
        if (scenario === 'viewer changed') f.server.viewer = 'client-b';
        try {
          await ready(controller);
          assert.deepEqual(calls.intakeAdmissions.map(call => call.input), [exactAdmission], scenario);
          assert.equal(calls.profiles.length, 0, scenario);
          if (scenario === 'draft revoked' || scenario === 'viewer changed') {
            hidden(controller);
            assert.equal(controller.getSnapshot().recoveryFallback, true, scenario);
          } else {
            if (failing) {
              assert.equal(controller.getSnapshot().recoveryFallback, false);
              assert.equal(controller.intake.getSnapshot().answers, null);
              assert.equal(recovery.readAdmittedClientRecovery(pathname, 'client-a').draftId, groups.b);
              failing = false;
              await controller.retryIntake();
              await settle();
              assert.deepEqual(calls.intakeAdmissions.map(call => call.input), [exactAdmission, exactAdmission]);
            }
            assert.equal(controller.intake.getSnapshot().intake.taxFilingCaseId, groups.b, scenario);
            assert.equal(controller.intake.getSnapshot().answers.dependentCount, 2, scenario);
          }
          assert.equal(recovery.readAdmittedClientRecovery(pathname, 'client-a'), null, scenario);
        } finally { controller.dispose(); }
      }
    });

    test('expired exact Intake recovery goes to Dashboard without retrying or revealing a late response', async () => {
      for (const lateResponse of [false, true]) {
        let time = Date.now();
        class Clock extends Date { static now() { return time; } }
        const gate = deferred();
        const { controller, calls, recovery } = fixture({ view: 'intake', clock: Clock,
          async intakeAdmission(_input, _signal, admission) {
            if (!lateResponse) return { ...admission, draft: { kind: 'unavailable', code: 'INTAKE_UNAVAILABLE' } };
            await gate.promise;
            return { ...admission, draft: { kind: 'selected', viewerUserId: 'client-a',
              intake: { taxFilingCaseId: groups.b, taxYear: 2026, revision: 1,
                updatedAt: admission.session.serverNow, answers: { filingStatus: 'single', residenceState: 'CA', dependentCount: 2 } } } };
          },
        });
        const pathname = '/dashboard/intake';
        assert.equal(recovery.rememberClientRecovery({ pathname, viewerUserId: 'client-a', draftId: groups.b }), true);
        assert.equal(recovery.completeClientRecovery('client-a'), pathname);
        try {
          const opening = ready(controller);
          if (!lateResponse) await opening;
          time += 15 * 60 * 1000;
          if (lateResponse) { gate.resolve(); await opening; }
          else await controller.retryIntake();
          hidden(controller);
          assert.equal(controller.getSnapshot().recoveryFallback, true);
          assert.equal(recovery.readAdmittedClientRecovery(pathname), null);
          assert.equal(calls.intakeAdmissions.length, 1);
        } finally { controller.dispose(); }
      }
    });

    test('a case Intake URL loads and retries only its exact draft, including when another draft is returned', async () => {
      const pathname = `/dashboard/tax-filing-cases/${groups.b}/intake`;
      let returned = groups.a;
      const { controller, calls } = fixture({ view: 'intake', pathname, caseId: groups.b,
        intakeAdmission(_input, _signal, admission) {
          return { ...admission, draft: { kind: 'selected', viewerUserId: 'client-a',
            intake: { taxFilingCaseId: returned, taxYear: 2026, revision: 1,
              updatedAt: admission.session.serverNow, answers: { filingStatus: 'single', residenceState: 'CA', dependentCount: 2 } } } };
        },
      });
      try {
        await ready(controller);
        assert.equal(controller.intake.getSnapshot().phase, 'unavailable');
        assert.equal(controller.intake.getSnapshot().answers, null);
        returned = groups.b;
        await controller.retryIntake();
        await settle();
        assert.equal(controller.intake.getSnapshot().intake.taxFilingCaseId, groups.b);
        assert.deepEqual(calls.intakeAdmissions.map(call => call.input.open),
          [{ exactTaxFilingCaseId: groups.b }, { exactTaxFilingCaseId: groups.b }]);
        assert.equal(calls.intakeReads.length, 0);
      } finally { controller.dispose(); }
    });

    test('direct Intake and foreground return admit once and ignore a late reply after concealment', async () => {
      const gate = deferred();
      const calls = [];
      const f = fixture({ view: 'intake', async intakeAdmission(input, signal, admission) {
        calls.push(input);
        if (calls.length === 2) await gate.promise;
        return { ...admission, draft: { kind: 'selected', viewerUserId: admission.profile.viewer.userId,
          intake: { taxFilingCaseId: groups.a, taxYear: 2026, revision: 0, updatedAt: admission.session.serverNow,
            answers: { filingStatus: null, residenceState: null, dependentCount: null } } } };
      } });
      await ready(f.controller);
      f.controller.intake.edit({ dependentCount: 3 });
      f.controller.session.conceal();
      hidden(f.controller);
      const returning = f.controller.session.resume();
      assert.equal(f.controller.getSnapshot().profile, null);
      f.controller.session.conceal();
      assert.equal(f.calls.intakeAdmissions[1].signal.aborted, true);
      gate.resolve();
      await returning;
      hidden(f.controller);
      await ready(f.controller);
      assert.equal(f.controller.intake.getSnapshot().answers.dependentCount, 3);
      assert.deepEqual(calls, [
        { open: {}, expectedViewerUserId: undefined },
        { open: { preferredTaxFilingCaseId: groups.a }, expectedViewerUserId: 'client-a' },
        { open: { preferredTaxFilingCaseId: groups.a }, expectedViewerUserId: 'client-a' },
      ]);
      assert.deepEqual([f.calls.status, f.calls.profiles, f.calls.intakeReads], [[], [], []]);
      f.controller.dispose();
    });

    test('an Intake-only denial preserves the admitted Account and does not repeat admission', async () => {
      const f = fixture({ view: 'intake', intakeAdmission(_input, _signal, admission) {
        return { ...admission, draft: { kind: 'unavailable', code: 'FORBIDDEN' } };
      } });
      await ready(f.controller);
      assert.equal(f.controller.getSnapshot().phase, 'active');
      assert.equal(f.controller.intake.getSnapshot().error, 'FORBIDDEN');
      assert.equal(f.controller.intake.getSnapshot().answers, null);
      assert.equal(f.calls.intakeAdmissions.length, 1);
      assert.deepEqual([f.calls.status, f.calls.profiles], [[], []]);
      f.controller.dispose();
    });

    test('returning after an unconfirmed Save admits the same draft without replaying the write', async () => {
      const f = fixture({ view: 'intake',
        intakeOpen(_input, _signal, server) {
          return { kind: 'selected', viewerUserId: server.viewer,
            intake: { taxFilingCaseId: groups.a, taxYear: 2026, revision: 0, updatedAt: new Date().toISOString(),
              answers: { filingStatus: null, residenceState: null, dependentCount: null } } };
        },
        intakeSave() { throw new Error('Synthetic lost receipt'); },
      });
      await ready(f.controller);
      f.controller.intake.edit({ dependentCount: 3 });
      await f.controller.intake.save();
      f.controller.session.conceal();
      await ready(f.controller);
      assert.deepEqual(f.calls.intakeAdmissions[1].input, {
        open: { exactTaxFilingCaseId: groups.a }, expectedViewerUserId: 'client-a',
      });
      assert.equal(f.controller.intake.getSnapshot().saveState, 'unconfirmed');
      assert.equal(f.controller.intake.getSnapshot().answers.dependentCount, 3);
      assert.equal(f.calls.intakeSaves.length, 1);
      await f.controller.intake.retrySave();
      assert.deepEqual(f.calls.intakeSaves[0].input, f.calls.intakeSaves[1].input);
      f.controller.dispose();
    });

    test('ordinary Intake input renews activity once and concealment discards queued activity', async () => {
      for (const conceal of [false, true]) {
        const f = fixture({ view: 'intake' });
        await ready(f.controller);
        f.controller.recordActivity(true);
        f.controller.recordActivity(true);
        assert.equal(f.calls.activity.length, 0);
        if (conceal) {
          f.controller.session.conceal();
          await ready(f.controller);
        }
        await new Promise(resolve => setTimeout(resolve, 250));
        assert.equal(f.calls.activity.length, conceal ? 0 : 1);
        f.controller.dispose();
      }
    });

    test('profile401 and refresh401 conceal the account before reconciling the authoritative session', async () => {
      for (const refreshing of [false, true]) {
        const f = fixture({
          status: async (_signal, count) => {
            if (count === 1) return policy();
            throw Object.assign(new Error('Synthetic missing session'), { statusCode: 401 });
          },
          profile: async (_signal, count, _server, RequestError) => {
            if (refreshing && count === 1) return profile();
            throw new RequestError('SESSION_REQUIRED', 401);
          },
        });
        await ready(f.controller);
        if (refreshing) { assert.equal(f.controller.getSnapshot().phase, 'active'); await f.controller.refreshProfile(); await settle(); }
        hidden(f.controller);
        assert.equal(f.calls.status.length, 2);
        assert.equal(f.controller.session.getSnapshot().sessionRequired, true);
        f.controller.dispose();
      }
    });

    test('a profile401 with an active status requires explicit Retry instead of repeating private reads', async () => {
      let unavailable = true;
      const f = fixture({ profile: async (_signal, _count, _server, RequestError) => {
        if (unavailable) throw new RequestError('SESSION_REQUIRED', 401);
        return profile();
      } });
      await ready(f.controller); await settle(); hidden(f.controller, 'unavailable');
      assert.equal(f.calls.status.length, 2); assert.equal(f.calls.profiles.length, 1);
      assert.equal(f.controller.session.getSnapshot().sessionRequired, false);
      unavailable = false; await ready(f.controller);
      assert.equal(f.calls.status.length, 3); assert.equal(f.calls.profiles.length, 2);
      assert.equal(f.controller.getSnapshot().phase, 'active'); f.controller.dispose();
    });

    test('a concealed pending profile read cannot publish identity or start intake', async () => {
      const gate = deferred(); const f = fixture({ profile: () => gate.promise });
      await f.controller.refresh(); f.controller.session.conceal(); hidden(f.controller);
      assert.equal(f.calls.profiles[0].aborted, true);
      gate.resolve(profile()); await settle(); hidden(f.controller); assert.equal(f.calls.intake.length, 0); f.controller.dispose();
    });

    test('late account A success or denial cannot overwrite restored account B', async () => {
      for (const denial of [false, true]) {
        const gate = deferred();
        const f = fixture({ profile: (_signal, call, server) => call === 1 ? gate.promise
          : profile(server.viewer, policy({ signInId: server.signInId }), server.nativeSession) });
        await f.controller.refresh(); f.controller.session.conceal();
        Object.assign(f.server, { viewer: 'client-b', signInId: groups.b, nativeSession: 'client-b-native-session' });
        await ready(f.controller);
        if (denial) gate.reject(new f.AccountRequestError('SESSION_REQUIRED', 403)); else gate.resolve(profile());
        await settle();
        assert.equal(f.controller.getSnapshot().phase, 'active'); assert.equal(f.controller.getSnapshot().profile.viewer.userId, 'client-b');
        assert.deepEqual(f.calls.intake.map(value => value.viewer), ['client-b']); assert.equal(f.calls.profiles[0].aborted, true);
        f.controller.dispose();
      }
    });

    test('group or policy mismatch must rebind timing before a profile is published', async () => {
      for (const mismatch of [{ signInId: groups.b }, { policy: 'staff' }]) {
        const rebound = deferred(); const published = [];
        const matching = policy(mismatch);
        const f = fixture({ status: (_signal, call) => call === 1 ? policy() : rebound.promise,
          profile: async () => profile('client-a', matching) });
        f.controller.subscribe(() => { const state = f.controller.getSnapshot(); if (state.profile) published.push(state.profile); });
        await ready(f.controller); assert.equal(f.calls.status.length, 2); assert.equal(published.length, 0); assert.equal(f.calls.intake.length, 0);
        rebound.resolve(matching); await settle();
        assert.equal(f.controller.getSnapshot().phase, 'active'); assert.equal(published.length, 1);
        assert.equal(published[0].session.signInId, matching.signInId); assert.equal(published[0].session.policy, matching.policy);
        f.controller.dispose();
      }
    });

    test('refreshProfile rebases stricter timing instead of publishing under a stale client policy', async () => {
      const rebound = deferred(); let strict = false; const published = [];
      const staff = () => policy({ policy: 'staff', warningAt: new Date(Date.now() + 240_000).toISOString(), idleExpiresAt: new Date(Date.now() + 300_000).toISOString() });
      const f = fixture({ status: (_signal, call) => call === 1 ? policy() : rebound.promise,
        profile: async () => profile('client-a', strict ? staff() : policy()) });
      f.controller.subscribe(() => {
        const value = f.controller.getSnapshot(); if (value.profile) published.push({ profile: value.profile.session.policy, timing: f.controller.session.getSnapshot().status?.policy });
      });
      await ready(f.controller); strict = true;
      const refreshing = f.controller.refreshProfile(); await settle();
      assert.equal(f.calls.status.length, 2); assert.equal(f.controller.getSnapshot().profile, null);
      assert.equal(published.some(value => value.profile === 'staff' && value.timing !== 'staff'), false);
      rebound.resolve(staff()); assert.equal(await refreshing, null); await settle();
      assert.equal(f.controller.getSnapshot().profile.session.policy, 'staff'); assert.equal(f.controller.session.getSnapshot().status.policy, 'staff');
      f.controller.dispose();
    });

    test('profile refresh refuses a different user or native session and clears child private state', async () => {
      for (const change of ['user', 'session']) {
        const f = fixture({ profile: async (_signal, call) => call === 1 ? profile() : change === 'user'
          ? profile('client-b') : profile('client-a', policy(), 'replacement-native-session') });
        await ready(f.controller); assert.equal(await f.controller.refreshProfile(), null);
        hidden(f.controller, 'unavailable'); assert.equal(f.controller.getSnapshot().error, 'SESSION_REQUIRED'); f.controller.dispose();
      }
    });

    test('late refresh success or rejection cannot erase a newer restored identity', async () => {
      for (const denial of [false, true]) {
        const gate = deferred();
        const f = fixture({ profile: async (_signal, call, server) => call === 2 ? gate.promise
          : profile(server.viewer, policy({ signInId: server.signInId }), server.nativeSession) });
        await ready(f.controller); const refreshing = f.controller.refreshProfile();
        f.controller.session.conceal(); Object.assign(f.server, { viewer: 'client-b', signInId: groups.b, nativeSession: 'client-b-native-session' });
        await ready(f.controller);
        if (denial) gate.reject(new f.AccountRequestError('SESSION_REQUIRED', 403)); else gate.resolve(profile());
        assert.equal(await refreshing, null); assert.equal(f.controller.getSnapshot().profile.viewer.userId, 'client-b');
        assert.equal(f.controller.getSnapshot().phase, 'active'); assert.equal(f.calls.profiles[1].aborted, true); f.controller.dispose();
      }
    });

    test('unconfirmed logout never publishes signed-out or a successful completion hint', async () => {
      for (const result of [{ error: { code: 'REQUEST_UNCONFIRMED' } }, { data: { status: true } }, null, 'throw']) {
        const gate = deferred(); const f = fixture({ signOut: () => gate.promise }); const phases = [];
        await ready(f.controller); f.controller.subscribe(() => phases.push(f.controller.getSnapshot().phase));
        const pending = f.controller.signOut(); hidden(f.controller, 'signing-out'); await settle();
        if (result === 'throw') gate.reject(new Error('PRIVATE_NATIVE_DETAIL')); else gate.resolve(result);
        assert.equal(await pending, false); hidden(f.controller, 'logout-unconfirmed');
        assert.equal(phases.includes('signed-out'), false); assert.equal(f.calls.hints.length, 0);
        const reads = f.calls.status.length; await f.controller.refresh(); assert.equal(f.calls.status.length, reads); f.controller.dispose();
      }
    });

    test('confirmed logout publishes its independent empty hint only after native completion', async () => {
      const gate = deferred(); const f = fixture({ signOut: () => gate.promise });
      await ready(f.controller);
      // There is no StaffSessionPanel or subscribeChanges publisher in this fixture.
      const first = f.controller.signOut(); const second = f.controller.signOut(); await settle();
      hidden(f.controller, 'signing-out'); assert.equal(f.calls.logout.length, 1); assert.deepEqual(f.events, ['native-logout-start']);
      gate.resolve({ data: { success: true } }); assert.equal(await first, true); assert.equal(await second, true);
      hidden(f.controller, 'signed-out'); assert.deepEqual(f.events, ['native-logout-start', 'native-logout-resolved', 'hint']);
      assert.equal(f.calls.hints.length, 1); f.controller.dispose();
    });

    test('session-panel cleanup and active status resumes cannot erase logout outcomes or republish private data', async () => {
      const firstResult = deferred(), retryResult = deferred(); let attempts = 0;
      const f = fixture({ signOut: () => ++attempts === 1 ? firstResult.promise : retryResult.promise });
      await ready(f.controller);
      const profileReads = f.calls.profiles.length, intakeReads = f.calls.intake.length;
      const phases = []; f.controller.subscribe(() => phases.push(f.controller.getSnapshot().phase));
      async function panelCleanupAndResume(expectedPhase) {
        // Mirrors StaffSessionPanel effect cleanup on unmount, followed by a
        // possible remount/status result that still sees the native session alive.
        f.controller.session.conceal(); hidden(f.controller, expectedPhase);
        await f.controller.session.resume(); await settle();
        assert.equal(f.controller.session.getSnapshot().phase, 'ready');
        hidden(f.controller, expectedPhase);
        assert.equal(f.calls.profiles.length, profileReads); assert.equal(f.calls.intake.length, intakeReads);
      }

      const first = f.controller.signOut();
      await panelCleanupAndResume('signing-out');
      assert.equal(f.calls.logout.length, 1); assert.equal(f.calls.hints.length, 0);
      firstResult.resolve({ error: { code: 'REQUEST_UNCONFIRMED' } });
      assert.equal(await first, false);
      await panelCleanupAndResume('logout-unconfirmed');
      assert.equal(f.calls.hints.length, 0);

      const retry = f.controller.signOut();
      await panelCleanupAndResume('signing-out');
      assert.equal(f.calls.logout.length, 2);
      retryResult.resolve({ data: { success: true } });
      assert.equal(await retry, true);
      await panelCleanupAndResume('signed-out');
      assert.equal(f.calls.hints.length, 1);
      assert.equal(phases.includes('active'), false);
      f.controller.dispose();
    });

    test('each reauthentication intent has a new host key and completion hints before fresh admission', async () => {
      const f = fixture(); await ready(f.controller);
      f.controller.reauthenticate(); hidden(f.controller); const first = f.controller.getSnapshot().reauthenticationKey;
      assert.ok(Number.isInteger(first)); assert.equal(f.calls.hints.length, 0);
      f.controller.reauthenticate(); const next = f.controller.getSnapshot().reauthenticationKey;
      assert.ok(next > first); assert.equal(f.calls.hints.length, 0);
      const reads = f.calls.status.length;
      f.controller.completeReauthentication();
      assert.equal(f.calls.hints.length, 1); assert.equal(f.controller.getSnapshot().reauthenticationKey, null);
      assert.equal(f.controller.getSnapshot().profile, null); assert.equal(f.calls.status.length, reads);
      Object.assign(f.server, { viewer: 'client-b', signInId: groups.b, nativeSession: 'client-b-native-session' });
      await ready(f.controller); assert.equal(f.controller.getSnapshot().profile.viewer.userId, 'client-b');
      assert.equal(f.controller.intake.getSnapshot().viewerUserId, 'client-b'); f.controller.dispose();
    });

    test('synchronous concealment and disposal stop later private work', async () => {
      const reentrant = fixture(); reentrant.controller.subscribe(() => {
        if (reentrant.controller.getSnapshot().phase === 'active') reentrant.controller.deny();
      });
      await ready(reentrant.controller); hidden(reentrant.controller, 'unavailable'); assert.equal(reentrant.calls.intake.length, 0); reentrant.controller.dispose();
      const gate = deferred(); const disposed = fixture({ profile: () => gate.promise });
      await disposed.controller.refresh(); disposed.controller.dispose(); const last = disposed.controller.getSnapshot();
      gate.resolve(profile()); await settle(); assert.equal(disposed.controller.getSnapshot(), last); assert.equal(disposed.calls.intake.length, 0);
    });

    const receipt = (userId = 'client-a', sessionId = 'new-native-session', factorMethod = 'totp', setupComplete = true) => ({
      state: 'authenticated', account: { id: userId, email: userId + '@example.invalid', emailVerified: true },
      session: { id: sessionId, factorMethod }, authenticator: 'verified', recoveryCodesVersion: 'saved',
      recoveryCodesAcknowledgedVersion: 'saved', hasPasskey: factorMethod === 'passkey', setupComplete,
    });

    test('privileged timeout requires a fresh strong native session, a different retained group and current own-account admission', async () => {
      for (const factor of ['totp', 'passkey']) {
        const f = fixture(); f.server.policy = 'admin'; await ready(f.controller);
        f.controller.reauthenticate('dialog'); hidden(f.controller);
        const intent = f.controller.getSnapshot().reauthenticationKey;
        assert.equal(f.controller.getSnapshot().reauthenticationOpen, true);
        assert.equal(await f.controller.resumeAfterReauthentication(receipt('client-a', f.server.nativeSession, factor)), 'unavailable');
        // A changed native ID from ordinary rotation is still the same logical sign-in.
        f.server.nativeSession = 'new-native-session';
        assert.equal(await f.controller.resumeAfterReauthentication(receipt('client-a', f.server.nativeSession, factor)), 'unavailable');
        hidden(f.controller); assert.equal(f.calls.hints.length, 1, 'Confirmed native sign-in warns other tabs before resource admission.');
        f.server.signInId = groups.b;
        assert.equal(await f.controller.resumeAfterReauthentication(receipt('client-a', f.server.nativeSession, factor)), 'resumed');
        assert.equal(f.controller.getSnapshot().phase, 'active');
        assert.equal(f.controller.getSnapshot().reauthenticationKey, null);
        assert.equal(f.controller.getSnapshot().profile.session.signInId, groups.b);
        assert.ok(intent); assert.equal(f.calls.hints.length, 1); f.controller.dispose();
      }
    });

    test('privileged client recovery keeps an authorized selected draft and returns to Dashboard if that draft is lost', async () => {
      const pathname = '/dashboard/intake';
      for (const revoked of [false, true]) {
        let newSignIn = false;
        const f = fixture({ view: 'intake', intakeAdmission(input, _signal, admission) {
          if (newSignIn) {
            assert.deepEqual(input, { open: { exactTaxFilingCaseId: groups.b }, expectedViewerUserId: 'client-a' });
            if (revoked) return { ...admission, draft: { kind: 'unavailable', code: 'FORBIDDEN' } };
          }
          return { ...admission, draft: { kind: 'selected', viewerUserId: 'client-a',
            intake: { taxFilingCaseId: groups.b, taxYear: 2026, revision: 0, updatedAt: admission.session.serverNow,
              answers: { filingStatus: null, residenceState: null, dependentCount: null } } } };
        } });
        const { controller } = f;
        try {
          f.server.policy = 'admin'; await ready(controller);
          assert.equal(controller.intake.getSnapshot().intake.taxFilingCaseId, groups.b);
          controller.reauthenticate('dialog'); hidden(controller);
          newSignIn = true;
          Object.assign(f.server, { signInId: groups.b, nativeSession: 'new-native-session' });
          assert.equal(await controller.resumeAfterReauthentication(receipt(), pathname), revoked ? 'dashboard' : 'resumed');
          if (revoked) hidden(controller);
          else assert.equal(controller.intake.getSnapshot().intake.taxFilingCaseId, groups.b);
          assert.equal(f.calls.intakeAdmissions.length, 2);
          assert.equal(f.recovery.readAdmittedClientRecovery(pathname, 'client-a'), null);
        } finally { controller.dispose(); }
      }
    });

    test('closing a modal cancels pending admission and active background checks cannot reopen private content', async () => {
      const gate = deferred(); let delayed = false;
      const f = fixture({ profile: async (_signal, _count, server) => delayed ? gate.promise
        : profile(server.viewer, policy({ signInId: server.signInId }), server.nativeSession) });
      await ready(f.controller); f.controller.reauthenticate('dialog');
      Object.assign(f.server, { signInId: groups.b, nativeSession: 'new-native-session' }); delayed = true;
      const pending = f.controller.resumeAfterReauthentication(receipt()); await settle();
      const key = f.controller.getSnapshot().reauthenticationKey;
      f.controller.closeReauthentication(); hidden(f.controller);
      assert.equal(f.controller.getSnapshot().reauthenticationOpen, false);
      gate.resolve(profile('client-a', policy({ signInId: groups.b }), 'new-native-session'));
      assert.equal(await pending, 'ignored'); hidden(f.controller);
      await f.controller.session.resume(); await settle(); hidden(f.controller);
      assert.equal(await f.controller.resumeAfterReauthentication(receipt()), 'ignored');
      f.controller.reopenReauthentication();
      assert.ok(f.controller.getSnapshot().reauthenticationKey > key);
      assert.equal(f.controller.getSnapshot().reauthenticationOpen, true);
      f.controller.dispose();
    });

    test('recovery, incomplete setup, permission loss and unavailable reads never resume the concealed account', async () => {
      for (const status of [receipt('client-a', 'new-native-session', 'recovery-code'), receipt('client-a', 'new-native-session', 'totp', false)]) {
        const f = fixture(); await ready(f.controller); f.controller.reauthenticate('dialog');
        const reads = f.calls.status.length;
        assert.equal(await f.controller.resumeAfterReauthentication(status), 'ignored');
        assert.equal(f.calls.status.length, reads); hidden(f.controller); f.controller.dispose();
      }
      for (const denial of [403, 503]) {
        let failed = false;
        const f = fixture({ profile: async (_signal, _count, server, RequestError) => {
          if (failed) throw new RequestError('ACCOUNT_UNAVAILABLE', denial);
          return profile(server.viewer, policy({ signInId: server.signInId }), server.nativeSession);
        } });
        await ready(f.controller); f.controller.reauthenticate('dialog'); failed = true;
        Object.assign(f.server, { signInId: groups.b, nativeSession: 'new-native-session' });
        assert.equal(await f.controller.resumeAfterReauthentication(receipt()), denial === 403 ? 'forbidden' : 'unavailable');
        hidden(f.controller); assert.equal(f.calls.hints.length, 1);
        assert.equal(await f.controller.resumeAfterReauthentication(receipt()), denial === 403 ? 'forbidden' : 'unavailable');
        assert.equal(f.calls.hints.length, 1, 'Readmission retries do not repeat the native-session change hint.'); f.controller.dispose();
      }
    });

    test('deliberate account change or a missing prior binding discards old intent; a late cookie mismatch does not', async () => {
      for (const known of [true, false]) {
        const f = fixture(); if (known) await ready(f.controller);
        f.controller.reauthenticate('dialog');
        assert.equal(await f.controller.resumeAfterReauthentication(receipt(known ? 'client-b' : 'client-a')), 'account-changed');
        assert.equal(f.controller.getSnapshot().profile, null); assert.notEqual(f.controller.getSnapshot().reauthenticationKey, null);
        assert.equal(f.controller.getSnapshot().reauthenticationOpen, false);
        assert.equal(f.controller.intake.getSnapshot().viewerUserId, null); assert.equal(f.calls.hints.length, 1);
        assert.equal(await f.controller.resumeAfterReauthentication(receipt()), 'ignored');
        assert.equal(f.calls.hints.length, 1, 'A closed account-switch intent cannot announce again.'); f.controller.dispose();
      }
      const f = fixture(); await ready(f.controller); f.controller.reauthenticate('dialog');
      Object.assign(f.server, { signInId: groups.b, nativeSession: 'new-native-session', viewer: 'client-b' });
      assert.equal(await f.controller.resumeAfterReauthentication(receipt()), 'unavailable');
      hidden(f.controller); assert.notEqual(f.controller.getSnapshot().reauthenticationKey, null); f.controller.dispose();
    });


    test('own-account403 reconciles removed passkey proof after immediately concealing cached account data', async () => {
      const gate = deferred();
      const f = fixture({
        status: async (_signal, count) => count === 1 ? policy() : gate.promise,
        profile: async (_signal, count, _server, RequestError) => {
          if (count === 1) return profile();
          throw new RequestError('FORBIDDEN', 403);
        },
      });
      await ready(f.controller);
      assert.equal(f.controller.getSnapshot().phase, 'active');
      await f.controller.refreshProfile(); await settle();
      hidden(f.controller);
      assert.equal(f.calls.status.length, 2, 'A403 must recheck the actual session before describing recovery.');
      gate.resolve(policy({ state: 'reauthentication-required', reason: 'SESSION_FACTOR_CHANGED' }));
      await settle();
      hidden(f.controller);
      assert.equal(f.controller.session.getSnapshot().status.reason, 'SESSION_FACTOR_CHANGED');
      assert.equal(f.controller.session.getSnapshot().phase, 'reauthenticate');
      f.controller.dispose();
    });
  });

  describe('HTTP client', () => {
    const { AbortController, AbortSignal, Response, ReadableStream, TextEncoder, queueMicrotask } = globalThis;
    const compiled = accountClientSource;

    const groupId = '11111111-1111-4111-8111-111111111111';
    const revision = '22222222-2222-4222-8222-222222222222';
    function profile() {
      return {
        viewer: { userId: 'client-a', sessionId: 'native-session-a' },
        account: { id: 'client-a', name: 'Example Client', email: 'client-a@example.invalid', emailVerified: true },
        security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: false },
        session: { state: 'active', policy: 'client', reason: null, signInId: groupId, revision,
          serverNow: '2026-11-09T12:00:00.000Z', warningAt: '2026-11-09T12:14:00.000Z',
          idleExpiresAt: '2026-11-09T12:15:00.000Z', absoluteExpiresAt: '2026-11-09T20:00:00.000Z' },
      };
    }
    function fixture(fetch, signals = AbortSignal) {
      const entry = { exports: {} };
      new Function('module', 'exports', 'fetch', 'AbortSignal', compiled)(entry, entry.exports, fetch, signals);
      return entry.exports;
    }
    function failure(statusCode, code = 'ACCOUNT_UNAVAILABLE') {
      return error => {
        assert.equal(error.code, code); assert.equal(error.statusCode, statusCode);
        assert.equal(error.message, 'The account request could not be confirmed.');
        assert.ok(!JSON.stringify(error).includes('PRIVATE')); return true;
      };
    }

    test('own profile uses a bounded same-origin GET and accepts the raw safe DTO', async () => {
      const calls = [];
      const expected = profile();
      const client = fixture(async (endpoint, options) => {
        calls.push({ endpoint, options }); return Response.json(expected);
      }).createAccountClient();
      const value = await client.profile();
      assert.deepEqual(value, expected); assert.equal(calls.length, 1);
      const { endpoint, options } = calls[0];
      assert.equal(endpoint, '/api/account/profile'); assert.equal(options.method ?? 'GET', 'GET');
      assert.equal(options.credentials, 'same-origin'); assert.equal(options.cache, 'no-store'); assert.equal(options.redirect, 'error');
      assert.deepEqual(options.headers, { accept: 'application/json' }); assert.ok(options.signal instanceof AbortSignal);
      assert.equal(options.body, undefined);
      for (const section of [value, value.viewer, value.account, value.security, value.session]) assert.equal(Object.isFrozen(section), true);
    });

    test('ambiguous or external endpoint paths fail before a request', () => {
      const create = fixture(() => assert.fail('Invalid endpoint must not fetch')).createAccountClient;
      for (const endpoint of ['https://example.invalid/api', '//example.invalid/api', '/api//profile', '/api/../private',
        '/api%2fprofile', '/api?token=PRIVATE', '/api#fragment', '/api/', 'api/profile', '/', '']) {
        assert.throws(() => create(endpoint), /same-origin/);
      }
    });

    test('credential/private fields and response envelopes cannot be published as profile data', async () => {
      const malformed = [null, [], {}, { data: profile() }, { ...profile(), token: 'PRIVATE_SESSION_TOKEN' }];
      for (const [section, field] of [['viewer', 'token'], ['account', 'password'], ['security', 'backupCodes'], ['session', 'token']]) {
        const value = profile(); value[section][field] = 'PRIVATE_SECRET'; malformed.push(value);
      }
      for (const field of ['viewer', 'account', 'security', 'session']) {
        const value = profile(); delete value[field]; malformed.push(value);
      }
      for (const value of malformed) {
        await assert.rejects(fixture(async () => Response.json(value)).createAccountClient().profile(), failure(502));
      }
    });

    test('mismatched identity, incomplete security and invalid/dead timing are rejected', async () => {
      const patches = [
        ['viewer', { userId: '' }], ['viewer', { sessionId: 1 }], ['account', { id: 'client-b' }],
        ['account', { name: 'x'.repeat(4097) }], ['account', { email: '' }], ['account', { emailVerified: false }],
        ['security', { authenticator: 'pending' }], ['security', { recoveryCodesSaved: false }], ['security', { hasPasskey: 'yes' }],
        ['session', { state: 'locked' }], ['session', { policy: 'founder' }], ['session', { reason: 'STEP_UP_REQUIRED' }],
        ['session', { signInId: '' }], ['session', { revision: '' }], ['session', { serverNow: 'not a date' }],
        ['session', { idleExpiresAt: '2026-11-09T11:59:59.000Z' }],
        ['session', { absoluteExpiresAt: '2026-11-09T12:00:00.000Z' }],
        ['session', { warningAt: '2026-11-09T12:16:00.000Z' }],
      ];
      for (const [section, patch] of patches) {
        const value = profile(); Object.assign(value[section], patch);
        await assert.rejects(fixture(async () => Response.json(value)).createAccountClient().profile(), failure(502));
      }
      const warning = profile(); warning.session.state = 'warning'; warning.session.policy = 'staff'; warning.security.hasPasskey = true;
      assert.deepEqual(await fixture(async () => Response.json(warning)).createAccountClient().profile(), warning);
    });

    test('redirects, non-JSON, invalid UTF-8/JSON, null and oversized bodies fail closed', async () => {
      const redirected = Response.json(profile()); Object.defineProperty(redirected, 'redirected', { value: true });
      const responses = [[redirected, 502], [new Response('PRIVATE_HTML', { headers: { 'content-type': 'text/html' } }), 502],
        [new Response('{PRIVATE', { headers: { 'content-type': 'application/json' } }), 503],
        [new Response(new Uint8Array([0xff, 0xfe]), { headers: { 'content-type': 'application/json' } }), 503],
        [new Response(null, { headers: { 'content-type': 'application/json' } }), 502],
        [new Response('x'.repeat(16_385), { headers: { 'content-type': 'application/json' } }), 502]];
      for (const [response, statusCode] of responses) {
        await assert.rejects(fixture(async () => response).createAccountClient().profile(), failure(statusCode));
      }
    });

    test('the byte limit accepts an exact-size safe DTO and cancels an oversized stream', async () => {
      const json = JSON.stringify(profile());
      const bounded = json + ' '.repeat(16_384 - new TextEncoder().encode(json).byteLength);
      assert.deepEqual(await fixture(async () => new Response(bounded, { headers: { 'content-type': 'application/json' } }))
        .createAccountClient().profile(), profile());
      let cancelled = false;
      const oversized = new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(9_000)); controller.enqueue(new Uint8Array(9_000)); },
        cancel() { cancelled = true; },
      }), { headers: { 'content-type': 'application/json' } });
      await assert.rejects(fixture(async () => oversized).createAccountClient().profile(), failure(502));
      assert.equal(cancelled, true);
    });

    test('only a fixed-shape error code and status escape native or transport failures', async () => {
      for (const status of [401, 403, 409, 429, 500, 503]) {
        await assert.rejects(fixture(async () => Response.json({ code: 'SESSION_REQUIRED', message: 'PRIVATE_DETAIL', token: 'PRIVATE_TOKEN' }, { status }))
          .createAccountClient().profile(), failure(status, 'SESSION_REQUIRED'));
      }
      for (const code of ['private detail', '', 'A'.repeat(65), null, 123]) {
        await assert.rejects(fixture(async () => Response.json({ code, message: 'PRIVATE_DETAIL' }, { status: 503 }))
          .createAccountClient().profile(), failure(503));
      }
      await assert.rejects(fixture(async () => { throw new Error('PRIVATE_DATABASE_CONNECTION'); }).createAccountClient().profile(), failure(503));
    });

    test('parent abort remains an abort before fetch completion and during streamed reads', async () => {
      const parent = new AbortController(); parent.abort();
      const before = fixture(async (_endpoint, options) => { options.signal.throwIfAborted(); return Response.json(profile()); }).createAccountClient();
      await assert.rejects(before.profile(parent.signal), { name: 'AbortError' });
      const active = new AbortController(); let cancelled = false;
      const during = fixture(async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"viewer":')); queueMicrotask(() => active.abort()); },
        cancel() { cancelled = true; },
      }), { headers: { 'content-type': 'application/json' } })).createAccountClient();
      await assert.rejects(during.profile(active.signal), { name: 'AbortError' }); assert.equal(cancelled, true);
    });

    test('the fifteen-second request deadline reaches fetch and its expiry stays a safe failure', async () => {
      const deadlines = [];
      const signals = { any: values => AbortSignal.any(values), timeout(milliseconds) {
        deadlines.push(milliseconds); return AbortSignal.timeout(5);
      } };
      const keepAlive = setTimeout(() => {}, 100);
      try {
        const client = fixture(async (_endpoint, options) => new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        }), signals).createAccountClient();
        await assert.rejects(client.profile(), failure(503)); assert.deepEqual(deadlines, [15_000]);
      } finally { clearTimeout(keepAlive); }
    });
  });

  const app = fileURLToPath(new URL('../../', import.meta.url));
  const requireApp = require;
  const modules = ['passkey-manager-controller', 'passkey-management-client', 'passkey-management-contract',
    'passkey-enrollment-contract', 'authentication-client'];
  const compiled = new Map(await Promise.all(modules.map(async name => {
    const filename = path.join(app, 'src/features/authentication', `${name}.ts`);
    return [filename, ts.transpileModule(await readFile(filename, 'utf8'), {
      compilerOptions,
    }).outputText];
  })));

  describe('Saved passkeys controller', () => {
    const originalViewer = { userId: 'account-a', sessionId: 'session-a' };
    const key = (id = 'passkey-a', name = 'Personal tablet') => ({ id, name, createdAt: '2026-11-09T12:00:00.000Z' });
    function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
    function fixture(options = {}) {
      const cache = new Map();
      function load(filename) {
        if (cache.has(filename)) return cache.get(filename).exports;
        assert.ok(compiled.has(filename), `Unexpected passkey controller import: ${filename}`);
        const entry = { exports: {} }; cache.set(filename, entry);
        function require(name) {
          if (name === 'zustand/vanilla') return requireApp(name);
          if (name === '@better-auth/passkey/client') return { passkeyClient() {} };
          if (name === 'better-auth/client/plugins') return { emailOTPClient() {}, twoFactorClient() {} };
          if (name === 'better-auth/react') return { createAuthClient() { assert.fail('No native client in controller fixture.'); } };
          return load(path.resolve(path.dirname(filename), `${name}.ts`));
        }
        new Function('require', 'module', 'exports', compiled.get(filename))(require, entry, entry.exports);
        return entry.exports;
      }
      const { createPasskeyManagerController } = load(path.join(app, 'src/features/authentication/passkey-manager-controller.ts'));
      const { PasskeyManagementError } = load(path.join(app, 'src/features/authentication/passkey-management-client.ts'));
      const viewer = { ...originalViewer, ...options.viewer };
      const calls = { list: [], mutations: [], changed: [], denied: [] }, order = [];
      let passkeys = [key()];
      const page = (keys = passkeys, nextCursor = null) => ({ viewer: { ...viewer }, passkeys: keys.map(value => ({ ...value })), nextCursor });
      const client = {
        async list(expectedViewer, after, signal) {
          calls.list.push({ viewer: expectedViewer, after, signal }); order.push('list');
          return options.list ? options.list(expectedViewer, after, signal, calls.list.length) : page();
        },
        async rename(expectedViewer, id, name, signal) {
          calls.mutations.push({ operation: 'rename', viewer: expectedViewer, id, name, signal }); order.push('rename');
          if (options.mutation) return options.mutation('rename', expectedViewer, id, name, signal, PasskeyManagementError);
          passkeys = passkeys.map(value => value.id === id ? { ...value, name } : value);
          return { viewer: expectedViewer, passkeyId: id, operation: 'rename', confirmed: true };
        },
        async remove(expectedViewer, id, signal) {
          calls.mutations.push({ operation: 'remove', viewer: expectedViewer, id, signal }); order.push('remove');
          if (options.mutation) return options.mutation('remove', expectedViewer, id, undefined, signal, PasskeyManagementError);
          passkeys = passkeys.filter(value => value.id !== id);
          return { viewer: expectedViewer, passkeyId: id, operation: 'remove', confirmed: true };
        },
      };
      const controller = createPasskeyManagerController({ viewer, client,
        async onChanged() { calls.changed.push(true); order.push('profile'); return options.changed ? options.changed() : true; },
        onAccessDenied() {
          const state = controller.getSnapshot();
          calls.denied.push({ phase: state.phase, passkeys: [...state.passkeys], busy: state.busy, error: state.error, notice: state.notice });
          order.push('access-denied');
          return options.denied?.(controller);
        } });
      return { controller, calls, order, viewer, page, PasskeyManagementError };
    }
    const snapshot = f => f.controller.getSnapshot();
    const empty = f => { assert.deepEqual(snapshot(f).passkeys, []); assert.equal(snapshot(f).nextCursor, null); };

    // These are HTTP-port doubles. Native factors and PostgreSQL locking are tested
    // separately; this suite exercises publication, cancellation and action ordering.
    test('initial/server snapshots contain no account data; a current list is read-only and observer-scoped', async () => {
      const f = fixture();
      assert.equal(snapshot(f).phase, 'idle'); empty(f);
      assert.deepEqual(f.controller.getServerSnapshot().passkeys, []);
      const observed = []; const unsubscribe = f.controller.subscribe(() => observed.push(snapshot(f).phase));
      assert.equal(await f.controller.refresh(), true);
      assert.equal(snapshot(f).phase, 'ready'); assert.deepEqual(snapshot(f).passkeys, [key()]);
      assert.deepEqual(observed, ['loading', 'ready']);
      assert.deepEqual(f.calls.list[0].viewer, originalViewer); assert.notEqual(f.calls.list[0].viewer, f.viewer);
      assert.equal(Object.isFrozen(f.calls.list[0].viewer), true);
      assert.equal(snapshot(f).notice, null); assert.equal(snapshot(f).uncertain, false);
      unsubscribe(); f.controller.conceal();
      assert.equal(observed.length, 2); empty(f);
    });

    test('loading and pending writes block competing work and unknown row actions', async () => {
      const read = deferred(), write = deferred();
      const f = fixture({ list: () => read.promise, mutation: () => write.promise });
      const loading = f.controller.refresh();
      assert.equal(await f.controller.remove('passkey-a'), false);
      assert.equal(await f.controller.refresh(), false);
      read.resolve(f.page()); await loading;
      assert.equal(await f.controller.remove('not-in-current-page'), false);
      const removing = f.controller.remove('passkey-a');
      assert.equal(snapshot(f).busy, true); assert.equal(snapshot(f).notice, null);
      assert.equal(await f.controller.rename('passkey-a', 'Other name'), false);
      assert.equal(await f.controller.refresh(), false);
      assert.equal(f.calls.mutations.length, 1);
      f.controller.conceal();
      write.resolve({ viewer: originalViewer, passkeyId: 'passkey-a', operation: 'remove', confirmed: true });
      assert.equal(await removing, false); empty(f);
      assert.equal(f.calls.changed.length, 0);
    });

    test('pagination appends one authoritative page and refuses repeated keys across pages', async () => {
      const first = Array.from({ length: 25 }, (_, index) => key(`key-${String(index).padStart(2, '0')}`));
      for (const duplicated of [false, true]) {
        const f = fixture({ list: (_viewer, after) => after ? f.page([duplicated ? first[0] : key('key-25')]) : f.page(first, first.at(-1).id) });
        await f.controller.refresh(); assert.equal(await f.controller.loadMore(), !duplicated);
        assert.equal(f.calls.list[1].after, first.at(-1).id);
        if (duplicated) { assert.equal(snapshot(f).phase, 'unavailable'); empty(f); }
        else { assert.equal(snapshot(f).passkeys.length, 26); assert.equal(snapshot(f).nextCursor, null); }
        f.controller.conceal();
      }
    });

    test('rename/remove publish success only after native receipt, current profile and authoritative list', async () => {
      for (const operation of ['rename', 'remove']) {
        const write = deferred(), profile = deferred(), list = deferred();
        const f = fixture({ mutation: () => write.promise, changed: () => profile.promise,
          list: (_viewer, _after, _signal, count) => count === 1 ? f.page() : list.promise });
        await f.controller.refresh();
        const action = operation === 'rename' ? f.controller.rename('passkey-a', 'Work tablet') : f.controller.remove('passkey-a');
        assert.equal(snapshot(f).notice, null); assert.equal(snapshot(f).busy, true);
        write.resolve({ viewer: originalViewer, passkeyId: 'passkey-a', operation, confirmed: true });
        await setImmediate(); assert.equal(f.calls.changed.length, 1); assert.equal(f.calls.list.length, 1); assert.equal(snapshot(f).notice, null);
        profile.resolve(true); await setImmediate();
        assert.equal(f.calls.list.length, 2); assert.equal(snapshot(f).notice, null);
        list.resolve(f.page(operation === 'rename' ? [key('passkey-a', 'Work tablet')] : []));
        assert.equal(await action, true);
        assert.deepEqual(f.order, ['list', operation, 'profile', 'list']);
        assert.equal(snapshot(f).notice, operation === 'rename' ? 'renamed' : 'removed');
        assert.equal(snapshot(f).busy, false); assert.equal(snapshot(f).uncertain, false);
      }
    });

    test('uncertain mutation has no optimistic receipt or automatic retry, and requires an explicit read', async () => {
      const f = fixture({ mutation: (_operation, _viewer, _id, _name, _signal, ErrorType) => {
        throw new ErrorType('PASSKEY_OPERATION_UNCONFIRMED', 503, true);
      } });
      await f.controller.refresh(); assert.equal(await f.controller.remove('passkey-a'), false);
      assert.equal(snapshot(f).phase, 'unavailable'); assert.equal(snapshot(f).notice, null); assert.equal(snapshot(f).uncertain, true); empty(f);
      assert.equal(f.calls.changed.length, 0); assert.equal(f.calls.list.length, 1);
      assert.equal(await f.controller.remove('passkey-a'), false); assert.equal(f.calls.mutations.length, 1);
      assert.equal(await f.controller.refresh(), true);
      assert.equal(snapshot(f).uncertain, false); assert.equal(snapshot(f).notice, null);
      assert.equal(f.calls.list.length, 2); assert.equal(f.calls.mutations.length, 1);
    });

    test('fresh-sign-in and changed-session errors request explicit authentication rather than replaying an action', async () => {
      for (const [code, status] of [['FRESH_SIGN_IN_REQUIRED', 401], ['SESSION_CHANGED', 409], ['SESSION_REQUIRED', 401]]) {
        const f = fixture({ mutation: (_operation, _viewer, _id, _name, _signal, ErrorType) => { throw new ErrorType(code, status); } });
        await f.controller.refresh(); assert.equal(await f.controller.rename('passkey-a', 'New name'), false);
        assert.equal(snapshot(f).phase, 'reauthenticate'); assert.equal(snapshot(f).uncertain, false); empty(f);
        assert.equal(f.calls.mutations.length, 1); assert.equal(f.calls.changed.length, 0);
        assert.equal(snapshot(f).notice, null);
      }
    });

    test('current-proof removal with failed host revalidation conceals keys without another private read', async () => {
      const f = fixture({ changed: async () => false });
      await f.controller.refresh(); assert.equal(await f.controller.remove('passkey-a'), false);
      assert.equal(snapshot(f).phase, 'reauthenticate'); assert.equal(snapshot(f).notice, null); empty(f);
      assert.equal(f.calls.list.length, 1); assert.equal(f.calls.changed.length, 1);
    });

    test('a confirmed write stays distinguishable from an uncertain write if only the following read fails', async () => {
      const f = fixture({ list: (_viewer, _after, _signal, count) => {
        if (count > 1) throw new Error('PRIVATE read failure');
        return f.page();
      } });
      await f.controller.refresh(); assert.equal(await f.controller.remove('passkey-a'), false);
      assert.equal(snapshot(f).phase, 'unavailable'); assert.equal(snapshot(f).uncertain, false);
      assert.equal(snapshot(f).notice, 'removed'); empty(f);
      assert.equal(f.calls.mutations.length, 1);
    });

    test('concealment aborts pending reads and keeps late success/failure out of restored account state', async () => {
      for (const failure of [false, true]) {
        const gate = deferred(); const a = fixture({ list: () => gate.promise });
        const pending = a.controller.refresh(); a.controller.conceal();
        assert.equal(a.calls.list[0].signal.aborted, true); empty(a);
        const b = fixture({ viewer: { userId: 'account-b', sessionId: 'session-b' } }); await b.controller.refresh();
        if (failure) gate.reject(new Error('PRIVATE late read')); else gate.resolve(a.page());
        assert.equal(await pending, false); empty(a); assert.equal(snapshot(a).phase, 'idle');
        assert.equal(snapshot(b).phase, 'ready'); assert.equal(b.calls.list[0].viewer.userId, 'account-b');
      }
    });

    test('late mutation receipts and profile revalidation cannot publish after concealment/unmount', async () => {
      const write = deferred(); const a = fixture({ mutation: () => write.promise });
      await a.controller.refresh(); const pending = a.controller.rename('passkey-a', 'New name'); a.controller.conceal();
      assert.equal(a.calls.mutations[0].signal.aborted, true);
      write.resolve({ viewer: originalViewer, passkeyId: 'passkey-a', operation: 'rename', confirmed: true });
      assert.equal(await pending, false); empty(a); assert.equal(a.calls.changed.length, 0);
      const host = deferred(); const b = fixture({ changed: () => host.promise });
      await b.controller.refresh(); const removal = b.controller.remove('passkey-a'); await setImmediate();
      assert.equal(b.calls.changed.length, 1); b.controller.conceal(); host.resolve(true);
      assert.equal(await removal, false); empty(b); assert.equal(b.calls.list.length, 1);
    });


    test('a substituted client cannot publish wrong-viewer/private list data or fabricated mutation success', async () => {
      for (const value of [{ viewer: { userId: 'account-b', sessionId: 'session-b' }, passkeys: [key()], nextCursor: null },
        { viewer: originalViewer, passkeys: [{ ...key(), publicKey: 'PRIVATE' }], nextCursor: null }]) {
        const f = fixture({ list: async () => value });
        assert.equal(await f.controller.refresh(), false);
        assert.equal(snapshot(f).phase, 'unavailable'); empty(f);
        assert.ok(!JSON.stringify(snapshot(f)).includes('PRIVATE'));
      }
      for (const value of [{ success: true },
        { viewer: { ...originalViewer, sessionId: 'session-b' }, passkeyId: 'passkey-a', operation: 'remove', confirmed: true }]) {
        const f = fixture({ mutation: async () => value });
        await f.controller.refresh(); assert.equal(await f.controller.remove('passkey-a'), false);
        assert.equal(snapshot(f).phase, 'unavailable'); assert.equal(snapshot(f).uncertain, true);
        assert.equal(snapshot(f).notice, null); empty(f);
        assert.equal(f.calls.changed.length, 0); assert.equal(f.calls.list.length, 1);
      }
    });


    test('definitive401 and changed-session409 clear data before one synchronous account-boundary callback', async () => {
      for (const [code, status] of [['SESSION_REQUIRED', 401], ['SESSION_CHANGED', 409]]) {
        for (const source of ['list', 'mutation']) {
          const f = fixture({
            list: (_viewer, _after, _signal, count) => {
              if (source === 'list' && count > 1) throw new f.PasskeyManagementError(code, status);
              return f.page();
            },
            mutation: (_operation, _viewer, _id, _name, _signal, ErrorType) => { throw new ErrorType(code, status); },
          });
          await f.controller.refresh(); assert.deepEqual(snapshot(f).passkeys, [key()]);
          assert.equal(await (source === 'list' ? f.controller.refresh() : f.controller.remove('passkey-a')), false);
          assert.deepEqual(f.calls.denied, [{ phase: 'reauthenticate', passkeys: [], busy: false, error: code, notice: null }]);
          assert.equal(snapshot(f).phase, 'reauthenticate'); empty(f);
          assert.equal(f.calls.changed.length, 0);
          assert.equal(f.calls.list.length, source === 'list' ? 2 : 1);
          assert.equal(f.calls.mutations.length, source === 'mutation' ? 1 : 0);
          assert.equal(f.order.at(-1), 'access-denied');
        }
      }
    });

    test('sensitive-action freshness and503 transport errors never claim that account access ended', async () => {
      for (const [code, status, phase] of [['FRESH_SIGN_IN_REQUIRED', 401, 'reauthenticate'],
        ['SESSION_NOT_FRESH', 401, 'reauthenticate'], ['PASSKEY_MANAGEMENT_UNAVAILABLE', 503, 'unavailable']]) {
        const f = fixture({ mutation: (_operation, _viewer, _id, _name, _signal, ErrorType) => { throw new ErrorType(code, status); } });
        await f.controller.refresh(); assert.equal(await f.controller.rename('passkey-a', 'New name'), false);
        assert.equal(snapshot(f).phase, phase); empty(f);
        assert.deepEqual(f.calls.denied, []); assert.equal(f.calls.changed.length, 0);
        assert.equal(f.calls.mutations.length, 1); assert.equal(f.calls.list.length, 1);
        assert.equal(snapshot(f).notice, null);
      }
    });

    test('failed account-boundary callbacks remain concealed and never retry a credential change', async () => {
      for (const denied of [() => { throw new Error('PRIVATE synchronous boundary failure'); },
        async () => { throw new Error('PRIVATE asynchronous boundary failure'); }]) {
        const f = fixture({ denied, mutation: (_operation, _viewer, _id, _name, _signal, ErrorType) => {
          throw new ErrorType('SESSION_REQUIRED', 401);
        } });
        await f.controller.refresh(); assert.equal(await f.controller.remove('passkey-a'), false);
        await setImmediate();
        assert.equal(snapshot(f).phase, 'reauthenticate'); assert.equal(snapshot(f).busy, false); empty(f);
        assert.equal(f.calls.denied.length, 1); assert.equal(f.calls.mutations.length, 1); assert.equal(f.calls.list.length, 1);
        assert.equal(snapshot(f).notice, null); assert.ok(!JSON.stringify(snapshot(f)).includes('PRIVATE'));
      }
    });

    test('late access denials after concealment cannot trigger a new host transition', async () => {
      for (const source of ['list', 'mutation']) {
        const gate = deferred(); const f = fixture({
          list: (_viewer, _after, _signal, count) => source === 'list' && count > 1 ? gate.promise : f.page(),
          mutation: () => gate.promise,
        });
        await f.controller.refresh();
        const action = source === 'list' ? f.controller.refresh() : f.controller.remove('passkey-a');
        f.controller.conceal(); gate.reject(new f.PasskeyManagementError('SESSION_REQUIRED', 401));
        assert.equal(await action, false); assert.equal(snapshot(f).phase, 'idle'); empty(f);
        assert.deepEqual(f.calls.denied, []); assert.equal(f.calls.changed.length, 0);
        assert.equal(snapshot(f).notice, null);
      }
    });

    test('a synchronous subscriber that conceals failure suppresses its stale account-boundary callback', async () => {
      const f = fixture({ mutation: (_operation, _viewer, _id, _name, _signal, ErrorType) => {
        throw new ErrorType('SESSION_REQUIRED', 401);
      } });
      await f.controller.refresh();
      const unsubscribe = f.controller.subscribe(() => { if (snapshot(f).phase === 'reauthenticate') f.controller.conceal(); });
      assert.equal(await f.controller.remove('passkey-a'), false);
      assert.equal(snapshot(f).phase, 'idle'); empty(f);
      assert.deepEqual(f.calls.denied, []); assert.equal(snapshot(f).notice, null);
      unsubscribe();
    });

    test('host concealment during a post-write read denial cannot republish an old success notice', async () => {
      const f = fixture({
        list: (_viewer, _after, _signal, count) => {
          if (count > 1) throw new f.PasskeyManagementError('SESSION_REQUIRED', 401);
          return f.page();
        },
        denied: controller => controller.conceal(),
      });
      await f.controller.refresh(); assert.equal(await f.controller.remove('passkey-a'), false);
      assert.equal(f.calls.denied.length, 1); assert.equal(f.calls.changed.length, 1); assert.equal(f.calls.list.length, 2);
      assert.equal(snapshot(f).phase, 'idle'); assert.equal(snapshot(f).notice, null); empty(f);
    });
  });

  describe('Saved passkeys HTTP client', () => {
    const { AbortController, AbortSignal, Headers, Response, ReadableStream } = globalThis;
    const clientSource = new Map([...compiled].filter(([filename]) => !filename.endsWith('/passkey-manager-controller.ts')));
    const viewer = { userId: 'account-a', sessionId: 'session-a' };
    const key = { id: 'passkey-a', name: 'Personal tablet', createdAt: '2026-11-09T12:00:00.000Z' };
    const page = (patch = {}) => ({ viewer: { ...viewer }, passkeys: [{ ...key }], nextCursor: null, ...patch });
    const receipt = (operation = 'rename', patch = {}) => ({ viewer: { ...viewer }, passkeyId: key.id, operation, confirmed: true, ...patch });
    function fixture(fetch, browser) {
      const cache = new Map();
      function load(filename) {
        if (cache.has(filename)) return cache.get(filename).exports;
        assert.ok(clientSource.has(filename), `Unexpected passkey client fixture import: ${filename}`);
        const entry = { exports: {} }; cache.set(filename, entry);
        const require = name => {
          if (name === '@better-auth/passkey/client') return { passkeyClient() { assert.fail('Native client is not used by this fixture.'); } };
          if (name === 'better-auth/client/plugins') return { emailOTPClient() {}, twoFactorClient() {} };
          if (name === 'better-auth/react') return { createAuthClient() { assert.fail('Native client is not used by this fixture.'); } };
          return load(path.resolve(path.dirname(filename), `${name}.ts`));
        };
        new Function('require', 'module', 'exports', 'window', clientSource.get(filename))(require, entry, entry.exports, browser);
        return entry.exports;
      }
      const exports = load(path.join(app, 'src/features/authentication/passkey-management-client.ts'));
      return { ...exports, client: exports.createPasskeyManagementClient({ fetch }) };
    }

    test('saved-key reads send only the displayed viewer and bounded same-origin request options', async () => {
      const calls = [];
      const f = fixture(async (endpoint, options) => { calls.push({ endpoint, options }); return Response.json(page()); });
      assert.deepEqual(await f.client.list(viewer), page());
      assert.equal(calls.length, 1);
      const { endpoint, options } = calls[0];
      assert.equal(endpoint, '/api/account/passkeys');
      assert.equal(options.method ?? 'GET', 'GET');
      assert.equal(options.credentials, 'same-origin');
      assert.equal(options.redirect, 'error');
      assert.equal(options.cache, 'no-store');
      assert.ok(options.signal instanceof AbortSignal);
      const headers = new Headers(options.headers);
      assert.equal(headers.get('x-jambo-finance-enrollment-user'), viewer.userId);
      assert.equal(headers.get('x-jambo-finance-enrollment-session'), viewer.sessionId);
      assert.equal(options.body, undefined);
    });

    test('pagination uses one encoded opaque cursor without expanding the API origin or path', async () => {
      const calls = [];
      const f = fixture(async endpoint => { calls.push(endpoint); return Response.json(page()); });
      await f.client.list(viewer, 'passkey_previous-1');
      assert.equal(calls[0], '/api/account/passkeys?after=passkey_previous-1');
      for (const after of ['', '../account-b', 'id?role=admin', 'id#PRIVATE', 'x'.repeat(513)]) {
        await assert.rejects(f.client.list(viewer, after));
      }
      assert.equal(calls.length, 1, 'Invalid pagination must not dispatch a request.');
    });

    test('safe projections reject expanded native rows, wrong viewers and response envelopes', () => {
      const f = fixture(() => assert.fail('Pure parser must not fetch'));
      const bad = [null, [], {}, { data: page() }, { ...page(), token: 'PRIVATE' },
        page({ viewer: { userId: 'account-b', sessionId: viewer.sessionId } }),
        page({ viewer: { userId: viewer.userId, sessionId: 'session-b' } }),
        page({ viewer: { ...viewer, token: 'PRIVATE' } }),
        page({ passkeys: [{ ...key, publicKey: 'PRIVATE' }] }),
        page({ passkeys: [{ ...key, credentialID: 'PRIVATE' }] }),
        page({ passkeys: [{ ...key, userId: viewer.userId }] }),
        page({ passkeys: [{ ...key, counter: 5 }] }),
        page({ passkeys: [{ ...key, backedUp: true }] }),
        page({ passkeys: [{ ...key, id: '../private' }] }),
        page({ passkeys: [{ ...key, name: 3 }] }),
        page({ passkeys: [{ ...key, createdAt: 'not-a-date' }] }),
        page({ nextCursor: '../private' }),
        page({ passkeys: Array.from({ length: 26 }, (_, index) => ({ ...key, id: `key-${index}` })) }),
        page({ passkeys: [{ ...key }, { ...key }] }),
      ];
      for (const value of bad) assert.throws(() => f.readPasskeyPage(value, viewer));
      const safe = page({ passkeys: [{ ...key, name: null, createdAt: null }] });
      assert.deepEqual(f.readPasskeyPage(safe, viewer), safe);
    });

    test('rename/remove require matching explicit receipts for the exact account, session, key and operation', () => {
      const f = fixture(() => assert.fail('Pure parser must not fetch'));
      for (const operation of ['rename', 'remove']) {
        assert.deepEqual(f.readPasskeyMutationReceipt(receipt(operation), viewer, key.id, operation), receipt(operation));
        for (const bad of [null, {}, { data: receipt(operation) }, receipt(operation, { confirmed: false }),
          receipt(operation, { passkeyId: 'other-key' }), receipt(operation, { operation: operation === 'rename' ? 'remove' : 'rename' }),
          receipt(operation, { viewer: { ...viewer, userId: 'account-b' } }),
          receipt(operation, { viewer: { ...viewer, sessionId: 'new-session' } }),
          receipt(operation, { publicKey: 'PRIVATE' }), { ...receipt(operation), success: true }]) {
          assert.throws(() => f.readPasskeyMutationReceipt(bad, viewer, key.id, operation));
        }
      }
    });

    test('mutation HTTP requests preserve fixed methods, exact target and trimmed name only', async () => {
      const calls = [];
      const f = fixture(async (endpoint, options) => {
        calls.push({ endpoint, options });
        return Response.json(receipt(options.method === 'PATCH' ? 'rename' : 'remove'));
      });
      assert.deepEqual(await f.client.rename(viewer, key.id, '  Work tablet  '), receipt());
      assert.deepEqual(await f.client.remove(viewer, key.id), receipt('remove'));
      assert.equal(calls[0].endpoint, `/api/account/passkeys/${key.id}`);
      assert.equal(calls[0].options.method, 'PATCH');
      assert.deepEqual(JSON.parse(calls[0].options.body), { name: 'Work tablet' });
      assert.equal(new Headers(calls[0].options.headers).get('content-type'), 'application/json');
      assert.equal(calls[1].options.method, 'DELETE');
      assert.equal(calls[1].options.body, undefined);
      assert.ok(calls.every(({ options }) => options.credentials === 'same-origin' && options.redirect === 'error' && options.cache === 'no-store'));
      for (const id of ['', '../other', 'id?other=PRIVATE', 'x'.repeat(513)]) {
        await assert.rejects(f.client.remove(viewer, id));
      }
      for (const name of ['', '   ', 'x'.repeat(81)]) await assert.rejects(f.client.rename(viewer, key.id, name));
      assert.equal(calls.length, 2, 'Rejected targets/names cannot reach fetch.');
    });

    test('confirmed removal signals one exact credential without waiting for the provider', async () => {
      const calls = [];
      const credentialSignal = { rpId: 'account.example.invalid', credentialId: 'ZGVsZXRlZC1jcmVkZW50aWFs' };
      const browser = { isSecureContext: true, location: { hostname: credentialSignal.rpId },
        navigator: { platform: 'Win32', userAgent: 'Windows browser' },
        PublicKeyCredential: { signalUnknownCredential(value) {
          calls.push(value);
          return new Promise(() => {});
        } } };
      const f = fixture(async (url, options) => {
        assert.equal(url, '/api/account/passkeys/' + key.id);
        assert.equal(options.method, 'DELETE');
        assert.equal(new Headers(options.headers).get('x-jambo-finance-passkey-signal'), 'unknown-credential');
        assert.deepEqual(calls, []);
        return Response.json(receipt('remove', { credentialSignal }));
      }, browser);
      assert.deepEqual(await f.client.remove(viewer, key.id), receipt('remove'));
      assert.deepEqual(calls, [credentialSignal]);
    });

    test('removal skips Apple, unsupported, invalid and unconfirmed provider notifications', async () => {
      const credentialSignal = { rpId: 'account.example.invalid', credentialId: 'ZGVsZXRlZC1jcmVkZW50aWFs' };
      const browser = { isSecureContext: true, location: { hostname: credentialSignal.rpId } };
      const skippedBrowsers = [
        { navigator: { platform: 'MacIntel', userAgent: 'Macintosh Chrome' } },
        { navigator: { platform: 'MacIntel', userAgent: 'Macintosh Safari' } },
        { navigator: { platform: 'iPhone', userAgent: 'iPhone Safari' } },
        { navigator: { platform: 'Linux x86_64', userAgent: 'iPad desktop mode', userAgentData: { platform: 'Linux' } } },
        { navigator: { platform: 'unknown', userAgent: 'Unknown' } },
        { isSecureContext: false, navigator: { platform: 'Win32', userAgent: 'Windows browser' } },
        { PublicKeyCredential: {}, navigator: { platform: 'Win32', userAgent: 'Windows browser' } },
      ];
      let signalCount = 0;
      const provider = { signalUnknownCredential() {
        signalCount += 1;
        return Promise.reject(new Error('Provider refused'));
      } };
      for (const platform of skippedBrowsers) {
        const f = fixture(async (_url, options) => {
          assert.equal(new Headers(options.headers).get('x-jambo-finance-passkey-signal'), null);
          return Response.json(receipt('remove', { credentialSignal }));
        }, { ...browser, PublicKeyCredential: provider, ...platform });
        assert.deepEqual(await f.client.remove(viewer, key.id), receipt('remove'));
      }

      const android = { ...browser, navigator: { platform: 'Linux armv8l',
        userAgent: 'Android browser', userAgentData: { platform: 'Android' } }, PublicKeyCredential: provider };
      const fetchReceipt = (value, init) => async () => Response.json(value, init);
      for (const value of [undefined, { ...credentialSignal, credentialId: 'invalid=' },
        { ...credentialSignal, rpId: 'different.example.invalid' }, { ...credentialSignal, publicKey: 'extra' }]) {
        const f = fixture(fetchReceipt(receipt('remove', { credentialSignal: value })), android);
        assert.deepEqual(await f.client.remove(viewer, key.id), receipt('remove'));
      }
      await assert.rejects(fixture(fetchReceipt(receipt('remove', {
        viewer: { ...viewer, sessionId: 'different-session' }, credentialSignal,
      })), android).client.remove(viewer, key.id));
      await assert.rejects(fixture(fetchReceipt({ code: 'PASSKEY_NOT_FOUND' }, { status: 404 }), android).client.remove(viewer, key.id));
      assert.equal(signalCount, 0);
      assert.deepEqual(await fixture(fetchReceipt(receipt('remove', { credentialSignal })), android).client.remove(viewer, key.id),
        receipt('remove'));
      assert.equal(signalCount, 1);
    });

    test('network/malformed mutation outcomes remain uncertain and never turn into successful receipts', async () => {
      for (const response of [() => { throw new Error('PRIVATE network detail'); },
        () => Response.json({ success: true }),
        () => new Response('<html>PRIVATE</html>', { headers: { 'content-type': 'text/html' } }),
        () => new Response('{PRIVATE', { headers: { 'content-type': 'application/json' } })]) {
        const f = fixture(response);
        await assert.rejects(f.client.remove(viewer, key.id), error => {
          assert.equal(error.uncertain, true);
          assert.ok(!JSON.stringify(error).includes('PRIVATE'));
          return true;
        });
      }
    });

    test('known policy errors survive as bounded codes; native detail and unbounded retry metadata do not', async () => {
      const f = fixture(async () => Response.json({ code: 'FRESH_SIGN_IN_REQUIRED', message: 'PRIVATE' }, { status: 401 }));
      await assert.rejects(f.client.rename(viewer, key.id, 'Label'), error => {
        assert.equal(error.code, 'FRESH_SIGN_IN_REQUIRED'); assert.equal(error.statusCode, 401);
        assert.equal(error.uncertain, false); assert.ok(!JSON.stringify(error).includes('PRIVATE')); return true;
      });
      const limited = fixture(async () => Response.json({ code: 'RATE_LIMITED' }, { status: 429, headers: { 'retry-after': '15' } }));
      await assert.rejects(limited.client.remove(viewer, key.id), error => {
        assert.equal(error.code, 'RATE_LIMITED'); assert.equal(error.retryAfterSeconds, 15); return true;
      });
    });

    test('redirected, null and oversized responses cannot publish a passkey list', async () => {
      const redirected = Response.json(page()); Object.defineProperty(redirected, 'redirected', { value: true });
      for (const response of [redirected, new Response(null, { headers: { 'content-type': 'application/json' } }),
        new Response('x'.repeat(131_073), { headers: { 'content-type': 'application/json' } })]) {
        const f = fixture(async () => response);
        await assert.rejects(f.client.list(viewer));
      }
      let cancelled = false;
      const oversized = new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(131_073)); },
        cancel() { cancelled = true; },
      }), { headers: { 'content-type': 'application/json' } });
      await assert.rejects(fixture(async () => oversized).client.list(viewer));
      assert.equal(cancelled, true);
    });

    test('caller cancellation reaches the transport and prevents publication of its late response', async () => {
      const controller = new AbortController(); let supplied;
      const f = fixture(async (_endpoint, options) => { supplied = options.signal; controller.abort(); return Response.json(page()); });
      await assert.rejects(f.client.list(viewer, null, controller.signal));
      assert.equal(supplied.aborted, true);
    });
  });

  const sources = new Map();
  for (const name of ['passkey-enrollment-state', 'authentication-client', 'passkey-enrollment-contract']) {
    const source = await readFile(new URL(`../../src/features/authentication/${name}.ts`, import.meta.url), 'utf8');
    sources.set(`./${name}`, ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText);
  }

  describe('Passkey enrollment state', () => {
    const modules = new Map([...sources].map(([name, source]) => [name, { source }]));
    function load(name) {
      if (name === '@better-auth/passkey/client') return { passkeyClient: () => ({}) };
      if (name === 'better-auth/client/plugins') return { twoFactorClient: () => ({}), emailOTPClient: () => ({}) };
      if (name === 'better-auth/react') return { createAuthClient() { throw new Error('No native transport in enrollment unit tests.'); } };
      const record = modules.get(name); assert(record, `Unexpected dependency: ${name}`);
      if (!record.exports) {
        record.exports = {};
        new Function('module', 'exports', 'require', record.source)(record, record.exports, load);
      }
      return record.exports;
    }
    const { enrollAccountPasskey } = load('./passkey-enrollment-state');
    const viewer = { userId: 'synthetic-account', sessionId: 'synthetic-session' };
    const saved = { data: { id: 'new-native-credential', userId: viewer.userId } };
    const uncertain = { state: 'error', message: 'native.requestUnconfirmed' };
    function fixture() {
      let current = true, reloads = 0, writes = 0;
      const options = { expectedViewer: viewer, name: 'Fixture device', isCurrent: () => current,
        client: { async addPasskey() { writes++; return saved; } },
        async onEnrolled() { reloads++; return true; } };
      return { options, stale() { current = false; }, reloads: () => reloads, writes: () => writes };
    }
    function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

    test('account enrollment needs native saved-key evidence followed by authoritative same-viewer reload', async () => {
      const f = fixture();
      assert.deepEqual(await enrollAccountPasskey(f.options), { state: 'added' });
      assert.equal(f.writes(), 1); assert.equal(f.reloads(), 1);
    });

    test('settings enrollment passes a copied expected user and session to the native client', async () => {
      const f = fixture();
      const displayedViewer = { ...viewer };
      f.options.expectedViewer = displayedViewer;
      let dispatched;
      f.options.client.addPasskey = async (name, expectedViewer) => {
        dispatched = expectedViewer;
        assert.equal(name, f.options.name);
        assert.notEqual(expectedViewer, displayedViewer);
        assert.deepEqual(expectedViewer, viewer);
        displayedViewer.userId = 'changed-after-dispatch';
        displayedViewer.sessionId = 'replaced-after-dispatch';
        assert.deepEqual(expectedViewer, viewer, 'Mutable host state cannot change the dispatched assertion.');
        return saved;
      };
      // A changed host viewer must also invalidate its operation; copied assertions
      // narrow the server write while isCurrent suppresses this stale UI result.
      f.options.isCurrent = () => displayedViewer.userId === viewer.userId;
      assert.deepEqual(await enrollAccountPasskey(f.options), { state: 'discarded' });
      assert.deepEqual(dispatched, viewer);
      assert.equal(f.reloads(), 0);
    });

    test('missing credential ID, wrong user or success-shaped profile flags cannot substitute for this native receipt', async () => {
      for (const data of [null, {}, { hasPasskey: true }, { id: '', userId: viewer.userId },
        { id: 'new-key', userId: 'another-account' }, { id: 'new-key' }, { id: 'x'.repeat(513), userId: viewer.userId }]) {
        const f = fixture(); f.options.client.addPasskey = async () => ({ data });
        assert.deepEqual(await enrollAccountPasskey(f.options), uncertain);
        assert.equal(f.reloads(), 0);
      }
    });

    test('failed or false host reload keeps a confirmed native write uncertain rather than reusing old hasPasskey facts', async () => {
      for (const callback of [async () => false, async () => { throw new Error('private network detail'); }]) {
        const f = fixture(); f.options.onEnrolled = callback;
        assert.deepEqual(await enrollAccountPasskey(f.options), uncertain);
      }
    });

    test('freshness failures request explicit reauthentication without attempting an authoritative success reload', async () => {
      for (const error of [{ code: 'FRESH_SIGN_IN_REQUIRED', status: 403 }, { code: 'SESSION_NOT_FRESH', status: 403 }, { code: 'UNAUTHORIZED', status: 401 }, { code: 'SESSION_CHANGED', status: 401 }]) {
        const f = fixture(); f.options.client.addPasskey = async () => ({ error });
        assert.deepEqual(await enrollAccountPasskey(f.options), { state: 'reauthenticate', message: 'native.signInRequired' });
        assert.equal(f.reloads(), 0);
      }
    });

    test('expected local refusal/unavailability is neutral while server/network uncertainty remains an error', async () => {
      for (const [error, expected] of [
        [{ code: 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY', status: 400 }, { state: 'notice', message: 'native.passkeyCancelled' }],
        [{ code: 'PASSKEY_UNAVAILABLE', status: 400 }, { state: 'notice', message: 'native.passkeyUnavailable' }],
        [{ code: 'UNKNOWN_ERROR', status: 500 }, uncertain],
        [{ code: 'TOO_MANY_REQUESTS', status: 429 }, { state: 'error', message: 'native.rateLimited' }],
        [{ code: 'PASSKEY_ALREADY_REGISTERED', status: 409 }, { state: 'error', message: 'native.passkeyDuplicate' }],
      ]) {
        const f = fixture(); f.options.client.addPasskey = async () => ({ error });
        assert.deepEqual(await enrollAccountPasskey(f.options), expected);
        assert.equal(f.reloads(), 0);
      }
    });

    test('account switch/unmount before native completion prevents reload and before host completion prevents success', async () => {
      const f = fixture(); const native = deferred();
      f.options.client.addPasskey = () => native.promise;
      const pending = enrollAccountPasskey(f.options); f.stale(); native.resolve(saved);
      assert.deepEqual(await pending, { state: 'discarded' }); assert.equal(f.reloads(), 0);
      const second = fixture(); const host = deferred();
      second.options.onEnrolled = () => host.promise;
      const refreshing = enrollAccountPasskey(second.options);
      await Promise.resolve(); second.stale(); host.resolve(true);
      assert.deepEqual(await refreshing, { state: 'discarded' });
    });

    test('already invalidated enrollment dispatches nothing and private thrown transport detail is never retained', async () => {
      const f = fixture(); f.stale();
      assert.deepEqual(await enrollAccountPasskey(f.options), { state: 'discarded' }); assert.equal(f.writes(), 0);
      const second = fixture(); second.options.client.addPasskey = async () => { throw new Error('private credential details'); };
      assert.deepEqual(await enrollAccountPasskey(second.options), uncertain);
    });
  });

  describe('Passkey enrollment native transport', () => {
    const { Request, Response } = globalThis;
    const native = {
      'better-auth/react': require('better-auth/react'),
      'better-auth/client/plugins': require('better-auth/client/plugins'),
      '@better-auth/passkey/client': require('@better-auth/passkey/client'),
    };
    const names = ['./authentication-client', './passkey-enrollment-contract'];
    const compiled = new Map(names.map(name => [name, { source: sources.get(name) }]));
    function load(name) {
      if (Object.hasOwn(native, name)) return native[name];
      const record = compiled.get(name); assert(record, `Unexpected enrollment transport import: ${name}`);
      if (!record.exports) {
        record.exports = {};
        new Function('module', 'exports', 'require', record.source)(record, record.exports, load);
      }
      return record.exports;
    }

    test('installed native passkey client sends the same displayed-viewer assertion on options GET and verification POST', async () => {
      const { createAuthenticationClient } = load('./authentication-client');
      const { passkeyEnrollmentHeaders } = load('./passkey-enrollment-contract');
      const saved = Object.fromEntries(['fetch', 'window', 'navigator', 'PublicKeyCredential'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
      const requests = [];
      let ceremonyCalls = 0;
      const buffer = value => Uint8Array.from(value).buffer;
      try {
        // The installed SimpleWebAuthn conversion/client stays real. Only the
        // operating-system credential ceremony and HTTP boundary are substitutes.
        Object.defineProperty(globalThis, 'window', { configurable: true, value: { PublicKeyCredential: class {} } });
        Object.defineProperty(globalThis, 'PublicKeyCredential', { configurable: true, value: class {} });
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
          credentials: { async create({ publicKey }) {
            ceremonyCalls++;
            assert(publicKey.challenge instanceof ArrayBuffer);
            return { id: 'c3ludGhldGljLWNyZWRlbnRpYWw', rawId: buffer([1, 2, 3]), type: 'public-key',
              response: { clientDataJSON: buffer([4, 5]), attestationObject: buffer([6, 7]), getTransports: () => ['internal'] },
              getClientExtensionResults: () => ({}), authenticatorAttachment: 'platform' };
          } },
        } });
        globalThis.fetch = async (input, init) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          requests.push({ path: url.pathname, method: request.method, headers: request.headers, credentials: request.credentials });
          assert.equal(url.origin, 'https://enrollment-transport.example.invalid');
          if (url.pathname === '/api/auth/passkey/generate-register-options') return Response.json({
            challenge: 'Y2hhbGxlbmdl', rp: { id: url.hostname, name: 'Synthetic transport' },
            user: { id: 'dXNlcg', name: 'Synthetic', displayName: 'Synthetic' },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }], timeout: 60_000,
          });
          assert.equal(url.pathname, '/api/auth/passkey/verify-registration', 'Unexpected HTTP is forbidden.');
          const body = await request.json();
          assert.equal(body.name, 'Settings device'); assert.equal(body.response.type, 'public-key');
          return Response.json({ id: 'saved-native-key', userId: 'displayed-user' });
        };
        const result = await createAuthenticationClient('https://enrollment-transport.example.invalid')
          .addPasskey('Settings device', { userId: 'displayed-user', sessionId: 'displayed-session' });
        assert.equal(result.error, undefined, JSON.stringify({ error: result.error, requests: requests.map(({ path }) => path), ceremonyCalls }));
        assert.equal(result.data.id, 'saved-native-key');
        assert.equal(ceremonyCalls, 1);
        assert.deepEqual(requests.map(({ path, method }) => ({ path, method })), [
          { path: '/api/auth/passkey/generate-register-options', method: 'GET' },
          { path: '/api/auth/passkey/verify-registration', method: 'POST' },
        ]);
        for (const request of requests) {
          assert.equal(request.headers.get(passkeyEnrollmentHeaders.userId), 'displayed-user');
          assert.equal(request.headers.get(passkeyEnrollmentHeaders.sessionId), 'displayed-session');
          assert.equal(request.credentials, 'include');
        }
      } finally {
        for (const [key, descriptor] of Object.entries(saved)) {
          if (descriptor) Object.defineProperty(globalThis, key, descriptor);
          else delete globalThis[key];
        }
      }
    });
  });
});

describe('Account intake', async () => {
  const setImmediate = scheduleImmediate;

  const intakeClientSource = ts.transpileModule(
    await readFile(new URL('../../src/features/client-account/intake-client.ts', import.meta.url), 'utf8'),
    { compilerOptions },
  ).outputText;
  const clientDependencies = new Map(await Promise.all([
    ['../staff-session/http-client', 'staff-session/http-client'], ['./account-client', 'client-account/account-client'],
  ].map(async ([request, name]) => {
    const filename = new URL(`../../src/features/${name}.ts`, import.meta.url);
    const source = ts.transpileModule(await readFile(filename, 'utf8'), { compilerOptions }).outputText;
    const loaded = { exports: {} };
    new Function('module', 'exports', source)(loaded, loaded.exports);
    return [request, loaded.exports];
  })));
  function loadIntakeClient(fetch = globalThis.fetch) {
    const loaded = { exports: {} };
    new Function('module', 'exports', 'fetch', 'require', intakeClientSource)(loaded, loaded.exports, fetch, request => {
      assert.ok(clientDependencies.has(request), 'Unexpected Intake client import: ' + request);
      return clientDependencies.get(request);
    });
    return loaded.exports;
  }

  describe('Controller', async () => {
    const { structuredClone } = globalThis;

    const intakeControllerSource = ts.transpileModule(
      await readFile(new URL('../../src/features/client-account/intake-controller.ts', import.meta.url), 'utf8'),
      { compilerOptions },
    ).outputText;
    const intakeClient = loadIntakeClient();
    const controllerModule = { exports: {} };
    new Function('module', 'exports', 'require', intakeControllerSource)(controllerModule, controllerModule.exports, name => {
      assert.equal(name, './intake-client'); return intakeClient;
    });
    const { createIntakeController } = controllerModule.exports;
    const { IntakeRequestError } = intakeClient;
    const caseA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const caseB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const empty = () => ({ filingStatus: null, residenceState: null, dependentCount: null });
    const clone = value => structuredClone(value);
    const failure = (statusCode, code = statusCode === 409 ? 'INTAKE_CHANGED' : 'INTAKE_UNAVAILABLE') => new IntakeRequestError(code, statusCode);
    function record(taxFilingCaseId = caseA, revision = 0, answers = empty()) {
      return { taxFilingCaseId, taxYear: 2026, revision, answers, updatedAt: '2026-11-09T12:00:00.000Z' };
    }
    function summary(intake) { return { taxFilingCaseId: intake.taxFilingCaseId, taxYear: intake.taxYear,
      revision: intake.revision, updatedAt: intake.updatedAt }; }
    function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
    function fixture(overrides = {}, options = {}) {
      const server = { viewer: 'client-a', intake: record(), drafts: [summary(record())] };
      const calls = { list: [], open: [], read: [], create: [], save: [] };
      const client = {
        async list(input, signal) { calls.list.push({ input: clone(input), signal }); return { viewerUserId: server.viewer, drafts: clone(server.drafts) }; },
        async open(input, signal) {
          calls.open.push({ input: clone(input), signal });
          const selected = input.exactTaxFilingCaseId || server.drafts.some(draft => draft.taxFilingCaseId === input.preferredTaxFilingCaseId)
            || server.drafts.length === 1;
          return selected ? { viewerUserId: server.viewer, kind: 'selected', intake: clone(server.intake) }
            : { viewerUserId: server.viewer, kind: 'chooser', drafts: clone(server.drafts) };
        },
        async read(input, signal) { calls.read.push({ input: clone(input), signal }); return { viewerUserId: server.viewer, intake: clone(server.intake) }; },
        async createOrResume(input, signal) { calls.create.push({ input: clone(input), signal }); return { viewerUserId: server.viewer, intake: clone(server.intake) }; },
        async save(input, signal) { calls.save.push({ input: clone(input), signal }); server.intake = record(input.taxFilingCaseId, input.expectedRevision + 1, clone(input.answers));
          return { viewerUserId: server.viewer, intake: clone(server.intake) }; },
      };
      for (const [key, value] of Object.entries(overrides)) {
        const call = key === 'createOrResume' ? 'create' : key;
        client[key] = async (input, signal) => { calls[call].push({ input: clone(input), signal }); return value(input, signal, server); };
      }
      let ids = 0;
      const controller = createIntakeController(client, { newRequestId: () => `11111111-1111-4111-8111-${String(++ids).padStart(12, '0')}`, ...options });
      return { controller, calls, server };
    }
    function concealed(controller) {
      const state = controller.getSnapshot();
      assert.equal(state.phase, 'concealed'); assert.equal(state.viewerUserId, null);
      assert.equal(state.intake, null); assert.equal(state.answers, null); assert.deepEqual(state.drafts, []);
    }

    test('one authorized revision-zero draft opens; empty/multiple lists wait for an explicit action', async () => {
      const first = fixture(); await first.controller.open('client-a');
      assert.equal(first.controller.getSnapshot().phase, 'editing'); assert.equal(first.controller.getSnapshot().intake.revision, 0);
      assert.deepEqual(first.calls.open[0].input, {});
      assert.equal(first.calls.list.length, 0); assert.equal(first.calls.read.length, 0); assert.equal(first.calls.create.length, 0);
      const none = fixture(); none.server.drafts = []; await none.controller.open('client-a');
      assert.equal(none.controller.getSnapshot().phase, 'selecting'); assert.equal(none.calls.read.length, 0);
      await none.controller.createOrResume(); assert.equal(none.calls.create.length, 1);
      const multiple = fixture({ read: async ({ taxFilingCaseId }) => ({ viewerUserId: 'client-a', intake: record(taxFilingCaseId) }) });
      multiple.server.drafts.push(summary(record(caseB))); await multiple.controller.open('client-a');
      assert.equal(multiple.calls.read.length, 0); await multiple.controller.select(caseB);
      assert.equal(multiple.controller.getSnapshot().intake.taxFilingCaseId, caseB);
    });

    test('old account success and denial cannot replace a newer account', async () => {
      for (const reject of [false, true]) {
        const gate = deferred(); let opens = 0;
        const f = fixture({ open: async (_input, _signal, server) => ++opens === 1 ? gate.promise
          : { viewerUserId: server.viewer, kind: 'chooser', drafts: [] } });
        const old = f.controller.open('client-a'); f.server.viewer = 'client-b'; await f.controller.open('client-b');
        if (reject) gate.reject(failure(403)); else gate.resolve({ viewerUserId: 'client-a', kind: 'selected', intake: record() });
        await old; assert.equal(f.controller.getSnapshot().viewerUserId, 'client-b'); assert.equal(f.controller.getSnapshot().phase, 'selecting');
        assert.equal(f.calls.read.length, 0); assert.equal(f.calls.open[0].signal.aborted, true);
      }
    });

    test('mismatched viewer in list/open/read/create/save clears before the reentrant parent callback', async () => {
      for (const operation of ['list', 'open', 'read', 'createOrResume', 'save']) {
        let changed = 0, controller;
        const f = fixture({ [operation]: async () => ({ viewerUserId: 'client-b', kind: 'selected', drafts: [summary(record())], intake: record(caseA, 1) }) }, {
          onViewerChanged() { changed++; concealed(controller); controller.conceal(); },
        }); controller = f.controller;
        if (operation === 'createOrResume') f.server.drafts = [];
        if (operation === 'list') await controller.loadSummary('client-a');
        else await controller.open('client-a');
        if (operation === 'read') await controller.reload();
        if (operation === 'createOrResume') await controller.createOrResume();
        if (operation === 'save') { controller.edit({ filingStatus: 'single' }); await controller.save(); }
        concealed(controller); assert.equal(changed, 1);
      }
    });

    test('conceal aborts late reads and same-viewer restore alone may recover a dirty memory draft', async () => {
      const gate = deferred(); let opens = 0;
      const f = fixture({ open: async () => ++opens === 1 ? gate.promise
        : { viewerUserId: f.server.viewer, kind: 'selected', intake: clone(f.server.intake) } });
      const opening = f.controller.open('client-a'); await Promise.resolve(); await Promise.resolve();
      f.controller.conceal(); gate.resolve({ viewerUserId: 'client-a', kind: 'selected', intake: record() }); await opening; concealed(f.controller);
      assert.equal(f.calls.open[0].signal.aborted, true);
      await f.controller.open('client-a'); f.controller.edit({ dependentCount: 2 }); f.controller.conceal(); concealed(f.controller);
      await f.controller.open('client-a'); assert.equal(f.controller.getSnapshot().answers.dependentCount, 2);
      f.controller.conceal(); f.server.viewer = 'client-b'; await f.controller.open('client-b');
      assert.equal(f.controller.getSnapshot().answers.dependentCount, null); assert.equal(f.controller.getSnapshot().dirty, false);
    });

    test('a listener concealing selection prevents a subsequent read; disposed hosts stay empty', async () => {
      const f = fixture(); f.server.drafts.push(summary(record(caseB)));
      f.controller.subscribe(() => { if (f.controller.getSnapshot().phase === 'selecting') f.controller.conceal(); });
      await f.controller.open('client-a'); concealed(f.controller); assert.equal(f.calls.read.length, 0);
      const gate = deferred(); const second = fixture({ open: () => gate.promise });
      const old = second.controller.open('client-a'); second.controller.dispose(); const snapshot = second.controller.getSnapshot();
      gate.resolve({ viewerUserId: 'client-a', kind: 'chooser', drafts: [summary(record())] }); await old;
      assert.equal(second.controller.getSnapshot(), snapshot); assert.equal(second.calls.read.length, 0);
    });

    test('save freezes one command, blocks duplicate submit and acknowledges the returned revision', async () => {
      const gate = deferred(); const f = fixture({ save: () => gate.promise }); await f.controller.open('client-a');
      f.controller.edit({ filingStatus: 'single', dependentCount: 2 }); const saved = f.controller.save();
      await f.controller.save(); f.controller.edit({ dependentCount: 9 }); assert.equal(f.calls.save.length, 1);
      assert.equal(f.calls.save[0].input.answers.dependentCount, 2);
      gate.resolve({ viewerUserId: 'client-a', intake: record(caseA, 1, { ...empty(), filingStatus: 'single', dependentCount: 2 }) });
      await saved; const state = f.controller.getSnapshot();
      assert.equal(state.saveState, 'saved'); assert.equal(state.dirty, false); assert.equal(state.intake.revision, 1);
    });

    test('uncertain save retries the exact original actor/case/revision/key/answers and never auto-replays', async () => {
      let attempts = 0;
      const f = fixture({ save: async input => {
        if (++attempts === 1) throw failure(503);
        return { viewerUserId: 'client-a', intake: record(caseA, 1, input.answers) };
      } }); await f.controller.open('client-a'); f.controller.edit({ residenceState: 'CA' }); await f.controller.save();
      assert.equal(f.controller.getSnapshot().saveState, 'unconfirmed'); f.controller.edit({ residenceState: 'NY' });
      f.controller.conceal(); await f.controller.open('client-a'); assert.equal(f.calls.save.length, 1);
      assert.equal(f.controller.getSnapshot().saveState, 'unconfirmed'); await f.controller.retrySave();
      assert.deepEqual(f.calls.save[0].input, f.calls.save[1].input); assert.equal(f.controller.getSnapshot().saveState, 'saved');
      assert.equal(f.controller.getSnapshot().answers.residenceState, 'CA');
    });

    test('save acknowledgement after conceal cannot restore content or silently resolve an uncertain command', async () => {
      const gate = deferred(); let attempts = 0;
      const f = fixture({ save: async input => ++attempts === 1 ? gate.promise : { viewerUserId: 'client-a', intake: record(caseA, 1, input.answers) } });
      await f.controller.open('client-a'); f.controller.edit({ filingStatus: 'single' }); const old = f.controller.save();
      f.controller.conceal(); f.server.intake = record(caseA, 1, { ...empty(), filingStatus: 'single' });
      await f.controller.open('client-a'); assert.equal(f.controller.getSnapshot().saveState, 'unconfirmed');
      gate.resolve({ viewerUserId: 'client-a', intake: clone(f.server.intake) }); await old;
      assert.equal(f.controller.getSnapshot().saveState, 'unconfirmed'); await f.controller.retrySave();
      assert.deepEqual(f.calls.save[0].input, f.calls.save[1].input);
    });

    test('actual account invalidation discards the uncertain command and its private draft', async () => {
      const f = fixture({ save: async () => { throw failure(503); } }); await f.controller.open('client-a');
      f.controller.edit({ dependentCount: 3 }); await f.controller.save(); f.controller.invalidate(); concealed(f.controller);
      f.server.viewer = 'client-b'; await f.controller.open('client-b'); await f.controller.retrySave();
      assert.equal(f.calls.save.length, 1); assert.equal(f.controller.getSnapshot().answers.dependentCount, null);
    });

    test('a changed list cannot strand an uncertain save; the exact read rechecks resource access', async () => {
      const f = fixture({ open: async input => {
        if (input.exactTaxFilingCaseId) throw failure(403, 'FORBIDDEN');
        return { viewerUserId: 'client-a', kind: 'selected', intake: record() };
      }, save: async () => { throw failure(503); } });
      await f.controller.open('client-a'); f.controller.edit({ dependentCount: 1 }); await f.controller.save();
      f.controller.conceal(); f.server.drafts = []; await f.controller.open('client-a');
      assert.deepEqual(f.calls.open.map(call => call.input), [{}, { exactTaxFilingCaseId: caseA }]);
      assert.equal(f.calls.list.length, 0); assert.equal(f.calls.read.length, 0);
      assert.equal(f.controller.getSnapshot().phase, 'unavailable');
      assert.equal(f.controller.getSnapshot().answers, null); assert.equal(f.controller.getSnapshot().pendingOperation, null);
      await f.controller.retrySave(); assert.equal(f.calls.save.length, 1);
    });

    test('conflict retains the local draft until an explicit reload, including a hide/restore cycle', async () => {
      const f = fixture(); await f.controller.open('client-a'); f.controller.edit({ dependentCount: 2 });
      f.controller.conceal(); f.server.intake = record(caseA, 1, { ...empty(), dependentCount: 5 });
      await f.controller.open('client-a'); assert.equal(f.controller.getSnapshot().saveState, 'conflict');
      assert.equal(f.controller.getSnapshot().answers.dependentCount, 2);
      f.controller.conceal(); await f.controller.open('client-a'); assert.equal(f.controller.getSnapshot().saveState, 'conflict');
      await f.controller.save(); assert.equal(f.calls.save.length, 0);
      await f.controller.reload(); assert.equal(f.controller.getSnapshot().answers.dependentCount, 5);
      assert.equal(f.controller.getSnapshot().dirty, false); assert.equal(f.controller.getSnapshot().saveState, 'idle');
    });

    test('server conflict needs explicit reload; access denial removes draft and retry material', async () => {
      for (const status of [409, 401, 403]) {
        const f = fixture({ save: async () => { throw failure(status); } }); await f.controller.open('client-a');
        f.controller.edit({ dependentCount: 1 }); await f.controller.save();
        if (status === 409) { assert.equal(f.controller.getSnapshot().saveState, 'conflict'); await f.controller.save(); assert.equal(f.calls.save.length, 1); }
        else { assert.equal(f.controller.getSnapshot().phase, 'unavailable'); assert.equal(f.controller.getSnapshot().answers, null); await f.controller.retrySave(); assert.equal(f.calls.save.length, 1); }
      }
    });

    test('uncertain creation retains its key; multiple-draft selection error returns to the list', async () => {
      let attempts = 0;
      const f = fixture({ createOrResume: async () => { if (++attempts === 1) throw failure(503); return { viewerUserId: 'client-a', intake: record() }; } });
      f.server.drafts = []; await f.controller.open('client-a'); await f.controller.createOrResume();
      assert.equal(f.controller.getSnapshot().saveState, 'unconfirmed'); await f.controller.createOrResume();
      assert.deepEqual(f.calls.create[0].input, f.calls.create[1].input);
      const multiple = fixture({ createOrResume: async () => { throw failure(409, 'INTAKE_SELECTION_REQUIRED'); } });
      multiple.server.drafts = []; await multiple.controller.open('client-a');
      multiple.server.drafts = [summary(record()), summary(record(caseB))]; await multiple.controller.createOrResume();
      assert.equal(multiple.controller.getSnapshot().phase, 'selecting'); assert.equal(multiple.controller.getSnapshot().drafts.length, 2);
    });

    test('creation lost before hide can be explicitly reconciled after the created draft appears', async () => {
      let attempts = 0;
      const f = fixture({ createOrResume: async () => {
        if (++attempts === 1) throw failure(503);
        return { viewerUserId: 'client-a', intake: record() };
      } });
      f.server.drafts = []; await f.controller.open('client-a'); await f.controller.createOrResume();
      f.controller.conceal(); f.server.drafts = [summary(record())]; await f.controller.open('client-a');
      assert.equal(f.controller.getSnapshot().phase, 'editing'); assert.equal(f.controller.getSnapshot().pendingOperation, 'create');
      assert.equal(f.controller.getSnapshot().saveState, 'unconfirmed'); assert.equal(f.calls.create.length, 1);
      await f.controller.createOrResume(); assert.deepEqual(f.calls.create[0].input, f.calls.create[1].input);
      assert.equal(f.controller.getSnapshot().pendingOperation, null); assert.equal(f.controller.getSnapshot().saveState, 'idle');
    });

    test('wrong-case and non-acknowledging save responses fail without claiming success', async () => {
      const wrong = fixture({ open: async input => ({ viewerUserId: 'client-a', kind: 'selected',
        intake: record(input.exactTaxFilingCaseId ? caseB : caseA) }), save: async () => { throw failure(503); } });
      await wrong.controller.open('client-a'); wrong.controller.edit({ dependentCount: 1 }); await wrong.controller.save();
      wrong.controller.conceal(); await wrong.controller.open('client-a');
      assert.equal(wrong.controller.getSnapshot().phase, 'unavailable');
      assert.equal(wrong.controller.getSnapshot().intake, null);
      for (const result of [record(caseA, 0), record(caseB, 1), record(caseA, 1, { ...empty(), dependentCount: 9 })]) {
        const f = fixture({ save: async () => ({ viewerUserId: 'client-a', intake: result }) });
        await f.controller.open('client-a'); f.controller.edit({ dependentCount: 2 }); await f.controller.save();
        assert.equal(f.controller.getSnapshot().saveState, 'unconfirmed'); assert.equal(f.controller.getSnapshot().answers.dependentCount, 2);
      }
    });

    test('unsaved-work warning survives concealment without exposing answers and clears after an explicit revert', async () => {
      const f = fixture(); await f.controller.open('client-a');
      assert.equal(f.controller.getSnapshot().hasUnsavedWork, false);
      f.controller.edit({ dependentCount: 2 }); assert.equal(f.controller.getSnapshot().hasUnsavedWork, true);
      f.controller.conceal(); concealed(f.controller);
      assert.equal(f.controller.getSnapshot().hasUnsavedWork, true);
      assert.equal(f.controller.getSnapshot().dirty, false);
      await f.controller.open('client-a');
      assert.equal(f.controller.getSnapshot().answers.dependentCount, 2);
      assert.equal(f.controller.getSnapshot().hasUnsavedWork, true);
      f.controller.edit({ dependentCount: null });
      assert.equal(f.controller.getSnapshot().dirty, false);
      assert.equal(f.controller.getSnapshot().hasUnsavedWork, false);
      f.controller.conceal(); concealed(f.controller);
      assert.equal(f.controller.getSnapshot().hasUnsavedWork, false);
    });

    test('pending create/save warnings survive concealment and late receipts until exact explicit reconciliation', async () => {
      for (const operation of ['createOrResume', 'save']) {
        const gate = deferred(); let attempts = 0;
        const f = fixture({ [operation]: async input => {
          if (++attempts === 1) return gate.promise;
          return { viewerUserId: 'client-a', intake: record(caseA, operation === 'save' ? 1 : 0,
            operation === 'save' ? input.answers : empty()) };
        } });
        if (operation === 'createOrResume') f.server.drafts = [];
        await f.controller.open('client-a');
        if (operation === 'save') f.controller.edit({ dependentCount: 2 });
        const pending = operation === 'save' ? f.controller.save() : f.controller.createOrResume();
        assert.equal(f.controller.getSnapshot().hasUnsavedWork, true);
        f.controller.conceal(); concealed(f.controller);
        assert.equal(f.controller.getSnapshot().hasUnsavedWork, true);
        f.server.intake = record(caseA, operation === 'save' ? 1 : 0, operation === 'save' ? { ...empty(), dependentCount: 2 } : empty());
        f.server.drafts = [summary(f.server.intake)];
        gate.resolve({ viewerUserId: 'client-a', intake: clone(f.server.intake) }); await pending;
        concealed(f.controller); assert.equal(f.controller.getSnapshot().hasUnsavedWork, true);
        await f.controller.open('client-a');
        assert.equal(f.controller.getSnapshot().saveState, 'unconfirmed');
        assert.equal(f.controller.getSnapshot().hasUnsavedWork, true);
        if (operation === 'save') await f.controller.retrySave(); else await f.controller.createOrResume();
        const calls = operation === 'save' ? f.calls.save : f.calls.create;
        assert.deepEqual(calls[0].input, calls[1].input);
        assert.equal(f.controller.getSnapshot().hasUnsavedWork, false);
        assert.equal(f.controller.getSnapshot().pendingOperation, null);
        f.controller.conceal(); assert.equal(f.controller.getSnapshot().hasUnsavedWork, false);
      }
    });

    test('confirmed save clears the warning while invalidation/account change discard retained warning material', async () => {
      const saved = fixture(); await saved.controller.open('client-a'); saved.controller.edit({ filingStatus: 'single' });
      assert.equal(saved.controller.getSnapshot().hasUnsavedWork, true);
      await saved.controller.save(); assert.equal(saved.controller.getSnapshot().saveState, 'saved');
      assert.equal(saved.controller.getSnapshot().hasUnsavedWork, false);
      saved.controller.conceal(); assert.equal(saved.controller.getSnapshot().hasUnsavedWork, false);
      for (const clear of ['invalidate', 'account-change']) {
        const f = fixture({ save: async () => { throw failure(503); } });
        await f.controller.open('client-a'); f.controller.edit({ dependentCount: 3 }); await f.controller.save();
        f.controller.conceal(); assert.equal(f.controller.getSnapshot().hasUnsavedWork, true);
        if (clear === 'invalidate') {
          f.controller.invalidate(); concealed(f.controller); assert.equal(f.controller.getSnapshot().hasUnsavedWork, false);
        }
        f.server.viewer = 'client-b'; await f.controller.open('client-b');
        assert.equal(f.controller.getSnapshot().viewerUserId, 'client-b');
        assert.equal(f.controller.getSnapshot().hasUnsavedWork, false);
        assert.equal(f.controller.getSnapshot().answers.dependentCount, null);
        await f.controller.retrySave(); assert.equal(f.calls.save.length, 1);
      }
    });
  });

  describe('HTTP client', () => {
    const { AbortController, AbortSignal, Response, ReadableStream, TextEncoder, queueMicrotask } = globalThis;

    const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const requestId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const signal = () => new AbortController().signal;
    const answers = () => ({ filingStatus: 'single', residenceState: 'CA', dependentCount: 0 });
    const intake = () => ({ taxFilingCaseId: caseId, taxYear: 2026, revision: 0, answers: answers(), updatedAt: '2026-11-09T12:00:00.000Z' });
    const result = () => ({ viewerUserId: 'client-a', intake: intake() });
    const list = () => ({ viewerUserId: 'client-a', drafts: [{ taxFilingCaseId: caseId, taxYear: 2026, revision: 0, updatedAt: intake().updatedAt }] });
    const response = (data, options = {}) => Response.json({ data }, options);
    const fixture = loadIntakeClient;
    function safeFailure(statusCode, code) {
      return error => {
        assert.equal(error.statusCode, statusCode); if (code) assert.equal(error.code, code);
        assert.equal(error.message, 'Intake request failed.'); assert.ok(!JSON.stringify(error).includes('PRIVATE')); return true;
      };
    }

    test('client projects the exact operations without actor/credential fields', async () => {
      const calls = [];
      const client = fixture(async (endpoint, options) => { calls.push({ endpoint, options });
        const { operation, input } = JSON.parse(options.body);
        if (operation === 'open') return response(Object.keys(input).length === 0
          ? { ...list(), kind: 'chooser' } : { ...result(), kind: 'selected' });
        return response(operation === 'list' ? list() : result());
      }).createIntakeClient();
      const extras = { viewerUserId: 'forged', actorUserId: 'forged', role: 'founder', token: 'PRIVATE_TOKEN' };
      await client.list(extras, signal());
      assert.deepEqual(await client.open({}, signal()), { ...list(), kind: 'chooser' });
      assert.deepEqual(await client.open({ preferredTaxFilingCaseId: caseId }, signal()), { ...result(), kind: 'selected' });
      assert.deepEqual(await client.open({ exactTaxFilingCaseId: caseId }, signal()), { ...result(), kind: 'selected' });
      await client.read({ taxFilingCaseId: caseId, ...extras }, signal());
      await client.createOrResume({ taxYear: 2026, requestId, ...extras }, signal());
      await client.save({ taxFilingCaseId: caseId, expectedRevision: 0, requestId, answers: answers(), ...extras }, signal());
      assert.deepEqual(calls.map(call => JSON.parse(call.options.body)), [
        { operation: 'list', input: {} }, { operation: 'open', input: {} },
        { operation: 'open', input: { preferredTaxFilingCaseId: caseId } }, { operation: 'open', input: { exactTaxFilingCaseId: caseId } },
        { operation: 'read', input: { taxFilingCaseId: caseId } },
        { operation: 'create-or-resume', input: { taxYear: 2026, requestId } },
        { operation: 'save', input: { taxFilingCaseId: caseId, expectedRevision: 0, requestId, answers: answers() } },
      ]);
      for (const { endpoint, options } of calls) {
        assert.equal(endpoint, '/api/account/intake'); assert.equal(options.method, 'POST');
        assert.equal(options.credentials, 'same-origin'); assert.equal(options.cache, 'no-store'); assert.equal(options.redirect, 'error');
        assert.deepEqual(options.headers, { accept: 'application/json', 'content-type': 'application/json' });
        assert.ok(options.signal instanceof AbortSignal); assert.ok(!options.body.includes('PRIVATE'));
      }
    });

    test('admission validates the shared session and draft viewer before returning private data', async () => {
      const session = { state: 'active', policy: 'client', reason: null, signInId: caseId, revision: requestId,
        serverNow: '2026-11-09T12:00:00.000Z', warningAt: '2026-11-09T12:14:00.000Z',
        idleExpiresAt: '2026-11-09T12:15:00.000Z', absoluteExpiresAt: '2026-11-09T20:00:00.000Z' };
      const profile = { session, viewer: { userId: 'client-a', sessionId: 'synthetic-session' },
        account: { id: 'client-a', name: 'Example', email: 'client@example.invalid', emailVerified: true },
        security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: false } };
      const admitted = { session, profile, draft: { ...result(), kind: 'selected' } };
      const denied = { session: { ...session, state: 'locked', reason: 'SESSION_LOCKED' }, profile: null, draft: null };
      let data = admitted;
      const client = fixture(async (_endpoint, options) => {
        assert.deepEqual(JSON.parse(options.body), { operation: 'admit', input: { open: { exactTaxFilingCaseId: caseId }, expectedViewerUserId: 'client-a' } });
        return response(data);
      }).createIntakeClient();
      const read = () => client.admit({ open: { exactTaxFilingCaseId: caseId }, expectedViewerUserId: 'client-a' }, signal());
      assert.deepEqual(await read(), admitted);
      data = denied; assert.deepEqual(await read(), denied);
      data = { ...admitted, draft: { kind: 'unavailable', code: 'FORBIDDEN' } };
      assert.deepEqual(await read(), data);
      for (const invalid of [
        { ...denied, draft: admitted.draft },
        { ...admitted, draft: { ...admitted.draft, viewerUserId: 'client-b' } },
        { ...admitted, profile: { ...profile, session: { ...session, revision: caseId } } },
        { ...admitted, draft: { kind: 'unavailable', code: 'FORBIDDEN', detail: 'PRIVATE' } },
      ]) {
        data = invalid;
        await assert.rejects(read(), safeFailure(502, 'INTAKE_UNAVAILABLE'));
      }
    });

    test('external and ambiguous endpoint paths and unbounded deadlines fail before fetch', () => {
      const create = fixture(() => assert.fail('No fetch')).createIntakeClient;
      for (const endpoint of ['https://example.invalid/api', '//example.invalid/api', '/\\example/api', '/api//intake', '/api/../private',
        '/api%2fintake', '/api?role=founder', '/api#fragment', '/api/', 'api/intake', '/', '']) assert.throws(() => create(endpoint), /same-origin/);
      for (const timeoutMilliseconds of [0, -1, 30_001, Infinity, 1.5]) assert.throws(() => create(undefined, { timeoutMilliseconds }), /bounded/);
    });

    test('invalid outgoing answers/IDs/revisions are rejected locally', () => {
      const client = fixture(() => assert.fail('No fetch for invalid input')).createIntakeClient();
      for (const input of [{ preferredTaxFilingCaseId: caseId, exactTaxFilingCaseId: caseId },
        { preferredTaxFilingCaseId: 'wrong' }, { exactTaxFilingCaseId: caseId, viewerUserId: 'forged' }]) {
        assert.throws(() => client.open(input, signal()), safeFailure(400, 'INVALID_REQUEST'));
      }
      for (const input of [{ taxFilingCaseId: 'wrong' }, { taxFilingCaseId: ' ' + caseId }]) {
        assert.throws(() => client.read(input, signal()), safeFailure(400, 'INVALID_REQUEST'));
      }
      for (const patch of [{ expectedRevision: -1 }, { expectedRevision: 1.5 }, { requestId: 'wrong' },
        { answers: { ...answers(), filingStatus: 'joint' } }, { answers: { ...answers(), residenceState: 'XX' } },
        { answers: { ...answers(), dependentCount: 100 } }, { answers: { ...answers(), dependentCount: -1 } },
        { answers: { ...answers(), dependentCount: 1.2 } }, { answers: { ...answers(), ssn: 'PRIVATE' } }]) {
        assert.throws(() => client.save({ taxFilingCaseId: caseId, expectedRevision: 0, requestId, answers: answers(), ...patch }, signal()), safeFailure(400));
      }
      assert.throws(() => client.createOrResume({ taxYear: 2025, requestId }, signal()), safeFailure(400));
    });

    test('revision zero and nullable answers are valid without implying completed intake', async () => {
      const value = result(); value.intake.answers = { filingStatus: null, residenceState: null, dependentCount: null };
      const client = fixture(async () => response(value)).createIntakeClient();
      assert.deepEqual(await client.read({ taxFilingCaseId: caseId }, signal()), value);
    });

    test('only bounded known error codes escape; 401/403 discard even private non-JSON bodies', async () => {
      for (const statusCode of [400, 401, 403, 409, 413, 429, 500, 503]) {
        const client = fixture(async () => Response.json({ code: 'PRIVATE_CODE', message: 'PRIVATE_MESSAGE', stack: 'PRIVATE_STACK' }, { status: statusCode })).createIntakeClient();
        await assert.rejects(client.list({}, signal()), safeFailure(statusCode));
      }
      for (const statusCode of [401, 403]) {
        const client = fixture(async () => new Response('<html>PRIVATE</html>', { status: statusCode })).createIntakeClient();
        await assert.rejects(client.list({}, signal()), safeFailure(statusCode, statusCode === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN'));
      }
      const client = fixture(async () => Response.json({ code: 'INTAKE_SELECTION_REQUIRED', detail: 'PRIVATE' }, { status: 409 })).createIntakeClient();
      await assert.rejects(client.createOrResume({ taxYear: 2026, requestId }, signal()), safeFailure(409, 'INTAKE_SELECTION_REQUIRED'));
    });

    test('HTML, redirected, invalid UTF-8/JSON, oversized and unexpected envelopes fail closed', async () => {
      const redirect = response(result()); Object.defineProperty(redirect, 'redirected', { value: true });
      const values = [new Response('<html>PRIVATE</html>', { headers: { 'content-type': 'text/html' } }), redirect,
        new Response('{PRIVATE', { headers: { 'content-type': 'application/json' } }),
        new Response(new Uint8Array([0xff, 0xfe]), { headers: { 'content-type': 'application/json' } }),
        new Response('x'.repeat(65_537), { headers: { 'content-type': 'application/json' } }),
        response(result(), { headers: { 'content-length': '65537' } }),
        Response.json({ data: result(), secret: 'PRIVATE' })];
      for (const value of values) {
        const client = fixture(async () => value).createIntakeClient();
        await assert.rejects(client.read({ taxFilingCaseId: caseId }, signal()), safeFailure(502));
      }
    });

    test('malformed identity/intake fields and extra private fields never reach controllers', async () => {
      const malformed = [null, [], {}, { ...result(), viewerUserId: '' }, { ...result(), viewerUserId: 42 },
        { ...result(), secret: 'PRIVATE' }];
      for (const patch of [{ taxFilingCaseId: 'wrong' }, { taxYear: 2025 }, { revision: -1 }, { revision: 0.5 },
        { updatedAt: 'not a date' }, { answers: [] }, { answers: { ...answers(), dependentCount: 100 } },
        { answers: { ...answers(), residenceState: 'ca' } }, { answers: { ...answers(), filingStatus: 'unsupported' } },
        { answers: { ...answers(), hidden: 'PRIVATE' } }, { internal: 'PRIVATE' }]) malformed.push({ ...result(), intake: { ...intake(), ...patch } });
      for (const field of ['taxFilingCaseId', 'taxYear', 'revision', 'answers', 'updatedAt']) {
        const value = result(); delete value.intake[field]; malformed.push(value);
      }
      for (const value of malformed) {
        const client = fixture(async () => response(value)).createIntakeClient();
        await assert.rejects(client.read({ taxFilingCaseId: caseId }, signal()), safeFailure(502));
      }
      for (const value of [{ ...list(), drafts: Array(51).fill(list().drafts[0]) }, { ...list(), drafts: [...list().drafts, ...list().drafts] },
        { ...list(), drafts: [{ ...list().drafts[0], answers: answers() }] }]) {
        const client = fixture(async () => response(value)).createIntakeClient();
        await assert.rejects(client.list({}, signal()), safeFailure(502));
      }
    });

    test('parent abort is preserved before fetch and while reading a body', async () => {
      const parent = new AbortController(); parent.abort();
      const first = fixture(() => assert.fail('Aborted calls cannot fetch')).createIntakeClient();
      await assert.rejects(first.list({}, parent.signal), { name: 'AbortError' });
      const active = new AbortController(); let cancelled = false;
      const client = fixture(async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"data":')); queueMicrotask(() => active.abort()); },
        cancel() { cancelled = true; },
      }), { headers: { 'content-type': 'application/json' } })).createIntakeClient();
      await assert.rejects(client.list({}, active.signal), { name: 'AbortError' }); assert.equal(cancelled, true);
    });

    test('deadline bounds an ignoring fetch and an unfinished response body', async () => {
      const keepAlive = setTimeout(() => {}, 100);
      try {
        const pendingFetch = fixture(() => new Promise(() => {})).createIntakeClient(undefined, { timeoutMilliseconds: 5 });
        await assert.rejects(pendingFetch.list({}, signal()), safeFailure(503));
        let cancelled = false;
        const pendingBody = fixture(async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }),
          { headers: { 'content-type': 'application/json' } })).createIntakeClient(undefined, { timeoutMilliseconds: 5 });
        await assert.rejects(pendingBody.list({}, signal()), safeFailure(503)); assert.equal(cancelled, true);
      } finally { clearTimeout(keepAlive); }
    });
  });

  const modules = {};
  for (const name of ['http-client', 'controller']) {
    const source = await readFile(new URL(`../../src/features/client-identity/${name}.ts`, import.meta.url), 'utf8');
    const compiled = ts.transpileModule(source, { compilerOptions }).outputText;
    const loadedModule = { exports: {} };
    new Function('module', 'exports', 'require', compiled)(loadedModule, loadedModule.exports, path => {
      assert.equal(path, './http-client'); return modules['http-client'];
    });
    modules[name] = loadedModule.exports;
  }
  const caseA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const result = (overrides = {}) => ({ viewerUserId: 'synthetic-client-a', taxFilingCaseId: caseA,
    taxYear: 2026, subjectId: null, inputRevision: 0, state: 'not-submitted', submission: null,
    collectionEnabled: false, taxDocumentUploadEnabled: false, ...overrides });

  describe('Identity status controller', () => {
    const { createIdentityController } = modules.controller;
    const { IdentityRequestError } = modules['http-client'];
    const caseB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const submitted = state => result({ state, subjectId: 'synthetic-subject', inputRevision: 2,
      submission: { id: 'synthetic-submission', revision: 2, submittedAt: '2026-11-09T12:00:00.000Z',
        correctionReason: state === 'corrections-requested' ? 'Synthetic client-safe correction.' : null } });
    function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
    const hidden = controller => assert.deepEqual(controller.getSnapshot(), { phase: 'concealed', status: null, error: null });

    test('actual not-submitted and historical approved status remain distinct while collection is disabled', async () => {
      let response = result(), reads = 0;
      const controller = createIdentityController({ read: async () => { reads++; return response; } });
      await controller.open('synthetic-client-a', caseA);
      assert.equal(controller.getSnapshot().status.state, 'not-submitted');
      response = submitted('approved'); await controller.refresh();
      assert.equal(controller.getSnapshot().status.state, 'approved');
      assert.equal(controller.getSnapshot().status.collectionEnabled, false);
      assert.equal(controller.getSnapshot().status.taxDocumentUploadEnabled, false);
      assert.equal(reads, 2); assert.ok(Object.isFrozen(controller.getSnapshot().status.submission));
    });

    test('a read failure is unknown, retains no old status and retries only on explicit refresh', async () => {
      let reads = 0;
      const controller = createIdentityController({ read: async () => {
        if (++reads === 1) throw new Error('Synthetic transport detail must not appear.');
        return result();
      } });
      await controller.open('synthetic-client-a', caseA);
      assert.deepEqual(controller.getSnapshot(), { phase: 'unavailable', status: null, error: 'IDENTITY_UNAVAILABLE' });
      await Promise.resolve(); assert.equal(reads, 1);
      await controller.refresh(); assert.equal(controller.getSnapshot().phase, 'ready');
    });

    test('late old-viewer success or access denial cannot replace or close a newer viewer', async () => {
      for (const denial of [false, true]) {
        const gate = deferred(); let reads = 0, denied = 0, oldSignal;
        const controller = createIdentityController({ read: async (_id, signal) => {
          if (++reads === 1) { oldSignal = signal; return gate.promise; }
          return result({ viewerUserId: 'synthetic-client-b' });
        } }, { onAccessDenied: () => { denied++; } });
        const old = controller.open('synthetic-client-a', caseA);
        await controller.open('synthetic-client-b', caseA); assert.equal(oldSignal.aborted, true);
        if (denial) gate.reject(new IdentityRequestError('FORBIDDEN', 403)); else gate.resolve(result());
        await old;
        assert.equal(controller.getSnapshot().status.viewerUserId, 'synthetic-client-b'); assert.equal(denied, 0);
      }
    });

    test('late old-case status cannot replace the selected case even for the same viewer', async () => {
      const gate = deferred();
      const controller = createIdentityController({ read: async id => id === caseA ? gate.promise : result({ taxFilingCaseId: caseB }) });
      const old = controller.open('synthetic-client-a', caseA);
      await controller.open('synthetic-client-a', caseB); gate.resolve(submitted('approved')); await old;
      assert.equal(controller.getSnapshot().status.taxFilingCaseId, caseB);
      assert.equal(controller.getSnapshot().status.state, 'not-submitted');
    });

    test('mismatched current viewer or case clears private status before the parent callback', async () => {
      for (const mismatch of [{ viewerUserId: 'synthetic-client-b' }, { taxFilingCaseId: caseB }]) {
        let controller, denied = 0;
        controller = createIdentityController({ read: async () => result(mismatch) }, { onAccessDenied() {
          denied++; hidden(controller); controller.conceal();
        } });
        await controller.open('synthetic-client-a', caseA); hidden(controller); assert.equal(denied, 1);
      }
    });

    test('current access denial clears status; stale refresh material is removed', async () => {
      for (const status of [401, 403]) {
        let reads = 0, denied = 0;
        const controller = createIdentityController({ read: async () => {
          reads++; throw new IdentityRequestError(status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN', status);
        } }, { onAccessDenied: () => { denied++; } });
        await controller.open('synthetic-client-a', caseA); hidden(controller);
        await controller.refresh(); assert.equal(reads, 1); assert.equal(denied, 1);
      }
    });

    test('access callback replacement and cleanup affect pending denial without retaining an old parent callback', async () => {
      for (const clear of [false, true]) {
        const gate = deferred(); let first = 0, replacement = 0;
        const controller = createIdentityController({ read: async () => gate.promise }, { onAccessDenied: () => { first++; } });
        const pending = controller.open('synthetic-client-a', caseA);
        controller.setOnAccessDenied(() => { replacement++; hidden(controller); });
        if (clear) controller.setOnAccessDenied(undefined);
        gate.reject(new IdentityRequestError('FORBIDDEN', 403)); await pending;
        hidden(controller); assert.equal(first, 0); assert.equal(replacement, clear ? 0 : 1);
      }
    });

    test('conceal aborts and removes status; late completion stays concealed and reopening works', async () => {
      const gate = deferred(); let reads = 0, signal;
      const controller = createIdentityController({ read: async (_id, currentSignal) => {
        signal = currentSignal; return ++reads === 1 ? gate.promise : result();
      } });
      const pending = controller.open('synthetic-client-a', caseA); controller.conceal();
      assert.equal(signal.aborted, true); hidden(controller);
      gate.resolve(submitted('approved')); await pending; hidden(controller);
      await controller.open('synthetic-client-a', caseA); assert.equal(controller.getSnapshot().phase, 'ready');
    });

    test('malformed or contradictory results never become not-submitted', async () => {
      for (const response of [result({ extraSensitiveField: 'must reject' }), result({ state: 'approved' }),
        result({ taxDocumentUploadEnabled: true }), { ...submitted('pending'), subjectId: null }]) {
        const controller = createIdentityController({ read: async () => response });
        await controller.open('synthetic-client-a', caseA);
        assert.equal(controller.getSnapshot().phase, 'unavailable'); assert.equal(controller.getSnapshot().status, null);
      }
    });

    test('dispose permanently aborts and clears even when a subscriber tries to reopen', async () => {
      let reads = 0, signal;
      const gate = deferred(); const controller = createIdentityController({ read: async (_id, s) => { reads++; signal = s; return gate.promise; } });
      const pending = controller.open('synthetic-client-a', caseA);
      const unsubscribe = controller.subscribe(() => { void controller.open('synthetic-client-a', caseB); });
      controller.dispose(); assert.equal(signal.aborted, true); assert.equal(reads, 1); hidden(controller);
      gate.resolve(result()); await pending; await controller.open('synthetic-client-a', caseA); await controller.refresh();
      assert.equal(reads, 1); unsubscribe();
    });
  });

  describe('Identity status HTTP client', () => {
    const { AbortController, ReadableStream, Response } = globalThis;
    const { createIdentityClient, IdentityRequestError, validIdentityStatus } = modules['http-client'];
    const response = (data = result(), init = {}) => Response.json({ data }, init);
    const safeFailure = (error, status) => error instanceof IdentityRequestError
      && error.code === 'IDENTITY_UNAVAILABLE' && (!status || error.statusCode === status)
      && !error.message.includes('Synthetic private');
    const read = client => client.read(caseA, new AbortController().signal);

    test('reads only the fixed same-origin GET endpoint with no input or upload body', async () => {
      let call;
      const client = createIdentityClient({ fetch: async (...args) => { call = args; return response(); } });
      assert.deepEqual(await read(client), result());
      assert.equal(call[0], `/api/account/identity-review?taxFilingCaseId=${caseA}`);
      assert.equal(call[1].method, 'GET'); assert.equal(call[1].body, undefined);
      assert.equal(call[1].credentials, 'same-origin'); assert.equal(call[1].cache, 'no-store');
      assert.equal(call[1].redirect, 'error'); assert.deepEqual(call[1].headers, { accept: 'application/json' });
    });

    test('invalid case IDs and already-aborted reads do not dispatch requests', async () => {
      let calls = 0; const client = createIdentityClient({ fetch: async () => { calls++; return response(); } });
      await assert.rejects(client.read('../other?private=1', new AbortController().signal), error => error.code === 'INVALID_REQUEST');
      const aborted = new AbortController(); aborted.abort();
      await assert.rejects(client.read(caseA, aborted.signal), error => error.name === 'AbortError'); assert.equal(calls, 0);
    });

    test('accepts historical approval while collection and tax-document uploads remain disabled', () => {
      assert.equal(validIdentityStatus(result({ state: 'approved', subjectId: 'synthetic-subject', inputRevision: 3,
        submission: { id: 'synthetic-submission', revision: 2, submittedAt: '2026-11-09T12:00:00.000Z', correctionReason: null } })), true);
      for (const invalid of [result({ taxDocumentUploadEnabled: true }), result({ taxYear: 0 }), result({ inputRevision: -1 }),
        result({ state: 'future-state' }), result({ legalName: 'Synthetic private name' })]) assert.equal(validIdentityStatus(invalid), false);
    });

    test('redirected, non-JSON, invalid-UTF8, malformed and extra-field envelopes fail without exposing body details', async () => {
      const redirected = response(); Object.defineProperty(redirected, 'redirected', { value: true });
      for (const item of [redirected, new Response('Synthetic private HTML', { headers: { 'content-type': 'text/html' } }),
        new Response('{', { headers: { 'content-type': 'application/json' } }),
        new Response(new Uint8Array([255]), { headers: { 'content-type': 'application/json' } }),
        Response.json({ data: result(), private: 'Synthetic private detail' }), response(result({ private: 'Synthetic private detail' }))]) {
        await assert.rejects(read(createIdentityClient({ fetch: async () => item })), error => safeFailure(error));
      }
    });

    test('bounded response rejects oversized or malformed advertised length and streamed excess', async () => {
      for (const item of [response(result(), { headers: { 'content-length': '32769' } }),
        response(result(), { headers: { 'content-length': '-1' } }),
        new Response(' '.repeat(32769), { headers: { 'content-type': 'application/json' } })]) {
        await assert.rejects(read(createIdentityClient({ fetch: async () => item })), error => safeFailure(error));
      }
    });

    test('current HTTP access failures expose only safe codes without parsing private bodies', async () => {
      for (const status of [401, 403]) {
        const client = createIdentityClient({ fetch: async () => new Response('Synthetic private HTML', { status }) });
        await assert.rejects(read(client), error => error.statusCode === status && error.code === (status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN')
          && !error.message.includes('Synthetic private'));
      }
      const conflict = createIdentityClient({ fetch: async () => Response.json({ code: 'IDENTITY_CHANGED' }, { status: 409 }) });
      await assert.rejects(read(conflict), error => error.code === 'IDENTITY_CHANGED');
      const unknown = createIdentityClient({ fetch: async () => Response.json({ code: 'Synthetic private error' }, { status: 500 }) });
      await assert.rejects(read(unknown), error => safeFailure(error, 500));
    });

    test('network errors and bounded deadlines are generic; aborted late transports are cancelled', async () => {
      await assert.rejects(read(createIdentityClient({ fetch: async () => { throw new Error('Synthetic private connection detail'); } })), error => safeFailure(error));
      // Keep this isolated Node test alive while AbortSignal.timeout uses its unref timer.
      const keepAlive = setTimeout(() => {}, 1000);
      try {
        await assert.rejects(read(createIdentityClient({ timeoutMilliseconds: 10, fetch: () => new Promise(() => {}) })), error => safeFailure(error, 503));
      } finally { clearTimeout(keepAlive); }
      let resolve, cancelled = false;
      const parent = new AbortController();
      const client = createIdentityClient({ fetch: () => new Promise(a => { resolve = a; }) });
      const pending = client.read(caseA, parent.signal); parent.abort();
      await assert.rejects(pending, error => error.name === 'AbortError');
      resolve(new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { 'content-type': 'application/json' } }));
      await new Promise(a => setImmediate(a)); assert.equal(cancelled, true);
    });
  });

  describe('Conversation link', async () => {
    const React = require('react');
    const catalogs = Object.fromEntries(await Promise.all(['en', 'sw'].map(async locale => [locale,
      JSON.parse(await readFile(new URL('../../message-catalogs/tax-filing-cases/client-conversation/' + locale + '.json', import.meta.url), 'utf8')),
    ])));
    const mapped = {
      'react/jsx-runtime': require('react/jsx-runtime'),
      '@/localization/navigation': { Link: ({ children, ...props }) => React.createElement('a', props, children) },
      './client-conversation-labels': { clientConversationLabels: catalogs },
    };
    const identifiers = await import(new URL('../../src/lib/route-identifiers.ts', import.meta.url));
    const routes = { exports: {} };
    new Function('module', 'exports', 'require', ts.transpileModule(
      await readFile(new URL('../../src/features/tax-filing-cases/client-routes.ts', import.meta.url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText)(routes, routes.exports, () => identifiers);
    mapped['./client-routes'] = routes.exports;
    mapped['../../lib/route-identifiers'] = identifiers;
    const linkModule = { exports: {} };
    new Function('module', 'exports', 'require', ts.transpileModule(
      await readFile(new URL('../../src/features/tax-filing-cases/client-conversation-link.tsx', import.meta.url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      }).outputText)(linkModule, linkModule.exports, name => mapped[name] ?? {});
    const { ClientConversationLink } = linkModule.exports;
    const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

    test('Account can cancel ordinary conversation navigation while modified clicks keep native Link behavior', () => {
      let attempts = 0;
      const link = ClientConversationLink({ taxFilingCaseId: caseId, locale: 'en', onBeforeNavigate() { attempts++; return false; } });
      const event = overrides => ({ defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
        preventDefault() { this.defaultPrevented = true; }, ...overrides });
      const ordinary = event(); link.props.onClick(ordinary); assert.equal(ordinary.defaultPrevented, true); assert.equal(attempts, 1);
      for (const modifiers of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
        const modified = event(modifiers); link.props.onClick(modified); assert.equal(modified.defaultPrevented, false);
      }
      assert.equal(attempts, 1);
      const allowed = ClientConversationLink({ taxFilingCaseId: caseId, locale: 'sw', onBeforeNavigate: () => true });
      const normal = event(); allowed.props.onClick(normal); assert.equal(normal.defaultPrevented, false);
      assert.equal(allowed.props.href, `/dashboard/tax-filing-cases/${caseId}/conversation`);
      for (const invalid of ['../other', ...['\n', '\r', '\u2028', '\u2029'].map(ending => caseId + ending)]) {
        assert.equal(ClientConversationLink({ taxFilingCaseId: invalid, locale: 'en' }), null);
      }
    });
  });
});

describe('Account case conversation', async () => {
  const setImmediate = scheduleImmediate;

  async function compileSource(name) {
    const source = await readFile(new URL(`../../src/features/tax-filing-cases/${name}.ts`, import.meta.url), 'utf8');
    return ts.transpileModule(source, { compilerOptions }).outputText;
  }

  const { AbortController, Response } = globalThis;

  describe('Controller', async () => {
    async function load(file) {
      const loaded = { exports: {} };
      new Function('module', 'exports', await compileSource(file))(loaded, loaded.exports);
      return loaded.exports;
    }
    const { createClientConversationController } = await load('client-conversation-controller');
    const { connectClientConversationBoundary } = await load('client-conversation-boundary');
    const binding = { userId: 'synthetic-client', sessionId: 'synthetic-sign-in', generation: 'synthetic-generation' };
    const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', requestId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const message = (number = '1') => ({ id: `bbbbbbbb-bbbb-4bbb-8bbb-${number.padStart(12, '0')}`, number,
      authorUserId: binding.userId, authorName: 'Synthetic Client Full Name', body: 'A synthetic question.', createdAt: '2026-11-09T12:00:00.000Z' });
    const view = (patch = {}) => ({ viewerUserId: binding.userId, viewerSessionId: binding.sessionId,
      workspace: { taxFilingCase: { id: caseId, taxYear: 2026, workflowState: 'DRAFT', revision: 1 },
        membershipRevision: 1, messages: [], nextAfter: null, ...patch } });
    const failure = statusCode => Object.assign(new Error('Synthetic request failure'), { statusCode });
    function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
    const tick = () => new Promise(resolve => setImmediate(resolve));

    test('client read carries current native-viewer preconditions and SSR snapshot stays stable', async () => {
      let read;
      const controller = createClientConversationController({ read: async input => { read = input; return view(); }, reply: async () => assert.fail() });
      assert.equal(controller.getServerSnapshot(), controller.getServerSnapshot());
      await controller.open(caseId, binding);
      assert.deepEqual(read, { taxFilingCaseId: caseId, expectedViewerUserId: binding.userId, expectedViewerSessionId: binding.sessionId });
      assert.equal(controller.getSnapshot().phase, 'ready');
    });

    test('concealment drops visible history/draft and ignores an old request completing afterward', async () => {
      const pending = deferred();
      const controller = createClientConversationController({ read: () => pending.promise, reply: async () => assert.fail() });
      const opening = controller.open(caseId, binding);
      controller.conceal(); pending.resolve(view({ messages: [message()] })); await opening;
      assert.equal(controller.getSnapshot().phase, 'concealed'); assert.equal(controller.getSnapshot().workspace, null);
      assert.equal(controller.getSnapshot().draft, '');
    });

    test('recovery observes only the current conversation read and keeps transient errors retryable', async () => {
      const outcomes = [];
      const options = { onResourceRead: (...outcome) => outcomes.push(outcome) };
      for (const [status, resourceDenied] of [[403, true], [403, false], [404, false], [401, false], [503, false]]) {
        const controller = createClientConversationController({
          read: async () => { throw Object.assign(failure(status), { resourceDenied }); }, reply: async () => assert.fail(),
        }, options);
        await controller.open(caseId, binding);
        assert.deepEqual(outcomes.splice(0), resourceDenied ? [[binding, caseId, 'denied']] : []);
        assert.equal(controller.getSnapshot().workspace, null);
      }
      const pending = deferred();
      let reads = 0;
      const controller = createClientConversationController({ read: () => ++reads === 1 ? pending.promise : Promise.resolve(view()),
        reply: async () => assert.fail() }, options);
      const oldRead = controller.open(caseId, binding);
      controller.conceal();
      await controller.open(caseId, binding);
      pending.reject(Object.assign(failure(403), { resourceDenied: true }));
      await oldRead;
      assert.deepEqual(outcomes, [[binding, caseId, 'available']]);
    });

    test('another viewer or same-user replacement session is rejected without exposing its data', async () => {
      for (const delta of [{ viewerUserId: 'other-client' }, { viewerSessionId: 'replacement-sign-in' }]) {
        let denials = 0;
        const controller = createClientConversationController({ read: async () => ({ ...view(), ...delta }), reply: async () => assert.fail() },
          { onViewerChanged() { denials++; } });
        await controller.open(caseId, binding);
        assert.equal(controller.getSnapshot().phase, 'unavailable'); assert.equal(controller.getSnapshot().workspace, null); assert.equal(denials, 1);
      }
    });

    test('one stable frozen request survives an uncertain send and explicit retry', async () => {
      const inputs = [];
      const controller = createClientConversationController({ read: async () => view(), reply: async input => {
        inputs.push(input); if (inputs.length === 1) throw failure(503);
        return { viewerUserId: binding.userId, viewerSessionId: binding.sessionId, message: { ...message(), body: input.body } };
      } }, { newId: () => requestId });
      await controller.open(caseId, binding); controller.setDraft('  A synthetic question.\r\nSecond line.  '); await controller.send();
      assert.equal(controller.getSnapshot().uncertain, true);
      controller.setDraft('Cannot replace an uncertain command'); await controller.send();
      assert.equal(inputs.length, 2); assert.equal(inputs[0], inputs[1]);
      assert.equal(inputs[0].body, 'A synthetic question.\nSecond line.'); assert.equal(inputs[0].clientRequestId, requestId);
      assert.equal(inputs[0].expectedViewerSessionId, binding.sessionId);
      assert.equal(controller.getSnapshot().notice, 'replySaved'); assert.equal(controller.getSnapshot().draft, '');
    });

    test('checking the first page cannot discard an uncertain reply committed beyond that page', async () => {
      const inputs = [];
      const controller = createClientConversationController({ read: async () => view({ messages: [message('1')], nextAfter: '1' }), reply: async input => {
        inputs.push(input); if (inputs.length === 1) throw failure(503);
        return { viewerUserId: binding.userId, viewerSessionId: binding.sessionId, message: { ...message('40'), body: input.body } };
      } }, { newId: () => requestId });
      await controller.open(caseId, binding); controller.setDraft('A synthetic later reply.'); await controller.send();
      await controller.checkConversation();
      assert.equal(controller.getSnapshot().uncertain, true);
      controller.setDraft('Must remain frozen'); await controller.send();
      assert.equal(inputs[0], inputs[1]); assert.equal(inputs[1].body, 'A synthetic later reply.');
    });

    test('conceal/reopen in the same sign-in keeps exact retry, another account gets no retained text or command', async () => {
      const inputs = []; let result = view();
      const controller = createClientConversationController({ read: async () => result, reply: async input => { inputs.push(input); throw failure(503); } }, { newId: () => requestId });
      await controller.open(caseId, binding); controller.setDraft('Synthetic private pending text'); await controller.send();
      controller.conceal(); await controller.open(caseId, { ...binding, generation: 'refreshed-policy' });
      assert.equal(controller.getSnapshot().uncertain, true); await controller.send(); assert.equal(inputs[0], inputs[1]);
      controller.conceal(); const other = { userId: 'other-client', sessionId: 'other-sign-in', generation: 'other' };
      result = { ...view(), viewerUserId: other.userId, viewerSessionId: other.sessionId };
      await controller.open(caseId, other);
      assert.equal(controller.getSnapshot().draft, ''); assert.equal(controller.getSnapshot().uncertain, false);
    });

    test('a changed membership generation cannot adopt an old pending reply', async () => {
      let revision = 1;
      const controller = createClientConversationController({ read: async () => view({ membershipRevision: revision }), reply: async () => { throw failure(503); } });
      await controller.open(caseId, binding); controller.setDraft('Synthetic old membership'); await controller.send();
      controller.conceal(); revision = 2; await controller.open(caseId, binding);
      assert.equal(controller.getSnapshot().notice, 'changed'); assert.equal(controller.getSnapshot().draft, ''); assert.equal(controller.getSnapshot().uncertain, false);
    });

    test('permission loss on send removes all private content and cannot be retried', async () => {
      let sends = 0;
      const controller = createClientConversationController({ read: async () => view(), reply: async () => { sends++; throw failure(403); } });
      await controller.open(caseId, binding); controller.setDraft('Synthetic denied reply'); await controller.send(); await controller.send();
      assert.equal(controller.getSnapshot().phase, 'unavailable'); assert.equal(controller.getSnapshot().workspace, null);
      assert.equal(controller.getSnapshot().draft, ''); assert.equal(sends, 1);
    });

    test('paging merges ordered unique messages and refuses a changed membership', async () => {
      let revision = 1;
      const controller = createClientConversationController({ read: async input => input.after
        ? view({ membershipRevision: revision, messages: [message('2'), message('3')] })
        : view({ messages: [message('1')], nextAfter: '1' }), reply: async () => assert.fail() });
      await controller.open(caseId, binding); await controller.more();
      assert.deepEqual(controller.getSnapshot().workspace.messages.map(message => message.number), ['1', '2', '3']);
      await controller.refresh(); revision = 2; await controller.more();
      assert.equal(controller.getSnapshot().phase, 'unavailable'); assert.equal(controller.getSnapshot().workspace, null);
    });

    test('reentrant concealment before read/send dispatch starts no protected operation', async () => {
      let reads = 0, sends = 0, concealOn = 'loading';
      const controller = createClientConversationController({ read: async () => { reads++; return view(); }, reply: async () => { sends++; return {}; } });
      const stop = controller.subscribe(() => {
        const state = controller.getSnapshot();
        if ((concealOn === 'loading' && state.phase === 'loading') || (concealOn === 'sending' && state.sending)) controller.conceal();
      });
      await controller.open(caseId, binding); assert.equal(reads, 0);
      concealOn = 'none'; await controller.open(caseId, binding); controller.setDraft('Synthetic not dispatched');
      concealOn = 'sending'; await controller.send(); assert.equal(sends, 0); assert.equal(controller.getSnapshot().phase, 'concealed'); stop();
    });

    test('hidden-tab boundary conceals immediately and waits for fresh Account admission before reopening', async () => {
      let current = binding, resume = 0; const listeners = new Set(), events = new Map();
      const parent = { binding: () => current, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        conceal() { current = null; listeners.forEach(listener => listener()); }, async resume() { resume++; }, deny() {} };
      const page = { hidden: false, addEventListener(name, listener) { events.set(name, listener); }, removeEventListener(name) { events.delete(name); } };
      const controller = createClientConversationController({ read: async () => view(), reply: async () => assert.fail() });
      const stop = connectClientConversationBoundary(parent, controller, caseId, page); await tick();
      assert.equal(controller.getSnapshot().phase, 'ready');
      page.hidden = true; events.get('visibilitychange')(); assert.equal(controller.getSnapshot().phase, 'concealed');
      page.hidden = false; events.get('visibilitychange')(); await tick(); assert.equal(resume, 1); assert.equal(controller.getSnapshot().phase, 'concealed');
      current = binding; listeners.forEach(listener => listener()); await tick(); assert.equal(controller.getSnapshot().phase, 'ready');
      stop(); assert.equal(events.size, 0); assert.equal(controller.getSnapshot().workspace, null);
    });
  });

  describe('HTTP client', async () => {
    const stateModule = { exports: {} };
    new Function('module', 'exports', await compileSource('email-delivery'))(stateModule, stateModule.exports);
    const compiled = await compileSource('client-conversation-client');
    const loaded = { exports: {} };
    new Function('module', 'exports', 'require', compiled)(loaded, loaded.exports, name => {
      assert.equal(name, './email-delivery'); return stateModule.exports;
    });
    const { createClientConversationClient } = loaded.exports;
    const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', messageId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const binding = { expectedViewerUserId: 'synthetic-client', expectedViewerSessionId: 'synthetic-session' };
    const message = { id: messageId, number: '1', authorUserId: binding.expectedViewerUserId,
      authorName: 'Synthetic Client Full Name', body: 'A synthetic case question.', createdAt: '2026-11-09T12:00:00.000Z' };
    const read = () => ({ viewerUserId: binding.expectedViewerUserId, viewerSessionId: binding.expectedViewerSessionId,
      workspace: { taxFilingCase: { id: caseId, taxYear: 2026, workflowState: 'DRAFT', revision: 1 },
        membershipRevision: 1, messages: [message], nextAfter: null } });
    const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    async function withFetch(fetch, work) { const previous = globalThis.fetch; globalThis.fetch = fetch; try { await work(); } finally { globalThis.fetch = previous; } }

    test('client conversation uses an exact local endpoint and explicit viewer preconditions without actor fields', async () => {
      for (const endpoint of ['https://example.invalid/api', '//example.invalid/api', '/api/../conversation', '/api/conversation?x=1', '/api/conversation#x']) {
        assert.throws(() => createClientConversationClient(endpoint));
      }
      await withFetch(async (url, options) => {
        assert.equal(url, '/api/tax-filing-cases/conversation');
        assert.equal(options.credentials, 'same-origin'); assert.equal(options.cache, 'no-store'); assert.equal(options.redirect, 'error');
        assert.equal(options.headers['x-jambo-finance-locale'], 'sw');
        assert.deepEqual(JSON.parse(options.body), { operation: 'read', input: { taxFilingCaseId: caseId, ...binding } });
        return json(read());
      }, async () => {
        const client = createClientConversationClient(); client.setLocale('sw');
        assert.deepEqual(await client.read({ taxFilingCaseId: caseId, ...binding, role: 'admin', actorUserId: 'forged' }, new AbortController().signal), read());
        assert.throws(() => client.setLocale('ar'));
      });
    });

    test('reply transport projects only the immutable client command and returns its nested message', async () => {
      const input = { taxFilingCaseId: caseId, ...binding, membershipRevision: 3, clientRequestId: messageId, body: message.body };
      await withFetch(async (_url, options) => {
        assert.deepEqual(JSON.parse(options.body), { operation: 'reply', input });
        return json({ viewerUserId: binding.expectedViewerUserId, viewerSessionId: binding.expectedViewerSessionId, message });
      }, async () => {
        const value = await createClientConversationClient().reply({ ...input, grantId: 'forged', actorSessionId: 'forged' }, new AbortController().signal);
        assert.deepEqual(value.message, message);
      });
    });

    test('strict client DTO rejects leaked staff controls, unknown credentials and malformed page ordering', async () => {
      const invalid = [
        { ...read(), viewerSessionId: '' }, { ...read(), nativeToken: 'not-permitted' },
        { ...read(), workspace: { ...read().workspace, supportTeam: [] } },
        { ...read(), workspace: { ...read().workspace, membershipRevision: 0 } },
        { ...read(), workspace: { ...read().workspace, messages: [{ ...message, body: '\0' }] } },
        { ...read(), workspace: { ...read().workspace, messages: [message, message] } },
        { ...read(), workspace: { ...read().workspace, nextAfter: '2' } },
      ];
      for (const value of invalid) await withFetch(async () => json(value), async () => {
        await assert.rejects(createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, new AbortController().signal), error => error.statusCode === 502);
      });
    });

    test('remote prose, redirects and non-JSON cannot enter client conversation state', async () => {
      await withFetch(async () => json({ message: 'Untrusted provider detail', code: 'FORBIDDEN' }, 403), async () => {
        await assert.rejects(createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, new AbortController().signal), error => {
          assert.equal(error.statusCode, 403); assert.doesNotMatch(error.message, /Untrusted/); return true;
        });
      });
      for (const response of [new Response('<p>private HTML</p>', { headers: { 'content-type': 'text/html' } }),
        Object.defineProperty(json(read()), 'redirected', { value: true })]) {
        await withFetch(async () => response, async () => {
          await assert.rejects(createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, new AbortController().signal), error => error.statusCode === 502);
        });
      }
    });

    test('only the fixed domain denial from an exact client read signals an inaccessible recovery destination', async () => {
      const code = 'TAX_FILING_CASE_ACCESS_DENIED';
      for (const [response, denied] of [[json({ code }, 403), true], [json({ code, extra: 'hidden' }, 403), false],
        [json({ code: 'FORBIDDEN' }, 403), false], [json({ code: 'SESSION_LOCKED' }, 403), false],
        [new Response(' '.repeat(1025), { status: 403, headers: { 'content-type': 'application/json' } }), false]]) {
        await withFetch(async () => response, async () => {
          await assert.rejects(createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, new AbortController().signal),
            error => error.statusCode === 403 && error.resourceDenied === denied);
        });
      }
    });

    test('response byte limit and caller abort stop oversized or late reads', async () => {
      await withFetch(async () => new Response(new Uint8Array(12_582_913), { headers: { 'content-type': 'application/json' } }), async () => {
        await assert.rejects(createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, new AbortController().signal), error => error.statusCode === 502);
      });
      const abort = new AbortController();
      await withFetch(async () => { abort.abort(); return json(read()); }, async () => {
        await assert.rejects(createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, abort.signal), error => error.name === 'AbortError');
      });
    });

    test('a full escaped Unicode page remains valid within the bounded response budget', async () => {
      const body = '\u0001'.repeat(32767) + 'x';
      const value = read();
      value.workspace.messages = Array.from({ length: 50 }, (_item, index) => ({ ...message,
        id: `bbbbbbbb-bbbb-4bbb-8bbb-${String(index + 1).padStart(12, '0')}`, number: String(index + 1), body }));
      await withFetch(async () => json(value), async () => {
        const result = await createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, new AbortController().signal);
        assert.equal(result.workspace.messages.length, 50); assert.equal(result.workspace.messages[49].body, body);
      });
    });

    test('email service acceptance is an explicit optional state; unknown delivered claims are rejected', async () => {
      const value = read(); value.workspace.messages[0] = { ...message, emailDelivery: 'accepted' };
      await withFetch(async () => json(value), async () => {
        const result = await createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, new AbortController().signal);
        assert.equal(result.workspace.messages[0].emailDelivery, 'accepted');
      });
      value.workspace.messages[0].emailDelivery = 'delivered';
      await withFetch(async () => json(value), async () => {
        await assert.rejects(createClientConversationClient().read({ taxFilingCaseId: caseId, ...binding }, new AbortController().signal), error => error.statusCode === 502);
      });
    });
  });

  describe('Render', async () => {
    const React = require('react');
    const { renderToStaticMarkup } = require('react-dom/server');
    const readJson = async file => JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'));
    const catalogs = {
      en: await readJson('../../message-catalogs/tax-filing-cases/client-conversation/en.json'),
      sw: await readJson('../../message-catalogs/tax-filing-cases/client-conversation/sw.json'),
    };
    const workflow = {
      en: await readJson('../../message-catalogs/tax-filing-cases/workspace/en.json'),
      sw: await readJson('../../message-catalogs/tax-filing-cases/workspace/sw.json'),
    };
    const controls = {
      Button: props => React.createElement('button', { type: props.type, disabled: props.disabled, onClick: props.onClick, ref: props.ref }, props.children),
    };
    const mapped = {
      react: React, 'react/jsx-runtime': require('react/jsx-runtime'), '@/components/controls/button': controls,
      '@/localization/navigation': { Link: ({ children, ...props }) => {
        delete props.prefetch;
        return React.createElement('a', props, children);
      } },
      '../client-account/context': { useClientAccount() { throw new Error('This check renders the real pure view, not a mock authenticated parent.'); } },
      './client-conversation-labels': { clientConversationLabels: catalogs }, './conversation-labels': { conversationLabels: workflow },
      '../client-dashboard/labels': { dashboardLabels: {
        en: await readJson('../../message-catalogs/dashboard/en.json'), sw: await readJson('../../message-catalogs/dashboard/sw.json'),
      } },
      './case-reference': { CaseReference: ({ value }) => React.createElement('span', {}, value) },
    };
    const deliveryStateModule = { exports: {} };
    new Function('module', 'exports', ts.transpileModule(
      await readFile(new URL('../../src/features/tax-filing-cases/email-delivery.ts', import.meta.url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText)(deliveryStateModule, deliveryStateModule.exports);
    mapped['./email-delivery'] = deliveryStateModule.exports;
    const deliveryViewModule = { exports: {} };
    new Function('module', 'exports', 'require', ts.transpileModule(
      await readFile(new URL('../../src/features/tax-filing-cases/message-email-delivery.tsx', import.meta.url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      }).outputText)(deliveryViewModule, deliveryViewModule.exports, name => mapped[name] ?? {});
    mapped['./message-email-delivery'] = deliveryViewModule.exports;
    const skeleton = { exports: {} };
    new Function('module', 'exports', 'require', ts.transpileModule(
      await readFile(new URL('../../src/features/tax-filing-cases/client-conversation-skeleton.tsx', import.meta.url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      }).outputText)(skeleton, skeleton.exports, name => mapped[name] ?? {});
    mapped['./client-conversation-skeleton'] = skeleton.exports;
    const loaded = { exports: {} };
    const source = await readFile(new URL('../../src/features/tax-filing-cases/client-conversation.tsx', import.meta.url), 'utf8');
    new Function('module', 'exports', 'require', ts.transpileModule(source, { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    } }).outputText)(loaded, loaded.exports, name => mapped[name] ?? {});
    const { ClientConversationView } = loaded.exports;
    const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const binding = { userId: 'synthetic-client', sessionId: 'synthetic-session', generation: 'synthetic-generation' };
    const state = () => ({ phase: 'ready', taxFilingCaseId: caseId, binding,
      workspace: { taxFilingCase: { id: caseId, taxYear: 2026, workflowState: 'DRAFT', revision: 1 }, membershipRevision: 1,
        messages: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', number: '1', authorUserId: 'synthetic-support',
          authorName: 'Synthetic Support Full Name', body: 'Synthetic support reply.\nA second line.', createdAt: '2026-11-09T12:00:00.000Z' }], nextAfter: null },
      draft: 'Synthetic draft reply', sending: false, uncertain: false, loadingMore: false, notice: null });
    const controller = { setDraft() {}, async refresh() {}, async more() {}, async checkConversation() {} };
    const render = (locale = 'en', current = state(), visible = true) => renderToStaticMarkup(React.createElement(ClientConversationView, {
      state: current, locale, labels: catalogs[locale], controller, visible, async onSend() {}, onRetry() {},
    }));

    test('both client locales render one heading, actual author, escaped text and an accessible composer without staff tools', () => {
      for (const locale of ['en', 'sw']) {
        const html = render(locale);
        assert.equal((html.match(/<h1>/g) ?? []).length, 1);
        assert.ok(html.includes(catalogs[locale].title)); assert.match(html, /Synthetic Support Full Name/);
        assert.match(html, /<label for="[^"]+">/); assert.match(html, /<textarea[^>]+aria-describedby=/);
        assert.match(html, /datetime="2026-11-09T12:00:00.000Z"/i);
        assert.doesNotMatch(html, /grantId|staffUserId|Assign support|Remove access|Tax documents/);
        assert.doesNotMatch(html, /support@|Reply to this email|Email delivered/);
      }
    });

    test('concealed view renders no retained history, case identifier, draft or composer', () => {
      for (const locale of ['en', 'sw']) {
        const html = render(locale, { ...state(), phase: 'concealed' }, false);
        assert.doesNotMatch(html, /Synthetic support reply|Synthetic Support Full Name|Synthetic draft reply|aaaaaaaa|<textarea/);
        assert.ok(!html.includes(catalogs[locale].concealed));
        assert.match(html, /href="\/dashboard"/);
        assert.match(html, /aria-busy="true"/);
        assert.match(html, /class="client-conversation-thread account-sheet"/);
        assert.match(html, /hidden=""/);
      }
    });

    test('client history has a keyboard-scrollable name and marks only the current viewer’s messages as own', () => {
      const current = state();
      current.workspace.messages.push({ ...current.workspace.messages[0], id: 'own-message', number: '2',
        authorUserId: binding.userId, authorName: 'Synthetic Client' });
      const html = render('en', current);
      const region = html.match(/class="client-conversation-history" role="region" aria-labelledby="([^"]+)" tabindex="0"/i);
      assert.ok(region);
      assert.ok(html.includes(`<h2 id="${region[1]}">${catalogs.en.messages}</h2>`));
      assert.deepEqual([...html.matchAll(/data-own="(true|false)"/g)].map(match => match[1]), ['false', 'true']);
    });

    test('message markup stays plain text; unknown author is a participant rather than an inferred staff role', () => {
      const current = state(); current.workspace.messages[0] = { ...current.workspace.messages[0], authorName: null,
        body: '<script>private()</script>\n<img src="https://example.invalid/tracker">' };
      const html = render('en', current);
      assert.match(html, /Conversation participant/); assert.match(html, /&lt;script&gt;private\(\)&lt;\/script&gt;/);
      assert.doesNotMatch(html, /<script|<img|Support specialist|Founder|Reviewer/);
    });

    test('uncertain reply freezes editing and new sends while preserving exact retry and read-only history checks', () => {
      const html = render('en', { ...state(), uncertain: true, notice: 'replyUnconfirmed' });
      assert.match(html, /<textarea[^>]+disabled=""/);
      assert.match(html, /Retry the same reply/); assert.match(html, /Check conversation without resending/);
      assert.doesNotMatch(html, /type="submit"/);
      assert.match(html, /<a[^>]+aria-disabled="true"/);
    });

    test('a pending reply disables navigation and the composer and communicates saving without claiming email delivery', () => {
      const html = render('en', { ...state(), sending: true });
      assert.match(html, /aria-busy="true"/); assert.match(html, /Saving reply/);
      assert.match(html, /<textarea[^>]+disabled=""/); assert.match(html, /aria-disabled="true"/);
      assert.doesNotMatch(html, /Email sent|Email delivered/);
    });

    test('saved notice states only the confirmed conversation write and catalogs retain matching keys', () => {
      const html = render('en', { ...state(), notice: 'replySaved', draft: '' });
      assert.match(html, /role="status">Your reply is saved in the conversation/);
      assert.deepEqual(Object.keys(catalogs.en), Object.keys(catalogs.sw));
      assert.ok(!catalogs.en.Metadata.title.includes(caseId));
    });

    test('optional email states use truthful localized labels and never imply inbox delivery', () => {
      for (const locale of ['en', 'sw']) {
        const historical = render(locale);
        assert.doesNotMatch(historical, /data-email-delivery/);
        for (const delivery of ['queued', 'accepted', 'not-sent', 'failed']) {
          const current = state(); current.workspace.messages[0].emailDelivery = delivery;
          const html = render(locale, current);
          assert.ok(html.includes(catalogs[locale].emailDelivery[delivery]));
          assert.match(html, new RegExp(`data-email-delivery="${delivery}"`));
          assert.doesNotMatch(html, /Email delivered|Delivered to inbox|imefikishwa/i);
        }
        const unrequested = state(); unrequested.workspace.messages[0].emailDelivery = 'not-requested';
        assert.doesNotMatch(render(locale, unrequested), /data-email-delivery/);
      }
    });

    test('actual route rejects trailing line terminators and keeps metadata generic and localized', async () => {
      const routeModule = { exports: {} };
      const routeIdentifiers = await import(new URL('../../src/lib/route-identifiers.ts', import.meta.url));
      const routeImports = {
        ...mapped,
        'next/navigation': { notFound() { throw new Error('SYNTHETIC_NOT_FOUND'); } },
        'next-intl': { hasLocale: (locales, locale) => locales.includes(locale) },
        '@/localization/routing': { routing: { locales: ['en', 'sw'] } },
        '@/lib/route-identifiers': routeIdentifiers,
        '@/features/tax-filing-cases/client-conversation': { ClientConversationPage: () => null },
        '@/features/tax-filing-cases/client-conversation-labels': { clientConversationLabels: catalogs },
      };
      new Function('module', 'exports', 'require', ts.transpileModule(await readFile(new URL(
        '../../src/app/[locale]/(client)/dashboard/tax-filing-cases/[caseId]/conversation/page.tsx', import.meta.url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      }).outputText)(routeModule, routeModule.exports, name => routeImports[name] ?? {});
      for (const ending of ['\n', '\r', '\u2028', '\u2029']) {
        await assert.rejects(routeModule.exports.default({ params: Promise.resolve({ caseId: caseId + ending }) }), /SYNTHETIC_NOT_FOUND/);
      }
      const page = await routeModule.exports.default({ params: Promise.resolve({ caseId }) });
      assert.equal(page.props.taxFilingCaseId, caseId);
      for (const locale of ['en', 'sw']) {
        const metadata = await routeModule.exports.generateMetadata({ params: Promise.resolve({ locale }) });
        assert.equal(metadata.title, catalogs[locale].Metadata.title); assert.equal(metadata.openGraph.description, catalogs[locale].Metadata.description);
        assert.deepEqual(metadata.robots, { index: false, follow: false }); assert.ok(!JSON.stringify(metadata).includes(caseId));
      }
    });
  });
});

describe('Account identity route', async () => {
  const { APIError, AbortController, caseId, compiled, fixture, load, origin, privateResponse, request, state } = await loadIdentityRouteFixture('client');

  test('actual handler accepts safe same-origin GET and forwards only case input to the injected protected service', async () => {
    for (const omit of [[], ['origin']]) {
      const f = fixture(); const input = request({ omit }); const response = await f.handle(input);
      assert.equal(response.status, 200); assert.deepEqual(await response.json(), { data: state() });
      assert.deepEqual(f.calls.map(call => call.name), ['readOwnIdentityAccess']);
      assert.deepEqual(f.calls[0].input, { taxFilingCaseId: caseId });
      assert.equal(f.calls[0].headers.get('cookie'), 'synthetic-session=not-a-credential');
      privateResponse(response);
    }
  });

  test('foreign/missing origin evidence or mismatched host fails before service or body consumption', async () => {
    for (const options of [{ headers: { origin: 'https://foreign.invalid' } }, { headers: { origin: 'null' } },
      { headers: { host: 'foreign.invalid' } }, { headers: { 'sec-fetch-site': 'cross-site' } },
      { omit: ['origin', 'sec-fetch-site'] }]) {
      const f = fixture(); const input = request(options), response = await f.handle(input);
      assert.equal(response.status, 403); assert.deepEqual(f.calls, []); assert.equal(input.bodyUsed, false);
      privateResponse(response);
    }
  });

  test('GET rejects duplicate case, extra actor/audience fields, wrong path and fragment without dispatch', async () => {
    for (const options of [{ query: '' }, { query: `?taxFilingCaseId=${caseId}&taxFilingCaseId=${caseId}` },
      { query: `?taxFilingCaseId=${caseId}&viewerUserId=forged` }, { query: `?taxFilingCaseId=${caseId}&audience=reviewer` },
      { path: '/api/staff/identity-review' }, { query: `?taxFilingCaseId=${caseId}#fragment` }]) {
      const f = fixture(); const response = await f.handle(request(options));
      assert.ok([400, 404].includes(response.status)); assert.deepEqual(f.calls, []); privateResponse(response);
    }
  });

  test('disabled real collection refuses POST before reading any identity payload', async () => {
    const f = fixture(); const input = request({ method: 'POST', query: '', body: 'synthetic unread marker' });
    const response = await f.handle(input);
    assert.equal(response.status, 503); assert.equal(input.bodyUsed, false);
    assert.deepEqual(await response.json(), { code: 'IDENTITY_COLLECTION_UNAVAILABLE' });
    assert.deepEqual(f.calls.map(call => call.name), ['collectionReady']); privateResponse(response);
  });

  test('even a closed collection endpoint rejects a foreign POST before readiness work', async () => {
    const f = fixture(); const input = request({ method: 'POST', query: '', omit: ['origin'] });
    assert.equal((await f.handle(input)).status, 403); assert.equal(input.bodyUsed, false); assert.deepEqual(f.calls, []);
  });

  test('injected ready-only transport still enforces methods, encoding and advertised byte bound', async () => {
    for (const [options, expected] of [
      [{ method: 'PATCH', query: '' }, 405], [{ method: 'POST' }, 405],
      [{ method: 'POST', query: '', headers: { 'content-type': 'text/plain' } }, 415],
      [{ method: 'POST', query: '', headers: { 'content-encoding': 'gzip' } }, 415],
      [{ method: 'POST', query: '', headers: { 'content-length': '8193' } }, 413],
      [{ method: 'POST', query: '', headers: { 'content-length': '-1' } }, 413],
    ]) {
      const f = fixture({ collectionReady: true }), input = request(options), response = await f.handle(input);
      assert.equal(response.status, expected); assert.equal(input.bodyUsed, false);
      assert.ok(f.calls.every(call => call.name === 'collectionReady')); privateResponse(response);
    }
  });

  test('injected ready-only transport rejects actual oversize, malformed UTF8/JSON and forged envelopes', async () => {
    for (const input of ['x'.repeat(8193), new Uint8Array([255]), '{', 'null', '[]',
      { operation: 'submit', input: {}, actorUserId: 'forged' }, { operation: 'claim', input: {} },
      { operation: 'submit' }, { operation: 'submit', input: {}, audience: 'reviewer' }]) {
      const f = fixture({ collectionReady: true });
      const response = await f.handle(request({ method: 'POST', query: '', body: input }));
      assert.equal(response.status, 400); assert.deepEqual(f.calls.map(call => call.name), ['collectionReady']); privateResponse(response);
    }
  });

  test('explicit client operation dispatch stays separate from reviewer operations in DI transport', async () => {
    for (const [operation, expected] of [['bind-self', 'bindOwnTaxpayer'], ['submit', 'submitOwnIdentity']]) {
      const f = fixture({ collectionReady: true });
      const response = await f.handle(request({ method: 'POST', query: '', body: { operation, input: { synthetic: true } } }));
      assert.equal(response.status, 200); assert.deepEqual(f.calls.map(call => call.name), ['collectionReady', expected]);
      assert.deepEqual(f.calls.at(-1).input, { synthetic: true }); privateResponse(response);
    }
    const reviewer = fixture({ audience: 'reviewer' });
    assert.equal((await reviewer.handle(request({ path: '/api/staff/identity-review', query: '' }))).status, 200);
    assert.deepEqual(reviewer.calls.map(call => call.name), ['listIdentityReviews']);
  });

  test('fixed safe service error codes contain no private exception, query or synthetic cookie', async () => {
    for (const [error, expected, code] of [
      [new APIError('UNAUTHORIZED', { message: 'Synthetic private native detail' }), 401, 'UNAUTHORIZED'],
      [new APIError('FORBIDDEN', { message: 'Synthetic private access detail' }), 403, 'FORBIDDEN'],
      [new APIError('BAD_REQUEST', { code: 'PRIVATE_INPUT' }), 400, 'INVALID_REQUEST'],
      [new APIError('CONFLICT', { code: 'PRIVATE_REVISION' }), 409, 'IDENTITY_CHANGED'],
      [new APIError('CONFLICT', { code: 'REQUEST_KEY_REUSED' }), 409, 'REQUEST_KEY_REUSED'],
      [new APIError('SERVICE_UNAVAILABLE', { code: 'IDENTITY_COLLECTION_UNAVAILABLE' }), 503, 'IDENTITY_COLLECTION_UNAVAILABLE'],
      [new Error('Synthetic private SQL detail'), 503, 'IDENTITY_UNAVAILABLE'],
    ]) {
      const f = fixture({ implementation: async () => { throw error; } });
      const response = await f.handle(request()); assert.equal(response.status, expected);
      assert.deepEqual(await response.json(), { code }); privateResponse(response);
    }
  });

  test('abort before dispatch or after a service wait never returns a status receipt', async () => {
    const before = new AbortController(); before.abort(); const f = fixture();
    assert.equal((await f.handle(request({ signal: before.signal }))).status, 503); assert.deepEqual(f.calls, []);
    const after = new AbortController(); const delayed = fixture({ implementation: async () => { after.abort(); return state(); } });
    const response = await delayed.handle(request({ signal: after.signal }));
    assert.equal(response.status, 503); assert.deepEqual(await response.json(), { code: 'IDENTITY_UNAVAILABLE' });
  });

  test('actual route wrapper denies closed methods and denied resource admission before handler import', async () => {
    let admitted = 0, imports = 0;
    const route = load(compiled.route, name => {
      if (name === '@/configuration/authentication-access') return { validateResourceRequest() { admitted++; return null; } };
      imports++; assert.fail(`Denied route imported ${name}`);
    });
    assert.equal((await route.GET(request())).status, 404); assert.equal(admitted, 1); assert.equal(imports, 0);
    assert.equal(route.HEAD().status, 404); assert.equal(admitted, 1);
  });

  test('actual admitted route passes only server-selected client audience and safe unavailable fallback', async () => {
    let options;
    const route = load(compiled.route, name => {
      if (name === '@/configuration/authentication-access') return { validateResourceRequest: input => input };
      assert.equal(name, '@/server/identity-review/handler');
      return { createIdentityRequestHandler(input) { options = input; return async () => { throw new Error('Synthetic private configuration'); }; } };
    });
    const response = await route.GET(request()); assert.deepEqual(options, { origin, audience: 'client' });
    assert.equal(response.status, 503); assert.deepEqual(await response.json(), { code: 'IDENTITY_UNAVAILABLE' }); privateResponse(response);
  });
});
