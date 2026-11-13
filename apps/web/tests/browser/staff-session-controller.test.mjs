import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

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
    assert.equal(f.controller.getSnapshot().phase, elapsed < 300_000 ? 'warning' : 'unavailable');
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
