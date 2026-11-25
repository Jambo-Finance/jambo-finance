import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, createHmac } from 'node:crypto';
import test, { describe } from 'node:test';
import { canonicalOrigin } from '../dist/config.js';
import { decryptCaseReply, decryptProofCode, encryptCaseReply, encryptProofCode, hashCaseReply, readDeliveryKey } from '../dist/crypto.js';
import { armMailWorker, caseReplySourceId, createDeliveryQueue, enqueueCaseReply, enqueueCaseStaffNotice, enqueueGeneralSupportStaffNotice, enqueueStaffPushTest,
  replayDelivery, StaffPushTestRateLimitError } from '../dist/queue.js';
import { renderCaseStaffNotice, renderDeliveryEmail, renderGeneralSupportQueueNotice } from '../dist/render.js';
import { createZeptoMailSender, readZeptoMailSettings, ZeptoMailAcknowledgmentError } from '../dist/transport.js';
import { createZeptoMailFeedbackHandler } from '../dist/zeptomail-feedback.js';

const proofKey = Buffer.alloc(32, 7);
const record = {
  id: '11111111-1111-4111-8111-111111111111', kind: 'proof-code',
  sourceId: '22222222-2222-4222-8222-222222222222', ticketId: '33333333-3333-4333-8333-333333333333',
  requesterUserId: null, requesterGuestId: '44444444-4444-4444-8444-444444444444',
  recipientEmail: 'synthetic@example.invalid', locale: 'en', origin: 'https://example.invalid',
  challengeGeneration: 2, encryptedPayload: null, expiresAt: new Date('2030-01-01T01:00:00Z'),
  state: 'pending', attempts: 0, revision: 1, attemptToken: null, leaseExpiresAt: null, replayCount: 0,
};

const now = new Date('2030-01-01T00:00:00Z'), caseKey = Buffer.alloc(32, 31);
const input = {
  deliveryId: '11111111-1111-4111-8111-111111111111',
  taxFilingCaseId: '22222222-2222-4222-8222-222222222222', messageId: '33333333-3333-4333-8333-333333333333',
  recipientUserId: 'synthetic-client', membershipRevision: 3,
  recipientEmail: 'synthetic+client@example.invalid', locale: 'sw', origin: 'https://example.invalid',
  expiresAt: new Date('2030-01-02T00:00:00Z'),
};
const action = `${input.origin}/${input.locale}/account/tax-filing-cases/${input.taxFilingCaseId}/conversation`;
const rendered = { subject: 'Synthetic public reply', html: `<p>Private public reply &lt;script&gt;</p><a href="${action}">Open</a>`,
  text: `Private public reply <script>\n${action}` };

test('one Staff notice batches ID-only channel jobs, verifies all retained intents, and arms once', async t => {
  const rows = new Map(), jobs = [], sequences = [];
  const controls = { MAIL_WAKE_SOCKET_PATH: undefined, MAIL_WAKE_RELAY_SECRET: Buffer.alloc(32, 9).toString('base64'), PUBLIC_APP_ORIGIN: input.origin };
  const previous = Object.fromEntries(Object.keys(controls).map(name => [name, process.env[name]]));
  for (const [name, value] of Object.entries(controls)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.href, input.origin + '/api/mail-worker/wake');
    assert.equal(options.method, 'POST');
    assert.equal(sequences.at(-1), 'commit-barrier');
    sequences.push('wake');
    return new Response(null, { status: 204 });
  });
  let armed = false;
  const batches = [];
  const db = { async executeSql(sql, values) {
    if (sql.startsWith('WITH inserted_staff_deliveries AS')) {
      const [notice_id, test_request_id, records, queue, retries, notice_scope] = values;
      assert.match(sql, /SELECT id,\$4,jsonb_build_object\('deliveryId',id\)/);
      const destinations = JSON.parse(records);
      batches.push(destinations.length);
      const inserted = destinations.filter(({ id }) => !rows.has(id));
      for (const row of inserted) {
        rows.set(row.id, { ...row, notice_id, test_request_id, notice_scope });
        jobs.push({ id: row.id, queue, retries, data: { deliveryId: row.id } });
      }
      sequences.push('batch');
      return { rows: inserted.map(({ id }) => ({ id })) };
    }
    if (sql.startsWith('SELECT id,notice_id')) {
      sequences.push('verify-retained');
      return { rows: values[0].map(id => rows.get(id)).filter(Boolean) };
    }
    if (sql.startsWith('SELECT 1 FROM staff_notice_delivery')) {
      const [subscription, request] = values;
      const tests = [...rows.values()].filter(row => row.subscription_id === subscription && row.test_request_id);
      return { rows: tests.length && !tests.some(row => row.test_request_id === request) ? [{}] : [] };
    }
    if (sql.startsWith('SELECT CASE')) {
      assert.match(sql, /WHEN current_setting[\s\S]*THEN false[\s\S]*pg_advisory_xact_lock_shared/);
      assert.equal(values.length, 1);
      if (!armed) sequences.push('commit-barrier');
      return { rows: [{ needed: !armed }] };
    }
    if (sql.startsWith('SELECT set_config')) {
      assert.equal(sequences.at(-1), 'wake');
      sequences.push('mark-armed');
      armed = true;
      return { rows: [{}] };
    }
    throw new Error('Unexpected Staff notice fixture query.');
  } };
  const subscriptionId = input.taxFilingCaseId;
  const notice = { noticeId: input.deliveryId, locale: 'en', recipientEmail: input.recipientEmail,
    subscriptions: [{ id: subscriptionId, locale: 'sw' }, ...Array.from({ length: 7 }, (_, index) => ({
      id: `55555555-5555-4555-8555-55555555555${index}`, locale: 'en',
    }))] };
  await enqueueGeneralSupportStaffNotice(db, notice);
  await enqueueGeneralSupportStaffNotice(db, notice);
  assert.equal(jobs.length, 9);
  assert.deepEqual(batches, [9, 9]);
  assert.deepEqual(sequences, ['batch', 'commit-barrier', 'wake', 'mark-armed', 'batch', 'verify-retained']);
  assert.ok(jobs.every(({ id, queue, retries, data }) => queue === 'application-staff-notice' && retries === 2
    && JSON.stringify(data) === JSON.stringify({ deliveryId: id })));
  await assert.rejects(enqueueGeneralSupportStaffNotice(db, { ...notice, recipientEmail: 'changed@example.invalid' }), /correlation conflicts/);
  await assert.rejects(enqueueGeneralSupportStaffNotice(db, { ...notice, subscriptions: [{ id: subscriptionId, locale: 'en' }] }), /correlation conflicts/);
  await enqueueGeneralSupportStaffNotice(db, { ...notice, subscriptions: [...notice.subscriptions, { id: input.messageId, locale: 'sw' }] });
  assert.equal(jobs.length, 10);
  assert.equal(sequences.filter(value => value === 'wake').length, 1);
  const test = { subscriptionId, requestId: input.messageId, locale: 'sw' };
  assert.equal(await enqueueStaffPushTest(db, test), await enqueueStaffPushTest(db, test));
  await assert.rejects(enqueueStaffPushTest(db, { ...test, requestId: input.deliveryId }), StaffPushTestRateLimitError);
  assert.equal(jobs.length, 11);
  const caseNotice = { noticeId: notice.noticeId, recipientEmail: notice.recipientEmail, locale: 'sw' };
  await enqueueCaseStaffNotice(db, caseNotice);
  await enqueueCaseStaffNotice(db, caseNotice);
  assert.equal(jobs.length, 12);
  const caseDelivery = [...rows.values()].find(row => row.notice_scope === 'tax-filing-case');
  assert.ok(caseDelivery);
  assert.equal(caseDelivery.channel, 'email');
  assert.equal(caseDelivery.subscription_id, null);
  assert.notEqual(caseDelivery.id, [...rows.values()].find(row => row.notice_id === notice.noticeId && row.channel === 'email').id);
  await enqueueCaseStaffNotice(db, { ...caseNotice, recipientEmail: null });
  assert.equal(jobs.length, 12);
  await assert.rejects(enqueueCaseStaffNotice(db, { ...caseNotice, recipientEmail: 'changed@example.invalid' }), /correlation conflicts/);
  caseDelivery.notice_scope = 'general-support';
  await assert.rejects(enqueueCaseStaffNotice(db, caseNotice), /correlation conflicts/);
  assert.equal(sequences.filter(value => value === 'wake').length, 1);
});
test('the transaction marker waits for successful wake acknowledgement and retry reacquires the barrier', async t => {
  const environment = { MAIL_WAKE_RELAY_SECRET: Buffer.alloc(32, 9).toString('base64'), PUBLIC_APP_ORIGIN: input.origin };
  const observed = [];
  let acknowledged = false, armed = false;
  t.mock.method(globalThis, 'fetch', async () => {
    assert.equal(observed.at(-1), 'barrier');
    observed.push('signal');
    return new Response(null, { status: acknowledged ? 204 : 503 });
  });
  const db = { async executeSql(sql) {
    if (sql.startsWith('SELECT CASE')) {
      if (!armed) observed.push('barrier');
      return { rows: [{ needed: !armed }] };
    }
    assert.ok(sql.startsWith('SELECT set_config'));
    assert.ok(acknowledged);
    observed.push('mark');
    armed = true;
    return { rows: [{}] };
  } };
  await assert.rejects(armMailWorker(db, environment), /worker unavailable/);
  assert.equal(armed, false);
  acknowledged = true;
  await armMailWorker(db, environment);
  await armMailWorker(db, environment);
  assert.deepEqual(observed, ['barrier', 'signal', 'barrier', 'signal', 'mark']);
});

function context(changes = {}) {
  return { id: input.deliveryId, sourceId: caseReplySourceId(input.messageId, input.recipientUserId),
    taxFilingCaseId: input.taxFilingCaseId, caseMessageId: input.messageId, requesterUserId: input.recipientUserId,
    membershipRevision: input.membershipRevision, casePayloadHash: hashCaseReply(rendered),
    recipientEmail: input.recipientEmail, locale: input.locale, origin: input.origin, expiresAt: input.expiresAt, ...changes };
}
function database() {
  let saved;
  const calls = [];
  return { calls, async executeSql(sql, values) {
    calls.push({ sql, values });
    if (sql.startsWith('INSERT INTO mail_delivery')) {
      if (saved) return { rows: [] };
      saved = { id: values[0], source_id: values[1], requester_user_id: values[2], recipient_email: values[3], locale: values[4],
        origin: values[5], tax_filing_case_id: values[6], case_message_id: values[7], membership_revision: values[8],
        case_payload_hash: values[9], encrypted_payload: values[10], expires_at: values[11] };
      return { rows: [{ id: saved.id }] };
    }
    if (sql.includes('FROM mail_delivery')) return { rows: saved ? [saved] : [] };
    return { rows: [{ id: values[0] }] };
  } };
}

describe('Payload and configuration', () => {
  test('proof ciphertext is randomized and authenticates ticket, contact, generation and expiry', () => {
    const encrypted = encryptProofCode('123456', record, proofKey);
    assert.notEqual(encrypted, encryptProofCode('123456', record, proofKey));
    assert.equal(decryptProofCode(encrypted, record, proofKey), '123456');
    assert.ok(!encrypted.includes('123456'));
    for (const changed of [ { sourceId: record.id }, { ticketId: record.id }, { requesterGuestId: record.id },
      { recipientEmail: 'other@example.invalid' }, { challengeGeneration: 3 }, { expiresAt: new Date('2030-01-01T02:00:00Z') } ]) {
      assert.throws(() => decryptProofCode(encrypted, { ...record, ...changed }, proofKey));
    }
    assert.throws(() => decryptProofCode(encrypted, record, Buffer.alloc(32, 8)));
  });

  test('delivery key and configured origin reject ambiguous configuration', () => {
    assert.deepEqual(readDeliveryKey(proofKey.toString('base64')), proofKey);
    for (const value of [undefined, '', 'short', proofKey.toString('base64').slice(0, -1)]) assert.throws(() => readDeliveryKey(value));
    assert.equal(canonicalOrigin('https://example.invalid'), 'https://example.invalid');
    assert.equal(canonicalOrigin('http://localhost:3111'), 'http://localhost:3111');
    for (const value of ['https://example.invalid/', 'https://x:y@example.invalid', 'http://example.invalid', 'http://localhost']) assert.throws(() => canonicalOrigin(value));
  });

  test('case payload roundtrip retains exact Unicode body and portal CTA with no plaintext cipher', () => {
    const payload = { ...rendered, text: `Jibu\n👩🏾‍💻 evidence\n${action}` }, binding = context({ casePayloadHash: hashCaseReply(payload) });
    const cipher = encryptCaseReply(payload, binding, caseKey);
    assert.ok(!cipher.includes('Jibu'));
    assert.deepEqual(decryptCaseReply(cipher, binding, caseKey), payload);
  });

  test('every case/recipient/generation/address/locale/origin/expiry correlation authenticates the payload', () => {
    const binding = context(), cipher = encryptCaseReply(rendered, binding, caseKey);
    for (const [field, value] of Object.entries({ id: '44444444-4444-4444-8444-444444444444', sourceId: 'different',
      taxFilingCaseId: '55555555-5555-4555-8555-555555555555', caseMessageId: '66666666-6666-4666-8666-666666666666',
      requesterUserId: 'another-client', membershipRevision: 4, recipientEmail: 'another@example.invalid', locale: 'en',
      origin: 'https://different.invalid', expiresAt: new Date('2030-01-03T00:00:00Z'), casePayloadHash: '1'.repeat(64) })) {
      assert.throws(() => decryptCaseReply(cipher, { ...binding, [field]: value }, caseKey), field);
    }
    assert.throws(() => decryptCaseReply(cipher, binding, Buffer.alloc(32, 32)));
  });

  test('case validation enforces exact CTA, plain subject and bounded complete content without truncation', () => {
    for (const payload of [{ ...rendered, subject: 'header\ninjection' }, { ...rendered, html: '<p>Missing portal link</p>' },
      { ...rendered, text: 'Missing portal link' }, { ...rendered, text: 'a'.repeat(524288) + action },
      { ...rendered, text: '\ud800' + action }, { ...rendered, text: '\u0000' + action }]) {
      assert.throws(() => encryptCaseReply(payload, context({ casePayloadHash: hashCaseReply(payload) }), caseKey));
    }
    const body = '<'.repeat(32768), payload = { subject: 'Full body', html: `<p>${'&lt;'.repeat(32768)}</p>${action}`, text: `${body}\n${action}` };
    const binding = context({ casePayloadHash: hashCaseReply(payload) });
    assert.equal(decryptCaseReply(encryptCaseReply(payload, binding, caseKey), binding, caseKey).text, payload.text);
  });

  test('new case ciphertext cannot be decrypted as a proof code, whose existing format remains exact', () => {
    const proof = { id: input.deliveryId, sourceId: input.messageId, ticketId: input.taxFilingCaseId,
      requesterGuestId: '77777777-7777-4777-8777-777777777777', challengeGeneration: 1,
      recipientEmail: input.recipientEmail, expiresAt: input.expiresAt };
    const cipher = encryptProofCode('123456', proof, caseKey);
    assert.equal(decryptProofCode(cipher, proof, caseKey), '123456');
    assert.throws(() => decryptProofCode(encryptCaseReply(rendered, context(), caseKey), proof, caseKey));
    assert.throws(() => decryptCaseReply(cipher, context(), caseKey));
  });

  test('complete maximum-size quote, backslash and control-containing bodies fit without truncation', () => {
    const bodies = ['"'.repeat(32768), ('"' + String.fromCharCode(92) + '\n\t').repeat(8192)];
    for (const body of bodies) {
      assert.equal(Buffer.byteLength(body, 'utf8'), 32768);
      const escaped = body.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
      const payload = { subject: 'Full maximum-size public reply', html: `<style>${'/* shell */'.repeat(2000)}</style><p>${escaped}</p><a href="${action}">Open</a>`, text: `${body}\n${action}` };
      const binding = context({ casePayloadHash: hashCaseReply(payload) });
      const cipher = encryptCaseReply(payload, binding, caseKey);
      const opened = decryptCaseReply(cipher, binding, caseKey);
      assert.deepEqual(opened, payload);
      assert.ok(opened.text.startsWith(body));
      assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') <= 524288);
      assert.ok(Buffer.byteLength(cipher, 'utf8') <= 786432);
      if (body === bodies[0]) assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') > 262144, 'regression must exceed the earlier 256KiB cap');
    }
  });
});

describe('Queue and reviewed replay', () => {
  test('atomic producer places only delivery IDs in immediate and delayed pg-boss jobs', async () => {
    const calls = [];
    const db = { async executeSql(sql, values) { calls.push({ sql, values }); return { rows: [{ id: values[0] }] }; } };
    const queue = createDeliveryQueue({ deliveryKey: proofKey });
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

  test('case enqueue uses caller transaction, encrypted payload and delivery-ID-only send/expiry jobs', async () => {
    const db = database();
    assert.equal(await enqueueCaseReply(db, { ...input, rendered }, { deliveryKey: caseKey, now: () => now }), input.deliveryId);
    const insert = db.calls[0];
    assert.ok(insert.sql.includes('case_message_id'));
    assert.ok(insert.values[10].startsWith('case-v1.'));
    assert.ok(!insert.values[10].includes('Private public reply'));
    const jobs = db.calls.filter(call => call.sql.includes('INSERT INTO application_jobs.job'));
    assert.equal(jobs.length, 2);
    for (const job of jobs) {
      assert.deepEqual(JSON.parse(job.values[2]), { deliveryId: input.deliveryId });
      assert.ok(!JSON.stringify(job.values).includes(input.recipientEmail));
      assert.ok(!JSON.stringify(job.values).includes('Private public reply'));
    }
    assert.equal(jobs[1].values[4], input.expiresAt);
  });

  test('exact case retry retains one recipient intent even with a fresh proposed delivery UUID', async () => {
    const db = database(), dependencies = { deliveryKey: caseKey, now: () => now };
    await enqueueCaseReply(db, { ...input, rendered }, dependencies);
    assert.equal(await enqueueCaseReply(db, { ...input, rendered, deliveryId: '88888888-8888-4888-8888-888888888888' }, dependencies), input.deliveryId);
    assert.equal(db.calls.filter(call => call.sql.includes('INSERT INTO application_jobs.job')).length, 2);
    await assert.rejects(enqueueCaseReply(db, { ...input, rendered, membershipRevision: 4 }, dependencies), /correlation conflicts/);
    await assert.rejects(enqueueCaseReply(db, { ...input, rendered: { ...rendered, subject: 'Changed' } }, dependencies), /correlation conflicts/);
  });

  test('case source identity separates participants and does not depend on a later grant generation', () => {
    assert.equal(caseReplySourceId(input.messageId, input.recipientUserId), context().sourceId);
    assert.notEqual(caseReplySourceId(input.messageId, input.recipientUserId), caseReplySourceId(input.messageId, 'other-client'));
  });

  test('new case inputs reject trailing terminators, non-v4 IDs and expiry outside the bounded retention window', async () => {
    for (const update of [{ messageId: input.messageId + '\n' }, { taxFilingCaseId: input.taxFilingCaseId + '\r' },
      { deliveryId: '11111111-1111-3111-8111-111111111111' }, { recipientUserId: 'client\n' },
      { membershipRevision: 0 }, { expiresAt: now }, { expiresAt: new Date(now.getTime() + 604800001) }]) {
      await assert.rejects(enqueueCaseReply(database(), { ...input, rendered, ...update }, { deliveryKey: caseKey, now: () => now }));
    }
  });

  test('reviewed case replay checks only unpurged metadata and expiry, never selects ciphertext', async () => {
    const calls = [];
    const db = { async executeSql(sql, values) { calls.push({ sql, values });
      return { rows: sql.startsWith('UPDATE mail_delivery') ? [{ replay_count: 1 }] : [{ id: values[0] }] };
    } };
    await replayDelivery(db, { deliveryId: input.deliveryId, expectedRevision: 3,
      reviewId: '99999999-9999-4999-8999-999999999999', acknowledgeDuplicateRisk: true });
    assert.ok(calls[0].sql.includes('payload_purged_at IS NULL AND expires_at>clock_timestamp()'));
    assert.ok(!calls[0].sql.includes('encrypted_payload'));
    assert.ok(calls[0].sql.includes("kind!='proof-code'"));
    assert.equal(calls.filter(call => call.sql.includes('INSERT INTO application_jobs.job')).length, 1);
  });

  test('Case cleanup job is excluded by its exact deterministic ID from reviewed replay send predicates', async () => {
    const enqueue = database(), deliveryId = 'abcdefab-1111-4111-8111-111111111111';
    await enqueueCaseReply(enqueue, { ...input, deliveryId, rendered }, { deliveryKey: caseKey, now: () => now });
    const cleanup = enqueue.calls.filter(call => call.sql.includes('INSERT INTO application_jobs.job'))[1].values[0];
    const calls = [];
    const db = { async executeSql(sql, values) { calls.push({ sql, values });
      return { rows: sql.startsWith('UPDATE mail_delivery') ? [{ replay_count: 1 }] : [{ id: values[0] }] };
    } };
    await replayDelivery(db, { deliveryId: deliveryId.toUpperCase(), expectedRevision: 3,
      reviewId: '99999999-9999-4999-8999-999999999999', acknowledgeDuplicateRisk: true });
    assert.equal(calls[0].values[3], cleanup);
    assert.equal(calls[0].sql.split("mail_delivery.kind!='case-reply' OR j.id<>$4::uuid").length - 1, 2);
    assert.ok(!calls[0].sql.includes('start_after'));
    assert.ok(calls[0].sql.includes("j.state='failed'"));
    assert.ok(calls[0].sql.includes("j.state='completed' AND j.output->>'reason'=$5"));
    assert.ok(calls[0].sql.includes("mail_delivery.last_failure_code='transport-failed'"));
    assert.equal(calls[0].values[4], 'provider-acceptance-uncertain');
    assert.ok(calls[0].sql.includes("j.state IN ('created','retry','active')"));
  });
});

describe('ZeptoMail transport', () => {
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

  test('ZeptoMail applies a per-message From without changing the default sender or Reply-To', async () => {
    const settings = readZeptoMailSettings(zeptoEnvironment);
    const requests = [];
    const sender = createZeptoMailSender(settings, async (_, request) => {
      requests.push(JSON.parse(request.body));
      return Response.json({ data: [{ code: 'EM_104' }], request_id: 'req-synthetic' });
    });
    const fromAddress = 'support@jambofinance.com';
    await sender({ ...syntheticMail, fromAddress });
    await sender(syntheticMail);
    assert.deepEqual(requests.map(request => request.from), [{ address: fromAddress }, { address: settings.fromAddress }]);
    assert.deepEqual(requests.map(request => request.reply_to), [[{ address: settings.replyToAddress }], [{ address: settings.replyToAddress }]]);
  });

  test('ZeptoMail rejects an invalid per-message From before submitting', async () => {
    let requests = 0;
    const sender = createZeptoMailSender(readZeptoMailSettings(zeptoEnvironment), async () => {
      requests++;
      return Response.json({ data: [{ code: 'EM_104' }], request_id: 'req-synthetic' });
    });
    for (const fromAddress of ['', 'one@example.invalid,two@example.invalid',
      'one@example.invalid\r\nBcc: two@example.invalid', ['one@example.invalid'], null]) {
      await assert.rejects(sender({ ...syntheticMail, fromAddress }), /From.*sender address/i);
    }
    assert.equal(requests, 0);
  });

  test('Case reference headers bind to the exact delivery and reject mismatches before submission', async () => {
    const requests = [];
    const sender = createZeptoMailSender(readZeptoMailSettings(zeptoEnvironment), async (_, request) => {
      requests.push(JSON.parse(request.body));
      return Response.json({ data: [{ code: 'EM_104' }], request_id: 'req-synthetic' });
    });
    await sender({ ...syntheticMail, caseDeliveryId: syntheticMail.clientReference });
    assert.deepEqual(requests[0].mime_headers, { 'X-Jambo-Finance-Delivery-ID': syntheticMail.clientReference });
    await sender(syntheticMail);
    assert.equal(Object.hasOwn(requests[1], 'mime_headers'), false);
    for (const caseDeliveryId of [null, '', 'not-a-uuid', '55555555-5555-4555-8555-555555555555',
      `${syntheticMail.clientReference}\r\nBcc: other@example.invalid`]) {
      await assert.rejects(sender({ ...syntheticMail, caseDeliveryId }));
    }
    await assert.rejects(sender({ ...syntheticMail, clientReference: undefined, caseDeliveryId: syntheticMail.clientReference }));
    assert.equal(requests.length, 2);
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
    for (const [response, reason, error] of [
      [new Response('synthetic-private-marker', { status: 429 }), 'http-status', /HTTP 429/],
      [new Response('synthetic-private-marker'), 'unreadable-acknowledgment', /unreadable receipt/],
      [Response.json({ data: [{ code: 'EM_104' }], request_id: 'req-synthetic', padding: 'x'.repeat(16_384) }), 'unreadable-acknowledgment', /unreadable receipt/],
      [Response.json({ data: [{ code: 'EM_104' }] }), 'invalid-acknowledgment', /valid acceptance receipt/],
      [Response.json({ data: [{ code: 'EM_104' }], request_id: 'synthetic-private-marker\n' }), 'invalid-acknowledgment', /valid acceptance receipt/],
      [Response.json({ data: [{ code: 'EM_105' }], request_id: 'req-synthetic' }), 'invalid-acknowledgment', /valid acceptance receipt/],
    ]) {
      let calls = 0;
      const sender = createZeptoMailSender(readZeptoMailSettings(zeptoEnvironment), async () => { calls++; return response; });
      await assert.rejects(sender(syntheticMail), failure => {
        assert.ok(failure instanceof ZeptoMailAcknowledgmentError);
        assert.equal(failure.reason, reason);
        assert.equal(failure.httpStatus, response.status);
        assert.match(failure.message, error);
        assert.doesNotMatch(String(failure) + JSON.stringify(failure), /synthetic-private-marker/);
        assert.equal(failure.cause, undefined);
        return true;
      });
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
    await assert.rejects(attempt, {
      message: 'ZeptoMail request did not return a confirmation.', reason: 'http-request', httpStatus: undefined,
    });
    assert.equal(calls, 1);
  });
});

describe('ZeptoMail feedback', () => {
  const nowMs = now.getTime();
  const agentKey = '2d6f.synthetic.feedback-agent';
  const signingSecret = 'synthetic-feedback-signing-key';
  const webhookRequestId = '2d6f.synthetic.w1.feedback-transaction';
  const providerRequestId = '2d6f.synthetic.m1.feedback-message';
  const recipient = 'synthetic+delivery@example.invalid';
  const otherRecipient = 'other@example.invalid';
  const privateMarker = 'synthetic-private-marker';

  function bounce(kind = 'hardbounce', bouncedRecipient = recipient) {
    return {
      event_name: [kind],
      event_message: [{
        email_info: {
          object: 'email', client_reference: record.id, subject: `${privateMarker} + Imefika 😊`,
          to: [recipient, otherRecipient].map(address => ({ email_address: { address } })),
        },
        event_data: [{ object: kind, details: [{
          reason: 'bad-mailbox', bounced_recipient: bouncedRecipient,
          time: now.toISOString(), diagnostic_message: privateMarker,
        }] }],
        request_id: providerRequestId,
      }],
      mailagent_key: agentKey,
      webhook_request_id: webhookRequestId,
    };
  }

  function signature(payload, timestamp = nowMs) {
    const digest = createHmac('sha256', signingSecret).update(payload, 'utf8').digest('base64');
    return `ts=${timestamp};s=${encodeURIComponent(digest)};s-algorithm=HmacSHA256`;
  }

  function feedbackRequest(payload, {
    timestamp = nowMs,
    producerSignature = signature(payload, timestamp),
    body = new URLSearchParams({ event: payload }).toString(),
    contentType = 'application/x-www-form-urlencoded',
    method = 'POST',
  } = {}) {
    const headers = { 'Content-Type': contentType };
    if (producerSignature !== null) headers['producer-signature'] = producerSignature;
    return new Request(`${record.origin}/api/mail-feedback/zeptomail`, {
      method, headers, ...(method === 'GET' ? {} : { body }),
    });
  }

  function receiver(sink = async () => {}) {
    return createZeptoMailFeedbackHandler({ agentKey, signingSecret }, sink, () => nowMs);
  }

  test('verifies a percent-encoded form and passes only the affected recipient to the sink', async () => {
    const batches = [];
    const receive = receiver(async batch => { batches.push(batch); });
    for (const [kind, expected] of [['hardbounce', 'hard-bounce'], ['softbounce', 'soft-bounce']]) {
      const payload = JSON.stringify(bounce(kind));
      const response = await receive(feedbackRequest(payload, {
        body: kind === 'hardbounce' ? `event=${encodeURIComponent(payload)}`
          : new URLSearchParams({ event: payload }).toString(),
      }));
      assert.equal(response.status, 200);
      assert.deepEqual(batches.at(-1), {
        agentKey, webhookRequestId, payloadSha256: createHash('sha256').update(payload).digest('hex'),
        events: [{ kind: expected, providerRequestId, clientReference: record.id, recipient }],
      });
      assert.doesNotMatch(await response.text(), /synthetic-private-marker|@example\.invalid/);
    }
  });

  test('treats the complaint as a review event without trusting addresses or a client reference', async () => {
    const payload = bounce('fbl_complaint');
    const [message] = payload.event_message;
    message.email_info.object = 'fbl_complaint';
    message.event_data = [{ object: 'fbl_complaint', details: [{
      fblFrom: recipient, to: [recipient, otherRecipient], ip: '192.0.2.17',
    }] }];
    const events = [];
    const response = await receiver(async batch => { events.push(...batch.events); })(feedbackRequest(JSON.stringify(payload)));
    assert.equal(response.status, 200);
    assert.deepEqual(events, [{ kind: 'complaint-review', providerRequestId, clientReference: null, recipient: null }]);
  });

  test('rejects mismatched bounce recipients and ambiguous or malformed event forms', async () => {
    const payload = JSON.stringify(bounce());
    const mixedRecipients = bounce();
    const [message] = mixedRecipients.event_message;
    message.event_data[0].details.push({ ...message.event_data[0].details[0], bounced_recipient: 'unlisted@example.invalid' });
    const requests = [
      feedbackRequest(JSON.stringify(mixedRecipients)),
      feedbackRequest(JSON.stringify({ ...bounce(), event_name: ['email_open'] })),
      feedbackRequest('{broken'),
      feedbackRequest(payload, { body: `event=${encodeURIComponent(payload)}&event=${encodeURIComponent(payload)}` }),
      feedbackRequest(payload, { body: 'event=%FF' }),
    ];
    let calls = 0;
    const receive = receiver(async () => { calls++; });
    for (const request of requests) assert.equal((await receive(request)).status, 400);
    assert.equal(calls, 0);
  });

  test('rejects unsigned, forged, wrongly scoped, stale, future, or ambiguous deliveries', async () => {
    const payload = JSON.stringify(bounce());
    const forgedPayload = payload.replace(privateMarker, 'synthetic-forged-marker');
    const signed = signature(payload);
    const requests = [
      feedbackRequest(payload, { producerSignature: null }),
      feedbackRequest(forgedPayload, { producerSignature: signed }),
      feedbackRequest(payload, { producerSignature: `${signed};ts=${nowMs}` }),
      feedbackRequest(payload, { timestamp: nowMs - 300_001 }),
      feedbackRequest(payload, { timestamp: nowMs + 300_001 }),
      feedbackRequest(JSON.stringify({ ...bounce(), mailagent_key: 'other-feedback-agent' })),
    ];
    let calls = 0;
    const receive = receiver(async () => { calls++; });
    for (const request of requests) assert.equal((await receive(request)).status, 401);
    assert.equal(calls, 0);
  });

  test('enforces the HTTP shape and rejects an oversized streamed form', async () => {
    const payload = JSON.stringify(bounce());
    const overLimit = new TextEncoder().encode('event=' + 'a'.repeat(65_536));
    const body = new ReadableStream({ start(controller) { controller.enqueue(overLimit); controller.close(); } });
    const oversized = new Request(`${record.origin}/api/mail-feedback/zeptomail`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'producer-signature': signature(payload) },
      body, duplex: 'half',
    });
    const receive = receiver(async () => assert.fail('Invalid requests must not reach the sink.'));
    for (const [request, status] of [
      [feedbackRequest(payload, { method: 'GET' }), 405],
      [feedbackRequest(payload, { contentType: 'application/json' }), 415],
      [oversized, 413],
    ]) assert.equal((await receive(request)).status, status);
  });

  test('waits for a successful sink and fingerprints repeat deliveries without the transport timestamp', { timeout: 2000 }, async () => {
    const payload = JSON.stringify(bounce());
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const batches = [];
    const receive = receiver(async batch => {
      batches.push(batch);
      entered.resolve();
      await release.promise;
    });
    let acknowledged = false;
    const pending = receive(feedbackRequest(payload)).then(response => { acknowledged = true; return response; });
    await entered.promise;
    assert.equal(acknowledged, false);
    release.resolve();
    assert.equal((await pending).status, 200);
    assert.equal((await receive(feedbackRequest(payload, { timestamp: nowMs + 1 }))).status, 200);
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[0], batches[1]);

    const response = await receiver(async () => { throw new Error(privateMarker); })(feedbackRequest(payload));
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /synthetic-private-marker/);
  });
});

describe('General Support rendering', () => {
  test('Case Staff alerts use both locales and protected conversation links without private contents', async () => {
    for (const locale of ['en', 'sw']) for (const kind of ['assigned', 'client-reply']) {
      const output = await renderCaseStaffNotice({ locale, kind, origin: record.origin, sentAt: now,
        taxFilingCaseId: input.taxFilingCaseId });
      assert.ok(output.subject.length > 0);
      const url = `${record.origin}/${locale}/staff/work/conversations/${input.taxFilingCaseId}`;
      for (const body of [output.html, output.text]) {
        assert.ok(body.includes(url));
        assert.doesNotMatch(body, /token=|synthetic-client|synthetic\+client|Private public reply|general-support\//);
      }
      if (locale === 'sw') assert.ok(output.text.includes('jalada'));
    }
    await assert.rejects(renderCaseStaffNotice({ locale: 'en', kind: 'claim-approved', origin: record.origin,
      sentAt: now, taxFilingCaseId: input.taxFilingCaseId }), /Unsupported/);
  });
  test('shared queue email directs both locales to the request without promising self-assignment', async () => {
    const intros = {
      en: 'A new request was added to General Support. Open it in Staff Workspace to see its status and what you can do next.',
      sw: 'Kuna ombi jipya la msaada wa jumla. Lifungue kwenye sehemu ya kazi ya wafanyakazi ili uone hali yake na hatua unazoweza kuchukua.',
    };
    for (const [locale, intro] of Object.entries(intros)) {
      const { html, text } = await renderGeneralSupportQueueNotice({ locale, origin: record.origin, sentAt: now, ticketId: record.ticketId });
      const actionUrl = `${record.origin}/${locale}/staff/work/general-support/${record.ticketId}`;
      for (const output of [html, text]) {
        assert.ok(output.includes(intro), locale);
        assert.ok(output.includes(actionUrl), locale);
      }
    }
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
});
