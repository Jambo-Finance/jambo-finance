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
