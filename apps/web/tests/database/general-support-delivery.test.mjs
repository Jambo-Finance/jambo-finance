import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createDeliveryQueue, enqueueSupportNotice, fromDrizzle, replayDelivery } from '@jambo-finance/mail/queue';
import { deliveryQueueName } from '@jambo-finance/mail/contracts';
import { PostgresDeliveryRepository } from '../../../worker/dist/postgres-repository.js';
import { createDeliveryProcessor } from '../../../worker/dist/process-delivery.js';
import { reviewDeliveries } from '../../../worker/dist/review.js';
import { createGeneralSupportMailFixture } from './general-support-mail-fixture.mjs';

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

  await scenario('a transport failure persists retry metadata and a later current attempt can accept', async () => {
    const value = await notice(await thread()); let submissions = 0;
    const work = processor({ sender() { if (++submissions === 1) throw new Error('Synthetic private transport detail'); return 'synthetic-second-acceptance'; } });
    await assert.rejects(work.process(value.id), /retry or review/);
    const failed = await delivery(value.id);
    assert.equal(failed.state, 'pending'); assert.equal(failed.attempts, 1); assert.equal(failed.last_failure_code, 'transport-failed');
    assert.equal(failed.failed_at, null); assert.equal(failed.attempt_token, null);
    assert.equal((await work.process(value.id)).state, 'accepted');
    assert.equal((await delivery(value.id)).attempts, 2); assert.equal(submissions, 2);
  });

  await scenario('bounded automatic attempts stop after six transport failures', async () => {
    const value = await notice(await thread()), work = processor({ sender() { throw new Error('Synthetic transport interruption'); } });
    for (let attempt = 0; attempt < 6; attempt++) await assert.rejects(work.process(value.id), /retry or review/);
    const row = await delivery(value.id); assert.equal(row.state, 'failed'); assert.equal(row.attempts, 6);
    assert.equal(row.last_failure_code, 'transport-failed'); assert.ok(row.failed_at);
    assert.equal((await work.process(value.id)).state, 'already-terminal'); assert.equal(work.messages.length, 6);
  });

  await scenario('acceptance lost before receipt persistence exposes the documented duplicate window', async () => {
    const value = await notice(await thread());
    const interrupted = processor({ customRepository: {
      claim: id => repository.claim(id), eligibility: record => repository.eligibility(record),
      skipped: (record, reason) => repository.skipped(record, reason),
      failed: (record, code, terminal) => repository.failed(record, code, terminal),
      async accepted() { throw new Error('Synthetic acceptance-receipt interruption'); },
    } });
    await assert.rejects(interrupted.process(value.id), /acceptance-receipt interruption/);
    const ambiguous = await delivery(value.id); assert.equal(ambiguous.state, 'sending');
    assert.equal(ambiguous.provider_message_id, null); assert.equal(ambiguous.last_failure_code, null);
    assert.equal(interrupted.messages.length, 1); assert.ok(!interrupted.logs.some(row => row.state === 'accepted'));
    await pool.query("UPDATE mail_delivery SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [value.id]);
    const recovery = processor(); assert.equal((await recovery.process(value.id)).state, 'accepted');
    assert.equal(recovery.messages.length + interrupted.messages.length, 2, 'External acceptance cannot be made exactly once by the database');
    assert.equal((await delivery(value.id)).attempts, 2);
  });

  await scenario('concurrent claims serialize and expired-lease replacement fences every old receipt', async () => {
    const value = await notice(await thread());
    const claims = await Promise.allSettled([repository.claim(value.id), repository.claim(value.id)]);
    assert.equal(claims.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(claims.filter(result => result.status === 'rejected').length, 1);
    const original = claims.find(result => result.status === 'fulfilled').value;
    await pool.query("UPDATE mail_delivery SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [value.id]);
    const replacement = await repository.claim(value.id);
    assert.notEqual(replacement.attemptToken, original.attemptToken);
    assert.equal(await repository.accepted(original, 'stale-provider-id'), false);
    assert.equal(await repository.failed(original, 'transport-failed', true), false);
    assert.equal(await repository.skipped(original, 'recipient-unavailable'), false);
    assert.equal((await delivery(value.id)).attempt_token, replacement.attemptToken);
    assert.equal(await repository.accepted(replacement, 'current-provider-id'), true);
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
      const before = await delivery(value.id); assert.equal(await repository.claim(value.id), null);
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
    const work = processor(); assert.equal((await work.process(value.id)).reason, 'consumed'); assert.equal(work.messages.length, 0);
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
