import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';
import { decryptProofCode, readDeliveryKey } from '@jambo-finance/mail/crypto';
import { PostgresDeliveryRepository } from '../../../worker/dist/postgres-repository.js';
import { createDeliveryProcessor } from '../../../worker/dist/process-delivery.js';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { buildGeneralSupportGrantStatements } from '../../scripts/general-support-permissions.mjs';
import { buildGeneralSupportMailGrantStatements } from '../../scripts/general-support-mail-permissions.mjs';
import { createGeneralSupportMailFixture } from './general-support-mail-fixture.mjs';
import { createGeneralSupportRuntime } from './general-support-runtime.mjs';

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

  await t.test('production guest HTTP issues, redeems, consumes and uses one ticket without account authority', async () => {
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
    for (const key of ['viewerUserId', 'viewerSessionId', 'userId', 'guestId', 'proofId', 'codeDigest', 'browserDigest']) assert.ok(!JSON.stringify(view).includes(`"${key}"`));
    assert.equal((await send('read', { ticketId: randomUUID() }, 403)).code, 'GENERAL_GUEST_ACCESS_REQUIRED');
    await send('reply', { ticketId: created.ticketId, body: 'Synthetic requester follow-up', requestId: randomUUID(), expectedBinding: verified.binding });
    await replyStaff(created.ticketId);
    const resolved = await resolve(created.ticketId);
    await send('reopen', { ticketId: created.ticketId, expectedRevision: resolved.revision, requestId: randomUUID(), expectedBinding: verified.binding });
    assert.equal((await send('read', { ticketId: created.ticketId })).ticket.status, 'open');
    const guestNotices = await notices(created.ticketId);
    assert.deepEqual(guestNotices.map(row => row.kind), ['received', 'staff-reply', 'resolved']);
    for (const notice of guestNotices) { assert.equal(notice.requester_user_id, null); assert.equal(notice.locale, 'sw'); assert.equal(notice.recipient_email, challengeInput.email); assert.equal(notice.origin, environment.PUBLIC_APP_ORIGIN); }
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
