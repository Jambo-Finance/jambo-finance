import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { createFixture } from './fixture.mjs';
import { currentGeneralSupportSchemaSnapshot, generalSupportTables } from './general-support-fixture.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const { drizzle } = require('drizzle-orm/node-postgres');
const { migrate } = require('drizzle-orm/node-postgres/migrator');
const { readMigrationFiles } = require('drizzle-orm/migrator');
const { generateMigration } = require('drizzle-kit/api');
const migrationsFolder = path.join(app, 'migrations');
const draftFolder = path.join(migrationsFolder, 'drafts');
const prefixTags = [
  '0000_authentication', '0001_authentication_evidence', '0002_authenticator_version',
  '0003_session_references', '0004_case_foundation', '0005_filing_request_names',
  '0006_tax_filing_case_names', '0007_passkey_credential_uniqueness', '0008_session_access_policy',
  '0009_staff_workspace', '0010_tax_filing_case_intake',
];
const jsonValue = (value) => JSON.parse(JSON.stringify(value));
const sqlStatements = (value) => value.split('--> statement-breakpoint')
  .map((statement) => statement.trim()).filter(Boolean);

function identifier(value) {
  assert.match(value, /^[a-z_]+$/);
  return `"${value}"`;
}

test('draft general-support upgrade rehearses only in a private populated fixture', { timeout: 120000 }, async (t) => {
  const journalFile = path.join(migrationsFolder, 'meta/_journal.json');
  const activeJournalSource = await readFile(journalFile, 'utf8');
  const activeJournal = JSON.parse(activeJournalSource);
  // Rehearse the G1b draft against the current registered0010 baseline.
  // Copy this exact prefix privately; later modules may neither be adopted
  // silently nor removed from the active application journal.
  const journal = { ...activeJournal, entries: activeJournal.entries.slice(0, prefixTags.length) };
  const journalSource = JSON.stringify(journal);
  assert.deepEqual(journal.entries.map((entry) => entry.tag), prefixTags,
    'This rehearsal must not activate or silently adopt a later migration');
  const previous = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0010_snapshot.json'), 'utf8'));
  const draft = JSON.parse(await readFile(path.join(draftFolder, 'general-support.snapshot.json'), 'utf8'));
  const source = jsonValue(await currentGeneralSupportSchemaSnapshot());
  const draftSql = await readFile(path.join(draftFolder, 'general-support.sql'), 'utf8');
  const statements = sqlStatements(draftSql);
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
  assert.deepEqual(statements, (await generateMigration(previous, draft)).map((statement) => statement.trim()),
    'Rehearse the exact saved Drizzle-generated draft');
  assert.equal(statements.filter((statement) => statement.startsWith('CREATE TABLE')).length, 4);
  for (const statement of statements) {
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
      const file = path.join(migrationsFolder, filename);
      retainedFiles.set(file, await readFile(file, 'utf8'));
    }
  }
  const configurationFile = path.join(app, 'drizzle.config.ts');
  const configuration = await readFile(configurationFile, 'utf8');
  assert.doesNotMatch(configuration, /general-support/,
    'The draft must remain outside main schema generation until separately reviewed activation');
  retainedFiles.set(configurationFile, configuration);

  const fixture = await createFixture({ schema: 'empty' });
  t.after(() => fixture.close());
  t.diagnostic(`Private socket fixture: ${fixture.directory}; no application environment or target database`);
  const { pool } = fixture;
  const prefixFolder = path.join(fixture.directory, 'saved-prefix');
  await mkdir(path.join(prefixFolder, 'meta'), { recursive: true });
  await writeFile(path.join(prefixFolder, 'meta/_journal.json'), journalSource);
  for (const entry of journal.entries) {
    await writeFile(path.join(prefixFolder, `${entry.tag}.sql`),
      retainedFiles.get(path.join(migrationsFolder, `${entry.tag}.sql`)));
  }
  const database = drizzle({ client: pool });
  let baseline;
  let baselineHistory;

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
      for (let i = 0; i < statements.length; i += 1) {
        await client.query(statements[i]);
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
