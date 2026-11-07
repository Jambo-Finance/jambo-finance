import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { inspectProvisioningTarget, provisionFounders } from '../../scripts/provision-founders.mjs';
import { filingRequestTables, createFixture, currentSchemaSnapshot } from './fixture.mjs';
import { createRuntime } from './runtime.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const { Client, Pool } = require('pg');
const { drizzle } = require('drizzle-orm/node-postgres');
const { migrate } = require('drizzle-orm/node-postgres/migrator');
const { readMigrationFiles } = require('drizzle-orm/migrator');
const { generateMigration } = require('drizzle-kit/api');
const roles = {
  migration: 'fixture_migration_owner', runtime: 'fixture_filing_request_runtime',
  operator: 'fixture_founder_operator', preview: 'fixture_founder_preview',
};
const authTables = ['account', 'passkey', 'rate_limit', 'session', 'session_reference', 'two_factor', 'user', 'verification'];
const migrationsFolder = path.join(app, 'migrations');

test('real migration chain and restricted-role filing request flow', { timeout: 120000 }, async (t) => {
  const fixture = await createFixture({ schema: 'empty' });
  const pools = [];
  const clients = new Set();
  let runtime;
  t.after(async () => {
    runtime?.close();
    let timer;
    try {
      const results = await Promise.race([
        Promise.allSettled([...clients, ...pools].map((connection) => connection.end())),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Auxiliary fixture connections did not drain')), 3000);
        }),
      ]);
      const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
      if (errors.length) throw new AggregateError(errors, 'Fixture connection cleanup failed');
    } finally {
      clearTimeout(timer);
      // Auxiliary connection failure must never prevent the independent stop.
      await fixture.close();
    }
  });
  t.diagnostic(`Disposable fixture: ${fixture.directory}; TCP disabled; no application credentials`);
  const { pool: owner } = fixture;
  const journal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
  assert.deepEqual(journal.entries.map((entry) => entry.tag), [
    '0000_authentication', '0001_authentication_evidence', '0002_authenticator_version',
    '0003_session_references', '0004_case_foundation', '0005_filing_request_names',
  ]);
  const reviewedSql = await readFile(path.join(migrationsFolder, '0004_case_foundation.sql'), 'utf8');
  const statements = reviewedSql.split('--> statement-breakpoint').map((sql) => sql.trim()).filter(Boolean);
  await t.test('historical foundation and semantic rename snapshots preserve Auth and match current source', async () => {
    // These names deliberately describe immutable0004, before0005 renames them.
    const historicalTables = ['staff_access', 'filing_case', 'case_client_access',
      'case_support_grant', 'case_message', 'audit_event'];
    assert.equal(statements.length, 33);
    assert.equal(statements.filter((sql) => sql.startsWith('CREATE TABLE')).length, 6);
    assert.equal(statements.filter((sql) => sql.startsWith('ALTER TABLE')).length, 15);
    assert.equal(statements.filter((sql) => /^CREATE (UNIQUE )?INDEX/.test(sql)).length, 12);
    for (const sql of statements) {
      assert.match(sql, /^(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/);
      const table = sql.match(/^(?:CREATE TABLE|ALTER TABLE) "([^"]+)"/)?.[1];
      if (table) assert.ok(historicalTables.includes(table));
      if (sql.startsWith('ALTER TABLE')) assert.match(sql, / ADD CONSTRAINT .+ FOREIGN KEY /);
    }
    const previous = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0003_snapshot.json'), 'utf8'));
    const next = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0004_snapshot.json'), 'utf8'));
    assert.equal(next.prevId, previous.id);
    assert.equal(Object.keys(next.tables).length, 14);
    for (const table of authTables) assert.deepEqual(next.tables[`public.${table}`], previous.tables[`public.${table}`]);
    const renamed = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0005_snapshot.json'), 'utf8'));
    assert.equal(renamed.prevId, next.id);
    for (const table of authTables) assert.deepEqual(renamed.tables[`public.${table}`], next.tables[`public.${table}`]);
    assert.deepEqual(await generateMigration(renamed, await currentSchemaSnapshot()), [], 'Saved migration snapshot must match current trusted source');
  });

  await owner.query('REVOKE ALL ON DATABASE postgres FROM PUBLIC');
  await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  for (const role of Object.values(roles)) {
    // Constants above, never caller-provided identifiers.
    await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
    await owner.query(`GRANT CONNECT ON DATABASE postgres TO ${role}`);
    await owner.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  }
  await owner.query(`GRANT CREATE ON DATABASE postgres TO ${roles.migration}`);
  await owner.query(`GRANT CREATE ON SCHEMA public TO ${roles.migration}`);
  function connection(role) {
    return { host: fixture.directory, port: owner.options.port, user: role, database: 'postgres',
      password: () => '', ssl: false, connectionTimeoutMillis: 5000,
      statement_timeout: 10000, query_timeout: 15000, application_name: 'filing-request-chain-fixture' };
  }
  function poolFor(role) {
    const pool = new Pool({ ...connection(role), max: 3 });
    pools.push(pool);
    return pool;
  }
  async function clientFor(role, work) {
    const client = new Client(connection(role));
    clients.add(client);
    await client.connect();
    try { return await work(client); }
    finally { await client.end(); clients.delete(client); }
  }
  const migrationPool = poolFor(roles.migration);
  const migrationDatabase = drizzle({ client: migrationPool });
  const authFolder = path.join(fixture.directory, 'auth-migrations');
  await mkdir(path.join(authFolder, 'meta'), { recursive: true });
  await writeFile(path.join(authFolder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 4) }));
  for (const entry of journal.entries.slice(0, 4)) {
    await writeFile(path.join(authFolder, `${entry.tag}.sql`), await readFile(path.join(migrationsFolder, `${entry.tag}.sql`)));
  }
  async function authShape() {
    return (await owner.query(`SELECT c.relname,
      (SELECT json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid,a.atttypmod),
        'required', a.attnotnull, 'default', pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum)
       FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
       WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS columns,
      (SELECT json_agg(pg_get_constraintdef(k.oid) ORDER BY k.conname)
       FROM pg_constraint k WHERE k.conrelid=c.oid) AS constraints,
      (SELECT json_agg(pg_get_indexdef(i.indexrelid) ORDER BY i.indexrelid::regclass::text)
       FROM pg_index i WHERE i.indrelid=c.oid) AS indexes
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname`, [authTables])).rows;
  }
  let beforeAuth;
  await t.test('0000–0003 apply as a distinct non-superuser migration owner', async () => {
    await migrate(migrationDatabase, { migrationsFolder: authFolder });
    beforeAuth = await authShape();
    assert.equal(beforeAuth.length, 8);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).rows[0].n, 4);
  });
  await t.test('0004–0005 preserve Auth; semantic schema and real journal match; rerun is a no-op', async () => {
    await migrate(migrationDatabase, { migrationsFolder });
    assert.deepEqual(await authShape(), beforeAuth);
    const expected = readMigrationFiles({ migrationsFolder }).map((entry) => ({ hash: entry.hash, createdAt: String(entry.folderMillis) }));
    const actual = (await owner.query('SELECT hash, created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    assert.deepEqual(actual, expected);
    const tables = (await owner.query("SELECT tablename, tableowner FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
    assert.equal(tables.length, 14);
    assert.ok(tables.every((table) => table.tableowner === roles.migration));
    const renamedSql = await readFile(path.join(migrationsFolder, '0005_filing_request_names.sql'), 'utf8');
    assert.equal(expected.at(-1).hash, createHash('sha256').update(renamedSql).digest('hex'));
    await migrate(migrationDatabase, { migrationsFolder });
    assert.deepEqual((await owner.query('SELECT hash, created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows, actual);
  });

  // Fixture-only grants. Auth lifecycle CRUD is distinct from the narrow filing request
  // profile; this is not a production Auth-role installation or approval.
  for (const table of authTables) await owner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON public."${table}" TO ${roles.runtime}`);
  for (const table of filingRequestTables) await owner.query(`GRANT SELECT ON public."${table}" TO ${roles.runtime}`);
  await owner.query(`GRANT UPDATE (revision, last_message_number, updated_at) ON public.filing_request TO ${roles.runtime}`);
  await owner.query(`GRANT UPDATE (revoked_at, revoked_by_user_id, revocation_reason) ON public.filing_request_support_grant TO ${roles.runtime}`);
  // Drizzle emits all insertable columns, including DEFAULT for omitted fields.
  await owner.query(`GRANT INSERT ON public.filing_request, public.filing_request_client_access,
    public.filing_request_support_grant, public.filing_request_message, public.audit_event TO ${roles.runtime}`);
  for (const role of [roles.operator, roles.preview]) {
    await owner.query(`GRANT USAGE ON SCHEMA drizzle TO ${role}`);
    await owner.query(`GRANT SELECT (id, email_verified) ON public."user" TO ${role}`);
    await owner.query(`GRANT SELECT ON public.staff_access, public.audit_event, drizzle.__drizzle_migrations TO ${role}`);
  }
  await owner.query(`GRANT UPDATE (updated_at) ON public."user", public.staff_access TO ${roles.operator}`);
  await owner.query(`GRANT INSERT (user_id,status,can_handle_support,can_manage_support,revision) ON public.staff_access TO ${roles.operator}`);
  await owner.query(`GRANT INSERT (actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
    ON public.audit_event TO ${roles.operator}`);
  const web = poolFor(roles.runtime);
  runtime = await createRuntime(web, { fixtureOwnerPool: owner });
  const founder = await runtime.seed({ id: 'synthetic-founder-A' });
  const cofounder = await runtime.seed({ id: 'synthetic-founder-B' });
  const staff = await runtime.seed({ id: 'synthetic-staff' });
  const customer = await runtime.seed({ id: 'synthetic-client' });
  const stranger = await runtime.seed({ id: 'synthetic-outsider' });
  let manifest;
  await t.test('current native sign-in creates matching session references atomically', async () => {
    const rows = (await owner.query(`SELECT s.id, r.native_session_id, r.user_id,
      encode(sha256(s.token::bytea), 'hex') = r.token_fingerprint AS fingerprint_matches,
      r.retain_until > s.expires_at AS retained FROM session s LEFT JOIN session_reference r ON r.native_session_id=s.id`)).rows;
    assert.equal(rows.length, 10);
    assert.ok(rows.every((row) => row.id === row.native_session_id && row.fingerprint_matches && row.retained));
  });
  await t.test('founder preview makes no writes; restricted apply and exact retry use actual migration history', async () => {
    const inspected = await clientFor(roles.operator, inspectProvisioningTarget);
    manifest = { version: 1, requestId: randomUUID(), founderUserIds: [founder.userId, cofounder.userId],
      target: { host: fixture.directory, port: owner.options.port, transport: 'unix', database: 'postgres', role: roles.operator, ...inspected } };
    const preview = { ...manifest, target: { ...manifest.target, role: roles.preview } };
    assert.equal((await clientFor(roles.preview, (client) => provisionFounders(client, preview))).status, 'ready');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM staff_access')).rows[0].n, 0);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM audit_event')).rows[0].n, 0);
    assert.equal((await clientFor(roles.operator, (client) => provisionFounders(client, manifest, { mode: 'apply' }))).status, 'provisioned');
    assert.equal((await clientFor(roles.operator, (client) => provisionFounders(client, manifest, { mode: 'apply' }))).status, 'already_provisioned');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM staff_access WHERE can_manage_support')).rows[0].n, 2);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM audit_event WHERE action='staff.bootstrap'")).rows[0].n, 2);
  });

  await owner.query(`INSERT INTO staff_access(user_id,status,can_handle_support) VALUES ($1,'active',true)`, [staff.userId]);
  async function newFilingRequest() {
    const created = await runtime.createFilingRequest(customer.headers, {
      taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
    });
    return created.filingRequest;
  }
  function assignment(row, person = staff) {
    return { filingRequestId: row.id, staffUserId: person.userId, kind: 'primary', expectedFilingRequestRevision: row.revision,
      requestId: randomUUID(), reason: 'Synthetic restricted-role assignment' };
  }
  function reply(row, grant) {
    return { filingRequestId: row.id, grantId: grant.grantId, clientRequestId: randomUUID(), body: 'Synthetic restricted-role reply' };
  }
  async function denied(work, status = 403) {
    await assert.rejects(work, (error) => error.statusCode === status);
  }
  async function state(filingRequestId) {
    return (await owner.query(`SELECT revision,last_message_number,
      (SELECT count(*)::int FROM filing_request_message WHERE filing_request_id=$1) AS messages,
      (SELECT count(*)::int FROM audit_event WHERE filing_request_id=$1) AS audits
      FROM filing_request WHERE id=$1`, [filingRequestId])).rows[0];
  }
  const row = await newFilingRequest();
  let grant;
  let command;
  await t.test('SELECT-only staff eligibility cannot lock; UPDATE(updated_at) enables the actual service', async () => {
    await denied(() => runtime.assignSupport(founder.headers, assignment(row)), 500);
    assert.deepEqual(await state(row.id), { revision: 1, last_message_number: '0', messages: 0, audits: 2 });
    await owner.query(`GRANT UPDATE(updated_at) ON staff_access TO ${roles.runtime}`);
    grant = await runtime.assignSupport(founder.headers, assignment(row));
    assert.equal(grant.filingRequestRevision, 2);
  });
  await t.test('restricted role runs assignment, reply, exact retry and authorized client history', async () => {
    command = reply(row, grant);
    const saved = await runtime.replyAsStaff(staff.headers, command);
    assert.deepEqual(await runtime.replyAsStaff(staff.headers, command), saved);
    await denied(() => runtime.replyAsStaff(staff.headers, { ...command, body: 'Changed retry' }), 409);
    const history = await runtime.readFilingWorkspace(customer.headers, { filingRequestId: row.id });
    assert.equal(history.messages.length, 1);
    assert.equal(history.messages[0].body, command.body);
    assert.deepEqual(await state(row.id), { revision: 2, last_message_number: '1', messages: 1, audits: 4 });
  });
  await t.test('restricted role creates only an own draft and supports client reply retries', async () => {
    const input = { taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID() };
    const created = await runtime.createFilingRequest(customer.headers, input);
    assert.equal(created.filingRequest.workflowState, 'DRAFT');
    assert.deepEqual(created.access, { kind: 'client', membershipRevision: 1 });
    assert.deepEqual(await runtime.createFilingRequest(customer.headers, input), created);
    const command = { filingRequestId: created.filingRequest.id, membershipRevision: 1,
      clientRequestId: randomUUID(), body: 'Synthetic client question' };
    const sent = await runtime.replyAsClient(customer.headers, command);
    assert.equal(sent.authorUserId, customer.userId);
    assert.deepEqual(await runtime.replyAsClient(customer.headers, command), sent);
    await denied(() => runtime.replyAsClient(stranger.headers, command));
    await denied(() => runtime.replyAsClient(founder.headers, command));
    assert.deepEqual(await state(created.filingRequest.id), { revision: 1, last_message_number: '1', messages: 1, audits: 3 });
  });
  await t.test('restricted role lists only its scope and refreshes independent workspace permissions', async () => {
    const before = await state(row.id);
    const clientList = await runtime.listFilingRequests(customer.headers);
    assert.equal(clientList.filingRequests.length, 2);
    assert.ok(clientList.filingRequests.some((item) => item.id === row.id));
    assert.deepEqual((await runtime.listFilingRequests(stranger.headers)).filingRequests, []);
    assert.deepEqual((await runtime.listFilingRequests(staff.headers, { scope: 'staff' })).filingRequests.map((item) => item.id), [row.id]);
    assert.equal((await runtime.listFilingRequests(founder.headers, { scope: 'manager' })).filingRequests.length, 2);
    await denied(() => runtime.listFilingRequests(customer.headers, { scope: 'manager' }));
    assert.deepEqual((await runtime.readFilingWorkspace(founder.headers, { filingRequestId: row.id })).permissions,
      { manageSupport: true, staffReply: null, clientReply: null });
    assert.deepEqual((await runtime.readFilingWorkspace(staff.headers, { filingRequestId: row.id })).permissions,
      { manageSupport: false, staffReply: { grantId: grant.grantId }, clientReply: null });
    assert.deepEqual((await runtime.readFilingWorkspace(customer.headers, { filingRequestId: row.id })).permissions,
      { manageSupport: false, staffReply: null, clientReply: { membershipRevision: 1 } });
    assert.deepEqual(await state(row.id), before);
  });
  await t.test('missing membership INSERT privilege rolls back creation with no partial filing request or audit', async () => {
    const creationRequestId = randomUUID();
    const before = (await owner.query('SELECT count(*)::int AS n FROM audit_event')).rows[0].n;
    await owner.query(`REVOKE INSERT ON filing_request_client_access FROM ${roles.runtime}`);
    try {
      await denied(() => runtime.createFilingRequest(customer.headers, {
        taxYear: 2026, serviceCode: 'individual_return', creationRequestId,
      }), 500);
    } finally { await owner.query(`GRANT INSERT ON filing_request_client_access TO ${roles.runtime}`); }
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM filing_request WHERE creation_request_id=$1', [creationRequestId])).rows[0].n, 0);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM audit_event')).rows[0].n, before);
  });
  await t.test('native session alone grants no filing request authority or assignment rights', async () => {
    await denied(() => runtime.readFilingWorkspace(stranger.headers, { filingRequestId: row.id }));
    await denied(() => runtime.replyAsStaff(customer.headers, reply(row, grant)));
    const unrelated = await newFilingRequest();
    await denied(() => runtime.assignSupport(staff.headers, assignment(unrelated)));
  });

  const forbidden = [
    ['promote staff', 'UPDATE staff_access SET can_manage_support=true'],
    ['change eligibility', "UPDATE staff_access SET status='suspended'"],
    ['reset eligibility generation', 'UPDATE staff_access SET revision=revision+1'],
    ['insert a manager', `INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES('synthetic-outsider','active',true,true)`],
    ['delete eligibility', 'DELETE FROM staff_access'],
    ['truncate eligibility', 'TRUNCATE staff_access'],
    ['edit client membership', 'UPDATE filing_request_client_access SET revision=revision+1'],
    ['truncate client membership', 'TRUNCATE filing_request_client_access'],
    ['delete client membership', 'DELETE FROM filing_request_client_access'],
    ['change filing identity', 'UPDATE filing_request SET tax_year=2025'],
    ['change filing workflow', "UPDATE filing_request SET workflow_state='COMPLETED'"],
    ['change filing request creator', "UPDATE filing_request SET created_by_user_id='synthetic-outsider'"],
    ['delete a filing request', 'DELETE FROM filing_request'],
    ['rewrite grant identity', "UPDATE filing_request_support_grant SET staff_user_id='synthetic-outsider'"],
    ['rewrite grant generation', 'UPDATE filing_request_support_grant SET staff_revision=99'],
    ['delete grant history', 'DELETE FROM filing_request_support_grant'],
    ['rewrite messages', "UPDATE filing_request_message SET body='Tampered'"],
    ['delete messages', 'DELETE FROM filing_request_message'],
    ['truncate messages', 'TRUNCATE filing_request_message'],
    ['rewrite audit', "UPDATE audit_event SET action='filing_request.created'"],
    ['delete audit', 'DELETE FROM audit_event'],
    ['truncate audit', 'TRUNCATE audit_event'],
    ['read migration history', 'SELECT * FROM drizzle.__drizzle_migrations'],
    ['rewrite migration history', 'DELETE FROM drizzle.__drizzle_migrations'],
    ['create public objects', 'CREATE TABLE public.forbidden_runtime_table(id int)'],
    ['alter retained schema', 'ALTER TABLE filing_request_message ADD COLUMN forbidden int'],
    ['switch to migration owner', `SET ROLE ${roles.migration}`],
    ['switch to provisioning operator', `SET ROLE ${roles.operator}`],
  ];
  for (const [name, sql] of forbidden) await t.test(`database denies runtime ability to ${name}`, async () => {
    // An independent statement keeps each expected permission error out of a transaction.
    await assert.rejects(web.query(sql), (error) => error.code === '42501');
  });
  await t.test('effective role has no ownership, membership, schema creation or broad default grants', async () => {
    const rights = (await web.query(`SELECT r.rolsuper,r.rolcreaterole,r.rolcreatedb,r.rolreplication,r.rolbypassrls,
      pg_has_role(current_user,$1,'MEMBER') AS migration_member, pg_has_role(current_user,$2,'MEMBER') AS operator_member,
      has_schema_privilege(current_user,'public','CREATE') AS public_create,
      EXISTS(SELECT 1 FROM pg_class c WHERE c.relowner=r.oid) AS owns_tables
      FROM pg_roles r WHERE r.rolname=current_user`, [roles.migration, roles.operator])).rows[0];
    assert.ok(Object.values(rights).every((value) => value === false));
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM pg_default_acl')).rows[0].n, 0);
    assert.equal((await web.query("SELECT has_column_privilege(current_user,'staff_access','updated_at','UPDATE') AS timestamp_only")).rows[0].timestamp_only, true);
  });
  await t.test('filing request writes roll back if the restricted runtime cannot save the audit', async () => {
    const before = await state(row.id);
    await owner.query(`REVOKE INSERT ON audit_event FROM ${roles.runtime}`);
    try { await denied(() => runtime.replyAsStaff(staff.headers, reply(row, grant)), 500); }
    finally { await owner.query(`GRANT INSERT ON audit_event TO ${roles.runtime}`); }
    assert.deepEqual(await state(row.id), before);
  });
  await t.test('founder revocation rejects old grant and its formerly successful retry', async () => {
    await runtime.revokeSupport(founder.headers, { filingRequestId: row.id, grantId: grant.grantId,
      expectedFilingRequestRevision: grant.filingRequestRevision, requestId: randomUUID(), reason: 'Synthetic revoke' });
    const before = await state(row.id);
    await denied(() => runtime.replyAsStaff(staff.headers, command));
    await denied(() => runtime.readFilingWorkspace(staff.headers, { filingRequestId: row.id }));
    assert.equal((await runtime.readFilingWorkspace(customer.headers, { filingRequestId: row.id })).messages.length, 1);
    assert.deepEqual(await state(row.id), before);
  });
  await t.test('suspension and revision changes invalidate old grants without altering history', async () => {
    const next = await newFilingRequest();
    const assigned = await runtime.assignSupport(founder.headers, assignment(next));
    await owner.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [staff.userId]);
    await denied(() => runtime.replyAsStaff(staff.headers, reply(next, assigned)));
    await owner.query("UPDATE staff_access SET status='active',revision=revision+1 WHERE user_id=$1", [staff.userId]);
    await denied(() => runtime.replyAsStaff(staff.headers, reply(next, assigned)));
    assert.equal((await state(next.id)).messages, 0);
  });
  for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
    await t.test(`native ${method} removes subsequent filing request read/reply access`, async () => {
      const person = await runtime.seed();
      await owner.query("INSERT INTO staff_access(user_id,status,can_handle_support) VALUES($1,'active',true)", [person.userId]);
      const next = await newFilingRequest();
      const assigned = await runtime.assignSupport(founder.headers, assignment(next, person));
      await runtime.replyAsStaff(person.headers, reply(next, assigned));
      const before = await state(next.id);
      assert.equal((await runtime.native(method, person)).status, 200);
      await denied(() => runtime.replyAsStaff(person.headers, reply(next, assigned)), 401);
      await denied(() => runtime.readFilingWorkspace(person.headers, { filingRequestId: next.id }), 401);
      assert.deepEqual(await state(next.id), before);
      // Retired reference remains metadata; it never restores authentication.
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM session_reference WHERE native_session_id=$1', [person.sessionId])).rows[0].n, 1);
    });
  }
  await t.test('reference-insert failure rolls back native session and releases no usable sign-in', async () => {
    const before = (await owner.query('SELECT count(*)::int AS n FROM session')).rows[0].n;
    await owner.query(`CREATE FUNCTION fixture_fail_reference() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Synthetic reference rejection'; END $$`);
    await owner.query('CREATE TRIGGER fixture_fail_reference BEFORE INSERT ON session_reference FOR EACH ROW EXECUTE FUNCTION fixture_fail_reference()');
    try { await assert.rejects(() => runtime.signIn(customer)); }
    finally { await owner.query('DROP TRIGGER fixture_fail_reference ON session_reference'); await owner.query('DROP FUNCTION fixture_fail_reference()'); }
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM session')).rows[0].n, before);
  });
  await t.test('all six migration hashes still match after the complete service chain', async () => {
    const expected = readMigrationFiles({ migrationsFolder }).map((entry) => ({ hash: entry.hash, createdAt: String(entry.folderMillis) }));
    assert.deepEqual((await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows, expected);
    assert.deepEqual(await authShape(), beforeAuth);
  });
});
