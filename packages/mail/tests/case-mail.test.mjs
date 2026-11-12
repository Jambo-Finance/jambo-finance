import test from 'node:test';
import assert from 'node:assert/strict';
import { encryptCaseReply, decryptCaseReply, hashCaseReply, encryptProofCode, decryptProofCode } from '../dist/crypto.js';
import { enqueueCaseReply, caseReplySourceId, replayDelivery } from '../dist/queue.js';

const now = new Date('2030-01-01T00:00:00Z'), key = Buffer.alloc(32, 31);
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

test('case payload roundtrip retains exact Unicode body and portal CTA with no plaintext cipher', () => {
  const payload = { ...rendered, text: `Jibu\n👩🏾‍💻 evidence\n${action}` }, binding = context({ casePayloadHash: hashCaseReply(payload) });
  const cipher = encryptCaseReply(payload, binding, key);
  assert.ok(!cipher.includes('Jibu'));
  assert.deepEqual(decryptCaseReply(cipher, binding, key), payload);
});

test('every case/recipient/generation/address/locale/origin/expiry correlation authenticates the payload', () => {
  const binding = context(), cipher = encryptCaseReply(rendered, binding, key);
  for (const [field, value] of Object.entries({ id: '44444444-4444-4444-8444-444444444444', sourceId: 'different',
    taxFilingCaseId: '55555555-5555-4555-8555-555555555555', caseMessageId: '66666666-6666-4666-8666-666666666666',
    requesterUserId: 'another-client', membershipRevision: 4, recipientEmail: 'another@example.invalid', locale: 'en',
    origin: 'https://different.invalid', expiresAt: new Date('2030-01-03T00:00:00Z'), casePayloadHash: '1'.repeat(64) })) {
    assert.throws(() => decryptCaseReply(cipher, { ...binding, [field]: value }, key), field);
  }
  assert.throws(() => decryptCaseReply(cipher, binding, Buffer.alloc(32, 32)));
});

test('case validation enforces exact CTA, plain subject and bounded complete content without truncation', () => {
  for (const payload of [{ ...rendered, subject: 'header\ninjection' }, { ...rendered, html: '<p>Missing portal link</p>' },
    { ...rendered, text: 'Missing portal link' }, { ...rendered, text: 'a'.repeat(524288) + action },
    { ...rendered, text: '\ud800' + action }, { ...rendered, text: '\u0000' + action }]) {
    assert.throws(() => encryptCaseReply(payload, context({ casePayloadHash: hashCaseReply(payload) }), key));
  }
  const body = '<'.repeat(32768), payload = { subject: 'Full body', html: `<p>${'&lt;'.repeat(32768)}</p>${action}`, text: `${body}\n${action}` };
  const binding = context({ casePayloadHash: hashCaseReply(payload) });
  assert.equal(decryptCaseReply(encryptCaseReply(payload, binding, key), binding, key).text, payload.text);
});

test('new case ciphertext cannot be decrypted as a proof code, whose existing format remains exact', () => {
  const proof = { id: input.deliveryId, sourceId: input.messageId, ticketId: input.taxFilingCaseId,
    requesterGuestId: '77777777-7777-4777-8777-777777777777', challengeGeneration: 1,
    recipientEmail: input.recipientEmail, expiresAt: input.expiresAt };
  const cipher = encryptProofCode('123456', proof, key);
  assert.equal(decryptProofCode(cipher, proof, key), '123456');
  assert.throws(() => decryptProofCode(encryptCaseReply(rendered, context(), key), proof, key));
  assert.throws(() => decryptCaseReply(cipher, context(), key));
});

test('case enqueue uses caller transaction, encrypted payload and delivery-ID-only send/expiry jobs', async () => {
  const db = database();
  assert.equal(await enqueueCaseReply(db, { ...input, rendered }, { deliveryKey: key, now: () => now }), input.deliveryId);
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
  const db = database(), dependencies = { deliveryKey: key, now: () => now };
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
    await assert.rejects(enqueueCaseReply(database(), { ...input, rendered, ...update }, { deliveryKey: key, now: () => now }));
  }
});


test('complete maximum-size quote, backslash and control-containing bodies fit without truncation', () => {
  const bodies = ['"'.repeat(32768), ('"' + String.fromCharCode(92) + '\n\t').repeat(8192)];
  for (const body of bodies) {
    assert.equal(Buffer.byteLength(body, 'utf8'), 32768);
    const escaped = body.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    const payload = { subject: 'Full maximum-size public reply', html: `<style>${'/* shell */'.repeat(2000)}</style><p>${escaped}</p><a href="${action}">Open</a>`, text: `${body}\n${action}` };
    const binding = context({ casePayloadHash: hashCaseReply(payload) });
    const cipher = encryptCaseReply(payload, binding, key);
    const opened = decryptCaseReply(cipher, binding, key);
    assert.deepEqual(opened, payload);
    assert.ok(opened.text.startsWith(body));
    assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') <= 524288);
    assert.ok(Buffer.byteLength(cipher, 'utf8') <= 786432);
    if (body === bodies[0]) assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') > 262144, 'regression must exceed the earlier 256KiB cap');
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
  await enqueueCaseReply(enqueue, { ...input, deliveryId, rendered }, { deliveryKey: key, now: () => now });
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
