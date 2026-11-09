import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { URL } from 'node:url';
import test from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const filename = new URL('../../src/features/tax-filing-cases/conversation-controller.ts', import.meta.url);
const source = await readFile(filename, 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;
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
