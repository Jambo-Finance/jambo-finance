import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { createFixture } from './fixture.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const { Pool } = require('pg');
const { drizzle } = require('drizzle-orm/node-postgres');
const { migrate } = require('drizzle-orm/node-postgres/migrator');
const { readMigrationFiles } = require('drizzle-orm/migrator');
const migrationsFolder = path.join(app, 'migrations');
const readerRole = 'fixture_rename_reader';
const tableNames = {
  filing_case: 'filing_request',
  case_client_access: 'filing_request_client_access',
  case_support_grant: 'filing_request_support_grant',
  case_message: 'filing_request_message',
};
const shortenedConstraints = {
  case_client_access_case_id_filing_case_id_fk: 'filing_request_client_access_request_fk',
  case_support_grant_case_id_filing_case_id_fk: 'filing_request_support_grant_request_fk',
  case_support_grant_staff_user_id_staff_access_user_id_fk: 'filing_request_support_grant_staff_fk',
};
const id = {
  request: '10000000-0000-4000-8000-000000000001',
  creation: '10000000-0000-4000-8000-000000000002',
  grant: '10000000-0000-4000-8000-000000000003',
  message: '10000000-0000-4000-8000-000000000004',
  reply: '10000000-0000-4000-8000-000000000005',
  createdAudit: '10000000-0000-4000-8000-000000000006',
  replyAudit: '10000000-0000-4000-8000-000000000007',
  createdAction: '10000000-0000-4000-8000-000000000008',
  replyAction: '10000000-0000-4000-8000-000000000009',
  missing: '10000000-0000-4000-8000-000000000099',
};
const timestamp = '2026-11-07T10:11:12.123456Z';
const body = 'Synthetic retained reply — habari.\nKeep its exact UTF-8 bytes.';

function historicalIdentifier(value) {
  return shortenedConstraints[value] ?? value.replaceAll('filing_case', 'filing_request').replaceAll('case', 'filing_request');
}

const finalConstraintNames = {
  filing_request_client_access_request_fk: 'tax_filing_case_client_access_case_fk',
  filing_request_support_grant_request_fk: 'tax_filing_case_support_grant_case_fk',
  filing_request_support_grant_staff_fk: 'tax_filing_case_support_grant_staff_fk',
  filing_request_message_filing_request_id_filing_request_id_fk: 'tax_filing_case_message_case_fk',
};
const stages = [
  {
    tag: '0005_filing_request_names', count: 6, tables: tableNames,
    oldColumn: 'case_id', column: 'filing_request_id',
    oldAction: 'case.created', action: 'filing_request.created',
    renameIdentifier: historicalIdentifier,
    renameDefinition: (value) => value.replaceAll('filing_case', 'filing_request').replaceAll('case_id', 'filing_request_id'),
    hasOldName: (value) => value.includes('case'),
  },
  {
    tag: '0006_tax_filing_case_names', count: 7,
    tables: Object.fromEntries(Object.values(tableNames).map((name) => [name, name.replace('filing_request', 'tax_filing_case')])),
    oldColumn: 'filing_request_id', column: 'tax_filing_case_id',
    oldAction: 'filing_request.created', action: 'tax_filing_case.created',
    renameIdentifier: (value) => finalConstraintNames[value] ?? value.replaceAll('filing_request', 'tax_filing_case'),
    renameDefinition: (value) => value.replaceAll('filing_request', 'tax_filing_case'),
    hasOldName: (value) => value.includes('filing_request'),
  },
];

function sqlState(expected) {
  return (error) => {
    for (let current = error; current; current = current.cause) {
      if (current.code === expected) return true;
    }
    return false;
  };
}

test('0004→0005→0006 preserve populated tax filing cases, atomicity and privileges', { timeout: 120000 }, async (t) => {
  const fixture = await createFixture({ schema: 'empty' });
  const { pool: owner } = fixture;
  const pools = [];
  t.after(async () => {
    let timer;
    try {
      const results = await Promise.race([
        Promise.allSettled(pools.map((pool) => pool.end())),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Rename fixture connections did not drain')), 3000);
        }),
      ]);
      const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
      if (errors.length) throw new AggregateError(errors, 'Rename fixture connection cleanup failed');
    } finally {
      clearTimeout(timer);
      await fixture.close();
      await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
      t.diagnostic(`Removed disposable fixture: ${fixture.directory}`);
    }
  });
  t.diagnostic(`Disposable fixture: ${fixture.directory}; Unix socket only; no application credentials`);
  const database = drizzle({ client: owner });
  const journal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
  assert.deepEqual(journal.entries.map((entry) => entry.tag), [
    '0000_authentication', '0001_authentication_evidence', '0002_authenticator_version',
    '0003_session_references', '0004_case_foundation', '0005_filing_request_names',
    '0006_tax_filing_case_names', '0007_passkey_credential_uniqueness', '0008_session_access_policy',
  ]);
  assert.equal(journal.entries[6].tag, stages.at(-1).tag);
  async function prefix(count) {
    const folder = path.join(fixture.directory, `prefix-${count}`);
    await mkdir(path.join(folder, 'meta'), { recursive: true });
    await writeFile(path.join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, count) }));
    for (const entry of journal.entries.slice(0, count)) {
      await writeFile(path.join(folder, `${entry.tag}.sql`), await readFile(path.join(migrationsFolder, `${entry.tag}.sql`)));
    }
    return folder;
  }
  const prefixFolder = await prefix(5);
  async function history() {
    return (await owner.query('SELECT id, hash, created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
  }
  async function rows(table) {
    // JSONB retains PostgreSQL's microsecond timestamps; pg Date decoding would not.
    return (await owner.query(`SELECT to_jsonb(t) AS row FROM public."${table}" t ORDER BY to_jsonb(t)::text`)).rows.map((entry) => entry.row);
  }
  async function allRows(names) {
    const result = {};
    for (const name of names) result[name] = await rows(name);
    return result;
  }
  async function catalog() {
    const relations = (await owner.query(`SELECT c.oid::text AS oid, c.relname AS name,
      c.relkind AS kind, c.relowner::text AS owner, c.relacl::text AS acl
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','i') ORDER BY c.oid`)).rows;
    const columns = (await owner.query(`SELECT c.oid::text AS relation, a.attnum AS number,
      a.attname AS name, a.atttypid::text AS type, a.attnotnull AS required,
      a.attacl::text AS acl, pg_get_expr(d.adbin,d.adrelid) AS default
      FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
      WHERE n.nspname='public' AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped
      ORDER BY c.oid,a.attnum`)).rows;
    const constraints = (await owner.query(`SELECT k.oid::text AS oid, k.conname AS name,
      k.conrelid::text AS relation, k.contype AS type, k.conkey AS columns,
      k.confrelid::text AS referenced_relation, k.confkey AS referenced_columns,
      k.convalidated AS validated, pg_get_constraintdef(k.oid) AS definition
      FROM pg_constraint k JOIN pg_namespace n ON n.oid=k.connamespace
      WHERE n.nspname='public' ORDER BY k.oid`)).rows;
    return { relations, columns, constraints };
  }
  let names;
  let beforeRows;
  let beforeCatalog;
  let beforeHistory;
  let reader;

  await t.test('actual 0000–0004 seed linked records and a SELECT-only reader', async () => {
    await migrate(database, { migrationsFolder: prefixFolder });
    names = (await owner.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map((row) => row.tablename);
    assert.equal(names.length, 14);
    await owner.query(`INSERT INTO "user"(id,name,email,email_verified,created_at,updated_at)
      VALUES ('rename-client','Synthetic client','rename-client@example.invalid',true,$1,$1),
        ('rename-founder','Synthetic founder','rename-founder@example.invalid',true,$1,$1)`, [timestamp]);
    await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support,created_at,updated_at)
      VALUES ('rename-founder','active',true,true,$1,$1)`, [timestamp]);
    await owner.query(`INSERT INTO filing_case(id,tax_year,created_by_user_id,creation_request_id,
      revision,last_message_number,created_at,updated_at) VALUES ($1,2026,'rename-client',$2,2,1,$3,$3)`, [id.request, id.creation, timestamp]);
    await owner.query(`INSERT INTO case_client_access(case_id,user_id,granted_by_user_id,granted_at)
      VALUES ($1,'rename-client','rename-client',$2)`, [id.request, timestamp]);
    await owner.query(`INSERT INTO case_support_grant(id,case_id,staff_user_id,staff_revision,kind,
      granted_by_user_id,granted_at,grant_reason) VALUES ($1,$2,'rename-founder',1,'primary',
        'rename-founder',$3,'Synthetic retained assignment')`, [id.grant, id.request, timestamp]);
    await owner.query(`INSERT INTO case_message(id,case_id,message_number,author_user_id,client_request_id,body,created_at)
      VALUES ($1,$2,1,'rename-founder',$3,$4,$5)`, [id.message, id.request, id.reply, body, timestamp]);
    await owner.query(`INSERT INTO audit_event(id,actor_kind,actor_user_id,actor_session_id,
      subject_user_id,case_id,resource_id,action,request_id,revision,message_number,occurred_at)
      VALUES ($1,'user','rename-client','synthetic-closed-session','rename-client',$3,$3,'case.created',$4,1,NULL,$7),
        ($2,'user','rename-founder','synthetic-founder-session','rename-client',$3,$5,'message.created',$6,2,1,$7)`,
    [id.createdAudit, id.replyAudit, id.request, id.createdAction, id.message, id.replyAction, timestamp]);
    await owner.query(`CREATE ROLE ${readerRole} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    await owner.query(`GRANT CONNECT ON DATABASE postgres TO ${readerRole}`);
    await owner.query(`GRANT USAGE ON SCHEMA public TO ${readerRole}`);
    await owner.query(`GRANT SELECT ON staff_access, filing_case, case_client_access, case_support_grant, case_message, audit_event TO ${readerRole}`);
    await owner.query(`GRANT SELECT (case_id) ON audit_event TO ${readerRole}`);
    reader = new Pool({ host: fixture.directory, port: owner.options.port, user: readerRole,
      database: 'postgres', password: () => '', ssl: false, max: 1,
      connectionTimeoutMillis: 5000, statement_timeout: 5000, query_timeout: 10000 });
    pools.push(reader);
    assert.equal((await reader.query('SELECT body FROM case_message')).rows[0].body, body);
    await assert.rejects(reader.query('UPDATE audit_event SET action=action'), sqlState('42501'));
    beforeRows = await allRows(names);
    beforeCatalog = await catalog();
    beforeHistory = await history();
    assert.equal(beforeHistory.length, 5);
    assert.match(beforeRows.case_message[0].created_at, /\.123456/);
  });

  for (const stage of stages) {
    // This populated rehearsal owns0005/0006 only; later Auth migrations must
    // not run as a side effect of the final historical rename stage.
    const stageFolder = await prefix(stage.count);
    const stageId = stage.tag.slice(0, 4);
    // Capture the populated prior stage, including microseconds and column grants.
    beforeRows = await allRows(names);
    beforeCatalog = await catalog();
    beforeHistory = await history();
    assert.equal(beforeHistory.length, stage.count - 1);

    await t.test(`${stageId}: audit conversion failure rolls back every rename and journal write`, async () => {
      await owner.query(`CREATE FUNCTION fixture_reject_audit_rename() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF OLD.action='${stage.oldAction}' AND NEW.action='${stage.action}' THEN
            RAISE EXCEPTION 'Synthetic audit conversion rejection' USING ERRCODE='P0001';
          END IF;
          RETURN NEW;
        END $$`);
      await owner.query(`CREATE TRIGGER fixture_reject_audit_rename BEFORE UPDATE OF action ON audit_event
        FOR EACH ROW EXECUTE FUNCTION fixture_reject_audit_rename()`);
      await assert.rejects(migrate(database, { migrationsFolder: stageFolder }), sqlState('P0001'));
      assert.deepEqual(await history(), beforeHistory);
      assert.deepEqual(await allRows(names), beforeRows);
      assert.deepEqual(await catalog(), beforeCatalog);
      const target = Object.values(stage.tables)[0];
      assert.equal((await owner.query('SELECT to_regclass($1) AS renamed', [`public.${target}`])).rows[0].renamed, null);
      await owner.query('DROP TRIGGER fixture_reject_audit_rename ON audit_event');
      await owner.query('DROP FUNCTION fixture_reject_audit_rename()');
    });

    await t.test(`${stageId}: retry changes only the authorized names and one audit label`, async () => {
      await migrate(database, { migrationsFolder: stageFolder });
      const expectedRows = {};
      for (const [name, tableRows] of Object.entries(beforeRows)) {
        expectedRows[stage.tables[name] ?? name] = tableRows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [
          key === stage.oldColumn ? stage.column : key,
          key === 'action' && value === stage.oldAction ? stage.action : value,
        ])));
      }
      names = names.map((name) => stage.tables[name] ?? name);
      assert.deepEqual(await allRows(names), expectedRows);
      assert.equal((await owner.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'")).rows[0].n, 14);
      for (const oldName of Object.keys(stage.tables)) {
        assert.equal((await owner.query('SELECT to_regclass($1) AS old', [`public.${oldName}`])).rows[0].old, null);
      }
      const actual = (await history()).map(({ hash, createdAt }) => ({ hash, createdAt }));
      assert.deepEqual(actual, readMigrationFiles({ migrationsFolder: stageFolder }).map((entry) => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
      const sql = await readFile(path.join(migrationsFolder, `${stage.tag}.sql`));
      assert.equal(actual.at(-1).hash, createHash('sha256').update(sql).digest('hex'));
    });

    await t.test(`${stageId}: OIDs, column positions, owners, grants and retained constraints survive`, async () => {
      const after = await catalog();
      assert.deepEqual(after.relations, beforeCatalog.relations.map((row) => ({ ...row, name: stage.renameIdentifier(row.name) })));
      assert.deepEqual(after.columns, beforeCatalog.columns.map((row) => ({ ...row, name: row.name === stage.oldColumn ? stage.column : row.name })));
      const expectedConstraints = beforeCatalog.constraints.filter((row) => row.name !== 'audit_action_ck').map((row) => ({
        ...row, name: stage.renameIdentifier(row.name), definition: stage.renameDefinition(row.definition),
      }));
      assert.deepEqual(after.constraints.filter((row) => row.name !== 'audit_action_ck'), expectedConstraints);
      const oldAction = beforeCatalog.constraints.find((row) => row.name === 'audit_action_ck');
      const newAction = after.constraints.find((row) => row.name === 'audit_action_ck');
      assert.notEqual(newAction.oid, oldAction.oid, 'Only the action whitelist is deliberately recreated');
      assert.deepEqual({ ...newAction, oid: oldAction.oid }, {
        ...oldAction, definition: oldAction.definition.replaceAll(stage.oldAction, stage.action),
      });
      assert.ok(after.relations.every((row) => !stage.hasOldName(row.name)));
      assert.ok(after.columns.every((row) => row.name !== stage.oldColumn));
      assert.ok(after.constraints.every((row) => !stage.hasOldName(row.name) && row.validated));
      assert.ok([...after.relations, ...after.constraints].every((row) => Buffer.byteLength(row.name) <= 63));
    });

    const filingTable = Object.values(stage.tables)[0];
    const membershipTable = Object.values(stage.tables)[1];
    const supportTable = Object.values(stage.tables)[2];
    const messageTable = Object.values(stage.tables)[3];
    await t.test(`${stageId}: table and column grants survive without acquiring audit writes`, async () => {
      const identity = (await reader.query('SELECT current_user AS role, inet_server_addr() AS address')).rows[0];
      assert.deepEqual(identity, { role: readerRole, address: null });
      assert.equal((await reader.query(`SELECT body FROM "${messageTable}"`)).rows[0].body, body);
      for (const table of ['staff_access', ...Object.values(stage.tables), 'audit_event']) {
        assert.ok((await reader.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n > 0);
      }
      const privileges = (await reader.query(`SELECT has_table_privilege(current_user,'audit_event','UPDATE') AS audit_write,
        has_column_privilege(current_user,'audit_event',$2,'SELECT') AS read_link,
        pg_has_role(current_user,$1,'MEMBER') AS owner_member`, [owner.options.user, stage.column])).rows[0];
      assert.deepEqual(privileges, { audit_write: false, read_link: true, owner_member: false });
      await assert.rejects(reader.query('UPDATE audit_event SET action=action'), sqlState('42501'));
    });

    await t.test(`${stageId}: foreign keys, checks, uniqueness and restricted grants reject invalid writes`, async () => {
      await assert.rejects(owner.query(`UPDATE "${filingTable}" SET tax_year=1899 WHERE id=$1`, [id.request]), sqlState('23514'));
      await assert.rejects(owner.query(`UPDATE "${membershipTable}" SET "${stage.column}"=$1`, [id.missing]), sqlState('23503'));
      await assert.rejects(owner.query(`INSERT INTO "${supportTable}"("${stage.column}",staff_user_id,
        staff_revision,kind,granted_by_user_id,grant_reason)
        VALUES ($1,'rename-founder',1,'primary','rename-founder','Duplicate active assignment')`, [id.request]), sqlState('23505'));
      await assert.rejects(owner.query('UPDATE audit_event SET action=$1 WHERE id=$2', [stage.oldAction, id.createdAudit]), sqlState('23514'));
      await assert.rejects(owner.query(`DELETE FROM "${filingTable}" WHERE id=$1`, [id.request]), sqlState('23503'));
      await assert.rejects(reader.query(`DELETE FROM "${messageTable}"`), sqlState('42501'));
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM audit_event')).rows[0].n, 2);
    });

    await t.test(`${stageId}: repeated official migration preserves rows, catalog and ${stage.count} exact hashes`, async () => {
      const savedRows = await allRows(names);
      const savedCatalog = await catalog();
      const savedHistory = await history();
      assert.equal(savedHistory.length, stage.count);
      await migrate(database, { migrationsFolder: stageFolder });
      assert.deepEqual(await allRows(names), savedRows);
      assert.deepEqual(await catalog(), savedCatalog);
      assert.deepEqual(await history(), savedHistory);
    });
  }
});
