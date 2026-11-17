/* global Event, URLSearchParams, document, innerWidth, localStorage, location, sessionStorage, window */
import assert from 'node:assert/strict';
import console from 'node:console';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import process from 'node:process';
import test, { describe } from 'node:test';
import { clearTimeout, setImmediate as scheduleImmediate, setTimeout } from 'node:timers';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { URL, fileURLToPath } from 'node:url';
import { loadIdentityRouteFixture } from './identity-route-fixture.mjs';

const sections = {
  page: runAccountPageChecks,
  'account-policy': runAccountPolicyChecks,
  'account-profile': runAccountProfileChecks,
  'account-routes': runAccountRouteChecks,
  'passkey-management': runPasskeyManagementChecks,
  'intake-db': runIntakeDatabaseChecks,
};

const section = process.env.JAMBO_TEST_SECTION ?? 'page';
const [option, mode, ...args] = process.argv.slice(2);

if (option === '--browser') {
  const browserModes = {
    'account': runAccountBrowser,
    'identity': runIdentityBrowser,
    'passkey-manager': runPasskeyManagerBrowser,
  };
  assert.ok(Object.hasOwn(browserModes, mode), 'Select an account browser mode (account, identity, passkey-manager).');
  const { startWorkspaceHost } = await import('./workspace-host.mjs');
  await browserModes[mode](args, startWorkspaceHost);
} else {
  assert.ok(Object.hasOwn(sections, section), `Unknown account test section: ${section}`);
  await sections[section]();
}

async function runAccountPageChecks() {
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
      'passkey-enrollment-contract', 'authentication-client', 'contracts'];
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
    for (const name of ['passkey-enrollment-state', 'authentication-client', 'passkey-enrollment-contract', 'contracts']) {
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
      const names = ['./authentication-client', './passkey-enrollment-contract', './contracts'];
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
        '@/components/controls/button': { Button: ({ children }) => children },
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
        const link = ClientConversationLink({ taxFilingCaseId: caseId, locale: 'en', onBeforeNavigate() { attempts++; return false; } }).props.children;
        const event = overrides => ({ defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
          preventDefault() { this.defaultPrevented = true; }, ...overrides });
        const ordinary = event(); link.props.onClick(ordinary); assert.equal(ordinary.defaultPrevented, true); assert.equal(attempts, 1);
        for (const modifiers of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
          const modified = event(modifiers); link.props.onClick(modified); assert.equal(modified.defaultPrevented, false);
        }
        assert.equal(attempts, 1);
        const allowed = ClientConversationLink({ taxFilingCaseId: caseId, locale: 'sw', onBeforeNavigate: () => true }).props.children;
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
      const messageSequence = await import(new URL('../../src/lib/message-sequence.ts', import.meta.url));
      async function load(file) {
        const loaded = { exports: {} };
        new Function('require', 'module', 'exports', await compileSource(file))(name => {
          assert.equal(name, '../../lib/message-sequence'); return messageSequence;
        }, loaded, loaded.exports);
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
        Button: ({ asChild, children, type, disabled, onClick, ref }) => asChild ? children
          : React.createElement('button', { type, disabled, onClick, ref }, children),
      };
      const { Dialog } = require('radix-ui');
      const timestamps = require('../../src/components/formatting/format-timestamp.ts');
      const mapped = {
        react: React, 'react/jsx-runtime': require('react/jsx-runtime'), '@/components/controls/button': controls,
        '@/components/formatting/format-timestamp': timestamps,
        'lucide-react': require('lucide-react'),
        '@/components/controls/dialog': { Dialog: Dialog.Root, DialogTrigger: Dialog.Trigger, DialogClose: Dialog.Close,
          DialogContent: Dialog.Content, DialogTitle: Dialog.Title },
        '@/localization/navigation': { Link: ({ children, ...props }) => {
          delete props.prefetch;
          return React.createElement('a', props, children);
        } },
        '../client-account/context': { useClientAccount() { throw new Error('This check renders the real pure view, not a mock authenticated parent.'); } },
        '../staff-session/session-panel': { ClientSessionLockButton() { throw new Error('The pure view receives its lock control.'); } },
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
          assert.equal((html.match(/<h1\b/g) ?? []).length, 1);
          assert.ok(html.includes(catalogs[locale].title)); assert.match(html, /Synthetic Support Full Name/);
          assert.match(html, /<label for="[^"]+">/); assert.match(html, /<textarea[^>]+aria-describedby=/);
          const createdAt = state().workspace.messages[0].createdAt;
          const time = new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
            dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC',
          }).format(new Date(createdAt));
          const renderedTime = html.match(/<time datetime="([^"]+)">([^<]*)<\/time>/i);
          assert.deepEqual(renderedTime?.slice(1), [createdAt, `${time} UTC`]);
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
          assert.match(html, /class="client-conversation-thread support-glass support-glass-reading"/);
          assert.doesNotMatch(html, /aria-haspopup="dialog"/);
          assert.match(html, /hidden=""/);
        }
      });

      test('an admitted client can open localized Case details from the glass thread heading', () => {
        for (const locale of ['en', 'sw']) {
          const html = render(locale);
          assert.match(html, /<h1><button[^>]+aria-haspopup="dialog"/);
          assert.ok(html.includes(catalogs[locale].details));
          assert.ok(html.includes(caseId));
          assert.match(html, /class="client-conversation-status"/);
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
}

async function runAccountPolicyChecks() {
  const require = createRequire(import.meta.url), ts = require('typescript');
  const compile = async name => ts.transpileModule(await readFile(new URL(`../../src/server/${name}.ts`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const [accountSource, applicationSource] = await Promise.all([
    compile('authentication/account-session-policy'), compile('staff-session/policy-selection'),
  ]);
  const staffAccess = { userId: 'staff.user', status: 'staff.status', canHandleSupport: 'staff.handles', canManageSupport: 'staff.manages' };
  const workspaceMembership = { userId: 'member.user', role: 'member.role', state: 'member.state' };
  const user = { id: 'user.id' };
  const application = { exports: {} };
  new Function('require', 'module', 'exports', applicationSource)(name => {
    if (name === 'server-only') return {};
    if (name === 'drizzle-orm') return require(name);
    if (name === '../../database/authentication') return { user };
    if (name === '../../database/staff-access') return { staffAccess };
    if (name === '../../database/staff-workspace') return { workspaceMembership };
    if (name === './founder-evidence') return { hasRetainedFounderEvidence: transaction => transaction.founderEvidence() };
    assert.fail(`Unexpected application policy import ${name}`);
  }, application, application.exports);
  const account = { exports: {} };
  new Function('require', 'module', 'exports', accountSource)(name => {
    if (name === 'server-only') return {};
    if (name === '../staff-session/policy-selection') return application.exports;
    assert.fail(`Unexpected account policy import ${name}`);
  }, account, account.exports);

  async function select({ staff, membership, founder = false, failure } = {}) {
    const reads = [];
    const transaction = {
      async founderEvidence() { reads.push('evidence'); if (failure === 'evidence') throw new Error('missing SELECT permission'); return founder; },
      select() {
        const joined = [];
        const query = {
          from(table) { assert.equal(table, user); reads.push('authority'); return query; },
          leftJoin(table) { joined.push(table); return query; },
          async where() {
            assert.deepEqual(joined, [staffAccess, workspaceMembership]);
            if (failure === 'staff' || failure === 'workspace') throw new Error('missing table or SELECT permission');
            return [{ staff: staff ?? null, membership: membership ?? null }];
          },
        };
        return query;
      },
    };
    return { policy: await account.exports.selectAccountSessionPolicy(transaction, 'synthetic-user'), reads };
  }
  const founderStaff = { status: 'active', canHandleSupport: true, canManageSupport: true };
  const activeAdmin = { role: 'admin', state: 'active' };

  for (const scenario of [
    { name: 'a client without staff or membership', expected: 'client' },
    { name: 'retained provenance alone', founder: true, expected: 'client' },
    { name: 'ordinary active staff', staff: { status: 'active', canHandleSupport: true, canManageSupport: false }, expected: 'staff' },
    { name: 'suspended staff presence', staff: { status: 'suspended' }, expected: 'staff' },
    { name: 'ordinary active membership', membership: { role: 'staff', state: 'active' }, expected: 'staff' },
    { name: 'revoked Admin membership alone', membership: { role: 'admin', state: 'revoked' }, founder: true, expected: 'staff' },
    { name: 'management flags without controlled provenance', staff: founderStaff, expected: 'staff' },
    { name: 'Admin membership without controlled provenance', membership: activeAdmin, expected: 'staff' },
    { name: 'current founder with controlled provenance', staff: founderStaff, founder: true, expected: 'admin' },
    { name: 'current Workspace Admin with controlled provenance', membership: activeAdmin, founder: true, expected: 'admin' },
    { name: 'independent active Workspace Admin despite suspended case eligibility', staff: { status: 'suspended' }, membership: activeAdmin, founder: true, expected: 'admin' },
    { name: 'independent current founder despite revoked Workspace membership', staff: founderStaff, membership: { role: 'admin', state: 'revoked' }, founder: true, expected: 'admin' },
    { name: 'both current authorities lost', staff: { status: 'suspended' }, membership: { role: 'admin', state: 'revoked' }, founder: true, expected: 'staff' },
  ]) test(`${scenario.name} selects ${scenario.expected} timing without granting admission`, async () => {
    const result = await select(scenario);
    assert.equal(result.policy, scenario.expected);
    assert.equal(result.reads[0], 'authority');
    assert.equal(result.reads.filter(read => read === 'authority').length, 1);
  });

  test('missing current schema or provenance SELECT fails closed instead of choosing longer timing', async () => {
    for (const failure of ['staff', 'workspace', 'evidence']) {
      await assert.rejects(select({ staff: founderStaff, founder: true, failure }), /missing .*SELECT permission/);
    }
  });
}

async function runAccountProfileChecks() {
  const require = createRequire(import.meta.url);
  const ts = require('typescript');
  const { APIError, isAPIError } = require('better-auth/api');
  const { Headers } = globalThis;
  const compile = async name => ts.transpileModule(await readFile(new URL(`../../src/${name}.ts`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const [source, schemaSource, contractSource] = await Promise.all([
    compile('server/authentication/own-account'), compile('database/authentication'), compile('features/authentication/account-contract'),
  ]);
  function evaluate(source, dependencies) {
    const loaded = { exports: {} };
    new Function('require', 'module', 'exports', source)(name => {
      assert(Object.hasOwn(dependencies, name), `Unexpected account source dependency ${name}`);
      return dependencies[name];
    }, loaded, loaded.exports);
    return loaded.exports;
  }
  const schema = evaluate(schemaSource, { 'drizzle-orm': require('drizzle-orm'), 'drizzle-orm/pg-core': require('drizzle-orm/pg-core') });
  const binding = { userId: 'own-user', sessionId: 'own-session' };
  const policyStatus = { state: 'active', policy: 'client', reason: null,
    signInId: 'fd24c7c2-d362-44bf-b136-28fdddf2b315', revision: '2f4be74e-c172-45ae-bc5c-fbfa388d9f52',
    serverNow: '2026-11-09T12:00:00.000Z', warningAt: '2026-11-09T12:14:00.000Z',
    idleExpiresAt: '2026-11-09T12:15:00.000Z', absoluteExpiresAt: '2026-11-09T20:00:00.000Z' };

  // Run the saved own-account service, replacing only its DB/session/policy edges.
  // Real native credential/revocation and PostgreSQL races have separate fixtures.
  function fixture(options = {}) {
    const events = [], serviceCalls = [];
    let transactionOpen = false, checks = 0;
    const row = { id: binding.userId, name: 'Current Account Name', email: 'synthetic@example.invalid',
      emailVerified: true, hasPasskey: false, password: 'private-hash', role: 'admin',
      authenticatorVersion: 'private-generation', credentialID: 'private-credential', ...options.row };
    const transaction = {
      select(fields) {
        const accountRead = Object.hasOwn(fields, 'name');
        let locked = false;
        const query = {
          from() { return query; }, where() { return query; },
          async for(strength) {
            assert.equal(accountRead, false);
            assert.equal(strength, 'share');
            locked = true; events.push('user-lock');
            return options.missingUser ? [] : [{ id: binding.userId }];
          },
          then(resolve, reject) {
            assert(!locked && accountRead);
            events.push('account-read');
            return Promise.resolve().then(() => {
              if (options.readFailure) throw new Error('private database detail');
              return options.missingAccount ? [] : [row];
            }).then(resolve, reject);
          },
        };
        return query;
      },
    };
    const selectAccountSessionPolicy = async (current, userId) => {
      assert.equal(current, transaction); assert.equal(userId, binding.userId);
      assert(events.includes('user-lock')); events.push('select-policy');
      if (options.policyFailure) throw new Error('missing workspace table or permission');
      return options.policy ?? 'client';
    };
    const exports = evaluate(source, {
      'server-only': {}, 'better-auth/api': { APIError, isAPIError }, 'drizzle-orm': require('drizzle-orm'),
      '../../database/authentication': schema,
      '../database': { getDatabase() { return {
        async transaction(work, configuration) {
          assert.equal(configuration.isolationLevel, 'read committed');
          assert.equal(transactionOpen, false);
          transactionOpen = true; events.push('transaction');
          try { const result = await work(transaction); events.push('commit'); return result; }
          catch (error) { events.push('rollback'); throw error; }
          finally { transactionOpen = false; }
        },
      }; } },
      './current-session': {
        async resolveCurrentSession(headers) {
          assert(!transactionOpen, 'Native resolution must precede the caller transaction');
          assert.equal(headers.get('cookie'), 'synthetic-private-cookie');
          events.push('resolve');
          if (options.signedOut) throw new APIError('UNAUTHORIZED', { code: 'UNAUTHORIZED' });
          return binding;
        },
        async recheckCurrentSession(current, identity) {
          assert.equal(current, transaction); assert.equal(identity, binding);
          assert(transactionOpen); events.push('session-recheck');
        },
      },
      './account-session-policy': { selectAccountSessionPolicy },
      './session-access': {
        async recheckSessionAccess(current, identity, selected) {
          assert.equal(current, transaction); assert.equal(identity, binding);
          assert.equal(selected.policy, options.policy ?? 'client'); assert.equal(selected.action, 'resource');
          events.push('access-recheck'); checks++;
          if (options.restricted || (options.revokedAfterRead && checks === 2)) {
            throw new APIError(options.revokedAfterRead ? 'UNAUTHORIZED' : 'FORBIDDEN',
              { code: options.restricted ?? 'UNAUTHORIZED' });
          }
          return { ...policyStatus, policy: selected.policy, state: options.warning ? 'warning' : 'active' };
        },
        async readSessionPolicyStatus(...args) {
          serviceCalls.push(['status', ...args]);
          return options.statusUnavailable ? { ...policyStatus, state: 'unavailable', reason: 'SESSION_POLICY_UNAVAILABLE' } : policyStatus;
        },
        async recordAccountSessionActivity(...args) { serviceCalls.push(['activity', ...args]); return policyStatus; },
        async lockCurrentSignIn(...args) { serviceCalls.push(['lock', ...args]); return policyStatus; },
      },
    });
    return { ...exports, events, row, serviceCalls, selectAccountSessionPolicy };
  }
  const headers = () => new Headers({ cookie: 'synthetic-private-cookie' });

  for (const policy of ['client', 'staff']) for (const warning of [false, true]) {
    test(`${policy} ${warning ? 'warning' : 'active'} own profile returns a bounded read-only projection`, async () => {
      const f = fixture({ policy, warning, row: { hasPasskey: true } });
      const profile = await f.readOwnAccountProfile(headers());
      assert.deepEqual(profile, {
        viewer: binding,
        account: { id: binding.userId, name: f.row.name, email: f.row.email, emailVerified: true },
        security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: true },
        session: { ...policyStatus, policy, state: warning ? 'warning' : 'active' },
      });
      for (const secret of ['private-hash', 'private-generation', 'private-credential', 'synthetic-private-cookie']) {
        assert(!JSON.stringify(profile).includes(secret));
      }
      assert(!Object.hasOwn(profile, 'roles') && !Object.hasOwn(profile.security, 'canAddPasskey'));
      assert.deepEqual(f.events, ['resolve', 'transaction', 'user-lock', 'session-recheck', 'select-policy',
        'access-recheck', 'account-read', 'select-policy', 'access-recheck', 'commit']);
    });
  }

  for (const restricted of ['ACCOUNT_SETUP_REQUIRED', 'RECOVERY_SESSION_RESTRICTED', 'SESSION_FACTOR_REQUIRED',
    'SESSION_FACTOR_CHANGED', 'SESSION_LOCKED', 'SESSION_IDLE_EXPIRED', 'SESSION_ABSOLUTE_EXPIRED']) {
    test(`${restricted} prevents own-account fields from being read`, async () => {
      const f = fixture({ restricted });
      await assert.rejects(f.readOwnAccountProfile(headers()), error => isAPIError(error) && error.statusCode === 403);
      assert(!f.events.includes('account-read'));
      assert.equal(f.events.at(-1), 'rollback');
    });
  }

  test('revocation at the final check prevents a completed account DTO', async () => {
    const f = fixture({ revokedAfterRead: true });
    await assert.rejects(f.readOwnAccountProfile(headers()), error => isAPIError(error) && error.statusCode === 401);
    assert(f.events.includes('account-read'));
    assert.equal(f.events.at(-1), 'rollback');
  });

  test('signed-out and disappeared accounts cannot return a profile', async () => {
    for (const options of [{ signedOut: true }, { missingUser: true }]) {
      const f = fixture(options);
      await assert.rejects(f.readOwnAccountProfile(headers()), error => isAPIError(error) && error.statusCode === 401);
      assert(!f.events.includes('account-read'));
    }
  });

  for (const options of [{ policyFailure: true }, { readFailure: true }]) {
    test(`${options.policyFailure ? 'policy prerequisite' : 'database read'} failures are unavailable without falling back to client access`, async () => {
      const f = fixture(options);
      await assert.rejects(f.readOwnAccountProfile(headers()), error => isAPIError(error)
        && error.statusCode === 503 && error.body.code === 'ACCOUNT_UNAVAILABLE');
      assert.equal(f.events.at(-1), 'rollback');
    });
  }

  test('neutral session wrappers always request application policy on the server', async () => {
    const f = fixture(), input = { signInId: policyStatus.signInId, revision: policyStatus.revision };
    const suppliedHeaders = headers();
    await f.readAccountSessionStatus(suppliedHeaders);
    await f.recordAccountSessionActivity(suppliedHeaders, input);
    await f.lockAccountSession(suppliedHeaders, { signInId: input.signInId });
    assert.deepEqual(f.serviceCalls, [['status', suppliedHeaders, f.selectAccountSessionPolicy],
      ['activity', suppliedHeaders, input],
      ['lock', suppliedHeaders, { signInId: input.signInId }, f.selectAccountSessionPolicy]]);
  });

  test('an unavailable dynamic account policy becomes503 without exposing fallback client deadlines', async () => {
    const f = fixture({ statusUnavailable: true });
    await assert.rejects(f.readAccountSessionStatus(headers()), error => isAPIError(error)
      && error.statusCode === 503 && error.body.code === 'SESSION_POLICY_UNAVAILABLE');
  });

  test('the shared account contract has no runtime, server or package dependency', () => {
    const exports = evaluate(contractSource, {});
    assert.deepEqual(exports, {});
  });
}

async function runAccountRouteChecks() {
  const require = createRequire(import.meta.url), ts = require('typescript');
  const { APIError, isAPIError } = require('better-auth/api');
  const { AbortController, Headers, Request } = globalThis;
  const methods = ['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'];
  const operations = { profile: 'GET', 'session/status': 'GET', 'session/activity': 'POST', 'session/lock': 'POST' };
  const intent = { signInId: 'a17de81b-2162-4123-aa62-a6f1d36831b3', revision: '496833db-64c4-4e41-9308-73db35153d06' };
  const localOrigin = 'http://localhost:3000', tunnelOrigin = 'https://nondistortive-aleah-unsafely.ngrok-free.dev';
  const profiles = {
    local: { origin: localOrigin, transport: localOrigin, settings: {
      NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: localOrigin,
    }, forwarding: {} },
    ngrok: { origin: tunnelOrigin, transport: 'https://localhost:3000', settings: {
      NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: tunnelOrigin,
      JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: localOrigin,
    }, forwarding: { 'x-forwarded-host': new URL(tunnelOrigin).host, 'x-forwarded-proto': 'https',
      'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::8' } },
    deployed: { origin: 'https://jambofinance.com', transport: 'http://0.0.0.0:3000', settings: {
      NODE_ENV: 'production', BETTER_AUTH_URL: 'https://jambofinance.com', HOSTNAME: '0.0.0.0', PORT: '3000',
    }, forwarding: { 'x-forwarded-host': 'jambofinance.com', 'x-forwarded-proto': 'https',
      'x-forwarded-port': '443', 'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8' } },
  };
  const names = ['configuration/authentication-access', 'server/authentication/account-handler',
    'server/authentication/session-policy-handler', ...Object.keys(operations).map(path => `app/api/account/${path}/route`)];
  const sources = Object.fromEntries(await Promise.all(names.map(async name => [name,
    ts.transpileModule(await readFile(new URL(`../../src/${name}.ts`, import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
  ])));
  function evaluate(name, settings, load) {
    const loaded = { exports: {} };
    new Function('require', 'module', 'exports', 'process', sources[name])(load, loaded, loaded.exports, { env: settings });
    return loaded.exports;
  }
  const status = { state: 'active', policy: 'client', reason: null, ...intent,
    serverNow: '2026-11-09T12:00:00.000Z', warningAt: '2026-11-09T12:14:00.000Z',
    idleExpiresAt: '2026-11-09T12:15:00.000Z', absoluteExpiresAt: '2026-11-09T20:00:00.000Z' };
  const profileDTO = { viewer: { userId: 'own-user', sessionId: 'own-session' },
    account: { id: 'own-user', name: 'Synthetic Account', email: 'synthetic@example.invalid', emailVerified: true },
    security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: false }, session: status };

  // Saved route/configuration/facade/shared-parser code runs. Only account and
  // session services are substituted; no native runtime, DB or network opens.
  function fixture(profile = 'local', options = {}) {
    const settings = { ...profiles[profile].settings, ...options.settings };
    for (const name of ['DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE', 'AWS_REGION']) {
      Object.defineProperty(settings, name, { get() { return assert.fail(`${name} is not an admission input`); } });
    }
    const state = { imports: [], calls: [], delivered: [] };
    const boundary = evaluate('configuration/authentication-access', settings, name => {
      assert.equal(name, 'node:net'); return { isIP };
    });
    const transport = evaluate('server/authentication/session-policy-handler', settings, name => {
      if (name === 'server-only') return {};
      if (name === 'better-auth/api') return { isAPIError };
      assert.fail(`Unexpected shared transport dependency ${name}`);
    });
    const services = Object.fromEntries(['readOwnAccountProfile', 'readAccountSessionStatus', 'recordAccountSessionActivity', 'lockAccountSession']
      .map(name => [name, async (headers, input) => {
        state.calls.push({ name, cookie: headers.get('cookie'), input });
        if (options.serviceError) throw options.serviceError;
        return name === 'readOwnAccountProfile' ? profileDTO : options.status ?? status;
      }]));
    const facade = evaluate('server/authentication/account-handler', settings, name => {
      if (name === 'server-only') return {};
      if (name === 'better-auth/api') return { isAPIError };
      if (name === './own-account') return services;
      if (name === './session-policy-handler') return transport;
      assert.fail(`Unexpected account facade dependency ${name}`);
    });
    const routes = Object.fromEntries(Object.keys(operations).map(path => [path,
      evaluate(`app/api/account/${path}/route`, settings, name => {
        if (name === '@/configuration/authentication-access') return boundary;
        if (name === '@/server/authentication/account-handler') {
          state.imports.push(name);
          if (options.importError) throw options.importError;
          return { async handleAccountRequest(request, configuration) {
            state.delivered.push({ request, configuration });
            return facade.handleAccountRequest(request, configuration);
          } };
        }
        assert.fail(`Unexpected account route dependency ${name}`);
      }),
    ]));
    return { routes, state, facade };
  }
  function request(profile = 'local', path = 'profile', options = {}) {
    const selected = profiles[profile], method = options.method ?? operations[path];
    const headers = new Headers({ host: new URL(selected.origin).host, 'sec-fetch-site': 'same-origin',
      cookie: 'synthetic-private-cookie', ...selected.forwarding,
      ...(['GET', 'HEAD'].includes(method) ? {} : { origin: selected.origin, 'content-type': 'application/json' }),
      ...options.headers,
    });
    for (const name of options.omit ?? []) headers.delete(name);
    const body = Object.hasOwn(options, 'body') ? options.body : path === 'session/lock' ? { signInId: intent.signInId } : intent;
    return new Request(selected.transport + (options.pathname ?? `/api/account/${path}`), { method, headers, signal: options.signal,
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
  }
  function privateResponse(response) {
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }

  for (const profile of Object.keys(profiles)) {
    test(`${profile}: standard account route entries dispatch through configured-origin admission and the bounded facade`, async () => {
      for (const [path, method] of Object.entries(operations)) {
        const f = fixture(profile), input = request(profile, path);
        const result = await f.routes[path][method](input);
        assert.equal(result.status, 200);
        assert.deepEqual(await result.json(), path === 'profile' ? profileDTO : status);
        privateResponse(result);
        assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(result.headers.get('vary'), 'Cookie, Origin, Sec-Fetch-Site');
        assert.deepEqual(f.state.imports, ['@/server/authentication/account-handler']);
        assert.equal(f.state.delivered[0].request.url, `${profiles[profile].origin}/api/account/${path}`);
        assert.deepEqual(f.state.delivered[0].configuration, { origin: profiles[profile].origin });
        const expected = path === 'profile' ? 'readOwnAccountProfile' : path === 'session/status' ? 'readAccountSessionStatus'
          : path === 'session/activity' ? 'recordAccountSessionActivity' : 'lockAccountSession';
        assert.deepEqual(f.state.calls, [{ name: expected, cookie: 'synthetic-private-cookie',
          input: method === 'GET' ? undefined : path === 'session/activity' ? intent : { signInId: intent.signInId } }]);
        assert.equal(f.routes[path].runtime, 'nodejs');
        assert.equal(f.routes[path].dynamic, 'force-dynamic');
      }
    });

    test(`${profile}: wrong methods, paths and query/fragment substitutions reject before private imports`, async () => {
      for (const [path, method] of Object.entries(operations)) {
        const f = fixture(profile);
        for (const unsupported of methods.filter(value => value !== method)) {
          const input = request(profile, path, { method: unsupported });
          const result = await f.routes[path][unsupported](input);
          assert.equal(result.status, 404); privateResponse(result); assert.equal(input.bodyUsed, false);
        }
        for (const pathname of ['/api/account/unknown', `/api/account/${path}?policy=client`, `/api/account/${path}#private`]) {
          const input = request(profile, path, { pathname });
          assert.equal((await f.routes[path][method](input)).status, 404);
          assert.equal(input.bodyUsed, false);
        }
        assert.deepEqual(f.state.imports, []); assert.deepEqual(f.state.calls, []);
      }
    });

    test(`${profile}: foreign or ambiguous request metadata never loads private account services`, async () => {
      for (const path of Object.keys(operations)) for (const headers of [{ host: 'foreign.invalid' }, { origin: 'https://foreign.invalid' },
        { origin: 'null' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'none' }]) {
        const f = fixture(profile), input = request(profile, path, { headers });
        assert.equal((await f.routes[path][operations[path]](input)).status, 404);
        assert.equal(input.bodyUsed, false); assert.deepEqual(f.state.imports, []); assert.deepEqual(f.state.calls, []);
      }
    });
  }

  test('missing instance configuration never reads private settings or loads account services', async () => {
    for (const [profile, settings] of [['local', { BETTER_AUTH_URL: undefined }], ['local', { JAMBO_LOCAL_AUTH_ENABLED: 'false' }],
      ['local', { NODE_ENV: 'production' }], ['ngrok', { JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: undefined }],
      ['deployed', { PORT: 'not-a-port' }]]) {
      const f = fixture(profile, { settings });
      for (const [path, method] of Object.entries(operations)) assert.equal((await f.routes[path][method](request(profile, path))).status, 404);
      assert.deepEqual(f.state.imports, []);
    }
  });

  test('activity and lock bodies reject policy, role, timestamp and assurance substitutions', async () => {
    for (const [path, body, headers, expected] of [
      ['session/activity', { ...intent, policy: 'client' }, {}, 400],
      ['session/activity', { ...intent, role: 'admin' }, {}, 400],
      ['session/activity', { ...intent, now: Date.now() }, {}, 400],
      ['session/activity', { ...intent, factorMethod: 'passkey' }, {}, 400],
      ['session/activity', { ...intent, revision: 'stale' }, {}, 400],
      ['session/lock', intent, {}, 400], ['session/activity', 'invalid-json', {}, 400],
      ['session/activity', { padding: 'x'.repeat(2048) }, {}, 400],
      ['session/activity', intent, { 'content-length': '1025' }, 413],
      ['session/activity', intent, { 'content-encoding': 'gzip' }, 415],
    ]) {
      const f = fixture(), result = await f.routes[path].POST(request('local', path, { body, headers }));
      assert.equal(result.status, expected); assert.deepEqual(await result.json(), { code: 'INVALID_REQUEST' });
      assert.deepEqual(f.state.calls, []); privateResponse(result);
    }
  });

  test('profile denials and failures reveal only fixed account error codes', async () => {
    for (const [error, expected, code] of [[new APIError('UNAUTHORIZED', { message: 'private native detail' }), 401, 'SESSION_REQUIRED'],
      [new APIError('FORBIDDEN', { code: 'private factor detail' }), 403, 'FORBIDDEN'],
      [new Error('private SQL and credentials'), 503, 'ACCOUNT_UNAVAILABLE']]) {
      const f = fixture('deployed', { serviceError: error });
      const result = await f.routes.profile.GET(request('deployed'));
      assert.equal(result.status, expected); assert.deepEqual(await result.json(), { code }); privateResponse(result);
    }
  });

  test('neutral session facade returns locked/setup/recovery status without substituting staff admission', async () => {
    for (const [state, reason] of [['locked', 'SESSION_LOCKED'], ['setup-required', 'ACCOUNT_SETUP_REQUIRED'],
      ['recovery-restricted', 'RECOVERY_SESSION_RESTRICTED']]) {
      const dto = { ...status, policy: 'staff', state, reason };
      const f = fixture('local', { status: dto });
      const result = await f.routes['session/status'].GET(request('local', 'session/status'));
      assert.equal(result.status, 200); assert.deepEqual(await result.json(), dto);
      assert.deepEqual(f.state.calls.map(call => call.name), ['readAccountSessionStatus']);
    }
  });

  test('session stale-revision and unavailable responses remain fixed and credential-free', async () => {
    for (const [error, expected, code] of [[new APIError('CONFLICT', { message: 'private revision' }), 409, 'SESSION_POLICY_CHANGED'],
      [new APIError('FORBIDDEN', { message: 'private lock' }), 403, 'FORBIDDEN'],
      [new Error('private SQL'), 503, 'SESSION_POLICY_UNAVAILABLE']]) {
      const f = fixture('ngrok', { serviceError: error });
      const result = await f.routes['session/activity'].POST(request('ngrok', 'session/activity'));
      assert.equal(result.status, expected); assert.deepEqual(await result.json(), { code }); privateResponse(result);
    }
  });

  test('lazy import errors fail closed with the correct account/session classification', async () => {
    for (const [path, method] of Object.entries(operations)) {
      const f = fixture('deployed', { importError: new Error('private initialization failure') });
      const result = await f.routes[path][method](request('deployed', path));
      assert.equal(result.status, 503);
      assert.deepEqual(await result.json(), { code: path === 'profile' ? 'ACCOUNT_UNAVAILABLE' : 'SESSION_POLICY_UNAVAILABLE' });
      assert.deepEqual(f.state.calls, []); privateResponse(result);
    }
  });

  test('an aborted admitted request calls no private service and canonicalization retains its signal', async () => {
    const controller = new AbortController(); controller.abort();
    const f = fixture('ngrok'), result = await f.routes.profile.GET(request('ngrok', 'profile', { signal: controller.signal }));
    assert.equal(result.status, 503); assert.deepEqual(await result.json(), { code: 'ACCOUNT_UNAVAILABLE' });
    assert.equal(f.state.delivered[0].request.signal.aborted, true); assert.deepEqual(f.state.calls, []);
  });
}

async function runPasskeyManagementChecks() {
  const app = fileURLToPath(new URL('../../', import.meta.url));
  const requireApp = createRequire(path.join(app, 'package.json'));
  const ts = requireApp('typescript');
  const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 };

  describe('Handler', async () => {
    const { AbortController, Headers, Request, ReadableStream, TextEncoder, queueMicrotask, setTimeout, clearTimeout } = globalThis;
    const { isAPIError } = requireApp('better-auth/api');
    const names = ['server/authentication/passkey-management-handler', 'server/authentication/session-policy-handler',
      'features/authentication/passkey-management-contract'];
    const compiled = new Map(await Promise.all(names.map(async name => {
      const filename = path.join(app, 'src', `${name}.ts`);
      return [filename, ts.transpileModule(await readFile(filename, 'utf8'), {
        compilerOptions,
      }).outputText];
    })));
    const origin = 'https://account.example.invalid';
    const viewer = { userId: 'account-a', sessionId: 'session-a' };
    const keyId = 'passkey-a';
    const page = { viewer, passkeys: [{ id: keyId, name: 'Tablet', createdAt: '2026-11-09T12:00:00.000Z' }], nextCursor: null };
    const receipt = operation => ({ viewer, passkeyId: keyId, operation, confirmed: true });
    class ServiceError extends Error {
      constructor(code, statusCode, retryAfterSeconds) { super('Bounded passkey operation failed.'); Object.assign(this, { code, statusCode, retryAfterSeconds }); }
    }
    function fixture(options = {}) {
      const calls = [];
      const cache = new Map();
      const services = Object.fromEntries(['list', 'rename', 'remove'].map(operation => [operation, async (...args) => {
        calls.push({ operation, args });
        if (options.error) throw options.error;
        return operation === 'list' ? page : receipt(operation);
      }]));
      function load(filename) {
        if (cache.has(filename)) return cache.get(filename).exports;
        assert.ok(compiled.has(filename), `Unexpected passkey handler fixture import: ${filename}`);
        const entry = { exports: {} }; cache.set(filename, entry);
        function require(name) {
          if (name === 'server-only') return {};
          if (name === 'better-auth/api') return { isAPIError };
          if (name === './passkey-management') return { PasskeyManagementError: ServiceError,
            readSavedPasskeys: services.list, renameSavedPasskey: services.rename, removeSavedPasskey: services.remove };
          return load(path.resolve(path.dirname(filename), `${name}.ts`));
        }
        const timeout = options.immediateTimeout ? callback => { const timer = { active: true }; queueMicrotask(() => { if (timer.active) callback(); }); return timer; } : setTimeout;
        const cancel = options.immediateTimeout ? timer => { if (timer) timer.active = false; } : clearTimeout;
        new Function('require', 'module', 'exports', 'setTimeout', 'clearTimeout', compiled.get(filename))(require, entry, entry.exports, timeout, cancel);
        return entry.exports;
      }
      const exports = load(path.join(app, 'src/server/authentication/passkey-management-handler.ts'));
      return { calls, ...exports, handle: exports.createPasskeyManagementRequestHandler({ origin, services }) };
    }
    function request({ method = 'GET', pathname = '/api/account/passkeys', headers: extra = {}, omit = [], body, signal } = {}) {
      const headers = new Headers({ host: new URL(origin).host, 'sec-fetch-site': 'same-origin',
        cookie: 'synthetic-private-cookie', 'x-jambo-finance-enrollment-user': viewer.userId,
        'x-jambo-finance-enrollment-session': viewer.sessionId,
        ...(method === 'GET' ? {} : { origin }), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...extra });
      for (const name of omit) headers.delete(name);
      return new Request(origin + pathname, { method, headers, signal,
        ...(body === undefined ? {} : { body: typeof body === 'string' || body instanceof ReadableStream ? body : JSON.stringify(body),
          ...(body instanceof ReadableStream ? { duplex: 'half' } : {}) }) });
    }
    async function denied(f, input, status, code = 'INVALID_REQUEST') {
      const result = await f.handle(input);
      assert.equal(result.status, status);
      assert.deepEqual(await result.json(), { code });
      assert.deepEqual(f.calls, []);
      assert.equal(result.headers.get('cache-control'), 'private, no-store');
      assert.equal(result.headers.get('set-cookie'), null);
      return result;
    }

    test('GET, rename and remove dispatch exactly parsed fields with the original native request', async () => {
      for (const [method, pathname, body, operation, extra] of [
        ['GET', '/api/account/passkeys', undefined, 'list', [null]],
        ['GET', '/api/account/passkeys?after=passkey-previous', undefined, 'list', ['passkey-previous']],
        ['PATCH', `/api/account/passkeys/${keyId}`, { name: '  Work tablet  ' }, 'rename', [keyId, 'Work tablet']],
        ['DELETE', `/api/account/passkeys/${keyId}`, undefined, 'remove', [keyId]],
      ]) {
        const f = fixture(), input = request({ method, pathname, body });
        const result = await f.handle(input);
        assert.equal(result.status, 200);
        assert.deepEqual(await result.json(), operation === 'list' ? page : receipt(operation));
        assert.equal(f.calls.length, 1); assert.equal(f.calls[0].operation, operation);
        assert.equal(f.calls[0].args[0], input);
        assert.deepEqual(f.calls[0].args.slice(1), extra);
        assert.equal(input.headers.get('cookie'), 'synthetic-private-cookie');
        assert.equal(result.headers.get('cache-control'), 'private, no-store');
        assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(result.headers.get('vary'), 'Cookie, Origin, Sec-Fetch-Site');
        assert.equal(result.headers.get('set-cookie'), null);
      }
    });

    test('foreign/missing write origins, host changes and cross-site metadata dispatch no service', async () => {
      for (const [method, pathname, body] of [['GET', '/api/account/passkeys'], ['PATCH', `/api/account/passkeys/${keyId}`, { name: 'Label' }],
        ['DELETE', `/api/account/passkeys/${keyId}`]]) {
        for (const headers of [{ host: 'foreign.invalid' }, { origin: 'https://foreign.invalid' }, { origin: 'null' },
          { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'none' }]) {
          await denied(fixture(), request({ method, pathname, body, headers }), 403, 'FORBIDDEN');
        }
        if (method !== 'GET') await denied(fixture(), request({ method, pathname, body, omit: ['origin'] }), 403, 'FORBIDDEN');
      }
    });

    test('method/path/cursor substitutions and fragmented URLs cannot select an operation', async () => {
      for (const [method, pathname, status] of [
        ['POST', '/api/account/passkeys', 405], ['PATCH', '/api/account/passkeys', 405],
        ['GET', `/api/account/passkeys/${keyId}`, 405], ['POST', `/api/account/passkeys/${keyId}`, 405],
        ['GET', '/api/account/other', 404], ['GET', '/api/account/passkeys/', 404],
        ['GET', '/api/account/passkeys?after=', 400], ['GET', '/api/account/passkeys?after=a&after=b', 400],
        ['GET', '/api/account/passkeys?role=admin', 400], ['GET', '/api/account/passkeys?after=a&role=admin', 400],
        ['GET', '/api/account/passkeys?after=%2Fother', 400], ['GET', '/api/account/passkeys#PRIVATE', 400],
        ['DELETE', `/api/account/passkeys/${keyId}?role=admin`, 400], ['DELETE', `/api/account/passkeys/${keyId}#PRIVATE`, 400],
      ]) await denied(fixture(), request({ method, pathname }), status);
    });

    test('rename bodies cannot substitute identity, assurance, ownership or unchecked native options', async () => {
      for (const body of [null, [], {}, { name: '' }, { name: '   ' }, { name: 'x'.repeat(81) }, { name: 1 },
        { name: 'Label', userId: 'account-b' }, { name: 'Label', sessionId: 'session-b' },
        { name: 'Label', role: 'founder' }, { name: 'Label', factorMethod: 'passkey' },
        { name: 'Label', skipVerification: true }, { name: 'Label', id: 'another-key' }, 'not-json']) {
        await denied(fixture(), request({ method: 'PATCH', pathname: `/api/account/passkeys/${keyId}`, body }), 400);
      }
      for (const headers of [{ 'content-type': 'text/plain' }, { 'content-encoding': 'gzip' }]) {
        await denied(fixture(), request({ method: 'PATCH', pathname: `/api/account/passkeys/${keyId}`, body: { name: 'Label' }, headers }), 415);
      }
      for (const length of ['2049', 'PRIVATE', '-1']) {
        await denied(fixture(), request({ method: 'PATCH', pathname: `/api/account/passkeys/${keyId}`, body: { name: 'Label' },
          headers: { 'content-length': length } }), 413);
      }
      await denied(fixture(), request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`, body: { name: 'Label' } }), 400);
    });

    test('oversized streamed data, invalid UTF-8 and stalled bodies are bounded before service execution', async () => {
      for (const bytes of [new TextEncoder().encode('x'.repeat(2049)), new Uint8Array([0xff, 0xfe])]) {
        const body = new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
        await denied(fixture(), request({ method: 'PATCH', pathname: `/api/account/passkeys/${keyId}`, body }), 400);
      }
      let cancelled = false;
      const body = new ReadableStream({ cancel() { cancelled = true; } });
      await denied(fixture({ immediateTimeout: true }), request({ method: 'PATCH', pathname: `/api/account/passkeys/${keyId}`, body }), 400);
      assert.equal(cancelled, true);
    });

    test('bodyless browser DELETE streams accept actual EOF with absent or zero content length', async () => {
      for (const length of [undefined, '0']) for (const zeroChunk of [false, true]) {
        const body = new ReadableStream({ start(controller) {
          if (zeroChunk) controller.enqueue(new Uint8Array(0));
          controller.close();
        } });
        const f = fixture(), input = request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`, body,
          headers: { ...(length === undefined ? {} : { 'content-length': length }), 'content-type': 'application/json' } });
        assert.notEqual(input.body, null, 'The regression requires a real stream object, not null.');
        const result = await f.handle(input);
        assert.equal(result.status, 200);
        assert.deepEqual(await result.json(), receipt('remove'));
        assert.equal(input.bodyUsed, true);
        assert.equal(f.calls.length, 1); assert.equal(f.calls[0].operation, 'remove');
        assert.equal(f.calls[0].args[0], input); assert.equal(f.calls[0].args[1], keyId);
        assert.equal(result.headers.get('set-cookie'), null);
      }
    });

    test('DELETE rejects every payload byte and misleading nonzero or invalid declared lengths', async () => {
      for (const bytes of [new Uint8Array([0]), new Uint8Array([32]), new TextEncoder().encode('{}')]) {
        let cancelled = false;
        const body = new ReadableStream({ start(controller) { controller.enqueue(bytes); }, cancel() { cancelled = true; } });
        await denied(fixture(), request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`, body,
          headers: { 'content-length': '0' } }), 400);
        assert.equal(cancelled, true, 'The reader must cancel remaining input immediately after the first forbidden byte.');
      }
      for (const length of ['1', '-1', 'PRIVATE', '00']) {
        const body = new ReadableStream({ start(controller) { controller.close(); } });
        await denied(fixture(), request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`, body,
          headers: { 'content-length': length } }), 400);
      }
    });

    test('aborted, failed and stalled DELETE streams cannot dispatch removal', async () => {
      const aborted = new AbortController(); aborted.abort();
      let abortedCancelled = false;
      const abortedBody = new ReadableStream({ cancel() { abortedCancelled = true; } });
      await denied(fixture(), request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`,
        body: abortedBody, signal: aborted.signal }), 400);
      assert.equal(abortedCancelled, true);

      const broken = new ReadableStream({ start(controller) { controller.error(new Error('PRIVATE stream failure')); } });
      await denied(fixture(), request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`, body: broken }), 400);
      let stalledCancelled = false;
      const stalled = new ReadableStream({ cancel() { stalledCancelled = true; } });
      await denied(fixture({ immediateTimeout: true }), request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`, body: stalled }), 400);
      assert.equal(stalledCancelled, true, 'The same five-second deadline must bound a stream that never reaches EOF.');
    });

    test('DELETE aborted while waiting for EOF cancels its reader before any service call', { timeout: 1_000 }, async () => {
      const abort = new AbortController(), entered = Promise.withResolvers();
      let pulls = 0, cancelled = false;
      const body = new ReadableStream({
        pull(controller) {
          if (pulls++ === 0) controller.enqueue(new Uint8Array(0));
          else entered.resolve();
        },
        cancel() { cancelled = true; },
      });
      const f = fixture(), pending = f.handle(request({ method: 'DELETE', pathname: `/api/account/passkeys/${keyId}`, body, signal: abort.signal }));
      try {
        await entered.promise;
        abort.abort();
        const result = await pending;
        assert.equal(result.status, 400); assert.deepEqual(await result.json(), { code: 'INVALID_REQUEST' });
        assert.deepEqual(f.calls, []); assert.equal(cancelled, true);
        assert.equal(result.headers.get('set-cookie'), null);
      } finally { abort.abort(); await pending.catch(() => {}); }
    });

    test('cancellation before dispatch runs no service and exposes no native detail', async () => {
      const abort = new AbortController(); abort.abort();
      const f = fixture(); const result = await f.handle(request({ signal: abort.signal }));
      assert.deepEqual(f.calls, []);
      assert.equal(result.status, 503);
      assert.deepEqual(await result.json(), { code: 'PASSKEY_MANAGEMENT_UNAVAILABLE' });
    });

    test('service errors preserve only selected codes, status and bounded rate-limit retry', async () => {
      for (const [error, status, code] of [
        [new ServiceError('SESSION_REQUIRED', 401), 401, 'SESSION_REQUIRED'],
        [new ServiceError('SESSION_CHANGED', 409), 409, 'SESSION_CHANGED'],
        [new ServiceError('FRESH_SIGN_IN_REQUIRED', 401), 401, 'FRESH_SIGN_IN_REQUIRED'],
        [new ServiceError('FORBIDDEN', 403), 403, 'FORBIDDEN'],
        [new ServiceError('PASSKEY_NOT_FOUND', 404), 404, 'PASSKEY_NOT_FOUND'],
        [new ServiceError('INVALID_REQUEST', 400), 400, 'INVALID_REQUEST'],
        [new Error('PRIVATE SQL and session-token'), 503, 'PASSKEY_MANAGEMENT_UNAVAILABLE'],
      ]) {
        const f = fixture({ error }), result = await f.handle(request());
        assert.equal(result.status, status); assert.deepEqual(await result.json(), { code });
        assert.equal(result.headers.get('set-cookie'), null);
      }
      for (const retry of [15, -1, 0, 3601, 'PRIVATE']) {
        const f = fixture({ error: new ServiceError('RATE_LIMITED', 429, retry) });
        const result = await f.handle(request());
        assert.equal(result.status, 429); assert.deepEqual(await result.json(), { code: 'RATE_LIMITED' });
        assert.equal(result.headers.get('retry-after'), retry === 15 ? '15' : null);
      }
    });
  });

  describe('Route entries', async () => {
    const { Headers, Request, Response } = globalThis;
    const paths = { collection: 'app/api/account/passkeys/route', item: 'app/api/account/passkeys/[passkeyId]/route' };
    const names = ['configuration/authentication-access', ...Object.values(paths)];
    const compiled = Object.fromEntries(await Promise.all(names.map(async name => [name,
      ts.transpileModule(await readFile(path.join(app, 'src', `${name}.ts`), 'utf8'), {
        compilerOptions,
      }).outputText,
    ])));
    const localOrigin = 'http://localhost:3000', tunnelOrigin = 'https://nondistortive-aleah-unsafely.ngrok-free.dev';
    const profiles = {
      local: { origin: localOrigin, transport: localOrigin, settings: {
        NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: localOrigin,
      }, forwarding: {} },
      ngrok: { origin: tunnelOrigin, transport: 'https://localhost:3000', settings: {
        NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: tunnelOrigin,
        JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: localOrigin,
      }, forwarding: { 'x-forwarded-host': new URL(tunnelOrigin).host, 'x-forwarded-proto': 'https',
        'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::8' } },
      deployed: { origin: 'https://jambofinance.com', transport: 'http://0.0.0.0:3000', settings: {
        NODE_ENV: 'production', BETTER_AUTH_URL: 'https://jambofinance.com', HOSTNAME: '0.0.0.0', PORT: '3000',
      }, forwarding: { 'x-forwarded-host': 'jambofinance.com', 'x-forwarded-proto': 'https',
        'x-forwarded-port': '443', 'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8' } },
    };
    function fixture(profile = 'local', options = {}) {
      const selected = profiles[profile], settings = { ...selected.settings, ...options.settings };
      for (const name of ['DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE', 'AWS_REGION']) {
        Object.defineProperty(settings, name, { get() { return assert.fail(`${name} must not be read by transport admission.`); } });
      }
      const imports = [], calls = [];
      function evaluate(name, require) {
        const entry = { exports: {} };
        new Function('require', 'module', 'exports', 'process', compiled[name])(require, entry, entry.exports, { env: settings });
        return entry.exports;
      }
      const configuration = evaluate('configuration/authentication-access', name => {
        assert.equal(name, 'node:net'); return { isIP };
      });
      const routes = Object.fromEntries(Object.entries(paths).map(([key, name]) => [key, evaluate(name, specifier => {
        if (specifier === '@/configuration/authentication-access') return configuration;
        if (specifier === '@/server/authentication/passkey-management-handler') {
          imports.push(specifier);
          if (options.importError) throw new Error('PRIVATE import failure');
          return { async handlePasskeyManagementRequest(request, configuration) {
            calls.push({ request, configuration }); return Response.json({ confirmed: 'synthetic-facade-dispatch' });
          } };
        }
        assert.fail(`Unexpected passkey route import: ${specifier}`);
      })]));
      return { imports, calls, routes };
    }
    function request(profile, surface, options = {}) {
      const selected = profiles[profile], method = options.method ?? (surface === 'collection' ? 'GET' : 'PATCH');
      const headers = new Headers({ host: new URL(selected.origin).host, 'sec-fetch-site': 'same-origin',
        cookie: 'synthetic-private-cookie', ...selected.forwarding,
        ...(['GET', 'HEAD'].includes(method) ? {} : { origin: selected.origin }),
        ...(method === 'PATCH' ? { 'content-type': 'application/json' } : {}), ...options.headers });
      for (const name of options.omit ?? []) headers.delete(name);
      return new Request(selected.transport + (options.pathname ?? `/api/account/passkeys${surface === 'item' ? '/passkey-a' : ''}`), {
        method, headers, ...(method === 'PATCH' ? { body: JSON.stringify({ name: 'Work tablet' }) } : {}),
      });
    }
    const allMethods = ['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'];

    for (const profile of Object.keys(profiles)) {
      test(`${profile}: standard collection and item routes restore configured origins before private dispatch`, async () => {
        for (const [surface, method] of [['collection', 'GET'], ['item', 'PATCH'], ['item', 'DELETE']]) {
          const f = fixture(profile), input = request(profile, surface, { method });
          const result = await f.routes[surface][method](input, { params: Promise.resolve({ passkeyId: 'passkey-a' }) });
          assert.equal(result.status, 200); assert.deepEqual(await result.json(), { confirmed: 'synthetic-facade-dispatch' });
          assert.deepEqual(f.imports, ['@/server/authentication/passkey-management-handler']);
          assert.equal(f.calls.length, 1);
          assert.equal(f.calls[0].request.url, `${profiles[profile].origin}/api/account/passkeys${surface === 'item' ? '/passkey-a' : ''}`);
          assert.deepEqual(f.calls[0].configuration, { origin: profiles[profile].origin });
          assert.equal(f.calls[0].request.headers.get('cookie'), 'synthetic-private-cookie');
          assert.equal(f.routes[surface].runtime, 'nodejs'); assert.equal(f.routes[surface].dynamic, 'force-dynamic');
        }
      });

      test(`${profile}: unsupported methods and foreign metadata never import credential services`, async () => {
        for (const surface of ['collection', 'item']) {
          const allowed = surface === 'collection' ? ['GET'] : ['PATCH', 'DELETE'];
          for (const method of allMethods.filter(value => !allowed.includes(value))) {
            const f = fixture(profile), input = request(profile, surface, { method });
            const result = await f.routes[surface][method](input);
            assert.equal(result.status, 404); assert.equal(input.bodyUsed, false);
            assert.deepEqual(f.imports, []); assert.deepEqual(f.calls, []);
            assert.equal(result.headers.get('cache-control'), 'private, no-store');
          }
          for (const headers of [{ host: 'foreign.invalid' }, { origin: 'https://foreign.invalid' }, { origin: 'null' },
            { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'none' }]) {
            const f = fixture(profile), method = allowed[0], input = request(profile, surface, { method, headers });
            assert.equal((await f.routes[surface][method](input)).status, 404);
            assert.equal(input.bodyUsed, false); assert.deepEqual(f.imports, []); assert.deepEqual(f.calls, []);
          }
        }
      });
    }

    test('path, encoded target, query and fragment substitutions close the wrong route before private imports', async () => {
      for (const [surface, method, pathnames] of [
        ['collection', 'GET', ['/api/account/passkeys/', '/api/account/other', '/api/account/passkeys#PRIVATE']],
        ['item', 'PATCH', ['/api/account/passkeys', '/api/account/passkeys/', '/api/account/passkeys/passkey-a/extra',
          '/api/account/passkeys/%70asskey-a', '/api/account/passkeys/passkey-a?role=admin', '/api/account/passkeys/passkey-a#PRIVATE']],
      ]) {
        for (const pathname of pathnames) {
          const f = fixture(), input = request('local', surface, { method, pathname });
          assert.equal((await f.routes[surface][method](input)).status, 404);
          assert.equal(input.bodyUsed, false); assert.deepEqual(f.imports, []); assert.deepEqual(f.calls, []);
        }
      }
    });

    test('disabled/missing deployment configuration is denied without credentials or private imports', async () => {
      for (const [profile, settings] of [['local', { BETTER_AUTH_URL: undefined }], ['local', { JAMBO_LOCAL_AUTH_ENABLED: 'false' }],
        ['local', { NODE_ENV: 'production' }], ['ngrok', { JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: undefined }], ['deployed', { PORT: 'invalid' }]]) {
        for (const surface of ['collection', 'item']) {
          const f = fixture(profile, { settings }), method = surface === 'collection' ? 'GET' : 'PATCH';
          assert.equal((await f.routes[surface][method](request(profile, surface))).status, 404);
          assert.deepEqual(f.imports, []); assert.deepEqual(f.calls, []);
        }
      }
    });

    test('private import failures return only a fixed no-store error without cookie/header leakage', async () => {
      for (const [surface, method] of [['collection', 'GET'], ['item', 'PATCH'], ['item', 'DELETE']]) {
        const f = fixture('local', { importError: true });
        const result = await f.routes[surface][method](request('local', surface, { method }));
        assert.equal(result.status, 503); assert.deepEqual(await result.json(), { code: 'PASSKEY_MANAGEMENT_UNAVAILABLE' });
        assert.equal(result.headers.get('cache-control'), 'private, no-store');
        assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(result.headers.get('set-cookie'), null); assert.equal(result.headers.get('access-control-allow-origin'), null);
      }
    });
  });
}

async function runIntakeDatabaseChecks() {
  const { buildNeonRuntimeGrantStatements } = await import('../../scripts/neon-runtime-profile.mjs');
  const { createIntakeFixture, createIntakeRuntime, readRegisteredIntakeMigration } = await import('../database/tax-filing-case-intake-fixture.mjs');

  const { AbortController, Headers, Request, TextEncoder, ReadableStream } = globalThis;
  const require = createRequire(new URL('../../package.json', import.meta.url));
  const { Pool } = require('pg');
  const { sql } = require('drizzle-orm');
  const role = 'fixture_client_intake_runtime';
  const emptyAnswers = Object.freeze({ filingStatus: null, residenceState: null, dependentCount: null });
  const answers = Object.freeze({ filingStatus: 'single', residenceState: 'CA', dependentCount: 0 });
  const checksSessionClock = query => /\bsession_clock\b/i.test(query?.sql ?? '');
  const checksDraftScope = query => /"tax_filing_case_client_access"/i.test(query?.sql ?? '');
  const checksCurrentDraft = query => checksSessionClock(query) && checksDraftScope(query);

  test('registered0010 preserves the reviewed draft and adds only two tables and the intake audit actions', async () => {
    const { statements } = await readRegisteredIntakeMigration();
    assert.equal(statements.filter(sql => /^CREATE TABLE/.test(sql)).length, 2);
    assert.equal(statements.filter(sql => /DROP CONSTRAINT/.test(sql)).length, 1);
    assert.ok(statements.filter(sql => /DROP CONSTRAINT|ADD CONSTRAINT "audit_action_ck"/.test(sql))
      .every(sql => /^ALTER TABLE "audit_event"/.test(sql)));
    assert.match(await readFile(new URL('../../drizzle.config.ts', import.meta.url), 'utf8'),
      /['"]\.\/src\/database\/tax-filing-case-intake\.ts['"]/);
  });

  test('C1 actual account intake route uses native sessions, restricted services and saved migration rehearsal', { timeout: 120000 }, async t => {
    const keys = ['NODE_ENV', 'BETTER_AUTH_URL', 'HOSTNAME', 'PORT'];
    const beforeEnvironment = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    const fixture = await createIntakeFixture();
    const owner = fixture.pool;
    let pool, runtime;
    t.after(async () => {
      runtime?.close();
      try { if (pool) await pool.end(); }
      finally {
        await fixture.close();
        await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
        t.diagnostic(`Confirmed PostgreSQL shutdown and removed owned fixture ${fixture.directory}`);
        assert.deepEqual(Object.fromEntries(keys.map(key => [key, process.env[key]])), beforeEnvironment);
      }
    });
    const version = (await owner.query('SHOW server_version')).rows[0].server_version;
    t.diagnostic(`Owned socket-only PostgreSQL ${version}; 11 registered migrations through0010; no app environment, retained DB, network or mail`);
    assert.match(version, /^18\./, 'Set TAX_FILING_CASE_SCHEMA_POSTGRES_BIN to actual PostgreSQL18 server tools; libpq/pg_config18 alone is not a server.');
    await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await owner.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    for (const statement of buildNeonRuntimeGrantStatements(role, { intake: true })) await owner.query(statement);
    pool = new Pool({ ...owner.options, user: role, max: 3, application_name: 'client_intake_route_fixture' });
    runtime = await createIntakeRuntime(pool, { fixtureOwnerPool: owner });
    const origin = runtime.caseRequestOrigin;

    // These owner-written synthetic facts exercise real resource policy. This is
    // not evidence of native authenticator enrollment, mail delivery or a ceremony.
    async function assurance(person) {
      const version = randomUUID(), recovery = randomUUID();
      await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,
      recovery_codes_version=$3,recovery_codes_acknowledged_version=$3 WHERE id=$1`, [person.userId, version, recovery]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'synthetic-unused-secret','synthetic-unused-encrypted-codes',true)`, [randomUUID(), person.userId]);
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$2,factor_recovery_codes_version=NULL,factor_passkey_id=NULL WHERE id=$1`, [person.sessionId, version]);
    }
    async function person({ assured = true, staff = false, founder = false, workspaceOnly = false } = {}) {
      const value = await runtime.seed();
      if (assured) await assurance(value);
      if (staff || founder) await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
      VALUES($1,'active',true,$2)`, [value.userId, founder]);
      if (founder) await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
      revision,staff_status,can_handle_support,can_manage_support)
      VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
      if (workspaceOnly) await owner.query("INSERT INTO staff_workspace_membership(user_id,state) VALUES($1,'revoked')", [value.userId]);
      return value;
    }
    const founder = await person({ founder: true });
    const worker = await person({ staff: true });

    function request(actor, operation, input, extras = {}) {
      const headers = new Headers(actor?.headers);
      for (const [key, value] of Object.entries({ host: new URL(origin).host, origin,
        'content-type': 'application/json', 'sec-fetch-site': 'same-origin',
        'x-forwarded-host': new URL(origin).host, 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
        'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8', ...extras.headers })) headers.set(key, value);
      return new Request(origin + (extras.pathname ?? '/api/account/intake'), {
        method: 'POST', headers, body: JSON.stringify({ operation, input }), signal: extras.signal,
      });
    }
    function privateResponse(response) {
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
    async function api(actor, operation, input, status = 200, code) {
      const sqlErrors = [];
      const observed = runtime.observe(() => runtime.intakeRoute.POST(request(actor, operation, input)), async (query, run) => {
        try { return await run(); } catch (error) {
          sqlErrors.push({ code: error.code ?? error.cause?.code, sql: query.sql }); throw error;
        }
      });
      const outcome = await observed.done;
      assert.equal(outcome.ok, true, outcome.error?.message);
      const response = outcome.value;
      assert.equal(response.status, status, JSON.stringify(sqlErrors));
      privateResponse(response);
      const envelope = await response.json();
      const result = status === 200 ? envelope.data : envelope;
      if (status === 200) assert.deepEqual(Object.keys(envelope), ['data']);
      if (code) assert.deepEqual(result, { code });
      if (status === 200 && operation !== 'admit') assert.equal(result.viewerUserId, actor.userId);
      if (status === 200 && operation === 'admit' && result.profile) {
        assert.equal(result.profile.viewer.userId, actor.userId);
        assert.deepEqual(result.profile.session, result.session);
      }
      for (const privateValue of [actor?.token, 'synthetic-unused-secret', 'synthetic-unused-encrypted-codes']) {
        if (privateValue) assert.ok(!JSON.stringify(result).includes(privateValue));
      }
      return result;
    }
    const create = (actor, requestId = randomUUID()) => api(actor, 'create-or-resume', { taxYear: 2026, requestId });
    const read = (actor, id) => api(actor, 'read', { taxFilingCaseId: id });
    const saveInput = (id, expectedRevision, value = answers, requestId = randomUUID()) => ({
      taxFilingCaseId: id, expectedRevision, requestId, answers: value,
    });
    async function legacyCase(actor, fields = {}) {
      const value = await runtime.createTaxFilingCase(actor.headers, { taxYear: 2026,
        serviceCode: 'individual_return', creationRequestId: randomUUID(), ...fields });
      return value.taxFilingCase.id;
    }
    async function state(id) {
      return (await owner.query(`SELECT
      (SELECT to_jsonb(i) FROM tax_filing_case_intake i WHERE tax_filing_case_id=$1) AS intake,
      (SELECT count(*)::int FROM tax_filing_case_intake_command WHERE tax_filing_case_id=$1) AS commands,
      (SELECT count(*)::int FROM audit_event WHERE tax_filing_case_id=$1) AS audits,
      (SELECT count(*)::int FROM tax_filing_case_message WHERE tax_filing_case_id=$1) AS messages`, [id])).rows[0];
    }
    async function actorCounts(actor) {
      return (await owner.query(`SELECT
      (SELECT count(*)::int FROM tax_filing_case WHERE created_by_user_id=$1) AS cases,
      (SELECT count(*)::int FROM tax_filing_case_client_access WHERE user_id=$1) AS memberships,
      (SELECT count(*)::int FROM tax_filing_case_intake i JOIN tax_filing_case c ON c.id=i.tax_filing_case_id WHERE c.created_by_user_id=$1) AS intakes,
      (SELECT count(*)::int FROM tax_filing_case_intake_command WHERE actor_user_id=$1) AS commands,
      (SELECT count(*)::int FROM audit_event WHERE actor_user_id=$1) AS audits`, [actor.userId])).rows[0];
    }
    async function revoke(actor, id) {
      const connection = await owner.connect();
      const work = (async () => {
        try {
          await connection.query('BEGIN');
          await connection.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [actor.userId]);
          await connection.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [id]);
          await connection.query(`UPDATE tax_filing_case_client_access SET revision=revision+1,
          revoked_at=clock_timestamp(),revoked_by_user_id=$3,revocation_reason='Synthetic intake membership revoke'
          WHERE tax_filing_case_id=$1 AND user_id=$2`, [id, actor.userId, founder.userId]);
          await connection.query('COMMIT');
        } finally { try { await connection.query('ROLLBACK'); } finally { connection.release(); } }
      })();
      return { pids: new Set([connection.processID]), done: work.then(value => ({ ok: true, value }), error => ({ ok: false, error })) };
    }
    async function gate(table, column, id) {
      assert.ok(['user', 'session', 'sign_in_policy', 'tax_filing_case', 'tax_filing_case_intake'].includes(table));
      assert.ok(['id', 'sign_in_id', 'tax_filing_case_id'].includes(column));
      const connection = await owner.connect();
      await connection.query('BEGIN');
      await connection.query(`SELECT "${column}" FROM "${table}" WHERE "${column}"=$1 FOR UPDATE`, [id]);
      let closed = false;
      return { pid: connection.processID, async close() {
        if (closed) return; closed = true;
        try { await connection.query('COMMIT'); } finally { connection.release(); }
      } };
    }
    async function blocked(operation, pid) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        for (const candidate of operation.pids) {
          if ((await owner.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [pid, candidate])).rows[0].blocked) return candidate;
        }
        await delay(5); // Poll actual PostgreSQL lock evidence, never choose a winner by sleeping.
      }
      assert.fail('Expected an observed C1 PostgreSQL lock wait');
    }
    async function routedOutcome(operation, status) {
      const outcome = await operation.done;
      assert.equal(outcome.ok, true, outcome.error?.message);
      assert.equal(outcome.value.status, status);
      privateResponse(outcome.value);
      return outcome.value.json();
    }
    async function expired(actor) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const row = (await owner.query('SELECT expires_at<=clock_timestamp() AS expired FROM session WHERE id=$1', [actor.sessionId])).rows[0];
        assert.ok(row, 'The pending transaction retains its native session row');
        if (row.expired) return;
        await delay(5);
      }
      assert.fail('Expected database-observed native session expiry');
    }

    await t.test('transport admission and closed methods precede body parsing or SQL', async () => {
      for (const extra of [{ headers: { origin: 'https://foreign.invalid' } },
        { headers: { 'x-real-ip': '203.0.113.9' } }, { pathname: '/api/account/intake?actorUserId=forged' }]) {
        const input = request(founder, 'list', {}, extra);
        const operation = runtime.observe(() => runtime.intakeRoute.POST(input));
        const outcome = await operation.done;
        assert.equal(outcome.ok, true); assert.equal(outcome.value.status, 404);
        assert.equal(input.bodyUsed, false); assert.deepEqual(operation.queries, []);
        privateResponse(outcome.value);
      }
      assert.equal(runtime.intakeRoute.runtime, 'nodejs'); assert.equal(runtime.intakeRoute.dynamic, 'force-dynamic');
      for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']) {
        assert.equal((await runtime.intakeRoute[method](new Request(origin + '/api/account/intake', { method }))).status, 404);
      }
    });
    await t.test('actual HTTP body parsing bounds chunked bytes and rejects malformed envelope or encoding before SQL', async () => {
      const actor = await person();
      const run = async (body, expected, extraHeaders = {}, chunked = false) => {
        const headers = new Headers(request(actor, 'list', {}).headers);
        for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value);
        const bytes = new TextEncoder().encode(body);
        const stream = chunked ? new ReadableStream({ start(controller) {
          for (let offset = 0; offset < bytes.length; offset += 211) controller.enqueue(bytes.slice(offset, offset + 211));
          controller.close();
        } }) : body;
        const input = new Request(origin + '/api/account/intake', { method: 'POST', headers, body: stream,
          ...(chunked ? { duplex: 'half' } : {}) });
        if (chunked) assert.equal(input.headers.has('content-length'), false);
        const observed = runtime.observe(() => runtime.intakeRoute.POST(input));
        assert.deepEqual(await routedOutcome(observed, expected), { code: 'INVALID_REQUEST' });
        assert.deepEqual(observed.queries, []);
      };
      for (const body of ['{', 'null', '[]', '{}', '{"operation":"list","input":{},"actorUserId":"forged"}',
        '{"operation":1,"input":{}}']) await run(body, 400);
      await run('{"operation":"list","input":{}}', 415, { 'content-encoding': 'gzip' });
      await run('{"operation":"list","input":{}}', 415, { 'content-type': 'text/plain' });
      await run('{}', 413, { 'content-length': '2049' });
      await run('{"operation":"list","input":{},"padding":"' + 'é'.repeat(1040) + '"}', 400, {}, true);
    });
    await t.test('database constraints reject invalid intake facts, impossible frozen results and missing references', async () => {
      const actor = await person(), id = await legacyCase(actor);
      for (const [column, value] of [['filing_status', 'married'], ['residence_state', 'ZZ'], ['dependent_count', -1],
        ['dependent_count', 100], ['revision', 0]]) {
        await assert.rejects(() => owner.query(`INSERT INTO tax_filing_case_intake(tax_filing_case_id,${column}) VALUES($1,$2)`, [id, value]), error => error.code === '23514');
      }
      await assert.rejects(() => owner.query('INSERT INTO tax_filing_case_intake(tax_filing_case_id) VALUES($1)', [randomUUID()]), error => error.code === '23503');
      for (const [operation, revision, status, hash] of [['save', 0, null, 'a'.repeat(64)],
        ['create-or-resume', 0, 'single', 'a'.repeat(64)], ['save', 1, null, 'invalid-hash']]) {
        await assert.rejects(() => owner.query(`INSERT INTO tax_filing_case_intake_command(actor_user_id,request_id,operation,payload_hash,
        tax_filing_case_id,result_revision,result_filing_status,result_updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp())`,
        [actor.userId, randomUUID(), operation, hash, id, revision, status]), error => error.code === '23514');
      }
      assert.equal((await state(id)).intake, null); assert.equal((await state(id)).commands, 0);
    });
    await t.test('authorized existing draft without an intake row returns logical zero and null answers', async () => {
      const actor = await person(), id = await legacyCase(actor);
      const before = await state(id);
      const result = await read(actor, id);
      assert.equal(result.intake.revision, 0); assert.deepEqual(result.intake.answers, emptyAnswers);
      assert.equal(result.intake.taxYear, 2026);
      assert.equal(result.intake.updatedAt, (await owner.query('SELECT updated_at FROM tax_filing_case WHERE id=$1', [id])).rows[0].updated_at.toISOString());
      assert.deepEqual((await api(actor, 'list', {})).drafts, [{ taxFilingCaseId: id, taxYear: 2026, revision: 0, updatedAt: result.intake.updatedAt }]);
      assert.deepEqual((await api(actor, 'list', { includeProgress: true })).drafts, [
        { taxFilingCaseId: id, taxYear: 2026, revision: 0, updatedAt: result.intake.updatedAt, answeredCount: 0 },
      ]);
      assert.deepEqual(await state(id), before, 'Read/list cannot create intake or receipt rows');
    });
    await t.test('open returns an authorized chooser or one selected draft and exact never substitutes', async () => {
      const actor = await person();
      const foreignId = await legacyCase(await person());
      const initial = await actorCounts(actor);
      assert.deepEqual(await api(actor, 'open', {}), { viewerUserId: actor.userId, kind: 'chooser', drafts: [] });
      assert.deepEqual(await actorCounts(actor), initial);
      const firstId = await legacyCase(actor);
      const first = { kind: 'selected', ...await read(actor, firstId) };
      assert.deepEqual(await api(actor, 'open', {}), first);
      assert.deepEqual(await api(actor, 'open', { preferredTaxFilingCaseId: foreignId }), first);
      const secondId = await legacyCase(actor);
      const before = await actorCounts(actor);
      const chooser = { kind: 'chooser', ...await api(actor, 'list', {}) };
      assert.deepEqual(await api(actor, 'open', {}), chooser);
      assert.deepEqual(await api(actor, 'open', { preferredTaxFilingCaseId: foreignId }), chooser);
      assert.deepEqual(await api(actor, 'open', { preferredTaxFilingCaseId: firstId }), first);
      assert.deepEqual(await api(actor, 'open', { exactTaxFilingCaseId: secondId }),
        { kind: 'selected', ...await read(actor, secondId) });
      await api(actor, 'open', { exactTaxFilingCaseId: foreignId }, 403, 'FORBIDDEN');
      assert.deepEqual(await actorCounts(actor), before);
      const observedChooser = () => runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'admit', { open: {} })));
      const twoDrafts = observedChooser();
      assert.deepEqual((await routedOutcome(twoDrafts, 200)).data.draft, chooser);
      await api(actor, 'save', saveInput(secondId, 0));
      const draftIds = [firstId, secondId];
      while (draftIds.length < 10) draftIds.push(await legacyCase(actor));

      const beforeChooser = await actorCounts(actor), tenDrafts = observedChooser();
      const { data: admitted } = await routedOutcome(tenDrafts, 200);
      assert.equal(admitted.profile.viewer.sessionId, actor.sessionId);
      assert.deepEqual(admitted.draft, { kind: 'chooser', ...await api(actor, 'list', {}) });
      assert.deepEqual(admitted.draft.drafts.map(draft => draft.taxFilingCaseId), draftIds);
      assert.equal(tenDrafts.queries.length, twoDrafts.queries.length);
      const caseLock = tenDrafts.queries.findIndex(({ sql }) => /^with "intake_candidate_ids".*inner join "intake_candidate_ids".*order by.*for share of "tax_filing_case"/is.test(sql));
      const intakeLock = tenDrafts.queries.findIndex(({ sql }) => /^select.*from "tax_filing_case_intake".*order by.*for share/is.test(sql));
      assert.ok(caseLock >= 0 && intakeLock > caseLock);
      assert.equal(tenDrafts.queries.some(({ sql }) => /^select.*from "tax_filing_case".*for share/is.test(sql)), false);
      assert.ok(checksCurrentDraft(tenDrafts.queries[caseLock + 1]));
      assert.ok(checksCurrentDraft(tenDrafts.queries[intakeLock + 1]));
      assert.deepEqual(await actorCounts(actor), beforeChooser);
      for (const input of [{ preferredTaxFilingCaseId: firstId, exactTaxFilingCaseId: secondId },
        { exactTaxFilingCaseId: 'invalid' }, { viewerUserId: actor.userId }]) {
        const result = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'open', input)));
        assert.deepEqual(await routedOutcome(result, 400), { code: 'INVALID_REQUEST' });
        assert.deepEqual(result.queries, []);
      }

      while (draftIds.length < 50) draftIds.push(await legacyCase(actor));
      const full = (await routedOutcome(observedChooser(), 200)).data;
      assert.deepEqual(full.draft.drafts.map(draft => draft.taxFilingCaseId), draftIds);
      await legacyCase(actor);
      const writer = await owner.connect();
      try {
        await writer.query('BEGIN');
        await writer.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [firstId]);
        const overflow = (await routedOutcome(observedChooser(), 200)).data;
        assert.deepEqual(overflow.draft, { kind: 'unavailable', code: 'INTAKE_UNAVAILABLE' });
        assert.equal(overflow.profile.viewer.sessionId, actor.sessionId);
      } finally {
        try { await writer.query('ROLLBACK'); } finally { writer.release(); }
      }
    });
    await t.test('admit binds profile and draft in one transaction, and scopes exact hints to the current viewer', async () => {
      const actor = await person(), foreign = await person();
      const denied = await api(null, 'admit', { open: {} });
      assert.equal(denied.session.state, 'signed-out');
      assert.deepEqual([denied.profile, denied.draft], [null, null]);
      const empty = await api(actor, 'admit', { open: {} });
      assert.equal(empty.profile.viewer.sessionId, actor.sessionId);
      assert.deepEqual(empty.draft, { kind: 'chooser', viewerUserId: actor.userId, drafts: [] });

      const id = await legacyCase(actor), foreignId = await legacyCase(foreign);
      const opened = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'admit', { open: {} })));
      const { data } = await routedOutcome(opened, 200);
      assert.deepEqual(data.profile.session, data.session);
      assert.deepEqual(data.draft, { kind: 'selected', ...await read(actor, id) });
      assert.equal(opened.queries.filter(query => /^begin\b/i.test(query.sql)).length, 1);
      assert.equal(opened.queries.some(query => /^savepoint\b/i.test(query.sql)), false);
      assert.equal(opened.queries.filter(query => /^with "intake_candidate_ids".*for share/is.test(query.sql)).length, 1);
      assert.equal(opened.queries.some(query => /^select.*from "tax_filing_case".*for share/i.test(query.sql)), false);
      const caseLock = opened.queries.findIndex(query => /^with "intake_candidate_ids".*for share/is.test(query.sql));
      const intakeLock = opened.queries.findIndex(query => /^select.*from "tax_filing_case_intake".*for share/is.test(query.sql));
      assert.ok(caseLock >= 0 && intakeLock > caseLock);
      assert.ok(checksCurrentDraft(opened.queries[caseLock + 1]));
      assert.ok(checksCurrentDraft(opened.queries[intakeLock + 1]));

      const exact = { exactTaxFilingCaseId: foreignId };
      const deniedDraft = await api(actor, 'admit', { open: exact, expectedViewerUserId: actor.userId });
      assert.deepEqual(deniedDraft.draft, { kind: 'unavailable', code: 'FORBIDDEN' });
      assert.equal(JSON.stringify(deniedDraft).includes(foreignId), false);
      const switched = await api(actor, 'admit', { open: exact, expectedViewerUserId: foreign.userId });
      assert.deepEqual(switched.draft, data.draft);

      const writer = await owner.connect();
      try {
        await writer.query('BEGIN');
        await writer.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [id]);
        const busy = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'admit', { open: {} })));
        const unavailable = (await routedOutcome(busy, 200)).data;
        assert.deepEqual(unavailable.draft, { kind: 'unavailable', code: 'INTAKE_CHANGED' });
        assert.deepEqual(unavailable.profile.session, unavailable.session);
        const rolledBack = busy.queries.findIndex(query => /^rollback$/i.test(query.sql));
        assert.ok(rolledBack > 0);
        assert.match(busy.queries[rolledBack + 1].sql, /^begin\b/i);
        assert.equal(busy.queries.filter(query => /^with "intake_candidate_ids".*for share/is.test(query.sql)).length, 1);
      } finally {
        try { await writer.query('ROLLBACK'); } finally { writer.release(); }
      }

      const disconnect = new AbortController();
      const aborted = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'admit', { open: {} }, { signal: disconnect.signal })),
        async (query, run) => {
          if (/^with "intake_candidate_ids".*for share/is.test(query.sql)) {
            throw Object.assign(new Error('Synthetic draft lock timeout'), { code: '55P03' });
          }
          const result = await run();
          if (/^rollback$/i.test(query.sql)) disconnect.abort();
          return result;
        });
      assert.deepEqual(await routedOutcome(aborted, 503), { code: 'INTAKE_UNAVAILABLE' });
      assert.equal(aborted.queries.filter(query => /^begin\b/i.test(query.sql)).length, 1);

      const lockedWhileRecovering = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'admit', { open: {} })),
        async (query, run) => {
          if (/^with "intake_candidate_ids".*for share/is.test(query.sql)) {
            throw Object.assign(new Error('Synthetic draft lock timeout'), { code: '55P03' });
          }
          const result = await run();
          if (/^rollback$/i.test(query.sql)) await owner.query(`UPDATE sign_in_policy SET locked_at=clock_timestamp()
            WHERE sign_in_id=(SELECT sign_in_id FROM session_reference WHERE native_session_id=$1)`, [actor.sessionId]);
          return result;
        });
      const concealed = (await routedOutcome(lockedWhileRecovering, 200)).data;
      assert.equal(concealed.session.state, 'locked');
      assert.deepEqual([concealed.profile, concealed.draft], [null, null]);

      for (const input of [{ open: null }, { open: {}, viewerUserId: actor.userId },
        { open: {}, expectedViewerUserId: '' }, { open: { exactTaxFilingCaseId: 'invalid' } }]) {
        const invalid = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'admit', input)));
        assert.deepEqual(await routedOutcome(invalid, 400), { code: 'INVALID_REQUEST' });
        assert.deepEqual(invalid.queries, []);
      }
    });
    await t.test('preferred and chooser admission check current draft scope after a case lock wait', async () => {
      for (const preferred of [true, false]) {
        const actor = await person(), caseId = await legacyCase(actor), otherId = await legacyCase(actor);
        const writer = await owner.connect();
        let admission;
        try {
          await writer.query('BEGIN');
          await writer.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [caseId]);
          const open = preferred ? { preferredTaxFilingCaseId: caseId } : {};
          admission = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'admit', { open, expectedViewerUserId: actor.userId })));
          await blocked(admission, writer.processID);
          await writer.query("UPDATE tax_filing_case SET workflow_state='READY_FOR_STAFF' WHERE id=$1", [caseId]);
          await writer.query('COMMIT');
          const { data } = await routedOutcome(admission, 200);
          assert.deepEqual(data.draft, { kind: 'unavailable', code: 'FORBIDDEN' });
          assert.equal(JSON.stringify(data).includes(otherId), false);
          assert.equal(data.profile.viewer.userId, actor.userId);
        } finally {
          try { await writer.query('ROLLBACK'); } finally { writer.release(); }
          await admission?.done;
        }
      }
    });
    await t.test('a lost Save response uses exact open and exact retry preserves one revision and receipt', async () => {
      const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
      await legacyCase(actor); // The recovery read must not substitute the other draft.
      const command = saveInput(id, 1), before = await state(id);
      const disconnect = new AbortController();
      let wroteReceipt = false;
      const save = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'save', command, { signal: disconnect.signal })),
        async (query, run) => {
          const result = await run();
          if (/^insert into "tax_filing_case_intake_command"/i.test(query.sql)) wroteReceipt = true;
          if (wroteReceipt && /^commit$/i.test(query.sql)) disconnect.abort();
          return result;
        });
      assert.deepEqual(await routedOutcome(save, 503), { code: 'INTAKE_UNAVAILABLE' });
      const caseLock = save.queries.findIndex(query => /^select.*from "tax_filing_case".*for update/is.test(query.sql));
      const intakeLock = save.queries.findIndex(query => /^select.*from "tax_filing_case_intake".*for update/is.test(query.sql));
      const write = save.queries.findIndex(query => /^update "tax_filing_case_intake"/i.test(query.sql));
      const receipt = save.queries.findIndex(query => /^insert into "tax_filing_case_intake_command"/i.test(query.sql));
      assert.ok(caseLock >= 0 && caseLock < intakeLock && intakeLock < write && write < receipt);
      assert.ok(checksCurrentDraft(save.queries[caseLock + 1]));
      assert.ok(checksCurrentDraft(save.queries[intakeLock + 1]));
      assert.ok(checksSessionClock(save.queries[write - 1]) && !checksDraftScope(save.queries[write - 1]));
      assert.ok(checksCurrentDraft(save.queries[receipt + 1]));
      assert.match(save.queries[receipt + 2]?.sql ?? '', /^commit$/i);
      assert.equal(save.queries.filter(checksCurrentDraft).length, 3);
      assert.equal(save.queries.some(query => checksDraftScope(query) && !checksSessionClock(query)), false);
      const selected = await api(actor, 'open', { exactTaxFilingCaseId: id });
      assert.equal(selected.kind, 'selected');
      assert.equal(selected.intake.revision, 2);
      assert.deepEqual(await api(actor, 'save', command), { viewerUserId: actor.userId, intake: selected.intake });
      const after = await state(id);
      assert.equal(after.intake.revision, 2);
      assert.equal(after.commands, before.commands + 1);
      assert.equal(after.audits, before.audits + 1);
    });
    await t.test('new draft creates case, self membership, null intake and atomic viewer-bound receipt', async () => {
      const actor = await person(), requestId = randomUUID();
      const result = await create(actor, requestId), id = result.intake.taxFilingCaseId;
      assert.equal(result.intake.revision, 1); assert.deepEqual(result.intake.answers, emptyAnswers);
      assert.deepEqual(await create(actor, requestId), result);
      assert.deepEqual(await actorCounts(actor), { cases: 1, memberships: 1, intakes: 1, commands: 1, audits: 3 });
      const membership = (await owner.query('SELECT user_id,granted_by_user_id,revoked_at FROM tax_filing_case_client_access WHERE tax_filing_case_id=$1', [id])).rows[0];
      assert.deepEqual(membership, { user_id: actor.userId, granted_by_user_id: actor.userId, revoked_at: null });
      const audit = (await owner.query('SELECT action,actor_user_id,actor_session_id,request_id FROM audit_event WHERE tax_filing_case_id=$1 ORDER BY action', [id])).rows;
      assert.deepEqual(audit.map(row => row.action), ['client.granted', 'intake.created', 'tax_filing_case.created']);
      assert.ok(audit.every(row => row.actor_user_id === actor.userId && row.actor_session_id === actor.sessionId && row.request_id === requestId));
      assert.deepEqual(Object.keys(result).sort(), ['intake', 'viewerUserId']);
      assert.deepEqual(Object.keys(result.intake).sort(), ['answers', 'revision', 'taxFilingCaseId', 'taxYear', 'updatedAt']);
      assert.deepEqual(Object.keys(result.intake.answers).sort(), ['dependentCount', 'filingStatus', 'residenceState']);
    });
    await t.test('one existing draft resumes without intake writes; multiple drafts require explicit selection', async () => {
      const actor = await person(), id = await legacyCase(actor);
      const resumed = await create(actor);
      assert.equal(resumed.intake.taxFilingCaseId, id); assert.equal(resumed.intake.revision, 0);
      assert.equal((await state(id)).intake, null);
      await legacyCase(actor);
      const before = await actorCounts(actor);
      await api(actor, 'create-or-resume', { taxYear: 2026, requestId: randomUUID() }, 409, 'INTAKE_SELECTION_REQUIRED');
      assert.deepEqual(await actorCounts(actor), before);
    });
    await t.test('two tabs with different request UUIDs create one case and two frozen command receipts', async () => {
      const actor = await person();
      const values = await Promise.all([create(actor), create(actor)]);
      assert.deepEqual(values[0], values[1]);
      assert.deepEqual(await actorCounts(actor), { cases: 1, memberships: 1, intakes: 1, commands: 2, audits: 3 });
    });
    await t.test('founder uses the same own-account flow and cannot bypass another client case', async () => {
      const client = await person(), id = (await create(client)).intake.taxFilingCaseId;
      const own = await create(founder);
      assert.equal(own.viewerUserId, founder.userId);
      const before = await state(id);
      for (const actor of [founder, worker]) {
        await api(actor, 'read', { taxFilingCaseId: id }, 403, 'FORBIDDEN');
        await api(actor, 'save', saveInput(id, 1), 403, 'FORBIDDEN');
        assert.ok(!(await api(actor, 'list', {})).drafts.some(row => row.taxFilingCaseId === id));
      }
      assert.deepEqual(await state(id), before);
    });
    await t.test('mere staff conversation grants never authorize intake', async () => {
      const client = await person(), id = await legacyCase(client);
      await runtime.assignSupport(founder.headers, { taxFilingCaseId: id, staffUserId: worker.userId,
        kind: 'primary', expectedTaxFilingCaseRevision: 1, reason: 'Synthetic intake isolation', requestId: randomUUID() });
      const before = await state(id);
      await api(worker, 'read', { taxFilingCaseId: id }, 403, 'FORBIDDEN');
      await api(worker, 'save', saveInput(id, 0), 403, 'FORBIDDEN');
      assert.deepEqual(await state(id), before);
    });
    await t.test('revoked membership and non-DRAFT or wrong-year cases deny read/save/resume', async () => {
      for (const invalidation of ['membership', 'workflow', 'year']) {
        const actor = await person(), commandId = randomUUID(), result = await create(actor, commandId), id = result.intake.taxFilingCaseId;
        if (invalidation === 'membership') assert.equal((await (await revoke(actor, id)).done).ok, true);
        if (invalidation === 'workflow') await owner.query("UPDATE tax_filing_case SET workflow_state='READY_FOR_STAFF' WHERE id=$1", [id]);
        if (invalidation === 'year') await owner.query('UPDATE tax_filing_case SET tax_year=2025 WHERE id=$1', [id]);
        const before = await state(id);
        await api(actor, 'read', { taxFilingCaseId: id }, 403, 'FORBIDDEN');
        await api(actor, 'save', saveInput(id, 1), 403, 'FORBIDDEN');
        await api(actor, 'create-or-resume', { taxYear: 2026, requestId: commandId }, 403, 'FORBIDDEN');
        assert.deepEqual((await api(actor, 'list', {})).drafts, []);
        assert.deepEqual((await api(actor, 'list', { includeProgress: true })).drafts, []);
        assert.deepEqual(await state(id), before);
      }
    });
    await t.test('save CAS zero creates the first saved answers; later CAS advances only the intake revision', async () => {
      const actor = await person(), id = await legacyCase(actor);
      const caseBefore = (await owner.query('SELECT revision,last_message_number FROM tax_filing_case WHERE id=$1', [id])).rows[0];
      const first = await api(actor, 'save', saveInput(id, 0));
      assert.equal(first.intake.revision, 1); assert.deepEqual(first.intake.answers, answers);
      assert.equal(first.intake.answers.dependentCount, 0);
      assert.deepEqual((await api(actor, 'list', { includeProgress: true })).drafts, [
        { taxFilingCaseId: id, taxYear: 2026, revision: 1, updatedAt: first.intake.updatedAt, answeredCount: 3 },
      ]);
      const second = await api(actor, 'save', saveInput(id, 1, { filingStatus: 'headOfHousehold', residenceState: 'DC', dependentCount: 99 }));
      assert.equal(second.intake.revision, 2); assert.equal(second.intake.answers.dependentCount, 99);
      assert.deepEqual((await owner.query('SELECT revision,last_message_number FROM tax_filing_case WHERE id=$1', [id])).rows[0], caseBefore);
      const audit = (await owner.query("SELECT revision,previous_revision,actor_user_id,actor_session_id FROM audit_event WHERE tax_filing_case_id=$1 AND action IN ('intake.created','intake.saved') ORDER BY revision", [id])).rows;
      assert.deepEqual(audit.map(row => [row.previous_revision, row.revision]), [[null, 1], [1, 2]]);
      assert.ok(audit.every(row => row.actor_user_id === actor.userId && row.actor_session_id === actor.sessionId));
    });
    await t.test('stale CAS and changed reuse do not write; exact replay returns the frozen old snapshot after later save', async () => {
      const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
      const command = saveInput(id, 1), first = await api(actor, 'save', command);
      const next = await api(actor, 'save', saveInput(id, 2, { ...answers, dependentCount: 2 }));
      assert.equal(next.intake.revision, 3);
      const before = await state(id);
      assert.deepEqual(await api(actor, 'save', command), first);
      await api(actor, 'save', { ...command, answers: { ...answers, dependentCount: 3 } }, 409, 'REQUEST_KEY_REUSED');
      await api(actor, 'save', saveInput(id, 1), 409, 'INTAKE_CHANGED');
      await api(actor, 'create-or-resume', { taxYear: 2026, requestId: command.requestId }, 409, 'REQUEST_KEY_REUSED');
      assert.deepEqual(await state(id), before);
      assert.deepEqual((await read(actor, id)).intake, next.intake);
    });
    await t.test('creation replay remains frozen after saves and request keys belong to authenticated actors', async () => {
      const a = await person(), b = await person(), requestId = randomUUID();
      const first = await create(a, requestId), second = await create(b, requestId);
      assert.notEqual(first.intake.taxFilingCaseId, second.intake.taxFilingCaseId);
      await api(a, 'save', saveInput(first.intake.taxFilingCaseId, 1));
      assert.deepEqual(await create(a, requestId), first);
    });
    await t.test('nullable draft answers and all five supported filing statuses round trip', async () => {
      const actor = await person(), initial = await create(actor), id = initial.intake.taxFilingCaseId;
      let revision = 1;
      for (const filingStatus of [null, 'single', 'marriedFilingJointly', 'marriedFilingSeparately', 'headOfHousehold', 'qualifyingSurvivingSpouse']) {
        const value = { ...emptyAnswers, filingStatus };
        const result = await api(actor, 'save', saveInput(id, revision++, value));
        assert.deepEqual(result.intake.answers, value);
      }
    });
    await t.test('invalid, missing and unknown fields fail before SQL and never become persisted answers', async () => {
      const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
      const command = saveInput(id, 1), before = await state(id);
      const invalid = [
        ['save', { ...command, actorUserId: founder.userId }], ['save', { ...command, expectedRevision: -1 }],
        ['save', { ...command, expectedRevision: 1.5 }], ['save', { ...command, expectedRevision: '1' }],
        ['save', { ...command, expectedRevision: 2147483648 }], ['save', { ...command, requestId: 'not-a-uuid' }],
        ['save', { ...command, answers: null }], ['save', { ...command, answers: {} }],
        ...[{ filingStatus: 'married' }, { residenceState: 'ZZ' }, { residenceState: 'ca' }, { residenceState: 'PR' },
          { dependentCount: -1 }, { dependentCount: 100 }, { dependentCount: 1.5 }, { dependentCount: '1' },
          { ssn: 'synthetic-forbidden-profile-field' }].map(patch => ['save', { ...command, answers: { ...answers, ...patch } }]),
        ['list', { userId: actor.userId }], ['list', { includeProgress: false }],
        ['list', { includeProgress: true, userId: actor.userId }], ['read', { taxFilingCaseId: id, role: 'founder' }],
        ['create-or-resume', { taxYear: 2025, requestId: randomUUID() }],
        ['create-or-resume', { taxYear: 2026, requestId: randomUUID(), createdByUserId: actor.userId }],
        ['unknown', {}],
      ];
      for (const [operation, input] of invalid) {
        const observed = runtime.observe(() => runtime.intakeRoute.POST(request(actor, operation, input)));
        const result = await routedOutcome(observed, 400); assert.deepEqual(result, { code: 'INVALID_REQUEST' });
        assert.deepEqual(observed.queries, [], 'Input validation must precede native session resolution');
      }
      assert.deepEqual(await state(id), before);
    });
    await t.test('native revocation, missing setup and no cookie fail closed without intake mutation', async () => {
      const unready = await person({ assured: false }), unverified = await person();
      await owner.query('UPDATE "user" SET email_verified=false WHERE id=$1', [unverified.userId]);
      for (const actor of [unready, unverified]) await api(actor, 'create-or-resume', { taxYear: 2026, requestId: randomUUID() }, 403, 'FORBIDDEN');
      await api(null, 'list', {}, 401, 'UNAUTHORIZED');
      const actor = await person(), initial = await create(actor), id = initial.intake.taxFilingCaseId;
      const before = await state(id);
      assert.equal((await runtime.native('revoke-session', actor)).status, 200);
      await api(actor, 'read', { taxFilingCaseId: id }, 401, 'UNAUTHORIZED');
      await api(actor, 'save', saveInput(id, 1), 401, 'UNAUTHORIZED');
      assert.deepEqual(await state(id), before);
    });
    await t.test('retained workspace-only membership keeps five-minute staff timing while ordinary clients retain fifteen minutes', async () => {
      for (const workspaceOnly of [false, true]) {
        const actor = await person({ workspaceOnly }), id = await legacyCase(actor);
        await read(actor, id); // Establish the real server policy row.
        await owner.query(`UPDATE sign_in_policy SET signed_in_at=clock_timestamp()-interval '7 minutes',
        last_activity_at=clock_timestamp()-interval '6 minutes',absolute_expires_at=clock_timestamp()+interval '7 hours'
        WHERE user_id=$1`, [actor.userId]);
        await api(actor, 'read', { taxFilingCaseId: id }, workspaceOnly ? 403 : 200, workspaceOnly ? 'FORBIDDEN' : undefined);
        if (workspaceOnly) assert.equal((await owner.query('SELECT count(*)::int AS n FROM staff_access WHERE user_id=$1', [actor.userId])).rows[0].n, 0);
      }
    });
    await t.test('audit or command failure rolls back all creation and save writes', async () => {
      for (const table of ['audit_event', 'tax_filing_case_intake_command']) {
        await owner.query(`CREATE FUNCTION intake_fail_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic C1 write failure'; END $$`);
        await owner.query(`CREATE TRIGGER intake_fail_write BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION intake_fail_write()`);
        try {
          const actor = await person(), before = await actorCounts(actor);
          await api(actor, 'create-or-resume', { taxYear: 2026, requestId: randomUUID() }, 503, 'INTAKE_UNAVAILABLE');
          assert.deepEqual(await actorCounts(actor), before);
        } finally { await owner.query(`DROP TRIGGER intake_fail_write ON ${table}`); await owner.query('DROP FUNCTION intake_fail_write()'); }
        const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId, before = await state(id);
        await owner.query(`CREATE FUNCTION intake_fail_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic C1 write failure'; END $$`);
        await owner.query(`CREATE TRIGGER intake_fail_write BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION intake_fail_write()`);
        try {
          await api(actor, 'save', saveInput(id, 1), 503, 'INTAKE_UNAVAILABLE');
          assert.deepEqual(await state(id), before);
        } finally { await owner.query(`DROP TRIGGER intake_fail_write ON ${table}`); await owner.query('DROP FUNCTION intake_fail_write()'); }
      }
    });
    function dashboardDrafts(actor) {
      return runtime.observe(async () => {
        const binding = await runtime.resolveCurrentSession(actor.headers);
        return runtime.database.transaction(async transaction => {
          await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`);
          await transaction.execute(sql`SELECT id FROM "user" WHERE id = ${binding.userId} FOR SHARE`);
          const { assertCurrent } = await runtime.lockDashboardSessionAccess(transaction, binding);
          assert.equal(typeof assertCurrent, 'function');
          return transaction.transaction(savepoint => runtime.listOwnDashboardDrafts(savepoint, binding, assertCurrent));
        });
      });
    }
    await t.test('Dashboard batches case and intake locks while preserving ordered own-draft summaries', async () => {
      const actor = await person();
      const empty = await legacyCase(actor);
      const answered = await legacyCase(actor);
      await legacyCase(await person());
      await api(actor, 'save', saveInput(answered, 0));
      const expected = await api(actor, 'list', { includeProgress: true });
      const dashboard = dashboardDrafts(actor);
      const outcome = await dashboard.done;
      assert.equal(outcome.ok, true, outcome.error?.message);
      assert.deepEqual(outcome.value, expected);
      assert.deepEqual(outcome.value.drafts.map(draft => [draft.taxFilingCaseId, draft.answeredCount]), [[empty, 0], [answered, 3]]);
      const statements = dashboard.queries.map(query => query.sql);
      for (const table of ['tax_filing_case', 'tax_filing_case_intake']) {
        const locks = statements.filter(query => new RegExp(`from "${table}".*order by.*for share`, 'i').test(query));
        assert.equal(locks.length, 1);
        const afterLock = statements[statements.indexOf(locks[0]) + 1];
        assert.match(afterLock, /session_clock/);
        assert.match(afterLock, /tax_filing_case_client_access/);
      }
    });
    for (const table of ['tax_filing_case', 'tax_filing_case_intake']) {
      await t.test(`Dashboard draft summary rejects a session that expires during the ${table} lock wait`, async () => {
        const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
        await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [actor.sessionId]);
        const held = await gate(table, table === 'tax_filing_case' ? 'id' : 'tax_filing_case_id', id);
        const dashboard = dashboardDrafts(actor);
        try {
          await blocked(dashboard, held.pid);
          await expired(actor);
          await held.close();
          const outcome = await dashboard.done;
          assert.equal(outcome.ok, false);
          assert.equal(outcome.error.statusCode, 401);
          assert.equal(dashboard.queries.filter(query => /set_config\('lock_timeout'.*set_config\('statement_timeout'/i.test(query.sql)).length, 1);
          assert.equal(dashboard.queries.filter(query => /from "user".*for share/i.test(query.sql)).length, 1);
        } finally { await held.close(); await dashboard.done; }
      });
    }
    const existingDraftCommand = (operation, id) => operation === 'admit' ? { open: {} }
      : operation === 'open' ? { exactTaxFilingCaseId: id }
      : operation === 'read' ? { taxFilingCaseId: id } : saveInput(id, 1);
    for (const scenario of ['read', 'open', 'admit', 'admit chooser', 'save']) for (const table of ['user', 'tax_filing_case', 'tax_filing_case_intake']) {
      await t.test(`post-wait resource policy rejects ${scenario} after the ${table} lock crosses native expiry`, async () => {
        const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
        if (scenario === 'admit chooser') await legacyCase(actor);
        const operation = scenario === 'admit chooser' ? 'admit' : scenario;
        const command = existingDraftCommand(operation, id);
        const before = await state(id);
        await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [actor.sessionId]);
        const held = await gate(table, table === 'tax_filing_case_intake' ? 'tax_filing_case_id' : 'id', table === 'user' ? actor.userId : id);
        let intake;
        try {
          intake = runtime.observe(() => runtime.intakeRoute.POST(request(actor, operation, command)));
          await blocked(intake, held.pid); await expired(actor); await held.close();
          if (operation === 'admit') {
            const { data } = await routedOutcome(intake, 200);
            assert.equal(data.session.state, 'signed-out');
            assert.deepEqual([data.profile, data.draft], [null, null]);
          } else await routedOutcome(intake, 401);
        } finally { await held.close(); await intake?.done; }
        assert.deepEqual(await state(id), before);
      });
    }
    await t.test('final policy expiry rolls back already written intake, command and audit intent', async () => {
      const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
      const before = await state(id);
      await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [actor.sessionId]);
      let observed = false;
      const operation = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'save', saveInput(id, 1))), async (query, run) => {
        const result = await run();
        if (/^insert into "tax_filing_case_intake_command"/i.test(query.sql)) { observed = true; await expired(actor); }
        return result;
      });
      await routedOutcome(operation, 401); assert.equal(observed, true);
      assert.deepEqual(await state(id), before);
    });
    await t.test('a supplied resource hook still vetoes Save after the receipt and rolls back all writes', async () => {
      const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
      const before = await state(id);
      let received = false, vetoed = false;
      const operation = runtime.observe(() => runtime.saveOwnIntake(actor.headers, saveInput(id, 1), {
        async recheckResourceAccess(transaction, binding) {
          assert.equal(binding.userId, actor.userId);
          assert.equal(binding.sessionId, actor.sessionId);
          assert.equal(typeof transaction.execute, 'function');
          if (!received) return;
          vetoed = true;
          throw Object.assign(new Error('Synthetic late access veto'), { code: '55P03' });
        },
      }), async (query, run) => {
        const result = await run();
        if (/^insert into "tax_filing_case_intake_command"/i.test(query.sql)) received = true;
        return result;
      });
      const outcome = await operation.done;
      assert.equal(outcome.ok, false);
      assert.equal(outcome.error.statusCode, 409);
      assert.ok(received && vetoed);
      assert.equal(operation.queries.some(checksCurrentDraft), false);
      assert.deepEqual(await state(id), before);
    });
    await t.test('Save waits for a conflicting Account activity writer and uses the renewed current session', async () => {
      const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
      const session = await runtime.readSessionPolicyStatus(actor.headers);
      const held = await gate('sign_in_policy', 'sign_in_id', session.signInId);
      let activity, save;
      try {
        activity = runtime.observe(() => runtime.recordAccountSessionActivity(actor.headers,
          { signInId: session.signInId, revision: session.revision }));
        const activityPid = await blocked(activity, held.pid);
        save = runtime.observe(() => runtime.intakeRoute.POST(request(actor, 'save', saveInput(id, 1))));
        await blocked(save, activityPid);
        await held.close();
        const renewed = await activity.done;
        assert.equal(renewed.ok, true);
        assert.notEqual(renewed.value.revision, session.revision);
        assert.equal((await routedOutcome(save, 200)).data.intake.revision, 2);
      } finally { await held.close(); await Promise.allSettled([activity?.done, save?.done]); }
    });
    for (const operation of ['read', 'open', 'save']) for (const first of ['revoke', 'intake']) {
      await t.test(`membership race ${operation}: ${first} wins the actor/case lock in PostgreSQL`, async () => {
        const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
        const command = existingDraftCommand(operation, id);
        const before = await state(id), held = await gate('tax_filing_case', 'id', id);
        let intake, revocation;
        try {
          if (first === 'revoke') {
            revocation = await revoke(actor, id); const winnerPid = await blocked(revocation, held.pid);
            intake = runtime.observe(() => runtime.intakeRoute.POST(request(actor, operation, command)));
            await blocked(intake, winnerPid);
          } else {
            intake = runtime.observe(() => runtime.intakeRoute.POST(request(actor, operation, command)));
            const winnerPid = await blocked(intake, held.pid);
            revocation = await revoke(actor, id); await blocked(revocation, winnerPid);
          }
          await held.close();
          await routedOutcome(intake, first === 'intake' ? 200 : 403);
          assert.equal((await revocation.done).ok, true);
        } finally { await held.close(); await Promise.allSettled([intake?.done, revocation?.done]); }
        await api(actor, operation, command, 403, 'FORBIDDEN');
        const after = await state(id);
        if (operation !== 'save' || first === 'revoke') assert.deepEqual(after, before);
        else { assert.equal(after.intake.revision, 2); assert.equal(after.commands, before.commands + 1); assert.equal(after.audits, before.audits + 1); }
      });
    }
    for (const operation of ['read', 'open', 'save']) for (const first of ['revoke', 'intake']) {
      await t.test(`native session race ${operation}: ${first} wins the actor/session lock in PostgreSQL`, async () => {
        const actor = await person(), id = (await create(actor)).intake.taxFilingCaseId;
        const command = existingDraftCommand(operation, id);
        const before = await state(id), held = first === 'revoke'
          ? await gate('session', 'id', actor.sessionId) : await gate('tax_filing_case', 'id', id);
        let intake, revocation;
        try {
          if (first === 'revoke') {
            revocation = runtime.observe(() => runtime.native('revoke-session', actor)); const winnerPid = await blocked(revocation, held.pid);
            intake = runtime.observe(() => runtime.intakeRoute.POST(request(actor, operation, command)));
            await blocked(intake, winnerPid);
          } else {
            intake = runtime.observe(() => runtime.intakeRoute.POST(request(actor, operation, command)));
            const winnerPid = await blocked(intake, held.pid);
            revocation = runtime.observe(() => runtime.native('revoke-session', actor)); await blocked(revocation, winnerPid);
          }
          await held.close();
          await routedOutcome(intake, first === 'intake' ? 200 : 401);
          const outcome = await revocation.done; assert.equal(outcome.ok, true); assert.equal(outcome.value.status, 200);
        } finally { await held.close(); await Promise.allSettled([intake?.done, revocation?.done]); }
        await api(actor, operation, command, 401, 'UNAUTHORIZED');
        const after = await state(id);
        if (operation !== 'save' || first === 'revoke') assert.deepEqual(after, before);
        else { assert.equal(after.intake.revision, 2); assert.equal(after.commands, before.commands + 1); assert.equal(after.audits, before.audits + 1); }
      });
    }
    await t.test('restricted runtime has no operator, DDL, role, membership or history rewrite authority', async () => {
      const flags = (await pool.query(`SELECT rolsuper,rolcreatedb,rolcreaterole,rolinherit,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=current_user`)).rows[0];
      assert.ok(Object.values(flags).every(value => value === false));
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=current_user)')).rows[0].n, 0);
      for (const statement of [
        'CREATE TABLE forbidden_intake_table(id integer)', 'CREATE ROLE forbidden_intake_role',
        'UPDATE staff_access SET can_manage_support=true WHERE false',
        "INSERT INTO staff_workspace_membership(user_id,role,state) VALUES('forged','admin','active')",
        'UPDATE tax_filing_case_client_access SET revision=revision+1 WHERE false',
        'SELECT * FROM tax_filing_case_client_access WHERE false FOR SHARE',
        'UPDATE tax_filing_case_intake_command SET result_revision=result_revision WHERE false',
        'DELETE FROM tax_filing_case_intake_command WHERE false', 'UPDATE audit_event SET action=action WHERE false',
        'DELETE FROM audit_event WHERE false', 'TRUNCATE tax_filing_case_intake',
        'UPDATE tax_filing_case_intake SET created_at=created_at WHERE false',
      ]) await assert.rejects(() => pool.query(statement), error => error.code === '42501');
      assert.equal((await pool.query("SELECT has_database_privilege(current_user,current_database(),'CREATE') AS allowed")).rows[0].allowed, false);
      assert.equal((await pool.query("SELECT has_schema_privilege(current_user,'public','CREATE') AS allowed")).rows[0].allowed, false);
    });
  });
}

async function runAccountBrowser(args, startWorkspaceHost) {
  const { Browser, Page } = await import('../../../../docs/skills/taste/skills/taste-skill/scripts/lib/cdp.mjs');

  const app = fileURLToPath(new URL('../../', import.meta.url));
  const repository = path.resolve(app, '../..');
  const fixtureFile = fileURLToPath(new URL('./client-account-fixture.tsx', import.meta.url));
  const outputRoot = path.join(repository, 'docs/output/.tmp/account-browser');
  const { AbortSignal, Buffer, fetch } = globalThis;
  const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const secondCaseId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const otherViewerCaseId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const exactIntakePath = id => `/dashboard/tax-filing-cases/${id}/intake`;
  const exactConversationPath = id => `/dashboard/tax-filing-cases/${id}/conversation`;
  const conversationPath = exactConversationPath(caseId);
  const legacyConversationPath = `/account/tax-filing-cases/${caseId}/conversation`;
  const signInId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const freshSignInId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc';
  const intakeViewers = {
    'synthetic-client-a': 'client@example.invalid',
    'synthetic-client-b': 'other-client@example.invalid',
  };
  const fixturePassword = 'Synthetic-Account-Fixture-Only-18!';
  const fixtureTotp = '123456';
  const fixtureRecoveryCodesVersion = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const passwordResetPath = '/api/auth/request-password-reset';
  const passwordResetRow = '[data-account-password-reset]';
  const passwordResetTrigger = `${passwordResetRow} button[aria-expanded][aria-controls]`;
  const passwordResetSubmit = `${passwordResetRow} form button[type="submit"]`;
  const passwordResetDismiss = `${passwordResetRow} button[type="button"]:not([aria-controls])`;
  const requestRevision = number => `cccccccc-cccc-4ccc-8ccc-${String(number).padStart(12, '0')}`;
  const sourceFolders = ['src/features/client-account', 'src/features/account-settings', 'src/features/staff-session',
    'src/features/client-dashboard', 'src/features/client-identity',
    'src/features/authentication', 'src/components/controls', 'src/components/branding', 'src/components/theme',
    'src/components/navigation', 'src/localization', 'message-catalogs/account', 'message-catalogs/authentication',
    'message-catalogs/dashboard', 'message-catalogs/client-identity'];
  const readJson = async name => JSON.parse(await readFile(path.join(app, name), 'utf8'));
  const catalog = {};
  for (const locale of ['en', 'sw']) catalog[locale] = {
    overview: await readJson(`message-catalogs/account/overview/${locale}.json`),
    settings: await readJson(`message-catalogs/account/settings/${locale}.json`),
    intake: await readJson(`message-catalogs/account/intake/${locale}.json`),
    dashboard: await readJson(`message-catalogs/dashboard/${locale}.json`),
    conversation: await readJson(`message-catalogs/tax-filing-cases/client-conversation/${locale}.json`),
    identity: await readJson(`message-catalogs/client-identity/${locale}.json`),
  };

  async function hashes() {
    const names = ['src/app/globals.css', 'message-catalogs/en.json', 'message-catalogs/sw.json',
      'src/app/[locale]/(client)/account/intake/page.tsx',
      'src/app/[locale]/(client)/account/tax-filing-cases/[caseId]/conversation/page.tsx',
      'src/app/[locale]/(client)/dashboard/intake/page.tsx',
      'src/app/[locale]/(client)/dashboard/tax-filing-cases/[caseId]/conversation/page.tsx',
      'src/app/[locale]/(client)/dashboard/tax-filing-cases/[caseId]/intake/page.tsx',
      'message-catalogs/tax-filing-cases/client-conversation/en.json',
      'message-catalogs/tax-filing-cases/client-conversation/sw.json',
      'src/features/tax-filing-cases/client-conversation-link.tsx',
      'src/features/tax-filing-cases/client-routes.ts', 'src/features/tax-filing-cases/client-conversation.css',
      'src/features/tax-filing-cases/client-conversation.tsx', 'src/lib/route-identifiers.ts',
      'tests/browser/client-account-fixture.tsx', 'tests/browser/account.test.mjs',
      'tests/browser/auth-session-fixture.tsx', 'tests/browser/workspace-host.mjs'];
    for (const folder of sourceFolders) for (const name of await readdir(path.join(app, folder), { recursive: true })) {
      if (/\.(?:tsx?|json|css)$/.test(name)) names.push(path.join(folder, name));
    }
    return Object.fromEntries(await Promise.all(names.map(async name => [name,
      createHash('sha256').update(await readFile(path.join(app, name))).digest('hex')])));
  }

  async function prepare({ temporaryDirectory, appDirectory, publicOrigin }, useRecoverySignIn) {
    await symlink(path.join(app, 'public'), path.join(temporaryDirectory, 'public'), 'dir');
    const client = path.join(appDirectory, '[locale]', '(client)');
    const account = path.join(client, 'account');
    const dashboard = path.join(client, 'dashboard');
    const intakeFolders = [path.join(dashboard, 'intake'), path.join(dashboard, 'tax-filing-cases', '[caseId]', 'intake')];
    await Promise.all([path.join(account, 'intake'), ...intakeFolders].map(folder => mkdir(folder, { recursive: true })));
    const conversation = path.join(dashboard, 'tax-filing-cases', '[caseId]', 'conversation');
    await mkdir(conversation);
    const casePage = path.join(app, 'src/app/[locale]/(client)/dashboard/tax-filing-cases/[caseId]/conversation/page.tsx');
    await writeFile(path.join(conversation, 'page.tsx'), `export {default,generateMetadata,viewport} from ${JSON.stringify(casePage)};\n`);
    if (useRecoverySignIn) {
      const legacy = path.join(account, 'tax-filing-cases', '[caseId]', 'conversation');
      await mkdir(legacy, { recursive: true });
      const legacyPage = path.join(app, 'src/app/[locale]/(client)/account/tax-filing-cases/[caseId]/conversation/page.tsx');
      await writeFile(path.join(legacy, 'page.tsx'), `export {default} from ${JSON.stringify(legacyPage)};\n`);
    }
    const fixtureImport = JSON.stringify(fixtureFile);
    const source = name => JSON.stringify(path.join(app, 'src', name));
    // The locale is a root parameter in the real application. Remove only the
    // launcher's generated temporary entry so this fixture has the same lifetime.
    await rm(path.join(appDirectory, 'layout.tsx'));
    await rm(path.join(appDirectory, 'page.tsx'));
    await writeFile(path.join(appDirectory, '[locale]', 'layout.tsx'), `import type { ReactNode } from 'react';
import localFont from 'next/font/local';
import '../review.css';
const outfit = localFont({ src: '../outfit.woff2', weight: '100 900', style: 'normal', display: 'swap', variable: '--font-jambo-finance-sans' });
export const metadata = { title: 'Synthetic client account review', robots: { index: false, follow: false } };
export default async function Layout({ children, params }: { children: ReactNode; params: Promise<{locale?:string}> }) {
  const { locale } = await params;
  return <html lang={locale === 'sw' ? 'sw-TZ' : 'en'} className={outfit.variable} data-theme='light' suppressHydrationWarning><body>{children}</body></html>;
}
`);
    await writeFile(path.join(client, 'layout.tsx'), `import type { ReactNode } from 'react';
import { notFound } from 'next/navigation';
import { ClientAccountFixtureLayout } from ${fixtureImport};
import { getAuthenticationMessages } from ${source('features/authentication/messages')};
async function selected(params: Promise<{locale:string}>) { const {locale}=await params; if(locale!=='en'&&locale!=='sw') notFound(); return locale; }
export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:string}>}) {
  const locale=await selected(params);
  return <ClientAccountFixtureLayout locale={locale} origin=${JSON.stringify(publicOrigin)} authenticationMessages={await getAuthenticationMessages(locale)}>{children}</ClientAccountFixtureLayout>;
}
`);
    await writeFile(path.join(account, 'page.tsx'), `import { notFound } from 'next/navigation';
import { clientAccountLabels } from ${source('features/client-account/labels')};
async function selected(params: Promise<{locale:string}>) { const {locale}=await params; if(locale!=='en'&&locale!=='sw') notFound(); return locale; }
export async function generateMetadata({params}:{params:Promise<{locale:string}>}) { const locale=await selected(params); return {...clientAccountLabels[locale].Metadata, robots:{index:false,follow:false}}; }
export { ClientAccountHome as default } from ${source('features/client-account/home')};
`);
    await writeFile(path.join(client, 'dashboard', 'page.tsx'),
      `export { ClientDashboard as default } from ${source('features/client-dashboard/dashboard')};\n`);
    await writeFile(path.join(account, 'intake', 'page.tsx'), `import { redirect } from 'next/navigation';
import { clientIntakePath } from ${source('features/tax-filing-cases/client-routes')};
export default async function LegacyIntake({params}:{params:Promise<{locale:string}>}){
  redirect('/'+(await params).locale+clientIntakePath);
}
`);
    const fixtureIntake = `import { notFound } from 'next/navigation';
import { ClientIntakePage } from ${source('features/client-account/intake-page')};
import { intakeLabels } from ${source('features/client-account/labels')};
export async function generateMetadata({params}:{params:Promise<{locale:string}>}) { const {locale}=await params; if(locale!=='en'&&locale!=='sw') notFound(); return {...intakeLabels[locale].Metadata, robots:{index:false,follow:false}}; }
export default async function Page({searchParams}:{searchParams:Promise<{identityReview?:string}>}){
  return <ClientIntakePage showIdentityReview={(await searchParams).identityReview === 'preview'} />;
}
`;
    await Promise.all(intakeFolders.map(folder => writeFile(path.join(folder, 'page.tsx'), fixtureIntake)));
    for (const destination of ['sign-in', 'forgot-password']) {
      if (destination === 'sign-in' && useRecoverySignIn) continue;
      const folder = path.join(appDirectory, '[locale]', destination);
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, 'page.tsx'), `import { SyntheticDestination } from ${fixtureImport};
export default function Page(){return <SyntheticDestination destination=${JSON.stringify(destination)} />;}
`);
    }
    if (useRecoverySignIn) {
      const auth = path.join(appDirectory, '[locale]', '(authentication)');
      await mkdir(auth);
      await writeFile(path.join(auth, 'layout.tsx'), `import {Suspense,type ReactNode} from 'react';
import {AuthSessionRoot,AuthSessionAuthentication} from ${JSON.stringify(path.join(app, 'tests/browser/auth-session-fixture.tsx'))};
import {getNotificationMessages} from ${source('features/notifications/messages')};
export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:'en'|'sw'}>}){
  const {locale}=await params;const notifications=await getNotificationMessages(locale);
  return <Suspense><AuthSessionRoot locale={locale} notifications={notifications}><AuthSessionAuthentication
    origin=${JSON.stringify(publicOrigin)} locale={locale} notifications={notifications}>{children}
  </AuthSessionAuthentication></AuthSessionRoot></Suspense>;
}
`);
      for (const destination of ['sign-in', 'challenge']) {
        const folder = path.join(auth, destination);
        await mkdir(folder);
        await writeFile(path.join(folder, 'page.tsx'), `import {AuthenticationRouteContent} from ${source('features/authentication/route-content')};
import {getAuthenticationMessages} from ${source('features/authentication/messages')};
export default async function Page({params}:{params:Promise<{locale:'en'|'sw'}>}){
  const {locale}=await params;return <AuthenticationRouteContent locale={locale} messages={await getAuthenticationMessages(locale)}/>;
}`);
      }
    }
    await writeFile(path.join(appDirectory, '[locale]', 'page.tsx'), `import { SyntheticDestination } from ${fixtureImport};
export default function Page(){return <SyntheticDestination destination='public-home' />;}
`);
    const css = await readFile(path.join(appDirectory, 'review.css'), 'utf8');
    const sources = ['client-account', 'account-settings', 'client-dashboard', 'client-identity'];
    await writeFile(path.join(appDirectory, 'review.css'), css + '\n' + sources.map(name =>
      `@source ${JSON.stringify(path.join(app, 'src/features', name))};\n`).join(''));
  }

  function backend({ recoverySignIn = false } = {}) {
    const started = Date.now();
    const state = { viewer: 'synthetic-client-a', email: 'client@example.invalid', policy: 'client', active: true, locked: false, lastActivity: started,
      policyRevision: 1, draft: true, extraDraft: false, revision: 0, answers: { filingStatus: null, residenceState: null, dependentCount: null },
      nextCreate: 'normal', nextSave: 'normal', nextSignOut: 'normal', failNextStatus: false, denyStatus: false, identitySchemaAvailable: true,
      dialogDecision: false, profileGate: null, dashboardGate: null, activityGate: null, passkeysGate: null,
      draftOpenGate: null, saveGate: null, identityGate: null, passwordResetGate: null,
      passwordResetResponse: { status: 200, value: { status: true } }, expired: null,
      nativeSession: 'synthetic-native-session', signInId, pendingViewer: null, conversationMessageCount: 24 };
    const calls = [], activityBodies = [], createBodies = [], saveBodies = [], conversationReads = [], passwordResetRequests = [], receipts = new Map();
    const intake = (taxFilingCaseId = caseId) => {
      const record = taxFilingCaseId === otherViewerCaseId || recoverySignIn && taxFilingCaseId === caseId
        ? { revision: 0, answers: { filingStatus: null, residenceState: null, dependentCount: null } } : state;
      return { taxFilingCaseId, taxYear: 2026, revision: record.revision,
        answers: { ...record.answers }, updatedAt: new Date(started + record.revision * 1000).toISOString() };
    };
    function policy() {
      if (!state.active) return { state: 'signed-out', policy: state.policy, reason: 'SESSION_REQUIRED',
        signInId: null, revision: null, serverNow: null, warningAt: null, idleExpiresAt: null, absoluteExpiresAt: null };
      const idle = state.lastActivity + (state.policy === 'staff' ? 300_000 : 900_000);
      const status = state.expired === 'SESSION_ABSOLUTE_EXPIRED' ? 'reauthentication-required' : state.locked || state.expired ? 'locked' : 'active';
      return { state: status, policy: state.policy, reason: state.expired ?? (state.locked ? 'SESSION_LOCKED' : null),
        signInId: state.signInId, revision: requestRevision(state.policyRevision), serverNow: new Date().toISOString(),
        warningAt: new Date(idle - 60_000).toISOString(), idleExpiresAt: new Date(idle).toISOString(),
        absoluteExpiresAt: new Date(started + 28_800_000).toISOString() };
    }
    function profile(session = policy()) {
      return { viewer: { userId: state.viewer, sessionId: state.nativeSession },
        account: { id: state.viewer, name: 'Amina Example', email: state.email, emailVerified: true },
        security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: true }, session };
    }
    function drafts() {
      if (state.viewer === 'synthetic-client-b') {
        const { taxFilingCaseId, taxYear, revision, updatedAt } = intake(otherViewerCaseId);
        return [{ taxFilingCaseId, taxYear, revision, updatedAt }];
      }
      if (!state.draft) return [];
      return (state.extraDraft ? [caseId, secondCaseId] : [caseId]).map(taxFilingCaseId => ({ taxFilingCaseId, taxYear: 2026,
        revision: state.revision, updatedAt: intake().updatedAt }));
    }
    function openDraft({ exactTaxFilingCaseId, preferredTaxFilingCaseId }) {
      const currentDrafts = drafts();
      const preferred = currentDrafts.find(draft => draft.taxFilingCaseId === preferredTaxFilingCaseId);
      const selected = exactTaxFilingCaseId ?? preferred?.taxFilingCaseId
        ?? (currentDrafts.length === 1 ? currentDrafts[0].taxFilingCaseId : null);
      if (!selected) return { viewerUserId: state.viewer, kind: 'chooser', drafts: currentDrafts };
      if (!currentDrafts.some(draft => draft.taxFilingCaseId === selected)) return { kind: 'unavailable', code: 'FORBIDDEN' };
      return { viewerUserId: state.viewer, intake: intake(selected), kind: 'selected' };
    }
    async function handle(request) {
      const url = new URL(request.url);
      const input = request.postData ? JSON.parse(request.postData) : null;
      calls.push({ path: url.pathname, method: request.method, operation: input?.operation ?? null });
      const reply = (value, status = 200) => ({ value, status });
      if (recoverySignIn && url.pathname === '/api/auth/sign-in/email') {
        const viewer = Object.keys(intakeViewers).find(id => intakeViewers[id] === input.email);
        assert.ok(viewer && input.password === fixturePassword, 'Use only the registered synthetic sign-in inputs.');
        state.pendingViewer = viewer;
        state.active = false;
        return reply({ twoFactorRedirect: true });
      }
      if (recoverySignIn && url.pathname === '/api/auth/two-factor/verify-totp') {
        assert.ok(state.pendingViewer && input.code === fixtureTotp && input.trustDevice === false, 'Require the simulated authenticator challenge.');
        state.viewer = state.pendingViewer;
        state.email = intakeViewers[state.viewer];
        state.pendingViewer = null;
        state.active = true;
        state.expired = null;
        state.locked = false;
        state.nativeSession = 'synthetic-fresh-session';
        state.signInId = freshSignInId;
        state.lastActivity = Date.now();
        return reply({ status: true });
      }
      if (recoverySignIn && ['/api/onboarding/status', '/api/auth/get-session'].includes(url.pathname)) {
        const account = state.active && !state.expired ? profile().account : null;
        const session = { id: state.nativeSession, factorMethod: 'totp' };
        if (url.pathname === '/api/auth/get-session') return reply(account ? { user: account, session } : null);
        return reply(account ? { state: 'authenticated', account, session, authenticator: 'verified',
          recoveryCodesVersion: fixtureRecoveryCodesVersion, recoveryCodesAcknowledgedVersion: fixtureRecoveryCodesVersion,
          hasPasskey: false, setupComplete: true } : { state: 'signed-out' });
      }
      if (url.pathname === passwordResetPath) {
        assert.equal(request.method, 'POST');
        const locale = Object.entries(request.headers).find(([name]) => name.toLowerCase() === 'x-jambo-finance-locale')?.[1];
        passwordResetRequests.push({ body: input, locale });
        const { passwordResetGate, passwordResetResponse } = state;
        if (passwordResetGate) await passwordResetGate.promise;
        return passwordResetResponse;
      }
      if (url.pathname === '/api/account/session/status') {
        if (state.denyStatus) return reply({ code: 'FORBIDDEN' }, 403);
        if (state.failNextStatus) {
          state.failNextStatus = false;
          return reply({ code: 'SESSION_UNAVAILABLE' }, 503);
        }
        return reply(policy());
      }
      if (url.pathname === '/api/account/session/activity') {
        activityBodies.push(input);
        if (state.activityGate) await state.activityGate.promise;
        state.lastActivity = Date.now(); state.policyRevision++;
        return reply(policy());
      }
      if (url.pathname === '/api/account/session/lock') { state.locked = true; state.policyRevision++; return reply(policy()); }
      if (url.pathname === '/api/auth/sign-out') {
        if (state.nextSignOut === 'unconfirmed') return reply({ code: 'REQUEST_UNCONFIRMED' }, 503);
        state.active = false; return reply({ success: true });
      }
      if (url.pathname === '/api/account/intake' && input.operation === 'admit') {
        if (recoverySignIn) calls.at(-1).admission = input.input;
        if (state.draftOpenGate) await state.draftOpenGate.promise;
        const session = policy();
        if (session.state !== 'active') return reply({ data: { session, profile: null, draft: null } });
        const { expectedViewerUserId, open } = input.input;
        return reply({ data: { session, profile: profile(session),
          draft: openDraft(!expectedViewerUserId || state.viewer === expectedViewerUserId ? open : {}) } });
      }
      if (!state.active || state.locked || state.expired) return reply({ code: 'UNAUTHORIZED' }, 401);
      if (url.pathname === '/api/account/profile') {
        if (state.profileGate) await state.profileGate.promise;
        return reply(profile());
      }
      if (url.pathname === '/api/account/dashboard' && request.method === 'GET') {
        if (state.dashboardGate) await state.dashboardGate.promise;
        const session = policy();
        const answeredCount = Object.values(state.answers).filter(answer => answer !== null).length;
        const summary = { viewerUserId: state.viewer, drafts: drafts().map(draft => ({ ...draft,
          answeredCount: recoverySignIn && draft.taxFilingCaseId !== secondCaseId ? 0 : answeredCount })) };
        return reply({ session, profile: profile(session), drafts: summary, staffAccess: false });
      }
      if (url.pathname === '/api/account/passkeys' && request.method === 'GET') {
        if (state.passkeysGate) await state.passkeysGate.promise;
        return reply({ viewer: { userId: state.viewer, sessionId: state.nativeSession }, nextCursor: null,
          passkeys: [{ id: 'synthetic-key', name: 'Example passkey', createdAt: null }] });
      }
      if (url.pathname === '/api/account/identity-review' && request.method === 'GET') {
        const taxFilingCaseId = url.searchParams.get('taxFilingCaseId');
        assert.ok(drafts().some(draft => draft.taxFilingCaseId === taxFilingCaseId));
        if (state.identityGate) await state.identityGate.promise;
        if (!state.identitySchemaAvailable) return reply({ code: 'IDENTITY_UNAVAILABLE' }, 503);
        return reply({ data: { viewerUserId: state.viewer, taxFilingCaseId, taxYear: 2026, subjectId: null, inputRevision: 0,
          state: 'not-submitted', submission: null, collectionEnabled: false, taxDocumentUploadEnabled: false } });
      }
      if (url.pathname === '/api/tax-filing-cases/conversation' && input.operation === 'read') {
        const { taxFilingCaseId } = input.input;
        assert.equal(input.input.expectedViewerUserId, state.viewer);
        assert.equal(input.input.expectedViewerSessionId, state.nativeSession);
        conversationReads.push(taxFilingCaseId);
        if (recoverySignIn && !drafts().some(draft => draft.taxFilingCaseId === taxFilingCaseId)) {
          return reply({ code: 'TAX_FILING_CASE_ACCESS_DENIED' }, 403);
        }
        assert.ok(drafts().some(draft => draft.taxFilingCaseId === taxFilingCaseId));
        return reply({ viewerUserId: state.viewer, viewerSessionId: state.nativeSession,
          workspace: { taxFilingCase: { id: taxFilingCaseId, taxYear: 2026, workflowState: 'DRAFT', revision: 1 },
            membershipRevision: 1, nextAfter: null,
            messages: Array.from({ length: state.conversationMessageCount }, (_, index) => ({
              id: requestRevision(index + 1), number: String(index + 1), authorUserId: state.viewer,
              authorName: 'Amina Example', body: `Synthetic conversation message ${index + 1}.`,
              createdAt: '2026-11-13T12:00:00.000Z',
            })) } });
      }
      if (url.pathname !== '/api/account/intake') return reply({ code: 'FIXTURE_CLOSED' }, 503);
      const envelope = (taxFilingCaseId = caseId) => ({ data: { viewerUserId: state.viewer, intake: intake(taxFilingCaseId) } });
      if (input.operation === 'list') return reply({ data: { viewerUserId: state.viewer, drafts: drafts() } });
      if (input.operation === 'open') {
        if (state.draftOpenGate) await state.draftOpenGate.promise;
        if (!state.active || state.locked) return reply({ code: 'UNAUTHORIZED' }, 401);
        const draft = openDraft(input.input);
        return draft.kind === 'unavailable' ? reply({ code: draft.code }, 403) : reply({ data: draft });
      }
      if (input.operation === 'read') {
        assert.ok(drafts().some(draft => draft.taxFilingCaseId === input.input.taxFilingCaseId));
        return reply(envelope(input.input.taxFilingCaseId));
      }
      if (input.operation === 'create-or-resume') {
        if (state.extraDraft) return reply({ code: 'INTAKE_SELECTION_REQUIRED' }, 409);
        createBodies.push(request.postData);
        state.draft = true;
        if (state.nextCreate === 'commit-unconfirmed') { state.nextCreate = 'normal'; return { fail: true }; }
        return reply(envelope());
      }
      assert.equal(input.operation, 'save'); saveBodies.push(request.postData);
      if (state.saveGate) await state.saveGate.promise;
      const fingerprint = JSON.stringify(input.input), prior = receipts.get(input.input.requestId);
      if (prior) return prior.fingerprint === fingerprint ? reply(prior.result) : reply({ code: 'REQUEST_KEY_REUSED' }, 409);
      if (state.nextSave === 'conflict') {
        state.nextSave = 'normal'; state.revision++; state.answers = { ...state.answers, dependentCount: 4 };
        return reply({ code: 'INTAKE_CHANGED' }, 409);
      }
      if (input.input.expectedRevision !== state.revision) return reply({ code: 'INTAKE_CHANGED' }, 409);
      state.revision++; state.answers = { ...input.input.answers };
      const result = envelope(input.input.taxFilingCaseId); receipts.set(input.input.requestId, { fingerprint, result });
      if (state.nextSave === 'commit-unconfirmed') { state.nextSave = 'normal'; return { fail: true }; }
      return reply(result);
    }
    return { state, calls, activityBodies, createBodies, saveBodies, conversationReads, passwordResetRequests, handle };
  }

  async function waitFor(page, fn, argument, timeout = 15_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await page.eval(fn, argument)) return;
      await delay(60);
    }
    const observed = await page.eval(() => ({ path: location.pathname, visibility: document.visibilityState,
      content: document.querySelector('main')?.innerText.slice(0, 600) }));
    throw new Error(`Browser condition timed out: ${fn.toString().slice(0, 100)}\n${JSON.stringify(observed)}`);
  }
  async function click(page, selector) {
    const box = await page.eval(selector => { const node = document.querySelector(selector); if (!node || node.disabled) return null;
      node.scrollIntoView({ block: 'center' }); const rect = node.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }; }, selector);
    assert.ok(box, `Clickable source element: ${selector}`);
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...box });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...box });
  }
  async function clickText(page, text) {
    const selector = await page.eval(text => {
      const nodes = [...document.querySelectorAll('button,a')];
      const node = nodes.find(node => node.textContent.trim() === text && node.getClientRects().length && !node.disabled);
      if (!node) return null; node.dataset.fixtureClick = 'target'; return '[data-fixture-click="target"]';
    }, text);
    assert.ok(selector, `Rendered action: ${text}`);
    try { await click(page, selector); }
    finally { await page.eval(() => document.querySelectorAll('[data-fixture-click]').forEach(node => node.removeAttribute('data-fixture-click'))); }
  }
  async function typeNumber(page, value) {
    await click(page, '#intake-dependents');
    await page.eval(() => document.querySelector('#intake-dependents').select());
    await page.send('Input.insertText', { text: String(value) });
    await waitFor(page, value => document.querySelector('#intake-dependents')?.value === String(value), value);
  }
  async function choose(page, selector, value, expected = value) {
    // Headless macOS native-select key handling is not reliable here. Exercise
    // the real React change handler explicitly; this is not a native-keyboard claim.
    assert.equal(await page.eval(({ selector, value }) => {
      const node = document.querySelector(selector);
      if (!node || ![...node.options].some(option => option.value === value)) return false;
      node.focus(); node.value = value; node.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, { selector, value }), true);
    try {
      await waitFor(page, ({ selector, value }) => document.querySelector(selector)?.value === value, { selector, value: expected });
    } catch (error) {
      const actual = await page.eval(selector => ({ value: document.querySelector(selector)?.value,
        active: document.activeElement?.outerHTML, excerpt: document.body.innerText.slice(-1200) }), selector);
      throw new Error(`Select ${selector}: expected ${expected}, observed ${JSON.stringify(actual)}; ${error.message}`, { cause: error });
    }
  }
  function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

  async function setVisibility(page, visibility) {
    await page.eval(visibility => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
      document.dispatchEvent(new Event('visibilitychange'));
    }, visibility);
  }

  function accessSkeleton(page, screen, protectedSelector, locale) {
    const { intake } = catalog[locale];
    const retiredNotices = locale === 'sw'
      ? ['Tunakagua ufikiaji wa akaunti…', 'Tunakagua kama unaweza kufikia akaunti…',
        'Tunakagua kama unaweza kufikia sehemu hii…', 'Tunafungua muhtasari wako…', 'Subiri kidogo…']
      : ['Checking account access…', 'Checking your access…', 'Loading your account…', 'Loading your dashboard…'];
    return waitFor(page, ({ screen, protectedSelector, notices }) => {
      const skeleton = document.querySelector(`[data-account-skeleton="${screen}"]`);
      const visibleNotice = [...document.querySelectorAll('main :is(h1, h2, p, [role="status"])')].some(node =>
        notices.includes(node.textContent.trim()) && !node.closest('.sr-only,[hidden]') && node.getClientRects().length);
      return Boolean(skeleton?.getBoundingClientRect().height)
        && skeleton.closest('.account-content')?.getAttribute('aria-busy') === 'true'
        && !document.querySelector(protectedSelector) && !visibleNotice;
    }, { screen, protectedSelector,
      notices: [...retiredNotices, intake.loading] });
  }

  async function accessGeometry(page, selectors) {
    return page.eval(async selectors => {
      await document.fonts.ready;
      await new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
      const boxes = Object.fromEntries(selectors.map(selector => {
        const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
        return [selector, [x, y + window.scrollY, width, height].map(value => Math.round(value))];
      }));
      return { scroll: Math.round(window.scrollY), boxes };
    }, selectors);
  }

  async function recordLayoutShifts(page, includeRecentInput = false) {
    assert.equal(await page.eval(includeRecentInput => {
      if (!window.PerformanceObserver.supportedEntryTypes.includes('layout-shift')) return false;
      const shifts = [];
      const record = entries => shifts.push(...entries.filter(entry => includeRecentInput || !entry.hadRecentInput).map(entry => entry.value));
      const observer = new window.PerformanceObserver(list => record(list.getEntries()));
      observer.observe({ type: 'layout-shift' });
      window.fixtureLayoutShifts = () => {
        record(observer.takeRecords()); observer.disconnect(); return shifts;
      };
      return true;
    }, includeRecentInput), true, 'The browser can record layout shifts.');
  }

  async function layoutShifts(page) {
    return page.eval(() => window.fixtureLayoutShifts());
  }

  async function run({ publicOrigin, child }, selection) {
    await mkdir(outputRoot, { recursive: true });
    const output = await mkdtemp(path.join(outputRoot, 'run-'));
    process.stdout.write(`Account browser evidence: ${output}\n`);
    const before = await hashes();
    const recoverySignIn = selection === 'intake-recovery';
    const receipt = { selection, scope: 'Actual Dashboard, Account and Intake UI with a shared layout and fictional HTTP responses.',
      limits: ['No real Auth, credentials, account, database, provider, mail or migration.',
        recoverySignIn ? 'Actual routed sign-in and authenticator forms use synthetic HTTP responses. No native cookie or database proof.'
          : 'Sign-in/password-reset destinations are route markers, not native ceremony evidence.',
        'Dashboard, Account access layout and Intake use actual Chromium tab visibility. Other focus and select changes can be synthetic.',
        'Tab-return shifts are measured before departure. Entry and renewal measure the held UI to its reveal. No physical-device, passkey, assistive-technology or native-language acceptance.'],
      node: process.version, startedAt: new Date().toISOString(), sourceHashes: before, screenshots: [], flows: [],
      dialogs: [], canceledRequests: [], externalRequests: [], errors: [] };
    let browser;
    async function coverPage(page, selector) {
      const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', newWindow: false, background: false });
      const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
      const covering = new Page(browser, targetId, sessionId);
      try {
        await covering.send('Page.bringToFront');
        await waitFor(page, selector => document.visibilityState === 'hidden' && !document.querySelector(selector), selector);
        return covering;
      } catch (error) { await covering.close(); throw error; }
    }
    async function captureAccess(page, name) {
      const file = name + '.png';
      await page.screenshot({ path: path.join(output, file), format: 'png' });
      receipt.screenshots.push({ file });
    }
    async function scenario(theme = 'light', width = 1440, height = 900) {
      const model = backend({ recoverySignIn });
      const page = await browser.newPage({ width, height });
      await page.send('Page.bringToFront');
      const send = page.send.bind(page);
      page.send = (method, parameters = {}, timeout) => send(method, method === 'Page.handleJavaScriptDialog'
        ? { ...parameters, accept: model.state.dialogDecision } : parameters, timeout);
      const stopDialog = browser.on(page.sessionId, 'Page.javascriptDialogOpening', event => {
        receipt.dialogs.push({ type: event.type, message: event.message, accepted: model.state.dialogDecision });
      });
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('jambo-finance-theme',${JSON.stringify(theme)});` });
      await page.send('Network.enable');
      const canceled = new Set();
      const stopNetwork = browser.on(page.sessionId, 'Network.loadingFailed', event => {
        if (event.canceled) canceled.add(event.requestId);
      });
      await page.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      const stopFetch = browser.on(page.sessionId, 'Fetch.requestPaused', event => {
        void (async () => {
          const url = new URL(event.request.url);
          if (url.origin !== publicOrigin) { receipt.externalRequests.push({ origin: url.origin });
            await page.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }); return; }
          if (!url.pathname.startsWith('/api/')) { await page.send('Fetch.continueRequest', { requestId: event.requestId }); return; }
          const result = await model.handle(event.request);
          if (result.fail) { await page.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Failed' }); return; }
          await page.send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: result.status,
            responseHeaders: [{ name: 'content-type', value: 'application/json' }, { name: 'cache-control', value: 'private, no-store' },
              ...(result.headers ?? [])],
            body: Buffer.from(JSON.stringify(result.value)).toString('base64') });
        })().catch(async error => {
          // An Intake concealment can abort an intercepted request before the
          // synthetic handler replies. Match that cancellation to the same request.
          if (error.message === 'Invalid InterceptionId.' && event.networkId) {
            await delay(0);
            if (canceled.has(event.networkId)) {
              receipt.canceledRequests.push(new URL(event.request.url).pathname);
              return;
            }
          }
          receipt.errors.push({ kind: 'fixture-handler', message: error.message,
            method: event.request.method, path: new URL(event.request.url).pathname });
        });
      });
      async function goto(pathname) {
        await page.goto(publicOrigin + pathname, { settleMs: 100 });
        await waitFor(page, () => !!document.querySelector('#profile,.account-intake-form,.account-draft-list,.account-sheet>.account-access,[data-account-skeleton],[data-fixture-destination],.staff-session-panel,.client-dashboard,[data-conversation-slot]'));
      }
      return { page, model, goto, async close() { receipt.errors.push(...page.consoleErrors.map(message => ({ kind: 'page', message })));
        stopFetch(); stopDialog(); await page.close(); stopNetwork(); } };
    }

    async function completeRoutedSignIn(page, locale, viewer, { resume = null, next = null } = {}) {
      const atForm = (pathname, selector) => waitFor(page, ({ pathname, selector, resume, next }) => {
        const query = new URLSearchParams(location.search);
        const input = document.querySelector(selector);
        return location.pathname === pathname && query.get('resume') === resume && query.get('next') === next
          && !query.has('notice') && input !== null && !input.disabled;
      }, { pathname: `/${locale}/${pathname}`, selector, resume, next });
      const type = async (selector, value) => {
        await waitFor(page, selector => {
          const field = document.querySelector(selector);
          if (!field || field.disabled) return false;
          field.focus();
          field.select();
          return document.activeElement === field;
        }, selector);
        await page.send('Input.insertText', { text: value });
        assert.equal(await page.eval(({ selector, value }) => document.querySelector(selector)?.value === value,
          { selector, value }), true, `Synthetic input accepted: ${selector}`);
      };
      await atForm('sign-in', 'input[name="email"]');
      await type('input[name="email"]', intakeViewers[viewer]);
      await type('input[name="currentPassword"]', fixturePassword);
      await click(page, '.authentication-form button[type="submit"]');
      await atForm('challenge', 'input[name="signInCode"]');
      assert.equal(await page.eval(() => Boolean(document.querySelector('.account-intake-form,.client-conversation-composer textarea'))), false);
      await type('input[name="signInCode"]', fixtureTotp);
      await click(page, '.authentication-form button[type="submit"]');
    }

    async function caseLinkSignIn() {
      for (const [locale, viewer, sessionReason, policy] of [
        ['en', 'synthetic-client-a', 'SESSION_IDLE_EXPIRED', 'admin'],
        ['sw', 'synthetic-client-a', 'SESSION_ABSOLUTE_EXPIRED', 'client'],
        ['en', 'synthetic-client-b', 'SESSION_REQUIRED', 'client'],
        ['sw', 'synthetic-client-a', 'SESSION_LOCKED', 'admin'],
      ]) {
        const current = await scenario('light', 390, 844);
        const { page, model } = current;
        try {
          model.state.locked = sessionReason === 'SESSION_LOCKED';
          model.state.expired = sessionReason.endsWith('_EXPIRED') ? sessionReason : null;
          model.state.active = sessionReason !== 'SESSION_REQUIRED';
          model.state.policy = policy;
          const entry = model.state.locked ? conversationPath : legacyConversationPath;
          await page.goto(publicOrigin + `/${locale}${entry}`);
          if (model.state.locked) {
            await waitFor(page, () => Boolean(document.querySelector('.staff-session-actions button')));
            await click(page, '.staff-session-actions button');
          }
          await completeRoutedSignIn(page, locale, viewer, { next: conversationPath });
          const authorized = viewer === 'synthetic-client-a';
          const destination = `/${locale}${conversationPath}`;
          if (authorized) {
            await waitFor(page, destination => location.pathname === destination
              && document.querySelector('.client-conversation-messages')?.textContent.includes('Synthetic conversation message 1.')
              && Boolean(document.querySelector('.client-conversation-composer textarea')), destination);
          } else {
            await waitFor(page, destination => location.pathname === destination
              && Boolean(document.querySelector('.client-conversation-notice[role="alert"]')), destination);
            assert.equal(await page.eval(() => Boolean(document.querySelector('.client-conversation-messages,.client-conversation-composer textarea'))), false);
          }
          assert.deepEqual(model.conversationReads, [caseId]);
          assert.equal(await page.eval(() => sessionStorage.getItem('jambo-finance:client-session-recovery')), null);
          receipt.flows.push({ name: 'Protected Case link through routed sign-in', locale, sessionReason, policy, authorized });
        } finally { await current.close(); }
      }

      for (const viewer of Object.keys(intakeViewers)) {
        const current = await scenario('light', 390, 844);
        const { page, model } = current;
        const composer = '.client-conversation-composer textarea';
        let covering;
        try {
          await current.goto(`/en${conversationPath}`);
          await waitFor(page, selector => Boolean(document.querySelector(selector)), composer);
          covering = await coverPage(page, composer);
          model.state.expired = 'SESSION_IDLE_EXPIRED';
          await page.send('Page.bringToFront');
          const readsBeforeSignIn = model.conversationReads.length;
          await completeRoutedSignIn(page, 'en', viewer, { resume: '1' });
          const sameViewer = viewer === 'synthetic-client-a';
          if (sameViewer) {
            await waitFor(page, ({ pathname, composer }) => location.pathname === pathname
              && Boolean(document.querySelector(composer)), { pathname: `/en${conversationPath}`, composer });
            assert.deepEqual(model.conversationReads.slice(readsBeforeSignIn), [caseId]);
          } else {
            await waitFor(page, () => location.pathname === '/en/dashboard' && Boolean(document.querySelector('[data-dashboard-draft]')));
            assert.equal(await page.eval(selector => Boolean(document.querySelector(selector)), composer), false);
            assert.equal(model.conversationReads.length, readsBeforeSignIn);
          }
          assert.equal(await page.eval(() => sessionStorage.getItem('jambo-finance:client-session-recovery')), null);
          receipt.flows.push({ name: 'Previously admitted Case through same-tab recovery', sameViewer });
        } finally { await covering?.close(); await current.close(); }
      }
    }

    async function intakeRecovery() {
      const fields = '#intake-dependents';
      for (const [locale, viewer, expiry] of [
        ['en', 'synthetic-client-a', 'SESSION_IDLE_EXPIRED'],
        ['sw', 'synthetic-client-b', 'SESSION_ABSOLUTE_EXPIRED'],
      ]) {
        const current = await scenario('light', 390, 844);
        const { page, model } = current;
        let covering;
        try {
          model.state.extraDraft = true;
          await current.goto(`/${locale}/dashboard`);
          await waitFor(page, id => document.querySelectorAll('button[data-dashboard-draft]').length === 2
            && Boolean(document.querySelector(`button[data-dashboard-draft="${id}"]`)), secondCaseId);
          assert.equal(await page.eval(() => document.querySelector('button[data-dashboard-draft]').dataset.dashboardDraft), caseId);
          await click(page, `button[data-dashboard-draft="${secondCaseId}"]`);
          await waitFor(page, pathname => location.pathname === pathname && Boolean(document.querySelector('#intake-dependents')),
            `/${locale}${exactIntakePath(secondCaseId)}`);
          await choose(page, '#intake-filing-status', 'single');
          await choose(page, '#intake-residence-state', 'CA');
          await typeNumber(page, 2);
          model.state.nextSave = 'commit-unconfirmed';
          await clickText(page, catalog[locale].intake.save);
          await waitFor(page, message => document.querySelector('.account-status')?.textContent === message, catalog[locale].intake.saveUnconfirmed);
          assert.equal(await page.eval(saved => document.querySelector('.account-status')?.textContent === saved, catalog[locale].intake.saved), false);
          await click(page, '.account-intake-form .account-action-row button');
          await waitFor(page, message => document.querySelector('.account-status')?.textContent === message, catalog[locale].intake.saved);
          assert.equal(model.state.revision, 1);
          assert.equal(model.saveBodies.length, 2);
          assert.equal(model.saveBodies[0], model.saveBodies[1]);
          assert.equal(JSON.parse(model.saveBodies[0]).input.taxFilingCaseId, secondCaseId);

          covering = await coverPage(page, fields);
          model.state.expired = expiry;
          await page.send('Page.bringToFront');
          await waitFor(page, locale => location.pathname === `/${locale}/sign-in`
            && new URLSearchParams(location.search).get('resume') === '1'
            && Boolean(document.querySelector('input[name="email"]')), locale);
          const recovery = await page.eval(() => {
            const hint = JSON.parse(sessionStorage.getItem('jambo-finance:client-session-recovery'));
            return { hint, privateFields: Boolean(document.querySelector('.account-intake-form')),
              recoveryFlag: location.search, width: innerWidth };
          });
          assert.equal(recovery.width, 390);
          assert.equal(recovery.privateFields, false);
          assert.equal(recovery.recoveryFlag.includes(secondCaseId), false);
          assert.deepEqual(Object.keys(recovery.hint).sort(), ['draftId', 'expiresAt', 'pathname', 'state', 'viewerUserId']);
          assert.equal(recovery.hint.draftId, secondCaseId);
          assert.equal(recovery.hint.pathname, exactIntakePath(secondCaseId));
          assert.equal(recovery.hint.state, 'pending');
          const afterExpiry = model.calls.length;
          await completeRoutedSignIn(page, locale, viewer, { resume: '1' });
          if (viewer === 'synthetic-client-a') {
            await waitFor(page, pathname => location.pathname === pathname
              && document.querySelector('#intake-dependents')?.value === '2'
              && document.querySelector('#intake-filing-status')?.value === 'single'
              && document.querySelector('#intake-residence-state')?.value === 'CA', `/${locale}${exactIntakePath(secondCaseId)}`);
            assert.deepEqual(model.calls.slice(afterExpiry).filter(call => call.operation === 'admit').map(call => call.admission), [
              { open: { exactTaxFilingCaseId: secondCaseId }, expectedViewerUserId: viewer },
            ]);
          } else {
            await waitFor(page, ({ locale, id }) => location.pathname === `/${locale}/dashboard`
              && document.querySelector('button[data-dashboard-draft]')?.dataset.dashboardDraft === id,
            { locale, id: otherViewerCaseId });
            assert.equal(await page.eval(() => Boolean(document.querySelector('.account-intake-form'))), false);
            assert.equal(model.calls.slice(afterExpiry).some(call => call.operation === 'admit' || call.operation === 'read'), false);
          }
          assert.equal(await page.eval(() => sessionStorage.getItem('jambo-finance:client-session-recovery')), null);
          assert.equal(model.calls.some(call => call.operation === 'create-or-resume'), false);
          assert.equal(model.saveBodies.length, 2, 'Sign-in never replays Save.');
          assert.equal(model.state.revision, 1, 'Retry and sign-in do not add a write.');
          await captureAccess(page, `intake-recovery-${locale}`);
          receipt.flows.push({ name: 'Phone Intake save, expiry and routed sign-in', viewport: [390, 844], locale, expiry,
            exactOriginalCaseRestored: viewer === 'synthetic-client-a', unrelatedCaseHidden: viewer === 'synthetic-client-b',
            confirmedRevision: 1, exactRetry: true, recoveryCreates: 0, recoverySaves: 0 });
        } finally { await covering?.close(); await current.close(); }
      }
    }

    async function renderLayouts() {
      const phones = [[320, 568], [390, 844]];
      const viewports = selection === 'mobile' ? phones : [...phones, [320, 740], [768, 1024], [1440, 900]];
      for (const locale of ['en', 'sw']) for (const theme of ['light', 'dark']) {
        for (const [width, height] of viewports) {
          const current = await scenario(theme, width, height);
          try {
            for (const screen of ['account', 'intake']) {
              await current.goto(`/${locale}/account${screen === 'intake' ? '/intake' : ''}`);
              await waitFor(current.page, screen => screen === 'intake' ? !!document.querySelector('form.account-intake-form') : !!document.querySelector('#profile'), screen);
              await current.page.eval(async () => { await document.fonts.ready;
                await Promise.all([...document.images].map(image => image.decode().catch(() => {}))); });
              const metrics = await current.page.eval(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
                theme: document.documentElement.dataset.theme, lang: document.documentElement.lang,
                profileInputs: document.querySelectorAll('#profile input,#profile select,#profile textarea').length,
                storageKeys: Object.keys(localStorage), sessionStorageLength: sessionStorage.length,
                privateStorage: [localStorage, sessionStorage].some(storage => Object.keys(storage).some(key =>
                  /synthetic-client|synthetic-native-session|client@example.invalid|Amina Example|dependentCount/.test(storage.getItem(key) ?? ''))),
                heading: document.querySelector('main h1')?.textContent }));
              if (width < 400) {
                const geometry = await current.page.eval(() => {
                  const toolbar = document.querySelector('.staff-session-toolbar');
                  const lock = toolbar?.querySelector('button:not([data-reserved])')?.getBoundingClientRect();
                  const heading = document.querySelector('.account-heading h1')?.getBoundingClientRect();
                  return { height: window.innerHeight, toolbarHeight: toolbar?.getBoundingClientRect().height,
                    lock: lock?.toJSON(), heading: heading?.toJSON() };
                });
                const { lock, heading } = geometry;
                assert.equal(geometry.height, height);
                assert.ok(lock && lock.width >= 44 && lock.height >= 44 && lock.top >= 0
                  && lock.right <= width + 1 && lock.bottom <= height, JSON.stringify(geometry));
                assert.ok(heading && heading.top >= lock.bottom && heading.bottom <= height, JSON.stringify(geometry));
                metrics.mobile = geometry;
              }
              assert.ok(metrics.scrollWidth <= width + 1, JSON.stringify(metrics)); assert.equal(metrics.theme, theme);
              assert.equal(metrics.lang, locale === 'sw' ? 'sw-TZ' : 'en'); assert.equal(metrics.profileInputs, 0);
              assert.equal(metrics.privateStorage, false);
              const filename = `${screen}-${locale}-${theme}-${width}x${height}.png`;
              await current.page.screenshot({ path: path.join(output, filename), format: 'png', fullPage: true });
              receipt.screenshots.push({ filename, locale, theme, width, height, ...metrics });
            }
          } catch (error) {
            receipt.failedLayout = { locale, theme, width, height, requests: current.model.calls };
            throw error;
          } finally { await current.close(); }
          process.stdout.write(`Rendered ${locale}/${theme}/${width}x${height}: Account and Intake\n`);
        }
      }
    }

    async function keepWorking() {
      const toolbar = '[data-client-session-toolbar]';
      const selectors = ['.account-masthead', '.account-session', '.account-heading', '#profile'];
      for (const [locale, width, height] of [['en', 1440, 900], ['sw', 320, 568]]) {
        const warning = await scenario('light', width, height);
        const activity = deferred();
        warning.model.state.lastActivity = Date.now() - 841_000;
        warning.model.state.activityGate = activity;
        const labels = catalog[locale].overview.session;
        try {
          await warning.goto(`/${locale}/account`);
          await waitFor(warning.page, ({ toolbar, title }) => Boolean(document.querySelector('#profile'))
            && document.querySelector(`${toolbar}[data-client-session-warning] [role="status"]`)?.textContent.includes(title),
          { toolbar, title: labels.warningTitle });
          const warningLayout = await accessGeometry(warning.page, selectors);
          const controls = await warning.page.eval(toolbar => [...document.querySelectorAll(`${toolbar} button`)]
            .map(button => ({ label: button.textContent.trim(), bounds: button.getBoundingClientRect().toJSON(), enabled: !button.disabled })), toolbar);
          for (const label of [labels.keepWorking, labels.lockNow]) {
            const control = controls.find(button => button.label === label);
            assert.ok(control?.enabled && control.bounds.width >= 44 && control.bounds.height >= 44
              && control.bounds.left >= 0 && control.bounds.right <= width + 1, JSON.stringify(controls));
          }
          assert.deepEqual(warning.model.activityBodies, []);
          await recordLayoutShifts(warning.page);
          const revision = requestRevision(warning.model.state.policyRevision);
          await clickText(warning.page, labels.keepWorking);
          // Let the input exclusion window pass before releasing the response.
          await delay(550);
          activity.resolve();
          await waitFor(warning.page, ({ toolbar, label }) => document.querySelector(`${toolbar}:not([data-client-session-warning]) button:not([data-reserved])`)
            ?.textContent.trim() === label && Boolean(document.querySelector('#profile')), { toolbar, label: labels.lockNow });
          assert.deepEqual(warning.model.activityBodies, [{ signInId, revision }]);
          assert.deepEqual(await accessGeometry(warning.page, selectors), warningLayout);
          const shifts = await layoutShifts(warning.page);
          assert.deepEqual(shifts, []);
          receipt.flows.push({ name: 'Keep working renews the warned session without moving the page', locale, width, height, shifts });
        } finally { activity.resolve(); await warning.close(); }
      }

      const lock = await scenario('light', 390, 844);
      lock.model.state.lastActivity = Date.now() - 841_000;
      const labels = catalog.en.overview.session;
      try {
        await lock.goto('/en/account');
        await waitFor(lock.page, selector => Boolean(document.querySelector(selector) && document.querySelector('#profile')),
          `${toolbar}[data-client-session-warning]`);
        await clickText(lock.page, labels.lockNow);
        await waitFor(lock.page, title => !document.querySelector('#profile,.passkey-manager')
          && [...document.querySelectorAll('main h2')].some(node => node.textContent === title), labels.lockedTitle);
        assert.deepEqual(lock.model.activityBodies, [], 'The explicit lock click does not renew the warned session.');
        assert.equal(lock.model.calls.filter(call => call.path === '/api/account/session/lock' && call.method === 'POST').length, 1);
        receipt.flows.push({ name: 'Lock now from the idle warning conceals Account without renewing activity' });
      } finally { await lock.close(); }

      const conversation = await scenario('dark', 390, 844);
      const composer = '.client-conversation-composer textarea';
      const caseLock = '.client-conversation-actions [data-client-session-lock]';
      const activity = deferred();
      conversation.model.state.lastActivity = Date.now() - 841_000;
      conversation.model.state.activityGate = activity;
      try {
        await conversation.goto(`/en${conversationPath}`);
        await waitFor(conversation.page, ({ composer, caseLock }) => !!document.querySelector(composer)
          && document.querySelectorAll('[data-client-session-lock]').length === 1 && !!document.querySelector(caseLock)
          && !!document.querySelector('[data-client-session-warning]'), { composer, caseLock });
        await clickText(conversation.page, labels.keepWorking);
        activity.resolve();
        await waitFor(conversation.page, selector => document.activeElement?.matches(selector)
          && !document.querySelector('[data-client-session-warning]'), caseLock);
        assert.equal(conversation.model.activityBodies.length, 1);
        await click(conversation.page, caseLock);
        await waitFor(conversation.page, selector => !document.querySelector(selector)
          && !!document.querySelector('.staff-session-panel'), composer);
        assert.equal(conversation.model.activityBodies.length, 1, 'Case Lock now does not renew the session.');
        assert.equal(conversation.model.calls.filter(call => call.path === '/api/account/session/lock').length, 1);
        receipt.flows.push({ name: 'Case Keep working returns focus to its only Lock control, which conceals the thread' });
      } finally { activity.resolve(); await conversation.close(); }
    }

    async function dashboardAccessLayout() {
      const protectedSelector = '[data-dashboard-draft],.dashboard-hero img,.dashboard-draft-row h2';
      const pageShell = ['.account-masthead', '.account-session'];
      const shell = [...pageShell, '.account-content'];
      const welcome = [...pageShell, '.dashboard-hero', '.dashboard-case-meta'];
      const dashboardRequest = call => call.path === '/api/account/dashboard' && call.method === 'GET';
      for (const [locale, width, height, hasList] of [['en', 1440, 900, false], ['sw', 390, 650, true]]) {
        const current = await scenario('light', width, height);
        const { page, model } = current;
        const cold = deferred(), admission = deferred();
        let covering;
        model.state.extraDraft = hasList;
        model.state.dashboardGate = cold;
        const ready = () => waitFor(page, ({ protectedSelector, hasList }) => Boolean(document.querySelector(protectedSelector))
          && document.querySelectorAll('.dashboard-drafts [data-dashboard-draft]').length === (hasList ? 2 : 0),
        { protectedSelector, hasList });
        try {
          await current.goto(`/${locale}/dashboard`);
          await accessSkeleton(page, 'dashboard', protectedSelector, locale);
          await recordLayoutShifts(page);
          // On a cold read the number of drafts is unknown until admission.
          const coldSelectors = hasList ? pageShell : welcome;
          const coldLayout = await accessGeometry(page, coldSelectors);
          // Exercise the old notice's 600ms reveal threshold.
          await delay(700);
          await accessSkeleton(page, 'dashboard', protectedSelector, locale);
          model.state.dashboardGate = null;
          cold.resolve();
          await ready();
          assert.deepEqual(await accessGeometry(page, coldSelectors), coldLayout);
          const coldShifts = await layoutShifts(page);
          assert.deepEqual(coldShifts, []);
          receipt.flows.push({ name: hasList ? 'Cold Dashboard draft list keeps the masthead and session toolbar stable'
            : 'Cold Dashboard welcome skeleton holds the hero and metadata geometry', locale, width, height, shifts: coldShifts });
          assert.equal(model.calls.filter(dashboardRequest).length, 1, 'One Dashboard read on entry.');
          if (hasList) await page.eval(() => window.scrollTo(0, 300));
          const dashboardLayout = await accessGeometry(page, shell);
          if (hasList) {
            assert.ok(dashboardLayout.scroll > 0);
            assert.equal(await page.eval(() => Math.round(document.querySelector('.account-masthead').getBoundingClientRect().top)), 0);
            await captureAccess(page, 'dashboard-mobile-before');
          }
          await page.eval(() => window.dispatchEvent(new Event('focus')));
          assert.equal(model.calls.filter(dashboardRequest).length, 1, 'Visible focus does not request Dashboard data.');

          await recordLayoutShifts(page, true);
          covering = await coverPage(page, protectedSelector);
          assert.equal(await page.eval(() => Math.round(window.scrollY)), dashboardLayout.scroll);
          model.state.dashboardGate = admission;
          await page.send('Page.bringToFront');
          await waitFor(page, () => document.visibilityState === 'visible');
          await waitFor(page, variant => Boolean(document.querySelector(`[data-dashboard-skeleton="${variant}"]`)), hasList ? 'drafts' : 'hero');
          await accessSkeleton(page, 'dashboard', protectedSelector, locale);
          if (hasList) {
            assert.equal(await page.eval(() => document.querySelectorAll('.dashboard-skeleton .dashboard-draft-row').length), 2);
          }
          assert.deepEqual(await accessGeometry(page, shell), dashboardLayout);
          await delay(700);
          await accessSkeleton(page, 'dashboard', protectedSelector, locale);
          if (hasList) await captureAccess(page, 'dashboard-mobile-checking');
          model.state.dashboardGate = null;
          admission.resolve();
          await ready();
          assert.deepEqual(await accessGeometry(page, shell), dashboardLayout);
          if (hasList) await captureAccess(page, 'dashboard-mobile-after');
          const shifts = await layoutShifts(page);
          assert.deepEqual(shifts, []);
          assert.equal(model.calls.filter(dashboardRequest).length, 2, 'One Dashboard read on return from hidden.');
          receipt.flows.push({ name: 'Dashboard replaces the matching skeleton in place after one authorized read',
            variant: hasList ? 'draft list' : 'welcome', locale, width, height, scroll: dashboardLayout.scroll, shifts });
        } finally { cold.resolve(); admission.resolve(); await covering?.close(); await current.close(); }
      }
    }

    async function mobileFilingQuestions() {
      const link = 'a.client-conversation-link';
      for (const [locale, theme, draftIds] of [['en', 'light', [caseId]], ['sw', 'dark', [caseId, secondCaseId]]]) {
        const current = await scenario(theme, 390, 844);
        const { page, model } = current;
        const dashboard = `/${locale}/dashboard`;
        const casePath = id => `/${locale}${exactConversationPath(id)}`;
        const openConversation = pathname => waitFor(page, pathname => location.pathname === pathname
          && Boolean(document.querySelector('.client-conversation-private:not([hidden]) .client-conversation-composer textarea')), pathname);
        model.state.extraDraft = draftIds.length > 1;
        model.state.conversationMessageCount = 1;
        try {
          await current.goto(dashboard);
          await waitFor(page, ({ link, count }) => document.querySelectorAll(link).length === count, { link, count: draftIds.length });
          const rendered = await page.eval(link => [...document.querySelectorAll(link)].map(anchor => ({
            href: anchor.getAttribute('href'), text: anchor.textContent.trim(),
            targetHeight: anchor.getBoundingClientRect().height,
            draftId: anchor.closest('.dashboard-draft-row,.dashboard-hero')?.querySelector('[data-dashboard-draft]')?.dataset.dashboardDraft,
          })), link);
          assert.deepEqual(rendered.map(({ href, text, draftId }) => ({ href, text, draftId })).sort((a, b) => a.href.localeCompare(b.href)),
            draftIds.map(draftId => ({ href: casePath(draftId), text: catalog[locale].conversation.openConversation, draftId })));
          assert.ok(rendered.every(({ targetHeight }) => targetHeight >= 44));
          assert.deepEqual(model.conversationReads, [], 'Dashboard only reads a conversation after opening it.');
          for (const id of draftIds) {
            const readCount = model.conversationReads.length;
            await click(page, `${link}[href="${casePath(id)}"]`);
            await openConversation(casePath(id));
            assert.deepEqual([...new Set(model.conversationReads.slice(readCount))], [id]);
            await click(page, '.client-conversation-back');
            await waitFor(page, ({ dashboard, link, count }) => location.pathname === dashboard
              && document.querySelectorAll(link).length === count, { dashboard, link, count: draftIds.length });
          }
          receipt.flows.push({ name: 'Mobile Dashboard opens the exact conversation beside each draft', locale, theme, draftCount: draftIds.length });

          const selected = draftIds.at(-1), intakePath = `/${locale}${exactIntakePath(selected)}`;
          await current.goto(intakePath);
          await waitFor(page, link => Boolean(document.querySelector(link) && document.querySelector('#intake-dependents')), link);
          assert.deepEqual(await page.eval(link => {
            const anchor = document.querySelector(link), area = anchor.getBoundingClientRect();
            const form = document.querySelector('.account-intake-form').getBoundingClientRect();
            return { href: anchor.getAttribute('href'), text: anchor.textContent.trim(),
              aboveForm: area.bottom <= form.top, inViewport: area.top >= 0 && area.bottom <= window.innerHeight
                && area.left >= 0 && area.right <= innerWidth };
          }, link), { href: casePath(selected), text: catalog[locale].conversation.openConversation, aboveForm: true, inViewport: true });
          await typeNumber(page, 2);
          const dialogs = receipt.dialogs.length, readCount = model.conversationReads.length;
          await click(page, link);
          assert.equal(await page.eval(() => location.pathname), intakePath);
          assert.equal(await page.eval(() => document.querySelector('#intake-dependents')?.value), '2');
          assert.equal(model.conversationReads.length, readCount);
          model.state.dialogDecision = true;
          await click(page, link);
          await openConversation(casePath(selected));
          assert.deepEqual([...new Set(model.conversationReads.slice(readCount))], [selected]);
          assert.deepEqual(receipt.dialogs.slice(dialogs), [false, true].map(accepted => ({
            type: 'confirm', message: catalog[locale].intake.leaveWarning, accepted,
          })));
          assert.deepEqual(model.saveBodies, []);
          receipt.flows.push({ name: 'Mobile Intake opens the same filing conversation after the unsaved changes confirmation', locale, theme });
        } finally { await current.close(); }
      }
    }

    async function conversationSlotLayout() {
      for (const [locale, theme, width, height] of [['en', 'light', 1440, 900], ['en', 'light', 390, 844], ['sw', 'dark', 390, 844]]) {
        const current = await scenario(theme, width, height);
        const { page, model } = current;
        const admission = deferred();
        const composer = '.client-conversation-composer textarea';
        let covering;
        const measure = () => page.eval(() => {
          const box = selector => document.querySelector(selector).getBoundingClientRect();
          const history = document.querySelector('.client-conversation-history');
          const actions = [...document.querySelector('.client-conversation-actions').children];
          return { slotTop: box('[data-conversation-slot]').top, toolbarBottom: box('.account-session').bottom,
            shellBottom: box('.client-account').bottom, composerBottom: box('.client-conversation-composer textarea').bottom,
            sendBottom: box('.client-conversation-composer button[type="submit"]').bottom, scroll: window.scrollY,
            cardBottom: box('.client-conversation-thread').bottom,
            hintBottom: box('.client-conversation-hint').bottom,
            keyboardTop: window.visualViewport.offsetTop + window.visualViewport.height,
            actions: actions.map(node => { const box = node.getBoundingClientRect(); return { top: box.top, height: box.height }; }),
            lockCount: document.querySelectorAll('[data-client-session-lock]').length,
            detailScroll: document.querySelector('.account-main').scrollTop,
            historyScroll: history.scrollTop, historyHeight: history.clientHeight, historyExtent: history.scrollHeight };
        });
        try {
          await current.goto(`/${locale}${conversationPath}`);
          await waitFor(page, selector => Boolean(document.querySelector(selector)), composer);
          const opened = await measure();
          assert.ok(opened.slotTop >= opened.toolbarBottom);
          assert.equal(opened.lockCount, 1);
          assert.equal(opened.actions.length, 3);
          assert.ok(opened.actions.every(action => action.top === opened.actions[0].top && action.height >= 44));
          assert.equal(await page.eval(() => document.querySelector('.client-conversation-back').dataset.jamboFinanceButtonAppearance), 'secondary');
          assert.match(await page.eval(() => document.querySelector('meta[name=viewport]').content), /interactive-widget=resizes-content/);
          assert.ok(opened.sendBottom <= height);
          assert.ok(opened.historyExtent > opened.historyHeight || width > 1000);
          if (width < 1000) {
            // A keyboard can resize the visual viewport without resizing layout.
            await page.eval(() => {
              Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 540 });
              window.visualViewport.dispatchEvent(new Event('resize'));
            });
            const reduced = await measure();
            assert.equal(Math.round(reduced.shellBottom), 540);
            assert.ok(reduced.sendBottom <= 540 && reduced.composerBottom <= 540);
            assert.equal(reduced.detailScroll, 0);
            await page.eval(selector => document.querySelector(selector).focus({ preventScroll: true }), composer);
            assert.equal(await page.eval(selector => document.activeElement.matches(selector), composer), true);
            await page.eval(() => {
              Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 390 });
              window.visualViewport.dispatchEvent(new Event('resize'));
              Object.defineProperty(window.visualViewport, 'offsetTop', { configurable: true, value: 92 });
              window.visualViewport.dispatchEvent(new Event('scroll'));
            });
            const keyboard = await measure();
            assert.ok(keyboard.cardBottom <= keyboard.keyboardTop + 1 && keyboard.keyboardTop - keyboard.cardBottom <= 8);
            assert.ok(keyboard.sendBottom <= keyboard.keyboardTop && keyboard.detailScroll === 0);
            assert.ok(keyboard.cardBottom - keyboard.sendBottom <= 20 && keyboard.hintBottom < keyboard.sendBottom);
            assert.ok(keyboard.actions.every(action => action.top >= 92));
            await page.eval(() => {
              Reflect.deleteProperty(window.visualViewport, 'offsetTop');
              Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 540 });
              window.visualViewport.dispatchEvent(new Event('resize'));
            });
            assert.ok(reduced.historyHeight < opened.historyHeight);
            await page.eval(() => { document.querySelector('.client-conversation-history').scrollTop = 100; });
            const scrolled = await measure();
            assert.ok(scrolled.historyScroll > 0);
            assert.equal(scrolled.scroll, 0);
            assert.equal(scrolled.detailScroll, 0);
            assert.ok(scrolled.sendBottom <= 540);
            await page.eval(() => {
              Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 320 });
              window.visualViewport.dispatchEvent(new Event('resize'));
            });
            assert.equal(await page.eval(() => document.querySelector('.client-account').hasAttribute('data-conversation-in-flow')), true);
            await page.send('Input.insertText', { text: 'Synthetic keyboard draft' });
            const swipe = await page.eval(() => {
              const history = document.querySelector('.client-conversation-history');
              history.scrollIntoView({ block: 'start' });
              const box = history.getBoundingClientRect();
              return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + Math.min(box.height, 320) / 2) };
            });
            const beforeSwipe = await measure();
            assert.ok(beforeSwipe.historyExtent > beforeSwipe.historyHeight, 'Long Case history scrolls in document fallback.');
            await page.send('Input.synthesizeScrollGesture', { ...swipe, yDistance: -80, gestureSourceType: 'touch' });
            const afterSwipe = await measure();
            assert.ok(afterSwipe.historyScroll > beforeSwipe.historyScroll, 'Touch swipe moves the Case history.');
            assert.equal(afterSwipe.scroll, beforeSwipe.scroll);
            assert.equal(afterSwipe.detailScroll, beforeSwipe.detailScroll);
            await page.setViewport({ width, height: 320 });
            await page.eval(selector => document.querySelector(selector).form.scrollIntoView({ block: 'end' }), composer);
            assert.ok((await measure()).sendBottom <= 320);
            assert.equal(await page.eval(selector => document.querySelector(selector).value, composer), 'Synthetic keyboard draft');
            await page.setViewport({ width, height });
            await page.eval(() => {
              Reflect.deleteProperty(window.visualViewport, 'height');
              Object.defineProperty(window.visualViewport, 'scale', { configurable: true, value: 2 });
              window.visualViewport.dispatchEvent(new Event('resize'));
            });
            assert.equal(await page.eval(() => document.querySelector('.client-account').hasAttribute('data-conversation-in-flow')), true);
            await page.eval(() => {
              Reflect.deleteProperty(window.visualViewport, 'scale');
              window.visualViewport.dispatchEvent(new Event('resize'));
            });
            assert.equal(await page.eval(() => document.querySelector('.client-account').hasAttribute('data-conversation-in-flow')), false);
            assert.equal(Math.round((await measure()).shellBottom), height);
            assert.equal(await page.eval(() => document.querySelector('.client-account').hasAttribute('data-case-keyboard')), false);
            assert.equal((await measure()).historyScroll, afterSwipe.historyScroll);
          }
          covering = await coverPage(page, composer);
          model.state.profileGate = admission;
          await page.send('Page.bringToFront');
          await accessSkeleton(page, 'conversation', composer, locale);
          model.state.profileGate = null;
          admission.resolve();
          await waitFor(page, selector => Boolean(document.querySelector(selector)), composer);
          await click(page, `.client-account-navigation a[href="/${locale}/dashboard"]`);
          await waitFor(page, () => location.pathname.endsWith('/dashboard') && !document.querySelector('[data-conversation-detail]'));
          assert.equal(await page.eval(() => document.querySelector('.client-account').style.getPropertyValue('--account-viewport-height')), '');
          if (width < 1000) {
            for (const count of [1, 0]) {
              model.state.conversationMessageCount = count;
              await current.goto(`/${locale}${conversationPath}`);
              await waitFor(page, selector => Boolean(document.querySelector(selector)), composer);
              await page.eval(() => {
                Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 400 });
                window.visualViewport.dispatchEvent(new Event('resize'));
              });
              const short = await measure();
              assert.equal(short.historyHeight, short.historyExtent, 'Short and empty Case history need no inner scroll.');
            }
          }
          receipt.flows.push({ name: 'Conversation slot consumes remaining height, conceals on tab return, and releases sizing on navigation',
            locale, theme, width, height, simulatedVisualViewportHeight: width < 1000 ? 540 : null,
            simulatedDocumentFallback: width < 1000 ? { viewportHeight: 320, zoomScale: 2 } : null });
        } finally { admission.resolve(); await covering?.close(); await current.close(); }
      }
    }

    async function accountAccessLayout() {
      const selectors = ['.account-masthead', '.account-session', '.account-heading', '.account-content'];
      for (const [width, height] of [[1440, 900], [390, 650]]) {
        const current = await scenario('light', width, height);
        const { page, model } = current;
        const entry = deferred(), admission = deferred(), savedPasskeys = deferred();
        let covering;
        try {
          model.state.profileGate = entry;
          await current.goto('/en/account');
          await accessSkeleton(page, 'overview', '#profile,.passkey-manager', 'en');
          const entryShell = selectors.slice(0, -1);
          const entryLayout = await accessGeometry(page, entryShell);
          await recordLayoutShifts(page, true);
          entry.resolve();
          await waitFor(page, () => !!document.querySelector('#profile') && !!document.querySelector('.passkey-list-item h5'));
          assert.deepEqual(await accessGeometry(page, entryShell), entryLayout);
          const entryShifts = await layoutShifts(page);
          assert.deepEqual(entryShifts, []);
          await page.eval(() => {
            document.querySelector('.account-local-nav a').focus({ preventScroll: true });
            window.scrollTo(0, document.documentElement.scrollHeight);
          });
          const admitted = await accessGeometry(page, selectors);
          assert.ok(admitted.scroll > 0);
          if (width === 1440) await captureAccess(page, 'account-desktop-before');
          await recordLayoutShifts(page, true);
          covering = await coverPage(page, '#profile,.passkey-manager');
          assert.equal(await page.eval(() => Math.round(window.scrollY)), admitted.scroll);
          model.state.profileGate = admission;
          model.state.passkeysGate = savedPasskeys;
          await page.send('Page.bringToFront');
          await accessSkeleton(page, 'overview', '#profile,.passkey-manager', 'en');
          await delay(700);
          assert.deepEqual(await accessGeometry(page, selectors), admitted);
          assert.equal(await page.eval(() => {
            const bounds = document.querySelector('.account-page-skeleton').getBoundingClientRect();
            return document.activeElement?.id === 'account-content' && bounds.top < window.innerHeight && bounds.bottom > 0;
          }), true, 'Pending content is visible at the retained scroll position and focus stays in the safe main.');
          if (width === 1440) await captureAccess(page, 'account-desktop-checking');
          admission.resolve();
          await waitFor(page, () => !!document.querySelector('main [data-account-settings-pending]')
            && !document.querySelector('.passkey-list-item h5'));
          assert.deepEqual(await accessGeometry(page, selectors), admitted);
          savedPasskeys.resolve();
          await waitFor(page, () => !!document.querySelector('.passkey-list-item h5'));
          assert.deepEqual(await accessGeometry(page, selectors), admitted);
          assert.equal(await page.eval(() => document.activeElement?.id), 'account-content');
          const shifts = await layoutShifts(page);
          assert.deepEqual(shifts, []);
          if (width === 1440) await captureAccess(page, 'account-desktop-after');
          await covering.close(); covering = await coverPage(page, '#profile');
          model.state.denyStatus = true;
          await page.send('Page.bringToFront');
          await waitFor(page, label => document.querySelector('main [role="alert"]')?.textContent === label, catalog.en.overview.session.deniedBody);
          assert.equal(await page.eval(() => !!document.querySelector('#profile,.passkey-manager')), false);
          assert.equal(await page.eval(() => document.querySelector('main h1')?.textContent), catalog.en.overview.title);
          model.state.denyStatus = false;
          await clickText(page, catalog.en.overview.access.retry);
          await waitFor(page, () => !!document.querySelector('#profile'));
          receipt.flows.push({ name: 'Account tab return preserves scroll and focus through a held check; denial stays concealed and offers retry',
            width, height, scroll: admitted.scroll, entryShifts, shifts });
        } finally { entry.resolve(); admission.resolve(); savedPasskeys.resolve(); await covering?.close(); await current.close(); }
      }
    }

    async function retrySession() {
      const retry = await scenario('dark', 390, 844);
      const profile = deferred();
      const labels = catalog.sw.overview;
      const reads = () => ['/api/account/session/status', '/api/account/profile', '/api/account/passkeys']
        .map(path => retry.model.calls.filter(call => call.path === path).length);
      const concealed = () => !document.querySelector('#profile,.passkey-manager');
      const savedPasskey = () => document.querySelector('.passkey-list h5')?.textContent === 'Example passkey';
      try {
        await retry.goto('/sw/account');
        await waitFor(retry.page, savedPasskey);
        const originalProfile = await retry.page.eval(() => document.querySelector('#profile').textContent);
        const before = reads();
        await setVisibility(retry.page, 'hidden');
        await waitFor(retry.page, concealed);
        retry.model.state.failNextStatus = true;
        await setVisibility(retry.page, 'visible');
        await waitFor(retry.page, unavailable => {
          const alerts = [...document.querySelectorAll('main [role="alert"]')].filter(node => node.getClientRects().length);
          return alerts.length === 1 && alerts[0].textContent === unavailable;
        }, labels.session.unavailable);
        assert.equal(await retry.page.eval(concealed), true);
        assert.deepEqual(reads().map((count, index) => count - before[index]), [1, 0, 0]);
        retry.model.state.profileGate = profile;
        await clickText(retry.page, labels.access.retry);
        await accessSkeleton(retry.page, 'overview', '#profile,.passkey-manager', 'sw');
        assert.equal(await retry.page.eval(concealed), true);
        retry.model.state.profileGate = null;
        profile.resolve();
        await waitFor(retry.page, savedPasskey);
        assert.equal(await retry.page.eval(() => document.querySelector('#profile').textContent), originalProfile);
        assert.deepEqual(reads().map((count, index) => count - before[index]), [2, 1, 1]);
        receipt.flows.push({ name: 'A failed status read conceals Account until explicit Retry readmits the same profile and passkeys' });
      } finally { profile.resolve(); await retry.close(); }
    }

    async function requestPasswordReset() {
      const email = 'client+reset@example.invalid';
      const expectedRequest = locale => ({ body: { email, redirectTo: `${publicOrigin}/${locale}/reset-password` }, locale });
      const expanded = (page, value) => waitFor(page, ({ selector, value }) =>
        document.querySelector(selector)?.getAttribute('aria-expanded') === value, { selector: passwordResetTrigger, value });
      const message = (page, role, text) => waitFor(page, ({ selector, text }) =>
        [...document.querySelectorAll(selector)].some(node => node.textContent.trim() === text && node.getClientRects().length),
      { selector: `${passwordResetRow} [role="${role}"]`, text });
      const panelLocation = page => page.eval(() => location.pathname + location.search + location.hash);
      async function expectRequests(model, locale, count) {
        const deadline = Date.now() + 5_000;
        while (model.passwordResetRequests.length < count && Date.now() < deadline) await delay(50);
        assert.deepEqual(model.passwordResetRequests, Array.from({ length: count }, () => expectedRequest(locale)));
      }
      const desktop = await scenario();
      const pendingRequest = deferred();
      try {
        const { page, model } = desktop;
        model.state.email = email;
        await desktop.goto('/en/account#security');
        await waitFor(page, () => document.querySelector('.passkey-list h5')?.textContent === 'Example passkey');
        await expanded(page, 'false');
        const accessReads = () => model.calls.filter(call => ['/api/account/session/status', '/api/account/profile'].includes(call.path)).length;
        const initialReads = accessReads();
        await page.eval(selector => document.querySelector(selector).focus(), passwordResetTrigger);
        const enterKey = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
        await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...enterKey, text: '\r', unmodifiedText: '\r' });
        await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enterKey });
        await expanded(page, 'true');
        assert.equal(await page.eval(({ selector, email }) => {
          const row = document.querySelector(selector);
          return row.innerText.includes(email) && !row.querySelector('input,textarea,[contenteditable="true"]');
        }, { selector: passwordResetRow, email }), true);
        await click(page, passwordResetDismiss);
        await expanded(page, 'false');
        await waitFor(page, selector => document.activeElement === document.querySelector(selector), passwordResetTrigger);
        assert.deepEqual(model.passwordResetRequests, []);
        assert.equal(accessReads(), initialReads, 'Opening and canceling the panel must not refresh admission or profile.');
        assert.equal(await panelLocation(page), '/en/account#security');

        await click(page, passwordResetTrigger);
        model.state.passwordResetGate = pendingRequest;
        await click(page, passwordResetSubmit);
        await waitFor(page, selector => document.querySelector(selector)?.disabled === true, passwordResetSubmit);
        await page.eval(selector => document.querySelector(selector).closest('form').requestSubmit(), passwordResetSubmit);
        await expectRequests(model, 'en', 1);
        pendingRequest.resolve();
        await message(page, 'status', catalog.en.overview.passwordReset.requested);
        assert.deepEqual(model.passwordResetRequests, [expectedRequest('en')]);
        assert.equal(await panelLocation(page), '/en/account#security');
        await click(page, passwordResetDismiss);
        await expanded(page, 'false');
        receipt.flows.push({ name: 'English Account reset disclosure, verified destination, one request and acknowledgement in place', locale: 'en', width: 1440 });
      } finally { pendingRequest.resolve(); await desktop.close(); }

      const tablet = await scenario('light', 768, 1024);
      const lateRequest = deferred();
      let covering;
      try {
        const { page, model } = tablet;
        const labels = catalog.sw.overview.passwordReset;
        model.state.email = email;
        await tablet.goto('/sw/account#security');
        await click(page, passwordResetTrigger);
        await expanded(page, 'true');
        assert.equal(await page.eval(() => document.documentElement.scrollWidth <= innerWidth), true);
        model.state.passwordResetResponse = { status: 429, value: { code: 'TOO_MANY_REQUESTS' }, headers: [{ name: 'Retry-After', value: '3' }] };
        await click(page, passwordResetSubmit);
        await message(page, 'alert', labels.rateLimited);
        assert.equal(await page.eval(selector => document.querySelector(selector).disabled, passwordResetSubmit), true);
        await waitFor(page, selector => document.querySelector(selector)?.disabled === false, passwordResetSubmit);
        assert.deepEqual(model.passwordResetRequests, [expectedRequest('sw')]);
        model.state.passwordResetResponse = { status: 200, value: { accepted: true } };
        await click(page, passwordResetSubmit);
        await message(page, 'alert', labels.requestUnconfirmed);
        assert.equal(await panelLocation(page), '/sw/account#security');

        model.state.passwordResetResponse = { status: 200, value: { status: true } };
        model.state.passwordResetGate = lateRequest;
        await click(page, passwordResetSubmit);
        await waitFor(page, selector => document.querySelector(selector)?.disabled === true, passwordResetSubmit);
        await expectRequests(model, 'sw', 3);
        covering = await coverPage(page, passwordResetRow);
        await page.send('Page.bringToFront');
        await expanded(page, 'false');
        await click(page, passwordResetTrigger);
        await expanded(page, 'true');
        const url = publicOrigin + passwordResetPath;
        const completed = await page.eval(url => window.performance.getEntriesByName(url).length, url);
        lateRequest.resolve();
        await waitFor(page, ({ url, completed }) => window.performance.getEntriesByName(url).length > completed, { url, completed });
        await page.eval(() => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))));
        assert.equal(await page.eval(({ selector, text }) => document.querySelector(selector).innerText.includes(text),
          { selector: passwordResetRow, text: labels.requested }), false);
        assert.equal(await page.eval(selector => document.querySelector(selector)?.disabled, passwordResetSubmit), false);
        assert.deepEqual(model.passwordResetRequests, Array.from({ length: 3 }, () => expectedRequest('sw')));
        receipt.flows.push({ name: 'Swahili Account reset throttling, unconfirmed receipt and late response after real tab concealment', locale: 'sw', width: 768 });
      } finally { lateRequest.resolve(); await covering?.close(); await tablet.close(); }
    }

    async function runExistingFlows() {
      const created = await scenario(); created.model.state.draft = false;
      let coveringCreate;
      try {
        // An existing bookmark must still reach the generic intake entry.
        await created.goto('/en/account/intake');
        await waitFor(created.page, text => document.body.innerText.includes(text), catalog.en.intake.createDraft);
        created.model.state.nextCreate = 'commit-unconfirmed';
        await clickText(created.page, catalog.en.intake.createDraft);
        await waitFor(created.page, text => document.body.innerText.includes(text), catalog.en.intake.saveUnconfirmed);
        coveringCreate = await coverPage(created.page, 'section.account-sheet>.account-access button');
        await created.page.send('Page.bringToFront');
        await waitFor(created.page, () => Boolean(document.querySelector('.account-intake-form fieldset[disabled]')));
        assert.equal(await created.page.eval(() => location.pathname), '/en/dashboard/intake');
        assert.equal(created.model.createBodies.length, 1);
        await clickText(created.page, catalog.en.intake.retry);
        await waitFor(created.page, () => document.activeElement?.id === 'intake-filing-status');
        await waitFor(created.page, pathname => location.pathname === pathname, `/en${exactIntakePath(caseId)}`);
        assert.deepEqual(created.model.createBodies, Array(2).fill(created.model.createBodies[0]));
        assert.equal(await created.page.eval(() => document.querySelector('.client-identity')), null);
        assert.ok(!created.model.calls.some(call => call.path === '/api/account/identity-review'));
        receipt.flows.push({ name: 'legacy Intake bookmark, unconfirmed draft creation across tab return, exact retry and first-answer focus' });
      } finally { await coveringCreate?.close(); await created.close(); }
      const selected = await scenario(); selected.model.state.extraDraft = true;
      try {
        await selected.goto('/en/dashboard/intake');
        await waitFor(selected.page, () => document.querySelectorAll('.account-draft-list button').length === 2);
        await click(selected.page, '.account-draft-list li:nth-child(2) button');
        await waitFor(selected.page, () => document.activeElement?.id === 'intake-filing-status');
        await waitFor(selected.page, pathname => location.pathname === pathname, `/en${exactIntakePath(secondCaseId)}`);
        assert.deepEqual(selected.model.calls.filter(call => call.path === '/api/account/intake').map(call => call.operation), ['admit', 'read']);
        receipt.flows.push({ name: 'explicit selection between two authorized draft DTOs focuses first editable answer' });
      } finally { await selected.close(); }

      const saved = await scenario(), identity = deferred();
      saved.model.state.identitySchemaAvailable = false;
      saved.model.state.identityGate = identity;
      try {
        const intakeRequests = () => saved.model.calls.filter(call => call.path === '/api/account/intake').map(call => call.operation);
        await saved.goto('/en/account');
        await waitFor(saved.page, () => Boolean(document.querySelector('#profile')));
        assert.deepEqual(intakeRequests(), []);
        await click(saved.page, '.client-account-navigation a[href="/en/dashboard"]');
        const draft = `[data-dashboard-draft="${caseId}"]`;
        await waitFor(saved.page, selector => Boolean(document.querySelector(selector)), draft);
        assert.deepEqual(intakeRequests(), []);
        await click(saved.page, draft);
        await waitFor(saved.page, pathname => location.pathname === pathname
          && !!document.querySelector('.account-intake-form fieldset:not([disabled])'), `/en${exactIntakePath(caseId)}`);
        assert.deepEqual(intakeRequests(), ['read']);
        assert.equal(await saved.page.eval(() => document.querySelector('.client-identity')), null);
        assert.ok(!saved.model.calls.some(call => call.path === '/api/account/identity-review'));
        await saved.goto(`/en${exactIntakePath(caseId)}?identityReview=preview`);
        await waitFor(saved.page, () => !!document.querySelector('.account-intake-form fieldset:not([disabled])'));
        assert.equal(await saved.page.eval(() => document.querySelector('.client-identity')?.getAttribute('aria-busy')), 'true');
        saved.model.state.identityGate = null;
        identity.resolve();
        await waitFor(saved.page, text => document.querySelector('.client-identity [role="alert"]')?.textContent === text,
          catalog.en.identity.unavailable);
        assert.equal(await saved.page.eval(() => document.querySelector('.client-identity input[type="file"]')), null);
        await choose(saved.page, '#intake-filing-status', 'single'); await choose(saved.page, '#intake-residence-state', 'CA');
        await typeNumber(saved.page, 2); saved.model.state.nextSave = 'commit-unconfirmed';
        await clickText(saved.page, catalog.en.intake.save);
        await waitFor(saved.page, text => document.body.innerText.includes(text), catalog.en.intake.saveUnconfirmed);
        assert.equal(await saved.page.eval(() => document.querySelector('fieldset').disabled), true);
        await click(saved.page, '.account-intake-form .account-action-row button');
        await waitFor(saved.page, text => document.body.innerText.includes(text), catalog.en.intake.saved);
        assert.equal(saved.model.saveBodies.length, 2); assert.equal(saved.model.saveBodies[0], saved.model.saveBodies[1]);
        await saved.page.send('Page.reload', { ignoreCache: true });
        await waitFor(saved.page, () => document.querySelector('#intake-dependents')?.value === '2');
        assert.deepEqual(intakeRequests(), ['read', 'admit', 'save', 'save', 'admit']);
        await waitFor(saved.page, text => document.querySelector('.client-identity [role="alert"]')?.textContent === text,
          catalog.en.identity.unavailable);
        receipt.flows.push({ name: 'Dashboard handoff, exact save retry and draft reload while identity status is unavailable',
          saveBodiesEqual: true, acknowledgedRevision: saved.model.state.revision });

        await typeNumber(saved.page, 3);
        const dialogs = receipt.dialogs.length;
        await clickText(saved.page, catalog.en.dashboard.navigation.backToDashboard);
        assert.equal(await saved.page.eval(() => location.pathname), `/en${exactIntakePath(caseId)}`);
        assert.equal(receipt.dialogs.length, dialogs + 1);
        await click(saved.page, '.client-account-navigation a[href="/en/account"]');
        assert.equal(await saved.page.eval(() => location.pathname), `/en${exactIntakePath(caseId)}`);
        assert.equal(receipt.dialogs.length, dialogs + 2);
        await choose(saved.page, '.account-preferences select', 'sw', 'en');
        assert.equal(receipt.dialogs.length, dialogs + 3);
        assert.equal(await saved.page.eval(() => location.pathname), `/en${exactIntakePath(caseId)}`);
        saved.model.state.dialogDecision = true;
        await choose(saved.page, '.account-preferences select', 'sw');
        await waitFor(saved.page, pathname => location.pathname === pathname
          && document.querySelector('#intake-dependents')?.value === '2', `/sw${exactIntakePath(caseId)}`);
        await click(saved.page, '.client-account-navigation a[href="/sw/account"]');
        await waitFor(saved.page, () => location.pathname === '/sw/account' && Boolean(document.querySelector('#profile')));
        await clickText(saved.page, catalog.sw.settings.security.resetPassword);
        await waitFor(saved.page, selector => location.pathname === '/sw/account'
          && document.querySelector(selector)?.getAttribute('aria-expanded') === 'true', passwordResetTrigger);
        assert.deepEqual(saved.model.passwordResetRequests, []);
        receipt.flows.push({ name: 'Dirty Intake guards Dashboard, Account and locale navigation, then restores the acknowledged draft and opens password reset in Account' });
      } finally { identity.resolve(); await saved.close(); }

      const saving = await scenario(), saveGate = deferred();
      saving.model.state.saveGate = saveGate;
      try {
        await saving.goto(`/en${exactIntakePath(caseId)}`);
        await waitFor(saving.page, () => !!document.querySelector('.account-intake-form fieldset:not([disabled])'));
        await choose(saving.page, '#intake-filing-status', 'single');
        await clickText(saving.page, catalog.en.intake.save);
        await waitFor(saving.page, text => document.querySelector('.account-status')?.textContent === text, catalog.en.intake.saving);
        await delay(275);
        assert.equal(saving.model.saveBodies.length, 1);
        assert.equal(saving.model.activityBodies.length, 0, 'The trusted Save gesture must not start a competing activity request.');
        saveGate.resolve();
        await waitFor(saving.page, text => document.querySelector('.account-status')?.textContent === text, catalog.en.intake.saved);
        const deadline = Date.now() + 3000;
        while (saving.model.activityBodies.length === 0 && Date.now() < deadline) await delay(50);
        assert.equal(saving.model.activityBodies.length, 1, 'The genuine input still renews the admitted session after Save.');
        receipt.flows.push({ name: 'trusted Save defers routine activity until the saved receipt' });
      } finally { saveGate.resolve(); await saving.close(); }

      const conflict = await scenario();
      try {
        await conflict.goto(`/en${exactIntakePath(caseId)}`); await waitFor(conflict.page, () => !!document.querySelector('#intake-dependents'));
        await typeNumber(conflict.page, 8); conflict.model.state.nextSave = 'conflict'; await clickText(conflict.page, catalog.en.intake.save);
        await waitFor(conflict.page, text => document.body.innerText.includes(text), catalog.en.intake.conflict);
        await clickText(conflict.page, catalog.en.intake.reload);
        assert.equal(await conflict.page.eval(() => document.querySelector('#intake-dependents').value), '8');
        conflict.model.state.dialogDecision = true; await clickText(conflict.page, catalog.en.intake.reload);
        await waitFor(conflict.page, () => document.querySelector('#intake-dependents')?.value === '4');
        await waitFor(conflict.page, () => document.activeElement?.id === 'intake-filing-status');
        receipt.flows.push({ name: 'revision conflict preserves local values until confirmed explicit reload; focus returns to first editable answer', serverRevision: conflict.model.state.revision });
      } finally { await conflict.close(); }

      const hidden = await scenario('light', 390, 650);
      const admission = deferred();
      let covering;
      const layout = () => accessGeometry(hidden.page, ['.account-masthead', '.account-session', '.account-heading', '.account-content']);
      try {
        await hidden.goto(`/en${exactIntakePath(caseId)}`); await waitFor(hidden.page, () => !!document.querySelector('#intake-dependents'));
        await typeNumber(hidden.page, 3);
        await hidden.page.eval(async () => { await document.fonts.ready; window.scrollTo(0, 400); });
        const admittedLayout = await layout();
        assert.ok(admittedLayout.scroll > 0);
        await recordLayoutShifts(hidden.page, true);
        covering = await coverPage(hidden.page, '#profile,form.account-intake-form');
        const startCalls = hidden.model.calls.length;
        hidden.model.state.draftOpenGate = admission;
        await hidden.page.send('Page.bringToFront');
        await waitFor(hidden.page, () => document.visibilityState === 'visible');
        await accessSkeleton(hidden.page, 'intake', 'form.account-intake-form', 'en');
        await hidden.page.eval(() => window.dispatchEvent(new Event('focus')));
        assert.equal(await hidden.page.eval(() => !!document.querySelector('form.account-intake-form')), false);
        assert.deepEqual(await layout(), admittedLayout);
        hidden.model.state.draftOpenGate = null; admission.resolve();
        await waitFor(hidden.page, () => document.querySelector('#intake-dependents')?.value === '3');
        assert.deepEqual(await layout(), admittedLayout);
        const shifts = await layoutShifts(hidden.page);
        assert.deepEqual(shifts, []);
        assert.deepEqual(hidden.model.calls.slice(startCalls)
          .filter(call => ['/api/account/session/status', '/api/account/profile', '/api/account/intake'].includes(call.path))
          .map(({ path, operation }) => [path, operation]), [['/api/account/intake', 'admit']],
        'Visibility followed by focus checks Account and Intake together once.');
        await clickText(hidden.page, catalog.en.overview.session.lockNow);
        await waitFor(hidden.page, text => !document.querySelector('form.account-intake-form') && document.body.innerText.includes(text), catalog.en.overview.session.lockedTitle);
        const dialogs = receipt.dialogs.length;
        await click(hidden.page, '[data-jambo-finance-logo]');
        await waitFor(hidden.page, pathname => location.pathname === pathname, `/en${exactIntakePath(caseId)}`);
        assert.equal(receipt.dialogs.length, dialogs + 1);
        await choose(hidden.page, '.account-preferences select', 'sw', 'en');
        assert.equal(receipt.dialogs.length, dialogs + 2);
        assert.equal(await hidden.page.eval(() => location.pathname), `/en${exactIntakePath(caseId)}`);
        receipt.flows.push({ name: 'native hidden-tab conceal, one combined Intake admission, stable restore and retained-draft navigation guard after lock', shifts });
      } finally { admission.resolve(); await covering?.close(); await hidden.close(); }

      const signedOut = await scenario();
      const returningProfile = deferred();
      try {
        await signedOut.goto('/en/account'); await waitFor(signedOut.page, () => !!document.querySelector('#profile'));
        assert.equal(await signedOut.page.eval(() => !!document.querySelector('#profile input,#profile select,#profile textarea')), false);
        const savedPasskeyVisible = () => document.querySelector('.passkey-list h5')?.textContent === 'Example passkey';
        await waitFor(signedOut.page, savedPasskeyVisible);
        const reads = () => ['/api/account/session/status', '/api/account/profile', '/api/account/passkeys']
          .map(path => signedOut.model.calls.filter(call => call.path === path).length);
        const beforeReturn = reads();
        await signedOut.page.eval(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await waitFor(signedOut.page, () => !document.querySelector('#profile,.passkey-manager'));
        signedOut.model.state.profileGate = returningProfile;
        await signedOut.page.eval(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
          window.dispatchEvent(new Event('focus'));
        });
        await accessSkeleton(signedOut.page, 'overview', '#profile,.passkey-manager', 'en');
        assert.equal(await signedOut.page.eval(() => !!document.querySelector('#profile,.passkey-manager')), false);
        assert.equal(reads()[2], beforeReturn[2], 'Concealed passkeys do not reload during admission.');
        signedOut.model.state.profileGate = null;
        returningProfile.resolve();
        await waitFor(signedOut.page, savedPasskeyVisible);
        await signedOut.page.eval(() => document.dispatchEvent(new Event('visibilitychange')));
        assert.equal(await signedOut.page.eval(savedPasskeyVisible), true);
        assert.deepEqual(reads().map((count, index) => count - beforeReturn[index]), [1, 1, 1],
          'Focus followed by visibility checks access, reads Profile and loads saved passkeys once.');
        receipt.flows.push({ name: 'paired focus and visibility return conceals private Account content and performs one status, Profile and saved-passkey read' });
        const passkeyTrigger = '#security .account-passkeys > button[aria-controls]';
        await click(signedOut.page, passkeyTrigger);
        await waitFor(signedOut.page, selector => {
          const button = document.querySelector(selector);
          const panel = document.getElementById(button?.getAttribute('aria-controls'));
          return button?.getAttribute('aria-expanded') === 'true' && !panel?.hidden
            && Boolean(panel?.querySelector('input[name="passkeyName"]'));
        }, passkeyTrigger);
        await clickText(signedOut.page, catalog.en.settings.security.cancelPasskey);
        await waitFor(signedOut.page, selector => {
          const button = document.querySelector(selector);
          return button?.getAttribute('aria-expanded') === 'false' && document.activeElement === button
            && !document.querySelector('input[name="passkeyName"]');
        }, passkeyTrigger);
        assert.equal(signedOut.model.calls.filter(call => call.path.includes('/passkey/')).length, 0);
        receipt.flows.push({ name: 'passkey disclosure opens with aria-expanded/controls; Cancel unmounts inputs and returns focus; no enrollment endpoint or ceremony' });
        signedOut.model.state.nextSignOut = 'unconfirmed'; await clickText(signedOut.page, catalog.en.settings.security.signOut);
        await waitFor(signedOut.page, text => !document.querySelector('#profile') && document.body.innerText.includes(text), catalog.en.overview.access.logoutUnconfirmed);
        assert.equal(await signedOut.page.eval(() => location.pathname), '/en/account');
        signedOut.model.state.nextSignOut = 'normal';
        await clickText(signedOut.page, catalog.en.overview.access.retryLogout);
        await waitFor(signedOut.page, () => location.pathname === '/en/sign-in' && !!document.querySelector('[data-fixture-destination="sign-in"]'));
        receipt.flows.push({ name: 'name read-only; unconfirmed sign-out stays concealed; confirmed retry reaches sign-in route marker' });
      } finally { returningProfile.resolve(); await signedOut.close(); }
    }

    try {
      const startupDeadline = Date.now() + 60_000;
      for (;;) {
        try {
          const response = await fetch(publicOrigin + '/en/account', { signal: AbortSignal.timeout(2000) });
          if (response.ok) break;
        } catch { /* Wait only for this owned loopback host. */ }
        if (Date.now() >= startupDeadline) throw new Error('Owned fixture host did not become ready.');
        await delay(100);
      }
      browser = await Browser.launch();
      if (selection === 'all' || selection === 'mobile') await renderLayouts();
      const runFlows = selection === 'all' || selection === '--flows-only';
      if (runFlows || selection === 'keep-working') await keepWorking();
      if (runFlows || selection === 'session-retry') await retrySession();
      if (recoverySignIn) {
        await caseLinkSignIn();
        await intakeRecovery();
      }
      if (runFlows || selection === 'password-reset') await requestPasswordReset();
      if (runFlows || selection === 'access-layout') {
        await dashboardAccessLayout();
        await accountAccessLayout();
        await mobileFilingQuestions();
        await conversationSlotLayout();
      }
      if (runFlows) await runExistingFlows();
      assert.deepEqual(receipt.errors, []); assert.deepEqual(receipt.externalRequests, []);
      const after = await hashes();
      receipt.changedSourcePaths = Object.keys(before).filter(name => before[name] !== after[name]);
      assert.deepEqual(receipt.changedSourcePaths, [], 'Consumed source changed during this render window.');
      receipt.status = 'passed';
    } catch (error) { receipt.status = 'failed'; receipt.failure = { message: error.message, stack: error.stack }; throw error; }
    finally {
      receipt.completedAt = new Date().toISOString();
      await browser?.close();
      await writeFile(path.join(output, 'review.json'), JSON.stringify(receipt, null, 2) + '\n');
      child.kill('SIGTERM');
    }
  }

  const [mode, selection = 'all', ...extra] = args;
  const usage = 'Usage: pnpm test account [browser | browser-keep-working | browser-session-retry | browser-intake-recovery | browser-password-reset | browser-access-layout | browser-mobile]';
  if (!mode || mode === '--help') {
    process.stdout.write(`${usage}\n`);
  } else if (mode !== '--run' || extra.length || !['all', 'keep-working', 'session-retry', 'intake-recovery', 'password-reset', 'access-layout', 'mobile', '--flows-only'].includes(selection)) {
    process.stderr.write(`${usage}\n`);
    process.exitCode = 2;
  } else {
    await startWorkspaceHost({ fixtureFile, hostname: 'localhost',
      prepare: options => prepare(options, selection === 'intake-recovery'), onReady: options => run(options, selection) });
  }
}

async function runIdentityBrowser(args, startWorkspaceHost) {
  const app = fileURLToPath(new URL('../../', import.meta.url));
  const fixture = fileURLToPath(new URL('./client-identity-fixture.tsx', import.meta.url));
  assert.ok(args.every(argument => argument === '--run') && args.length <= 1,
    'Usage: node apps/web/tests/browser/account.test.mjs --browser identity [--run]');

  /** Changes only the existing launcher's disposable review app, never product routes. */
  async function prepare({ appDirectory }) {
    await rm(path.join(appDirectory, 'layout.tsx'));
    await rm(path.join(appDirectory, 'page.tsx'));
    const localeRoot = path.join(appDirectory, '[locale]');
    await mkdir(path.join(localeRoot, 'account', 'intake'), { recursive: true });
    await mkdir(path.join(localeRoot, 'account', 'support'), { recursive: true });
    await writeFile(path.join(localeRoot, 'layout.tsx'), `import type { ReactNode } from 'react';
import { notFound } from 'next/navigation';
import localFont from 'next/font/local';
import '../review.css';
const outfit=localFont({src:'../outfit.woff2',weight:'100 900',style:'normal',display:'swap',variable:'--font-jambo-finance-sans'});
export const metadata={title:'Synthetic client identity panel review',robots:{index:false,follow:false}};
export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:string}>}){
 const {locale}=await params;if(locale!=='en'&&locale!=='sw')notFound();
 return <html lang={locale==='sw'?'sw-TZ':'en'} className={outfit.variable} suppressHydrationWarning><body>{children}</body></html>;
}
`);
    await writeFile(path.join(localeRoot, 'account', 'intake', 'page.tsx'), `import Fixture from ${JSON.stringify(fixture)};
export default async function Page({params}:{params:Promise<{locale:'en'|'sw'}>}){
 const {locale}=await params;return <Fixture locale={locale}/>;
}
`);
    await writeFile(path.join(localeRoot, 'account', 'support', 'page.tsx'), `export default function Page(){return <main data-fixture-destination='support'>Synthetic destination only. No support request is made.</main>;}
`);
    const api = path.join(appDirectory, 'api', '[...segments]');
    await mkdir(api, { recursive: true });
    await writeFile(path.join(api, 'route.ts'), `function close(){return new Response(null,{status:404,headers:{'Cache-Control':'private, no-store'}});}
export {close as GET,close as POST,close as PUT,close as PATCH,close as DELETE,close as HEAD,close as OPTIONS};
`);
    const css = path.join(appDirectory, 'review.css');
    await writeFile(css, await readFile(css, 'utf8')
      + '\n@source ' + JSON.stringify(path.join(app, 'src/features/client-account')) + ';'
      + '\n@source ' + JSON.stringify(path.join(app, 'src/features/client-identity')) + ';\n');
  }

  if (!args.includes('--run')) {
    process.stdout.write('Client identity synthetic fixture prepared. No Next/server/browser process started.\n');
    process.stdout.write('After the coordinated runtime window: ./node_modules/.bin/node apps/web/tests/browser/account.test.mjs --browser identity --run\n');
  } else await startWorkspaceHost({ fixtureFile: fixture, hostname: '127.0.0.1', prepare,
    onReady({ publicOrigin, temporaryDirectory, child }) {
      console.log(JSON.stringify({ fixture: 'client-identity-component-only', publicOrigin,
        entryUrl: publicOrigin + '/en/account/intake', swEntryUrl: publicOrigin + '/sw/account/intake',
        launcherPid: process.pid, serverPid: child.pid, temporaryDirectory,
        nativeAuthentication: false, database: false, identityProvider: false, realUploads: false }));
    },
  });
}

async function runPasskeyManagerBrowser(args, startWorkspaceHost) {
  const app = fileURLToPath(new URL('../../', import.meta.url));
  const fixture = fileURLToPath(new URL('./passkey-manager-fixture.tsx', import.meta.url));
  assert.equal(args.length, 0, 'Usage: node tests/browser/account.test.mjs --browser passkey-manager');

  // This code is emitted only inside the helper-owned temporary app. It models UI
  // outcomes, not native credentials, cryptographic ceremonies or database policy.
  const fixtureRouteSource = String.raw`
import { passkeyEnrollmentHeaders } from __VIEWER_HEADERS_MODULE__;
import { isPasskeyId, maximumPasskeyNameLength, passkeyPageSize } from __PASSKEY_CONTRACT_MODULE__;
const origin = __PUBLIC_ORIGIN__;
const viewer = { userId: '11111111-1111-4111-8111-111111111111', sessionId: '22222222-2222-4222-8222-222222222222' };
const signInId = '33333333-3333-4333-8333-333333333333';
const scenarios = ['normal', 'empty', 'paginated', 'stale', 'uncertain-next-rename', 'current-key-removal'];
type Key = { id: string; name: string | null; createdAt: string | null };
function initialKeys(scenario: string): Key[] {
  if (scenario === 'empty') return [];
  if (scenario === 'paginated') return Array.from({ length: 26 }, (_, index) => ({
    id: 'synthetic-passkey-' + String(index + 1).padStart(2, '0'),
    name: 'Saved passkey ' + String(index + 1).padStart(2, '0'),
    createdAt: '2026-11-08T14:20:00.000Z',
  }));
  return [
    { id: 'synthetic-passkey-01', name: 'Synthetic primary passkey', createdAt: '2026-11-08T14:20:00.000Z' },
    { id: 'synthetic-passkey-02', name: 'Workday passkey with a long name for narrow screen checks', createdAt: '2026-11-09T08:15:00.000Z' },
  ];
}
const state = {
  scenario: 'normal', keys: initialKeys('normal'), locked: false, factorChanged: false, uncertainUsed: false,
  revision: '44444444-4444-4444-8444-444444444444',
  counts: { renameRequests: 0, renameWrites: 0, removeRequests: 0, removeWrites: 0, listRequests: 0 },
};
const privateHeaders = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Cookie, Origin, Sec-Fetch-Site' };
function json(value: unknown, status = 200) { return Response.json(value, { status, headers: privateHeaders }); }
function policy() {
  const now = Date.now();
  return {
    state: state.factorChanged ? 'reauthentication-required' : state.locked ? 'locked' : 'active',
    policy: 'client', reason: state.factorChanged ? 'SESSION_FACTOR_CHANGED' : state.locked ? 'SESSION_LOCKED' : null,
    signInId, revision: state.revision, serverNow: new Date(now).toISOString(),
    warningAt: new Date(now + 14 * 60_000).toISOString(), idleExpiresAt: new Date(now + 15 * 60_000).toISOString(),
    absoluteExpiresAt: new Date(now + 8 * 60 * 60_000).toISOString(),
  };
}
function profile() {
  return { viewer, account: { id: viewer.userId, name: 'Synthetic Passkey Tester',
    email: 'passkey-browser@example.invalid', emailVerified: true },
    security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: state.keys.length > 0 }, session: policy() };
}
async function bodyBytes(request: Request, maximumBytes: number): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    const consume = async () => {
      const chunks: Uint8Array[] = []; let size = 0;
      while (true) {
        request.signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > maximumBytes) throw new Error('Fixture body limit exceeded.');
        chunks.push(part.value);
      }
      request.signal.throwIfAborted();
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return bytes;
    };
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => { void reader.cancel().catch(() => {}); reject(new Error('Fixture body interrupted.')); };
      request.signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(abort, 5_000);
    });
    request.signal.throwIfAborted();
    return await Promise.race([consume(), interrupted]);
  } finally {
    clearTimeout(timer);
    if (abort) request.signal.removeEventListener('abort', abort);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
async function body(request: Request): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) throw new Error('Fixture JSON required.');
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await bodyBytes(request, 2_048)));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Fixture object required.');
  return value as Record<string, unknown>;
}
function expectedViewer(request: Request) {
  return request.headers.get(passkeyEnrollmentHeaders.userId) === viewer.userId
    && request.headers.get(passkeyEnrollmentHeaders.sessionId) === viewer.sessionId;
}
function reset(scenario: string) {
  state.scenario = scenario; state.keys = initialKeys(scenario); state.locked = false;
  state.factorChanged = false; state.uncertainUsed = false; state.revision = '44444444-4444-4444-8444-444444444444';
  for (const key of Object.keys(state.counts) as (keyof typeof state.counts)[]) state.counts[key] = 0;
}
async function handle(request: Request) {
  const url = new URL(request.url), suppliedOrigin = request.headers.get('origin');
  if (request.headers.get('host') !== new URL(origin).host
    || (suppliedOrigin !== null && suppliedOrigin !== origin)
    || (request.method !== 'GET' && suppliedOrigin !== origin)
    || (request.headers.get('sec-fetch-site') !== null && request.headers.get('sec-fetch-site') !== 'same-origin')) {
    return json({ code: 'FORBIDDEN' }, 403);
  }
  try {
    if (url.pathname === '/api/fixture-status' && request.method === 'GET' && !url.search) {
      return json({ scenario: state.scenario, keys: state.keys.length, factorChanged: state.factorChanged, ...state.counts });
    }
    if (url.pathname === '/api/fixture-control' && request.method === 'POST' && !url.search) {
      const input = await body(request);
      if (Object.keys(input).length !== 1 || typeof input.scenario !== 'string' || !scenarios.includes(input.scenario)) return json({ code: 'INVALID_REQUEST' }, 400);
      reset(input.scenario); return json({ reset: true, scenario: state.scenario });
    }
    if (url.pathname === '/api/account/profile' && request.method === 'GET' && !url.search) {
      return state.factorChanged || state.locked ? json({ code: 'FORBIDDEN' }, 403) : json(profile());
    }
    if (url.pathname === '/api/account/session/status' && request.method === 'GET' && !url.search) return json(policy());
    if (url.pathname === '/api/account/session/activity' && request.method === 'POST' && !url.search) {
      const input = await body(request);
      if (Object.keys(input).length !== 2 || input.signInId !== signInId || input.revision !== state.revision) return json({ code: 'SESSION_POLICY_CHANGED' }, 409);
      state.revision = crypto.randomUUID(); return json(policy());
    }
    if (url.pathname === '/api/account/session/lock' && request.method === 'POST' && !url.search) {
      const input = await body(request);
      if (Object.keys(input).length !== 1 || input.signInId !== signInId) return json({ code: 'INVALID_REQUEST' }, 400);
      state.locked = true; return json(policy());
    }
    if (url.pathname === '/api/account/intake' && request.method === 'POST' && !url.search) {
      const input = await body(request);
      if (input.operation !== 'list') return json({ code: 'INVALID_REQUEST' }, 400);
      return json({ data: { viewerUserId: viewer.userId, drafts: [] } });
    }
    if (url.pathname === '/api/onboarding/status' && request.method === 'GET' && !url.search) return json({ state: 'signed-out' });
    if (url.pathname === '/api/account/passkeys' && request.method === 'GET') {
      if (!expectedViewer(request)) return json({ code: 'SESSION_CHANGED' }, 409);
      if (state.factorChanged || state.locked) return json({ code: 'SESSION_REQUIRED' }, 401);
      const parameters = [...url.searchParams.keys()];
      if (parameters.some(key => key !== 'after') || url.searchParams.getAll('after').length > 1) return json({ code: 'INVALID_PASSKEY_REQUEST' }, 400);
      const after = url.searchParams.get('after');
      if (after !== null && !isPasskeyId(after)) return json({ code: 'INVALID_PASSKEY_REQUEST' }, 400);
      state.counts.listRequests++;
      const keys = state.keys.filter(key => after === null || key.id > after).slice(0, passkeyPageSize + 1);
      const page = keys.slice(0, passkeyPageSize);
      return json({ viewer, passkeys: page, nextCursor: keys.length > passkeyPageSize ? page.at(-1)!.id : null });
    }
    const match = /^\/api\/account\/passkeys\/([A-Za-z0-9_-]{1,512})$/.exec(url.pathname);
    if (match && ['PATCH', 'DELETE'].includes(request.method) && !url.search) {
      if (!expectedViewer(request)) return json({ code: 'SESSION_CHANGED' }, 409);
      if (state.factorChanged || state.locked) return json({ code: 'SESSION_REQUIRED' }, 401);
      const operation = request.method === 'PATCH' ? 'rename' : 'remove';
      if (operation === 'rename') state.counts.renameRequests++; else state.counts.removeRequests++;
      if (state.scenario === 'stale') return json({ code: 'FRESH_SIGN_IN_REQUIRED' }, 401);
      const key = state.keys.find(key => key.id === match[1]);
      if (!key) return json({ code: 'PASSKEY_NOT_FOUND' }, 404);
      if (operation === 'rename') {
        const input = await body(request);
        if (Object.keys(input).length !== 1 || typeof input.name !== 'string' || !input.name.trim()
          || input.name.trim().length > maximumPasskeyNameLength || /\p{Cc}/u.test(input.name.trim())) return json({ code: 'INVALID_PASSKEY_REQUEST' }, 400);
        key.name = input.name.trim(); state.counts.renameWrites++;
        if (state.scenario === 'uncertain-next-rename' && !state.uncertainUsed) {
          state.uncertainUsed = true; return json({ code: 'PASSKEY_OPERATION_UNCONFIRMED' }, 503);
        }
      } else {
        const length = request.headers.get('content-length');
        if (length !== null && length !== '0') return json({ code: 'INVALID_PASSKEY_REQUEST' }, 400);
        await bodyBytes(request, 0);
        state.keys = state.keys.filter(item => item.id !== key.id); state.counts.removeWrites++;
        if (state.scenario === 'current-key-removal' && key.id === 'synthetic-passkey-01') state.factorChanged = true;
      }
      return json({ viewer, passkeyId: key.id, operation, confirmed: true });
    }
    return json({ code: 'SYNTHETIC_ROUTE_NOT_FOUND' }, 404);
  } catch {
    return json({ code: 'INVALID_REQUEST' }, 400);
  }
}
export const dynamic = 'force-dynamic';
export const GET = handle;
export const POST = handle;
export const PATCH = handle;
export const DELETE = handle;
`;

  async function prepare({ temporaryDirectory, appDirectory, publicOrigin }) {
    const selectedSource = name => JSON.stringify(path.join(app, 'src', name));
    const fixtureModule = JSON.stringify(fixture);
    await symlink(path.join(app, 'public'), path.join(temporaryDirectory, 'public'), 'dir');
    await rm(path.join(appDirectory, 'layout.tsx'));
    await rm(path.join(appDirectory, 'page.tsx'));
    const localeRoot = path.join(appDirectory, '[locale]');
    await mkdir(path.join(localeRoot, 'account'), { recursive: true });
    await writeFile(path.join(localeRoot, 'layout.tsx'), [
      "import type { ReactNode } from 'react';",
      "import { notFound } from 'next/navigation';",
      "import localFont from 'next/font/local';",
      "import '../review.css';",
      'import { PasskeyFixtureRoot } from ' + fixtureModule + ';',
      'import { getNotificationMessages } from ' + selectedSource('features/notifications/messages') + ';',
      "const outfit = localFont({ src: '../outfit.woff2', weight: '100 900', style: 'normal', display: 'swap', variable: '--font-jambo-finance-sans' });",
      "export const metadata = { title: 'Jambo Finance — synthetic passkey UI review', robots: { index: false, follow: false } };",
      "export default async function Layout({children,params}:{children:ReactNode;params:Promise<{locale:'en'|'sw'}>}){",
      " const {locale}=await params; if(locale!=='en'&&locale!=='sw')notFound();",
      " return <html lang={locale==='sw'?'sw-TZ':'en'} className={outfit.variable} suppressHydrationWarning><body>",
      ' <PasskeyFixtureRoot locale={locale} notifications={await getNotificationMessages(locale)}>{children}</PasskeyFixtureRoot>',
      ' </body></html>;',
      '}',
      '',
    ].join('\n'));
    await writeFile(path.join(localeRoot, 'account', 'page.tsx'), [
      'import { PasskeyAccountFixture } from ' + fixtureModule + ';',
      'import { getAuthenticationMessages } from ' + selectedSource('features/authentication/messages') + ';',
      "export default async function Page({params}:{params:Promise<{locale:'en'|'sw'}>}){",
      ' const {locale}=await params;return <PasskeyAccountFixture locale={locale} origin=' + JSON.stringify(publicOrigin)
        + ' authenticationMessages={await getAuthenticationMessages(locale)} />;',
      '}',
      '',
    ].join('\n'));
    const api = path.join(appDirectory, 'api', '[...segments]');
    await mkdir(api, { recursive: true });
    await writeFile(path.join(api, 'route.ts'), fixtureRouteSource
      .replace('__PUBLIC_ORIGIN__', JSON.stringify(publicOrigin))
      .replace('__VIEWER_HEADERS_MODULE__', selectedSource('features/authentication/passkey-enrollment-contract'))
      .replace('__PASSKEY_CONTRACT_MODULE__', selectedSource('features/authentication/passkey-management-contract')));
    const css = path.join(appDirectory, 'review.css');
    await writeFile(css, await readFile(css, 'utf8')
      + '\n@source ' + JSON.stringify(path.join(app, 'src/features/client-account')) + ';'
      + '\n@source ' + JSON.stringify(path.join(app, 'src/features/account-settings')) + ';\n');
  }

  await startWorkspaceHost({
    fixtureFile: fixture, hostname: '127.0.0.1', prepare,
    onReady({ publicOrigin, temporaryDirectory, child }) {
      console.log(JSON.stringify({
        fixture: 'synthetic-passkey-ui-only', publicOrigin, launcherPid: process.pid,
        entryUrl: publicOrigin + '/en/account', serverPid: child.pid, temporaryDirectory,
        nativeAuthentication: false, database: false,
      }));
    },
  });
}
