import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { URL } from 'node:url';
import { createGeneralSupportMailFixture } from './general-support-mail-fixture.mjs';
import { buildGeneralSupportMailGrantStatements } from '../../scripts/general-support-mail-permissions.mjs';
import { createDeliveryQueue, fromDrizzle } from '@jambo-finance/mail/queue';
import { deliveryQueueName } from '@jambo-finance/mail/contracts';
import { createDeliveryProcessor } from '../../../worker/dist/process-delivery.js';
import { PostgresDeliveryRepository } from '../../../worker/dist/postgres-repository.js';

const require = createRequire(new URL('../../package.json', import.meta.url));
const mailRequire = createRequire(new URL('../../../../packages/mail/package.json', import.meta.url));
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
