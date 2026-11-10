import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const ts = createRequire(path.join(app, 'package.json'))('typescript');
const compiled = new Map();
for (const name of ['guest-http-client', 'guest-controller']) compiled.set(name, ts.transpileModule(
  await readFile(path.join(app, `src/features/general-support/${name}.ts`), 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText);
const modules = new Map();
function load(name) {
  if (modules.has(name)) return modules.get(name).exports;
  assert.ok(compiled.has(name)); const entry = { exports: {} }; modules.set(name, entry);
  new Function('require', 'module', 'exports', compiled.get(name))(specifier => load(specifier.replace('./', '')), entry, entry.exports);
  return entry.exports;
}
const { createGuestSupportController } = load('guest-controller');
const { GuestSupportRequestError } = load('guest-http-client');
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const identifier = n => `cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, '0')}`;
const clone = value => JSON.parse(JSON.stringify(value));
const baseTime = Date.parse('2026-11-09T12:00:00.000Z');
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const failure = (code = 'GENERAL_GUEST_UNAVAILABLE', status = 503) => new GuestSupportRequestError(code, status);

/** Synthetic HTTP port only; native proof, cookies and SQL are backend tests. */
function fixture(overrides = {}, options = {}) {
  let clock = 0, sequence = 0;
  const server = { binding: null, challenge: null, created: false, status: 'open', revision: 1, messages: [], nonce: false };
  const calls = [], receipts = new Map();
  const date = delta => new Date(baseTime + clock + delta).toISOString();
  const status = () => ({ scope: 'general-support-guest', state: server.binding ? 'active' : server.challenge ? 'challenge' : 'required',
    serverNow: date(0), binding: clone(server.binding), challenge: clone(server.challenge), ticketCreated: !!server.binding && server.created });
  const message = (number, body = `Synthetic guest message ${number}`) => ({ id: identifier(1000 + number), number: String(number), body,
    author: { fullName: null, role: 'guest' }, createdAt: date(0) });
  function result(operation, input) {
    if (operation === 'status') { server.nonce = true; return status(); }
    if (operation === 'challenge') {
      assert.equal(server.nonce, true, 'Status bootstraps the browser before a challenge.');
      server.challenge = { id: identifier(100 + ++sequence), expiresAt: date(600000), resendAt: date(60000) }; return status();
    }
    if (operation === 'verify') {
      server.binding = { viewerId: identifier(200), ticketId: id, revision: 1, expiresAt: date(1800000) };
      server.challenge = null; return status();
    }
    if (operation === 'close') { server.binding = null; server.challenge = null; server.nonce = false; return status(); }
    if (!server.binding) throw failure('GENERAL_GUEST_ACCESS_REQUIRED', 403);
    if (operation === 'read') {
      const remaining = server.messages.filter(message => BigInt(message.number) > BigInt(input.after ?? '0'));
      const page = remaining.slice(0, input.limit ?? 25);
      return { ...status(), ticket: { id: server.binding.ticketId, subject: 'Synthetic request', status: server.status, revision: server.revision,
        requester: { fullName: null, role: 'guest' }, assignee: null, createdAt: date(0), updatedAt: date(0), resolvedAt: server.status === 'resolved' ? date(0) : null },
        messages: clone(page), nextAfter: remaining.length > page.length ? page.at(-1).number : null };
    }
    const fingerprint = JSON.stringify({ operation, input }), previous = receipts.get(input.requestId);
    if (previous) { assert.equal(previous.fingerprint, fingerprint); return clone(previous.value); }
    if (operation === 'create') { server.created = true; server.revision = 1; }
    else server.revision++;
    let appended;
    if (operation === 'create' || operation === 'reply') { appended = message(server.messages.length + 1, input.body); server.messages.push(appended); }
    if (operation === 'reopen') server.status = 'open';
    const value = { ...status(), ticketId: server.binding.ticketId, eventId: identifier(500 + ++sequence), revision: server.revision,
      action: operation === 'create' ? 'ticket.created' : operation === 'reply' ? 'message.created' : 'ticket.reopened', occurredAt: date(0),
      ...(appended ? { message: clone(appended) } : {}) };
    receipts.set(input.requestId, { fingerprint, value: clone(value) }); return value;
  }
  const port = { async request(operation, input, signal) { calls.push({ operation, input: clone(input), signal });
    return overrides[operation] ? overrides[operation](input, signal, server, result) : result(operation, input); } };
  const controller = createGuestSupportController(port, { locale: 'sw', now: () => clock,
    requestId: () => identifier(++sequence), ...options });
  function active(created = true) {
    server.binding = { viewerId: identifier(200), ticketId: id, revision: 1, expiresAt: date(1800000) }; server.created = created;
    if (created && !server.messages.length) server.messages.push(message(1));
  }
  async function verified() {
    await controller.refresh(); controller.edit({ email: 'guest@example.invalid' }); await controller.sendCode();
    controller.edit({ code: '123456' }); await controller.verify();
  }
  return { controller, server, calls, receipts, result, status, message, active, verified, advance: milliseconds => { clock += milliseconds; } };
}
function concealed(controller) {
  const value = controller.getSnapshot(); assert.equal(value.binding, null); assert.equal(value.view, null);
  assert.equal(value.email, ''); assert.equal(value.code, ''); assert.equal(value.body, ''); assert.equal(value.subject, '');
}

test('guest contact proof precedes ticket creation and every write binds one non-native context', async () => {
  const f = fixture(); await f.controller.create(); assert.equal(f.calls.length, 0);
  await f.verified(); assert.equal(f.controller.getSnapshot().phase, 'compose'); assert.equal(f.server.created, false);
  f.controller.edit({ subject: 'An account question', body: 'Please help with settings.' });
  const created = await f.controller.create(); assert.equal(created.ticketId, id); assert.equal(f.server.messages.length, 1);
  assert.equal(f.controller.getSnapshot().phase, 'ticket');
  f.server.status = 'resolved'; await f.controller.refresh();
  f.controller.edit({ body: 'One more question.' }); await f.controller.reply(); assert.equal(f.server.status, 'resolved');
  await f.controller.reopen(); assert.equal(f.server.status, 'open');
  const sent = f.calls.find(call => call.operation === 'create').input;
  assert.deepEqual(sent.expectedBinding, f.server.binding); assert.doesNotMatch(JSON.stringify(f.calls.map(call => call.input)), /userId|sessionId|actorUser|native/);
  assert.deepEqual(f.calls.slice(0, 3).map(call => call.operation), ['status', 'challenge', 'verify']);
});

test('a different current proof cannot reveal facts for the requested route', async () => {
  const f = fixture({}, { ticketId: otherId }); f.active(); await f.controller.refresh();
  assert.equal(f.controller.getSnapshot().phase, 'mismatch'); assert.equal(f.controller.getSnapshot().view, null);
  assert.equal(f.calls.some(call => call.operation === 'read'), false);
  await f.controller.reply(); assert.equal(f.calls.some(call => call.operation === 'reply'), false);
  const prior = clone(f.server.binding); await f.controller.close();
  assert.deepEqual(f.calls.find(call => call.operation === 'close').input.expectedBinding, prior);
  assert.deepEqual(f.calls.slice(-2).map(call => call.operation), ['close', 'status']);
  assert.equal(f.server.nonce, true); assert.equal(f.controller.getSnapshot().reference, otherId);
});

test('cooldown, code expiry and exhausted-code recovery use bounded local deadlines', async () => {
  const f = fixture({ verify: async () => { throw failure('GENERAL_GUEST_CODE_EXHAUSTED', 400); } });
  await f.controller.refresh(); f.controller.edit({ email: 'guest@example.invalid' }); await f.controller.sendCode();
  await f.controller.sendCode(); assert.equal(f.calls.filter(call => call.operation === 'challenge').length, 1);
  f.advance(60000); f.controller.tick(); assert.equal(f.controller.getSnapshot().resendReady, true);
  f.controller.edit({ code: '123456' }); await f.controller.verify(); assert.equal(f.controller.getSnapshot().codeExpired, true);
  f.controller.tick(); assert.equal(f.controller.getSnapshot().codeExpired, true);
  await f.controller.verify(); assert.equal(f.calls.filter(call => call.operation === 'verify').length, 1);
  await f.controller.sendCode(); assert.equal(f.controller.getSnapshot().codeExpired, false);
  f.advance(600001); f.controller.tick(); assert.equal(f.controller.getSnapshot().notice, 'codeExpired');
});

test('a lost verification response freezes the exact code and request for explicit retry', async () => {
  let attempts = 0;
  const f = fixture({ verify: (input, _signal, _server, result) => {
    const value = result('verify', input); if (++attempts === 1) throw failure(); return value;
  } });
  await f.controller.refresh(); f.controller.edit({ email: 'guest@example.invalid' }); await f.controller.sendCode();
  f.controller.edit({ code: '123456' }); await f.controller.verify(); assert.equal(f.controller.getSnapshot().uncertain, true);
  f.controller.edit({ code: '654321' }); await f.controller.verify(); assert.equal(f.calls.filter(call => call.operation === 'verify').length, 1);
  await f.controller.retry(); const sent = f.calls.filter(call => call.operation === 'verify');
  assert.deepEqual(sent[0].input, sent[1].input); assert.equal(sent[0].input.code, '123456');
  assert.equal(f.controller.getSnapshot().phase, 'compose'); assert.equal(f.controller.getSnapshot().code, '');
});

test('concealment aborts old reads and late success or denial cannot replace a newer proof', async () => {
  for (const reject of [false, true]) {
    const gate = deferred(), entered = deferred(); let reads = 0;
    const f = fixture({ read: (input, _signal, _server, result) => {
      if (++reads === 1) { entered.resolve(); return gate.promise; } return result('read', input);
    } }); f.active();
    const before = clone(f.server.binding), opening = f.controller.refresh(); await entered.promise;
    f.controller.conceal('bindingChanged'); concealed(f.controller);
    f.server.binding = { ...f.server.binding, revision: 2 }; await f.controller.refresh();
    if (reject) gate.reject(failure('GENERAL_GUEST_ACCESS_REQUIRED', 403));
    else gate.resolve({ ...f.result('read', { ticketId: id }), binding: before });
    await opening;
    assert.equal(f.controller.getSnapshot().binding.revision, 2); assert.equal(f.controller.getSnapshot().phase, 'ticket');
    assert.equal(f.calls.find(call => call.operation === 'read').signal.aborted, true);
  }
});

test('private content remains hidden until status completes and expiry during a wait stays concealed', async () => {
  const gate = deferred(); const f = fixture({ status: () => gate.promise }); f.active();
  const value = f.status(), reading = f.controller.refresh(); concealed(f.controller);
  assert.equal(f.calls.some(call => call.operation === 'read'), false);
  f.advance(1800001); gate.resolve(value); await reading; concealed(f.controller);
  assert.equal(f.controller.getSnapshot().notice, 'expired'); assert.equal(f.calls.some(call => call.operation === 'read'), false);
});

test('known reply success followed by a failed refresh stays confirmed and cannot resend', async () => {
  let failRead = false;
  const f = fixture({ read: (input, _signal, _server, result) => { if (failRead) throw failure(); return result('read', input); } });
  f.active(); await f.controller.refresh(); f.controller.edit({ body: 'A confirmed reply.' }); failRead = true;
  await f.controller.reply(); const state = f.controller.getSnapshot();
  assert.equal(state.uncertain, false); assert.equal(state.refreshRequired, true); assert.equal(state.notice, 'refreshFailed');
  assert.equal(state.view.messages.at(-1).body, 'A confirmed reply.');
  await f.controller.retry(); await f.controller.reply(); assert.equal(f.calls.filter(call => call.operation === 'reply').length, 1);
  failRead = false; await f.controller.refresh(); assert.equal(f.controller.getSnapshot().refreshRequired, false);
});

test('long history retains an acknowledged reply and advances each gap cursor', async () => {
  const f = fixture(); f.active(); f.server.messages = Array.from({ length: 100 }, (_, index) => f.message(index + 1));
  await f.controller.refresh(); assert.equal(f.controller.getSnapshot().view.messages.length, 25);
  f.controller.edit({ body: 'The newest reply remains visible.' }); await f.controller.reply();
  assert.equal(f.controller.getSnapshot().view.messages.at(-1).number, '101');
  let previous = '0';
  for (let attempt = 0; attempt < 5 && f.controller.getSnapshot().view.nextAfter; attempt++) {
    const next = f.controller.getSnapshot().view.nextAfter; assert.ok(BigInt(next) > BigInt(previous)); previous = next;
    await f.controller.moreMessages();
  }
  assert.equal(f.controller.getSnapshot().view.nextAfter, null); assert.equal(f.controller.getSnapshot().view.messages.length, 101);
});

test('close conceals immediately, retries only its frozen intent and bootstraps a fresh browser', async () => {
  let attempts = 0;
  const f = fixture({ close: (input, _signal, _server, result) => {
    const value = result('close', input); if (++attempts === 1) throw failure(); return value;
  } }); f.active(); await f.controller.refresh(); const before = clone(f.server.binding);
  await f.controller.close(); concealed(f.controller); assert.equal(f.controller.getSnapshot().uncertain, true);
  await f.controller.retry(); const sent = f.calls.filter(call => call.operation === 'close');
  assert.deepEqual(sent[0].input, sent[1].input); assert.deepEqual(sent[0].input.expectedBinding, before);
  assert.equal(f.controller.getSnapshot().phase, 'required'); assert.equal(f.controller.getSnapshot().notice, 'closed'); assert.equal(f.server.nonce, true);
});

test('an old creation cannot navigate after its refresh settles under a newer proof', async () => {
  const gate = deferred(), entered = deferred(); let reads = 0;
  const f = fixture({ read: (input, _signal, _server, result) => {
    if (++reads === 1) { entered.resolve(); return gate.promise; } return result('read', input);
  } });
  f.active(false); await f.controller.refresh(); f.controller.edit({ subject: 'Old proof request', body: 'An old creation.' });
  const creating = f.controller.create(); await entered.promise;
  const old = clone(f.server.binding); f.controller.conceal(); f.server.binding = { ...old, revision: 2 };
  await f.controller.refresh(); gate.resolve({ ...f.result('read', { ticketId: id }), binding: old });
  assert.equal(await creating, null); assert.equal(f.controller.getSnapshot().binding.revision, 2);
});

test('a confirmed close with failed bootstrap cannot be replayed as an uncertain close', async () => {
  let failStatus = false;
  const f = fixture({ status: (input, _signal, _server, result) => { if (failStatus) throw failure(); return result('status', input); } });
  f.active(); await f.controller.refresh(); failStatus = true; await f.controller.close();
  assert.equal(f.controller.getSnapshot().uncertain, false); assert.equal(f.controller.getSnapshot().notice, 'closed');
  assert.equal(f.controller.getSnapshot().phase, 'unavailable'); await f.controller.retry();
  assert.equal(f.calls.filter(call => call.operation === 'close').length, 1);
  failStatus = false; await f.controller.refresh(); assert.equal(f.controller.getSnapshot().phase, 'required'); assert.equal(f.server.nonce, true);
});
