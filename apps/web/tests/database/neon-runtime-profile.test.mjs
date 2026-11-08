import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { URL } from 'node:url';
import { buildNeonRuntimeGrantStatements, getNeonRuntimeProfile } from '../../scripts/neon-runtime-profile.mjs';
import { readNeonEffectivePrivileges, readPortableNeonSchema } from '../../scripts/preflight-neon-founders.mjs';
import { assertDisposableCaseDatabaseClosed, closeDisposableCaseDatabase,
  createDisposableRestrictedCaseDatabase, getDisposableCaseDatabase } from '../browser/disposable-case-database.mjs';

const require = createRequire(new URL('../../package.json', import.meta.url));
const { Pool } = require('pg');
const { drizzle } = require('drizzle-orm/node-postgres');
const { sql } = require('drizzle-orm');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('runtime profile cannot render injected roles or silently enable optional capabilities', () => {
  for (const role of ['', 'Upper', 'runtime;DROP ROLE owner', 'x'.repeat(64), null]) {
    assert.throws(() => buildNeonRuntimeGrantStatements(role), /INVALID_RUNTIME_ROLE_IDENTIFIER/);
  }
  for (const options of [{ pendingSetupCancellation: 'true' }, { unknown: true }, null]) {
    assert.throws(() => getNeonRuntimeProfile(options), /INVALID_RUNTIME_PROFILE_OPTIONS/);
  }
  const normal = getNeonRuntimeProfile();
  const optional = getNeonRuntimeProfile({ pendingSetupCancellation: true });
  assert.deepEqual(normal.tables.filter(row => row.delete).map(row => row.table), ['session', 'verification', 'rate_limit']);
  assert.deepEqual(optional.tables.filter(row => row.table !== 'two_factor'), normal.tables.filter(row => row.table !== 'two_factor'));
  assert.equal(normal.tables.find(row => row.table === 'two_factor').delete, false);
  assert.equal(optional.tables.find(row => row.table === 'two_factor').delete, true);
  assert.throws(() => normal.tables[0].update.push('email'), TypeError);
});

test('PostgreSQL18 migration baseline and effective restricted runtime privileges', { timeout: 120_000 }, async t => {
  const handle = await createDisposableRestrictedCaseDatabase();
  const fixture = getDisposableCaseDatabase(handle);
  const { settings, ownerPool: owner } = fixture;
  const pool = new Pool({ host: settings.host, port: settings.port, database: settings.database,
    user: settings.runtimeRole, password: () => '', ssl: false, max: 2,
    connectionTimeoutMillis: 5_000, statement_timeout: 5_000, query_timeout: 10_000 });
  t.after(async () => {
    try { await pool.end(); }
    finally { await closeDisposableCaseDatabase(handle); await assertDisposableCaseDatabaseClosed(handle); }
  });
  assert.equal(Math.floor(fixture.metadata.serverVersionNum / 10_000), 18,
    'Set TAX_FILING_CASE_SCHEMA_POSTGRES_BIN to actual PostgreSQL18 server tools;17 is not18 evidence.');
  assert.equal(fixture.metadata.runtimeProfile, 'restricted');
  assert.equal(fixture.history.length, 9);
  assert.equal(fixture.tables.length, 15);
  t.diagnostic(`PostgreSQL ${fixture.metadata.serverVersionNum};9 journaled migrations;15 migrator-owned application tables; rerun no-op; socket-only disposable target.`);

  await t.test('fresh login has no elevated attributes, memberships, ownership, CREATE or TEMP', async () => {
    const { rows: [flags] } = await pool.query(`SELECT r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
      EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid) AS member,
      EXISTS(SELECT 1 FROM pg_database WHERE datdba=r.oid) AS owns_database,
      EXISTS(SELECT 1 FROM pg_namespace WHERE nspowner=r.oid) AS owns_schema,
      EXISTS(SELECT 1 FROM pg_class WHERE relowner=r.oid) AS owns_relation,
      has_database_privilege(current_user,current_database(),'CREATE') AS database_create,
      has_database_privilege(current_user,current_database(),'TEMP') AS temporary,
      has_schema_privilege(current_user,'public','CREATE') AS schema_create
      FROM pg_roles r WHERE r.rolname=current_user`);
    assert.ok(Object.values(flags).every(value => value === false));
    for (const statement of ['CREATE TABLE public.forbidden(id int)', 'CREATE TEMP TABLE forbidden(id int)',
      'SET ROLE case_browser_migrator', 'SET ROLE case_browser_founder_operator',
      'SELECT * FROM drizzle.__drizzle_migrations']) {
      await assert.rejects(pool.query(statement), error => error.code === '42501');
    }
    const { rows: [rights] } = await pool.query(`SELECT EXISTS(
        SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
        WHERE c.oid='public."user"'::regclass AND a.grantee=0 AND a.privilege_type='SELECT') AS public_read,
      has_table_privilege(current_user,'public."user"','SELECT WITH GRANT OPTION') AS can_grant`);
    assert.deepEqual(rights, { public_read: false, can_grant: false });
  });

  await t.test('every actual application column has only the reviewed effective rights', async () => {
    for (const table of getNeonRuntimeProfile().tables) {
      const relation = `public."${table.table}"`;
      const { rows } = await pool.query(`SELECT a.attname AS name,
        has_column_privilege(current_user,c.oid,a.attnum,'SELECT') AS read,
        has_column_privilege(current_user,c.oid,a.attnum,'INSERT') AS insert,
        has_column_privilege(current_user,c.oid,a.attnum,'UPDATE') AS update,
        has_column_privilege(current_user,c.oid,a.attnum,'REFERENCES') AS reference
        FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
        WHERE c.oid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`, [relation]);
      assert.ok(rows.length > 0);
      for (const row of rows) assert.deepEqual(row, { name: row.name, read: true,
        insert: table.insert, update: table.update.includes(row.name), reference: false }, `${table.table}.${row.name}`);
      const { rows: [rights] } = await pool.query(`SELECT
        has_table_privilege(current_user,$1,'DELETE') AS delete,
        has_table_privilege(current_user,$1,'UPDATE') AS blanket_update,
        has_table_privilege(current_user,$1,'TRUNCATE') AS truncate,
        has_table_privilege(current_user,$1,'TRIGGER') AS trigger,
        has_table_privilege(current_user,$1,'MAINTAIN') AS maintain`, [relation]);
      assert.deepEqual(rights, { delete: table.delete, blanket_update: false, truncate: false, trigger: false, maintain: false });
    }
  });

  await t.test('backend rejects identity, session-deadline, permission and retained-history changes', async () => {
    for (const statement of [
      'UPDATE "user" SET email=email', 'UPDATE account SET password=password',
      'UPDATE session SET expires_at=expires_at', 'UPDATE session_reference SET sign_in_id=sign_in_id',
      'UPDATE sign_in_policy SET absolute_expires_at=absolute_expires_at',
      'UPDATE passkey SET credential_id=credential_id', 'UPDATE staff_access SET can_manage_support=true',
      'INSERT INTO staff_access(user_id) VALUES (\'forbidden\')', 'DELETE FROM two_factor',
      'DELETE FROM "user"', 'DELETE FROM account', 'DELETE FROM passkey', 'DELETE FROM session_reference',
      'DELETE FROM sign_in_policy', 'DELETE FROM tax_filing_case_message', 'DELETE FROM audit_event',
    ]) await assert.rejects(pool.query(statement), error => error.code === '42501', statement);
  });

  await t.test('pg plus Drizzle retains one backend and real savepoint rollback within an interactive transaction', async () => {
    const database = drizzle({ client: pool });
    await database.transaction(async tx => {
      const initial = (await tx.execute(sql`SELECT pg_backend_pid() AS pid`)).rows[0].pid;
      await tx.execute(sql`INSERT INTO verification(id,identifier,value,expires_at,created_at,updated_at)
        VALUES('savepoint-kept','synthetic','retained',clock_timestamp()+interval '1 hour',clock_timestamp(),clock_timestamp())`);
      await assert.rejects(tx.transaction(async nested => {
        assert.equal((await nested.execute(sql`SELECT pg_backend_pid() AS pid`)).rows[0].pid, initial);
        await nested.execute(sql`INSERT INTO verification(id,identifier,value,expires_at,created_at,updated_at)
          VALUES('savepoint-rolled-back','synthetic','discarded',clock_timestamp()+interval '1 hour',clock_timestamp(),clock_timestamp())`);
        throw new Error('INTENTIONAL_SAVEPOINT_ROLLBACK');
      }), /INTENTIONAL_SAVEPOINT_ROLLBACK/);
      assert.equal((await tx.execute(sql`SELECT pg_backend_pid() AS pid`)).rows[0].pid, initial);
      assert.equal((await tx.execute(sql`SELECT count(*)::int AS n FROM verification WHERE id='savepoint-rolled-back'`)).rows[0].n, 0);
    });
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM verification WHERE id='savepoint-kept'")).rows[0].n, 1);
  });

  const client = await owner.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query('SET LOCAL search_path=pg_catalog');
    const schema = await readPortableNeonSchema(client);
    const privileges = await readNeonEffectivePrivileges(client, settings.runtimeRole, 18);
    assert.equal(schema.tables.filter(table => table.schema === 'public').length, 15);
    assert.deepEqual(schema.tables.filter(table => table.schema === 'drizzle').map(table => table.name), ['__drizzle_migrations']);
    t.diagnostic(JSON.stringify({ portableSchemaSha256: digest(schema), effectiveRuntimePrivilegesSha256: digest(privileges),
      historySha256: digest(fixture.history), postgresVersionNum: fixture.metadata.serverVersionNum,
      localOnly: true, neonPooledOrTlsAcceptance: false }));
    await client.query('COMMIT');
  } finally { await client.query('ROLLBACK'); client.release(); }
});
