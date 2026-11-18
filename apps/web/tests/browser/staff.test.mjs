import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import process from 'node:process';
import test, { describe } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import { loadIdentityRouteFixture } from './identity-route-fixture.mjs';

const sections = {
  page: runStaffPageChecks,
  'session-http': runStaffSessionHttpChecks,
  'session-request': runStaffSessionRequestChecks,
  'workspace-http': runStaffWorkspaceHttpChecks,
  'session-policy-routes': runSessionPolicyRouteChecks,
  'session-controller': runStaffSessionControllerChecks,
  'workspace-db': runStaffWorkspaceDatabaseChecks,
};

const section = process.env.JAMBO_TEST_SECTION ?? 'page';
assert.ok(Object.hasOwn(sections, section), `Unknown staff test section: ${section}`);
await sections[section]();

async function runStaffPageChecks() {
  const requireApp = createRequire(new URL('../../package.json', import.meta.url));
  const ts = requireApp('typescript');
  const messageSequenceFile = new URL('../../src/lib/message-sequence.ts', import.meta.url);
  const messageSequence = await import(messageSequenceFile);

  const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 };
  async function compileSource(name) {
    const source = await readFile(new URL(`../../src/features/tax-filing-cases/${name}.ts`, import.meta.url), 'utf8');
    return ts.transpileModule(source, { compilerOptions }).outputText;
  }

  const { AbortController, DOMException, Response } = globalThis;
  const response = (value, options = {}) => new Response(JSON.stringify(value), {
    headers: { 'content-type': 'application/json; charset=utf-8' }, ...options,
  });
  const signal = () => new AbortController().signal;

  function loadClient(compiled, fetch) {
    const loaded = { exports: {} };
    new Function('module', 'exports', 'fetch', 'DOMException', compiled)(loaded, loaded.exports, fetch, DOMException);
    return loaded.exports;
  }

  describe('Staff workspace', () => {
    function find(element, predicate) {
      if (!element || typeof element !== 'object') return null;
      if (predicate(element)) return element;
      for (const child of [element.props?.children].flat(Infinity)) {
        const result = find(child, predicate);
        if (result) return result;
      }
      return null;
    }

    test('Staff Account Security keeps its localized password reset link', async () => {
      const jsxRuntime = requireApp('react/jsx-runtime');
      const Button = () => null, Link = () => null;
      const presentation = { 'react/jsx-runtime': jsxRuntime,
        '@/components/controls/button': { Button }, '@/localization/navigation': { Link } };

      async function loadFeature(name, dependencies) {
        const fileName = `${name}.tsx`;
        const source = await readFile(new URL(`../../src/features/${fileName}`, import.meta.url), 'utf8');
        const compiled = ts.transpileModule(source, {
          fileName, compilerOptions: { ...compilerOptions, jsx: ts.JsxEmit.ReactJSX },
        }).outputText;
        const loaded = { exports: {} };
        new Function('module', 'exports', 'require', compiled)(loaded, loaded.exports, dependency => {
          assert.ok(Object.hasOwn(dependencies, dependency), `Unexpected Staff Account dependency: ${dependency}`);
          return dependencies[dependency];
        });
        return loaded.exports;
      }

      function find(element, predicate) {
        if (!element || typeof element !== 'object') return null;
        if (predicate(element)) return element;
        for (const child of [element.props?.children].flat(Infinity)) {
          const found = find(child, predicate);
          if (found) return found;
        }
        return null;
      }

      const settings = await loadFeature('account-settings/sections', { ...presentation, './settings.css': {} });
      const profile = { viewer: { userId: 'fixture-staff' },
        account: { name: 'Staff Fixture', email: 'staff@example.invalid', emailVerified: true },
        security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: false } };

      for (const locale of ['en', 'sw']) {
        const [staffLabels, settingsLabels] = await Promise.all([
          readFile(new URL(`../../message-catalogs/staff-workspace/${locale}.json`, import.meta.url), 'utf8'),
          readFile(new URL(`../../message-catalogs/account/settings/${locale}.json`, import.meta.url), 'utf8'),
        ]).then(values => values.map(value => JSON.parse(value)));
        const { WorkspaceAccountPage } = await loadFeature('staff-workspace/account', {
          ...presentation, react: { useEffect() {}, useState: initial => [initial === null ? profile : initial, () => {}] },
          '@/features/account-settings/sections': settings,
          '@/features/account-settings/labels': { accountSettingsLabels: { [locale]: settingsLabels } },
          '@/features/client-account/account-client': {}, '@/features/client-account/labels': { clientAccountLabels: { [locale]: {} } },
          './context': { useWorkspace: () => ({ locale, labels: staffLabels,
            state: { admission: { viewer: profile.viewer, membership: { role: 'staff' } } } }) },
          './account-skeleton': { WorkspaceAccountSurface: () => null, WorkspaceAccountSettingsSkeleton: () => null },
        });
        const account = find(WorkspaceAccountPage(), element => element.props?.viewer === profile.viewer.userId);
        assert.ok(account, locale);
        const security = find(account.type(account.props), element => element.type === settings.AccountSecurity);
        assert.ok(security, locale);
        const passwordAction = find(security.type(security.props), element => element.props?.children === settingsLabels.security.resetPassword);
        assert.equal(passwordAction?.type, Link, locale);
        assert.equal(passwordAction.props.href, '/forgot-password', locale);
        assert.equal(passwordAction.props['aria-expanded'], undefined, locale);
      }
    });

    describe('Controller', async () => {
      const app = fileURLToPath(new URL('../../', import.meta.url));
      const { Response } = globalThis;
      const names = ['staff-workspace/controller', 'staff-workspace/http-client', 'staff-session/controller', 'staff-session/http-client',
        'tax-filing-cases/conversation-controller', 'tax-filing-cases/list-controller', 'tax-filing-cases/list-client', 'authentication/reauthentication-state',
        '../lib/route-identifiers'];
      const sources = new Map(await Promise.all(names.map(async name => {
        const filename = path.join(app, 'src/features', `${name}.ts`);
        return [filename, ts.transpileModule(await readFile(filename, 'utf8'), { compilerOptions: {
          module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
        } }).outputText];
      })));
      function load(ports = {}) {
        const cache = new Map();
        function read(filename) {
          if (cache.has(filename)) return cache.get(filename).exports;
          assert.ok(sources.has(filename), `Unexpected fixture import: ${filename}`);
          const entry = { exports: {} }; cache.set(filename, entry);
          function require(name) {
            if (name === '../../lib/message-sequence') return messageSequence;
            if (name.endsWith('authentication/session-change')) return { notifySessionChange: () => ports.notify?.() };
            if (name.endsWith('staff-session/http-client')) return { ...read(path.resolve(path.dirname(filename), `${name}.ts`)), createStaffSessionHttpPort: endpoint => {
              assert.equal(endpoint, '/api/staff-workspace/session'); return ports.session;
            } };
            if (name.endsWith('tax-filing-cases/list-client')) return { ...read(path.resolve(path.dirname(filename), `${name}.ts`)),
              createConversationListHttpClient: () => ports.list };
            if (name.endsWith('tax-filing-cases/conversation-client')) return { createConversationHttpClient: () => ports.conversation };
            return read(path.resolve(path.dirname(filename), `${name}.ts`));
          }
          new Function('require', 'module', 'exports', sources.get(filename))(require, entry, entry.exports);
          return entry.exports;
        }
        return name => read(path.join(app, 'src/features', `${name}.ts`));
      }
      const policy = (extra = {}) => ({ state: 'active', policy: 'staff', reason: null,
        signInId: '0597cd38-1dd8-4b10-a345-a17068691da1', revision: '18399bb4-e9b7-427c-8891-000000000001',
        serverNow: new Date().toISOString(), warningAt: new Date(Date.now() + 240_000).toISOString(),
        idleExpiresAt: new Date(Date.now() + 300_000).toISOString(), absoluteExpiresAt: new Date(Date.now() + 28_800_000).toISOString(), ...extra });
      const admission = (viewer = 'staff-a', manager = false, work = true) => ({
        viewer: { userId: viewer, sessionId: viewer + '-native-session', fullName: viewer, email: `${viewer}@example.invalid` },
        membership: { role: manager ? 'admin' : 'staff', state: 'active', revision: 1 },
        sessionPolicy: policy(), capabilities: { caseConversations: work, manageCaseConversations: manager,
          generalSupport: manager, manageGeneralSupport: manager },
      });
      function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
      function fixture(options = {}) {
        const calls = [];
        const ports = {
          notify: options.notify,
          session: { status: async () => policy(), activity: async () => policy(), lock: async () => policy({ state: 'locked' }), ...options.session },
          list: { async list(input, signal) {
            calls.push({ input, signal });
            return options.list ? options.list(input, signal) : { scope: input.scope, viewerUserId: 'staff-a', taxFilingCases: [], nextCursor: null };
          } }, conversation: options.conversation ?? {},
        };
        const modules = load(ports), exports = modules('staff-workspace/controller');
        const readAdmission = options.admission ?? (async () => admission());
        const client = { admission: readAdmission, request: async () => ({}), async entry(signal, target) {
          if (options.entry) return options.entry(signal, target);
          const sessionPolicy = await ports.session.status(signal);
          const admitted = sessionPolicy.state === 'active' || sessionPolicy.state === 'warning';
          const access = admitted ? await readAdmission(signal) : null;
          return { sessionPolicy, admission: access ? { ...access, sessionPolicy } : null };
        } };
        return { controller: exports.createWorkspaceController(client), calls,
          WorkspaceRequestError: modules('staff-workspace/http-client').WorkspaceRequestError };
      }
      async function ready(controller) { await controller.refresh(); await setImmediate(); }
      function hidden(controller, phase = 'concealed') {
        assert.equal(controller.getSnapshot().phase, phase);
        assert.equal(controller.getSnapshot().admission, null);
        assert.deepEqual(controller.conversations.getSnapshot().rows, []);
        assert.equal(controller.conversation.getSnapshot().workspace, null);
      }

      test('workspace admits current staff and managers through the same session controller', async () => {
        for (const manager of [false, true]) {
          const f = fixture({ admission: async () => admission('staff-a', manager) });
          await ready(f.controller);
          assert.equal(f.controller.getSnapshot().phase, 'active');
          assert.equal(f.calls.length, 0);
          await f.controller.loadConversations();
          await f.controller.loadConversations();
          assert.equal(f.calls.length, 1);
          assert.equal(f.calls[0].input.scope, manager ? 'manager' : 'staff');
          f.controller.dispose();
        }
        const noWork = fixture({ admission: async () => admission('staff-a', false, false) });
        await ready(noWork.controller); await noWork.controller.loadConversations(); assert.equal(noWork.calls.length, 0);
        assert.equal(noWork.controller.getSnapshot().phase, 'active'); noWork.controller.dispose();
      });

      test('hidden-tab concealment aborts late admission before any module read', async () => {
        const pending = deferred(); let signal;
        const f = fixture({ admission: current => { signal = current; return pending.promise; } });
        const refresh = f.controller.refresh(); await setImmediate(); f.controller.session.conceal(); hidden(f.controller);
        assert.equal(signal.aborted, true);
        pending.resolve(admission()); await refresh; hidden(f.controller); assert.equal(f.calls.length, 0);
        f.controller.dispose();
      });

      test('case entry and tab return consume a fresh response once, after current admission', async () => {
        const id = '0597cd38-1dd8-4b10-a345-a17068691da1';
        let entries = 0, reads = 0;
        const f = fixture({
          entry: async (_signal, target) => {
            assert.deepEqual(target, { taxFilingCaseId: id });
            const current = admission();
            return { sessionPolicy: current.sessionPolicy, admission: current, case: { kind: 'conversation', data: {
              viewerUserId: current.viewer.userId, workspace: { taxFilingCase: { id }, access: { kind: 'staff' },
                supportTeam: {}, permissions: {}, messages: [{ number: String(++entries) }] },
            } } };
          },
          conversation: { async read() { reads++; throw new Error('Unexpected second read'); } },
        });
        f.controller.setEntryTarget({ taxFilingCaseId: id });
        await ready(f.controller); await f.controller.selectConversation(id);
        assert.equal(f.controller.conversation.getSnapshot().workspace.messages[0].number, '1');
        f.controller.conversation.setDraft('Unsaved reply');
        f.controller.session.conceal(); hidden(f.controller);
        await ready(f.controller); await f.controller.selectConversation(id);
        assert.equal(f.controller.conversation.getSnapshot().workspace.messages[0].number, '2');
        assert.equal(f.controller.conversation.getSnapshot().draft, 'Unsaved reply');
        assert.equal(reads, 0);
        f.controller.dispose();
      });

      function detailEntry(caseId, current) {
        return { sessionPolicy: current.sessionPolicy, admission: current, case: { kind: 'conversation', data: {
          viewerUserId: current.viewer.userId, workspace: { taxFilingCase: { id: caseId }, access: { kind: 'staff' },
            supportTeam: {}, permissions: {}, messages: [{ number: '1' }] },
        } } };
      }
      function queueEntry(current, rows, scope = 'staff') {
        return { sessionPolicy: current.sessionPolicy, admission: current, case: { kind: 'inbox', data: {
          scope, viewerUserId: current.viewer.userId, taxFilingCases: rows, nextCursor: null,
        } } };
      }

      test('visible case detail dispatches the queue concurrently and renders the admitted thread without it', async () => {
        const id = '0597cd38-1dd8-4b10-a345-a17068691da1';
        const current = admission(), primary = deferred(), queue = deferred(), targets = [];
        const row = { id, revision: 1 };
        const f = fixture({
          entry: async (_signal, target) => {
            targets.push(target);
            return target.taxFilingCaseId ? primary.promise : queue.promise;
          },
          conversation: { async read() { throw new Error('Unexpected second thread read'); } },
        });
        try {
          f.controller.setEntryTarget({ taxFilingCaseId: id }, () => true);
          const refresh = f.controller.refresh();
          await setImmediate();
          assert.equal(targets.length, 2);
          assert.ok(targets.some(target => target.taxFilingCaseId === id));
          assert.ok(targets.some(target => Object.keys(target).length === 0));
          assert.equal(f.controller.getSnapshot().admission, null);
          primary.resolve(detailEntry(id, current));
          await setImmediate();
          assert.equal(f.controller.getSnapshot().phase, 'active');
          await f.controller.selectConversation(id);
          assert.equal(f.controller.conversation.getSnapshot().workspace.taxFilingCase.id, id);
          assert.deepEqual(f.controller.conversations.getSnapshot().rows, []);

          const opening = f.controller.loadConversations();
          const repeated = f.controller.loadConversations();
          await setImmediate();
          assert.deepEqual(f.controller.conversations.getSnapshot().rows, []);
          queue.resolve(queueEntry(current, [row]));
          await Promise.all([opening, repeated, refresh]);
          await f.controller.loadConversations();
          assert.deepEqual(f.controller.conversations.getSnapshot().rows, [row]);
          assert.equal(f.calls.length, 0);
          assert.equal(targets.length, 2);
        } finally { f.controller.dispose(); }
      });

      test('a queue transport failure uses the protected list while conflicting admission conceals the workspace', async () => {
        const id = '0597cd38-1dd8-4b10-a345-a17068691da1';
        const current = admission(), fallbackRow = { id: 'fallback' };
        for (const variant of ['failure', 'denial', 'session', 'retained sign-in', 'membership', 'scope']) {
          let queueEntries = 0;
          const f = fixture({
            entry: async (_signal, target) => {
              if (target.taxFilingCaseId) return detailEntry(id, current);
              queueEntries++;
              if (variant === 'failure') throw new Error('Synthetic queue failure');
              if (variant === 'denial') return { sessionPolicy: current.sessionPolicy, admission: null };
              const companion = globalThis.structuredClone(current);
              if (variant === 'session') companion.viewer.sessionId = 'different-native-session';
              if (variant === 'retained sign-in') companion.sessionPolicy.signInId = 'different-sign-in';
              if (variant === 'membership') companion.membership.revision++;
              return queueEntry(companion, [{ id: 'unusable' }], variant === 'scope' ? 'manager' : 'staff');
            },
            list: async input => ({ scope: input.scope, viewerUserId: current.viewer.userId,
              taxFilingCases: [fallbackRow], nextCursor: null }),
          });
          try {
            f.controller.setEntryTarget({ taxFilingCaseId: id }, () => true);
            await ready(f.controller);
            await f.controller.loadConversations();
            assert.equal(queueEntries, 1, variant);
            if (variant === 'failure') {
              assert.deepEqual(f.controller.conversations.getSnapshot().rows, [fallbackRow]);
              assert.equal(f.calls.length, 1);
              assert.equal(f.calls[0].input.scope, 'staff');
            } else {
              assert.deepEqual(f.controller.conversations.getSnapshot().rows, [], variant);
              assert.equal(f.controller.getSnapshot().admission, null, variant);
              assert.equal(f.calls.length, 0, variant);
            }
          } finally { f.controller.dispose(); }
        }
      });

      test('hidden-width detail skips queue prefetch and concealment discards a late wide response', async () => {
        const id = '0597cd38-1dd8-4b10-a345-a17068691da1', current = admission(), late = deferred();
        let wide = false, queueSignal, queued = 0;
        const f = fixture({
          entry: async (signal, target) => {
            if (target.taxFilingCaseId) return detailEntry(id, current);
            queued++;
            queueSignal = signal;
            return queued === 1 ? late.promise : queueEntry(current, [{ id: 'fresh' }]);
          },
        });
        try {
          f.controller.setEntryTarget({ taxFilingCaseId: id }, () => wide);
          await ready(f.controller);
          assert.equal(queued, 0);
          assert.equal(f.calls.length, 0);
          wide = true;
          await ready(f.controller);
          assert.equal(queued, 1);
          const opening = f.controller.loadConversations();
          f.controller.session.conceal();
          hidden(f.controller);
          assert.equal(queueSignal.aborted, true);
          late.resolve(queueEntry(current, [{ id: 'late' }]));
          await opening;
          hidden(f.controller);
          await ready(f.controller);
          await f.controller.loadConversations();
          assert.equal(queued, 2);
          assert.equal(f.calls.length, 0);
          assert.deepEqual(f.controller.conversations.getSnapshot().rows, [{ id: 'fresh' }]);
        } finally { f.controller.dispose(); }
      });

      test('a late Case queue cannot replace rows or a cursor after the same user signs in again', async () => {
        const id = '0597cd38-1dd8-4b10-a345-a17068691da1';
        const sessionA = admission(), sessionB = globalThis.structuredClone(sessionA);
        sessionB.viewer.sessionId = 'replacement-native-session';
        sessionB.sessionPolicy.signInId = 'c28d79db-9eae-4d1c-8487-17b6d46c1cc4';
        const late = deferred(), calls = [], visibleRows = [];
        const currentRow = { id: 'current-case' }, oldRow = { id: 'old-case' };
        const currentCursor = { id: currentRow.id, createdAt: '2026-11-14T18:00:01.000001Z' };
        const oldCursor = { id: oldRow.id, createdAt: '2026-11-14T18:00:00.000001Z' };
        function queue(viewer, row, cursor) {
          const result = queueEntry(viewer, [row]);
          result.case.data.nextCursor = cursor;
          return result;
        }
        let current = sessionA;
        const f = fixture({
          entry: async (signal, target) => {
            if (target.taxFilingCaseId) return detailEntry(id, current);
            calls.push({ viewer: current.viewer, signal });
            // Simulate a response received despite transport cancellation.
            return current === sessionA ? late.promise : queue(sessionB, currentRow, currentCursor);
          },
          list: async input => ({ scope: input.scope, viewerUserId: sessionB.viewer.userId, taxFilingCases: [], nextCursor: null }),
        });
        const controller = f.controller;
        const stop = controller.conversations.subscribe(() => visibleRows.push(...controller.conversations.getSnapshot().rows));
        try {
          controller.setEntryTarget({ taxFilingCaseId: id }, () => true);
          await ready(controller);
          await controller.selectConversation(id);
          const oldOpening = controller.loadConversations();
          assert.equal(calls.length, 1);
          assert.equal(calls[0].viewer.sessionId, sessionA.viewer.sessionId);

          controller.session.conceal();
          hidden(controller);
          assert.equal(calls[0].signal.aborted, true);
          current = sessionB;
          await ready(controller);
          await controller.selectConversation(id);
          await controller.loadConversations();
          assert.equal(calls.length, 2);
          assert.equal(calls[1].viewer.sessionId, sessionB.viewer.sessionId);
          assert.deepEqual(controller.conversations.getSnapshot().rows, [currentRow]);
          assert.deepEqual(controller.conversations.getSnapshot().nextCursor, currentCursor);

          late.resolve(queue(sessionA, oldRow, oldCursor));
          await oldOpening;
          assert.equal(controller.getSnapshot().admission.viewer.sessionId, sessionB.viewer.sessionId);
          assert.deepEqual(controller.conversations.getSnapshot().rows, [currentRow]);
          assert.deepEqual(controller.conversations.getSnapshot().nextCursor, currentCursor);
          assert.equal(visibleRows.some(row => row.id === oldRow.id), false);
          assert.equal(f.calls.length, 0);
          await controller.conversations.nextPage();
          assert.deepEqual(f.calls.map(call => call.input.cursor), [currentCursor]);
        } finally {
          stop();
          controller.dispose();
        }
      });

      test('a case entry whose route changed while waiting cannot supply another inbox or thread', async () => {
        const pending = deferred(); let seenTarget;
        const f = fixture({ entry: async (_signal, target) => { seenTarget = target; return pending.promise; } });
        f.controller.setEntryTarget({ taxFilingCaseId: '0597cd38-1dd8-4b10-a345-a17068691da1' });
        const refresh = f.controller.refresh(); await setImmediate();
        assert.ok(seenTarget.taxFilingCaseId);
        f.controller.setEntryTarget({});
        const current = admission();
        pending.resolve({ sessionPolicy: current.sessionPolicy, admission: current, case: { kind: 'conversation', status: 403 } });
        await refresh;
        await f.controller.loadConversations();
        assert.equal(f.calls.length, 1);
        assert.deepEqual(f.controller.conversations.getSnapshot().rows, []);
        f.controller.dispose();
      });

      test('Members entry data follows fresh admission and cannot cross a route change or session', async () => {
        const pending = deferred();
        const current = admission('admin-a', true);
        const membersPage = { viewer: { userId: current.viewer.userId, sessionId: current.viewer.sessionId }, members: [], nextAfter: null };
        let next = pending.promise;
        const f = fixture({ entry: async (_signal, target) => {
          assert.deepEqual(target, { members: true });
          return { sessionPolicy: current.sessionPolicy, admission: current, membersPage: await next };
        } });
        try {
          const controller = f.controller;
          controller.setEntryTarget({ members: true });
          const read = controller.refresh(); await setImmediate();
          controller.setEntryTarget(undefined);
          controller.setEntryTarget({ members: true });
          pending.resolve(membersPage); await read;
          assert.equal(controller.readEntryMembersPage(), undefined);
          next = Promise.resolve(membersPage);
          await ready(controller);
          assert.deepEqual(controller.readEntryMembersPage(), membersPage);
          assert.deepEqual(controller.readEntryMembersPage(), membersPage, 'Effect replay retains the same admitted first page');
          controller.session.conceal(); hidden(controller);
          assert.equal(controller.readEntryMembersPage(), undefined);
          next = Promise.resolve({ ...membersPage, viewer: { ...membersPage.viewer, sessionId: 'previous-session' } });
          await ready(controller);
          assert.equal(controller.readEntryMembersPage(), undefined);
        } finally { f.controller.dispose(); }
      });

      test('Overview summary stays on its exact native admission, route and epoch', async () => {
        const pending = deferred();
        const current = admission('admin-a', true);
        const viewer = { userId: current.viewer.userId, sessionId: current.viewer.sessionId };
        const overviewSummary = { viewer, activeMembers: 2, pendingInvitations: 1, conversationsShown: 0 };
        let next = pending.promise;
        const f = fixture({ entry: async (_signal, target) => {
          assert.deepEqual(target, { overview: true });
          return { sessionPolicy: current.sessionPolicy, admission: current, overviewSummary: await next };
        } });
        try {
          const controller = f.controller;
          controller.setEntryTarget({ overview: true });
          const read = controller.refresh();
          await setImmediate();
          controller.setEntryTarget({});
          controller.setEntryTarget({ overview: true });
          pending.resolve(overviewSummary);
          await read;
          assert.equal(controller.readEntryOverviewSummary(), undefined);
          await ready(controller);
          assert.deepEqual(controller.readEntryOverviewSummary(), overviewSummary);
          controller.session.conceal(); hidden(controller);
          assert.equal(controller.readEntryOverviewSummary(), undefined);
          next = Promise.resolve({ ...overviewSummary, viewer: { ...viewer, sessionId: 'previous-session' } });
          await ready(controller);
          assert.equal(controller.readEntryOverviewSummary(), undefined);
        } finally { f.controller.dispose(); }
      });

      test('a restored account must receive fresh admission and cannot reuse the previous list', async () => {
        let viewer = 'staff-a';
        const f = fixture({ admission: async () => admission(viewer), list: async ({ scope }) => ({
          scope, viewerUserId: viewer, taxFilingCases: [{ id: viewer }], nextCursor: null,
        }) });
        await ready(f.controller); await f.controller.loadConversations();
        assert.equal(f.controller.conversations.getSnapshot().rows[0].id, 'staff-a');
        f.controller.session.conceal(); hidden(f.controller);
        viewer = 'staff-b'; await ready(f.controller);
        assert.equal(f.controller.getSnapshot().admission.viewer.userId, 'staff-b');
        assert.deepEqual(f.controller.conversations.getSnapshot().rows, []);
        await f.controller.loadConversations();
        assert.deepEqual(f.controller.conversations.getSnapshot().rows.map(row => row.id), ['staff-b']);
        f.controller.dispose();
      });

      test('a cookie identity change between admission and module response conceals the workspace', async () => {
        const f = fixture({ list: async ({ scope }) => ({ scope, viewerUserId: 'staff-b',
          taxFilingCases: [{ id: 'PRIVATE_OTHER_ACCOUNT' }], nextCursor: null }) });
        await ready(f.controller); await f.controller.loadConversations(); hidden(f.controller, 'unavailable');
        assert.ok(!JSON.stringify(f.controller.getSnapshot()).includes('PRIVATE_OTHER_ACCOUNT'));
        f.controller.dispose();
      });

      test('locked status cannot reveal membership or dispatch protected data', async () => {
        let admissions = 0;
        const f = fixture({ session: { status: async () => policy({ state: 'locked' }) },
          admission: async () => { admissions++; return admission(); } });
        await ready(f.controller); hidden(f.controller);
        assert.equal(admissions, 0); assert.equal(f.calls.length, 0); f.controller.dispose();
      });

      test('session eligibility denial and transport failure expose recovery without a loading loop', async () => {
        for (const statusCode of [403, 503]) {
          const f = fixture({ session: { status: async () => { throw Object.assign(new Error('PRIVATE_DETAIL'), { statusCode }); } } });
          await ready(f.controller); hidden(f.controller, 'unavailable');
          assert.equal(f.controller.getSnapshot().error, statusCode === 403 ? 'WORKSPACE_REQUIRED' : 'WORKSPACE_UNAVAILABLE');
          assert.equal(f.calls.length, 0); f.controller.dispose();
        }
      });

      test('conversation list/detail401 conceals and reconciles current session while module403 remains a case denial', async () => {
        for (const surface of ['list', 'detail']) for (const statusCode of [401, 403]) {
          let reads = 0;
          const f = fixture({
            session: { status: async () => {
              if (++reads === 1) return policy();
              throw Object.assign(new Error('Synthetic missing session'), { statusCode: 401 });
            } },
            ...(surface === 'list' ? { list: async () => { throw Object.assign(new Error('Synthetic module denial'), { statusCode }); } }
              : { conversation: { read: async () => { throw Object.assign(new Error('Synthetic module denial'), { statusCode }); } } }),
          });
          await ready(f.controller);
          if (surface === 'detail') { await f.controller.selectConversation('33333333-3333-4333-8333-333333333333'); await setImmediate(); }
          else { await f.controller.loadConversations(); await setImmediate(); }
          if (statusCode === 401) {
            assert.equal(reads, 2); hidden(f.controller);
            assert.equal(f.controller.session.getSnapshot().phase, 'reauthenticate');
            assert.equal(f.controller.session.getSnapshot().sessionRequired, true);
          } else {
            assert.equal(reads, 1); assert.equal(f.controller.getSnapshot().phase, 'active');
            assert.equal(f.controller.session.getSnapshot().sessionRequired, false);
          }
          f.controller.dispose();
        }
      });

      test('entry401 gives the sign-in path with no second admission request', async () => {
        let reads = 0;
        const f = fixture({
          session: { status: async () => { if (++reads === 1) return policy(); throw Object.assign(new Error('Synthetic missing session'), { statusCode: 401 }); } },
          admission: async () => { throw new f.WorkspaceRequestError('SESSION_REQUIRED', 401); },
        });
        await ready(f.controller); hidden(f.controller);
        assert.equal(reads, 1); assert.equal(f.controller.session.getSnapshot().sessionRequired, true);
        assert.equal(f.calls.length, 0); f.controller.dispose();
      });

      test('a module401 with a contradictory active session stays concealed without an automatic retry loop', async () => {
        let reads = 0, unavailable = true;
        const f = fixture({
          session: { status: async () => { reads++; return policy(); } },
          list: async ({ scope }) => {
            if (unavailable) throw Object.assign(new Error('Synthetic contradictory401'), { statusCode: 401 });
            return { scope, viewerUserId: 'staff-a', taxFilingCases: [], nextCursor: null };
          },
        });
        await ready(f.controller); await f.controller.loadConversations(); await setImmediate(); hidden(f.controller, 'unavailable');
        assert.equal(reads, 2); assert.equal(f.calls.length, 1);
        assert.equal(f.controller.session.getSnapshot().sessionRequired, false);
        unavailable = false; await ready(f.controller); await f.controller.loadConversations();
        assert.equal(reads, 3); assert.equal(f.calls.length, 2); assert.equal(f.controller.getSnapshot().phase, 'active');
        f.controller.dispose();
      });

      test('a synchronous admission listener may conceal before a module request starts', async () => {
        const f = fixture();
        f.controller.subscribe(() => { if (f.controller.getSnapshot().phase === 'active') f.controller.denied(); });
        await ready(f.controller); hidden(f.controller, 'unavailable'); assert.equal(f.calls.length, 0);
        f.controller.dispose();
      });

      test('disposing an active request prevents late state and module work', async () => {
        const gate = deferred(); const f = fixture({ admission: () => gate.promise });
        const refresh = f.controller.refresh(); await setImmediate(); f.controller.dispose(); const last = f.controller.getSnapshot();
        gate.resolve(admission()); await refresh; assert.equal(f.controller.getSnapshot(), last); assert.equal(f.calls.length, 0);
      });

      test('workspace HTTP transport rejects redirects, HTML, oversized and malformed responses', async () => {
        const { createWorkspaceClient } = load()('staff-workspace/http-client');
        const saved = globalThis.fetch;
        try {
          for (const response of [new Response('private proxy detail'), Response.json([]), Response.json({}),
            Response.json({ data: 'x'.repeat(262_144) })]) {
            globalThis.fetch = async () => response;
            await assert.rejects(createWorkspaceClient().request('overview'), error => error.code === 'WORKSPACE_UNAVAILABLE');
          }
          globalThis.fetch = async (endpoint, init) => {
            assert.equal(endpoint, '/api/staff-workspace'); assert.equal(init.redirect, 'error');
            assert.equal(init.cache, 'no-store'); assert.equal(init.credentials, 'same-origin');
            assert.equal(init.headers['x-jambo-finance-locale'], 'sw'); assert.ok(init.signal);
            assert.deepEqual(JSON.parse(init.body), { operation: 'listMembers', input: { limit: 50 } });
            return Response.json({ data: { members: [], nextAfter: null } });
          };
          assert.deepEqual(await createWorkspaceClient().request('listMembers', { limit: 50 }, undefined, 'sw'), { members: [], nextAfter: null });
          assert.throws(() => createWorkspaceClient('https://elsewhere.invalid/api'), /same-origin/);
        } finally { globalThis.fetch = saved; }
      });

      const receipt = (userId = 'staff-a', factorMethod = 'totp') => ({ state: 'authenticated',
        account: { id: userId, email: userId + '@example.invalid', emailVerified: true },
        session: { id: 'fresh-native-session', factorMethod }, authenticator: 'verified', recoveryCodesVersion: 'saved',
        recoveryCodesAcknowledgedVersion: 'saved', hasPasskey: true, setupComplete: true });
      const nextGroup = '22222222-2222-4222-8222-222222222222';

      test('Admin workspace reauthentication requires a new retained sign-in group and fresh authorized admission', async () => {
        for (const method of ['totp', 'passkey']) {
          let group = policy().signInId, hints = 0;
          const current = () => policy({ policy: 'admin', signInId: group });
          const f = fixture({ session: { status: async () => current() }, notify: () => hints++,
            admission: async () => { const value = admission('staff-a', true); return { ...value,
              viewer: { ...value.viewer, sessionId: group === nextGroup ? 'fresh-native-session' : value.viewer.sessionId }, sessionPolicy: current() }; } });
          await ready(f.controller); f.controller.reauthenticate('dialog'); hidden(f.controller);
          assert.equal(await f.controller.resumeAfterReauthentication(receipt('staff-a', method)), 'unavailable');
          hidden(f.controller); assert.equal(hints, 1, 'A confirmed native cookie change warns other tabs even if admission fails.');
          group = nextGroup;
          assert.equal(await f.controller.resumeAfterReauthentication(receipt('staff-a', method)), 'resumed');
          assert.equal(f.controller.getSnapshot().phase, 'active'); assert.equal(hints, 1);
          assert.equal(f.controller.getSnapshot().admission.sessionPolicy.signInId, nextGroup); f.controller.dispose();
        }
      });

      test('closed modal ignores late admission, remains concealed after focus and requires an explicit new attempt', async () => {
        const gate = deferred(); let delayed = false, group = policy().signInId;
        const current = () => policy({ policy: 'admin', signInId: group });
        const f = fixture({ session: { status: async () => current() }, admission: async () => delayed ? gate.promise
          : { ...admission(), sessionPolicy: current() } });
        await ready(f.controller); f.controller.reauthenticate('dialog'); delayed = true; group = nextGroup;
        const pending = f.controller.resumeAfterReauthentication(receipt()); await setImmediate();
        const key = f.controller.getSnapshot().reauthenticationKey; f.controller.closeReauthentication();
        gate.resolve({ ...admission(), sessionPolicy: current() }); assert.equal(await pending, 'ignored'); hidden(f.controller);
        await f.controller.session.resume(); await setImmediate(); hidden(f.controller);
        assert.equal(f.controller.getSnapshot().reauthenticationOpen, false);
        f.controller.reopenReauthentication(); assert.ok(f.controller.getSnapshot().reauthenticationKey > key);
        f.controller.dispose();
      });

      test('workspace membership denial, recovery and late cookie changes cannot restore the old workspace', async () => {
        for (const failure of ['403', '503', 'other-cookie']) {
          let changed = false, hints = 0;
          const current = () => policy({ policy: 'admin', ...(changed ? { signInId: nextGroup } : {}) });
          const f = fixture({ session: { status: async () => current() }, notify: () => hints++, admission: async () => {
            if (changed && failure !== 'other-cookie') throw new f.WorkspaceRequestError('WORKSPACE_REQUIRED', Number(failure));
            return { ...admission(changed ? 'staff-b' : 'staff-a'), sessionPolicy: current() };
          } });
          await ready(f.controller); f.controller.reauthenticate('dialog'); changed = true;
          assert.equal(await f.controller.resumeAfterReauthentication(receipt()), failure === '403' ? 'forbidden' : 'unavailable');
          hidden(f.controller); assert.equal(hints, 1);
          assert.equal(await f.controller.resumeAfterReauthentication(receipt()), failure === '403' ? 'forbidden' : 'unavailable');
          assert.equal(hints, 1); f.controller.dispose();
        }
        let hints = 0;
        const f = fixture({ notify: () => hints++ }); await ready(f.controller); f.controller.reauthenticate('dialog');
        assert.equal(await f.controller.resumeAfterReauthentication(receipt('staff-a', 'recovery-code')), 'ignored');
        hidden(f.controller); assert.equal(hints, 0);
        assert.equal(await f.controller.resumeAfterReauthentication(receipt('staff-b')), 'account-changed');
        assert.equal(f.controller.getSnapshot().admission, null); assert.notEqual(f.controller.getSnapshot().reauthenticationKey, null);
        assert.equal(f.controller.getSnapshot().reauthenticationOpen, false); assert.equal(hints, 1);
        assert.equal(await f.controller.resumeAfterReauthentication(receipt('staff-b')), 'ignored'); assert.equal(hints, 1); f.controller.dispose();
      });

      test('same-user proof from sessionB cannot admit current cookieC in another fresh group', async () => {
        let changed = false, hints = 0;
        const current = () => policy({ policy: 'admin', ...(changed ? { signInId: nextGroup } : {}) });
        const f = fixture({ session: { status: async () => current() }, notify: () => hints++, admission: async () => {
          const value = admission(); return { ...value, sessionPolicy: current(),
            viewer: { ...value.viewer, sessionId: changed ? 'another-new-native-session' : value.viewer.sessionId } };
        } });
        await ready(f.controller); f.controller.reauthenticate('dialog'); changed = true;
        assert.equal(await f.controller.resumeAfterReauthentication(receipt()), 'unavailable'); hidden(f.controller);
        assert.equal(hints, 1); assert.equal(await f.controller.resumeAfterReauthentication(receipt()), 'unavailable');
        assert.equal(hints, 1, 'Access retries do not reannounce the same strong receipt.'); f.controller.dispose();
      });

      test('workspace admission accepts explicit Admin/staff timing but never client or unknown policy', async () => {
        const { createWorkspaceClient } = load()('staff-workspace/http-client'); const saved = globalThis.fetch;
        try {
          for (const selected of ['admin', 'staff', 'client', 'invented']) {
            globalThis.fetch = async () => Response.json({ data: { ...admission(), sessionPolicy: policy({ policy: selected }) } });
            if (selected === 'admin' || selected === 'staff') assert.equal((await createWorkspaceClient().admission()).sessionPolicy.policy, selected);
            else await assert.rejects(createWorkspaceClient().admission(), error => error.code === 'WORKSPACE_UNAVAILABLE');
          }
          for (const viewer of [{ userId: 'staff-a', fullName: null, email: 'a@example.invalid' },
            { ...admission().viewer, token: 'private' }, { ...admission().viewer, sessionId: '' }]) {
            globalThis.fetch = async () => Response.json({ data: { ...admission(), viewer } });
            await assert.rejects(createWorkspaceClient().admission(), error => error.code === 'WORKSPACE_UNAVAILABLE');
          }
        } finally { globalThis.fetch = saved; }
      });

      test('entry requires current policy and admission together and rejects protected data on lock', async () => {
        const { createWorkspaceClient } = load()('staff-workspace/http-client'); const saved = globalThis.fetch;
        try {
          const allowed = admission(), current = allowed.sessionPolicy;
          const locked = policy({ state: 'locked', reason: 'SESSION_LOCKED' });
          const cases = [
            [{ sessionPolicy: current, admission: allowed }, true],
            [{ sessionPolicy: locked, admission: null }, true],
            [{ sessionPolicy: current, admission: null }, false],
            [{ sessionPolicy: locked, admission: allowed }, false],
            [{ sessionPolicy: locked, admission: null, case: { kind: 'inbox', status: 403 } }, false],
            [{ sessionPolicy: current, admission: { ...allowed, sessionPolicy: { ...current, revision: nextGroup } } }, false],
          ];
          for (const [data, valid] of cases) {
            globalThis.fetch = async (_endpoint, init) => {
              assert.deepEqual(JSON.parse(init.body), { operation: 'entry', input: {} });
              return Response.json({ data });
            };
            const entry = createWorkspaceClient().entry(signal());
            if (valid) assert.deepEqual(await entry, data);
            else await assert.rejects(entry, error => error.statusCode === 502);
          }
        } finally { globalThis.fetch = saved; }
      });

      test('entry validates the requested Case envelope and its admitted viewer', async () => {
        const { createWorkspaceClient } = load()('staff-workspace/http-client'), saved = globalThis.fetch;
        const allowed = admission(), target = { taxFilingCaseId: '0597cd38-1dd8-4b10-a345-a17068691da1' };
        const base = { sessionPolicy: allowed.sessionPolicy, admission: allowed };
        const data = { viewerUserId: allowed.viewer.userId, workspace: { taxFilingCase: { id: target.taxFilingCaseId } } };
        try {
          const read = (result, selected = target) => {
            globalThis.fetch = async (_endpoint, init) => {
              assert.deepEqual(JSON.parse(init.body), { operation: 'entry', input: { case: selected } });
              return Response.json({ data: { ...base, case: result } });
            };
            return createWorkspaceClient().entry(signal(), selected);
          };
          assert.deepEqual((await read({ kind: 'conversation', data })).case, { kind: 'conversation', data });
          await assert.rejects(read({ kind: 'conversation', data: { ...data, viewerUserId: 'staff-b' } }), { statusCode: 502 });
          await assert.rejects(read({ kind: 'conversation', data: { ...data, workspace: { taxFilingCase: { id: 'other' } } } }), { statusCode: 502 });
          const inbox = { viewerUserId: data.viewerUserId, scope: 'staff', taxFilingCases: [], nextCursor: null };
          assert.deepEqual((await read({ kind: 'inbox', data: inbox }, {})).case.data, inbox);
          await assert.rejects(read({ kind: 'inbox', data: { ...inbox, taxFilingCases: [{ id: 'invalid' }] } }, {}), { statusCode: 502 });
        } finally { globalThis.fetch = saved; }
      });

      test('entry accepts only a requested Members page for the exact active Admin session', async () => {
        const { createWorkspaceClient } = load()('staff-workspace/http-client'), original = globalThis.fetch;
        const admin = admission('admin-a', true), current = admin.sessionPolicy;
        const page = { viewer: { userId: admin.viewer.userId, sessionId: admin.viewer.sessionId }, members: [], nextAfter: null };
        const target = { members: true };
        const envelope = { sessionPolicy: current, admission: admin, membersPage: page };
        try {
          async function entry(data, requestTarget) {
            globalThis.fetch = async (_endpoint, init) => {
              assert.deepEqual(JSON.parse(init.body), { operation: 'entry', input: requestTarget ?? {} });
              return Response.json({ data });
            };
            return createWorkspaceClient().entry(signal(), requestTarget);
          }
          assert.deepEqual(await entry(envelope, target), envelope);
          await assert.rejects(entry(envelope), { statusCode: 502 });
          await assert.rejects(entry({ ...envelope, admission: admission('admin-a') }, target), { statusCode: 502 });
          await assert.rejects(entry({ ...envelope, membersPage: { ...page, viewer: { ...page.viewer, sessionId: 'previous-session' } } }, target), { statusCode: 502 });
          await assert.rejects(entry({ ...envelope, membersPage: { ...page, nextAfter: 'forged-cursor' } }, target), { statusCode: 502 });
          const locked = policy({ state: 'locked', reason: 'SESSION_LOCKED' });
          await assert.rejects(entry({ ...envelope, admission: null, sessionPolicy: locked }, target), { statusCode: 502 });
        } finally { globalThis.fetch = original; }
      });

      test('entry validates the optional Overview summary scope and bounded counts', async () => {
        const { createWorkspaceClient } = load()('staff-workspace/http-client'), original = globalThis.fetch;
        const viewer = { userId: 'viewer', sessionId: 'viewer-native-session' };
        const admin = admission(viewer.userId, true);
        const staff = admission(viewer.userId);
        const target = { overview: true };
        const summary = { viewer, activeMembers: 2, pendingInvitations: 0, conversationsShown: 25 };
        async function entry(admitted, overviewSummary, requestTarget = target) {
          const envelope = { sessionPolicy: admitted.sessionPolicy, admission: admitted, overviewSummary };
          globalThis.fetch = async (_endpoint, init) => {
            assert.deepEqual(JSON.parse(init.body), { operation: 'entry', input: requestTarget ?? {} });
            return Response.json({ data: envelope });
          };
          return createWorkspaceClient().entry(signal(), requestTarget ?? undefined);
        }
        try {
          assert.deepEqual((await entry(admin, summary)).overviewSummary, summary);
          assert.equal((await entry(admin, undefined)).overviewSummary, undefined);
          assert.equal((await entry(staff, { ...summary, activeMembers: null, pendingInvitations: null })).overviewSummary.conversationsShown, 25);
          await assert.rejects(entry(admin, summary, null), { statusCode: 502 });
          await assert.rejects(entry(staff, summary), { statusCode: 502 });
          await assert.rejects(entry(admission(viewer.userId, false, false), { ...summary, activeMembers: null, pendingInvitations: null, conversationsShown: null }), { statusCode: 502 });
          for (const malformed of [
            { ...summary, viewer: { ...viewer, sessionId: 'previous-session' } },
            { ...summary, activeMembers: -1 }, { ...summary, pendingInvitations: '0' }, { ...summary, conversationsShown: 26 },
          ]) await assert.rejects(entry(admin, malformed), { statusCode: 502 });
        } finally { globalThis.fetch = original; }
      });

      test('Case Staff notice pages accept only bounded exact metadata for the admitted viewer', () => {
        const { readWorkspaceCaseStaffNotices, WorkspaceRequestError } = load()('staff-workspace/http-client');
        const notice = { id: '0597cd38-1dd8-4b10-a345-a17068691da1',
          taxFilingCaseId: '18399bb4-e9b7-427c-8891-000000000001', kind: 'assigned', createdAt: '2026-11-18T12:00:00.000Z' };
        const page = { viewerUserId: 'synthetic-staff', viewerSessionId: 'synthetic-session', notices: [notice], nextAfterId: null };
        for (const value of [page, { ...page, notices: [] }, { ...page, notices: [{ ...notice, kind: 'client-reply' }], nextAfterId: notice.id },
          { ...page, notices: Array.from({ length: 25 }, () => ({ ...notice, id: randomUUID() })) }]) {
          assert.deepEqual(readWorkspaceCaseStaffNotices(value), value);
        }
        const malformed = [null, [], {}, { ...page, recipientEmail: 'private@example.invalid' },
          { ...page, viewerUserId: '' }, { ...page, viewerSessionId: 2 }, { ...page, nextAfterId: 'forged' },
          { ...page, nextAfterId: notice.taxFilingCaseId }, { ...page, notices: null },
          { ...page, notices: [notice, notice] },
          { ...page, notices: Array.from({ length: 26 }, () => ({ ...notice, id: randomUUID() })) },
          ...[{ ...notice, id: 'forged' }, { ...notice, taxFilingCaseId: '../private' }, { ...notice, kind: 'claim-approved' },
            { ...notice, createdAt: 'yesterday' }, { ...notice, createdAt: '2026-02-31T12:00:00.000Z' },
            { ...notice, body: 'Private reply body' }, { ...notice, clientEmail: 'private@example.invalid' },
          ].map(value => ({ ...page, notices: [value] })),
        ];
        for (const value of malformed) assert.throws(() => readWorkspaceCaseStaffNotices(value),
          error => error instanceof WorkspaceRequestError && error.statusCode === 502);
      });

      test('general-only Staff admission remains independent of case work and rejects malformed management capability', async () => {
        const generalOnly = { ...admission('staff-a', false, false),
          capabilities: { caseConversations: false, manageCaseConversations: false,
            generalSupport: true, manageGeneralSupport: false } };
        const f = fixture({ admission: async () => generalOnly });
        await ready(f.controller);
        assert.equal(f.controller.getSnapshot().phase, 'active');
        assert.equal(f.controller.getSnapshot().admission.capabilities.generalSupport, true);
        assert.equal(f.calls.length, 0, 'A general-only member does not fetch case conversations.');
        f.controller.dispose();

        const { createWorkspaceClient } = load()('staff-workspace/http-client'), saved = globalThis.fetch;
        try {
          globalThis.fetch = async () => Response.json({ data: generalOnly });
          assert.deepEqual((await createWorkspaceClient().admission()).capabilities, generalOnly.capabilities);
          for (const capabilities of [
            { caseConversations: false, manageCaseConversations: false },
            { ...generalOnly.capabilities, generalSupport: 'true' },
            { ...generalOnly.capabilities, manageGeneralSupport: true },
          ]) {
            globalThis.fetch = async () => Response.json({ data: { ...generalOnly, capabilities } });
            await assert.rejects(createWorkspaceClient().admission(), error => error.code === 'WORKSPACE_UNAVAILABLE');
          }
        } finally { globalThis.fetch = saved; }
      });
      test('a fresh admission after Case access ends preserves current General Support access', async () => {
        const first = { ...admission(), capabilities: { caseConversations: true, manageCaseConversations: false,
          generalSupport: true, manageGeneralSupport: false } };
        const second = { ...first, capabilities: { ...first.capabilities, caseConversations: false } };
        let reads = 0;
        const f = fixture({ admission: async () => ++reads === 1 ? first : second });
        await ready(f.controller);
        await f.controller.loadConversations();
        assert.equal(f.calls.length, 1);
        const epoch = f.controller.getSnapshot().epoch;
        await ready(f.controller);
        const current = f.controller.getSnapshot();
        assert.equal(reads, 2);
        assert.equal(current.phase, 'active'); assert.equal(current.error, null);
        assert.ok(current.epoch > epoch);
        assert.equal(current.admission.capabilities.caseConversations, false);
        assert.equal(current.admission.capabilities.generalSupport, true);
        assert.deepEqual(f.controller.conversations.getSnapshot().rows, []);
        await f.controller.loadConversations();
        assert.equal(f.calls.length, 1, 'A Case-only revocation cannot start another protected Case read.');
        f.controller.dispose();
      });
    });

    describe('Preparation', async () => {
      const compile = async path => ts.transpileModule(await readFile(new URL(`../../src/${path}`, import.meta.url), 'utf8'),
        { fileName: path, compilerOptions: { ...compilerOptions, jsx: ts.JsxEmit.ReactJSX } }).outputText;
      const [source, identifiersSource, pageSource, continuationSource, sessionSource, viewSource] = await Promise.all([
        compile('features/staff-workspace/preparation-client.ts'), compile('lib/route-identifiers.ts'),
        compile('app/[locale]/(staff)/staff/work/preparation/page.tsx'),
        compile('features/authentication/continuation.ts'),
        compile('features/staff-session/http-client.ts'),
        compile('features/staff-workspace/preparation.tsx'),
      ]);
      const identifiers = { exports: {} }, sessionHttp = { exports: {} };
      new Function('exports', identifiersSource)(identifiers.exports);
      new Function('exports', sessionSource)(sessionHttp.exports);
      const caseId = '0597cd38-1dd8-4b10-a345-a17068691da1', rowId = '18399bb4-e9b7-427c-8891-000000000001';
      const viewer = { userId: 'synthetic-staff', sessionId: 'original-session' };
      const queue = { viewer, available: [{ caseId, taxYear: 2026, level: 'junior' }], mine: [], approvals: [], operations: [], assigned: [] };
      const assignee = { userId: 'current-synthetic-preparer', fullName: 'Neema Mushi' };
      const candidate = { userId: 'incoming-synthetic-preparer', fullName: 'Aisha Moshi' };
      const assignment = { caseId, taxYear: 2026, assignmentId: rowId, responsiblePreparer: assignee, contributors: [],
        canJoin: true, canTakeOver: true, canReassign: true };
      const assignedQueue = { ...queue, available: [], assigned: [assignment] };
      class WorkspaceRequestError extends Error {
        constructor(code, status) { super(code); this.code = code; this.status = status; }
      }
      function fixture(respond) {
        const document = { hidden: false }, effects = [], slots = [], calls = [];
        let cursor = 0, cleanups = [], rechecks = 0, denials = 0;
        const session = { phase: 'ready' };
        const snapshot = { phase: 'active', epoch: 1, reauthenticationKey: null, admission: {
          viewer, membership: { revision: 1 }, sessionPolicy: { signInId: 'staff-sign-in' },
        } };
        const controller = { getSnapshot: () => snapshot, session: { getSnapshot: () => session },
          recheckSession() { rechecks++; snapshot.phase = 'concealed'; }, denied() { denials++; snapshot.phase = 'unavailable'; } };
        const dependencies = {
          '@/lib/route-identifiers': identifiers.exports,
          '../staff-session/http-client': sessionHttp.exports,
          './context': { useWorkspace: () => ({ controller, state: snapshot, locale: 'sw' }) },
          './http-client': { WorkspaceRequestError, createWorkspaceClient(endpoint) {
            assert.equal(endpoint, '/api/staff-workspace/preparation');
            return { request(operation, input, signal, locale) {
              assert.equal(locale, 'sw');
              calls.push({ operation, input, signal });
              return respond(operation, input);
            } };
          } },
          react: {
            useRef(value) { const i = cursor++; return slots[i] ??= { current: value }; },
            useState(value) {
              const i = cursor++;
              slots[i] ??= { value };
              return [slots[i].value, next => { slots[i].value = typeof next === 'function' ? next(slots[i].value) : next; }];
            },
            useEffect(run, deps) {
              const i = cursor++;
              if (slots[i]?.every((value, index) => Object.is(value, deps[index]))) return;
              slots[i] = deps;
              effects.push(() => { cleanups[i]?.(); cleanups[i] = run(); });
            },
          },
        };
        const loaded = { exports: {} };
        new Function('exports', 'require', 'document', source)(loaded.exports, name => {
          assert.ok(Object.hasOwn(dependencies, name), name);
          return dependencies[name];
        }, document);
        return { calls, snapshot, document, session, get rechecks() { return rechecks; }, get denials() { return denials; },
          render() { cursor = 0; const value = loaded.exports.usePreparation(); effects.splice(0).forEach(run => run()); return value; },
          unmount() { cleanups.forEach(cleanup => cleanup?.()); cleanups = []; slots.length = 0; } };
      }

      test('the preparation page requires the same local fixture gate as its navigation', () => {
        const loaded = { exports: {} }, blocked = new Error('No route');
        const feature = () => null;
        let enabled = false;
        const deps = { 'react/jsx-runtime': requireApp('react/jsx-runtime'),
          'next/navigation': { notFound() { throw blocked; } },
          '@/server/tax-filing-cases/preparation-pilot': { isLocalPreparationPilotEnabled: () => enabled },
          '@/features/staff-workspace/preparation': { WorkspacePreparationPage: feature },
        };
        new Function('exports', 'require', pageSource)(loaded.exports, name => deps[name]);
        assert.throws(() => loaded.exports.default(), blocked);
        enabled = true;
        assert.equal(loaded.exports.default().type, feature);
      });

      test('Staff sign-in accepts the exact preparation return path and rejects arbitrary descendants', () => {
        const { exports } = { exports: {} };
        new Function('exports', 'require', continuationSource)(exports, () => ({
          readClientCasePath: () => null, clientIntakePath: '/dashboard/start', legacyClientIntakePath: '/intake',
        }));
        const pathname = '/staff/work/preparation';
        assert.equal(exports.authenticationContinuationForPathname(pathname), pathname);
        assert.equal(exports.authenticationContinuationForPathname(`${pathname}/${caseId}`), null);
        assert.equal(exports.authenticationContinuationForPathname(`${pathname}?next=/staff`), null);
      });

      async function renderPreparation(role, data) {
        const labels = JSON.parse(await readFile(new URL('../../message-catalogs/staff-workspace/en.json', import.meta.url), 'utf8'));
        const react = requireApp('react'), jsx = requireApp('react/jsx-runtime');
        const { renderToStaticMarkup } = requireApp('react-dom/server');
        const dependencies = {
          react, 'react/jsx-runtime': jsx, '@/components/controls/button': { Button: 'button' },
          '@/components/feedback/skeleton': { Skeleton: 'span' },
          '@/components/formatting/timestamp': { Timestamp: ({ value }) => value },
          '@/features/tax-filing-cases/case-reference': { CaseReference: ({ value }) => value },
          '@/features/tax-filing-cases/list-labels': { conversationListLabels: { en: { taxYear: 'Tax year' } } },
          './preparation-transfer-dialog': { PreparationTransferDialog: () => null },
          './context': { useWorkspace: () => ({ labels, locale: 'en', state: { admission: { membership: { role } } } }) },
          './preparation-client': { usePreparation: () => ({ state: { phase: 'ready', pending: null, feedback: null, data } }) },
        };
        const { exports } = { exports: {} };
        new Function('exports', 'require', viewSource)(exports, name => {
          assert.ok(Object.hasOwn(dependencies, name), name);
          return dependencies[name];
        });
        return { labels, markup: renderToStaticMarkup(jsx.jsx(exports.WorkspacePreparationPage, {})) };
      }

      test('preparation renders one review row with only its permitted approval and backup actions', async () => {
        const row = { id: rowId, caseId, taxYear: 2026, requesterName: 'Synthetic Junior', state: 'pending',
          requestedAt: '2026-03-01T00:00:00Z', expiresAt: '2026-03-02T00:00:00Z',
          flaggedForOperations: false, canActivateBackup: false };
        const followUp = { ...row, flaggedForOperations: true, canActivateBackup: true };
        for (const [role, approvals, operations, expected] of [
          ['admin', [{ ...row, canActivateBackup: true }], [], ['approve', 'decline']],
          ['admin', [], [followUp], ['activateBackup']],
          ['admin', [row], [followUp], ['approve', 'decline', 'activateBackup']],
          ['staff', [row], [followUp], []],
        ]) {
          const { labels, markup } = await renderPreparation(role, { ...queue, available: [], approvals, operations });
          assert.equal(markup.split(`data-preparation-case="${caseId}"`).length - 1, expected.length ? 1 : 0);
          assert.deepEqual([...markup.matchAll(/data-preparation-action="([^"]+)"/g)].map(match => match[1]), expected);
          assert.equal(markup.includes(labels.preparation.followUpNeeded), expected.includes('activateBackup'));
        }
      });

      test('assigned cases show named responsibility once and expose only the permitted Admin actions', async () => {
        const contributor = { userId: 'joined-admin', fullName: 'Zawadi Msuya' };
        const mine = [{ id: rowId, caseId, taxYear: 2026, requesterName: assignee.fullName, state: 'assigned',
          requestedAt: '2026-03-01T00:00:00Z', expiresAt: null, flaggedForOperations: false, canActivateBackup: false }];
        for (const [role, permissions, expected] of [
          ['admin', {}, ['join', 'takeOver', 'reassign']],
          ['admin', { canReassign: false }, ['join', 'takeOver']],
          ['admin', { canJoin: false, canTakeOver: false }, ['reassign']],
          ['staff', {}, []],
        ]) {
          const { labels, markup } = await renderPreparation(role, { ...assignedQueue, mine,
            assigned: [{ ...assignment, contributors: [contributor], ...permissions }] });
          assert.equal(markup.split(`data-preparation-case="${caseId}"`).length - 1, 1);
          assert.deepEqual([...markup.matchAll(/data-preparation-action="([^"]+)"/g)].map(match => match[1]), expected);
          assert.equal(markup.includes(labels.preparation.responsiblePreparer), role === 'admin');
          assert.equal(markup.includes(assignee.fullName), role === 'admin');
          assert.equal(markup.includes(contributor.fullName), role === 'admin');
        }
      });

      test('preparation discards old queue data on tab return even for the same account', async () => {
        let resolve;
        let answer = new Promise(done => { resolve = done; });
        const f = fixture(() => answer);
        assert.equal(f.render().state.phase, 'loading');
        await setImmediate();
        assert.deepEqual(f.calls[0].input, {});
        f.document.hidden = true;
        f.snapshot.phase = 'concealed';
        f.snapshot.epoch++;
        f.unmount();
        assert.equal(f.calls[0].signal.aborted, true);
        resolve(queue);
        await setImmediate();
        f.document.hidden = false;
        f.snapshot.phase = 'active';
        f.snapshot.epoch++;
        const newViewer = { ...viewer, sessionId: 'new-session' };
        f.snapshot.admission = { ...f.snapshot.admission, viewer: newViewer };
        answer = { ...queue, viewer: newViewer, available: [] };
        assert.equal(f.render().state.data, null);
        await setImmediate();
        assert.deepEqual(f.render().state.data, answer);
        assert.equal(f.calls.length, 2);
        f.unmount();
      });

      test('preparation validates the exact viewer and distinguishes a module denial from an expired session', async () => {
        for (const [reply, expected, rechecks, denials] of [
          [{ ...queue, viewer: { ...viewer, sessionId: 'different-session' } }, 'loading', 1, 0],
          [{ ...queue, available: [{ caseId, taxYear: 2026, level: 'manager' }] }, 'error', 0, 0],
          [new WorkspaceRequestError('TAX_FILING_CASE_ACCESS_DENIED', 403), 'denied', 0, 0],
          [new WorkspaceRequestError('WORKSPACE_REQUIRED', 403), 'loading', 0, 1],
          [new WorkspaceRequestError('UNAUTHORIZED', 401), 'loading', 1, 0],
          [new WorkspaceRequestError('SESSION_LOCKED', 403), 'loading', 1, 0],
          [new WorkspaceRequestError('SESSION_ABSOLUTE_EXPIRED', 403), 'loading', 1, 0],
          [new WorkspaceRequestError('SESSION_POLICY_CHANGED', 409), 'loading', 1, 0],
        ]) {
          const f = fixture(async () => { if (reply instanceof Error) throw reply; return reply; });
          f.render(); await setImmediate();
          const { state } = f.render();
          assert.equal(state.phase, expected);
          assert.equal(state.data, null);
          assert.equal(f.rechecks, rechecks);
          assert.equal(f.denials, denials);
          f.unmount();
        }
      });

      test('an unconfirmed pickup keeps its request ID after remount and a conflict clears stale rows', async () => {
        let write = 0;
        let read = queue;
        const f = fixture(async operation => {
          if (operation === 'read') return read;
          if (++write === 1) throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 503);
          if (write === 2) return { id: rowId, caseId, state: 'pending', viewer };
          read = { ...queue, available: [] };
          throw new WorkspaceRequestError('TAX_FILING_CASE_CHANGED', 409);
        });
        const pick = { operation: 'pickup', caseId };
        f.render(); await setImmediate();
        await f.render().perform(pick);
        assert.equal(f.render().state.feedback, 'unavailable');
        f.unmount(); f.snapshot.epoch++;
        f.render(); await setImmediate();
        await f.render().perform(pick);
        assert.equal(f.render().state.phase, 'loading');
        await setImmediate();
        const confirmed = f.render().state;
        assert.equal(confirmed.phase, 'ready');
        assert.deepEqual(confirmed.feedback, { id: rowId, caseId });
        await f.render().perform(pick);
        assert.equal(f.render().state.data, null);
        await setImmediate();
        assert.deepEqual(f.render().state.data, read);
        assert.equal(f.render().state.feedback, 'conflict');
        const inputs = f.calls.filter(call => call.operation === 'pickup').map(call => call.input);
        assert.equal(inputs.length, 3);
        assert.deepEqual(inputs[0], { caseId, requestId: inputs[0].requestId,
          expectedViewerUserId: viewer.userId, expectedViewerSessionId: viewer.sessionId });
        assert.deepEqual(inputs[0], inputs[1]);
        assert.notEqual(inputs[1].requestId, inputs[2].requestId);
        f.unmount();
      });

      test('a mutation receipt or conflict for a changed viewer conceals instead of retrying or reporting success', async () => {
        for (const receipt of [{ id: rowId, caseId, state: 'pending', viewer: { ...viewer, sessionId: 'new-session' } },
          new WorkspaceRequestError('WORKSPACE_CHANGED', 409)]) {
          const f = fixture(async operation => {
            if (operation === 'read') return queue;
            if (receipt instanceof Error) throw receipt;
            return receipt;
          });
          f.render(); await setImmediate();
          await f.render().perform({ operation: 'pickup', caseId });
          const { state } = f.render();
          assert.equal(f.rechecks, 1);
          assert.equal(state.data, null);
          assert.equal(state.feedback, null);
          assert.equal(f.calls.filter(call => call.operation === 'read').length, 1);
          f.unmount();
        }
      });

      test('a late successful write cannot clear an unconfirmed retry key from a newer mount', async () => {
        let resolve;
        let write = 0;
        const f = fixture(async operation => {
          if (operation === 'read') return queue;
          if (++write === 1) return new Promise(done => { resolve = done; });
          throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 503);
        });
        const pick = { operation: 'pickup', caseId };
        f.render(); await setImmediate();
        const previous = f.render().perform(pick);
        f.unmount(); f.snapshot.epoch++;
        f.render(); await setImmediate();
        await f.render().perform(pick);
        resolve({ id: rowId, caseId, state: 'pending', viewer });
        await previous;
        assert.equal(f.render().state.feedback, 'unavailable');
        await f.render().perform(pick);
        const keys = f.calls.filter(call => call.operation === 'pickup').map(call => call.input.requestId);
        assert.equal(keys.length, 3);
        assert.equal(new Set(keys).size, 1);
        f.unmount();
      });

      test('the transfer picker checks assignment scope and discards a response after concealment', async () => {
        let resolve;
        const f = fixture(operation => operation === 'read' ? assignedQueue : new Promise(done => { resolve = done; }));
        f.render(); await setImmediate();
        const { loadCandidates } = f.render();
        const selection = new AbortController();
        assert.equal(await loadCandidates(caseId, selection.signal), undefined);
        assert.equal(f.calls.length, 1);
        const opening = loadCandidates(rowId, selection.signal);
        const read = f.calls.at(-1);
        assert.equal(read.operation, 'transferCandidates');
        assert.deepEqual(read.input, { assignmentId: rowId, expectedViewerUserId: viewer.userId,
          expectedViewerSessionId: viewer.sessionId });
        f.document.hidden = true; f.snapshot.phase = 'concealed'; f.snapshot.epoch++; f.unmount();
        assert.equal(read.signal.aborted, true);
        resolve({ viewer, assignmentId: rowId, candidates: [candidate] });
        assert.equal(await opening, undefined);
      });

      test('a transfer candidate response for a different native session triggers fresh admission', async () => {
        const f = fixture(async operation => operation === 'read' ? assignedQueue
          : { viewer: { ...viewer, sessionId: 'changed' }, assignmentId: rowId, candidates: [candidate] });
        f.render(); await setImmediate();
        assert.equal(await f.render().loadCandidates(rowId, signal()), undefined);
        assert.equal(f.rechecks, 1);
        assert.equal(f.render().state.data, null);
        f.unmount();
      });

      test('a stale transfer picker clears and refreshes the queue instead of retrying an ended assignment', async () => {
        let read = assignedQueue;
        const f = fixture(async operation => {
          if (operation === 'read') return read;
          read = queue;
          throw new WorkspaceRequestError('TAX_FILING_CASE_CHANGED', 409);
        });
        f.render(); await setImmediate();
        assert.equal(await f.render().loadCandidates(rowId, signal()), 'conflict');
        assert.equal(f.render().state.data, null);
        await setImmediate();
        assert.deepEqual(f.render().state.data, queue);
        assert.equal(f.render().state.feedback, 'conflict');
        f.unmount();
      });

      test('assignment commands honor their own permissions and bind uncertain reassignment to the exact target', async () => {
        const f = fixture(async operation => {
          if (operation === 'read') return { ...assignedQueue, assigned: [{ ...assignment, canJoin: false, canTakeOver: false }] };
          throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 503);
        });
        f.render(); await setImmediate();
        for (const operation of ['join', 'takeOver']) assert.equal(await f.render().perform({ operation, assignmentId: rowId }), undefined);
        assert.equal(f.calls.length, 1);
        const reassign = { operation: 'reassign', assignmentId: rowId, targetUserId: candidate.userId };
        assert.equal(await f.render().perform(reassign), 'unavailable');
        assert.equal(await f.render().perform({ targetUserId: candidate.userId, operation: 'reassign', assignmentId: rowId }), 'unavailable');
        assert.equal(await f.render().perform({ ...reassign, targetUserId: 'other-eligible-preparer' }), 'unavailable');
        const inputs = f.calls.filter(call => call.operation === 'reassign').map(call => call.input);
        assert.deepEqual(inputs[0], { assignmentId: rowId, targetUserId: candidate.userId, requestId: inputs[0].requestId,
          expectedViewerUserId: viewer.userId, expectedViewerSessionId: viewer.sessionId });
        assert.deepEqual(inputs[0], inputs[1]);
        assert.notEqual(inputs[1].requestId, inputs[2].requestId);
        f.unmount();
      });

      test('assignment actions report their confirmed outcome after a fresh queue read', async () => {
        for (const [action, expected] of [
          [{ operation: 'join', assignmentId: rowId }, 'joined'],
          [{ operation: 'takeOver', assignmentId: rowId }, 'takenOver'],
          [{ operation: 'reassign', assignmentId: rowId, targetUserId: candidate.userId }, 'reassigned'],
        ]) {
          const f = fixture(async operation => operation === 'read' ? assignedQueue
            : { viewer, id: operation === 'join' ? rowId : '20dcd319-73be-437a-87c1-a933b3bd3c42', caseId, state: 'assigned' });
          f.render(); await setImmediate();
          assert.equal(await f.render().perform(action), 'updated');
          assert.equal(f.render().state.data, null);
          await setImmediate();
          assert.equal(f.render().state.feedback, expected);
          assert.deepEqual(f.calls.map(call => call.operation), ['read', action.operation, 'read']);
          f.unmount();
        }
      });
    });

    describe('Overview loading', async () => {
      const labels = JSON.parse(await readFile(new URL('../../message-catalogs/staff-workspace/en.json', import.meta.url), 'utf8'));
      const labelsSw = JSON.parse(await readFile(new URL('../../message-catalogs/staff-workspace/sw.json', import.meta.url), 'utf8'));
      const supportLabels = JSON.parse(await readFile(new URL('../../message-catalogs/general-support/en.json', import.meta.url), 'utf8'));
      const jsxRuntime = requireApp('react/jsx-runtime');
      const Button = () => null, component = () => null, Skeleton = () => null;
      async function compileFeature(filename) {
        const input = await readFile(new URL('../../src/features/' + filename, import.meta.url), 'utf8');
        return ts.transpileModule(input, { fileName: filename,
          compilerOptions: { ...compilerOptions, jsx: ts.JsxEmit.ReactJSX } }).outputText;
      }
      function loadFeature(input, dependencies) {
        const loaded = { exports: {} };
        new Function('module', 'exports', 'require', input)(loaded, loaded.exports, name => {
          assert.ok(Object.hasOwn(dependencies, name), 'Unexpected Overview dependency: ' + name);
          return dependencies[name];
        });
        return loaded.exports;
      }
      const [overviewSource, surfaceSource, workSource, supportNoticesSource, noticeHttpSource, routeIdentifierSource] = await Promise.all([
        compileFeature('staff-workspace/overview.tsx'), compileFeature('staff-workspace/overview-surface.tsx'),
        compileFeature('staff-workspace/work.tsx'), compileFeature('staff-workspace/support-notices.tsx'),
        compileFeature('staff-workspace/http-client.ts'), compileFeature('../lib/route-identifiers.ts'),
      ]);
      const routeIdentifiers = loadFeature(routeIdentifierSource, {});
      const noticeHttp = loadFeature(noticeHttpSource, {
        '../staff-session/http-client': {}, '../tax-filing-cases/list-client': {},
        '../../lib/route-identifiers': routeIdentifiers,
      });
      function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
      const skeletonDependencies = { 'react/jsx-runtime': jsxRuntime, '@/components/feedback/skeleton': { Skeleton } };
      const overviewSurface = loadFeature(surfaceSource, skeletonDependencies);

      test('Staff Overview groups permitted summary, next actions and account under one heading', () => {
        const assertSurface = (element, summaryCount) => {
          assert.equal(element.type, overviewSurface.WorkspaceOverviewSurface);
          const surface = element.type(element.props);
          assert.equal(surface.type, 'section');
          assert.equal(surface.props.className, 'workspace-overview');
          const heading = find(surface, child => child.props?.id === surface.props['aria-labelledby']);
          assert.equal(heading?.props.children, labels.nav.overview);
          const summary = find(surface, child => child.props?.className === 'workspace-summary-strip');
          if (summaryCount) {
            const links = [summary?.props.children].flat(Infinity).flatMap(function children(child) {
              if (child?.props?.className === 'workspace-summary-item') return [child];
              return [child?.props?.children].flat(Infinity).filter(Boolean).flatMap(children);
            });
            assert.equal(links.length, summaryCount);
          } else assert.equal(summary, null);
          for (const [className, label] of [['workspace-ledger', labels.overview.nextActions],
            ['workspace-overview-account', labels.account.title]]) {
            const section = find(surface, child => child.props?.className === className);
            assert.ok(find(section, child => child.type === 'h2' && child.props.children === label));
          }
        };

        for (const [role, caseConversations, generalSupport, count] of [
          ['admin', true, true, 3], ['staff', true, true, 1], ['staff', true, false, 1],
          ['staff', false, true, 0], ['staff', false, false, 0],
        ]) {
          const admin = role === 'admin';
          const viewer = { fullName: 'Synthetic Staff', userId: 'current-user', sessionId: 'current-session' };
          const state = { phase: 'active', epoch: 1, admission: { membership: { role }, viewer,
            capabilities: { caseConversations, generalSupport, manageGeneralSupport: generalSupport && admin } } };
          const bundled = count ? { viewer, activeMembers: admin ? 2 : null, pendingInvitations: admin ? 0 : null,
            conversationsShown: caseConversations ? 1 : null } : undefined;
          const GeneralSupportQueuePreview = () => null;
          const StaffSupportNotices = () => null, StaffCaseNotices = () => null;
          const controller = {
            readEntryOverviewSummary: () => bundled,
            client: { request() { assert.fail('Bundled counts should not read the summary again.'); } },
          };
          const { WorkspaceOverviewPage } = loadFeature(overviewSource, {
            ...skeletonDependencies,
            react: { useState: value => [value, () => {}], useEffect(run) { run(); } },
            '@/localization/navigation': { Link: component },
            '@/components/controls/button': { Button },
            '@/features/general-support/labels': { generalSupportLabels: { en: supportLabels } },
            './http-client': {},
            './context': { useWorkspace: () => ({ state, controller, labels, locale: 'en' }) },
            './overview-surface': overviewSurface, './work': { GeneralSupportQueuePreview },
            './support-notices': { StaffSupportNotices, StaffCaseNotices },
          });
          const overview = WorkspaceOverviewPage();
          assertSurface(overview, count);
          const summary = JSON.stringify(overview.props.summary);
          assert.equal(summary?.includes('—'), false, 'The admitted screen starts with the bundled counts.');
          if (caseConversations) assert.ok(find(overview.props.summary, node => node.type === 'strong' && node.props.children === 1));
          const queue = find(overview.props.actions, node => node.type === GeneralSupportQueuePreview);
          assert.equal(Boolean(queue), generalSupport);
          if (queue) {
            assert.equal(queue.props.showLoadingSkeleton, false);
            assert.equal(queue.props.queue, admin ? 'needsApproval' : 'myWork');
          }
          assert.equal(Boolean(find(overview.props.actions, node => node.type === StaffSupportNotices)), generalSupport);
          assert.equal(Boolean(find(overview.props.actions, node => node.type === StaffCaseNotices)), caseConversations);
        }
      });

      test('Overview support previews load without a second skeleton and recheck a 401', async () => {
        class GeneralSupportRequestError extends Error {}
        for (const [role, statusCode, expected] of [['admin', 401, 'recheck'], ['staff', 403, 'denied']]) {
          const admin = role === 'admin';
          const events = [], effects = [];
          const state = { phase: 'active', reauthenticationKey: null, epoch: 1, admission: {
            viewer: { userId: 'current-user', sessionId: 'current-session' },
            capabilities: { generalSupport: true, manageGeneralSupport: admin },
          } };
          const controller = { getSnapshot: () => state, recheckSession() { events.push('recheck'); },
            denied() { events.push('denied'); } };
          const dependencies = {
            ...skeletonDependencies, react: { useEffect(run) { effects.push(run); }, useState: value => [value, () => {}] },
            '@/components/controls/button': { Button }, '@/components/formatting/timestamp': {},
            '@/features/general-support/http-client': { GeneralSupportRequestError, createGeneralSupportClient: () => ({
              async request() { throw Object.assign(new GeneralSupportRequestError(), { statusCode }); },
            }) },
            '@/features/general-support/labels': { generalSupportLabels: { en: supportLabels } },
            '@/features/tax-filing-cases/case-reference': {}, '@/features/tax-filing-cases/conversation-labels': {},
            '@/features/tax-filing-cases/list-labels': {}, '@/localization/navigation': { Link: component },
            './http-client': noticeHttp,
            './context': { useWorkspace: () => ({ state, controller, labels, locale: 'en' }) },
          };
          const work = loadFeature(workSource, dependencies);
          const notices = loadFeature(supportNoticesSource, dependencies);
          const queue = admin ? 'needsApproval' : 'myWork';
          const preview = work.GeneralSupportQueuePreview({ queue, showLoadingSkeleton: false });
          const notice = notices.StaffSupportNotices();
          assert.ok(preview.props['aria-busy']);
          const noticeSection = notice.type(notice.props);
          for (const pane of [preview, noticeSection.type(noticeSection.props)]) {
            assert.ok(find(pane, node => node.props?.role === 'status' && node.props.children === labels.common.loading));
            assert.equal(find(pane, node => node.type === work.WorkRowsSkeleton), null);
          }
          assert.ok(find(work.GeneralSupportQueuePreview({ queue }), node => node.type === work.WorkRowsSkeleton));
          effects[0]();
          await setImmediate();
          assert.deepEqual(events, [expected]);
        }
      });

      function noticeFixture({ locale = 'en', caseConversations = true, generalSupport = true, respond } = {}) {
        const calls = [], events = [], instances = new Map();
        const viewer = { userId: 'synthetic-staff', sessionId: 'synthetic-session' };
        const state = { phase: 'active', epoch: 1, reauthenticationKey: null,
          admission: { viewer, capabilities: { caseConversations, generalSupport } } };
        const copy = locale === 'sw' ? labelsSw : labels;
        let active;
        const request = async (domain, operation, input, signal) => {
          calls.push({ domain, operation, input, signal });
          return respond ? respond(domain, operation, input, signal) : { viewerUserId: viewer.userId,
            viewerSessionId: viewer.sessionId, notices: [], nextAfterId: null };
        };
        const controller = { getSnapshot: () => state,
          recheckSession() { events.push('recheck'); }, refresh() { events.push('refresh'); }, denied() { events.push('denied'); },
          client: { request: (...args) => request('case', ...args) } };
        class GeneralSupportRequestError extends Error {
          constructor(statusCode) { super('Synthetic General Support response'); this.statusCode = statusCode; }
        }
        const noticeModules = loadFeature(supportNoticesSource, {
          'react/jsx-runtime': jsxRuntime,
          react: {
            useState(value) {
              const i = active.cursor++, owner = active;
              owner.slots[i] ??= { value: typeof value === 'function' ? value() : value };
              return [owner.slots[i].value, next => { owner.slots[i].value = typeof next === 'function' ? next(owner.slots[i].value) : next; }];
            },
            useEffect(run, deps) {
              const i = active.cursor++, owner = active;
              if (owner.slots[i]?.every((value, index) => Object.is(value, deps[index]))) return;
              owner.slots[i] = deps;
              owner.effects.push(() => { owner.cleanups[i]?.(); owner.cleanups[i] = run(); });
            },
          },
          '@/components/controls/button': { Button }, '@/components/formatting/timestamp': { Timestamp: component },
          '@/features/general-support/http-client': { GeneralSupportRequestError,
            createGeneralSupportClient: () => ({ request: (...args) => request('general', ...args) }) },
          '@/features/tax-filing-cases/case-reference': { CaseReference: component },
          '@/localization/navigation': { Link: component },
          './context': { useWorkspace: () => ({ state, controller, labels: copy, locale }) }, './http-client': noticeHttp,
        });
        function unmount(domain) {
          instances.get(domain)?.cleanups.forEach(cleanup => cleanup?.()); instances.delete(domain);
        }
        return { calls, events, state, viewer, copy, GeneralSupportRequestError,
          render(domain) {
            const wrapper = domain === 'case' ? noticeModules.StaffCaseNotices() : noticeModules.StaffSupportNotices();
            const root = wrapper.type(wrapper.props);
            if (!root) { unmount(domain); return root; }
            if (instances.get(domain)?.key !== root.key) unmount(domain);
            if (!instances.has(domain)) instances.set(domain, { key: root.key, slots: [], effects: [], cleanups: [], cursor: 0 });
            active = instances.get(domain); active.cursor = 0;
            const tree = root.type(root.props);
            active.effects.splice(0).forEach(run => run());
            return tree;
          },
          dispose() { for (const domain of [...instances.keys()]) unmount(domain); },
        };
      }
      const caseNoticeId = 'a1111111-1111-4111-8111-111111111111';
      const generalNoticeId = 'b2222222-2222-4222-8222-222222222222';
      const caseRecordId = 'c3333333-3333-4333-8333-333333333333';
      const generalRecordId = 'd4444444-4444-4444-8444-444444444444';
      const noticeRecord = (domain, extra = {}) => ({ id: domain === 'case' ? caseNoticeId : generalNoticeId,
        ...(domain === 'case' ? { taxFilingCaseId: caseRecordId } : { ticketId: generalRecordId, claimId: null }),
        kind: 'assigned', createdAt: '2026-11-18T12:00:00.000Z', ...extra });
      const noticePage = (domain, extra = {}) => ({ viewerUserId: 'synthetic-staff', viewerSessionId: 'synthetic-session',
        notices: [noticeRecord(domain)], nextAfterId: null, ...extra });
      const noticeButton = (tree, label) => find(tree, node => node.type === Button && node.props.children === label);

      test('Case-only Staff notices use their own EN/SW labels and Case conversation links', async () => {
        assert.notEqual(labels.caseNotices.title, labels.supportNotices.title);
        assert.notEqual(labelsSw.caseNotices.title, labelsSw.supportNotices.title);
        for (const locale of ['en', 'sw']) {
          const f = noticeFixture({ locale, generalSupport: false, respond: async domain => noticePage(domain, {
            notices: [noticeRecord(domain), noticeRecord(domain, { id: generalNoticeId, kind: 'client-reply' })],
          }) });
          assert.equal(f.render('general'), null);
          assert.ok(f.render('case').props['aria-busy']);
          await setImmediate();
          const tree = f.render('case');
          assert.equal(tree.props['aria-busy'], false);
          assert.ok(find(tree, node => node.type === 'h3' && node.props.children === f.copy.caseNotices.title));
          for (const kind of ['assigned', 'client-reply']) {
            const link = find(tree, node => node.type === component && node.props.href
              && JSON.stringify(node.props.children).includes(f.copy.caseNotices[kind]));
            assert.ok(link, `${locale} has the ${kind} label`);
            assert.equal(typeof link.props.href === 'string' ? link.props.href : link.props.href.pathname,
              `/staff/work/conversations/${caseRecordId}`);
          }
          assert.deepEqual(f.calls.map(({ domain, operation, input }) => ({ domain, operation, input })),
            [{ domain: 'case', operation: 'listCaseStaffNotices', input: { limit: 10 } }]);
          f.dispose();
        }
      });

      test('Case and General Support notices keep independent refresh and pagination cursors', async () => {
        const f = noticeFixture({ respond: async (domain, _operation, input) => noticePage(domain, input.afterId
          ? { notices: [noticeRecord(domain, { id: domain === 'case' ? caseRecordId : generalRecordId })] }
          : { nextAfterId: domain === 'case' ? caseNoticeId : generalNoticeId }) });
        for (const domain of ['case', 'general']) f.render(domain);
        await setImmediate();
        const generalBefore = f.render('general');
        noticeButton(f.render('case'), f.copy.common.loadMore).props.onClick();
        f.render('case'); await setImmediate();
        assert.equal(find(f.render('case'), node => node.type === 'ul').props.children.length, 2);
        assert.equal(find(f.render('general'), node => node.type === 'ul').props.children.length, 1);
        assert.equal(noticeButton(generalBefore, f.copy.common.loadMore).props.disabled, false);
        noticeButton(f.render('general'), f.copy.common.loadMore).props.onClick();
        f.render('general'); await setImmediate();
        noticeButton(f.render('case'), f.copy.common.refresh).props.onClick();
        assert.equal(find(f.render('case'), node => node.type === 'ul'), null, 'Refresh conceals the previous Case page.');
        await setImmediate();
        assert.equal(find(f.render('general'), node => node.type === 'ul').props.children.length, 2);
        assert.deepEqual(f.calls.map(({ domain, input }) => ({ domain, input })), [
          { domain: 'case', input: { limit: 10 } }, { domain: 'general', input: { limit: 10 } },
          { domain: 'case', input: { limit: 10, afterId: caseNoticeId } },
          { domain: 'general', input: { limit: 10, afterId: generalNoticeId } }, { domain: 'case', input: { limit: 10 } },
        ]);
        f.dispose();
      });

      test('A repeated notice cursor preserves the prior page and offers a scoped retry', async () => {
        for (const domain of ['case', 'general']) {
          const cursor = domain === 'case' ? caseNoticeId : generalNoticeId;
          const f = noticeFixture({ respond: async current => noticePage(current, { nextAfterId: cursor }) });
          f.render(domain); await setImmediate();
          noticeButton(f.render(domain), f.copy.common.loadMore).props.onClick();
          f.render(domain); await setImmediate();
          const tree = f.render(domain);
          assert.ok(find(tree, node => node.props?.role === 'alert'));
          assert.equal(find(tree, node => node.type === 'ul').props.children.length, 1);
          assert.equal(noticeButton(tree, f.copy.common.loadMore).props.disabled, false);
          assert.deepEqual(f.events, []);
          f.dispose();
        }
      });

      test('Notice responses for another viewer or native session are denied before display', async () => {
        for (const domain of ['case', 'general']) for (const mismatch of [
          { viewerUserId: 'another-staff' }, { viewerSessionId: 'prior-session' },
        ]) {
          const f = noticeFixture({ respond: async current => noticePage(current, mismatch) });
          f.render(domain); await setImmediate();
          assert.deepEqual(f.events, ['denied']);
          assert.equal(find(f.render(domain), node => node.type === 'ul'), null);
          f.dispose();
        }
      });

      test('Concealment, changed admission and epoch discard pending notices before a fresh read', async () => {
        for (const domain of ['case', 'general']) for (const change of [
          state => { state.phase = 'concealed'; }, state => { state.reauthenticationKey = 2; },
          state => { state.epoch++; }, state => { state.admission.viewer = { ...state.admission.viewer, userId: 'another-staff' }; },
          state => { state.admission.viewer = { ...state.admission.viewer, sessionId: 'next-session' }; },
          state => { state.admission.capabilities[domain === 'case' ? 'caseConversations' : 'generalSupport'] = false; },
        ]) {
          const pending = deferred(), f = noticeFixture({ respond: () => pending.promise });
          f.render(domain); await setImmediate();
          assert.equal(f.calls.length, 1);
          change(f.state);
          pending.resolve(noticePage(domain)); await setImmediate();
          assert.deepEqual(f.events, [], 'A superseded response cannot change current admission.');
          assert.equal(find(f.render(domain), node => node.type === 'ul'), null);
          f.dispose();
          assert.equal(f.calls[0].signal.aborted, true);
        }
      });

      test('Notice 401 rechecks native access; Case 403 refreshes admission without denying General Support', async () => {
        for (const domain of ['case', 'general']) for (const status of [401, 403]) {
          let f;
          f = noticeFixture({ respond: async current => {
            if (current !== domain) return noticePage(current);
            throw current === 'case' ? new noticeHttp.WorkspaceRequestError('FORBIDDEN', status)
              : new f.GeneralSupportRequestError(status);
          } });
          for (const current of ['case', 'general']) f.render(current);
          await setImmediate();
          assert.deepEqual(f.events, [status === 401 ? 'recheck' : domain === 'case' ? 'refresh' : 'denied']);
          if (domain === 'case' && status === 403) {
            f.state.admission.capabilities.caseConversations = false;
            assert.equal(f.render('case'), null);
            assert.ok(find(f.render('general'), node => node.type === 'ul'), 'General Support survives the fresh Case-only denial.');
          }
          f.dispose();
        }
      });

      test('Overview checks the native session after an unauthorized fallback summary response', async () => {
        const events = [];
        const state = { phase: 'active', epoch: 1, admission: { membership: { role: 'admin' },
          viewer: { userId: 'current-user', sessionId: 'current-session' }, capabilities: {} } };
        class WorkspaceRequestError extends Error { status = 401; }
        const controller = {
          getSnapshot: () => state,
          readEntryOverviewSummary: () => undefined,
          client: { async request() { throw new WorkspaceRequestError(); } },
          recheckSession() { events.push('recheck'); },
          denied() { events.push('denied'); },
        };
        const { WorkspaceOverviewPage } = loadFeature(overviewSource, {
          ...skeletonDependencies,
          react: { useState: value => [value, () => events.push('render-error')], useEffect(run) { run(); } },
          '@/localization/navigation': { Link: component },
          '@/components/controls/button': { Button },
          '@/features/general-support/labels': { generalSupportLabels: { en: supportLabels } },
          './http-client': { WorkspaceRequestError },
          './context': { useWorkspace: () => ({ state, controller, labels, locale: 'en' }) },
          './overview-surface': overviewSurface, './work': { GeneralSupportQueuePreview: component },
          './support-notices': { StaffSupportNotices: component, StaffCaseNotices: component },
        });
        WorkspaceOverviewPage();
        await setImmediate();
        assert.deepEqual(events, ['recheck']);
      });
    });

    describe('Logout', async () => {
      const labels = JSON.parse(await readFile(new URL('../../message-catalogs/staff-workspace/en.json', import.meta.url), 'utf8'));
      const supportLabels = JSON.parse(await readFile(new URL('../../message-catalogs/general-support/en.json', import.meta.url), 'utf8'));
      const source = ts.transpileModule(await readFile(new URL('../../src/features/staff-workspace/frame.tsx', import.meta.url), 'utf8'), {
        fileName: 'frame.tsx', compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      }).outputText;
      const Button = () => null, component = () => null;
      const CaseSkeleton = () => null;
      const caseId = 'b44d0020-78c1-4040-9701-000000000001';
      const SlideshowControls = () => null;
      const WorkspaceBackdrop = ({ active, children }) => children(active ? { type: SlideshowControls, props: {} } : null);

      function expandBackdrop(element) {
        if (Array.isArray(element)) return element.map(expandBackdrop);
        if (!element?.props) return element;
        if (element.type === WorkspaceBackdrop) return expandBackdrop(WorkspaceBackdrop(element.props));
        return { ...element, props: { ...element.props, children: expandBackdrop(element.props.children) } };
      }
      function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
      function fixture({ pathname = '/staff', phase = 'active' } = {}) {
        const events = [], slots = [], entry = {};
        const visibility = { hidden: false, queueShown: false };
        const content = { querySelector(selector) {
          assert.equal(selector, '.conversation-inbox[data-view="thread"] .conversation-inbox-queue');
          return { getClientRects: () => visibility.queueShown ? [{}] : [] };
        } }; let cursor = 0, tree, pending = deferred();
        const state = { phase, reauthenticationKey: null, reauthenticationMode: null, reauthenticationOpen: false,
          admission: { viewer: { userId: 'synthetic-staff', sessionId: 'synthetic-native', email: 'synthetic@example.invalid', fullName: 'Synthetic Staff' },
            membership: { role: 'staff' }, capabilities: { caseConversations: false } } };
        const controller = { setEntryTarget(target, queueVisible) { Object.assign(entry, { target, queueVisible }); }, conceal() { events.push('conceal'); state.phase = 'concealed'; state.admission = null; },
          session: { invalidate() { events.push('early-invalidate'); } } };
        const router = { replace(path) { events.push(['navigate', path]); } };
        const dependencies = {
          'react/jsx-runtime': requireApp('react/jsx-runtime'),
          'lucide-react': { ChevronDown: component },
          react: { useEffect(callback) { callback(); }, useLayoutEffect(callback) { callback(); }, useRef(value) { const i = cursor++; return slots[i] ??= { current: i === 0 ? content : value }; },
            useState(value) { const i = cursor++; slots[i] ??= { value }; return [slots[i].value, next => { slots[i].value = next; }]; } },
          '@/components/controls/button': { Button }, '@/components/branding/logo': { Logo: component },
          '@/components/controls/dialog': { Dialog: component, DialogContent: component, DialogTitle: component, DialogTrigger: component },
          '@/components/controls/navigation-popover': { NavigationPopover: component },
          '@/features/general-support/labels': { generalSupportLabels: { en: supportLabels } },
          '@/components/navigation/language-selector': { LanguageSelector: component }, '@/components/theme/theme-switch': { ThemeSwitch: component },
          '@/localization/navigation': { Link: component, usePathname: () => pathname, useRouter: () => router },
          '@/features/tax-filing-cases/conversation-inbox-skeleton': { CaseConversationInboxSkeleton: CaseSkeleton },
          '@/features/tax-filing-cases/conversation-labels': { conversationLabels: { en: {} } },
          '@/features/tax-filing-cases/list-labels': { conversationListLabels: { en: {} } },
          '@/lib/route-identifiers': { isUuidV4: value => value === caseId },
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
          './workspace-backdrop': { WorkspaceBackdrop },
          './overview-surface': { WorkspaceOverviewSkeleton: component },
          './workspace.css': {}, '@/features/authentication/screens.css': {},
        };
        const loaded = { exports: {} };
        new Function('module', 'exports', 'require', 'document', source)(loaded, loaded.exports, name => {
          assert.ok(Object.hasOwn(dependencies, name), 'Unexpected Workspace frame dependency: ' + name); return dependencies[name];
        }, visibility);
        return { events, entry, visibility,
          render() { cursor = 0; tree = expandBackdrop(loaded.exports.WorkspaceFrame({ children: 'PRIVATE_WORKSPACE',
            navigationLabels: { home: 'Home', language: 'Language', toNight: 'Dark', toDay: 'Light' }, authenticationMessages: {} })); return tree; },
          clickSignOut() { const button = find(tree, element => element.type === Button && element.props.children === labels.common.signOut);
            assert.ok(button, 'Current Workspace logout/retry control is rendered.'); button.props.onClick(); },
          resolve(value) { pending.resolve(value); }, retry() { pending = deferred(); },
        };
      }

      test('Staff desktop links sit beside the logo and slideshow controls stay in the session row', () => {
        const tree = fixture().render();
        const masthead = find(tree, element => element.props?.className === 'workspace-desktop-masthead');
        const children = [masthead?.props.children].flat(Infinity);
        const brand = children.findIndex(child => child?.props?.className === 'workspace-brand');
        const nav = children.findIndex(child => child?.props?.className === 'workspace-nav workspace-nav-top');
        assert.ok(brand >= 0 && nav === brand + 1);
        assert.ok(find(tree, child => child.type === SlideshowControls));
      });

      test('Staff Case entry reserves the thread and reports only a visible queue', () => {
        const f = fixture({ pathname: '/staff/work/conversations/' + caseId, phase: 'checking' });
        const tree = f.render();
        assert.ok(find(tree, element => element.type === CaseSkeleton && element.props.thread === true));
        assert.doesNotMatch(JSON.stringify(tree), /PRIVATE_WORKSPACE/);
        assert.deepEqual(f.entry.target, { taxFilingCaseId: caseId });
        assert.equal(f.entry.queueVisible(), false);
        f.visibility.queueShown = true;
        assert.equal(f.entry.queueVisible(), true);
        f.visibility.hidden = true;
        assert.equal(f.entry.queueVisible(), false);
      });

      test('Staff Overview reserves its shared surface before admission and requests the guarded summary', () => {
        const f = fixture({ pathname: '/staff', phase: 'checking' });
        const tree = f.render();
        assert.deepEqual(f.entry.target, { overview: true });
        assert.ok(find(tree, element => element.type === component && element.props?.labels === labels));
        assert.doesNotMatch(JSON.stringify(tree), /PRIVATE_WORKSPACE/);
      });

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
    });

    describe('Administration', () => {
      test('Staff invitation receipts distinguish submitted delivery, saved delivery problems and replay', async () => {
        const labels = JSON.parse(await readFile(new URL('../../message-catalogs/staff-workspace/en.json', import.meta.url), 'utf8'));
        const jsxRuntime = requireApp('react/jsx-runtime');
        const Button = () => null;
        async function compileFeature(filename) {
          const source = await readFile(new URL('../../src/features/' + filename, import.meta.url), 'utf8');
          return ts.transpileModule(source, { fileName: filename, compilerOptions: { ...compilerOptions, jsx: ts.JsxEmit.ReactJSX } }).outputText;
        }
        function loadFeature(source, dependencies) {
          const loaded = { exports: {} };
          new Function('module', 'exports', 'require', source)(loaded, loaded.exports, name => {
            assert.ok(Object.hasOwn(dependencies, name), 'Unexpected Staff feature dependency: ' + name);
            return dependencies[name];
          });
          return loaded.exports;
        }
        const [administrationSource, identifierSource] = await Promise.all([
          compileFeature('staff-workspace/administration.tsx'), compileFeature('../lib/route-identifiers.ts'),
        ]);
        const routeIdentifiers = loadFeature(identifierSource, {});
        const now = new Date().toISOString();
        const invitation = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'invitee@example.invalid',
          role: 'staff', state: 'pending', revision: 1, expiresAt: now, createdAt: now, canHandleCaseConversations: false,
          invitedByUserId: 'admin-a', acceptedByUserId: null };
        const viewer = { userId: 'admin-a', sessionId: 'session-a' };
        const state = { phase: 'active', epoch: 1, admission: { viewer, membership: { role: 'admin' } } };
        const MutationDialog = () => null;

        const text = labels.invitations;
        for (const [deliveryState, variant, title, guidance] of [
          ['submitted', 'success', text.updated, null],
          ['failed', 'error', text.emailUnconfirmedTitle, text.deliveryUnconfirmed],
          ['not_sent', 'info', text.emailNotSentTitle, text.emailNotSent],
          ['replayed', 'info', text.requestRecorded, null],
        ]) {
          const toasts = [], slots = [];
          let index = 0, refreshes = 0;
          const records = { loading: false, rows: [invitation], error: null, nextAfter: null, refresh() { refreshes++; }, loadMore() {} };
          const { StaffInvitationsPage } = loadFeature(administrationSource, {
            'react/jsx-runtime': jsxRuntime, react: {
              useId: () => 'id', useRef: value => ({ current: value }), useState(value) {
                const slot = slots[index] ??= { value };
                index++;
                return [slot.value, next => { slot.value = next; }];
              },
            },
            '@/components/controls/button': { Button }, '@/components/formatting/timestamp': {},
            '@/lib/route-identifiers': routeIdentifiers,
            './context': { useWorkspace: () => ({ state, labels, controller: {} }) },
            './action-feedback': { useWorkspaceActionToast: () => input => { toasts.push(input); } },
            './data': { useWorkspaceList: () => records }, './mutation-dialog': { MutationDialog },
          });
          function render() { index = 0; const page = StaffInvitationsPage(); return page.type(page.props); }
          const opener = {};
          const resend = find(render(), child => child.type === Button && child.props.children === labels.invitations.resend);
          assert.ok(resend);
          resend.props.onClick({ currentTarget: opener });
          const dialog = find(render(), child => child.type === MutationDialog);
          assert.equal(dialog.props.operation, 'resendInvitation');
          assert.equal(dialog.props.returnFocus.opener, opener);
          assert.deepEqual(dialog.props.input(), { invitationId: invitation.id, expectedRevision: invitation.revision });
          assert.equal(dialog.props.onSuccess({ invitation: { ...invitation, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', revision: 2 },
            replayed: false, deliveryState: 'submitted' }), false);
          assert.deepEqual(toasts, []);
          assert.equal(refreshes, 0);

          const replayed = deliveryState === 'replayed';
          const result = { invitation: { ...invitation, ...(replayed ? { state: 'accepted', revision: 3 } : { revision: 2 }) },
            replayed, deliveryState };
          assert.equal(dialog.props.onSuccess(result), true);
          assert.equal(refreshes, 1);
          assert.equal(toasts.length, 1);
          assert.equal(toasts[0].variant, variant);
          assert.ok(typeof title === 'string' && title.trim());
          assert.equal(toasts[0].title, title);
          assert.doesNotMatch(JSON.stringify(toasts[0]), /invitee@example\.invalid|aaaaaaaa-aaaa/);
          if (deliveryState === 'submitted') assert.equal(toasts[0].description, text.emailSubmitted);
          if (guidance) assert.ok(find(render(), child => child.props?.children === guidance));
          else assert.equal(find(render(), child => child.props?.role === 'status' && child.props.children === toasts[0].title), null);
        }
      });
    });
  });

  describe('Staff case list', () => {
    describe('Controller', async () => {
      const compiled = await compileSource('list-controller');
      const loaded = { exports: {} };
      new Function('module', 'exports', compiled)(loaded, loaded.exports);
      const { createConversationListController } = loaded.exports;
      const { structuredClone } = globalThis;
      const cursor = { id: 'case-a', createdAt: '2026-11-08T12:00:00.123456Z' };
      const row = (id = 'case-a') => ({ id, taxYear: 2026, workflowState: 'DRAFT', revision: 1,
        createdAt: cursor.createdAt, primarySupport: null });
      const page = ({ scope = 'staff', viewer = 'staff-a', id = 'case-a', nextCursor = null } = {}) =>
        ({ viewerUserId: viewer, scope, taxFilingCases: [row(id)], nextCursor });
      const failure = (statusCode) => Object.assign(new Error('PRIVATE_FAILURE_DETAIL'), { statusCode });
      function deferred() {
        let resolve, reject;
        const promise = new Promise((a, b) => { resolve = a; reject = b; });
        return { promise, resolve, reject };
      }
      function fixture(list = async ({ scope }) => page({ scope })) {
        const calls = [];
        let conceals = 0, changes = 0;
        const port = { list: async (input, signal) => { calls.push({ input: structuredClone(input), signal }); return list(input, signal); } };
        const controller = createConversationListController(port, {
          onConceal: () => { conceals++; }, onViewerChanged: () => { changes++; },
        });
        return { controller, calls, conceals: () => conceals, changes: () => changes };
      }
      function empty(state, phase) {
        assert.equal(state.phase, phase);
        assert.deepEqual(state.rows, []);
        assert.equal(state.viewerUserId, null);
        assert.equal(state.nextCursor, null);
        assert.ok(!JSON.stringify(state).includes('PRIVATE_FAILURE_DETAIL'));
      }

      test('list controller defaults to assigned staff scope and exposes stable subscriber state', async () => {
        const f = fixture(); const snapshots = [];
        empty(f.controller.getSnapshot(), 'idle');
        const initial = f.controller.getSnapshot();
        assert.equal(f.controller.getSnapshot(), initial);
        const unsubscribe = f.controller.subscribe(() => snapshots.push(f.controller.getSnapshot()));
        await f.controller.open();
        assert.equal(f.calls[0].input.scope, 'staff');
        assert.equal(f.controller.getSnapshot().phase, 'ready');
        assert.equal(f.controller.getSnapshot().rows[0].id, 'case-a');
        assert.deepEqual(snapshots.map((state) => state.phase), ['loading', 'ready']);
        unsubscribe(); const count = snapshots.length; f.controller.conceal();
        assert.equal(snapshots.length, count);
      });

      test('older success and denial cannot replace a newer scope/read', async () => {
        for (const denied of [false, true]) {
          const gate = deferred(); let reads = 0;
          const f = fixture(async ({ scope }) => ++reads === 1 ? gate.promise : page({ scope, id: 'current-case' }));
          const old = f.controller.open('staff');
          await f.controller.open('manager');
          assert.equal(f.calls[0].signal.aborted, true);
          if (denied) gate.reject(failure(401)); else gate.resolve(page({ id: 'old-case' }));
          await old;
          const state = f.controller.getSnapshot();
          assert.equal(state.phase, 'ready'); assert.equal(state.scope, 'manager');
          assert.equal(state.rows[0].id, 'current-case'); assert.equal(f.changes(), 0);
        }
      });

      test('conceal clears visible rows synchronously and ignores an in-flight result', async () => {
        const gate = deferred(); let reads = 0;
        const f = fixture(async () => ++reads === 1 ? page({ nextCursor: cursor }) : gate.promise);
        await f.controller.open();
        const pending = f.controller.refresh();
        empty(f.controller.getSnapshot(), 'loading');
        f.controller.conceal(); empty(f.controller.getSnapshot(), 'concealed');
        assert.equal(f.calls[1].signal.aborted, true);
        gate.resolve(page()); await pending;
        empty(f.controller.getSnapshot(), 'concealed');
        assert.ok(f.conceals() >= 3);
      });

      test('a restored different viewer invalidates the selected conversation before publishing rows', async () => {
        let viewer = 'staff-a';
        const f = fixture(async () => page({ viewer }));
        await f.controller.open(); assert.equal(f.changes(), 0);
        f.controller.conceal(); viewer = 'staff-b'; await f.controller.refresh();
        assert.equal(f.changes(), 1);
        assert.equal(f.controller.getSnapshot().viewerUserId, 'staff-b');
        await f.controller.refresh(); assert.equal(f.changes(), 1);
      });

      test('all active failures clear rows and map only safe notices', async () => {
        for (const [status, phase, notice] of [[401, 'unavailable', 'sessionExpired'],
          [403, 'unavailable', 'accessLost'], [409, 'error', 'changed'], [500, 'error', 'loadFailed'],
          [undefined, 'error', 'loadFailed']]) {
          let reject = false;
          const f = fixture(async () => { if (reject) throw failure(status); return page({ nextCursor: cursor }); });
          await f.controller.open(); reject = true; await f.controller.refresh();
          empty(f.controller.getSnapshot(), phase);
          assert.equal(f.controller.getSnapshot().notice, notice);
          assert.equal(f.changes(), status === 401 || status === 403 ? 1 : 0);
        }
      });

      test('pagination replaces the bounded page and refresh/firstPage use explicit cursors', async () => {
        const pages = [page({ nextCursor: cursor }), page({ id: 'case-b', nextCursor: null })];
        pages[0].taxFilingCases = Array.from({ length: 50 }, (_, i) => row('first-' + i));
        pages[1].taxFilingCases = Array.from({ length: 50 }, (_, i) => row('next-' + i));
        const f = fixture(async ({ cursor: next }) => structuredClone(pages[next ? 1 : 0]));
        await f.controller.open(); await f.controller.nextPage();
        assert.deepEqual(f.calls[1].input.cursor, cursor);
        assert.equal(f.controller.getSnapshot().rows.length, 50);
        assert.equal(f.controller.getSnapshot().rows[0].id, 'next-0');
        await f.controller.refresh(); assert.deepEqual(f.calls[2].input.cursor, cursor);
        await f.controller.firstPage(); assert.equal(f.calls[3].input.cursor, undefined);
        assert.equal(f.controller.getSnapshot().rows[0].id, 'first-0');
      });

      test('nextPage does not send extra reads without a current continuation', async () => {
        const f = fixture(); await f.controller.nextPage(); assert.equal(f.calls.length, 0);
        await f.controller.open(); await f.controller.nextPage(); assert.equal(f.calls.length, 1);
        f.controller.conceal(); await f.controller.nextPage(); assert.equal(f.calls.length, 1);
      });

      test('wrong-scope or missing-viewer envelopes cannot publish internal data', async () => {
        for (const value of [page({ scope: 'manager' }), page({ viewer: '' })]) {
          const f = fixture(async () => value); await f.controller.open('staff');
          empty(f.controller.getSnapshot(), 'error'); assert.equal(f.controller.getSnapshot().notice, 'loadFailed');
        }
      });

      test('invalidate and dispose abort work and remove protected state/listeners', async () => {
        for (const operation of ['invalidate', 'dispose']) {
          const gate = deferred(); const f = fixture(async () => gate.promise); let notifications = 0;
          f.controller.subscribe(() => { notifications++; });
          const pending = f.controller.open('manager'); f.controller[operation]();
          empty(f.controller.getSnapshot(), operation === 'dispose' ? 'idle' : 'unavailable');
          assert.equal(f.calls[0].signal.aborted, true);
          const count = notifications; gate.resolve(page({ scope: 'manager' })); await pending;
          assert.equal(notifications, count);
          if (operation === 'dispose') { f.controller.conceal(); assert.equal(notifications, count); }
          else { assert.equal(f.changes(), 1); assert.equal(f.conceals(), 2); }
        }
      });

      test('onConceal may synchronously replace admission before the outgoing read starts', async () => {
        for (const action of ['invalidate', 'conceal', 'newScope']) {
          let controller, replacement; let enabled = true; const calls = [];
          controller = createConversationListController({ async list(input) {
            calls.push(input); return page({ scope: input.scope, id: 'replacement-case' });
          } }, { onConceal() {
            if (!enabled) return; enabled = false;
            if (action === 'newScope') replacement = controller.open('manager');
            else controller[action]();
          } });
          await controller.open('staff'); await replacement;
          if (action === 'newScope') {
            assert.equal(controller.getSnapshot().phase, 'ready');
            assert.equal(controller.getSnapshot().scope, 'manager');
            assert.equal(controller.getSnapshot().rows[0].id, 'replacement-case');
            assert.deepEqual(calls.map((input) => input.scope), ['manager']);
          } else {
            empty(controller.getSnapshot(), action === 'conceal' ? 'concealed' : 'unavailable');
            assert.equal(calls.length, 0, 'The replaced outer request must not start');
          }
        }
      });

      test('a viewer-change hook may replace the operation without its old success being published', async () => {
        for (const action of ['invalidate', 'conceal', 'newScope']) {
          let controller, replacement; let reads = 0, enabled = false;
          const snapshots = [];
          controller = createConversationListController({ async list({ scope }) {
            reads++;
            return page({ scope, viewer: reads === 1 ? 'staff-a' : 'staff-b',
              id: scope === 'manager' ? 'replacement-case' : reads === 1 ? 'initial-case' : 'obsolete-case' });
          } }, { onViewerChanged() {
            if (!enabled) return; enabled = false;
            if (action === 'newScope') replacement = controller.open('manager');
            else controller[action]();
          } });
          controller.subscribe(() => snapshots.push(controller.getSnapshot()));
          await controller.open('staff'); enabled = true;
          await controller.refresh(); await replacement;
          assert.ok(!snapshots.some((state) => state.rows.some((entry) => entry.id === 'obsolete-case')));
          if (action === 'newScope') {
            assert.equal(controller.getSnapshot().phase, 'ready');
            assert.equal(controller.getSnapshot().scope, 'manager');
            assert.equal(controller.getSnapshot().rows[0].id, 'replacement-case');
          } else empty(controller.getSnapshot(), action === 'conceal' ? 'concealed' : 'unavailable');
        }
      });

      test('an access-loss hook may replace the operation without its old denial overwriting new state', async () => {
        for (const status of [401, 403]) for (const action of ['invalidate', 'conceal', 'newScope']) {
          let controller, replacement; let reads = 0, enabled = false;
          controller = createConversationListController({ async list({ scope }) {
            reads++;
            if (reads === 2) throw failure(status);
            return page({ scope, id: scope === 'manager' ? 'replacement-case' : 'initial-case' });
          } }, { onViewerChanged() {
            if (!enabled) return; enabled = false;
            if (action === 'newScope') replacement = controller.open('manager');
            else controller[action]();
          } });
          await controller.open('staff'); enabled = true;
          await controller.refresh(); await replacement;
          const state = controller.getSnapshot();
          assert.equal(state.notice, null, 'The obsolete denial must not publish its notice');
          if (action === 'newScope') {
            assert.equal(state.phase, 'ready'); assert.equal(state.scope, 'manager');
            assert.equal(state.rows[0].id, 'replacement-case');
          } else empty(state, action === 'conceal' ? 'concealed' : 'unavailable');
        }
      });

      test('a different viewer encountered on nextPage restarts without the previous viewer cursor', async () => {
        const calls = [], snapshots = []; let controller;
        controller = createConversationListController({ async list(input) {
          calls.push(structuredClone(input));
          if (calls.length === 1) return page({ viewer: 'staff-a', nextCursor: cursor });
          if (input.cursor) return page({ viewer: 'staff-b', id: 'wrong-account-continuation' });
          return page({ viewer: 'staff-b', id: 'new-account-first-page' });
        } });
        controller.subscribe(() => snapshots.push(controller.getSnapshot()));
        await controller.open('staff'); await controller.nextPage();
        assert.deepEqual(calls, [{ scope: 'staff', cursor: undefined }, { scope: 'staff', cursor }, { scope: 'staff', cursor: undefined }]);
        assert.equal(controller.getSnapshot().viewerUserId, 'staff-b');
        assert.equal(controller.getSnapshot().rows[0].id, 'new-account-first-page');
        assert.ok(!snapshots.some((state) => state.rows.some((entry) => entry.id === 'wrong-account-continuation')));
        await controller.refresh();
        assert.equal(calls.at(-1).cursor, undefined);
      });
    });

    describe('HTTP client', async () => {
      const compiled = await compileSource('list-client');
      const { Headers, structuredClone } = globalThis;
      const caseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const cursor = { id: caseId, createdAt: '2026-11-08T12:00:00.123456Z' };
      const row = () => ({ id: caseId, taxYear: 2026, workflowState: 'DRAFT', revision: 1,
        createdAt: cursor.createdAt, primarySupport: { userId: 'staff-a', fullName: 'Neema Charles',
          role: 'supportStaff', supportRole: 'primary' } });
      const page = (scope = 'staff') => ({ viewerUserId: 'staff-viewer', scope,
        taxFilingCases: [row()], nextCursor: null });
      const fixture = fetch => loadClient(compiled, fetch).createConversationListHttpClient;
      function safeFailure(statusCode) {
        return (error) => {
          assert.equal(error.statusCode, statusCode);
          assert.equal(error.message, 'Conversation list request failed.');
          assert.ok(!JSON.stringify(error).includes('PRIVATE'));
          return true;
        };
      }

      test('list client projects scope/cursor and uses native same-origin request controls', async () => {
        const calls = [];
        const port = fixture(async (...args) => { calls.push(args); return response(page('manager')); })();
        const abort = signal();
        const extras = { actorUserId: 'forged', viewerUserId: 'forged', role: 'founder', token: 'PRIVATE_TOKEN', cookie: 'PRIVATE_COOKIE' };
        assert.deepEqual(await port.list({ scope: 'manager', cursor: { ...cursor, ...extras }, ...extras }, abort), page('manager'));
        const [endpoint, options] = calls[0];
        assert.equal(endpoint, '/api/tax-filing-cases/inbox');
        assert.equal(options.method, 'POST');
        assert.equal(options.credentials, 'same-origin');
        assert.equal(options.cache, 'no-store');
        assert.equal(options.redirect, 'error');
        assert.equal(options.signal, abort);
        assert.deepEqual(options.headers, { 'content-type': 'application/json', accept: 'application/json' });
        assert.deepEqual(JSON.parse(options.body), { scope: 'manager', cursor });
        for (const key of Object.keys(extras)) assert.ok(!options.body.includes(key));
      });

      test('list endpoints reject ambiguous/external paths before any network call', () => {
        const create = fixture(() => assert.fail('No fetch before endpoint validation'));
        for (const endpoint of ['https://example.invalid/inbox', '//example.invalid/inbox', '/\\example.invalid/inbox',
          '/api?actor=founder', '/api#fragment', '/api/../private', '/api%2finbox', '/api//inbox',
          'api/inbox', '', '/', '/api\r\n']) assert.throws(() => create(endpoint), /same-origin absolute path/);
        assert.doesNotThrow(() => create('/custom/tax_cases/inbox'));
      });

      test('first page omits cursor and empty/internal pages preserve nullable primary names', async () => {
        let submitted;
        const expected = page();
        expected.taxFilingCases[0].primarySupport.fullName = null;
        expected.nextCursor = cursor;
        const port = fixture(async (_url, options) => { submitted = JSON.parse(options.body); return response(expected); })();
        assert.deepEqual(await port.list({ scope: 'staff' }, signal()), expected);
        assert.deepEqual(submitted, { scope: 'staff' });
        expected.taxFilingCases = [];
        expected.nextCursor = null;
        assert.deepEqual(await port.list({ scope: 'staff' }, signal()), expected);
      });

      test('HTTP denials expose status only, without server details or response-body parsing', async () => {
        for (const status of [400, 401, 403, 409, 413, 429, 500, 503]) {
          const port = fixture(async () => ({ ok: false, status,
            json() { assert.fail('Error bodies may contain private details'); } }))();
          await assert.rejects(port.list({ scope: 'staff' }, signal()), safeFailure(status));
        }
      });

      test('HTML, redirected and invalid JSON successful responses fail closed', async () => {
        const redirected = response(page());
        Object.defineProperty(redirected, 'redirected', { value: true });
        for (const value of [
          new Response('<html>PRIVATE_ERROR</html>', { headers: { 'content-type': 'text/html' } }),
          new Response('{PRIVATE_BAD_JSON', { headers: { 'content-type': 'application/json' } }),
          new Response(JSON.stringify(page())), redirected,
        ]) {
          const port = fixture(async () => value)();
          await assert.rejects(port.list({ scope: 'staff' }, signal()), safeFailure(502));
        }
      });

      test('malformed, client-scope and oversized list DTOs never reach the controller', async () => {
        const malformed = [null, [], 'PRIVATE_DATA', {},
          { ...page(), viewerUserId: '' }, { ...page(), viewerUserId: null },
          { ...page(), scope: 'client' }, { ...page(), scope: 'manager' },
          { ...page(), taxFilingCases: {} }, { ...page(), taxFilingCases: Array(51).fill(row()) },
          { ...page(), nextCursor: undefined }, { ...page(), nextCursor: {} },
          { ...page(), nextCursor: { id: 1, createdAt: cursor.createdAt } },
        ];
        for (const field of ['id', 'taxYear', 'workflowState', 'revision', 'createdAt', 'primarySupport']) {
          const value = page(); delete value.taxFilingCases[0][field]; malformed.push(value);
        }
        for (const primarySupport of [undefined, [], 'PRIVATE_DATA', {},
          { ...row().primarySupport, userId: null }, { ...row().primarySupport, fullName: 42 },
          { ...row().primarySupport, role: 'preparer' }, { ...row().primarySupport, supportRole: 'additional' }]) {
          const value = page(); value.taxFilingCases[0].primarySupport = primarySupport; malformed.push(value);
        }
        // A client metadata-only response is valid for a different service, never for this internal list.
        const client = structuredClone(page()); delete client.taxFilingCases[0].primarySupport; malformed.push(client);
        for (const value of malformed) {
          const port = fixture(async () => response(value))();
          await assert.rejects(port.list({ scope: 'staff' }, signal()), safeFailure(502));
        }
      });

      test('network errors are safe transient failures and aborted fetches remain AbortError', async () => {
        const port = fixture(async () => { throw new Error('PRIVATE_NETWORK_ERROR'); })();
        await assert.rejects(port.list({ scope: 'staff' }, signal()), safeFailure(503));
        const abort = new AbortController(); abort.abort();
        await assert.rejects(port.list({ scope: 'staff' }, abort.signal), { name: 'AbortError' });
      });

      test('aborting while reading a response body preserves cancellation', async () => {
        const abort = new AbortController();
        const port = fixture(async () => ({ ok: true, redirected: false,
          headers: new Headers({ 'content-type': 'application/json' }),
          async json() { abort.abort(); throw new DOMException('PRIVATE_ABORT_DETAIL', 'AbortError'); },
        }))();
        await assert.rejects(port.list({ scope: 'staff' }, abort.signal), { name: 'AbortError' });
      });
    });
  });

  describe('Staff case detail', () => {
    function deadlineClient(compiled, fetch) {
      let deadline;
      const signals = {
        any: values => globalThis.AbortSignal.any(values),
        timeout(milliseconds) {
          assert.equal(milliseconds, 15_000);
          deadline = new AbortController();
          return deadline.signal;
        },
      };
      const loaded = { exports: {} };
      new Function('module', 'exports', 'fetch', 'DOMException', 'AbortSignal', compiled)(
        loaded, loaded.exports, fetch, DOMException, signals,
      );
      return {
        port: loaded.exports.createConversationHttpClient(),
        expire() { deadline.abort(new DOMException('Synthetic deadline', 'TimeoutError')); },
      };
    }

    function waitForAbort(signal) {
      return new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }

    describe('Controller', async () => {
      const compiled = await compileSource('conversation-controller');
      const compiledModule = { exports: {} };
      function loadMessageSequence(name) {
        assert.equal(name, '../../lib/message-sequence'); return messageSequence;
      }
      new Function('require', 'module', 'exports', compiled)(loadMessageSequence, compiledModule, compiledModule.exports);
      const { createConversationController } = compiledModule.exports;
      const { structuredClone } = globalThis;
      const clone = (value) => structuredClone(value);
      const error = (statusCode) => Object.assign(new Error('Synthetic private error; never display'), { statusCode });
      function deferred() {
        let resolve, reject;
        const promise = new Promise((a, b) => { resolve = a; reject = b; });
        return { promise, resolve, reject };
      }
      const message = (number = '1') => ({ id: 'message-' + number, number, authorUserId: 'staff-a',
        body: 'Synthetic conversation ' + number, createdAt: '2026-11-07T12:00:00.000Z' });
      function envelope(id = 'case-a', { viewer = 'founder', client = false, reply = true, picker = true, after = null } = {}) {
        return { viewerUserId: viewer, workspace: {
          taxFilingCase: { id, taxYear: 2026, workflowState: 'DRAFT', revision: 1 },
          access: { kind: client ? 'client' : picker ? 'manager' : 'staff' },
          permissions: { manageSupport: picker, staffReply: !client && reply ? { grantId: 'grant-original' } : null,
            clientReply: client ? { membershipRevision: 1 } : null, ...(!client ? { pickSupportStaff: picker } : {}) },
          ...(!client ? { supportTeam: { members: [
            { grantId: 'grant-a', userId: 'staff-a', fullName: 'Amina Wanjiku', role: 'supportStaff', supportRole: 'primary' },
          ], nextCursor: null } } : {}), messages: [message()], nextAfter: after,
        } };
      }
      function fixture(overrides = {}, initial = envelope()) {
        const calls = { read: [], team: [], staff: [], reply: [], assign: [], revoke: [] };
        const view = clone(initial);
        const port = {
          read: async (input) => { calls.read.push(clone(input)); return clone(view); },
          team: async (input) => { calls.team.push(clone(input)); return { members: [], nextCursor: null }; },
          staff: async (input) => { calls.staff.push(clone(input)); return { staff: [
            { userId: 'staff-b', fullName: 'Neema Charles', role: 'supportStaff' },
          ], nextAfterUserId: null }; },
          reply: async (input) => { calls.reply.push(clone(input)); return { ...message('2'), body: input.body }; },
          revoke: async (input) => { calls.revoke.push(clone(input)); view.workspace.taxFilingCase.revision += 1;
            view.workspace.supportTeam.members = view.workspace.supportTeam.members.filter((member) => member.grantId !== input.grantId);
            return { grantId: input.grantId, taxFilingCaseRevision: view.workspace.taxFilingCase.revision }; },
          assign: async (input) => { calls.assign.push(clone(input)); return { grantId: 'grant-new', taxFilingCaseRevision: 2 }; },
          ...overrides,
        };
        for (const name of ['team', 'staff', 'reply', 'assign', 'revoke']) {
          const operation = port[name];
          port[name] = async (...args) => ({ viewerUserId: view.viewerUserId, ...await operation(...args) });
        }
        let ids = 0;
        const controller = createConversationController(port, { newId: () => 'synthetic-request-' + (++ids) });
        return { controller, calls, view, port };
      }
      async function choose(controller) {
        await controller.openPicker(); controller.selectStaff('staff-b'); controller.setAssignmentReason('Additional support requested');
      }

      test('quiet refresh fills a sequence gap without resetting the active draft or duplicating a reply receipt', async () => {
        const probes = [];
        const f = fixture({ reply: async () => message('4'), async readNewMessages(input) {
          probes.push(input);
          return { viewerUserId: 'founder', taxFilingCaseId: 'case-a', messages: [message('2'), message('3'), message('4')], nextAfter: null };
        } });
        await f.controller.open('case-a');
        f.controller.setDraft('First reply'); await f.controller.sendReply();
        f.controller.setDraft('Still editing');
        const before = f.controller.getSnapshot();
        assert.equal(await f.controller.refreshNewMessages({ userId: 'founder', sessionId: 'admitted-session' }), 'updated');
        const current = f.controller.getSnapshot();
        assert.deepEqual(probes, [{ taxFilingCaseId: 'case-a', after: '1', grantId: 'grant-original',
          expectedViewerUserId: 'founder', expectedViewerSessionId: 'admitted-session' }]);
        assert.deepEqual(current.workspace.messages.map(row => row.number), ['1', '2', '3', '4']);
        assert.equal(current.draft, 'Still editing');
        assert.equal(current.notice, before.notice);
        assert.equal(current.workspace.supportTeam, before.workspace.supportTeam);
      });

      test('quiet refresh coalesces, ignores late responses on concealment, and clears protected state on denial', async () => {
        const late = deferred();
        let calls = 0;
        let signal;
        const f = fixture({ async readNewMessages(_input, currentSignal) {
          signal = currentSignal;
          if (++calls === 1) return late.promise;
          throw error(403);
        } });
        const viewer = { userId: 'founder', sessionId: 'admitted-session' };
        await f.controller.open('case-a');
        const request = f.controller.refreshNewMessages(viewer);
        assert.equal(await f.controller.refreshNewMessages(viewer), 'paused');
        assert.equal(await f.controller.refreshNewMessages({ ...viewer, userId: 'different' }), 'paused');
        f.controller.conceal();
        assert.equal(signal.aborted, true);
        late.resolve({ viewerUserId: 'founder', taxFilingCaseId: 'case-a', messages: [message('2')], nextAfter: null });
        assert.equal(await request, 'paused');
        assert.equal(f.controller.getSnapshot().workspace, null);
        assert.equal(await f.controller.refreshNewMessages(viewer), 'paused');
        assert.equal(calls, 1);
        await f.controller.refresh();
        assert.equal(await f.controller.refreshNewMessages(viewer), 'paused');
        assert.equal(f.controller.getSnapshot().notice, 'accessLost');
        assert.equal(f.controller.getSnapshot().workspace, null);
      });

      test('the Staff drill timer backs off when quiet and does not run after blur, concealment or unmount', async () => {
        const { EventTarget, Event } = globalThis;
        const documentTarget = Object.assign(new EventTarget(), { visibilityState: 'visible' });
        let focused = true;
        documentTarget.hasFocus = () => focused;
        const windowTarget = new EventTarget();
        const timers = new Map();
        let timerId = 0;
        const loaded = { exports: {} };
        new Function('require', 'module', 'exports', 'document', 'window', 'setTimeout', 'clearTimeout', compiled)(
          loadMessageSequence, loaded, loaded.exports, documentTarget, windowTarget,
          (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; },
          id => timers.delete(id),
        );
        async function tick(delay) {
          assert.equal(timers.size, 1);
          const [id, timer] = [...timers][0];
          assert.equal(timer.delay, delay);
          timers.delete(id);
          await timer.callback();
        }
        let probes = 0;
        let admitted = true;
        const request = deferred();
        const controller = loaded.exports.createConversationController({
          async read() { return envelope(); },
          async readNewMessages() {
            if (++probes === 2) return request.promise;
            return { viewerUserId: 'founder', taxFilingCaseId: 'case-a', messages: [], nextAfter: null };
          },
        });
        await controller.open('case-a');
        const stop = controller.startQuietRefresh({ caseId: 'case-a', viewer: { userId: 'founder', sessionId: 'session' },
          intervalMs: 8_000, backoffLimitMs: 60_000, hasCurrentAdmission: () => admitted });
        windowTarget.dispatchEvent(new Event('focus'));
        documentTarget.dispatchEvent(new Event('visibilitychange'));
        await tick(8_000);
        const held = tick(16_000);
        focused = false;
        windowTarget.dispatchEvent(new Event('blur'));
        documentTarget.visibilityState = 'hidden';
        documentTarget.dispatchEvent(new Event('visibilitychange'));
        admitted = false;
        controller.conceal();
        request.resolve({ viewerUserId: 'founder', taxFilingCaseId: 'case-a', messages: [message('2')], nextAfter: null });
        await held;
        assert.equal(controller.getSnapshot().workspace, null);
        assert.deepEqual([...timers], []);
        focused = true;
        documentTarget.visibilityState = 'visible';
        windowTarget.dispatchEvent(new Event('focus'));
        assert.deepEqual([...timers], [], 'Focus alone cannot restore admission');
        admitted = true;
        await controller.refresh();
        await tick(8_000);
        stop();
        assert.deepEqual([...timers], []);
        windowTarget.dispatchEvent(new Event('focus'));
        assert.deepEqual([...timers], []);
        assert.equal(probes, 3);
      });

      test('workspace UI controller: privacy, ordering and retry contracts', async (t) => {
        await t.test('loads only current internal envelopes and keeps management distinct from reply rights', async () => {
          const f = fixture({}, envelope('case-a', { reply: false }));
          await f.controller.open('case-a');
          assert.equal(f.controller.getSnapshot().phase, 'ready');
          f.controller.setDraft('Do not grant manager reply power'); await f.controller.sendReply();
          assert.equal(f.calls.reply.length, 0);
          assert.equal(f.controller.getSnapshot().workspace.supportTeam.members[0].fullName, 'Amina Wanjiku');
        });
        await t.test('client-only or wrong-case responses never populate the internal workspace', async () => {
          for (const value of [envelope('case-a', { client: true }), envelope('case-b')]) {
            const f = fixture({}, value); await f.controller.open('case-a');
            assert.equal(f.controller.getSnapshot().phase, 'unavailable');
            assert.equal(f.controller.getSnapshot().workspace, null);
            assert.deepEqual(f.controller.getSnapshot().picker.staff, []);
          }
        });
        await t.test('401 and403 clear protected state without rendering private errors', async () => {
          for (const status of [401, 403]) {
            const f = fixture({ staff: async () => { throw error(status); } });
            await f.controller.open('case-a'); f.controller.setDraft('Private unsent text');
            await f.controller.openPicker();
            const state = f.controller.getSnapshot();
            assert.equal(state.phase, 'unavailable'); assert.equal(state.workspace, null); assert.equal(state.draft, '');
            assert.equal(state.picker.open, false); assert.equal(state.notice, status === 401 ? 'sessionExpired' : 'accessLost');
            assert.ok(!JSON.stringify(state).includes('Synthetic private error'));
          }
        });
        await t.test('late old-case success and denial cannot replace the current case', async () => {
          for (const denial of [false, true]) {
            const gate = deferred();
            const f = fixture({ read: async ({ taxFilingCaseId }) => taxFilingCaseId === 'case-a' ? gate.promise : envelope('case-b') });
            const old = f.controller.open('case-a'); await f.controller.open('case-b');
            if (denial) gate.reject(error(403)); else gate.resolve(envelope('case-a'));
            await old;
            assert.equal(f.controller.getSnapshot().workspace.taxFilingCase.id, 'case-b');
            assert.equal(f.controller.getSnapshot().phase, 'ready');
          }
        });
        await t.test('same-case refreshes are ordered by generation, not just case ID', async () => {
          const first = deferred(); let reads = 0;
          const f = fixture({ read: async () => ++reads === 1 ? first.promise : envelope() });
          const old = f.controller.open('case-a'); await f.controller.refresh();
          first.reject(error(401)); await old;
          assert.equal(f.controller.getSnapshot().phase, 'ready');
        });
        await t.test('active access loss prevents a delayed team result from restoring protected content', async () => {
          const gate = deferred(); const original = envelope();
          original.workspace.supportTeam.nextCursor = { userId: 'staff-a', supportRole: 'primary' };
          const f = fixture({ team: async () => gate.promise, staff: async () => { throw error(403); } }, original);
          await f.controller.open('case-a'); const late = f.controller.loadMoreTeam(); await f.controller.openPicker();
          gate.resolve({ members: [{ userId: 'private', fullName: 'Must remain hidden' }], nextCursor: null }); await late;
          assert.equal(f.controller.getSnapshot().workspace, null);
          assert.equal(f.controller.getSnapshot().phase, 'unavailable');
        });
        await t.test('concealment removes visible state and requires a fresh successful read to restore', async () => {
          const f = fixture(); await f.controller.open('case-a'); f.controller.setDraft('Retained only for the same viewer');
          f.controller.conceal();
          assert.equal(f.controller.getSnapshot().phase, 'concealed');
          assert.equal(f.controller.getSnapshot().workspace, null); assert.equal(f.controller.getSnapshot().draft, '');
          await f.controller.refresh();
          assert.equal(f.calls.read.length, 2); assert.equal(f.controller.getSnapshot().draft, 'Retained only for the same viewer');
        });
        await t.test('a different viewer on restore receives no previous viewer draft or picker selection', async () => {
          const f = fixture(); await f.controller.open('case-a'); f.controller.setDraft('First viewer only'); await choose(f.controller);
          f.controller.conceal(); f.view.viewerUserId = 'another-founder'; await f.controller.refresh();
          assert.equal(f.controller.getSnapshot().draft, ''); assert.equal(f.controller.getSnapshot().picker.selectedUserId, null);
          assert.equal(f.controller.getSnapshot().viewerUserId, 'another-founder');
        });
        await t.test('a viewer switch in a paginated read invalidates rather than merging old content', async () => {
          let read = 0;
          const f = fixture({ read: async () => ++read === 1 ? envelope('case-a', { after: '1' })
            : envelope('case-a', { viewer: 'another-founder' }) });
          await f.controller.open('case-a'); f.controller.setDraft('First viewer only'); await choose(f.controller);
          await f.controller.loadMoreMessages();
          assert.equal(f.controller.getSnapshot().phase, 'unavailable');
          assert.equal(f.controller.getSnapshot().draft, ''); assert.equal(f.controller.getSnapshot().picker.selectedUserId, null);
        });
        await t.test('every continuation and mutation rejects missing or changed viewer identities before accepting private results', async () => {
          for (const operation of ['team', 'staff', 'reply', 'assign', 'revoke']) {
            for (const viewerUserId of [undefined, 'another-founder']) {
              const original = envelope();
              original.workspace.supportTeam.nextCursor = { userId: 'staff-a', supportRole: 'primary' };
              const value = { viewerUserId, members: [{ userId: 'private', fullName: 'Never merge this' }], nextCursor: null,
                staff: [{ userId: 'private', fullName: 'Never merge this' }], nextAfterUserId: null,
                ...message('2'), grantId: 'changed-account-grant', taxFilingCaseRevision: 2 };
              let calls = 0;
              const f = fixture({ [operation]: async () => { calls++; return value; } }, original);
              await f.controller.open('case-a'); f.controller.setDraft('Only the initial viewer may retain this');
              if (operation === 'team') await f.controller.loadMoreTeam();
              else if (operation === 'staff') await f.controller.openPicker();
              else if (operation === 'reply') await f.controller.sendReply();
              else if (operation === 'assign') { await choose(f.controller); await f.controller.assignSupportStaff(); }
              else { f.controller.chooseRevocation('grant-a'); f.controller.setRevocationReason('Remove support'); await f.controller.revokeSupportAssignment(); }
              const state = f.controller.getSnapshot();
              assert.equal(state.phase, 'unavailable', `${operation}: ${viewerUserId}`);
              assert.equal(state.workspace, null); assert.equal(state.draft, '');
              assert.deepEqual(state.picker.staff, []); assert.equal(state.revocation.target, null);
              assert.ok(!JSON.stringify(state).includes('Never merge this'));
              assert.equal(state.viewerUserId, viewerUserId ?? null);
              await f.controller.retryReply(); await f.controller.retryAssignment(); await f.controller.retryRevocation();
              assert.equal(calls, 1, 'An identity mismatch must discard pending retry intent');
            }
          }
        });
        await t.test('a reentrant conceal during refreshed permission acceptance cannot restore the response', async () => {
          const f = fixture({ reply: async () => { throw error(503); } });
          await f.controller.open('case-a'); f.controller.setDraft('Original uncertain reply'); await f.controller.sendReply();
          f.view.workspace.permissions.staffReply.grantId = 'replacement-grant';
          const unsubscribe = f.controller.subscribe(() => {
            const state = f.controller.getSnapshot();
            if (state.phase === 'loading' && state.notice === 'changed') f.controller.conceal();
          });
          await f.controller.refresh(); unsubscribe();
          assert.equal(f.controller.getSnapshot().phase, 'concealed');
          assert.equal(f.controller.getSnapshot().workspace, null);
          assert.equal(f.controller.getSnapshot().draft, '');
        });
        await t.test('reply validation canonicalizes text and bounds UTF8 without silently truncating', async () => {
          const f = fixture(); await f.controller.open('case-a');
          for (const text of ['  ', '\u0000', '\ud800', 'é'.repeat(16385)]) {
            f.controller.setDraft(text); await f.controller.sendReply();
          }
          assert.equal(f.calls.reply.length, 0);
          f.controller.setDraft('  First\r\nSecond  '); await f.controller.sendReply();
          assert.equal(f.calls.reply[0].body, 'First\nSecond');
          assert.equal(f.controller.getSnapshot().draft, ''); assert.equal(f.controller.getSnapshot().notice, 'sent');
        });
        await t.test('double Send allocates only one request key and one in-flight request', async () => {
          const gate = deferred(); let calls = 0;
          const f = fixture({ reply: async () => { calls++; return gate.promise; } });
          await f.controller.open('case-a'); f.controller.setDraft('Only once');
          const sending = f.controller.sendReply(); await f.controller.sendReply(); f.controller.setDraft('Cannot replace pending body');
          assert.equal(calls, 1); assert.equal(f.controller.getSnapshot().draft, 'Only once');
          gate.resolve(message('2')); await sending;
        });
        await t.test('uncertain reply retry reuses its original body, grant and key', async () => {
          for (const failure of [error(500), error(503), new TypeError('Synthetic network failure')]) {
            const attempts = [];
            const f = fixture({ reply: async (input) => {
              attempts.push(clone(input)); if (attempts.length === 1) throw failure; return message('2');
            } });
            await f.controller.open('case-a'); f.controller.setDraft('Original reply'); await f.controller.sendReply();
            assert.equal(f.controller.getSnapshot().replyUncertain, true);
            assert.equal(f.controller.getSnapshot().notice, 'sendFailed');
            f.controller.setDraft('Do not silently change retry'); await f.controller.sendReply(); await f.controller.retryReply();
            assert.equal(attempts.length, 2); assert.deepEqual(attempts[1], attempts[0]);
            assert.equal(f.controller.getSnapshot().workspace.messages.length, 2);
          }
        });
        await t.test('known reply rejection permits correction but cannot retry a discarded original', async () => {
          for (const status of [400, 409]) {
            const attempts = [];
            const f = fixture({ reply: async (input) => {
              attempts.push(clone(input)); if (attempts.length === 1) throw error(status); return message('2');
            } });
            await f.controller.open('case-a'); f.controller.setDraft('Original reply'); await f.controller.sendReply();
            const rejected = f.controller.getSnapshot();
            assert.equal(rejected.notice, status === 400 ? 'replyRejected' : 'changed');
            assert.equal(rejected.phase, 'ready'); assert.equal(rejected.sending, false);
            assert.equal(rejected.replyUncertain, false); assert.equal(rejected.draft, 'Original reply');
            await f.controller.retryReply(); assert.equal(attempts.length, 1);
            f.controller.setDraft('Corrected reply'); await f.controller.sendReply();
            assert.equal(attempts.length, 2); assert.equal(attempts[1].body, 'Corrected reply');
            assert.notEqual(attempts[1].clientRequestId, attempts[0].clientRequestId);
            assert.equal(f.controller.getSnapshot().notice, 'sent');
          }
        });
        await t.test('refresh never adopts a replacement grant for an uncertain reply', async () => {
          let sends = 0;
          const f = fixture({ reply: async () => { sends++; throw error(503); } });
          await f.controller.open('case-a'); f.controller.setDraft('Old grant'); await f.controller.sendReply();
          f.view.workspace.permissions.staffReply.grantId = 'grant-replacement'; await f.controller.refresh(); await f.controller.retryReply();
          assert.equal(sends, 1); assert.equal(f.controller.getSnapshot().draft, '');
          assert.equal(f.controller.getSnapshot().replyUncertain, false);
        });
        await t.test('reply, assignment and message pagination cannot overlap conflicting state writes', async () => {
          const gate = deferred(); let reads = 0;
          const f = fixture({ read: async () => ++reads === 1 ? envelope('case-a', { after: '1' }) : gate.promise });
          await f.controller.open('case-a'); f.controller.setDraft('Wait for the page'); await choose(f.controller);
          const page = f.controller.loadMoreMessages(); await f.controller.sendReply(); await f.controller.assignSupportStaff();
          assert.equal(f.calls.reply.length, 0); assert.equal(f.calls.assign.length, 0);
          const next = envelope(); next.workspace.messages = [message('2')]; gate.resolve(next); await page;
          assert.deepEqual(f.controller.getSnapshot().workspace.messages.map((row) => row.number), ['1', '2']);
          await f.controller.sendReply(); assert.equal(f.calls.reply.length, 1);
        });
        await t.test('directory selection changes no assignment until explicit confirmation', async () => {
          const f = fixture(); await f.controller.open('case-a'); await choose(f.controller);
          assert.equal(f.calls.assign.length, 0); assert.equal(f.controller.getSnapshot().picker.selectedUserId, 'staff-b');
          f.controller.closePicker(); assert.equal(f.controller.getSnapshot().picker.selectedUserId, null);
          assert.equal(f.controller.getSnapshot().workspace.supportTeam.members.length, 1);
        });
        await t.test('nonfounders never call the directory or assignment port', async () => {
          const f = fixture({}, envelope('case-a', { picker: false })); await f.controller.open('case-a');
          await choose(f.controller); await f.controller.assignSupportStaff();
          assert.equal(f.calls.staff.length, 0); assert.equal(f.calls.assign.length, 0);
        });
        await t.test('additional support cannot demote the existing primary accidentally', async () => {
          const f = fixture({ staff: async () => ({ staff: [
            { grantId: 'grant-a', userId: 'staff-a', fullName: 'Amina Wanjiku', role: 'supportStaff' },
          ], nextAfterUserId: null }) });
          await f.controller.open('case-a'); await f.controller.openPicker(); f.controller.selectStaff('staff-a');
          f.controller.setAssignmentReason('Do not demote primary'); await f.controller.assignSupportStaff();
          assert.equal(f.calls.assign.length, 0);
        });
        await t.test('uncertain assignment retries retain person, role, reason, revision and request key', async () => {
          for (const failure of [error(500), error(503), new TypeError('Synthetic network failure')]) {
            const attempts = [];
            const f = fixture({ assign: async (input) => {
              attempts.push(clone(input)); if (attempts.length === 1) throw failure;
              return { grantId: 'saved-grant', taxFilingCaseRevision: 2 };
            } });
            await f.controller.open('case-a'); await choose(f.controller); await f.controller.assignSupportStaff();
            assert.equal(f.controller.getSnapshot().picker.uncertain, true);
            assert.equal(f.controller.getSnapshot().notice, 'assignmentFailed');
            assert.equal(f.controller.getSnapshot().picker.error, 'assignmentFailed');
            f.controller.setAssignmentKind('primary'); f.controller.setAssignmentReason('Do not change original'); f.controller.closePicker();
            await f.controller.retryAssignment();
            assert.equal(attempts.length, 2); assert.deepEqual(attempts[1], attempts[0]);
            assert.equal(f.controller.getSnapshot().notice, 'assigned');
          }
        });
        await t.test('assignment deadline exposes an explicit retry with the same serialized request', async () => {
          const attempts = [];
          const { port, expire } = deadlineClient(await compileSource('conversation-client'), (_endpoint, options) => {
            attempts.push(options.body);
            if (attempts.length === 1) return waitForAbort(options.signal);
            return response({ viewerUserId: 'founder', grantId: 'saved-grant', taxFilingCaseRevision: 2 });
          });
          const { controller } = fixture({ assign: port.assign });
          await controller.open('case-a');
          await choose(controller);
          const pending = controller.assignSupportStaff();
          assert.equal(controller.getSnapshot().picker.submitting, true);
          expire();
          await pending;
          const { picker, notice } = controller.getSnapshot();
          assert.equal(picker.submitting, false);
          assert.equal(picker.uncertain, true);
          assert.equal(notice, 'assignmentFailed');
          assert.equal(attempts.length, 1);
          controller.setAssignmentReason('Do not change original');
          await controller.retryAssignment();
          assert.equal(attempts.length, 2);
          assert.equal(attempts[1], attempts[0]);
          assert.equal(controller.getSnapshot().notice, 'assigned');
        });
        await t.test('known assignment rejection permits correction and keeps notice and picker error consistent', async () => {
          for (const status of [400, 409]) {
            const attempts = [];
            const f = fixture({ assign: async (input) => {
              attempts.push(clone(input)); if (attempts.length === 1) throw error(status);
              return { grantId: 'saved-grant', taxFilingCaseRevision: 2 };
            } });
            await f.controller.open('case-a'); await choose(f.controller); await f.controller.assignSupportStaff();
            const rejected = f.controller.getSnapshot();
            const notice = status === 400 ? 'assignmentRejected' : 'changed';
            assert.equal(rejected.notice, notice); assert.equal(rejected.picker.error, notice);
            assert.equal(rejected.phase, 'ready'); assert.equal(rejected.picker.submitting, false);
            assert.equal(rejected.picker.uncertain, false); assert.equal(rejected.picker.open, true);
            await f.controller.retryAssignment(); assert.equal(attempts.length, 1);
            f.controller.setAssignmentKind('primary'); f.controller.setAssignmentReason('Corrected assignment');
            await f.controller.assignSupportStaff();
            assert.equal(attempts.length, 2); assert.equal(attempts[1].kind, 'primary');
            assert.equal(attempts[1].reason, 'Corrected assignment');
            assert.notEqual(attempts[1].requestId, attempts[0].requestId);
            assert.equal(f.controller.getSnapshot().notice, 'assigned');
          }
        });
        await t.test('mutation session expiry or access loss still clears pending retries and protected state', async () => {
          for (const status of [401, 403]) {
            for (const action of ['reply', 'assign']) {
              let attempts = 0;
              const f = fixture({ [action]: async () => { attempts++; throw error(status); } });
              await f.controller.open('case-a'); f.controller.setDraft('Private unsent text'); await choose(f.controller);
              if (action === 'reply') await f.controller.sendReply(); else await f.controller.assignSupportStaff();
              const state = f.controller.getSnapshot();
              assert.equal(state.phase, 'unavailable'); assert.equal(state.workspace, null);
              assert.equal(state.draft, ''); assert.equal(state.picker.open, false);
              assert.equal(state.notice, status === 401 ? 'sessionExpired' : 'accessLost');
              assert.equal(state.replyUncertain, false); assert.equal(state.picker.uncertain, false);
              assert.ok(!JSON.stringify(state).includes('Synthetic private error'));
              await f.controller.retryReply(); await f.controller.retryAssignment(); assert.equal(attempts, 1);
            }
          }
        });
        await t.test('message pagination failure keeps the current workspace and names only the failed page', async () => {
          for (const failure of [error(400), error(503), new TypeError('Synthetic network failure')]) {
            const initial = envelope('case-a', { after: '1' }); let pages = 0;
            const f = fixture({ read: async ({ after }) => {
              if (!after) return clone(initial);
              if (++pages === 1) throw failure;
              const next = envelope(); next.workspace.messages = [message('2')]; return next;
            } });
            await f.controller.open('case-a'); f.controller.setDraft('Keep my draft'); await f.controller.loadMoreMessages();
            const state = f.controller.getSnapshot();
            assert.equal(state.notice, 'moreMessagesFailed'); assert.equal(state.phase, 'ready');
            assert.equal(state.loadingMessages, false); assert.equal(state.draft, 'Keep my draft');
            assert.equal(state.workspace.nextAfter, '1');
            assert.deepEqual(state.workspace.messages.map((row) => row.number), ['1']);
            assert.equal(state.workspace.supportTeam.members[0].fullName, 'Amina Wanjiku');
            await f.controller.loadMoreMessages();
            assert.deepEqual(f.controller.getSnapshot().workspace.messages.map((row) => row.number), ['1', '2']);
            assert.equal(f.controller.getSnapshot().notice, null);
          }
          const initialFailure = fixture({ read: async () => { throw error(503); } });
          await initialFailure.controller.open('case-a');
          assert.equal(initialFailure.controller.getSnapshot().notice, 'loadFailed');
          assert.equal(initialFailure.controller.getSnapshot().phase, 'error');
          assert.equal(initialFailure.controller.getSnapshot().workspace, null);
        });
        await t.test('message pagination preserves session, access and conflict notices', async () => {
          for (const status of [401, 403, 409]) {
            const f = fixture({ read: async ({ after }) => {
              if (after) throw error(status);
              return envelope('case-a', { after: '1' });
            } });
            await f.controller.open('case-a'); f.controller.setDraft('Current viewer only'); await f.controller.loadMoreMessages();
            const state = f.controller.getSnapshot();
            assert.equal(state.notice, status === 401 ? 'sessionExpired' : status === 403 ? 'accessLost' : 'changed');
            assert.equal(state.loadingMessages, false);
            assert.equal(state.phase, status === 409 ? 'ready' : 'unavailable');
            assert.equal(state.draft, status === 409 ? 'Current viewer only' : '');
            assert.equal(state.workspace?.taxFilingCase.id ?? null, status === 409 ? 'case-a' : null);
          }
        });
        await t.test('known assignment success plus refresh failure never offers a blind resubmission', async () => {
          let reads = 0;
          const f = fixture({ read: async () => { if (++reads > 1) throw error(503); return envelope(); } });
          await f.controller.open('case-a'); await choose(f.controller); await f.controller.assignSupportStaff(); await f.controller.retryAssignment();
          assert.equal(f.calls.assign.length, 1);
          assert.equal(f.controller.getSnapshot().notice, 'assignmentSavedRefreshFailed');
          assert.equal(f.controller.getSnapshot().picker.uncertain, false);
        });
        await t.test('obsolete assignment-refresh completion cannot label another or reopened case', async () => {
          for (const finalCase of ['case-b', 'case-a']) {
            const gate = deferred(); let reads = 0;
            const f = fixture({ read: async ({ taxFilingCaseId }) => ++reads === 2 ? gate.promise : envelope(taxFilingCaseId) });
            await f.controller.open('case-a'); await choose(f.controller);
            const assignment = f.controller.assignSupportStaff();
            // Advance until the known-success read-after has entered the port.
            await Promise.resolve(); await Promise.resolve();
            assert.equal(reads, 2);
            await f.controller.open('case-b'); if (finalCase === 'case-a') await f.controller.open('case-a');
            gate.resolve(envelope()); await assignment;
            assert.equal(f.controller.getSnapshot().workspace.taxFilingCase.id, finalCase);
            assert.equal(f.controller.getSnapshot().notice, null);
          }
        });
        await t.test('late mutation receipt cannot repopulate a concealed or invalidated view', async () => {
          for (const finish of ['conceal', 'invalidate']) {
            const gate = deferred(); const f = fixture({ reply: async () => gate.promise });
            await f.controller.open('case-a'); f.controller.setDraft('Private reply'); const send = f.controller.sendReply();
            f.controller[finish](); gate.resolve(message('2')); await send;
            assert.equal(f.controller.getSnapshot().workspace, null); assert.equal(f.controller.getSnapshot().draft, '');
          }
        });
        await t.test('aborted picker results and generation changes never reopen a closed picker', async () => {
          const gate = deferred(); const f = fixture({ staff: async () => gate.promise });
          await f.controller.open('case-a'); const listing = f.controller.openPicker(); f.controller.closePicker();
          gate.resolve({ staff: [{ userId: 'secret', fullName: 'Hidden', role: 'supportStaff' }], nextAfterUserId: null }); await listing;
          assert.equal(f.controller.getSnapshot().picker.open, false); assert.deepEqual(f.controller.getSnapshot().picker.staff, []);
        });
        await t.test('conversation pagination preserves the independently paged team in either completion order', async () => {
          for (const teamFirst of [true, false]) {
            const teamGate = deferred(), messageGate = deferred(); let reads = 0;
            const start = envelope('case-a', { after: '1' });
            start.workspace.supportTeam.nextCursor = { userId: 'staff-a', supportRole: 'primary' };
            const f = fixture({ read: async () => ++reads === 1 ? clone(start) : messageGate.promise,
              team: async () => teamGate.promise });
            await f.controller.open('case-a');
            const team = f.controller.loadMoreTeam(), messages = f.controller.loadMoreMessages();
            const teamPage = { members: [{ userId: 'staff-b', fullName: 'Neema Charles', role: 'supportStaff', supportRole: 'additional' }], nextCursor: null };
            const messagePage = envelope(); messagePage.workspace.messages = [message('2')];
            if (teamFirst) { teamGate.resolve(teamPage); await team; messageGate.resolve(messagePage); await messages; }
            else { messageGate.resolve(messagePage); await messages; teamGate.resolve(teamPage); await team; }
            assert.deepEqual(f.controller.getSnapshot().workspace.supportTeam.members.map((row) => row.userId), ['staff-a', 'staff-b']);
            assert.deepEqual(f.controller.getSnapshot().workspace.messages.map((row) => row.number), ['1', '2']);
          }
        });
        await t.test('assignment confirmation is never emitted before its current authorized refresh succeeds', async () => {
          const gate = deferred(); let reads = 0;
          const f = fixture({ read: async () => ++reads === 1 ? envelope() : gate.promise });
          await f.controller.open('case-a'); await choose(f.controller);
          const notices = []; f.controller.subscribe(() => notices.push(f.controller.getSnapshot().notice));
          const assigning = f.controller.assignSupportStaff(); await Promise.resolve(); await Promise.resolve();
          assert.equal(notices.includes('assigned'), false);
          gate.reject(error(403)); await assigning;
          assert.equal(notices.includes('assigned'), false); assert.equal(f.controller.getSnapshot().phase, 'unavailable');
        });
        await t.test('disposed controller drops drafts, protected data and late results', async () => {
          const gate = deferred(); const f = fixture({ read: async () => gate.promise });
          const loading = f.controller.open('case-a'); f.controller.dispose(); gate.resolve(envelope()); await loading;
          assert.equal(f.controller.getSnapshot().phase, 'idle'); assert.equal(f.controller.getSnapshot().workspace, null);
        });
      });

      test('workspace controller keeps transport, Auth and database dependencies outside its runtime', async () => {
        const runtimeDependencies = /\bimport\b|require\(|fetch\(|localStorage|sessionStorage|process\.env/;
        assert.doesNotMatch(compiled.replace('require("../../lib/message-sequence")', ''), runtimeDependencies);
        assert.doesNotMatch(await readFile(messageSequenceFile, 'utf8'), runtimeDependencies);
        const labels = ['en', 'sw'];
        const values = await Promise.all(labels.map(async (locale) => JSON.parse(await readFile(
          new URL('../../message-catalogs/tax-filing-cases/workspace/' + locale + '.json', import.meta.url), 'utf8'))));
        assert.deepEqual(Object.keys(values[0]).sort(), Object.keys(values[1]).sort());
        assert.deepEqual(Object.keys(values[0].notices).sort(), Object.keys(values[1].notices).sort());
        assert.deepEqual(Object.keys(values[0].workflowStates).sort(), Object.keys(values[1].workflowStates).sort());
      });

      test('founder support removal: exact intent, current access and safe restoration', async (t) => {
        await t.test('management without founder picker provenance cannot choose a removal', async () => {
          const original = envelope('case-a', { picker: false });
          original.workspace.permissions.manageSupport = true;
          const f = fixture({}, original); await f.controller.open('case-a');
          f.controller.chooseRevocation('grant-a'); f.controller.setRevocationReason('No longer assigned');
          await f.controller.revokeSupportAssignment();
          assert.equal(f.controller.getSnapshot().revocation.target, null); assert.equal(f.calls.revoke.length, 0);
        });
        await t.test('only a displayed exact grant can be selected and a nonblank bounded reason is required', async () => {
          const f = fixture(); await f.controller.open('case-a');
          f.controller.chooseRevocation('other-case-grant'); assert.equal(f.controller.getSnapshot().revocation.target, null);
          f.controller.chooseRevocation('grant-a');
          for (const reason of ['', ' ', '\u0000', '\ud800', 'é'.repeat(513)]) {
            f.controller.setRevocationReason(reason); await f.controller.revokeSupportAssignment();
            assert.equal(f.calls.revoke.length, 0);
          }
          f.controller.cancelRevocation(); assert.equal(f.controller.getSnapshot().revocation.target, null);
        });
        await t.test('removal uses the original grant/revision and confirms only after refreshed team access', async () => {
          const f = fixture(); await f.controller.open('case-a');
          f.controller.chooseRevocation('grant-a'); f.controller.setRevocationReason('  Support complete\r\nReassigned  ');
          await f.controller.revokeSupportAssignment();
          assert.deepEqual(f.calls.revoke, [{ taxFilingCaseId: 'case-a', grantId: 'grant-a', expectedTaxFilingCaseRevision: 1,
            reason: 'Support complete\nReassigned', requestId: 'synthetic-request-1' }]);
          assert.equal(f.calls.read.length, 2); assert.equal(f.controller.getSnapshot().notice, 'revoked');
          assert.deepEqual(f.controller.getSnapshot().workspace.supportTeam.members, []);
          assert.equal(f.controller.getSnapshot().revocation.target, null);
        });
        await t.test('an uncertain removal freezes its original request and excludes other writes', async () => {
          const attempts = [];
          const f = fixture({ revoke: async (input) => {
            attempts.push(clone(input)); if (attempts.length === 1) throw error(503);
            return { grantId: input.grantId, taxFilingCaseRevision: 2 };
          } });
          await f.controller.open('case-a'); f.controller.setDraft('Preserve this unsent draft');
          f.controller.chooseRevocation('grant-a'); f.controller.setRevocationReason('Support complete');
          await f.controller.revokeSupportAssignment();
          assert.equal(f.controller.getSnapshot().revocation.uncertain, true);
          f.controller.setRevocationReason('Changed'); f.controller.cancelRevocation();
          f.controller.chooseRevocation('other-grant'); await f.controller.sendReply(); await f.controller.openPicker();
          assert.equal(f.calls.reply.length, 0); assert.equal(f.calls.staff.length, 0);
          assert.equal(f.controller.getSnapshot().revocation.reason, 'Support complete');
          await f.controller.retryRevocation(); assert.deepEqual(attempts[1], attempts[0]);
          assert.equal(f.controller.getSnapshot().notice, 'revoked');
        });
        await t.test('in-flight removal prevents reply and assignment until its outcome is known', async () => {
          const gate = deferred(); const f = fixture({ revoke: async () => gate.promise });
          await f.controller.open('case-a'); f.controller.setDraft('Wait for removal');
          f.controller.chooseRevocation('grant-a'); f.controller.setRevocationReason('Support complete');
          const pending = f.controller.revokeSupportAssignment();
          await f.controller.sendReply(); await f.controller.openPicker(); await f.controller.assignSupportStaff();
          assert.equal(f.calls.reply.length, 0); assert.equal(f.calls.staff.length, 0); assert.equal(f.calls.assign.length, 0);
          gate.resolve({ grantId: 'grant-a', taxFilingCaseRevision: 2 }); await pending;
        });
        await t.test('uncertain replies and assignments must be resolved before a removal begins', async () => {
          for (const operation of ['reply', 'assign']) {
            const f = fixture({ [operation]: async () => { throw error(503); } }); await f.controller.open('case-a');
            if (operation === 'reply') { f.controller.setDraft('Reply first'); await f.controller.sendReply(); }
            else { await choose(f.controller); await f.controller.assignSupportStaff(); }
            f.controller.chooseRevocation('grant-a');
            assert.equal(f.controller.getSnapshot().revocation.target, null); assert.equal(f.calls.revoke.length, 0);
          }
        });
        await t.test('concealment hides target and reason; same-viewer reload permits only the original retry', async () => {
          const attempts = []; const gate = deferred();
          const f = fixture({ revoke: async (input) => {
            attempts.push(clone(input)); return attempts.length === 1 ? gate.promise : { grantId: input.grantId, taxFilingCaseRevision: 2 };
          } }); await f.controller.open('case-a');
          f.controller.chooseRevocation('grant-a'); f.controller.setRevocationReason('Private removal reason');
          const pending = f.controller.revokeSupportAssignment(); f.controller.conceal();
          assert.equal(f.controller.getSnapshot().revocation.target, null);
          assert.equal(f.controller.getSnapshot().revocation.reason, ''); assert.equal(f.controller.getSnapshot().workspace, null);
          gate.resolve({ grantId: 'grant-a', taxFilingCaseRevision: 2 }); await pending;
          assert.equal(f.controller.getSnapshot().phase, 'concealed');
          await f.controller.refresh(); assert.equal(f.controller.getSnapshot().revocation.uncertain, true);
          await f.controller.retryRevocation(); assert.deepEqual(attempts[1], attempts[0]);
        });
        await t.test('account switch discards retained removal and its reason', async () => {
          const f = fixture({ revoke: async () => { throw error(503); } }); await f.controller.open('case-a');
          f.controller.chooseRevocation('grant-a'); f.controller.setRevocationReason('Private reason');
          await f.controller.revokeSupportAssignment(); f.controller.conceal();
          f.view.viewerUserId = 'other-founder'; await f.controller.refresh();
          assert.equal(f.controller.getSnapshot().revocation.target, null); assert.equal(f.controller.getSnapshot().revocation.reason, '');
          await f.controller.retryRevocation(); assert.equal(f.controller.getSnapshot().notice, null);
        });
        await t.test('removed founder authority clears an uncertain intent before restore', async () => {
          const f = fixture({ revoke: async () => { throw error(503); } }); await f.controller.open('case-a');
          f.controller.chooseRevocation('grant-a'); f.controller.setRevocationReason('Private reason');
          await f.controller.revokeSupportAssignment(); f.controller.conceal();
          f.view.workspace.permissions.pickSupportStaff = false; await f.controller.refresh();
          assert.equal(f.controller.getSnapshot().revocation.target, null); await f.controller.retryRevocation();
        });
        await t.test('session or permission denial clears all protected removal state', async () => {
          for (const status of [401, 403]) {
            const f = fixture({ revoke: async () => { throw error(status); } }); await f.controller.open('case-a');
            f.controller.chooseRevocation('grant-a'); f.controller.setRevocationReason('Private reason');
            await f.controller.revokeSupportAssignment();
            assert.equal(f.controller.getSnapshot().phase, 'unavailable'); assert.equal(f.controller.getSnapshot().workspace, null);
            assert.equal(f.controller.getSnapshot().revocation.target, null); assert.equal(f.controller.getSnapshot().revocation.reason, '');
          }
        });
        await t.test('known invalid/conflicting removals do not retain an automatic retry intent', async () => {
          for (const status of [400, 409]) {
            let calls = 0; const f = fixture({ revoke: async () => { calls++; throw error(status); } });
            await f.controller.open('case-a'); f.controller.chooseRevocation('grant-a'); f.controller.setRevocationReason('Support complete');
            await f.controller.revokeSupportAssignment(); await f.controller.retryRevocation();
            assert.equal(calls, 1); assert.equal(f.controller.getSnapshot().revocation.uncertain, false);
          }
        });
        await t.test('known saved removal with failed refresh offers reload without resubmitting', async () => {
          let reads = 0; const f = fixture({ read: async () => {
            if (++reads === 2) throw error(503); return envelope();
          } });
          await f.controller.open('case-a'); f.controller.chooseRevocation('grant-a'); f.controller.setRevocationReason('Support complete');
          await f.controller.revokeSupportAssignment(); await f.controller.retryRevocation();
          assert.equal(f.calls.revoke.length, 1); assert.equal(f.controller.getSnapshot().phase, 'error');
          assert.equal(f.controller.getSnapshot().notice, 'revocationSavedRefreshFailed');
          await f.controller.refresh(); assert.equal(f.calls.revoke.length, 1); assert.equal(f.controller.getSnapshot().phase, 'ready');
        });
      });
    });

    describe('HTTP client', async () => {
      const compiled = await compileSource('conversation-client');

      const fixture = fetch => loadClient(compiled, fetch).createConversationHttpClient;

      test('workspace HTTP port preserves the six operation payloads and native request security settings', async () => {
        const calls = [];
        const result = { viewerUserId: 'founder', workspace: { taxFilingCase: { id: 'case' } } };
        const port = fixture(async (...args) => { calls.push(args); return response(result); })();
        const caller = new AbortController();
        const inputs = {
          read: { taxFilingCaseId: 'case', after: '25' },
          team: { taxFilingCaseId: 'case', cursor: { userId: 'staff', supportRole: 'primary' } },
          staff: { taxFilingCaseId: 'case', afterUserId: 'staff' },
          reply: { taxFilingCaseId: 'case', grantId: 'grant', clientRequestId: 'same-key', body: 'Same body' },
          revoke: { taxFilingCaseId: 'case', grantId: 'grant', expectedTaxFilingCaseRevision: 2, reason: 'Support complete', requestId: 'same-removal-key' },
          assign: { taxFilingCaseId: 'case', staffUserId: 'staff', kind: 'escalation',
            expectedTaxFilingCaseRevision: 2, reason: 'Additional support', requestId: 'same-assignment-key' },
        };
        for (const [operation, input] of Object.entries(inputs)) {
          assert.deepEqual(await port[operation](input, caller.signal), result);
        }
        caller.abort();
        for (const [[operation, input], [endpoint, options]] of Object.entries(inputs).map((row, index) => [row, calls[index]])) {
          assert.equal(endpoint, '/api/tax-filing-cases/workspace');
          assert.equal(options.method, 'POST');
          assert.equal(options.credentials, 'same-origin');
          assert.equal(options.cache, 'no-store');
          assert.equal(options.redirect, 'error');
          assert.equal(options.signal.aborted, true);
          assert.deepEqual(options.headers, { 'content-type': 'application/json', accept: 'application/json' });
          assert.deepEqual(JSON.parse(options.body), { operation, input });
        }
      });

      test('only unambiguous same-origin root-relative endpoints are accepted', () => {
        const create = fixture(() => assert.fail('Endpoint validation must precede network access'));
        for (const endpoint of ['https://example.com/api', '//example.com/api', '/\\example.com/api',
          '/api?actor=other', '/api#fragment', '/api/../private', '/api%2fprivate', '/api//private',
          '/api\r\n', 'api/workspace', '', '/']) {
          assert.throws(() => create(endpoint), /same-origin absolute path/);
        }
        assert.doesNotThrow(() => create('/local-api/tax_filing/workspace'));
      });

      test('browser identity, credentials and role extras are omitted from every payload', async () => {
        const calls = [];
        const port = fixture(async (_endpoint, options) => {
          calls.push(JSON.parse(options.body));
          return response({ viewerUserId: 'guarded', workspace: {} });
        })('/local/workspace');
        const extras = { actorUserId: 'forged', viewerUserId: 'forged', sessionId: 'private', token: 'private', role: 'founder' };
        await port.read({ taxFilingCaseId: 'case', ...extras }, signal());
        await port.team({ taxFilingCaseId: 'case', cursor: { userId: 'staff', supportRole: 'primary', ...extras }, ...extras }, signal());
        await port.staff({ taxFilingCaseId: 'case', ...extras }, signal());
        await port.reply({ taxFilingCaseId: 'case', grantId: 'grant', clientRequestId: 'key', body: 'Reply', ...extras }, signal());
        await port.assign({ taxFilingCaseId: 'case', staffUserId: 'staff', kind: 'primary',
          expectedTaxFilingCaseRevision: 1, reason: 'Assign', requestId: 'key', ...extras }, signal());
        await port.revoke({ taxFilingCaseId: 'case', grantId: 'grant', expectedTaxFilingCaseRevision: 2,
          reason: 'Support complete', requestId: 'key', ...extras }, signal());
        for (const call of calls) {
          const payload = JSON.stringify(call);
          for (const name of Object.keys(extras)) assert.ok(!payload.includes(name));
          assert.ok(!payload.includes('private') && !payload.includes('forged'));
        }
      });

      test('HTTP failures retain only safe status codes and never expose response details', async () => {
        for (const status of [400, 401, 403, 409, 413, 429, 500, 503]) {
          const port = fixture(async () => response({ code: 'PRIVATE_DATABASE_DETAIL',
            message: 'secret SQL and credentials', stack: 'private stack' }, { status }))();
          await assert.rejects(port.read({ taxFilingCaseId: 'case' }, signal()), (error) => {
            assert.equal(error.statusCode, status);
            assert.equal(error.body.code, status === 401 ? 'UNAUTHORIZED'
              : status === 403 ? 'FORBIDDEN' : status === 409 ? 'TAX_FILING_CASE_CHANGED' : 'WORKSPACE_REQUEST_FAILED');
            assert.ok(!JSON.stringify(error).includes('PRIVATE') && !error.message.includes('secret'));
            return true;
          });
        }
      });

      test('malformed or unexpected successful responses fail safely', async () => {
        const malformed = [
          () => new Response('<html>private error</html>', { headers: { 'content-type': 'text/html' } }),
          () => new Response('{private invalid JSON', { headers: { 'content-type': 'application/json' } }),
          () => response(null), () => response([]), () => response('private'),
          () => response({ workspace: {} }), () => response({ viewerUserId: '', workspace: {} }),
          () => response({ viewerUserId: 'founder', workspace: null }),
        ];
        for (const makeResponse of malformed) {
          const port = fixture(async () => makeResponse())();
          await assert.rejects(port.read({ taxFilingCaseId: 'case' }, signal()), (error) => {
            assert.equal(error.statusCode, 502);
            assert.equal(error.message, 'Workspace request failed.');
            return true;
          });
        }
      });

      test('all successful operations require a native viewer identifier', async () => {
        const input = { taxFilingCaseId: 'case', cursor: { userId: 'staff', supportRole: 'primary' } };
        for (const operation of ['read', 'team', 'staff', 'reply', 'assign', 'revoke']) {
          for (const viewerUserId of [undefined, '', null, 42]) {
            const port = fixture(async () => response({ viewerUserId, workspace: {} }))();
            await assert.rejects(port[operation](input, signal()), error => error.statusCode === 502);
          }
        }
      });

      test('network errors become safe transient failures and cancellation preserves AbortError', async () => {
        const port = fixture(async () => { throw new Error('private network error'); })();
        await assert.rejects(port.read({ taxFilingCaseId: 'case' }, signal()), (error) => {
          assert.equal(error.statusCode, 503); assert.equal(error.message, 'Workspace request failed.'); return true;
        });
        const controller = new AbortController(); controller.abort();
        await assert.rejects(port.read({ taxFilingCaseId: 'case' }, controller.signal), { name: 'AbortError' });
      });

      test('deadline before headers or during the response body is a transient failure', async () => {
        for (const phase of ['headers', 'body']) {
          let readingBody = false;
          const caller = new AbortController();
          const { port, expire } = deadlineClient(compiled, (_endpoint, { signal }) => {
            if (phase === 'headers') return waitForAbort(signal);
            return {
              ok: true, redirected: false, headers: response(null).headers,
              json() { readingBody = true; return waitForAbort(signal); },
            };
          });
          const pending = port.read({ taxFilingCaseId: 'case' }, caller.signal);
          await setImmediate();
          assert.equal(readingBody, phase === 'body');
          expire();
          await assert.rejects(pending, {
            statusCode: 503, message: 'Workspace request failed.', body: { code: 'WORKSPACE_REQUEST_FAILED' },
          });
          assert.equal(caller.signal.aborted, false);
        }
      });

      test('caller cancellation rejects even a successful late body', async () => {
        let finishBody;
        const body = new Promise(resolve => { finishBody = resolve; });
        const caller = new AbortController();
        const result = { viewerUserId: 'founder', workspace: {} };
        const port = fixture(() => ({ ok: true, redirected: false, headers: response(result).headers,
          json: () => body }))();
        const pending = port.read({ taxFilingCaseId: 'case' }, caller.signal);
        await setImmediate();
        caller.abort(new Error('Synthetic private cancellation detail'));
        finishBody(result);
        await assert.rejects(pending, { name: 'AbortError', message: 'The operation was aborted.' });
      });
    });

    describe('Inbox', async () => {
      const appRequire = createRequire(new URL('../../package.json', import.meta.url));
      const jsx = appRequire('react/jsx-runtime');
      const source = ts.transpileModule(await readFile(new URL(
        '../../src/features/tax-filing-cases/conversation-inbox.tsx', import.meta.url), 'utf8'), {
        fileName: 'conversation-inbox.tsx', compilerOptions: {
          module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
        },
      }).outputText;

      const selectedId = 'b44d0020-78c1-4040-9701-000000000001';
      const otherId = 'b44d0020-78c1-4040-9701-000000000002';
      const List = () => null;
      const Workspace = () => null;
      function find(element, type) {
        if (!element || typeof element !== 'object') return null;
        if (element.type === type) return element;
        for (const child of [element.props?.children].flat(Infinity)) {
          const result = find(child, type);
          if (result) return result;
        }
        return null;
      }
      function store(initial) {
        let state = initial;
        return { getSnapshot: () => state, subscribe: () => () => {},
          set(patch) { state = { ...state, ...patch }; },
        };
      }

      /** Deterministic component-wiring checks, matching the existing dialog harness.
       * React/browser scheduling, rendering and subscriptions are verified separately
       * in the maintained browser fixture; these checks do not simulate a browser. */
      function fixture(wide = true) {
        const effects = [], slots = [], events = [], reads = [], dispatches = [];
        let cursor = 0, tree, observeQueue, queueVisible = wide;
        function flushRequests() { for (const dispatch of dispatches.splice(0)) dispatch(); }
        const queue = { getClientRects: () => queueVisible ? [{}] : [] };
        const queueRef = { current: queue };
        class QueueObserver {
          constructor(callback) { this.callback = callback; }
          observe(element) { assert.equal(element, queue); observeQueue = this.callback; }
          disconnect() { if (observeQueue === this.callback) observeQueue = undefined; }
        }
        const conversations = store({ phase: 'ready', viewerUserId: 'viewer-a', scope: 'staff',
          rows: [], nextCursor: null, notice: null });
        const conversation = { ...store({ phase: 'ready', viewerUserId: 'viewer-a', taxFilingCaseId: selectedId,
          workspace: { private: 'selected conversation' }, sending: false, replyUncertain: false,
          picker: { submitting: false, uncertain: false }, revocation: { submitting: false, uncertain: false, target: null } }),
        conceal() { events.push('conceal'); } };
        const react = {
          useRef() { return queueRef; },
          useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); },
          useEffect(effect, deps) {
            const index = cursor++, previous = slots[index];
            if (!previous || deps.length !== previous.deps.length
              || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
              effects.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: effect() }; });
            }
          },
        };
        const dependencies = { react, 'react/jsx-runtime': jsx, './conversation-list': { CaseConversationList: List },
          './conversation-workspace': { CaseConversationWorkspace: Workspace },
          './conversation-inbox-skeleton': { CaseQueueSkeleton: () => null, CaseThreadSkeleton: () => null } };
        const entry = { exports: {} };
        new Function('module', 'exports', 'require', 'ResizeObserver', 'queueMicrotask', source)(entry, entry.exports, name => {
          assert.ok(Object.hasOwn(dependencies, name), 'Unexpected inbox dependency: ' + name);
          return dependencies[name];
        }, QueueObserver, dispatch => dispatches.push(dispatch));
        const props = { conversations, conversation, labels: { workspace: 'Tax filing case', concealed: 'Concealed',
          loading: 'Loading', workflowStates: {}, unknownStatus: 'Unknown' }, listLabels: { notices: {
          loadFailed: 'Could not load', accessLost: 'Access changed', sessionExpired: 'Sign in', changed: 'Refresh',
        } }, locale: 'en', selectedId, viewerUserId: 'viewer-a', admissionEpoch: 1, active: true,
        async onLoadList() { reads.push('queue'); },
        async onOpen(id) { reads.push('thread'); events.push('open:' + id); }, onSelect(id) { events.push('select:' + id); },
        backNavigation(blocked) { return jsx.jsx('button', { disabled: blocked, children: 'Back' }); } };
        return { props, conversations, conversation, events, reads, flushRequests,
          render(patch = {}, flush = true) {
            Object.assign(props, patch); cursor = 0;
            tree = entry.exports.CaseConversationInbox(props);
            for (const effect of effects.splice(0)) effect();
            if (flush) flushRequests();
            return tree;
          },
          list: () => find(tree, List), workspace: () => find(tree, Workspace),
          setQueueVisible(shown) { queueVisible = shown; observeQueue?.(); },
          unmount() { for (const slot of slots.splice(0)) slot?.cleanup?.(); },
        };
      }

      test('a current admitted viewer reads the selected case before the wide queue, including an off-page case', () => {
        const f = fixture();
        f.render();
        assert.deepEqual(f.events, ['open:' + selectedId]);
        assert.deepEqual(f.reads, ['thread', 'queue']);
        assert.ok(f.list()); assert.ok(f.workspace());
        assert.equal(f.list().props.selectedId, selectedId);
        assert.deepEqual(f.conversations.getSnapshot().rows, [], 'Page membership does not determine case access.');
        f.conversation.set({ notice: 'sent' }); f.render();
        assert.deepEqual(f.events, ['open:' + selectedId], 'An unrelated detail update does not repeat the read.');
      });

      test('effect replay dispatches one case read and one wide queue read', () => {
        const f = fixture(); f.render({}, false); f.unmount(); f.render({}, false);
        assert.deepEqual(f.reads, []);
        f.flushRequests();
        assert.deepEqual(f.reads, ['thread', 'queue']);
      });

      test('queue pagination does not reopen or conceal the selected case', () => {
        const f = fixture(); f.render();
        f.conversations.set({ rows: [{ id: otherId }], nextCursor: { id: otherId } });
        f.render();
        assert.deepEqual(f.events, ['open:' + selectedId]);
        f.render();
        assert.deepEqual(f.reads, ['thread', 'queue']);
      });

      test('pending queue and case reads reserve the inbox before protected rows or messages mount', () => {
        const f = fixture();
        f.conversations.set({ phase: 'loading', rows: [{ id: otherId }] });
        f.conversation.set({ phase: 'loading' });
        const pending = f.render();
        assert.equal(pending.props['data-view'], 'thread');
        assert.equal(pending.props['data-staff-resource-pending'], true);
        assert.equal(f.list(), null);
        assert.equal(f.workspace(), null);
        f.conversations.set({ phase: 'ready' });
        f.conversation.set({ phase: 'ready' });
        assert.equal(f.render().props['data-staff-resource-pending'], undefined);
        assert.ok(f.list());
        assert.ok(f.workspace());
      });

      test('the selected case read is independent of queue loading, errors, concealment and denial', () => {
        for (const patch of [{ phase: 'loading' }, { phase: 'error', notice: 'loadFailed' },
          { phase: 'concealed' }, { phase: 'unavailable', notice: 'accessLost' }]) {
          const f = fixture(); f.conversations.set(patch); f.render();
          assert.ok(f.workspace());
          assert.deepEqual(f.events, ['open:' + selectedId]);
        }
      });

      test('a different queue viewer, inactive admission and an anonymous viewer conceal both panes', () => {
        const different = fixture(); different.conversations.set({ viewerUserId: 'viewer-b' }); different.render();
        assert.equal(different.list(), null); assert.equal(different.workspace(), null); assert.deepEqual(different.reads, []);
        const inactive = fixture(); inactive.render({ active: false });
        assert.equal(inactive.list(), null); assert.equal(inactive.workspace(), null); assert.deepEqual(inactive.reads, []);
        const anonymous = fixture(); anonymous.render({ viewerUserId: null });
        assert.equal(anonymous.list(), null); assert.equal(anonymous.workspace(), null); assert.deepEqual(anonymous.reads, []);
      });

      test('detail from another case or viewer stays hidden even when the queue is current', () => {
        for (const patch of [{ taxFilingCaseId: otherId }, { viewerUserId: 'viewer-b' }]) {
          const f = fixture(); f.conversation.set(patch); f.render();
          assert.equal(f.workspace(), null); assert.ok(f.list());
          assert.deepEqual(f.events, ['open:' + selectedId]);
        }
      });

      test('route, viewer, admission and lifecycle changes conceal the previous detail before any fresh read', () => {
        const route = fixture(); route.render(); route.render({ selectedId: otherId });
        assert.deepEqual(route.events, ['open:' + selectedId, 'conceal', 'open:' + otherId]);
        route.unmount(); assert.equal(route.events.at(-1), 'conceal');
        const viewer = fixture(); viewer.render(); viewer.render({ viewerUserId: 'viewer-b' });
        assert.deepEqual(viewer.events, ['open:' + selectedId, 'conceal']); assert.equal(viewer.workspace(), null);
        const epoch = fixture(); epoch.render(); epoch.render({ admissionEpoch: 2 });
        assert.deepEqual(epoch.events, ['open:' + selectedId, 'conceal', 'open:' + selectedId]);
        epoch.render({ active: false }); assert.equal(epoch.events.at(-1), 'conceal'); assert.equal(epoch.workspace(), null);
      });

      test('a narrow direct case starts its own read and loads the queue only when it becomes visible', () => {
        const f = fixture(false); f.render();
        assert.deepEqual(f.reads, ['thread']);
        f.setQueueVisible(false);
        assert.deepEqual(f.reads, ['thread']);
        f.setQueueVisible(true);
        assert.deepEqual(f.reads, ['thread', 'queue']);
        f.setQueueVisible(false); f.setQueueVisible(true);
        assert.deepEqual(f.reads, ['thread', 'queue']);
      });

      test('the list route loads the queue directly and disconnects the narrow case observer', () => {
        const f = fixture(false); f.render(); f.render({ selectedId: undefined });
        assert.deepEqual(f.events, ['open:' + selectedId, 'conceal']);
        assert.deepEqual(f.reads, ['thread', 'queue']);
        f.setQueueVisible(true);
        assert.deepEqual(f.reads, ['thread', 'queue']);
        assert.equal(f.workspace(), null);
      });

      test('pending, uncertain and removal states block queue selection and Back', () => {
        const blockedStates = [{ sending: true }, { replyUncertain: true },
          { picker: { submitting: true, uncertain: false } }, { picker: { submitting: false, uncertain: true } },
          { revocation: { submitting: true, uncertain: false, target: null } },
          { revocation: { submitting: false, uncertain: true, target: null } },
          { revocation: { submitting: false, uncertain: false, target: { grantId: 'selected-grant' } } }];
        for (const patch of blockedStates) {
          const f = fixture(); f.conversation.set(patch); f.render();
          assert.equal(f.list().props.disabled, true);
          assert.equal(f.workspace().props.backNavigation.props.disabled, true);
          f.list().props.onSelect(otherId);
          assert.equal(f.events.some(event => event.startsWith('select:')), false);
        }
        const ready = fixture(); ready.render(); ready.list().props.onSelect(otherId);
        assert.equal(ready.events.at(-1), 'select:' + otherId);
      });

      test('a retained queue callback rereads current store authority before navigating', () => {
        for (const change of ['loading', 'viewer', 'pending']) {
          const f = fixture(); f.render(); const choose = f.list().props.onSelect;
          if (change === 'loading') f.conversations.set({ phase: 'loading', rows: [] });
          if (change === 'viewer') f.conversations.set({ viewerUserId: 'viewer-b' });
          if (change === 'pending') f.conversation.set({ replyUncertain: true });
          choose(otherId);
          assert.equal(f.events.some(event => event.startsWith('select:')), false, change);
        }
      });
    });

    describe('Visibility', async () => {
      const appRequire = createRequire(new URL('../../package.json', import.meta.url));
      const jsx = appRequire('react/jsx-runtime');
      const timestamps = appRequire('./src/components/formatting/format-timestamp.ts');
      const source = ts.transpileModule(await readFile(new URL(
        '../../src/features/tax-filing-cases/conversation-workspace.tsx', import.meta.url), 'utf8'), {
        fileName: 'conversation-workspace.tsx', compilerOptions: {
          module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
        },
      }).outputText;
      const labels = JSON.parse(await readFile(new URL(
        '../../message-catalogs/tax-filing-cases/workspace/en.json', import.meta.url), 'utf8'));
      const component = () => null;
      const clientConversationLabels = Object.fromEntries(await Promise.all(['en', 'sw'].map(async locale => [locale,
        JSON.parse(await readFile(new URL(`../../message-catalogs/tax-filing-cases/client-conversation/${locale}.json`, import.meta.url), 'utf8')),
      ])));
      const deliveryState = { exports: {} };
      new Function('module', 'exports', ts.transpileModule(await readFile(new URL(
        '../../src/features/tax-filing-cases/email-delivery.ts', import.meta.url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText)(deliveryState, deliveryState.exports);
      const deliveryView = { exports: {} };
      new Function('module', 'exports', 'require', ts.transpileModule(await readFile(new URL(
        '../../src/features/tax-filing-cases/message-email-delivery.tsx', import.meta.url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      }).outputText)(deliveryView, deliveryView.exports, name => {
        if (name === 'react/jsx-runtime') return jsx;
        if (name === './email-delivery') return deliveryState.exports;
        assert.equal(name, './message-email-delivery.css'); return {};
      });

      /** Runs the actual component's lifecycle wiring with a controlled document and
       * hook schedule. It does not emulate React rendering, a browser or admission. */
      function fixture({ embedded = false, phase = 'concealed', visibility = 'visible' } = {}) {
        const slots = [], pendingEffects = [], calls = [], added = [], removed = [];
        const listeners = new Set();
        let cursor = 0;
        let snapshot = {
          phase, taxFilingCaseId: 'b44d0020-78c1-4040-9701-000000000001', viewerUserId: 'fixture-viewer',
          workspace: { taxFilingCase: { id: 'b44d0020-78c1-4040-9701-000000000001', taxYear: 2026,
            workflowState: 'DRAFT', revision: 1 }, permissions: { staffReply: null }, messages: [], nextAfter: null },
          draft: '', sending: false, replyUncertain: false, notice: null, loadingMessages: false,
          picker: { open: false, submitting: false, uncertain: false },
          revocation: { target: null, submitting: false, uncertain: false },
        };
        const controller = {
          getSnapshot: () => snapshot,
          subscribe: () => () => {},
          conceal() { calls.push('conceal'); snapshot = { ...snapshot, phase: 'concealed', workspace: null }; },
          async refresh() { calls.push('refresh'); snapshot = { ...snapshot, phase: 'loading', workspace: null }; },
        };
        const document = {
          visibilityState: visibility,
          addEventListener(name, listener) {
            assert.equal(name, 'visibilitychange'); added.push(listener); listeners.add(listener);
          },
          removeEventListener(name, listener) {
            assert.equal(name, 'visibilitychange'); removed.push(listener); listeners.delete(listener);
          },
        };
        const react = {
          useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot(); },
          useId() { return 'fixture-workspace'; },
          useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
          useEffect(effect, deps) {
            const index = cursor++, previous = slots[index];
            if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
              pendingEffects.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: effect() }; });
            }
          },
        };
        const dependencies = { react, 'react/jsx-runtime': jsx, 'lucide-react': appRequire('lucide-react'),
          '@/components/controls/dialog': { Dialog: component, DialogContent: component, DialogTitle: component, DialogTrigger: component },
          '@/components/controls/button': { Button: component }, './case-reference': { CaseReference: component },
          '@/components/formatting/format-timestamp': timestamps,
          './support-team': { SupportTeam: component }, './support-staff-picker': { SupportStaffPicker: component },
          './message-email-delivery': deliveryView.exports, './client-conversation-labels': { clientConversationLabels },
          './conversation-workspace.css': {},
        };
        const entry = { exports: {} };
        new Function('module', 'exports', 'require', 'document', source)(entry, entry.exports, name => {
          assert.ok(Object.hasOwn(dependencies, name), 'Unexpected workspace dependency: ' + name);
          return dependencies[name];
        }, document);
        const props = { controller, labels, embedded };
        return {
          calls, added, removed, listeners,
          setPhase(next) { snapshot = { ...snapshot, phase: next }; },
          setMessages(messages) { snapshot = { ...snapshot, workspace: { ...snapshot.workspace, messages } }; },
          render(patch = {}) {
            Object.assign(props, patch); cursor = 0;
            const tree = entry.exports.CaseConversationWorkspace(props);
            for (const effect of pendingEffects.splice(0)) effect();
            return tree;
          },
          visibility(next) { document.visibilityState = next; for (const listener of [...listeners]) listener(); },
          unmount() { for (const slot of slots) slot?.cleanup?.(); },
        };
      }

      test('embedded visible mount and visibility restoration leave fresh reads to the inbox', () => {
        const f = fixture({ embedded: true }); f.render();
        assert.deepEqual(f.calls, []);
        assert.equal(f.listeners.size, 1);
        f.visibility('visible');
        assert.deepEqual(f.calls, [], 'A concealed embedded mount must not race the parent-selected read.');
      });

      test('Staff picker options disambiguate duplicate and missing names with safe ID references', async () => {
        const compiled = ts.transpileModule(await readFile(new URL(
          '../../src/features/tax-filing-cases/support-staff-picker.tsx', import.meta.url), 'utf8'), {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
        }).outputText;
        const entry = { exports: {} };
        new Function('module', 'exports', 'require', compiled)(entry, entry.exports, name => {
          if (name === 'react') return appRequire(name);
          if (name === 'react/jsx-runtime') return jsx;
          assert.equal(name, '@/components/controls/button'); return { Button: component };
        });
        const { renderToStaticMarkup } = appRequire('react-dom/server');
        const staff = [
          { userId: 'first-💼234567890', fullName: 'Shared name', role: 'supportStaff' },
          { userId: 'second-💼234567890', fullName: 'Shared name', role: 'supportStaff' },
          { userId: 'founder-🧪123456789', fullName: 'Shared name', role: 'founder' },
          { userId: 'missing-🌍123456789', fullName: null, role: 'supportStaff' },
          { userId: 'short', fullName: null, role: 'supportStaff' },
          { userId: 'another-💼234567890', fullName: 'Unique name', role: 'supportStaff' },
        ];
        const markup = renderToStaticMarkup(jsx.jsx(entry.exports.SupportStaffPicker, {
          id: 'synthetic-picker', labels, team: { members: [] },
          picker: { open: true, loading: false, submitting: false, uncertain: false, selectedUserId: null,
            staff, kind: 'escalation', reason: '', error: null },
        }));
        const options = Array.from(markup.matchAll(/<option value="([^"]+)">([^<]*)<\/option>/gu), ([, id, label]) => [id, label]);
        assert.deepEqual(options, staff.map(({ userId }, index) => [userId, [
          'Shared name · Support staff · first-💼234567890',
          'Shared name · Support staff · second-💼234567890',
          'Shared name · Founder · …🧪123456789',
          'Staff name unavailable · Support staff · …🌍123456789',
          'Staff name unavailable · Support staff · short',
          'Unique name · Support staff',
        ][index]]));
      });

      test('Staff message presentation uses the same truthful email acceptance label without changing access behavior', () => {
        const f = fixture({ embedded: true, phase: 'ready' });
        f.setMessages([{ id: 'synthetic-message', number: '1', authorUserId: 'fixture-viewer',
          body: 'Synthetic reply', createdAt: '2026-11-09T12:00:00.000Z', emailDelivery: 'accepted' }]);
        function find(element) {
          if (!element || typeof element !== 'object') return null;
          if (element.type === deliveryView.exports.MessageEmailDelivery) return element;
          for (const child of [element.props?.children].flat(Infinity)) { const result = find(child); if (result) return result; }
          return null;
        }
        const badge = find(f.render());
        assert.ok(badge); assert.equal(badge.props.value, 'accepted');
        const rendered = deliveryView.exports.MessageEmailDelivery(badge.props);
        assert.equal(rendered.props.children, 'Email copy accepted by the email service');
        assert.deepEqual(f.calls, []);
      });

      test('standalone concealed workspace restores on visible mount and a later visibility event', () => {
        const f = fixture(); f.render();
        assert.deepEqual(f.calls, ['refresh']);
        f.visibility('visible');
        assert.deepEqual(f.calls, ['refresh'], 'An already loading workspace does not dispatch another read.');
        f.setPhase('concealed'); f.visibility('visible');
        assert.deepEqual(f.calls, ['refresh', 'refresh']);
      });

      test('hidden ready or loading workspaces conceal in embedded and standalone modes', () => {
        for (const embedded of [false, true]) for (const phase of ['ready', 'loading']) {
          const f = fixture({ embedded, phase }); f.render();
          assert.deepEqual(f.calls, []);
          f.visibility('hidden');
          assert.deepEqual(f.calls, ['conceal'], `${embedded ? 'embedded' : 'standalone'} ${phase}`);
          f.visibility('visible');
          assert.deepEqual(f.calls, embedded ? ['conceal'] : ['conceal', 'refresh']);
        }
      });

      test('mounting while hidden requests concealment and never starts a refresh', () => {
        for (const embedded of [false, true]) for (const phase of ['ready', 'loading']) {
          const f = fixture({ embedded, phase, visibility: 'hidden' }); f.render();
          assert.ok(f.calls.includes('conceal'));
          assert.ok(!f.calls.includes('refresh'));
          // The second concealment check handles a render that became ready while
          // hidden; repeat concealment is harmless and is not another network read.
          f.render();
          assert.ok(!f.calls.includes('refresh'));
        }
      });

      test('mode changes replace the visibility listener and unmount removes the exact listener', () => {
        const f = fixture({ embedded: true }); f.render();
        const original = f.added[0];
        f.render({ embedded: false });
        assert.equal(f.listeners.size, 1);
        assert.equal(f.added.length, 2);
        assert.equal(f.removed[0], original);
        assert.deepEqual(f.calls, ['refresh']);
        f.setPhase('concealed'); f.render({ embedded: true });
        assert.equal(f.listeners.size, 1);
        assert.deepEqual(f.calls, ['refresh']);
        f.unmount();
        assert.equal(f.listeners.size, 0);
        assert.equal(f.removed.at(-1), f.added.at(-1));
        f.visibility('visible');
        assert.deepEqual(f.calls, ['refresh'], 'An unmounted workspace cannot refresh from a stale listener.');
      });
    });
  });

  describe('Staff identity route', async () => {
    const { APIError, caseId, compiled, fixture, load, origin, privateResponse, request, transport } = await loadIdentityRouteFixture('reviewer');

    test('Staff route closes unsupported requests before admission and rejected admission before handler import', async () => {
      const admitted = [];
      const route = load(compiled.staffRoute, name => {
        if (name === '@/configuration/authentication-access') return { validateResourceRequest(input) {
          admitted.push(input);
          return null;
        } };
        assert.fail(`Closed Staff route imported ${name}`);
      });
      const path = '/api/staff/identity-review';
      for (const method of ['HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']) {
        const response = route[method]();
        assert.equal(response.status, 404);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
      }
      for (const options of [{ path: '/api/account/identity-review' }, { query: '?audience=client' },
        { query: '#fragment' }, { method: 'PATCH' }]) {
        assert.equal((await route.GET(request({ path, query: '', ...options }))).status, 404);
      }
      assert.deepEqual(admitted, []);
      const input = request({ path, query: '' });
      const response = await route.GET(input);
      assert.equal(response.status, 404);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(admitted, [input]);
    });

    test('Staff route selects reviewer dispatch and preserves a private service denial', async () => {
      const f = fixture({
        implementation(name) {
          if (name === 'claimIdentityReview') throw new APIError('FORBIDDEN', { message: 'Synthetic private reviewer detail' });
          return { viewerUserId: 'synthetic-reviewer', items: [], hasMore: false };
        },
      });
      const handlerOptions = [];
      const route = load(compiled.staffRoute, name => {
        if (name === '@/configuration/authentication-access') return { validateResourceRequest: input => input };
        assert.equal(name, '@/server/identity-review/handler');
        return { createIdentityRequestHandler(options) {
          handlerOptions.push(options);
          return transport.createIdentityRequestHandler({ ...options, services: f.services });
        } };
      });
      const path = '/api/staff/identity-review';
      const list = await route.GET(request({ path, query: '' }));
      assert.equal(list.status, 200);
      assert.deepEqual(await list.json(), { data: { viewerUserId: 'synthetic-reviewer', items: [], hasMore: false } });
      privateResponse(list);
      const claimInput = { taxFilingCaseId: caseId };
      const claim = await route.POST(request({ method: 'POST', path, query: '', body: { operation: 'claim', input: claimInput } }));
      assert.equal(claim.status, 403);
      assert.deepEqual(await claim.json(), { code: 'FORBIDDEN' });
      privateResponse(claim);
      assert.deepEqual(handlerOptions, [{ origin, audience: 'reviewer' }, { origin, audience: 'reviewer' }]);
      assert.deepEqual(f.calls.map(({ name, input }) => ({ name, input })), [
        { name: 'listIdentityReviews', input: undefined },
        { name: 'claimIdentityReview', input: claimInput },
      ]);
    });
  });
}

async function runSessionPolicyRouteChecks() {
  const app = fileURLToPath(new URL('../../', import.meta.url));
  const requireApp = createRequire(path.join(app, 'package.json'));
  const typescript = requireApp('typescript');
  const { APIError, isAPIError } = await import(pathToFileURL(requireApp.resolve('better-auth/api')));
  const { AbortController, Headers, Request } = globalThis;
  const methods = ['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'];
  const operations = { status: 'GET', activity: 'POST', lock: 'POST' };
  const intent = {
    signInId: '8d131288-6962-4f4c-a7ea-37c09bc06ead',
    revision: 'c88f88c5-2bc2-4763-8f27-d0137b9cdfa3',
  };
  const localOrigin = 'http://localhost:3000';
  const tunnelOrigin = 'https://nondistortive-aleah-unsafely.ngrok-free.dev';
  const publicOrigin = 'https://jambofinance.com';
  const profiles = {
    local: { origin: localOrigin, transportOrigin: localOrigin, environment: {
      NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: localOrigin,
    }, forwarding: {} },
    ngrok: { origin: tunnelOrigin, transportOrigin: 'https://localhost:3000', environment: {
      NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: tunnelOrigin,
      JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: localOrigin,
    }, forwarding: {
      'x-forwarded-host': new URL(tunnelOrigin).host, 'x-forwarded-proto': 'https',
      'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::8',
    } },
    deployed: { origin: publicOrigin, transportOrigin: 'http://0.0.0.0:3000', environment: {
      NODE_ENV: 'production', BETTER_AUTH_URL: publicOrigin, HOSTNAME: '0.0.0.0', PORT: '3000',
    }, forwarding: {
      'x-forwarded-host': new URL(publicOrigin).host, 'x-forwarded-proto': 'https',
      'x-forwarded-port': '443', 'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8',
    } },
  };
  const filenames = [
    'src/configuration/authentication-access.ts',
    'src/server/staff-session/route-handler.ts',
    'src/server/staff-session/http-handler.ts',
    ...Object.keys(operations).map(action => `src/app/api/session-policy/${action}/route.ts`),
    'src/server/authentication/session-policy-handler.ts',
  ];
  const sources = await Promise.all(filenames.map(async filename => typescript.transpileModule(
    await readFile(path.join(app, filename), 'utf8'), {
      compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
    },
  ).outputText));

  function evaluate(source, environment, require) {
    const loaded = { exports: {} };
    new Function('module', 'exports', 'process', 'require', source)(loaded, loaded.exports, { env: environment }, require);
    return loaded.exports;
  }

  // Execute the saved route, origin checker and HTTP facade. Only the staff and
  // policy-service edges are replaced: no Auth instance, database or network opens.
  function fixture(profile = 'local', { environment = {}, authorize, service, runtimeError, factoryError } = {}) {
    const configuration = { ...profiles[profile].environment, ...environment };
    for (const name of ['DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE', 'AWS_REGION']) {
      Object.defineProperty(configuration, name, { get() { return assert.fail(`${name} must not be read by route admission.`); } });
    }
    const state = { runtimeImports: [], requests: [], factories: [], calls: [] };
    const status = { state: 'active', policy: 'staff', reason: null,
      signInId: intent.signInId, revision: intent.revision, serverNow: '2026-11-08T04:00:00.000Z',
      warningAt: '2026-11-08T04:04:00.000Z', idleExpiresAt: '2026-11-08T04:05:00.000Z',
      absoluteExpiresAt: '2026-11-08T12:00:00.000Z' };
    const boundary = evaluate(sources[0], configuration, name => {
      assert.equal(name, 'node:net'); return { isIP };
    });
    const policyServices = Object.fromEntries([
      'readSessionPolicyStatus', 'recordSessionActivity', 'lockCurrentSignIn',
    ].map(name => [name, async (headers, input) => {
      state.calls.push({ name, cookie: headers.get('cookie'), input });
      return service ? service(name, input) : status;
    }]));
    const sessionTransport = evaluate(sources.at(-1), configuration, name => {
      if (name === 'server-only') return {};
      if (name === 'better-auth/api') return { isAPIError };
      assert.fail(`Unexpected session transport dependency: ${name}`);
    });
    const facade = evaluate(sources[2], configuration, name => {
      if (name === 'server-only') return {};
      if (name === 'better-auth/api') return { isAPIError };
      if (name === '../authentication/session-access') return policyServices;
      if (name === '../authentication/session-policy-handler') return sessionTransport;
      assert.fail(`Unexpected facade dependency: ${name}`);
    });
    const staffAuthorizer = async headers => {
      state.calls.push({ name: 'assertCurrentSupportStaff', cookie: headers.get('cookie') });
      if (authorize) await authorize(headers);
    };
    const dispatcher = evaluate(sources[1], configuration, name => {
      if (name === 'server-only') return {};
      if (name === '@/configuration/authentication-access') return boundary;
      if (name === './http-handler') {
        state.runtimeImports.push(name);
        if (runtimeError) throw runtimeError;
        return { createStaffSessionRequestHandler(options) {
          if (factoryError) throw factoryError;
          assert.equal(options.assertStaff, staffAuthorizer);
          state.factories.push({ origin: options.origin });
          const handle = facade.createStaffSessionRequestHandler(options);
          return request => { state.requests.push(request); return handle(request); };
        } };
      }
      if (name === './support-eligibility') {
        state.runtimeImports.push(name);
        return { assertCurrentSupportStaff: staffAuthorizer };
      }
      assert.fail(`Unexpected dispatcher dependency: ${name}`);
    });
    const routes = Object.fromEntries(Object.keys(operations).map((action, index) => [action,
      evaluate(sources[index + 3], configuration, name => {
        assert.equal(name, '@/server/staff-session/route-handler'); return dispatcher;
      }),
    ]));
    return { routes, dispatcher, state, status };
  }

  function request(profile, action = 'status', options = {}) {
    const selected = profiles[profile];
    const method = options.method ?? operations[action] ?? 'GET';
    const pathname = options.pathname ?? `/api/session-policy/${action}`;
    const headers = new Headers({
      host: new URL(selected.origin).host, 'sec-fetch-site': 'same-origin',
      cookie: 'synthetic-native-session=opaque', ...selected.forwarding,
      ...(!['GET', 'HEAD'].includes(method) ? { origin: selected.origin, 'content-type': 'application/json' } : {}),
      ...options.headers,
    });
    for (const name of options.omit ?? []) headers.delete(name);
    const body = options.body === undefined ? action === 'lock' ? { signInId: intent.signInId } : intent : options.body;
    return new Request(`${selected.transportOrigin}${pathname}`, { method, headers, signal: options.signal,
      ...(!['GET', 'HEAD'].includes(method) ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    });
  }

  function privateResponse(response) {
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }

  for (const profile of Object.keys(profiles)) {
    test(`${profile}: the three saved route files dispatch to current staff and the existing policy services`, async () => {
      for (const [action, method] of Object.entries(operations)) {
        const { routes, state, status } = fixture(profile);
        const input = request(profile, action);
        const originalUrl = input.url;
        const response = await routes[action][method](input);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), status);
        privateResponse(response);
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(response.headers.get('vary'), 'Cookie, Origin, Sec-Fetch-Site');
        assert.deepEqual(state.runtimeImports.sort(), ['./http-handler', './support-eligibility']);
        assert.deepEqual(state.factories, [{ origin: profiles[profile].origin }]);
        const [delivered] = state.requests;
        assert.equal(delivered.url, `${profiles[profile].origin}/api/session-policy/${action}`);
        assert.equal(delivered.method, method);
        assert.equal(delivered.headers.get('cookie'), 'synthetic-native-session=opaque');
        assert.equal(input.url, originalUrl);
        assert.deepEqual(state.calls, [
          { name: 'assertCurrentSupportStaff', cookie: 'synthetic-native-session=opaque' },
          { name: action === 'status' ? 'readSessionPolicyStatus' : action === 'activity' ? 'recordSessionActivity' : 'lockCurrentSignIn',
            cookie: 'synthetic-native-session=opaque', input: action === 'status' ? undefined
              : action === 'activity' ? intent : { signInId: intent.signInId } },
        ]);
        assert.equal(routes[action].runtime, 'nodejs');
        assert.equal(routes[action].dynamic, 'force-dynamic');
      }
    });

    test(`${profile}: unsupported methods and paths stay closed before runtime imports or body consumption`, async () => {
      for (const [action, method] of Object.entries(operations)) {
        const { routes, state } = fixture(profile);
        for (const unsupported of methods.filter(value => value !== method)) {
          const input = request(profile, action, { method: unsupported });
          const response = await routes[action][unsupported](input);
          assert.equal(response.status, 404);
          privateResponse(response);
          assert.equal(input.bodyUsed, false);
        }
        const input = request(profile, action, { pathname: '/api/session-policy/unlock' });
        assert.equal((await routes[action][method](input)).status, 404);
        assert.equal(input.bodyUsed, false);
        assert.deepEqual(state.runtimeImports, []);
        assert.deepEqual(state.calls, []);
      }
    });

    test(`${profile}: wrong Host, Origin or Fetch Metadata never imports session services`, async () => {
      for (const action of Object.keys(operations)) for (const headers of [
        { host: 'foreign.invalid' }, { origin: 'https://foreign.invalid' }, { origin: 'null' },
        { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'none' },
      ]) {
        const { routes, state } = fixture(profile);
        const input = request(profile, action, { headers });
        const response = await routes[action][operations[action]](input);
        assert.equal(response.status, 404);
        privateResponse(response);
        assert.equal(input.bodyUsed, false);
        assert.deepEqual(state.runtimeImports, []);
        assert.deepEqual(state.calls, []);
      }
      for (const action of ['activity', 'lock']) {
        const { routes, state } = fixture(profile);
        const input = request(profile, action, { omit: ['origin'] });
        assert.equal((await routes[action].POST(input)).status, 404);
        assert.equal(input.bodyUsed, false);
        assert.deepEqual(state.runtimeImports, []);
      }
    });
  }

  test('missing/disabled/invalid instance configuration rejects without reading any private setting', async () => {
    for (const [profile, environment] of [
      ['local', { BETTER_AUTH_URL: undefined }], ['local', { JAMBO_LOCAL_AUTH_ENABLED: 'false' }],
      ['local', { NODE_ENV: 'production' }], ['ngrok', { JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: undefined }],
      ['ngrok', { JAMBO_LOCAL_AUTH_ENABLED: undefined }], ['deployed', { BETTER_AUTH_URL: 'http://jambofinance.com' }],
      ['deployed', { PORT: 'not-a-port' }], ['deployed', { BETTER_AUTH_URL: 'https://jambofinance.com/' }],
    ]) {
      const { routes, state } = fixture(profile, { environment });
      for (const [action, method] of Object.entries(operations)) {
        const input = request(profile, action);
        assert.equal((await routes[action][method](input)).status, 404);
        assert.equal(input.bodyUsed, false);
      }
      assert.deepEqual(state.runtimeImports, []);
    }
  });

  test('forged forwarding combinations cannot be normalized into an admitted resource request', async () => {
    for (const [profile, attempts] of [
      ['local', [{ 'x-forwarded-for': '203.0.113.8' }, { 'x-forwarded-proto': 'https' }, { forwarded: 'host=localhost:3000' }]],
      ['ngrok', [{ 'x-forwarded-host': 'foreign.ngrok-free.dev' }, { 'x-forwarded-port': '443' },
        { 'x-forwarded-proto': 'http' }, { 'x-forwarded-for': '127.0.0.1,2001:db8::8' }, { 'x-real-ip': '203.0.113.1' }]],
      ['deployed', [{ 'x-forwarded-host': 'www.jambofinance.com' }, { 'x-forwarded-port': '3000' },
        { 'x-forwarded-proto': 'http' }, { 'x-forwarded-for': '203.0.113.8,203.0.113.9' },
        { 'x-real-ip': '203.0.113.9' }, { 'cf-connecting-ip': '203.0.113.8' }, { 'true-client-ip': '203.0.113.8' }]],
    ]) for (const headers of attempts) {
      const { routes, state } = fixture(profile);
      const input = request(profile, 'activity', { headers });
      assert.equal((await routes.activity.POST(input)).status, 404);
      assert.equal(input.bodyUsed, false);
      assert.deepEqual(state.runtimeImports, []);
    }
  });

  test('status reads require same-origin evidence through Origin or Fetch Metadata', async () => {
    for (const profile of Object.keys(profiles)) {
      const denied = fixture(profile);
      assert.equal((await denied.routes.status.GET(request(profile, 'status', { omit: ['sec-fetch-site'] }))).status, 404);
      assert.deepEqual(denied.state.runtimeImports, []);
      const allowed = fixture(profile);
      assert.equal((await allowed.routes.status.GET(request(profile, 'status', {
        omit: ['sec-fetch-site'], headers: { origin: profiles[profile].origin },
      }))).status, 200);
    }
  });

  test('canonicalization preserves the native request abort signal without copying credentials into DTOs', async () => {
    for (const profile of ['ngrok', 'deployed']) {
      const { routes, state } = fixture(profile);
      const abort = new AbortController();
      assert.equal((await routes.activity.POST(request(profile, 'activity', { signal: abort.signal }))).status, 200);
      const [delivered] = state.requests;
      assert.equal(delivered.signal.aborted, false);
      abort.abort();
      assert.equal(delivered.signal.aborted, true);
    }
  });

  test('the real facade bounds JSON and rejects browser role, timestamp and proof substitutions', async () => {
    for (const [options, expectedStatus] of [
      [{ body: { ...intent, role: 'founder' } }, 400], [{ body: { ...intent, now: Date.now() } }, 400],
      [{ body: { ...intent, mfaVerified: true } }, 400], [{ body: { ...intent, revision: 'old-revision' } }, 400],
      [{ body: 'not-json' }, 400], [{ body: { padding: 'x'.repeat(2048) } }, 400],
      [{ headers: { 'content-length': '1025' } }, 413], [{ headers: { 'content-encoding': 'gzip' } }, 415],
      [{ headers: { 'content-type': 'text/plain' } }, 415],
    ]) {
      const { routes, state } = fixture();
      const response = await routes.activity.POST(request('local', 'activity', options));
      assert.equal(response.status, expectedStatus);
      assert.deepEqual(await response.json(), { code: 'INVALID_REQUEST' });
      assert.deepEqual(state.calls, []);
      privateResponse(response);
    }
  });

  test('staff denial and stale policy failures expose only fixed safe status codes', async () => {
    for (const [error, status, code] of [
      [new APIError('UNAUTHORIZED', { code: 'PRIVATE_NATIVE_DETAIL' }), 401, 'SESSION_REQUIRED'],
      [new APIError('FORBIDDEN', { message: 'private staff record' }), 403, 'FORBIDDEN'],
      [new APIError('CONFLICT', { code: 'PRIVATE_REVISION_DETAIL' }), 409, 'SESSION_POLICY_CHANGED'],
      [new Error('private SQL and credentials'), 503, 'SESSION_POLICY_UNAVAILABLE'],
    ]) {
      const { routes, state } = fixture('deployed', { authorize: async () => { throw error; } });
      const response = await routes.status.GET(request('deployed'));
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), { code });
      assert.equal(state.calls.length, 1);
      privateResponse(response);
    }
    const stale = fixture('ngrok', { service: async () => {
      throw new APIError('CONFLICT', { message: 'private old revision' });
    } });
    const response = await stale.routes.activity.POST(request('ngrok', 'activity'));
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { code: 'SESSION_POLICY_CHANGED' });
    assert.deepEqual(stale.state.calls.at(-1).input, intent);
    privateResponse(response);
  });

  test('queries and fragment substitutions cannot reach staff authorization or policy services', async () => {
    for (const pathname of ['/api/session-policy/status?role=founder', '/api/session-policy/status#private']) {
      const { routes, state } = fixture();
      const response = await routes.status.GET(request('local', 'status', { pathname }));
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { code: 'INVALID_REQUEST' });
      assert.deepEqual(state.calls, []);
    }
  });

  test('a pre-aborted admitted request stays unavailable and never runs staff or policy services', async () => {
    const { routes, state } = fixture('deployed');
    const abort = new AbortController(); abort.abort();
    const response = await routes.status.GET(request('deployed', 'status', { signal: abort.signal }));
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { code: 'SESSION_POLICY_UNAVAILABLE' });
    assert.deepEqual(state.calls, []);
    privateResponse(response);
  });

  test('lazy import and handler initialization failures return a fixed unavailable response', async () => {
    for (const failure of [
      { runtimeError: new Error('private module initialization and credentials') },
      { factoryError: new Error('private handler initialization and SQL') },
    ]) {
      const { routes, state } = fixture('deployed', failure);
      const response = await routes.status.GET(request('deployed'));
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { code: 'SESSION_POLICY_UNAVAILABLE' });
      privateResponse(response);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('vary'), 'Cookie, Origin, Sec-Fetch-Site');
      assert.deepEqual(state.calls, []);
      assert.deepEqual(state.requests, []);
    }
  });
}

async function runStaffSessionControllerChecks() {
  const require = createRequire(import.meta.url);
  const ts = require('typescript');
  const source = await readFile(new URL('../../src/features/staff-session/controller.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const compiledModule = { exports: {} };
  new Function('module', 'exports', compiled)(compiledModule, compiledModule.exports);
  const { createStaffSessionController, createAccountSessionController, sessionChangeChannel } = compiledModule.exports;
  const base = Date.parse('2026-11-07T12:00:00.000Z');
  const groupA = '0597cd38-1dd8-4b10-a345-a17068691da1';
  const groupB = '0597cd38-1dd8-4b10-a345-a17068691da2';
  const revisionId = (number) => `18399bb4-e9b7-427c-8891-${String(number).padStart(12, '0')}`;
  const iso = (milliseconds) => new Date(base + milliseconds).toISOString();
  const error = (statusCode) => Object.assign(new Error('Private underlying detail'), { statusCode });
  function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
  function status(elapsed = 0, extra = {}) {
    return { state: 'active', policy: 'staff', reason: null, signInId: groupA, revision: revisionId(1), serverNow: iso(elapsed),
      warningAt: iso(elapsed + 240_000), idleExpiresAt: iso(elapsed + 300_000), absoluteExpiresAt: iso(8 * 3_600_000), ...extra };
  }
  function fixture(overrides = {}) {
    const clock = { value: 0 }; let concealed = 0, revision = 1;
    const calls = { status: [], activity: [], lock: [] };
    const port = {
      status: async (signal) => { calls.status.push(signal); return status(clock.value); },
      activity: async (input) => { calls.activity.push(input); return status(clock.value, { revision: revisionId(++revision) }); },
      lock: async (input) => { calls.lock.push(input); return status(clock.value, { state: 'locked', reason: 'SESSION_LOCKED' }); },
      ...overrides,
    };
    const controller = createStaffSessionController(port, { now: () => clock.value, onConceal: () => { concealed++; } });
    return { clock, calls, port, controller, concealed: () => concealed };
  }

  test('warning comes from the server deadline and never renews activity by itself', async () => {
    const f = fixture(); await f.controller.resume();
    assert.equal(f.controller.getSnapshot().phase, 'ready'); assert.equal(f.controller.nextCheckDelay(), 240_000);
    f.clock.value = 240_000; await f.controller.tick();
    assert.equal(f.controller.getSnapshot().phase, 'warning'); assert.equal(f.controller.nextCheckDelay(), 60_000);
    assert.equal(f.calls.activity.length, 0); assert.equal(f.calls.lock.length, 0); assert.equal(f.calls.status.length, 1);
  });

  test('Admin warning uses the server-selected29-minute deadline while eight-hour expiry stays separate', async () => {
    const f = fixture({ status: async () => status(0, { policy: 'admin', warningAt: iso(1_740_000), idleExpiresAt: iso(1_800_000) }) });
    await f.controller.resume(); assert.equal(f.controller.nextCheckDelay(), 1_740_000);
    f.clock.value = 1_740_000; await f.controller.tick();
    assert.equal(f.controller.getSnapshot().phase, 'warning'); assert.equal(f.controller.nextCheckDelay(), 60_000);
    assert.equal(f.controller.getSnapshot().status.absoluteExpiresAt, iso(28_800_000));
    assert.equal(f.calls.activity.length, 0); f.controller.dispose();
  });

  test('a brief Admin background interval preserves timing and waits for current policy before reveal', async () => {
    const gate = deferred(); let reads = 0;
    const adminStatus = elapsed => status(elapsed, {
      policy: 'admin', warningAt: iso(1_740_000), idleExpiresAt: iso(1_800_000),
    });
    const f = fixture({ status: async () => ++reads === 1 ? adminStatus(0) : gate.promise });
    try {
      await f.controller.resume();
      assert.equal(f.controller.getSnapshot().phase, 'ready');
      f.controller.conceal(); f.clock.value = 5_000;
      assert.equal(f.controller.getSnapshot().phase, 'concealed');
      await f.controller.tick(); await f.controller.keepWorking();
      assert.equal(reads, 1, 'The hidden interval neither renews activity nor reads protected state.');
      const restoring = f.controller.resume();
      assert.equal(f.controller.getSnapshot().phase, 'checking');
      assert.equal(f.controller.getSnapshot().sessionRequired, false);
      gate.resolve(adminStatus(5_000)); await restoring;
      const current = f.controller.getSnapshot();
      assert.equal(reads, 2);
      assert.equal(current.phase, 'ready'); assert.equal(current.status.policy, 'admin');
      assert.equal(current.status.signInId, groupA);
      assert.equal(current.status.warningAt, iso(1_740_000));
      assert.equal(current.status.idleExpiresAt, iso(1_800_000));
      assert.equal(current.status.absoluteExpiresAt, iso(28_800_000));
      assert.equal(f.controller.nextCheckDelay(), 1_735_000);
      assert.equal(f.calls.activity.length, 0); assert.equal(f.calls.lock.length, 0);
    } finally { f.controller.dispose(); }
  });

  test('expiry conceals synchronously and reads shared state instead of locking another active tab', async () => {
    const gate = deferred(); let reads = 0;
    const f = fixture({ status: async () => ++reads === 1 ? status() : gate.promise });
    await f.controller.resume(); f.clock.value = 300_000;
    const checking = f.controller.tick();
    assert.equal(f.controller.getSnapshot().phase, 'checking'); assert.ok(f.concealed() >= 2);
    gate.resolve(status(300_000, { revision: revisionId(2) })); await checking;
    assert.equal(f.controller.getSnapshot().phase, 'ready');
    assert.equal(f.calls.lock.length, 0); assert.equal(f.calls.activity.length, 0); assert.equal(reads, 2);
  });

  test('foreground renewal is debounced while explicit Keep working can extend at least ten times', async () => {
    const f = fixture(); await f.controller.resume();
    await f.controller.activity(); await f.controller.activity();
    assert.equal(f.calls.activity.length, 1);
    f.clock.value = 29_999; await f.controller.activity(); assert.equal(f.calls.activity.length, 1);
    f.clock.value = 30_000; await f.controller.activity(); assert.equal(f.calls.activity.length, 2);
    for (let index = 0; index < 10; index++) { f.clock.value += 240_000; await f.controller.tick(); await f.controller.keepWorking(); }
    assert.equal(f.calls.activity.length, 12); assert.equal(f.controller.getSnapshot().phase, 'ready');
    assert.deepEqual(Object.keys(f.calls.activity[0]).sort(), ['revision', 'signInId']);
  });

  test('a foreground action after local expiry reads policy and cannot revive an expired group', async () => {
    const f = fixture(); await f.controller.resume(); f.clock.value = 300_001;
    f.port.status = async () => status(300_001, { state: 'locked', reason: 'SESSION_IDLE_EXPIRED' });
    await f.controller.keepWorking(); assert.equal(f.calls.activity.length, 0);
    assert.equal(f.controller.getSnapshot().phase, 'locked');
  });

  test('absolute expiry requests current server state without a lock or activity write', async () => {
    const f = fixture(); await f.controller.resume();
    f.clock.value = 8 * 3_600_000;
    f.port.status = async () => status(f.clock.value, { state: 'reauthentication-required', reason: 'SESSION_ABSOLUTE_EXPIRED' });
    await f.controller.tick(); assert.equal(f.controller.getSnapshot().phase, 'reauthenticate');
    assert.equal(f.calls.lock.length, 0); assert.equal(f.calls.activity.length, 0);
  });

  test('manual lock conceals before dispatch and an uncertain result retains the exact group intent', async () => {
    const gate = deferred(); const inputs = [];
    const f = fixture({ lock: async (input) => { inputs.push(input); return gate.promise; } });
    await f.controller.resume(); const locking = f.controller.lockNow();
    assert.equal(f.controller.getSnapshot().phase, 'locking'); assert.ok(f.concealed() >= 2);
    gate.reject(error(503)); await locking;
    assert.equal(f.controller.getSnapshot().phase, 'lock-unconfirmed');
    await f.controller.refresh(); assert.equal(f.controller.getSnapshot().phase, 'lock-unconfirmed', 'An allowed read cannot undo an uncertain manual lock');
    f.port.lock = async (input) => { inputs.push(input); return status(0, { state: 'locked', reason: 'SESSION_LOCKED' }); };
    await f.controller.lockNow(); assert.equal(f.controller.getSnapshot().phase, 'locked');
    assert.deepEqual(inputs, [{ signInId: groupA }, { signInId: groupA }]);
  });

  test('a synchronous transport exception does not leave the lock operation permanently busy', async () => {
    const f = fixture({ lock: () => { throw error(503); } }); await f.controller.resume();
    await f.controller.lockNow(); assert.equal(f.controller.getSnapshot().phase, 'lock-unconfirmed');
    f.port.lock = async () => status(0, { state: 'locked', reason: 'SESSION_LOCKED' });
    await f.controller.lockNow(); assert.equal(f.controller.getSnapshot().phase, 'locked');
  });

  test('fresh sign-in group may supersede an old unconfirmed lock only after a current server read', async () => {
    const f = fixture({ lock: async () => { throw error(503); } }); await f.controller.resume(); await f.controller.lockNow();
    f.port.status = async () => status(0, { signInId: groupB }); await f.controller.resume();
    assert.equal(f.controller.getSnapshot().phase, 'ready'); assert.equal(f.controller.getSnapshot().status.signInId, groupB);
  });

  test('hidden views neither renew nor reveal a delayed response; resume rechecks the server', async () => {
    const gate = deferred(); let reads = 0;
    const f = fixture({ status: async () => ++reads === 1 ? gate.promise : status() });
    const pending = f.controller.resume(); f.controller.conceal(); gate.resolve(status()); await pending;
    assert.equal(f.controller.getSnapshot().phase, 'concealed');
    await f.controller.keepWorking(); await f.controller.tick(); assert.equal(f.calls.activity.length, 0); assert.equal(reads, 1);
    await f.controller.resume(); assert.equal(f.controller.getSnapshot().phase, 'ready'); assert.equal(reads, 2);
  });

  test('an older status success or denial cannot overwrite a newer signed-in group', async () => {
    for (const deny of [false, true]) {
      const gate = deferred(); let reads = 0;
      const f = fixture({ status: async () => ++reads === 1 ? gate.promise : status(0, { signInId: groupB }) });
      const old = f.controller.resume(); await f.controller.resume();
      if (deny) gate.reject(error(401)); else gate.resolve(status()); await old;
      assert.equal(f.controller.getSnapshot().status.signInId, groupB); assert.equal(f.controller.getSnapshot().phase, 'ready');
    }
  });

  test('late activity cannot restore an invalidated account or expose a private error', async () => {
    for (const deny of [false, true]) {
      const gate = deferred(); const f = fixture({ activity: async () => gate.promise }); await f.controller.resume();
      const pending = f.controller.activity(); f.controller.invalidate();
      if (deny) gate.reject(error(401)); else gate.resolve(status(0, { revision: revisionId(2) })); await pending;
      assert.equal(f.controller.getSnapshot().phase, 'checking'); assert.equal(f.controller.getSnapshot().status, null);
      assert.ok(!JSON.stringify(f.controller.getSnapshot()).includes('Private'));
    }
  });

  test('activity revision conflict conceals and reconciles status without replaying the touch', async () => {
    const f = fixture({ activity: async () => { throw error(409); } }); await f.controller.resume();
    f.port.status = async () => status(0, { state: 'locked', reason: 'SESSION_LOCKED' });
    await f.controller.activity(); assert.equal(f.controller.getSnapshot().phase, 'locked');
    assert.ok(f.concealed() >= 2); assert.equal(f.calls.activity.length, 0);
  });

  test('Staff checks whether a denied activity belongs to an expired session or revoked access', async () => {
    for (const role of ['admin', 'staff']) {
      for (const revoked of [false, true]) {
        let reads = 0;
        const expires = role === 'admin' ? 1_800_000 : 300_000;
        const active = { policy: role, warningAt: iso(expires - 60_000), idleExpiresAt: iso(expires) };
        const f = fixture({ status: async () => {
          if (++reads === 1) return status(0, active);
          if (revoked) throw error(403);
          return status(expires, { ...active, state: 'locked', reason: 'SESSION_IDLE_EXPIRED' });
        }, activity: async () => { throw error(403); } });
        await f.controller.resume(); f.clock.value = expires - 2;
        await f.controller.keepWorking();
        assert.equal(reads, 2);
        assert.equal(f.controller.getSnapshot().phase, revoked ? 'denied' : 'locked');
        if (!revoked) assert.equal(f.controller.getSnapshot().status.reason, 'SESSION_IDLE_EXPIRED');
        f.controller.dispose();
      }
    }
  });

  test('server setup, recovery and factor denials request native sign-in rather than admitting a workspace', async () => {
    for (const state of ['signed-out', 'setup-required', 'recovery-restricted', 'reauthentication-required']) {
      const f = fixture({ status: async () => status(0, { state }) }); await f.controller.resume();
      assert.equal(f.controller.getSnapshot().phase, 'reauthenticate');
      await f.controller.keepWorking(); assert.equal(f.calls.activity.length, 0);
    }
    const f = fixture({ status: async () => { throw error(403); } }); await f.controller.resume();
    assert.equal(f.controller.getSnapshot().phase, 'denied');
  });

  test('dispose aborts observations, clears safe state and ignores late server completions', async () => {
    const gate = deferred(); const f = fixture({ status: async () => gate.promise });
    const pending = f.controller.resume(); f.controller.dispose(); gate.resolve(status()); await pending;
    assert.equal(f.controller.getSnapshot().phase, 'concealed'); assert.equal(f.controller.getSnapshot().status, null);
    assert.equal(f.controller.nextCheckDelay(), null);
  });

  test('native account invalidation publishes an empty change hint synchronously before panel cleanup', async () => {
    const f = fixture(); await f.controller.resume(); const hints = [];
    const unsubscribe = f.controller.subscribeChanges((...args) => hints.push(args));
    f.controller.invalidate(); unsubscribe();
    assert.deepEqual(hints, [[]]); assert.equal(f.controller.getSnapshot().phase, 'checking');
    assert.equal(f.controller.getSnapshot().status, null);
  });

  test('a delayed response cannot restart local deadlines from stale server facts', async () => {
    for (const elapsed of [240_001, 300_001]) {
      const gate = deferred(); const f = fixture({ status: async () => gate.promise });
      const pending = f.controller.resume(); f.clock.value = elapsed; gate.resolve(status()); await pending;
      assert.equal(f.controller.getSnapshot().phase, elapsed < 300_000 ? 'warning' : 'checking');
      if (elapsed >= 300_000) {
        assert.equal(f.controller.nextCheckDelay(), 300_000);
        f.port.status = async () => { f.clock.value += 300_001; return status(0); };
        f.clock.value += 300_000; await f.controller.tick();
        assert.equal(f.controller.getSnapshot().phase, 'unavailable');
      }
    }
  });

  test('a pre-expiry server answer keeps Staff covered and schedules exactly one fresh deadline read', async () => {
    for (const settles of [true, false]) {
      const deadline = 300_000;
      const responses = [status(), status(deadline - 5, { state: 'warning', warningAt: iso(deadline - 60_000), idleExpiresAt: iso(deadline) })];
      const f = fixture({ status: async () => {
        const response = responses.shift();
        if (!response) {
          f.clock.value += 8;
          return settles ? status(deadline + 8, { state: 'locked', reason: 'SESSION_IDLE_EXPIRED' })
            : status(deadline - 5, { state: 'warning', warningAt: iso(deadline - 60_000), idleExpiresAt: iso(deadline) });
        }
        if (response.state === 'warning') f.clock.value += 8;
        return response;
      } });
      await f.controller.resume(); f.clock.value = deadline;
      await f.controller.tick();
      assert.equal(f.controller.getSnapshot().phase, 'checking');
      assert.equal(f.controller.nextCheckDelay(), 5);
      await f.controller.tick();
      assert.equal(f.controller.getSnapshot().phase, 'checking');
      f.clock.value += 5;
      await f.controller.tick();
      assert.equal(f.controller.getSnapshot().phase, settles ? 'locked' : 'unavailable');
      assert.equal(f.controller.nextCheckDelay(), null);
      assert.equal(f.calls.activity.length, 0);
      f.controller.dispose();
    }
  });

  test('the staff controller never treats a client-policy response as staff admission', async () => {
    const f = fixture({ status: async () => status(0, { policy: 'client' }) }); await f.controller.resume();
    assert.equal(f.controller.getSnapshot().phase, 'denied');
    await f.controller.keepWorking(); assert.equal(f.calls.activity.length, 0);
  });

  test('own-account controller accepts server-selected client or staff deadlines without changing staff defaults', async () => {
    for (const policy of ['client', 'staff']) {
      let time = 0;
      const idle = policy === 'client' ? 900_000 : 300_000;
      const active = () => status(0, { policy, warningAt: iso(idle - 60_000), idleExpiresAt: iso(idle) });
      const controller = createAccountSessionController({ status: async () => active(),
        activity: async () => active(), lock: async () => active() }, { now: () => time });
      await controller.resume();
      assert.equal(controller.getSnapshot().phase, 'ready');
      assert.equal(controller.nextCheckDelay(), idle - 60_000);
      time = idle - 60_000; await controller.tick();
      assert.equal(controller.getSnapshot().phase, 'warning');
      controller.dispose();
    }
  });

  test('own-account controller preserves concealment and rejects unknown policy without changing the shared hint channel', async () => {
    assert.equal(sessionChangeChannel, 'jambo-finance.staff-session.changed');
    const gate = deferred();
    const controller = createAccountSessionController({ status: async () => gate.promise,
      activity: async () => status(), lock: async () => status() });
    const pending = controller.resume(); controller.conceal();
    gate.resolve(status(0, { policy: 'client' })); await pending;
    assert.equal(controller.getSnapshot().phase, 'concealed');
    controller.dispose();
    const unknown = createAccountSessionController({ status: async () => status(0, { policy: 'forged' }),
      activity: async () => status(), lock: async () => status() });
    await unknown.resume(); assert.equal(unknown.getSnapshot().phase, 'denied'); unknown.dispose();
  });
}

async function runStaffWorkspaceDatabaseChecks() {
  const { buildNeonRuntimeGrantStatements, getNeonRuntimeProfile } = await import('../../scripts/neon-runtime-profile.mjs');
  const { founderAuditRequestId } = await import('../../scripts/provision-founders.mjs');
  const { inspectWorkspaceProvisioningTarget, provisionWorkspaceAdmins } = await import('../../scripts/provision-workspace-admins.mjs');
  const { createStaffWorkspaceFixture, createStaffWorkspaceRuntime, staffWorkspaceSql } = await import('../database/staff-workspace-fixture.mjs');

  const { Client, Pool } = createRequire(new URL('../../package.json', import.meta.url))('pg');
  async function grantApprovalRead(owner, role) {
    await owner.query(`GRANT SELECT,UPDATE(revision) ON general_support_staff_access TO ${role}`);
  }

  describe('Services', () => {
    const { Headers, Request } = globalThis;

    test('workspace schema adds only its four tables', async () => {
      const statements = await staffWorkspaceSql(true);
      assert.equal(statements.filter(sql => /^CREATE TABLE/.test(sql)).length, 4);
      for (const statement of statements) assert.doesNotMatch(statement, /^\s*(?:DROP|TRUNCATE|DELETE|INSERT|UPDATE)\s/i);
    });

    test('workspace membership uses current native session proof and attributable transactions', { timeout: 180000 }, async t => {
      const fixture = await createStaffWorkspaceFixture(), db = fixture.pool;
      let runtime;
      t.after(async () => { runtime?.close(); await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); });
      runtime = await createStaffWorkspaceRuntime(db);
      const api = runtime.createStaffWorkspaceServices();
      t.diagnostic('Owned socket-only fixture; native signed cookies, synthetic policy/factor facts; no app target, mail or network');
      async function person({ role, ready = true, verified = true, support = false, founder = false } = {}) {
        const value = await runtime.seed({ emailVerified: verified });
        if (ready) {
          const authVersion = randomUUID(), recoveryVersion = randomUUID();
          await db.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
        recovery_codes_acknowledged_version=$3 WHERE id=$1`, [value.userId, authVersion, recoveryVersion]);
          await db.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified) VALUES($1,$2,'SYNTHETIC','SYNTHETIC',true)`, [randomUUID(), value.userId]);
          await db.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),factor_authenticator_version=$2 WHERE id=$1`, [value.sessionId, authVersion]);
        }
        if (role) {
          await db.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,$2,'active')`, [value.userId, role]);
          await db.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES($1,'active',$2,$3)`, [value.userId, support || founder, founder]);
        }
        if (founder) await db.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
      VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
        value.email = (await db.query('SELECT email FROM "user" WHERE id=$1', [value.userId])).rows[0].email;
        return value;
      }
      async function denied(work, code) {
        await assert.rejects(work, error => { assert.ok(error.statusCode >= 400); if (code) assert.equal(error.body.code, code, error.stack); return true; });
      }
      const adminA = await person({ role: 'admin', founder: true }), adminB = await person({ role: 'admin', founder: true });
      const staff = await person({ role: 'staff', support: true }), recipient = await person(), wrongRecipient = await person();
      const unready = await person({ ready: false }), unverified = await person({ verified: false });
      const invite = (target, extra = {}) => api.invite(adminA.headers, { email: target.email, requestId: randomUUID(), ...extra });
      const accept = (who, issue, requestId = randomUUID()) => api.acceptInvitation(who.headers, { token: issue.delivery.token, requestId });

      await t.test('admission has safe identity/current role; clients and incomplete/forged native sessions fail', async () => {
        const dto = await api.admission(staff.headers);
        assert.equal(dto.membership.role, 'staff'); assert.equal(dto.sessionPolicy.policy, 'staff');
        assert.deepEqual(Object.keys(dto.viewer).sort(), ['email', 'fullName', 'sessionId', 'userId']);
        assert.equal(dto.viewer.userId, staff.userId); assert.equal(dto.viewer.sessionId, staff.sessionId);
        const encoded = JSON.stringify(dto);
        for (const secret of [staff.token, 'tokenHash', 'factorAuthenticatorVersion']) assert.ok(!encoded.includes(secret));
        await denied(() => api.admission(recipient.headers), 'WORKSPACE_REQUIRED');
        await denied(() => api.admission(new Headers({ cookie: 'forged' })));
        await denied(() => api.listMembers(staff.headers), 'WORKSPACE_ADMIN_REQUIRED');
        await denied(() => api.invite(adminA.headers, { email: recipient.email, requestId: randomUUID(), role: 'admin' }), 'INVALID_REQUEST');
        const unsupportedAdmin = await person({ role: 'admin' });
        await denied(() => api.admission(unsupportedAdmin.headers), 'WORKSPACE_REQUIRED');
        assert.equal(dto.capabilities.caseConversations, true);
        assert.equal(dto.capabilities.manageCaseConversations, false);
      });
      await t.test('Case notice input rejects foreign fields and malformed bounds before admission or the Case read', async () => {
        for (const input of [null, [], { operation: 'listStaffNotices' }, { viewerUserId: adminA.userId },
          { viewerSessionId: adminA.sessionId }, { ticketId: randomUUID() }, { after: randomUUID() },
          { limit: null }, { limit: 0 }, { limit: 26 }, { limit: 1.5 }, { limit: '10' },
          { afterId: null }, { afterId: '' }, { afterId: 'forged' }, { afterId: randomUUID(), limit: 10, role: 'admin' },
        ]) {
          const observed = runtime.observe(() => api.listCaseStaffNotices(adminA.headers, input));
          const result = await observed.done;
          assert.equal(result.ok, false);
          assert.equal(result.error.statusCode, 400);
          assert.equal(result.error.body.code, 'INVALID_REQUEST');
          assert.deepEqual(observed.queries, [], 'Invalid notice input cannot open a native-session or domain read.');
        }
      });
      await t.test('Admin Members entry matches the first directory page and falls back on a projection failure', async () => {
        const target = { members: true };
        const standard = await api.listMembers(adminA.headers, { limit: 50 });
        const entry = await api.entry(adminA.headers, target);
        assert.deepEqual(entry.membersPage, standard);
        assert.equal(entry.admission.viewer.sessionId, standard.viewer.sessionId);
        const ordinary = await api.entry(staff.headers, target);
        assert.equal(ordinary.admission.membership.role, 'staff');
        assert.equal(ordinary.membersPage, undefined);
        await denied(() => api.entry(adminA.headers, { members: false }), 'INVALID_REQUEST');
        await denied(() => api.entry(adminA.headers, { members: true, case: {} }), 'INVALID_REQUEST');
        const failure = runtime.observe(() => api.entry(adminA.headers, target), async ({ sql }, run) => {
          if (/from "staff_workspace_membership" inner join "user"/i.test(sql)) throw new Error('Synthetic directory unavailable');
          return run();
        });
        const outcome = await failure.done;
        assert.equal(outcome.ok, true, outcome.error?.message);
        assert.equal(outcome.value.admission.viewer.sessionId, adminA.sessionId);
        assert.equal(outcome.value.membersPage, undefined);
        const statements = failure.queries.map(({ sql }) => sql.trim());
        assert.deepEqual(statements.filter(sql => /^(?:begin|rollback|commit|savepoint|release)\b/i.test(sql))
          .map(sql => sql.split(/\s+/)[0].toLowerCase()), ['begin', 'rollback', 'begin', 'commit']);
        assert.equal(statements.filter(sql => /from "staff_workspace_membership" inner join "user"/i.test(sql)).length, 1);

        const { rows: [count] } = await db.query('SELECT count(*)::int AS count FROM staff_workspace_membership');
        const insertPageRows = count => db.query(`WITH people AS (
          INSERT INTO "user"(id,name,email,email_verified)
          SELECT 'fixture-members-' || gen_random_uuid(),'Synthetic directory member',gen_random_uuid() || '@example.invalid',true
          FROM generate_series(1,$1::int) RETURNING id)
          INSERT INTO staff_workspace_membership(user_id,role,state) SELECT id,'staff','active' FROM people`, [count]);
        try {
          await insertPageRows(50 - count.count);
          const full = (await api.entry(adminA.headers, target)).membersPage;
          assert.equal(full.members.length, 50);
          assert.equal(full.nextAfter, null);
          await insertPageRows(1);
          const first = (await api.entry(adminA.headers, target)).membersPage;
          assert.deepEqual(first, await api.listMembers(adminA.headers, { limit: 50 }));
          assert.equal(first.nextAfter, first.members.at(-1).userId);
          const last = await api.listMembers(adminA.headers, { limit: 50, after: first.nextAfter });
          assert.equal(last.members.length, 1);
          assert.ok(!first.members.some(member => member.userId === last.members[0].userId));
          assert.equal(last.nextAfter, null);
        } finally {
          await db.query("DELETE FROM staff_workspace_membership WHERE starts_with(user_id,'fixture-members-')");
          await db.query(`DELETE FROM "user" WHERE starts_with(id,'fixture-members-')`);
        }

        const expiring = await person({ role: 'admin', founder: true });
        await ageAdmin(expiring);
        await db.query(`UPDATE sign_in_policy SET last_activity_at=clock_timestamp()-interval '29 minutes 58 seconds'
          WHERE user_id=$1`, [expiring.userId]);
        let directoryRead = false;
        const delayed = runtime.observe(() => api.entry(expiring.headers, target), async ({ sql }, run) => {
          const rows = await run();
          if (/from "staff_workspace_membership" inner join "user"/i.test(sql)) {
            directoryRead = Array.isArray(rows.rows) && rows.rows.length > 0;
            await db.query(`SELECT pg_sleep(GREATEST(0,extract(epoch FROM last_activity_at
              + interval '30 minutes' - clock_timestamp())) + 0.01) FROM sign_in_policy WHERE user_id=$1`, [expiring.userId]);
          }
          return rows;
        });
        const expired = await delayed.done;
        assert.equal(expired.ok, true, expired.error?.message);
        assert.equal(directoryRead, true);
        assert.equal(expired.value.sessionPolicy.reason, 'SESSION_IDLE_EXPIRED');
        assert.equal(expired.value.admission, null);
        assert.equal(expired.value.membersPage, undefined);
      });
      await t.test('case entry uses current workspace and case permissions for both projections', async () => {
        const { rows: [filing] } = await db.query(`INSERT INTO tax_filing_case(tax_year,created_by_user_id,creation_request_id)
          VALUES (2025,$1,gen_random_uuid()) RETURNING id`, [recipient.userId]);
        const input = { case: { taxFilingCaseId: filing.id } };
        const deniedCase = await api.entry(staff.headers, input);
        assert.equal(deniedCase.admission.viewer.sessionId, staff.sessionId);
        assert.deepEqual(deniedCase.case, { kind: 'conversation', status: 403 });
        await denied(() => api.entry(recipient.headers, input), 'WORKSPACE_REQUIRED');
        await denied(() => api.entry(staff.headers, { case: { scope: 'manager' } }), 'INVALID_REQUEST');
        const noCaseWork = await person({ role: 'staff' });
        await db.query('DELETE FROM staff_access WHERE user_id=$1', [noCaseWork.userId]);
        await db.query(`INSERT INTO general_support_staff_access(user_id,status,membership_revision)
          VALUES($1,'active',1)`, [noCaseWork.userId]);
        const generalOnly = await api.entry(noCaseWork.headers, input);
        assert.equal(generalOnly.case, undefined);
        assert.deepEqual(generalOnly.admission.capabilities, {
          caseConversations: false, manageCaseConversations: false, generalSupport: true, manageGeneralSupport: false,
        });
        assert.deepEqual(generalOnly.admission.capabilities, (await api.admission(noCaseWork.headers)).capabilities);
        await db.query('UPDATE general_support_staff_access SET membership_revision=2 WHERE user_id=$1', [noCaseWork.userId]);
        assert.equal((await api.entry(noCaseWork.headers, input)).admission.capabilities.generalSupport, false);
        const unassigned = await api.entry(staff.headers, { case: {} });
        assert.equal(unassigned.case.data.scope, 'staff');
        assert.deepEqual(unassigned.case.data.taxFilingCases, []);

        await db.query(`INSERT INTO tax_filing_case_support_grant
          (tax_filing_case_id,staff_user_id,staff_revision,kind,granted_by_user_id,grant_reason)
          VALUES ($1,$2,1,'primary',$3,'Synthetic entry grant')`, [filing.id, staff.userId, adminA.userId]);
        const assigned = await api.entry(staff.headers, input);
        assert.equal(assigned.case.kind, 'conversation');
        assert.equal(assigned.case.data.viewerUserId, staff.userId);
        assert.equal(assigned.case.data.workspace.taxFilingCase.id, filing.id);
        assert.equal(assigned.case.data.workspace.access.kind, 'staff');
        const roster = assigned.case.data.workspace.supportTeam;
        assert.equal(roster.nextCursor, null);
        assert.deepEqual(roster.members.map(({ userId, role, supportRole }) => ({ userId, role, supportRole })), [
          { userId: staff.userId, role: 'supportStaff', supportRole: 'primary' },
        ]);
        const inbox = await api.entry(staff.headers, { case: {} });
        assert.deepEqual(inbox.case.data.taxFilingCases.map(row => row.id), [filing.id]);
        const manager = await api.entry(adminA.headers, input);
        assert.equal(manager.case.data.workspace.access.kind, 'manager');

        await db.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id)
          VALUES ($1,$2,$3)`, [filing.id, staff.userId, adminA.userId]);
        await db.query(`UPDATE tax_filing_case_support_grant
          SET revoked_at=clock_timestamp(),revoked_by_user_id=$2,revocation_reason='Synthetic entry cleanup'
          WHERE tax_filing_case_id=$1`, [filing.id, adminA.userId]);
        assert.deepEqual((await api.entry(staff.headers, input)).case, { kind: 'conversation', status: 403 });
      });
      await t.test('Staff Case entry locks Case eligibility before General approval and returns their committed revocations', async () => {
        const actor = await person({ role: 'staff', support: true });
        await db.query(`INSERT INTO general_support_staff_access(user_id,status,membership_revision)
          VALUES($1,'active',1)`, [actor.userId]);
        const input = { case: {} };
        const admitted = await api.entry(actor.headers, input);
        assert.equal(admitted.case.kind, 'inbox');
        assert.equal(admitted.admission.capabilities.generalSupport, true);

        const writer = await db.connect();
        let operation;
        try {
          await writer.query('BEGIN');
          // Intentionally hold the existing Case row directly to exercise the
          // lock executor. Normal eligibility writers serialize on the user first.
          await writer.query(`UPDATE staff_access SET status='suspended', revision=revision+1
            WHERE user_id=$1`, [actor.userId]);
          operation = runtime.observe(() => api.entry(actor.headers, input));
          const deadline = Date.now() + 4000;
          let blocked = false;
          while (Date.now() < deadline && !blocked) {
            const statement = operation.queries.find(({ sql }) => /with case_eligibility as materialized/i.test(sql));
            if (statement) blocked = (await db.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked',
              [writer.processID, statement.processId])).rows[0].blocked;
            if (!blocked) await delay(10);
          }
          assert.equal(blocked, true);
          await writer.query('SELECT user_id FROM general_support_staff_access WHERE user_id=$1 FOR UPDATE NOWAIT', [actor.userId]);
          await writer.query(`UPDATE general_support_staff_access SET status='suspended',revision=revision+1
            WHERE user_id=$1`, [actor.userId]);
          await writer.query('COMMIT');
        } finally {
          try { await writer.query('ROLLBACK'); } finally { writer.release(); }
          if (operation) await operation.done;
        }
        const read = await operation.done;
        assert.equal(read.ok, true, read.error?.message);
        assert.equal(read.value.case, undefined);
        assert.deepEqual(read.value.admission.capabilities, {
          caseConversations: false, manageCaseConversations: false, generalSupport: false, manageGeneralSupport: false,
        });
        assert.equal(operation.queries.filter(({ sql }) => /\b(?:staff_access|general_support_staff_access)"?\s+where.*for share/is.test(sql)).length, 1);
      });
      await t.test('a bundled Case read can expire at the case lock or after its roster projection', async t => {
        const { rows: [filing] } = await db.query(`INSERT INTO tax_filing_case(tax_year,created_by_user_id,creation_request_id)
          VALUES (2025,$1,gen_random_uuid()) RETURNING id`, [recipient.userId]);
        const entry = { case: { taxFilingCaseId: filing.id } };
        for (const [checkpoint, statement] of [
          ['while locking the case', /from "tax_filing_case".*for share/i],
          ['after projecting the roster', /bounded_support_team/i],
        ]) await t.test(checkpoint, async () => {
          const actor = await person({ role: 'admin', founder: true });
          await ageAdmin(actor);
          await db.query(`UPDATE sign_in_policy SET last_activity_at=clock_timestamp()-interval '29 minutes 58 seconds'
            WHERE user_id=$1`, [actor.userId]);
          let reachedCheckpoint = false;
          const observed = runtime.observe(() => api.entry(actor.headers, entry), async ({ sql }, run) => {
            const rows = await run();
            if (statement.test(sql)) {
              reachedCheckpoint = true;
              await db.query(`SELECT pg_sleep(GREATEST(0, extract(epoch FROM last_activity_at
                + interval '30 minutes' - clock_timestamp())) + 0.01) FROM sign_in_policy WHERE user_id=$1`, [actor.userId]);
            }
            return rows;
          });
          const result = await observed.done;
          assert.equal(result.ok, true, result.error?.message);
          assert.equal(reachedCheckpoint, true);
          assert.equal(result.value.sessionPolicy.reason, 'SESSION_IDLE_EXPIRED');
          assert.equal(result.value.admission, null);
          assert.equal(result.value.case, undefined);
        });
      });
      await t.test('summary returns only current bounded case and membership counts, with grants rechecked after waits', async () => {
        const { rows: cases } = await db.query(`INSERT INTO tax_filing_case(tax_year,created_by_user_id,creation_request_id)
        SELECT 2025,$1,gen_random_uuid() FROM generate_series(1,26) RETURNING id`, [recipient.userId]);
        const [current, stale, revoked] = cases.map(row => row.id);
        await db.query(`INSERT INTO tax_filing_case_support_grant
        (tax_filing_case_id,staff_user_id,staff_revision,kind,granted_by_user_id,grant_reason)
        VALUES ($1,$4,1,'primary',$5,'Synthetic current grant'),($2,$4,2,'primary',$5,'Synthetic stale grant'),
          ($3,$4,1,'primary',$5,'Synthetic revoked grant')`, [current, stale, revoked, staff.userId, adminA.userId]);
        const revoke = (connection, caseId) => connection.query(`UPDATE tax_filing_case_support_grant
        SET revoked_at=clock_timestamp(),revoked_by_user_id=$2,revocation_reason='Synthetic revocation'
        WHERE tax_filing_case_id=$1`, [caseId, adminA.userId]);
        await revoke(db, revoked);
        const staffSummary = conversationsShown => ({ viewer: { userId: staff.userId, sessionId: staff.sessionId },
          activeMembers: null, pendingInvitations: null, conversationsShown });
        assert.deepEqual(await api.summary(staff.headers), staffSummary(1));
        assert.deepEqual(await api.summary(adminA.headers), {
          viewer: { userId: adminA.userId, sessionId: adminA.sessionId },
          ...await api.overview(adminA.headers), conversationsShown: 25,
        });
        const noCaseAccess = await person({ role: 'staff' });
        assert.deepEqual(await api.summary(noCaseAccess.headers), { viewer: { userId: noCaseAccess.userId, sessionId: noCaseAccess.sessionId },
          activeMembers: null, pendingInvitations: null, conversationsShown: null });

        const target = { overview: true };
        assert.deepEqual((await api.entry(adminA.headers, target)).overviewSummary, await api.summary(adminA.headers));
        assert.deepEqual((await api.entry(staff.headers, target)).overviewSummary, staffSummary(1));
        assert.equal((await api.entry(noCaseAccess.headers, target)).overviewSummary, undefined);
        await denied(() => api.entry(adminA.headers, { overview: false }), 'INVALID_REQUEST');
        await denied(() => api.entry(adminA.headers, { overview: true, members: true }), 'INVALID_REQUEST');
        await denied(() => api.entry(adminA.headers, { overview: true, case: {} }), 'INVALID_REQUEST');

        const failed = runtime.observe(() => api.entry(adminA.headers, target), ({ sql }, run) => {
          if (/AS active_members/i.test(sql)) throw new Error('Synthetic summary unavailable');
          return run();
        });
        const fallback = await failed.done;
        assert.equal(fallback.ok, true, fallback.error?.message);
        assert.equal(fallback.value.admission.viewer.sessionId, adminA.sessionId);
        assert.equal(fallback.value.overviewSummary, undefined);
        assert.ok(failed.queries.some(({ sql }) => /^rollback to savepoint/i.test(sql)));

        const expiring = await person({ role: 'admin', founder: true });
        await ageAdmin(expiring);
        await db.query(`UPDATE sign_in_policy SET last_activity_at=clock_timestamp()-interval '29 minutes 57 seconds'
          WHERE user_id=$1`, [expiring.userId]);
        let foundCounts = false;
        const delayed = runtime.observe(() => api.entry(expiring.headers, target), async ({ sql }, run) => {
          const rows = await run();
          if (/AS active_members/i.test(sql)) {
            foundCounts = Number.isInteger(rows.rows[0]?.active_members);
            await db.query(`SELECT pg_sleep(GREATEST(0,extract(epoch FROM last_activity_at
              + interval '30 minutes' - clock_timestamp())) + 0.01) FROM sign_in_policy WHERE user_id=$1`, [expiring.userId]);
          }
          return rows;
        });
        const expired = await delayed.done;
        assert.equal(expired.ok, true, expired.error?.message);
        assert.equal(foundCounts, true);
        assert.equal(expired.value.sessionPolicy.reason, 'SESSION_IDLE_EXPIRED');
        assert.equal(expired.value.admission, null);
        assert.equal(expired.value.overviewSummary, undefined);

        const gate = await db.connect();
        let operation;
        try {
          await gate.query('BEGIN');
          await gate.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [current]);
          operation = runtime.observe(() => api.summary(staff.headers));
          const deadline = Date.now() + 4000; let blocked = false;
          while (!blocked && Date.now() < deadline) {
            for (const pid of operation.pids) {
              if ((await db.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [gate.processID, pid])).rows[0].blocked) {
                blocked = true;
              }
            }
            if (!blocked) await delay(10);
          }
          assert.equal(blocked, true);
          await revoke(gate, current);
          await gate.query('COMMIT');
        } finally {
          try { await gate.query('ROLLBACK'); } finally { gate.release(); }
        }
        const result = await operation.done;
        assert.equal(result.ok, false);
        assert.equal(result.error.body.code, 'TAX_FILING_CASE_ACCESS_CHANGED');
        assert.deepEqual(await api.summary(staff.headers), staffSummary(0));
      });

      await t.test('invitation stores only hash; exact create replay has no recoverable delivery token', async () => {
        const input = { email: recipient.email, requestId: randomUUID(), canHandleCaseConversations: true };
        const issue = await api.invite(adminA.headers, input);
        assert.equal(issue.invitation.role, 'staff'); assert.equal(issue.delivery.token.length, 43);
        const row = (await db.query('SELECT * FROM staff_workspace_invitation WHERE id=$1', [issue.invitation.id])).rows[0];
        assert.notEqual(row.token_hash, issue.delivery.token); assert.match(row.token_hash, /^[a-f0-9]{64}$/);
        assert.equal(Math.round((row.expires_at - row.updated_at) / 3600000), 48);
        const retry = await api.invite(adminA.headers, input);
        assert.equal(retry.delivery, null); assert.equal(retry.replayed, true);
        assert.equal(retry.invitation.id, issue.invitation.id);
        await denied(() => api.invite(adminA.headers, { ...input, canHandleCaseConversations: false }), 'REQUEST_KEY_REUSED');
        await denied(() => accept(wrongRecipient, issue), 'INVITATION_RECIPIENT_MISMATCH');
        const requestId = randomUUID(), result = await accept(recipient, issue, requestId);
        assert.equal(result.role, 'staff'); assert.equal((await api.admission(recipient.headers)).membership.role, 'staff');
        assert.equal((await api.acceptInvitation(recipient.headers, { token: issue.delivery.token, requestId })).replayed, true);
        await denied(() => accept(recipient, issue), 'INVITATION_INVALID');
        const eligibility = (await db.query('SELECT status,can_handle_support,can_manage_support FROM staff_access WHERE user_id=$1', [recipient.userId])).rows[0];
        assert.deepEqual(eligibility, { status: 'active', can_handle_support: true, can_manage_support: false });
        const list = await api.listInvitations(adminA.headers);
        assert.ok(!JSON.stringify(list).includes(issue.delivery.token)); assert.ok(!JSON.stringify(list).includes('tokenHash'));
        assert.equal((await db.query('SELECT count(*)::int AS n FROM staff_workspace_event WHERE actor_user_id=$1', [recipient.userId])).rows[0].n, 1);
      });
      await t.test('verification and current setup are mandatory; defaults grant no conversation handling', async () => {
        const a = await invite(unready), b = await invite(unverified);
        await denied(() => accept(unready, a), 'ACCOUNT_SETUP_REQUIRED');
        await denied(() => accept(unverified, b), 'ACCOUNT_SETUP_REQUIRED');
        const candidate = await person(), issue = await invite(candidate);
        await accept(candidate, issue);
        assert.deepEqual((await db.query('SELECT can_handle_support,can_manage_support FROM staff_access WHERE user_id=$1', [candidate.userId])).rows[0], { can_handle_support: false, can_manage_support: false });
      });
      await t.test('resend invalidates the earlier token; cancel and expiry deny acceptance', async () => {
        const candidate = await person(), issue = await invite(candidate);
        const resent = await api.resendInvitation(adminA.headers, { invitationId: issue.invitation.id, expectedRevision: 1, requestId: randomUUID() });
        await denied(() => accept(candidate, issue), 'INVITATION_INVALID');
        const cancelled = await api.cancelInvitation(adminA.headers, { invitationId: issue.invitation.id, expectedRevision: 2, requestId: randomUUID() });
        assert.equal(cancelled.state, 'cancelled'); await denied(() => accept(candidate, resent), 'INVITATION_INVALID');
        const next = await invite(candidate);
        await db.query("UPDATE staff_workspace_invitation SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [next.invitation.id]);
        await denied(() => accept(candidate, next), 'INVITATION_EXPIRED');
      });
      await t.test('revocation atomically suspends case eligibility, preserves flags and denies stale access', async () => {
        const input = { targetUserId: staff.userId, expectedRevision: 1, reason: 'Synthetic access removal', requestId: randomUUID() };
        const result = await api.revokeStaff(adminA.headers, input); assert.equal(result.revision, 2);
        assert.deepEqual((await db.query('SELECT status,revision,can_handle_support,can_manage_support FROM staff_access WHERE user_id=$1', [staff.userId])).rows[0], { status: 'suspended', revision: 2, can_handle_support: true, can_manage_support: false });
        await denied(() => api.admission(staff.headers), 'WORKSPACE_REQUIRED');
        await denied(() => runtime.assertCurrentSupportStaff(staff.headers));
        assert.equal((await api.revokeStaff(adminA.headers, input)).revision, 2);
        await denied(() => api.revokeStaff(adminA.headers, { ...input, reason: 'Changed' }), 'REQUEST_KEY_REUSED');
        assert.ok(await runtime.resolveCurrentSession(staff.headers), 'Own client Auth session is not silently deleted');
        assert.equal((await db.query("SELECT reason FROM staff_workspace_event WHERE actor_user_id=$1 AND request_id=$2", [adminA.userId, input.requestId])).rows[0].reason, input.reason);
      });
      await t.test('HTTP origin/body guards and after-commit delivery never expose tokens', async () => {
        const candidate = await person(), calls = [];
        const handle = runtime.createStaffWorkspaceRequestHandler({ origin: runtime.caseRequestOrigin,
          deliverInvitation: async (delivery, locale) => { calls.push({ delivery, locale }); throw new Error('private-provider-error'); } });
        const input = { email: candidate.email, requestId: randomUUID() };
        function request(operation, body = input, extra = {}) {
          const headers = new Headers(adminA.headers);
          headers.set('host', new URL(runtime.caseRequestOrigin).host);
          headers.set('sec-fetch-site', 'same-origin'); headers.set('content-type', 'application/json');
          headers.set('x-jambo-finance-locale', 'sw');
          return new Request(runtime.caseRequestOrigin + '/api/staff-workspace', {
            method: 'POST', headers, body: JSON.stringify({ operation, input: body }), ...extra,
          });
        }
        const first = await handle(request('invite')), firstText = await first.text(), dto = JSON.parse(firstText).data;
        assert.equal(first.status, 200); assert.equal(dto.deliveryState, 'failed'); assert.equal(calls.length, 1);
        assert.equal(calls[0].locale, 'sw');
        for (const secret of [calls[0].delivery.token, 'tokenHash', 'private-provider-error']) assert.ok(!firstText.includes(secret));
        assert.equal((await db.query('SELECT state FROM staff_workspace_invitation WHERE id=$1', [dto.invitation.id])).rows[0].state, 'pending');
        const replay = await handle(request('invite'));
        assert.equal((await replay.json()).data.deliveryState, 'replayed'); assert.equal(calls.length, 1);
        assert.equal((await handle(request('unknown'))).status, 400);
        assert.equal((await handle(request('admission', { role: 'admin' }))).status, 400);
        const foreign = request('admission', {}); foreign.headers.set('origin', 'https://wrong.example.invalid');
        assert.equal((await handle(foreign)).status, 403);
        const tooLarge = request('admission', {}); tooLarge.headers.set('content-length', '8193');
        assert.equal((await handle(tooLarge)).status, 413);
        assert.equal(first.headers.get('cache-control'), 'private, no-store');
      });
      await t.test('overview counts the actual workspace scope and member DTOs expose effective capabilities only', async () => {
        const totals = await api.overview(adminA.headers);
        const direct = (await db.query(`SELECT
      (SELECT count(*)::int FROM staff_workspace_membership WHERE state='active') AS active,
      (SELECT count(*)::int FROM staff_workspace_invitation WHERE state='pending' AND expires_at>clock_timestamp()) AS pending`)).rows[0];
        assert.deepEqual(totals, { activeMembers: direct.active, pendingInvitations: direct.pending });
        const list = await api.listMembers(adminA.headers, { limit: 50 });
        assert.equal(list.members.find(row => row.userId === staff.userId).canHandleCaseConversations, false);
        assert.equal(list.members.find(row => row.userId === recipient.userId).canHandleCaseConversations, true);
        await denied(() => api.overview(recipient.headers), 'WORKSPACE_ADMIN_REQUIRED');
      });
      await t.test('restricted runtime can accept ordinary membership but cannot appoint Admin or rewrite event history', async () => {
        const role = 'fixture_workspace_runtime';
        await db.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
        await db.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
        for (const statement of buildNeonRuntimeGrantStatements(role)) await db.query(statement);
        await db.query(`GRANT SELECT ON staff_workspace_membership,staff_workspace_invitation,staff_workspace_admin_removal,staff_workspace_event TO ${role}`);
        await db.query(`GRANT INSERT(user_id,state,revision),UPDATE(state,revision,updated_at) ON staff_workspace_membership TO ${role}`);
        await db.query(`GRANT INSERT,UPDATE ON staff_workspace_invitation,staff_workspace_admin_removal TO ${role}`);
        await db.query(`GRANT INSERT(actor_user_id,actor_session_id,target_user_id,request_id,action,payload_hash,resource_id,revision,reason) ON staff_workspace_event TO ${role}`);
        await db.query(`GRANT INSERT(user_id,status,can_handle_support,revision),UPDATE(status,can_handle_support,revision) ON staff_access TO ${role}`);
        await grantApprovalRead(db, role);
        const pool = new Pool({ ...db.options, user: role, max: 3 });
        let bounded;
        try {
          bounded = await createStaffWorkspaceRuntime(pool, { fixtureOwnerPool: db });
          const services = bounded.createStaffWorkspaceServices(), candidate = await person();
          const issue = await services.invite(adminA.headers, { email: candidate.email, canHandleCaseConversations: true, requestId: randomUUID() });
          assert.equal((await services.acceptInvitation(candidate.headers, { token: issue.delivery.token, requestId: randomUUID() })).role, 'staff');
          assert.equal((await services.admission(candidate.headers)).capabilities.caseConversations, true);
          for (const statement of [
            "UPDATE staff_workspace_membership SET role='admin' WHERE false",
            "INSERT INTO staff_workspace_membership(user_id,role,state) VALUES('forged','admin','active')",
            "UPDATE staff_access SET can_manage_support=true WHERE false",
            "UPDATE staff_workspace_event SET action='staff.revoked' WHERE false",
            "INSERT INTO staff_workspace_event(actor_kind,operator_role,target_user_id,action,request_id,payload_hash,resource_id,revision) VALUES('operator','forged','forged','workspace.bootstrapped',gen_random_uuid(),repeat('a',64),'forged',1)",
            'DELETE FROM staff_workspace_event WHERE false',
            'CREATE TABLE forbidden_workspace_table(id integer)',
          ]) await assert.rejects(() => pool.query(statement), error => error.code === '42501');
        } finally { bounded?.close(); await pool.end(); }
      });
      await t.test('staff/native revoked sessions and locked/expired policies cannot mutate', async () => {
        const locked = await person({ role: 'admin', founder: true });
        const status = await runtime.readSessionPolicyStatus(locked.headers);
        await runtime.lockCurrentSignIn(locked.headers, { signInId: status.signInId });
        await runtime.assertCurrentWorkspaceStaff(locked.headers);
        assert.equal((await runtime.readSessionPolicyStatus(locked.headers)).state, 'locked');
        await denied(() => api.invite(locked.headers, { email: 'no@example.invalid', requestId: randomUUID() }), 'SESSION_LOCKED');
        const revoked = await person({ role: 'admin' });
        await runtime.native('revoke-session', revoked);
        await denied(() => api.admission(revoked.headers));
      });
      await t.test('audit failure rolls back invitation creation', async () => {
        const candidate = await person();
        await db.query(`CREATE FUNCTION workspace_fail_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic'; END $$`);
        await db.query(`CREATE TRIGGER workspace_fail_event BEFORE INSERT ON staff_workspace_event FOR EACH ROW EXECUTE FUNCTION workspace_fail_event()`);
        try {
          await denied(() => invite(candidate), 'WORKSPACE_UNAVAILABLE');
          assert.equal((await db.query('SELECT count(*)::int AS n FROM staff_workspace_invitation WHERE email=$1', [candidate.email])).rows[0].n, 0);
        } finally { await db.query('DROP TRIGGER workspace_fail_event ON staff_workspace_event'); await db.query('DROP FUNCTION workspace_fail_event()'); }
      });
      async function ageAdmin(person) {
        await db.query(`WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS now)
      UPDATE sign_in_policy SET signed_in_at=clock.now-interval '1 hour',
      absolute_expires_at=clock.now+interval '7 hours',last_activity_at=clock.now-interval '10 minutes'
      FROM clock WHERE user_id=$1`, [person.userId]);
      }
      await t.test('authorized self-removal after five minutes commits once and immediately loses Admin timing and access', async () => {
        const target = await person({ role: 'admin', founder: true });
        await ageAdmin(target);
        const before = await runtime.readSessionPolicyStatus(target.headers);
        assert.equal(before.policy, 'admin'); assert.equal(before.state, 'active');
        const removal = await api.requestAdminRemoval(adminA.headers, { targetUserId: target.userId,
          expectedRevision: 1, reason: 'Synthetic controlled removal', requestId: randomUUID() });
        const input = { removalRequestId: removal.id, expectedRevision: 1, consent: true, requestId: randomUUID() };
        await denied(() => api.respondToAdminRemoval(target.headers, { ...input, allowSelfRemovalCompletion: true }), 'INVALID_REQUEST');
        const result = await api.respondToAdminRemoval(target.headers, input);
        assert.equal(result.state, 'accepted');
        const after = await runtime.readSessionPolicyStatus(target.headers);
        assert.equal(after.policy, 'staff'); assert.equal(after.reason, 'SESSION_IDLE_EXPIRED');
        await denied(() => api.admission(target.headers), 'SESSION_IDLE_EXPIRED');
        await denied(() => api.respondToAdminRemoval(target.headers, input), 'SESSION_IDLE_EXPIRED');
        assert.equal((await db.query(`SELECT count(*)::int AS count FROM staff_workspace_event
      WHERE actor_user_id=$1 AND request_id=$2`, [target.userId, input.requestId])).rows[0].count, 1);
        assert.deepEqual((await db.query('SELECT state,revision FROM staff_workspace_membership WHERE user_id=$1', [target.userId])).rows[0],
          { state: 'revoked', revision: 2 });
      });
      for (const [condition, code, statement] of [
        ['native session removal', 'UNAUTHORIZED', 'DELETE FROM session WHERE id=NEW.actor_session_id'],
        ['thirty-minute idle expiry', 'SESSION_IDLE_EXPIRED', `UPDATE sign_in_policy SET last_activity_at=clock_timestamp()-interval '31 minutes' WHERE user_id=NEW.actor_user_id`],
        ['eight-hour absolute expiry', 'SESSION_ABSOLUTE_EXPIRED', `WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS now)
      UPDATE sign_in_policy SET signed_in_at=clock.now-interval '8 hours 1 second',absolute_expires_at=clock.now-interval '1 second',
      last_activity_at=clock.now-interval '2 seconds' FROM clock WHERE user_id=NEW.actor_user_id`],
        ['manual session lock', 'SESSION_LOCKED', 'UPDATE sign_in_policy SET locked_at=clock_timestamp() WHERE user_id=NEW.actor_user_id'],
      ]) await t.test(`self-removal final check rolls all intent back after injected ${condition}`, async () => {
        const target = await person({ role: 'admin', founder: true });
        await ageAdmin(target);
        const removal = await api.requestAdminRemoval(adminA.headers, { targetUserId: target.userId,
          expectedRevision: 1, reason: 'Synthetic completion boundary', requestId: randomUUID() });
        const input = { removalRequestId: removal.id, expectedRevision: 1, consent: true, requestId: randomUUID() };
        // Real database trigger, fixture only: alter proof immediately before the
        // service's final completion recheck. It is not an external revocation race.
        await db.query(`CREATE FUNCTION workspace_fail_removal_completion() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action='admin.removal_accepted' THEN ${statement}; END IF; RETURN NEW; END $$`);
        await db.query(`CREATE TRIGGER workspace_fail_removal_completion BEFORE INSERT ON staff_workspace_event
      FOR EACH ROW EXECUTE FUNCTION workspace_fail_removal_completion()`);
        try { await denied(() => api.respondToAdminRemoval(target.headers, input), code); }
        finally {
          await db.query('DROP TRIGGER workspace_fail_removal_completion ON staff_workspace_event');
          await db.query('DROP FUNCTION workspace_fail_removal_completion()');
        }
        assert.deepEqual((await db.query('SELECT state,revision FROM staff_workspace_membership WHERE user_id=$1', [target.userId])).rows[0],
          { state: 'active', revision: 1 });
        assert.equal((await db.query('SELECT status FROM staff_access WHERE user_id=$1', [target.userId])).rows[0].status, 'active');
        assert.equal((await db.query('SELECT state FROM staff_workspace_admin_removal WHERE id=$1', [removal.id])).rows[0].state, 'pending');
        assert.equal((await db.query('SELECT count(*)::int AS count FROM staff_workspace_event WHERE request_id=$1', [input.requestId])).rows[0].count, 0);
        assert.equal((await db.query('SELECT count(*)::int AS count FROM audit_event WHERE request_id=$1', [input.requestId])).rows[0].count, 0);
        assert.equal((await runtime.readSessionPolicyStatus(target.headers)).policy, 'admin');
      });
      await t.test('only target consents; mutually requested removals cannot remove both Admins', async () => {
        // Keep exactly these two active Admins; earlier denial fixtures are not launch Admins.
        await db.query("UPDATE staff_workspace_membership SET state='revoked' WHERE role='admin' AND user_id<>ALL($1::text[])", [[adminA.userId, adminB.userId]]);
        await denied(() => api.requestAdminRemoval(adminA.headers, { targetUserId: adminA.userId, expectedRevision: 1, reason: 'Self', requestId: randomUUID() }), 'ADMIN_SELF_REMOVAL');
        const a = await api.requestAdminRemoval(adminA.headers, { targetUserId: adminB.userId, expectedRevision: 1, reason: 'A requests B', requestId: randomUUID() });
        const b = await api.requestAdminRemoval(adminB.headers, { targetUserId: adminA.userId, expectedRevision: 1, reason: 'B requests A', requestId: randomUUID() });
        assert.equal(a.requestedBy.userId, adminA.userId); assert.equal(a.requestedBy.email, adminA.email);
        assert.equal(a.target.userId, adminB.userId); assert.equal(a.target.email, adminB.email);
        const removalPage = await api.listAdminRemovalRequests(adminA.headers, { limit: 1 });
        assert.equal(removalPage.requests.length, 1); assert.ok(removalPage.nextAfter);
        assert.equal(typeof removalPage.requests[0].requestedBy.fullName, 'string');
        await denied(() => api.respondToAdminRemoval(adminA.headers, { removalRequestId: a.id, expectedRevision: 1, consent: true, requestId: randomUUID() }), 'WORKSPACE_ADMIN_REQUIRED');
        const results = await Promise.allSettled([
          api.respondToAdminRemoval(adminB.headers, { removalRequestId: a.id, expectedRevision: 1, consent: true, requestId: randomUUID() }),
          api.respondToAdminRemoval(adminA.headers, { removalRequestId: b.id, expectedRevision: 1, consent: true, requestId: randomUUID() }),
        ]);
        assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
        assert.equal((await db.query("SELECT count(*)::int AS n FROM staff_workspace_membership WHERE role='admin' AND state='active'")).rows[0].n, 1);
        const removed = (await db.query("SELECT user_id FROM staff_workspace_membership WHERE role='admin' AND state='revoked' AND user_id=ANY($1::text[])", [[adminA.userId, adminB.userId]])).rows[0].user_id;
        assert.equal((await db.query('SELECT status FROM staff_access WHERE user_id=$1', [removed])).rows[0].status, 'suspended');
      });
      await t.test('user-lock wait rechecks the session using actual wall time', async () => {
        const remaining = (await db.query("SELECT user_id FROM staff_workspace_membership WHERE role='admin' AND state='active'")).rows[0].user_id;
        const actor = remaining === adminA.userId ? adminA : adminB;
        const gate = await db.connect();
        let operation;
        try {
          await gate.query('BEGIN'); await gate.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [actor.userId]);
          operation = runtime.observe(() => api.listMembers(actor.headers));
          const deadline = Date.now() + 4000; let observed = false;
          while (Date.now() < deadline && !observed) {
            for (const pid of operation.pids) if ((await db.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [gate.processID, pid])).rows[0].blocked) observed = true;
            if (!observed) await delay(10);
          }
          assert.equal(observed, true);
          await gate.query('UPDATE session SET expires_at=clock_timestamp()-interval \'1 second\' WHERE id=$1', [actor.sessionId]);
          await gate.query('COMMIT');
        } finally {
          try { await gate.query('ROLLBACK'); } finally { gate.release(); }
        }
        const result = await operation.done; assert.equal(result.ok, false); assert.equal(result.error.statusCode, 401);
      });
    });
  });

  describe('Provisioning', () => {
    test('explicit workspace bootstrap admits only its approved initial retained targets', { timeout: 180000 }, async t => {
      const fixture = await createStaffWorkspaceFixture(), db = fixture.pool;
      const ids = ['synthetic-founder-A', 'synthetic-founder-B'];
      const operator = 'fixture_workspace_operator', preview = 'fixture_workspace_preview';
      const clients = new Set();
      t.after(async () => { await Promise.allSettled([...clients].map(client => client.end())); await fixture.close(); });
      await db.query('CREATE SCHEMA drizzle');
      await db.query('CREATE TABLE drizzle.__drizzle_migrations(id serial PRIMARY KEY,hash text NOT NULL,created_at bigint NOT NULL)');
      await db.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
      for (const role of [operator, preview]) {
        await db.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
        await db.query(`GRANT USAGE ON SCHEMA public,drizzle TO ${role}`);
        await db.query(`GRANT SELECT(id,email_verified,two_factor_enabled,authenticator_version,recovery_codes_version,recovery_codes_acknowledged_version) ON "user" TO ${role}`);
        await db.query(`GRANT SELECT(user_id,verified) ON two_factor TO ${role}`);
        await db.query(`GRANT SELECT ON staff_access,audit_event,staff_workspace_membership,staff_workspace_event,drizzle.__drizzle_migrations TO ${role}`);
        await db.query(`GRANT SELECT(id) ON staff_workspace_invitation,staff_workspace_admin_removal TO ${role}`);
      }
      await db.query(`GRANT UPDATE(updated_at) ON "user",staff_access,staff_workspace_membership TO ${operator}`);
      await db.query(`GRANT INSERT(user_id,role,state,revision) ON staff_workspace_membership TO ${operator}`);
      await db.query(`GRANT INSERT(actor_kind,operator_role,target_user_id,action,request_id,payload_hash,resource_id,revision) ON staff_workspace_event TO ${operator}`);
      async function connect(role) {
        const client = new Client({ host: fixture.directory, port: 59438, user: role, database: 'postgres', ssl: false });
        clients.add(client); await client.connect(); return client;
      }
      async function withClient(role, work) {
        const client = await connect(role);
        try { return await work(client); } finally { await client.end(); clients.delete(client); }
      }
      async function manifest(role = operator, requestId = randomUUID()) {
        const client = await db.connect();
        try { return { version: 1, requestId, founderUserIds: [...ids], target: {
          host: fixture.directory, port: 59438, transport: 'unix', database: 'postgres', role,
          ...await inspectWorkspaceProvisioningTarget(client),
        } }; } finally { client.release(); }
      }
      async function reset(single = false) {
        await db.query('DELETE FROM staff_workspace_event'); await db.query('DELETE FROM staff_workspace_membership');
        await db.query('DELETE FROM audit_event'); await db.query('DELETE FROM staff_access');
        await db.query('DELETE FROM tax_filing_case_client_access'); await db.query('DELETE FROM tax_filing_case');
        await db.query('DELETE FROM two_factor'); await db.query('DELETE FROM "user"');
        await db.query('DELETE FROM drizzle.__drizzle_migrations');
        await db.query(`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES(repeat('a',64),1)`);
        const requestId = randomUUID();
        const bootstrap = single ? founderAuditRequestId({ version: 2, stage: 'single-initial', requestId, founderUserId: ids[0] }) : requestId;
        for (const id of ids) {
          const version = randomUUID(), recovery = randomUUID();
          await db.query(`INSERT INTO "user"(id,name,email,email_verified,two_factor_enabled,authenticator_version,
        recovery_codes_version,recovery_codes_acknowledged_version) VALUES($1,'Synthetic Founder',$2,true,true,$3,$4,$4)`,
          [id, `${id.toLowerCase()}@example.invalid`, version, recovery]);
          await db.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified) VALUES($1,$2,'SYNTHETIC','SYNTHETIC',true)`, [randomUUID(), id]);
          if (single && id !== ids[0]) continue;
          await db.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES($1,'active',true,true)`, [id]);
          await db.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
        VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [id, bootstrap]);
        }
      }
      async function state() {
        return { members: (await db.query('SELECT * FROM staff_workspace_membership ORDER BY user_id')).rows,
          events: (await db.query('SELECT * FROM staff_workspace_event ORDER BY target_user_id')).rows,
          eligibility: (await db.query('SELECT * FROM staff_access ORDER BY user_id')).rows,
          accounts: (await db.query('SELECT * FROM "user" ORDER BY id')).rows };
      }
      async function singleManifest(role = operator, founderUserId = ids[0], requestId = randomUUID()) {
        const { target } = await manifest(role);
        return { version: 2, stage: 'single-initial', requestId, founderUserId, target };
      }
      async function clientIdentityState() {
        const result = {};
        for (const table of ['user', 'account', 'session', 'two_factor', 'passkey', 'verification', 'tax_filing_case', 'tax_filing_case_client_access']) {
          result[table] = (await db.query(`SELECT * FROM public."${table}" ORDER BY 1,2`)).rows;
        }
        return result;
      }
      async function rejected(work, code) { await assert.rejects(work, error => {
        assert.equal(error.code, code, error.stack); assert.ok(!error.message.includes('postgresql://')); return true;
      }); }
      async function check(name, work, single = false) { await t.test(name, async () => { await reset(single); await work(); }); }

      await check('v2 read-only preview and single Admin grant preserve credentials/client authority and leave founder2 ungranted', async () => {
        const id = ids[0], caseId = randomUUID();
        // The unselected account is deliberately not setup-ready and receives no grant.
        await db.query('UPDATE "user" SET email_verified=false,two_factor_enabled=false WHERE id=$1', [ids[1]]);
        await db.query(`INSERT INTO account(id,account_id,provider_id,user_id,password,updated_at)
      VALUES($1,$2,'credential',$2,'SYNTHETIC-NOT-A-LOGIN-HASH',clock_timestamp())`, [randomUUID(), id]);
        await db.query(`INSERT INTO session(id,token,user_id,expires_at,updated_at)
      VALUES($1,$2,$3,clock_timestamp()+interval '1 hour',clock_timestamp())`, [randomUUID(), randomUUID(), id]);
        await db.query(`INSERT INTO tax_filing_case(id,tax_year,created_by_user_id,creation_request_id) VALUES($1,2026,$2,$3)`, [caseId, id, randomUUID()]);
        await db.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id) VALUES($1,$2,$2)`, [caseId, id]);
        const before = await state(), identity = await clientIdentityState(), input = await singleManifest();
        await withClient(preview, async client => {
          const queries = [], query = client.query.bind(client);
          client.query = (...args) => { queries.push(args[0]); return query(...args); };
          const result = await provisionWorkspaceAdmins(client, { ...input, target: { ...input.target, role: preview } });
          assert.equal(result.status, 'ready'); assert.equal(result.adminCount, 1);
          assert.match(queries[0], /READ ONLY/);
          assert.equal(queries.some(sql => /^(INSERT|UPDATE|DELETE|CREATE|ALTER|GRANT)\b/i.test(sql) || /FOR (?:NO KEY UPDATE|SHARE|UPDATE)/i.test(sql)), false);
        });
        assert.deepEqual(await state(), before);
        await withClient(operator, async client => {
          const first = await provisionWorkspaceAdmins(client, input, { mode: 'apply' });
          assert.equal(first.status, 'provisioned'); assert.equal(first.adminCount, 1); assert.equal(first.requestId, input.requestId);
          const saved = await state();
          assert.deepEqual(saved.members.map(row => [row.user_id, row.role, row.state, row.revision]), [[id, 'admin', 'active', 1]]);
          assert.equal(saved.events.length, 1); assert.equal(saved.events[0].target_user_id, id);
          assert.equal(saved.events[0].operator_role, operator);
          assert.deepEqual(saved.eligibility, before.eligibility); assert.deepEqual(await clientIdentityState(), identity);
          assert.equal(saved.members.some(row => row.user_id === ids[1]), false);
          assert.equal(saved.eligibility.some(row => row.user_id === ids[1]), false);
          assert.equal((await provisionWorkspaceAdmins(client, input, { mode: 'apply' })).status, 'already_provisioned');
          assert.deepEqual(await state(), saved); assert.deepEqual(await clientIdentityState(), identity);
        });
      }, true);

      await check('v2 refuses subsequent targets, v1 expansion and changed or revoked single membership', async () => {
        const input = await singleManifest();
        await withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' }));
        const saved = await state();
        await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, { ...input, requestId: randomUUID() }, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
        await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, { ...input, founderUserId: ids[1], requestId: randomUUID() }, { mode: 'apply' })), 'FOUNDER_EVIDENCE_REQUIRED');
        await rejected(() => withClient(operator, async client => provisionWorkspaceAdmins(client, await manifest(), { mode: 'apply' })), 'FOUNDER_EVIDENCE_REQUIRED');
        assert.deepEqual(await state(), saved);
        await db.query("UPDATE staff_workspace_membership SET state='revoked',revision=2 WHERE user_id=$1", [ids[0]]);
        const revoked = await state();
        await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
        assert.deepEqual(await state(), revoked);
      }, true);

      await check('v2 refuses truncated v1 founder history before any workspace history exists', async () => {
        await db.query('DELETE FROM audit_event WHERE subject_user_id=$1', [ids[1]]);
        await db.query('DELETE FROM staff_access WHERE user_id=$1', [ids[1]]);
        const input = await singleManifest(), before = await state();
        assert.equal(before.members.length, 0); assert.equal(before.events.length, 0);
        await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' })), 'FOUNDER_EVIDENCE_REQUIRED');
        assert.deepEqual(await state(), before);
      });

      await check('v2 cannot reinterpret truncated v1 workspace history even with valid staged founder evidence', async () => {
        const pair = await manifest();
        await withClient(operator, client => provisionWorkspaceAdmins(client, pair, { mode: 'apply' }));
        for (const [table, column] of [['staff_workspace_event', 'target_user_id'], ['staff_workspace_membership', 'user_id'],
          ['audit_event', 'subject_user_id'], ['staff_access', 'user_id']]) await db.query(`DELETE FROM ${table} WHERE ${column}=$1`, [ids[1]]);
        // Isolate the workspace-manifest hash check from the separately tested
        // retained-founder namespace check; this is deliberate fixture-only damage.
        await db.query('UPDATE audit_event SET request_id=$1 WHERE subject_user_id=$2', [founderAuditRequestId({
          version: 2, stage: 'single-initial', requestId: randomUUID(), founderUserId: ids[0],
        }), ids[0]]);
        const before = await state();
        const single = { version: 2, stage: 'single-initial', requestId: pair.requestId, founderUserId: ids[0], target: pair.target };
        await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, single, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
        assert.deepEqual(await state(), before);
      });

      await check('concurrent exact v2 requests create only one initial Admin', async () => {
        const input = await singleManifest();
        const results = await Promise.all([1, 2].map(() => withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' }))));
        assert.deepEqual(results.map(result => result.status).sort(), ['already_provisioned', 'provisioned']);
        const saved = await state(); assert.equal(saved.members.length, 1); assert.equal(saved.events.length, 1);
        assert.equal(saved.members[0].user_id, ids[0]);
      }, true);

      await check('v2 rechecks selected native security setup after an observed user-lock wait', async () => {
        const input = await singleManifest(), gate = await db.connect(), worker = await connect(operator);
        let result;
        try {
          await gate.query('BEGIN'); await gate.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [ids[0]]);
          result = provisionWorkspaceAdmins(worker, input, { mode: 'apply' }).then(value => ({ value }), error => ({ error }));
          const deadline = Date.now() + 4000; let blocked = false;
          while (!blocked && Date.now() < deadline) {
            blocked = (await db.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [gate.processID, worker.processID])).rows[0].blocked;
            if (!blocked) await delay(10);
          }
          assert.equal(blocked, true);
          await gate.query('UPDATE "user" SET recovery_codes_acknowledged_version=null WHERE id=$1', [ids[0]]);
          await gate.query('COMMIT');
        } finally { try { await gate.query('ROLLBACK'); } finally { gate.release(); } }
        assert.equal((await result).error.code, 'ACCOUNTS_NOT_READY');
        assert.equal((await state()).members.length, 0);
        await worker.end(); clients.delete(worker);
      }, true);

      await check('default preview is database read-only, SELECT-only and leaves all authority unchanged', async () => {
        const input = await manifest(preview), before = await state();
        await withClient(preview, async client => {
          const queries = [], query = client.query.bind(client);
          client.query = (...args) => { queries.push(args[0]); return query(...args); };
          assert.equal((await provisionWorkspaceAdmins(client, input)).status, 'ready');
          assert.match(queries[0], /READ ONLY/);
          assert.equal(queries.some(sql => /^(INSERT|UPDATE|DELETE|CREATE|ALTER|GRANT)\b/i.test(sql) || /FOR (?:NO KEY UPDATE|SHARE|UPDATE)/i.test(sql)), false);
        });
        assert.deepEqual(await state(), before);
      });
      await check('restricted apply creates exactly two Admins with real operator provenance and exact replay', async () => {
        const input = await manifest(), before = await state();
        await withClient(operator, async client => {
          assert.equal((await provisionWorkspaceAdmins(client, input, { mode: 'apply' })).status, 'provisioned');
          const saved = await state();
          assert.deepEqual(saved.members.map(row => [row.user_id, row.role, row.state, row.revision]), ids.map(id => [id, 'admin', 'active', 1]));
          assert.deepEqual(saved.eligibility, before.eligibility); assert.deepEqual(saved.accounts, before.accounts);
          assert.equal(saved.events.length, 2);
          assert.ok(saved.events.every(row => row.actor_kind === 'operator' && row.operator_role === operator && row.actor_user_id === null && row.actor_session_id === null));
          assert.equal((await provisionWorkspaceAdmins(client, input, { mode: 'apply' })).status, 'already_provisioned');
          assert.deepEqual(await state(), saved);
        });
        const changed = { ...input, requestId: randomUUID() };
        await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, changed, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
      });
      await check('verified setup and retained founder evidence are mandatory; email labels confer nothing', async () => {
        await db.query('UPDATE "user" SET recovery_codes_acknowledged_version=null WHERE id=$1', [ids[0]]);
        await rejected(() => withClient(operator, async client => provisionWorkspaceAdmins(client, await manifest(), { mode: 'apply' })), 'ACCOUNTS_NOT_READY');
        await db.query('UPDATE "user" SET recovery_codes_acknowledged_version=recovery_codes_version');
        await db.query('DELETE FROM audit_event WHERE subject_user_id=$1', [ids[0]]);
        await rejected(() => withClient(operator, async client => provisionWorkspaceAdmins(client, await manifest(), { mode: 'apply' })), 'FOUNDER_EVIDENCE_REQUIRED');
        assert.equal((await state()).members.length, 0);
      });
      await check('revoked/partially provisioned membership is never silently restored or repaired', async () => {
        const input = await manifest();
        await withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' }));
        await db.query("UPDATE staff_workspace_membership SET state='revoked',revision=2 WHERE user_id=$1", [ids[0]]);
        const before = await state();
        await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
        assert.deepEqual(await state(), before);
      });
      await check('schema/history/target drift and excessive operator rights are refused', async () => {
        const input = await manifest();
        await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, { ...input, target: { ...input.target, schemaFingerprint: 'b'.repeat(64) } })), 'SCHEMA_CHANGED');
        await db.query(`UPDATE drizzle.__drizzle_migrations SET hash=repeat('b',64)`);
        await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, input)), 'HISTORY_CHANGED');
        const fresh = await manifest();
        await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, { ...fresh, target: { ...fresh.target, role: preview } })), 'WRONG_TARGET');
        await db.query(`GRANT UPDATE(role) ON staff_workspace_membership TO ${operator}`);
        try { await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, fresh, { mode: 'apply' })), 'UNSAFE_PRIVILEGES'); }
        finally { await db.query(`REVOKE UPDATE(role) ON staff_workspace_membership FROM ${operator}`); }
      });
      await check('event failure rolls both Admin grants back atomically', async () => {
        await db.query(`CREATE FUNCTION fail_workspace_bootstrap() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic'; END $$`);
        await db.query(`CREATE TRIGGER fail_workspace_bootstrap BEFORE INSERT ON staff_workspace_event FOR EACH ROW EXECUTE FUNCTION fail_workspace_bootstrap()`);
        try {
          const input = await manifest();
          await rejected(() => withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' })), 'PROVISIONING_NOT_CONFIRMED');
          const saved = await state(); assert.equal(saved.members.length, 0); assert.equal(saved.events.length, 0);
        } finally { await db.query('DROP TRIGGER fail_workspace_bootstrap ON staff_workspace_event'); await db.query('DROP FUNCTION fail_workspace_bootstrap()'); }
      });
      await check('concurrent exact retries serialize to one complete provision', async () => {
        const input = await manifest();
        const results = await Promise.all([1, 2].map(() => withClient(operator, client => provisionWorkspaceAdmins(client, input, { mode: 'apply' }))));
        assert.deepEqual(results.map(result => result.status).sort(), ['already_provisioned', 'provisioned']);
        assert.equal((await state()).events.length, 2);
      });
      await check('a real Auth user-lock wait rechecks current founder eligibility before granting', async () => {
        const input = await manifest(), gate = await db.connect(), worker = await connect(operator);
        let result;
        try {
          await gate.query('BEGIN'); await gate.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [ids[0]]);
          result = provisionWorkspaceAdmins(worker, input, { mode: 'apply' }).then(value => ({ value }), error => ({ error }));
          const deadline = Date.now() + 4000; let blocked = false;
          while (!blocked && Date.now() < deadline) {
            blocked = (await db.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [gate.processID, worker.processID])).rows[0].blocked;
            if (!blocked) await delay(10);
          }
          assert.equal(blocked, true);
          await gate.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [ids[0]]);
          await gate.query('COMMIT');
        } finally { try { await gate.query('ROLLBACK'); } finally { gate.release(); } }
        assert.equal((await result).error.code, 'FOUNDER_ELIGIBILITY_CHANGED');
        assert.equal((await state()).members.length, 0);
        await worker.end(); clients.delete(worker);
      });
    });
  });

  describe('Runtime profile definitions', () => {
    const role = 'fixture_workspace_runtime';
    const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

    test('workspace grants are explicit and preserve both existing profile modes byte for byte', () => {
      // Preserve the released default and optional cancellation contracts, including
      // SQL order. A workspace upgrade must opt in after its schema is available.
      for (const [options, profileHash, grantsHash] of [
        [{}, '19121e3d91b3f3654639502556847ba6484a940c4606b648ba390ce1277b683b',
          'e1b138d542cc0122e6d377a6a77dbd6fa642a4747a5aecccf676bed310441fa7'],
        [{ pendingSetupCancellation: true }, '53a7e21a20565cb271a595e2be858cad4b0d609fc740d93526998377ecbf83e9',
          '324640591d5610734f687ebccf19039b4a9439675dc31f1ddfa0a021a53502cc'],
      ]) {
        assert.equal(digest(getNeonRuntimeProfile(options)), profileHash);
        assert.equal(digest(buildNeonRuntimeGrantStatements(role, options)), grantsHash);
        assert.deepEqual(getNeonRuntimeProfile({ ...options, staffWorkspace: false }), getNeonRuntimeProfile(options));
      }
      for (const options of [{ staffWorkspace: 'true' }, { staffWorkspace: 1 }, { unknown: true }]) {
        assert.throws(() => getNeonRuntimeProfile(options), /INVALID_RUNTIME_PROFILE_OPTIONS/);
      }
      const baseline = getNeonRuntimeProfile(), enabled = getNeonRuntimeProfile({ staffWorkspace: true });
      assert.equal(enabled.version, 2);
      assert.equal(enabled.tables.length, 19);
      for (const row of baseline.tables.filter(row => row.table !== 'staff_access')) {
        assert.deepEqual(enabled.tables.find(value => value.table === row.table), row);
      }
      assert.throws(() => enabled.tables.find(row => row.table === 'staff_workspace_event').insert.push('operator_role'), TypeError);
      const optional = getNeonRuntimeProfile({ staffWorkspace: true, pendingSetupCancellation: true });
      assert.deepEqual(optional.tables.filter(row => row.table !== 'two_factor'), enabled.tables.filter(row => row.table !== 'two_factor'));
      assert.equal(optional.tables.find(row => row.table === 'two_factor').delete, true);
    });
  });

  describe('Runtime profile', () => {
    const role = 'fixture_workspace_runtime';
    test('workspace runtime grants permit current services and deny authority/provenance changes', { timeout: 180_000 }, async t => {
      const fixture = await createStaffWorkspaceFixture(), owner = fixture.pool;
      let seedRuntime, runtime, pool;
      t.after(async () => {
        runtime?.close(); seedRuntime?.close();
        try { await pool?.end(); }
        finally { await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); }
      });
      seedRuntime = await createStaffWorkspaceRuntime(owner);
      async function person(admin = false) {
        const value = await seedRuntime.seed({ emailVerified: true });
        const authenticator = randomUUID(), recovery = randomUUID();
        await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
      recovery_codes_acknowledged_version=$3 WHERE id=$1`, [value.userId, authenticator, recovery]);
        await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'SYNTHETIC','SYNTHETIC',true)`, [randomUUID(), value.userId]);
        await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$2 WHERE id=$1`, [value.sessionId, authenticator]);
        if (admin) {
          await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,'admin','active')`, [value.userId]);
          await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support)
        VALUES($1,'active',true,true)`, [value.userId]);
          await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
        VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
        }
        value.email = (await owner.query('SELECT email FROM "user" WHERE id=$1', [value.userId])).rows[0].email;
        return value;
      }
      const adminA = await person(true), adminB = await person(true), recipient = await person(), unused = await person();
      await owner.query('REVOKE ALL ON DATABASE postgres FROM PUBLIC');
      await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
      await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
      await owner.query(`GRANT CONNECT ON DATABASE postgres TO ${role}`);
      for (const statement of buildNeonRuntimeGrantStatements(role, { staffWorkspace: true })) await owner.query(statement);
      await grantApprovalRead(owner, role);
      pool = new Pool({ ...owner.options, user: role, max: 3 });
      runtime = await createStaffWorkspaceRuntime(pool, { fixtureOwnerPool: owner });
      const services = runtime.createStaffWorkspaceServices();
      t.diagnostic('Fresh restricted login; saved workspace draft over isolated socket-only schema; synthetic native cookies/factor facts; no existing target or mail.');

      await t.test('effective privileges match every current column without blanket workspace INSERT/UPDATE', async () => {
        for (const table of getNeonRuntimeProfile({ staffWorkspace: true }).tables) {
          const relation = `public."${table.table}"`;
          const { rows } = await pool.query(`SELECT a.attname AS name,
        has_column_privilege(current_user,c.oid,a.attnum,'INSERT') AS insert,
        has_column_privilege(current_user,c.oid,a.attnum,'UPDATE') AS update
        FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
        WHERE c.oid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped`, [relation]);
          assert.ok(rows.length);
          for (const row of rows) assert.deepEqual(row, { name: row.name,
            insert: table.insert === true || Array.isArray(table.insert) && table.insert.includes(row.name),
            update: table.update.includes(row.name) }, `${table.table}.${row.name}`);
          if (Array.isArray(table.insert)) {
            const { rows: [rights] } = await pool.query(`SELECT
          has_table_privilege(current_user,$1,'INSERT') AS insert,
          has_table_privilege(current_user,$1,'UPDATE') AS update,
          has_table_privilege(current_user,$1,'DELETE') AS delete,
          has_table_privilege(current_user,$1,'TRUNCATE') AS truncate`, [relation]);
            assert.deepEqual(rights, { insert: false, update: false, delete: false, truncate: false });
          }
        }
      });

      await t.test('actual invitation/resend/cancel/accept/revoke services use only rendered rights', async () => {
        const first = await services.invite(adminA.headers, { email: unused.email, requestId: randomUUID() });
        const resent = await services.resendInvitation(adminA.headers, {
          invitationId: first.invitation.id, expectedRevision: 1, requestId: randomUUID() });
        assert.equal(resent.invitation.revision, 2);
        assert.equal((await services.cancelInvitation(adminA.headers, {
          invitationId: first.invitation.id, expectedRevision: 2, requestId: randomUUID() })).state, 'cancelled');
        const issue = await services.invite(adminA.headers, {
          email: recipient.email, canHandleCaseConversations: true, requestId: randomUUID() });
        assert.equal((await services.acceptInvitation(recipient.headers, {
          token: issue.delivery.token, requestId: randomUUID() })).role, 'staff');
        assert.equal((await services.admission(recipient.headers)).capabilities.caseConversations, true);
        assert.deepEqual((await owner.query('SELECT role,state FROM staff_workspace_membership WHERE user_id=$1', [recipient.userId])).rows[0],
          { role: 'staff', state: 'active' });
        await services.revokeStaff(adminA.headers, {
          targetUserId: recipient.userId, expectedRevision: 1, requestId: randomUUID(), reason: 'Synthetic revocation' });
        const again = await services.invite(adminA.headers, { email: recipient.email, requestId: randomUUID() });
        await services.acceptInvitation(recipient.headers, { token: again.delivery.token, requestId: randomUUID() });
        assert.deepEqual((await owner.query('SELECT can_handle_support,can_manage_support FROM staff_access WHERE user_id=$1', [recipient.userId])).rows[0],
          { can_handle_support: false, can_manage_support: false });
      });

      await t.test('actual Admin request/response lifecycle preserves management flags on suspension', async () => {
        const request = () => services.requestAdminRemoval(adminA.headers, {
          targetUserId: adminB.userId, expectedRevision: 1, requestId: randomUUID(), reason: 'Synthetic removal request' });
        const rejected = await request();
        assert.equal((await services.respondToAdminRemoval(adminB.headers, {
          removalRequestId: rejected.id, expectedRevision: 1, consent: false, requestId: randomUUID() })).state, 'rejected');
        const accepted = await request();
        assert.equal((await services.respondToAdminRemoval(adminB.headers, {
          removalRequestId: accepted.id, expectedRevision: 1, consent: true, requestId: randomUUID() })).state, 'accepted');
        assert.deepEqual((await owner.query('SELECT status,can_manage_support FROM staff_access WHERE user_id=$1', [adminB.userId])).rows[0],
          { status: 'suspended', can_manage_support: true });
      });

      await t.test('role, operator provenance, immutable invitation fields and Auth identity remain denied', async () => {
        for (const statement of [
          "UPDATE staff_workspace_membership SET role='admin' WHERE false",
          "INSERT INTO staff_workspace_membership(user_id,role,state) VALUES('forged','admin','active')",
          'UPDATE staff_workspace_event SET action=action WHERE false',
          "INSERT INTO staff_workspace_event(actor_kind,operator_role,target_user_id,action,request_id,payload_hash,resource_id,revision) VALUES('operator','forged','forged','workspace.bootstrapped',gen_random_uuid(),repeat('a',64),'forged',1)",
          'UPDATE staff_workspace_invitation SET email=email WHERE false',
          'UPDATE staff_workspace_invitation SET invited_by_user_id=invited_by_user_id WHERE false',
          'UPDATE staff_workspace_invitation SET can_handle_case_conversations=can_handle_case_conversations WHERE false',
          'UPDATE staff_workspace_admin_removal SET target_user_id=target_user_id WHERE false',
          'UPDATE staff_access SET can_manage_support=true WHERE false',
          "INSERT INTO staff_access(user_id,can_manage_support) VALUES('forged',true)",
          'UPDATE "user" SET email=email WHERE false', 'UPDATE account SET password=password WHERE false',
          'DELETE FROM staff_workspace_event WHERE false', 'CREATE TABLE forbidden_workspace_profile(id integer)',
        ]) await assert.rejects(pool.query(statement), error => error.code === '42501', statement);
      });

      await t.test('missing event write permission aborts the actual invitation transaction', async () => {
        await owner.query(`REVOKE INSERT(actor_session_id) ON staff_workspace_event FROM ${role}`);
        try {
          await assert.rejects(services.invite(adminA.headers, { email: unused.email, requestId: randomUUID() }),
            error => error.body?.code === 'WORKSPACE_UNAVAILABLE');
          assert.equal((await owner.query("SELECT count(*)::int AS n FROM staff_workspace_invitation WHERE email=$1 AND state='pending'", [unused.email])).rows[0].n, 0);
        } finally { await owner.query(`GRANT INSERT(actor_session_id) ON staff_workspace_event TO ${role}`); }
      });
    });
  });
}

async function runStaffWorkspaceHttpChecks() {
  describe('Staff mounted HTTP routes', async () => {
    const app = fileURLToPath(new URL('../../', import.meta.url));
    const requireApp = createRequire(path.join(app, 'package.json'));
    const ts = requireApp('typescript');
    const { APIError, isAPIError } = await import(pathToFileURL(requireApp.resolve('better-auth/api')));
    const { AbortController, Headers, Request } = globalThis;
    const methods = ['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'];
    const paths = { workspace: '/api/staff-workspace', status: '/api/staff-workspace/session/status',
      activity: '/api/staff-workspace/session/activity', lock: '/api/staff-workspace/session/lock' };
    const signInId = 'a1111111-1111-4111-8111-111111111111';
    const revision = 'b2222222-2222-4222-8222-222222222222';
    const token = 'synthetic-private-invitation-token'.padEnd(43, 'x');
    const profiles = {
      local: { origin: 'http://localhost:3000', transport: 'http://localhost:3000', environment: {
        NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: 'http://localhost:3000',
      }, forwarding: {} },
      ngrok: { origin: 'https://nondistortive-aleah-unsafely.ngrok-free.dev', transport: 'https://localhost:3000', environment: {
        NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true', BETTER_AUTH_URL: 'https://nondistortive-aleah-unsafely.ngrok-free.dev',
        JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: 'http://localhost:3000',
      }, forwarding: { 'x-forwarded-host': 'nondistortive-aleah-unsafely.ngrok-free.dev', 'x-forwarded-proto': 'https',
        'x-forwarded-port': '3000', 'x-forwarded-for': '2001:db8::8' } },
      deployed: { origin: 'https://jambofinance.com', transport: 'http://0.0.0.0:3000', environment: {
        NODE_ENV: 'production', BETTER_AUTH_URL: 'https://jambofinance.com', HOSTNAME: '0.0.0.0', PORT: '3000',
      }, forwarding: { 'x-forwarded-host': 'jambofinance.com', 'x-forwarded-proto': 'https',
        'x-forwarded-port': '443', 'x-forwarded-for': '203.0.113.8', 'x-real-ip': '203.0.113.8' } },
    };
    const filenames = ['src/configuration/authentication-access.ts', 'src/server/staff-workspace/transport.ts',
      'src/server/staff-workspace/http-handler.ts', 'src/server/staff-session/http-handler.ts',
      'src/server/authentication/session-policy-handler.ts',
      ...Object.values(paths).map(value => `src/app${value}/route.ts`)];
    const sources = Object.fromEntries(await Promise.all(filenames.map(async name => [name,
      ts.transpileModule(await readFile(path.join(app, name), 'utf8'), { compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      } }).outputText,
    ])));
    function evaluate(name, environment, require) {
      const loaded = { exports: {} };
      new Function('module', 'exports', 'process', 'require', sources[name])(
        loaded, loaded.exports, { env: environment }, require);
      return loaded.exports;
    }

    // Actual route entries, public configuration, transport and HTTP facades run.
    // Native session, domain services and email delivery are in-memory substitutes;
    // no real Auth instance, environment file, database or mail provider is opened.
    function fixture(profile = 'local', options = {}) {
      const configuration = { ...profiles[profile].environment, ...options.environment };
      for (const name of ['DATABASE_URL', 'BETTER_AUTH_SECRET', 'AWS_PROFILE', 'AWS_REGION']) {
        Object.defineProperty(configuration, name, { get() { return assert.fail(`${name} is not a transport admission input`); } });
      }
      const state = { imports: [], delivered: [], calls: [], emails: [], sessionOptions: [] };
      const call = name => async (headers, input) => {
        state.calls.push({ name, cookie: headers.get('cookie'), input });
        if (options.serviceError) throw options.serviceError;
        if (name === 'invite' || name === 'resendInvitation') return {
          invitation: { id: signInId, email: 'staff@example.invalid', state: 'pending', revision: 1 },
          replayed: options.replayed === true,
          delivery: options.replayed ? null : { token, email: 'staff@example.invalid', invitationId: signInId,
            expiresAt: '2026-11-10T12:00:00.000Z' },
        };
        return { saved: name };
      };
      const service = Object.fromEntries(['admission', 'entry', 'overview', 'summary', 'listCaseStaffNotices', 'listMembers', 'listInvitations', 'invite', 'resendInvitation',
        'cancelInvitation', 'invitationStatus', 'acceptInvitation', 'revokeStaff', 'listAdminRemovalRequests', 'requestAdminRemoval',
        'respondToAdminRemoval'].map(name => [name, call(name)]));
      const workspace = evaluate('src/server/staff-workspace/http-handler.ts', configuration, name => {
        if (name === 'server-only') return {};
        if (name === 'better-auth/api') return { isAPIError };
        if (name === './services') return { createStaffWorkspaceServices: () => service };
        assert.fail(`Unexpected workspace HTTP dependency ${name}`);
      });
      const native = Object.fromEntries(['readSessionPolicyStatus', 'recordSessionActivity', 'lockCurrentSignIn']
        .map(name => [name, call(name)]));
      const sessionTransport = evaluate('src/server/authentication/session-policy-handler.ts', configuration, name => {
        if (name === 'server-only') return {};
        if (name === 'better-auth/api') return { isAPIError };
        assert.fail(`Unexpected session transport dependency ${name}`);
      });
      const session = evaluate('src/server/staff-session/http-handler.ts', configuration, name => {
        if (name === 'server-only') return {};
        if (name === 'better-auth/api') return { isAPIError };
        if (name === '../authentication/session-access') return native;
        if (name === '../authentication/session-policy-handler') return sessionTransport;
        assert.fail(`Unexpected session HTTP dependency ${name}`);
      });
      const boundary = evaluate('src/configuration/authentication-access.ts', configuration, name => {
        assert.equal(name, 'node:net'); return { isIP };
      });
      const assertStaff = async headers => {
        state.calls.push({ name: 'assertCurrentWorkspaceStaff', cookie: headers.get('cookie') });
        if (options.authorizeError) throw options.authorizeError;
      };
      const transport = evaluate('src/server/staff-workspace/transport.ts', configuration, name => {
        if (name === 'server-only') return {};
        if (name === '@/configuration/authentication-access') return boundary;
        state.imports.push(name);
        if (options.importError) throw options.importError;
        if (name === './invitation-email') return { async deliverStaffInvitation(delivery, locale, origin) {
          state.emails.push({ delivery, locale, origin });
          if (options.deliveryError) throw options.deliveryError;
        } };
        if (name === './access') return { assertCurrentWorkspaceStaff: assertStaff };
        if (name === './http-handler') return { createStaffWorkspaceRequestHandler(settings) {
          assert.equal(settings.origin, profiles[profile].origin);
          assert.equal(typeof settings.deliverInvitation, 'function');
          if (options.factoryError) throw options.factoryError;
          const handle = workspace.createStaffWorkspaceRequestHandler(settings);
          return request => { state.delivered.push(request); return handle(request); };
        } };
        if (name === '../staff-session/http-handler') return { createStaffSessionRequestHandler(settings) {
          assert.equal(settings.origin, profiles[profile].origin);
          assert.equal(settings.assertStaff, assertStaff);
          assert.deepEqual(settings.paths, { status: paths.status, activity: paths.activity, lock: paths.lock });
          state.sessionOptions.push(settings);
          if (options.factoryError) throw options.factoryError;
          const handle = session.createStaffSessionRequestHandler(settings);
          return request => { state.delivered.push(request); return handle(request); };
        } };
        assert.fail(`Unexpected private transport dependency ${name}`);
      });
      const entries = Object.fromEntries(Object.entries(paths).map(([name, value]) => [name,
        evaluate(`src/app${value}/route.ts`, configuration, dependency => {
          assert.equal(dependency, '@/server/staff-workspace/transport'); return transport;
        }),
      ]));
      return { entries, state };
    }
    function request(profile = 'local', surface = 'workspace', options = {}) {
      const p = profiles[profile], method = options.method ?? (surface === 'status' ? 'GET' : 'POST');
      const headers = new Headers({ host: new URL(p.origin).host, origin: p.origin,
        'sec-fetch-site': 'same-origin', 'content-type': 'application/json', cookie: 'synthetic-native-cookie=opaque',
        ...p.forwarding, ...options.headers });
      for (const name of options.omit ?? []) headers.delete(name);
      const body = options.body ?? (surface === 'workspace' ? { operation: 'listMembers', input: { limit: 25 } }
        : surface === 'activity' ? { signInId, revision } : { signInId });
      return new Request(options.url ?? p.transport + (options.pathname ?? paths[surface]), {
        method, headers, signal: options.signal,
        ...(['GET', 'HEAD'].includes(method) ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      });
    }
    function privateResponse(response) {
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
    for (const profile of Object.keys(profiles)) {
      test(`${profile}: Members entry reaches the current Staff handler privately`, async () => {
        const f = fixture(profile), input = { members: true };
        const response = await f.entries.workspace.POST(request(profile, 'workspace', { body: { operation: 'entry', input } }));
        assert.equal(response.status, 200); privateResponse(response);
        assert.deepEqual(f.state.calls, [{ name: 'entry', cookie: 'synthetic-native-cookie=opaque', input }]);
      });
      test(`${profile}: actual workspace entry dispatches domain operations without a production-only closure`, async () => {
        for (const operation of ['admission', 'entry', 'overview', 'summary', 'listCaseStaffNotices', 'listMembers', 'listInvitations', 'cancelInvitation', 'invitationStatus', 'acceptInvitation',
          'revokeStaff', 'listAdminRemovalRequests', 'requestAdminRemoval', 'respondToAdminRemoval']) {
          const f = fixture(profile), input = ['admission', 'entry', 'overview', 'summary'].includes(operation) ? {}
            : operation === 'invitationStatus' ? { token } : operation === 'listCaseStaffNotices'
              ? { limit: 10, afterId: signInId } : { requestId: signInId };
          const response = await f.entries.workspace.POST(request(profile, 'workspace', { body: { operation, input } }));
          assert.equal(response.status, 200); assert.deepEqual(await response.json(), { data: { saved: operation } });
          assert.deepEqual(f.state.calls, [{ name: operation, cookie: 'synthetic-native-cookie=opaque', input }]);
          assert.equal(f.state.delivered[0].url, profiles[profile].origin + paths.workspace);
          assert.equal(f.entries.workspace.runtime, 'nodejs'); assert.equal(f.entries.workspace.dynamic, 'force-dynamic');
          assert.ok(!f.state.imports.includes('./invitation-email'));
          privateResponse(response);
        }
      });
      test(`${profile}: invitation delivery remains a server callback and raw tokens never enter HTTP DTOs`, async () => {
        for (const operation of ['invite', 'resendInvitation']) {
          const f = fixture(profile);
          const response = await f.entries.workspace.POST(request(profile, 'workspace', {
            headers: { 'x-jambo-finance-locale': 'sw' }, body: { operation, input: {} },
          }));
          assert.equal(response.status, 200);
          const value = await response.json();
          assert.equal(value.data.deliveryState, 'submitted'); assert.equal('delivery' in value.data, false);
          assert.equal(f.state.emails.length, 1); assert.equal(f.state.emails[0].delivery.token, token);
          assert.equal(f.state.emails[0].origin, profiles[profile].origin); assert.equal(f.state.emails[0].locale, 'sw');
          assert.doesNotMatch(JSON.stringify(value), new RegExp(token)); privateResponse(response);
        }
      });
      test(`${profile}: session entries pass explicit paths and current workspace eligibility to native facade`, async () => {
        for (const [surface, nativeName] of [['status', 'readSessionPolicyStatus'], ['activity', 'recordSessionActivity'], ['lock', 'lockCurrentSignIn']]) {
          const f = fixture(profile), method = surface === 'status' ? 'GET' : 'POST';
          const response = await f.entries[surface][method](request(profile, surface,
            surface === 'status' ? { omit: ['origin'] } : {}));
          assert.equal(response.status, 200); assert.deepEqual(await response.json(), { saved: nativeName });
          assert.deepEqual(f.state.calls.map(row => row.name), ['assertCurrentWorkspaceStaff', nativeName]);
          assert.ok(f.state.calls.every(row => row.cookie === 'synthetic-native-cookie=opaque'));
          assert.equal(f.state.sessionOptions.length, 1);
          assert.equal(f.state.delivered[0].url, profiles[profile].origin + paths[surface]);
          assert.equal(f.entries[surface].runtime, 'nodejs'); assert.equal(f.entries[surface].dynamic, 'force-dynamic');
          privateResponse(response);
        }
      });
      test(`${profile}: unsupported methods and ambiguous URLs close before private imports or body reads`, async () => {
        for (const surface of Object.keys(paths)) {
          const permitted = surface === 'status' ? 'GET' : 'POST', f = fixture(profile);
          for (const method of methods.filter(value => value !== permitted)) {
            const input = request(profile, surface, { method });
            assert.equal((await f.entries[surface][method](input)).status, 404); assert.equal(input.bodyUsed, false);
          }
          for (const pathname of ['/api/staff-workspace/unknown', paths[surface] + '/', paths[surface] + '?role=admin', paths[surface] + '#private']) {
            const input = request(profile, surface, { pathname });
            const response = await f.entries[surface][permitted](input);
            assert.equal(response.status, 404); assert.equal(input.bodyUsed, false); privateResponse(response);
          }
          assert.deepEqual(f.state.imports, []); assert.deepEqual(f.state.calls, []);
        }
      });
      test(`${profile}: foreign Host/Origin/Fetch Metadata is rejected before private imports`, async () => {
        for (const surface of ['workspace', 'status']) for (const headers of [{ host: 'foreign.invalid' }, { origin: 'null' },
          { origin: 'https://foreign.invalid' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'none' }]) {
          const f = fixture(profile), input = request(profile, surface, { headers });
          const response = await f.entries[surface][surface === 'status' ? 'GET' : 'POST'](input);
          assert.equal(response.status, 404); assert.equal(input.bodyUsed, false);
          assert.deepEqual(f.state.imports, []); assert.deepEqual(f.state.calls, []);
        }
        const f = fixture(profile), input = request(profile, 'workspace', { omit: ['origin'] });
        assert.equal((await f.entries.workspace.POST(input)).status, 404); assert.deepEqual(f.state.imports, []);
      });
    }

    test('malformed proxy forwarding and invalid instance configuration stay closed without private settings', async () => {
      for (const [profile, headers] of [['local', { 'x-forwarded-for': '203.0.113.8' }],
        ['ngrok', { 'x-forwarded-host': 'foreign.ngrok-free.dev' }], ['ngrok', { 'x-forwarded-port': '443' }],
        ['deployed', { 'x-forwarded-for': '203.0.113.8,203.0.113.9' }], ['deployed', { 'x-real-ip': '203.0.113.9' }],
        ['deployed', { forwarded: 'host=jambofinance.com' }]]) {
        const f = fixture(profile), input = request(profile, 'workspace', { headers });
        assert.equal((await f.entries.workspace.POST(input)).status, 404); assert.equal(input.bodyUsed, false);
        assert.deepEqual(f.state.imports, []);
      }
      for (const [profile, environment] of [['local', { BETTER_AUTH_URL: undefined }], ['local', { JAMBO_LOCAL_AUTH_ENABLED: 'false' }],
        ['ngrok', { JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN: undefined }], ['deployed', { PORT: 'invalid' }],
        ['deployed', { BETTER_AUTH_URL: 'http://jambofinance.com' }]]) {
        const f = fixture(profile, { environment }), input = request(profile);
        assert.equal((await f.entries.workspace.POST(input)).status, 404); assert.equal(input.bodyUsed, false);
        assert.deepEqual(f.state.imports, []);
      }
    });
    test('normalization preserves cookies, locale, JSON and linked abort without changing caller URL', async () => {
      for (const profile of ['ngrok', 'deployed']) {
        const f = fixture(profile), abort = new AbortController(), input = request(profile, 'workspace', {
          signal: abort.signal, headers: { 'x-jambo-finance-locale': 'sw' }, body: { operation: 'revokeStaff', input: { reason: 'Synthetic reason' } },
        });
        const original = input.url, response = await f.entries.workspace.POST(input);
        assert.equal(response.status, 200); assert.equal(input.url, original);
        assert.equal(f.state.delivered[0].headers.get('x-jambo-finance-locale'), 'sw');
        assert.equal(f.state.delivered[0].signal.aborted, false); abort.abort();
        assert.equal(f.state.delivered[0].signal.aborted, true); assert.equal(f.state.calls.at(-1).input.reason, 'Synthetic reason');
        assert.doesNotMatch(JSON.stringify(await response.json()), /opaque|private-invitation-token/);
      }
    });
    test('email failure is separate from saved invitation and replay never resends private material', async () => {
      for (const options of [{ deliveryError: new Error('private SES diagnostics') }, { replayed: true }]) {
        const f = fixture('deployed', options), response = await f.entries.workspace.POST(request('deployed', 'workspace', {
          body: { operation: 'invite', input: {} },
        }));
        assert.equal(response.status, 200); const value = await response.json();
        assert.equal(value.data.deliveryState, options.replayed ? 'replayed' : 'failed');
        assert.equal(f.state.emails.length, options.replayed ? 0 : 1);
        assert.doesNotMatch(JSON.stringify(value), /private SES|synthetic-private-invitation-token/);
      }
    });
    test('session eligibility denial runs before any native session operation', async () => {
      const f = fixture('deployed', { authorizeError: new APIError('FORBIDDEN', { code: 'PRIVATE_WORKSPACE' }) });
      const response = await f.entries.status.GET(request('deployed', 'status'));
      assert.equal(response.status, 403); assert.deepEqual(await response.json(), { code: 'FORBIDDEN' });
      assert.deepEqual(f.state.calls.map(row => row.name), ['assertCurrentWorkspaceStaff']); privateResponse(response);
    });
    test('malformed workspace/session payloads do not reach identity or domain services', async () => {
      for (const surface of ['workspace', 'activity']) for (const [options, status] of [
        [{ body: 'not-json' }, 400], [{ body: '[]' }, 400], [{ headers: { 'content-type': 'text/plain' } }, 415],
        [{ headers: { 'content-encoding': 'gzip' } }, 415], [{ headers: { 'content-length': '8193' } }, 413],
        [{ body: surface === 'workspace' ? { operation: 'admission', input: {}, actorUserId: 'forged' }
          : { signInId, revision, role: 'admin' } }, 400],
      ]) {
        const f = fixture(), response = await f.entries[surface].POST(request('local', surface, options));
        assert.equal(response.status, status); assert.deepEqual(f.state.calls, []); privateResponse(response);
      }
      for (const body of [
        { operation: 'listCaseStaffNotices', input: {}, actorUserId: 'forged' },
        { operation: 'listCaseStaffNotices', input: [], viewerSessionId: 'forged' },
        { operation: 'listCaseStaffNotices', input: null },
      ]) {
        const f = fixture(), response = await f.entries.workspace.POST(request('local', 'workspace', { body }));
        assert.equal(response.status, 400); assert.deepEqual(f.state.calls, []); privateResponse(response);
      }
    });
    test('private import/factory and unhandled service failures return fixed unavailable responses', async () => {
      for (const surface of ['workspace', 'status']) for (const option of ['importError', 'factoryError', 'serviceError']) {
        const f = fixture('deployed', { [option]: new Error('private credentials and SQL') });
        const response = await f.entries[surface][surface === 'status' ? 'GET' : 'POST'](request('deployed', surface));
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { code: surface === 'status' && option === 'serviceError'
          ? 'SESSION_POLICY_UNAVAILABLE' : 'WORKSPACE_UNAVAILABLE' });
        privateResponse(response);
      }
    });
  });
}

async function runStaffSessionRequestChecks() {
  describe('Staff session request', async () => {
    const require = createRequire(import.meta.url);
    const ts = require('typescript');
    const { APIError, isAPIError } = await import(pathToFileURL(require.resolve('better-auth/api')));
    const source = await readFile(new URL('../../src/server/staff-session/http-handler.ts', import.meta.url), 'utf8');
    const compiled = ts.transpileModule(source, { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    } }).outputText;
    const transportSource = ts.transpileModule(await readFile(new URL('../../src/server/authentication/session-policy-handler.ts', import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const { Headers, Request, Response, ReadableStream, TextDecoder, TextEncoder,
      Uint8Array, AbortController, setTimeout, clearTimeout } = globalThis;
    const origin = 'http://localhost:59000';
    const intent = { signInId: randomUUID(), revision: randomUUID() };

    function fixture({ authorize, service } = {}) {
      const calls = [];
      const dto = { state: 'active', policy: 'staff', reason: null, signInId: intent.signInId,
        revision: intent.revision, serverNow: '2026-11-08T04:00:00.000Z',
        warningAt: '2026-11-08T04:04:00.000Z', idleExpiresAt: '2026-11-08T04:05:00.000Z',
        absoluteExpiresAt: '2026-11-08T12:00:00.000Z' };
      const operations = Object.fromEntries(['readSessionPolicyStatus', 'recordSessionActivity', 'lockCurrentSignIn']
        .map(name => [name, async (headers, input) => {
          calls.push({ name, cookie: headers.get('cookie'), input });
          return service ? service(name, input) : dto;
        }]));
      const dependencies = { 'server-only': {}, 'better-auth/api': { isAPIError },
        '../authentication/session-access': operations };
      const transport = { exports: {} };
      new Function('module', 'exports', 'require', transportSource)(transport, transport.exports, name => {
        assert(Object.hasOwn(dependencies, name), `Unexpected transport import ${name}`);
        return dependencies[name];
      });
      dependencies['../authentication/session-policy-handler'] = transport.exports;
      const loadedModule = { exports: {} };
      const load = name => { assert.ok(Object.hasOwn(dependencies, name), `Unexpected import ${name}`); return dependencies[name]; };
      new Function('module', 'exports', 'require', 'Response', 'Headers', 'TextDecoder', 'Uint8Array',
        'setTimeout', 'clearTimeout', compiled)(loadedModule, loadedModule.exports, load, Response, Headers, TextDecoder,
        Uint8Array, setTimeout, clearTimeout);
      const create = loadedModule.exports.createStaffSessionRequestHandler;
      const handle = create({ origin, async assertStaff(headers) {
        calls.push({ name: 'authorize', cookie: headers.get('cookie') });
        if (authorize) await authorize();
      } });
      return { calls, dto, create, handle };
    }
    function request({ action = 'status', method = action === 'status' ? 'GET' : 'POST', body = intent,
      headers: extra = {}, omit = [], url = `${origin}/api/session-policy/${action}`, signal } = {}) {
      const headers = new Headers({ host: new URL(url).host, origin,
        'content-type': 'application/json', cookie: 'synthetic-native-cookie=private', ...extra });
      for (const name of omit) headers.delete(name);
      return new Request(url, { method, headers, signal, ...(['GET', 'HEAD'].includes(method) ? {}
        : { body: typeof body === 'object' && !(body instanceof Uint8Array) ? JSON.stringify(body) : body }) });
    }
    function privateResponse(result) {
      assert.equal(result.headers.get('cache-control'), 'private, no-store');
      assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(result.headers.get('vary'), 'Cookie, Origin, Sec-Fetch-Site');
      assert.equal(result.headers.get('access-control-allow-origin'), null);
    }

    test('staff session transport requires a fixed exact origin and application staff authorizer', () => {
      const { create } = fixture();
      assert.throws(() => create({ origin }));
      for (const value of [origin + '/', origin + '/path', 'file:///tmp', origin + '?test']) {
        assert.throws(() => create({ origin: value, assertStaff: async () => {} }));
      }
    });
    test('each exact action authorizes current staff and passes only its native cookie and bounded intent', async () => {
      for (const [action, name, body] of [['status', 'readSessionPolicyStatus', undefined],
        ['activity', 'recordSessionActivity', intent], ['lock', 'lockCurrentSignIn', { signInId: intent.signInId }]]) {
        const f = fixture(); const result = await f.handle(request({ action, body }));
        assert.equal(result.status, 200); assert.deepEqual(await result.json(), f.dto); privateResponse(result);
        assert.deepEqual(f.calls, [{ name: 'authorize', cookie: 'synthetic-native-cookie=private' },
          { name, cookie: 'synthetic-native-cookie=private', input: body }]);
      }
    });
    test('same-origin browser GET works without Origin only with same-origin Fetch Metadata', async () => {
      const f = fixture();
      assert.equal((await f.handle(request({ omit: ['origin'], headers: { 'sec-fetch-site': 'same-origin' } }))).status, 200);
      const denied = fixture(); assert.equal((await denied.handle(request({ omit: ['origin'] }))).status, 403);
      assert.deepEqual(denied.calls, []);
    });
    test('foreign/missing/null origins, wrong Host, cross-site metadata and ambiguous URLs deny before authorization', async () => {
      for (const attempt of [{ headers: { origin: 'null' } }, { headers: { origin: 'https://foreign.invalid' } },
        { headers: { host: 'foreign.invalid' } }, { headers: { 'sec-fetch-site': 'cross-site' } },
        { url: 'http://foreign.invalid/api/session-policy/status' }, { action: 'activity', omit: ['origin'] }]) {
        const f = fixture(); const result = await f.handle(request(attempt));
        assert.equal(result.status, 403); assert.deepEqual(f.calls, []); privateResponse(result);
      }
      for (const suffix of ['?role=founder', '#fragment']) {
        const f = fixture(); assert.equal((await f.handle(request({ url: `${origin}/api/session-policy/status${suffix}` }))).status, 400);
        assert.deepEqual(f.calls, []);
      }
    });
    test('unknown routes, wrong methods, form content and encoded bodies cannot dispatch', async () => {
      for (const [attempt, status] of [[{ action: 'unknown' }, 404], [{ method: 'POST' }, 405],
        [{ action: 'activity', method: 'GET' }, 405], [{ action: 'activity', headers: { 'content-type': 'text/plain' } }, 415],
        [{ action: 'activity', headers: { 'content-encoding': 'gzip' } }, 415]]) {
        const f = fixture(); assert.equal((await f.handle(request(attempt))).status, status); assert.deepEqual(f.calls, []);
      }
    });
    test('role, timestamp, group and proof substitutions or malformed bodies never reach policy services', async () => {
      for (const body of [null, [], {}, { ...intent, role: 'founder' }, { ...intent, now: Date.now() },
        { ...intent, mfaVerified: true }, { signInId: 'not-a-group', revision: intent.revision },
        { ...intent, revision: 1 }, 'not-json', new Uint8Array([0xc3, 0x28]), { padding: 'x'.repeat(2000) }]) {
        const f = fixture(); assert.equal((await f.handle(request({ action: 'activity', body }))).status, 400);
        assert.deepEqual(f.calls, []);
      }
      const f = fixture(); assert.equal((await f.handle(request({ action: 'lock', body: intent }))).status, 400);
      assert.deepEqual(f.calls, []);
    });
    test('declared oversized and invalid lengths fail independently of streamed body size', async () => {
      for (const length of ['-1', 'invalid', '1025', '999999999999999999999999']) {
        const f = fixture(); assert.equal((await f.handle(request({ action: 'activity', headers: { 'content-length': length } }))).status, 413);
        assert.deepEqual(f.calls, []);
      }
    });
    test('staff denial and policy failures retain only fixed codes, never private errors', async () => {
      for (const [error, status, code] of [[new APIError('UNAUTHORIZED', { code: 'PRIVATE_SECRET' }), 401, 'SESSION_REQUIRED'],
        [new APIError('FORBIDDEN', { message: 'private taxpayer text' }), 403, 'FORBIDDEN'],
        [new APIError('CONFLICT', { code: 'PRIVATE_SECRET' }), 409, 'SESSION_POLICY_CHANGED'],
        [new Error('private SQL and token'), 503, 'SESSION_POLICY_UNAVAILABLE']]) {
        const f = fixture({ authorize: async () => { throw error; } }); const result = await f.handle(request());
        assert.equal(result.status, status); assert.deepEqual(await result.json(), { code }); assert.equal(f.calls.length, 1);
        privateResponse(result);
      }
    });
    test('a canceled request cannot reach staff authorization or policy services', async () => {
      const abort = new AbortController(); abort.abort();
      const f = fixture(); assert.equal((await f.handle(request({ signal: abort.signal }))).status, 503);
      assert.deepEqual(f.calls, []);
    });
    test('a stalled streaming request is canceled within the body deadline before any service runs', async () => {
      let canceled = false;
      const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')); }, cancel() { canceled = true; } });
      const req = new Request(`${origin}/api/session-policy/activity`, { method: 'POST', headers: {
        host: new URL(origin).host, origin, 'content-type': 'application/json',
      }, body: stream, duplex: 'half' });
      const f = fixture(); const result = await f.handle(req);
      assert.equal(result.status, 400); assert.equal(canceled, true); assert.deepEqual(f.calls, []);
    });
  });
}

async function runStaffSessionHttpChecks() {
  describe('Staff session HTTP client', async () => {
    const require = createRequire(import.meta.url); const ts = require('typescript');
    const source = await readFile(new URL('../../src/features/staff-session/http-client.ts', import.meta.url), 'utf8');
    const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const { Response, AbortController, DOMException } = globalThis;
    const group = '0597cd38-1dd8-4b10-a345-a17068691da1';
    const revision = '18399bb4-e9b7-427c-8891-808dcaa29e2f';
    const valid = () => ({ state: 'active', policy: 'staff', reason: null, signInId: group, revision,
      serverNow: '2026-11-07T12:00:00.000Z', warningAt: '2026-11-07T12:04:00.000Z',
      idleExpiresAt: '2026-11-07T12:05:00.000Z', absoluteExpiresAt: '2026-11-07T20:00:00.000Z' });
    const response = (body, options = {}) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' }, ...options });
    const signal = () => new AbortController().signal;
    function factory(fetch, scope = 'staff') { const compiledModule = { exports: {} }; new Function('module', 'exports', 'fetch', 'DOMException', compiled)(compiledModule, compiledModule.exports, fetch, DOMException); return scope === 'account' ? compiledModule.exports.createAccountSessionHttpPort : compiledModule.exports.createStaffSessionHttpPort; }

    test('status is read-only GET and writes project only the expected current-group fields', async () => {
      const calls = []; const port = factory(async (...args) => { calls.push(args); return response(valid()); })();
      const abort = signal(); await port.status(abort);
      await port.activity({ signInId: group, revision, actorUserId: 'forged', role: 'founder', timestamp: 'forged' }, abort);
      await port.lock({ signInId: group, token: 'private', revision: '8' }, abort);
      assert.deepEqual(calls.map(([url, input]) => [url, input.method]), [
        ['/api/session-policy/status', 'GET'], ['/api/session-policy/activity', 'POST'], ['/api/session-policy/lock', 'POST']]);
      assert.equal(calls[0][1].body, undefined);
      assert.deepEqual(JSON.parse(calls[1][1].body), { signInId: group, revision });
      assert.deepEqual(JSON.parse(calls[2][1].body), { signInId: group });
      for (const [, input] of calls) {
        assert.equal(input.credentials, 'same-origin'); assert.equal(input.cache, 'no-store'); assert.equal(input.redirect, 'error'); assert.equal(input.signal, abort);
        assert.ok(!JSON.stringify(input).includes('forged') && !JSON.stringify(input).includes('private'));
      }
    });

    test('foreign and ambiguous base paths fail before cookies or network are used', () => {
      const create = factory(() => assert.fail('No network expected'));
      for (const base of ['https://other.invalid/api', '//other.invalid', '/api/../other', '/api?role=founder', '/api#x',
        '/api%2fother', '/api//policy', '/api\\policy', 'api/policy', '/', '/api/']) assert.throws(() => create(base), /same-origin absolute path/);
      assert.doesNotThrow(() => create('/local-policy'));
    });

    test('all declared denial states remain safe DTOs and cannot be mistaken for active admission', async () => {
      for (const state of ['signed-out', 'unavailable', 'setup-required', 'recovery-restricted', 'reauthentication-required', 'locked']) {
        const value = { state, policy: 'staff', reason: 'SESSION_REQUIRED', signInId: null, revision: null,
          serverNow: null, warningAt: null, idleExpiresAt: null, absoluteExpiresAt: null };
        const port = factory(async () => response(value))(); assert.deepEqual(await port.status(signal()), value);
      }
    });

    test('malformed active state, wrong policy, hidden credentials and impossible deadlines fail closed', async () => {
      const values = [null, [], 'private', {}, { ...valid(), token: 'private' }, { ...valid(), policy: 'client' },
        { ...valid(), state: 'unknown' }, { ...valid(), reason: 'PRIVATE_DB_ERROR' }, { ...valid(), signInId: '' },
        { ...valid(), revision: 7 }, { ...valid(), revision: '0' }, { ...valid(), serverNow: 'not a date' },
        { ...valid(), idleExpiresAt: null }, { ...valid(), absoluteExpiresAt: '2020-01-01T00:00:00.000Z' },
        { ...valid(), warningAt: '2027-01-01T00:00:00.000Z' }];
      for (const value of values) {
        const port = factory(async () => response(value))();
        await assert.rejects(port.status(signal()), (error) => error.statusCode === 502 && !error.message.includes('private'));
      }
    });

    test('HTML, malformed JSON and mismatched response MIME are not accepted as policy facts', async () => {
      const makers = [() => new Response('<html>secret</html>'), () => new Response('{broken', { headers: { 'content-type': 'application/json' } })];
      for (const make of makers) await assert.rejects(factory(async () => make())().status(signal()), (error) => error.statusCode === 502);
    });

    test('HTTP errors preserve only the status for safe catalog feedback', async () => {
      for (const status of [400, 401, 403, 409, 413, 415, 429, 503]) {
        const port = factory(async () => response({ code: 'SECRET', message: 'private credentials and SQL' }, { status }))();
        await assert.rejects(port.status(signal()), (error) => error.statusCode === status
          && error.message === 'Session policy request failed.' && !JSON.stringify(error).includes('SECRET'));
      }
    });

    test('network uncertainty and canceled observations remain distinct without leaking underlying text', async () => {
      const port = factory(async () => { throw new Error('private connection string'); })();
      await assert.rejects(port.status(signal()), (error) => error.statusCode === 503 && !error.message.includes('private'));
      const controller = new AbortController(); controller.abort();
      await assert.rejects(port.status(controller.signal), { name: 'AbortError' });
    });

    test('own-account transport uses its facade and accepts only server-selected client/staff/Admin policy', async () => {
      for (const policy of ['client', 'staff', 'admin']) {
        const calls = [];
        const port = factory(async (...args) => { calls.push(args); return response({ ...valid(), policy }); }, 'account')();
        const abort = signal();
        assert.equal((await port.status(abort)).policy, policy);
        await port.activity({ signInId: group, revision }, abort); await port.lock({ signInId: group }, abort);
        assert.deepEqual(calls.map(([url, input]) => [url, input.method]), [
          ['/api/account/session/status', 'GET'], ['/api/account/session/activity', 'POST'], ['/api/account/session/lock', 'POST']]);
      }
      for (const policy of ['forged', null, undefined]) {
        const port = factory(async () => response({ ...valid(), policy }), 'account')();
        await assert.rejects(port.status(signal()), error=>error.statusCode === 502);
      }
    });

    test('staff transport accepts server-selected Admin deadlines without choosing timing or granting membership', async () => {
      const value = { ...valid(), policy: 'admin', warningAt: '2026-11-07T12:29:00.000Z', idleExpiresAt: '2026-11-07T12:30:00.000Z' };
      assert.deepEqual(await factory(async () => response(value))().status(signal()), value);
    });
  });
}
