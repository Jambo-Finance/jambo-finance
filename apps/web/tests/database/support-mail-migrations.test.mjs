import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { createFixture } from './fixture.mjs';
import { currentGeneralSupportSchemaSnapshot, generalSupportTables } from './general-support-fixture.mjs';
import { copyIntakeMigrationPrefix, intakeMigrationTags } from './migration-prefix.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const migrations = path.join(app, 'migrations');
const require = createRequire(path.join(app, 'package.json'));
const ts = require('typescript');
const { Pool } = require('pg');
const { drizzle } = require('drizzle-orm/node-postgres');
const { migrate } = require('drizzle-orm/node-postgres/migrator');
const { readMigrationFiles } = require('drizzle-orm/migrator');
const { generateDrizzleJson, generateMigration } = require('drizzle-kit/api');
const addedTags = ['0011_general_support', '0012_general_support_mail',
  '0013_tax_filing_case_notifications', '0014_case_mail_delivery'];
const caseColumns = ['case_message_id', 'case_payload_hash', 'membership_revision', 'tax_filing_case_id'];
const read = name => readFile(path.join(migrations, name), 'utf8');
const snapshot = async index => JSON.parse(await read(`meta/${String(index).padStart(4, '0')}_snapshot.json`));
const statements = text => text.split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean);
const normalized = text => text.replace(/^--[^\n]*(?:\n|$)/gm, '').replace(/\s+/g, ' ')
  .replace(/;+/g, ';').replace(/;\s*;/g, ';').trim();

// Inspect only selected additive schemas and their explicit FK dependencies.
// Frozen0010 supplies the historical base; unrelated live Staff/Auth schema WIP
// is neither loaded nor adopted by this activation test.
async function selectedSchemaSnapshot() {
  const dependencies = ['authentication', 'staff-access', 'tax-filing-cases'];
  const selected = ['general-support', 'general-support-access', 'general-support-notifications',
    'tax-filing-case-notifications'];
  const files = new Map([...dependencies, ...selected].map(name =>
    [name, path.join(app, 'src/database', `${name}.ts`)]));
  files.set('mail-delivery', path.resolve(app, '../../packages/mail/src/delivery-schema.ts'));
  const compiled = new Map();
  for (const [name, filename] of files) compiled.set(name, ts.transpileModule(await readFile(filename, 'utf8'), {
    fileName: filename, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText);
  const modules = new Map();
  function load(name) {
    if (modules.has(name)) return modules.get(name).exports;
    assert.ok(compiled.has(name), `Unselected migration schema import: ${name}`);
    const entry = { exports: {} }; modules.set(name, entry);
    new Function('require', 'module', 'exports', compiled.get(name))(specifier => {
      if (specifier.startsWith('.')) return load(path.basename(specifier));
      assert.ok(['drizzle-orm', 'drizzle-orm/pg-core'].includes(specifier));
      return require(specifier);
    }, entry, entry.exports);
    return entry.exports;
  }
  const base = await snapshot(10);
  const additions = JSON.parse(JSON.stringify(generateDrizzleJson(Object.assign({},
    ...[...selected, 'mail-delivery'].map(load)))));
  assert.equal(Object.keys(additions.tables).length, 10);
  for (const name of Object.keys(additions.tables)) assert.ok(!Object.hasOwn(base.tables, name));
  return { ...base, tables: { ...base.tables, ...additions.tables } };
}

test('registered0011–0014 preserve the frozen prefix and reproduce only the selected support/mail schemas', async () => {
  const journal = JSON.parse(await read('meta/_journal.json'));
  assert.deepEqual(journal.entries.map(entry => entry.tag), [...intakeMigrationTags, ...addedTags]);
  for (const [index, entry] of journal.entries.entries()) {
    assert.equal(entry.idx, index); assert.equal(entry.version, '7'); assert.equal(entry.breakpoints, true);
    assert.ok(Number.isSafeInteger(entry.when));
    if (index) assert.ok(entry.when > journal.entries[index - 1].when);
  }
  let previous = await snapshot(10);
  for (const [offset, tag] of addedTags.entries()) {
    const current = await snapshot(11 + offset), sql = await read(`${tag}.sql`);
    assert.equal(current.prevId, previous.id); assert.notEqual(current.id, previous.id);
    assert.equal(Object.keys(current.tables).length, [25, 30, 31, 31][offset]);
    for (const [name, table] of Object.entries(previous.tables)) {
      if (offset !== 3 || name !== 'public.mail_delivery') assert.deepEqual(current.tables[name], table, name);
    }
    assert.deepEqual(statements(sql), (await generateMigration(previous, current)).map(value => value.trim()));
    assert.doesNotMatch(sql, /\b(?:BEGIN|COMMIT|GRANT|REVOKE|TRUNCATE)\b|application_jobs|DROP TABLE|DROP COLUMN/i);
    previous = current;
  }
  assert.equal(await read('0011_general_support.sql'), await read('drafts/general-support.sql'));
  assert.equal(await read('0012_general_support_mail.sql'), await read('drafts/general-support-mail.sql'));
  assert.equal(await read('meta/0011_snapshot.json'), await read('drafts/general-support.snapshot.json'));
  assert.equal(await read('meta/0012_snapshot.json'), await read('drafts/general-support-mail.snapshot.json'));
  assert.equal(normalized(await read('0013_tax_filing_case_notifications.sql')),
    normalized(await read('drafts/tax-filing-case-notifications.sql')));
  assert.equal(normalized(await read('0014_case_mail_delivery.sql')),
    normalized(await read('drafts/case-mail-delivery.sql')));
  const current = await selectedSchemaSnapshot();
  assert.deepEqual(previous.tables, current.tables);
  assert.deepEqual(await generateMigration(previous, current), []);
  const configuration = await readFile(path.join(app, 'drizzle.config.ts'), 'utf8');
  for (const name of ['general-support', 'general-support-access', 'general-support-notifications', 'tax-filing-case-notifications']) {
    assert.ok(configuration.includes(`'./src/database/${name}.ts'`));
  }
  assert.ok(configuration.includes("'../../packages/mail/src/delivery-schema.ts'"));
  assert.doesNotMatch(configuration, /identity-review|application-jobs|src\/database\/\*/);
});

test('maintained migrator preserves populated0010 and General mail through additive registration, failure and no-op replay', { timeout: 120000 }, async t => {
  const fixture = await createFixture({ schema: 'empty' });
  const owner = fixture.pool, role = 'fixture_support_mail_migration_owner';
  let pool;
  t.after(async () => {
    let timer;
    try {
      if (pool) await Promise.race([
        pool.end(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Auxiliary migration pool did not drain')), 3000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      await fixture.close();
    }
  });
  t.diagnostic(`Owned socket fixture ${fixture.directory}; no private environment, retained database, provider or worker`);
  assert.match((await owner.query('SHOW server_version')).rows[0].server_version, /^18\./);
  await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  await owner.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  await owner.query(`GRANT CREATE ON DATABASE postgres TO ${role}`);
  await owner.query(`GRANT CREATE ON SCHEMA public TO ${role}`);
  pool = new Pool({ ...owner.options, user: role, max: 2, application_name: 'support_mail_migration_fixture' });
  const identity = (await pool.query(`SELECT current_user AS role,session_user AS login,
    current_database() AS database,inet_server_addr() AS address,
    rolsuper,rolcreatedb,rolcreaterole,rolinherit,rolreplication,rolbypassrls
    FROM pg_roles WHERE rolname=current_user`)).rows;
  assert.deepEqual(identity, [{ role, login: role, database: 'postgres', address: null,
    rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolinherit: false,
    rolreplication: false, rolbypassrls: false }]);
  const database = drizzle({ client: pool });
  const prefix = await copyIntakeMigrationPrefix(fixture.directory);
  const journal = JSON.parse(await read('meta/_journal.json'));
  async function copyStage(count, fail = false) {
    const folder = path.join(fixture.directory, `registered-stage-${count}${fail ? '-failure' : ''}`);
    await mkdir(path.join(folder, 'meta'), { recursive: true });
    await writeFile(path.join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, count) }));
    for (const entry of journal.entries.slice(0, count)) {
      let sql = await read(`${entry.tag}.sql`);
      if (fail && entry.idx === count - 1) sql += '\n--> statement-breakpoint\nSELECT 1/0;\n';
      await writeFile(path.join(folder, `${entry.tag}.sql`), sql);
    }
    return folder;
  }
  const history = () => owner.query('SELECT id,hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id').then(result => result.rows);
  async function retained(tables) {
    const relations = (await owner.query(`SELECT c.relname,c.oid::text,
      pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname`, [tables])).rows;
    const columns = (await owner.query(`SELECT c.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod) AS type,
      a.attnotnull,pg_get_expr(d.adbin,d.adrelid) AS default_value FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
      WHERE n.nspname='public' AND c.relname=ANY($1::text[]) AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname,a.attnum`, [tables])).rows;
    const constraints = (await owner.query(`SELECT c.relname,k.conname,pg_get_constraintdef(k.oid) AS definition
      FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname,k.conname`, [tables])).rows;
    const indexes = (await owner.query('SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname=$1 AND tablename=ANY($2::text[]) ORDER BY tablename,indexname', ['public', tables])).rows;
    const rows = {};
    for (const name of tables) {
      assert.match(name, /^[a-z_]+$/);
      rows[name] = (await owner.query(`SELECT to_jsonb(t) AS row FROM "${name}" t ORDER BY to_jsonb(t)::text`)).rows;
    }
    return { relations, columns, constraints, indexes, rows };
  }
  await migrate(database, { migrationsFolder: prefix });
  const userId = 'registered-support-client', caseId = randomUUID();
  await pool.query('INSERT INTO "user"(id,name,email,email_verified) VALUES($1,$2,$3,true)', [userId, 'Synthetic retained client', 'retained@example.invalid']);
  await pool.query(`INSERT INTO account(id,account_id,provider_id,user_id,password,updated_at)
    VALUES('retained-support-account',$1,'credential',$1,'SYNTHETIC-NOT-A-REAL-HASH',clock_timestamp())`, [userId]);
  await pool.query(`INSERT INTO session(id,user_id,token,expires_at,updated_at)
    VALUES('retained-support-session',$1,'SYNTHETIC-NOT-A-REAL-TOKEN',clock_timestamp()+interval '1 hour',clock_timestamp())`, [userId]);
  await pool.query(`INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,'admin','active')`, [userId]);
  await pool.query(`INSERT INTO tax_filing_case(id,tax_year,created_by_user_id,creation_request_id) VALUES($1,2026,$2,$3)`, [caseId, userId, randomUUID()]);
  await pool.query('INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id) VALUES($1,$2,$2)', [caseId, userId]);
  await pool.query(`INSERT INTO tax_filing_case_intake(tax_filing_case_id,filing_status,residence_state,dependent_count) VALUES($1,'single','CA',0)`, [caseId]);
  const baseTables = Object.keys((await snapshot(10)).tables).map(name => name.slice(7)).sort();
  const before = await retained(baseTables), oldHistory = await history();
  const generalStage = await copyStage(13);
  await migrate(database, { migrationsFolder: generalStage });
  assert.deepEqual(await retained(baseTables), before);
  assert.deepEqual((await history()).slice(0, 11), oldHistory);
  const ticketId = randomUUID();
  await pool.query(`INSERT INTO general_support_ticket(id,requester_user_id,requester_email,subject,creation_request_id)
    VALUES($1,$2,'retained@example.invalid','Synthetic retained support',$3)`, [ticketId, userId, randomUUID()]);
  await pool.query(`INSERT INTO general_support_notification_preference(ticket_id,locale) VALUES($1,'sw')`, [ticketId]);
  for (const kind of ['proof-code', 'received', 'staff-reply', 'resolved']) {
    await pool.query(`INSERT INTO mail_delivery(id,kind,source_id,ticket_id,requester_user_id,requester_guest_id,
      recipient_email,locale,origin,challenge_generation,encrypted_payload,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,'retained@example.invalid','sw','https://example.invalid',$7,$8,$9)`,
    [randomUUID(), kind, randomUUID(), ticketId, kind === 'proof-code' ? null : userId,
      kind === 'proof-code' ? randomUUID() : null, kind === 'proof-code' ? 1 : null,
      kind === 'proof-code' ? 'v1.synthetic-retained-ciphertext' : null,
      kind === 'proof-code' ? new Date(Date.now() + 600000) : null]);
  }
  const generalTables = Object.keys((await snapshot(12)).tables).map(name => name.slice(7)).sort();
  const beforeCase = await retained(generalTables), generalHistory = await history();
  const unchangedGeneralTables = generalTables.filter(name => name !== 'mail_delivery');
  const unchangedGeneral = await retained(unchangedGeneralTables);
  const mailRows = () => owner.query(`SELECT id,xmin::text,ctid::text,(to_jsonb(d)-$1::text[])::text AS retained
    FROM mail_delivery d ORDER BY id`, [caseColumns]).then(result => result.rows);
  const beforeMail = await mailRows();
  await assert.rejects(migrate(database, { migrationsFolder: await copyStage(15, true) }),
    error => error.cause?.code === '22012');
  assert.deepEqual(await retained(generalTables), beforeCase);
  assert.deepEqual(await history(), generalHistory);
  assert.equal((await owner.query("SELECT to_regclass('public.tax_filing_case_notification_preference') AS name")).rows[0].name, null);
  await migrate(database, { migrationsFolder: migrations });
  assert.deepEqual(await retained(baseTables), before);
  assert.deepEqual(await retained(unchangedGeneralTables), unchangedGeneral);
  assert.deepEqual(await mailRows(), beforeMail);
  const accepted = await history();
  assert.equal(accepted.length, 15); assert.deepEqual(accepted.slice(0, 13), generalHistory);
  assert.deepEqual(accepted.map(({ hash, createdAt }) => ({ hash, createdAt })),
    readMigrationFiles({ migrationsFolder: migrations }).map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
  assert.equal((await owner.query("SELECT count(*)::int AS count FROM pg_tables WHERE schemaname='public'")).rows[0].count, 31);
  assert.equal((await owner.query("SELECT to_regnamespace('application_jobs') AS name")).rows[0].name, null,
    'Application migrations never construct or grant the separately reviewed queue schema');
  await migrate(database, { migrationsFolder: migrations });
  assert.deepEqual(await history(), accepted); assert.deepEqual(await mailRows(), beforeMail);
  assert.deepEqual(await retained(baseTables), before);
});

test('Historical General Support draft preserves the populated 0010 baseline', { timeout: 120000 }, async (t) => {
  const journalFile = path.join(migrations, 'meta/_journal.json');
  const activeJournalSource = await readFile(journalFile, 'utf8');
  const activeJournal = JSON.parse(activeJournalSource);
  const previous = JSON.parse(await readFile(path.join(migrations, 'meta/0010_snapshot.json'), 'utf8'));
  const draft = JSON.parse(await read('drafts/general-support.snapshot.json'));
  const source = JSON.parse(JSON.stringify(await currentGeneralSupportSchemaSnapshot()));
  const draftSql = await read('drafts/general-support.sql');
  const draftStatements = statements(draftSql);
  const baselineTables = Object.keys(previous.tables).map((name) => name.replace(/^public\./, '')).sort();

  assert.equal(baselineTables.length, 21);
  assert.equal(Object.keys(draft.tables).length, 25);
  assert.equal(draft.prevId, previous.id);
  for (const [name, table] of Object.entries(previous.tables)) {
    assert.deepEqual(draft.tables[name], table, `Retain saved baseline definition ${name}`);
  }
  assert.deepEqual(Object.keys(draft.tables).filter((name) => !Object.hasOwn(previous.tables, name)).sort(),
    generalSupportTables.map((name) => `public.${name}`).sort());
  assert.deepEqual(await generateMigration(draft, source), [], 'Draft snapshot matches the current trusted source');
  assert.deepEqual(draftStatements, (await generateMigration(previous, draft)).map((statement) => statement.trim()),
    'Rehearse the exact saved Drizzle-generated draft');
  assert.equal(draftStatements.filter((statement) => statement.startsWith('CREATE TABLE')).length, 4);
  for (const statement of draftStatements) {
    assert.match(statement, /^(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/);
    const target = statement.match(/^(?:CREATE TABLE|ALTER TABLE) "([^"]+)"/)?.[1]
      ?? statement.match(/^CREATE (?:UNIQUE )?INDEX "[^"]+" ON "([^"]+)"/)?.[1];
    assert.ok(generalSupportTables.includes(target), `Only new general-support tables may be changed: ${target}`);
    if (statement.startsWith('ALTER TABLE')) assert.match(statement, / ADD CONSTRAINT .+ FOREIGN KEY /);
  }

  // Protect the active chain/configuration; this test writes only its private fixture copy.
  const retainedFiles = new Map([[journalFile, activeJournalSource]]);
  for (const entry of activeJournal.entries) {
    for (const filename of [`${entry.tag}.sql`, `meta/${String(entry.idx).padStart(4, '0')}_snapshot.json`]) {
      const file = path.join(migrations, filename);
      retainedFiles.set(file, await readFile(file, 'utf8'));
    }
  }
  const configurationFile = path.join(app, 'drizzle.config.ts');
  const configuration = await readFile(configurationFile, 'utf8');
  // Registration is covered separately. This historical rehearsal must leave
  // the active configuration unchanged while using only its copied prefix.
  retainedFiles.set(configurationFile, configuration);

  const fixture = await createFixture({ schema: 'empty' });
  t.after(() => fixture.close());
  t.diagnostic(`Private socket fixture: ${fixture.directory}; no application environment or target database`);
  const { pool } = fixture;
  const prefixFolder = await copyIntakeMigrationPrefix(fixture.directory);
  const database = drizzle({ client: pool });
  let baseline;
  let baselineHistory;

  function identifier(value) {
    assert.match(value, /^[a-z_]+$/);
    return `"${value}"`;
  }

  async function tables() {
    return (await pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"))
      .rows.map((row) => row.tablename);
  }
  async function history() {
    return (await pool.query('SELECT id, hash, created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
  }
  async function baselineState() {
    const relations = (await pool.query(`SELECT c.oid::text AS oid, c.relname AS name,
      c.relkind AS kind, c.relowner::text AS owner, c.relacl::text AS acl
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname = ANY($1::text[])
      ORDER BY c.oid`, [baselineTables])).rows;
    const columns = (await pool.query(`SELECT c.oid::text AS relation, a.attnum AS number,
      a.attname AS name, a.atttypid::text AS type, a.atttypmod AS type_modifier, a.attnotnull AS required,
      a.attacl::text AS acl, a.attidentity AS identity, a.attgenerated AS generated,
      pg_get_expr(d.adbin, d.adrelid) AS default_value
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname = ANY($1::text[])
        AND a.attnum > 0 AND NOT a.attisdropped ORDER BY c.oid, a.attnum`, [baselineTables])).rows;
    const constraints = (await pool.query(`SELECT k.oid::text AS oid, k.conname AS name,
      k.conrelid::text AS relation, k.contype AS type, k.conkey AS columns,
      k.confrelid::text AS referenced_relation, k.confkey AS referenced_columns,
      k.convalidated AS validated, pg_get_constraintdef(k.oid) AS definition
      FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1::text[]) ORDER BY k.oid`, [baselineTables])).rows;
    const indexes = (await pool.query(`SELECT i.indexrelid::text AS oid,
      i.indrelid::text AS relation, i.indisunique AS is_unique, i.indisvalid AS valid,
      pg_get_indexdef(i.indexrelid) AS definition
      FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1::text[]) ORDER BY i.indexrelid`, [baselineTables])).rows;
    const rows = {};
    for (const name of baselineTables) {
      rows[name] = (await pool.query(`SELECT to_jsonb(t) AS row FROM public.${identifier(name)} t ORDER BY to_jsonb(t)::text`))
        .rows.map((entry) => entry.row);
    }
    return { relations, columns, constraints, indexes, rows };
  }
  async function applyDraft({ injectFailure = false } = {}) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < draftStatements.length; i += 1) {
        await client.query(draftStatements[i]);
        // Fail after all new tables and the first FK exist inside the transaction.
        if (injectFailure && i === 4) await client.query('SELECT 1 / 0');
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  await t.test('the actual saved prefix creates twenty-one baseline tables with retained synthetic records', async () => {
    await migrate(database, { migrationsFolder: prefixFolder });
    assert.deepEqual(await tables(), baselineTables);
    await pool.query(`INSERT INTO "user"(id, name, email, email_verified)
      VALUES ('draft-founder', 'Synthetic founder', 'draft-founder@example.invalid', true),
        ('draft-client', 'Synthetic client', 'draft-client@example.invalid', true),
        ('draft-other-admin', 'Synthetic other Admin', 'draft-other-admin@example.invalid', true),
        ('draft-staff', 'Synthetic Staff', 'draft-staff@example.invalid', true)`);
    await pool.query(`INSERT INTO session(id, user_id, token, expires_at, updated_at)
      VALUES ('draft-retained-session', 'draft-founder', 'synthetic-unused-draft-token',
        '2027-01-01T00:00:00Z', '2026-11-08T01:00:00Z')`);
    await pool.query(`INSERT INTO sign_in_policy(sign_in_id, user_id, signed_in_at,
      absolute_expires_at, last_activity_at, revision)
      VALUES ($1, 'draft-founder', '2026-11-08T00:00:00Z', '2026-11-08T08:00:00Z',
        '2026-11-08T01:00:00Z', $2)`, [randomUUID(), randomUUID()]);
    await pool.query(`INSERT INTO staff_access(user_id, status, can_handle_support, can_manage_support)
      VALUES ('draft-founder', 'active', true, true)`);
    const caseId = randomUUID();
    await pool.query(`INSERT INTO tax_filing_case(id, tax_year, created_by_user_id,
      creation_request_id, last_message_number) VALUES ($1, 2026, 'draft-client', $2, 1)`, [caseId, randomUUID()]);
    await pool.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id, user_id, granted_by_user_id)
      VALUES ($1, 'draft-client', 'draft-founder')`, [caseId]);
    await pool.query(`INSERT INTO tax_filing_case_support_grant(tax_filing_case_id, staff_user_id,
      staff_revision, kind, granted_by_user_id, grant_reason)
      VALUES ($1, 'draft-founder', 1, 'primary', 'draft-founder', 'Synthetic retained support')`, [caseId]);
    await pool.query(`INSERT INTO tax_filing_case_message(tax_filing_case_id, message_number,
      author_user_id, client_request_id, body)
      VALUES ($1, 1, 'draft-client', $2, 'Synthetic retained case message — habari.')`, [caseId, randomUUID()]);
    await pool.query(`INSERT INTO audit_event(actor_kind, actor_user_id, actor_session_id,
      tax_filing_case_id, action, request_id, revision)
      VALUES ('user', 'draft-founder', 'draft-retained-session', $1,
        'tax_filing_case.created', $2, 1)`, [caseId, randomUUID()]);
    await pool.query(`INSERT INTO staff_workspace_membership(user_id, role, state)
      VALUES ('draft-founder', 'admin', 'active'), ('draft-other-admin', 'admin', 'active'),
        ('draft-staff', 'staff', 'active')`);
    const invitationId = randomUUID();
    await pool.query(`INSERT INTO staff_workspace_invitation(id, email, token_hash, invited_by_user_id, expires_at)
      VALUES ($1, 'draft-invited@example.invalid', $2, 'draft-founder', '2027-01-01T00:00:00Z')`,
    [invitationId, 'a'.repeat(64)]);
    await pool.query(`INSERT INTO staff_workspace_admin_removal(requested_by_user_id, target_user_id,
      target_membership_revision, reason) VALUES ('draft-founder', 'draft-other-admin', 1, 'Synthetic retained removal request')`);
    await pool.query(`INSERT INTO staff_workspace_event(actor_kind, actor_user_id, actor_session_id,
      action, request_id, payload_hash, resource_id, revision)
      VALUES ('user', 'draft-founder', 'draft-retained-session', 'invitation.created', $1, $2, $3, 1)`,
    [randomUUID(), 'b'.repeat(64), invitationId]);
    await pool.query(`INSERT INTO tax_filing_case_intake(tax_filing_case_id, filing_status, residence_state, dependent_count)
      VALUES ($1, 'single', 'CA', 0)`, [caseId]);
    await pool.query(`INSERT INTO tax_filing_case_intake_command(actor_user_id, request_id, operation, payload_hash,
      tax_filing_case_id, result_revision, result_filing_status, result_residence_state, result_dependent_count, result_updated_at)
      VALUES ('draft-client', $1, 'save', $2, $3, 1, 'single', 'CA', 0, clock_timestamp())`,
    [randomUUID(), 'c'.repeat(64), caseId]);
    baseline = await baselineState();
    baselineHistory = await history();
    assert.equal(baselineHistory.length, 11);
    assert.deepEqual(baselineHistory.map(({ hash, createdAt }) => ({ hash, createdAt })),
      readMigrationFiles({ migrationsFolder: prefixFolder }).map((entry) => ({
        hash: entry.hash, createdAt: String(entry.folderMillis),
      })));
  });

  await t.test('partial draft DDL rolls back without changing retained schema, data or journal', async () => {
    await assert.rejects(() => applyDraft({ injectFailure: true }), (error) => error.code === '22012');
    assert.deepEqual(await tables(), baselineTables);
    for (const name of generalSupportTables) {
      const { rows: [entry] } = await pool.query('SELECT to_regclass($1) AS name', [`public.${name}`]);
      assert.equal(entry.name, null);
    }
    assert.deepEqual(await baselineState(), baseline);
    assert.deepEqual(await history(), baselineHistory);
  });

  await t.test('the saved draft adds exactly four usable tables while preserving the populated baseline', async () => {
    await applyDraft();
    assert.deepEqual(await tables(), [...baselineTables, ...generalSupportTables].sort());
    assert.deepEqual(await baselineState(), baseline);
    assert.deepEqual(await history(), baselineHistory);
    await pool.query(`INSERT INTO general_support_staff_access(user_id, status, membership_revision)
      VALUES ('draft-staff', 'active', 1)`);
    const ticketId = randomUUID();
    const messageId = randomUUID();
    const requestId = randomUUID();
    await pool.query(`INSERT INTO general_support_ticket(id, requester_user_id, requester_email,
      subject, creation_request_id, assignee_user_id, assignee_role, assignee_staff_revision,
      assignee_membership_revision, last_message_number)
      VALUES ($1, 'draft-client', 'draft-client@example.invalid', 'Synthetic technical question',
        $2, 'draft-founder', 'admin', 1, 1, 1)`, [ticketId, requestId]);
    await pool.query(`INSERT INTO general_support_message(id, ticket_id, message_number,
      author_user_id, author_role, request_id, body)
      VALUES ($1, $2, 1, 'draft-client', 'requester', $3, 'Synthetic general support message')`, [messageId, ticketId, requestId]);
    await pool.query(`INSERT INTO general_support_event(ticket_id, actor_kind, actor_user_id,
      actor_session_id, request_id, action, revision, message_id)
      VALUES ($1, 'user', 'draft-client', 'synthetic-ticket-session-correlation',
        $2, 'ticket.created', 1, $3)`, [ticketId, requestId, messageId]);
    for (const name of generalSupportTables) {
      const { rows: [entry] } = await pool.query(`SELECT count(*)::integer AS count FROM ${identifier(name)}`);
      assert.equal(entry.count, 1);
    }
    assert.deepEqual(await baselineState(), baseline);
  });

  await t.test('the saved prefix stays an eleven-entry no-op and active source history/configuration remains untouched', async () => {
    await migrate(database, { migrationsFolder: prefixFolder });
    assert.deepEqual(await history(), baselineHistory);
    assert.deepEqual(await baselineState(), baseline);
    assert.deepEqual(await tables(), [...baselineTables, ...generalSupportTables].sort());
    for (const [file, retained] of retainedFiles) {
      assert.equal(await readFile(file, 'utf8'), retained, `Preserve active source file ${path.relative(app, file)}`);
    }
    assert.deepEqual(JSON.parse(await readFile(journalFile, 'utf8')), activeJournal);
    // Fixture-owner execution does not establish application runtime grants or a real release.
  });
});

test('Historical General mail draft and queue installer preserve populated history', { timeout: 30000 }, async t => {
  const { renderQueueConstruction } = await import('@jambo-finance/mail/migrations');
  const { currentGeneralSupportMailSnapshot } = await import('./general-support-mail-fixture.mjs');
  const fixture = await createFixture({ schema: 'empty' });
  t.after(() => fixture.close());
  const pool = fixture.pool;
  t.diagnostic(`Owned socket fixture ${fixture.directory}; saved SQL only, no retained target`);
  const activeJournal = await read('meta/_journal.json');
  const prefix = await copyIntakeMigrationPrefix(fixture.directory);
  await migrate(drizzle({ client: pool }), { migrationsFolder: prefix });
  for (const statement of statements(await read('drafts/general-support.sql'))) await pool.query(statement);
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
  const applicationSql = await read('drafts/general-support-mail.sql'), applicationStatements = statements(applicationSql);
  const queueSql = await read('drafts/application-jobs.sql');

  await t.test('saved historical General SQL matches its frozen mail table and all29 other current tables; Case upgrade separately verifies the current mail table', async () => {
    const { baseline, snapshot } = await currentGeneralSupportMailSnapshot();
    const saved = JSON.parse(await read('drafts/general-support-mail.snapshot.json'));
    const frozenMail = JSON.parse(await read('drafts/case-mail-delivery.general.snapshot.json'));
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
    assert.equal(await read('meta/_journal.json'), activeJournal);
  });
});
