import { Buffer } from 'node:buffer';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSesSender, readSesSettings } from '../dist/transport.js';
import { encryptProofCode, decryptProofCode, readDeliveryKey } from '../dist/crypto.js';
import { canonicalOrigin } from '../dist/config.js';
import { createDeliveryQueue } from '../dist/queue.js';
import { renderDeliveryEmail } from '../dist/render.js';

const key = Buffer.alloc(32, 7);
const record = {
  id: '11111111-1111-4111-8111-111111111111', kind: 'proof-code',
  sourceId: '22222222-2222-4222-8222-222222222222', ticketId: '33333333-3333-4333-8333-333333333333',
  requesterUserId: null, requesterGuestId: '44444444-4444-4444-8444-444444444444',
  recipientEmail: 'synthetic@example.invalid', locale: 'en', origin: 'https://example.invalid',
  challengeGeneration: 2, encryptedPayload: null, expiresAt: new Date('2030-01-01T01:00:00Z'),
  state: 'pending', attempts: 0, revision: 1, attemptToken: null, leaseExpiresAt: null, replayCount: 0,
};

test('proof ciphertext is randomized and authenticates ticket, contact, generation and expiry', () => {
  const encrypted = encryptProofCode('123456', record, key);
  assert.notEqual(encrypted, encryptProofCode('123456', record, key));
  assert.equal(decryptProofCode(encrypted, record, key), '123456');
  assert.ok(!encrypted.includes('123456'));
  for (const changed of [ { sourceId: record.id }, { ticketId: record.id }, { requesterGuestId: record.id },
    { recipientEmail: 'other@example.invalid' }, { challengeGeneration: 3 }, { expiresAt: new Date('2030-01-01T02:00:00Z') } ]) {
    assert.throws(() => decryptProofCode(encrypted, { ...record, ...changed }, key));
  }
  assert.throws(() => decryptProofCode(encrypted, record, Buffer.alloc(32, 8)));
});

test('delivery key and configured origin reject ambiguous configuration', () => {
  assert.deepEqual(readDeliveryKey(key.toString('base64')), key);
  for (const value of [undefined, '', 'short', key.toString('base64').slice(0, -1)]) assert.throws(() => readDeliveryKey(value));
  assert.equal(canonicalOrigin('https://example.invalid'), 'https://example.invalid');
  assert.equal(canonicalOrigin('http://localhost:3111'), 'http://localhost:3111');
  for (const value of ['https://example.invalid/', 'https://x:y@example.invalid', 'http://example.invalid', 'http://localhost']) assert.throws(() => canonicalOrigin(value));
});

test('portable SES transport preserves independent From, human Reply-To, feedback and disabled tracking', async () => {
  const settings = readSesSettings({ AWS_REGION: ' us-east-2 ', SES_FROM_ADDRESS: ' app@example.invalid ',
    SES_CONFIGURATION_SET: ' synthetic ', SES_REPLY_TO_ADDRESS: ' replies@example.invalid ', SES_FEEDBACK_ADDRESS: ' feedback@example.invalid ' });
  let actual;
  const sender = createSesSender(settings, { async send(command) { actual = command.input; return { MessageId: 'synthetic-submission' }; } });
  assert.equal(await sender({ to: record.recipientEmail, subject: 'Synthetic', text: 'Text', html: '<p>Text</p>' }), 'synthetic-submission');
  assert.equal(actual.FromEmailAddress, 'app@example.invalid');
  assert.deepEqual(actual.ReplyToAddresses, ['replies@example.invalid']);
  assert.equal(actual.FeedbackForwardingEmailAddress, 'feedback@example.invalid');
  assert.deepEqual(actual.ConfigurationOverrides.Tracking, { OpenTrackingEnabled: 'DISABLED', ClickTrackingEnabled: 'DISABLED' });
  assert.equal(actual.Content.Simple.Body.Text.Data, 'Text');
  assert.throws(() => readSesSettings({}), /AWS_REGION/);
});

test('atomic producer places only delivery IDs in immediate and delayed pg-boss jobs', async () => {
  const calls = [];
  const db = { async executeSql(sql, values) { calls.push({ sql, values }); return { rows: [{ id: values[0] }] }; } };
  const queue = createDeliveryQueue({ deliveryKey: key });
  await queue.enqueueProofCode(db, { deliveryId: record.id, challengeId: record.sourceId,
    ticketId: record.ticketId, guestId: record.requesterGuestId, generation: 2, recipientEmail: record.recipientEmail,
    locale: 'en', origin: record.origin, expiresAt: record.expiresAt, code: '123456' });
  const jobs = calls.filter(call => call.sql.includes('INSERT INTO application_jobs.job'));
  assert.equal(jobs.length, 2);
  assert.match(jobs[0].sql, /start_after,priority\)/);
  assert.doesNotMatch(jobs[1].sql, /start_after,priority\)/);
  assert.notEqual(jobs[0].values[0], jobs[1].values[0]);
  for (const job of jobs) {
    assert.deepEqual(JSON.parse(job.values[2]), { deliveryId: record.id });
    assert.ok(!JSON.stringify(job.values).includes('123456'));
    assert.ok(!JSON.stringify(job.values).includes(record.recipientEmail));
  }
  assert.equal(jobs[1].values[4], record.expiresAt);
  assert.ok(calls[0].values.some(value => typeof value === 'string' && value.startsWith('v1.')));
});

test('both locale templates keep proof code separate from ticket-only notification links', async () => {
  for (const locale of ['en', 'sw']) {
    const code = await renderDeliveryEmail({ ...record, locale }, new Date('2030-01-01T00:00:00Z'), '123456');
    assert.ok(code.html.includes('123456'));
    assert.ok(!code.html.includes('/account/support/'));
    assert.ok(!code.html.includes('/support/33333333'));
    for (const kind of ['received', 'staff-reply', 'resolved']) {
      for (const requesterUserId of [null, 'synthetic-user']) {
        const notice = await renderDeliveryEmail({ ...record, locale, kind, requesterUserId,
          requesterGuestId: requesterUserId ? null : record.requesterGuestId }, new Date('2030-01-01T00:00:00Z'));
        const route = requesterUserId ? `/${locale}/account/support/` : `/${locale}/support/`;
        assert.ok(notice.html.includes(`${route}${record.ticketId}`));
        assert.ok(!notice.html.includes(record.recipientEmail));
        assert.ok(!notice.html.includes('123456'));
        assert.ok(!notice.html.includes('token='));
      }
    }
  }
});
