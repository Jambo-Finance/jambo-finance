import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { URL } from 'node:url';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { buildGeneralSupportMailGrantStatements } from '../../scripts/general-support-mail-permissions.mjs';
import { buildCaseNotificationGrantStatements } from '../../scripts/case-notification-permissions.mjs';
import { createGeneralSupportFixture } from './general-support-fixture.mjs';
import { createClientCaseConversationRuntime } from './client-case-conversation-runtime.mjs';
import { loadCaseNotificationEngine, prepareCaseNotificationMail } from './case-notification-runtime.mjs';

const require = createRequire(new URL('../../package.json', import.meta.url));
const { Pool } = require('pg');
const { Headers } = globalThis;
const runtimeRole = 'fixture_case_notification_web';

test('actual case message/audit/queue and restricted fake-SES worker compose securely', { timeout: 150000 }, async t => {
  // Resolve the already-built engine before starting an owned database. Missing
  // integration/build prerequisites fail without allocating a fixture cluster.
  const engine = await loadCaseNotificationEngine();
  const fixture = await createGeneralSupportFixture(), owner = fixture.pool;
  let pool, runtime, mail;
  t.after(async () => {
    try { await mail?.close(); }
    finally {
      runtime?.close();
      try { if (pool) await pool.end(); }
      finally { await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); }
    }
  });
  await owner.query(`CREATE ROLE ${runtimeRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  for (const statement of buildNeonRuntimeGrantStatements(runtimeRole, { staffWorkspace: true, intake: true })) await owner.query(statement);
  mail = await prepareCaseNotificationMail({ owner, runtimeRole }, { engine });
  pool = new Pool({ ...owner.options, user: runtimeRole, max: 3, application_name: 'case_notification_web_fixture' });
  runtime = await createClientCaseConversationRuntime(pool, { fixtureOwnerPool: owner, ...mail.runtimeOptions });
  const policy = { recheckResourceAccess: runtime.recheckTaxFilingCaseSessionAccess };
  t.diagnostic('Actual native case/queue/worker code, owned socket PostgreSQL, synthetic factor facts and fake SES only; provider acceptance is not delivery.');

  async function person(name, support = false) {
    const actor = await runtime.seed();
    const authenticator = randomUUID(), recovery = randomUUID();
    await owner.query(`UPDATE "user" SET name=$2,two_factor_enabled=true,authenticator_version=$3,
      recovery_codes_version=$4,recovery_codes_acknowledged_version=$4 WHERE id=$1`, [actor.userId, name, authenticator, recovery]);
    await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
      VALUES($1,$2,'SYNTHETIC-UNUSED','SYNTHETIC-UNUSED',true)`, [randomUUID(), actor.userId]);
    await owner.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp(),
      factor_authenticator_version=$2 WHERE id=$1`, [actor.sessionId, authenticator]);
    if (support) {
      await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES($1,'active',true,true)`, [actor.userId]);
      await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,'admin','active')`, [actor.userId]);
      await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
        VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [actor.userId, randomUUID()]);
    }
    return actor;
  }
  const client = await person('Synthetic First Client Full Name');
  const spouse = await person('Synthetic Second Client Full Name');
  const staff = await person('Synthetic Support Full Name', true);
  const extraClient = await person('Synthetic Additional Test Client');
  function binding(actor) { return { expectedViewerUserId: actor.userId, expectedViewerSessionId: actor.sessionId }; }
  async function newCase(members = [client, spouse]) {
    const filing = (await runtime.createTaxFilingCase(members[0].headers, {
      taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
    }, policy)).taxFilingCase;
    for (const actor of members.slice(1)) await owner.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id)
      VALUES($1,$2,$3)`, [filing.id, actor.userId, staff.userId]);
    const grant = await runtime.assignSupport(staff.headers, { taxFilingCaseId: filing.id, staffUserId: staff.userId,
      kind: 'primary', expectedTaxFilingCaseRevision: filing.revision, reason: 'Synthetic notification support assignment', requestId: randomUUID() }, policy);
    return { ...filing, grantId: grant.grantId };
  }
  function staffCommand(filing, body = 'Synthetic full case reply') {
    return { taxFilingCaseId: filing.id, grantId: filing.grantId, clientRequestId: randomUUID(), body };
  }
  async function state(filing) {
    return (await owner.query(`SELECT last_message_number,
      (SELECT count(*)::int FROM tax_filing_case_message WHERE tax_filing_case_id=$1) AS messages,
      (SELECT count(*)::int FROM audit_event WHERE tax_filing_case_id=$1) AS audits,
      (SELECT count(*)::int FROM mail_delivery WHERE tax_filing_case_id=$1) AS deliveries,
      (SELECT count(*)::int FROM application_jobs.job j JOIN mail_delivery d ON j.data->>'deliveryId'=d.id::text WHERE d.tax_filing_case_id=$1) AS jobs
      FROM tax_filing_case WHERE id=$1`, [filing.id])).rows[0];
  }
  const deliveries = filing => owner.query(`SELECT id,requester_user_id,recipient_email,locale,state,source_id,
    membership_revision,encrypted_payload,case_payload_hash,expires_at,payload_purge_reason
    FROM mail_delivery WHERE tax_filing_case_id=$1 ORDER BY requester_user_id`, [filing.id]).then(value => value.rows);
  async function blockedState(actor, filing, mutate) {
    const connection = await owner.connect();
    try {
      await connection.query('BEGIN');
      await connection.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [actor.userId]);
      await connection.query('SELECT id FROM tax_filing_case WHERE id=$1 FOR UPDATE', [filing.id]);
      await mutate(connection); await connection.query('COMMIT');
    } finally { try { await connection.query('ROLLBACK'); } finally { connection.release(); } }
  }

  await t.test('actual worker role has narrow case correlation reads and denies canonical bodies, names, intake, grants, sessions, factors and schema/write access', async () => {
    for (const statement of ['SELECT body FROM tax_filing_case_message LIMIT 1', 'SELECT name FROM "user" LIMIT 1',
      'SELECT * FROM session LIMIT 1', 'SELECT * FROM two_factor LIMIT 1', 'SELECT * FROM tax_filing_case_intake LIMIT 1',
      'SELECT * FROM tax_filing_case_support_grant LIMIT 1', 'SELECT * FROM tax_filing_case LIMIT 1',
      'UPDATE tax_filing_case_message SET body=body WHERE false', 'DELETE FROM tax_filing_case_client_access WHERE false',
      'CREATE TABLE public.forbidden_case_worker(id integer)']) await assert.rejects(() => mail.workerPool.query(statement), error => error.code === '42501');
    const flags = (await mail.workerPool.query(`SELECT has_column_privilege(current_user,'tax_filing_case_message','id','SELECT') AS id,
      has_column_privilege(current_user,'tax_filing_case_message','body','SELECT') AS body,
      has_column_privilege(current_user,'tax_filing_case_client_access','revision','SELECT') AS revision,
      has_table_privilege(current_user,'tax_filing_case_client_access','UPDATE') AS membership_write`)).rows[0];
    assert.deepEqual(flags, { id: true, body: false, revision: true, membership_write: false });
  });
  await t.test('native PgBoss worker fetch dispatches a case delivery and completes its exact attempt without resending', async () => {
    const filing = await newCase([client]);
    const message = await runtime.replyAsStaff(staff.headers, staffCommand(filing, 'Synthetic native queue-dispatch reply'), policy);
    const [delivery] = await deliveries(filing), beforeCalls = mail.captured.length;
    const queueName = engine.mail.get('@jambo-finance/mail/contracts').deliveryQueueName;
    const queueSchema = engine.mail.get('@jambo-finance/mail/migrations').mailQueueSchema;
    const queueErrors = [];
    // Only this worker test starts the installed library lifecycle. The actual
    // web producer above enqueued on its own transaction without starting it.
    // Reuse the verified restricted worker pool; no new connection target,
    // schema creation, migration, scheduler, supervisor or remote provider.
    const boss = new engine.PgBoss({ schema: queueSchema,
      db: { executeSql: (text, values) => mail.workerPool.query(text, values) },
      migrate: false, createSchema: false, schedule: false, supervise: false,
      registerInstance: false, useListenNotify: false, persistWarnings: false });
    boss.on('error', () => { queueErrors.push('queue-error'); });
    try {
      await boss.start({ attempts: 1 });
      assert.equal(await boss.schemaVersion(), 46);
      const jobs = await boss.fetch(queueName, { batchSize: 1, includeMetadata: true });
      assert.equal(jobs.length, 1, 'The first case send job is ready; expiry cleanup remains delayed');
      const [job] = jobs;
      assert.equal(job.id, delivery.id); assert.deepEqual(job.data, { deliveryId: delivery.id });
      assert.equal(job.state, 'active'); assert.equal(message.emailDelivery, 'queued');
      const outcome = await mail.processor(job.data.deliveryId);
      assert.equal(outcome.state, 'accepted');
      const attempt = { id: job.id, retryCount: job.retryCount };
      await boss.complete(queueName, attempt, outcome);
      const completed = (await owner.query('SELECT state FROM application_jobs.job WHERE name=$1 AND id=$2', [queueName, job.id])).rows[0];
      assert.equal(completed.state, 'completed');
      assert.equal(mail.captured.length, beforeCalls + 1);
      const accepted = (await deliveries(filing))[0];
      assert.equal(accepted.state, 'accepted'); assert.equal(accepted.encrypted_payload, null);
      assert.equal(accepted.payload_purge_reason, 'accepted');
      await boss.complete(queueName, attempt, outcome);
      assert.equal((await mail.processor(job.data.deliveryId)).state, 'already-terminal');
      assert.equal(mail.captured.length, beforeCalls + 1, 'A repeated exact queue acknowledgement cannot send another email');
      assert.deepEqual(await boss.fetch(queueName, { batchSize: 1 }), [], 'Future payload-cleanup job must not be fetched early');
    } finally { await boss.stop({ graceful: true, timeout: 5000 }); }
    assert.deepEqual(queueErrors, []);
  });
  await t.test('restricted reviewed replay supports General and Case sends while retaining Case cleanup and refusing expired/purged payloads without ciphertext rights', async () => {
    const operatorRole = 'fixture_case_notification_operator';
    await owner.query(`CREATE ROLE ${operatorRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
    for (const statement of buildGeneralSupportMailGrantStatements(operatorRole, 'operator')) await owner.query(statement);
    const supplement = buildCaseNotificationGrantStatements(operatorRole, 'operator');
    assert.deepEqual(supplement, [`GRANT SELECT ("payload_purged_at", "expires_at") ON TABLE "public"."mail_delivery" TO "${operatorRole}"`]);
    for (const statement of supplement) await owner.query(statement);
    const operator = new Pool({ ...owner.options, user: operatorRole, max: 1, application_name: 'case_notification_operator_fixture' });
    const { enqueueSupportNotice, replayDelivery } = engine.mail.get('@jambo-finance/mail/queue');
    const queueName = engine.mail.get('@jambo-finance/mail/contracts').deliveryQueueName;
    const row = async id => (await owner.query(`SELECT id,state,revision,replay_count,payload_purged_at,expires_at
      FROM mail_delivery WHERE id=$1`, [id])).rows[0];
    const jobs = async id => (await owner.query(`SELECT id,state,data,start_after FROM application_jobs.job
      WHERE name=$1 AND data->>'deliveryId'=$2 ORDER BY id`, [queueName, id])).rows;
    async function review(delivery) {
      const connection = await operator.connect();
      try {
        await connection.query('BEGIN');
        const id = await replayDelivery({ executeSql: (text, values) => connection.query(text, values) }, {
          deliveryId: delivery.id, expectedRevision: delivery.revision, reviewId: randomUUID(), acknowledgeDuplicateRisk: true,
        });
        await connection.query('COMMIT'); return id;
      } catch (error) { await connection.query('ROLLBACK'); throw error; }
      finally { connection.release(); }
    }
    async function failed(id) {
      const claimed = await mail.repository.claim(id); assert.ok(claimed);
      assert.equal(await mail.repository.failed(claimed, 'transport-failed', true), true);
      // Retained settled queue failure is explicit synthetic fixture setup.
      // Actual fetch/attempt acknowledgement is exercised in the preceding test;
      // every replay below executes the real API on the restricted operator.
      await owner.query(`UPDATE application_jobs.job SET state='failed',completed_on=clock_timestamp()
        WHERE name=$1 AND id=$2`, [queueName, id]);
      return row(id);
    }
    async function failedCase() {
      const filing = await newCase([client]);
      await runtime.replyAsStaff(staff.headers, staffCommand(filing, 'Synthetic reviewed-replay case reply'), policy);
      const [delivery] = await deliveries(filing);
      return failed(delivery.id);
    }
    async function refusedUnchanged(delivery) {
      const before = { delivery: await row(delivery.id), jobs: await jobs(delivery.id) };
      await assert.rejects(() => review(delivery), /not eligible for reviewed replay/);
      assert.deepEqual({ delivery: await row(delivery.id), jobs: await jobs(delivery.id) }, before);
    }
    try {
      const identity = (await operator.query(`SELECT current_user AS role,session_user AS login,inet_server_addr() AS address,
        r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,r.rolinherit,
        has_schema_privilege(current_user,'public','CREATE') AS can_create,
        pg_has_role(current_user,'tax_filing_case_schema_fixture','MEMBER') AS owner_member
        FROM pg_roles r WHERE r.rolname=current_user`)).rows[0];
      assert.equal(identity.role, operatorRole); assert.equal(identity.login, operatorRole); assert.equal(identity.address, null);
      for (const flag of ['rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'rolbypassrls', 'rolinherit', 'can_create', 'owner_member']) assert.equal(identity[flag], false, flag);
      for (const statement of ['SELECT encrypted_payload FROM mail_delivery LIMIT 1', 'SELECT recipient_email FROM mail_delivery LIMIT 1',
        'SELECT body FROM tax_filing_case_message LIMIT 1', 'SELECT * FROM session LIMIT 1',
        'UPDATE mail_delivery SET encrypted_payload=NULL WHERE false']) await assert.rejects(() => operator.query(statement), error => error.code === '42501');
      const rights = (await operator.query(`SELECT
        has_column_privilege(current_user,'mail_delivery','payload_purged_at','SELECT') AS purged,
        has_column_privilege(current_user,'mail_delivery','expires_at','SELECT') AS expiry,
        has_column_privilege(current_user,'mail_delivery','encrypted_payload','SELECT') AS ciphertext,
        has_column_privilege(current_user,'mail_delivery','recipient_email','SELECT') AS recipient`)).rows[0];
      assert.deepEqual(rights, { purged: true, expiry: true, ciphertext: false, recipient: false });

      // Retain a valid synthetic General source, rather than manufacturing a
      // mail row or using the Case namespace to stand in for the other domain.
      const generalId = randomUUID(), ticketId = randomUUID(), messageId = randomUUID(), eventId = randomUUID(), requestId = randomUUID();
      const email = (await owner.query('SELECT email FROM "user" WHERE id=$1', [client.userId])).rows[0].email;
      const source = await owner.connect();
      try {
        await source.query('BEGIN');
        await source.query(`INSERT INTO general_support_ticket(id,requester_user_id,requester_email,subject,creation_request_id,last_message_number)
          VALUES($1,$2,$3,'Synthetic operator replay support ticket',$4,1)`, [ticketId, client.userId, email, requestId]);
        await source.query(`INSERT INTO general_support_message(id,ticket_id,message_number,author_user_id,author_role,request_id,body)
          VALUES($1,$2,1,$3,'requester',$4,'Synthetic operator replay support request')`, [messageId, ticketId, client.userId, requestId]);
        await source.query(`INSERT INTO general_support_event(id,ticket_id,actor_kind,actor_user_id,actor_session_id,request_id,action,revision,message_id)
          VALUES($1,$2,'user',$3,$4,$5,'ticket.created',1,$6)`, [eventId, ticketId, client.userId, client.sessionId, requestId, messageId]);
        await enqueueSupportNotice({ executeSql: (text, values) => source.query(text, values) }, {
          deliveryId: generalId, eventId, ticketId, recipient: { userId: client.userId, guestId: null },
          recipientEmail: email, locale: 'en', origin: runtime.caseRequestOrigin, kind: 'received',
        });
        await source.query('COMMIT');
      } catch (error) { await source.query('ROLLBACK'); throw error; }
      finally { source.release(); }
      const general = await failed(generalId), generalReplay = await review(general);
      assert.notEqual(generalReplay, generalId);
      assert.equal((await row(generalId)).state, 'pending'); assert.equal((await row(generalId)).replay_count, 1);
      assert.deepEqual((await jobs(generalId)).find(job => job.id === generalReplay).data, { deliveryId: generalId });

      const live = await failedCase(), originalJobs = await jobs(live.id);
      const cleanup = originalJobs.find(job => job.id !== live.id);
      assert.equal(cleanup.state, 'created'); assert.ok(cleanup.start_after > new Date());
      // Only the purpose-derived expiry job is exempt. An unrelated ready job
      // for the same delivery must still prevent a second send from being queued.
      const blocker = randomUUID();
      await owner.query(`INSERT INTO application_jobs.job(id,name,data,policy)
        VALUES($1,$2,$3::jsonb,'standard')`, [blocker, queueName, JSON.stringify({ deliveryId: live.id })]);
      await refusedUnchanged(live);
      await owner.query('DELETE FROM application_jobs.job WHERE name=$1 AND id=$2', [queueName, blocker]);
      const replayId = await review(live), replayed = await row(live.id);
      assert.equal(replayed.state, 'pending'); assert.equal(replayed.replay_count, 1);
      assert.equal(replayed.revision, live.revision + 1);
      const replayJobs = await jobs(live.id);
      assert.equal(replayJobs.length, 3); assert.deepEqual(replayJobs.find(job => job.id === cleanup.id), cleanup);
      assert.deepEqual(replayJobs.find(job => job.id === replayId).data, { deliveryId: live.id });
      assert.equal((await mail.processor(live.id)).state, 'accepted');
      const purged = await row(live.id); assert.ok(purged.payload_purged_at);
      await refusedUnchanged(purged);

      const expired = await failedCase();
      await owner.query(`WITH fixture_clock AS MATERIALIZED (SELECT clock_timestamp() AS checked_at)
        UPDATE mail_delivery SET created_at=fixture_clock.checked_at-interval '7 days',
        expires_at=fixture_clock.checked_at-interval '1 day' FROM fixture_clock WHERE id=$1`, [expired.id]);
      await refusedUnchanged(await row(expired.id));
      // The real recovery cleanup purges this failed payload without changing
      // its failed state. Its old review revision and its current one both fail.
      assert.ok(await mail.repository.purgeExpiredCasePayloads(100) >= 1);
      const scrubbed = await row(expired.id);
      assert.equal(scrubbed.state, 'failed'); assert.ok(scrubbed.payload_purged_at);
      await refusedUnchanged(expired);
      await refusedUnchanged(await row(expired.id));
    } finally { await operator.end(); }
  });
  await t.test('new staff reply commits one message/audit and isolated encrypted per-recipient delivery plus ID-only jobs; exact retry adds nothing', async () => {
    const filing = await newCase(); const before = await state(filing), command = staffCommand(filing, 'PRIVATE CASE BODY — retained only in protected history/encrypted delivery');
    const first = await runtime.replyAsStaff(staff.headers, command, policy);
    assert.equal(first.emailDelivery, 'queued');
    const rows = await deliveries(filing); assert.equal(rows.length, 2);
    assert.deepEqual(new Set(rows.map(row => row.requester_user_id)), new Set([client.userId, spouse.userId]));
    assert.equal(new Set(rows.map(row => row.source_id)).size, 2); assert.ok(rows.every(row => row.locale === 'en'));
    assert.ok(rows.every(row => row.encrypted_payload.startsWith('case-v1.') && !row.encrypted_payload.includes(command.body)));
    const jobs = (await owner.query(`SELECT j.data FROM application_jobs.job j JOIN mail_delivery d ON j.data->>'deliveryId'=d.id::text WHERE d.tax_filing_case_id=$1`, [filing.id])).rows;
    assert.equal(jobs.length, 4, 'Each recipient has one send job and one expiry-cleanup job');
    assert.ok(jobs.every(row => Object.keys(row.data).length === 1 && typeof row.data.deliveryId === 'string'));
    assert.ok(!JSON.stringify(jobs).includes(command.body));
    const committed = await state(filing);
    assert.equal(committed.messages, before.messages + 1); assert.equal(committed.audits, before.audits + 1);
    await runtime.replyAsStaff(staff.headers, command, policy); assert.deepEqual(await state(filing), committed);
    await assert.rejects(() => runtime.replyAsStaff(staff.headers, { ...command, body: 'Changed exact retry' }, policy), error => error.statusCode === 409);
    assert.deepEqual(await state(filing), committed);
  });
  await t.test('job insertion failure rolls back allocated message number, message, audit and delivery intent together', async () => {
    const filing = await newCase(); const before = await state(filing);
    await owner.query(`CREATE FUNCTION fail_case_queue_fixture() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'Synthetic queue insertion failure'; END$$`);
    await owner.query('CREATE TRIGGER fail_case_queue_fixture BEFORE INSERT ON application_jobs.job FOR EACH ROW EXECUTE FUNCTION fail_case_queue_fixture()');
    try { await assert.rejects(() => runtime.replyAsStaff(staff.headers, staffCommand(filing), policy), error => error.statusCode === 500); }
    finally { await owner.query('DROP TRIGGER fail_case_queue_fixture ON application_jobs.job'); await owner.query('DROP FUNCTION fail_case_queue_fixture()'); }
    assert.deepEqual(await state(filing), before);
  });
  await t.test('verified recipients and their own exact-generation locale are selected; a client author is excluded', async () => {
    const filing = await newCase([client, spouse, extraClient]);
    await owner.query('UPDATE "user" SET email_verified=false WHERE id=$1', [extraClient.userId]);
    try {
      await runtime.readClientCaseConversation(new Headers({ ...Object.fromEntries(spouse.headers), 'x-jambo-finance-locale': 'sw' }),
        { taxFilingCaseId: filing.id, ...binding(spouse) });
      await runtime.replyAsStaff(staff.headers, staffCommand(filing), policy);
      const rows = await deliveries(filing);
      assert.equal(rows.length, 2); assert.equal(rows.find(row => row.requester_user_id === spouse.userId).locale, 'sw');
      assert.equal(rows.find(row => row.requester_user_id === client.userId).locale, 'en');
      const reply = await runtime.replyToClientCaseConversation(client.headers, { taxFilingCaseId: filing.id, ...binding(client),
        membershipRevision: 1, clientRequestId: randomUUID(), body: 'Client reply to the shared case conversation' });
      const copied = (await owner.query('SELECT requester_user_id FROM mail_delivery WHERE case_message_id=$1', [reply.message.id])).rows;
      assert.deepEqual(copied, [{ requester_user_id: spouse.userId }]);
    } finally { await owner.query('UPDATE "user" SET email_verified=true WHERE id=$1', [extraClient.userId]); }
  });
  await t.test('worker acceptance purges derived payload, repeat job acknowledgement does not send again, UI progress exposes no recipient metadata', async () => {
    const filing = await newCase(); const saved = await runtime.replyAsStaff(staff.headers, staffCommand(filing), policy);
    const rows = await deliveries(filing), calls = mail.captured.length;
    for (const row of rows) assert.equal((await mail.processor(row.id)).state, 'accepted');
    assert.equal(mail.captured.length, calls + 2);
    for (const row of rows) assert.equal((await mail.processor(row.id)).state, 'already-terminal');
    assert.equal(mail.captured.length, calls + 2);
    assert.ok((await deliveries(filing)).every(row => row.state === 'accepted' && row.encrypted_payload === null && row.payload_purge_reason === 'accepted'));
    const clientView = await runtime.readClientCaseConversation(client.headers, { taxFilingCaseId: filing.id, ...binding(client) });
    assert.equal(clientView.workspace.messages.find(row => row.id === saved.id).emailDelivery, 'accepted');
    const serialized = JSON.stringify(clientView);
    for (const row of rows) assert.ok(!serialized.includes(row.recipient_email) && !serialized.includes(row.id));
    assert.ok(mail.safeLogs.every(entry => Object.keys(entry).every(key => ['event', 'deliveryId', 'state', 'reason'].includes(key))));
  });
  await t.test('changed email, verification removal and revoke/regrant cancel their unsent copies without following the new address', async () => {
    for (const mode of ['email', 'unverified', 'regrant']) {
      const target = await person(`Synthetic eligibility ${mode}`), filing = await newCase([target]);
      await runtime.replyAsStaff(staff.headers, staffCommand(filing), policy);
      const [row] = await deliveries(filing), calls = mail.captured.length;
      await blockedState(target, filing, async connection => {
        if (mode === 'email') await connection.query('UPDATE "user" SET email=$2 WHERE id=$1', [target.userId, `changed-${randomUUID()}@example.invalid`]);
        if (mode === 'unverified') await connection.query('UPDATE "user" SET email_verified=false WHERE id=$1', [target.userId]);
        if (mode === 'regrant') await connection.query('UPDATE tax_filing_case_client_access SET revision=revision+2 WHERE tax_filing_case_id=$1 AND user_id=$2', [filing.id, target.userId]);
      });
      const outcome = await mail.processor(row.id);
      assert.equal(outcome.state, 'skipped'); assert.equal(outcome.reason, mode === 'regrant' ? 'revoked' : 'recipient-unavailable');
      assert.equal(mail.captured.length, calls);
      assert.equal((await deliveries(filing))[0].encrypted_payload, null);
    }
  });
  await t.test('database expiry rejects derived case payload even when the process clock lags', async () => {
    const filing = await newCase([client]); await runtime.replyAsStaff(staff.headers, staffCommand(filing), policy);
    const [row] = await deliveries(filing);
    // Move this owned fixture's derived payload timestamps together to preserve
    // the real schema constraints while the test process intentionally lags.
    await owner.query(`WITH fixture_clock AS MATERIALIZED (SELECT clock_timestamp() AS checked_at)
      UPDATE mail_delivery SET created_at=fixture_clock.checked_at-interval '7 days',
      expires_at=fixture_clock.checked_at-interval '1 day' FROM fixture_clock WHERE id=$1`, [row.id]);
    const processor = engine.createDeliveryProcessor({ repository: mail.repository, deliveryKey: mail.deliveryKey,
      origin: runtime.caseRequestOrigin, now: () => new Date('2020-01-01T00:00:00Z'),
      send: async () => { assert.fail('Expired case payload must not reach fake SES'); } });
    assert.equal((await processor(row.id)).state, 'skipped');
    const expired = (await deliveries(filing))[0];
    assert.equal(expired.encrypted_payload, null); assert.equal(expired.payload_purge_reason, 'skipped');
  });
  await t.test('the actual renderer/queue/processor preserves a full32KiB escaped body and a permission-checked locale portal CTA', async () => {
    const filing = await newCase([client]); const body = '"&<>'.repeat(8192);
    assert.equal(Buffer.byteLength(body, 'utf8'), 32768);
    await runtime.replyAsStaff(staff.headers, staffCommand(filing, body), policy);
    const [row] = await deliveries(filing);
    assert.equal((await mail.processor(row.id)).state, 'accepted');
    const sent = mail.captured.at(-1);
    assert.ok(sent.text.includes(body)); assert.ok(sent.html.includes('&amp;') && sent.html.includes('&lt;'));
    assert.ok(sent.text.includes(`/en/account/tax-filing-cases/${filing.id}/conversation`));
    assert.ok(!sent.html.includes('Reply to this email'));
    assert.ok(!Object.hasOwn(sent, 'attachments'));
  });
  await t.test('ambiguous external acceptance holds the notice without resending or creating a second domain intent', async () => {
    const filing = await newCase([client]); const command = staffCommand(filing);
    await runtime.replyAsStaff(staff.headers, command, policy); const [row] = await deliveries(filing);
    const before = await state(filing); let calls = 0;
    mail.setTransport(async () => { calls++; throw new Error('Synthetic accepted-send response lost'); });
    try {
      const expected = { deliveryId: row.id, state: 'failed', reason: 'transport-failed' };
      assert.deepEqual(await mail.processor(row.id), expected);
      const { rows: [held] } = await owner.query(`SELECT state, attempts, last_failure_code, provider_message_id, attempt_token
        FROM mail_delivery WHERE id=$1`, [row.id]);
      assert.deepEqual(held, { state: 'failed', attempts: 1, last_failure_code: 'transport-failed',
        provider_message_id: null, attempt_token: null });
      assert.deepEqual(await mail.processor(row.id), expected);
      assert.equal(calls, 1);
      assert.deepEqual(await state(filing), before);
    } finally { mail.setTransport(async message => { mail.captured.push(message); return `synthetic-ses-${mail.captured.length}`; }); }
  });
  await t.test('native expiry at the queued intent boundary rolls back message/audit/delivery/jobs, and a revoked session cannot retry', async () => {
    const actor = await person('Synthetic expiry author', true), filing = await newCase([client]);
    const grant = await runtime.assignSupport(staff.headers, { taxFilingCaseId: filing.id, staffUserId: actor.userId,
      kind: 'escalation', expectedTaxFilingCaseRevision: 2, reason: 'Synthetic expiry scope', requestId: randomUUID() }, policy);
    const command = { ...staffCommand(filing), grantId: grant.grantId };
    const before = await state(filing);
    await owner.query("UPDATE session SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=$1", [actor.sessionId]);
    let queued = false;
    const pending = runtime.observe(() => runtime.replyAsStaff(actor.headers, command, policy), async (query, run) => {
      const result = await run();
      if (!queued && /insert into application_jobs\.job/i.test(query.sql)) {
        // Observe the database clock with an ordinary MVCC read on the owner
        // pool. Updating/revoking the locked native session here would wait on
        // this reply's SHARE lock and deadlock the test. Elapsed expiry needs
        // no conflicting write and is rechecked before protected completion.
        queued = true; const deadline = Date.now() + 5000; let expired = false;
        while (Date.now() < deadline) {
          expired = (await owner.query('SELECT expires_at<=clock_timestamp() AS expired FROM session WHERE id=$1', [actor.sessionId])).rows[0]?.expired;
          if (expired) break; await delay(5);
        }
        assert.equal(expired, true);
      }
      return result;
    });
    const result = await pending.done;
    assert.equal(queued, true); assert.equal(result.ok, false); assert.equal(result.error.statusCode, 401);
    assert.deepEqual(await state(filing), before);
    const revoked = await person('Synthetic revoked author', true);
    const revokedGrant = await runtime.assignSupport(staff.headers, { taxFilingCaseId: filing.id, staffUserId: revoked.userId,
      kind: 'escalation', expectedTaxFilingCaseRevision: 3, reason: 'Synthetic revoked scope', requestId: randomUUID() }, policy);
    assert.equal((await runtime.native('revoke-session', revoked)).status, 200);
    const afterGrant = await state(filing);
    await assert.rejects(() => runtime.replyAsStaff(revoked.headers, { ...command, grantId: revokedGrant.grantId }, policy), error => error.statusCode === 401);
    assert.deepEqual(await state(filing), afterGrant);
  });
});
