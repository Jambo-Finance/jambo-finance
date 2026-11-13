import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { createFixture } from './fixture.mjs';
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
