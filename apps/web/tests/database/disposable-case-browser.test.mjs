import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import process from 'node:process';
import test from 'node:test';
import { createDisposableCaseDatabase, createDisposableRestrictedCaseDatabase, getDisposableCaseDatabase, closeDisposableCaseDatabase,
  provisionDisposableCaseFounders, assertDisposableCaseDatabaseClosed }
  from '../browser/disposable-case-database.mjs';

const require = createRequire(import.meta.url);
const { Client } = require('pg');

test('disposable browser DB capabilities reject copied/fabricated handles and all target options', async () => {
  for (const handle of [undefined, null, {}, Object.freeze({ runtimeUrl: 'postgresql://remote.invalid/production' })]) {
    assert.throws(() => getDisposableCaseDatabase(handle), { code: 'DISPOSABLE_CASE_HANDLE_REQUIRED' });
    await assert.rejects(closeDisposableCaseDatabase(handle), { code: 'DISPOSABLE_CASE_HANDLE_REQUIRED' });
    await assert.rejects(provisionDisposableCaseFounders(handle, {}), { code: 'DISPOSABLE_CASE_HANDLE_REQUIRED' });
  }
  for (const options of [undefined, {}, { runtimeUrl: 'postgresql://remote.invalid/production' }]) {
    for (const create of [createDisposableCaseDatabase, createDisposableRestrictedCaseDatabase]) {
      await assert.rejects(create(options), { code: 'DISPOSABLE_CASE_OPTIONS_NOT_SUPPORTED' });
    }
  }
});

test('disposable browser DB replays the entire saved chain with distinct restricted roles and exact cleanup',
  { timeout: 120_000 }, async (t) => {
    const savedUrl = process.env.DATABASE_URL;
    const savedPassword = process.env.PGPASSWORD;
    process.env.DATABASE_URL = 'postgresql://must-not-use:private@remote.invalid/production';
    process.env.PGPASSWORD = 'must-not-read-owner-credentials';
    let handle, client;
    t.after(async () => {
      try { if (client) await client.end(); }
      finally {
        try { if (handle) await closeDisposableCaseDatabase(handle); }
        finally {
          if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl;
          if (savedPassword === undefined) delete process.env.PGPASSWORD; else process.env.PGPASSWORD = savedPassword;
        }
      }
    });
    handle = await createDisposableCaseDatabase();
    const target = getDisposableCaseDatabase(handle);
    assert.ok(Object.isFrozen(handle) && Object.isFrozen(target) && Object.isFrozen(target.settings));
    assert.throws(() => getDisposableCaseDatabase({ ...handle }), { code: 'DISPOSABLE_CASE_HANDLE_REQUIRED' });
    assert.match(target.settings.host, /^\/tmp\/tax-filing-case-schema-[A-Za-z0-9]+$/);
    assert.equal(target.settings.database, 'postgres');
    assert.equal(new Set([target.settings.runtimeRole, target.settings.migrationOwner, target.settings.operatorRole]).size, 3);
    assert.ok(target.history.length > 0 && target.tables.length > 0);
    assert.ok(target.tables.every((table) => table.owner === target.settings.migrationOwner));
    assert.ok(!JSON.stringify(target).includes('postgresql:') && !JSON.stringify(target).includes('private@'));
    client = new Client({ connectionString: target.runtimeUrl, connectionTimeoutMillis: 5_000 });
    await client.connect();
    const identity = (await client.query(`SELECT current_database() AS database,current_user AS role,
      session_user AS login,inet_server_addr() AS address`)).rows[0];
    assert.deepEqual(identity, { database: 'postgres', role: target.settings.runtimeRole,
      login: target.settings.runtimeRole, address: null });
    const flags = (await client.query(`SELECT rolinherit,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls
      FROM pg_roles WHERE rolname=current_user`)).rows[0];
    assert.ok(Object.values(flags).every((value) => value === false));
    for (const statement of [
      'CREATE TABLE public.unapproved_disposable_table(id integer)',
      `SET ROLE ${target.settings.migrationOwner}`,
      `SET ROLE ${target.settings.operatorRole}`,
      'SELECT * FROM drizzle.__drizzle_migrations',
      'INSERT INTO staff_access(user_id) VALUES (\'unapproved\')',
      'UPDATE staff_access SET can_manage_support=true',
      'UPDATE audit_event SET revision=2',
      'DELETE FROM tax_filing_case_message',
    ]) await assert.rejects(client.query(statement), (error) => error.code === '42501');
    for (const table of target.tables) await client.query(`SELECT * FROM public."${table.name}" LIMIT 0`);
    const installed = (await target.ownerPool.query(`SELECT hash,created_at::text AS "createdAt"
      FROM drizzle.__drizzle_migrations ORDER BY id`)).rows;
    assert.deepEqual(installed, target.history);

    const founderUserIds = ['opaque-disposable-founder-a', 'opaque-disposable-founder-b'];
    for (const id of [...founderUserIds, 'opaque-disposable-third-account']) {
      await target.ownerPool.query(`INSERT INTO public."user"(id,name,email,email_verified,created_at,updated_at)
        VALUES($1,'Synthetic disposable founder',$2,true,clock_timestamp(),clock_timestamp())`,
      [id, `${id}@example.invalid`]);
    }
    const intent = { founderUserIds, requestId: randomUUID() };
    assert.equal((await provisionDisposableCaseFounders(handle, intent)).status, 'ready');
    assert.equal((await target.ownerPool.query('SELECT count(*)::int AS n FROM staff_access')).rows[0].n, 0);
    assert.equal((await provisionDisposableCaseFounders(handle, { ...intent, mode: 'apply' })).status, 'provisioned');
    assert.equal((await provisionDisposableCaseFounders(handle, {
      ...intent, founderUserIds: [...founderUserIds].reverse(), mode: 'apply',
    })).status, 'already_provisioned');
    await assert.rejects(provisionDisposableCaseFounders(handle, { ...intent, requestId: randomUUID(), mode: 'apply' }),
      { code: 'DISPOSABLE_CASE_FOUNDER_INTENT_CHANGED' });
    await assert.rejects(provisionDisposableCaseFounders(handle, { ...intent,
      founderUserIds: [founderUserIds[0], 'opaque-disposable-third-account'], mode: 'apply' }),
    { code: 'DISPOSABLE_CASE_FOUNDER_INTENT_CHANGED' });
    assert.deepEqual((await target.ownerPool.query('SELECT user_id FROM staff_access WHERE can_manage_support ORDER BY user_id')).rows,
      [...founderUserIds].sort().map((user_id) => ({ user_id })));
    assert.equal((await target.ownerPool.query("SELECT count(*)::int AS n FROM audit_event WHERE action='staff.bootstrap'")).rows[0].n, 2);
    await client.end(); client = undefined;
    await closeDisposableCaseDatabase(handle);
    await assertDisposableCaseDatabaseClosed(handle);
    assert.throws(() => getDisposableCaseDatabase(handle), { code: 'DISPOSABLE_CASE_HANDLE_CLOSED' });
    await closeDisposableCaseDatabase(handle); // An exact cleanup retry is harmless.
  });
