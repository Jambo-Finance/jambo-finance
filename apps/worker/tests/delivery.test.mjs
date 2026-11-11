import { Buffer } from 'node:buffer';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { encryptProofCode } from '@jambo-finance/mail/crypto';
import { createDeliveryProcessor } from '../dist/process-delivery.js';
import { readWorkerSettings } from '../dist/settings.js';
import { PostgresDeliveryRepository } from '../dist/postgres-repository.js';
import { createSendPacer } from '../dist/rate-limit.js';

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

function fixture(changes = {}) {
  let record = { ...base, ...changes };
  const calls = { sent: [], eligibility: 0, accepted: [], skipped: [], failed: [], logs: [] };
  let eligibility = async () => null;
  let send = async () => 'synthetic-provider-id';
  let acceptance = async () => true;
  const repository = {
    async claim(id) { assert.equal(id, base.id); return record; },
    async eligibility(value) { assert.equal(value, record); calls.eligibility++; return eligibility(); },
    async accepted(value, id) { calls.accepted.push({ value, id }); const saved = await acceptance(); if (saved) record = null; return saved; },
    async skipped(value, reason) { calls.skipped.push(reason); record = null; return true; },
    async failed(value, code, terminal) { calls.failed.push({ code, terminal }); return true; },
  };
  const process = createDeliveryProcessor({ repository, origin: base.origin, deliveryKey: key, now: () => now,
    async send(message, signal) { calls.sent.push(message); assert.ok(signal); return send(message, signal); },
    log(event) { calls.logs.push(event); } });
  return { process, calls, repository,
    setEligibility(value) { eligibility = value; }, setSend(value) { send = value; }, setAcceptance(value) { acceptance = value; } };
}

test('authorized notice saves SES acceptance, then boss acknowledgement retry does not resend', async () => {
  const f = fixture();
  assert.equal((await f.process(base.id)).state, 'accepted');
  assert.equal((await f.process(base.id)).state, 'already-terminal');
  assert.equal(f.calls.sent.length, 1);
  assert.equal(f.calls.eligibility, 2);
  assert.equal(f.calls.accepted[0].id, 'synthetic-provider-id');
  const logs = JSON.stringify(f.calls.logs);
  assert.ok(!logs.includes(base.recipientEmail));
  assert.ok(!logs.includes('synthetic-provider-id'));
  assert.ok(!logs.includes(base.ticketId));
});

test('current recipient is rechecked after rendering and loss prevents external send', async () => {
  const f = fixture();
  let calls = 0;
  f.setEligibility(async () => ++calls === 1 ? null : 'recipient-unavailable');
  assert.deepEqual(await f.process(base.id), { deliveryId: base.id, state: 'skipped', reason: 'recipient-unavailable' });
  assert.equal(f.calls.sent.length, 0);
});

test('origin mismatch and revoked guest challenge never submit to SES', async () => {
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
  assert.equal((await f.process(base.id)).state, 'accepted');
  assert.ok(f.calls.sent[0].html.includes('987654'));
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

test('transport failure records a retryable category and final exhaustion is inspectable', async () => {
  for (const attempts of [1, 6]) {
    const f = fixture({ attempts });
    f.setSend(async () => { throw new Error(`private provider detail ${base.recipientEmail}`); });
    await assert.rejects(f.process(base.id), /requires retry or review/);
    assert.deepEqual(f.calls.failed, [{ code: 'transport-failed', terminal: attempts === 6 }]);
    assert.equal(f.calls.accepted.length, 0);
    assert.ok(!JSON.stringify(f.calls.logs).includes(base.recipientEmail));
  }
});

test('lost acceptance persistence is ambiguous and is never reported as transport rejection', async () => {
  const f = fixture();
  f.setAcceptance(async () => { throw new Error('synthetic database interruption'); });
  await assert.rejects(f.process(base.id), /database interruption/);
  assert.equal(f.calls.sent.length, 1);
  assert.equal(f.calls.failed.length, 0);
  assert.ok(!f.calls.logs.some(event => event.state === 'accepted'));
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
  const stale = fixture(); stale.setAcceptance(async () => false);
  await assert.rejects(stale.process(base.id), /requires retry or review/);
  assert.ok(!stale.calls.logs.some(event => event.state === 'accepted'));
  const cancelled = fixture();
  const controller = new globalThis.AbortController(); controller.abort();
  await assert.rejects(cancelled.process(base.id, controller.signal));
  assert.equal(cancelled.calls.sent.length, 0);
});

test('worker validates its private socket, polling policy, pacing and isolated delivery key', () => {
  const env = { DATABASE_URL: 'postgresql://synthetic.invalid/test', PUBLIC_APP_ORIGIN: base.origin,
    MAIL_DELIVERY_KEY: key.toString('base64'), MAIL_POLL_SECONDS: '5', AWS_REGION: 'us-east-2',
    SES_FROM_ADDRESS: 'synthetic@example.invalid', SES_CONFIGURATION_SET: 'synthetic',
    MAIL_WAKE_SOCKET_PATH: '/tmp/isolated-worker.sock', MAIL_WORKER_CONCURRENCY: '2', MAIL_SEND_STARTS_PER_SECOND: '4' };
  const settings = readWorkerSettings(env);
  assert.equal(settings.pollSeconds, 5);
  assert.equal(settings.concurrency, 2);
  assert.equal(settings.sendStartsPerSecond, 4);
  assert.equal(settings.socketPath, '/tmp/isolated-worker.sock');
  assert.throws(() => readWorkerSettings({ ...env, MAIL_POLL_SECONDS: undefined }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_POLL_SECONDS: '0' }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_DELIVERY_KEY: undefined }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_WAKE_SOCKET_PATH: 'relative.sock' }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_WORKER_CONCURRENCY: '1.5' }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_WORKER_CONCURRENCY: '33' }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_SEND_STARTS_PER_SECOND: '0' }));
  assert.throws(() => readWorkerSettings({ ...env, MAIL_SEND_STARTS_PER_SECOND: '101' }));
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
