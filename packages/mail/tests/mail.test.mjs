import { Buffer } from 'node:buffer';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createZeptoMailSender, readZeptoMailSettings } from '../dist/transport.js';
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

const zeptoEnvironment = {
  ZEPTOMAIL_API_URL: ' https://cpaas.zoho.com/v1.1/email ',
  ZEPTOMAIL_SEND_TOKEN: ' synthetic-key ',
  ZEPTOMAIL_FROM_ADDRESS: ' app@example.invalid ',
  ZEPTOMAIL_REPLY_TO_ADDRESS: ' accounts@jambofinance.com ',
};
const syntheticMail = {
  to: record.recipientEmail, subject: 'Ujumbe wa majaribio', text: 'Asante kwa kujibu.',
  html: '<p>Asante kwa kujibu.</p>', clientReference: record.id,
};

test('ZeptoMail sends one message with the configured Lark Reply-To and tracking off', async () => {
  const sender = createZeptoMailSender(readZeptoMailSettings(zeptoEnvironment), async (url, request) => {
    assert.equal(url, 'https://cpaas.zoho.com/v1.1/email');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.equal(request.cache, 'no-store');
    assert.equal(request.headers.Authorization, 'Zoho-enczapikey synthetic-key');
    assert.deepEqual(JSON.parse(request.body), {
      from: { address: 'app@example.invalid' },
      to: [{ email_address: { address: record.recipientEmail } }],
      subject: syntheticMail.subject, textbody: syntheticMail.text, htmlbody: syntheticMail.html,
      reply_to: [{ address: 'accounts@jambofinance.com' }], client_reference: record.id,
      track_opens: false, track_clicks: false,
    });
    return Response.json({ data: [{ code: 'EM_104' }], request_id: 'req-synthetic' });
  });
  assert.equal(await sender(syntheticMail), 'zeptomail:req-synthetic');
});

test('ZeptoMail selects a message Reply-To before the configured default and honors omission', async () => {
  const override = 'support@jambofinance.com';
  const overridden = { replyToAddress: override };
  const settings = readZeptoMailSettings(zeptoEnvironment);
  const scenarios = [
    [settings.replyToAddress, overridden, override],
    [undefined, overridden, override],
    [settings.replyToAddress, { omitReplyTo: true }, undefined],
    [settings.replyToAddress, { ...overridden, omitReplyTo: true }, undefined],
    [undefined, {}, undefined],
  ];
  for (const [replyToAddress, message, expected] of scenarios) {
    let payload;
    const sender = createZeptoMailSender({ ...settings, replyToAddress }, async (_, request) => {
      payload = JSON.parse(request.body);
      return Response.json({ data: [{ code: 'EM_104' }], request_id: 'req-synthetic' });
    });
    assert.equal(await sender({ ...syntheticMail, ...message }), 'zeptomail:req-synthetic');
    if (expected) assert.deepEqual(payload.reply_to, [{ address: expected }]);
    else assert.equal(Object.hasOwn(payload, 'reply_to'), false);
  }
});

test('ZeptoMail rejects an invalid per-message Reply-To before submitting', async () => {
  let requests = 0;
  const sender = createZeptoMailSender(readZeptoMailSettings(zeptoEnvironment), async () => {
    requests++;
    return Response.json({ data: [{ code: 'EM_104' }], request_id: 'req-synthetic' });
  });
  for (const replyToAddress of ['', 'one@example.invalid,two@example.invalid',
    'one@example.invalid\r\nBcc: two@example.invalid', ['one@example.invalid']]) {
    await assert.rejects(sender({ ...syntheticMail, replyToAddress }), {
      message: 'Email Reply-To must contain one mailbox address.',
    });
  }
  assert.equal(requests, 0);
});

test('ZeptoMail settings reject an unapproved endpoint, malformed token or multiple mailboxes', () => {
  for (const value of ['https://cpaas.zoho.com.example.invalid/v1.1/email', 'http://cpaas.zoho.com/v1.1/email',
    'https://cpaas.zoho.com/v1.1/email?test=1', 'https://private@cpaas.zoho.com/v1.1/email', undefined]) {
    assert.throws(() => readZeptoMailSettings({ ...zeptoEnvironment, ZEPTOMAIL_API_URL: value }), /ZEPTOMAIL_API_URL/);
  }
  for (const [name, value] of [['ZEPTOMAIL_SEND_TOKEN', 'Zoho-enczapikey synthetic-key'],
    ['ZEPTOMAIL_FROM_ADDRESS', 'sender\0@example.invalid'],
    ['ZEPTOMAIL_REPLY_TO_ADDRESS', 'one@example.invalid,two@example.invalid']]) {
    assert.throws(() => readZeptoMailSettings({ ...zeptoEnvironment, [name]: value }), new RegExp(name));
  }
  assert.equal(readZeptoMailSettings({ ...zeptoEnvironment, ZEPTOMAIL_API_URL: 'https://cpaas.zoho.eu/v1.1/email' }).apiUrl,
    'https://cpaas.zoho.eu/v1.1/email');
});

test('ZeptoMail rejects failed, oversized and malformed receipts without retrying or leaking the body', async () => {
  for (const [response, error] of [
    [new Response('synthetic-private-marker', { status: 429 }), /HTTP 429/],
    [new Response('synthetic-private-marker'), /unreadable receipt/],
    [Response.json({ data: [{ code: 'EM_104' }], request_id: 'req-synthetic', padding: 'x'.repeat(16_384) }), /unreadable receipt/],
    [Response.json({ data: [{ code: 'EM_104' }] }), /valid acceptance receipt/],
    [Response.json({ data: [{ code: 'EM_104' }], request_id: 'synthetic-private-marker\n' }), /valid acceptance receipt/],
    [Response.json({ data: [{ code: 'EM_105' }], request_id: 'req-synthetic' }), /valid acceptance receipt/],
  ]) {
    let calls = 0;
    const sender = createZeptoMailSender(readZeptoMailSettings(zeptoEnvironment), async () => { calls++; return response; });
    await assert.rejects(sender(syntheticMail), failure => error.test(failure.message) && !String(failure).includes('synthetic-private-marker'));
    assert.equal(calls, 1);
  }
});

test('ZeptoMail honors cancellation before submission and while awaiting confirmation', async () => {
  let calls = 0;
  const sender = createZeptoMailSender(readZeptoMailSettings(zeptoEnvironment), async (_, { signal }) => {
    calls++;
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  await assert.rejects(sender(syntheticMail, AbortSignal.abort()), /did not return a confirmation/);
  assert.equal(calls, 0);
  const controller = new AbortController();
  const attempt = sender(syntheticMail, controller.signal);
  controller.abort(new Error('synthetic-private-marker'));
  await assert.rejects(attempt, { message: 'ZeptoMail request did not return a confirmation.' });
  assert.equal(calls, 1);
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
