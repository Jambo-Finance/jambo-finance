import { Buffer } from 'node:buffer';
import { createECDH, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import test, { describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { encryptProofCode, encryptCaseReply, hashCaseReply } from '@jambo-finance/mail/crypto';
import { createZeptoMailSender, readZeptoMailSettings, ZeptoMailAcknowledgmentError } from '@jambo-finance/mail/transport';
import { createDeliveryProcessor } from '../dist/process-delivery.js';
import { readWorkerSettings } from '../dist/settings.js';
import { PostgresDeliveryRepository } from '../dist/postgres-repository.js';
import { createSendPacer } from '../dist/rate-limit.js';
import { caseReplySourceId } from '@jambo-finance/mail/queue';
import { createStaffNoticeProcessor, PostgresStaffNoticeDeliveryRepository } from '../dist/staff-notice-delivery.js';
import { createStaffPushSender } from '../dist/staff-push.js';

const key = Buffer.alloc(32, 17);
const now = new Date('2030-01-01T00:00:00Z');
const base = {
  id: '11111111-1111-4111-8111-111111111111', kind: 'staff-reply',
  sourceId: '22222222-2222-4222-8222-222222222222', ticketId: '33333333-3333-4333-8333-333333333333',
  requesterUserId: 'synthetic-user', requesterGuestId: null,
  recipientEmail: 'synthetic@example.invalid', locale: 'en', origin: 'https://example.invalid',
  challengeGeneration: null, encryptedPayload: null, expiresAt: null,
  state: 'sending', attempts: 1, revision: 2,
  attemptToken: '44444444-4444-4444-8444-444444444444', leaseExpiresAt: new Date('2030-01-01T00:01:00Z'), replayCount: 0,
};

function captureZeptoMail(fixture, respond = () => Response.json({ data: [{ code: 'EM_104' }], request_id: 'req-worker-fixture' })) {
  const requests = [];
  const settings = readZeptoMailSettings({ ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
    ZEPTOMAIL_FROM_ADDRESS: 'worker@example.invalid', ZEPTOMAIL_SEND_TOKEN: 'synthetic-key',
    ZEPTOMAIL_REPLY_TO_ADDRESS: 'replies@example.invalid' });
  fixture.setSend(createZeptoMailSender(settings, async (_, init) => {
    requests.push(JSON.parse(init.body));
    return respond();
  }));
  return requests;
}

function fixture(changes = {}) {
  let record = { ...base, ...changes };
  const calls = { sent: [], eligibility: 0, accepted: [], skipped: [], failed: [], logs: [] };
  let eligibility = async () => null;
  let send = async () => 'synthetic-provider-id';
  let acceptance = async () => true;
  let saveFailure = async () => true;
  const repository = {
    async claim(id) { assert.equal(id, base.id); return record; },
    async eligibility(value) { assert.equal(value, record); calls.eligibility++; return eligibility(); },
    async accepted(value, id) { calls.accepted.push({ value, id }); const saved = await acceptance(); if (saved) record = null; return saved; },
    async skipped(value, reason) { calls.skipped.push(reason); record = null; return true; },
    async failed(value, code, terminal) {
      calls.failed.push({ code, terminal });
      const saved = await saveFailure();
      if (saved && terminal && code === 'transport-failed') record = 'review-required';
      return saved;
    },
  };
  const process = createDeliveryProcessor({ repository, origin: base.origin, deliveryKey: key, now: () => now,
    async send(message, signal) { calls.sent.push(message); assert.ok(signal); return send(message, signal); },
    log(event) { calls.logs.push(event); } });
  return { process, calls, repository,
    setEligibility(value) { eligibility = value; }, setSend(value) { send = value; },
    setAcceptance(value) { acceptance = value; }, setFailure(value) { saveFailure = value; } };
}

test('authorized notice saves ZeptoMail acceptance, then boss acknowledgement retry does not resend', async () => {
  const f = fixture();
  const requests = captureZeptoMail(f);
  assert.equal((await f.process(base.id)).state, 'accepted');
  assert.equal((await f.process(base.id)).state, 'already-terminal');
  assert.equal(f.calls.sent.length, 1);
  assert.equal(f.calls.eligibility, 2);
  assert.equal(f.calls.accepted[0].id, 'zeptomail:req-worker-fixture');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].client_reference, base.id);
  assert.deepEqual(requests[0].reply_to, [{ address: 'support@jambofinance.com' }]);
  const logs = JSON.stringify(f.calls.logs);
  assert.ok(!logs.includes(base.recipientEmail));
  assert.ok(!logs.includes('req-worker-fixture'));
  assert.ok(!logs.includes(base.ticketId));
});

test('all General Support notices use the support mailbox with the configured From', async () => {
  for (const kind of ['received', 'staff-reply', 'resolved']) {
    const f = fixture({ kind });
    const requests = captureZeptoMail(f);
    assert.equal((await f.process(base.id)).state, 'accepted');
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].from, { address: 'worker@example.invalid' });
    assert.deepEqual(requests[0].reply_to, [{ address: 'support@jambofinance.com' }]);
    assert.deepEqual(requests[0].to, [{ email_address: { address: base.recipientEmail } }]);
    assert.equal(requests[0].client_reference, base.id);
  }
});

test('the internal queue notice uses the exact staff ticket link and fixed mailbox', async () => {
  const taxFilingCaseId = '55555555-5555-4555-8555-555555555555';
  for (const locale of ['en', 'sw']) {
    const readCatalog = async family => JSON.parse(await readFile(new URL(
      `../../../packages/mail/src/message-catalogs/${family}/${locale}.json`, import.meta.url), 'utf8'));
    const general = await readCatalog('general-support');
    const caseSupport = await readCatalog('case-support');
    assert.notEqual(general.queueNotice.subject, caseSupport.subject);
    const cases = [
      { record: { kind: 'support-queue' }, route: `general-support/${base.ticketId}`, subject: general.queueNotice.subject },
      { record: { kind: 'case-support-queue', ticketId: null, taxFilingCaseId },
        route: `conversations/${taxFilingCaseId}`, subject: caseSupport.subject },
    ];
    for (const { record, route, subject } of cases) {
      const f = fixture({ ...record, locale, requesterUserId: null, recipientEmail: 'support@jambofinance.com',
        subject: 'Synthetic private ticket subject', body: 'Synthetic private ticket body' });
      const requests = captureZeptoMail(f);
      assert.equal((await f.process(base.id)).state, 'accepted');
      assert.equal((await f.process(base.id)).state, 'already-terminal');
      assert.equal(requests.length, 1);
      const [request] = requests;
      const url = `${base.origin}/${locale}/staff/work/${route}`;
      assert.deepEqual(request.from, { address: 'support@jambofinance.com' });
      assert.deepEqual(request.to, [{ email_address: { address: 'support@jambofinance.com' } }]);
      assert.equal(request.client_reference, base.id);
      assert.equal(request.subject, subject);
      assert.equal(Object.hasOwn(request, 'reply_to'), false);
      assert.ok(request.htmlbody.includes(url));
      assert.ok(request.textbody.includes(url));
      assert.ok(!JSON.stringify(request).includes('Synthetic private ticket'));
    }
  }
});

describe('Staff notices', () => {
  const staff = { id: base.id, noticeId: base.sourceId, noticeScope: 'general-support', subscriptionId: null, channel: 'email',
    recipientEmail: base.recipientEmail, locale: 'sw', attempts: 1, attemptToken: base.attemptToken };
  const emailTarget = { channel: 'email', noticeScope: 'general-support', ticketId: base.ticketId, kind: 'assigned', email: base.recipientEmail };
  const subscription = { id: base.sourceId, sessionId: 'synthetic-session', endpoint: 'https://fcm.googleapis.com/fcm/send/synthetic',
    p256dh: 'fixture-public-key', auth: 'fixture-auth-secret' };

  function staffFixture({ channel = 'email', noticeScope = 'general-support', read = async () => emailTarget, push, invalidPushConfiguration = false,
    send = async () => 'accepted-provider-fixture' } = {}) {
    const attempt = channel === 'email' ? { ...staff, noticeScope }
      : { ...staff, noticeScope, noticeId: null, subscriptionId: subscription.id, channel, recipientEmail: null };
    const seen = { finish: [], send: [], push: [], discarded: [] };
    let claimed = false;
    const process = createStaffNoticeProcessor({ origin: base.origin, emailPace: work => work(() => {}), pushPace: work => work(() => {}),
      invalidPushConfiguration,
      log(event) { assert.ok(!JSON.stringify(event).includes(staff.recipientEmail)); },
      repository: {
        async claim() { if (claimed) return null; claimed = true; return attempt; }, target: read,
        async finish(_attempt, state, reason) { seen.finish.push([state, reason]); },
        async discardSubscription(value) { seen.discarded.push(value.id); },
      },
      async send(message, signal) { seen.send.push(message); return send(message, signal); },
      push: push && (async (device, data) => { assert.deepEqual(device, subscription); seen.push.push(data); return push(device, data); }),
    });
    return { seen, run: (final = false) => process(staff.id, new AbortController().signal, final) };
  }

  test('email needs a current second eligibility read and ambiguity sends only once', async () => {
    let reads = 0;
    const revoked = staffFixture({ read: async () => ++reads === 1 ? emailTarget : null });
    await revoked.run();
    assert.equal(reads, 2);
    assert.deepEqual(revoked.seen.finish, [['skipped', 'recipient-unavailable']]);
    assert.deepEqual(revoked.seen.send, []);

    const uncertain = staffFixture({ send: async () => { throw new Error('Provider outcome unknown.'); } });
    await uncertain.run();
    await uncertain.run();
    assert.deepEqual(uncertain.seen.finish, [['failed', 'provider-acceptance-uncertain']]);
    assert.equal(uncertain.seen.send.length, 1);
    const [message] = uncertain.seen.send;
    assert.equal(message.omitReplyTo, true);
    assert.equal(message.clientReference, staff.id);
    assert.ok(message.text.includes(`${base.origin}/sw/staff/work/general-support/${base.ticketId}`));
  });

  test('Case assignment and reply alerts recheck authority after rendering and keep source scope exact', async () => {
    const target = { channel: 'email', noticeScope: 'tax-filing-case', taxFilingCaseId: base.ticketId,
      kind: 'assigned', email: base.recipientEmail };
    for (const kind of ['assigned', 'client-reply']) {
      const f = staffFixture({ noticeScope: 'tax-filing-case', read: async () => ({ ...target, kind }) });
      await f.run();
      assert.deepEqual(f.seen.finish, [['accepted', undefined]]);
      assert.equal(f.seen.send.length, 1);
      assert.equal(f.seen.send[0].omitReplyTo, true);
      assert.ok(f.seen.send[0].text.includes(`${base.origin}/sw/staff/work/conversations/${base.ticketId}`));
      assert.doesNotMatch(f.seen.send[0].text, /general-support\//);
    }
    for (const next of [null, { ...target, taxFilingCaseId: base.sourceId }, emailTarget, { ...target, kind: 'client-reply' }]) {
      let reads = 0;
      const f = staffFixture({ noticeScope: 'tax-filing-case', read: async () => ++reads === 1 ? target : next });
      await f.run();
      assert.equal(reads, 2);
      assert.deepEqual(f.seen.finish, [['skipped', 'recipient-unavailable']]);
      assert.equal(f.seen.send.length, 0);
    }
    const unavailable = staffFixture({ noticeScope: 'tax-filing-case', read: async () => { throw new Error('Synthetic database failure'); } });
    await assert.rejects(unavailable.run(), /another attempt/);
    assert.deepEqual(unavailable.seen.finish, [['pending', undefined]]);
    assert.equal(unavailable.seen.send.length, 0);
  });

  test('Case targets require a verified unchanged email and reject unsupported Push without a domain query', async () => {
    const row = { taxFilingCaseId: base.ticketId, kind: 'assigned', email: base.recipientEmail, verified: true };
    const attempt = { ...staff, noticeScope: 'tax-filing-case' };
    const pool = { async query() { return { rows: [row] }; } };
    const repository = new PostgresStaffNoticeDeliveryRepository(pool);
    assert.deepEqual(await repository.target(attempt), { channel: 'email', noticeScope: 'tax-filing-case',
      taxFilingCaseId: base.ticketId, kind: 'assigned', email: base.recipientEmail });
    row.verified = false;
    assert.equal(await repository.target(attempt), null);
    row.verified = true;
    row.email = 'changed@example.invalid';
    assert.equal(await repository.target(attempt), null);
    pool.query = () => assert.fail('Case Push must not read General Support or subscriptions.');
    assert.equal(await repository.target({ ...attempt, channel: 'push', subscriptionId: subscription.id }), null);
    assert.equal(await repository.target({ ...attempt, noticeScope: 'unrecognized' }), null);
  });

  test('a test push carries only generic metadata and removes its exact expired destination', async () => {
    const f = staffFixture({ channel: 'push', read: async () => ({ channel: 'push', subscription }), push: async () => 'endpoint-expired' });
    await f.run();
    assert.deepEqual(f.seen.push, [{ id: staff.id, locale: 'sw', test: true }]);
    assert.deepEqual(f.seen.discarded, [subscription.id]);
    assert.deepEqual(f.seen.finish, [['skipped', 'endpoint-expired']]);
  });

  test('only known temporary push failures retry within the attempt bound', async () => {
    const push = async () => 'retry';
    const read = async () => ({ channel: 'push', subscription });
    const active = staffFixture({ channel: 'push', read, push });
    await assert.rejects(active.run(), /another attempt/);
    assert.deepEqual(active.seen.finish, [['pending', undefined]]);
    const final = staffFixture({ channel: 'push', read, push });
    await final.run(true);
    assert.deepEqual(final.seen.finish, [['failed', 'provider-temporary']]);
  });

  test('malformed enabled Web Push is recorded as unavailable without blocking email or attempting Push', async () => {
    const malformed = staffFixture({ channel: 'push', invalidPushConfiguration: true, read: () => assert.fail('Push is paused') });
    await malformed.run();
    assert.deepEqual(malformed.seen.finish, [['failed', 'push-configuration-unavailable']]);
    const disabled = staffFixture({ channel: 'push', read: () => assert.fail('Push is disabled') });
    await disabled.run();
    assert.deepEqual(disabled.seen.finish, [['skipped', 'push-disabled']]);
    const email = staffFixture({ invalidPushConfiguration: true });
    await email.run();
    assert.deepEqual(email.seen.finish, [['accepted', undefined]]);
    assert.equal(email.seen.send.length, 1);
  });

  test('Web Push transport encrypts with VAPID and prohibits unrecognized destinations and redirects', async () => {
    const vapid = createECDH('prime256v1'), browser = createECDH('prime256v1');
    const publicKey = vapid.generateKeys('base64url'), privateKey = vapid.getPrivateKey('base64url');
    const p256dh = browser.generateKeys('base64url'), auth = randomBytes(16).toString('base64url');
    const signal = new AbortController().signal, requests = [];
    const send = createStaffPushSender({ publicKey, privateKey, subject: 'mailto:synthetic@example.invalid' }, async (url, init) => {
      requests.push({ url, init });
      return new Response(null, { status: 410 });
    });
    const payload = { id: staff.id, locale: 'en' };
    assert.equal(await send({ ...subscription, endpoint: 'https://private.example.invalid/synthetic', p256dh, auth }, payload, signal), 'rejected');
    assert.equal(await send({ ...subscription, p256dh, auth }, payload, signal), 'endpoint-expired');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].init.redirect, 'error');
    assert.equal(requests[0].init.signal, signal);
    assert.equal(new Headers(requests[0].init.headers).get('content-encoding'), 'aes128gcm');
    assert.equal(Buffer.from(requests[0].init.body).includes(Buffer.from(payload.id)), false);
  });
});

test('current recipient is rechecked after rendering and loss prevents external send', async () => {
  const f = fixture();
  let calls = 0;
  f.setEligibility(async () => ++calls === 1 ? null : 'recipient-unavailable');
  assert.deepEqual(await f.process(base.id), { deliveryId: base.id, state: 'skipped', reason: 'recipient-unavailable' });
  assert.equal(f.calls.sent.length, 0);
});

test('origin mismatch and revoked guest challenge never submit mail', async () => {
  const wrong = fixture({ origin: 'https://other.invalid' });
  assert.equal((await wrong.process(base.id)).reason, 'origin-mismatch');
  assert.equal(wrong.calls.sent.length, 0);
  for (const reason of ['expired', 'superseded', 'consumed', 'revoked']) {
    const f = fixture(); f.setEligibility(async () => reason);
    assert.equal((await f.process(base.id)).reason, reason);
    assert.equal(f.calls.sent.length, 0);
  }
});

test('proof code decrypts only after current eligibility and is absent from metadata logs', async () => {
  const proof = { ...base, kind: 'proof-code', requesterUserId: null,
    requesterGuestId: '55555555-5555-4555-8555-555555555555', challengeGeneration: 1,
    expiresAt: new Date('2030-01-01T00:10:00Z') };
  proof.encryptedPayload = encryptProofCode('987654', proof, key);
  const f = fixture(proof);
  const requests = captureZeptoMail(f);
  assert.equal((await f.process(base.id)).state, 'accepted');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].from, { address: 'worker@example.invalid' });
  assert.equal(Object.hasOwn(requests[0], 'reply_to'), false);
  assert.ok(requests[0].htmlbody.includes('987654'));
  assert.ok(!JSON.stringify(f.calls.logs).includes('987654'));
  const expired = fixture({ ...proof, expiresAt: new Date('2029-12-31T23:59:59Z') });
  assert.equal((await expired.process(base.id)).reason, 'expired');
  assert.equal(expired.calls.sent.length, 0);
});

test('tampered encrypted code is terminally failed without sending or leaking error details', async () => {
  const f = fixture({ kind: 'proof-code', requesterUserId: null,
    requesterGuestId: '55555555-5555-4555-8555-555555555555', challengeGeneration: 1,
    expiresAt: new Date('2030-01-01T00:10:00Z'), encryptedPayload: 'invalid' });
  await assert.rejects(f.process(base.id), /requires retry or review/);
  assert.deepEqual(f.calls.failed, [{ code: 'payload-invalid', terminal: true }]);
  assert.equal(f.calls.sent.length, 0);
});

test('consumed proof with an already-purged payload is skipped before decryption', async () => {
  const f = fixture({ kind: 'proof-code', requesterUserId: null,
    requesterGuestId: '55555555-5555-4555-8555-555555555555', challengeGeneration: 1,
    expiresAt: new Date('2030-01-01T00:10:00Z'), encryptedPayload: null });
  f.setEligibility(async () => 'consumed');
  assert.equal((await f.process(base.id)).reason, 'consumed');
  assert.equal(f.calls.sent.length, 0);
  assert.equal(f.calls.failed.length, 0);
});

test('timeout, unconfirmed receipt and missing receipt each hold after one provider call', async () => {
  for (const [send, reason] of [
    [async () => { throw new Error(`private provider detail ${base.recipientEmail}`); }, 'unconfirmed-acknowledgment'],
    [async () => { throw new ZeptoMailAcknowledgmentError('private detail', base.recipientEmail, 200); }, 'unconfirmed-acknowledgment'],
    [async () => 'malformed\nreceipt', 'invalid-acknowledgment'],
    [async () => undefined, 'invalid-acknowledgment'],
  ]) {
    const f = fixture();
    f.setSend(send);
    for (let job = 0; job < 2; job++) {
      assert.deepEqual(await f.process(base.id), { deliveryId: base.id, state: 'failed', reason: 'transport-failed' });
    }
    assert.equal(f.calls.sent.length, 1);
    assert.deepEqual(f.calls.failed, [{ code: 'transport-failed', terminal: true }]);
    assert.equal(f.calls.accepted.length, 0);
    assert.ok(!JSON.stringify(f.calls.logs).includes(base.recipientEmail));
    assert.deepEqual(f.calls.logs.filter(event => event.event === 'mail.attempt-failed'), [
      { event: 'mail.attempt-failed', deliveryId: base.id, reason },
    ]);
    assert.equal(f.calls.logs.filter(event => event.event === 'mail.outcome' && event.reason === 'provider-acceptance-uncertain').length, 2);
  }
});

test('ZeptoMail acknowledgment failures log only the delivery ID, fixed reason and observed HTTP status', async () => {
  const privateMarker = 'synthetic-private-marker';
  for (const [respond, reason, httpStatus] of [
    [() => { throw new Error(privateMarker); }, 'http-request', undefined],
    [() => new Response(privateMarker, { status: 429 }), 'http-status', 429],
    [() => new Response(privateMarker), 'unreadable-acknowledgment', 200],
    [() => Response.json({ data: [{ code: 'EM_104' }], request_id: `${privateMarker}\n` }), 'invalid-acknowledgment', 200],
  ]) {
    const f = fixture();
    const requests = captureZeptoMail(f, respond);
    assert.equal((await f.process(base.id)).state, 'failed');
    assert.equal((await f.process(base.id)).state, 'failed');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].client_reference, base.id);
    assert.equal(f.calls.accepted.length, 0);
    assert.deepEqual(f.calls.failed, [{ code: 'transport-failed', terminal: true }]);
    assert.deepEqual(f.calls.logs, [
      { event: 'mail.attempt-failed', deliveryId: base.id, reason, ...(httpStatus === undefined ? {} : { httpStatus }) },
      { event: 'mail.outcome', deliveryId: base.id, state: 'failed', reason: 'provider-acceptance-uncertain' },
      { event: 'mail.outcome', deliveryId: base.id, state: 'failed', reason: 'provider-acceptance-uncertain' },
    ]);
  }
});

test('a lost receipt write holds the delivery without sending again', async () => {
  for (const [save, reason] of [
    [async () => { throw new Error(`synthetic database interruption for ${base.recipientEmail}`); }, 'receipt-write-error'],
    [async () => false, 'receipt-write-no-match'],
  ]) {
    const f = fixture();
    const requests = captureZeptoMail(f);
    f.setAcceptance(save);
    assert.equal((await f.process(base.id)).state, 'failed');
    assert.equal((await f.process(base.id)).state, 'failed');
    assert.equal(requests.length, 1);
    assert.equal(f.calls.accepted.length, 1);
    assert.equal(f.calls.accepted[0].id, 'zeptomail:req-worker-fixture');
    assert.deepEqual(f.calls.failed, [{ code: 'transport-failed', terminal: true }]);
    assert.deepEqual(f.calls.logs.filter(event => event.event === 'mail.attempt-failed'), [
      { event: 'mail.attempt-failed', deliveryId: base.id, reason },
    ]);
    assert.ok(!f.calls.logs.some(event => event.state === 'accepted'));
    assert.doesNotMatch(JSON.stringify(f.calls.logs), /synthetic database|req-worker-fixture|@example\.invalid/);
  }
});

test('eligibility outage releases its token, with final queue attempt recorded for review', async () => {
  for (const finalQueueAttempt of [false, true]) {
    const f = fixture(); f.setEligibility(async () => { throw new Error('synthetic database outage'); });
    await assert.rejects(f.process(base.id, undefined, finalQueueAttempt), /requires retry or review/);
    assert.deepEqual(f.calls.failed, [{ code: 'eligibility-unavailable', terminal: finalQueueAttempt }]);
    assert.equal(f.calls.sent.length, 0);
  }
});

test('replaced attempt token cannot confirm success and aborted jobs do not send', async () => {
  const stale = fixture();
  stale.setAcceptance(async () => false);
  stale.setFailure(async () => false);
  await assert.rejects(stale.process(base.id), /requires retry or review/);
  assert.deepEqual(stale.calls.logs, [{ event: 'mail.attempt-failed', deliveryId: base.id, reason: 'receipt-write-no-match' }]);
  assert.ok(!stale.calls.logs.some(event => event.state === 'accepted'));
  const cancelled = fixture();
  const controller = new globalThis.AbortController(); controller.abort();
  await assert.rejects(cancelled.process(base.id, controller.signal));
  assert.equal(cancelled.calls.sent.length, 0);
});

test('claim recovery holds expired sends and older pending transport failures before another token can be issued', async () => {
  for (const row of [
    { ...base, databaseNow: new Date('2030-01-01T00:02:00Z'), lastFailureCode: null },
    { ...base, state: 'pending', attemptToken: null, leaseExpiresAt: null, databaseNow: now, lastFailureCode: 'transport-failed' },
  ]) {
    const sql = [];
    const client = {
      async query(statement) { sql.push(statement); return { rows: [row], rowCount: 1 }; },
      release() {},
    };
    const repository = new PostgresDeliveryRepository({ async connect() { return client; } });
    assert.equal(await repository.claim(base.id), 'review-required');
    assert.match(sql[1], /FOR UPDATE/);
    assert.match(sql[2], /state='failed'.*last_failure_code='transport-failed'/);
    assert.match(sql[2], /attempt_token=NULL,lease_expires_at=NULL/);
    assert.doesNotMatch(sql[2], /encrypted_payload|attempts=attempts\+1/);
    assert.equal(sql.at(-1), 'COMMIT');
  }
});

test('worker validates its private socket, polling policy, pacing and isolated delivery key', () => {
  const env = { DATABASE_URL: 'postgresql://synthetic.invalid/test', PUBLIC_APP_ORIGIN: base.origin,
    MAIL_DELIVERY_KEY: key.toString('base64'), MAIL_POLL_SECONDS: '5',
    ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
    ZEPTOMAIL_FROM_ADDRESS: 'synthetic@example.invalid', ZEPTOMAIL_SEND_TOKEN: 'synthetic-key',
    MAIL_WAKE_SOCKET_PATH: '/tmp/isolated-worker.sock', MAIL_WORKER_CONCURRENCY: '2', MAIL_SEND_STARTS_PER_SECOND: '4' };
  const settings = readWorkerSettings(env);
  assert.equal(settings.pollSeconds, 5);
  assert.equal(settings.concurrency, 2);
  assert.equal(settings.sendStartsPerSecond, 4);
  assert.equal(settings.socketPath, '/tmp/isolated-worker.sock');
  assert.equal(settings.zeptoMail.apiUrl, env.ZEPTOMAIL_API_URL);
  assert.throws(() => readWorkerSettings({ ...env, ZEPTOMAIL_SEND_TOKEN: undefined }), /ZEPTOMAIL_SEND_TOKEN/);
  assert.throws(() => readWorkerSettings({ ...env, MAIL_POLL_SECONDS: undefined }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_POLL_SECONDS: '0' }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_DELIVERY_KEY: undefined }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_WAKE_SOCKET_PATH: 'relative.sock' }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_WORKER_CONCURRENCY: '1.5' }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_WORKER_CONCURRENCY: '33' }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_SEND_STARTS_PER_SECOND: '0' }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_SEND_STARTS_PER_SECOND: '101' }));
  const vapid = createECDH('prime256v1');
  const publicKey = vapid.generateKeys('base64url'), privateKey = vapid.getPrivateKey('base64url');
  const requested = { ...env, STAFF_NOTICE_DELIVERY_ENABLED: 'true', STAFF_WEB_PUSH_ENABLED: 'true',
    STAFF_WEB_PUSH_PUBLIC_KEY: publicKey, STAFF_WEB_PUSH_PRIVATE_KEY: privateKey,
    STAFF_WEB_PUSH_SUBJECT: 'mailto:synthetic@example.invalid' };
  assert.deepEqual(readWorkerSettings(requested).push, { publicKey, privateKey, subject: requested.STAFF_WEB_PUSH_SUBJECT });
  const bad = readWorkerSettings({ ...requested, STAFF_WEB_PUSH_PRIVATE_KEY: Buffer.alloc(32, 9).toString('base64url') });
  assert.equal(bad.push, null);
  assert.equal(bad.invalidPushConfiguration, true);
  assert.equal(bad.staffNotices, true);
  assert.equal(bad.zeptoMail.apiUrl, env.ZEPTOMAIL_API_URL);
  assert.equal(readWorkerSettings({ ...env, STAFF_WEB_PUSH_ENABLED: 'true' }).invalidPushConfiguration, false);
});

test('parallel jobs space actual send starts while allowing provider requests to overlap', async () => {
  const pace = createSendPacer(20);
  const preparation = Promise.withResolvers();
  const firstProvider = Promise.withResolvers();
  const firstEntered = Promise.withResolvers();
  const deadline = new globalThis.AbortController();
  const starts = [];
  const first = pace(async markStarted => {
    firstEntered.resolve();
    await preparation.promise;
    markStarted();
    starts.push({ job: 1, time: performance.now() });
    await firstProvider.promise;
  });
  const rest = [2, 3].map(job => pace(async markStarted => {
    markStarted();
    starts.push({ job, time: performance.now() });
  }));
  try {
    await firstEntered.promise;
    await delay(10);
    assert.deepEqual(starts, [], 'Later requests cannot pass an unstarted first admission');
    preparation.resolve();
    const othersSent = await Promise.race([
      Promise.all(rest).then(() => true),
      delay(2000, false, { signal: deadline.signal }),
    ]);
    assert.ok(othersSent, 'Later starts must be possible while the first provider request remains open');
    assert.deepEqual(starts.map(value => value.job), [1, 2, 3]);
    for (let i = 1; i < starts.length; i++) {
      assert.ok(starts[i].time - starts[i - 1].time >= 45, 'Start pacing must not release a burst together');
    }
  } finally {
    deadline.abort();
    preparation.resolve();
    firstProvider.resolve();
    await Promise.all([first, ...rest]);
  }
});

test('pending guest access with no verified-session expiry can receive its current code', async () => {
  const proof = { ...base, kind: 'proof-code', requesterUserId: null,
    requesterGuestId: '55555555-5555-4555-8555-555555555555', challengeGeneration: 1 };
  const row = { generation: 1, recipient_email: base.recipientEmail,
    expires_at: new Date('2030-01-01T00:10:00Z'), consumed_at: null, superseded_at: null, eligible: true,
    ticket_id: base.ticketId, guest_id: proof.requesterGuestId, email: base.recipientEmail,
    state: 'pending', challenge_generation: 1, access_expires_at: null, now };
  const repository = new PostgresDeliveryRepository({ async query() { return { rows: [row] }; } });
  assert.equal(await repository.eligibility(proof), null);
  row.access_expires_at = new Date('2029-12-31T23:59:59Z');
  assert.equal(await repository.eligibility(proof), 'expired');
  row.access_expires_at = null; row.expires_at = new Date('2029-12-31T23:59:59Z');
  assert.equal(await repository.eligibility(proof), 'expired');
});

describe('Case delivery', () => {
  const key = Buffer.alloc(32, 31), now = new Date('2030-01-01T00:00:00Z');
  const base = { id: '11111111-1111-4111-8111-111111111111', kind: 'case-reply', ticketId: null,
    taxFilingCaseId: '22222222-2222-4222-8222-222222222222', caseMessageId: '33333333-3333-4333-8333-333333333333',
    requesterUserId: 'synthetic-client', requesterGuestId: null, membershipRevision: 3,
    recipientEmail: 'synthetic+client@example.invalid', locale: 'sw', origin: 'https://example.invalid',
    challengeGeneration: null, expiresAt: new Date('2030-01-02T00:00:00Z'), state: 'sending', attempts: 1, revision: 2,
    attemptToken: '44444444-4444-4444-8444-444444444444', leaseExpiresAt: new Date('2030-01-01T00:01:00Z'), replayCount: 0 };
  base.sourceId = caseReplySourceId(base.caseMessageId, base.requesterUserId);
  const action = `${base.origin}/${base.locale}/account/tax-filing-cases/${base.taxFilingCaseId}/conversation`;
  const payload = { subject: 'Synthetic case reply', html: `<p>Private message</p><a href="${action}">Open</a>`, text: `Private message\n${action}` };
  base.casePayloadHash = hashCaseReply(payload);
  base.encryptedPayload = encryptCaseReply(payload, base, key);
  function fixture(changes = {}) {
    let record = { ...base, ...changes }, eligibility = async () => null, send = async () => 'synthetic-provider';
    const calls = { sent: [], skipped: [], failed: [], logs: [], eligibility: 0 };
    const process = createDeliveryProcessor({ origin: base.origin, deliveryKey: key, now: () => now,
      repository: { async claim() { return record; }, async eligibility() { calls.eligibility++; return eligibility(); },
        async accepted() { record = null; return true; }, async skipped(_record, reason) { calls.skipped.push(reason); record = null; return true; },
        async failed(_record, code, terminal) { calls.failed.push({ code, terminal }); return true; } },
      async send(message, signal) { calls.sent.push(message); return send(message, signal); }, log(value) { calls.logs.push(value); } });
    return { process, calls, setEligibility(value) { eligibility = value; }, setSend(value) { send = value; } };
  }

  test('case worker sends authenticated snapshot and accepted acknowledgement retry cannot resend', async () => {
    const f = fixture();
    const requests = [];
    f.setSend(createZeptoMailSender(readZeptoMailSettings({
      ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email', ZEPTOMAIL_SEND_TOKEN: 'synthetic-key',
      ZEPTOMAIL_FROM_ADDRESS: 'worker@example.invalid', ZEPTOMAIL_REPLY_TO_ADDRESS: 'replies@example.invalid',
    }), async (_, init) => {
      requests.push(JSON.parse(init.body));
      return Response.json({ data: [{ code: 'EM_104' }], request_id: 'req-case-fixture' });
    }));
    assert.equal((await f.process(base.id)).state, 'accepted');
    assert.equal((await f.process(base.id)).state, 'already-terminal');
    assert.deepEqual(f.calls.sent, [{ to: base.recipientEmail, ...payload, clientReference: base.id, omitReplyTo: false }]);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].from, { address: 'worker@example.invalid' });
    assert.deepEqual(requests[0].reply_to, [{ address: 'replies@example.invalid' }]);
    assert.equal(f.calls.eligibility, 2);
    const logs = JSON.stringify(f.calls.logs);
    for (const privateValue of [base.recipientEmail, 'Private message', base.taxFilingCaseId, base.encryptedPayload, 'synthetic-provider']) assert.ok(!logs.includes(privateValue));
  });

  test('case recipient revocation after snapshot preparation cancels before the external handoff', async () => {
    const f = fixture(); let checks = 0;
    f.setEligibility(async () => ++checks === 1 ? null : 'revoked');
    assert.equal((await f.process(base.id)).reason, 'revoked');
    assert.equal(f.calls.sent.length, 0);
  });

  test('expired or differently bound case payload never reaches the sender', async () => {
    const expired = fixture({ expiresAt: new Date('2029-12-31T23:59:59Z') });
    assert.equal((await expired.process(base.id)).reason, 'expired');
    assert.equal(expired.calls.sent.length, 0);
    for (const update of [{ membershipRevision: 4 }, { requesterUserId: 'another-client' }, { caseMessageId: '55555555-5555-4555-8555-555555555555' }]) {
      const f = fixture(update);
      await assert.rejects(f.process(base.id), /requires retry or review/);
      assert.deepEqual(f.calls.failed, [{ code: 'payload-invalid', terminal: true }]);
      assert.equal(f.calls.sent.length, 0);
    }
  });

  test('ambiguous case transport failure holds the delivery for review', async () => {
    const f = fixture(); f.setSend(async () => { throw new Error('Synthetic acceptance timeout'); });
    assert.equal((await f.process(base.id)).state, 'failed');
    assert.deepEqual(f.calls.failed, [{ code: 'transport-failed', terminal: true }]);
    assert.ok(!f.calls.logs.some(value => value.state === 'accepted'));
  });

  test('case eligibility checks current message, client generation and verified address without a browser session', async () => {
    const queries = [], row = { revision: 3, revoked_at: null, email: base.recipientEmail, email_verified: true, databaseNow: now };
    const repo = new PostgresDeliveryRepository({ async query(sql, values) { queries.push({ sql, values }); return { rows: [row] }; } });
    assert.equal(await repo.eligibility(base), null);
    assert.deepEqual(queries[0].values, [base.taxFilingCaseId, base.caseMessageId, base.requesterUserId]);
    assert.ok(queries[0].sql.includes('m.tax_filing_case_id=$1 AND m.id=$2'));
    assert.ok(!queries[0].sql.includes('session'));
    assert.ok(!queries[0].sql.includes('staff_access'));
    row.revision = 4; assert.equal(await repo.eligibility(base), 'revoked');
    row.revision = 3; row.revoked_at = now; assert.equal(await repo.eligibility(base), 'revoked');
    row.revoked_at = null; row.email_verified = false; assert.equal(await repo.eligibility(base), 'recipient-unavailable');
    row.email_verified = true; row.email = 'changed@example.invalid'; assert.equal(await repo.eligibility(base), 'recipient-unavailable');
  });

  test('case source absence and malformed correlations cannot fall through to General notice eligibility', async () => {
    let queries = 0;
    const repo = new PostgresDeliveryRepository({ async query() { queries++; return { rows: [] }; } });
    assert.equal(await repo.eligibility(base), 'source-unavailable');
    assert.equal(await repo.eligibility({ ...base, taxFilingCaseId: null }), 'source-unavailable');
    assert.equal(queries, 1);
  });

  test('expired failed case payload is scrubbed on recovery without reopening the failed record', async () => {
    const queries = []; let released = false;
    const row = { ...base, state: 'failed', encryptedPayload: base.encryptedPayload,
      expiresAt: new Date('2029-12-31T23:59:59Z'), databaseNow: now };
    const client = { async query(sql) { queries.push(sql); return { rows: sql.includes('FROM mail_delivery') ? [row] : [], rowCount: 1 }; }, release() { released = true; } };
    const repo = new PostgresDeliveryRepository({ async connect() { return client; } });
    assert.equal(await repo.claim(base.id), null);
    assert.ok(queries.some(sql => sql.includes("payload_purge_reason='expired'")));
    assert.ok(!queries.some(sql => sql.includes("state='sending'")));
    assert.equal(queries.at(-1), 'COMMIT');
    assert.equal(released, true);
  });

  test('case acceptance and skip metadata purge ciphertext under the guarded attempt token', async () => {
    const calls = [], repo = new PostgresDeliveryRepository({ async query(sql, values) { calls.push({ sql, values }); return { rowCount: 1 }; } });
    assert.equal(await repo.accepted(base, 'synthetic-provider'), true);
    assert.equal(await repo.skipped(base, 'revoked'), true);
    for (const call of calls) {
      assert.ok(call.sql.includes('encrypted_payload=NULL'));
      assert.ok(call.sql.includes("kind IN ('proof-code','case-reply')"));
      assert.ok(call.sql.includes("state='sending' AND attempt_token=$2"));
    }
  });


  test('case recovery scrubs bounded expired payloads even when delayed cleanup jobs no longer exist', async () => {
    const calls = [], repo = new PostgresDeliveryRepository({ async query(sql, values) { calls.push({ sql, values }); return { rows: [{ id: base.id }] }; } });
    assert.equal(await repo.purgeExpiredCasePayloads(100), 1);
    assert.deepEqual(calls[0].values, [100]);
    assert.ok(calls[0].sql.includes("kind='case-reply' AND encrypted_payload IS NOT NULL"));
    assert.ok(calls[0].sql.includes('expires_at<=clock_timestamp()'));
    assert.ok(calls[0].sql.includes('FOR UPDATE SKIP LOCKED LIMIT $1'));
    assert.ok(!calls[0].sql.includes('application_jobs'));
    await assert.rejects(repo.purgeExpiredCasePayloads(101));
    await assert.rejects(repo.purgeExpiredCasePayloads(0));
  });


  test('database expiry blocks case send when the worker clock lags behind database time', async () => {
    const row = { revision: base.membershipRevision, revoked_at: null, email: base.recipientEmail,
      email_verified: true, databaseNow: new Date('2030-01-03T00:00:00Z') };
    const queries = [], repo = new PostgresDeliveryRepository({ async query(sql) { queries.push(sql); return { rows: [row] }; } });
    const f = fixture();
    f.setEligibility(() => repo.eligibility(base));
    assert.equal((await f.process(base.id)).reason, 'expired');
    assert.equal(f.calls.sent.length, 0);
    assert.ok(queries[0].includes('clock_timestamp() AS "databaseNow"'));
    row.databaseNow = new Date('invalid');
    await assert.rejects(repo.eligibility(base), /Database case time/);
  });
});
