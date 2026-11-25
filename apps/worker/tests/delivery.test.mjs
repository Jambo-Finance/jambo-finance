import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import process from 'node:process';
import { promisify } from 'node:util';
import { createECDH, createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import test, { describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { encryptProofCode, encryptCaseReply, hashCaseReply } from '@jambo-finance/mail/crypto';
import { createZeptoMailSender, readZeptoMailSettings, ZeptoMailAcknowledgmentError } from '@jambo-finance/mail/transport';
import { createDeliveryProcessor } from '../dist/process-delivery.js';
import { readWorkerSettings, requireCaseReferenceDatabaseUrl } from '../dist/settings.js';
import { drainMail } from '../dist/drain.js';
import { ZeptoMailReferenceError } from '../dist/zeptomail-reference.js';
import { caseReferenceQueueName, caseReferenceQueueOptions, createCaseReferenceJobs, validateCaseReferenceQueue, createCaseReferenceRateLimitSettlement } from '../dist/case-reference-jobs.js';
import { PostgresDeliveryRepository } from '../dist/postgres-repository.js';
import { createSendPacer } from '../dist/rate-limit.js';
import { caseReplySourceId } from '@jambo-finance/mail/queue';
import { createStaffNoticeProcessor, PostgresStaffNoticeDeliveryRepository } from '../dist/staff-notice-delivery.js';
import { createStaffPushSender } from '../dist/staff-push.js';
import { createCaseOutboundReferenceCapture, createCaseProviderExportSource } from '../dist/case-outbound-reference.js';
import { inspectCaseOutboundMime } from '@jambo-finance/case-mailbox/inspection';
import { readCaseLarkImapPassword } from '@jambo-finance/case-mailbox/lark';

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

function workerSettingsEnvironment() {
  return { DATABASE_URL: 'postgresql://synthetic.invalid/test', PUBLIC_APP_ORIGIN: base.origin,
    MAIL_DELIVERY_KEY: key.toString('base64'), MAIL_POLL_SECONDS: '5',
    ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
    ZEPTOMAIL_FROM_ADDRESS: 'synthetic@example.invalid', ZEPTOMAIL_SEND_TOKEN: 'synthetic-key',
    MAIL_WAKE_SOCKET_PATH: '/tmp/isolated-worker.sock', MAIL_WORKER_CONCURRENCY: '2', MAIL_SEND_STARTS_PER_SECOND: '4' };
}

test('worker validates its private socket, polling policy, pacing and isolated delivery key', () => {
  const env = workerSettingsEnvironment();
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

test('worker validates optional Lark credentials as exact canonical UTF-8 without normalizing the password', () => {
  const name = 'CASE_LARK_IMAP_PASSWORD_BASE64';
  const encode = value => Buffer.from(value, 'utf8').toString('base64');
  assert.equal(readCaseLarkImapPassword({}), undefined);
  assert.equal(readCaseLarkImapPassword({ [name]: undefined }), undefined);
  for (const password of ['SYNTHETIC_APP_PASSWORD_ONLY', ' literal spaces ', '\t', '\ufeffSYNTHETIC',
    'a'.repeat(4096), '\u754c'.repeat(4096), '\ud83d\ude00'.repeat(2048), '\ufffd']) {
    assert.equal(readCaseLarkImapPassword({ [name]: encode(password) }), password,
      'The supported password must retain every literal character');
  }
  const invalid = ['', ' ', 'not-base64!', 'Zg', 'Zg=', 'Zg===', 'Zh==', 'Zm9=', 'Zm_/',
    ' Zg==', 'Zg==\n', Buffer.from([0xc0, 0xaf]).toString('base64'),
    Buffer.from([0xed, 0xa0, 0x80]).toString('base64'), Buffer.from([0xf0, 0x9f]).toString('base64'),
    ...['\0', '\r', '\n', 'a'.repeat(4097), '\u754c'.repeat(4097), '\ud83d\ude00'.repeat(2049)].map(encode),
    'A'.repeat(16388), null, 1];
  for (const value of invalid) assert.throws(() => readCaseLarkImapPassword({ [name]: value }));
  for (const alias of ['', 'SYNTHETIC_RAW_ALIAS_MUST_NOT_BE_READ']) {
    assert.throws(() => readCaseLarkImapPassword({ CASE_LARK_IMAP_PASSWORD: alias }));
    assert.throws(() => readCaseLarkImapPassword({ CASE_LARK_IMAP_PASSWORD: alias, [name]: encode('synthetic') }));
  }
  const rejected = 'SYNTHETIC_PRIVATE_INVALID_PASSWORD\rDO_NOT_LOG';
  const encoded = encode(rejected);
  assert.throws(() => readCaseLarkImapPassword({ [name]: encoded }), error => {
    assert.equal(String(error).includes(rejected), false);
    assert.equal(String(error).includes(encoded), false);
    return true;
  });
});

test('worker validates a staged Lark credential without returning it or changing inactive settings', () => {
  const password = 'SYNTHETIC_STAGED_PRIVATE_PASSWORD_7x';
  const encoded = Buffer.from(password, 'utf8').toString('base64');
  const env = workerSettingsEnvironment();
  const baseline = readWorkerSettings(env);
  const staged = readWorkerSettings({ ...env, CASE_LARK_IMAP_PASSWORD_BASE64: encoded });
  try {
    assert.deepEqual(staged, baseline, 'Staging does not add clients, flags, secrets or authority to worker settings');
    const visible = JSON.stringify(staged);
    for (const forbidden of [password, encoded, 'CASE_LARK_IMAP_PASSWORD', 'lark']) assert.equal(visible.includes(forbidden), false);
    assert.throws(() => readWorkerSettings({ ...env, CASE_LARK_IMAP_PASSWORD_BASE64: '' }));
    assert.throws(() => readWorkerSettings({ ...env, CASE_LARK_IMAP_PASSWORD_BASE64: 'not-canonical!' }));
    assert.throws(() => readWorkerSettings({ ...env, CASE_LARK_IMAP_PASSWORD: password }));
  } finally {
    baseline.deliveryKey.fill(0); staged.deliveryKey.fill(0);
  }
});

test('worker validates its silent Case mailbox capability without loading startup or socket ports', async t => {
  const temporaryRoot = fileURLToPath(new URL('../../../docs/output/.tmp/', import.meta.url));
  await mkdir(temporaryRoot, { recursive: true });
  const fixture = await mkdtemp(join(temporaryRoot, 'case-mailbox-config-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const source = await readFile(new URL('../../../infrastructure/check-mail-worker.mjs', import.meta.url), 'utf8');
  const casePackage = fileURLToPath(new URL('../../../packages/case-mailbox/', import.meta.url));
  const workerSettingsModule = new URL('../dist/settings.js', import.meta.url).href;
  async function setup(name, legacy = false) {
    const directory = join(fixture, name);
    await mkdir(join(directory, 'mail-wake'), { recursive: true });
    await mkdir(join(directory, 'dist'), { recursive: true });
    await mkdir(join(directory, 'node_modules/@jambo-finance'), { recursive: true });
    await writeFile(join(directory, 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(join(directory, 'check-mail-worker.mjs'), source);
    await writeFile(join(directory, 'mail-wake/wake.js'),
      'throw new Error("Socket module must not load"); export function readMailWorkerSnapshot(){throw new Error("Socket must not run");}');
    await writeFile(join(directory, 'dist/settings.js'),
      `export { readWorkerSettings } from ${JSON.stringify(workerSettingsModule)};`);
    const target = join(directory, 'node_modules/@jambo-finance/case-mailbox');
    if (legacy) {
      await mkdir(target);
      await writeFile(join(target, 'package.json'), JSON.stringify({ name: '@jambo-finance/case-mailbox', type: 'module', exports: { './lark': './lark.js' } }));
      await writeFile(join(target, 'lark.js'), 'export const oldImageWithoutCredentialReader = true;');
    } else await symlink(casePackage, target, 'dir');
    return directory;
  }
  const modern = await setup('modern');
  const legacy = await setup('legacy', true);
  const encoded = Buffer.from('SYNTHETIC_CAPABILITY_PASSWORD_ONLY', 'utf8').toString('base64');
  const bootstrap = `import net from 'node:net'; import tls from 'node:tls'; import {pathToFileURL} from 'node:url';
    let contacted=false; const deny=()=>{contacted=true;throw new Error('Network forbidden');};
    net.connect=deny;net.createConnection=deny;net.Socket.prototype.connect=deny;tls.connect=deny;globalThis.fetch=deny;
    await import(pathToFileURL(process.argv[1]).href);if(contacted)process.exitCode=1;`;
  const execute = promisify(execFile);
  async function run(directory, args, fields) {
    const options = { cwd: directory, env: { PATH: process.env.PATH ?? '', NODE_ENV: 'production', ...workerSettingsEnvironment(), ...fields },
      timeout: 5000, maxBuffer: 65536 };
    try {
      const result = await execute(process.execPath, ['--input-type=module', '--eval', bootstrap,
        join(directory, 'check-mail-worker.mjs'), ...args], options);
      return { code: 0, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      assert.equal(typeof error.code, 'number', 'The bounded synthetic capability process must exit normally');
      return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    }
  }
  for (const { directory, args, fields, code } of [
    { directory: modern, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: encoded }, code: 0 },
    { directory: modern, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: encoded,
      STAFF_NOTICE_DELIVERY_ENABLED: 'true', STAFF_WEB_PUSH_ENABLED: 'true' }, code: 1 },
    { directory: modern, args: ['case-mailbox-config'], fields: {}, code: 1 },
    { directory: modern, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: '' }, code: 1 },
    { directory: modern, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: 'not-canonical!' }, code: 1 },
    { directory: modern, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD: 'SYNTHETIC_RAW_ALIAS' }, code: 1 },
    { directory: modern, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: encoded, MAIL_POLL_SECONDS: '0' }, code: 1 },
    { directory: modern, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: encoded, MAIL_DELIVERY_KEY: undefined }, code: 1 },
    { directory: legacy, args: ['case-mailbox-config'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: encoded }, code: 1 },
    { directory: modern, args: ['unknown-mode'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: encoded }, code: 1 },
    { directory: modern, args: ['case-mailbox-config', 'extra'], fields: { CASE_LARK_IMAP_PASSWORD_BASE64: encoded }, code: 1 },
  ]) {
    const result = await run(directory, args, fields);
    assert.equal(result.code, code);
    assert.equal(result.stdout, '', 'Capability checks must not print credentials or diagnostic payloads');
    assert.equal(result.stderr, '', 'Failures must remain silent');
  }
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
    assert.deepEqual(f.calls.sent, [{ to: base.recipientEmail, ...payload, clientReference: base.id, omitReplyTo: false,
      replyToAddress: 'taxfilings@jambofinance.com', caseDeliveryId: base.id }]);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].from, { address: 'worker@example.invalid' });
    assert.deepEqual(requests[0].reply_to, [{ address: 'taxfilings@jambofinance.com' }]);
    assert.equal(requests[0].client_reference, base.id);
    assert.deepEqual(requests[0].mime_headers, { 'X-Jambo-Finance-Delivery-ID': base.id });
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

describe('Case outbound references', () => {
  const scope = { mailbox: 'taxfilings', folder: 'INBOX' };
  const profileId = 'zeptomail-provider-export-v1';
  const parent = '<case-original@bounce-zem.jambofinance.com>';
  const originalExpiry = new Date('2030-01-02T00:00:00Z');
  const accepted = { deliveryId: base.id, providerMessageId: 'zeptomail:req-worker-fixture',
    recipientEmail: 'synthetic+client@example.invalid', expiresAt: originalExpiry };
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const copyRecord = row => ({ ...row, expiresAt: new Date(row.expiresAt) });
  const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  };
  function original(delivery = accepted, changes = {}) {
    const headers = { Date: 'Tue, 01 Jan 2030 00:00:00 +0000', 'Message-ID': parent,
      From: 'accounts@jambofinance.com', To: delivery.recipientEmail,
      'Reply-To': 'taxfilings@jambofinance.com', 'X-Jambo-Finance-Delivery-ID': delivery.deliveryId,
      'MIME-Version': '1.0', 'Content-Type': 'text/plain; charset=utf-8', ...changes };
    return Buffer.from(Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')
      + '\r\n\r\nSynthetic original email. No customer or tax data.\r\n');
  }
  function captureFixture({ state = { rows: [], blobs: new Map() }, delivery = accepted, bytes = original(delivery), source } = {}) {
    const calls = { read: 0, source: 0, preserve: 0, restore: 0, record: 0, lookup: 0 };
    const behavior = {};
    const repository = {
      async readAccepted(id, signal) {
        calls.read++; assert.equal(id, delivery.deliveryId); assert.ok(signal);
        return behavior.read ? behavior.read(id, signal) : copyRecord(delivery);
      },
      async record(row, signal) {
        calls.record++; assert.ok(signal);
        if (behavior.record) return behavior.record(row, signal);
        const existing = state.rows.find(value => value.mailbox === row.mailbox && value.deliveryId === row.deliveryId);
        if (existing) assert.equal(existing.rawSha256, row.rawSha256, 'conflicting originals cannot replace the first receipt');
        else state.rows.push(copyRecord(row));
        return copyRecord(existing ?? row);
      },
      async lookup(input, signal) {
        calls.lookup++; assert.ok(signal);
        return behavior.lookup ? behavior.lookup(input, signal)
          : state.rows.filter(row => row.mailbox === input.mailbox && row.messageId === input.parent).map(copyRecord);
      },
    };
    const custody = {
      async preserveRaw(input, signal) {
        calls.preserve++; assert.ok(signal); assert.equal(input.mailbox, scope.mailbox);
        if (behavior.preserve) return behavior.preserve(input, signal);
        const receipt = { storeId: 'case-raw', objectKey: `mail/raw/${scope.mailbox}/${input.sha256}`,
          objectVersion: 'version-1', byteCount: input.bytes.length, sha256: input.sha256 };
        state.blobs.set(receipt.objectKey, Buffer.from(input.bytes));
        return receipt;
      },
      async restoreRaw(receipt, signal) {
        calls.restore++; assert.ok(signal);
        if (behavior.restore) return behavior.restore(receipt, signal);
        assert.equal(receipt.objectVersion, 'version-1');
        const saved = state.blobs.get(receipt.objectKey);
        if (!saved) throw new Error('Synthetic missing original');
        return Buffer.from(saved);
      },
    };
    const options = { scope, fromAddress: 'accounts@jambofinance.com', sourceProfileId: profileId,
      repository, custody, source: source ?? { profileId, async readOriginal(row, signal) {
        calls.source++; assert.ok(signal);
        return behavior.source ? behavior.source(row, signal) : { bytes: Buffer.from(bytes), sha256: digest(bytes) };
      } } };
    return { state, calls, behavior, options, create: () => createCaseOutboundReferenceCapture(options) };
  }
  async function withPrivateExport(work) {
    const directoryRoot = fileURLToPath(new URL('../../../docs/output/.tmp/', import.meta.url));
    await mkdir(directoryRoot, { recursive: true });
    const directory = await mkdtemp(join(directoryRoot, 'case-reference-export-'));
    await chmod(directory, 0o700);
    const bytes = original(), paths = { eml: join(directory, `${accepted.deliveryId}.eml`),
      manifest: join(directory, `${accepted.deliveryId}.json`) };
    const manifest = { deliveryId: accepted.deliveryId, providerMessageId: accepted.providerMessageId, sha256: digest(bytes) };
    try {
      await writeFile(paths.eml, bytes, { mode: 0o600 });
      await writeFile(paths.manifest, JSON.stringify(manifest), { mode: 0o600 });
      return await work({ directory, bytes, paths, manifest });
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  test('a private provider export captures exact MIME and a fresh factory restores the persisted reference', async () => {
    await withPrivateExport(async ({ directory, bytes }) => {
      const source = createCaseProviderExportSource({ directory, profileId });
      const f = captureFixture({ source });
      const inspected = await inspectCaseOutboundMime(bytes, { deliveryId: accepted.deliveryId,
        fromAddress: f.options.fromAddress, recipientEmail: accepted.recipientEmail, replyToAddress: 'taxfilings@jambofinance.com' });
      const expected = { kind: 'delivered-rfc', mailbox: scope.mailbox, messageId: parent,
        rawSha256: inspected.rawSha256, deliveryId: accepted.deliveryId,
        recipientEmail: accepted.recipientEmail, expiresAt: originalExpiry };
      assert.deepEqual(await f.create().captureDelivery(accepted.deliveryId), expected);
      assert.deepEqual(await f.create().captureDelivery(accepted.deliveryId), expected);
      assert.equal(f.state.rows.length, 1);
      assert.equal(f.state.blobs.size, 1);
      assert.deepEqual(await f.create().lookup({ mailbox: scope.mailbox, parent }), [expected]);
      assert.deepEqual([...f.state.blobs.values()][0], bytes);
      assert.equal(f.calls.record, 2);
    });
  });

  test('wrong, duplicate and non-RFC outbound identity headers never reach custody or the index', async () => {
    const cases = [
      original(accepted, { To: 'another@example.invalid' }),
      original(accepted, { From: 'another@jambofinance.com' }),
      original(accepted, { 'Reply-To': 'accounts@jambofinance.com' }),
      original(accepted, { 'X-Jambo-Finance-Delivery-ID': '22222222-2222-4222-8222-222222222222' }),
      original(accepted, { 'Message-ID': 'zeptomail:req-worker-fixture' }),
      Buffer.from(original().toString().replace('From:', `Message-ID: ${parent}\r\nFrom:`)),
      original(accepted, { 'In-Reply-To': '<customer@sender.example>' }),
    ];
    for (const bytes of cases) {
      const f = captureFixture({ bytes });
      await assert.rejects(f.create().captureDelivery(accepted.deliveryId), /CASE_OUTBOUND_REFERENCE_MIME/);
      assert.equal(f.calls.preserve, 0);
      assert.equal(f.calls.record, 0);
    }
  });

  test('unaccepted deliveries and mismatched source hashes stop before preservation', async () => {
    const absent = captureFixture(); absent.behavior.read = async () => null;
    await assert.rejects(absent.create().captureDelivery(accepted.deliveryId), /NOT_ACCEPTED/);
    assert.deepEqual([absent.calls.source, absent.calls.preserve, absent.calls.record], [0, 0, 0]);
    const stale = captureFixture();
    stale.behavior.source = async () => ({ bytes: original(), sha256: 'a'.repeat(64) });
    await assert.rejects(stale.create().captureDelivery(accepted.deliveryId), /SOURCE/);
    assert.equal(stale.calls.preserve, 0);
    assert.equal(stale.calls.record, 0);
  });

  test('source Date mutation cannot extend the accepted delivery expiry', async () => {
    const f = captureFixture();
    f.behavior.source = async row => {
      row.expiresAt.setUTCFullYear(2099);
      return { bytes: original(), sha256: digest(original()) };
    };
    const result = await f.create().captureDelivery(accepted.deliveryId);
    assert.equal(result.expiresAt.getTime(), originalExpiry.getTime());
    assert.equal(f.state.rows[0].expiresAt.getTime(), originalExpiry.getTime());
    assert.equal(accepted.expiresAt.getUTCFullYear(), 2030);
    const changed = captureFixture();
    changed.behavior.record = async row => ({ ...row, expiresAt: new Date('2099-01-01T00:00:00Z') });
    await assert.rejects(changed.create().captureDelivery(accepted.deliveryId), /INDEX/);
  });

  test('failed capture retries independently and never resends accepted Case mail', async () => {
    const caseId = '22222222-2222-4222-8222-222222222222';
    const action = `${base.origin}/${base.locale}/account/tax-filing-cases/${caseId}/conversation`;
    const payload = { subject: 'Synthetic Case notice', text: `Synthetic Case message\n${action}`,
      html: `<p>Synthetic Case message</p><a href="${action}">Open</a>` };
    const record = { ...base, kind: 'case-reply', ticketId: null, recipientEmail: accepted.recipientEmail,
      taxFilingCaseId: caseId, caseMessageId: '33333333-3333-4333-8333-333333333333',
      membershipRevision: 3, expiresAt: originalExpiry, casePayloadHash: hashCaseReply(payload) };
    record.sourceId = caseReplySourceId(record.caseMessageId, record.requesterUserId);
    record.encryptedPayload = encryptCaseReply(payload, record, key);
    const outgoing = fixture(record), submitted = captureZeptoMail(outgoing);
    assert.equal((await outgoing.process(record.id)).state, 'accepted');
    const f = captureFixture();
    f.behavior.preserve = async () => { throw new Error('Synthetic storage outage'); };
    await assert.rejects(f.create().captureDelivery(record.id));
    assert.equal(f.state.rows.length, 0);
    f.behavior.preserve = undefined;
    assert.equal((await f.create().captureDelivery(record.id)).messageId, parent);
    assert.equal((await outgoing.process(record.id)).state, 'already-terminal');
    assert.equal(submitted.length, 1);
    assert.equal(outgoing.calls.accepted.length, 1);
    assert.equal(outgoing.calls.failed.length, 0);
  });

  test('exact custody readback is required before recording and on every lookup', async () => {
    const f = captureFixture();
    f.behavior.restore = async () => Buffer.from('Synthetic corrupt storage bytes');
    await assert.rejects(f.create().captureDelivery(accepted.deliveryId), /CUSTODY/);
    assert.equal(f.calls.record, 0);
    f.behavior.restore = undefined;
    await f.create().captureDelivery(accepted.deliveryId);
    f.state.blobs.set(f.state.rows[0].rawObjectKey, Buffer.from('Synthetic changed original'));
    await assert.rejects(f.create().lookup({ mailbox: scope.mailbox, parent }), /CUSTODY/);
  });

  test('lookup preserves two real references and refuses malformed or excessive ambiguity', async () => {
    const first = captureFixture(); await first.create().captureDelivery(accepted.deliveryId);
    const secondDelivery = { ...accepted, deliveryId: '22222222-2222-4222-8222-222222222222', providerMessageId: 'zeptomail:req-second' };
    const second = captureFixture({ state: first.state, delivery: secondDelivery });
    await second.create().captureDelivery(secondDelivery.deliveryId);
    const references = await first.create().lookup({ mailbox: scope.mailbox, parent });
    assert.deepEqual(references.map(value => value.deliveryId), [accepted.deliveryId, secondDelivery.deliveryId]);
    const valid = copyRecord(first.state.rows[1]);
    first.state.rows[1].recipientEmail = 'Malformed Address';
    await assert.rejects(first.create().lookup({ mailbox: scope.mailbox, parent }), /INDEX/);
    first.state.rows[1] = valid;
    first.state.rows.push({ ...valid, deliveryId: '33333333-3333-4333-8333-333333333333' });
    await assert.rejects(first.create().lookup({ mailbox: scope.mailbox, parent }), /INDEX/);
  });

  test('lookup rejects wrong scope, profile and pinned object version', async () => {
    const f = captureFixture(); await f.create().captureDelivery(accepted.deliveryId);
    assert.deepEqual(await f.create().lookup({ mailbox: 'another-scope', parent }), []);
    assert.deepEqual(await f.create().lookup({ mailbox: scope.mailbox, parent: accepted.providerMessageId }), []);
    const row = f.state.rows[0];
    row.sourceProfileId = 'another-profile';
    await assert.rejects(f.create().lookup({ mailbox: scope.mailbox, parent }), /INDEX/);
    row.sourceProfileId = profileId; row.rawObjectVersion = 'wrong-version';
    await assert.rejects(f.create().lookup({ mailbox: scope.mailbox, parent }));
  });

  test('aborting a stalled source or restore rejects promptly and late results cannot record', { timeout: 3000 }, async () => {
    for (const phase of ['source', 'restore']) {
      const f = captureFixture(), started = deferred(), late = deferred(), controller = new AbortController();
      f.behavior[phase] = async () => { started.resolve(); return late.promise; };
      const pending = f.create().captureDelivery(accepted.deliveryId, controller.signal);
      await started.promise;
      const stoppedAt = performance.now(); controller.abort();
      await assert.rejects(pending, /ABORTED/);
      assert.ok(performance.now() - stoppedAt < 1000);
      late.resolve(phase === 'source' ? { bytes: original(), sha256: digest(original()) } : original());
      await delay(0);
      assert.equal(f.calls.record, 0);
      if (phase === 'source') assert.equal(f.calls.preserve, 0);
    }
  });

  test('aborting a stalled lookup restore cannot return a late reference', { timeout: 3000 }, async () => {
    const f = captureFixture(); await f.create().captureDelivery(accepted.deliveryId);
    const started = deferred(), late = deferred(), controller = new AbortController();
    f.behavior.restore = async () => { started.resolve(); return late.promise; };
    const pending = f.create().lookup({ mailbox: scope.mailbox, parent }, controller.signal);
    await started.promise; controller.abort();
    await assert.rejects(pending, /ABORTED/);
    late.resolve(original()); await delay(0);
    assert.equal(f.state.rows.length, 1);
    assert.equal(f.calls.record, 1);
  });

  test('private export permissions, symlinks and manifest binding are enforced', async () => {
    const faults = [
      async ({ directory }) => chmod(directory, 0o755),
      async ({ paths }) => chmod(paths.eml, 0o644),
      async ({ paths }) => chmod(paths.manifest, 0o644),
      async ({ paths, bytes }) => { await writeFile(`${paths.eml}.target`, bytes, { mode: 0o600 });
        await rm(paths.eml); await symlink(`${paths.eml}.target`, paths.eml); },
      async ({ paths, manifest }) => writeFile(paths.manifest, JSON.stringify({ ...manifest, sha256: 'a'.repeat(64) })),
      async ({ paths, manifest }) => writeFile(paths.manifest, JSON.stringify({ ...manifest, providerMessageId: 'zeptomail:another-receipt' })),
      async ({ paths, manifest }) => writeFile(paths.manifest, JSON.stringify({ ...manifest, deliveryId: '22222222-2222-4222-8222-222222222222' })),
    ];
    for (const fault of faults) await withPrivateExport(async input => {
      await fault(input);
      const source = createCaseProviderExportSource({ directory: input.directory, profileId });
      await assert.rejects(source.readOriginal(copyRecord(accepted), new AbortController().signal), /SOURCE/);
    });
    await withPrivateExport(async ({ directory }) => {
      const link = `${directory}-link`;
      try {
        await symlink(directory, link);
        const source = createCaseProviderExportSource({ directory: link, profileId });
        await assert.rejects(source.readOriginal(copyRecord(accepted), new AbortController().signal), /SOURCE/);
      } finally { await rm(link, { force: true }); }
    });
  });

  function providerRecord(changes = {}) {
    return { ...accepted, evidenceKind: 'zeptomail-api-rfc', mailbox: scope.mailbox, messageId: parent,
      sourceProfileId: profileId, providerEmailReference: parent.slice(1, -1), mailAgentKey: 'synthetic-agent',
      fromAddress: 'accounts@jambofinance.com', processedAt: new Date('2030-01-01T00:00:01Z'),
      deliveredAt: new Date('2030-01-01T00:00:02Z'), acceptedAt: new Date('2030-01-01T00:00:03Z'),
      createdAt: new Date('2030-01-01T00:00:00Z'), ...changes };
  }
  function providerRow(record = providerRecord(), changes = {}) {
    return { mailbox: record.mailbox, delivery_id: record.deliveryId, provider_message_id: record.providerMessageId,
      recipient_email: record.recipientEmail, expires_at: record.expiresAt, internet_message_id: record.messageId,
      raw_sha256: null, raw_store_id: null, raw_object_key: null, raw_object_version: null, raw_byte_count: null,
      source_profile_id: record.sourceProfileId, evidence_kind: record.evidenceKind,
      provider_email_reference: record.providerEmailReference, provider_mailagent_key: record.mailAgentKey,
      provider_from_address: record.fromAddress, provider_processed_at: record.processedAt,
      provider_delivered_at: record.deliveredAt, delivery_accepted_at: record.acceptedAt,
      delivery_created_at: record.createdAt, delivery_matches: true, ...changes };
  }
  async function providerRepositoryFixture(changes = {}) {
    const { createCaseOutboundReferenceRepository } = await import('../dist/case-outbound-reference-repository.js');
    const calls = [], state = { rows: [], opens: 0, closes: 0, lostCommit: false, rejectFinal: false, ...changes };
    const delivery = providerRecord();
    const query = async (text, values = []) => {
      calls.push({ text, values });
      let rows = [];
      if (text.startsWith('INSERT INTO')) {
        if (!state.rows.length) state.rows.push(providerRow(providerRecord({
          deliveryId: values[1], providerMessageId: values[2], recipientEmail: values[3], expiresAt: values[4],
          messageId: values[5], sourceProfileId: values[6], providerEmailReference: values[7], mailAgentKey: values[8],
          fromAddress: values[9], processedAt: values[10], deliveredAt: values[11], acceptedAt: values[12], createdAt: values[13],
        })));
      } else if (text.startsWith('SELECT id FROM public.mail_delivery')) rows = state.rejectFinal ? [] : [{ id: accepted.deliveryId }];
      else if (text.includes(' AS database_now')) rows = state.inventory ?? [{ id: delivery.deliveryId,
        provider_message_id: delivery.providerMessageId, recipient_email: delivery.recipientEmail, expires_at: delivery.expiresAt,
        accepted_at: delivery.acceptedAt, created_at: delivery.createdAt, database_now: new Date('2030-01-01T00:00:04Z') }];
      else if (text.includes('SELECT DISTINCT raw_store_id')) rows = [];
      else if (text.includes('FROM public.tax_filing_case_email_reference')) rows = state.rows;
      if (text === 'COMMIT' && state.lostCommit) { state.lostCommit = false; throw new Error('Synthetic lost COMMIT acknowledgement'); }
      return { rows, rowCount: rows.length };
    };
    const repository = createCaseOutboundReferenceRepository({ scope, sourceProfileId: profileId,
      activationSince: new Date('2029-12-31T00:00:00Z'), async openConnection() {
        state.opens++; return { query, async close() { state.closes++; } };
      } });
    return { repository, calls, state, query };
  }

  test('provider references retain real metadata without masquerading as original MIME', async () => {
    const f = await providerRepositoryFixture(), input = providerRecord();
    assert.deepEqual(await f.repository.recordProvider(input), input);
    assert.deepEqual(await f.repository.lookupReferences({ mailbox: scope.mailbox, parent }), [input]);
    assert.equal(await f.repository.lookupRawReceipt({ mailbox: scope.mailbox, sha256: 'a'.repeat(64) }), null);
    await assert.rejects(f.repository.lookup({ mailbox: scope.mailbox, parent }));
    const stored = f.state.rows[0];
    for (const key of ['raw_sha256', 'raw_store_id', 'raw_object_key', 'raw_object_version', 'raw_byte_count']) assert.equal(stored[key], null);
    const lock = f.calls.findIndex(call => call.text.includes('pg_advisory_xact_lock'));
    const write = f.calls.findIndex(call => call.text.startsWith('INSERT INTO'));
    assert.ok(lock >= 0 && lock < write);
    assert.deepEqual(f.calls[lock].values, ['case-email:taxfilings']);
    assert.equal(f.state.opens, f.state.closes);
  });

  test('invalid provider metadata is refused before opening a connection', async () => {
    for (const changes of [{ evidenceKind: 'delivered-rfc' }, { providerEmailReference: 'wrong@example.invalid' },
      { messageId: null }, { fromAddress: null }, { fromAddress: 'Bad@EXAMPLE.INVALID' }, { mailAgentKey: '' },
      { rawSha256: 'a'.repeat(64) }, { deliveredAt: null }, { processedAt: new Date(NaN) },
      { deliveredAt: new Date('2029-01-01T00:00:00Z') }, { acceptedAt: new Date('2029-01-01T00:00:00Z') },
      { expiresAt: new Date('2030-01-01T00:00:03Z') }]) {
      const f = await providerRepositoryFixture();
      await assert.rejects(f.repository.recordProvider(providerRecord(changes)));
      assert.equal(f.state.opens, 0);
    }
  });

  test('provider exact retry survives lost acknowledgement and final accepted-row recheck is mandatory', async () => {
    const f = await providerRepositoryFixture({ lostCommit: true }), input = providerRecord();
    await assert.rejects(f.repository.recordProvider(input));
    assert.deepEqual(await f.repository.recordProvider(input), input);
    assert.equal(f.state.rows.length, 1);
    await assert.rejects(f.repository.recordProvider(providerRecord({ deliveredAt: new Date('2030-01-01T00:00:05Z') })));
    f.state.rejectFinal = true;
    await assert.rejects(f.repository.recordProvider(input));
    const recheck = f.calls.find(call => call.text.startsWith('SELECT id FROM public.mail_delivery'));
    assert.ok(recheck.text.includes('expires_at>clock_timestamp()'));
    assert.ok(recheck.text.includes('accepted_at=$5::timestamptz AND created_at=$6::timestamptz'));
    assert.deepEqual(recheck.values.slice(4, 6), [input.acceptedAt, input.createdAt]);
    assert.equal(f.state.opens, f.state.closes);
  });

  test('mixed MIME and provider references preserve ambiguity and reject a malformed second candidate', async () => {
    const mime = { ...providerRow(), evidence_kind: 'delivered-rfc',
      delivery_id: '77777777-7777-4777-8777-777777777777', raw_sha256: 'a'.repeat(64), raw_store_id: 'case-raw',
      raw_object_key: 'mail/raw/taxfilings/' + 'a'.repeat(64), raw_object_version: 'version-1', raw_byte_count: 100,
      provider_email_reference: null, provider_mailagent_key: null, provider_from_address: null,
      provider_processed_at: null, provider_delivered_at: null, delivery_accepted_at: null, delivery_created_at: null };
    const f = await providerRepositoryFixture({ rows: [providerRow(), mime] });
    const found = await f.repository.lookupReferences({ mailbox: scope.mailbox, parent });
    assert.equal(found.length, 2); assert.equal(found[0].evidenceKind, 'zeptomail-api-rfc');
    assert.equal('evidenceKind' in found[1], false);
    mime.source_profile_id = 'wrong-profile';
    await assert.rejects(f.repository.lookupReferences({ mailbox: scope.mailbox, parent }));
  });

  test('transaction-owned provider lookup uses only the supplied query and never opens or settles another transaction', async () => {
    const f = await providerRepositoryFixture({ rows: [providerRow()] });
    assert.deepEqual(await f.repository.lookupReferencesInTransaction({ mailbox: scope.mailbox, parent }, f.query), [providerRecord()]);
    assert.equal(f.state.opens, 0); assert.equal(f.state.closes, 0); assert.equal(f.calls.length, 1);
    assert.ok(f.calls[0].text.includes('LEFT JOIN public.mail_delivery'));
    assert.ok(f.calls[0].text.includes('m.accepted_at=r.delivery_accepted_at'));
    const controller = new AbortController(); controller.abort();
    await assert.rejects(f.repository.lookupReferencesInTransaction({ mailbox: scope.mailbox, parent }, f.query, controller.signal));
    assert.equal(f.calls.length, 1);
  });

  test('provider discovery binds a bounded activation window, current expiry and stable keyset', async () => {
    const f = await providerRepositoryFixture(), since = new Date('2030-01-01T00:00:00Z');
    const after = { acceptedAt: new Date('2030-01-01T00:00:02Z'), id: accepted.deliveryId };
    const found = await f.repository.listMissingAccepted({ since, after, limit: 25 });
    assert.equal(found.length, 1); assert.deepEqual(found[0].acceptedAt, providerRecord().acceptedAt);
    assert.deepEqual(await f.repository.readAcceptedProvider(accepted.deliveryId), found[0]);
    const discovery = f.calls.find(call => call.text.startsWith('SELECT m.id'));
    assert.deepEqual(discovery.values, [scope.mailbox, since, after.acceptedAt, after.id, 25]);
    for (const guard of ["m.kind='case-reply'", "m.state='accepted'", 'm.expires_at>clock_timestamp()',
      '(m.accepted_at,m.id)>', 'NOT EXISTS', 'ORDER BY m.accepted_at,m.id LIMIT $5']) assert.ok(discovery.text.includes(guard));
    for (const bad of [{ since, limit: 0 }, { since, limit: 101 }, { since: new Date(NaN), limit: 1 },
      { since: new Date('2029-01-01T00:00:00Z'), limit: 1 }, { since, after: { ...after, id: 'bad' }, limit: 1 }]) {
      await assert.rejects(f.repository.listMissingAccepted(bad));
    }
    assert.equal(f.state.opens, f.state.closes);
  });

  test('native reference SQL preserves accepted mail, exact retries, conflicts and restricted authority',
    { skip: !process.env.JAMBO_CASE_REFERENCE_TEST_SOCKET }, async () => {
      const socket = process.env.JAMBO_CASE_REFERENCE_TEST_SOCKET;
      assert.match(socket, /^\/private\/tmp\/jambo-case-reference-fixture-[a-z0-9]+$/);
      const { default: { Client } } = await import('pg');
      const { createRequire } = await import('node:module');
      const { createCaseOutboundReferenceRepository } = await import('../dist/case-outbound-reference-repository.js');
      const { createCaseMailboxRecords } = await import('@jambo-finance/case-mailbox/records');
      const { mailDelivery } = await import('@jambo-finance/mail/delivery-schema');
      const mailRequire = createRequire(new URL('../../../packages/mail/package.json', import.meta.url));
      const webRequire = createRequire(new URL('../../web/package.json', import.meta.url));
      const ts = mailRequire('typescript');
      const { generateDrizzleJson, generateMigration } = webRequire('drizzle-kit/api');
      const rootConfig = { host: socket, port: 55435, user: 'case_reference_fixture_owner', database: 'postgres' };
      const bootstrap = new Client(rootConfig);
      const suffix = randomBytes(5).toString('hex'), database = `case_reference_${suffix}`, role = `case_capture_${suffix}`;
      let admin, databaseCreated = false, roleCreated = false, connections = 0;
      const appName = `case-reference-${suffix}`;
      try {
        await bootstrap.connect();
        const guard = (await bootstrap.query("SELECT current_user AS owner,current_setting('listen_addresses') AS listen")).rows[0];
        assert.equal(guard.owner, 'case_reference_fixture_owner'); assert.equal(guard.listen, '');
        await bootstrap.query(`CREATE DATABASE ${database}`); databaseCreated = true;
        admin = new Client({ ...rootConfig, database }); await admin.connect();
        const source = await readFile(new URL('../../web/src/database/tax-filing-case-email-references.ts', import.meta.url), 'utf8');
        const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022 } }).outputText;
        const loaded = { exports: {} };
        new Function('require', 'module', 'exports', compiled)(name => name === '@jambo-finance/mail/delivery-schema'
          ? { mailDelivery } : mailRequire(name), loaded, loaded.exports);
        const snapshot = generateDrizzleJson({ mailDelivery, ...loaded.exports });
        const ddl = await generateMigration(generateDrizzleJson({}), snapshot);
        for (const statement of ddl) await admin.query(statement);
        const describeReference = async () => ({
          columns: (await admin.query(`SELECT a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull,
            pg_get_expr(d.adbin,d.adrelid) AS default_value FROM pg_attribute a LEFT JOIN pg_attrdef d
            ON d.adrelid=a.attrelid AND d.adnum=a.attnum
            WHERE a.attrelid='public.tax_filing_case_email_reference'::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`)).rows,
          constraints: (await admin.query(`SELECT conname,contype,pg_get_constraintdef(oid) AS definition FROM pg_constraint
            WHERE conrelid='public.tax_filing_case_email_reference'::regclass ORDER BY conname`)).rows,
          indexes: (await admin.query(`SELECT indexname,indexdef FROM pg_indexes WHERE schemaname='public'
            AND tablename='tax_filing_case_email_reference' ORDER BY indexname`)).rows,
        });
        const canonical = await describeReference();
        await admin.query('DROP TABLE public.tax_filing_case_email_reference');
        await admin.query(await readFile(new URL('../../web/migrations/drafts/tax-filing-case-email-references.sql', import.meta.url), 'utf8'));
        assert.deepEqual(await describeReference(), canonical, 'canonical Drizzle schema and unregistered draft must agree');
        await admin.query(`CREATE ROLE ${role} LOGIN`); roleCreated = true;
        await admin.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
        await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
        await admin.query(`GRANT SELECT(id,kind,state,provider_message_id,recipient_email,expires_at,accepted_at,created_at) ON public.mail_delivery TO ${role}`);
        await admin.query(`GRANT SELECT ON public.tax_filing_case_email_reference TO ${role}`);
        await admin.query(`GRANT INSERT(mailbox,delivery_id,provider_message_id,recipient_email,expires_at,internet_message_id,
          raw_sha256,raw_store_id,raw_object_key,raw_object_version,raw_byte_count,source_profile_id,evidence_kind,
          provider_email_reference,provider_mailagent_key,provider_from_address,provider_processed_at,provider_delivered_at,delivery_accepted_at,delivery_created_at)
          ON public.tax_filing_case_email_reference TO ${role}`);
        async function connection({ loseCommit = false } = {}) {
          const client = new Client({ ...rootConfig, database, user: role, application_name: appName });
          await client.connect(); connections++;
          let closed = false, wroteReference = false;
          return { async query(text, values) {
            const result = await client.query(text, values);
            if (/^INSERT INTO public.tax_filing_case_email_reference/.test(text)) wroteReference = true;
            if (loseCommit && wroteReference && text === 'COMMIT') throw new Error('Synthetic lost acknowledgement, private details');
            return result;
          }, async close() { if (!closed) { closed = true; await client.end(); connections--; } } };
        }
        const options = { scope, sourceProfileId: profileId, openConnection: () => connection() };
        const repository = createCaseOutboundReferenceRepository(options);
        async function seed(delivery) {
          const caseMessageId = randomBytes(16).toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
          await admin.query(`INSERT INTO public.mail_delivery(id,kind,source_id,tax_filing_case_id,case_message_id,membership_revision,
            case_payload_hash,requester_user_id,recipient_email,locale,origin,expires_at,state,attempts,revision,provider_message_id,
            accepted_at,payload_purged_at,payload_purge_reason,created_at,updated_at)
            VALUES($1,'case-reply',$2,$3,$4,1,$5,'synthetic-client',$6,'en','https://example.invalid',$7,'accepted',1,2,$8,
              $9::timestamptz,$9::timestamptz,'accepted',$10::timestamptz,$9::timestamptz)`,
          [delivery.deliveryId, caseReplySourceId(caseMessageId, 'synthetic-client'),
            '55555555-5555-4555-8555-555555555555', caseMessageId, 'a'.repeat(64), delivery.recipientEmail,
            delivery.expiresAt, delivery.providerMessageId, delivery.acceptedAt ?? new Date('2030-01-01T00:00:00Z'),
            delivery.createdAt ?? new Date('2030-01-01T00:00:00Z')]);
        }
        await seed(accepted);
        await withPrivateExport(async ({ directory }) => {
          const f = captureFixture({ source: createCaseProviderExportSource({ directory, profileId }) });
          f.options.repository = repository;
          const capture = f.create(), first = await capture.captureDelivery(accepted.deliveryId);
          const stored = (await repository.lookup({ mailbox: scope.mailbox, parent }))[0];
          await Promise.all([capture.captureDelivery(accepted.deliveryId), capture.captureDelivery(accepted.deliveryId)]);
          for (const assignment of ["expires_at='infinity'", "raw_object_version=repeat('v',1025)",
            "recipient_email='bad;@example.invalid'", 'raw_byte_count=0', "raw_object_key='mail//invalid'"]) {
            await assert.rejects(admin.query(`UPDATE public.tax_filing_case_email_reference SET ${assignment} WHERE delivery_id=$1`,
              [accepted.deliveryId]), error => error.code === '23514');
          }
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM public.tax_filing_case_email_reference')).rows[0].n, 1);
          assert.deepEqual(await repository.lookupRawReceipt({ mailbox: scope.mailbox, sha256: first.rawSha256 }), {
            storeId: stored.rawStoreId, objectKey: stored.rawObjectKey, objectVersion: stored.rawObjectVersion,
            byteCount: stored.rawByteCount, sha256: stored.rawSha256,
          });
          const restarted = createCaseOutboundReferenceCapture({ ...f.options,
            repository: createCaseOutboundReferenceRepository(options) });
          assert.deepEqual(await restarted.lookup({ mailbox: scope.mailbox, parent }), [first]);
          const inbound = createCaseMailboxRecords({ scope, openConnection: () => connection(), references: restarted });
          assert.deepEqual(await inbound.findNoticeBindings({ mailbox: scope.mailbox, parent }), [
            { deliveryId: accepted.deliveryId, expiresAt: originalExpiry },
          ]);
          await assert.rejects(repository.record({ ...stored, expiresAt: new Date(originalExpiry.getTime() + 1000) }));
          await assert.rejects(repository.record({ ...stored, rawObjectVersion: 'conflicting-version' }));
          const rights = await connection();
          try {
            for (const text of ["UPDATE public.mail_delivery SET state='failed'", 'SELECT encrypted_payload FROM public.mail_delivery',
              'DELETE FROM public.tax_filing_case_email_reference', "UPDATE public.tax_filing_case_email_reference SET source_profile_id='changed'"]) {
              await assert.rejects(rights.query(text), error => error.code === '42501');
            }
          } finally { await rights.close(); }
          const second = { ...accepted, deliveryId: '77777777-7777-4777-8777-777777777777', providerMessageId: 'zeptomail:second' };
          await seed(second);
          const other = captureFixture({ state: f.state, delivery: second }); other.options.repository = repository;
          await other.create().captureDelivery(second.deliveryId);
          assert.equal((await restarted.lookup({ mailbox: scope.mailbox, parent })).length, 2);
          assert.equal((await inbound.findNoticeBindings({ mailbox: scope.mailbox, parent })).length, 2);
          await admin.query("UPDATE public.tax_filing_case_email_reference SET source_profile_id='other-profile' WHERE delivery_id=$1", [second.deliveryId]);
          await assert.rejects(repository.lookup({ mailbox: scope.mailbox, parent }));
          await admin.query('UPDATE public.tax_filing_case_email_reference SET source_profile_id=$1 WHERE delivery_id=$2', [profileId, second.deliveryId]);
          const recovery = { ...accepted, deliveryId: '88888888-8888-4888-8888-888888888888', providerMessageId: 'zeptomail:recovery' };
          await seed(recovery);
          const recover = captureFixture({ delivery: recovery, state: f.state,
            bytes: original(recovery, { 'Message-ID': '<recovery@bounce-zem.jambofinance.com>' }) });
          recover.options.repository = createCaseOutboundReferenceRepository({ ...options, openConnection: () => connection({ loseCommit: true }) });
          await assert.rejects(recover.create().captureDelivery(recovery.deliveryId));
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM public.tax_filing_case_email_reference WHERE delivery_id=$1', [recovery.deliveryId])).rows[0].n, 1);
          recover.options.repository = repository;
          await recover.create().captureDelivery(recovery.deliveryId);
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM public.tax_filing_case_email_reference WHERE delivery_id=$1', [recovery.deliveryId])).rows[0].n, 1);
          const blocked = { ...accepted, deliveryId: '99999999-9999-4999-8999-999999999999', providerMessageId: 'zeptomail:blocked' };
          await seed(blocked);
          const blockedRecord = { ...stored, ...blocked };
          const columns = 'mailbox,delivery_id,provider_message_id,recipient_email,expires_at,internet_message_id,raw_sha256,raw_store_id,raw_object_key,raw_object_version,raw_byte_count,source_profile_id';
          const values = [scope.mailbox, blocked.deliveryId, blocked.providerMessageId, blocked.recipientEmail, blocked.expiresAt,
            stored.messageId, stored.rawSha256, stored.rawStoreId, stored.rawObjectKey, stored.rawObjectVersion, stored.rawByteCount, profileId];
          await admin.query('BEGIN');
          try {
            await admin.query(`INSERT INTO public.tax_filing_case_email_reference(${columns}) VALUES(${values.map((_, i) => '$' + (i + 1)).join(',')})`, values);
            const controller = new AbortController();
            const waiting = repository.record(blockedRecord, controller.signal);
            const rejected = assert.rejects(waiting);
            void rejected.catch(() => {});
            let observed = false;
            for (let i = 0; i < 100; i++) {
              await admin.query('SELECT pg_stat_clear_snapshot()');
              if ((await admin.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'", [appName])).rowCount) {
                observed = true; break;
              }
              await delay(10);
            }
            assert.ok(observed, 'native unique-index wait must be exercised');
            controller.abort();
            await Promise.race([rejected, delay(1500).then(() => { throw new Error('Cancellation did not close the waiting capture.'); })]);
          } finally { await admin.query('ROLLBACK'); }
          await delay(30);
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM public.tax_filing_case_email_reference WHERE delivery_id=$1', [blocked.deliveryId])).rows[0].n, 0);
          const delivery = (await admin.query('SELECT state,provider_message_id,expires_at FROM public.mail_delivery WHERE id=$1', [accepted.deliveryId])).rows[0];
          assert.deepEqual(delivery, { state: 'accepted', provider_message_id: accepted.providerMessageId, expires_at: originalExpiry });
          const databaseNow = (await admin.query('SELECT clock_timestamp() AS now')).rows[0].now;
          const apiInput = providerRecord({ deliveryId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', providerMessageId: 'zeptomail:native-provider',
            messageId: '<native-provider@bounce-zem.jambofinance.com>', providerEmailReference: 'native-provider@bounce-zem.jambofinance.com',
            mailAgentKey: '2d6f.synthetic.primary',
            createdAt: new Date(databaseNow.getTime() - 30_000), acceptedAt: new Date(databaseNow.getTime() - 20_000),
            processedAt: new Date(databaseNow.getTime() - 25_000), deliveredAt: new Date(databaseNow.getTime() - 15_000),
            expiresAt: new Date(databaseNow.getTime() + 86_400_000) });
          await seed(apiInput);
          const since = new Date(databaseNow.getTime() - 60_000);
          const apiRepository = createCaseOutboundReferenceRepository({ ...options, activationSince: since });
          const discovered = await apiRepository.listMissingAccepted({ since, limit: 25 });
          assert.deepEqual(discovered.map(value => value.deliveryId), [apiInput.deliveryId]);
          const readApi = await apiRepository.readAcceptedProvider(apiInput.deliveryId);
          assert.equal(readApi.deliveryId, apiInput.deliveryId); assert.deepEqual(readApi.acceptedAt, apiInput.acceptedAt);
          await Promise.all([apiRepository.recordProvider(apiInput), apiRepository.recordProvider(apiInput)]);
          assert.deepEqual(await apiRepository.lookupReferences({ mailbox: scope.mailbox, parent: apiInput.messageId }), [apiInput]);
          const { createCaseProviderReferenceCapture } = await import('../dist/case-outbound-reference.js');
          const apiCapture = createCaseProviderReferenceCapture({ scope, sourceProfileId: profileId,
            fromAddress: apiInput.fromAddress, mailAgentKey: apiInput.mailAgentKey, since, repository: apiRepository,
            reader: { async read() { throw new Error('A locked index lookup must not contact the provider.'); } } });
          const apiRecords = createCaseMailboxRecords({ scope,
            providerReference: { sourceProfileId: profileId, mailAgentKey: apiInput.mailAgentKey, fromAddress: apiInput.fromAddress },
            references: apiCapture, async openConnection() { throw new Error('A locked lookup must keep the caller connection.'); } });
          const locked = await connection();
          try {
            await locked.query('BEGIN');
            await locked.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['case-email:' + scope.mailbox]);
            assert.equal(connections, 1);
            const result = await apiRecords.findNoticeBindingsInTransaction({ query: locked.query,
              async execute() { throw new Error('Reference lookup uses the supplied native query only.'); } },
            { mailbox: scope.mailbox, parent: apiInput.messageId });
            assert.deepEqual(result, { state: 'found', bindings: [{ deliveryId: apiInput.deliveryId,
              expiresAt: apiInput.expiresAt, providerMessageId: apiInput.providerMessageId }] });
            assert.equal(connections, 1, 'Provider capture and Case records share exactly the caller transaction');
            await locked.query('ROLLBACK');
          } finally { await locked.close(); }
          await assert.rejects(apiRepository.lookup({ mailbox: scope.mailbox, parent: apiInput.messageId }));
          assert.deepEqual(await apiRepository.listMissingAccepted({ since, limit: 25 }), []);
          const storedApi = (await admin.query('SELECT * FROM public.tax_filing_case_email_reference WHERE delivery_id=$1', [apiInput.deliveryId])).rows[0];
          assert.equal(storedApi.evidence_kind, 'zeptomail-api-rfc');
          for (const key of ['raw_sha256', 'raw_store_id', 'raw_object_key', 'raw_object_version', 'raw_byte_count']) assert.equal(storedApi[key], null);
          for (const assignment of ['provider_delivered_at=NULL', "raw_sha256='" + 'a'.repeat(64) + "'", "evidence_kind='delivered-rfc'",
            "provider_email_reference='another@example.invalid'", "provider_processed_at=delivery_created_at-interval '6 minutes'",
            "provider_delivered_at=provider_processed_at-interval '6 minutes'", 'delivery_accepted_at=NULL']) {
            await assert.rejects(admin.query(`UPDATE public.tax_filing_case_email_reference SET ${assignment} WHERE delivery_id=$1`,
              [apiInput.deliveryId]), error => error.code === '23514');
          }
          await assert.rejects(apiRepository.recordProvider({ ...apiInput, acceptedAt: new Date(apiInput.acceptedAt.getTime() + 1) }));
          await admin.query("UPDATE public.mail_delivery SET accepted_at=accepted_at+interval '1 second' WHERE id=$1", [apiInput.deliveryId]);
          await assert.rejects(apiRepository.lookupReferences({ mailbox: scope.mailbox, parent: apiInput.messageId }));
          await admin.query('UPDATE public.mail_delivery SET accepted_at=$2 WHERE id=$1', [apiInput.deliveryId, apiInput.acceptedAt]);
          assert.deepEqual(await apiRepository.lookupReferences({ mailbox: scope.mailbox, parent: apiInput.messageId }), [apiInput]);
          assert.equal((await admin.query('SELECT count(*)::int AS n FROM public.tax_filing_case_email_reference WHERE delivery_id=$1', [apiInput.deliveryId])).rows[0].n, 1);
          assert.equal(connections, 0);
        });
      } finally {
        if (admin) await admin.end();
        if (databaseCreated) await bootstrap.query(`DROP DATABASE ${database} WITH (FORCE)`);
        if (roleCreated) await bootstrap.query(`DROP ROLE ${role}`);
        await bootstrap.end();
      }
    });
});

describe('Case provider references', async () => {
  const { readZeptoMailReferenceSettings, createZeptoMailReferenceReader, ZeptoMailReferenceError } = await import('../dist/zeptomail-reference.js');
  const settings = { clientId: 'synthetic-client', clientSecret: 'synthetic-secret', refreshToken: 'synthetic-refresh',
    mailAgentKey: '2d6f.synthetic.primary', fromAddress: 'accounts@example.invalid' };
  const environment = { ZEPTOMAIL_REFERENCE_CLIENT_ID: settings.clientId,
    ZEPTOMAIL_REFERENCE_CLIENT_SECRET: settings.clientSecret, ZEPTOMAIL_REFERENCE_REFRESH_TOKEN: settings.refreshToken };
  const source = () => ({ deliveryId: '11111111-1111-4111-8111-111111111111',
    providerMessageId: 'zeptomail:synthetic-request', recipientEmail: 'synthetic+client@example.invalid',
    createdAt: new Date('2030-01-01T00:00:00Z'), acceptedAt: new Date('2030-01-01T00:10:00Z'),
    databaseNow: new Date('2030-01-01T00:20:00Z'), expiresAt: new Date('2030-01-01T01:00:00Z') });
  const parent = '<synthetic.case@bounce-zem.example.invalid>';
  const log = () => ({ request_id: 'synthetic-request', email_info: {
    email_reference: parent.slice(1, -1), message_id: parent, from: { address: settings.fromAddress },
    to: [{ address: source().recipientEmail }], reply_to: [{ address: 'taxfilings@jambofinance.com' }],
    processed_time: '2030-01-01T00:03:00Z', mailagent_key: settings.mailAgentKey, status: 'processed',
    client_reference: source().deliveryId }, email_tracking_details: {}, email_delivery_details: {
      delivery: [{ recipient: source().recipientEmail, delivery_time: '2030-01-01T00:04:00Z' }] } });
  const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
  function fixture() {
    const calls = [], controls = {}, bodies = [];
    let clock = new Date('2030-01-01T00:20:00Z');
    const reader = createZeptoMailReferenceReader(settings, { now: () => clock, async fetch(url, init) {
      const parsed = new URL(url); calls.push({ url: parsed, init });
      assert.equal(init.redirect, 'error'); assert.equal(init.cache, 'no-store'); assert.ok(init.signal instanceof AbortSignal);
      if (parsed.hostname === 'accounts.zoho.com') {
        assert.equal(parsed.pathname, '/oauth/v2/token'); assert.equal(init.method, 'POST');
        const body = new URLSearchParams(init.body); assert.equal(body.get('grant_type'), 'refresh_token');
        assert.equal(body.get('refresh_token'), settings.refreshToken); assert.equal(body.get('client_secret'), settings.clientSecret);
        return controls.token ? controls.token(init) : Response.json({ access_token: 'synthetic-access', expires_in: 3600, scope: 'Zeptomail.email.READ' });
      }
      assert.equal(parsed.hostname, 'zeptomail.zoho.com'); assert.equal(init.method, 'GET');
      assert.equal(init.headers.Authorization, 'Zoho-oauthtoken synthetic-access');
      if (parsed.pathname === '/v1.1/email') {
        assert.equal(parsed.searchParams.get('request_id'), 'synthetic-request');
        assert.equal(parsed.searchParams.get('client_reference'), source().deliveryId);
        assert.equal(parsed.searchParams.get('mailagent_key'), settings.mailAgentKey);
        assert.equal(parsed.searchParams.get('to'), source().recipientEmail);
        assert.equal(parsed.searchParams.get('limit'), '3'); assert.equal(parsed.searchParams.get('offset'), '0');
        return controls.list ? controls.list(init) : Response.json({ metadata: { offset: 0, count: 1 }, data: { logs: [log()] }, status: 'success' });
      }
      assert.equal(parsed.pathname, '/v1.1/email/email-reference/' + encodeURIComponent(parent.slice(1, -1)));
      return controls.detail ? controls.detail(init) : Response.json({ data: log(), status: 'success' });
    } });
    return { reader, calls, controls, bodies, setClock: value => { clock = value; } };
  }
  const failure = (reason, retryable) => error => {
    assert.ok(error instanceof ZeptoMailReferenceError); assert.equal(error.reason, reason);
    if (retryable !== undefined) assert.equal(error.retryable, retryable);
    for (const secret of [settings.clientSecret, settings.refreshToken, 'synthetic-access', 'provider-private-detail']) assert.ok(!String(error).includes(secret));
    return true;
  };

  test('preparation is optional, validates every partial value and leaves Agent readiness to activation', () => {
    assert.equal(readZeptoMailReferenceSettings({}), null);
    assert.deepEqual(readZeptoMailReferenceSettings(environment), { clientId: settings.clientId, clientSecret: settings.clientSecret,
      refreshToken: settings.refreshToken, mailAgentKey: null });
    assert.equal(readZeptoMailReferenceSettings({ ...environment, ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY: settings.mailAgentKey }).mailAgentKey, settings.mailAgentKey);
    for (const change of [{ ZEPTOMAIL_REFERENCE_CLIENT_ID: 'synthetic-client' }, { ...environment, ZEPTOMAIL_REFERENCE_REFRESH_TOKEN: '' },
      { ...environment, ZEPTOMAIL_REFERENCE_CLIENT_SECRET: 'invalid\nsecret' }, { ...environment, ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY: 'short-ui-id' }])
      assert.throws(() => readZeptoMailReferenceSettings(change), failure('CONFIGURATION', false));
    assert.throws(() => createZeptoMailReferenceReader({ ...settings, mailAgentKey: null }), failure('CONFIGURATION'));
    assert.throws(() => createZeptoMailReferenceReader({ ...settings, fromAddress: null }), failure('CONFIGURATION'));
  });
  test('verified API references bind exact accepted delivery and observed receiving-server evidence without fabricating MIME', async () => {
    const f = fixture(), input = source(), result = await f.reader.read(input);
    assert.equal(f.calls.length, 3); assert.equal(result.kind, 'zeptomail-api-rfc');
    assert.equal(result.messageId, parent); assert.equal(result.emailReference, parent.slice(1, -1));
    assert.equal(result.deliveryId, input.deliveryId); assert.equal(result.providerMessageId, input.providerMessageId);
    assert.equal(result.recipientEmail, input.recipientEmail); assert.equal(result.fromAddress, settings.fromAddress);
    assert.equal(result.mailAgentKey, settings.mailAgentKey); assert.equal(result.replyToVerified, true);
    assert.deepEqual(result.expiresAt, input.expiresAt); assert.notEqual(result.expiresAt, input.expiresAt);
    assert.equal(result.processedAt.toISOString(), '2030-01-01T00:03:00.000Z');
    assert.equal(result.deliveredAt.toISOString(), '2030-01-01T00:04:00.000Z');
    assert.ok(!('rawSha256' in result)); assert.ok(!('rawObjectKey' in result));
    assert.ok(!JSON.stringify(result).includes(settings.clientSecret));
  });
  test('legacy delivered/time evidence is supported, but processed status alone stays pending', async () => {
    const f = fixture(); f.controls.detail = async () => {
      const value = log(); value.email_delivery_details = { delivered: [{ recipient: source().recipientEmail, time: '2030-01-01T00:04:00Z' }] };
      return Response.json({ data: value, status: 'success' });
    };
    assert.equal((await f.reader.read(source())).deliveredAt.toISOString(), '2030-01-01T00:04:00.000Z');
    f.controls.detail = async () => { const value = log(); value.email_delivery_details = {}; return Response.json({ data: value, status: 'success' }); };
    await assert.rejects(f.reader.read(source()), failure('NOT_READY', true));
  });
  test('list and detail identity, optional echo and new Case Reply-To cannot be substituted', async () => {
    for (const mutation of [value => { value.request_id = 'different-request'; },
      value => { value.email_info.mailagent_key = '2d6f.other.agent'; },
      value => { value.email_info.from.address = 'other@example.invalid'; },
      value => { value.email_info.to.push({ address: 'extra@example.invalid' }); },
      value => { value.email_info.to[0].address = 'other@example.invalid'; },
      value => { value.email_info.client_reference = '22222222-2222-4222-8222-222222222222'; },
      value => { value.email_info.message_id = '<different@example.invalid>'; },
      value => { value.email_info.reply_to[0].address = 'accounts@jambofinance.com'; },
      value => { value.email_info.cc = [{ address: 'extra@example.invalid' }]; }]) {
      const f = fixture(); f.controls.detail = async () => { const value = log(); mutation(value); return Response.json({ data: value, status: 'success' }); };
      await assert.rejects(f.reader.read(source()), failure('MISMATCH', false));
    }
    const f = fixture(); f.controls.list = async () => { const value = log(); value.email_info.reply_to[0].address = 'wrong@example.invalid'; return Response.json({ data: { logs: [value] }, status: 'success' }); };
    await assert.rejects(f.reader.read(source()), failure('MISMATCH')); assert.equal(f.calls.length, 2);
  });
  test('omitted optional provider echo is accepted without claiming Reply-To was verified', async () => {
    const f = fixture(); const value = () => { const row = log(); delete row.email_info.client_reference; delete row.email_info.reply_to; return row; };
    f.controls.list = async () => Response.json({ data: { logs: [value()] }, status: 'success' });
    f.controls.detail = async () => Response.json({ data: value(), status: 'success' });
    assert.equal((await f.reader.read(source())).replyToVerified, false);
  });
  test('missing logs retry capture and duplicated logs remain ambiguous', async () => {
    const f = fixture(); f.controls.list = async () => Response.json({ data: { logs: [] }, status: 'success' });
    await assert.rejects(f.reader.read(source()), failure('NOT_READY', true)); assert.equal(f.calls.length, 2);
    f.controls.list = async () => Response.json({ data: { logs: [log(), log()] }, status: 'success' });
    await assert.rejects(f.reader.read(source()), failure('AMBIGUOUS', false)); assert.equal(f.calls.length, 3);
  });
  test('provider timestamps bind creation through acceptance with explicit clock tolerance', async () => {
    for (const value of ['2029-12-31T23:54:59Z', '2030-01-01T00:15:01Z', 'not-a-date', '2030-01-01T00:03:00']) {
      const f = fixture(); f.controls.detail = async () => { const row = log(); row.email_info.processed_time = value; return Response.json({ data: row, status: 'success' }); };
      await assert.rejects(f.reader.read(source()), failure('MISMATCH', false));
    }
    const f = fixture(); f.controls.detail = async () => { const row = log(); row.email_info.processed_time = '2030-01-01T00:04:00Z'; return Response.json({ data: row, status: 'success' }); };
    await assert.rejects(f.reader.read(source()), failure('MISMATCH'));
  });
  test('wrong, malformed, future and conflicting receiving-server evidence cannot authorize capture', async () => {
    for (const details of [{ delivery: [{ recipient: 'other@example.invalid', delivery_time: '2030-01-01T00:04:00Z' }] },
      { delivery: [{ recipient: source().recipientEmail, delivery_time: '2030-01-01T00:25:01Z' }] },
      { delivery: [{}] }, { delivery: {} }, { delivery: Array.from({ length: 9 }, () => ({ recipient: source().recipientEmail, delivery_time: '2030-01-01T00:04:00Z' })) }]) {
      const f = fixture(); f.controls.detail = async () => { const value = log(); value.email_delivery_details = details; return Response.json({ data: value, status: 'success' }); };
      await assert.rejects(f.reader.read(source()), error => { assert.ok(error instanceof ZeptoMailReferenceError); return true; });
    }
    const f = fixture(); f.controls.detail = async () => { const value = log(); value.email_delivery_details.delivery.push({ recipient: source().recipientEmail, delivery_time: '2030-01-01T00:04:01Z' }); return Response.json({ data: value, status: 'success' }); };
    await assert.rejects(f.reader.read(source()), failure('AMBIGUOUS', false));
  });
  test('input dates are snapshotted before an asynchronous token refresh', async () => {
    const f = fixture(), token = deferred(), input = source(); f.controls.token = () => token.promise;
    const pending = f.reader.read(input); await delay(0);
    input.createdAt.setUTCFullYear(1900); input.acceptedAt.setUTCFullYear(2099); input.expiresAt.setUTCFullYear(2099);
    token.resolve(Response.json({ access_token: 'synthetic-access', expires_in: 3600, scope: 'Zeptomail.email.READ' }));
    const result = await pending; assert.equal(result.createdAt.toISOString(), '2030-01-01T00:00:00.000Z');
    assert.equal(result.expiresAt.toISOString(), '2030-01-01T01:00:00.000Z');
  });
  test('expired and malformed accepted deliveries stop before any provider call', async () => {
    for (const input of [{ ...source(), expiresAt: source().databaseNow }, { ...source(), acceptedAt: new Date('invalid') },
      { ...source(), providerMessageId: 'untrusted-request' }, { ...source(), createdAt: new Date('2030-01-01T00:11:00Z') }]) {
      const f = fixture(); await assert.rejects(f.reader.read(input), error => { assert.ok(error instanceof ZeptoMailReferenceError); return true; });
      assert.equal(f.calls.length, 0);
    }
  });
  test('concurrent reads share one memory-only refresh and cache expiry causes a new refresh', async () => {
    const f = fixture(); await Promise.all([f.reader.read(source()), f.reader.read(source())]);
    assert.equal(f.calls.filter(call => call.url.hostname === 'accounts.zoho.com').length, 1);
    f.setClock(new Date('2030-01-01T01:20:00Z')); await f.reader.read(source());
    assert.equal(f.calls.filter(call => call.url.hostname === 'accounts.zoho.com').length, 2);
  });
  test('one cancelled refresh waiter does not cancel another reader', async () => {
    const f = fixture(), gate = deferred(), controller = new AbortController(); f.controls.token = () => gate.promise;
    const cancelled = assert.rejects(f.reader.read(source(), controller.signal), failure('ABORTED', false));
    const active = f.reader.read(source()); await delay(0); controller.abort(); await cancelled;
    gate.resolve(Response.json({ access_token: 'synthetic-access', expires_in: 3600, scope: 'Zeptomail.email.READ' }));
    assert.equal((await active).messageId, parent);
    assert.equal(f.calls.filter(call => call.url.hostname === 'accounts.zoho.com').length, 1);
  });
  test('cancellation rejects a stalled stream and closes its body without returning a late record', async () => {
    const f = fixture(), controller = new AbortController(), ready = deferred(); let cancelled = 0;
    f.controls.list = async () => { ready.resolve(); return new Response(new ReadableStream({ cancel() { cancelled++; } }), { headers: { 'content-type': 'application/json' } }); };
    const pending = assert.rejects(f.reader.read(source(), controller.signal), failure('ABORTED', false));
    await ready.promise; await delay(0); controller.abort(); await pending; await delay(0); assert.equal(cancelled, 1);
  });
  test('a late fetch result after cancellation closes its body and cannot poison the next refresh', async () => {
    const f = fixture(), controller = new AbortController(), gate = deferred(), ready = deferred(); let cancelled = 0;
    f.controls.token = async () => { ready.resolve(); return gate.promise; };
    const pending = assert.rejects(f.reader.read(source(), controller.signal), failure('ABORTED', false));
    await ready.promise; controller.abort(); await pending;
    gate.resolve(new Response(new ReadableStream({ cancel() { cancelled++; } }), { headers: { 'content-type': 'application/json' } }));
    await delay(0); delete f.controls.token; assert.equal((await f.reader.read(source())).messageId, parent); assert.equal(cancelled, 1);
  });
  test('bounded JSON, native errors and auth scope failures expose only typed sanitized categories', async () => {
    for (const response of [() => new Response('x'.repeat(65537), { headers: { 'content-type': 'application/json' } }),
      () => new Response('{malformed', { headers: { 'content-type': 'application/json' } }),
      () => Response.json({ data: [] }), () => Response.json({}, { headers: { 'content-length': '65537' } })]) {
      const f = fixture(); f.controls.list = async () => response(); await assert.rejects(f.reader.read(source()), failure('RESPONSE', false));
    }
    const f = fixture(); f.controls.list = async () => { throw new Error('provider-private-detail ' + settings.clientSecret); };
    await assert.rejects(f.reader.read(source()), failure('UNAVAILABLE', true));
    const g = fixture(); g.controls.token = async () => Response.json({ access_token: 'synthetic-access', expires_in: 3600, scope: 'Zeptomail.email.ALL' });
    await assert.rejects(g.reader.read(source()), failure('AUTHENTICATION', false));
    const h = fixture(); h.controls.list = async () => new Response(new ReadableStream({ start(controller) {
      controller.error(new TypeError('provider-private-detail truncated response'));
    } }), { headers: { 'content-type': 'application/json' } });
    await assert.rejects(h.reader.read(source()), failure('UNAVAILABLE', true));
    const timeout = new AbortController(); timeout.abort(new DOMException('private timer detail', 'TimeoutError'));
    const j = fixture(); await assert.rejects(j.reader.read(source(), timeout.signal), failure('TIMEOUT', true)); assert.equal(j.calls.length, 0);
  });
  test('server retry deadlines preserve delta seconds and HTTP dates while excessive delays hold safely', async () => {
    for (const [header, milliseconds] of [['600', 600000], ['86400', 86400000], ['0', 1000],
      ['Tue, 01 Jan 2030 00:30:00 GMT', 600000], ['Tue, 01 Jan 2030 00:10:00 GMT', 1000],
      ['not-an-http-date', 30000], ['-10', 30000], ['1.5', 30000], [null, 30000]]) {
      const f = fixture(); f.controls.list = async () => new Response('provider-private-detail', {
        status: 429, headers: header === null ? {} : { 'retry-after': header } });
      await assert.rejects(f.reader.read(source()), error => {
        failure('RATE_LIMITED', true)(error); assert.equal(error.retryAfterMs, milliseconds); return true;
      });
    }
    for (const header of ['86401', '999999999999999999999', 'Wed, 02 Jan 2030 00:20:01 GMT']) {
      const f = fixture(); f.controls.list = async () => new Response('provider-private-detail', { status: 429,
        headers: { 'retry-after': header } });
      await assert.rejects(f.reader.read(source()), failure('RESPONSE', false));
    }
  });
  test('HTTP missing, rate and service failures classify independently without reading private error bodies', async () => {
    for (const [status, reason, retryable] of [[404, 'NOT_READY', true], [429, 'RATE_LIMITED', true], [503, 'UNAVAILABLE', true], [400, 'RESPONSE', false], [302, 'RESPONSE', false], [403, 'AUTHENTICATION', false]]) {
      const f = fixture(); f.controls.list = async () => new Response('provider-private-detail', { status, headers: { 'retry-after': '900' } });
      await assert.rejects(f.reader.read(source()), error => { failure(reason, retryable)(error); if (status === 429) assert.equal(error.retryAfterMs, 900000); return true; });
    }
    const f = fixture(); f.controls.list = async () => new Response('provider-private-detail', { status: 401 });
    await assert.rejects(f.reader.read(source()), failure('AUTHENTICATION')); delete f.controls.list; await f.reader.read(source());
    assert.equal(f.calls.filter(call => call.url.hostname === 'accounts.zoho.com').length, 2);
  });
});

describe('Case reference capture', () => {
  const scope = { mailbox: 'taxfilings', folder: 'INBOX' };
  const sourceProfileId = 'zeptomail-api-reference-v1', mailAgentKey = '2d6f.synthetic.agent';
  const fromAddress = 'accounts@jambofinance.com', parent = '<automatic-reference@bounce-zem.jambofinance.com>';
  const since = new Date('2029-12-31T00:00:00Z');
  const accepted = { deliveryId: base.id, providerMessageId: 'zeptomail:automatic-reference',
    recipientEmail: 'synthetic+client@example.invalid', expiresAt: new Date('2030-01-02T00:00:00Z'),
    createdAt: new Date('2030-01-01T00:00:00Z'), acceptedAt: new Date('2030-01-01T00:00:03Z'),
    databaseNow: new Date('2030-01-01T00:00:04Z') };
  const copy = value => Object.fromEntries(Object.entries(value).map(([key, item]) => [key, item instanceof Date ? new Date(item) : item]));
  const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
  const evidence = changes => ({ ...copy(accepted), kind: 'zeptomail-api-rfc', messageId: parent,
    emailReference: parent.slice(1, -1), mailAgentKey, fromAddress,
    processedAt: new Date('2030-01-01T00:00:01Z'), deliveredAt: new Date('2030-01-01T00:00:02Z'), ...changes });
  async function fixture(changes = {}) {
    const { createCaseProviderReferenceCapture } = await import('../dist/case-outbound-reference.js');
    const state = { accepted: copy(accepted), rows: [], ...changes }, behavior = {};
    const calls = { read: 0, provider: 0, append: 0, lookup: 0, transactionLookup: 0 };
    const repository = {
      async readAcceptedProvider(id, signal) {
        calls.read++; assert.equal(id, accepted.deliveryId); assert.ok(signal);
        return behavior.read ? behavior.read(id, signal) : state.accepted;
      },
      async recordProvider(record, signal) {
        calls.append++; assert.ok(signal);
        if (behavior.append) return behavior.append(record, signal);
        const found = state.rows.find(row => row.deliveryId === record.deliveryId);
        if (!found) state.rows.push(copy(record));
        return copy(found ?? record);
      },
      async lookupReferences(input, signal) {
        calls.lookup++; assert.ok(signal);
        return behavior.lookup ? behavior.lookup(input, signal) : state.rows.map(copy);
      },
      async lookupReferencesInTransaction(input, query, signal) {
        calls.transactionLookup++; assert.ok(signal);
        return behavior.transactionLookup ? behavior.transactionLookup(input, query, signal) : state.rows.map(copy);
      },
    };
    const reader = { async read(delivery, signal) {
      calls.provider++; assert.ok(signal);
      return behavior.provider ? behavior.provider(delivery, signal) : evidence();
    } };
    const options = { scope, sourceProfileId, mailAgentKey, fromAddress, since: new Date(since), repository, reader };
    return { options, repository, behavior, state, calls, create: () => createCaseProviderReferenceCapture(options) };
  }
  const richReference = row => ({ kind: 'zeptomail-api-rfc', mailbox: scope.mailbox, messageId: parent,
    deliveryId: accepted.deliveryId, providerMessageId: accepted.providerMessageId, recipientEmail: accepted.recipientEmail,
    expiresAt: new Date(accepted.expiresAt), sourceProfileId, providerEmailReference: parent.slice(1, -1), mailAgentKey,
    fromAddress, processedAt: new Date(row.processedAt), deliveredAt: new Date(row.deliveredAt) });

  test('an exact accepted tuple produces rich provider evidence with original expiry and no fabricated raw custody', async () => {
    const f = await fixture(), capture = f.create(), result = await capture.captureDelivery(accepted.deliveryId);
    assert.deepEqual(result, richReference(evidence()));
    assert.deepEqual(await capture.lookup({ mailbox: scope.mailbox, parent }), [result]);
    assert.equal(f.calls.provider, 1); assert.equal(f.calls.append, 1);
    assert.deepEqual(f.state.rows[0].acceptedAt, accepted.acceptedAt);
    assert.deepEqual(f.state.rows[0].createdAt, accepted.createdAt);
    assert.equal(f.state.rows[0].sourceProfileId, sourceProfileId);
    for (const key of ['rawSha256', 'rawStoreId', 'rawObjectKey', 'rawObjectVersion', 'rawByteCount', 'raw', 'custody']) {
      assert.equal(key in result, false); assert.equal(key in f.state.rows[0], false);
    }
    for (const key of ['send', 'resend', 'replay', 'accepted', 'failed']) assert.equal(key in capture, false);
  });

  test('held, expired and otherwise ineligible delivery reads cannot contact the provider or append evidence', async () => {
    for (const state of ['held', 'expired', 'failed', 'skipped']) {
      const f = await fixture({ accepted: null, reason: state });
      assert.equal(await f.create().captureDelivery(accepted.deliveryId), null);
      assert.equal(f.calls.provider, 0); assert.equal(f.calls.append, 0);
    }
  });

  test('the activation boundary is copied and excludes earlier accepted mail without acquisition', async () => {
    const f = await fixture({ accepted: { ...copy(accepted), createdAt: new Date('2029-12-29T00:00:00Z'),
      acceptedAt: new Date('2029-12-30T00:00:00Z') } });
    const capture = f.create(); f.options.since.setUTCFullYear(2000);
    assert.equal(await capture.captureDelivery(accepted.deliveryId), null);
    assert.equal(f.calls.provider, 0); assert.equal(f.calls.append, 0);
  });

  test('wrong reader identity, recipient, time, Agent, sender or RFC facts stop before appending', async () => {
    const changed = date => new Date(date.getTime() + 1);
    for (const change of [{ kind: 'delivered-rfc' }, { deliveryId: '77777777-7777-4777-8777-777777777777' },
      { providerMessageId: 'zeptomail:another-request' }, { recipientEmail: 'another@example.invalid' },
      { expiresAt: changed(accepted.expiresAt) }, { acceptedAt: changed(accepted.acceptedAt) },
      { createdAt: changed(accepted.createdAt) }, { mailAgentKey: '2d6f.another.agent' },
      { fromAddress: 'support@jambofinance.com' }, { emailReference: 'wrong@example.invalid' },
      { messageId: '<different@bounce-zem.jambofinance.com>' }, { processedAt: new Date(NaN) }, { deliveredAt: new Date(NaN) }]) {
      const f = await fixture(); f.behavior.provider = async () => evidence(change);
      await assert.rejects(f.create().captureDelivery(accepted.deliveryId));
      assert.equal(f.calls.append, 0);
    }
  });

  test('accepted timestamps are snapshotted before an acquisition callback can mutate its inputs', async () => {
    const f = await fixture();
    f.behavior.provider = async delivery => {
      delivery.expiresAt.setUTCFullYear(2099); delivery.acceptedAt.setUTCFullYear(2099);
      f.state.accepted.expiresAt.setUTCFullYear(2099); f.state.accepted.createdAt.setUTCFullYear(2099);
      return evidence();
    };
    const result = await f.create().captureDelivery(accepted.deliveryId);
    assert.deepEqual(result.expiresAt, accepted.expiresAt);
    assert.deepEqual(f.state.rows[0].acceptedAt, accepted.acceptedAt);
    assert.deepEqual(f.state.rows[0].createdAt, accepted.createdAt);
  });

  test('a changed repository receipt or mutation of the intended dates cannot extend or redirect the reference', async () => {
    for (const change of [{ sourceProfileId: 'another-profile' }, { recipientEmail: 'another@example.invalid' },
      { providerMessageId: 'zeptomail:another-request' }, { fromAddress: 'support@jambofinance.com' },
      { expiresAt: new Date('2099-01-01T00:00:00Z') }, { deliveredAt: new Date('2030-01-01T00:00:05Z') }]) {
      const f = await fixture(); f.behavior.append = async intended => ({ ...intended, ...change });
      await assert.rejects(f.create().captureDelivery(accepted.deliveryId));
    }
    const f = await fixture();
    f.behavior.append = async intended => { intended.expiresAt.setUTCFullYear(2099); return intended; };
    await assert.rejects(f.create().captureDelivery(accepted.deliveryId));
  });

  test('lookup results own their timestamp copies rather than exposing mutable repository objects', async () => {
    const f = await fixture(), capture = f.create(); await capture.captureDelivery(accepted.deliveryId);
    f.behavior.lookup = async () => f.state.rows;
    const [result] = await capture.lookup({ mailbox: scope.mailbox, parent });
    const expiry = result.expiresAt.getTime(), processed = result.processedAt.getTime();
    f.state.rows[0].expiresAt.setUTCFullYear(2099); f.state.rows[0].processedAt.setUTCFullYear(2099);
    assert.equal(result.expiresAt.getTime(), expiry); assert.equal(result.processedAt.getTime(), processed);
  });

  test('a lost append acknowledgement retries reference capture and recovers one saved reference', async () => {
    const f = await fixture(), capture = f.create();
    f.behavior.append = async intended => {
      f.state.rows.push(copy(intended)); f.behavior.append = undefined;
      throw new Error('Synthetic lost append acknowledgement');
    };
    await assert.rejects(capture.captureDelivery(accepted.deliveryId));
    assert.equal(f.state.rows.length, 1);
    const recovered = await capture.captureDelivery(accepted.deliveryId);
    assert.deepEqual(await capture.lookup({ mailbox: scope.mailbox, parent }), [recovered]);
    assert.equal(f.state.rows.length, 1); assert.equal(f.calls.provider, 2);
  });

  test('transaction lookup preserves the supplied connection, retains real ambiguity and rejects mixed MIME evidence', async () => {
    const f = await fixture(), capture = f.create(); await capture.captureDelivery(accepted.deliveryId);
    const query = async () => { throw new Error('Only the repository may use this fixture query.'); };
    f.behavior.transactionLookup = async (input, supplied) => {
      assert.equal(supplied, query); assert.deepEqual(input, { mailbox: scope.mailbox, parent });
      return f.state.rows;
    };
    assert.deepEqual(await capture.lookupInTransaction({ mailbox: scope.mailbox, parent }, query), [richReference(evidence())]);
    assert.equal(f.calls.lookup, 0); assert.equal(f.calls.provider, 1);
    f.state.rows.push({ ...copy(f.state.rows[0]), deliveryId: '77777777-7777-4777-8777-777777777777' });
    assert.equal((await capture.lookup({ mailbox: scope.mailbox, parent })).length, 2);
    f.state.rows[1] = { kind: 'delivered-rfc', mailbox: scope.mailbox, messageId: parent, rawSha256: 'a'.repeat(64) };
    await assert.rejects(capture.lookup({ mailbox: scope.mailbox, parent }));
    await assert.rejects(capture.lookupInTransaction({ mailbox: scope.mailbox, parent }, query));
  });

  test('cancellation settles ignored reads promptly and their late results cannot start an append', { timeout: 5000 }, async () => {
    for (const phase of ['read', 'provider', 'lookup']) {
      const f = await fixture(), capture = f.create(), started = deferred(), late = deferred(), controller = new AbortController();
      f.behavior[phase] = async () => { started.resolve(); return late.promise; };
      const pending = phase === 'lookup' ? capture.lookup({ mailbox: scope.mailbox, parent }, controller.signal)
        : capture.captureDelivery(accepted.deliveryId, controller.signal);
      await started.promise; controller.abort();
      const deadline = delay(1000).then(() => { throw new Error('Cancelled capture did not settle.'); });
      await Promise.race([assert.rejects(pending), deadline]);
      late.resolve(phase === 'read' ? copy(accepted) : phase === 'provider' ? evidence() : []);
      await delay(0);
      assert.equal(f.calls.append, 0);
      if (phase === 'read' || phase === 'lookup') assert.equal(f.calls.provider, 0);
    }
  });

  const readinessSettings = () => ({ databaseUrl: 'postgresql://mail_worker:synthetic@localhost/reference-fixture',
    referenceCapture: { databaseUrl: 'postgresql://capture_reader:synthetic@localhost/reference-fixture?sslmode=verify-full',
      clientId: '1000.SYNTHETICCLIENTID', clientSecret: 'synthetic-client-secret', refreshToken: 'synthetic-refresh-token',
      mailAgentKey, fromAddress, since: new Date(since) } });

  test('disabled reference readiness opens no connection', async () => {
    const { checkCaseProviderReferenceReadiness } = await import('../dist/case-outbound-reference.js');
    let opened = 0;
    await checkCaseProviderReferenceReadiness({ databaseUrl: 'not-used', referenceCapture: null }, undefined,
      { async openConnection() { opened++; throw new Error('Disabled capture must not connect.'); } });
    assert.equal(opened, 0);
  });

  test('a missing reference schema fails readiness and closes its opened connection', async () => {
    const { checkCaseProviderReferenceReadiness } = await import('../dist/case-outbound-reference.js');
    let opened = 0, closed = 0;
    await assert.rejects(checkCaseProviderReferenceReadiness(readinessSettings(), undefined, { async openConnection() {
      opened++; return { async query() { return { rows: [], rowCount: 0 }; }, async close() { closed++; } };
    } }));
    assert.equal(opened, 1); assert.equal(closed, 1);
  });

  test('readiness cancellation closes a connection returned after the caller has already stopped', { timeout: 5000 }, async () => {
    const { checkCaseProviderReferenceReadiness } = await import('../dist/case-outbound-reference.js');
    const started = deferred(), late = deferred(), controller = new AbortController();
    let closed = 0, queried = 0;
    const pending = checkCaseProviderReferenceReadiness(readinessSettings(), controller.signal,
      { async openConnection() { started.resolve(); return late.promise; } });
    await started.promise; controller.abort();
    await Promise.race([assert.rejects(pending), delay(1000).then(() => { throw new Error('Readiness cancellation did not settle.'); })]);
    late.resolve({ async query() { queried++; return { rows: [], rowCount: 0 }; }, async close() { closed++; } });
    await delay(0); assert.equal(closed, 1); assert.equal(queried, 0);
  });

  test('readiness cleanup has its own deadline when closing ignores cancellation', { timeout: 5000 }, async () => {
    const { checkCaseProviderReferenceReadiness } = await import('../dist/case-outbound-reference.js');
    let closed = 0;
    const pending = checkCaseProviderReferenceReadiness(readinessSettings(), undefined, { async openConnection() {
      return { async query() { return { rows: [], rowCount: 0 }; }, async close() { closed++; return new Promise(() => {}); } };
    } });
    await Promise.race([assert.rejects(pending), delay(3500).then(() => { throw new Error('Readiness cleanup exceeded its independent deadline.'); })]);
    assert.equal(closed, 1);
  });
});


test('worker validates private reference preparation without enabling capture or returning its credentials', () => {
  const env = workerSettingsEnvironment();
  const bundle = { ZEPTOMAIL_REFERENCE_CLIENT_ID: 'synthetic-client',
    ZEPTOMAIL_REFERENCE_CLIENT_SECRET: 'synthetic-secret', ZEPTOMAIL_REFERENCE_REFRESH_TOKEN: 'synthetic-refresh' };
  const baseline = readWorkerSettings(env), staged = readWorkerSettings({ ...env, ...bundle });
  try {
    assert.deepEqual(staged, baseline);
    assert.equal(staged.referenceCapture, null);
    for (const value of Object.values(bundle)) assert.equal(JSON.stringify(staged).includes(value), false);
    assert.throws(() => readWorkerSettings({ ...env, ZEPTOMAIL_REFERENCE_CLIENT_ID: bundle.ZEPTOMAIL_REFERENCE_CLIENT_ID }));
    assert.throws(() => readWorkerSettings({ ...env, ...bundle, CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: 'true' }));
    assert.throws(() => readWorkerSettings({ ...env, ...bundle, CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: 'yes' }));
  } finally { baseline.deliveryKey.fill(0); staged.deliveryKey.fill(0); }
});

test('worker validates an enabled complete reference bundle against the same resource and a separate database role', () => {
  const env = { ...workerSettingsEnvironment(), DATABASE_URL: 'postgresql://mail-worker:synthetic@db.example.invalid:5432/app?sslmode=require',
    ZEPTOMAIL_REFERENCE_CLIENT_ID: 'synthetic-client', ZEPTOMAIL_REFERENCE_CLIENT_SECRET: 'synthetic-secret',
    ZEPTOMAIL_REFERENCE_REFRESH_TOKEN: 'synthetic-refresh', ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY: 'synthetic.account.agent',
    CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: 'true', CASE_EMAIL_REFERENCE_CAPTURE_SINCE: '2030-01-01T00:00:00Z',
    CASE_EMAIL_REFERENCE_DATABASE_URL: 'postgresql://case-reference:synthetic@db.example.invalid/app?sslmode=verify-full&channel_binding=require' };
  const settings = readWorkerSettings(env);
  try {
    assert.equal(settings.referenceCapture.databaseUrl, env.CASE_EMAIL_REFERENCE_DATABASE_URL);
    assert.equal(settings.referenceCapture.since.toISOString(), '2030-01-01T00:00:00.000Z');
    assert.equal(settings.referenceCapture.fromAddress, env.ZEPTOMAIL_FROM_ADDRESS);
    assert.equal(settings.staffNotices, false);
    assert.equal(requireCaseReferenceDatabaseUrl(env.CASE_EMAIL_REFERENCE_DATABASE_URL), env.CASE_EMAIL_REFERENCE_DATABASE_URL);
    for (const insecure of ['postgresql://case-reference:synthetic@db.example.invalid/app',
      'postgresql://case-reference:synthetic@db.example.invalid/app?sslmode=require']) {
      assert.throws(() => requireCaseReferenceDatabaseUrl(insecure));
      assert.throws(() => readWorkerSettings({ ...env, CASE_EMAIL_REFERENCE_CAPTURE_ENABLED: 'false',
        CASE_EMAIL_REFERENCE_DATABASE_URL: insecure }));
    }
    for (const key of ['ZEPTOMAIL_REFERENCE_CLIENT_ID', 'ZEPTOMAIL_REFERENCE_CLIENT_SECRET', 'ZEPTOMAIL_REFERENCE_REFRESH_TOKEN',
      'ZEPTOMAIL_REFERENCE_MAIL_AGENT_KEY', 'CASE_EMAIL_REFERENCE_CAPTURE_SINCE', 'CASE_EMAIL_REFERENCE_DATABASE_URL']) {
      assert.throws(() => readWorkerSettings({ ...env, [key]: undefined }));
    }
    for (const since of ['2030-02-30T00:00:00Z', '2030-01-01', '2030-01-01T00:00:00+00:00', 'not-a-date']) {
      assert.throws(() => readWorkerSettings({ ...env, CASE_EMAIL_REFERENCE_CAPTURE_SINCE: since }));
    }
    for (const url of [
      'postgresql://mail-worker:synthetic@db.example.invalid/app?sslmode=require',
      'postgresql://mail%2Dworker:synthetic@db.example.invalid/app?sslmode=require',
      'postgresql://case-reference:synthetic@other.example.invalid/app',
      'postgresql://case-reference:synthetic@db.example.invalid/other',
      'postgresql://case-reference:synthetic@db.example.invalid:5433/app',
      'postgresql://case-reference:synthetic@db.example.invalid/app?sslmode=require',
      'postgresql://case-reference:synthetic@db.example.invalid/app',
      ...['user=mail-worker', 'host=other.example.invalid', 'options=-crole%3Dmail-worker',
        'sslmode=disable', 'channel_binding=disable', 'sslmode=require&sslmode=verify-full']
        .map(query => 'postgresql://case-reference:synthetic@db.example.invalid/app?' + query),
    ]) {
      assert.throws(() => readWorkerSettings({ ...env, CASE_EMAIL_REFERENCE_DATABASE_URL: url }), error => {
        assert.equal(String(error).includes(url), false); return true;
      });
    }
  } finally { settings.deliveryKey.fill(0); }
});

describe('Case reference jobs', () => {
  const since = new Date('2030-01-01T00:00:00Z');
  const signal = () => new AbortController().signal;
  const identity = n => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
  function job(id, changes = {}) {
    return { id, name: caseReferenceQueueName, data: { deliveryId: id }, policy: 'standard',
      retryCount: 0, ...caseReferenceQueueOptions, heartbeatSeconds: null, deadLetter: null,
      createdOn: new Date(since), keepUntil: new Date(since.getTime() + 691_200_000),
      blocked: false, blocking: false, pendingDependencies: 0, state: 'created', ...changes };
  }
  function fixture(rows = []) {
    const stored = new Map(), events = [], seenPages = [], captured = new Set();
    const behavior = {};
    const boss = {
      async getQueue(name) { events.push(['queue', name]); return { name, ...caseReferenceQueueOptions, heartbeatSeconds: null, deadLetter: null }; },
      async send(name, data, options) {
        events.push(['send', name, data, options]);
        if (behavior.send) return behavior.send(name, data, options);
        if (stored.has(options.id)) return null;
        stored.set(options.id, job(options.id)); return options.id;
      },
      async findJobs(name, options) { events.push(['find', name, options]); return stored.has(options.id) ? [stored.get(options.id)] : []; },
      async complete(name, attempt, data) { events.push(['complete', name, attempt, ...(data === undefined ? [] : [data])]); if (behavior.complete) return behavior.complete(name, attempt); },
      async fail(name, attempt, data) { events.push(['fail', name, attempt, data]); },
    };
    const ports = {
      async listMissingAccepted(input, active) {
        assert.ok(active); seenPages.push(input);
        if (behavior.list) return behavior.list(input, active);
        return rows.filter(row => !input.after || row.acceptedAt > input.after.acceptedAt
          || row.acceptedAt.getTime() === input.after.acceptedAt.getTime() && row.deliveryId > input.after.id).slice(0, input.limit);
      },
      async captureDelivery(id, active) { assert.ok(active); events.push(['capture', id]);
        if (behavior.capture) return behavior.capture(id, active); captured.add(id); },
    };
    return { boss, ports, stored, events, seenPages, captured, behavior,
      create: (options = {}) => createCaseReferenceJobs({ boss, ports, since, ...options }) };
  }

  test('queue readiness refuses changed recovery or retention policy without creating anything', async () => {
    const valid = { name: caseReferenceQueueName, ...caseReferenceQueueOptions, heartbeatSeconds: null, deadLetter: null };
    assert.doesNotThrow(() => validateCaseReferenceQueue(valid));
    for (const delta of [null, { retentionSeconds: 60 }, { deleteAfterSeconds: 60 }, { retryLimit: 99 },
      { retryBackoff: false }, { retryDelayMax: 1 }, { expireInSeconds: 45 }, { partition: true },
      { notify: true }, { heartbeatSeconds: 10 }, { deadLetter: 'other-queue' }]) {
      assert.throws(() => validateCaseReferenceQueue(delta === null ? null : { ...valid, ...delta }), /unavailable/);
    }
    const f = fixture(); await f.create().validate();
    assert.deepEqual(f.events, [['queue', caseReferenceQueueName]]);
  });

  test('paged discovery reaches new accepted rows beyond a page of retained failed jobs', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => ({ deliveryId: identity(i + 1), acceptedAt: new Date(since) }));
    const f = fixture(rows), jobs = f.create();
    for (const row of rows.slice(0, 100)) f.stored.set(row.deliveryId, job(row.deliveryId, { state: 'failed', retryCount: 11 }));
    assert.equal(await jobs.reconcile(signal()), true);
    assert.equal(await jobs.reconcile(signal()), false);
    assert.equal(f.stored.size, 101);
    assert.equal(f.seenPages[1].after.id, rows[99].deliveryId);
    const queued = f.events.filter(e => e[0] === 'send');
    assert.equal(queued.length, 101);
    assert.deepEqual(queued[100].slice(1, 3), [caseReferenceQueueName, { deliveryId: rows[100].deliveryId }]);
    assert.equal(queued[100][3].id, rows[100].deliveryId);
    assert.equal(queued[100][3].deleteAfterSeconds, 691_200);
    assert.equal(queued[100][3].retentionSeconds, 691_200);
    assert.equal(f.stored.get(rows[0].deliveryId).retryCount, 11);
  });

  test('lost producer acknowledgement recovers the same native ID after restart without resetting attempts', async () => {
    const row = { deliveryId: identity(1), acceptedAt: new Date(since) }, f = fixture([row]);
    f.behavior.send = async (name, data, options) => {
      f.stored.set(options.id, job(options.id, { retryCount: 4, state: 'retry' }));
      throw new Error('synthetic lost acknowledgement');
    };
    await assert.rejects(f.create().reconcile(signal()));
    delete f.behavior.send;
    assert.equal(await f.create().reconcile(signal()), false);
    assert.equal(f.stored.size, 1);
    assert.equal(f.stored.get(row.deliveryId).retryCount, 4);
    assert.equal(f.events.filter(e => e[0] === 'capture').length, 0);
  });

  test('a conflicting retained job refuses discovery without replacing or replaying it', async () => {
    const row = { deliveryId: identity(1), acceptedAt: new Date(since) }, f = fixture([row]);
    const conflict = job(row.deliveryId, { data: { deliveryId: identity(2) }, state: 'failed', retryCount: 11 });
    f.stored.set(row.deliveryId, conflict);
    await assert.rejects(f.create().reconcile(signal()), /unavailable/);
    assert.equal(f.stored.get(row.deliveryId), conflict);
    assert.equal(f.events.filter(e => ['capture', 'fail', 'complete'].includes(e[0])).length, 0);
  });

  test('discovery validates the complete bounded ordered page before producing any job', async () => {
    for (const rows of [
      [{ deliveryId: identity(2), acceptedAt: new Date(since) }, { deliveryId: identity(1), acceptedAt: new Date(since) }],
      Array.from({ length: 101 }, (_, i) => ({ deliveryId: identity(i + 1), acceptedAt: new Date(since) })),
      [{ deliveryId: identity(1), acceptedAt: new Date(since.getTime() - 1) }],
    ]) {
      const f = fixture(); f.behavior.list = async () => rows;
      await assert.rejects(f.create().reconcile(signal()), /unavailable/);
      assert.equal(f.events.filter(e => e[0] === 'send').length, 0);
    }
  });

  test('capture success completes the fetched native attempt with no outbound sender capability', async () => {
    const f = fixture(), active = job(identity(1), { state: 'active', retryCount: 2 });
    await f.create().process(active, performance.now(), signal());
    assert.deepEqual(f.events.map(e => e[0]), ['capture', 'complete']);
    assert.deepEqual(f.events[1], ['complete', caseReferenceQueueName, { id: active.id, retryCount: 2 }]);
    assert.equal(f.captured.size, 1);
  });

  test('capture failure fails only the same queue attempt and preserves native bounded retries', async () => {
    const f = fixture(), active = job(identity(1), { state: 'active', retryCount: 7 });
    f.behavior.capture = async () => { throw new Error('synthetic provider unavailable'); };
    await f.create().process(active, performance.now(), signal());
    assert.deepEqual(f.events.map(e => e[0]), ['capture', 'fail']);
    assert.deepEqual(f.events[1], ['fail', caseReferenceQueueName, { id: active.id, retryCount: 7 }, { reason: 'reference-unavailable' }]);
  });

  test('lost completion acknowledgement retries append-only capture without producing another job', async () => {
    const f = fixture(), active = job(identity(1), { state: 'active' });
    f.behavior.complete = async () => { throw new Error('synthetic lost queue acknowledgement'); };
    await assert.rejects(f.create().process(active, performance.now(), signal()));
    delete f.behavior.complete;
    await f.create().process({ ...active, retryCount: 1 }, performance.now(), signal());
    assert.equal(f.captured.size, 1);
    assert.equal(f.events.filter(e => e[0] === 'send').length, 0);
    assert.equal(f.events.filter(e => e[0] === 'fail').length, 0);
    assert.equal(f.events.filter(e => e[0] === 'complete').length, 2);
  });

  test('provider rate limits preserve the full supplied retry deadline through the settlement port', async () => {
    for (const delay of [600_000, 86_400_000]) {
      const f = fixture(), active = job(identity(1), { state: 'active', retryCount: 3 });
      f.behavior.capture = async () => { throw new ZeptoMailReferenceError('RATE_LIMITED', delay); };
      const deadlines = [];
      await f.create({ now: () => new Date(since), async settleRateLimited(attempt, notBefore) {
        deadlines.push({ attempt, notBefore });
      } }).process(active, performance.now(), signal());
      assert.deepEqual(deadlines, [{ attempt: { id: active.id, retryCount: 3 }, notBefore: new Date(since.getTime() + delay) }]);
      assert.equal(f.events.filter(e => ['complete', 'fail'].includes(e[0])).length, 0);
    }
  });

  test('nonretryable provider errors retain a review outcome while caller shutdown remains recoverable', async () => {
    for (const reason of ['MISMATCH', 'AMBIGUOUS', 'AUTHENTICATION', 'RESPONSE']) {
      const f = fixture(), events = [], active = job(identity(1), { state: 'active', retryCount: 3 });
      f.behavior.capture = async () => { throw new ZeptoMailReferenceError(reason); };
      await f.create({ log: event => events.push(event) }).process(active, performance.now(), signal());
      assert.deepEqual(f.events.at(-1), ['complete', caseReferenceQueueName, { id: active.id, retryCount: 3 }, { reason: 'reference-review-required' }]);
      assert.deepEqual(events, [{ event: 'case-reference.review-required' }]);
      assert.equal(f.events.filter(e => e[0] === 'fail').length, 0);
    }
    const f = fixture(), controller = new AbortController();
    f.behavior.capture = async () => { controller.abort(); throw new ZeptoMailReferenceError('AUTHENTICATION'); };
    await assert.rejects(f.create().process(job(identity(1), { state: 'active' }), performance.now(), controller.signal));
    assert.equal(f.events.filter(e => ['complete', 'fail'].includes(e[0])).length, 0);
  });

  test('lost atomic cooldown acknowledgement does not fall back to an earlier native failure', async () => {
    const f = fixture(), active = job(identity(1), { state: 'active' });
    f.behavior.capture = async () => { throw new ZeptoMailReferenceError('RATE_LIMITED', 600_000); };
    await assert.rejects(f.create({ async settleRateLimited() { throw new Error('synthetic lost COMMIT acknowledgement'); } })
      .process(active, performance.now(), signal()));
    assert.equal(f.events.filter(e => ['complete', 'fail'].includes(e[0])).length, 0);
  });

  test('cancellation and an already expired claim leave native recovery in control', async () => {
    const f = fixture(), controller = new AbortController(); controller.abort();
    await assert.rejects(f.create().reconcile(controller.signal));
    assert.equal(f.seenPages.length, 0);
    await f.create().process(job(identity(1), { state: 'active' }), performance.now() - 121_000, signal());
    assert.equal(f.events.length, 0);
    f.behavior.capture = async (_id, active) => { controller.abort(); active.throwIfAborted(); };
    const fresh = new AbortController(); f.behavior.capture = async () => { fresh.abort(); throw new Error('synthetic stop'); };
    await assert.rejects(f.create().process(job(identity(1), { state: 'active' }), performance.now(), fresh.signal));
    assert.equal(f.events.filter(e => ['complete', 'fail'].includes(e[0])).length, 0);
  });
  test('native reference drain preserves sending, fairness, cooldown, review and idle connection boundaries',
    { skip: !process.env.JAMBO_CASE_REFERENCE_TEST_SOCKET, timeout: 120_000 }, async t => {
      const socket = process.env.JAMBO_CASE_REFERENCE_TEST_SOCKET;
      assert.match(socket, /^\/private\/tmp\/jambo-case-reference-fixture-[a-z0-9]+$/);
      const { default: { Client, Pool } } = await import('pg');
      const { PgBoss } = await import('pg-boss');
      const { createRequire } = await import('node:module');
      const { mailDelivery } = await import('@jambo-finance/mail/delivery-schema');
      const { renderQueueConstruction } = await import('@jambo-finance/mail/migrations');
      const { deliveryQueueName } = await import('@jambo-finance/mail/contracts');
      const webRequire = createRequire(new URL('../../web/package.json', import.meta.url));
      const { generateDrizzleJson, generateMigration } = webRequire('drizzle-kit/api');
      const suffix = randomBytes(5).toString('hex'), database = `case_reference_runtime_${suffix}`, role = `case_runtime_${suffix}`;
      const rootConfig = { host: socket, port: 55435, user: 'case_reference_fixture_owner', database: 'postgres' };
      const bootstrap = new Client(rootConfig);
      let admin, boss, nativePool, databaseCreated = false, roleCreated = false;
      const env = workerSettingsEnvironment();
      const ordinarySettings = readWorkerSettings(env);
      const privateSettings = { clientId: 'synthetic-client', clientSecret: 'synthetic-secret',
        refreshToken: 'synthetic-refresh', mailAgentKey: 'synthetic.account.agent',
        fromAddress: env.ZEPTOMAIL_FROM_ADDRESS, since: new Date(Date.now() - 86_400_000), databaseUrl: 'synthetic-injected-ports' };
      const events = [], logs = [], observations = [];
      let lists = 0, mode = 'disabled';
      const referenceId = identity(1), reviewId = identity(2), atomicId = identity(3), shorterId = identity(4);
      const acceptedAt = new Date();
      const references = {
        async listMissingAccepted(input) {
          lists++;
          assert.equal(input.limit, 100);
          if (mode === 'disabled') throw new Error('disabled capture must not read');
          if (mode === 'discovery-failure') throw new Error('synthetic restricted database unavailable');
          return [{ deliveryId: mode === 'review' ? reviewId : referenceId, acceptedAt }];
        },
        async captureDelivery(id) {
          events.push(['reference', id]);
          if (mode === 'review') throw new ZeptoMailReferenceError('MISMATCH');
          throw new ZeptoMailReferenceError('RATE_LIMITED', 600_000);
        },
      };
      const fakeSend = async message => { events.push(['send', message.clientReference]); return `zeptomail:synthetic-${message.clientReference}`; };
      async function assertNoWorkerConnections() {
        let remaining;
        for (let attempt = 0; attempt < 20; attempt++) {
          await admin.query('SELECT pg_stat_clear_snapshot()');
          const result = await admin.query(`SELECT count(*)::integer AS count FROM pg_stat_activity
            WHERE datname=current_database() AND application_name IN ('jambo-finance-mail-delivery','jambo-finance-mail-queue')`);
          remaining = result.rows[0].count;
          if (remaining === 0) return;
          // Pool.end has closed the owned sockets; allow bounded server-side
          // disconnect processing through the fixture's Unix relay.
          await delay(10);
        }
        assert.equal(remaining, 0, 'A completed drain must close both ordinary and queue pools');
      }
      async function run(referenceCapture) {
        const result = await drainMail({ settings: { ...ordinarySettings, databaseUrl: workerUrl, concurrency: 1,
          referenceCapture, staffNotices: false }, references,
          send: fakeSend, pace: action => action(), push: null, pushPace: action => action(),
          signal: AbortSignal.timeout(60_000), generation: () => 0,
          startupCleanup: async () => {}, log: event => logs.push(event), observe: value => observations.push(value) });
        assert.ok(result); await assertNoWorkerConnections(); return result;
      }
      async function enqueueOrdinary(index) {
        const id = identity(1000 + index), source = identity(10000 + index), ticket = identity(20000 + index);
        await admin.query('INSERT INTO general_support_event(id,ticket_id,action) VALUES($1,$2,$3)', [source, ticket, 'ticket.created']);
        await admin.query(`INSERT INTO mail_delivery(id,kind,source_id,ticket_id,recipient_email,locale,origin)
          VALUES($1,'support-queue',$2,$3,'support@jambofinance.com','en',$4)`, [id, source, ticket, base.origin]);
        await boss.send(deliveryQueueName, { deliveryId: id }, { id, expireInSeconds: 120 });
        return id;
      }
      let workerUrl;
      try {
        await bootstrap.connect();
        const guard = (await bootstrap.query("SELECT current_user AS owner,current_setting('listen_addresses') AS listen")).rows[0];
        assert.equal(guard.owner, 'case_reference_fixture_owner'); assert.equal(guard.listen, '');
        await bootstrap.query(`CREATE DATABASE ${database}`); databaseCreated = true;
        admin = new Client({ ...rootConfig, database, application_name: `case-reference-runtime-test-${suffix}` });
        await admin.connect();
        for (const ddl of await generateMigration(generateDrizzleJson({}), generateDrizzleJson({ mailDelivery }))) await admin.query(ddl);
        await admin.query('CREATE TABLE general_support_event(id uuid PRIMARY KEY,ticket_id uuid NOT NULL,action text NOT NULL)');
        await admin.query(renderQueueConstruction());
        await admin.query(`CREATE ROLE ${role} LOGIN`); roleCreated = true;
        await admin.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
        await admin.query(`GRANT USAGE ON SCHEMA public,application_jobs TO ${role}`);
        await admin.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public,application_jobs TO ${role}`);
        await admin.query(`GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public,application_jobs TO ${role}`);
        workerUrl = `postgresql://${role}@localhost/${database}?host=${encodeURIComponent(socket)}&port=55435`;
        boss = new PgBoss({ db: { executeSql: (statement, values) => admin.query(statement, values) },
          schema: 'application_jobs', migrate: false, createSchema: false, schedule: false, supervise: false,
          registerInstance: false, useListenNotify: false, persistWarnings: false, persistQueueStats: false,
          openTelemetry: { enabled: false } });
        await boss.start();
        await boss.createQueue(deliveryQueueName, { policy: 'standard', partition: false, notify: false,
          retryLimit: 5, retryDelay: 30, retryBackoff: true,
          retryDelayMax: 900, expireInSeconds: 120, retentionSeconds: 691_200, deleteAfterSeconds: 691_200 });

        await t.test('disabled capture performs no reference I/O and parks an empty ordinary drain', async () => {
          const result = await run(null);
          assert.equal(lists, 0); assert.equal(events.length, 0);
          assert.equal(result.observation.queuedCount, 0); assert.equal(result.observation.oldestQueuedAt, null);
          assert.equal(result.observation.nextDueAt, null); assert.equal(result.nextDueAt, null);
        });

        await t.test('a missing capture queue still permits an ordinary accepted email', async () => {
          const id = await enqueueOrdinary(1), result = await run(privateSettings);
          assert.equal(lists, 0);
          assert.ok(events.some(event => event[0] === 'send' && event[1] === id));
          assert.equal((await admin.query('SELECT state FROM mail_delivery WHERE id=$1', [id])).rows[0].state, 'accepted');
          assert.equal(result.observation.queuedCount, 0);
          assert.ok(result.nextDueAt > result.observation.observedAt);
          assert.ok(logs.some(event => event.event === 'case-reference.unavailable'));
        });

        await boss.createQueue(caseReferenceQueueName, caseReferenceQueueOptions);
        await t.test('fair native draining honors provider cooldown without counting references as outgoing email', async () => {
          events.length = 0; observations.length = 0; mode = 'rate-limit';
          for (let i = 2; i <= 66; i++) await enqueueOrdinary(i);
          const before = Date.now(), result = await run(privateSettings);
          assert.equal(events.filter(event => event[0] === 'send').length, 65);
          const firstReference = events.findIndex(event => event[0] === 'reference');
          assert.ok(firstReference > 0 && firstReference < 65, 'Reference capture must progress during the ordinary queue burst');
          const native = (await boss.findJobs(caseReferenceQueueName, { id: referenceId, limit: 1 }))[0];
          assert.equal(native.state, 'retry'); assert.equal(native.retryCount, 0);
          assert.equal(native.retryLimit, 11); assert.equal(native.retryDelay, 30);
          assert.ok(native.startAfter.getTime() >= before + 600_000);
          assert.ok(result.nextDueAt.getTime() >= before + 600_000);
          assert.equal(result.observation.nextDueAt, null);
          assert.deepEqual(observations.map(value => value.queuedCount), [2, 0], 'Only the two remaining ordinary jobs are counted at the fair round boundary');
          assert.ok(observations[0].oldestQueuedAt instanceof Date);
          assert.equal(observations.at(-1).oldestQueuedAt, null);
        });

        await t.test('discovery errors preserve ordinary progress and nonretryable evidence is retained for review', async () => {
          mode = 'discovery-failure'; const id = await enqueueOrdinary(67), before = events.length;
          const result = await run(privateSettings);
          assert.ok(events.slice(before).some(event => event[0] === 'send' && event[1] === id));
          assert.equal(result.observation.queuedCount, 0); assert.ok(result.nextDueAt > result.observation.observedAt);
          mode = 'review'; await run(privateSettings);
          const review = (await boss.findJobs(caseReferenceQueueName, { id: reviewId, limit: 1 }))[0];
          assert.equal(review.state, 'completed'); assert.deepEqual(review.output, { reason: 'reference-review-required' });
          assert.equal(review.retryCount, 0); assert.equal(review.deleteAfterSeconds, 691_200);
          assert.ok(logs.some(event => event.event === 'case-reference.review-required'));
        });

        await t.test('atomic native settlement has no visible fail/defer gap and fences stale or final attempts', async () => {
          nativePool = new Pool({ connectionString: workerUrl, max: 2, application_name: `case-reference-atomic-test-${suffix}` });
          const visible = [], chosenDeadlines = [];
          const settlementBoss = {
            findJobs: (...args) => boss.findJobs(...args), fail: (...args) => boss.fail(...args),
            async update(name, data, options) {
              visible.push((await admin.query('SELECT state FROM application_jobs.job WHERE name=$1 AND id=$2', [name, options.id])).rows[0].state);
              const inside = (await boss.findJobs(name, { id: options.id, limit: 1, db: options.db }))[0];
              chosenDeadlines.push({ native: inside.startAfter, chosen: options.startAfter });
              return boss.update(name, data, options);
            },
          };
          const settle = createCaseReferenceRateLimitSettlement({ boss: settlementBoss, queuePool: nativePool });
          const newClaim = async id => {
            await boss.send(caseReferenceQueueName, { deliveryId: id }, { id, ...caseReferenceQueueOptions });
            const [claim] = await boss.fetch(caseReferenceQueueName, { includeMetadata: true });
            assert.equal(claim.id, id); return claim;
          };
          const claim = await newClaim(atomicId), deadline = new Date(Date.now() + 600_000);
          await settle({ id: claim.id, retryCount: claim.retryCount }, deadline);
          const deferred = (await boss.findJobs(caseReferenceQueueName, { id: claim.id, limit: 1 }))[0];
          assert.equal(deferred.state, 'retry'); assert.equal(deferred.retryCount, claim.retryCount);
          assert.ok(deferred.startAfter >= deadline);
          assert.deepEqual(visible, ['active'], 'The separate observer must never see an early ready retry');
          assert.equal(chosenDeadlines[0].chosen.getTime(), Math.max(chosenDeadlines[0].native.getTime(), deadline.getTime()));
          await settle({ id: claim.id, retryCount: claim.retryCount }, new Date(Date.now() + 600_000));
          assert.equal(visible.length, 1, 'A settled attempt is not failed again');
          await admin.query("UPDATE application_jobs.job SET state='active',retry_count=11,started_on=application_jobs.job_now() WHERE name=$1 AND id=$2", [caseReferenceQueueName, claim.id]);
          await settle({ id: claim.id, retryCount: 11 }, new Date(Date.now() + 600_000));
          const terminal = (await boss.findJobs(caseReferenceQueueName, { id: claim.id, limit: 1 }))[0];
          assert.equal(terminal.state, 'failed'); assert.equal(terminal.retryCount, 11); assert.equal(visible.length, 1);

          const short = await newClaim(shorterId);
          await settle({ id: short.id, retryCount: short.retryCount }, new Date(Date.now() + 1000));
          assert.ok(chosenDeadlines[1].native > new Date(Date.now() + 1000));
          assert.equal(chosenDeadlines[1].chosen.getTime(), chosenDeadlines[1].native.getTime(), 'Provider delay cannot shorten native backoff');
          await admin.query("UPDATE application_jobs.job SET state='active',retry_count=1,started_on=application_jobs.job_now() WHERE name=$1 AND id=$2", [caseReferenceQueueName, short.id]);
          const before = (await boss.findJobs(caseReferenceQueueName, { id: short.id, limit: 1 }))[0];
          await settle({ id: short.id, retryCount: 0 }, new Date(Date.now() + 600_000));
          const after = (await boss.findJobs(caseReferenceQueueName, { id: short.id, limit: 1 }))[0];
          assert.equal(after.state, before.state); assert.equal(after.retryCount, before.retryCount);
          assert.equal(after.startAfter.getTime(), before.startAfter.getTime()); assert.equal(visible.length, 2);

          const lost = await newClaim(identity(5)), lostDeadline = new Date(Date.now() + 600_000);
          let loseCommit = true;
          const lossyPool = { async connect() {
            const connection = await nativePool.connect();
            return { async query(statement, values) {
              const result = await connection.query(statement, values);
              if (statement === 'COMMIT' && loseCommit) { loseCommit = false; throw new Error('synthetic lost committed acknowledgement'); }
              return result;
            }, release: broken => connection.release(broken) };
          } };
          const lossySettle = createCaseReferenceRateLimitSettlement({ boss: settlementBoss, queuePool: lossyPool });
          await assert.rejects(lossySettle({ id: lost.id, retryCount: lost.retryCount }, lostDeadline), /unavailable/);
          const committed = (await boss.findJobs(caseReferenceQueueName, { id: lost.id, limit: 1 }))[0];
          assert.equal(committed.state, 'retry'); assert.equal(committed.retryCount, lost.retryCount);
          assert.ok(committed.startAfter >= lostDeadline);
          await settle({ id: lost.id, retryCount: lost.retryCount }, new Date(Date.now() + 600_000));
          const restarted = (await boss.findJobs(caseReferenceQueueName, { id: lost.id, limit: 1 }))[0];
          assert.equal(restarted.startAfter.getTime(), committed.startAfter.getTime());
          assert.equal(restarted.retryCount, committed.retryCount);
          await nativePool.end(); nativePool = null;
          await assertNoWorkerConnections();
        });
      } finally {
        ordinarySettings.deliveryKey.fill(0);
        if (nativePool) await nativePool.end();
        if (boss) await boss.stop({ graceful: false });
        if (admin) await admin.end();
        if (databaseCreated) await bootstrap.query(`DROP DATABASE ${database} WITH (FORCE)`);
        if (roleCreated) await bootstrap.query(`DROP ROLE ${role}`);
        await bootstrap.end();
      }
    });

});

describe('Case reference readiness', () => {
  test('native readiness requires the exact reference schema, narrow role and installed queue without writes',
    { skip: !process.env.JAMBO_CASE_REFERENCE_TEST_SOCKET }, async () => {
      const socket = process.env.JAMBO_CASE_REFERENCE_TEST_SOCKET;
      assert.match(socket, /^\/private\/tmp\/jambo-case-reference-fixture-[a-z0-9]+$/);
      const { default: { Client } } = await import('pg');
      const { PgBoss } = await import('pg-boss');
      const { createRequire } = await import('node:module');
      const { mailDelivery } = await import('@jambo-finance/mail/delivery-schema');
      const { renderQueueConstruction } = await import('@jambo-finance/mail/migrations');
      const { checkCaseProviderReferenceReadiness } = await import('../dist/case-outbound-reference.js');
      const webRequire = createRequire(new URL('../../web/package.json', import.meta.url));
      const { generateDrizzleJson, generateMigration } = webRequire('drizzle-kit/api');
      const suffix = randomBytes(5).toString('hex'), database = `reference_ready_${suffix}`, role = `reference_reader_${suffix}`;
      const root = { host: socket, port: 55435, database: 'postgres', user: 'case_reference_fixture_owner' };
      const bootstrap = new Client(root); let admin, databaseCreated = false, roleCreated = false, connections = 0;
      const appName = `reference-readiness-${suffix}`;
      try {
        await bootstrap.connect();
        const guard = (await bootstrap.query("SELECT current_user AS owner,current_setting('listen_addresses') AS listen")).rows[0];
        assert.deepEqual(guard, { owner: root.user, listen: '' });
        await bootstrap.query(`CREATE DATABASE ${database}`); databaseCreated = true;
        admin = new Client({ ...root, database }); await admin.connect();
        for (const ddl of await generateMigration(generateDrizzleJson({}), generateDrizzleJson({ mailDelivery }))) await admin.query(ddl);
        await admin.query(await readFile(new URL('../../web/migrations/drafts/tax-filing-case-email-references.sql', import.meta.url), 'utf8'));
        const constraints = (await admin.query(`SELECT conname,pg_get_constraintdef(oid,false) AS definition FROM pg_constraint
          WHERE conrelid='public.tax_filing_case_email_reference'::regclass ORDER BY conname`)).rows;
        await writeFile(new URL('../../../../readiness-schema.json', import.meta.url), JSON.stringify({ postgres: '18.6',
          constraints: Object.fromEntries(constraints.map(row => [row.conname, { definition: row.definition,
            sha256: createHash('sha256').update(row.definition).digest('hex') }])) }, null, 2)+'\n', { mode: 0o600 });
        await admin.query(renderQueueConstruction());
        const boss = new PgBoss({ db: { executeSql: (sql, values) => admin.query(sql, values) },
          schema: 'application_jobs', migrate: false, createSchema: false, schedule: false, supervise: false, registerInstance: false });
        await boss.createQueue(caseReferenceQueueName, caseReferenceQueueOptions);
        await admin.query(`CREATE ROLE ${role} LOGIN`); roleCreated = true;
        await admin.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
        await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
        await admin.query(`GRANT SELECT(id,kind,state,provider_message_id,recipient_email,expires_at,accepted_at,created_at)
          ON public.mail_delivery TO ${role}`);
        await admin.query(`GRANT SELECT ON public.tax_filing_case_email_reference TO ${role}`);
        await admin.query(`GRANT INSERT(mailbox,delivery_id,provider_message_id,recipient_email,expires_at,internet_message_id,
          source_profile_id,evidence_kind,provider_email_reference,provider_mailagent_key,provider_from_address,
          provider_processed_at,provider_delivered_at,delivery_accepted_at,delivery_created_at)
          ON public.tax_filing_case_email_reference TO ${role}`);
        const settings = { databaseUrl: `postgresql://${root.user}@localhost/${database}`, referenceCapture: {
          databaseUrl: `postgresql://${role}@localhost/${database}?sslmode=verify-full`, since: new Date(), fromAddress: 'accounts@example.invalid',
          clientId: 'synthetic-client', clientSecret: 'synthetic-secret', refreshToken: 'synthetic-refresh', mailAgentKey: '2d6f.synthetic.primary' } };
        const openConnection = async url => {
          const user = decodeURIComponent(new URL(url).username);
          const client = new Client({ ...root, database, user, application_name: appName }); await client.connect(); connections++;
          let closed = false;
          return { query: (sql, values) => client.query(sql, values), async close() {
            if (!closed) { closed = true; await client.end(); connections--; }
          } };
        };
        const verify = () => checkCaseProviderReferenceReadiness(settings, AbortSignal.timeout(10_000), { openConnection });
        assert.equal(await verify(), undefined); assert.equal(connections, 0);
        for (const [grant, revoke] of [
          [`GRANT SELECT(encrypted_payload) ON public.mail_delivery TO ${role}`, `REVOKE SELECT(encrypted_payload) ON public.mail_delivery FROM ${role}`],
          [`GRANT UPDATE(state) ON public.mail_delivery TO ${role}`, `REVOKE UPDATE(state) ON public.mail_delivery FROM ${role}`],
          [`GRANT INSERT(raw_sha256) ON public.tax_filing_case_email_reference TO ${role}`, `REVOKE INSERT(raw_sha256) ON public.tax_filing_case_email_reference FROM ${role}`],
          [`GRANT CREATE ON SCHEMA public TO ${role}`, `REVOKE CREATE ON SCHEMA public FROM ${role}`],
        ]) {
          await admin.query(grant); try { await assert.rejects(verify()); } finally { await admin.query(revoke); }
          assert.equal(connections, 0);
        }
        await admin.query('CREATE TABLE public.synthetic_private_data(id text)');
        await admin.query(`GRANT SELECT ON public.synthetic_private_data TO ${role}`);
        await assert.rejects(verify());
        await admin.query(`REVOKE SELECT ON public.synthetic_private_data FROM ${role}`);
        await admin.query('UPDATE application_jobs.version SET version=45');
        await assert.rejects(verify()); await admin.query('UPDATE application_jobs.version SET version=46');
        await boss.updateQueue(caseReferenceQueueName, { retryDelay: 1 });
        await assert.rejects(verify()); await boss.updateQueue(caseReferenceQueueName, { retryDelay: caseReferenceQueueOptions.retryDelay });
        await admin.query('ALTER TABLE public.tax_filing_case_email_reference ALTER COLUMN source_profile_id DROP NOT NULL');
        await assert.rejects(verify());
        await admin.query('ALTER TABLE public.tax_filing_case_email_reference ALTER COLUMN source_profile_id SET NOT NULL');
        const originalIdentity = constraints.find(row => row.conname === 'case_email_reference_identity_ck').definition;
        await admin.query('ALTER TABLE public.tax_filing_case_email_reference DROP CONSTRAINT case_email_reference_identity_ck');
        await admin.query('ALTER TABLE public.tax_filing_case_email_reference ADD CONSTRAINT case_email_reference_identity_ck CHECK(true)');
        await assert.rejects(verify(), 'a renamed CHECK(true) must not certify the source schema');
        await admin.query('ALTER TABLE public.tax_filing_case_email_reference DROP CONSTRAINT case_email_reference_identity_ck');
        await admin.query(`ALTER TABLE public.tax_filing_case_email_reference ADD CONSTRAINT case_email_reference_identity_ck ${originalIdentity}`);
        await boss.deleteQueue(caseReferenceQueueName); await assert.rejects(verify());
        await boss.createQueue(caseReferenceQueueName, caseReferenceQueueOptions);
        assert.equal(await verify(), undefined); assert.equal(connections, 0);
        const sessions = await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=$1 AND application_name=$2', [database, appName]);
        assert.equal(sessions.rows[0].n, 0);
        assert.equal((await admin.query('SELECT count(*)::int AS n FROM public.tax_filing_case_email_reference')).rows[0].n, 0);
        assert.equal((await admin.query('SELECT count(*)::int AS n FROM application_jobs.job')).rows[0].n, 0);
      } finally {
        if (admin) await admin.end();
        if (databaseCreated) await bootstrap.query(`DROP DATABASE ${database} WITH(FORCE)`);
        if (roleCreated) await bootstrap.query(`DROP ROLE ${role}`);
        await bootstrap.end();
      }
    });
});
