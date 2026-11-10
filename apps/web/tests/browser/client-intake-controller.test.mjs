import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';

const { structuredClone } = globalThis;

const ts = createRequire(import.meta.url)('typescript');
const compiled = await Promise.all(['intake-client', 'intake-controller'].map(async name => ts.transpileModule(
  await readFile(new URL(`../../src/features/client-account/${name}.ts`, import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText));
const clientModule = { exports: {} };
new Function('module', 'exports', compiled[0])(clientModule, clientModule.exports);
const controllerModule = { exports: {} };
new Function('module', 'exports', 'require', compiled[1])(controllerModule, controllerModule.exports, name => {
  assert.equal(name, './intake-client'); return clientModule.exports;
});
const { createIntakeController } = controllerModule.exports;
const { IntakeRequestError } = clientModule.exports;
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
  const calls = { list: [], read: [], create: [], save: [] };
  const client = {
    async list(input, signal) { calls.list.push({ input: clone(input), signal }); return { viewerUserId: server.viewer, drafts: clone(server.drafts) }; },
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
  assert.deepEqual(first.calls.list[0].input, {}); assert.equal(first.calls.create.length, 0);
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
    const gate = deferred(); let lists = 0;
    const f = fixture({ list: async (_input, _signal, server) => ++lists === 1 ? gate.promise : { viewerUserId: server.viewer, drafts: [] } });
    const old = f.controller.open('client-a'); f.server.viewer = 'client-b'; await f.controller.open('client-b');
    if (reject) gate.reject(failure(403)); else gate.resolve({ viewerUserId: 'client-a', drafts: [summary(record())] });
    await old; assert.equal(f.controller.getSnapshot().viewerUserId, 'client-b'); assert.equal(f.controller.getSnapshot().phase, 'selecting');
    assert.equal(f.calls.read.length, 0); assert.equal(f.calls.list[0].signal.aborted, true);
  }
});

test('mismatched viewer in list/read/create/save clears before the reentrant parent callback', async () => {
  for (const operation of ['list', 'read', 'createOrResume', 'save']) {
    let changed = 0, controller;
    const f = fixture({ [operation]: async () => ({ viewerUserId: 'client-b', drafts: [summary(record())], intake: record(caseA, 1) }) }, {
      onViewerChanged() { changed++; concealed(controller); controller.conceal(); },
    }); controller = f.controller;
    if (operation === 'createOrResume') f.server.drafts = [];
    await controller.open('client-a');
    if (operation === 'createOrResume') await controller.createOrResume();
    if (operation === 'save') { controller.edit({ filingStatus: 'single' }); await controller.save(); }
    concealed(controller); assert.equal(changed, 1);
  }
});

test('conceal aborts late reads and same-viewer restore alone may recover a dirty memory draft', async () => {
  const gate = deferred(); let reads = 0;
  const f = fixture({ read: async () => ++reads === 1 ? gate.promise : { viewerUserId: f.server.viewer, intake: clone(f.server.intake) } });
  const opening = f.controller.open('client-a'); await Promise.resolve(); await Promise.resolve();
  f.controller.conceal(); gate.resolve({ viewerUserId: 'client-a', intake: record() }); await opening; concealed(f.controller);
  assert.equal(f.calls.read[0].signal.aborted, true);
  await f.controller.open('client-a'); f.controller.edit({ dependentCount: 2 }); f.controller.conceal(); concealed(f.controller);
  await f.controller.open('client-a'); assert.equal(f.controller.getSnapshot().answers.dependentCount, 2);
  f.controller.conceal(); f.server.viewer = 'client-b'; await f.controller.open('client-b');
  assert.equal(f.controller.getSnapshot().answers.dependentCount, null); assert.equal(f.controller.getSnapshot().dirty, false);
});

test('a listener concealing selection prevents a subsequent read; disposed hosts stay empty', async () => {
  const f = fixture(); f.controller.subscribe(() => { if (f.controller.getSnapshot().phase === 'selecting') f.controller.conceal(); });
  await f.controller.open('client-a'); concealed(f.controller); assert.equal(f.calls.read.length, 0);
  const gate = deferred(); const second = fixture({ list: () => gate.promise });
  const old = second.controller.open('client-a'); second.controller.dispose(); const snapshot = second.controller.getSnapshot();
  gate.resolve({ viewerUserId: 'client-a', drafts: [summary(record())] }); await old;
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
  let reads = 0;
  const f = fixture({ read: async () => {
    if (++reads > 1) throw failure(403, 'FORBIDDEN');
    return { viewerUserId: 'client-a', intake: record() };
  }, save: async () => { throw failure(503); } });
  await f.controller.open('client-a'); f.controller.edit({ dependentCount: 1 }); await f.controller.save();
  f.controller.conceal(); f.server.drafts = []; await f.controller.open('client-a');
  assert.equal(f.calls.read.length, 2); assert.equal(f.controller.getSnapshot().phase, 'unavailable');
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
  const wrong = fixture({ read: async () => ({ viewerUserId: 'client-a', intake: record(caseB) }) });
  await wrong.controller.open('client-a'); assert.equal(wrong.controller.getSnapshot().phase, 'unavailable');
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
