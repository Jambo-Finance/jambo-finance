import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test, { describe } from 'node:test';
import { canonicalOrigin } from '../dist/config.js';
import { decryptCaseReply, decryptProofCode, encryptCaseReply, encryptProofCode, hashCaseReply, readDeliveryKey } from '../dist/crypto.js';
import { armMailWorker, caseReplySourceId, createDeliveryQueue, enqueueCaseReply, enqueueCaseStaffNotice, enqueueGeneralSupportStaffNotice, enqueueStaffPushTest,
  enqueueDocumentRequestNotice, enqueueFilingUpdateNotice, enqueueReplacementNeededNotice, enqueueReviewReadyNotice, replacementNeededSourceId, replayDelivery, StaffPushTestRateLimitError } from '../dist/queue.js';
import { getCasePostSendNoticeContent, renderCasePostSendNotice, renderCaseStaffNotice, renderDeliveryEmail, renderGeneralSupportQueueNotice,
  renderPracticeSigningRequestNotice } from '../dist/render.js';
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

function caseNoticeQueueFixture(kind) {
  const retainedColumns = {
    'review-ready': ['tax_filing_case_id', 'case_return_review_event_id', 'case_return_version_id', 'case_return_review_revision',
      'case_return_client_grant_id', 'requester_user_id', 'membership_revision', 'recipient_email', 'locale', 'origin'],
    'replacement-needed': ['tax_filing_case_id', 'case_replacement_request_id', 'requester_user_id', 'membership_revision',
      'recipient_email', 'locale', 'origin'],
    'filing-update': ['tax_filing_case_id', 'case_return_client_grant_id', 'requester_user_id', 'membership_revision',
      'recipient_email', 'locale', 'origin'],
    'document-request': ['tax_filing_case_id', 'requester_user_id', 'membership_revision', 'recipient_email', 'locale', 'origin'],
  };
  assert.ok(Object.hasOwn(retainedColumns, kind));
  const columns = retainedColumns[kind];
  const rows = new Map(), jobs = [];
  const db = {
    async executeSql(sql, values) {
      if (sql.startsWith('INSERT INTO mail_delivery')) {
        const insertedColumns = sql.match(/\(([^)]+)\)\s*VALUES/)[1].replace(/\s/g, '');
        assert.equal(insertedColumns, ['id', 'kind', 'source_id', ...columns].join(','));
        assert.ok(sql.includes(`'${kind}'`));
        assert.match(sql, /ON CONFLICT \(kind,source_id\) DO NOTHING/);
        assert.doesNotMatch(sql, /case_message_id|encrypted_payload|requester_guest_id/);
        const [id, sourceId, ...retained] = values;
        assert.equal(retained.length, columns.length);
        if (rows.has(sourceId)) return { rows: [] };
        rows.set(sourceId, { id, ...Object.fromEntries(columns.map((column, index) => [column, retained[index]])) });
        return { rows: [{ id }] };
      }
      if (sql.startsWith(`SELECT id,tax_filing_case_id,${columns[1]}`)) {
        assert.ok(sql.includes(`kind='${kind}' AND source_id=$1`));
        const retained = rows.get(values[0]);
        return { rows: retained ? [retained] : [] };
      }
      if (sql.startsWith('INSERT INTO application_jobs.job')) {
        const [id, queue, data] = values;
        assert.equal(queue, 'application-mail');
        assert.deepEqual(JSON.parse(data), { deliveryId: id });
        assert.ok([...rows.values()].some(row => row.id === id), 'the intent precedes the job');
        jobs.push(id);
        return { rows: [{ id }] };
      }
      assert.fail(`Unexpected database call in the ${kind} producer`);
    },
  };
  return { db, rows, jobs };
}

describe('Review-ready delivery', () => {
  const event = Object.freeze({
    eventId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    taxFilingCaseId: input.taxFilingCaseId,
    returnVersionId: '88888888-8888-4888-8888-888888888888',
    reviewRevision: 5,
    action: 'approve',
    phase: 'approved',
    actorKind: 'staff',
    actorUserId: 'synthetic-reviewer',
    recordedAt: '2030-01-01T00:00:00Z',
  });
  const notice = Object.freeze({
    event, recipientUserId: input.recipientUserId, membershipRevision: 3,
    clientGrantId: '55555555-5555-4555-8555-555555555555',
    recipientEmail: input.recipientEmail, origin: input.origin, locale: input.locale,
  });

  const fixture = () => caseNoticeQueueFixture('review-ready');

  test('an approved event creates an exact recipient intent and one durable ID-only job', async () => {
    const { db, rows, jobs } = fixture();
    const id = await enqueueReviewReadyNotice(db, notice);
    const sameId = await enqueueReviewReadyNotice(db, {
      ...notice, event: { ...event, eventId: event.eventId.toUpperCase(), requestId: event.requestId.toUpperCase() },
    });
    assert.equal(sameId, id);
    assert.deepEqual(jobs, [id]);
    assert.deepEqual([...rows.values()], [{
      id, tax_filing_case_id: event.taxFilingCaseId, case_return_review_event_id: event.eventId,
      case_return_version_id: event.returnVersionId, case_return_review_revision: event.reviewRevision,
      case_return_client_grant_id: notice.clientGrantId,
      requester_user_id: notice.recipientUserId, membership_revision: notice.membershipRevision,
      recipient_email: notice.recipientEmail, locale: notice.locale, origin: notice.origin,
    }]);
  });

  test('a non-approval or invalid approval binding creates no intent', async () => {
    const db = { async executeSql() { assert.fail('A rejected binding must not access the queue'); } };
    for (const invalid of [
      { action: 'request-changes' }, { phase: 'declined' }, { actorKind: 'client' },
      { reviewRevision: 0 }, { returnVersionId: 'wrong' },
    ]) {
      await assert.rejects(enqueueReviewReadyNotice(db, { ...notice, event: { ...event, ...invalid } }));
    }
    await assert.rejects(enqueueReviewReadyNotice(db, { ...notice, membershipRevision: 0 }), /case recipient/);
  });

  test('local capture retains the approved event without a Mail job', async () => {
    const { db, rows, jobs } = fixture();
    const id = await enqueueReviewReadyNotice(db, notice, 'capture-only');
    assert.equal(await enqueueReviewReadyNotice(db, notice), id);
    assert.equal(rows.size, 1);
    assert.deepEqual(jobs, []);
  });

  test('identical event-recipient identity cannot widen the retained version, revision, address or locale', async () => {
    const { db, rows, jobs } = fixture();
    await enqueueReviewReadyNotice(db, notice);
    for (const changed of [
      { clientGrantId: '66666666-6666-4666-8666-666666666666' },
      { membershipRevision: 4 },
      { recipientEmail: 'changed@example.invalid' },
      { locale: 'en' },
      { event: { ...event, reviewRevision: 6 } },
      { event: { ...event, returnVersionId: '99999999-9999-4999-8999-999999999999' } },
    ]) await assert.rejects(enqueueReviewReadyNotice(db, { ...notice, ...changed }), /correlation conflicts/);
    assert.equal(rows.size, 1);
    assert.equal(jobs.length, 1);
  });

  test('manual replay SQL excludes the new kind while its review contract is pending', async () => {
    let checks = 0;
    const db = { async executeSql(sql) {
      checks++;
      assert.match(sql, /kind NOT IN \('proof-code','review-ready','replacement-needed','filing-update','document-request'\)/);
      return { rows: [] };
    } };
    await assert.rejects(replayDelivery(db, {
      deliveryId: input.deliveryId, expectedRevision: 2, reviewId: event.requestId, acknowledgeDuplicateRisk: true,
    }), /not eligible for reviewed replay/);
    assert.equal(checks, 1);
  });

  test('the existing support renderer refuses review-ready records', async () => {
    await assert.rejects(renderDeliveryEmail({ ...record, kind: 'review-ready' }, now), /Unsupported mail purpose/);
  });
});

describe('Replacement-needed delivery', () => {
  const notice = Object.freeze({
    replacementRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    taxFilingCaseId: input.taxFilingCaseId,
    recipientUserId: input.recipientUserId, membershipRevision: input.membershipRevision,
    recipientEmail: input.recipientEmail, locale: input.locale, origin: input.origin,
  });
  const fixture = () => caseNoticeQueueFixture('replacement-needed');

  test('an exact request and named Client create one intent and one ID-only job on every exact retry', async () => {
    const { db, rows, jobs } = fixture();
    const id = await enqueueReplacementNeededNotice(db, notice);
    assert.equal(await enqueueReplacementNeededNotice(db, { ...notice }), id);
    assert.equal(await enqueueReplacementNeededNotice(db, {
      ...notice, replacementRequestId: notice.replacementRequestId.toUpperCase(),
      taxFilingCaseId: notice.taxFilingCaseId.toUpperCase(),
    }), id);
    const sourceId = replacementNeededSourceId(notice.replacementRequestId, notice.recipientUserId);
    assert.equal(replacementNeededSourceId(notice.replacementRequestId.toUpperCase(), notice.recipientUserId), sourceId);
    assert.deepEqual([...rows], [[sourceId, {
      id, tax_filing_case_id: notice.taxFilingCaseId, case_replacement_request_id: notice.replacementRequestId,
      requester_user_id: notice.recipientUserId, membership_revision: notice.membershipRevision,
      recipient_email: notice.recipientEmail, locale: notice.locale, origin: notice.origin,
    }]]);
    assert.deepEqual(jobs, [id]);
    assert.equal(await enqueueReplacementNeededNotice(fixture().db, notice), id);
  });

  test('local capture keeps the exact intent outside the Mail queue even on retry', async () => {
    const { db, rows, jobs } = fixture();
    const id = await enqueueReplacementNeededNotice(db, notice, 'capture-only');
    assert.equal(await enqueueReplacementNeededNotice(db, notice, 'capture-only'), id);
    assert.equal(await enqueueReplacementNeededNotice(db, notice), id);
    assert.equal(rows.size, 1);
    assert.deepEqual(jobs, []);
    await assert.rejects(enqueueReplacementNeededNotice(db, notice, 'invalid'), /delivery mode/);
    assert.deepEqual(jobs, []);
  });

  test('different saved requests and named Clients have separate source and delivery identities', async () => {
    const { db, rows, jobs } = fixture();
    const variants = [notice,
      { ...notice, replacementRequestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
      { ...notice, recipientUserId: 'other-synthetic-client' }];
    const ids = [];
    for (const variant of variants) ids.push(await enqueueReplacementNeededNotice(db, variant));
    assert.equal(new Set(variants.map(value => replacementNeededSourceId(value.replacementRequestId, value.recipientUserId))).size, 3);
    assert.equal(new Set(ids).size, 3);
    assert.equal(rows.size, 3);
    assert.deepEqual(jobs, ids);
  });

  test('the same request and Client cannot change or bypass any retained correlation field', async () => {
    const { db, rows, jobs } = fixture();
    const id = await enqueueReplacementNeededNotice(db, notice);
    for (const changed of [
      { taxFilingCaseId: record.ticketId }, { membershipRevision: notice.membershipRevision + 1 },
      { recipientEmail: 'changed@example.invalid' }, { locale: 'en' }, { origin: 'https://other.example.invalid' },
    ]) await assert.rejects(enqueueReplacementNeededNotice(db, { ...notice, ...changed }), /correlation conflicts/);
    assert.equal(rows.size, 1);
    assert.deepEqual(jobs, [id]);

    for (const [field, value] of [
      ['id', record.ticketId], ['tax_filing_case_id', record.ticketId],
      ['case_replacement_request_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
      ['requester_user_id', 'other-synthetic-client'], ['membership_revision', notice.membershipRevision + 1],
      ['recipient_email', 'changed@example.invalid'], ['locale', 'en'], ['origin', 'https://other.example.invalid'],
    ]) {
      const retained = fixture();
      const retainedId = await enqueueReplacementNeededNotice(retained.db, notice);
      retained.rows.get(replacementNeededSourceId(notice.replacementRequestId, notice.recipientUserId))[field] = value;
      await assert.rejects(enqueueReplacementNeededNotice(retained.db, notice), /correlation conflicts/);
      assert.equal(retained.rows.size, 1);
      assert.deepEqual(retained.jobs, [retainedId]);
    }
  });

  test('invalid bindings and private extras fail before any SQL', async () => {
    let calls = 0;
    const db = { async executeSql() {
      calls++;
      assert.fail('A rejected replacement binding must not access the queue');
    } };
    for (const invalid of [undefined, null, [], 'not-a-publication']) {
      await assert.rejects(enqueueReplacementNeededNotice(db, invalid));
    }
    for (const changed of [
      { replacementRequestId: undefined }, { replacementRequestId: 'not-a-uuid' },
      { replacementRequestId: notice.replacementRequestId.replace('-4aaa-', '-3aaa-') },
      { replacementRequestId: notice.replacementRequestId.replace('-8aaa-', '-7aaa-') },
      { replacementRequestId: notice.replacementRequestId + '\n' },
      { taxFilingCaseId: 'not-a-case' }, { taxFilingCaseId: notice.taxFilingCaseId + '\r' },
      { recipientUserId: '' }, { recipientUserId: ' synthetic-client' }, { recipientUserId: 'client\n' },
      { recipientUserId: 'x'.repeat(513) }, { membershipRevision: 0 }, { membershipRevision: 1.5 },
      { membershipRevision: 2_147_483_648 }, { recipientEmail: 'not-an-email' },
      { recipientEmail: notice.recipientEmail + '\n' }, { locale: 'fr' }, { locale: undefined },
      { origin: 'http://other.example.invalid' }, { origin: notice.origin + '/path' },
      { origin: 'https://name:secret@example.invalid' },
      { event: { action: 'request-changes' } }, { deliveryId: input.deliveryId }, { actionUrl: action },
      { message: 'SENSITIVE_REQUEST_REASON' }, { reason: 'SENSITIVE_REQUEST_REASON' },
      { documentName: 'private.pdf' }, { amountCents: 12500 },
    ]) await assert.rejects(enqueueReplacementNeededNotice(db, { ...notice, ...changed }));
    assert.equal(calls, 0);
  });

  test('manual replay excludes replacement notices without creating a job', async () => {
    let calls = 0;
    const db = { async executeSql(sql) {
      calls++;
      assert.match(sql, /kind NOT IN \('proof-code','review-ready','replacement-needed','filing-update','document-request'\)/);
      return { rows: [] };
    } };
    await assert.rejects(replayDelivery(db, {
      deliveryId: input.deliveryId, expectedRevision: 2,
      reviewId: notice.replacementRequestId, acknowledgeDuplicateRisk: true,
    }), /not eligible for reviewed replay/);
    assert.equal(calls, 1);
  });

  test('the existing support renderer refuses replacement-needed records', async () => {
    await assert.rejects(renderDeliveryEmail({ ...record, kind: 'replacement-needed' }, now), /Unsupported mail purpose/);
  });
});

describe('Filing-update delivery', () => {
  const notice = Object.freeze({
    filingEventId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    taxFilingCaseId: input.taxFilingCaseId,
    clientGrantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    recipientUserId: input.recipientUserId, membershipRevision: input.membershipRevision,
    recipientEmail: input.recipientEmail, locale: input.locale, origin: input.origin,
  });
  const fixture = () => caseNoticeQueueFixture('filing-update');

  test('one normalized event UUID retains one exact Client publication and one ID-only job on retry', async () => {
    const { db, rows, jobs } = fixture();
    const id = await enqueueFilingUpdateNotice(db, notice);
    assert.equal(await enqueueFilingUpdateNotice(db, { ...notice }), id);
    assert.equal(await enqueueFilingUpdateNotice(db, {
      ...notice, filingEventId: notice.filingEventId.toUpperCase(),
      taxFilingCaseId: notice.taxFilingCaseId.toUpperCase(), clientGrantId: notice.clientGrantId.toUpperCase(),
    }), id);
    assert.deepEqual([...rows], [[notice.filingEventId, {
      id, tax_filing_case_id: notice.taxFilingCaseId, case_return_client_grant_id: notice.clientGrantId,
      requester_user_id: notice.recipientUserId, membership_revision: notice.membershipRevision,
      recipient_email: notice.recipientEmail, locale: notice.locale, origin: notice.origin,
    }]]);
    assert.deepEqual(jobs, [id]);
    assert.equal(await enqueueFilingUpdateNotice(fixture().db, notice), id);
  });

  test('different filing events retain their exact source UUIDs and separate delivery IDs', async () => {
    const { db, rows, jobs } = fixture();
    const other = { ...notice, filingEventId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' };
    const ids = [await enqueueFilingUpdateNotice(db, notice), await enqueueFilingUpdateNotice(db, other)];
    assert.notEqual(ids[0], ids[1]);
    assert.deepEqual([...rows.keys()], [notice.filingEventId, other.filingEventId]);
    assert.deepEqual(jobs, ids);
  });

  test('local capture retains an exact filing event without a Mail job', async () => {
    const { db, rows, jobs } = fixture();
    const id = await enqueueFilingUpdateNotice(db, notice, 'capture-only');
    assert.equal(await enqueueFilingUpdateNotice(db, notice), id);
    assert.equal(rows.size, 1);
    assert.deepEqual(jobs, []);
  });

  test('one event cannot fork its notice by changing the Client, grant or any other retained field', async () => {
    const { db, rows, jobs } = fixture();
    const id = await enqueueFilingUpdateNotice(db, notice);
    for (const changed of [
      { taxFilingCaseId: record.ticketId }, { clientGrantId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      { recipientUserId: 'other-synthetic-client' }, { membershipRevision: notice.membershipRevision + 1 },
      { recipientEmail: 'changed@example.invalid' }, { locale: 'en' }, { origin: 'https://other.example.invalid' },
    ]) {
      await assert.rejects(enqueueFilingUpdateNotice(db, { ...notice, ...changed }), /correlation conflicts/);
      assert.equal(await enqueueFilingUpdateNotice(fixture().db, { ...notice, ...changed }), id,
        'delivery identity depends on the event, while retained fields prevent rebinding');
    }
    assert.deepEqual([...rows.keys()], [notice.filingEventId]);
    assert.deepEqual(jobs, [id]);

    for (const [field, value] of [
      ['id', record.ticketId], ['tax_filing_case_id', record.ticketId],
      ['case_return_client_grant_id', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'],
      ['requester_user_id', 'other-synthetic-client'], ['membership_revision', notice.membershipRevision + 1],
      ['recipient_email', 'changed@example.invalid'], ['locale', 'en'], ['origin', 'https://other.example.invalid'],
    ]) {
      const retained = fixture();
      const retainedId = await enqueueFilingUpdateNotice(retained.db, notice);
      retained.rows.get(notice.filingEventId)[field] = value;
      await assert.rejects(enqueueFilingUpdateNotice(retained.db, notice), /correlation conflicts/);
      assert.deepEqual([...retained.rows.keys()], [notice.filingEventId]);
      assert.deepEqual(retained.jobs, [retainedId]);
    }
  });

  test('invalid filing fields and private extras are rejected before any SQL', async () => {
    let calls = 0;
    const db = { async executeSql() {
      calls++;
      assert.fail('A rejected filing binding must not access the queue');
    } };
    for (const invalid of [undefined, null, [], 'not-a-publication']) {
      await assert.rejects(enqueueFilingUpdateNotice(db, invalid));
    }
    for (const changed of [
      { filingEventId: undefined }, { filingEventId: 'not-an-event' }, { filingEventId: notice.filingEventId + '\n' },
      { filingEventId: notice.filingEventId.replace('-4aaa-', '-3aaa-') },
      { filingEventId: notice.filingEventId.replace('-8aaa-', '-7aaa-') },
      { taxFilingCaseId: undefined }, { taxFilingCaseId: 'not-a-case' }, { taxFilingCaseId: notice.taxFilingCaseId + '\r' },
      { clientGrantId: undefined }, { clientGrantId: 'not-a-grant' }, { clientGrantId: notice.clientGrantId + '\n' },
      { clientGrantId: notice.clientGrantId.replace('-4bbb-', '-3bbb-') },
      { recipientUserId: undefined }, { recipientUserId: '' }, { recipientUserId: ' synthetic-client' },
      { recipientUserId: 'client\n' }, { recipientUserId: 'x'.repeat(513) },
      { membershipRevision: undefined }, { membershipRevision: 0 }, { membershipRevision: 1.5 },
      { membershipRevision: 2_147_483_648 }, { recipientEmail: undefined }, { recipientEmail: 'not-an-email' },
      { recipientEmail: notice.recipientEmail + '\n' }, { locale: undefined }, { locale: 'fr' },
      { origin: undefined }, { origin: 'http://other.example.invalid' }, { origin: notice.origin + '/path' },
      { origin: 'https://name:secret@example.invalid' },
      { deliveryId: input.deliveryId }, { actionUrl: action }, { event: { status: 'accepted' } },
      { jurisdiction: 'federal' }, { status: 'accepted' }, { returnVersionId: record.ticketId },
      { message: 'SENSITIVE_FILING_REASON' }, { documentName: 'private.pdf' }, { amountCents: 12500 },
      { attachments: ['private.pdf'] },
    ]) await assert.rejects(enqueueFilingUpdateNotice(db, { ...notice, ...changed }));
    assert.equal(calls, 0);
  });

  test('manual replay excludes filing notices without creating a job', async () => {
    let calls = 0;
    const db = { async executeSql(sql) {
      calls++;
      assert.match(sql, /kind NOT IN \('proof-code','review-ready','replacement-needed','filing-update','document-request'\)/);
      return { rows: [] };
    } };
    await assert.rejects(replayDelivery(db, {
      deliveryId: input.deliveryId, expectedRevision: 2,
      reviewId: notice.filingEventId, acknowledgeDuplicateRisk: true,
    }), /not eligible for reviewed replay/);
    assert.equal(calls, 1);
  });

  test('the existing support renderer refuses filing-update records', async () => {
    await assert.rejects(renderDeliveryEmail({ ...record, kind: 'filing-update' }, now), /Unsupported mail purpose/);
  });
});

describe('Document-request delivery', () => {
  const notice = Object.freeze({
    fileRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', taxFilingCaseId: input.taxFilingCaseId,
    recipientUserId: input.recipientUserId, membershipRevision: input.membershipRevision,
    recipientEmail: input.recipientEmail, locale: input.locale, origin: input.origin,
  });
  const fixture = () => caseNoticeQueueFixture('document-request');
  const requestUrl = locale => `${notice.origin}/${locale}/dashboard/tax-filing-cases/${notice.taxFilingCaseId}/requested-files/${notice.fileRequestId}`;
  const renderInput = locale => ({ kind: 'document-request', fileRequestId: notice.fileRequestId,
    taxFilingCaseId: notice.taxFilingCaseId, locale, origin: notice.origin, actionUrl: requestUrl(locale), sentAt: now });

  test('the exact saved request UUID retains one Client binding and one ID-only job across exact retries', async () => {
    const { db, rows, jobs } = fixture();
    const id = await enqueueDocumentRequestNotice(db, notice);
    assert.equal(await enqueueDocumentRequestNotice(db, { ...notice }), id);
    assert.equal(await enqueueDocumentRequestNotice(db, { ...notice,
      fileRequestId: notice.fileRequestId.toUpperCase(), taxFilingCaseId: notice.taxFilingCaseId.toUpperCase() }), id);
    assert.deepEqual([...rows], [[notice.fileRequestId, {
      id, tax_filing_case_id: notice.taxFilingCaseId, requester_user_id: notice.recipientUserId,
      membership_revision: notice.membershipRevision, recipient_email: notice.recipientEmail,
      locale: notice.locale, origin: notice.origin,
    }]]);
    assert.deepEqual(jobs, [id]);
    assert.equal(await enqueueDocumentRequestNotice(fixture().db, notice), id);
  });

  test('different saved requests keep separate source and delivery identities', async () => {
    const { db, rows, jobs } = fixture();
    const other = { ...notice, fileRequestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
    const ids = [await enqueueDocumentRequestNotice(db, notice), await enqueueDocumentRequestNotice(db, other)];
    assert.notEqual(ids[0], ids[1]);
    assert.deepEqual([...rows.keys()], [notice.fileRequestId, other.fileRequestId]);
    assert.deepEqual(jobs, ids);
  });

  test('capture-only retains the exact request without a job and a queue retry cannot activate it', async () => {
    const { db, rows, jobs } = fixture();
    const id = await enqueueDocumentRequestNotice(db, notice, 'capture-only');
    assert.equal(await enqueueDocumentRequestNotice(db, { ...notice }, 'capture-only'), id);
    assert.equal(await enqueueDocumentRequestNotice(db, notice, 'queue'), id);
    assert.equal(rows.size, 1);
    assert.deepEqual(jobs, []);
  });

  test('the same saved request cannot change its Case, recipient, revision, address, language or origin', async () => {
    const { db, rows, jobs } = fixture();
    const id = await enqueueDocumentRequestNotice(db, notice);
    for (const changed of [
      { taxFilingCaseId: record.ticketId }, { recipientUserId: 'other-synthetic-client' },
      { membershipRevision: notice.membershipRevision + 1 }, { recipientEmail: 'changed@example.invalid' },
      { locale: 'en' }, { origin: 'https://other.example.invalid' },
    ]) await assert.rejects(enqueueDocumentRequestNotice(db, { ...notice, ...changed }), /correlation conflicts/);
    rows.get(notice.fileRequestId).id = record.ticketId;
    await assert.rejects(enqueueDocumentRequestNotice(db, notice), /correlation conflicts/);
    assert.deepEqual([...rows.keys()], [notice.fileRequestId]);
    assert.deepEqual(jobs, [id]);
  });

  test('invalid request bindings, delivery modes and private extras fail before any SQL', async () => {
    let calls = 0;
    const db = { async executeSql() { calls++; assert.fail('Rejected request metadata must not reach the queue'); } };
    for (const invalid of [undefined, null, [], 'not-a-publication']) {
      await assert.rejects(enqueueDocumentRequestNotice(db, invalid));
    }
    for (const changed of [
      { fileRequestId: undefined }, { fileRequestId: 'current' }, { fileRequestId: notice.fileRequestId + '\n' },
      { fileRequestId: notice.fileRequestId.replace('-4aaa-', '-3aaa-') },
      { fileRequestId: notice.fileRequestId.replace('-8aaa-', '-7aaa-') },
      { taxFilingCaseId: 'not-a-case' }, { recipientUserId: '' }, { membershipRevision: 0 },
      { recipientEmail: 'not-an-email' }, { locale: 'fr' }, { origin: notice.origin + '/path' },
      { instruction: 'SENSITIVE_REQUEST_INSTRUCTION' }, { instruction: undefined },
      { slots: [{ tag: 'private-category' }] }, { clientName: 'PRIVATE_CLIENT' },
      { message: 'SENSITIVE_REASON' }, { documentName: 'private.pdf' }, { amountCents: 12500 },
      { attachments: ['private.pdf'] }, { actionUrl: requestUrl('sw') }, { deliveryId: input.deliveryId },
    ]) await assert.rejects(enqueueDocumentRequestNotice(db, { ...notice, ...changed }));
    for (const mode of ['live', '', null]) await assert.rejects(enqueueDocumentRequestNotice(db, notice, mode));
    assert.equal(calls, 0);
  });

  test('manual replay excludes document requests without scheduling a new job', async () => {
    let calls = 0;
    const db = { async executeSql(sql) {
      calls++;
      assert.match(sql, /kind NOT IN \('proof-code','review-ready','replacement-needed','filing-update','document-request'\)/);
      return { rows: [] };
    } };
    await assert.rejects(replayDelivery(db, { deliveryId: input.deliveryId, expectedRevision: 2,
      reviewId: notice.fileRequestId, acknowledgeDuplicateRisk: true }), /not eligible for reviewed replay/);
    assert.equal(calls, 1);
  });

  test('the existing support renderer refuses document-request records', async () => {
    await assert.rejects(renderDeliveryEmail({ ...record, kind: 'document-request' }, now), /Unsupported mail purpose/);
  });

  for (const locale of ['en', 'sw']) {
    test(`document-request ${locale} binds both actions to the exact private request and keeps the message generic`, async t => {
      t.mock.method(globalThis, 'fetch', () => assert.fail('Rendering must not contact a provider.'));
      const bound = renderInput(locale), output = await renderCasePostSendNotice(bound);
      const copy = getCasePostSendNoticeContent('document-request', locale, notice.taxFilingCaseId);
      assert.equal(output.subject, copy.subject);
      assert.deepEqual([...output.html.matchAll(/href="([^"]+)"/g)].map(match => match[1]), [requestUrl(locale), requestUrl(locale)]);
      assert.deepEqual(output.text.match(/https:\/\/\S+/g), [requestUrl(locale)]);
      assert.ok(output.text.includes(copy.intro) && output.text.includes(copy.advisory));
      assert.doesNotMatch(output.html + output.text, /Case reference|Kumbukumbu ya jalada/);
      assert.doesNotMatch(output.html, /<div\b[^>]*class="mail-inset"/);
      assert.doesNotMatch(output.html + output.text, /has requested a document|already sent the document|SENSITIVE|PRIVATE_CLIENT|\.pdf|token=|USD\s*\d|\$\s*\d/i);
      assert.match(output.html, /prefers-color-scheme:\s*dark/);
      assert.match(output.html, new RegExp(`lang="${locale === 'sw' ? 'sw-TZ' : 'en'}"`));
      assert.deepEqual(await renderCasePostSendNotice({ ...bound, fileRequestId: notice.fileRequestId.toUpperCase() }), output);
      if (locale === 'en') for (const unsupported of [undefined, 'fr']) {
        assert.deepEqual(await renderCasePostSendNotice({ ...bound, locale: unsupported }), output);
      }
    });
  }

  test('a bound document request rejects a different destination, invalid identity and mixed request bindings', async () => {
    for (const locale of ['en', 'sw']) {
      const bound = renderInput(locale);
      for (const actionUrl of [
        requestUrl(locale).replace(notice.fileRequestId, record.ticketId),
        requestUrl(locale).replace(notice.taxFilingCaseId, record.ticketId),
        requestUrl(locale).replace(`/${locale}/`, locale === 'en' ? '/sw/' : '/en/'),
        requestUrl(locale).replace('example.invalid', 'other.example.invalid'),
        requestUrl(locale).replace('https://', 'http://'),
        requestUrl(locale).replace('/dashboard/', '/account/'),
        requestUrl(locale).replace(notice.fileRequestId, notice.fileRequestId.toUpperCase()),
        requestUrl(locale).replace(notice.fileRequestId, notice.fileRequestId.replace('-', '%2D')),
        requestUrl(locale).replace('/requested-files/' + notice.fileRequestId, '/conversation'),
        requestUrl(locale) + '/', requestUrl(locale) + '?token=synthetic', requestUrl(locale) + '#request',
        requestUrl(locale) + '\n', '/requested-files/' + notice.fileRequestId,
      ]) await assert.rejects(renderCasePostSendNotice({ ...bound, actionUrl }), /bound file request link/);
      for (const fileRequestId of [undefined, null, '', 'current', 'not-a-request', notice.fileRequestId + '\n',
        notice.fileRequestId.replace('-4aaa-', '-3aaa-'), notice.fileRequestId.replace('-8aaa-', '-7aaa-')]) {
        await assert.rejects(renderCasePostSendNotice({ ...bound, fileRequestId }));
      }
      for (const kind of ['review-ready', 'replacement-needed', 'signature-request', 'filing-update']) {
        await assert.rejects(renderCasePostSendNotice({ ...bound, kind }), /Only a document notice/);
      }
      await assert.rejects(renderCasePostSendNotice({ ...bound, replacementRequestId: undefined }), /Only one saved request/);
      await assert.rejects(renderCasePostSendNotice({ ...bound, kind: 'replacement-needed',
        fileRequestId: undefined, replacementRequestId: notice.fileRequestId }), /Only one saved request/);
      const { fileRequestId: _fileRequestId, ...unbound } = bound;
      await assert.rejects(renderCasePostSendNotice(unbound), /case conversation link/);
      for (const privateField of [{ instruction: 'SENSITIVE_REQUEST_INSTRUCTION' }, { documentName: 'private.pdf' },
        { slots: [{ tag: 'private-category' }] }, { amountCents: 12500 }]) {
        await assert.rejects(renderCasePostSendNotice({ ...bound, ...privateField }), /Only approved post-Send notice inputs/);
      }
    }
  });
});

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
    assert.ok(calls[0].sql.includes("kind NOT IN ('proof-code','review-ready','replacement-needed','filing-update','document-request')"));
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

  test('ZeptoMail transport direct recipient validation', async () => {
    const { stripTypeScriptTypes } = await import('node:module');
    const configSource = await readFile(new URL('../src/config.ts', import.meta.url), 'utf8');
    const configModule = `data:text/javascript;base64,${Buffer.from(
      stripTypeScriptTypes(configSource, { mode: 'transform' }),
    ).toString('base64')}`;
    const transportSource = await readFile(new URL('../src/transport.ts', import.meta.url), 'utf8');
    assert.equal(transportSource.split("from './config.js'").length, 2);
    const transportModule = `data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(
      transportSource.replace("from './config.js'", `from ${JSON.stringify(configModule)}`),
      { mode: 'transform' },
    )).toString('base64')}`;
    const { createZeptoMailSender: createSourceSender, readZeptoMailSettings: readSourceSettings,
      ZeptoMailAcknowledgmentError: SourceAcknowledgmentError } = await import(transportModule);
    const payloads = [];
    const sender = createSourceSender(readSourceSettings(zeptoEnvironment), async (_, request) => {
      payloads.push(JSON.parse(request.body));
      return Response.json({ data: [{ code: 'EM_104' }], request_id: 'req-direct-recipient' });
    });
    const asciiDomain = '@Sub.Example.invalid';
    const maximumAscii = `${'A'.repeat(320 - Buffer.byteLength(asciiDomain))}${asciiDomain}`;
    const unicodeDomain = '@example.invalid';
    const unicodeLocalBytes = 320 - Buffer.byteLength(unicodeDomain);
    const maximumUnicode = `${'é'.repeat(Math.floor(unicodeLocalBytes / 2))}${'A'.repeat(unicodeLocalBytes % 2)}${unicodeDomain}`;
    assert.equal(Buffer.byteLength(maximumAscii), 320);
    assert.equal(Buffer.byteLength(maximumUnicode), 320);

    for (const to of [undefined, null, false, 42, {}, [], ['one@example.invalid'], '', ' ',
      'synthetic', 'synthetic@example', 'one@@example.invalid',
      'one@example.invalid,two@example.invalid', 'one@example.invalid;two@example.invalid',
      'Synthetic <one@example.invalid>', ' one@example.invalid', 'one@example.invalid ',
      'one@exam ple.invalid', 'one@example.invalid\r\nBcc: other@example.invalid',
      'one\0@example.invalid', 'one\u0085@example.invalid', `${maximumAscii}A`, `${maximumUnicode}é`]) {
      await assert.rejects(sender({ ...syntheticMail, to }), failure => {
        assert.ok(failure instanceof Error);
        assert.ok(!(failure instanceof SourceAcknowledgmentError));
        assert.match(failure.message, /^(?:A verified canonical mail recipient is required|Email recipient must contain one mailbox address)\.$/);
        return true;
      });
    }
    assert.equal(payloads.length, 0, 'malformed recipients never reach the injected provider');

    const admitted = ['Synthetic+Case@Sub.Example.invalid', 'Mteja+JÖrg@Mfano.invalid',
      'client@Mfáno.Example.invalid', maximumAscii, maximumUnicode];
    for (const to of admitted) {
      assert.equal(await sender({ ...syntheticMail, to }), 'zeptomail:req-direct-recipient');
    }
    assert.deepEqual(payloads.map(payload => payload.to),
      admitted.map(address => [{ email_address: { address } }]));
  });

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
    body = new URLSearchParams({ event: payload }).toString(),
    producerSignature = signature(body, timestamp),
    contentType = 'application/x-www-form-urlencoded',
    method = 'POST',
  } = {}) {
    const headers = { 'Content-Type': contentType };
    if (producerSignature !== null) headers['producer-signature'] = producerSignature;
    return new Request(`${record.origin}/api/mail-feedback/zeptomail`, {
      method, headers, ...(method === 'GET' ? {} : { body }),
    });
  }

  function jsonFeedbackRequest(payload, options = {}) {
    return feedbackRequest(payload, { body: payload, contentType: 'application/json', ...options });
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

  test('verifies signed raw JSON and keeps the decoded payload fingerprint across both encodings', async () => {
    const batches = [];
    const receive = receiver(async batch => { batches.push(batch); });
    const payload = JSON.stringify(bounce('softbounce'));
    for (const request of [
      jsonFeedbackRequest(payload),
      feedbackRequest(payload),
      jsonFeedbackRequest(payload, { timestamp: nowMs + 1, contentType: 'Application/JSON; charset=utf-8' }),
    ]) {
      const response = await receive(request);
      assert.equal(response.status, 200);
      assert.doesNotMatch(await response.text(), /synthetic-private-marker|@example\.invalid/);
    }
    const expected = {
      agentKey, webhookRequestId, payloadSha256: createHash('sha256').update(payload).digest('hex'),
      events: [{ kind: 'soft-bounce', providerRequestId, clientReference: record.id, recipient }],
    };
    assert.deepEqual(batches, [expected, expected, expected]);

    const variant = JSON.stringify(bounce('softbounce'), null, 2);
    assert.equal((await receive(jsonFeedbackRequest(variant, { producerSignature: signature(payload) }))).status, 401);
    assert.equal(batches.length, 3);
    assert.equal((await receive(jsonFeedbackRequest(variant))).status, 200);
    assert.equal(batches[3].webhookRequestId, webhookRequestId);
    assert.equal(batches[3].payloadSha256, createHash('sha256').update(variant).digest('hex'));
    assert.notEqual(batches[3].payloadSha256, expected.payloadSha256);
    assert.deepEqual(batches[3].events, expected.events);
  });

  test('treats the complaint as a review event without trusting addresses or a client reference', async () => {
    const payload = bounce('fbl_complaint');
    const [message] = payload.event_message;
    message.email_info.object = 'fbl_complaint';
    message.event_data = [{ object: 'fbl_complaint', details: [{
      fblFrom: recipient, to: [recipient, otherRecipient], ip: '192.0.2.17',
    }] }];
    const events = [];
    const receive = receiver(async batch => { events.push(...batch.events); });
    for (const makeRequest of [feedbackRequest, jsonFeedbackRequest]) {
      const response = await receive(makeRequest(JSON.stringify(payload)));
      assert.equal(response.status, 200);
      assert.equal((await receive(makeRequest(JSON.stringify({ ...payload, event_name: ['email_open'] })))).status, 400);
    }
    const expected = { kind: 'complaint-review', providerRequestId, clientReference: null, recipient: null };
    assert.deepEqual(events, [expected, expected]);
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
    const wire = new URLSearchParams({ event: payload }).toString();
    const signed = signature(wire);
    const requests = [
      feedbackRequest(payload, { producerSignature: null }),
      feedbackRequest(payload, { producerSignature: signature(payload) }),
      // Both encodings contain the same JSON, but only the original bytes were signed.
      feedbackRequest(payload, { body: wire.replace('%7B', '%7b'), producerSignature: signed }),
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

  test('authenticates JSON bytes before decoding and rejects malformed or unadmitted envelopes', async () => {
    const payload = JSON.stringify(bounce());
    const signed = signature(payload);
    const invalidUtf8 = Buffer.from(payload);
    const markerIndex = invalidUtf8.indexOf(privateMarker);
    assert.ok(markerIndex >= 0);
    invalidUtf8[markerIndex] = 0xff;
    const forgedPayload = payload.replace(privateMarker, 'synthetic-forged-marker');
    const receive = receiver(async () => assert.fail('Invalid JSON must not reach the sink.'));
    for (const [request, status] of [
      [jsonFeedbackRequest(payload, { producerSignature: null }), 401],
      [jsonFeedbackRequest(forgedPayload, { producerSignature: signed }), 401],
      [jsonFeedbackRequest(invalidUtf8, { producerSignature: signed }), 401],
      [jsonFeedbackRequest(invalidUtf8), 400],
      [jsonFeedbackRequest(payload, { producerSignature: `${signed};ts=${nowMs}` }), 401],
      [jsonFeedbackRequest(payload, { timestamp: nowMs - 300_001 }), 401],
      [jsonFeedbackRequest(payload, { timestamp: nowMs + 300_001 }), 401],
      [jsonFeedbackRequest(JSON.stringify({ ...bounce(), mailagent_key: 'other-feedback-agent' })), 401],
      [jsonFeedbackRequest(JSON.stringify({ ...bounce(), event_name: ['email_open'] })), 400],
      [jsonFeedbackRequest(JSON.stringify({ ...bounce(), event_name: ['hardbounce', 'softbounce'] })), 400],
      [jsonFeedbackRequest(JSON.stringify(bounce('hardbounce', 'unlisted@example.invalid'))), 400],
      [jsonFeedbackRequest('{broken'), 400],
    ]) assert.equal((await receive(request)).status, status);
  });

  test('enforces the HTTP shape and rejects ambiguous, mislabeled or oversized requests', async () => {
    const payload = JSON.stringify(bounce());
    const formPayload = new URLSearchParams({ event: payload }).toString();
    const duplicateJson = jsonFeedbackRequest(payload, { contentType: 'application/json; charset=utf-8' });
    duplicateJson.headers.append('content-type', 'application/x-www-form-urlencoded');
    const duplicateForm = feedbackRequest(payload, { contentType: 'application/x-www-form-urlencoded; charset=utf-8' });
    duplicateForm.headers.append('content-type', 'application/json');
    const missingType = feedbackRequest(payload);
    missingType.headers.delete('content-type');
    const receive = receiver(async () => assert.fail('Invalid requests must not reach the sink.'));
    for (const [request, status] of [
      [feedbackRequest(payload, { method: 'GET' }), 405],
      [feedbackRequest(payload, { contentType: 'application/xml' }), 415],
      [missingType, 415],
      [duplicateJson, 415],
      [duplicateForm, 415],
      [jsonFeedbackRequest(formPayload), 400],
      [feedbackRequest(payload, { body: payload }), 400],
    ]) assert.equal((await receive(request)).status, status);

    const maximumBytes = 64 * 1024;
    function streamedRequest(bytes, contentType) {
      const body = new ReadableStream({ start(controller) {
        controller.enqueue(bytes.subarray(0, maximumBytes));
        controller.enqueue(bytes.subarray(maximumBytes));
        controller.close();
      } });
      return new Request(`${record.origin}/api/mail-feedback/zeptomail`, {
        method: 'POST', headers: { 'Content-Type': contentType, 'producer-signature': signature(bytes) },
        body, duplex: 'half',
      });
    }
    const overLimit = Buffer.alloc(maximumBytes + 1, 'a');
    for (const contentType of ['application/x-www-form-urlencoded', 'application/json']) {
      assert.equal((await receive(streamedRequest(overLimit, contentType))).status, 413);
    }
    const maximumJson = Buffer.from(payload + ' '.repeat(maximumBytes - Buffer.byteLength(payload)));
    assert.equal(maximumJson.byteLength, maximumBytes);
    let accepted = 0;
    const boundedReceiver = receiver(async () => { accepted++; });
    assert.equal((await boundedReceiver(streamedRequest(maximumJson, 'application/json'))).status, 200);
    assert.equal(accepted, 1);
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

    for (const makeRequest of [feedbackRequest, jsonFeedbackRequest]) {
      const response = await receiver(async () => { throw new Error(privateMarker); })(makeRequest(payload));
      assert.equal(response.status, 503);
      assert.doesNotMatch(await response.text(), /synthetic-private-marker/);
    }
  });
});


describe('Practice signing request capture', () => {
  const taxFilingCaseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const returnVersionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const reviewRevision = 5;
  const origin = 'https://portal.example.invalid';
  const protectedPath = `/dashboard?practiceReturn=${taxFilingCaseId}&returnVersionId=${returnVersionId}&reviewRevision=${reviewRevision}`;
  const fields = (locale = 'en') => ({ deliveryMode: 'capture-only', locale, taxFilingCaseId, returnVersionId,
    reviewRevision, protectedPath, origin, sentAt: now });
  const expectedUrl = locale => `${origin}/${locale}${protectedPath}`;

  for (const locale of ['en', 'sw']) {
    test(`${locale} renders the reviewed practice packet with only the exact protected action`, async t => {
      t.mock.method(globalThis, 'fetch', () => assert.fail('Practice notice rendering must not contact a provider.'));
      const copy = JSON.parse(await readFile(new URL(`../src/message-catalogs/practice-signing-request/${locale}.json`, import.meta.url), 'utf8'));
      const output = await renderPracticeSigningRequestNotice(fields(locale));
      assert.equal(output.subject, copy.subject);
      for (const key of ['heading', 'intro', 'cta', 'advisory']) {
        assert.equal(typeof copy[key], 'string');
        assert.ok(output.text.includes(copy[key]), `The selected ${key} must be present in plain text.`);
        const escaped = copy[key].replace(/[&<>"']/g, value => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#x27;' })[value]);
        assert.ok(output.html.includes(escaped), `The selected ${key} must be present in HTML.`);
      }
      const htmlLinks = [...output.html.matchAll(/href="([^"]+)"/g)].map(match => match[1].replace(/&amp;/g, '&'));
      assert.deepEqual(htmlLinks, [expectedUrl(locale), expectedUrl(locale)]);
      assert.deepEqual(output.text.match(/https:\/\/\S+/g), [expectedUrl(locale)]);
      assert.doesNotMatch(output.html + output.text, /Case reference|Kumbukumbu ya jalada|SENSITIVE|PRIVATE_SIGNER|synthetic-client|\.pdf|token=|USD\s*\d|\$\s*\d/i);
      assert.doesNotMatch(output.html, /<div\b[^>]*class="mail-inset"|<(?:script|form|iframe)\b/);
      assert.ok(!output.subject.includes(taxFilingCaseId) && !output.subject.includes(returnVersionId));
      assert.match(output.text, locale === 'sw' ? /mazoezi/i : /practice/i);
      assert.match(output.html, /prefers-color-scheme:\s*dark/);
      assert.match(output.html, /max-width:\s*480px/);
      assert.match(output.html, new RegExp(`lang="${locale === 'sw' ? 'sw-TZ' : 'en'}"`));
    });
  }

  test('a practice packet rejects mismatched, expanded, localized or redirected protected paths', async () => {
    for (const locale of ['en', 'sw']) {
      for (const path of [
        protectedPath.replace(taxFilingCaseId, record.ticketId),
        protectedPath.replace(returnVersionId, record.ticketId),
        protectedPath.replace('reviewRevision=5', 'reviewRevision=6'),
        '/dashboard', protectedPath.replace('/dashboard?', '/account?'),
        `/${locale}${protectedPath}`, `/${locale === 'en' ? 'sw' : 'en'}${protectedPath}`,
        origin + `/${locale}${protectedPath}`,
        protectedPath + '&extra=synthetic', protectedPath + '&reviewRevision=5',
        protectedPath + `&practiceReturn=${taxFilingCaseId}`, protectedPath + '#packet', protectedPath + '\n',
      ]) await assert.rejects(renderPracticeSigningRequestNotice({ ...fields(locale), protectedPath: path }));
      await assert.rejects(renderPracticeSigningRequestNotice({ ...fields(locale), taxFilingCaseId: record.ticketId }));
      await assert.rejects(renderPracticeSigningRequestNotice({ ...fields(locale), returnVersionId: record.ticketId }));
      await assert.rejects(renderPracticeSigningRequestNotice({ ...fields(locale), reviewRevision: 6 }));
    }
  });

  test('only captured delivery and the admitted English or Swahili locale can render the practice notice', async () => {
    for (const deliveryMode of [undefined, null, 'queue', 'live', '']) {
      await assert.rejects(renderPracticeSigningRequestNotice({ ...fields(), deliveryMode }));
    }
    for (const locale of [undefined, null, '', 'fr', 'sw-TZ', { language: 'sw' }]) {
      await assert.rejects(renderPracticeSigningRequestNotice({ ...fields(), locale }));
    }
  });

  test('invalid packet identities, revisions, timestamps and private fields cannot enter a practice notice', async () => {
    for (const invalid of [undefined, null, [], 'not-a-practice-packet']) {
      await assert.rejects(renderPracticeSigningRequestNotice(invalid));
    }
    for (const changed of [
      { taxFilingCaseId: undefined }, { taxFilingCaseId: 'not-a-case' },
      { taxFilingCaseId: taxFilingCaseId.replace('-4aaa-', '-3aaa-') },
      { taxFilingCaseId: taxFilingCaseId.toUpperCase() },
      { returnVersionId: undefined }, { returnVersionId: 'not-a-return' },
      { returnVersionId: returnVersionId.replace('-8bbb-', '-7bbb-') },
      { returnVersionId: returnVersionId.toUpperCase() },
      { reviewRevision: 0 }, { reviewRevision: -1 }, { reviewRevision: 1.5 },
      { reviewRevision: '5' }, { reviewRevision: 2_147_483_648 }, { reviewRevision: Number.MAX_SAFE_INTEGER + 1 },
      { sentAt: new Date('invalid') }, { sentAt: '2030-01-01T00:00:00Z' },
      { origin: 'http://foreign.example.invalid' }, { origin: origin + '/private' },
      { origin: 'https://name:secret@portal.example.invalid' },
      { signerUserId: 'PRIVATE_SIGNER' }, { signerGrantId: record.ticketId },
      { signerGeneration: 3 }, { signerName: 'PRIVATE_SIGNER' }, { recipientEmail: 'private@example.invalid' },
      { eventId: record.ticketId }, { requestId: record.ticketId }, { actionUrl: expectedUrl('en') },
      { instruction: 'SENSITIVE_INSTRUCTION' }, { documentName: 'private.pdf' }, { amountCents: 12500 },
      { attachments: ['private.pdf'] },
    ]) await assert.rejects(renderPracticeSigningRequestNotice({ ...fields(), ...changed }));
  });
});

describe('Case post-Send rendering', () => {
  const kinds = ['review-ready', 'document-request', 'replacement-needed', 'signature-request', 'filing-update'];
  const origin = 'https://portal.example.invalid';
  const caseId = '11111111-1111-4111-8111-111111111111';
  const sentAt = new Date('2026-12-07T12:00:00Z');
  const url = locale => `${origin}/${locale}/dashboard/tax-filing-cases/${caseId}/conversation`;
  const replacementRequestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const replacementUrl = locale => `${origin}/${locale}/dashboard/tax-filing-cases/${caseId}/intake?replacementRequestId=${replacementRequestId}`;
  const fields = (kind = 'review-ready', locale = 'en') => ({ kind, locale, taxFilingCaseId: caseId,
    origin, actionUrl: url(locale), sentAt });

  for (const kind of kinds) for (const locale of ['en', 'sw']) {
    test(`${kind} ${locale} keeps private data in the case and uses one exact protected destination`, async t => {
      t.mock.method(globalThis, 'fetch', () => assert.fail('Rendering must not contact a provider.'));
      const output = await renderCasePostSendNotice(fields(kind, locale));
      const copy = getCasePostSendNoticeContent(kind, locale, caseId);
      assert.equal(output.subject, copy.subject);
      assert.deepEqual(copy.details, [{ label: locale === 'sw' ? 'Kumbukumbu ya jalada' : 'Case reference', value: caseId }]);
      assert.equal(Object.hasOwn(copy, 'message'), false);
      assert.deepEqual([...output.html.matchAll(/href="([^"]+)"/g)].map(x => x[1]), [url(locale), url(locale)]);
      assert.deepEqual(output.text.match(/https:\/\/\S+/g), [url(locale)]);
      for (const body of [output.html, output.text]) {
        assert.ok(body.includes(copy.intro));
        assert.ok(body.includes(copy.advisory));
        assert.ok(body.includes(locale === 'sw' ? 'Timu ya Jambo Finance.' : 'The Jambo Finance team.'));
        assert.doesNotMatch(body, /reply by email|reply to this email|kujibu kwa barua pepe|token=|\.pdf|SENSITIVE|USD\s*\d|\$\s*\d/i);
      }
      assert.match(output.html, /prefers-color-scheme:\s*dark/);
      assert.match(output.html, /max-width:\s*480px/);
      assert.match(output.html, new RegExp(`lang="${locale === 'sw' ? 'sw-TZ' : 'en'}"`));
      assert.doesNotMatch(output.html, /<(script|form|iframe)\b/i);
    });
  }

  for (const locale of ['en', 'sw']) {
    test(`replacement-needed ${locale} binds the exact saved request in its Intake action and fallback`, async t => {
      t.mock.method(globalThis, 'fetch', () => assert.fail('Rendering must not contact a provider.'));
      const bound = { ...fields('replacement-needed', locale), replacementRequestId, actionUrl: replacementUrl(locale) };
      const output = await renderCasePostSendNotice(bound);
      const copy = getCasePostSendNoticeContent('replacement-needed', locale, caseId);
      assert.equal(output.subject, copy.subject);
      assert.deepEqual([...output.html.matchAll(/href="([^"]+)"/g)].map(value => value[1]),
        [replacementUrl(locale), replacementUrl(locale)]);
      assert.deepEqual(output.text.match(/https:\/\/\S+/g), [replacementUrl(locale)]);
      assert.ok(output.text.includes(copy.intro));
      assert.ok(output.text.includes(copy.advisory));
      assert.doesNotMatch(output.html + output.text, /token=|\.pdf|SENSITIVE|USD\s*\d|\$\s*\d/i);
      assert.deepEqual(await renderCasePostSendNotice({ ...bound, replacementRequestId: replacementRequestId.toUpperCase() }), output);
    });
  }

  test('a bound replacement rejects a mismatched or malformed link and any unapproved input', async () => {
    for (const locale of ['en', 'sw']) {
      const bound = { ...fields('replacement-needed', locale), replacementRequestId, actionUrl: replacementUrl(locale) };
      for (const actionUrl of [
        url(locale), replacementUrl(locale).split('?')[0],
        replacementUrl(locale).replace(replacementRequestId, record.ticketId),
        replacementUrl(locale).replace(caseId, record.ticketId),
        replacementUrl(locale).replace(`/${locale}/`, locale === 'en' ? '/sw/' : '/en/'),
        replacementUrl(locale).replace('portal.example.invalid', 'other.example.invalid'),
        replacementUrl(locale).replace('https://', 'http://'),
        replacementUrl(locale).replace('/dashboard/', '/account/'),
        replacementUrl(locale).replace('replacementRequestId=', 'replacementrequestid='),
        replacementUrl(locale).replace(replacementRequestId, ''),
        replacementUrl(locale).replace(replacementRequestId, replacementRequestId.toUpperCase()),
        replacementUrl(locale).replace(replacementRequestId, replacementRequestId.replace('-', '%2D')),
        replacementUrl(locale) + `&replacementRequestId=${replacementRequestId}`,
        replacementUrl(locale) + '&token=synthetic', replacementUrl(locale) + '#request',
        replacementUrl(locale) + '\n', '/intake?replacementRequestId=' + replacementRequestId,
      ]) await assert.rejects(renderCasePostSendNotice({ ...bound, actionUrl }), /case conversation link or bound replacement link/);

      for (const changed of [
        { replacementRequestId: undefined }, { replacementRequestId: null }, { replacementRequestId: '' },
        { replacementRequestId: 'not-a-uuid' }, { replacementRequestId: 'current' },
        { replacementRequestId: replacementRequestId + '\n' },
        { replacementRequestId: replacementRequestId.replace('-4aaa-', '-3aaa-') },
        { replacementRequestId: replacementRequestId.replace('-8aaa-', '-7aaa-') },
        { message: 'SENSITIVE_REQUEST_REASON' }, { documentName: 'private.pdf' }, { amountCents: 12500 },
      ]) await assert.rejects(renderCasePostSendNotice({ ...bound, ...changed }));

      await assert.rejects(renderCasePostSendNotice({
        ...fields('replacement-needed', locale), actionUrl: replacementUrl(locale),
      }), /case conversation link or bound replacement link/);
      for (const kind of kinds.filter(kind => kind !== 'replacement-needed')) {
        await assert.rejects(renderCasePostSendNotice({ ...bound, kind }), /Only a replacement notice/);
      }
    }
  });

  test('missing and unsupported page languages use English copy and the English route', async () => {
    const english = await renderCasePostSendNotice(fields());
    for (const locale of [undefined, null, '', 'fr', 'sw-TZ', { language: 'sw' }]) {
      assert.deepEqual(await renderCasePostSendNotice({ ...fields(), locale }), english);
    }
    assert.throws(() => getCasePostSendNoticeContent('review-ready', 'fr', caseId), /locale/);
  });

  test('an unsafe link, wrong case, language, route or origin cannot enter a Client notice', async () => {
    const valid = fields();
    for (const actionUrl of [url('sw'), url('en') + '?token=synthetic', url('en') + '#return',
      url('en').replace(caseId, record.ticketId), url('en').replace('/conversation', '/intake'),
      url('en').replace('/dashboard/', '/account/'), url('en').replace('portal.example.invalid', 'other.example.invalid'),
      url('en').replace('https://', 'http://'), url('en') + '\n',
      `${origin}/en/staff/work/general-support/${caseId}`]) {
      await assert.rejects(renderCasePostSendNotice({ ...valid, actionUrl }), /case conversation link/);
    }
    for (const origin of ['http://foreign.example.invalid', 'https://name:secret@example.invalid', valid.origin + '/path']) {
      await assert.rejects(renderCasePostSendNotice({ ...valid, origin }), /origin/);
    }
  });

  test('unknown purposes, invalid IDs and private extras fail before rendering', async () => {
    for (const override of [{ kind: 'case-reply' }, { kind: '__proto__' }, { kind: 'request-changes' },
      { taxFilingCaseId: caseId + '\n' }, { taxFilingCaseId: caseId.replace('-4111-', '-3111-') },
      { taxFilingCaseId: 'CASE-EXAMPLE' }, { sentAt: new Date('invalid') },
      { message: 'SENSITIVE_USER_EXPLANATION' }, { amountCents: 12500 }, { documentName: 'private.pdf' },
      { eventId: 'domain-lookup-only' }, { returnVersionId: 'domain-lookup-only' }]) {
      await assert.rejects(renderCasePostSendNotice({ ...fields(), ...override }));
    }
  });

  test('repeatable rendering reports current portal state without claiming signature or filing success', async () => {
    for (const kind of kinds) {
      const first = await renderCasePostSendNotice(fields(kind));
      assert.deepEqual(await renderCasePostSendNotice(fields(kind)), first);
      assert.match(first.text, /check the (?:request |current )status in your case/i);
    }
    const filing = await renderCasePostSendNotice(fields('filing-update'));
    assert.match(filing.text, /federal return and any state returns separately/);
    assert.doesNotMatch(filing.text, /your federal return was transmitted|your return has been accepted/i);
    const signing = await renderCasePostSendNotice(fields('signature-request'));
    assert.match(signing.text, /Opening this link does not complete a signature or submit the return/);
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

describe('ZeptoMail local complaint intake', { skip: process.env.JAMBO_TEST_SECTION !== 'mail-feedback-local' }, () => {
  test('the Web route records one review across retries, preserves conflicts, and acknowledges only stored data',
    { timeout: 150_000 }, async t => {
      const { copyFile, mkdir, readFile, writeFile } = await import('node:fs/promises');
      const { createRequire } = await import('node:module');
      const { fileURLToPath } = await import('node:url');
      const { setTimeout } = await import('node:timers/promises');
      const web = new URL('../../../apps/web/', import.meta.url);
      const { createFixture } = await import(new URL('tests/database/fixture.mjs', web));
      const { startWorkspaceHost } = await import(new URL('tests/browser/workspace-host.mjs', web));
      const webRequire = createRequire(new URL('package.json', web));
      const { Pool } = webRequire('pg');
      const { drizzle } = webRequire('drizzle-orm/node-postgres');
      const { migrate } = webRequire('drizzle-orm/node-postgres/migrator');
      const fixture = await createFixture({ schema: 'empty' });
      const { pool } = fixture;
      const restrictedPools = [];
      t.after(async () => {
        try { await Promise.all(restrictedPools.map(connection => connection.end())); }
        finally { await fixture.close(); }
      });

      const tag = '0026_zeptomail_feedback_receipts';
      const journal = JSON.parse(await readFile(new URL('migrations/meta/_journal.json', web), 'utf8'));
      const index = journal.entries.findIndex(entry => entry.tag === tag);
      assert.equal(index, 26);
      assert.equal(journal.entries[index - 1].tag, '0025_preparation_w2_form_numbers');
      const registeredSql = await readFile(new URL(`migrations/${tag}.sql`, web), 'utf8');
      async function stage(name, entries, injectFailure = false) {
        const folder = fixture.directory + '/' + name;
        await mkdir(folder + '/meta', { recursive: true });
        await writeFile(folder + '/meta/_journal.json', JSON.stringify({ ...journal, entries }));
        for (const entry of entries) {
          const file = `${entry.tag}.sql`;
          if (injectFailure && entry.tag === tag) {
            await writeFile(folder + '/' + file, registeredSql + '\n--> statement-breakpoint\nSELECT 1 / 0;\n');
          } else {
            await copyFile(new URL('migrations/' + file, web), folder + '/' + file);
          }
        }
        return folder;
      }
      const prefix = await stage('feedback-before-0026', journal.entries.slice(0, index));
      const failure = await stage('feedback-failed-0026', journal.entries.slice(0, index + 1), true);
      const registered = await stage('feedback-through-0026', journal.entries.slice(0, index + 1));
      const database = drizzle(pool);
      const history = async () => (await pool.query('SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
      await migrate(database, { migrationsFolder: prefix });
      const previousHistory = await history();
      assert.equal(previousHistory.length, index);
      await pool.query("CREATE TABLE retained_fixture_record (id text PRIMARY KEY); INSERT INTO retained_fixture_record VALUES ('kept')");
      await assert.rejects(migrate(database, { migrationsFolder: failure }),
        error => (error.cause ?? error).code === '22012');
      const { rows: [rolledBack] } = await pool.query(`
        SELECT to_regclass('public.mail_feedback_receipt') AS receipt,
          to_regclass('public.mail_feedback_review') AS review,
          id AS retained FROM retained_fixture_record`);
      assert.deepEqual(rolledBack, { receipt: null, review: null, retained: 'kept' });
      assert.deepEqual(await history(), previousHistory);
      await migrate(database, { migrationsFolder: registered });
      const updatedHistory = await history();
      assert.equal(updatedHistory.length, index + 1);
      assert.deepEqual(updatedHistory.slice(0, -1), previousHistory);
      assert.equal(updatedHistory.at(-1).hash, createHash('sha256').update(registeredSql).digest('hex'));
      await pool.query(`
        CREATE ROLE zeptomail_feedback_ingress LOGIN NOINHERIT;
        CREATE ROLE zeptomail_feedback_reviewer LOGIN NOINHERIT;
        CREATE ROLE zeptomail_feedback_ordinary LOGIN NOINHERIT;
        GRANT USAGE ON SCHEMA public TO zeptomail_feedback_ingress, zeptomail_feedback_reviewer, zeptomail_feedback_ordinary;
        GRANT INSERT (agent_key, webhook_request_id, payload_sha256, events)
          ON public.mail_feedback_receipt TO zeptomail_feedback_ingress;
        GRANT SELECT ON public.mail_feedback_review TO zeptomail_feedback_reviewer;
      `);
      function connection(user) {
        const restricted = new Pool({ ...pool.options, user, max: 1 });
        restrictedPools.push(restricted);
        return restricted;
      }
      const ingress = connection('zeptomail_feedback_ingress');
      const reviewer = connection('zeptomail_feedback_reviewer');
      const ordinary = connection('zeptomail_feedback_ordinary');
      for (const [client, role] of [[ingress, 'zeptomail_feedback_ingress'],
        [reviewer, 'zeptomail_feedback_reviewer'], [ordinary, 'zeptomail_feedback_ordinary']]) {
        const { rows: [identity] } = await client.query('SELECT current_user AS role, inet_server_addr() AS address');
        assert.deepEqual(identity, { role, address: null });
      }

      const { rows: arbiters } = await pool.query(`
        SELECT pg_get_constraintdef(c.oid) AS constraint
        FROM pg_index i LEFT JOIN pg_constraint c ON c.conindid = i.indexrelid
        WHERE i.indrelid = 'public.mail_feedback_receipt'::regclass
          AND (i.indisunique OR i.indisexclusion)`);
      assert.deepEqual(arbiters, [{ constraint: 'PRIMARY KEY (agent_key, webhook_request_id, payload_sha256)' }]);

      const denied = { code: '42501' };
      await assert.rejects(ingress.query('SELECT * FROM public.mail_feedback_receipt'), denied);
      await assert.rejects(ingress.query('SELECT * FROM public.mail_feedback_review'), denied);
      await assert.rejects(ingress.query('UPDATE public.mail_feedback_receipt SET received_at = now()'), denied);
      await assert.rejects(ingress.query('DELETE FROM public.mail_feedback_receipt'), denied);
      await assert.rejects(ingress.query(`
        INSERT INTO public.mail_feedback_receipt (agent_key, webhook_request_id, payload_sha256, events, received_at)
        VALUES ('local-fixture-agent', 'unauthorized-timestamp', repeat('0',64), '[{}]', now())`), denied);
      await assert.rejects(reviewer.query('SELECT * FROM public.mail_feedback_receipt'), denied);
      await assert.rejects(reviewer.query('DELETE FROM public.mail_feedback_receipt'), denied);
      await assert.rejects(ordinary.query('SELECT * FROM public.mail_feedback_review'), denied);

      const agentKey = 'local-fixture-agent';
      const signingSecret = 'local-fixture-signing-secret';
      assert.equal(pool.options.host, fixture.directory);
      const databaseUrl = new URL('postgresql://zeptomail_feedback_ingress@localhost:' + pool.options.port + '/postgres');
      databaseUrl.searchParams.set('host', fixture.directory);
      databaseUrl.searchParams.set('sslmode', 'disable');
      const route = '/api/mail-feedback/zeptomail';
      const fixtureFile = fileURLToPath(new URL('tests/browser/staff-password-reset-fixture.tsx', web));

      function complaint(webhookId, messageId) {
        const payload = {
          mailagent_key: agentKey, webhook_request_id: webhookId, event_name: ['fbl_complaint'],
          event_message: [{
            request_id: messageId, email_info: { object: 'fbl_complaint' },
            event_data: [{ object: 'fbl_complaint', details: [{ fblFrom: 'synthetic-private-review@example.invalid', ip: '192.0.2.22' }] }],
          }],
        };
        return new URLSearchParams({ event: JSON.stringify(payload) }).toString();
      }

      async function post(origin, body, key = signingSecret) {
        const headers = { 'content-type': 'application/x-www-form-urlencoded' };
        if (key !== null) {
          const signature = createHmac('sha256', key).update(body).digest('base64');
          headers['producer-signature'] = 'ts=' + Date.now() + ';s=' + encodeURIComponent(signature) + ';s-algorithm=HmacSHA256';
        }
        const response = await fetch(origin + route, {
          method: 'POST', body, headers, redirect: 'error', signal: AbortSignal.timeout(18_000),
        });
        assert.equal(await response.text(), '');
        assert.equal(response.headers.get('cache-control'), 'no-store');
        return response.status;
      }

      async function reviews() {
        const result = await reviewer.query(
          'SELECT review_state, variant_count::int AS variant_count FROM public.mail_feedback_review ORDER BY variant_count, review_state',
        );
        return result.rows;
      }

      async function receiverConnections() {
        const { rows } = await pool.query(`
          SELECT DISTINCT usename AS role, client_addr AS address FROM pg_stat_activity
          WHERE datname = current_database() AND application_name = 'jambo_finance_zeptomail_feedback'`);
        return rows;
      }

      async function runWeb(enabled, check) {
        await startWorkspaceHost({
          fixtureFile,
          async prepare({ temporaryDirectory, appDirectory }) {
            const routeDirectory = appDirectory + route;
            await mkdir(routeDirectory, { recursive: true });
            // Compile the actual route and server module in the existing Next test host.
            await copyFile(new URL('src/app' + route + '/route.ts', web), routeDirectory + '/route.ts');
            await writeFile(appDirectory + '/page.tsx', 'export default function Page() { return null; }\n');
            await writeFile(appDirectory + '/review.css', '');
            const settings = [
              'CASE_SUPPORT_QUEUE_NOTICE_ENABLED=false',
              'GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED=false',
              ...(enabled ? [
                'ZEPTOMAIL_FEEDBACK_ENABLED=true',
                'ZEPTOMAIL_FEEDBACK_AGENT_KEY=' + agentKey,
                'ZEPTOMAIL_FEEDBACK_SIGNING_KEY=' + signingSecret,
                'ZEPTOMAIL_FEEDBACK_DATABASE_URL=' + databaseUrl,
              ] : ['ZEPTOMAIL_FEEDBACK_DATABASE_URL=invalid-disabled-fixture']),
            ];
            await writeFile(temporaryDirectory + '/.env.local', settings.join('\n') + '\n', { mode: 0o600 });
          },
          async onReady({ child, publicOrigin }) {
            const deadline = Date.now() + 18_000;
            let status;
            while (status === undefined) {
              try {
                status = await post(publicOrigin, 'event=%7B%7D', null);
              } catch (error) {
                if (!(error instanceof TypeError) || error.cause?.code !== 'ECONNREFUSED'
                  || Date.now() >= deadline || child.exitCode !== null) throw error;
                await setTimeout(100);
              }
            }
            assert.equal(status, enabled ? 401 : 404);
            await check(publicOrigin);
            child.kill('SIGTERM');
          },
        });
      }

      const providerRequestId = 'local-outbound-request';
      const body = complaint('local-webhook', providerRequestId);
      await runWeb(true, async origin => {
        assert.equal(await post(origin, body, 'incorrect-fixture-secret'), 401);
        assert.deepEqual(await reviews(), []);
        assert.deepEqual(await receiverConnections(), []);
        assert.deepEqual(await Promise.all(Array.from({ length: 8 }, () => post(origin, body))), Array(8).fill(200));
        assert.equal(await post(origin, body), 200);
        assert.deepEqual(await receiverConnections(), [{ role: 'zeptomail_feedback_ingress', address: null }]);
        assert.deepEqual(await reviews(), [{ review_state: 'complaint-review', variant_count: 1 }]);
        const { rows: receipts } = await pool.query('SELECT events FROM public.mail_feedback_receipt');
        assert.deepEqual(receipts, [{ events: [{ kind: 'complaint-review', providerRequestId, recipient: null, clientReference: null }] }]);

        const conflicting = complaint('local-webhook', 'local-other-outbound-request');
        assert.equal(await post(origin, conflicting), 200);
        assert.equal(await post(origin, conflicting), 200);
        assert.deepEqual(await reviews(), [{ review_state: 'payload-conflict', variant_count: 2 }]);

        const later = complaint('local-after-outage', 'local-later-request');
        await pool.query('ALTER TABLE public.mail_feedback_receipt RENAME TO mail_feedback_fixture_unavailable');
        try {
          assert.equal(await post(origin, later, 'incorrect-fixture-secret'), 401);
          assert.equal(await post(origin, later), 503);
        } finally {
          await pool.query('ALTER TABLE public.mail_feedback_fixture_unavailable RENAME TO mail_feedback_receipt');
        }
        assert.deepEqual(await reviews(), [{ review_state: 'payload-conflict', variant_count: 2 }]);
        assert.equal(await post(origin, later), 200);
        assert.equal(await post(origin, later), 200);
      });

      const expected = [
        { review_state: 'complaint-review', variant_count: 1 },
        { review_state: 'payload-conflict', variant_count: 2 },
      ];
      await runWeb(true, async origin => {
        assert.equal(await post(origin, body), 200);
        assert.deepEqual(await reviews(), expected);
      });
      await runWeb(false, async origin => {
        assert.equal(await post(origin, complaint('disabled-webhook', 'disabled-complaint')), 404);
        await migrate(database, { migrationsFolder: registered });
        assert.deepEqual(await history(), updatedHistory);
        assert.deepEqual(await reviews(), expected);
        assert.deepEqual(await receiverConnections(), []);
        const { rows } = await pool.query('SELECT id FROM retained_fixture_record');
        assert.deepEqual(rows, [{ id: 'kept' }]);
      });
    });
});
