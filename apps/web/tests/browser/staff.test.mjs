import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { setImmediate } from 'node:timers/promises';

const requireApp = createRequire(new URL('../../package.json', import.meta.url));
const ts = requireApp('typescript');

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
    const names = ['staff-workspace/controller', 'staff-workspace/http-client', 'staff-session/controller',
      'tax-filing-cases/conversation-controller', 'tax-filing-cases/list-controller', 'authentication/reauthentication-state'];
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
          if (name.endsWith('authentication/session-change')) return { notifySessionChange: () => ports.notify?.() };
          if (name.endsWith('staff-session/http-client')) return { createStaffSessionHttpPort: endpoint => {
            assert.equal(endpoint, '/api/staff-workspace/session'); return ports.session;
          } };
          if (name.endsWith('tax-filing-cases/list-client')) return { createConversationListHttpClient: () => ports.list };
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
      const client = { admission: options.admission ?? (async () => admission()), request: async () => ({}) };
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
        assert.equal(f.calls[0].input.scope, manager ? 'manager' : 'staff');
        f.controller.dispose();
      }
      const noWork = fixture({ admission: async () => admission('staff-a', false, false) });
      await ready(noWork.controller); assert.equal(noWork.calls.length, 0);
      assert.equal(noWork.controller.getSnapshot().phase, 'active'); noWork.controller.dispose();
    });

    test('hidden-tab concealment aborts late admission before any module read', async () => {
      const pending = deferred(); let signal;
      const f = fixture({ admission: current => { signal = current; return pending.promise; } });
      await f.controller.refresh(); f.controller.session.conceal(); hidden(f.controller);
      assert.equal(signal.aborted, true);
      pending.resolve(admission()); await setImmediate(); hidden(f.controller); assert.equal(f.calls.length, 0);
      f.controller.dispose();
    });

    test('a restored account must receive fresh admission and cannot reuse the previous list', async () => {
      let viewer = 'staff-a';
      const f = fixture({ admission: async () => admission(viewer), list: async ({ scope }) => ({
        scope, viewerUserId: viewer, taxFilingCases: [{ id: viewer }], nextCursor: null,
      }) });
      await ready(f.controller); assert.equal(f.controller.conversations.getSnapshot().rows[0].id, 'staff-a');
      f.controller.session.conceal(); hidden(f.controller);
      viewer = 'staff-b'; await ready(f.controller);
      assert.equal(f.controller.getSnapshot().admission.viewer.userId, 'staff-b');
      assert.deepEqual(f.controller.conversations.getSnapshot().rows.map(row => row.id), ['staff-b']);
      f.controller.dispose();
    });

    test('a cookie identity change between admission and module response conceals the workspace', async () => {
      const f = fixture({ list: async ({ scope }) => ({ scope, viewerUserId: 'staff-b',
        taxFilingCases: [{ id: 'PRIVATE_OTHER_ACCOUNT' }], nextCursor: null }) });
      await ready(f.controller); hidden(f.controller, 'unavailable');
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

    test('admission401 rechecks the current session instead of classifying it as staff permission loss', async () => {
      let reads = 0;
      const f = fixture({
        session: { status: async () => { if (++reads === 1) return policy(); throw Object.assign(new Error('Synthetic missing session'), { statusCode: 401 }); } },
        admission: async () => { throw new f.WorkspaceRequestError('SESSION_REQUIRED', 401); },
      });
      await ready(f.controller); hidden(f.controller);
      assert.equal(reads, 2); assert.equal(f.controller.session.getSnapshot().sessionRequired, true);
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
      await ready(f.controller); await setImmediate(); hidden(f.controller, 'unavailable');
      assert.equal(reads, 2); assert.equal(f.calls.length, 1);
      assert.equal(f.controller.session.getSnapshot().sessionRequired, false);
      unavailable = false; await ready(f.controller);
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
      await f.controller.refresh(); f.controller.dispose(); const last = f.controller.getSnapshot();
      gate.resolve(admission()); await setImmediate(); assert.equal(f.controller.getSnapshot(), last); assert.equal(f.calls.length, 0);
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
  });

  describe('Logout', async () => {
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
        'lucide-react': { ChevronDown: component },
        react: { useEffect(callback) { callback(); }, useRef(value) { const i = cursor++; return slots[i] ??= { current: value }; },
          useState(value) { const i = cursor++; slots[i] ??= { value }; return [slots[i].value, next => { slots[i].value = next; }]; } },
        '@/components/controls/button': { Button }, '@/components/branding/logo': { Logo: component },
        '@/components/controls/dialog': { Dialog: component, DialogContent: component, DialogTitle: component, DialogTrigger: component },
        '@/components/controls/navigation-popover': { NavigationPopover: component },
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
    // Only this trusted controller is executed. Type-only server imports disappear;
    // no Auth instance, environment, network client or database exists in this suite.
    new Function('module', 'exports', compiled)(compiledModule, compiledModule.exports);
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
      assert.doesNotMatch(compiled, /require\(|fetch\(|localStorage|sessionStorage|process\.env/);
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
    function fixture() {
      const effects = [], slots = [], events = [];
      let cursor = 0, tree;
      const conversations = store({ phase: 'ready', viewerUserId: 'viewer-a', scope: 'staff',
        rows: [], nextCursor: null, notice: null });
      const conversation = { ...store({ phase: 'ready', viewerUserId: 'viewer-a', taxFilingCaseId: selectedId,
        workspace: { private: 'selected conversation' }, sending: false, replyUncertain: false,
        picker: { submitting: false, uncertain: false }, revocation: { submitting: false, uncertain: false, target: null } }),
      conceal() { events.push('conceal'); } };
      const react = {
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
        './conversation-workspace': { CaseConversationWorkspace: Workspace }, './conversation-inbox.css': {} };
      const entry = { exports: {} };
      new Function('module', 'exports', 'require', source)(entry, entry.exports, name => {
        assert.ok(Object.hasOwn(dependencies, name), 'Unexpected inbox dependency: ' + name);
        return dependencies[name];
      });
      const props = { conversations, conversation, labels: { workspace: 'Tax filing case', concealed: 'Concealed',
        loading: 'Loading', workflowStates: {}, unknownStatus: 'Unknown' }, listLabels: { notices: {
        loadFailed: 'Could not load', accessLost: 'Access changed', sessionExpired: 'Sign in', changed: 'Refresh',
      } }, locale: 'en', selectedId, viewerUserId: 'viewer-a', admissionEpoch: 1, active: true,
      async onOpen(id) { events.push('open:' + id); }, onSelect(id) { events.push('select:' + id); },
      backNavigation(blocked) { return jsx.jsx('button', { disabled: blocked, children: 'Back' }); } };
      return { props, conversations, conversation, events,
        render(patch = {}) {
          Object.assign(props, patch); cursor = 0;
          tree = entry.exports.CaseConversationInbox(props);
          for (const effect of effects.splice(0)) effect();
          return tree;
        },
        list: () => find(tree, List), workspace: () => find(tree, Workspace),
        unmount() { for (const slot of slots) slot?.cleanup?.(); },
      };
    }

    test('a current successful page fresh-reads the selected route once, including an off-page case', () => {
      const f = fixture();
      f.render();
      assert.deepEqual(f.events, ['open:' + selectedId]);
      assert.ok(f.list()); assert.ok(f.workspace());
      assert.equal(f.list().props.selectedId, selectedId);
      assert.deepEqual(f.conversations.getSnapshot().rows, [], 'Page membership does not determine case access.');
      f.conversation.set({ notice: 'sent' }); f.render();
      assert.deepEqual(f.events, ['open:' + selectedId], 'An unrelated detail update does not repeat the read.');
    });

    test('each completed current page rereads detail even when no intermediate loading render was observed', () => {
      const f = fixture(); f.render();
      f.conversations.set({ rows: [{ id: otherId }], nextCursor: { id: otherId } });
      f.render();
      assert.deepEqual(f.events, ['open:' + selectedId, 'conceal', 'open:' + selectedId]);
      f.render();
      assert.equal(f.events.filter(event => event.startsWith('open:')).length, 2);
    });

    test('loading, errors, concealment, denial and wrong-viewer pages cannot restore selected detail', () => {
      for (const patch of [{ phase: 'loading' }, { phase: 'error', notice: 'loadFailed' },
        { phase: 'concealed' }, { phase: 'unavailable', notice: 'accessLost' },
        { phase: 'ready', viewerUserId: 'viewer-b' }]) {
        const f = fixture(); f.conversations.set(patch); f.render();
        assert.equal(f.workspace(), null);
        assert.deepEqual(f.events, []);
        if (patch.viewerUserId === 'viewer-b') assert.equal(f.list(), null, 'A different viewer page is never rendered.');
      }
      const inactive = fixture(); inactive.render({ active: false });
      assert.equal(inactive.list(), null); assert.equal(inactive.workspace(), null); assert.deepEqual(inactive.events, []);
      const anonymous = fixture(); anonymous.render({ viewerUserId: null });
      assert.equal(anonymous.list(), null); assert.equal(anonymous.workspace(), null); assert.deepEqual(anonymous.events, []);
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

    test('list-to-detail restoration waits for the ready page and retains the selected route off page', () => {
      const f = fixture(); f.render();
      f.conversations.set({ phase: 'loading', rows: [], viewerUserId: null }); f.render();
      assert.equal(f.workspace(), null); assert.equal(f.events.at(-1), 'conceal');
      f.conversations.set({ phase: 'ready', viewerUserId: 'viewer-a', rows: [{ id: otherId }] }); f.render();
      assert.equal(f.events.at(-1), 'open:' + selectedId); assert.ok(f.workspace());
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
      const dependencies = { react, 'react/jsx-runtime': jsx,
        '@/components/controls/dialog': { Dialog: component, DialogContent: component, DialogTitle: component, DialogTrigger: component },
        '@/components/controls/button': { Button: component }, './case-reference': { CaseReference: component },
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
