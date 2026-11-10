import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { setImmediate } from 'node:timers/promises';

const app = fileURLToPath(new URL('../../', import.meta.url));
const ts = createRequire(path.join(app, 'package.json'))('typescript');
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
