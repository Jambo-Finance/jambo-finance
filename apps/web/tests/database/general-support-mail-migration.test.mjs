import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { renderQueueConstruction } from '@jambo-finance/mail/migrations';
import { createFixture } from './fixture.mjs';
import { copyIntakeMigrationPrefix } from './migration-prefix.mjs';
import { currentGeneralSupportMailSnapshot } from './general-support-mail-fixture.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const { drizzle } = require('drizzle-orm/node-postgres');
const { migrate } = require('drizzle-orm/node-postgres/migrator');
const { generateMigration } = require('drizzle-kit/api');
const draft = name => readFile(path.join(app, 'migrations/drafts', name), 'utf8');
const statements = text => text.split('--> statement-breakpoint').map(part => part.trim()).filter(Boolean);

test('saved G1c application and library migration candidates preserve populated registered history', { timeout: 30000 }, async t => {
  const fixture = await createFixture({ schema: 'empty' });
  t.after(() => fixture.close());
  const pool = fixture.pool;
  t.diagnostic(`Owned socket fixture ${fixture.directory}; saved SQL only, no retained target`);
  const activeJournal = await readFile(path.join(app, 'migrations/meta/_journal.json'), 'utf8');
  const prefix = await copyIntakeMigrationPrefix(fixture.directory);
  await migrate(drizzle({ client: pool }), { migrationsFolder: prefix });
  for (const statement of statements(await draft('general-support.sql'))) await pool.query(statement);
  const { rows: oldTables } = await pool.query(`SELECT c.relname,c.oid::text FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p') ORDER BY c.relname`);
  assert.equal(oldTables.length, 25);
  const names = oldTables.map(row => row.relname);
  async function shape() {
    const tables = (await pool.query(`SELECT c.relname,c.oid::text FROM pg_class c
      JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname`, [names])).rows;
    const columns = (await pool.query(`SELECT c.relname,a.attnum,a.attname,a.atttypid::text,a.atttypmod,a.attnotnull,
      pg_get_expr(d.adbin,d.adrelid) AS default_value FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
      WHERE n.nspname='public' AND c.relname=ANY($1::text[]) AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname,a.attnum`, [names])).rows;
    const constraints = (await pool.query(`SELECT c.relname,k.conname,pg_get_constraintdef(k.oid) AS definition
      FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname,k.conname`, [names])).rows;
    const indexes = (await pool.query('SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname=$1 AND tablename=ANY($2::text[]) ORDER BY tablename,indexname', ['public', names])).rows;
    return { tables, columns, constraints, indexes };
  }
  const userId = 'g1c-retained-synthetic-user', ticketId = randomUUID(), guestId = randomUUID(), messageId = randomUUID();
  await pool.query('INSERT INTO "user"(id,name,email,email_verified) VALUES($1,$2,$3,true)', [userId, 'Retained Synthetic', 'retained@example.invalid']);
  await pool.query(`INSERT INTO general_support_ticket(id,requester_guest_id,requester_email,subject,creation_request_id,last_message_number)
    VALUES($1,$2,'guest@example.invalid','Retained synthetic ticket',$3,1)`, [ticketId, guestId, randomUUID()]);
  await pool.query(`INSERT INTO general_support_message(id,ticket_id,message_number,author_guest_id,author_role,request_id,body)
    VALUES($1,$2,1,$3,'guest',$4,'Retained synthetic text')`, [messageId, ticketId, guestId, randomUUID()]);
  await pool.query(`INSERT INTO general_support_event(ticket_id,actor_kind,actor_guest_id,actor_proof_id,request_id,action,revision,message_id)
    VALUES($1,'guest',$2,$3,$4,'ticket.created',1,$5)`, [ticketId, guestId, randomUUID(), randomUUID(), messageId]);
  async function data() {
    const result = {};
    for (const table of ['user', 'general_support_ticket', 'general_support_message', 'general_support_event']) {
      result[table] = (await pool.query(`SELECT to_jsonb(t) AS row FROM "${table}" t ORDER BY id`)).rows;
    }
    return result;
  }
  const beforeShape = await shape(), beforeData = await data();
  const history = (await pool.query('SELECT id,hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
  assert.equal(history.length, 11);
  const applicationSql = await draft('general-support-mail.sql'), applicationStatements = statements(applicationSql);
  const queueSql = await draft('application-jobs.sql');

  await t.test('saved historical General SQL matches its frozen mail table and all29 other current tables; Case upgrade separately verifies the current mail table', async () => {
    const { baseline, snapshot } = await currentGeneralSupportMailSnapshot();
    const saved = JSON.parse(await draft('general-support-mail.snapshot.json'));
    const frozenMail = JSON.parse(await draft('case-mail-delivery.general.snapshot.json'));
    assert.deepEqual(frozenMail.tables['public.mail_delivery'], saved.tables['public.mail_delivery'],
      'The later Case upgrade must begin from the exact historical General mail table');
    // Current portable source deliberately extends this one shared table. Keep
    // the historical General draft immutable; case-mail-upgrade.test compares
    // the additive upgrade with the actual current mail schema and populated rows.
    const historical = { ...snapshot, tables: { ...snapshot.tables,
      'public.mail_delivery': frozenMail.tables['public.mail_delivery'] } };
    assert.equal(Object.keys(historical.tables).length, 30);
    assert.equal(saved.prevId, baseline.id);
    assert.deepEqual(saved.tables, historical.tables);
    const actual = await generateMigration(baseline, historical);
    assert.deepEqual(applicationStatements, actual.map(part => part.trim()));
    assert.equal(applicationStatements.length, 14);
    for (const statement of applicationStatements) assert.match(statement, /^(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/);
    assert.equal(queueSql, renderQueueConstruction()+"\nSELECT application_jobs.create_queue('application-mail','{\"policy\":\"standard\",\"notify\":false}'::jsonb);\n");
  });
  await t.test('partial application DDL failure rolls back without altering retained objects or rows', async () => {
    await pool.query('BEGIN');
    try {
      await pool.query(applicationStatements[0]);
      await assert.rejects(pool.query('SELECT 1/0'), error => error.code === '22012');
    } finally { await pool.query('ROLLBACK'); }
    assert.equal((await pool.query("SELECT to_regclass('public.general_support_guest_access') AS name")).rows[0].name, null);
    assert.deepEqual(await shape(), beforeShape); assert.deepEqual(await data(), beforeData);
  });
  await t.test('saved domain migration preserves all25 existing tables, definitions and populated history', async () => {
    await pool.query('BEGIN');
    try { for (const statement of applicationStatements) await pool.query(statement); await pool.query('COMMIT'); }
    catch (error) { await pool.query('ROLLBACK'); throw error; }
    assert.deepEqual(await shape(), beforeShape); assert.deepEqual(await data(), beforeData);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM pg_tables WHERE schemaname='public'")).rows[0].count, 30);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM mail_delivery')).rows[0].count, 0, 'No historical notification backfill');
  });
  await t.test('pinned library installer owns its separate transaction and precreates the standard queue', async () => {
    // Library SQL contains BEGIN/COMMIT: execute it as its own reviewed step,
    // never nest it inside a Drizzle application migration transaction.
    assert.match(queueSql, /BEGIN;/); assert.match(queueSql, /COMMIT;/);
    await pool.query(queueSql);
    assert.equal((await pool.query('SELECT version FROM application_jobs.version')).rows[0].version, 46);
    const queue = (await pool.query('SELECT name,policy,notify FROM application_jobs.queue')).rows;
    assert.deepEqual(queue, [{ name: 'application-mail', policy: 'standard', notify: false }]);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM application_jobs.job')).rows[0].count, 0);
    assert.deepEqual(await shape(), beforeShape); assert.deepEqual(await data(), beforeData);
  });
  await t.test('draft rehearsal leaves the eleven-entry application journal unchanged', async () => {
    assert.deepEqual((await pool.query('SELECT id,hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id')).rows, history);
    assert.equal(await readFile(path.join(app, 'migrations/meta/_journal.json'), 'utf8'), activeJournal);
  });
});
