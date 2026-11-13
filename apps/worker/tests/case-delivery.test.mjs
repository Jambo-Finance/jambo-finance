import test from 'node:test';
import assert from 'node:assert/strict';
import { encryptCaseReply, hashCaseReply } from '@jambo-finance/mail/crypto';
import { caseReplySourceId } from '@jambo-finance/mail/queue';
import { createZeptoMailSender, readZeptoMailSettings } from '@jambo-finance/mail/transport';
import { createDeliveryProcessor } from '../dist/process-delivery.js';
import { PostgresDeliveryRepository } from '../dist/postgres-repository.js';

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
