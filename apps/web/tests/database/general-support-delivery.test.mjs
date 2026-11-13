import { PostgresDeliveryRepository } from '../../../worker/dist/postgres-repository.js';
import { createDeliveryProcessor } from '../../../worker/dist/process-delivery.js';
import { reviewDeliveries } from '../../../worker/dist/review.js';
import { startWorker } from '../../../worker/dist/main.js';
import { buildGeneralSupportMailGrantStatements } from '../../scripts/general-support-mail-permissions.mjs';
import { buildGeneralSupportGrantStatements } from '../../scripts/general-support-permissions.mjs';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { createGeneralSupportMailFixture } from './general-support-mail-fixture.mjs';
import { createGeneralSupportRuntime } from './general-support-runtime.mjs';
import { deliveryQueueName, deliveryReviewReason } from '@jambo-finance/mail/contracts';
import { decryptProofCode, readDeliveryKey } from '@jambo-finance/mail/crypto';
import { createDeliveryQueue, enqueueSupportNotice, fromDrizzle, replayDelivery } from '@jambo-finance/mail/queue';
import { readMailWorkerSnapshot } from '@jambo-finance/mail/wake';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import process from 'node:process';
import test, { describe } from 'node:test';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';

describe('Delivery', () => {
  const requireMail = createRequire(new URL('../../../../packages/mail/package.json', import.meta.url));
  const { PgBoss } = requireMail('pg-boss');
  const deliveryKey = Buffer.alloc(32, 23);
  const origin = 'https://delivery-fixture.example.invalid';

  test('durable general-support delivery on actual disposable PostgreSQL and pg-boss', { timeout: 180000 }, async t => {
    const fixture = await createGeneralSupportMailFixture();
    const { pool } = fixture;
    let boss;
    t.after(async () => {
      try { if (boss) await boss.stop({ graceful: true, timeout: 5000 }); }
      finally { await fixture.close(); }
    });
    const database = drizzle(pool);
    const producer = createDeliveryQueue({ deliveryKey });
    const repository = new PostgresDeliveryRepository(pool);
    const requesterId = 'general-delivery-synthetic-requester';
    const staffId = 'general-delivery-synthetic-staff';
    const requesterEmail = 'general-delivery-requester@example.invalid';
    const queueErrors = [];
    const checked = value => { assert.match(value, /^[a-z_]+$/); return `"${value}"`; };
    const query = (runner, text, values) => runner.executeSql ? runner.executeSql(text, values) : runner.query(text, values);
    async function insert(table, fields, runner = pool) {
      const columns = Object.keys(fields);
      const result = await query(runner, `INSERT INTO ${checked(table)} (${columns.map(checked).join(',')})
      VALUES (${columns.map((_, index) => `$${index + 1}`).join(',')}) RETURNING *`, Object.values(fields));
      return result.rows[0];
    }
    async function delivery(id) {
      return (await pool.query('SELECT * FROM mail_delivery WHERE id=$1', [id])).rows[0];
    }
    async function clock() {
      return (await pool.query("SELECT date_trunc('milliseconds',clock_timestamp()) AS now")).rows[0].now;
    }
    const transaction = action => database.transaction(tx => action(fromDrizzle(tx, sql)));
    async function scenario(name, action) {
      await t.test(name, { timeout: 20000 }, async () => {
        // This is only the verified disposable fixture. No worker runs concurrently;
        // queue rows from previous independent scenarios are intentionally isolated.
        await pool.query('DELETE FROM application_jobs.job WHERE name=$1', [deliveryQueueName]);
        await action();
      });
    }
    async function proof({ expired = false } = {}) {
      const now = await clock();
      const created = new Date(now.getTime() - (expired ? 11 * 60_000 : 1000));
      const expiresAt = new Date(now.getTime() + (expired ? -60_000 : 9 * 60_000));
      const ticketId = randomUUID(), guestId = randomUUID(), email = `${randomUUID()}@example.invalid`;
      const access = await insert('general_support_guest_access', {
        ticket_id: ticketId, guest_id: guestId, email, browser_digest: randomBytes(32).toString('hex'),
        created_at: created, updated_at: created,
      });
      const challenge = await insert('general_support_guest_challenge', {
        access_id: access.id, generation: 1, recipient_email: email, code_digest: 'a'.repeat(64),
        eligible: true, request_id: randomUUID(), expires_at: expiresAt, created_at: created,
      });
      const input = { deliveryId: randomUUID(), challengeId: challenge.id, ticketId, guestId,
        generation: 1, recipientEmail: email, locale: 'en', origin, expiresAt, code: '394827' };
      await transaction(db => producer.enqueueProofCode(db, input));
      return { access, challenge, input, id: input.deliveryId };
    }
    async function thread({ guest = false, kind = 'staff-reply', contributionRole = 'staff' } = {}, runner = pool) {
      const guestId = guest ? randomUUID() : null;
      const email = guest ? `${randomUUID()}@example.invalid` : requesterEmail;
      const ticket = await insert('general_support_ticket', {
        requester_user_id: guest ? null : requesterId, requester_guest_id: guestId, requester_email: email,
        subject: 'Synthetic private subject: delivery fixture', creation_request_id: randomUUID(),
        last_message_number: kind === 'staff-reply' ? 2 : 1, revision: kind === 'received' ? 1 : 2,
        ...(kind === 'resolved' ? { status: 'resolved', resolved_by_user_id: staffId, resolved_at: new Date() } : {}),
      }, runner);
      const initial = await insert('general_support_message', {
        ticket_id: ticket.id, message_number: 1, author_user_id: guest ? null : requesterId,
        author_guest_id: guestId, author_role: guest ? 'guest' : 'requester', request_id: ticket.creation_request_id,
        body: 'Synthetic private requester message: not in a notice.',
      }, runner);
      const created = await insert('general_support_event', {
        ticket_id: ticket.id, actor_kind: guest ? 'guest' : 'user', actor_user_id: guest ? null : requesterId,
        actor_session_id: guest ? null : 'synthetic-requester-session', actor_guest_id: guestId,
        actor_proof_id: guest ? randomUUID() : null, request_id: ticket.creation_request_id,
        action: 'ticket.created', revision: 1, message_id: initial.id,
      }, runner);
      let event = created;
      if (kind === 'staff-reply') {
        const actorId = contributionRole === 'requester' ? requesterId : staffId;
        const message = await insert('general_support_message', {
          ticket_id: ticket.id, message_number: 2, author_user_id: actorId, author_role: contributionRole,
          request_id: randomUUID(), body: 'Synthetic private staff message: not in a notice.',
        }, runner);
        event = await insert('general_support_event', {
          ticket_id: ticket.id, actor_kind: 'user', actor_user_id: actorId, actor_session_id: 'synthetic-staff-session',
          request_id: message.request_id, action: 'message.created', previous_revision: 1, revision: 2, message_id: message.id,
        }, runner);
      } else if (kind === 'resolved') {
        event = await insert('general_support_event', {
          ticket_id: ticket.id, actor_kind: 'user', actor_user_id: staffId, actor_session_id: 'synthetic-staff-session',
          request_id: randomUUID(), action: 'ticket.resolved', previous_revision: 1, revision: 2,
        }, runner);
      }
      return { ticket, event, email, guestId, kind };
    }
    async function notice(source, changes = {}, runner) {
      const input = { deliveryId: randomUUID(), eventId: source.event.id, ticketId: source.ticket.id,
        recipient: source.guestId ? { userId: null, guestId: source.guestId } : { userId: requesterId, guestId: null },
        recipientEmail: source.email, locale: 'sw', origin, kind: source.kind, ...changes };
      if (runner) await enqueueSupportNotice(runner, input);
      else await transaction(db => enqueueSupportNotice(db, input));
      return { id: input.deliveryId, input };
    }
    function processor({ sender, customRepository = repository } = {}) {
      const messages = [], logs = [];
      const process = createDeliveryProcessor({ repository: customRepository, deliveryKey, origin,
        async send(message, signal) {
          assert.ok(signal); messages.push(message);
          return sender ? sender(message) : 'synthetic-ses-acceptance';
        }, log(event) { logs.push(event); } });
      return { process, messages, logs };
    }
    async function failedQueueJob(id) {
      await pool.query('UPDATE application_jobs.job SET retry_limit=0 WHERE name=$1 AND id=$2', [deliveryQueueName, id]);
      const jobs = await boss.fetch(deliveryQueueName, { batchSize: 25 });
      const job = jobs.find(value => value.id === id);
      assert.ok(job, 'The actual library claims the fixture job');
      await boss.fail(deliveryQueueName, job, { code: 'synthetic-reviewed-failure' });
      const row = (await pool.query('SELECT state FROM application_jobs.job WHERE name=$1 AND id=$2', [deliveryQueueName, id])).rows[0];
      assert.equal(row.state, 'failed');
    }
    const review = (row, extra = {}) => transaction(db => replayDelivery(db, {
      deliveryId: row.id, expectedRevision: row.revision, reviewId: randomUUID(), acknowledgeDuplicateRisk: true, ...extra,
    }));

    await insert('user', { id: requesterId, name: 'Synthetic Requester', email: requesterEmail, email_verified: true });
    await insert('user', { id: staffId, name: 'Synthetic Staff', email: 'general-delivery-staff@example.invalid', email_verified: true });
    const authBefore = (await pool.query('SELECT * FROM "user" ORDER BY id')).rows;
    boss = new PgBoss({ db: { executeSql: (text, values) => pool.query(text, values) }, schema: 'application_jobs',
      migrate: false, createSchema: false, supervise: false, schedule: false, useListenNotify: false, persistWarnings: false });
    boss.on('error', error => queueErrors.push(error));
    await boss.start({ attempts: 1 });
    assert.equal(await boss.schemaVersion(), 46);

    await scenario('domain row, delivery intent and ID-only job roll back on the same Drizzle transaction', async () => {
      let rolledTicket, rolledDelivery;
      await assert.rejects(transaction(async db => {
        const source = await thread({ kind: 'received' }, db); rolledTicket = source.ticket.id;
        const queued = await notice(source, {}, db); rolledDelivery = queued.id;
        throw new Error('synthetic rollback marker');
      }), /synthetic rollback marker/);
      assert.equal((await pool.query('SELECT id FROM general_support_ticket WHERE id=$1', [rolledTicket])).rowCount, 0);
      assert.equal((await pool.query('SELECT id FROM mail_delivery WHERE id=$1', [rolledDelivery])).rowCount, 0);
      assert.equal((await pool.query("SELECT id FROM application_jobs.job WHERE data->>'deliveryId'=$1", [rolledDelivery])).rowCount, 0);
    });

    await scenario('documented producer rows are ID-only and actual pg-boss fetches/completes immediate and expiry jobs', async () => {
      const value = await proof();
      const jobs = (await pool.query("SELECT * FROM application_jobs.job WHERE data->>'deliveryId'=$1 ORDER BY start_after", [value.id])).rows;
      assert.equal(jobs.length, 2); assert.notEqual(jobs[0].id, jobs[1].id);
      for (const row of jobs) {
        assert.deepEqual(row.data, { deliveryId: value.id }); assert.equal(row.policy, 'standard');
        assert.equal(row.retry_limit, 5); assert.equal(row.retry_delay, 30); assert.equal(row.retry_delay_max, 900);
        assert.equal(row.retry_backoff, true); assert.equal(row.expire_seconds, 120); assert.equal(row.deletion_seconds, 604800);
        assert.ok(!JSON.stringify(row.data).includes(value.input.code));
        assert.ok(!JSON.stringify(row.data).includes(value.input.recipientEmail));
      }
      const immediate = await boss.fetch(deliveryQueueName, { batchSize: 25 });
      assert.equal(immediate.length, 1); assert.equal(immediate[0].id, value.id);
      await boss.complete(deliveryQueueName, immediate[0]);
      assert.equal((await boss.fetch(deliveryQueueName)).length, 0, 'Delayed expiry work stays delayed');
      const expiry = await boss.fetch(deliveryQueueName, { ignoreStartAfter: true });
      assert.equal(expiry.length, 1); assert.equal(expiry[0].id, jobs[1].id);
      await boss.complete(deliveryQueueName, expiry[0]);
    });

    await scenario('pending NULL access expiry sends its current code once and saved acceptance prevents acknowledgement-loss resend', async () => {
      const value = await proof(), work = processor();
      assert.equal(value.access.expires_at, null);
      assert.equal((await work.process(value.id)).state, 'accepted');
      assert.equal((await work.process(value.id)).state, 'already-terminal');
      assert.equal(work.messages.length, 1); assert.ok(work.messages[0].html.includes(value.input.code));
      const row = await delivery(value.id);
      assert.equal(row.state, 'accepted'); assert.equal(row.attempts, 1); assert.equal(row.attempt_token, null);
      assert.equal(row.provider_message_id, 'synthetic-ses-acceptance'); assert.equal(row.encrypted_payload, null);
      assert.equal(row.payload_purge_reason, 'accepted'); assert.ok(row.payload_purged_at);
      const logs = JSON.stringify(work.logs);
      for (const privateValue of [value.input.code, value.input.recipientEmail, value.input.challengeId, value.input.ticketId, 'synthetic-ses-acceptance']) assert.ok(!logs.includes(privateValue));
    });

    await scenario('a provider timeout holds the notice and duplicate queue work does not send it', async () => {
      const value = await notice(await thread());
      const work = processor({ sender() { throw new Error('Synthetic private transport detail'); } });
      assert.equal((await work.process(value.id)).state, 'failed');
      const held = await delivery(value.id);
      assert.equal(held.state, 'failed'); assert.equal(held.attempts, 1);
      assert.equal(held.last_failure_code, 'transport-failed'); assert.ok(held.failed_at);
      assert.equal(held.attempt_token, null);
      assert.equal((await work.process(value.id)).state, 'failed');
      assert.equal(work.messages.length, 1);
    });

    await scenario('known pre-send failures retain their bounded retry budget', async () => {
      const value = await notice(await thread());
      const work = processor({ customRepository: {
        claim: id => repository.claim(id),
        async eligibility() { throw new Error('Synthetic eligibility interruption'); },
        failed: (record, code, terminal) => repository.failed(record, code, terminal),
      } });
      for (let attempt = 0; attempt < 6; attempt++) await assert.rejects(work.process(value.id), /retry or review/);
      const row = await delivery(value.id); assert.equal(row.state, 'failed'); assert.equal(row.attempts, 6);
      assert.equal(row.last_failure_code, 'eligibility-unavailable'); assert.ok(row.failed_at);
      assert.equal((await work.process(value.id)).state, 'already-terminal'); assert.equal(work.messages.length, 0);
    });

    await scenario('receipt and hold write loss recover through an expired lease without resending', async () => {
      const value = await notice(await thread());
      const interrupted = processor({ customRepository: {
        claim: id => repository.claim(id), eligibility: record => repository.eligibility(record),
        skipped: (record, reason) => repository.skipped(record, reason),
        async failed() { throw new Error('Synthetic hold write unavailable'); },
        async accepted() { throw new Error('Synthetic acceptance-receipt interruption'); },
      } });
      await assert.rejects(interrupted.process(value.id), /hold write unavailable/);
      const ambiguous = await delivery(value.id); assert.equal(ambiguous.state, 'sending');
      assert.equal(ambiguous.provider_message_id, null); assert.equal(ambiguous.last_failure_code, null);
      assert.equal(interrupted.messages.length, 1); assert.ok(!interrupted.logs.some(row => row.state === 'accepted'));
      await pool.query("UPDATE mail_delivery SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [value.id]);
      const recovery = processor(); assert.equal((await recovery.process(value.id)).state, 'failed');
      assert.equal(recovery.messages.length, 0);
      const held = await delivery(value.id);
      assert.equal(held.attempts, 1); assert.equal(held.last_failure_code, 'transport-failed');
    });

    await scenario('a committed receipt survives a lost database acknowledgement', async () => {
      const value = await notice(await thread());
      const work = processor({ customRepository: {
        claim: id => repository.claim(id), eligibility: record => repository.eligibility(record),
        failed: (record, code, terminal) => repository.failed(record, code, terminal),
        async accepted(record, id) {
          assert.equal(await repository.accepted(record, id), true);
          throw new Error('Synthetic acknowledgement lost after commit');
        },
      } });
      await assert.rejects(work.process(value.id), /retry or review/);
      assert.equal((await work.process(value.id)).state, 'already-terminal');
      assert.equal((await delivery(value.id)).state, 'accepted'); assert.equal(work.messages.length, 1);
    });

    await scenario('concurrent claims serialize and an expired lease is held while old writes stay fenced', async () => {
      const value = await notice(await thread());
      const claims = await Promise.allSettled([repository.claim(value.id), repository.claim(value.id)]);
      assert.equal(claims.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(claims.filter(result => result.status === 'rejected').length, 1);
      const original = claims.find(result => result.status === 'fulfilled').value;
      await pool.query("UPDATE mail_delivery SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [value.id]);
      assert.equal(await repository.claim(value.id), 'review-required');
      assert.equal(await repository.accepted(original, 'stale-provider-id'), false);
      assert.equal(await repository.failed(original, 'transport-failed', true), false);
      assert.equal(await repository.skipped(original, 'recipient-unavailable'), false);
      assert.equal((await delivery(value.id)).attempt_token, null);
      assert.equal((await delivery(value.id)).state, 'failed');
    });

    await scenario('expired, superseded, consumed and ineligible challenges are skipped without SES', async () => {
      for (const kind of ['expired', 'superseded', 'consumed', 'revoked']) {
        const value = await proof();
        if (kind === 'expired') {
          const now = await clock();
          await pool.query('UPDATE general_support_guest_challenge SET created_at=$2,expires_at=$3 WHERE id=$1',
            [value.challenge.id, new Date(now.getTime() - 11 * 60_000), new Date(now.getTime() - 60_000)]);
        }
        if (kind === 'superseded') await pool.query('UPDATE general_support_guest_challenge SET superseded_at=clock_timestamp() WHERE id=$1', [value.challenge.id]);
        if (kind === 'consumed') await pool.query('UPDATE general_support_guest_challenge SET consumed_at=clock_timestamp(),verified_request_id=$2,verified_request_digest=$3 WHERE id=$1', [value.challenge.id, randomUUID(), 'b'.repeat(64)]);
        if (kind === 'revoked') await pool.query('UPDATE general_support_guest_challenge SET eligible=false WHERE id=$1', [value.challenge.id]);
        const work = processor(); assert.equal((await work.process(value.id)).reason, kind);
        assert.equal(work.messages.length, 0); const row = await delivery(value.id);
        assert.equal(row.state, 'skipped'); assert.equal(row.encrypted_payload, null); assert.equal(row.payload_purge_reason, 'skipped');
      }
    });

    await scenario('generation changes and contact mismatches cannot reuse a previously queued code', async () => {
      const generation = await proof();
      await pool.query('UPDATE general_support_guest_access SET challenge_generation=2 WHERE id=$1', [generation.access.id]);
      const work = processor(); assert.equal((await work.process(generation.id)).reason, 'superseded');
      const contact = await proof();
      await pool.query('UPDATE general_support_guest_challenge SET recipient_email=$2 WHERE id=$1', [contact.challenge.id, 'other@example.invalid']);
      assert.equal((await work.process(contact.id)).reason, 'recipient-unavailable'); assert.equal(work.messages.length, 0);
    });

    await scenario('durable expiry cleanup purges failed and live-attempt ciphertext without replacing state or token', async () => {
      for (const state of ['failed', 'sending']) {
        const value = await proof({ expired: true }), token = randomUUID();
        if (state === 'failed') await pool.query("UPDATE mail_delivery SET state='failed',failed_at=clock_timestamp(),last_failure_code='transport-failed' WHERE id=$1", [value.id]);
        else await pool.query("UPDATE mail_delivery SET state='sending',attempts=1,attempt_token=$2,lease_expires_at=clock_timestamp()+interval '1 minute',last_attempt_at=clock_timestamp() WHERE id=$1", [value.id, token]);
        const before = await delivery(value.id);
        assert.equal(await repository.claim(value.id), state === 'failed' ? 'review-required' : null);
        const after = await delivery(value.id); assert.equal(after.encrypted_payload, null); assert.equal(after.payload_purge_reason, 'expired');
        assert.equal(after.state, before.state); assert.equal(after.attempt_token, before.attempt_token);
        assert.deepEqual(after.lease_expires_at, before.lease_expires_at); assert.deepEqual(after.failed_at, before.failed_at);
        assert.equal(after.last_failure_code, before.last_failure_code); assert.ok(after.payload_purged_at >= after.created_at);
      }
    });

    await scenario('successful consumption and ciphertext purge are atomic even while a delivery lease is live', async () => {
      const value = await proof(); const claimed = await repository.claim(value.id);
      const consume = db => query(db, `UPDATE general_support_guest_challenge SET consumed_at=clock_timestamp(),
      verified_request_id=$2,verified_request_digest=$3 WHERE id=$1`, [value.challenge.id, randomUUID(), 'c'.repeat(64)]);
      const purge = db => query(db, `UPDATE mail_delivery SET encrypted_payload=NULL,payload_purged_at=clock_timestamp(),
      payload_purge_reason='consumed',revision=revision+1,updated_at=clock_timestamp() WHERE id=$1`, [value.id]);
      await assert.rejects(transaction(async db => { await consume(db); await purge(db); throw new Error('synthetic consume rollback'); }), /consume rollback/);
      assert.equal((await pool.query('SELECT consumed_at FROM general_support_guest_challenge WHERE id=$1', [value.challenge.id])).rows[0].consumed_at, null);
      assert.ok((await delivery(value.id)).encrypted_payload);
      await transaction(async db => { await consume(db); await purge(db); });
      const row = await delivery(value.id); assert.equal(row.state, 'sending'); assert.equal(row.attempt_token, claimed.attemptToken);
      assert.equal(row.payload_purge_reason, 'consumed'); assert.equal(row.encrypted_payload, null);
      await pool.query("UPDATE mail_delivery SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [value.id]);
      const work = processor();
      // Consumption proves the code is unusable. It does not establish what
      // happened to the previous provider request.
      assert.equal((await work.process(value.id)).reason, 'transport-failed');
      assert.equal(work.messages.length, 0);
      const held = await delivery(value.id);
      assert.equal(held.state, 'failed');
      assert.equal(held.attempt_token, null);
      assert.equal(held.encrypted_payload, null);
      assert.equal(held.payload_purge_reason, 'consumed');
    });

    await scenario('guest notice uses exact retained verified contact even after browser access closes', async () => {
      const source = await thread({ guest: true }), value = await notice(source);
      const now = await clock(), created = new Date(now.getTime() - 61 * 60_000), verified = new Date(now.getTime() - 60 * 60_000);
      await insert('general_support_guest_access', { ticket_id: source.ticket.id, guest_id: source.guestId,
        email: source.email, browser_digest: randomBytes(32).toString('hex'), state: 'closed',
        created_at: created, updated_at: now, verified_at: verified,
        expires_at: new Date(verified.getTime() + 30 * 60_000), closed_at: now });
      const work = processor(); assert.equal((await work.process(value.id)).state, 'accepted');
      assert.ok(work.messages[0].html.includes(`/sw/support/${source.ticket.id}`));
      const unverified = await notice(await thread({ guest: true }));
      assert.equal((await work.process(unverified.id)).reason, 'recipient-unavailable'); assert.equal(work.messages.length, 1);
    });

    await scenario('wrong-ticket events and requester-authored messages cannot become staff-reply notices', async () => {
      const a = await thread(), b = await thread();
      const wrongTicket = await notice(a, { eventId: b.event.id }), requesterMessage = await notice(await thread({ contributionRole: 'requester' }));
      const work = processor();
      assert.equal((await work.process(wrongTicket.id)).reason, 'source-unavailable');
      assert.equal((await work.process(requesterMessage.id)).reason, 'source-unavailable'); assert.equal(work.messages.length, 0);
    });

    await scenario('exact producer retries retain one intent and changed correlation is rejected', async () => {
      const source = await thread({ kind: 'received' }), value = await notice(source);
      assert.equal(await transaction(db => enqueueSupportNotice(db, value.input)), value.id);
      assert.equal((await pool.query('SELECT id FROM mail_delivery WHERE source_id=$1', [source.event.id])).rowCount, 1);
      assert.equal((await pool.query("SELECT id FROM application_jobs.job WHERE data->>'deliveryId'=$1", [value.id])).rowCount, 1);
      await assert.rejects(transaction(db => enqueueSupportNotice(db, { ...value.input, recipientEmail: 'other@example.invalid' })), /correlation conflicts/);
      const code = await proof(); await transaction(db => producer.enqueueProofCode(db, code.input));
      assert.equal((await pool.query("SELECT id FROM application_jobs.job WHERE data->>'deliveryId'=$1", [code.id])).rowCount, 2);
      await assert.rejects(transaction(db => producer.enqueueProofCode(db, { ...code.input, code: '000000' })), /payload conflicts/);
    });

    await scenario('reviewed replay requires settled failure, current revision, explicit acknowledgement and no queued work', async () => {
      const value = await notice(await thread()); const claim = await repository.claim(value.id);
      assert.equal(await repository.failed(claim, 'transport-failed', true), true);
      let row = await delivery(value.id);
      await assert.rejects(review(row), /not eligible/, 'An original created job prevents replay');
      const missingFailure = await notice(await thread());
      const missingClaim = await repository.claim(missingFailure.id); await repository.failed(missingClaim, 'transport-failed', true);
      await pool.query('DELETE FROM application_jobs.job WHERE name=$1 AND id=$2', [deliveryQueueName, missingFailure.id]);
      await assert.rejects(review(await delivery(missingFailure.id)), /not eligible/, 'No retained settled failed job means no replay');
      await failedQueueJob(value.id); row = await delivery(value.id);
      await assert.rejects(review(row, { expectedRevision: row.revision + 1 }), /not eligible/);
      await assert.rejects(review(row, { acknowledgeDuplicateRisk: false }), /acknowledgement required/);
      const blocker = randomUUID();
      await pool.query('INSERT INTO application_jobs.job(id,name,data,policy) VALUES ($1,$2,$3::jsonb,\'standard\')', [blocker, deliveryQueueName, JSON.stringify({ deliveryId: value.id })]);
      await assert.rejects(review(row), /not eligible/);
      await pool.query('DELETE FROM application_jobs.job WHERE name=$1 AND id=$2', [deliveryQueueName, blocker]);
      const jobId = await review(row); assert.notEqual(jobId, value.id);
      const replayed = await delivery(value.id); assert.equal(replayed.state, 'pending'); assert.equal(replayed.attempts, 0);
      assert.equal(replayed.replay_count, 1); assert.ok(replayed.replay_review_id); assert.equal(replayed.attempt_token, null);
      assert.deepEqual((await pool.query('SELECT data FROM application_jobs.job WHERE name=$1 AND id=$2', [deliveryQueueName, jobId])).rows[0].data, { deliveryId: value.id });
      await assert.rejects(review(row), /not eligible/);
      const work = processor(); assert.equal((await work.process(value.id)).state, 'accepted');
    });

    await scenario('only a queue settlement with the review marker admits replay of a held delivery', async () => {
      for (const reason of ['ordinary-completion', deliveryReviewReason]) {
        const value = await notice(await thread());
        const work = processor({ sender() { throw new Error('Synthetic ambiguous acceptance'); } });
        assert.equal((await work.process(value.id)).state, 'failed');
        const jobs = await boss.fetch(deliveryQueueName, { batchSize: 100, includeMetadata: true });
        const job = jobs.find(row => row.id === value.id);
        assert.ok(job);
        await boss.complete(deliveryQueueName, { id: job.id, retryCount: job.retryCount }, { reason });
        const queue = (await pool.query('SELECT state,output FROM application_jobs.job WHERE id=$1', [value.id])).rows[0];
        assert.deepEqual(queue, { state: 'completed', output: { reason } });
        const held = await delivery(value.id);
        if (reason === deliveryReviewReason) assert.notEqual(await review(held), value.id);
        else await assert.rejects(review(held), /not eligible/);
        assert.equal(work.messages.length, 1);
      }
    });

    await scenario('proof-code replay is refused and inspection contains only safe failure metadata', async () => {
      const value = await proof(); const claim = await repository.claim(value.id);
      await repository.failed(claim, 'transport-failed', true);
      await failedQueueJob(value.id);
      await pool.query("DELETE FROM application_jobs.job WHERE name=$1 AND data->>'deliveryId'=$2 AND id!=$2::uuid", [deliveryQueueName, value.id]);
      await assert.rejects(review(await delivery(value.id)), /not eligible/);
      const address = new URL('postgresql://localhost/postgres');
      address.username = pool.options.user; address.searchParams.set('host', fixture.directory);
      address.searchParams.set('port', String(pool.options.port));
      const inspected = await reviewDeliveries(['inspect'], address.href);
      assert.ok(inspected.some(row => row.id === value.id));
      const publicMetadata = JSON.stringify(inspected);
      for (const privateValue of [value.input.code, value.input.recipientEmail, value.input.challengeId,
        value.input.ticketId, 'Synthetic private', 'synthetic-ses-acceptance']) assert.ok(!publicMetadata.includes(privateValue));
      for (const row of inspected) for (const key of Object.keys(row)) assert.ok(!['recipient_email', 'encrypted_payload', 'code_digest', 'provider_message_id', 'ticket_id'].includes(key));
    });

    assert.deepEqual((await pool.query('SELECT * FROM "user" ORDER BY id')).rows, authBefore, 'Worker delivery does not mutate Auth identities');
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM session')).rows[0].count, 0);
    assert.deepEqual(queueErrors, [], 'Actual pg-boss lifecycle raised no unobserved errors');
  });
});

describe('Notifications', () => {
  const require = createRequire(new URL('../../package.json', import.meta.url)), { Pool } = require('pg');
  const { Headers, Request } = globalThis;
  const webRole = 'fixture_general_support_mail_web', workerRole = 'fixture_general_support_mail_worker';
  const environment = { GENERAL_SUPPORT_PROOF_KEY: Buffer.alloc(32, 17).toString('base64'),
    MAIL_DELIVERY_KEY: Buffer.alloc(32, 29).toString('base64'), PUBLIC_APP_ORIGIN: 'https://shared-support-portal.example.invalid' };
  const deliveryKey = readDeliveryKey(environment.MAIL_DELIVERY_KEY);

  test('default ticket notices and production guest proof compose with restricted durable mail', { timeout: 180000 }, async t => {
    const fixture = await createGeneralSupportMailFixture(), owner = fixture.pool;
    let pool, workerPool, runtime;
    t.after(async () => {
      runtime?.close();
      try { await Promise.all([pool?.end(), workerPool?.end()].filter(Boolean)); }
      finally { await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); }
    });
    // This fixture starts only its owned PostgreSQL cluster. Its real application
    // and queue producers run; the worker's SES boundary records synthetic sends.
    // No application environment file, real account, recipient or provider is used.
    await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    for (const role of [webRole, workerRole]) await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT
    NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    for (const statement of [...buildNeonRuntimeGrantStatements(webRole, { staffWorkspace: true }),
      ...buildGeneralSupportGrantStatements(webRole), ...buildGeneralSupportMailGrantStatements(webRole, 'web')]) await owner.query(statement);
    for (const statement of buildGeneralSupportMailGrantStatements(workerRole, 'worker')) await owner.query(statement);
    pool = new Pool({ ...owner.options, user: webRole, max: 4, application_name: 'general_support_mail_web_fixture' });
    workerPool = new Pool({ ...owner.options, user: workerRole, max: 2, application_name: 'general_support_mail_worker_fixture' });
    runtime = await createGeneralSupportRuntime(pool, { fixtureOwnerPool: owner, mail: true, mailOrigin: environment.PUBLIC_APP_ORIGIN });
    const services = runtime.createGeneralSupportServices(), origin = runtime.caseRequestOrigin;
    async function person(admin = false) {
      const value = await runtime.seed(), authenticatorVersion = randomUUID(), recoveryVersion = randomUUID();
      if (admin) {
        await owner.query("INSERT INTO staff_workspace_membership(user_id,state,role) VALUES($1,'active','admin')", [value.userId]);
        await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,
        revision,staff_status,can_handle_support,can_manage_support)
        VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [value.userId, randomUUID()]);
      }
      await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
      recovery_codes_acknowledged_version=$3 WHERE id=$1`, [value.userId, authenticatorVersion, recoveryVersion]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'SYNTHETIC_UNUSED_FACTOR','SYNTHETIC_UNUSED_CODES',true)`, [randomUUID(), value.userId]);
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$2 WHERE id=$1`, [value.sessionId, authenticatorVersion]);
      const [account] = (await owner.query('SELECT email FROM "user" WHERE id=$1', [value.userId])).rows;
      return Object.assign(value, { email: account.email });
    }
    const admin = await person(true), requester = await person();
    function headers(person, locale = 'en') {
      const value = new Headers(person.headers); value.set('x-jambo-finance-locale', locale); return value;
    }
    const viewer = person => ({ expectedViewerUserId: person.userId });
    const staff = person => ({ ...viewer(person), staffRevision: 1, membershipRevision: 1 });
    const create = (person = requester, input = {}, locale = 'sw') => services.createTicket(headers(person, locale), {
      subject: 'Synthetic notification question', body: 'Synthetic private initial content', requestId: randomUUID(), ...viewer(person), ...input,
    });
    const replyStaff = (ticketId, input = {}, person = admin) => services.replyAsStaff(headers(person, 'en'), {
      ticketId, body: 'Synthetic private staff response', requestId: randomUUID(), ...staff(person), ...input,
    });
    const ticketState = async id => (await owner.query('SELECT revision,status,last_message_number FROM general_support_ticket WHERE id=$1', [id])).rows[0];
    const notices = async id => (await owner.query("SELECT * FROM mail_delivery WHERE ticket_id=$1 AND kind!='proof-code' ORDER BY created_at,id", [id])).rows;
    const counts = async () => (await owner.query(`SELECT
    (SELECT count(*)::int FROM general_support_ticket) AS tickets,
    (SELECT count(*)::int FROM general_support_message) AS messages,
    (SELECT count(*)::int FROM general_support_event) AS events,
    (SELECT count(*)::int FROM general_support_notification_preference) AS preferences,
    (SELECT count(*)::int FROM mail_delivery) AS deliveries,
    (SELECT count(*)::int FROM application_jobs.job) AS jobs`)).rows[0];
    const repository = new PostgresDeliveryRepository(workerPool);
    function processor() {
      const messages = [];
      const process = createDeliveryProcessor({ repository, deliveryKey, origin: environment.PUBLIC_APP_ORIGIN,
        async send(message, signal) { assert.ok(signal); messages.push(message); return 'synthetic-general-support-acceptance'; }, log() {} });
      return { process, messages };
    }
    async function resolve(ticketId, input = {}) {
      return services.resolveTicket(headers(admin), { ticketId, expectedRevision: (await ticketState(ticketId)).revision,
        requestId: randomUUID(), ...staff(admin), ...input });
    }

    await t.test('candidate web and worker roles cannot cross the Auth, history or queue lifecycle boundary', async () => {
      // Native Auth already owns email-verification writes in its base profile.
      // General adds only its domain/mail rights and must preserve that baseline.
      for (const statement of buildGeneralSupportMailGrantStatements(webRole, 'web')) {
        const table = statement.match(/ON TABLE "public"\."([^"]+)"/)?.[1];
        if (table) assert.ok(table.startsWith('general_support_') || table === 'mail_delivery');
      }
      assert.equal((await pool.query("SELECT has_column_privilege(current_user,'public.\"user\"','email_verified','UPDATE') AS allowed")).rows[0].allowed, true);
      for (const statement of ['UPDATE "user" SET email=email WHERE false',
        'DELETE FROM general_support_ticket WHERE false', 'UPDATE general_support_message SET body=body WHERE false',
        'UPDATE application_jobs.job SET state=state WHERE false', 'DELETE FROM mail_delivery WHERE false']) {
        await assert.rejects(() => pool.query(statement), error => error.code === '42501');
      }
      for (const statement of ['SELECT code_digest FROM general_support_guest_challenge WHERE false', 'SELECT * FROM session WHERE false',
        'UPDATE "user" SET email_verified=true WHERE false', 'UPDATE general_support_ticket SET status=status WHERE false',
        'DELETE FROM general_support_event WHERE false', 'CREATE TABLE forbidden_mail_worker_table(id integer)']) {
        await assert.rejects(() => workerPool.query(statement), error => error.code === '42501');
      }
    });

    await t.test('only receipt, staff reply and resolution enqueue once in retained requester language', async () => {
      const creationInput = { requestId: randomUUID() }, created = await create(requester, creationInput);
      assert.equal((await create(requester, creationInput)).eventId, created.eventId);
      let rows = await notices(created.ticketId); assert.deepEqual(rows.map(row => row.kind), ['received']);
      const requesterInput = { ticketId: created.ticketId, body: 'Synthetic requester follow-up', requestId: randomUUID(), ...viewer(requester) };
      await services.replyAsRequester(headers(requester), requesterInput);
      const replyInput = { requestId: randomUUID() }, reply = await replyStaff(created.ticketId, replyInput);
      assert.equal((await replyStaff(created.ticketId, replyInput)).eventId, reply.eventId);
      const assignment = { ticketId: created.ticketId, expectedRevision: (await ticketState(created.ticketId)).revision,
        requestId: randomUUID(), ...staff(admin), targetUserId: admin.userId, targetStaffRevision: 1, targetMembershipRevision: 1 };
      await services.assignTicket(headers(admin), assignment);
      const transition = { requestId: randomUUID(), expectedRevision: (await ticketState(created.ticketId)).revision };
      const resolved = await resolve(created.ticketId, transition);
      assert.equal((await resolve(created.ticketId, transition)).eventId, resolved.eventId);
      await services.reopenTicket(headers(requester), { ticketId: created.ticketId, expectedRevision: resolved.revision,
        requestId: randomUUID(), ...viewer(requester) });
      rows = await notices(created.ticketId);
      assert.deepEqual(rows.map(row => row.kind), ['received', 'staff-reply', 'resolved']);
      for (const row of rows) {
        assert.equal(row.locale, 'sw'); assert.equal(row.requester_user_id, requester.userId); assert.equal(row.requester_guest_id, null);
        assert.equal(row.recipient_email, requester.email); assert.equal(row.encrypted_payload, null); assert.equal(row.origin, environment.PUBLIC_APP_ORIGIN);
        const jobs = (await owner.query("SELECT data FROM application_jobs.job WHERE data->>'deliveryId'=$1", [row.id])).rows;
        assert.deepEqual(jobs, [{ data: { deliveryId: row.id } }]);
        assert.ok(!JSON.stringify(jobs).includes('Synthetic private'));
      }
      assert.equal((await owner.query('SELECT locale FROM general_support_notification_preference WHERE ticket_id=$1', [created.ticketId])).rows[0].locale, 'sw');
      const work = processor(); assert.equal((await work.process(rows[0].id)).state, 'accepted');
      assert.ok(work.messages[0].html.includes(`${environment.PUBLIC_APP_ORIGIN}/sw/account/support/${created.ticketId}`));
    });

    await t.test('an Admin staff contribution to their own requester ticket has no self-reply notice', async () => {
      const created = await create(admin);
      await replyStaff(created.ticketId, {}, admin);
      const view = await services.readTicket(headers(admin), { ticketId: created.ticketId });
      assert.equal(view.messages.at(-1).author.role, 'admin');
      assert.deepEqual((await notices(created.ticketId)).map(row => row.kind), ['received']);
    });

    await t.test('real delivery and queue insertion failures roll back the whole default create operation', async () => {
      await owner.query(`CREATE FUNCTION fixture_reject_general_mail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Synthetic atomic-mail failure'; END $$`);
      try {
        for (const table of ['public.mail_delivery', 'application_jobs.job']) {
          const before = await counts();
          await owner.query(`CREATE TRIGGER fixture_reject_general_mail BEFORE INSERT ON ${table}
          FOR EACH ROW EXECUTE FUNCTION fixture_reject_general_mail()`);
          try { await assert.rejects(() => create()); }
          finally { await owner.query(`DROP TRIGGER fixture_reject_general_mail ON ${table}`); }
          assert.deepEqual(await counts(), before, 'No ticket, body, event, preference, delivery or job survives enqueue failure');
        }
      } finally { await owner.query('DROP FUNCTION fixture_reject_general_mail()'); }
    });

    await t.test('worker rechecks the current verified native recipient before sending default-produced notices', async () => {
      for (const change of ['email', 'verification']) {
        const created = await create(), [notice] = await notices(created.ticketId), work = processor();
        if (change === 'email') await owner.query('UPDATE "user" SET email=$2 WHERE id=$1', [requester.userId, `changed-${randomUUID()}@example.invalid`]);
        else await owner.query('UPDATE "user" SET email_verified=false WHERE id=$1', [requester.userId]);
        try {
          const result = await work.process(notice.id);
          assert.equal(result.state, 'skipped'); assert.equal(result.reason, 'recipient-unavailable'); assert.equal(work.messages.length, 0);
        } finally { await owner.query('UPDATE "user" SET email=$2,email_verified=true WHERE id=$1', [requester.userId, requester.email]); }
      }
    });

    await t.test('production guest HTTP issues, redeems, consumes and uses one ticket without account authority', async guestTest => {
      const authCounts = async () => (await owner.query(`SELECT
      (SELECT count(*)::int FROM "user") AS users,(SELECT count(*)::int FROM session) AS sessions,
      (SELECT count(*)::int FROM account) AS accounts,(SELECT count(*)::int FROM two_factor) AS factors,
      (SELECT count(*)::int FROM verification) AS verifications`)).rows[0];
      const authBefore = await authCounts();
      const guests = runtime.createGuestRuntime(environment), handle = runtime.createGuestRequestHandler({ origin, services: guests });
      let cookie = '';
      async function send(operation, input, expectedStatus = 200) {
        const response = await handle(new Request(`${origin}/api/general-support/guest`, { method: 'POST',
          headers: { host: new URL(origin).host, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
            'x-forwarded-for': '192.0.2.89', 'x-jambo-finance-locale': 'sw', cookie }, body: JSON.stringify({ operation, input }) }));
        assert.equal(response.status, expectedStatus);
        if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
        const value = await response.json();
        return expectedStatus === 200 ? value.data : value;
      }
      assert.equal((await send('status', {})).state, 'required');
      const challengeInput = { email: `general-guest-${randomUUID()}@example.invalid`, locale: 'sw', requestId: randomUUID() };
      const pending = await send('challenge', challengeInput), replay = await send('challenge', challengeInput);
      assert.equal(replay.challenge.id, pending.challenge.id); assert.equal(pending.binding, null); assert.equal(pending.ticketCreated, false);
      const [delivery] = (await owner.query("SELECT * FROM mail_delivery WHERE kind='proof-code' AND source_id=$1", [pending.challenge.id])).rows;
      assert.ok(delivery); assert.ok(delivery.encrypted_payload); assert.equal(delivery.state, 'pending'); assert.equal(delivery.origin, environment.PUBLIC_APP_ORIGIN);
      const code = decryptProofCode(delivery.encrypted_payload, { id: delivery.id, sourceId: delivery.source_id,
        ticketId: delivery.ticket_id, requesterGuestId: delivery.requester_guest_id, challengeGeneration: delivery.challenge_generation,
        recipientEmail: delivery.recipient_email, expiresAt: delivery.expires_at }, deliveryKey);
      const proofJobs = (await owner.query("SELECT data FROM application_jobs.job WHERE data->>'deliveryId'=$1", [delivery.id])).rows;
      assert.equal(proofJobs.length, 2); for (const job of proofJobs) assert.deepEqual(job.data, { deliveryId: delivery.id });
      const wrong = code === '000000' ? '999999' : '000000';
      assert.equal((await send('verify', { challengeId: pending.challenge.id, code: wrong, requestId: randomUUID() }, 400)).code, 'GENERAL_GUEST_CODE_INVALID');
      assert.ok((await owner.query('SELECT encrypted_payload FROM mail_delivery WHERE id=$1', [delivery.id])).rows[0].encrypted_payload);
      const lease = await repository.claim(delivery.id); assert.ok(lease);
      const verifyInput = { challengeId: pending.challenge.id, code, requestId: randomUUID() }, verified = await send('verify', verifyInput);
      assert.equal(verified.state, 'active'); assert.equal(verified.ticketCreated, false);
      assert.deepEqual((await send('verify', verifyInput)).binding, verified.binding);
      const purged = (await owner.query('SELECT state,attempt_token,encrypted_payload,payload_purged_at,payload_purge_reason FROM mail_delivery WHERE id=$1', [delivery.id])).rows[0];
      assert.equal(purged.state, 'sending'); assert.equal(purged.attempt_token, lease.attemptToken); assert.equal(purged.encrypted_payload, null);
      assert.ok(purged.payload_purged_at); assert.equal(purged.payload_purge_reason, 'consumed');
      const creationInput = { subject: 'Synthetic signed-out ticket', body: 'Synthetic private guest body',
        requestId: randomUUID(), expectedBinding: verified.binding };
      const created = await send('create', creationInput), repeated = await send('create', creationInput);
      assert.equal(created.ticketCreated, true); assert.equal(created.ticketId, verified.binding.ticketId); assert.equal(repeated.eventId, created.eventId);
      const view = await send('read', { ticketId: created.ticketId }); assert.equal(view.messages.length, 1);
      const threadRequest = { ticketId: created.ticketId, includeThread: true };
      const bundled = await send('status', threadRequest);
      assert.deepEqual(bundled.binding, verified.binding);
      assert.deepEqual([bundled.ticket, bundled.messages, bundled.nextAfter], [view.ticket, view.messages, view.nextAfter]);
      for (const key of ['viewerUserId', 'viewerSessionId', 'userId', 'guestId', 'proofId', 'codeDigest', 'browserDigest']) assert.ok(!JSON.stringify(view).includes(`"${key}"`));
      const wrongTicket = await send('status', { ticketId: randomUUID(), includeThread: true });
      assert.equal(Object.hasOwn(wrongTicket, 'ticket'), false);
      assert.equal(Object.hasOwn(wrongTicket, 'messages'), false);
      assert.equal((await send('read', { ticketId: randomUUID() }, 403)).code, 'GENERAL_GUEST_ACCESS_REQUIRED');
      await send('reply', { ticketId: created.ticketId, body: 'Synthetic requester follow-up', requestId: randomUUID(), expectedBinding: verified.binding });
      await replyStaff(created.ticketId);
      const resolved = await resolve(created.ticketId);
      await send('reopen', { ticketId: created.ticketId, expectedRevision: resolved.revision, requestId: randomUUID(), expectedBinding: verified.binding });
      assert.equal((await send('read', { ticketId: created.ticketId })).ticket.status, 'open');
      const guestNotices = await notices(created.ticketId);
      assert.deepEqual(guestNotices.map(row => row.kind), ['received', 'staff-reply', 'resolved']);
      for (const notice of guestNotices) { assert.equal(notice.requester_user_id, null); assert.equal(notice.locale, 'sw'); assert.equal(notice.recipient_email, challengeInput.email); assert.equal(notice.origin, environment.PUBLIC_APP_ORIGIN); }
      if (process.env.JAMBO_GUEST_NATIVE_PERFORMANCE === '1') {
        await guestTest.test('time guest first-page requests on the restricted runtime', async benchmark => {
          const methods = {
            async legacy() {
              const status = await send('status', { ticketId: created.ticketId });
              assert.deepEqual(status.binding, verified.binding);
              return send('read', { ticketId: created.ticketId });
            },
            combined: () => send('status', threadRequest),
          };
          const connect = pool.connect;
          let checkouts;
          pool.connect = function (callback) {
            if (!checkouts) return connect.call(this, callback);
            const samples = checkouts, start = performance.now();
            const record = () => samples.push(performance.now() - start);
            if (typeof callback !== 'function') return connect.call(this).finally(record);
            return connect.call(this, (error, client, release) => { record(); callback(error, client, release); });
          };
          benchmark.after(() => { pool.connect = connect; });
          const round = value => Math.round(value * 1000) / 1000;
          const cohorts = [];
          for (const length of ['ordinary', 'long']) {
            if (length === 'long') {
              await owner.query(`INSERT INTO general_support_message(ticket_id,message_number,author_guest_id,author_role,request_id,body)
                SELECT ticket.id,n,ticket.requester_guest_id,'guest',gen_random_uuid(),'Synthetic guest timing message'
                FROM general_support_ticket ticket CROSS JOIN generate_series(4,60) n WHERE ticket.id=$1`, [created.ticketId]);
              await owner.query('UPDATE general_support_ticket SET last_message_number=60 WHERE id=$1', [created.ticketId]);
            }
            const count = length === 'ordinary' ? 3 : 25;
            for (const workload of Object.values(methods)) assert.equal((await workload()).messages.length, count);
            for (const poolState of ['warm', 'coldPool']) {
              const samples = { legacy: [], combined: [] };
              const failures = { legacy: 0, combined: 0 };
              for (let index = 0; index < 20; index++) {
                for (const method of index % 2 ? ['combined', 'legacy'] : ['legacy', 'combined']) {
                  if (poolState === 'coldPool') {
                    while (pool.idleCount) (await pool.connect()).release(true);
                    assert.equal(pool.totalCount, 0);
                  } else assert.ok(pool.idleCount > 0);
                  checkouts = [];
                  const started = performance.now();
                  const observed = runtime.observe(methods[method]);
                  const result = await observed.done;
                  const elapsedMs = performance.now() - started;
                  if (result.ok && result.value.messages.length === count) samples[method].push({ elapsedMs,
                    statements: observed.queries.length, poolWaitMs: checkouts.reduce((total, value) => total + value, 0) });
                  else failures[method]++;
                  checkouts = undefined;
                }
              }
              for (const [method, rows] of Object.entries(samples)) {
                const stats = Object.fromEntries(['elapsedMs', 'statements', 'poolWaitMs'].map(field => {
                  const values = rows.map(row => row[field]).sort((a, b) => a - b);
                  const percentile = fraction => values.length ? round(values[Math.ceil(values.length * fraction) - 1]) : null;
                  return [field, { p50: percentile(0.5), p95: percentile(0.95) }];
                }));
                cohorts.push({ length, poolState, method, samples: rows.length, failures: failures[method], ...stats });
              }
            }
          }
          const blocker = await owner.connect();
          let waiting, observedLockWaitMs;
          try {
            await blocker.query('BEGIN');
            await blocker.query('SELECT id FROM general_support_ticket WHERE id=$1 FOR UPDATE', [created.ticketId]);
            waiting = runtime.observe(methods.combined);
            const deadline = performance.now() + 2_000;
            let blocked = false;
            while (performance.now() < deadline && !blocked) {
              for (const pid of waiting.pids) {
                const { rows: [row] } = await owner.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [blocker.processID, pid]);
                if (row.blocked) { blocked = true; break; }
              }
              if (!blocked) await delay(10);
            }
            assert.ok(blocked, 'The independent ticket lock must block the bundled first page');
            const started = performance.now(); await delay(40); observedLockWaitMs = round(performance.now() - started);
          } finally {
            try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
          }
          assert.equal((await waiting.done).ok, true);
          benchmark.diagnostic(`GUEST_NATIVE_PERFORMANCE ${JSON.stringify({ cohorts, observedLockWaitMs,
            scope: 'Same restricted guest handler and fixture, legacy request sequence and combined request. Cold pool empties app connections. Timed samples are uncontended.' })}`);
          assert.ok(cohorts.every(cohort => cohort.failures === 0 && cohort.samples === 20));
        });
      }
      assert.equal((await send('close', { expectedBinding: verified.binding, requestId: randomUUID() })).state, 'required');
      const work = processor(); assert.equal((await work.process(guestNotices[0].id)).state, 'accepted'); assert.equal(work.messages.length, 1);
      assert.ok(work.messages[0].html.includes(`${environment.PUBLIC_APP_ORIGIN}/sw/support/${created.ticketId}`));
      assert.deepEqual(await authCounts(), authBefore, 'Guest verification creates no Auth account/session/factor or verification record');
    });
    await t.test('local and ngrok guest transport keep their cookies while one shared outbound worker accepts code and ticket notices', async () => {
      const configured = { ...environment }, guests = runtime.createGuestRuntime(configured);
      // A factory captures reviewed outbound configuration; later object changes
      // and request transport do not select a different queue/portal origin.
      configured.PUBLIC_APP_ORIGIN = 'https://later-unselected-origin.example.invalid';
      for (const transport of ['http://localhost:43001', 'https://support-instance.ngrok-free.dev']) {
        assert.notEqual(transport, environment.PUBLIC_APP_ORIGIN);
        const handle = runtime.createGuestRequestHandler({ origin: transport, services: guests });
        let cookie = '', lastSetCookie;
        async function send(operation, input) {
          const response = await handle(new Request(`${transport}/api/general-support/guest`, { method: 'POST',
            headers: { host: new URL(transport).host, origin: transport, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
              'x-forwarded-for': '192.0.2.90', 'x-jambo-finance-locale': 'sw', cookie }, body: JSON.stringify({ operation, input }) }));
          assert.equal(response.status, 200);
          if (response.headers.get('set-cookie')) { lastSetCookie = response.headers.get('set-cookie'); cookie = lastSetCookie.split(';')[0]; }
          return (await response.json()).data;
        }
        assert.equal((await send('status', {})).state, 'required');
        for (const attribute of ['Path=/', 'HttpOnly', 'SameSite=Strict']) assert.ok(lastSetCookie.includes(attribute));
        assert.ok(!lastSetCookie.includes('Domain='));
        const secure = new URL(transport).protocol === 'https:';
        assert.equal(lastSetCookie.startsWith('__Host-jambo-finance-general-support='), secure);
        assert.equal(lastSetCookie.includes('; Secure'), secure);
        if (!secure) assert.ok(lastSetCookie.startsWith('jambo-finance-general-support='));
        const pending = await send('challenge', { email: `transport-${randomUUID()}@example.invalid`, locale: 'sw', requestId: randomUUID() });
        const [delivery] = (await owner.query("SELECT * FROM mail_delivery WHERE kind='proof-code' AND source_id=$1", [pending.challenge.id])).rows;
        assert.equal(delivery.origin, environment.PUBLIC_APP_ORIGIN); assert.notEqual(delivery.origin, transport);
        const code = decryptProofCode(delivery.encrypted_payload, { id: delivery.id, sourceId: delivery.source_id,
          ticketId: delivery.ticket_id, requesterGuestId: delivery.requester_guest_id, challengeGeneration: delivery.challenge_generation,
          recipientEmail: delivery.recipient_email, expiresAt: delivery.expires_at }, deliveryKey);
        const work = processor(); assert.equal((await work.process(delivery.id)).state, 'accepted'); assert.equal(work.messages.length, 1);
        const verified = await send('verify', { challengeId: pending.challenge.id, code, requestId: randomUUID() });
        assert.equal(verified.state, 'active'); assert.equal(lastSetCookie.includes('; Secure'), secure);
        const created = await send('create', { subject: 'Shared outbound origin', body: 'Synthetic transport regression',
          requestId: randomUUID(), expectedBinding: verified.binding });
        const [notice] = await notices(created.ticketId);
        assert.equal(notice.origin, environment.PUBLIC_APP_ORIGIN); assert.notEqual(notice.origin, transport);
        assert.equal((await work.process(notice.id)).state, 'accepted'); assert.equal(work.messages.length, 2);
        assert.ok(work.messages[1].html.includes(`${environment.PUBLIC_APP_ORIGIN}/sw/support/${created.ticketId}`));
        assert.ok(!work.messages[1].html.includes(`${transport}/sw/support/`));
      }
    });
  });
});

describe('Supervised worker', () => {
  const require = createRequire(new URL('../../package.json', import.meta.url));
  const mailRequire = createRequire(new URL('../../../../packages/mail/package.json', import.meta.url));
  const { Request } = globalThis;
  const { Pool } = require('pg');
  const { drizzle } = require('drizzle-orm/node-postgres');
  const { sql } = require('drizzle-orm');
  const { PgBoss } = mailRequire('pg-boss');

  test('restricted supervised queue lifecycle processes real durable work without provider access', { timeout: 30000 }, async t => {
    const fixture = await createGeneralSupportMailFixture(), owner = fixture.pool;
    const role = 'fixture_general_mail_worker';
    let pool, boss;
    t.after(async () => {
      try { if (boss) await boss.stop({ graceful: true, timeout: 3000 }); }
      finally { try { if (pool) await pool.end(); } finally { await fixture.close(); } }
    });
    t.diagnostic(`Owned socket fixture ${fixture.directory}; actual queue/processor with fake SES only`);
    await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    for (const statement of buildGeneralSupportMailGrantStatements(role, 'worker')) await owner.query(statement);
    pool = new Pool({ ...owner.options, user: role, max: 2 });
    assert.equal((await pool.query('SELECT inet_server_addr() AS address,current_user AS name')).rows[0].address, null);
    assert.equal((await owner.query('SELECT has_schema_privilege($1,$2,$3) AS allowed', [role, 'application_jobs', 'CREATE'])).rows[0].allowed, false);
    assert.equal((await owner.query('SELECT has_table_privilege($1,$2,$3) AS allowed', [role, 'application_jobs.version', 'UPDATE'])).rows[0].allowed, false);
    assert.equal((await owner.query('SELECT has_column_privilege($1,$2,$3,$4) AS allowed', [role, 'application_jobs.version', 'version', 'UPDATE'])).rows[0].allowed, false);
    assert.equal((await owner.query('SELECT has_column_privilege($1,$2,$3,$4) AS allowed', [role, 'application_jobs.version', 'monitor_backoff_on', 'UPDATE'])).rows[0].allowed, true);
    await assert.rejects(pool.query("SELECT application_jobs.create_queue('forbidden-worker-queue','{}'::jsonb)"), error => error.code === '42501');

    const now = (await owner.query('SELECT clock_timestamp() AS now')).rows[0].now;
    const expiresAt = new Date(now.getTime() + 600000), accessId = randomUUID(), challengeId = randomUUID();
    const ticketId = randomUUID(), guestId = randomUUID(), deliveryId = randomUUID();
    await owner.query(`INSERT INTO general_support_guest_access
    (id,ticket_id,guest_id,email,browser_digest,created_at,updated_at)
    VALUES($1,$2,$3,'worker@example.invalid',$4,$5,$5)`, [accessId, ticketId, guestId, 'a'.repeat(64), now]);
    await owner.query(`INSERT INTO general_support_guest_challenge
    (id,access_id,generation,recipient_email,code_digest,eligible,request_id,expires_at,created_at)
    VALUES($1,$2,1,'worker@example.invalid',$3,true,$4,$5,$6)`, [challengeId, accessId, 'b'.repeat(64), randomUUID(), expiresAt, now]);
    const queue = createDeliveryQueue({ deliveryKey: Buffer.alloc(32, 5) });
    await drizzle({ client: owner }).transaction(transaction => queue.enqueueProofCode(fromDrizzle(transaction, sql), {
      deliveryId, challengeId, ticketId, guestId, generation: 1, recipientEmail: 'worker@example.invalid',
      locale: 'en', origin: 'https://tax-filing-case-fixture.example.test', expiresAt, code: '123456',
    }));
    let sends = 0;
    const processor = createDeliveryProcessor({ repository: new PostgresDeliveryRepository(pool),
      deliveryKey: Buffer.alloc(32, 5), origin: 'https://tax-filing-case-fixture.example.test',
      send: async message => { sends++; assert.equal(message.to, 'worker@example.invalid'); assert.ok(message.text.includes('123456')); return 'synthetic-worker-acceptance'; },
    });
    boss = new PgBoss({ host: owner.options.host, port: owner.options.port, user: role,
      database: 'postgres', password: '', ssl: false, max: 2, connectionTimeoutMillis: 5000,
      options: '-c statement_timeout=5000', schema: 'application_jobs', migrate: false,
      createSchema: false, schedule: false, supervise: true, useListenNotify: false, persistWarnings: false });
    const errors = [];
    boss.on('error', error => errors.push(error.code ?? error.name));
    await boss.start();
    assert.equal(await boss.schemaVersion(), 46);
    await boss.work(deliveryQueueName, { localConcurrency: 1, batchSize: 1, pollingIntervalSeconds: 1 },
      async jobs => { const job = jobs[0]; return processor(job.data.deliveryId, job.signal, job.retryCount >= 5); });
    const deadline = Date.now() + 5000;
    while (true) {
      const row = (await owner.query(`SELECT m.state,j.state AS job_state FROM mail_delivery m
      JOIN application_jobs.job j ON j.id=m.id AND j.name=$2 WHERE m.id=$1`, [deliveryId, deliveryQueueName])).rows[0];
      if (row.state === 'accepted' && row.job_state === 'completed') break;
      assert.ok(Date.now() < deadline, 'Restricted worker must settle its owned job within five seconds');
      await delay(20);
    }
    await boss.supervise(deliveryQueueName, { reindex: false });
    assert.equal(sends, 1);
    assert.deepEqual(errors, []);
    assert.equal((await owner.query('SELECT encrypted_payload FROM mail_delivery WHERE id=$1', [deliveryId])).rows[0].encrypted_payload, null);
    await assert.rejects(pool.query('SELECT secret FROM two_factor WHERE false'), error => error.code === '42501');
    await assert.rejects(pool.query('UPDATE "user" SET email_verified=true WHERE false'), error => error.code === '42501');
  });

  test('the supervised worker wakes from idle and delivers the committed original code after a producer crash', { timeout: 90000 }, async t => {
    const fixture = await createGeneralSupportMailFixture(), owner = fixture.pool;
    const workerRole = 'fixture_parked_mail_worker', webRole = 'fixture_parked_mail_web';
    const origin = 'https://tax-filing-case-fixture.example.test';
    const socketPath = join(fixture.directory, 'mail.sock');
    const keys = { GENERAL_SUPPORT_PROOF_KEY: Buffer.alloc(32, 61).toString('base64'),
      MAIL_DELIVERY_KEY: Buffer.alloc(32, 62).toString('base64'), PUBLIC_APP_ORIGIN: origin,
      MAIL_WAKE_SOCKET_PATH: socketPath };
    const children = new Map();
    let worker, webPool, runtime;
    t.after(async () => {
      try {
        for (const [child, exited] of children) {
          child.kill('SIGKILL');
          await exited;
        }
        await worker?.stop();
      } finally {
        runtime?.close();
        try { await webPool?.end(); } finally { await fixture.close(); }
      }
    });

    await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    for (const role of [workerRole, webRole]) {
      await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    }
    for (const statement of [...buildGeneralSupportMailGrantStatements(workerRole, 'worker'),
      ...buildNeonRuntimeGrantStatements(webRole, { staffWorkspace: true }), ...buildGeneralSupportGrantStatements(webRole),
      ...buildGeneralSupportMailGrantStatements(webRole, 'web')]) await owner.query(statement);
    await owner.query(`ALTER ROLE ${workerRole} SET log_statement = 'all'`);

    const databaseUrl = new URL('postgresql://localhost/postgres');
    databaseUrl.username = workerRole;
    databaseUrl.searchParams.set('host', fixture.directory);
    databaseUrl.searchParams.set('port', String(owner.options.port));
    const workerEnvironment = { ...keys, DATABASE_URL: databaseUrl.href,
      MAIL_POLL_SECONDS: '1', MAIL_WORKER_CONCURRENCY: '2',
      MAIL_SEND_STARTS_PER_SECOND: '2', ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email',
      ZEPTOMAIL_FROM_ADDRESS: 'worker@example.invalid', ZEPTOMAIL_SEND_TOKEN: 'disposable-worker-token' };

    await t.test('the worker rejects a queue with an incompatible schema version', async () => {
      const changed = await owner.query('UPDATE application_jobs.version SET version=47 WHERE version=46');
      assert.equal(changed.rowCount, 1);
      let incompatibleWorker;
      try {
        incompatibleWorker = await startWorker(workerEnvironment, () => {}, {
          async send() { assert.fail('An incompatible queue must never send mail'); },
        });
        const snapshot = await until(async () => {
          const state = await readMailWorkerSnapshot(socketPath);
          return state.phase === 'idle' || state.phase === 'degraded' ? state : undefined;
        }, 'Worker must finish checking the incompatible queue');
        assert.equal(snapshot.phase, 'degraded');
        assert.equal(snapshot.observedAt, null);
        assert.deepEqual((await owner.query('SELECT version FROM application_jobs.version')).rows, [{ version: 47 }]);
      } finally {
        try { await incompatibleWorker?.stop(); }
        finally { await owner.query('UPDATE application_jobs.version SET version=46 WHERE version=47'); }
      }
    });

    webPool = new Pool({ ...owner.options, user: webRole, max: 1, application_name: 'fixture_parked_mail_web' });
    runtime = await createGeneralSupportRuntime(webPool, { fixtureOwnerPool: owner, mail: true, mailOrigin: origin });
    const handle = runtime.createGuestRequestHandler({ origin, services: runtime.createGuestRuntime(keys) });
    const messages = [];
    const sendConnections = [];
    let producerExit;
    let interruptSubmission = false;
    worker = await startWorker(workerEnvironment, () => {}, {
      async send(message) {
        if (producerExit) await producerExit;
        const { rows } = await owner.query('SELECT DISTINCT application_name FROM pg_stat_activity WHERE usename=$1 ORDER BY application_name', [workerRole]);
        sendConnections.push(rows.map(row => row.application_name));
        messages.push(message);
        if (interruptSubmission) throw new Error('Synthetic response lost after submission');
        return 'synthetic-worker-acceptance';
      },
    });

    async function until(predicate, failure, milliseconds = 8000) {
      const end = performance.now() + milliseconds;
      while (performance.now() < end) {
        const result = await predicate();
        if (result) return result;
        await delay(20);
      }
      assert.fail(failure);
    }
    async function idle() {
      return until(async () => {
        const snapshot = await readMailWorkerSnapshot(socketPath);
        if (snapshot.phase !== 'idle') return;
        const { rows: [row] } = await owner.query('SELECT count(*)::int AS count FROM pg_stat_activity WHERE usename=$1', [workerRole]);
        if (!row.count) return snapshot;
      }, 'Worker must report idle after both PostgreSQL pools close');
    }
    const statementCount = async () => (await readFile(join(fixture.directory, 'postgres.log'), 'utf8'))
      .split('\n').filter(line => /LOG:\s+(?:statement:|execute )/.test(line)).length;
    const startupIdle = await idle();
    assert.equal(startupIdle.concurrency, 2);
    assert.equal(startupIdle.sendStartsPerSecond, 2);

    async function request(cookie, operation, input) {
      const response = await handle(new Request(`${origin}/api/general-support/guest`, { method: 'POST',
        headers: { host: new URL(origin).host, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
          'x-forwarded-for': '192.0.2.89', cookie }, body: JSON.stringify({ operation, input }) }));
      assert.equal(response.status, 200);
      return { data: (await response.json()).data, cookie: response.headers.get('set-cookie')?.split(';', 1)[0] };
    }

    async function issue(cookie, input, crash) {
      // The disposable child runs the actual handler and protected transaction.
      // Observe COMMIT on the fixture connection so there is no product failpoint.
      const child = spawn(process.execPath, ['--input-type=module', '--eval', `
        import assert from 'node:assert/strict';
        import { once } from 'node:events';
        import process from 'node:process';
        import pg from 'pg';
        import { createGeneralSupportRuntime } from './tests/database/general-support-runtime.mjs';
        const [fixture] = await once(process, 'message');
        const owner = new pg.Pool({ ...fixture.database, user: 'tax_filing_case_schema_fixture' });
        const pool = new pg.Pool({ ...fixture.database, user: fixture.webRole, application_name: 'fixture_parked_mail_producer' });
        const runtime = await createGeneralSupportRuntime(pool, { fixtureOwnerPool: owner, mail: true, mailOrigin: fixture.origin });
        try {
          const handle = runtime.createGuestRequestHandler({ origin: fixture.origin, services: runtime.createGuestRuntime(fixture.keys) });
          const request = new Request(fixture.origin + '/api/general-support/guest', { method: 'POST',
            headers: { host: new URL(fixture.origin).host, origin: fixture.origin, 'sec-fetch-site': 'same-origin',
              'content-type': 'application/json', 'x-forwarded-for': '192.0.2.89', cookie: fixture.cookie },
            body: JSON.stringify({ operation: 'challenge', input: fixture.input }) });
          const watched = runtime.observe(() => handle(request), async ({ sql }, run) => {
            if (!/^commit\\s*;?$/i.test(sql.trim())) return run();
            const permit = once(process, 'message');
            process.send('before-commit');
            assert.equal((await permit)[0], 'commit');
            const result = await run();
            if (fixture.crash) process.kill(process.pid, 'SIGKILL');
            return result;
          });
          const result = await watched.done;
          assert.ok(result.ok && result.value.status === 200, 'The fixture challenge handler must return success');
        } finally {
          runtime.close();
          await Promise.all([pool.end(), owner.end()]);
          process.disconnect();
        }
      `], { cwd: new URL('../../', import.meta.url), env: { MAIL_WAKE_SOCKET_PATH: socketPath },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
      const exited = once(child, 'exit');
      children.set(child, exited);
      const reachedCommit = Promise.race([once(child, 'message', { signal: globalThis.AbortSignal.timeout(15000) }),
        exited.then(([code, signal]) => { throw new Error(`Fixture web process exited before COMMIT (${code ?? signal}). ${stderr}`); })]);
      child.send({ database: { host: fixture.directory, port: owner.options.port, database: 'postgres',
        ssl: false, max: 1, connectionTimeoutMillis: 5000 }, webRole, keys, origin, cookie, input, crash });
      assert.equal((await reachedCommit)[0], 'before-commit');
      return { child, exited };
    }

    for (const crash of [true, false]) {
      const bootstrap = await request('', 'status', {});
      assert.equal(bootstrap.data.state, 'required');
      assert.ok(bootstrap.cookie);
      const input = { email: `${randomUUID()}@example.invalid`, locale: 'en', requestId: randomUUID() };
      const priorSends = messages.length;
      const producer = await issue(bootstrap.cookie, input, crash);
      // The pre-commit socket signal has already been acknowledged. Keep the
      // producer transaction open to prove the worker does not park on an empty read.
      await until(async () => {
        const { rows: [row] } = await owner.query(`SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE usename=$1 AND wait_event_type='Lock' AND wait_event='advisory'`, [workerRole]);
        return row.count > 0;
      }, 'Worker must wait for the acknowledged producer transaction to settle', 3500);
      assert.equal(messages.length, priorSends);
      assert.equal((await owner.query('SELECT id FROM general_support_guest_challenge WHERE request_id=$1', [input.requestId])).rowCount, 0);

      producerExit = crash ? producer.exited : undefined;
      producer.child.send('commit');
      assert.deepEqual(await producer.exited, crash ? [null, 'SIGKILL'] : [0, null]);
      children.delete(producer.child);
      const send = await until(() => messages[priorSends], 'Worker must submit the original code after the producer settles');
      assert.deepEqual(sendConnections[priorSends], ['jambo-finance-mail-delivery', 'jambo-finance-mail-queue'],
        'Both worker pools must have actual PostgreSQL sessions while sending');
      const code = send.text.match(/\b\d{6}\b/)?.[0];
      assert.ok(code, 'The synthetic sender received a six-digit proof code');
      assert.equal(send.to, input.email);
      const restored = await request(bootstrap.cookie, 'status', { challengeRequestId: input.requestId });
      assert.equal(restored.data.state, 'challenge');
      assert.equal(restored.cookie, undefined, 'The exact read preserves the original proof cookie');
      const verified = await request(bootstrap.cookie, 'verify', { challengeId: restored.data.challenge.id, code, requestId: randomUUID() });
      assert.equal(verified.data.state, 'active');
      const savedProof = await owner.query(`SELECT c.id, m.id AS delivery_id,
        c.consumed_at < c.created_at + interval '60 seconds' AS consumed_before_resend FROM general_support_guest_challenge c
        JOIN mail_delivery m ON m.source_id=c.id AND m.kind='proof-code' WHERE c.request_id=$1`, [input.requestId]);
      assert.equal(savedProof.rowCount, 1, 'Only one original challenge and delivery were created');
      const [saved] = savedProof.rows;
      assert.equal(saved.id, restored.data.challenge.id);
      assert.equal(saved.consumed_before_resend, true, 'Verify the original code before the resend window');
      await until(async () => (await owner.query(`SELECT 1 FROM application_jobs.job
        WHERE id=$1 AND name=$2 AND state='completed'`, [saved.delivery_id, deliveryQueueName])).rowCount,
      'The one original send job must settle');
      await idle();
      assert.equal(messages.length, priorSends + 1);
      assert.equal((await owner.query(`SELECT id FROM application_jobs.job
        WHERE data->>'deliveryId'=$1 AND name=$2`, [saved.delivery_id, deliveryQueueName])).rowCount, 2,
      'Only the original send job and its expiry cleanup exist');
      producerExit = undefined;

      const before = await statementCount();
      assert.ok(before > 0, 'The disposable logger observed worker SQL during a drain');
      await delay(2200);
      assert.equal((await readMailWorkerSnapshot(socketPath)).phase, 'idle');
      assert.equal(await statementCount(), before, 'Idle health checks must not trigger worker SQL');
    }

    const requesterAccount = await runtime.seed(), staffAccount = await runtime.seed();
    await owner.query("INSERT INTO staff_workspace_membership(user_id,state,role) VALUES($1,'active','staff')", [staffAccount.userId]);
    await owner.query("INSERT INTO general_support_staff_access(user_id,status,membership_revision) VALUES($1,'active',1)", [staffAccount.userId]);
    const { rows: [requesterRecord] } = await owner.query('SELECT email FROM "user" WHERE id=$1', [requesterAccount.userId]);
    const oldTicketId = randomUUID(), oldRequestId = randomUUID();
    await owner.query(`INSERT INTO general_support_ticket
      (id,requester_user_id,requester_email,subject,creation_request_id,status,revision,last_message_number,
      created_at,updated_at,resolved_by_user_id,resolved_at)
      VALUES($1,$2,$3,'Synthetic older support ticket',$4,'resolved',2,1,
      clock_timestamp()-interval '90 days',clock_timestamp()-interval '89 days',$5,clock_timestamp()-interval '89 days')`,
    [oldTicketId, requesterAccount.userId, requesterRecord.email, oldRequestId, staffAccount.userId]);
    await owner.query(`INSERT INTO general_support_message
      (ticket_id,message_number,author_user_id,author_role,request_id,body,created_at)
      VALUES($1,1,$2,'requester',$3,'Synthetic historical support request',clock_timestamp()-interval '90 days')`,
    [oldTicketId, requesterAccount.userId, oldRequestId]);
    await idle();
    const requester = await runtime.signIn(requesterAccount), staff = await runtime.signIn(staffAccount);
    // Keep the existing fixture's synthetic factor evidence while exercising
    // fresh native account sessions and the real support service guards.
    for (const person of [requester, staff]) {
      const authenticatorVersion = randomUUID(), recoveryVersion = randomUUID();
      await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
        recovery_codes_acknowledged_version=$3 WHERE id=$1`, [person.userId, authenticatorVersion, recoveryVersion]);
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
        VALUES($1,$2,'SYNTHETIC_UNUSED_FACTOR','SYNTHETIC_UNUSED_CODES',true)`, [randomUUID(), person.userId]);
      await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
        factor_authenticator_version=$2 WHERE id=$1`, [person.sessionId, authenticatorVersion]);
    }
    const support = runtime.createGeneralSupportServices();
    await support.reopenTicket(requester.headers, { ticketId: oldTicketId, expectedRevision: 2,
      requestId: randomUUID(), expectedViewerUserId: requester.userId });
    const thanks = 'Thank you for the help on this older ticket.';
    await support.replyAsRequester(requester.headers, { ticketId: oldTicketId, body: thanks,
      requestId: randomUUID(), expectedViewerUserId: requester.userId });
    const staffView = await support.readStaffTicket(staff.headers, { ticketId: oldTicketId });
    assert.equal(staffView.ticket.status, 'open');
    assert.equal(staffView.messages.at(-1).body, thanks);
    await idle();
    const earlierSends = messages.length;
    const priorSocket = process.env.MAIL_WAKE_SOCKET_PATH;
    process.env.MAIL_WAKE_SOCKET_PATH = socketPath;
    try {
      await support.replyAsStaff(staff.headers, { ticketId: oldTicketId, body: 'You are welcome.', requestId: randomUUID(),
        staffRevision: 1, membershipRevision: 1, expectedViewerUserId: staff.userId });
    } finally {
      if (priorSocket === undefined) delete process.env.MAIL_WAKE_SOCKET_PATH;
      else process.env.MAIL_WAKE_SOCKET_PATH = priorSocket;
    }
    const notice = await until(() => messages[earlierSends], 'The staff reply on the older ticket must wake the same worker');
    assert.equal(notice.to, requesterRecord.email);
    assert.ok(notice.html.includes(`${origin}/en/account/support/${oldTicketId}`));
    await idle();
    assert.deepEqual((await owner.query('SELECT kind,state FROM mail_delivery WHERE ticket_id=$1', [oldTicketId])).rows,
      [{ kind: 'staff-reply', state: 'accepted' }]);
    assert.equal(messages.length, earlierSends + 1);

    interruptSubmission = true;
    process.env.MAIL_WAKE_SOCKET_PATH = socketPath;
    try {
      await support.replyAsStaff(staff.headers, { ticketId: oldTicketId, body: 'Synthetic mail review check.',
        requestId: randomUUID(), staffRevision: 1, membershipRevision: 1, expectedViewerUserId: staff.userId });
    } finally {
      if (priorSocket === undefined) delete process.env.MAIL_WAKE_SOCKET_PATH;
      else process.env.MAIL_WAKE_SOCKET_PATH = priorSocket;
    }
    const held = await until(async () => (await owner.query(`SELECT m.state,m.attempts,m.last_failure_code,j.output
      FROM mail_delivery m JOIN application_jobs.job j ON j.id=m.id AND j.name=$2
      WHERE m.ticket_id=$1 AND m.state='failed' AND j.state='completed'`, [oldTicketId, deliveryQueueName])).rows[0],
    'Worker must settle an uncertain submission with its review marker');
    assert.deepEqual(held, { state: 'failed', attempts: 1, last_failure_code: 'transport-failed',
      output: { reason: deliveryReviewReason } });
    await idle();
    assert.equal(messages.length, earlierSends + 2);
  });
});
