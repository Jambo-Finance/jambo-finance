import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test, { describe } from 'node:test';
import { URL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 };
async function compileSource(name) {
  const source = await readFile(new URL(`../../src/features/general-support/${name}.ts`, import.meta.url), 'utf8');
  return ts.transpileModule(source, { compilerOptions }).outputText;
}

describe('Guest support', () => {
  describe('Guest controller', async () => {
    const compiled = new Map();
    for (const name of ['guest-http-client', 'guest-controller']) compiled.set(name, await compileSource(name));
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
        if (operation === 'status') {
          server.nonce = true;
          return input.includeThread && server.created && server.binding?.ticketId === input.ticketId
            ? result('read', { ticketId: input.ticketId }) : status();
        }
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
      assert.equal(f.controller.isCurrent(created), true);
      assert.equal(f.controller.getSnapshot().notice, 'savedRequest'); assert.equal(f.controller.getSnapshot().view, null);
      assert.deepEqual(f.calls.map(call => call.operation), ['status', 'challenge', 'verify', 'create']);
      f.server.status = 'resolved'; await f.controller.refresh();
      f.controller.edit({ body: 'One more question.' }); await f.controller.reply(); assert.equal(f.server.status, 'resolved');
      await f.controller.reopen(); assert.equal(f.server.status, 'open');
      const sent = f.calls.find(call => call.operation === 'create').input;
      assert.deepEqual(sent.expectedBinding, f.server.binding); assert.doesNotMatch(JSON.stringify(f.calls.map(call => call.input)), /userId|sessionId|actorUser|native/);
      assert.deepEqual(f.calls.slice(0, 3).map(call => call.operation), ['status', 'challenge', 'verify']);
    });

    test('a different current proof cannot reveal facts for the requested route', async () => {
      const f = fixture({}, { ticketId: otherId }); f.active(); await f.controller.refresh();
      assert.deepEqual(f.calls[0].input, { ticketId: otherId, includeThread: true });
      assert.equal(f.controller.getSnapshot().phase, 'mismatch'); assert.equal(f.controller.getSnapshot().view, null);
      assert.equal(f.calls.some(call => call.operation === 'read'), false);
      await f.controller.reply(); assert.equal(f.calls.some(call => call.operation === 'reply'), false);
      const prior = clone(f.server.binding); await f.controller.close();
      assert.deepEqual(f.calls.find(call => call.operation === 'close').input.expectedBinding, prior);
      assert.deepEqual(f.calls.slice(-2).map(call => call.operation), ['close', 'status']);
      assert.equal(f.server.nonce, true); assert.equal(f.controller.getSnapshot().reference, otherId);
    });

    test('an explicit ticket uses one status request for the first authorized page and the same pagination cursor', async () => {
      const f = fixture({}, { ticketId: id }); f.active();
      f.server.messages = Array.from({ length: 26 }, (_, index) => f.message(index + 1));
      await f.controller.refresh(); const first = f.controller.getSnapshot();
      assert.equal(first.phase, 'ticket'); assert.equal(first.view.messages.length, 25); assert.equal(first.view.nextAfter, '25');
      assert.deepEqual(f.calls.map(call => [call.operation, call.input]), [['status', { ticketId: id, includeThread: true }]]);
      await f.controller.moreMessages(); assert.equal(f.controller.getSnapshot().view.messages.length, 26);
      assert.deepEqual(f.calls[1].input, { ticketId: id, after: '25' });
    });

    test('a bundled page must match both the requested route and the current proof', async () => {
      const f = fixture({ status: (_input, _signal, _server, result) => {
        const view = result('read', { ticketId: id }); return { ...view, ticket: { ...view.ticket, id: otherId } };
      } }, { ticketId: id });
      f.active(); await f.controller.refresh(); concealed(f.controller);
      assert.equal(f.controller.getSnapshot().notice, 'bindingChanged');
      assert.deepEqual(f.calls.map(call => call.operation), ['status']);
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

    test('a lost committed challenge response restores the original challenge without requesting another code', async () => {
      let committedRequestId, originalChallengeId;
      const f = fixture({
        challenge: (input, _signal, _server, result) => {
          committedRequestId = input.requestId;
          originalChallengeId = result('challenge', input).challenge.id;
          f.advance(25_000);
          throw failure();
        },
        status: (input, _signal, _server, result) => {
          if (input.challengeRequestId) assert.equal(input.challengeRequestId, committedRequestId);
          return result('status', input);
        },
        verify: (input, _signal, _server, result) => {
          assert.equal(input.challengeId, originalChallengeId);
          return result('verify', input);
        },
      });
      await f.controller.refresh();
      f.controller.edit({ email: 'guest@example.invalid' });
      await f.controller.sendCode();
      assert.equal(f.controller.getSnapshot().phase, 'challenge');
      assert.equal(f.controller.getSnapshot().challenge.id, originalChallengeId);
      assert.equal(f.controller.getSnapshot().uncertain, false);
      assert.equal(f.controller.nextDelay(), 35_000);
      f.advance(34_999);
      f.controller.tick();
      assert.equal(f.controller.getSnapshot().resendReady, false);
      f.advance(1);
      f.controller.tick();
      assert.equal(f.controller.getSnapshot().resendReady, true);
      assert.equal(f.controller.nextDelay(), 540_000);
      f.controller.edit({ code: '123456' });
      await f.controller.verify();
      assert.equal(f.controller.getSnapshot().phase, 'compose');
      assert.deepEqual(f.calls.map(call => call.operation), ['status', 'challenge', 'status', 'verify']);
    });

    test('concealment aborts a challenge recovery probe and a late result cannot replace a newer challenge', async () => {
      const probe = deferred(), entered = deferred();
      const f = fixture({
        challenge: (input, _signal, _server, result) => { result('challenge', input); throw failure(); },
        status: (input, signal, _server, result) => {
          if (!input.challengeRequestId) return result('status', input);
          entered.resolve(signal);
          return probe.promise;
        },
      });
      await f.controller.refresh();
      f.controller.edit({ email: 'guest@example.invalid' });
      const sending = f.controller.sendCode(), signal = await entered.promise;
      const original = f.status(), newerChallengeId = identifier(900);
      f.controller.conceal('bindingChanged');
      concealed(f.controller);
      assert.equal(signal.aborted, true);
      f.server.challenge = { ...f.server.challenge, id: newerChallengeId };
      await f.controller.refresh();
      probe.resolve(original);
      assert.equal(await sending, null);
      assert.equal(f.controller.getSnapshot().challenge.id, newerChallengeId);
      assert.deepEqual(f.calls.map(call => call.operation), ['status', 'challenge', 'status', 'status']);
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

    test('private content remains hidden during a bundled page request and expiry keeps it concealed', async () => {
      const gate = deferred(); const f = fixture({ status: () => gate.promise }, { ticketId: id }); f.active();
      const value = f.result('read', { ticketId: id }), reading = f.controller.refresh(); concealed(f.controller);
      assert.equal(f.calls.some(call => call.operation === 'read'), false);
      f.advance(1800001); gate.resolve(value); await reading; concealed(f.controller);
      assert.equal(f.controller.getSnapshot().notice, 'expired'); assert.equal(f.calls.some(call => call.operation === 'read'), false);
    });

    test('concealment aborts a bundled page and an older proof cannot replace a freshly admitted one', async () => {
      const gate = deferred(); let initial = true;
      const f = fixture({ status: (input, _signal, _server, result) => {
        if (initial) { initial = false; return gate.promise; }
        return result('status', input);
      } }, { ticketId: id });
      f.active(); const old = f.result('read', { ticketId: id }), reading = f.controller.refresh();
      f.controller.conceal('bindingChanged'); concealed(f.controller);
      f.server.binding = { ...f.server.binding, revision: 2 }; await f.controller.refresh();
      gate.resolve(old); await reading;
      assert.equal(f.controller.getSnapshot().view.binding.revision, 2);
      assert.deepEqual(f.calls.map(call => call.operation), ['status', 'status']);
      assert.equal(f.calls[0].signal.aborted, true);
    });

    test('concealment during local clock update prevents a bundled page from becoming visible', async () => {
      const f = fixture({}, { ticketId: id }); f.active();
      const stop = f.controller.subscribe(() => {
        if (f.controller.getSnapshot().clockRevision > 0) f.controller.conceal('bindingChanged');
      });
      assert.equal(await f.controller.refresh(), null); concealed(f.controller);
      assert.deepEqual(f.calls.map(call => call.operation), ['status']); stop();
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

    test('an old creation receipt cannot navigate under a newer proof', async () => {
      const gate = deferred(), entered = deferred();
      const f = fixture({ create: (input, _signal, _server, result) => {
        entered.resolve(result('create', input)); return gate.promise;
      } });
      f.active(false); await f.controller.refresh(); f.controller.edit({ subject: 'Old proof request', body: 'An old creation.' });
      const creating = f.controller.create(), receipt = await entered.promise;
      const old = clone(f.server.binding); f.controller.conceal(); f.server.binding = { ...old, revision: 2 };
      await f.controller.refresh(); gate.resolve(receipt);
      assert.equal(await creating, null); assert.equal(f.controller.getSnapshot().binding.revision, 2);
    });

    test('an exact create retry returns the existing ticket receipt without reading before navigation', async () => {
      let attempts = 0;
      const f = fixture({ create: (input, _signal, _server, result) => {
        const value = result('create', input); if (++attempts === 1) throw failure(); return value;
      } });
      f.active(false); await f.controller.refresh(); f.controller.edit({ subject: 'One request', body: 'Keep this request unchanged.' });
      assert.equal(await f.controller.create(), null); assert.equal(f.controller.getSnapshot().uncertain, true);
      f.controller.edit({ body: 'An attempted edit.' });
      const receipt = await f.controller.retry();
      assert.equal(receipt.ticketId, id); assert.equal(f.controller.isCurrent(receipt), true);
      assert.deepEqual(f.calls.map(call => call.operation), ['status', 'create', 'create']);
      assert.deepEqual(f.calls[1].input, f.calls[2].input); assert.equal(f.server.messages.length, 1);
      assert.equal(f.controller.getSnapshot().view, null);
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
  });

  describe('Guest HTTP client', { concurrency: false }, async () => {
    const loaded = { exports: {} };
    new Function('module', 'exports', await compileSource('guest-http-client'))(loaded, loaded.exports);
    const { createGuestSupportClient, validateGuestSupportResult, GuestSupportRequestError } = loaded.exports;
    const { AbortController, Response, ReadableStream, Headers } = globalThis;
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const binding = { viewerId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', ticketId: id, revision: 1, expiresAt: '2026-11-09T12:30:00.000Z' };
    const status = (state = 'active') => ({ scope: 'general-support-guest', state, serverNow: '2026-11-09T12:00:00.000Z',
      binding: state === 'active' ? { ...binding } : null,
      challenge: state === 'challenge' ? { id: otherId, expiresAt: '2026-11-09T12:10:00.000Z', resendAt: '2026-11-09T12:01:00.000Z' } : null,
      ticketCreated: state === 'active' });
    const message = () => ({ id: otherId, number: '1', body: 'A synthetic guest message', author: { fullName: null, role: 'guest' },
      createdAt: '2026-11-09T12:00:00.000Z' });
    const ticket = () => ({ id, subject: 'Synthetic technical request', status: 'open', revision: 1,
      requester: { fullName: null, role: 'guest' }, assignee: null, createdAt: '2026-11-09T12:00:00.000Z',
      updatedAt: '2026-11-09T12:00:00.000Z', resolvedAt: null });
    const view = () => ({ ...status(), ticket: ticket(), messages: [message()], nextAfter: null });
    const receipt = () => ({ ...status(), ticketId: id, eventId: otherId, revision: 2, action: 'message.created',
      occurredAt: '2026-11-09T12:00:00.000Z', message: message() });

    function fakeFetch(t, handler) {
      const original = globalThis.fetch; globalThis.fetch = handler; t.after(() => { globalThis.fetch = original; });
    }

    test('guest results have a distinct scope, exact private boundary and no native identity fields', () => {
      for (const state of ['required', 'challenge', 'active']) validateGuestSupportResult('status', status(state));
      validateGuestSupportResult('read', view()); validateGuestSupportResult('reply', receipt());
      for (const value of [{ ...status(), scope: 'account' }, { ...status(), viewerUserId: 'native-user' },
        { ...status(), binding: { ...binding, sessionId: 'native-session' } },
        { ...status('required'), binding }, { ...status('active'), challenge: status('challenge').challenge }]) {
        assert.throws(() => validateGuestSupportResult('status', value), GuestSupportRequestError);
      }
      for (const value of [
        { ...view(), ticket: { ...ticket(), requester: { fullName: null, role: 'guest', userId: 'native-user' } } },
        { ...view(), messages: [{ ...message(), author: { ...message().author, userId: 'native-user' } }] },
        { ...view(), ticket: { ...ticket(), id: otherId } }, { ...view(), ticketCreated: false },
        { ...view(), messages: [{ ...message(), number: '9223372036854775808' }] },
      ]) assert.throws(() => validateGuestSupportResult('read', value), GuestSupportRequestError);
      assert.throws(() => validateGuestSupportResult('reply', { ...receipt(), action: 'ticket.created' }), GuestSupportRequestError);
    });

    test('guest transport projects its own input fields and binds locale without a native viewer', async t => {
      const calls = [];
      fakeFetch(t, async (url, options) => { calls.push({ url, options }); return Response.json({ data: receipt() }); });
      await createGuestSupportClient('/api/general-support/guest', 'sw').request('reply', { ticketId: id, body: message().body,
        requestId: otherId, expectedBinding: { ...binding, nativeUserId: 'forged' }, actorUserId: 'forged', role: 'admin' });
      assert.equal(calls.length, 1); assert.equal(calls[0].url, '/api/general-support/guest');
      assert.equal(calls[0].options.credentials, 'same-origin'); assert.equal(calls[0].options.cache, 'no-store');
      assert.equal(calls[0].options.redirect, 'error'); assert.equal(calls[0].options.headers['x-jambo-finance-locale'], 'sw');
      assert.deepEqual(JSON.parse(calls[0].options.body), { operation: 'reply', input: { ticketId: id, body: message().body,
        requestId: otherId, expectedBinding: binding } });
      for (const endpoint of ['https://other.invalid/api/general-support/guest', '//other.invalid', '/api/general-support/guest?token=private', '/api/../guest']) {
        assert.throws(() => createGuestSupportClient(endpoint));
      }
    });

    test('only opted-in status for the requested ticket can carry a first page', async t => {
      let data = view();
      const requests = [];
      fakeFetch(t, async (_url, options) => { requests.push(JSON.parse(options.body)); return Response.json({ data }); });
      const client = createGuestSupportClient();
      const input = { ticketId: id, includeThread: true };
      assert.deepEqual(await client.request('status', { ...input, limit: 50, viewerUserId: 'forged' }), view());
      assert.deepEqual(requests[0], { operation: 'status', input });
      for (const unsupported of [{ ticketId: id }, { ticketId: otherId, includeThread: true },
        { ...input, challengeRequestId: otherId }]) {
        await assert.rejects(client.request('status', unsupported), error => error.statusCode === 502);
      }
      data = { ...view(), messages: Array.from({ length: 26 }, message) };
      await assert.rejects(client.request('status', input), error => error.statusCode === 502);
      data = status('challenge');
      assert.deepEqual(await client.request('status', input), data);
    });

    test('the maximum escaped guest message page fits the bounded wire reader', async t => {
      const value = view();
      value.messages = Array.from({ length: 50 }, (_, index) => ({ ...message(),
        id: `dddddddd-dddd-4ddd-8ddd-${String(index + 1).padStart(12, '0')}`, number: String(index + 1),
        body: '\u0001'.repeat(32767) + 'x', author: { fullName: '\u0001'.repeat(4095) + 'N', role: 'staff' } }));
      fakeFetch(t, async () => Response.json({ data: value }));
      const result = await createGuestSupportClient().request('read', { ticketId: id });
      assert.equal(result.messages.length, 50); assert.equal(result.messages[49].number, '50');
    });

    test('bad JSON, content types, redirects and oversized responses fail closed', async t => {
      const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
      for (const response of [new Response('not-json', { headers: { 'content-type': 'application/json' } }),
        new Response(new Uint8Array([255]), { headers: { 'content-type': 'application/json' } }),
        new Response(JSON.stringify({ data: status() }), { headers: { 'content-type': 'text/html' } }),
        { redirected: true, headers: new Headers({ 'content-type': 'application/json' }), body: null },
        new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(12_582_913)); controller.close(); } }),
          { headers: { 'content-type': 'application/json' } }),
      ]) {
        globalThis.fetch = async () => response;
        await assert.rejects(createGuestSupportClient().request('status', {}), error => error instanceof GuestSupportRequestError && error.statusCode === 502);
      }
    });

    test('rate limits retain only bounded retry metadata and safe public errors', async t => {
      fakeFetch(t, async () => Response.json({ code: 'GENERAL_GUEST_RATE_LIMITED' }, { status: 429, headers: { 'retry-after': '60' } }));
      await assert.rejects(createGuestSupportClient().request('status', {}), error => error.code === 'GENERAL_GUEST_RATE_LIMITED'
        && error.retryAfterMs === 60000 && error.message === 'The support action could not be confirmed.');
    });

    test('aborted reads cannot publish a late guest context', async t => {
      let resolve; const gate = new Promise(done => { resolve = done; });
      fakeFetch(t, async () => { await gate; return Response.json({ data: status() }); });
      const abort = new AbortController(), request = createGuestSupportClient().request('status', {}, abort.signal);
      abort.abort(); resolve(); await assert.rejects(request, error => error.name === 'AbortError');
    });
  });
});

describe('Signed-in controller', async () => {
  const { structuredClone } = globalThis;

  async function source(name) {
    const loaded = { exports: {} };
    const output = await compileSource(name);
    new Function('module', 'exports', output)(loaded, loaded.exports); return loaded.exports;
  }
  const { createGeneralSupportController } = await source('controller');
  const { connectGeneralSupportBoundary } = await source('boundary');
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const messageId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const clone = value => structuredClone(value);
  const binding = (mode = 'requester', userId = 'synthetic-a', sessionId = 'synthetic-session-a') =>
    ({ userId, sessionId, mode, generation: '1', manageAccess: mode === 'staff' });
  const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
  const fail = statusCode => Object.assign(new Error('Synthetic failure'), { statusCode });
  const row = () => ({ id, subject: 'Synthetic question', status: 'open', revision: 1,
    requester: { userId: 'synthetic-a', fullName: 'Synthetic requester', role: 'requester' }, assignee: null,
    createdAt: '2026-11-09T12:00:00.000Z', updatedAt: '2026-11-09T12:00:00.000Z', resolvedAt: null });
  const member = () => ({ userId: 'synthetic-staff', fullName: 'Synthetic staff', role: 'staff', membershipRevision: 1, accessRevision: 0, approved: false });

  function fixture(overrides = {}, options = {}) {
    const server = { viewerUserId: 'synthetic-a', viewerSessionId: 'synthetic-session-a', ticket: row() };
    const calls = [];
    let sequence = 0;
    function result(operation, input) {
      const viewer = { viewerUserId: server.viewerUserId, viewerSessionId: server.viewerSessionId };
      if (operation === 'listOwn' || operation === 'listStaff') return { ...viewer, tickets: [clone(server.ticket)], nextAfterId: null,
        ...(operation === 'listStaff' ? { staff: { role: 'admin', revision: 1, membershipRevision: 1 } } : {}) };
      if (operation === 'read' || operation === 'readStaff') return { ...viewer, ticket: clone(server.ticket), messages: [], nextAfter: null,
        permissions: { requester: operation === 'read', staffRevision: operation === 'readStaff' ? 1 : null,
          membershipRevision: operation === 'readStaff' ? 1 : null, assign: operation === 'readStaff', resolve: operation === 'readStaff' } };
      if (operation === 'staff') return { ...viewer, staff: [{ userId: 'synthetic-staff', fullName: 'Synthetic staff', role: 'staff', staffRevision: 2, membershipRevision: 3 }], nextAfterUserId: null };
      if (operation === 'listAccess') return { ...viewer, staff: { role: 'admin', revision: 1, membershipRevision: 1 }, members: [member()], nextAfterUserId: null };
      if (operation === 'setAccess') return { ...viewer, targetUserId: input.targetUserId, approved: input.approved, revision: 1,
        membershipRevision: input.targetMembershipRevision, eventId: messageId,
        action: input.approved ? 'staff.approved' : 'staff.revoked', occurredAt: '2026-11-09T12:00:00.000Z' };
      return { ...viewer, ticketId: id, eventId: messageId, revision: 2,
        action: operation === 'create' ? 'ticket.created' : operation === 'assign' ? 'ticket.assigned'
          : operation === 'resolve' ? 'ticket.resolved' : operation === 'reopen' ? 'ticket.reopened' : 'message.created',
        occurredAt: '2026-11-09T12:00:00.000Z', ...(input.body ? { message: { id: messageId, number: '1', body: input.body,
          author: { userId: server.viewerUserId, fullName: 'Synthetic requester', role: 'requester' }, createdAt: '2026-11-09T12:00:00.000Z' } } : {}) };
    }
    const port = { async request(operation, input, signal) {
      calls.push({ operation, input: clone(input), signal });
      return overrides[operation] ? overrides[operation](input, signal, server, result) : result(operation, input);
    } };
    const controller = createGeneralSupportController(port, {
      newRequestId: () => `11111111-1111-4111-8111-${String(++sequence).padStart(12, '0')}`, ...options,
    });
    return { controller, server, calls, result };
  }
  function empty(controller) {
    const value = controller.getSnapshot();
    assert.equal(value.binding, null); assert.equal(value.view, null); assert.deepEqual(value.tickets, []);
    assert.equal(value.body, ''); assert.equal(value.subject, ''); assert.equal(value.access, null);
  }

  test('staff/customer routes use independent reads and requester mutations remain independent of Admin identity', async () => {
    const staff = fixture(); await staff.controller.open(binding('staff'), id);
    assert.equal(staff.calls[0].operation, 'readStaff');
    const customer = fixture({ read: (_input, _signal, _server, result) => {
      const view = result('read', {}); view.permissions.assign = true; view.permissions.resolve = true; return view;
    } });
    customer.server.ticket.status = 'resolved'; await customer.controller.open(binding(), id);
    await customer.controller.assign(); await customer.controller.resolve();
    customer.controller.edit({ body: 'An account question' }); await customer.controller.reply(); await customer.controller.reopen();
    assert.equal(customer.calls.some(call => call.operation === 'assign' || call.operation === 'resolve'), false);
    assert.ok(customer.calls.some(call => call.operation === 'replyRequester'));
    assert.ok(customer.calls.some(call => call.operation === 'reopen'));
    const lost = fixture({ readStaff: async () => { throw fail(403); } });
    await lost.controller.open(binding('staff'), id); empty(lost.controller);
    assert.deepEqual(lost.calls.map(call => call.operation), ['readStaff']);
  });

  test('late success and late denial from an old account cannot replace a current binding', async () => {
    for (const rejected of [false, true]) {
      const gate = deferred(); let reads = 0;
      const f = fixture({ listOwn: (_input, _signal, _server, result) => ++reads === 1 ? gate.promise : result('listOwn', {}) });
      const old = f.controller.open(binding());
      f.server.viewerUserId = 'synthetic-b'; f.server.viewerSessionId = 'synthetic-session-b';
      await f.controller.open(binding('requester', 'synthetic-b', 'synthetic-session-b'));
      if (rejected) gate.reject(fail(401)); else gate.resolve({ viewerUserId: 'synthetic-a', viewerSessionId: 'synthetic-session-a', tickets: [], nextAfterId: null });
      await old;
      assert.equal(f.controller.getSnapshot().binding.userId, 'synthetic-b');
      assert.equal(f.calls[0].signal.aborted, true); assert.equal(f.controller.getSnapshot().phase, 'ready');
    }
  });

  test('viewer and native-session changes clear content before reentrant parent callbacks', async () => {
    for (const field of ['viewerUserId', 'viewerSessionId']) {
      let controller, observed = 0;
      const f = fixture({ read: (_input, _signal, _server, result) => ({ ...result('read', {}), [field]: 'another-binding' }) }, {
        onViewerChanged() { observed++; empty(controller); controller.conceal(); },
      }); controller = f.controller;
      await controller.open(binding(), id); empty(controller); assert.equal(observed, 1);
    }
  });

  test('an uncertain write freezes one exact payload and never sends an edited draft or automatic retry', async () => {
    let attempts = 0;
    const f = fixture({ replyRequester: (input, _signal, _server, result) => {
      if (++attempts === 1) throw fail(503); return result('replyRequester', input);
    } });
    await f.controller.open(binding(), id); f.controller.edit({ body: '  Original\r\nmessage  ' });
    await f.controller.reply(); assert.equal(f.controller.getSnapshot().uncertain, true);
    f.controller.edit({ body: 'Changed after uncertainty' }); await f.controller.reply();
    assert.equal(f.calls.filter(call => call.operation === 'replyRequester').length, 1);
    const destination = await f.controller.retry();
    assert.equal(destination, null, 'A reply retry must not request creation navigation');
    const sent = f.calls.filter(call => call.operation === 'replyRequester');
    assert.equal(sent.length, 2); assert.deepEqual(sent[0].input, sent[1].input);
    assert.equal(sent[0].input.body, 'Original\nmessage'); assert.equal(sent[0].input.expectedViewerUserId, 'synthetic-a');
    assert.equal(f.controller.getSnapshot().uncertain, false);
  });

  test('a reply beyond the first page retains loaded history and its acknowledged message with an honest unread cursor', async () => {
    let count = 100;
    let replyBody = '';
    const makeMessage = (number, body = number === 101 && replyBody ? replyBody : `Synthetic retained message ${number}`) => ({ id: `synthetic-message-${number}`,
      number: String(number), body, author: { userId: 'synthetic-a', fullName: 'Synthetic requester', role: 'requester' },
      createdAt: '2026-11-09T12:00:00.000Z' });
    const f = fixture({
      read: (input, _signal, _server, result) => {
        const after = Number(input.after ?? 0), end = Math.min(after + 25, count);
        return { ...result('read', input), messages: Array.from({ length: end - after }, (_, i) => makeMessage(after + i + 1)),
          nextAfter: end < count ? String(end) : null };
      },
      replyRequester: (input, _signal, server, result) => {
        count++; server.ticket.revision++; replyBody = input.body;
        return { ...result('replyRequester', input), message: makeMessage(count, input.body) };
      },
    });
    await f.controller.open(binding(), id);
    assert.equal(f.controller.getSnapshot().view.messages.length, 25);
    f.controller.edit({ body: 'The acknowledged newest reply' }); await f.controller.reply();
    let view = f.controller.getSnapshot().view;
    assert.equal(view.messages.length, 51);
    assert.equal(view.messages[0].number, '1'); assert.equal(view.messages.at(-1).number, '101');
    assert.equal(view.messages.at(-1).body, 'The acknowledged newest reply');
    assert.equal(view.nextAfter, '50', 'The acknowledged tail must not skip unread messages51–100');
    while (f.controller.getSnapshot().view.nextAfter) await f.controller.moreMessages();
    view = f.controller.getSnapshot().view;
    assert.equal(view.messages.length, 101); assert.equal(view.nextAfter, null);
    assert.deepEqual(view.messages.map(message => message.number), Array.from({ length: 101 }, (_, i) => String(i + 1)));
    assert.equal(view.messages.filter(message => message.number === '101').length, 1);
    assert.equal(view.messages.at(-1).body, 'The acknowledged newest reply');
  });

  test('failed post-reply refresh preserves the acknowledgement without making the confirmed write uncertain', async () => {
    let reads = 0;
    const f = fixture({ read: (input, _signal, _server, result) => {
      if (++reads === 2) throw fail(503); return result('read', input);
    } });
    await f.controller.open(binding(), id);
    f.controller.edit({ body: 'Confirmed despite refresh failure' }); await f.controller.reply();
    const state = f.controller.getSnapshot();
    assert.equal(state.phase, 'ready'); assert.equal(state.uncertain, false); assert.equal(state.refreshRequired, true);
    assert.equal(state.view.messages.at(-1).body, 'Confirmed despite refresh failure');
    assert.equal(state.notice, 'unavailable');
    await f.controller.retry(); f.controller.edit({ body: 'Another draft' }); await f.controller.reply();
    assert.equal(f.calls.filter(call => call.operation === 'replyRequester').length, 1);
  });

  test('an admitted requester can compose and create while history is still pending', async () => {
    const history = deferred();
    const f = fixture({ listOwn: () => history.promise });
    const opening = f.controller.open(binding());
    assert.equal(f.controller.getSnapshot().phase, 'ready');
    assert.equal(f.controller.getSnapshot().history, 'loading');
    f.controller.edit({ subject: 'Synthetic subject', body: 'Synthetic body' });
    assert.equal(await f.controller.create(), id);
    assert.deepEqual(f.calls.map(call => call.operation), ['listOwn', 'create']);
    assert.equal(f.calls[0].signal.aborted, true);
    history.resolve(f.result('listOwn', {})); await opening;
    assert.deepEqual(f.controller.getSnapshot().tickets, []);
    assert.equal(f.controller.getSnapshot().notice, 'saved');
  });

  test('a failed history request can be retried without clearing the current draft, and denial still conceals', async () => {
    const history = deferred(); let attempts = 0;
    const f = fixture({ listOwn: (input, _signal, _server, result) => {
      if (++attempts === 1) return history.promise;
      if (attempts === 3) throw fail(403);
      return result('listOwn', input);
    } });
    const opening = f.controller.open(binding());
    f.controller.edit({ subject: 'Unsent subject', body: 'Unsent body' });
    history.reject(fail(503)); await opening;
    assert.equal(f.controller.getSnapshot().phase, 'ready');
    assert.equal(f.controller.getSnapshot().history, 'unavailable');
    await f.controller.refresh();
    assert.equal(f.controller.getSnapshot().history, 'ready');
    assert.equal(f.controller.getSnapshot().subject, 'Unsent subject');
    assert.equal(f.controller.getSnapshot().body, 'Unsent body');
    await f.controller.refresh();
    empty(f.controller);
    assert.equal(f.controller.getSnapshot().notice, 'accessLost');
  });

  test('an uncertain creation retry returns its validated new ticket destination without rereading history', async () => {
    let attempts = 0;
    const f = fixture({ create: (input, _signal, _server, result) => {
      if (++attempts === 1) throw fail(503); return result('create', input);
    } });
    await f.controller.open(binding());
    f.controller.edit({ subject: 'Synthetic subject', body: 'Synthetic body' });
    assert.equal(await f.controller.create(), null);
    assert.equal(f.controller.getSnapshot().uncertain, true);
    assert.equal(await f.controller.retry(), id);
    assert.equal(f.controller.getSnapshot().phase, 'ready');
    const sent = f.calls.filter(call => call.operation === 'create');
    assert.equal(sent.length, 2); assert.deepEqual(sent[0].input, sent[1].input);
    assert.deepEqual(f.calls.map(call => call.operation), ['listOwn', 'create', 'create']);
  });

  test('a late create or retry receipt cannot navigate a different account', async () => {
    for (const retry of [false, true]) {
      const receipt = deferred(); let attempts = 0, oldResult;
      const f = fixture({ create: (input, _signal, _server, result) => {
        if (++attempts === 1 && retry) throw fail(503);
        oldResult = result('create', input); return receipt.promise;
      } });
      await f.controller.open(binding());
      f.controller.edit({ subject: 'Synthetic A subject', body: 'Synthetic A body' });
      const first = f.controller.create();
      if (retry) assert.equal(await first, null);
      const creating = retry ? f.controller.retry() : first;
      const request = f.calls.at(-1);
      assert.equal(request.operation, 'create');
      f.server.viewerUserId = 'synthetic-b'; f.server.viewerSessionId = 'synthetic-session-b';
      f.server.ticket = { ...row(), id: otherId, subject: 'Synthetic B subject',
        requester: { userId: 'synthetic-b', fullName: 'Synthetic B requester', role: 'requester' } };
      await f.controller.open(binding('requester', 'synthetic-b', 'synthetic-session-b'));
      assert.equal(request.signal.aborted, true);
      receipt.resolve(oldResult);
      assert.equal(await creating, null, 'A late receipt cannot navigate a newly admitted account');
      assert.equal(f.controller.getSnapshot().binding.userId, 'synthetic-b');
      assert.equal(f.controller.getSnapshot().tickets[0].id, otherId);
    }
  });

  test('duplicate submit is blocked and concealment aborts a pending write without replay', async () => {
    const gate = deferred();
    const f = fixture({ create: () => gate.promise }); await f.controller.open(binding());
    f.controller.edit({ subject: 'Synthetic subject', body: 'Synthetic body' });
    const creating = f.controller.create(); await f.controller.create();
    assert.equal(f.calls.filter(call => call.operation === 'create').length, 1);
    const sent = f.calls.find(call => call.operation === 'create');
    f.controller.conceal(); empty(f.controller); assert.equal(sent.signal.aborted, true);
    gate.resolve(f.result('create', sent.input)); await creating; empty(f.controller);
    await f.controller.open(binding()); assert.equal(f.calls.filter(call => call.operation === 'create').length, 1);
  });

  test('mismatched mutation action, ticket, access target or approval state is never confirmed', async () => {
    for (const change of [{ action: 'ticket.resolved' }, { ticketId: otherId }, { ticketId: 'not-a-uuid' }]) {
      const f = fixture({ replyRequester: (input, _signal, _server, result) => ({ ...result('replyRequester', input), ...change }) });
      await f.controller.open(binding(), id); f.controller.edit({ body: 'Synthetic body' }); await f.controller.reply(); empty(f.controller);
      assert.notEqual(f.controller.getSnapshot().notice, 'saved');
    }
    for (const change of [{ targetUserId: 'wrong-target' }, { approved: false }, { membershipRevision: 99 }, { action: 'staff.revoked' }]) {
      const f = fixture({ setAccess: (input, _signal, _server, result) => ({ ...result('setAccess', input), ...change }) });
      await f.controller.open(binding('staff')); await f.controller.loadAccess();
      await f.controller.setAccess(f.controller.getSnapshot().access.members[0]); empty(f.controller);
      assert.notEqual(f.controller.getSnapshot().notice, 'saved');
    }
  });

  test('late mutation viewer/session mismatch clears saved drafts and current permissions', async () => {
    for (const field of ['viewerUserId', 'viewerSessionId']) {
      const f = fixture({ replyRequester: (input, _signal, _server, result) => ({ ...result('replyRequester', input), [field]: 'changed' }) });
      await f.controller.open(binding(), id); f.controller.edit({ body: 'Synthetic body' }); await f.controller.reply(); empty(f.controller);
    }
  });

  test('conflicts require refresh and do not silently replace the frozen action with current revisions', async () => {
    const f = fixture({ resolve: async () => { throw fail(409); } }); await f.controller.open(binding('staff'), id);
    await f.controller.resolve(); assert.equal(f.controller.getSnapshot().notice, 'changed');
    await f.controller.retry(); await f.controller.resolve();
    assert.equal(f.calls.filter(call => call.operation === 'resolve').length, 1);
    await f.controller.refresh(); assert.equal(f.controller.getSnapshot().phase, 'ready');
    assert.equal(f.controller.getSnapshot().notice, null);
  });

  test('assignment and eligibility commands bind actor and selected target generations', async () => {
    const f = fixture(); await f.controller.open(binding('staff'), id); await f.controller.loadStaff();
    f.controller.edit({ selectedStaff: 'synthetic-staff' }); await f.controller.assign();
    const assigned = f.calls.find(call => call.operation === 'assign').input;
    assert.equal(assigned.expectedRevision, 1); assert.equal(assigned.staffRevision, 1); assert.equal(assigned.membershipRevision, 1);
    assert.equal(assigned.targetStaffRevision, 2); assert.equal(assigned.targetMembershipRevision, 3);
    await f.controller.open(binding('staff')); await f.controller.loadAccess();
    const target = f.controller.getSnapshot().access.members[0]; await f.controller.setAccess(target);
    const changed = f.calls.find(call => call.operation === 'setAccess').input;
    assert.equal(changed.expectedRevision, 0); assert.equal(changed.targetMembershipRevision, 1); assert.equal(changed.approved, true);
  });

  test('a parent concealing during loading prevents a subsequent request', async () => {
    const f = fixture();
    f.controller.subscribe(() => { if (f.controller.getSnapshot().history === 'loading') f.controller.conceal(); });
    await f.controller.open(binding()); empty(f.controller); assert.equal(f.calls.length, 0);
  });

  test('each visibility listener order waits for parent admission and loads only the selected thread', async () => {
    for (const parentFirst of [true, false]) {
      const f = fixture(), initial = binding('staff');
      const listeners = new Set(), visibilityListeners = new Set();
      let current = initial, admission = deferred(), returns = 0;
      const visibility = { hidden: false, addEventListener(_type, fn) { visibilityListeners.add(fn); },
        removeEventListener(_type, fn) { visibilityListeners.delete(fn); } };
      const publish = binding => { current = binding; listeners.forEach(fn => fn()); };
      function onParentVisibility() {
        if (visibility.hidden) publish(null);
        else { returns++; void admission.promise.then(publish); }
      }
      const parent = { binding: () => current, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        conceal() { assert.fail('Support does not own parent concealment'); },
        async resume() { assert.fail('Support does not request foreground admission'); }, deny() {} };
      if (parentFirst) visibilityListeners.add(onParentVisibility);
      const stop = connectGeneralSupportBoundary(parent, f.controller, id, visibility);
      if (!parentFirst) visibilityListeners.add(onParentVisibility);
      const flush = () => new Promise(resolve => globalThis.setImmediate(resolve));
      const show = visible => { visibility.hidden = !visible; visibilityListeners.forEach(fn => fn()); };
      await flush(); assert.equal(f.controller.getSnapshot().phase, 'ready');
      show(false); empty(f.controller);
      show(true); await flush(); empty(f.controller);
      admission.resolve(null); await flush(); empty(f.controller);
      assert.deepEqual(f.calls.map(call => call.operation), ['readStaff']);

      admission = deferred();
      show(false); show(true);
      admission.resolve(initial); await flush();
      assert.equal(f.controller.getSnapshot().phase, 'ready');
      assert.equal(returns, 2);
      assert.deepEqual(f.calls.map(call => [call.operation, call.input.ticketId]), [['readStaff', id], ['readStaff', id]]);
      publish(null); empty(f.controller);
      stop(); empty(f.controller); assert.equal(listeners.size, 0); assert.equal(visibilityListeners.size, 1);
    }
  });

  test('a visibility event alone cannot reopen from a cached parent binding', async () => {
    const f = fixture(); let current = binding(), parentChanged, visibilityChanged;
    const parent = { binding: () => current, subscribe(fn) { parentChanged = fn; return () => {}; },
      conceal() { assert.fail('Support does not own parent concealment'); },
      async resume() { assert.fail('Support does not request foreground admission'); }, deny() {} };
    const visibility = { hidden: false, addEventListener(_type, fn) { visibilityChanged = fn; }, removeEventListener() {} };
    const stop = connectGeneralSupportBoundary(parent, f.controller, id, visibility);
    const flush = () => new Promise(resolve => globalThis.setImmediate(resolve));
    await flush(); assert.equal(f.controller.getSnapshot().phase, 'ready');
    visibility.hidden = true; visibilityChanged(); empty(f.controller);
    visibility.hidden = false; visibilityChanged(); await flush(); empty(f.controller);
    assert.equal(f.calls.length, 1);
    current = null; parentChanged();
    current = binding(); parentChanged(); await flush();
    assert.equal(f.controller.getSnapshot().phase, 'ready'); assert.equal(f.calls.length, 2);
    stop();
  });

  test('a disposed mount cannot open a ticket when the effect is replayed', async () => {
    const f = fixture(), current = binding();
    const parent = { binding: () => current, subscribe() { return () => {}; }, conceal() {}, async resume() {}, deny() {} };
    connectGeneralSupportBoundary(parent, f.controller, id)();
    const stop = connectGeneralSupportBoundary(parent, f.controller, id);
    await new Promise(resolve => globalThis.setImmediate(resolve));
    assert.deepEqual(f.calls.map(call => [call.operation, call.input.ticketId]), [['read', id]]);
    assert.equal(f.controller.getSnapshot().phase, 'ready');
    stop();
  });
});

describe('Signed-in HTTP client', { concurrency: false }, async () => {
  const { Response, AbortController, TextEncoder } = globalThis;

  const output = await compileSource('http-client');
  const loaded = { exports: {} };
  new Function('module', 'exports', output)(loaded, loaded.exports);
  const { createGeneralSupportClient, GeneralSupportRequestError } = loaded.exports;
  const viewer = { viewerUserId: 'synthetic-requester', viewerSessionId: 'synthetic-session' };
  const list = () => ({ ...viewer, tickets: [], nextAfterId: null });
  async function withFetch(fetch, work) {
    const previous = globalThis.fetch; globalThis.fetch = fetch;
    try { await work(); } finally { globalThis.fetch = previous; }
  }
  const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

  test('support transport keeps cookies on an exact local endpoint and projects operation fields', async () => {
    for (const endpoint of ['https://example.invalid/api', '//example.invalid/api', '/api/../support', '/api/support?x=1', '/api/support#x']) {
      assert.throws(() => createGeneralSupportClient(endpoint));
    }
    await withFetch(async (url, options) => {
      assert.equal(url, '/api/general-support');
      assert.equal(options.credentials, 'same-origin'); assert.equal(options.cache, 'no-store'); assert.equal(options.redirect, 'error');
      assert.deepEqual(JSON.parse(options.body), { operation: 'listOwn', input: { limit: 25 } });
      return json({ data: list() });
    }, async () => {
      const result = await createGeneralSupportClient().request('listOwn', { limit: 25, actorUserId: 'forged', emailVerified: true, role: 'admin' });
      assert.deepEqual(result, list());
    });
  });

  test('every result requires actual viewer user and session binding and the expected DTO', async () => {
    for (const result of [{ tickets: [], nextAfterId: null }, { ...list(), viewerSessionId: '' },
      { ...list(), tickets: [{ id: 'malformed' }] }, { ...list(), nativeToken: 'must-not-enter-the-store' }]) {
      await withFetch(async () => json({ data: result }), async () => {
        await assert.rejects(createGeneralSupportClient().request('listOwn', {}), error => error.statusCode === 502);
      });
    }
  });

  test('remote error prose never replaces local catalog copy; redirects and HTML fail closed', async () => {
    await withFetch(async () => json({ code: 'GENERAL_SUPPORT_CHANGED', message: 'untrusted remote prose' }, 409), async () => {
      await assert.rejects(createGeneralSupportClient().request('listOwn', {}), error => {
        assert.ok(error instanceof GeneralSupportRequestError); assert.equal(error.statusCode, 409);
        assert.equal(error.code, 'GENERAL_SUPPORT_CHANGED'); assert.doesNotMatch(error.message, /untrusted/); return true;
      });
    });
    for (const response of [new Response('<p>not JSON</p>', { headers: { 'content-type': 'text/html' } }),
      Object.defineProperty(json({ data: list() }), 'redirected', { value: true })]) {
      await withFetch(async () => response, async () => {
        await assert.rejects(createGeneralSupportClient().request('listOwn', {}), error => error.statusCode === 502);
      });
    }
  });

  test('the response reader enforces its JSON expansion budget and honors cancellation', async () => {
    await withFetch(async () => new Response(new Uint8Array(12_582_913), { headers: { 'content-type': 'application/json' } }), async () => {
      await assert.rejects(createGeneralSupportClient().request('listOwn', {}), error => error.statusCode === 502);
    });
    const abort = new AbortController();
    await withFetch(async () => { abort.abort(); return json({ data: list() }); }, async () => {
      await assert.rejects(createGeneralSupportClient().request('listOwn', {}, abort.signal), error => error.name === 'AbortError');
    });
  });

  test('a full valid message page remains readable when JSON escapes expand its wire size', async () => {
    const now = '2026-11-09T12:00:00.000Z';
    const body = '\u0001'.repeat(32767) + 'x';
    const author = { userId: viewer.viewerUserId, fullName: '\u0001'.repeat(4095) + 'x', role: 'requester' };
    const data = { ...viewer,
      ticket: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', subject: 'Synthetic response size check',
        status: 'open', revision: 50, requester: author, assignee: null,
        createdAt: now, updatedAt: now, resolvedAt: null },
      messages: Array.from({ length: 50 }, (_, index) => ({
        id: `cccccccc-cccc-4ccc-8ccc-${String(index + 1).padStart(12, '0')}`,
        number: String(index + 1), body, author, createdAt: now,
      })), nextAfter: null,
      permissions: { requester: true, staffRevision: null, membershipRevision: null, assign: false, resolve: false },
    };
    const wire = JSON.stringify({ data });
    assert.ok(new TextEncoder().encode(wire).length > 11_000_000);
    await withFetch(async () => new Response(wire, { headers: { 'content-type': 'application/json' } }), async () => {
      const read = await createGeneralSupportClient().request('read', { ticketId: data.ticket.id, limit: 50 });
      assert.equal(read.messages.length, 50);
      assert.equal(read.messages[49].body, body);
    });
  });
});
