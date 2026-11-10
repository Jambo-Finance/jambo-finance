import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const ts = createRequire(path.join(app, 'package.json'))('typescript');
const names = ['client-account/controller', 'client-account/account-client', 'client-account/intake-client',
  'client-account/intake-controller', 'staff-session/controller', 'authentication/reauthentication-state'];
const compiled = new Map(await Promise.all(names.map(async name => {
  const filename = path.join(app, 'src/features', name + '.ts');
  return [filename, ts.transpileModule(await readFile(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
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
    new Function('require', 'module', 'exports', compiled.get(filename))(require, entry, entry.exports);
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
  const calls = { profiles: [], status: [], intake: [], logout: [], hints: [] };
  const events = [];
  const currentPolicy = () => policy({ policy: server.policy, signInId: server.signInId });
  const ports = {
    session: {
      async status(signal) { calls.status.push(signal); return options.status ? options.status(signal, calls.status.length, server) : currentPolicy(); },
      async activity() { return currentPolicy(); },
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
  } };
  const controller = modules('client-account/controller').createClientAccountController({ origin: 'https://account.example.invalid', account, intake });
  return { controller, server, calls, events, AccountRequestError };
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
