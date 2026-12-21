import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, access, copyFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { describe } from 'node:test';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { buildNeonDocumentGrantStatements, buildNeonRuntimeGrantStatements, getNeonRuntimeProfile } from '../../scripts/neon-runtime-profile.mjs';
import { buildGeneralSupportMailGrantStatements } from '../../scripts/general-support-mail-permissions.mjs';
import { checkFounderOfferSchema, checkOfficePreparationFee } from '../../scripts/check-runtime.mjs';
import { inspectProvisioningTarget, provisionFounders } from '../../scripts/provision-founders.mjs';
import { createFixture, currentSchemaSnapshot, taxFilingCaseTables } from './fixture.mjs';
import { createRuntime } from './runtime.mjs';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { migrateWorkspace } from '../../scripts/migrate-staff-workspace.mjs';
import { operatorGrantStatements } from '../../scripts/apply-neon-development.mjs';
import { inspectWorkspaceProvisioningTarget, provisionWorkspaceAdmins } from '../../scripts/provision-workspace-admins.mjs';
import { buildWorkspaceOperatorGrantStatements } from '../../scripts/staff-workspace-permissions.mjs';
import { currentGeneralSupportSchemaSnapshot, generalSupportTables } from './general-support-fixture.mjs';
import { copyIntakeMigrationPrefix, intakeMigrationTags } from './migration-prefix.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const { Client, Pool } = require('pg');
const { drizzle } = require('drizzle-orm/node-postgres');
const { migrate } = require('drizzle-orm/node-postgres/migrator');
const { readMigrationFiles } = require('drizzle-orm/migrator');
const { generateDrizzleJson, generateMigration } = require('drizzle-kit/api');
const typescript = require('typescript');
const roles = {
  migration: 'fixture_migration_owner', runtime: 'fixture_tax_filing_case_runtime',
  operator: 'fixture_founder_operator', preview: 'fixture_founder_preview',
};
const authTables = ['account', 'passkey', 'rate_limit', 'session', 'session_reference', 'two_factor', 'user', 'verification'];
const currentAuthTables = [...authTables, 'sign_in_policy'];
const migrationsFolder = path.join(app, 'migrations');
const workspaceTables = ['staff_workspace_admin_removal', 'staff_workspace_event',
  'staff_workspace_invitation', 'staff_workspace_membership'];
const intakeTables = ['tax_filing_case_intake', 'tax_filing_case_intake_command'];
const readMigration = name => readFile(path.join(migrationsFolder, name), 'utf8');
const readSnapshot = index => readMigration(`meta/${String(index).padStart(4, '0')}_snapshot.json`).then(JSON.parse);
const migrationStatements = sql => sql.split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean);
const reviewReadyMailColumns = ['case_return_review_event_id', 'case_return_version_id', 'case_return_review_revision',
  'case_return_client_grant_id'];
const addedPracticeMailColumns = [...reviewReadyMailColumns, 'case_replacement_request_id'];

async function copyStage(directory, journal, count, fail = false) {
  const folder = path.join(directory, `registered-stage-${count}${fail ? '-failure' : ''}`);
  await mkdir(path.join(folder, 'meta'), { recursive: true });
  const entries = journal.entries.slice(0, count);
  await writeFile(path.join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
  for (const entry of entries) {
    let sql = await readMigration(`${entry.tag}.sql`);
    if (fail && entry.idx === count - 1) sql += '\n--> statement-breakpoint\nSELECT 1/0;\n';
    await writeFile(path.join(folder, `${entry.tag}.sql`), sql);
  }
  return folder;
}

function projectMailBeforePracticeNotices(table, previous) {
  const projected = globalThis.structuredClone(table);
  for (const name of addedPracticeMailColumns) {
    if (!Object.hasOwn(previous.columns, name)) delete projected.columns[name];
  }
  for (const name of ['mail_delivery_return_review_ck', 'mail_delivery_replacement_request_ck']) {
    if (!Object.hasOwn(previous.checkConstraints, name)) delete projected.checkConstraints[name];
  }
  for (const name of ['mail_delivery_kind_ck', 'mail_delivery_domain_ck']) {
    projected.checkConstraints[name] = previous.checkConstraints[name];
  }
  return projected;
}

test('Office preparation fee release catalog requires 0046 and exactly the restricted Web grants', { timeout: 120000 }, async t => {
  const fixture = await createFixture({ schema: 'empty' });
  t.after(() => fixture.close());
  const owner = fixture.pool;
  const role = 'fixture_office_fee_release_web';
  const evidence = 'public.tax_filing_case_preparation_fee_evidence';
  const journal = JSON.parse(await readMigration('meta/_journal.json'));
  const evidenceIndex = journal.entries.findIndex(entry => entry.tag === '0046_tax_filing_case_preparation_fee_evidence');
  assert.ok(evidenceIndex > 0);
  const before = await copyStage(fixture.directory, journal, evidenceIndex);
  const after = await copyStage(fixture.directory, journal, evidenceIndex + 1);
  const database = drizzle(owner);
  const status = async () => {
    const client = await owner.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query(`SET LOCAL ROLE ${role}`);
      return await checkOfficePreparationFee(client);
    } finally {
      try { await client.query('ROLLBACK'); }
      finally { client.release(); }
    }
  };
  await owner.query(`CREATE ROLE ${role} NOLOGIN NOINHERIT`);
  await owner.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await migrate(database, { migrationsFolder: before });
  assert.deepEqual(await status(), { schema: false, privileges: false });
  await migrate(database, { migrationsFolder: after });
  assert.deepEqual(await status(), { schema: true, privileges: false });
  const grants = buildNeonDocumentGrantStatements(role, 'web', { preparationFees: true, preparationFeeEvidence: true });
  for (const statement of grants.filter(value => value.includes('"tax_filing_case_preparation_fee_'))) {
    await owner.query(statement);
  }
  assert.deepEqual(await status(), { schema: true, privileges: true });
  await owner.query(`GRANT SELECT (actor_user_id) ON ${evidence} TO ${role}`);
  assert.deepEqual(await status(), { schema: true, privileges: false });
  await owner.query(`REVOKE SELECT (actor_user_id) ON ${evidence} FROM ${role}`);
  await owner.query(`GRANT INSERT (id) ON ${evidence} TO ${role}`);
  assert.deepEqual(await status(), { schema: true, privileges: false });
});

test('Preparation quote history restricts Web to reading and appending linked decisions', { timeout: 120000 }, async t => {
  const table = 'tax_filing_preparation_quote_event', role = 'fixture_preparation_quote_web';
  const options = { preparationQuotes: true };
  const baseline = buildNeonDocumentGrantStatements(role, 'web');
  assert.ok(baseline.every(grant => !grant.includes(table)));
  assert.deepEqual(buildNeonDocumentGrantStatements(role, 'web', { preparationQuotes: false }), baseline);
  for (const profile of ['operator', 'processor']) {
    assert.throws(() => buildNeonDocumentGrantStatements(role, profile, options), /INVALID_DOCUMENT_RUNTIME_OPTIONS/);
  }
  const grants = buildNeonDocumentGrantStatements(role, 'web', options);
  assert.deepEqual(grants.filter(grant => !grant.includes(table)), baseline);

  const journal = JSON.parse(await readMigration('meta/_journal.json'));
  assert.equal(journal.entries[49].tag, '0049_tax_filing_preparation_quote_history');
  assert.equal(journal.entries[52].tag, '0052_tax_filing_founder_offer');
  const previous = await readSnapshot(48), next = await readSnapshot(49);
  const prior = await readSnapshot(51), latest = await readSnapshot(52);
  const source = await trustedSchemaSnapshot(['authentication', 'staff-access', 'tax-filing-cases',
    'tax-filing-case-intake', 'tax-filing-case-guided-intake', 'tax-filing-case-preparation',
    'tax-filing-case-preparation-quote']);
  const key = `public.${table}`;
  assert.deepEqual(next.tables[key], prior.tables[key]);
  assert.deepEqual(latest.tables[key], source.tables[key]);
  assert.equal(latest.prevId, prior.id);
  const restored = globalThis.structuredClone(latest.tables[key]);
  delete restored.indexes.preparation_quote_price_uq;
  for (const name of ['preparation_quote_chain_ck', 'preparation_quote_terms_ck']) {
    restored.checkConstraints[name] = prior.tables[key].checkConstraints[name];
  }
  assert.deepEqual({ ...latest, id: prior.id, prevId: prior.prevId, tables: { ...latest.tables, [key]: restored } }, prior);
  const projected = globalThis.structuredClone(next);
  delete projected.tables[key];
  for (const [relation, index] of [
    ['public.tax_filing_preparation_action', 'preparation_action_receipt_uq'],
    ['public.tax_filing_case_guided_intake_handoff', 'guided_intake_handoff_case_id_uq'],
  ]) {
    assert.ok(source.tables[relation].indexes[index]);
    assert.deepEqual(next.tables[relation].indexes[index], source.tables[relation].indexes[index]);
    delete projected.tables[relation].indexes[index];
  }
  assert.equal(next.prevId, previous.id);
  assert.deepEqual({ ...projected, id: previous.id, prevId: previous.prevId }, previous);

  const fixture = await createFixture({ schema: 'empty' });
  const owner = fixture.pool, database = drizzle(owner);
  const web = new Client({ host: fixture.directory, port: owner.options.port, database: 'postgres', user: role,
    password: () => '', ssl: false, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  t.after(async () => { try { await web.end(); } finally { await fixture.close(); } });
  const prefix = await copyStage(fixture.directory, journal, 49);
  const failed = await copyStage(fixture.directory, journal, 50, true);
  const full = await copyStage(fixture.directory, journal, 50);
  await migrate(database, { migrationsFolder: prefix });

  // Saved fictional rows only. No upload, Send, session or permission service runs here.
  const senior = 'quote-senior', founder = 'quote-founder', payer = 'quote-payer';
  const caseId = randomUUID(), submission = randomUUID(), pickup = randomUUID(), complete = randomUUID();
  const otherCase = randomUUID(), otherSubmission = randomUUID(), crossedReceipt = randomUUID();
  await owner.query(`INSERT INTO "user"(id,name,email,email_verified)
    SELECT id,id,id || '@example.invalid',true FROM unnest($1::text[]) AS u(id)`, [[senior, founder, payer]]);
  for (const [filing, send] of [[caseId, submission], [otherCase, otherSubmission]]) {
    await owner.query(`INSERT INTO tax_filing_case(id,tax_year,created_by_user_id,creation_request_id,workflow_state)
      VALUES($1,2026,$2,$3,'READY_FOR_MANUAL_PREP')`, [filing, payer, randomUUID()]);
    await owner.query('INSERT INTO tax_filing_case_intake(tax_filing_case_id) VALUES($1)', [filing]);
    await owner.query(`INSERT INTO tax_filing_case_guided_intake_handoff
      (id,actor_user_id,actor_session_id,request_id,tax_filing_case_id,revision,review_token,snapshot)
      VALUES($1,$2,'payer-session',$3,$4,9,repeat('a',64),'{}')`, [send, payer, randomUUID(), filing]);
  }
  await owner.query(`INSERT INTO tax_filing_preparation_case
    (case_id,scope_key,primary_approver_id,backup_approver_id,operations_user_id,consent_current,readiness_current)
    VALUES($1,'fixture-quote',$2,$3,$2,true,true)`, [caseId, founder, senior]);
  await owner.query(`INSERT INTO tax_filing_preparation_pickup
    (id,case_id,worker_id,worker_revision,state,requested_at,decided_at)
    VALUES($1,$2,$3,1,'assigned',now(),now())`, [pickup, caseId, senior]);
  await owner.query(`INSERT INTO tax_filing_preparation_action
    (actor_user_id,actor_session_id,request_id,operation,input_id,pickup_id,payload_hash)
    VALUES($1,'senior-session',$2,'confirmCompleteness',$3,$4,repeat('b',64)),
          ($1,'senior-session',$5,'confirmCompleteness',$6,$4,repeat('c',64))`,
  [senior, complete, submission, pickup, crossedReceipt, otherSubmission]);
  const retained = async () => (await owner.query(`SELECT r.tableoid,r.xmin,r.ctid,to_jsonb(r) AS receipt,
    to_jsonb(p) AS assignment, to_jsonb(s) AS submission FROM tax_filing_preparation_action r
    JOIN tax_filing_preparation_pickup p ON p.id=r.pickup_id
    JOIN tax_filing_case_guided_intake_handoff s ON s.id=r.input_id WHERE r.request_id=$1`, [complete])).rows;
  const history = async () => (await owner.query('SELECT hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
  const original = await retained(), originalHistory = await history();
  assert.equal(original.length, 1);
  await assert.rejects(migrate(database, { migrationsFolder: failed }), error => error.cause?.code === '22012');
  assert.deepEqual(await history(), originalHistory);
  assert.deepEqual(await retained(), original);
  assert.deepEqual((await owner.query(`SELECT to_regclass($1) AS relation,
    to_regclass('public.preparation_action_receipt_uq') AS receipt_index,
    to_regclass('public.guided_intake_handoff_case_id_uq') AS handoff_index`, [key])).rows,
  [{ relation: null, receipt_index: null, handoff_index: null }]);
  await migrate(database, { migrationsFolder: full });
  const acceptedHistory = await history();
  assert.deepEqual(acceptedHistory, readMigrationFiles({ migrationsFolder: full })
    .map(({ hash, folderMillis }) => ({ hash, created_at: String(folderMillis) })));

  await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
  await owner.query(`GRANT CONNECT ON DATABASE postgres TO ${role}`);
  await web.connect();
  const decisions = async () => (await web.query(`SELECT * FROM ${key} ORDER BY revision,kind`)).rows;
  await assert.rejects(decisions(), { code: '42501' });
  for (const grant of grants.filter(value => value.includes(table) || value.startsWith('GRANT USAGE ON SCHEMA "public"'))) {
    await owner.query(grant);
  }
  assert.deepEqual((await web.query(`SELECT current_user AS identity,
    has_table_privilege($1,'SELECT,INSERT,DELETE,TRUNCATE') AS broad,
    has_any_column_privilege($1,'UPDATE') AS editable`, [key])).rows, [{ identity: role, broad: false, editable: false }]);

  const hash = value => createHash('sha256').update(value).digest('hex');
  const terms = 'Fictional preparation only — no payment authorization.';
  const event = (kind, actor, previousEvent) => ({
    id: randomUUID(), case_id: caseId, submission_id: submission, assignment_id: pickup, completeness_request_id: complete,
    proposer_user_id: senior, payer_user_id: payer, payer_access_revision: 3, revision: 1, kind,
    previous_id: previousEvent?.id ?? null, previous_kind: previousEvent?.kind ?? null, actor_user_id: actor,
    actor_session_id: `${actor}-session`, authority_revision: actor === payer ? 3 : 1, request_id: randomUUID(),
    command_sha256: hash(kind), amount_cents: null, currency: null, terms_id: null, terms_text: null, terms_sha256: null,
  });
  const proposal = { ...event('proposal', senior), amount_cents: '18500', currency: 'USD',
    terms_id: randomUUID(), terms_text: terms, terms_sha256: hash(terms) };
  const approval = event('approval', founder, proposal);
  const acceptance = event('acceptance', payer, approval);
  const append = row => web.query(`INSERT INTO ${key} (${Object.keys(row).join(',')})
    VALUES (${Object.keys(row).map((_, index) => '$' + (index + 1)).join(',')})`, Object.values(row));
  for (const change of [{ amount_cents: 0 }, { currency: null }, { terms_text: terms + ' changed' }, { terms_sha256: null }]) {
    await assert.rejects(append({ ...proposal, ...change }), { code: '23514', constraint: 'preparation_quote_terms_ck' });
  }
  await assert.rejects(append({ ...proposal, completeness_request_id: randomUUID() }),
    { code: '23503', constraint: 'preparation_quote_completeness_fk' });
  // Even a pre-existing action that names the other case's Send cannot support this quote.
  await assert.rejects(append({ ...proposal, completeness_request_id: crossedReceipt, submission_id: otherSubmission }),
    { code: '23503', constraint: 'preparation_quote_submission_fk' });
  await assert.rejects(append({ ...proposal, recorded_at: new Date() }), { code: '42501' });
  await assert.rejects(append({ ...proposal, completeness_operation: 'confirmCompleteness' }), { code: '42501' });
  await append(proposal);
  await assert.rejects(append({ ...proposal, id: randomUUID(), request_id: randomUUID() }),
    { code: '23505', constraint: 'preparation_quote_revision_uq' });
  await assert.rejects(append({ ...proposal, id: randomUUID(), revision: 2 }),
    { code: '23505', constraint: 'preparation_quote_request_uq' });
  for (const change of [{ actor_user_id: senior }, { actor_user_id: payer }, { previous_kind: null }]) {
    await assert.rejects(append({ ...approval, ...change }), { code: '23514', constraint: 'preparation_quote_chain_ck' });
  }
  await assert.rejects(append({ ...approval, amount_cents: 1 }), { code: '23514', constraint: 'preparation_quote_terms_ck' });
  await assert.rejects(append({ ...approval, revision: 2 }), { code: '23503', constraint: 'preparation_quote_previous_fk' });
  await append(approval);
  for (const change of [{ previous_id: proposal.id }, { payer_access_revision: 4, authority_revision: 4 }]) {
    await assert.rejects(append({ ...acceptance, ...change }), { code: '23503', constraint: 'preparation_quote_previous_fk' });
  }
  await assert.rejects(append({ ...acceptance, actor_user_id: founder }), { code: '23514', constraint: 'preparation_quote_chain_ck' });
  await append(acceptance);
  const saved = await decisions();
  assert.deepEqual(saved.map(({ recorded_at, completeness_operation, ...row }) => {
    assert.ok(Number.isFinite(recorded_at.getTime()));
    assert.equal(completeness_operation, 'confirmCompleteness');
    return row;
  }), [acceptance, approval, proposal]);
  for (const sql of [`UPDATE ${key} SET amount_cents=1`, `DELETE FROM ${key}`, `TRUNCATE ${key}`]) {
    await assert.rejects(web.query(sql), { code: '42501' });
  }
  await migrate(database, { migrationsFolder: full });
  assert.deepEqual(await decisions(), saved);
  assert.deepEqual(await history(), acceptedHistory);
  assert.deepEqual(await retained(), original);

  // The Staff offer is already accepted when we upgrade. Keep that history
  // intact and use another case for the founder's direct offer.
  await migrate(database, { migrationsFolder: await copyStage(fixture.directory, journal, 52) });
  assert.equal(await checkFounderOfferSchema(web), false);
  const beforeOffer = await history();
  await assert.rejects(migrate(database, { migrationsFolder: await copyStage(fixture.directory, journal, 53, true) }),
    error => error.cause?.code === '22012');
  assert.deepEqual(await history(), beforeOffer);
  assert.equal(await checkFounderOfferSchema(web), false);
  assert.deepEqual(await decisions(), saved);
  const upgrade = await copyStage(fixture.directory, journal, 53);
  await migrate(database, { migrationsFolder: upgrade });
  assert.equal(await checkFounderOfferSchema(web), true);
  assert.deepEqual(await decisions(), saved);
  assert.deepEqual(await retained(), original);
  const assigned = randomUUID(), confirmed = randomUUID();
  await owner.query(`INSERT INTO tax_filing_preparation_case
    (case_id,scope_key,primary_approver_id,backup_approver_id,operations_user_id,consent_current,readiness_current)
    VALUES($1,'fixture-quote',$2,$3,$2,true,true)`, [otherCase, founder, senior]);
  await owner.query(`INSERT INTO tax_filing_preparation_pickup
    (id,case_id,worker_id,worker_revision,state,requested_at,decided_at)
    VALUES($1,$2,$3,1,'assigned',now(),now())`, [assigned, otherCase, founder]);
  await owner.query(`INSERT INTO tax_filing_preparation_action
    (actor_user_id,actor_session_id,request_id,operation,input_id,pickup_id,payload_hash)
    VALUES($1,'founder-session',$2,'confirmCompleteness',$3,$4,repeat('e',64))`,
  [founder, confirmed, otherSubmission, assigned]);
  const direct = { case_id: otherCase, submission_id: otherSubmission, assignment_id: assigned,
    completeness_request_id: confirmed, proposer_user_id: founder };
  const offer = { ...event('founder-offer', founder), ...direct, currency: 'USD',
    amount_cents: '15000', terms_id: randomUUID(), terms_text: terms, terms_sha256: hash(terms) };
  const accepted = { ...event('acceptance', payer, offer), ...direct };
  const chainError = { code: '23514', constraint: 'preparation_quote_chain_ck' };
  for (const change of [{ actor_user_id: senior }, { previous_kind: 'proposal', previous_id: proposal.id }]) {
    await assert.rejects(append({ ...offer, ...change }), chainError);
  }
  await assert.rejects(append({ ...offer, terms_text: terms + ' changed' }),
    { code: '23514', constraint: 'preparation_quote_terms_ck' });
  await append(offer);
  await assert.rejects(append({ ...offer, kind: 'proposal', request_id: randomUUID(), id: randomUUID() }),
    { code: '23505', constraint: 'preparation_quote_price_uq' });
  await assert.rejects(append({ ...event('approval', senior, offer), ...direct }), chainError);
  for (const change of [{ previous_kind: null }, { previous_kind: 'proposal' }, { actor_user_id: founder }]) {
    await assert.rejects(append({ ...accepted, ...change }), chainError);
  }
  await assert.rejects(append({ ...accepted, previous_id: approval.id }),
    { code: '23503', constraint: 'preparation_quote_previous_fk' });
  await append(accepted);
  await assert.rejects(append({ ...accepted, id: randomUUID(), request_id: randomUUID() }), { code: '23505' });
  const revised = { ...offer, id: randomUUID(), request_id: randomUUID(), revision: 2, amount_cents: '16500' };
  await append(revised);
  const revisedAcceptance = { ...event('acceptance', payer, revised), ...direct, revision: 2 };
  await assert.rejects(append({ ...revisedAcceptance, previous_id: offer.id }),
    { code: '23503', constraint: 'preparation_quote_previous_fk' });
  await append(revisedAcceptance);
  const both = await decisions();
  assert.deepEqual(both.filter(row => row.case_id === caseId), saved);
  assert.deepEqual(both.filter(row => row.case_id === otherCase).map(row => row.id),
    [accepted.id, offer.id, revisedAcceptance.id, revised.id]);
  await migrate(database, { migrationsFolder: upgrade });
  assert.deepEqual(await decisions(), both);
  assert.deepEqual(await history(), readMigrationFiles({ migrationsFolder: upgrade })
    .map(({ hash, folderMillis }) => ({ hash, created_at: String(folderMillis) })));
  for (const sql of [`UPDATE ${key} SET amount_cents=1`, `DELETE FROM ${key}`, `TRUNCATE ${key}`]) {
    await assert.rejects(web.query(sql), { code: '42501' });
  }
});

describe('Practice flow migrations', () => {
  test('completed practice copy upgrade preserves earlier records and grants no ordinary access', { timeout: 120000 }, async t => {
    const journal = JSON.parse(await readMigration('meta/_journal.json'));
    assert.equal(journal.entries[51].tag, '0051_identity_practice_signatures');
    const fixture = await createFixture({ schema: 'empty' });
    t.after(() => fixture.close());
    const owner = fixture.pool, db = drizzle(owner);
    const prefix = await copyStage(fixture.directory, journal, 51);
    const interrupted = await copyStage(fixture.directory, journal, 52, true);
    const full = await copyStage(fixture.directory, journal, 52);
    const stage = migrationsFolder => migrate(db, { migrationsFolder });
    const history = async () => (await owner.query('SELECT hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    await stage(prefix);
    await owner.query(`CREATE ROLE fixture_no_signature_access NOLOGIN NOINHERIT;
      INSERT INTO "user"(id,name,email,email_verified) VALUES('saved-practice','Fictional','saved@example.invalid',true)`);
    const before = await history();
    const retained = async () => (await owner.query(`SELECT u.tableoid,u.xmin,u.ctid,to_jsonb(u) AS account,
      'identity_practice_verification_event'::regclass::oid AS verification,
      'tax_filing_case_reviewed_return_artifact'::regclass::oid AS originals FROM "user" u WHERE u.id='saved-practice'`)).rows;
    const original = await retained();
    assert.equal(original.length, 1);
    const tables = ['identity_practice_signing_action', 'identity_practice_completed_copy'];
    await assert.rejects(stage(interrupted), error => error.cause?.code === '22012');
    assert.deepEqual(await history(), before);
    for (const name of tables) assert.equal((await owner.query('SELECT to_regclass($1) AS oid', [name])).rows[0].oid, null);
    await stage(full);
    const accepted = await history();
    assert.deepEqual(accepted, readMigrationFiles({ migrationsFolder: full })
      .map(({ hash, folderMillis }) => ({ hash, created_at: String(folderMillis) })));
    const rights = async () => (await owner.query(`SELECT c.oid, c.relname,
      has_any_column_privilege('fixture_no_signature_access', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
        OR has_table_privilege('fixture_no_signature_access', c.oid, 'DELETE, TRUNCATE, TRIGGER') AS allowed
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname=ANY($1) ORDER BY c.relname`, [tables])).rows;
    const registered = await rights();
    assert.equal(registered.length, 2);
    assert.ok(registered.every(row => row.allowed === false));
    await stage(full);
    assert.deepEqual(await rights(), registered);
    assert.deepEqual(await history(), accepted);
    assert.deepEqual(await retained(), original);
  });

  const spouseInvitation = 'tax_filing_case_intake_spouse_invitation';
  const spouseCommand = 'tax_filing_case_intake_spouse_invitation_command';
  const originalExportGrant = 'tax_filing_case_document_original_export_grant';
  const originalExportAuthorization = 'tax_filing_case_document_original_export_authorization';
  const originalExportCustody = 'tax_filing_case_document_original_export_custody';
  const fileRequest = 'tax_filing_case_file_request';
  const fileRequestSlot = 'tax_filing_case_file_request_slot';
  const manualFiling = ['grant', 'evidence', 'event'].map(suffix => `tax_filing_case_manual_filing_${suffix}`);
  const preparationFees = ['grant', 'agreement', 'invoice', 'event'].map(suffix => `tax_filing_case_preparation_fee_${suffix}`);
  const preparationFeeEvidence = 'tax_filing_case_preparation_fee_evidence';
  const practiceSigningRequest = 'identity_practice_signing_request';
  const documentVersion = 'tax_filing_case_document_version';
  const documentMetadataCheck = 'document_version_metadata_ck';
  const exportCustodyRead = ['tax_filing_case_id', 'version_id', 'retained', 'hold_blocks_export', 'revision'];
  const flowMigrations = [
    ['0028_tax_filing_case_page_replacement', ['tax_filing_case_intake_page_request', 'tax_filing_case_intake_page_response']],
    ['0029_tax_filing_case_reviewed_returns', ['artifact', 'event', 'grant', 'version']
      .map(kind => `tax_filing_case_reviewed_return_${kind}`)],
    ['0030_identity_review', ['case_association', 'claim', 'command', 'decision', 'event', 'evidence_version',
      'input', 'reviewer_grant', 'subject', 'submission'].map(kind => `identity_review_${kind}`)],
    ['0031_identity_practice_authorizations', ['authorization', 'authorization_command', 'signer_grant']
      .map(kind => `identity_practice_${kind}`)],
    ['0032_review_ready_mail', []],
    ['0033_tax_filing_case_practice_filing', ['artifact', 'event', 'grant']
      .map(kind => `tax_filing_case_filing_practice_${kind}`)],
    ['0034_tax_filing_case_intake_spouse_invitations', [spouseInvitation, spouseCommand]],
    ['0035_replacement_needed_mail', []],
    ['0036_filing_update_mail', []],
    ['0037_tax_filing_case_document_original_export', [originalExportGrant, originalExportAuthorization]],
    ['0038_tax_filing_case_document_original_export_custody', [originalExportCustody]],
    ['0039_tax_filing_case_file_requests', [fileRequest, fileRequestSlot]],
    ['0040_tax_filing_case_file_request_instruction', []],
    ['0041_document_request_mail', []],
    ['0042_tax_filing_case_manual_filing', manualFiling],
    ['0043_tax_filing_case_preparation_fees', preparationFees],
    ['0044_intake_release_s3_custody', []],
    ['0045_identity_practice_signing_requests', [practiceSigningRequest]],
    ['0046_tax_filing_case_preparation_fee_evidence', [preparationFeeEvidence]],
  ];
  const start = 28;
  const end = start + flowMigrations.length;
  const grantTable = 'tax_filing_preparation_fact_review_grant';

  test('registers only the approved DDL and preserves foreign key order', async () => {
    const journal = JSON.parse(await readMigration('meta/_journal.json'));
    const config = await readFile(path.join(app, 'drizzle.config.ts'), 'utf8');
    for (const schemaName of ['tax-filing-case-reviewed-return', 'identity-review', 'identity-practice-authorizations',
      'tax-filing-case-filing', 'tax-filing-case-intake-spouse-invitations', 'tax-filing-case-document-original-export',
      'tax-filing-case-file-requests', 'tax-filing-case-manual-filing', 'tax-filing-case-preparation-fee',
      'identity-practice-signing-requests']) {
      assert.ok(config.includes(`'./src/database/${schemaName}.ts'`));
    }
    const releaseSchema = await trustedSchemaSnapshot(['authentication', 'staff-access', 'tax-filing-cases',
      'tax-filing-case-intake', 'tax-filing-case-guided-intake', 'tax-filing-case-reviewed-return',
      'tax-filing-case-manual-filing', 'tax-filing-case-preparation-fee', 'tax-filing-case-document-safety',
      'identity-review', 'identity-practice-authorizations', 'identity-practice-signing-requests']);
    let previous = await readSnapshot(start - 1);
    for (const [offset, [tag, tables]] of flowMigrations.entries()) {
      const index = start + offset;
      const entry = journal.entries[index];
      const next = await readSnapshot(index);
      assert.equal(entry.tag, tag);
      assert.equal(entry.idx, index);
      assert.equal(entry.version, '7');
      assert.equal(entry.breakpoints, true);
      assert.ok(entry.when > journal.entries[index - 1].when);
      assert.equal(next.prevId, previous.id);
      assert.notEqual(next.id, previous.id);
      assert.deepEqual(Object.keys(next.tables).filter(name => !Object.hasOwn(previous.tables, name)).sort(),
        tables.map(name => `public.${name}`).sort());

      const projected = globalThis.structuredClone(next);
      for (const table of tables) {
        const key = `public.${table}`;
        if ([42, 43, 45, 46].includes(index)) assert.deepEqual(next.tables[key], releaseSchema.tables[key]);
        delete projected.tables[key];
      }
      if (index === 28) {
        const column = projected.tables[`public.${grantTable}`].columns.can_request_replacement;
        assert.deepEqual(column, { name: 'can_request_replacement', type: 'boolean', primaryKey: false, notNull: true, default: false });
        delete projected.tables[`public.${grantTable}`].columns.can_request_replacement;
      }
      if (index === 32) {
        const name = 'public.mail_delivery';
        assert.deepEqual(Object.keys(next.tables[name].columns).filter(key => !(key in previous.tables[name].columns)).sort(),
          [...reviewReadyMailColumns].sort());
        assert.ok(reviewReadyMailColumns.every(key => !next.tables[name].columns[key].notNull));
        assert.ok(next.tables[name].checkConstraints.mail_delivery_return_review_ck);
        projected.tables[name] = projectMailBeforePracticeNotices(next.tables[name], previous.tables[name]);
      }
      if (index === 35) {
        const name = 'public.mail_delivery';
        assert.deepEqual(next.tables[name].columns.case_replacement_request_id,
          { name: 'case_replacement_request_id', type: 'uuid', primaryKey: false, notNull: false });
        assert.ok(next.tables[name].checkConstraints.mail_delivery_replacement_request_ck);
        projected.tables[name] = projectMailBeforePracticeNotices(next.tables[name], previous.tables[name]);
      }
      if (index === 36) {
        const name = 'public.mail_delivery';
        for (const key of ['mail_delivery_domain_ck', 'mail_delivery_kind_ck', 'mail_delivery_return_review_ck']) {
          assert.match(next.tables[name].checkConstraints[key].value, /filing-update/);
          projected.tables[name].checkConstraints[key] = previous.tables[name].checkConstraints[key];
        }
      }
      if (index === 40) {
        const request = projected.tables[`public.${fileRequest}`];
        assert.deepEqual(request.columns.instruction,
          { name: 'instruction', type: 'text', primaryKey: false, notNull: false });
        assert.match(request.checkConstraints.case_file_request_instruction_ck.value, /BETWEEN 1 AND 240/);
        delete request.columns.instruction;
        delete request.checkConstraints.case_file_request_instruction_ck;
      }
      if (index === 41) {
        const name = 'public.mail_delivery';
        for (const key of ['mail_delivery_domain_ck', 'mail_delivery_kind_ck']) {
          assert.match(next.tables[name].checkConstraints[key].value, /'document-request'/);
          projected.tables[name].checkConstraints[key] = previous.tables[name].checkConstraints[key];
        }
      }
      if (index === 44) {
        const name = `public.${documentVersion}`;
        assert.deepEqual(next.tables[name].checkConstraints[documentMetadataCheck],
          releaseSchema.tables[name].checkConstraints[documentMetadataCheck]);
        projected.tables[name].checkConstraints[documentMetadataCheck] =
          previous.tables[name].checkConstraints[documentMetadataCheck];
      }
      assert.deepEqual({ ...projected, id: previous.id, prevId: previous.prevId }, previous);

      const statements = migrationStatements(await readMigration(`${tag}.sql`));
      if (index === 44) {
        assert.equal(statements.length, 2);
        assert.equal(statements[0], `ALTER TABLE "${documentVersion}" DROP CONSTRAINT "${documentMetadataCheck}";`);
        assert.ok(statements[1].startsWith(`ALTER TABLE "${documentVersion}" ADD CONSTRAINT "${documentMetadataCheck}" CHECK`));
      }
      if (index === 29) assert.equal(statements.pop(), `REVOKE ALL ON public.tax_filing_case_reviewed_return_artifact, public.tax_filing_case_reviewed_return_grant,
  public.tax_filing_case_reviewed_return_version, public.tax_filing_case_reviewed_return_event FROM PUBLIC;`);
      if (index === 33) assert.equal(statements.pop(), `REVOKE ALL ON public.tax_filing_case_filing_practice_artifact, public.tax_filing_case_filing_practice_event,
  public.tax_filing_case_filing_practice_grant FROM PUBLIC;`);
      if (index === 34) assert.equal(statements.pop(), `REVOKE ALL ON public.${spouseInvitation},
  public.${spouseCommand} FROM PUBLIC;`);
      if (index === 37) assert.equal(statements.pop(), `REVOKE ALL ON public.${originalExportGrant},
  public.${originalExportAuthorization} FROM PUBLIC;`);
      if (index === 38) {
        assert.equal(statements.pop(), `REVOKE ALL ON public.${originalExportCustody} FROM PUBLIC;`);
        const { columns } = next.tables[`public.${originalExportCustody}`];
        assert.equal(columns.retained.default, false);
        assert.equal(columns.hold_blocks_export.default, true);
      }
      if (index === 39) assert.equal(statements.pop(), `REVOKE ALL ON public.${fileRequest},
  public.${fileRequestSlot} FROM PUBLIC;`);
      if ([42, 43, 45, 46].includes(index)) {
        assert.equal(statements.pop(), `REVOKE ALL ON ${tables.map(table => `public.${table}`).join(', ')} FROM PUBLIC;`);
      }
      const expected = (await generateMigration(previous, next)).map(sql => sql.trim());
      assert.deepEqual([...statements].sort(), expected.sort());
      const orders = {
        28: [['intake_page_request_case_id_uq', 'intake_page_response_request_fk']],
        29: [['reviewed_return_version_case_id_uq', 'reviewed_return_event_version_fk']],
        33: [['filing_practice_artifact_scope_uq', 'filing_practice_event_artifact_fk'],
          ['filing_practice_event_scope_uq', 'filing_practice_event_attempt_fk'],
          ['filing_practice_event_scope_uq', 'filing_practice_event_previous_attempt_fk']],
        34: [['intake_spouse_invite_case_id_uq', 'intake_spouse_invite_command_invite_fk']],
        37: [['document_export_grant_exact_uq', 'document_export_auth_grant_fk']],
        39: [['case_file_request_case_id_uq', 'case_file_slot_request_fk']],
        42: [['manual_filing_grant_binding_uq', 'manual_filing_event_grant_fk'],
          ['manual_filing_evidence_binding_uq', 'manual_filing_evidence_package_fk'],
          ['manual_filing_evidence_result_uq', 'manual_filing_event_evidence_fk'],
          ['manual_filing_event_attempt_binding_uq', 'manual_filing_event_attempt_fk']],
        43: [['prep_fee_invoice_account_uq', 'prep_fee_event_invoice_fk']],
      };
      for (const order of orders[index] ?? []) {
        const [unique, foreign] = order.map(name => statements.findIndex(sql => sql.includes(`"${name}"`)));
        assert.ok(unique >= 0 && unique < foreign);
      }
      previous = next;
    }
  });

  test('upgrades populated 0027 atomically and enforces restricted practice roles', { timeout: 120000 }, async t => {
    const fixture = await createFixture({ schema: 'empty' });
    t.after(() => fixture.close());
    const owner = fixture.pool;
    const database = drizzle(owner);
    const journal = JSON.parse(await readMigration('meta/_journal.json'));
    const prefix = await copyStage(fixture.directory, journal, start);
    const full = await copyStage(fixture.directory, journal, end);
    await migrate(database, { migrationsFolder: prefix });

    const userId = 'practice-migration-client', caseId = randomUUID(), ticketId = randomUUID();
    const grantId = randomUUID(), mailId = randomUUID();
    await owner.query(`INSERT INTO "user"(id,name,email,email_verified)
      VALUES($1,'Fictional practice client','practice@example.invalid',true)`, [userId]);
    await owner.query(`INSERT INTO tax_filing_case(id,tax_year,created_by_user_id,creation_request_id)
      VALUES($1,2026,$2,$3)`, [caseId, userId, randomUUID()]);
    await owner.query(`INSERT INTO tax_filing_case_intake(tax_filing_case_id,filing_status,residence_state,dependent_count)
      VALUES($1,'marriedFilingJointly','TX',0)`, [caseId]);
    const insertDocument = (versionId, custody) => {
      const sha256 = 'a'.repeat(64);
      const documentId = `fictional-${versionId}`;
      const contentType = 'application/pdf';
      const source = {
        taxFilingCaseId: caseId, uploaderUserId: userId, document: {},
        spousePersonBindingHash: null, replacesVersionId: null,
        custody: { versionId: 'fixture-storage-version', sha256, sizeBytes: 721, contentType, ...custody },
      };
      const receipt = { documentId, versionId, sha256, sizeBytes: 721, state: 'received' };
      return owner.query(`INSERT INTO ${documentVersion}
        (id,tax_filing_case_id,uploader_user_id,upload_request_id,document_id,sha256,size_bytes,content_type,
          source_binding_sha256,policy_sha256,source_metadata,receipt,storage_reference)
        VALUES($1,$2,$3,$4,$5,$6,721,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [versionId, caseId, userId, randomUUID(), documentId, sha256, contentType, 'b'.repeat(64), 'c'.repeat(64),
        source, receipt, randomUUID()]);
    };
    const developmentVersion = randomUUID();
    await insertDocument(developmentVersion, {
      provider: 's3-development', storeId: `s3-development-${'d'.repeat(64)}`,
      key: `synthetic/quarantine/original/${developmentVersion}`,
    });
    const releaseVersion = randomUUID();
    const releaseCustody = {
      provider: 's3-intake', storeId: `s3-intake-${'e'.repeat(64)}`,
      key: `intake/quarantine/original/${releaseVersion}`,
    };
    const custodyViolation = error => error.code === '23514' && error.constraint === documentMetadataCheck;
    await assert.rejects(insertDocument(releaseVersion, releaseCustody), custodyViolation);
    await owner.query(`INSERT INTO ${grantTable}(id,case_id,reviewer_user_id,membership_revision,person,source_id,
      form_number,can_record,granted_by_user_id,grant_reason,expires_at)
      VALUES($1,$2,$3,1,'primary','practice-w2',1,true,$3,'Retained practice scope',clock_timestamp()+interval '1 day')`,
    [grantId, caseId, userId]);
    await owner.query(`INSERT INTO mail_delivery(id,kind,source_id,ticket_id,requester_user_id,recipient_email,locale,origin)
      VALUES($1,'received',$2,$3,$4,'practice@example.invalid','en','https://example.invalid')`,
    [mailId, randomUUID(), ticketId, userId]);

    const retained = async () => (await owner.query(`SELECT
      (SELECT jsonb_build_array(xmin::text,ctid::text,to_jsonb(c)) FROM tax_filing_case c WHERE id=$1) AS "case",
      (SELECT jsonb_build_array(xmin::text,ctid::text,to_jsonb(i)) FROM tax_filing_case_intake i WHERE tax_filing_case_id=$1) AS intake,
      (SELECT jsonb_build_array(xmin::text,ctid::text,to_jsonb(g)-'can_request_replacement') FROM ${grantTable} g WHERE id=$2) AS grant,
      (SELECT jsonb_build_array(xmin::text,ctid::text,to_jsonb(m)-$3::text[]) FROM mail_delivery m WHERE id=$4) AS mail,
      (SELECT jsonb_build_array(xmin::text,ctid::text,to_jsonb(d)) FROM ${documentVersion} d WHERE id=$5) AS document`,
    [caseId, grantId, addedPracticeMailColumns, mailId, developmentVersion])).rows[0];
    const tableNames = async () => (await owner.query(`SELECT tablename AS name FROM pg_tables
      WHERE schemaname='public' ORDER BY tablename`)).rows.map(row => row.name);
    const history = async () => (await owner.query('SELECT id,hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    const before = await retained(), originalTables = await tableNames(), originalHistory = await history();
    const failed = await copyStage(fixture.directory, journal, end, true);
    await assert.rejects(migrate(database, { migrationsFolder: failed }), error => error.cause?.code === '22012');
    assert.deepEqual(await retained(), before);
    assert.deepEqual(await tableNames(), originalTables);
    assert.deepEqual(await history(), originalHistory);

    await migrate(database, { migrationsFolder: full });
    assert.deepEqual(await tableNames(), [...originalTables, ...flowMigrations.flatMap(([, tables]) => tables)].sort());
    assert.deepEqual(await retained(), before);
    const accepted = await history();
    assert.deepEqual(accepted.slice(0, start), originalHistory);
    assert.deepEqual(accepted.map(({ hash, created_at }) => [hash, created_at]),
      readMigrationFiles({ migrationsFolder: full }).map(({ hash, folderMillis }) => [hash, String(folderMillis)]));
    assert.equal((await owner.query(`SELECT can_request_replacement FROM ${grantTable} WHERE id=$1`, [grantId]))
      .rows[0].can_request_replacement, false);
    const mailColumns = addedPracticeMailColumns.join(',');
    assert.deepEqual(Object.values((await owner.query(`SELECT ${mailColumns} FROM mail_delivery WHERE id=$1`, [mailId])).rows[0]),
      [null, null, null, null, null]);
    await assert.rejects(owner.query('UPDATE mail_delivery SET case_return_version_id=$1 WHERE id=$2', [randomUUID(), mailId]),
      error => error.code === '23514' && error.constraint === 'mail_delivery_return_review_ck');

    await migrate(database, { migrationsFolder: full });
    assert.deepEqual(await retained(), before);
    assert.deepEqual(await history(), accepted);
    await assert.rejects(insertDocument(releaseVersion, {
      ...releaseCustody, key: `synthetic/quarantine/original/${releaseVersion}`,
    }), custodyViolation);
    await assert.rejects(insertDocument(releaseVersion, {
      ...releaseCustody, storeId: `s3-development-${'d'.repeat(64)}`,
    }), custodyViolation);
    assert.deepEqual((await insertDocument(releaseVersion, releaseCustody)).rows, [{ id: releaseVersion }]);

    const replacementBindingViolation = error => error.code === '23514'
      && error.constraint === 'mail_delivery_replacement_request_ck';
    await assert.rejects(owner.query('UPDATE mail_delivery SET case_replacement_request_id=$1 WHERE id=$2', [randomUUID(), mailId]),
      replacementBindingViolation);
    const replacementId = randomUUID();
    const insertReplacement = request => owner.query(`INSERT INTO mail_delivery
      (id,kind,source_id,tax_filing_case_id,case_replacement_request_id,requester_user_id,membership_revision,recipient_email,locale,origin)
      VALUES($1,'replacement-needed',$2,$3,$4,$5,1,'practice@example.invalid','en','https://example.invalid')
      RETURNING case_replacement_request_id, case_return_review_event_id`,
    [randomUUID(), randomUUID(), caseId, request, userId]);
    await assert.rejects(insertReplacement(null), replacementBindingViolation);
    assert.deepEqual((await insertReplacement(replacementId)).rows,
      [{ case_replacement_request_id: replacementId, case_return_review_event_id: null }]);

    const filingEventId = randomUUID(), filingClientGrantId = randomUUID();
    const insertFiling = (clientGrantId, reviewEventId = null) => owner.query(`INSERT INTO mail_delivery
      (id,kind,source_id,tax_filing_case_id,case_return_client_grant_id,case_return_review_event_id,
       requester_user_id,membership_revision,recipient_email,locale,origin)
      VALUES($1,'filing-update',$2,$3,$4,$5,$6,1,'practice@example.invalid','en','https://example.invalid')
      RETURNING source_id,case_return_client_grant_id,case_return_review_event_id,case_replacement_request_id`,
    [randomUUID(), filingEventId, caseId, clientGrantId, reviewEventId, userId]);
    const filingBindingViolation = error => error.code === '23514' && error.constraint === 'mail_delivery_return_review_ck';
    await assert.rejects(insertFiling(null), filingBindingViolation);
    await assert.rejects(insertFiling(filingClientGrantId, randomUUID()), filingBindingViolation);
    assert.deepEqual((await insertFiling(filingClientGrantId)).rows, [{ source_id: filingEventId,
      case_return_client_grant_id: filingClientGrantId, case_return_review_event_id: null, case_replacement_request_id: null }]);

    const fileRequestId = randomUUID();
    const insertDocumentRequest = (deliveryCaseId, deliveryTicketId, membershipRevision) => owner.query(`INSERT INTO mail_delivery
      (id,kind,source_id,tax_filing_case_id,ticket_id,requester_user_id,membership_revision,recipient_email,locale,origin)
      VALUES($1,'document-request',$2,$3,$4,$5,$6,'practice@example.invalid','en','https://example.invalid')
      RETURNING source_id, case_return_client_grant_id, case_replacement_request_id`,
    [randomUUID(), fileRequestId, deliveryCaseId, deliveryTicketId, userId, membershipRevision]);
    const requestDomainViolation = error => error.code === '23514' && error.constraint === 'mail_delivery_domain_ck';
    await assert.rejects(insertDocumentRequest(null, ticketId, null), requestDomainViolation);
    await assert.rejects(insertDocumentRequest(caseId, null, null), requestDomainViolation);
    assert.deepEqual((await insertDocumentRequest(caseId, null, 1)).rows,
      [{ source_id: fileRequestId, case_return_client_grant_id: null, case_replacement_request_id: null }]);

    const { renderQueueConstruction } = await import('@jambo-finance/mail/migrations');
    await owner.query(renderQueueConstruction());
    const web = 'fixture_practice_web', setup = 'fixture_practice_setup', mail = 'fixture_practice_mail', plain = 'fixture_practice_plain';
    for (const role of [web, setup, mail, plain]) await owner.query(`CREATE ROLE ${role} NOLOGIN NOINHERIT`);
    for (const statement of [
      ...buildNeonDocumentGrantStatements(web, 'web', {
        requestedPageReplacement: true, reviewedReturn: true, practiceAuthorization: true, practiceFiling: true,
        spouseIntakeInvitations: true, originalDocumentExport: true, originalDocumentExportCustody: true,
        fileRequests: true, manualFiling: true, preparationFees: true, preparationFeeEvidence: true,
      }),
      ...buildNeonDocumentGrantStatements(setup, 'operator', { requestedPageReplacement: true }),
      ...buildGeneralSupportMailGrantStatements(web, 'web'),
      ...buildGeneralSupportMailGrantStatements(mail, 'worker'),
    ]) await owner.query(statement);
    const privileges = async (role, table, column) => (await owner.query(`SELECT
      has_column_privilege($1,$2,$3,'SELECT') AS read, has_column_privilege($1,$2,$3,'INSERT') AS append,
      has_column_privilege($1,$2,$3,'UPDATE') AS edit, has_table_privilege($1,$2,'DELETE') AS remove,
      has_table_privilege($1,$2,'TRUNCATE') AS truncate,
      has_column_privilege($1,$2,$3,'SELECT WITH GRANT OPTION') AS delegate`, [role, `public.${table}`, column])).rows[0];
    const allowed = (read, append) => ({ read, append, edit: false, remove: false, truncate: false, delegate: false });
    for (const role of [web, setup, mail, plain]) {
      assert.deepEqual(await privileges(role, practiceSigningRequest, 'expected'), allowed(false, false));
    }
    for (const [table, column, append] of [
      ['tax_filing_case_intake_page_request', 'id', true], ['tax_filing_case_intake_page_response', 'id', true],
      ['tax_filing_case_reviewed_return_version', 'snapshot', true], ['tax_filing_case_reviewed_return_event', 'snapshot', true],
      ['tax_filing_case_reviewed_return_artifact', 'storage_locator', false], ['tax_filing_case_reviewed_return_grant', 'id', false],
      ['identity_review_subject', 'revision', false], ['identity_practice_signer_grant', 'id', false],
      ['identity_practice_authorization', 'expected', true], ['identity_practice_authorization_command', 'request_id', true],
      ['tax_filing_case_filing_practice_artifact', 'authorization_reference', false],
      ['tax_filing_case_filing_practice_grant', 'scope', false],
      ['tax_filing_case_filing_practice_event', 'recorded_at', true],
    ]) {
      assert.deepEqual(await privileges(web, table, column), allowed(true, append), table);
      assert.deepEqual(await privileges(mail, table, column), allowed(false, false), table);
      assert.deepEqual(await privileges(plain, table, column), allowed(false, false), table);
      if (table.startsWith('tax_filing_case_filing_practice_')) {
        assert.deepEqual(await privileges(setup, table, column), allowed(false, false), table);
      }
    }
    assert.deepEqual(await privileges(web, 'identity_review_evidence_version', 'id'), allowed(false, false));
    assert.deepEqual(await privileges(web, grantTable, 'can_request_replacement'), allowed(true, false));
    assert.deepEqual(await privileges(setup, grantTable, 'can_request_replacement'), allowed(true, true));
    for (const column of addedPracticeMailColumns) {
      assert.deepEqual(await privileges(web, 'mail_delivery', column), allowed(true, true), column);
      assert.deepEqual(await privileges(mail, 'mail_delivery', column), allowed(true, false), column);
      for (const role of [setup, plain]) {
        assert.deepEqual(await privileges(role, 'mail_delivery', column), allowed(false, false), column);
      }
    }
    for (const [table, editColumns] of [[spouseInvitation,
      ['accepted_by_user_id', 'accepted_at', 'revoked_by_user_id', 'revoked_at']], [spouseCommand, []]]) {
      const columns = (await owner.query(`SELECT column_name FROM information_schema.columns
        WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`, [table])).rows;
      assert.equal(columns.length, table === spouseInvitation ? 16 : 9);
      for (const { column_name: column } of columns) {
        assert.deepEqual(await privileges(web, table, column), { ...allowed(true, true), edit: editColumns.includes(column) });
        for (const other of [setup, mail, plain]) {
          assert.deepEqual(await privileges(other, table, column), allowed(false, false));
        }
      }
    }
    const exportGrantRead = ['id', 'tax_filing_case_id', 'version_id', 'user_id', 'membership_revision',
      'purpose', 'granted_at', 'expires_at', 'revoked_at'];
    for (const [table, count, read] of [
      [originalExportGrant, 12, exportGrantRead],
      [originalExportAuthorization, 11, []],
      [originalExportCustody, 8, exportCustodyRead],
    ]) {
      const columns = (await owner.query(`SELECT column_name FROM information_schema.columns
        WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`, [table])).rows;
      assert.equal(columns.length, count);
      for (const { column_name: column } of columns) {
        assert.deepEqual(await privileges(web, table, column),
          allowed(read.includes(column), table === originalExportAuthorization));
        for (const other of [setup, mail, plain]) {
          assert.deepEqual(await privileges(other, table, column), allowed(false, false));
        }
      }
    }
    for (const [table, count, systemColumn] of [[fileRequest, 11, 'created_at'], [fileRequestSlot, 7, 'version_id']]) {
      const columns = (await owner.query(`SELECT column_name FROM information_schema.columns
        WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`, [table])).rows;
      assert.equal(columns.length, count);
      for (const { column_name: column } of columns) {
        assert.deepEqual(await privileges(web, table, column), {
          ...allowed(true, column !== systemColumn), edit: table === fileRequestSlot && column === 'version_id',
        }, `${table}.${column}`);
        for (const role of [setup, mail, plain]) assert.deepEqual(await privileges(role, table, column), allowed(false, false));
      }
    }

    const [filingGrant, filingEvidence, filingEvent] = manualFiling;
    const [feeGrant, ...feeRecords] = preparationFees;
    const restrictedReads = new Map([
      [filingGrant, ['granted_by_user_id']], [feeGrant, ['granted_by_user_id']],
      [filingEvidence, ['source_sha256', 'custody_id', 'verified_by_user_id', 'reason_code', 'follow_up_user_id', 'due_at']],
      [preparationFeeEvidence, ['recorded_at', 'actor_user_id', 'actor_session_id', 'grant_id']],
    ]);
    for (const table of [...manualFiling, ...preparationFees, preparationFeeEvidence]) {
      const columns = (await owner.query(`SELECT column_name FROM information_schema.columns
        WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`, [table])).rows;
      assert.ok(columns.length > 0, table);
      for (const { column_name: column } of columns) {
        const canRead = !(restrictedReads.get(table) ?? []).includes(column);
        const canInsert = feeRecords.includes(table) || (table === filingEvent && column !== 'recorded_at');
        assert.deepEqual(await privileges(web, table, column), allowed(canRead, canInsert), `${table}.${column}`);
        for (const role of [setup, mail, plain]) {
          assert.deepEqual(await privileges(role, table, column), allowed(false, false), `${role}:${table}.${column}`);
        }
      }
    }
  });
});

describe('Document safety and preparation migration', () => {
  test('the additive migration preserves existing objects and records and is an exact repeatable no-op', { timeout: 120000 }, async () => {
    const fixture = await createFixture({ schema: 'empty' });
    try {
      const journal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
      const formNumbers = journal.entries[25];
      assert.equal(formNumbers.tag, '0025_preparation_w2_form_numbers');
      const added = journal.entries[23], decision = journal.entries[24];
      assert.equal(added.tag, '0023_tax_filing_document_safety_and_review');
      assert.equal(decision.tag, '0024_admin_preparation_self_review');
      const prior = journal.entries.slice(0, 23);
      assert.equal(prior.length, 23);
      async function stage(count, name) {
        const directory = path.join(fixture.directory, name);
        await mkdir(path.join(directory, 'meta'), { recursive: true });
        const entries = journal.entries.slice(0, count);
        await writeFile(path.join(directory, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
        for (const entry of entries) await copyFile(path.join(migrationsFolder, `${entry.tag}.sql`), path.join(directory, `${entry.tag}.sql`));
        return directory;
      }
      const prefix = await stage(23, 'document-migration-prefix');
      const documentStage = await stage(24, 'document-migration-through-0023');
      const decisionStage = await stage(25, 'document-migration-through-0024');
      const formsStage = await stage(26, 'document-migration-through-0025');
      const database = drizzle(fixture.pool);
      await migrate(database, { migrationsFolder: prefix });
      const userId = randomUUID(), backupUserId = randomUUID(), caseId = randomUUID();
      for (const id of [userId, backupUserId]) await fixture.pool.query(`INSERT INTO public."user" (id,name,email,email_verified)
        VALUES ($1,'Retained migration fixture',$2,true)`, [id, `${id}@example.invalid`]);
      await fixture.pool.query(`INSERT INTO tax_filing_case(id,tax_year,created_by_user_id,creation_request_id)
        VALUES($1,2026,$2,$3)`, [caseId, userId, randomUUID()]);
      const retainedUser = async () => (await fixture.pool.query(`SELECT xmin::text,ctid::text,to_jsonb(u) AS data
        FROM public."user" u WHERE id=ANY($1::text[]) ORDER BY id`, [[userId, backupUserId]])).rows;
      const retainedCase = async () => (await fixture.pool.query(`SELECT xmin::text,ctid::text,to_jsonb(c) AS data
        FROM tax_filing_case c WHERE id=$1`, [caseId])).rows;
      const retainedPreparation = async () => (await fixture.pool.query(`SELECT xmin::text,ctid::text,to_jsonb(p) AS data
        FROM tax_filing_preparation_case p WHERE case_id=$1`, [caseId])).rows;
      const catalog = async () => (await fixture.pool.query(`SELECT n.nspname AS schema,c.oid::text,c.relname,c.relowner::text,c.relacl::text,
        (SELECT jsonb_agg(jsonb_build_array(a.attnum,a.attname,a.atttypid,a.atttypmod,a.attnotnull,
          pg_get_expr(d.adbin,d.adrelid),d.oid::text) ORDER BY a.attnum) FROM pg_attribute a
          LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
          WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS columns,
        (SELECT jsonb_agg(jsonb_build_array(k.conname,pg_get_constraintdef(k.oid),k.oid::text) ORDER BY k.conname)
          FROM pg_constraint k WHERE k.conrelid=c.oid) AS constraints,
        (SELECT jsonb_agg(jsonb_build_array(i.indexrelid::text,pg_get_indexdef(i.indexrelid)) ORDER BY i.indexrelid)
          FROM pg_index i WHERE i.indrelid=c.oid) AS indexes
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname IN ('public','drizzle','application_jobs') AND c.relkind IN ('r','p','S')
        ORDER BY n.nspname,c.relname`)).rows;
      const history = async () => (await fixture.pool.query('SELECT id,hash,created_at FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
      const original = await catalog(), userBefore = await retainedUser(), caseBefore = await retainedCase();
      const historyBefore = await history();
      assert.equal(historyBefore.length, 23);
      // Apply0023 alone before0024 so its thirteen-table preservation proof stays independent.
      await migrate(database, { migrationsFolder: documentStage });
      const after = await catalog();
      assert.deepEqual(after.filter(row => original.some(before => before.oid === row.oid)), original);
      assert.deepEqual(await retainedUser(), userBefore);
      assert.deepEqual(await retainedCase(), caseBefore);
      const names = after.filter(row => !original.some(before => before.oid === row.oid)).map(row => row.relname);
      assert.equal(names.length, 13);
      assert.equal(names.filter(name => name.startsWith('tax_filing_case_document_')).length, 5);
      assert.equal(names.filter(name => name.startsWith('tax_filing_preparation_')).length, 8);
      const historyAfter = await history();
      assert.deepEqual(historyAfter.slice(0, -1), historyBefore);
      assert.equal(historyAfter.length, 24);
      const sqlText = await readFile(path.join(migrationsFolder, `${added.tag}.sql`));
      assert.equal(historyAfter.at(-1).hash, createHash('sha256').update(sqlText).digest('hex'));
      await migrate(database, { migrationsFolder: documentStage });
      assert.deepEqual(await catalog(), after);
      assert.deepEqual(await retainedUser(), userBefore);
      assert.deepEqual(await retainedCase(), caseBefore);
      assert.deepEqual(await history(), historyAfter);

      // This old delegated row needs only retained user/Case FKs, not a second
      // facts/assignment fixture. Case's native suite owns full reviewer eligibility.
      await fixture.pool.query(`INSERT INTO tax_filing_preparation_case(case_id,scope_key,consent_current,
        readiness_current,primary_approver_id,backup_approver_id,operations_user_id)
        VALUES($1,'retained-preparation-scope',true,true,$2,$3,$2)`, [caseId, userId, backupUserId]);
      const preparationBefore = await retainedPreparation();
      const beforeDecision = await catalog();
      await migrate(database, { migrationsFolder: decisionStage });
      const afterDecision = await catalog();
      const changed = new Map([
        ['tax_filing_preparation_case', { column: 'review_mode', default: "'delegated'::text", nullable: 'backup_approver_id',
          checks: ['preparation_case_distinct_approvers_ck'] }],
        ['tax_filing_preparation_fact_review', { column: 'eligibility_kind', default: "'enrolled-senior'::text", nullable: 'qualification_id',
          checks: ['preparation_fact_review_eligibility_ck'] }],
        ['tax_filing_preparation_action', { column: 'payload_hash', default: null, nullable: null,
          checks: ['preparation_action_operation_ck', 'preparation_action_payload_ck'] }],
      ]);
      assert.deepEqual(afterDecision.filter(row => row.schema !== 'public' || !changed.has(row.relname)),
        beforeDecision.filter(row => row.schema !== 'public' || !changed.has(row.relname)));
      for (const [name, expected] of changed) {
        const before = beforeDecision.find(row => row.schema === 'public' && row.relname === name);
        const current = afterDecision.find(row => row.schema === 'public' && row.relname === name);
        assert.ok(before && current);
        const { columns: oldColumns, constraints: oldChecks, ...oldIdentity } = before;
        const { columns, constraints, ...identity } = current;
        assert.deepEqual(identity, oldIdentity, 'Only the reviewed columns/checks may change, not table/index identities or ACLs');
        assert.deepEqual(columns.filter(row => row[1] !== expected.column), oldColumns.map(row => row[1] === expected.nullable
          ? row.map((value, index) => index === 4 ? false : value) : row));
        const addedColumns = columns.filter(row => row[1] === expected.column);
        assert.equal(addedColumns.length, 1);
        assert.equal(columns.length, oldColumns.length + 1);
        assert.equal(addedColumns[0][2], '25', 'Each addition has the catalog text OID');
        assert.equal(addedColumns[0][4], expected.column !== 'payload_hash');
        assert.equal(addedColumns[0][5], expected.default);
        // PostgreSQL 18 also records column NOT NULL declarations as named constraints.
        const namedNullability = oldChecks.some(([, definition]) => definition.startsWith('NOT NULL '));
        const removed = namedNullability && expected.nullable ? [name + '_' + expected.nullable + '_not_null'] : [];
        const added = namedNullability && addedColumns[0][4] ? [name + '_' + expected.column + '_not_null'] : [];
        const retained = oldChecks.filter(([key]) => !removed.includes(key));
        for (const key of added) assert.equal(constraints.find(row => row[0] === key)?.[1], 'NOT NULL ' + expected.column);
        assert.deepEqual(constraints.filter(([key]) => !expected.checks.includes(key) && !added.includes(key)),
          retained.filter(([key]) => !expected.checks.includes(key)));
        assert.deepEqual(constraints.map(row => row[0]).sort(),
          [...new Set([...retained.map(row => row[0]), ...expected.checks, ...added])].sort());
      }
      const preparationAfter = await retainedPreparation();
      assert.equal(preparationAfter[0].data.review_mode, 'delegated');
      assert.deepEqual(preparationAfter.map(({ data, ...row }) => ({ ...row,
        data: Object.fromEntries(Object.entries(data).filter(([name]) => name !== 'review_mode')) })), preparationBefore,
        'Adding the constant delegated default must preserve old scalar values, xmin and ctid');
      assert.deepEqual(await retainedUser(), userBefore);
      assert.deepEqual(await retainedCase(), caseBefore);
      const historyDecision = await history();
      assert.equal(historyDecision.length, 25);
      assert.deepEqual(historyDecision.slice(0, -1), historyAfter);
      const decisionSql = await readFile(path.join(migrationsFolder, `${decision.tag}.sql`));
      assert.equal(historyDecision.at(-1).hash, createHash('sha256').update(decisionSql).digest('hex'));
      const facts = afterDecision.find(row => row.relname === 'tax_filing_preparation_fact_review');
      const eligibility = facts.constraints.find(row => row[0] === 'preparation_fact_review_eligibility_ck')[1];
      assert.match(eligibility, /eligibility_kind.*'enrolled-senior'.*qualification_id.*IS NOT NULL.*OR.*eligibility_kind.*'admitted-admin'.*qualification_id.*IS NULL/s);
      const action = afterDecision.find(row => row.relname === 'tax_filing_preparation_action');
      assert.match(action.constraints.find(row => row[0] === 'preparation_action_operation_ck')[1], /admitFacts/);
      assert.match(action.constraints.find(row => row[0] === 'preparation_action_payload_ck')[1], /admitFacts.*payload_hash.*IS NOT NULL.*payload_hash.*\[0-9a-f\].*OR.*admitFacts.*payload_hash.*IS NULL/s);

      async function rollbackProbe(work) {
        const client = await fixture.pool.connect();
        try { await client.query('BEGIN'); await work(client); }
        finally { try { await client.query('ROLLBACK'); } finally { client.release(); } }
      }
      for (const input of [
        ['delegated', null, userId], ['delegated', userId, userId],
        ['admin-self-review', backupUserId, userId], ['admin-self-review', null, backupUserId],
      ]) await rollbackProbe(client => assert.rejects(client.query(`UPDATE tax_filing_preparation_case
        SET review_mode=$2,backup_approver_id=$3,operations_user_id=$4 WHERE case_id=$1`, [caseId, ...input]),
      error => error.code === '23514' && error.constraint === 'preparation_case_distinct_approvers_ck'));
      await rollbackProbe(async client => {
        const changed = await client.query(`UPDATE tax_filing_preparation_case SET review_mode='admin-self-review',
          backup_approver_id=NULL WHERE case_id=$1 RETURNING primary_approver_id,operations_user_id,backup_approver_id`, [caseId]);
        assert.equal(changed.rowCount, 1);
        assert.equal(changed.rows[0].primary_approver_id, changed.rows[0].operations_user_id);
        assert.equal(changed.rows[0].backup_approver_id, null);
      });
      assert.deepEqual(await retainedPreparation(), preparationAfter);
      await migrate(database, { migrationsFolder: decisionStage });
      assert.deepEqual(await catalog(), afterDecision);
      assert.deepEqual(await retainedPreparation(), preparationAfter);
      assert.deepEqual(await retainedUser(), userBefore);
      assert.deepEqual(await retainedCase(), caseBefore);
      assert.deepEqual(await history(), historyDecision);
      await migrate(database, { migrationsFolder: formsStage });
      const afterForms = await catalog();
      const widened = new Map([
        ['tax_filing_preparation_fact_review_grant', 'preparation_fact_grant_scope_ck'],
        ['tax_filing_preparation_fact_review', 'preparation_fact_review_scope_ck'],
      ]);
      const withoutFormChecks = rows => rows.map(row => ({ ...row,
        constraints: row.constraints?.filter(([name]) => name !== widened.get(row.relname)) ?? null }));
      assert.deepEqual(withoutFormChecks(afterForms), withoutFormChecks(afterDecision));
      for (const [table, name] of widened) {
        const definition = afterForms.find(row => row.relname === table).constraints.find(([check]) => check === name)[1];
        assert.match(definition, /form_number >= 1.*form_number <= 100/s);
        assert.match(definition, /person = 'primary'/);
      }
      const historyForms = await history();
      assert.equal(historyForms.length, 26);
      assert.deepEqual(historyForms.slice(0, -1), historyDecision);
      const formsSql = await readFile(path.join(migrationsFolder, formNumbers.tag + '.sql'));
      assert.equal(historyForms.at(-1).hash, createHash('sha256').update(formsSql).digest('hex'));
      await migrate(database, { migrationsFolder: formsStage });
      assert.deepEqual(await catalog(), afterForms);
      assert.deepEqual(await history(), historyForms);
      assert.deepEqual(await retainedPreparation(), preparationAfter);
      assert.deepEqual(await retainedUser(), userBefore);
      assert.deepEqual(await retainedCase(), caseBefore);
    } finally { await fixture.close(); }
  });
});

// Inspect only the explicitly named trusted schema modules. This does not import
// Staff/Auth/intake services, environment files or shared runtime WIP.
async function trustedSchemaSnapshot(names) {
  const compiled = new Map();
  for (const name of names) {
    const source = await readFile(path.join(app, 'src/database', `${name}.ts`), 'utf8');
    compiled.set(`./${name}`, typescript.transpileModule(source, {
      compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022 },
      fileName: `${name}.ts`,
    }).outputText);
  }
  const modules = new Map();
  function load(name) {
    if (modules.has(name)) return modules.get(name).exports;
    assert.ok(compiled.has(name), `Unexpected trusted schema import: ${name}`);
    const entry = { exports: {} }; modules.set(name, entry);
    new Function('require', 'module', 'exports', compiled.get(name))(specifier => {
      if (specifier.startsWith('.')) return load(specifier);
      assert.ok(['drizzle-orm', 'drizzle-orm/pg-core'].includes(specifier));
      return require(specifier);
    }, entry, entry.exports);
    return entry.exports;
  }
  // Drizzle persists snapshots as JSON, which omits optional undefined fields.
  return JSON.parse(JSON.stringify(generateDrizzleJson(Object.assign({}, ...names.map(name => load(`./${name}`))))));
}

async function workspaceSchemaTables() {
  const snapshot = await trustedSchemaSnapshot(['authentication', 'staff-workspace']);
  return Object.fromEntries(Object.entries(snapshot.tables).filter(([name]) => name.startsWith('public.staff_workspace_')));
}

test('real migration chain and restricted-role tax filing case flow', { timeout: 120000 }, async (t) => {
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
  const serverVersion = (await owner.query('SHOW server_version')).rows[0].server_version;
  assert.match(serverVersion, /^18\./, 'This registered-chain rehearsal requires existing PostgreSQL18 server tools.');
  t.diagnostic(`PostgreSQL ${serverVersion}; registered0000–0010 chain`);
  const activeJournal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
  // This historical acceptance keeps its exact0010 boundary as the active
  // application chain gains separately tested additive modules.
  const journal = { ...activeJournal, entries: activeJournal.entries.slice(0, 11) };
  assert.deepEqual(journal.entries.map((entry) => entry.tag), [
    '0000_authentication', '0001_authentication_evidence', '0002_authenticator_version',
    '0003_session_references', '0004_case_foundation', '0005_filing_request_names',
    '0006_tax_filing_case_names', '0007_passkey_credential_uniqueness', '0008_session_access_policy',
    '0009_staff_workspace', '0010_tax_filing_case_intake',
  ]);
  const intake = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0010_snapshot.json'), 'utf8'));
  const reviewedSql = await readFile(path.join(migrationsFolder, '0004_case_foundation.sql'), 'utf8');
  const statements = reviewedSql.split('--> statement-breakpoint').map((sql) => sql.trim()).filter(Boolean);
  await t.test('historical snapshots preserve Auth;0008 matches retained source;0009 adds only workspace', async () => {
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
    const semantic = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0006_snapshot.json'), 'utf8'));
    assert.equal(semantic.prevId, renamed.id);
    for (const table of authTables) assert.deepEqual(semantic.tables[`public.${table}`], renamed.tables[`public.${table}`]);
    const current = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0007_snapshot.json'), 'utf8'));
    assert.equal(current.prevId, semantic.id);
    assert.deepEqual(Object.keys(current.tables).sort(), Object.keys(semantic.tables).sort());
    for (const [name, table] of Object.entries(semantic.tables)) {
      if (name !== 'public.passkey') assert.deepEqual(current.tables[name], table);
    }
    const expectedPasskey = globalThis.structuredClone(semantic.tables['public.passkey']);
    delete expectedPasskey.indexes.passkey_credentialID_idx;
    expectedPasskey.uniqueConstraints.passkey_credential_id_unique = {
      name: 'passkey_credential_id_unique', nullsNotDistinct: false, columns: ['credential_id'],
    };
    assert.deepEqual(current.tables['public.passkey'], expectedPasskey);
    const policy = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0008_snapshot.json'), 'utf8'));
    assert.equal(policy.prevId, current.id);
    assert.equal(Object.keys(policy.tables).length, 15);
    for (const [name, table] of Object.entries(current.tables)) {
      if (name !== 'public.session') assert.deepEqual(policy.tables[name], table);
    }
    const addedColumns = Object.keys(policy.tables['public.session'].columns)
      .filter((name) => !Object.hasOwn(current.tables['public.session'].columns, name));
    assert.deepEqual(addedColumns.sort(), ['factor_authenticator_version', 'factor_passkey_id', 'factor_recovery_codes_version']);
    assert.ok(policy.tables['public.session'].checkConstraints.session_factor_binding_check);
    assert.ok(policy.tables['public.sign_in_policy'].checkConstraints.sign_in_policy_time_check);
    const sourceCore = await currentSchemaSnapshot();
    // Only the separately verified0010 audit extension differs at this historical
    // boundary. Normalize a generated snapshot, never immutable history/source.
    const currentActionCheck = sourceCore.tables['public.audit_event'].checkConstraints.audit_action_ck;
    const historicalActionCheck = policy.tables['public.audit_event'].checkConstraints.audit_action_ck;
    assert.deepEqual(currentActionCheck, intake.tables['public.audit_event'].checkConstraints.audit_action_ck);
    assert.deepEqual({ ...currentActionCheck, value: currentActionCheck.value.replace(", 'intake.created', 'intake.saved'", '') }, historicalActionCheck);
    sourceCore.tables['public.audit_event'].checkConstraints.audit_action_ck = globalThis.structuredClone(historicalActionCheck);
    assert.deepEqual(await generateMigration(policy, sourceCore), [], 'Saved0008 must match retained source apart from the explicitly verified0010 audit actions');
    const workspace = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0009_snapshot.json'), 'utf8'));
    assert.equal(workspace.prevId, policy.id);
    assert.equal(Object.keys(workspace.tables).length, 19);
    for (const [name, table] of Object.entries(policy.tables)) assert.deepEqual(workspace.tables[name], table, name);
    const added = Object.keys(workspace.tables).filter(name => !Object.hasOwn(policy.tables, name)).sort();
    assert.deepEqual(added, workspaceTables.map(name => `public.${name}`));
    assert.deepEqual(await workspaceSchemaTables(), Object.fromEntries(added.map(name => [name, workspace.tables[name]])),
      'Saved workspace table definitions must match the trusted schema source');
    const workspaceStatements = (await readFile(path.join(migrationsFolder, '0009_staff_workspace.sql'), 'utf8'))
      .split('--> statement-breakpoint').map(statement => statement.trim()).filter(Boolean);
    assert.equal(workspaceStatements.length, 19);
    assert.equal(workspaceStatements.filter(statement => statement.startsWith('CREATE TABLE')).length, 4);
    assert.equal(workspaceStatements.filter(statement => statement.startsWith('ALTER TABLE')).length, 7);
    assert.equal(workspaceStatements.filter(statement => /^CREATE (UNIQUE )?INDEX/.test(statement)).length, 8);
    assert.deepEqual(workspaceStatements, (await generateMigration(policy, workspace)).map(statement => statement.trim()));
    for (const statement of workspaceStatements) {
      const target = statement.match(/^(?:CREATE TABLE|ALTER TABLE) "([^"]+)"/)?.[1]
        ?? statement.match(/^CREATE (?:UNIQUE )?INDEX "[^"]+" ON "([^"]+)"/)?.[1];
      assert.ok(workspaceTables.includes(target), `Only new workspace tables may change: ${target}`);
      assert.match(statement, /^(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/);
      if (statement.startsWith('ALTER TABLE')) assert.match(statement, / ADD CONSTRAINT .+ FOREIGN KEY /);
    }
  });

  await t.test('0010 snapshot adds only two intake tables and two audit actions and matches trusted schema source', async () => {
    const workspace = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/0009_snapshot.json'), 'utf8'));
    assert.equal(intake.prevId, workspace.id);
    assert.notEqual(intake.id, workspace.id);
    assert.equal(Object.keys(intake.tables).length, 21);
    const beforeAction = workspace.tables['public.audit_event'].checkConstraints.audit_action_ck;
    const afterAction = intake.tables['public.audit_event'].checkConstraints.audit_action_ck;
    assert.doesNotMatch(beforeAction.value, /intake\.(created|saved)/);
    assert.deepEqual({ ...afterAction, value: afterAction.value.replace(", 'intake.created', 'intake.saved'", '') }, beforeAction);
    for (const [name, table] of Object.entries(workspace.tables)) {
      const expected = globalThis.structuredClone(table);
      if (name === 'public.audit_event') expected.checkConstraints.audit_action_ck = afterAction;
      assert.deepEqual(intake.tables[name], expected, name);
    }
    assert.deepEqual(Object.keys(intake.tables).filter(name => !Object.hasOwn(workspace.tables, name)).sort(),
      intakeTables.map(name => `public.${name}`));
    const intakeStatements = (await readFile(path.join(migrationsFolder, '0010_tax_filing_case_intake.sql'), 'utf8'))
      .split('--> statement-breakpoint').map(statement => statement.trim()).filter(Boolean);
    assert.equal(intakeStatements.length, 8);
    assert.equal(intakeStatements.filter(statement => statement.startsWith('CREATE TABLE')).length, 2);
    assert.equal(intakeStatements.filter(statement => /^CREATE (UNIQUE )?INDEX/.test(statement)).length, 1);
    assert.equal(intakeStatements.filter(statement => / ADD CONSTRAINT .+ FOREIGN KEY /.test(statement)).length, 3);
    assert.equal(intakeStatements.filter(statement => statement === 'ALTER TABLE "audit_event" DROP CONSTRAINT "audit_action_ck";').length, 1);
    assert.equal(intakeStatements.filter(statement => statement.startsWith('ALTER TABLE "audit_event" ADD CONSTRAINT "audit_action_ck" CHECK')).length, 1);
    assert.deepEqual(intakeStatements, (await generateMigration(workspace, intake)).map(statement => statement.trim()));
    for (const statement of intakeStatements) {
      if (statement.startsWith('ALTER TABLE "audit_event"')) continue;
      const target = statement.match(/^(?:CREATE TABLE|ALTER TABLE) "([^"]+)"/)?.[1]
        ?? statement.match(/^CREATE (?:UNIQUE )?INDEX "[^"]+" ON "([^"]+)"/)?.[1];
      assert.ok(intakeTables.includes(target), `Only new intake tables or the exact audit action check may change: ${target}`);
      assert.match(statement, /^(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/);
      if (statement.startsWith('ALTER TABLE')) assert.match(statement, / ADD CONSTRAINT .+ FOREIGN KEY /);
    }
    const source = await trustedSchemaSnapshot(['authentication', 'session-references', 'sign-in-policy',
      'staff-access', 'tax-filing-cases', 'tax-filing-case-messages', 'audit-events',
      'staff-workspace', 'tax-filing-case-intake']);
    assert.equal(Object.keys(source.tables).length, 21);
    assert.deepEqual(await generateMigration(intake, source), [], 'Saved0010 must reproduce the complete trusted current schema');
    const schemaConfiguration = await readFile(path.join(app, 'drizzle.config.ts'), 'utf8');
    for (const name of ['staff-workspace', 'tax-filing-case-intake']) {
      assert.ok(schemaConfiguration.includes(`'./src/database/${name}.ts'`));
    }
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
      statement_timeout: 10000, query_timeout: 15000, application_name: 'tax-filing-case-chain-fixture' };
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
  async function migrationPrefix(count) {
    const folder = path.join(fixture.directory, `migration-prefix-${count}`);
    await mkdir(path.join(folder, 'meta'), { recursive: true });
    await writeFile(path.join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, count) }));
    for (const entry of journal.entries.slice(0, count)) {
      await writeFile(path.join(folder, `${entry.tag}.sql`), await readFile(path.join(migrationsFolder, `${entry.tag}.sql`)));
    }
    return folder;
  }
  const authFolder = await migrationPrefix(4);
  const semanticFolder = await migrationPrefix(7);
  const passkeyFolder = await migrationPrefix(8);
  const policyFolder = await migrationPrefix(9);
  const workspaceFolder = await migrationPrefix(10);
  const intakeFolder = await migrationPrefix(11);
  async function authShape(tables = authTables) {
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
      WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname`, [tables])).rows;
  }
  let beforeAuth;
  let currentAuth;
  await t.test('0000–0003 apply as a distinct non-superuser migration owner', async () => {
    await migrate(migrationDatabase, { migrationsFolder: authFolder });
    beforeAuth = await authShape();
    assert.equal(beforeAuth.length, 8);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).rows[0].n, 4);
  });
  await t.test('0004–0006 preserve Auth; semantic schema and real journal match; rerun is a no-op', async () => {
    // Deliberately stop before0007 so its authorized Auth change cannot hide
    // a regression in the historical tax filing case migration boundary.
    await migrate(migrationDatabase, { migrationsFolder: semanticFolder });
    assert.deepEqual(await authShape(), beforeAuth);
    const expected = readMigrationFiles({ migrationsFolder: semanticFolder }).map((entry) => ({ hash: entry.hash, createdAt: String(entry.folderMillis) }));
    const actual = (await owner.query('SELECT hash, created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    assert.deepEqual(actual, expected);
    const tables = (await owner.query("SELECT tablename, tableowner FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
    assert.equal(tables.length, 14);
    assert.ok(tables.every((table) => table.tableowner === roles.migration));
    const renamedSql = await readFile(path.join(migrationsFolder, '0006_tax_filing_case_names.sql'), 'utf8');
    assert.equal(expected.at(-1).hash, createHash('sha256').update(renamedSql).digest('hex'));
    await migrate(migrationDatabase, { migrationsFolder: semanticFolder });
    assert.deepEqual((await owner.query('SELECT hash, created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows, actual);
  });
  await t.test('0007 installs only passkey credential uniqueness under the migration owner', async () => {
    await migrate(migrationDatabase, { migrationsFolder: passkeyFolder });
    const passkeyAuth = await authShape();
    assert.deepEqual(passkeyAuth.filter((table) => table.relname !== 'passkey'), beforeAuth.filter((table) => table.relname !== 'passkey'));
    const priorPasskey = beforeAuth.find((table) => table.relname === 'passkey');
    const currentPasskey = passkeyAuth.find((table) => table.relname === 'passkey');
    const oldIndex = 'CREATE INDEX "passkey_credentialID_idx" ON public.passkey USING btree (credential_id)';
    assert.ok(priorPasskey.indexes.includes(oldIndex));
    assert.deepEqual({
      ...currentPasskey, constraints: [...currentPasskey.constraints].sort(), indexes: [...currentPasskey.indexes].sort(),
    }, {
      ...priorPasskey, constraints: [...priorPasskey.constraints, 'UNIQUE (credential_id)'].sort(),
      indexes: [...priorPasskey.indexes.filter((index) => index !== oldIndex),
        'CREATE UNIQUE INDEX passkey_credential_id_unique ON public.passkey USING btree (credential_id)'].sort(),
    });
    const expected = readMigrationFiles({ migrationsFolder: passkeyFolder }).map((entry) => ({ hash: entry.hash, createdAt: String(entry.folderMillis) }));
    const actual = (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    assert.deepEqual(actual, expected);
    assert.equal(actual.length, 8);
    const reviewedPasskeySql = await readFile(path.join(migrationsFolder, '0007_passkey_credential_uniqueness.sql'), 'utf8');
    const passkeyStatements = reviewedPasskeySql.split('--> statement-breakpoint').map((statement) => statement.trim()).filter(Boolean);
    assert.deepEqual([...passkeyStatements].sort(), [
      'DROP INDEX "passkey_credentialID_idx";',
      'ALTER TABLE "passkey" ADD CONSTRAINT "passkey_credential_id_unique" UNIQUE("credential_id");',
    ].sort());
    assert.equal(expected.at(-1).hash, createHash('sha256').update(reviewedPasskeySql).digest('hex'));
    await migrate(migrationDatabase, { migrationsFolder: passkeyFolder });
    assert.deepEqual(await authShape(), passkeyAuth);
    assert.deepEqual((await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows, actual);
  });
  await t.test('0008 clears every unbound legacy proof without inventing policy or changing session identity', async () => {
    const legacyUserId = 'synthetic-pre-policy-user';
    const legacyMethods = [null, 'totp', 'passkey', 'recovery-code'];
    await migrationPool.query(`INSERT INTO "user"(id,name,email,email_verified)
      VALUES($1,'Synthetic legacy session owner','migration-legacy@example.invalid',true)`, [legacyUserId]);
    for (const [index, method] of legacyMethods.entries()) {
      await migrationPool.query(`INSERT INTO session(id,user_id,token,expires_at,created_at,updated_at,factor_method,factor_verified_at)
        VALUES($1,$2,$3,'2026-11-08T12:00:00.123456Z','2026-11-07T12:00:00.123456Z',
          '2026-11-07T12:00:00.123456Z',$4,CASE WHEN $4::text IS NULL THEN NULL ELSE '2026-11-07T12:00:01.123456Z'::timestamptz END)`,
      [`synthetic-legacy-session-${index}`, legacyUserId, `synthetic-legacy-token-${index}`, method]);
    }
    const before = (await migrationPool.query('SELECT to_jsonb(s) AS row FROM session s WHERE user_id=$1 ORDER BY id', [legacyUserId])).rows;
    const priorShape = await authShape();
    await migrate(migrationDatabase, { migrationsFolder: policyFolder });
    currentAuth = await authShape(currentAuthTables);
    assert.equal(currentAuth.length, 9);
    assert.deepEqual(currentAuth.filter((table) => !['session', 'sign_in_policy'].includes(table.relname)),
      priorShape.filter((table) => table.relname !== 'session'));
    const after = (await migrationPool.query('SELECT to_jsonb(s) AS row FROM session s WHERE user_id=$1 ORDER BY id', [legacyUserId])).rows;
    assert.deepEqual(after, before.map(({ row }) => ({ row: { ...row, factor_method: null, factor_verified_at: null,
      factor_authenticator_version: null, factor_recovery_codes_version: null, factor_passkey_id: null } })));
    assert.equal((await migrationPool.query('SELECT count(*)::int AS n FROM sign_in_policy')).rows[0].n, 0,
      'Migration must not manufacture sign-in groups, activity timestamps or fresh factor provenance');
    // The new constraint must reject both proof without provenance and a
    // provenance-only record that would otherwise pass a CHECK as SQL UNKNOWN.
    await assert.rejects(migrationPool.query(`UPDATE session SET factor_method='totp',factor_verified_at=clock_timestamp()
      WHERE id=$1`, ['synthetic-legacy-session-0']), (error) => error.code === '23514');
    await assert.rejects(migrationPool.query('UPDATE session SET factor_passkey_id=$1 WHERE id=$2',
      ['synthetic-passkey', 'synthetic-legacy-session-0']), (error) => error.code === '23514');
    await assert.rejects(migrationPool.query(`INSERT INTO sign_in_policy(sign_in_id,user_id,signed_in_at,
      absolute_expires_at,last_activity_at,revision) VALUES($1,$2,'2026-11-07T12:00:00Z',
        '2026-11-07T20:00:01Z','2026-11-07T12:00:00Z',$3)`, [randomUUID(), legacyUserId, randomUUID()]),
    (error) => error.code === '23514');
    const expected = readMigrationFiles({ migrationsFolder: policyFolder }).map((entry) => ({ hash: entry.hash, createdAt: String(entry.folderMillis) }));
    const history = (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    assert.equal(history.length, 9);
    assert.deepEqual(history, expected);
    const tables = (await owner.query("SELECT tablename,tableowner FROM pg_tables WHERE schemaname='public'")).rows;
    assert.equal(tables.length, 15);
    assert.ok(tables.every((table) => table.tableowner === roles.migration));
    await migrate(migrationDatabase, { migrationsFolder: policyFolder });
    assert.deepEqual((await migrationPool.query('SELECT to_jsonb(s) AS row FROM session s WHERE user_id=$1 ORDER BY id', [legacyUserId])).rows, after);
    assert.deepEqual(await authShape(currentAuthTables), currentAuth);
    assert.deepEqual((await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows, history);
    // Remove only this test's synthetic legacy owner before native sign-in
    // counting; the FK deletes its four native rows, never a shared database.
    await migrationPool.query('DELETE FROM "user" WHERE id=$1', [legacyUserId]);
  });

  await t.test('0009 preserves populated retained records and adds four empty tables with a no-op rerun', async () => {
    const userId = 'synthetic-workspace-upgrade-user';
    await migrationPool.query(`INSERT INTO "user"(id,name,email,email_verified)
      VALUES($1,'Synthetic workspace upgrade owner','workspace-upgrade@example.invalid',true)`, [userId]);
    try {
      await migrationPool.query(`INSERT INTO account(id,account_id,provider_id,user_id,password,updated_at)
        VALUES('synthetic-workspace-account',$1,'credential',$1,'SYNTHETIC-NOT-A-REAL-HASH',clock_timestamp())`, [userId]);
      await migrationPool.query(`INSERT INTO session(id,user_id,token,expires_at,updated_at)
        VALUES('synthetic-workspace-session',$1,'SYNTHETIC-NOT-A-REAL-TOKEN',
          clock_timestamp()+interval '1 hour',clock_timestamp())`, [userId]);
      const retained = (await owner.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows
        .map(row => row.tablename);
      assert.equal(retained.length, 15);
      async function retainedRows() {
        const rows = {};
        for (const table of retained) {
          assert.match(table, /^[a-z_]+$/);
          rows[table] = (await owner.query(`SELECT to_jsonb(t) AS row FROM public."${table}" t ORDER BY to_jsonb(t)::text`)).rows;
        }
        return rows;
      }
      const beforeRows = await retainedRows(), beforeShape = await authShape(currentAuthTables);
      const prefixHistory = (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
      assert.equal(prefixHistory.length, 9);
      await migrate(migrationDatabase, { migrationsFolder: workspaceFolder });
      assert.deepEqual(await retainedRows(), beforeRows);
      assert.deepEqual(await authShape(currentAuthTables), beforeShape);
      const history = (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
      assert.equal(history.length, 10);
      assert.deepEqual(history.slice(0, 9), prefixHistory);
      assert.deepEqual(history, readMigrationFiles({ migrationsFolder: workspaceFolder })
        .map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
      const tables = (await owner.query("SELECT tablename,tableowner FROM pg_tables WHERE schemaname='public'")).rows;
      assert.equal(tables.length, 19);
      assert.ok(tables.every(table => table.tableowner === roles.migration));
      assert.deepEqual(tables.map(table => table.tablename).filter(name => !retained.includes(name)).sort(), workspaceTables);
      for (const table of workspaceTables) {
        assert.equal((await migrationPool.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n, 0,
          'Schema migration must not create memberships, invitations, removals or events');
      }
      await migrate(migrationDatabase, { migrationsFolder: workspaceFolder });
      assert.deepEqual((await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows, history);
      assert.deepEqual(await retainedRows(), beforeRows);
      assert.deepEqual(await authShape(currentAuthTables), beforeShape);
    } finally {
      // Only this fixture's synthetic owner and its cascading native rows.
      await migrationPool.query('DELETE FROM "user" WHERE id=$1', [userId]);
    }
  });

  await t.test('0010 preserves populated retained records and adds only empty intake tables and audit actions with a no-op rerun', async () => {
    const userId = 'synthetic-intake-upgrade-user';
    await migrationPool.query(`INSERT INTO "user"(id,name,email,email_verified)
      VALUES($1,'Synthetic intake upgrade owner','intake-upgrade@example.invalid',true)`, [userId]);
    try {
      const retained = (await owner.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows
        .map(row => row.tablename);
      assert.equal(retained.length, 19);
      async function retainedRows() {
        const rows = {};
        for (const table of retained) {
          assert.match(table, /^[a-z_]+$/);
          rows[table] = (await owner.query(`SELECT to_jsonb(t) AS row FROM public."${table}" t ORDER BY to_jsonb(t)::text`)).rows;
        }
        return rows;
      }
      const actionCheck = async () => (await owner.query(`SELECT pg_get_constraintdef(oid) AS definition
        FROM pg_constraint WHERE conrelid='audit_event'::regclass AND conname='audit_action_ck'`)).rows[0].definition;
      const beforeRows = await retainedRows(), beforeShape = await authShape(retained), beforeAction = await actionCheck();
      const prefixHistory = (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
      assert.equal(prefixHistory.length, 10);
      await migrate(migrationDatabase, { migrationsFolder: intakeFolder });
      const afterShape = await authShape(retained), afterAction = await actionCheck();
      assert.doesNotMatch(beforeAction, /intake\.(created|saved)/);
      assert.match(afterAction, /intake\.created/);
      assert.match(afterAction, /intake\.saved/);
      for (const table of beforeShape) {
        const current = afterShape.find(value => value.relname === table.relname);
        if (table.relname !== 'audit_event') assert.deepEqual(current, table);
        else assert.deepEqual({ ...current, constraints: current.constraints.filter(value => value !== afterAction) },
          { ...table, constraints: table.constraints.filter(value => value !== beforeAction) });
      }
      assert.deepEqual(await retainedRows(), beforeRows);
      const history = (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
      assert.equal(history.length, 11);
      assert.deepEqual(history.slice(0, 10), prefixHistory);
      assert.deepEqual(history, readMigrationFiles({ migrationsFolder: intakeFolder })
        .map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
      const tables = (await owner.query("SELECT tablename,tableowner FROM pg_tables WHERE schemaname='public'")).rows;
      assert.equal(tables.length, 21);
      assert.ok(tables.every(table => table.tableowner === roles.migration));
      assert.deepEqual(tables.map(table => table.tablename).filter(name => !retained.includes(name)).sort(), intakeTables);
      for (const table of intakeTables) {
        assert.equal((await migrationPool.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n, 0,
          'Schema migration must not create intake answers or command receipts');
      }
      await migrate(migrationDatabase, { migrationsFolder: intakeFolder });
      assert.deepEqual((await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows, history);
      assert.deepEqual(await retainedRows(), beforeRows);
      assert.deepEqual(await authShape(retained), afterShape);
    } finally {
      await migrationPool.query('DELETE FROM "user" WHERE id=$1', [userId]);
    }
  });

  // Exercise the reviewed candidate on this fresh fixture role. Adding narrow
  // column grants over broad CRUD would not establish the effective boundary.
  for (const statement of buildNeonRuntimeGrantStatements(roles.runtime)) await owner.query(statement);
  await owner.query(`GRANT SELECT ON public.staff_workspace_membership TO "${roles.runtime}"`);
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
  await t.test('current native sign-in creates matching session references and policy groups atomically', async () => {
    const rows = (await owner.query(`SELECT s.id, r.native_session_id, r.user_id,
      encode(sha256(s.token::bytea), 'hex') = r.token_fingerprint AS fingerprint_matches,
      r.retain_until > s.expires_at AS retained FROM session s LEFT JOIN session_reference r ON r.native_session_id=s.id`)).rows;
    assert.equal(rows.length, 10);
    assert.ok(rows.every((row) => row.id === row.native_session_id && row.fingerprint_matches && row.retained));
    assert.equal((await owner.query(`SELECT count(*)::int AS n FROM session s
      JOIN session_reference r ON r.native_session_id=s.id AND r.user_id=s.user_id
      JOIN sign_in_policy p ON p.sign_in_id=r.sign_in_id AND p.user_id=s.user_id`)).rows[0].n, 10);
  });
  await t.test('a live native cookie with no policy row requires full sign-in and gains no resource access', async () => {
    const person = await runtime.seed();
    const before = await runtime.readSessionPolicyStatus(person.headers, 'client');
    assert.notEqual(before.reason, 'SESSION_POLICY_REQUIRED');
    assert.ok(before.signInId, 'Native sign-in creates its policy group even before factor setup');
    await owner.query(`DELETE FROM sign_in_policy WHERE sign_in_id=(
      SELECT sign_in_id FROM session_reference WHERE native_session_id=$1)`, [person.sessionId]);
    assert.deepEqual((await runtime.resolveCurrentSession(person.headers)).userId, person.userId);
    const status = await runtime.readSessionPolicyStatus(person.headers, 'client');
    assert.equal(status.state, 'reauthentication-required');
    assert.equal(status.reason, 'SESSION_POLICY_REQUIRED');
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
  async function newTaxFilingCase() {
    const created = await runtime.createTaxFilingCase(customer.headers, {
      taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
    });
    return created.taxFilingCase;
  }
  function assignment(row, person = staff) {
    return { taxFilingCaseId: row.id, staffUserId: person.userId, kind: 'primary', expectedTaxFilingCaseRevision: row.revision,
      requestId: randomUUID(), reason: 'Synthetic restricted-role assignment' };
  }
  function reply(row, grant) {
    return { taxFilingCaseId: row.id, grantId: grant.grantId, clientRequestId: randomUUID(), body: 'Synthetic restricted-role reply' };
  }
  async function denied(work, status = 403) {
    await assert.rejects(work, (error) => error.statusCode === status);
  }
  async function state(taxFilingCaseId) {
    return (await owner.query(`SELECT revision,last_message_number,
      (SELECT count(*)::int FROM tax_filing_case_message WHERE tax_filing_case_id=$1) AS messages,
      (SELECT count(*)::int FROM audit_event WHERE tax_filing_case_id=$1) AS audits
      FROM tax_filing_case WHERE id=$1`, [taxFilingCaseId])).rows[0];
  }
  const row = await newTaxFilingCase();
  let grant;
  let command;
  await t.test('SELECT-only staff eligibility cannot lock; UPDATE(updated_at) enables the actual service', async () => {
    await owner.query(`REVOKE UPDATE(updated_at) ON staff_access FROM ${roles.runtime}`);
    try {
      await denied(() => runtime.assignSupport(founder.headers, assignment(row)), 500);
      assert.deepEqual(await state(row.id), { revision: 1, last_message_number: '0', messages: 0, audits: 2 });
    } finally { await owner.query(`GRANT UPDATE(updated_at) ON staff_access TO ${roles.runtime}`); }
    grant = await runtime.assignSupport(founder.headers, assignment(row));
    assert.equal(grant.taxFilingCaseRevision, 2);
  });
  await t.test('restricted role runs assignment, reply, exact retry and authorized client history', async () => {
    command = reply(row, grant);
    const saved = await runtime.replyAsStaff(staff.headers, command);
    assert.deepEqual(await runtime.replyAsStaff(staff.headers, command), saved);
    await denied(() => runtime.replyAsStaff(staff.headers, { ...command, body: 'Changed retry' }), 409);
    const history = await runtime.readTaxFilingCaseConversation(customer.headers, { taxFilingCaseId: row.id });
    assert.equal(history.messages.length, 1);
    assert.equal(history.messages[0].body, command.body);
    assert.deepEqual(await state(row.id), { revision: 2, last_message_number: '1', messages: 1, audits: 4 });
  });
  await t.test('restricted role creates only an own draft and supports client reply retries', async () => {
    const input = { taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID() };
    const created = await runtime.createTaxFilingCase(customer.headers, input);
    assert.equal(created.taxFilingCase.workflowState, 'DRAFT');
    assert.deepEqual(created.access, { kind: 'client', membershipRevision: 1 });
    assert.deepEqual(await runtime.createTaxFilingCase(customer.headers, input), created);
    const command = { taxFilingCaseId: created.taxFilingCase.id, membershipRevision: 1,
      clientRequestId: randomUUID(), body: 'Synthetic client question' };
    const sent = await runtime.replyAsClient(customer.headers, command);
    assert.equal(sent.authorUserId, customer.userId);
    assert.deepEqual(await runtime.replyAsClient(customer.headers, command), sent);
    await denied(() => runtime.replyAsClient(stranger.headers, command));
    await denied(() => runtime.replyAsClient(founder.headers, command));
    assert.deepEqual(await state(created.taxFilingCase.id), { revision: 1, last_message_number: '1', messages: 1, audits: 3 });
  });
  await t.test('restricted role lists only its scope and refreshes independent workspace permissions', async () => {
    const before = await state(row.id);
    const clientList = await runtime.listTaxFilingCases(customer.headers);
    assert.equal(clientList.taxFilingCases.length, 2);
    assert.ok(clientList.taxFilingCases.some((item) => item.id === row.id));
    assert.deepEqual((await runtime.listTaxFilingCases(stranger.headers)).taxFilingCases, []);
    assert.deepEqual((await runtime.listTaxFilingCases(staff.headers, { scope: 'staff' })).taxFilingCases.map((item) => item.id), [row.id]);
    assert.equal((await runtime.listTaxFilingCases(founder.headers, { scope: 'manager' })).taxFilingCases.length, 2);
    await denied(() => runtime.listTaxFilingCases(customer.headers, { scope: 'manager' }));
    assert.deepEqual((await runtime.readTaxFilingCaseConversation(founder.headers, { taxFilingCaseId: row.id })).permissions,
      { manageSupport: true, staffReply: null, clientReply: null, pickSupportStaff: true });
    assert.deepEqual((await runtime.readTaxFilingCaseConversation(staff.headers, { taxFilingCaseId: row.id })).permissions,
      { manageSupport: false, staffReply: { grantId: grant.grantId }, clientReply: null, pickSupportStaff: false });
    assert.deepEqual((await runtime.readTaxFilingCaseConversation(customer.headers, { taxFilingCaseId: row.id })).permissions,
      { manageSupport: false, staffReply: null, clientReply: { membershipRevision: 1 } });
    assert.deepEqual(await state(row.id), before);
  });
  await t.test('missing membership INSERT privilege rolls back creation with no partial tax filing case or audit', async () => {
    const creationRequestId = randomUUID();
    const before = (await owner.query('SELECT count(*)::int AS n FROM audit_event')).rows[0].n;
    await owner.query(`REVOKE INSERT ON tax_filing_case_client_access FROM ${roles.runtime}`);
    try {
      await denied(() => runtime.createTaxFilingCase(customer.headers, {
        taxYear: 2026, serviceCode: 'individual_return', creationRequestId,
      }), 500);
    } finally { await owner.query(`GRANT INSERT ON tax_filing_case_client_access TO ${roles.runtime}`); }
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM tax_filing_case WHERE creation_request_id=$1', [creationRequestId])).rows[0].n, 0);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM audit_event')).rows[0].n, before);
  });
  await t.test('native session alone grants no tax filing case authority or assignment rights', async () => {
    await denied(() => runtime.readTaxFilingCaseConversation(stranger.headers, { taxFilingCaseId: row.id }));
    await denied(() => runtime.replyAsStaff(customer.headers, reply(row, grant)));
    const unrelated = await newTaxFilingCase();
    await denied(() => runtime.assignSupport(staff.headers, assignment(unrelated)));
  });

  const forbidden = [
    ['delete an identity', 'DELETE FROM "user" WHERE false'],
    ['delete a credential', 'DELETE FROM account WHERE false'],
    ['rewrite a credential', 'UPDATE account SET password=password WHERE false'],
    ['extend a native session', 'UPDATE session SET expires_at=expires_at WHERE false'],
    ['remove a factor', 'DELETE FROM two_factor WHERE false'],
    ['remove a passkey', 'DELETE FROM passkey WHERE false'],
    ['rename a passkey', 'UPDATE passkey SET name=name WHERE false'],
    ['rewrite a challenge', 'UPDATE verification SET value=value WHERE false'],
    ['rewrite a retained session reference', 'UPDATE session_reference SET user_id=user_id WHERE false'],
    ['delete a retained session reference', 'DELETE FROM session_reference WHERE false'],
    ['reset a sign-in start', 'UPDATE sign_in_policy SET signed_in_at=signed_in_at WHERE false'],
    ['extend a sign-in deadline', 'UPDATE sign_in_policy SET absolute_expires_at=absolute_expires_at WHERE false'],
    ['delete a sign-in policy', 'DELETE FROM sign_in_policy WHERE false'],
    ['promote staff', 'UPDATE staff_access SET can_manage_support=true'],
    ['change eligibility', "UPDATE staff_access SET status='suspended'"],
    ['reset eligibility generation', 'UPDATE staff_access SET revision=revision+1'],
    ['insert a manager', `INSERT INTO staff_access(user_id,status,can_handle_support,can_manage_support) VALUES('synthetic-outsider','active',true,true)`],
    ['delete eligibility', 'DELETE FROM staff_access'],
    ['truncate eligibility', 'TRUNCATE staff_access'],
    ['edit client membership', 'UPDATE tax_filing_case_client_access SET revision=revision+1'],
    ['truncate client membership', 'TRUNCATE tax_filing_case_client_access'],
    ['delete client membership', 'DELETE FROM tax_filing_case_client_access'],
    ['change filing identity', 'UPDATE tax_filing_case SET tax_year=2025'],
    ['change filing workflow', "UPDATE tax_filing_case SET workflow_state='COMPLETED'"],
    ['change tax filing case creator', "UPDATE tax_filing_case SET created_by_user_id='synthetic-outsider'"],
    ['delete a tax filing case', 'DELETE FROM tax_filing_case'],
    ['rewrite grant identity', "UPDATE tax_filing_case_support_grant SET staff_user_id='synthetic-outsider'"],
    ['rewrite grant generation', 'UPDATE tax_filing_case_support_grant SET staff_revision=99'],
    ['delete grant history', 'DELETE FROM tax_filing_case_support_grant'],
    ['rewrite messages', "UPDATE tax_filing_case_message SET body='Tampered'"],
    ['delete messages', 'DELETE FROM tax_filing_case_message'],
    ['truncate messages', 'TRUNCATE tax_filing_case_message'],
    ['rewrite audit', "UPDATE audit_event SET action='tax_filing_case.created'"],
    ['delete audit', 'DELETE FROM audit_event'],
    ['truncate audit', 'TRUNCATE audit_event'],
    ['read migration history', 'SELECT * FROM drizzle.__drizzle_migrations'],
    ['rewrite migration history', 'DELETE FROM drizzle.__drizzle_migrations'],
    ['create public objects', 'CREATE TABLE public.forbidden_runtime_table(id int)'],
    ['alter retained schema', 'ALTER TABLE tax_filing_case_message ADD COLUMN forbidden int'],
    ['switch to migration owner', `SET ROLE ${roles.migration}`],
    ['switch to provisioning operator', `SET ROLE ${roles.operator}`],
  ];
  for (const [name, sql] of forbidden) await t.test(`database denies runtime ability to ${name}`, async () => {
    // An independent statement keeps each expected permission error out of a transaction.
    await assert.rejects(web.query(sql), (error) => error.code === '42501');
  });
  await t.test('effective relation and column privileges match the shared candidate without table-level UPDATE', async () => {
    const membershipRights = (await web.query(`SELECT
      has_table_privilege(current_user,'public.staff_workspace_membership','SELECT') AS can_select,
      has_any_column_privilege(current_user,'public.staff_workspace_membership','INSERT') AS can_insert,
      has_any_column_privilege(current_user,'public.staff_workspace_membership','UPDATE') AS can_update,
      has_table_privilege(current_user,'public.staff_workspace_membership','DELETE') AS can_delete`)).rows[0];
    assert.deepEqual(membershipRights, { can_select: true, can_insert: false, can_update: false, can_delete: false });
    for (const row of getNeonRuntimeProfile().tables) {
      const relation = `${row.schema}.${row.table}`;
      const actual = (await web.query(`SELECT has_table_privilege(current_user,$1,'SELECT') AS "select",
        has_table_privilege(current_user,$1,'INSERT') AS "insert",
        has_table_privilege(current_user,$1,'UPDATE') AS "update",
        has_table_privilege(current_user,$1,'DELETE') AS "delete"`, [relation])).rows[0];
      assert.deepEqual(actual, { select: true, insert: row.insert, update: false, delete: row.delete }, relation);
      const columns = (await web.query(`SELECT a.attname FROM pg_attribute a
        WHERE a.attrelid=to_regclass($1) AND a.attnum>0 AND NOT a.attisdropped
        AND has_column_privilege(current_user,a.attrelid,a.attnum,'UPDATE') ORDER BY a.attname`, [relation])).rows;
      assert.deepEqual(columns.map(column => column.attname), [...row.update].sort(), relation);
    }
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
  await t.test('tax filing case writes roll back if the restricted runtime cannot save the audit', async () => {
    const before = await state(row.id);
    await owner.query(`REVOKE INSERT ON audit_event FROM ${roles.runtime}`);
    try { await denied(() => runtime.replyAsStaff(staff.headers, reply(row, grant)), 500); }
    finally { await owner.query(`GRANT INSERT ON audit_event TO ${roles.runtime}`); }
    assert.deepEqual(await state(row.id), before);
  });
  await t.test('founder revocation rejects old grant and its formerly successful retry', async () => {
    await runtime.revokeSupport(founder.headers, { taxFilingCaseId: row.id, grantId: grant.grantId,
      expectedTaxFilingCaseRevision: grant.taxFilingCaseRevision, requestId: randomUUID(), reason: 'Synthetic revoke' });
    const before = await state(row.id);
    await denied(() => runtime.replyAsStaff(staff.headers, command));
    await denied(() => runtime.readTaxFilingCaseConversation(staff.headers, { taxFilingCaseId: row.id }));
    assert.equal((await runtime.readTaxFilingCaseConversation(customer.headers, { taxFilingCaseId: row.id })).messages.length, 1);
    assert.deepEqual(await state(row.id), before);
  });
  await t.test('suspension and revision changes invalidate old grants without altering history', async () => {
    const next = await newTaxFilingCase();
    const assigned = await runtime.assignSupport(founder.headers, assignment(next));
    await owner.query("UPDATE staff_access SET status='suspended',revision=revision+1 WHERE user_id=$1", [staff.userId]);
    await denied(() => runtime.replyAsStaff(staff.headers, reply(next, assigned)));
    await owner.query("UPDATE staff_access SET status='active',revision=revision+1 WHERE user_id=$1", [staff.userId]);
    await denied(() => runtime.replyAsStaff(staff.headers, reply(next, assigned)));
    assert.equal((await state(next.id)).messages, 0);
  });
  for (const method of ['sign-out', 'revoke-session', 'revoke-sessions', 'revoke-other-sessions']) {
    await t.test(`native ${method} removes subsequent tax filing case read/reply access`, async () => {
      const person = await runtime.seed();
      await owner.query("INSERT INTO staff_access(user_id,status,can_handle_support) VALUES($1,'active',true)", [person.userId]);
      const next = await newTaxFilingCase();
      const assigned = await runtime.assignSupport(founder.headers, assignment(next, person));
      await runtime.replyAsStaff(person.headers, reply(next, assigned));
      const before = await state(next.id);
      assert.equal((await runtime.native(method, person)).status, 200);
      await denied(() => runtime.replyAsStaff(person.headers, reply(next, assigned)), 401);
      await denied(() => runtime.readTaxFilingCaseConversation(person.headers, { taxFilingCaseId: next.id }), 401);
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
  await t.test('the eleven-entry historical prefix retains the original nine and ten prefixes and0008 Auth shape', async () => {
    const expected = readMigrationFiles({ migrationsFolder: intakeFolder }).map((entry) => ({ hash: entry.hash, createdAt: String(entry.folderMillis) }));
    const history = (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    assert.equal(history.length, 11);
    assert.deepEqual(history, expected);
    assert.deepEqual(history.slice(0, 9), readMigrationFiles({ migrationsFolder: policyFolder })
      .map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
    assert.deepEqual(history.slice(0, 10), readMigrationFiles({ migrationsFolder: workspaceFolder })
      .map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
    assert.deepEqual(await authShape(currentAuthTables), currentAuth);
  });
});

describe('Case schema', () => {
  test('browser-tax filing case schema in a disposable PostgreSQL cluster', { timeout: 120000 }, async (t) => {
    const fixture = await createFixture();
    t.after(() => fixture.close());
    const { pool } = fixture;
    t.diagnostic(`Private socket fixture: ${fixture.directory}; ${fixture.statementCount} in-memory DDL statements`);

    // These identifiers and values are synthetic; no application account is read.
    const founder = 'fixture-founder';
    const agent = 'fixture-agent';
    const secondAgent = 'fixture-second-agent';
    const versionedAgent = 'fixture-versioned-agent';
    const client = 'fixture-client';
    const otherClient = 'fixture-other-client';

    function identifier(value) {
      assert.match(value, /^[a-z_]+$/);
      return `"${value}"`;
    }
    async function insert(table, fields) {
      const columns = Object.keys(fields);
      const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
      const result = await pool.query(
        `INSERT INTO ${identifier(table)} (${columns.map(identifier).join(', ')}) VALUES (${placeholders}) RETURNING *`,
        Object.values(fields),
      );
      return result.rows[0];
    }
    function newTaxFilingCase(fields = {}) {
      return insert('tax_filing_case', {
        tax_year: 2026, created_by_user_id: client,
        creation_request_id: randomUUID(), ...fields,
      });
    }
    function membership(taxFilingCaseId, fields = {}) {
      return insert('tax_filing_case_client_access', {
        tax_filing_case_id: taxFilingCaseId, user_id: client, granted_by_user_id: founder, ...fields,
      });
    }
    function grant(taxFilingCaseId, fields = {}) {
      return insert('tax_filing_case_support_grant', {
        tax_filing_case_id: taxFilingCaseId, staff_user_id: agent, staff_revision: 1,
        kind: 'primary', granted_by_user_id: founder,
        grant_reason: 'Synthetic assignment', ...fields,
      });
    }
    function message(taxFilingCaseId, fields = {}) {
      return insert('tax_filing_case_message', {
        tax_filing_case_id: taxFilingCaseId, message_number: 1, author_user_id: agent,
        client_request_id: randomUUID(), body: 'Synthetic reply', ...fields,
      });
    }
    function audit(fields = {}) {
      return insert('audit_event', {
        actor_kind: 'user', actor_user_id: founder,
        actor_session_id: 'fixture-session-correlation',
        action: 'tax_filing_case.created', request_id: randomUUID(), ...fields,
      });
    }
    async function rejected(operation, code, constraint) {
      await assert.rejects(operation, (error) => {
        assert.equal(error.code, code, error.message);
        if (constraint) assert.equal(error.constraint, constraint, error.message);
        return true;
      });
    }
    async function effectiveGrant(taxFilingCaseId, userId) {
      const result = await pool.query(`
      SELECT g.id FROM tax_filing_case_support_grant g
      JOIN staff_access s ON s.user_id = g.staff_user_id
      WHERE g.tax_filing_case_id = $1 AND g.staff_user_id = $2 AND g.revoked_at IS NULL
        AND s.status = 'active' AND s.can_handle_support
        AND g.staff_revision = s.revision
    `, [taxFilingCaseId, userId]);
      return result.rows;
    }

    for (const user of [founder, agent, secondAgent, versionedAgent, client, otherClient]) {
      await insert('user', { id: user, name: user, email: `${user}@example.invalid` });
    }
    for (const user of [founder, agent, secondAgent, versionedAgent]) {
      await insert('staff_access', {
        user_id: user, status: 'active', can_handle_support: true,
        can_manage_support: user === founder,
      });
    }

    await t.test('staff eligibility defaults closed and rejects malformed capability states', async () => {
      const row = await insert('staff_access', { user_id: otherClient });
      assert.equal(row.status, 'suspended');
      assert.equal(row.can_handle_support, false);
      assert.equal(row.can_manage_support, false);
      assert.equal(row.revision, 1);
      await rejected(() => insert('staff_access', { user_id: 'missing-user' }), '23503');
      for (const [fields, constraint] of [
        [{ status: 'unknown' }, 'staff_status_ck'],
        [{ revision: 0 }, 'staff_revision_ck'],
        [{ can_manage_support: true }, 'staff_manager_handler_ck'],
      ]) {
        const entries = Object.entries(fields);
        await rejected(() => pool.query(`UPDATE staff_access SET ${entries.map(([key], i) => `${identifier(key)} = $${i + 1}`).join(', ')} WHERE user_id = $${entries.length + 1}`,
          [...entries.map(([, value]) => value), otherClient]), '23514', constraint);
      }
    });

    await t.test('tax filing case creation retries are unique without restricting a client to one tax filing case', async () => {
      const row = await newTaxFilingCase();
      assert.equal(row.workflow_state, 'DRAFT');
      assert.equal(row.last_message_number, '0');
      await rejected(() => newTaxFilingCase({ creation_request_id: row.creation_request_id }), '23505', 'tax_filing_case_creation_request_uq');
      const additional = await newTaxFilingCase();
      assert.notEqual(row.id, additional.id);
      await newTaxFilingCase({ created_by_user_id: otherClient, creation_request_id: row.creation_request_id });
    });

    await t.test('tax filing case year, service, workflow, revision and counter checks run in PostgreSQL', async () => {
      for (const [fields, constraint] of [
        [{ tax_year: 1899 }, 'tax_filing_case_tax_year_ck'],
        [{ tax_year: 10000 }, 'tax_filing_case_tax_year_ck'],
        [{ service_code: 'business_return' }, 'tax_filing_case_service_ck'],
        [{ workflow_state: 'FILED' }, 'tax_filing_case_state_ck'],
        [{ revision: 0 }, 'tax_filing_case_revision_ck'],
        [{ last_message_number: -1 }, 'tax_filing_case_message_number_ck'],
      ]) await rejected(() => newTaxFilingCase(fields), '23514', constraint);
      await rejected(() => newTaxFilingCase({ created_by_user_id: 'missing-user' }), '23503');
      await rejected(() => newTaxFilingCase({ creation_request_id: null }), '23502');
      // Every proposed workflow state is accepted by the actual SQL CHECK.
      for (const state of [
        'DRAFT', 'COLLECTING_DOCUMENTS', 'READY_FOR_STAFF', 'STAFF_REVIEW',
        'CLIENT_ACTION_REQUIRED', 'READY_FOR_MANUAL_PREP', 'PREP_IN_PROGRESS',
        'QA_REVIEW', 'AWAITING_SIGNATURE', 'READY_FOR_ERO_RELEASE',
        'FILING_MONITORING', 'COMPLETED', 'CANCELLED', 'OUT_OF_SCOPE',
      ]) await newTaxFilingCase({ workflow_state: state });
    });

    await t.test('client membership is unique per tax filing case and user, with valid references', async () => {
      const row = await newTaxFilingCase();
      await membership(row.id);
      await rejected(() => membership(row.id), '23505', 'tax_filing_case_client_pk');
      await membership(row.id, { user_id: otherClient });
      await rejected(() => membership(randomUUID()), '23503');
      await rejected(() => membership(row.id, { user_id: 'missing-user' }), '23503');
      await rejected(() => membership(row.id, { user_id: agent, revision: 0 }), '23514', 'tax_filing_case_client_revision_ck');
    });

    await t.test('client revocation requires actor, time and a bounded reason together', async () => {
      for (const fields of [
        { revoked_at: new Date() },
        { revoked_by_user_id: founder },
        { revocation_reason: 'Only a reason' },
        { revoked_at: '2026-01-01T00:00:00Z', revoked_by_user_id: founder, revocation_reason: 'Earlier than grant' },
        { revoked_at: '2027-01-01T00:00:00Z', revoked_by_user_id: founder, revocation_reason: ' \t\n' },
        { revoked_at: '2027-01-01T00:00:00Z', revoked_by_user_id: founder, revocation_reason: 'x'.repeat(1025) },
      ]) {
        const row = await newTaxFilingCase();
        await rejected(() => membership(row.id, { granted_at: '2026-06-01T00:00:00Z', ...fields }), '23514', 'tax_filing_case_client_revocation_ck');
      }
      const row = await newTaxFilingCase();
      await membership(row.id, {
        granted_at: '2026-06-01T00:00:00Z', revoked_at: '2026-06-02T00:00:00Z',
        revoked_by_user_id: founder, revocation_reason: 'x'.repeat(1024), revision: 2,
      });
      const result = await pool.query('SELECT * FROM tax_filing_case_client_access WHERE tax_filing_case_id = $1 AND revoked_at IS NULL', [row.id]);
      assert.equal(result.rowCount, 0);
    });

    await t.test('support assignment requires a staff record and bounded grant metadata', async () => {
      const row = await newTaxFilingCase();
      await rejected(() => grant(row.id, { staff_user_id: client }), '23503');
      for (const [fields, constraint] of [
        [{ kind: 'observer' }, 'support_kind_ck'],
        [{ staff_revision: 0 }, 'support_staff_revision_ck'],
        [{ grant_reason: ' \t\n' }, 'support_grant_reason_ck'],
        [{ grant_reason: 'x'.repeat(1025) }, 'support_grant_reason_ck'],
      ]) await rejected(() => grant(row.id, fields), '23514', constraint);
      await grant(row.id, { grant_reason: 'x'.repeat(1024) });
    });

    await t.test('one unrevoked assignee row per user and one unrevoked primary per tax filing case', async () => {
      const row = await newTaxFilingCase();
      await grant(row.id);
      await rejected(() => grant(row.id, { kind: 'escalation' }), '23505', 'support_unrevoked_user_uq');
      await rejected(() => grant(row.id, { staff_user_id: secondAgent }), '23505', 'support_unrevoked_primary_uq');
      await grant(row.id, { staff_user_id: secondAgent, kind: 'escalation' });
    });

    await t.test('simultaneous primary inserts cannot both claim the tax filing case', async () => {
      const row = await newTaxFilingCase();
      const outcomes = await Promise.allSettled([
        grant(row.id), grant(row.id, { staff_user_id: secondAgent }),
      ]);
      assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
      const failure = outcomes.find((result) => result.status === 'rejected');
      assert.equal(failure.reason.code, '23505');
      assert.equal(failure.reason.constraint, 'support_unrevoked_primary_uq');
    });

    await t.test('support revocation preserves history and frees the assignment slot', async () => {
      const row = await newTaxFilingCase();
      const original = await grant(row.id);
      for (const fields of [
        { revoked_at: new Date() },
        { revoked_by_user_id: founder },
        { revocation_reason: 'Only a reason' },
        { revoked_at: '1900-01-01T00:00:00Z', revoked_by_user_id: founder, revocation_reason: 'Earlier' },
        { revoked_at: new Date(), revoked_by_user_id: founder, revocation_reason: '\t\n' },
        { revoked_at: new Date(), revoked_by_user_id: founder, revocation_reason: 'x'.repeat(1025) },
      ]) {
        const entries = Object.entries(fields);
        await rejected(() => pool.query(`UPDATE tax_filing_case_support_grant SET ${entries.map(([key], i) => `${identifier(key)} = $${i + 1}`).join(', ')} WHERE id = $${entries.length + 1}`,
          [...entries.map(([, value]) => value), original.id]), '23514', 'support_revocation_ck');
      }
      await pool.query(`UPDATE tax_filing_case_support_grant SET revoked_at = clock_timestamp(),
      revoked_by_user_id = $1, revocation_reason = 'Reassigned' WHERE id = $2`, [founder, original.id]);
      const replacement = await grant(row.id);
      assert.notEqual(replacement.id, original.id);
      const history = await pool.query('SELECT * FROM tax_filing_case_support_grant WHERE tax_filing_case_id = $1', [row.id]);
      assert.equal(history.rowCount, 2);
      assert.equal(history.rows.filter((item) => item.revoked_at === null).length, 1);
    });

    await t.test('suspension and reactivation do not revive an older eligibility generation', async () => {
      const row = await newTaxFilingCase();
      const original = await grant(row.id, { staff_user_id: versionedAgent });
      assert.equal((await effectiveGrant(row.id, versionedAgent)).length, 1);
      await pool.query("UPDATE staff_access SET status = 'suspended', revision = revision + 1 WHERE user_id = $1", [versionedAgent]);
      assert.equal((await effectiveGrant(row.id, versionedAgent)).length, 0);
      await pool.query("UPDATE staff_access SET status = 'active', revision = revision + 1 WHERE user_id = $1", [versionedAgent]);
      assert.equal((await effectiveGrant(row.id, versionedAgent)).length, 0);
      // A stale grant still occupies the unrevoked primary slot until explicitly revoked.
      await rejected(() => grant(row.id, { staff_user_id: secondAgent }), '23505', 'support_unrevoked_primary_uq');
      await pool.query(`UPDATE tax_filing_case_support_grant SET revoked_at = clock_timestamp(),
      revoked_by_user_id = $1, revocation_reason = 'Fresh approval required' WHERE id = $2`, [founder, original.id]);
      const current = await grant(row.id, { staff_user_id: versionedAgent, staff_revision: 3 });
      assert.deepEqual(await effectiveGrant(row.id, versionedAgent), [{ id: current.id }]);
    });

    await t.test('message ordering and client retry keys have independent uniqueness', async () => {
      const row = await newTaxFilingCase();
      const original = await message(row.id);
      await rejected(() => message(row.id), '23505', 'message_tax_filing_case_number_uq');
      await rejected(() => message(row.id, { message_number: 2, client_request_id: original.client_request_id }), '23505', 'message_request_uq');
      await message(row.id, { message_number: 2, author_user_id: client, client_request_id: original.client_request_id });
      await message((await newTaxFilingCase()).id, { client_request_id: original.client_request_id });
      await rejected(() => message(row.id, { message_number: 0 }), '23514', 'message_number_ck');
      await rejected(() => message(randomUUID()), '23503');
      await rejected(() => message(row.id, { message_number: 3, author_user_id: 'missing-user' }), '23503');
    });

    await t.test('message body limits count UTF-8 bytes and reject blank content', async () => {
      for (const body of ['', ' \t\n', 'x'.repeat(32769), 'é'.repeat(16385)]) {
        await rejected(() => messageForBody(body), '23514', 'message_body_ck');
      }
      async function messageForBody(body) { return message((await newTaxFilingCase()).id, { body }); }
      const ascii = await messageForBody('x'.repeat(32768));
      const unicode = await messageForBody('é'.repeat(16384));
      assert.equal(Buffer.byteLength(ascii.body), 32768);
      assert.equal(Buffer.byteLength(unicode.body), 32768);
    });

    await t.test('bigint counters remain exact beyond JavaScript safe integers', async () => {
      const sequence = '9007199254740993';
      const row = await newTaxFilingCase({ last_message_number: sequence });
      const reply = await message(row.id, { message_number: sequence });
      assert.equal(row.last_message_number, sequence);
      assert.equal(reply.message_number, sequence);
    });

    await t.test('audit actors distinguish current-user operations from explicit bootstrap', async () => {
      await audit();
      await audit({ actor_kind: 'bootstrap', actor_user_id: null, actor_session_id: null,
        subject_user_id: founder, action: 'staff.bootstrap' });
      for (const fields of [
        { actor_user_id: null }, { actor_session_id: null }, { action: 'staff.bootstrap' },
        { actor_kind: 'bootstrap', action: 'staff.bootstrap', subject_user_id: founder },
        { actor_kind: 'bootstrap', actor_user_id: null, actor_session_id: null, action: 'staff.bootstrap' },
      ]) await rejected(() => audit(fields), '23514', 'audit_actor_ck');
      await rejected(() => audit({ actor_kind: 'robot' }), '23514');
      await rejected(() => audit({ action: 'arbitrary.action' }), '23514', 'audit_action_ck');
    });

    await t.test('typed audit change columns reject malformed revisions, statuses and sequence values', async () => {
      for (const [fields, constraint] of [
        [{ previous_revision: 0 }, 'audit_previous_revision_ck'],
        [{ revision: -1 }, 'audit_revision_ck'],
        [{ staff_status: 'deleted' }, 'audit_staff_status_ck'],
        [{ grant_kind: 'observer' }, 'audit_grant_kind_ck'],
        [{ message_number: 0 }, 'audit_message_number_ck'],
      ]) await rejected(() => audit(fields), '23514', constraint);
      await rejected(() => audit({ can_handle_support: 'not-a-boolean' }), '22P02');
      await audit({ previous_revision: 1, revision: 2, staff_status: 'active',
        can_handle_support: true, can_manage_support: false, grant_kind: 'escalation', message_number: 1 });
      const columns = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'audit_event'");
      assert.equal(columns.rows.some((row) => ['changes', 'metadata'].includes(row.column_name)), false);
    });

    await t.test('deleting an Auth session preserves its audit correlation', async () => {
      const sessionId = 'fixture-deleted-session';
      await insert('session', { id: sessionId, token: 'synthetic-unused-token', user_id: founder,
        expires_at: '2027-01-01T00:00:00Z', updated_at: new Date() });
      const event = await audit({ actor_session_id: sessionId });
      await pool.query('DELETE FROM session WHERE id = $1', [sessionId]);
      const retained = await pool.query('SELECT actor_session_id FROM audit_event WHERE id = $1', [event.id]);
      assert.equal(retained.rows[0].actor_session_id, sessionId);
      // This checks retention, not session revocation authorization or race handling.
    });

    await t.test('tax filing case foreign keys restrict deletion and inbox indexes remain partial', async () => {
      const constraints = await pool.query(`SELECT c.confdeltype FROM pg_constraint c
      JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE n.nspname = 'public' AND c.contype = 'f' AND r.relname = ANY($1::text[])`, [taxFilingCaseTables]);
      assert.ok(constraints.rowCount > 0);
      assert.ok(constraints.rows.every((row) => row.confdeltype === 'r'));
      await rejected(() => pool.query('DELETE FROM "user" WHERE id = $1', [client]), '23503');
      const row = await newTaxFilingCase();
      await message(row.id);
      await rejected(() => pool.query('DELETE FROM tax_filing_case WHERE id = $1', [row.id]), '23503');
      const indexes = await pool.query(`SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = ANY($1::text[])`, [[
        'tax_filing_case_client_inbox_ix', 'support_staff_inbox_ix',
        'support_unrevoked_user_uq', 'support_unrevoked_primary_uq',
      ]]);
      assert.equal(indexes.rowCount, 4);
      assert.ok(indexes.rows.every((item) => /WHERE/.test(item.indexdef) && /revoked_at IS NULL/.test(item.indexdef)));
    });

  });
});

describe('Case migration history', () => {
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
});

describe('Staff migration command', () => {
  const app = fileURLToPath(new URL('../../', import.meta.url)), repo = path.resolve(app, '../..');
  const requireApp = createRequire(path.join(app, 'package.json'));
  const { Client } = requireApp('pg'), { drizzle } = requireApp('drizzle-orm/node-postgres');
  const { migrate } = requireApp('drizzle-orm/node-postgres/migrator');
  const script = path.join(app, 'scripts/migrate-staff-workspace.mjs');
  const reviewPath = 'apps/web/scripts/staff-workspace-0009-review.json';
  const configPath = 'apps/web/drizzle.config.ts';
  const journalPath = 'apps/web/migrations/meta/_journal.json';
  const reviewedConfig = new URL('./fixtures/staff-workspace-0009/drizzle.config.txt', import.meta.url);
  const role = 'fixture_workspace_command_migrator', outsider = 'fixture_workspace_command_outsider';
  const lock = 'jambo.neon.development.release.v1';
  const tables = ['staff_workspace_membership', 'staff_workspace_invitation', 'staff_workspace_admin_removal', 'staff_workspace_event'];

  async function setup(t) {
    const fixture = await createFixture({ schema: 'empty' }), { pool } = fixture;
    t.after(async () => { await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' }); });
    await pool.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
    await pool.query(`CREATE ROLE ${outsider} NOLOGIN`);
    await pool.query(`GRANT CONNECT,CREATE ON DATABASE postgres TO ${role}`);
    await pool.query(`GRANT USAGE,CREATE ON SCHEMA public TO ${role}`);
    async function client() {
      const value = new Client({ host: fixture.directory, port: pool.options.port, user: role, database: 'postgres',
        password: () => '', ssl: false, connectionTimeoutMillis: 5000, query_timeout: 10000 });
      await value.connect(); return value;
    }
    const journal = JSON.parse(await readFile(path.join(repo, journalPath), 'utf8'));
    const review = JSON.parse(await readFile(path.join(repo, reviewPath), 'utf8'));
    const prefix = path.join(fixture.directory, 'prefix'); await mkdir(path.join(prefix, 'meta'), { recursive: true });
    await writeFile(path.join(prefix, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 9) }));
    for (const entry of journal.entries.slice(0, 9)) await copyFile(path.join(app, 'migrations', entry.tag + '.sql'), path.join(prefix, entry.tag + '.sql'));
    const baseline = await client();
    try { await migrate(drizzle({ client: baseline }), { migrationsFolder: prefix }); }
    finally { await baseline.end(); }
    await pool.query(`INSERT INTO public."user"(id,name,email,email_verified) VALUES('retained-client','Synthetic client','retained@example.invalid',true)`);
    async function history() { return (await pool.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY created_at,id')).rows; }
    async function workspaceCount() { return (await pool.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=ANY($1::text[])`, [tables])).rows[0].n; }
    async function reviewedCopy(name) {
      const root = path.join(fixture.directory, name);
      const files = [reviewPath, ...Object.keys(review.sourceHashes).filter(file => file !== configPath && file !== journalPath)];
      for (const file of files) { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await copyFile(path.join(repo, file), path.join(root, file)); }
      await copyFile(reviewedConfig, path.join(root, configPath));
      await writeFile(path.join(root, journalPath), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 10) }, null, 2));
      return root;
    }
    const user = (await pool.query('SELECT to_jsonb(u) AS row FROM public."user" u')).rows;
    const reviewedRoot = await reviewedCopy('reviewed-0009');
    return { ...fixture, client, history, workspaceCount, reviewedCopy, reviewedRoot, retainedUser: user };
  }
  function observe(client) {
    const statements = [], original = client.query.bind(client);
    client.query = (...args) => { statements.push(typeof args[0] === 'string' ? args[0] : args[0].text); return original(...args); };
    return statements;
  }
  function noDdl(statements) { assert.ok(statements.every(sql => !/^\s*(CREATE|ALTER|INSERT|UPDATE|DELETE|GRANT|REVOKE|DROP|TRUNCATE)\b/i.test(sql))); }

  test('walkthrough no-argument/help modes never connect and invalid CLI overrides are rejected', () => {
    for (const args of [[], ['--help']]) {
      const output = execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', env: {}, timeout: 10000 });
      assert.match(output, /With no arguments, the command makes no connection/);
    }
    assert.throws(() => execFileSync(process.execPath, [script, '--apply', '--root', '/tmp/foreign'],
      { encoding: 'utf8', env: {}, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] }), error => {
      assert.match(error.stderr, /WORKSPACE_MIGRATION_INVALID_ARGUMENTS/); assert.doesNotMatch(error.stderr, /password|secret|neon\.tech/); return true;
    });
  });

  test('owner migration command is preview-first and applies only the frozen reviewed0009', { timeout: 120000 }, async t => {
    const fixture = await setup(t), before = await fixture.history();
    await t.test('preview does no DDL, retains exact9prefix and closes the supplied connection', async () => {
      const client = await fixture.client(), statements = observe(client);
      const result = await migrateWorkspace(client, { root: fixture.reviewedRoot });
      assert.equal(result.mode, 'preview'); assert.equal(result.writesPerformed, false); noDdl(statements);
      assert.ok(statements.some(sql => sql === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'));
      assert.deepEqual(await fixture.history(), before); assert.equal(await fixture.workspaceCount(), 0);
      await assert.rejects(client.query('SELECT 1'), /closed|not queryable/i);
    });
    await t.test('unreviewed global and public-schema default table grants refuse before migration', async () => {
      for (const scope of ['', ' IN SCHEMA public']) {
        await fixture.pool.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${role}${scope} GRANT SELECT ON TABLES TO ${outsider}`);
        try {
          const client = await fixture.client(), statements = observe(client);
          await assert.rejects(migrateWorkspace(client, { mode: 'apply', root: fixture.reviewedRoot }), error => error.code === 'DEFAULT_PRIVILEGES_NOT_CONFIRMED' && !error.migrationMayHaveApplied);
          noDdl(statements); assert.equal(await fixture.workspaceCount(), 0);
        } finally { await fixture.pool.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${role}${scope} REVOKE SELECT ON TABLES FROM ${outsider}`); }
      }
    });
    await t.test('existing migration lease refuses without DDL or an unbounded wait', async () => {
      const holder = await fixture.client();
      try {
        await holder.query('SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended($1,0))', [lock]);
        const client = await fixture.client(), statements = observe(client);
        await assert.rejects(migrateWorkspace(client, { mode: 'apply', root: fixture.reviewedRoot }), error => error.code === 'MIGRATION_BUSY'); noDdl(statements);
      } finally { await holder.end(); }
    });
    await t.test('changed SQL, review plan or journal refuses before database work', async () => {
      for (const kind of ['checksum', 'review', 'later']) {
        const root = await fixture.reviewedCopy(kind);
        const file = path.join(root, kind === 'checksum' ? 'apps/web/migrations/0009_staff_workspace.sql'
          : kind === 'review' ? reviewPath : journalPath);
        await writeFile(file, (await readFile(file, 'utf8')) + (kind === 'checksum' ? '\n-- changed\n' : '\n '));
        if (kind === 'later') {
          const journal = JSON.parse(await readFile(file, 'utf8')); journal.entries.push({ ...journal.entries.at(-1), idx: 10, tag: '0010_unreviewed', when: journal.entries.at(-1).when + 1 });
          await writeFile(file, JSON.stringify(journal));
        }
        const client = await fixture.client(), statements = observe(client);
        await assert.rejects(migrateWorkspace(client, { mode: 'apply', root }), error => error.code === 'SOURCE_NOT_CONFIRMED'); assert.deepEqual(statements, []);
      }
    });
    await t.test('partial existing workspace schema refuses without automatic repair', async () => {
      await fixture.pool.query('CREATE TABLE public.staff_workspace_membership(dummy int)');
      try {
        const client = await fixture.client(), statements = observe(client);
        await assert.rejects(migrateWorkspace(client, { mode: 'apply', root: fixture.reviewedRoot }), error => error.code === 'PRECHECK_NOT_CONFIRMED'); noDdl(statements);
      } finally { await fixture.pool.query('DROP TABLE public.staff_workspace_membership'); }
    });
    await t.test('apply uses the maintained transaction once and preserves identity with no grants', async () => {
      const root = await fixture.reviewedCopy('apply');
      await writeFile(path.join(root, 'apps/web/migrations/0010_unreviewed.sql'), 'CREATE TABLE public.must_not_exist(id int);');
      const client = await fixture.client(), statements = observe(client), result = await migrateWorkspace(client, { mode: 'apply', root });
      assert.equal(result.historyMatches0009, true); assert.equal(result.noNewNonOwnerGrants, true); assert.equal(result.accountsChanged, false);
      assert.equal(await fixture.workspaceCount(), 4); assert.equal((await fixture.history()).length, 10);
      assert.deepEqual((await fixture.history()).slice(0, 9), before);
      assert.deepEqual((await fixture.pool.query('SELECT to_jsonb(u) AS row FROM public."user" u')).rows, fixture.retainedUser);
      assert.equal((await fixture.pool.query("SELECT to_regclass('public.must_not_exist') AS name")).rows[0].name, null);
      assert.equal(statements.filter(sql => /^begin$/i.test(sql.trim())).length, 1, 'No outer transaction around Drizzle');
      assert.equal(statements.filter(sql => /^commit$/i.test(sql.trim())).length, 1);
      assert.ok(statements.every(sql => !/^\s*(GRANT|REVOKE|CREATE ROLE|ALTER ROLE|INSERT INTO public\."user")/i.test(sql)));
      assert.ok(statements.indexOf('SET search_path TO public') < statements.findIndex(sql => /^CREATE TABLE/.test(sql.trim())));
      await assert.rejects(migrateWorkspace(await fixture.client(), { mode: 'apply', root }), error => error.code === 'PRECHECK_NOT_CONFIRMED' && !error.migrationMayHaveApplied);
    });
  });

  test('lost COMMIT response is explicitly unconfirmed and triggers no inspection, retry or repair', { timeout: 120000 }, async t => {
    const fixture = await setup(t), client = await fixture.client(), original = client.query.bind(client), statements = [];
    let committed = false;
    client.query = async (...args) => {
      const sql = typeof args[0] === 'string' ? args[0] : args[0].text; statements.push(sql);
      const value = await original(...args);
      if (/^commit$/i.test(sql.trim())) { committed = true; throw new Error('Synthetic lost response with private driver text'); }
      return value;
    };
    await assert.rejects(migrateWorkspace(client, { mode: 'apply', root: fixture.reviewedRoot }), error => {
      assert.equal(error.code, 'APPLY_NOT_CONFIRMED'); assert.equal(error.migrationMayHaveApplied, true);
      assert.doesNotMatch(error.message, /private driver/); return true;
    });
    assert.equal(committed, true); assert.equal(await fixture.workspaceCount(), 4); assert.equal((await fixture.history()).length, 10);
    const afterCommit = statements.slice(statements.findIndex(sql => /^commit$/i.test(sql.trim())) + 1);
    assert.ok(afterCommit.every(sql => /^rollback$/i.test(sql.trim()) || sql.includes('pg_advisory_unlock')));
    assert.ok(statements.every(sql => !/^\s*(DROP|TRUNCATE|GRANT|REVOKE)\b/i.test(sql)));
  });
});

describe('Staff workspace upgrade', () => {
  const app = fileURLToPath(new URL('../../', import.meta.url));
  const require = createRequire(path.join(app, 'package.json'));
  const { Client } = require('pg');
  const { drizzle } = require('drizzle-orm/node-postgres');
  const { migrate } = require('drizzle-orm/node-postgres/migrator');
  const { readMigrationFiles } = require('drizzle-orm/migrator');
  const migrationsFolder = path.join(app, 'migrations');
  const workspaceMigrationTags = ['0000_authentication', '0001_authentication_evidence', '0002_authenticator_version',
    '0003_session_references', '0004_case_foundation', '0005_filing_request_names',
    '0006_tax_filing_case_names', '0007_passkey_credential_uniqueness', '0008_session_access_policy', '0009_staff_workspace'];
  const runtimeRole = 'fixture_workspace_web';
  const founderRole = 'jambo_founder_operator';
  const operatorRole = 'fixture_workspace_operator';
  const previewRole = 'fixture_workspace_preview';

  test('operator grant plan rejects unsafe role identifiers and misspelled preview options', () => {
    for (const role of ['web; GRANT ALL', '"web"', '', 'a'.repeat(64), null]) {
      assert.throws(() => buildWorkspaceOperatorGrantStatements(role), /INVALID_WORKSPACE_OPERATOR_ROLE/);
    }
    for (const options of [null, [], { preview: true }, { previewOnly: 'true' }]) {
      assert.throws(() => buildWorkspaceOperatorGrantStatements(operatorRole, options), /INVALID_WORKSPACE_OPERATOR_OPTIONS/);
    }
  });

  test('saved workspace upgrade and single-initial Admin preserve the existing client identity', { timeout: 120000 }, async t => {
    const fixture = await createFixture({ schema: 'empty' });
    const { pool } = fixture;
    const clients = new Set();
    t.after(async () => {
      try { await Promise.allSettled([...clients].map(client => client.end())); }
      finally { await fixture.close(); }
    });
    const journal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
    assert.deepEqual(journal.entries.slice(0, 10).map(entry => entry.tag), workspaceMigrationTags);
    assert.ok(journal.entries.slice(0, 10).every((entry, index) => entry.idx === index
      && Number.isSafeInteger(entry.when) && entry.when > 0
      && (index === 0 || entry.when > journal.entries[index - 1].when)));
    async function migrationPrefix(count) {
      const prefix = { ...journal, entries: journal.entries.slice(0, count) };
      const folder = path.join(fixture.directory, `migration-prefix-${count}`);
      await mkdir(path.join(folder, 'meta'), { recursive: true });
      await writeFile(path.join(folder, 'meta/_journal.json'), JSON.stringify(prefix));
      for (const entry of prefix.entries) await writeFile(path.join(folder, `${entry.tag}.sql`),
        await readFile(path.join(migrationsFolder, `${entry.tag}.sql`)));
      return folder;
    }
    const baselineFolder = await migrationPrefix(9);
    const workspaceFolder = await migrationPrefix(10);
    const expectedHistory = readMigrationFiles({ migrationsFolder: workspaceFolder })
      .map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) }));
    assert.equal(expectedHistory.length, 10);
    assert.equal(expectedHistory[9].hash, createHash('sha256')
      .update(await readFile(path.join(migrationsFolder, '0009_staff_workspace.sql'))).digest('hex'));
    assert.equal(expectedHistory[9].createdAt, String(journal.entries[9].when));
    const database = drizzle({ client: pool });
    await migrate(database, { migrationsFolder: baselineFolder });
    const authenticator = randomUUID(), recovery = randomUUID(), caseId = randomUUID();
    await pool.query(`INSERT INTO "user"(id,name,email,email_verified,two_factor_enabled,
    authenticator_version,recovery_codes_version,recovery_codes_acknowledged_version)
    VALUES ('single-founder','Synthetic client and founder','one@example.invalid',true,true,$1,$2,$2),
      ('untouched-founder','Synthetic other founder','two@example.invalid',false,false,NULL,NULL,NULL)`, [authenticator, recovery]);
    await pool.query(`INSERT INTO account(id,account_id,provider_id,user_id,password,updated_at)
    VALUES ('retained-credential','single-founder','credential','single-founder','SYNTHETIC-NOT-A-REAL-HASH',now())`);
    await pool.query(`INSERT INTO session(id,user_id,token,expires_at,updated_at)
    VALUES ('retained-native-session','single-founder','SYNTHETIC-NOT-A-REAL-TOKEN',now()+interval '1 hour',now())`);
    await pool.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
    VALUES ('retained-factor','single-founder','SYNTHETIC-NOT-A-REAL-SECRET','SYNTHETIC-NOT-REAL-CODES',true)`);
    await pool.query(`INSERT INTO tax_filing_case(id,tax_year,created_by_user_id,creation_request_id)
    VALUES ($1,2026,'single-founder',$2)`, [caseId, randomUUID()]);
    await pool.query(`INSERT INTO tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id)
    VALUES ($1,'single-founder','single-founder')`, [caseId]);

    async function retainedIdentity() {
      const result = {};
      for (const table of ['user', 'account', 'session', 'two_factor', 'tax_filing_case', 'tax_filing_case_client_access']) {
        result[table] = (await pool.query(`SELECT to_jsonb(t) AS row FROM public."${table}" t ORDER BY to_jsonb(t)::text`)).rows;
      }
      return result;
    }
    const before = await retainedIdentity();
    const beforeHistory = (await pool.query('SELECT * FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    assert.equal(beforeHistory.length, 9);
    assert.deepEqual(beforeHistory.map(entry => ({ hash: entry.hash, createdAt: String(entry.created_at) })),
      expectedHistory.slice(0, 9));
    await t.test('the maintained migrator adds only the saved workspace migration and retains populated records', async () => {
      await migrate(database, { migrationsFolder: workspaceFolder });
      const history = (await pool.query('SELECT * FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
      assert.equal(history.length, 10);
      assert.deepEqual(history.slice(0, 9), beforeHistory);
      assert.deepEqual(history.map(entry => ({ hash: entry.hash, createdAt: String(entry.created_at) })), expectedHistory);
      assert.deepEqual(await retainedIdentity(), before);
      await migrate(database, { migrationsFolder: workspaceFolder });
      assert.deepEqual((await pool.query('SELECT * FROM drizzle.__drizzle_migrations ORDER BY id')).rows, history);
    });
    await pool.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    for (const role of [runtimeRole, founderRole, operatorRole, previewRole]) {
      await pool.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    }
    for (const sql of buildNeonRuntimeGrantStatements(runtimeRole, { staffWorkspace: true })) await pool.query(sql);
    for (const sql of operatorGrantStatements(founderRole)) await pool.query(sql);
    // Existing release grants public USAGE to the founder operator separately.
    await pool.query(`GRANT USAGE ON SCHEMA public TO "${founderRole}"`);
    for (const sql of buildWorkspaceOperatorGrantStatements(operatorRole)) await pool.query(sql);
    for (const sql of buildWorkspaceOperatorGrantStatements(previewRole, { previewOnly: true })) await pool.query(sql);

    async function as(role, work) {
      const client = new Client({ host: fixture.directory, port: 59438, database: 'postgres', user: role,
        password: () => '', ssl: false, connectionTimeoutMillis: 5000, query_timeout: 10000 });
      clients.add(client);
      try { await client.connect(); return await work(client); }
      finally { await client.end(); clients.delete(client); }
    }
    async function manifest(role, inspector, requestId = randomUUID()) {
      const inspected = await as(role, inspector);
      return { version: 2, stage: 'single-initial', requestId, founderUserId: 'single-founder', target: {
        host: fixture.directory, port: 59438, transport: 'unix', database: 'postgres', role, ...inspected,
      } };
    }
    await t.test('only the explicitly selected existing account gains founder evidence and Admin membership', async () => {
      const founderManifest = await manifest(founderRole, inspectProvisioningTarget);
      await as(founderRole, client => provisionFounders(client, founderManifest, { mode: 'apply' }));
      const input = await manifest(operatorRole, inspectWorkspaceProvisioningTarget);
      await as(operatorRole, async client => {
        assert.equal((await provisionWorkspaceAdmins(client, input)).status, 'ready');
        assert.equal((await provisionWorkspaceAdmins(client, input, { mode: 'apply' })).status, 'provisioned');
        assert.equal((await provisionWorkspaceAdmins(client, input, { mode: 'apply' })).status, 'already_provisioned');
      });
      assert.deepEqual((await pool.query('SELECT user_id,role,state,revision FROM staff_workspace_membership ORDER BY user_id')).rows,
        [{ user_id: 'single-founder', role: 'admin', state: 'active', revision: 1 }]);
      assert.deepEqual((await pool.query('SELECT user_id,status,can_handle_support,can_manage_support FROM staff_access ORDER BY user_id')).rows,
        [{ user_id: 'single-founder', status: 'active', can_handle_support: true, can_manage_support: true }]);
      const evidence = (await pool.query(`SELECT subject_user_id FROM audit_event WHERE action='staff.bootstrap'`)).rows;
      assert.deepEqual(evidence, [{ subject_user_id: 'single-founder' }]);
      const events = (await pool.query('SELECT actor_kind,operator_role,target_user_id FROM staff_workspace_event')).rows;
      assert.deepEqual(events, [{ actor_kind: 'operator', operator_role: operatorRole, target_user_id: 'single-founder' }]);
      assert.deepEqual(await retainedIdentity(), before);
    });
    await t.test('runtime cannot appoint Admins, forge operator events or change management eligibility', async () => {
      await as(runtimeRole, async client => {
        for (const sql of [
          `UPDATE staff_workspace_membership SET role='staff' WHERE user_id='single-founder'`,
          `INSERT INTO staff_workspace_membership(user_id,role,state) VALUES('untouched-founder','admin','active')`,
          `UPDATE staff_access SET can_manage_support=false WHERE user_id='single-founder'`,
          `UPDATE staff_workspace_event SET operator_role='forged'`,
          `DELETE FROM staff_workspace_membership WHERE user_id='single-founder'`,
        ]) await assert.rejects(() => client.query(sql), error => error.code === '42501');
      });
      await as(previewRole, async client => {
        await assert.rejects(() => client.query(`INSERT INTO staff_workspace_membership(user_id,state) VALUES('untouched-founder','active')`),
          error => error.code === '42501');
      });
      for (const role of [previewRole, operatorRole]) await as(role, async client => {
        for (const sql of ['SELECT secret FROM two_factor', 'SELECT backup_codes FROM two_factor', 'SELECT password FROM account']) {
          await assert.rejects(() => client.query(sql), error => error.code === '42501');
        }
      });
      assert.deepEqual(await retainedIdentity(), before);
    });
  });
});

describe('Support and mail migrations', () => {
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
  const noticeTags = ['0015_general_support_queue_notice', '0016_general_support_claim_requests',
    '0017_general_support_staff_notices'];
  const caseNoticeTag = '0018_case_support_queue_notice';
  const caseNoticeChecks = ['mail_delivery_kind_ck', 'mail_delivery_domain_ck', 'mail_delivery_recipient_ck'];
  const caseColumns = ['case_message_id', 'case_payload_hash', 'membership_revision', 'tax_filing_case_id'];
  const read = name => readFile(path.join(migrations, name), 'utf8');
  const snapshot = async index => JSON.parse(await read(`meta/${String(index).padStart(4, '0')}_snapshot.json`));
  const statements = text => text.split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean);
  const normalized = text => text.replace(/^--[^\n]*(?:\n|$)/gm, '').replace(/\s+/g, ' ')
    .replace(/;+/g, ';').replace(/;\s*;/g, ';').trim();

  // Inspect only selected additive schemas and their explicit FK dependencies.
  // Frozen0010 supplies the historical base; unrelated live Staff/Auth schema WIP
  // is neither loaded nor adopted by this activation test.
  async function selectedSchemaSnapshot({ staffNotices = false, caseStaffNotices = false } = {}) {
    const dependencies = ['authentication', 'staff-access', 'tax-filing-cases'];
    const selected = ['general-support', 'general-support-access', 'general-support-notifications',
      'tax-filing-case-notifications'];
    if (staffNotices) selected.push('general-support-claims', 'general-support-staff-notices', 'staff-push-subscriptions');
    if (caseStaffNotices) { dependencies.push('tax-filing-case-messages'); selected.push('tax-filing-case-staff-notices'); }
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
    const { mailDelivery, staffNoticeDelivery } = load('mail-delivery');
    const mailTables = staffNotices ? { mailDelivery, staffNoticeDelivery } : { mailDelivery };
    const additions = JSON.parse(JSON.stringify(generateDrizzleJson(Object.assign(mailTables, ...selected.map(load)))));
    const delivery = 'public.mail_delivery';
    additions.tables[delivery] = projectMailBeforePracticeNotices(additions.tables[delivery], (await snapshot(27)).tables[delivery]);
    // This projection verifies immutable0017 history. The additive Case scope
    // is rehearsed separately below before exercising the current queue/worker.
    if (staffNotices && !caseStaffNotices) {
      delete additions.tables['public.staff_notice_delivery'].columns.notice_scope;
      delete additions.tables['public.staff_notice_delivery'].checkConstraints.staff_notice_delivery_scope_ck;
    }
    assert.equal(Object.keys(additions.tables).length, caseStaffNotices ? 15 : staffNotices ? 14 : 10);
    for (const name of Object.keys(additions.tables)) assert.ok(!Object.hasOwn(base.tables, name));
    return { ...base, tables: { ...base.tables, ...additions.tables } };
  }

  test('registered0011–0014 preserve the frozen prefix and reproduce only the selected support/mail schemas', async () => {
    const journal = JSON.parse(await read('meta/_journal.json'));
    const historicalEntries = journal.entries.slice(0, 15);
    assert.deepEqual(historicalEntries.map(entry => entry.tag), [...intakeMigrationTags, ...addedTags]);
    for (const [index, entry] of historicalEntries.entries()) {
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
    for (const name of Object.keys(previous.tables)) {
      if (name !== 'public.mail_delivery') assert.deepEqual(previous.tables[name], current.tables[name]);
    }
    const savedGeneralQueue = await snapshot(15);
    assert.deepEqual(statements(await read(`${noticeTags[0]}.sql`)),
      (await generateMigration(previous, savedGeneralQueue)).map(value => value.trim()));
    const configuration = await readFile(path.join(app, 'drizzle.config.ts'), 'utf8');
    for (const name of ['general-support', 'general-support-access', 'general-support-notifications', 'tax-filing-case-notifications']) {
      assert.ok(configuration.includes(`'./src/database/${name}.ts'`));
    }
    assert.ok(configuration.includes("'../../packages/mail/src/delivery-schema.ts'"));
    assert.doesNotMatch(configuration, /application-jobs|src\/database\/\*/);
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
    const generalStage = await copyStage(fixture.directory, journal, 13);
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
    await assert.rejects(migrate(database, { migrationsFolder: await copyStage(fixture.directory, journal, 15, true) }),
      error => error.cause?.code === '22012');
    assert.deepEqual(await retained(generalTables), beforeCase);
    assert.deepEqual(await history(), generalHistory);
    assert.equal((await owner.query("SELECT to_regclass('public.tax_filing_case_notification_preference') AS name")).rows[0].name, null);
    const historicalStage = await copyStage(fixture.directory, journal, 15);
    await migrate(database, { migrationsFolder: historicalStage });
    assert.deepEqual(await retained(baseTables), before);
    assert.deepEqual(await retained(unchangedGeneralTables), unchangedGeneral);
    assert.deepEqual(await mailRows(), beforeMail);
    const accepted = await history();
    assert.equal(accepted.length, 15); assert.deepEqual(accepted.slice(0, 13), generalHistory);
    assert.deepEqual(accepted.map(({ hash, createdAt }) => ({ hash, createdAt })),
      readMigrationFiles({ migrationsFolder: historicalStage }).map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
    assert.equal((await owner.query("SELECT count(*)::int AS count FROM pg_tables WHERE schemaname='public'")).rows[0].count, 31);
    assert.equal((await owner.query("SELECT to_regnamespace('application_jobs') AS name")).rows[0].name, null,
      'Application migrations never construct or grant the separately reviewed queue schema');
    await migrate(database, { migrationsFolder: historicalStage });
    assert.deepEqual(await history(), accepted); assert.deepEqual(await mailRows(), beforeMail);
    assert.deepEqual(await retained(baseTables), before);
  });

  test('Claim and Staff notice rollback on the registered schema', { timeout: 120000 }, async t => {
    const journal = JSON.parse(await read('meta/_journal.json'));
    const registeredPrefix = [...intakeMigrationTags, ...addedTags, ...noticeTags, caseNoticeTag];
    assert.deepEqual(journal.entries.slice(0, registeredPrefix.length).map(entry => entry.tag), registeredPrefix);
    const expanded = await selectedSchemaSnapshot({ staffNotices: true });
    const reviewedTables = [[], ['public.general_support_claim_request'],
      ['public.general_support_staff_notice', 'public.staff_notice_delivery', 'public.staff_push_subscription']];
    let predecessor = await snapshot(14);
    for (const [offset, tag] of noticeTags.entries()) {
      const index = 15 + offset, successor = await snapshot(index), entry = journal.entries[index];
      assert.equal(entry.idx, index);
      assert.equal(entry.version, '7');
      assert.equal(entry.breakpoints, true);
      assert.ok(Number.isSafeInteger(entry.when) && entry.when > journal.entries[index - 1].when);
      assert.equal(successor.prevId, predecessor.id);
      assert.notEqual(successor.id, predecessor.id);
      assert.deepEqual(Object.keys(successor.tables).filter(name => !Object.hasOwn(predecessor.tables, name)).sort(), reviewedTables[offset]);
      for (const [name, table] of Object.entries(predecessor.tables)) {
        if (offset !== 0 || name !== 'public.mail_delivery') assert.deepEqual(successor.tables[name], table, name);
      }
      assert.deepEqual(statements(await read(`${tag}.sql`)), (await generateMigration(predecessor, successor)).map(sql => sql.trim()));
      predecessor = successor;
    }
    const successor = await snapshot(18), caseEntry = journal.entries[18];
    assert.equal(caseEntry.idx, 18);
    assert.equal(caseEntry.version, '7');
    assert.equal(caseEntry.breakpoints, true);
    assert.ok(Number.isSafeInteger(caseEntry.when) && caseEntry.when > journal.entries[17].when);
    assert.equal(successor.prevId, predecessor.id);
    assert.notEqual(successor.id, predecessor.id);
    assert.deepEqual(successor.tables, expanded.tables);

    const projectedBridge = globalThis.structuredClone(successor.tables);
    for (const name of caseNoticeChecks) {
      const check = predecessor.tables['public.mail_delivery'].checkConstraints[name];
      assert.notDeepEqual(projectedBridge['public.mail_delivery'].checkConstraints[name], check);
      projectedBridge['public.mail_delivery'].checkConstraints[name] = check;
    }
    assert.deepEqual(projectedBridge, predecessor.tables);
    const caseSql = statements(await read(`${caseNoticeTag}.sql`));
    assert.equal(caseSql.length, 6);
    assert.deepEqual(caseSql, (await generateMigration(predecessor, successor)).map(sql => sql.trim()));
    assert.ok(caseSql.every(sql => /^ALTER TABLE "mail_delivery" (?:DROP|ADD) CONSTRAINT/.test(sql)));
    for (const name of caseNoticeChecks) assert.equal(caseSql.filter(sql => sql.includes(`CONSTRAINT "${name}"`)).length, 2);

    const [
      { buildGeneralSupportGrantStatements }, { buildGeneralSupportMailGrantStatements },
      { buildCaseNotificationGrantStatements }, { deliveryQueueName, staffNoticeQueueName },
      { enqueueCaseSupportQueueNotice, enqueueGeneralSupportStaffNotice, enqueueSupportNotice, enqueueSupportQueueNotice, fromDrizzle },
      { startWorker }, { readMailWorkerSnapshot },
    ] = await Promise.all([
      import('../../scripts/general-support-permissions.mjs'), import('../../scripts/general-support-mail-permissions.mjs'),
      import('../../scripts/case-notification-permissions.mjs'), import('@jambo-finance/mail/contracts'), import('@jambo-finance/mail/queue'),
      import('../../../worker/dist/main.js'), import('@jambo-finance/mail/wake'),
    ]);
    const fixture = await createFixture({ schema: 'empty' }), owner = fixture.pool;
    const roles = { migration: 'fixture_claim_migrator', web: 'fixture_claim_web', worker: 'fixture_claim_worker' };
    const pools = [];
    let worker;
    const wakeVariables = ['MAIL_WAKE_SOCKET_PATH', 'MAIL_WAKE_RELAY_SECRET'];
    const priorWake = wakeVariables.map(name => process.env[name]);
    wakeVariables.forEach(name => { delete process.env[name]; });
    t.after(async () => {
      wakeVariables.forEach((name, index) => {
        if (priorWake[index] === undefined) delete process.env[name]; else process.env[name] = priorWake[index];
      });
      try { await worker?.stop(); }
      finally { try { await Promise.all(pools.map(pool => pool.end())); } finally { await fixture.close(); } }
    });
    assert.ok(Number((await owner.query('SHOW server_version_num')).rows[0].server_version_num) >= 170000);
    await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    for (const role of Object.values(roles)) {
      await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    }
    await owner.query(`GRANT CREATE ON DATABASE postgres TO ${roles.migration}`);
    await owner.query(`GRANT CREATE ON SCHEMA public TO ${roles.migration}`);
    const migration = new Pool({ ...owner.options, user: roles.migration, max: 1 });
    const web = new Pool({ ...owner.options, user: roles.web, max: 1 });
    pools.push(migration, web);
    const database = drizzle({ client: migration }), { sql } = require('drizzle-orm');
    const write = callback => drizzle({ client: web }).transaction(tx => callback(fromDrizzle(tx, sql)));
    const history = async () => (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    const bridgeCount = 18;
    const historicalStage = await copyStage(fixture.directory, journal, 19);
    const bridgeStage = await copyStage(fixture.directory, journal, bridgeCount);
    await migrate(database, { migrationsFolder: await copyStage(fixture.directory, journal, 15) });
    await migration.query(await read('drafts/application-jobs.sql'));
    for (const statement of buildGeneralSupportMailGrantStatements(roles.web, 'web')) await migration.query(statement);

    const origin = 'https://mail-rollback.example.invalid', requester = 'fixture-requester', staff = 'fixture-staff';
    const requesterEmail = 'requester@example.invalid', staffEmail = 'staff@example.invalid';
    await owner.query('INSERT INTO "user"(id,name,email,email_verified) VALUES($1,$1,$2,true),($3,$3,$4,true)',
      [requester, requesterEmail, staff, staffEmail]);
    await owner.query("INSERT INTO staff_workspace_membership(user_id,role,state) VALUES($1,'staff','active')", [staff]);
    await owner.query("INSERT INTO general_support_staff_access(user_id,status,membership_revision) VALUES($1,'active',1)", [staff]);
    const ticket = randomUUID(), message = randomUUID(), creation = randomUUID(), legacyDelivery = randomUUID();
    await owner.query(`INSERT INTO general_support_ticket(id,requester_user_id,requester_email,subject,creation_request_id,last_message_number)
      VALUES($1,$2,$3,'Synthetic retained ticket',$4,1)`, [ticket, requester, requesterEmail, randomUUID()]);
    await owner.query(`INSERT INTO general_support_message(id,ticket_id,message_number,request_id,body,author_role,author_user_id)
      VALUES($1,$2,1,$3,'Synthetic retained message','requester',$4)`, [message, ticket, randomUUID(), requester]);
    await owner.query(`INSERT INTO general_support_event(id,ticket_id,actor_kind,actor_user_id,actor_session_id,request_id,action,revision,message_id)
      VALUES($1,$2,'user',$3,'fixture-requester-session',$4,'ticket.created',1,$5)`, [creation, ticket, requester, randomUUID(), message]);
    await write(db => enqueueSupportNotice(db, { deliveryId: legacyDelivery, eventId: creation, ticketId: ticket,
      kind: 'received', recipient: { userId: requester, guestId: null }, recipientEmail: requesterEmail, locale: 'sw', origin }));
    const retained = async () => (await owner.query(`SELECT
      (SELECT to_jsonb(t) FROM general_support_ticket t WHERE id=$1) AS ticket,
      (SELECT to_jsonb(m) FROM general_support_message m WHERE id=$2) AS message,
      (SELECT to_jsonb(e) FROM general_support_event e WHERE id=$3) AS event,
      (SELECT to_jsonb(d) FROM mail_delivery d WHERE id=$4) AS delivery,
      (SELECT to_jsonb(j) FROM application_jobs.job j WHERE name=$5 AND id=$4) AS job`,
    [ticket, message, creation, legacyDelivery, deliveryQueueName])).rows[0];
    const savedHistory = await history(), savedRecords = await retained();
    await assert.rejects(migrate(database, { migrationsFolder: await copyStage(fixture.directory, journal, bridgeCount, true) }),
      error => error.cause?.code === '22012');
    assert.deepEqual(await history(), savedHistory);
    assert.deepEqual(await retained(), savedRecords);
    assert.deepEqual((await owner.query(`SELECT to_regclass('public.general_support_claim_request') AS claim,
      to_regclass('public.staff_notice_delivery') AS notice`)).rows[0], { claim: null, notice: null });
    const { rows: [{ definition }] } = await owner.query(`SELECT pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE conrelid='public.mail_delivery'::regclass AND conname='mail_delivery_kind_ck'`);
    assert.match(definition, /case-reply/);
    assert.doesNotMatch(definition, /support-queue/);
    await migrate(database, { migrationsFolder: bridgeStage });
    assert.deepEqual(await retained(), savedRecords);
    const accepted = await history();
    assert.equal(accepted.length, bridgeCount);
    assert.deepEqual(accepted.slice(0, savedHistory.length), savedHistory);
    assert.deepEqual(accepted, readMigrationFiles({ migrationsFolder: bridgeStage })
      .map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
    await migrate(database, { migrationsFolder: bridgeStage });
    assert.deepEqual(await history(), accepted);
    assert.deepEqual(await retained(), savedRecords);

    // The current portable queue/worker needs its reviewed additive scope, while
    // the assertions above retain the exact registered bridge and its hashes.
    const scopeDraft = statements(await read('drafts/staff-notice-delivery.sql'))
      .filter(statement => /ALTER TABLE public\.staff_notice_delivery ADD (?:COLUMN notice_scope|CONSTRAINT staff_notice_delivery_scope_ck)/.test(statement));
    assert.equal(scopeDraft.length, 2);
    for (const statement of scopeDraft) await migration.query(statement);
    assert.deepEqual(await history(), accepted);
    assert.deepEqual(await retained(), savedRecords);

    await migration.query('SELECT application_jobs.create_queue($1,$2::jsonb)',
      [staffNoticeQueueName, JSON.stringify({ policy: 'standard', partition: false, notify: false })]);
    assert.equal((await owner.query('SELECT version FROM application_jobs.version')).rows[0].version, 46);
    assert.deepEqual((await owner.query('SELECT name,policy,partition,notify,heartbeat_seconds,table_name FROM application_jobs.queue ORDER BY name')).rows,
      [deliveryQueueName, staffNoticeQueueName].map(name => ({ name, policy: 'standard', partition: false, notify: false,
        heartbeat_seconds: null, table_name: 'job_common' })));
    for (const statement of [...buildGeneralSupportGrantStatements(roles.web, { staffNotices: true, staffPush: true, staffDelivery: true }),
      ...buildGeneralSupportMailGrantStatements(roles.worker, 'worker', { staffDelivery: true }),
      ...buildCaseNotificationGrantStatements(roles.web, 'web'),
      ...buildCaseNotificationGrantStatements(roles.worker, 'worker')]) await migration.query(statement);
    assert.deepEqual((await owner.query(`SELECT has_column_privilege($1,'staff_notice_delivery','recipient_email','INSERT') AS produce,
      has_column_privilege($1,'staff_notice_delivery','state','UPDATE') AS producer_settle,
      has_column_privilege($2,'staff_notice_delivery','state','UPDATE') AS settle,
      has_column_privilege($2,'general_support_message','body','SELECT') AS body,
      has_column_privilege($2,'tax_filing_case_message','id','SELECT') AS case_message_id,
      has_column_privilege($2,'tax_filing_case_message','tax_filing_case_id','SELECT') AS case_id,
      has_column_privilege($2,'tax_filing_case_message','body','SELECT') AS case_body,
      has_column_privilege($2,'session','token','SELECT') AS token,
      has_column_privilege($2,'application_jobs.version','version','UPDATE') AS migrate`, [roles.web, roles.worker])).rows[0],
    { produce: true, producer_settle: false, settle: true, body: false, case_message_id: true, case_id: true,
      case_body: false, token: false, migrate: false });
    const { rows: [{ id: claimId }] } = await web.query(`INSERT INTO general_support_claim_request
      (ticket_id,requester_user_id,staff_revision,membership_revision,requested_ticket_revision,request_id,request_session_id)
      VALUES($1,$2,1,1,1,$3,'fixture-claim-session') RETURNING id`, [ticket, staff, randomUUID()]);
    const claimState = async () => (await owner.query('SELECT to_jsonb(c) AS claim FROM general_support_claim_request c WHERE id=$1', [claimId])).rows[0];
    const savedClaim = await claimState();
    assert.equal(savedClaim.claim.state, 'pending');

    async function queueStaffNotice() {
      const ticketId = randomUUID(), eventId = randomUUID(), noticeId = randomUUID();
      await owner.query(`INSERT INTO general_support_ticket(id,requester_user_id,requester_email,subject,creation_request_id,
        assignee_user_id,assignee_role,assignee_staff_revision,assignee_membership_revision,revision)
        VALUES($1,$2,$3,'Synthetic assignment',$4,$5,'staff',1,1,2)`, [ticketId, requester, requesterEmail, randomUUID(), staff]);
      await owner.query(`INSERT INTO general_support_event(id,ticket_id,actor_kind,actor_user_id,actor_session_id,request_id,action,
        previous_revision,revision,target_staff_user_id,target_staff_revision,target_membership_revision)
        VALUES($1,$2,'user',$3,'fixture-assignment-session',$4,'ticket.assigned',1,2,$3,1,1)`, [eventId, ticketId, staff, randomUUID()]);
      await web.query(`INSERT INTO general_support_staff_notice(id,ticket_id,kind,source_id,recipient_user_id,recipient_role,staff_revision,membership_revision)
        VALUES($1,$2,'assigned',$3,$4,'staff',1,1)`, [noticeId, ticketId, eventId, staff]);
      const enqueue = db => enqueueGeneralSupportStaffNotice(db, { noticeId, recipientEmail: staffEmail, locale: 'en', subscriptions: [] });
      await write(enqueue);
      await write(enqueue);
      const { rows } = await owner.query(`SELECT d.id FROM staff_notice_delivery d JOIN application_jobs.job j ON j.id=d.id AND j.name=$2
        WHERE d.notice_id=$1 AND d.state='pending' AND j.state='created'`, [noticeId, staffNoticeQueueName]);
      assert.equal(rows.length, 1);
      return rows[0].id;
    }

    const generalAlert = await write(db => enqueueSupportQueueNotice(db, {
      deliveryId: randomUUID(), eventId: creation, ticketId: ticket, locale: 'en', origin,
    }));
    const caseId = randomUUID(), caseMessage = randomUUID(), retainedCaseReply = randomUUID();
    await owner.query(`INSERT INTO tax_filing_case (id,tax_year,created_by_user_id,creation_request_id,last_message_number)
      VALUES($1,2026,$2,$3,1)`, [caseId, requester, randomUUID()]);
    await owner.query(`INSERT INTO tax_filing_case_message (id,tax_filing_case_id,message_number,client_request_id,body,author_user_id)
      VALUES($1,$2,1,$3,'Synthetic Case source',$4)`, [caseMessage, caseId, randomUUID(), requester]);
    await owner.query(`INSERT INTO mail_delivery (id,kind,source_id,tax_filing_case_id,case_message_id,membership_revision,
      case_payload_hash,requester_user_id,recipient_email,locale,origin,state,expires_at,encrypted_payload,failed_at,last_failure_code)
      VALUES($1,'case-reply',$2,$3,$4,1,repeat('0',64),$5,$6,'en',$7,'failed',clock_timestamp()+interval '1 hour',
        'synthetic-retained-ciphertext',clock_timestamp(),'transport-failed')`,
    [retainedCaseReply, randomUUID(), caseId, caseMessage, requester, requesterEmail, origin]);
    const staffDeliveryId = await queueStaffNotice();
    const enqueueCase = db => enqueueCaseSupportQueueNotice(db, {
      taxFilingCaseId: caseId, messageId: caseMessage, locale: 'sw', origin,
    });
    await assert.rejects(() => write(enqueueCase), error => (error.cause?.code ?? error.code) === '23514');

    const bridgeState = async () => ({
      mail: (await owner.query('SELECT xmin::text,ctid::text,to_jsonb(d) AS row FROM mail_delivery d ORDER BY id')).rows,
      staff: (await owner.query('SELECT xmin::text,ctid::text,to_jsonb(d) AS row FROM staff_notice_delivery d ORDER BY id')).rows,
      jobs: (await owner.query('SELECT xmin::text,ctid::text,to_jsonb(j) AS row FROM application_jobs.job j ORDER BY name,id')).rows,
      queues: (await owner.query('SELECT to_jsonb(q) AS row FROM application_jobs.queue q ORDER BY name')).rows,
    });
    const expectedBridge = await bridgeState();
    assert.equal(expectedBridge.mail.length, 3);
    assert.equal(expectedBridge.jobs.length, 3);
    assert.equal(expectedBridge.staff.length, 1);
    assert.equal(expectedBridge.queues.length, 2);
    const checks = async () => (await owner.query(`SELECT conname,pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE conrelid='public.mail_delivery'::regclass AND conname=ANY($1::text[]) ORDER BY conname`,
    [caseNoticeChecks])).rows;
    const savedChecks = await checks();
    await assert.rejects(migrate(database, {
      migrationsFolder: await copyStage(fixture.directory, journal, bridgeCount + 1, true),
    }), error => error.cause?.code === '22012');
    assert.deepEqual(await history(), accepted);
    assert.deepEqual(await bridgeState(), expectedBridge);
    assert.deepEqual(await checks(), savedChecks);

    await migrate(database, { migrationsFolder: historicalStage });
    const alertHistory = await history();
    assert.deepEqual(alertHistory.slice(0, bridgeCount), accepted);
    assert.deepEqual(alertHistory, readMigrationFiles({ migrationsFolder: historicalStage })
      .map(entry => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
    assert.deepEqual(await bridgeState(), expectedBridge);
    const acceptedChecks = await checks();
    assert.equal(acceptedChecks.length, caseNoticeChecks.length);
    for (const row of acceptedChecks) assert.match(row.definition, /case-support-queue/);
    await migrate(database, { migrationsFolder: historicalStage });
    assert.deepEqual(await history(), alertHistory);
    assert.deepEqual(await bridgeState(), expectedBridge);
    assert.deepEqual(await checks(), acceptedChecks);

    await write(enqueueCase);
    await write(enqueueCase);
    const alertRows = (await owner.query(`SELECT d.id,j.data,j.state
      FROM mail_delivery d JOIN application_jobs.job j ON j.id=d.id AND j.name=$2
      WHERE d.kind='case-support-queue' AND d.tax_filing_case_id=$1`, [caseId, deliveryQueueName])).rows;
    assert.equal(alertRows.length, 1);
    const caseAlert = alertRows[0].id;
    assert.deepEqual(alertRows[0], { id: caseAlert, data: { deliveryId: caseAlert }, state: 'created' });

    const socketPath = path.join(fixture.directory, 'notice-rollback.sock'), sends = [], outgoing = new Map();
    const databaseUrl = new URL('postgresql://localhost/postgres');
    databaseUrl.username = roles.worker;
    databaseUrl.searchParams.set('host', fixture.directory);
    databaseUrl.searchParams.set('port', String(owner.options.port));
    let ambiguousDelivery;
    async function start(staffDelivery) {
      worker = await startWorker({ DATABASE_URL: databaseUrl.href, PUBLIC_APP_ORIGIN: origin, MAIL_WAKE_SOCKET_PATH: socketPath,
        MAIL_DELIVERY_KEY: Buffer.alloc(32, 5).toString('base64'), MAIL_POLL_SECONDS: '1',
        ZEPTOMAIL_API_URL: 'https://cpaas.zoho.com/v1.1/email', ZEPTOMAIL_FROM_ADDRESS: 'worker@example.invalid', ZEPTOMAIL_SEND_TOKEN: 'synthetic',
        ...(staffDelivery ? { STAFF_NOTICE_DELIVERY_ENABLED: 'true' } : {}),
      }, () => {}, { async send(message) {
        const { clientReference } = message;
        sends.push(clientReference);
        outgoing.set(clientReference, message);
        if (clientReference === ambiguousDelivery) throw new Error('Synthetic uncertain provider response');
        return 'synthetic-acceptance';
      } });
    }
    async function parked() {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const status = await readMailWorkerSnapshot(socketPath);
        const { rows: [sessions] } = await owner.query('SELECT count(*)::int AS count FROM pg_stat_activity WHERE usename=$1', [roles.worker]);
        if (status.phase === 'idle' && status.observedAt && status.queuedCount === 0 && status.nextDueAt === null && sessions.count === 0) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail('The disposable worker did not finish its queues and close both pools');
    }
    const deliveries = async () => Object.fromEntries((await owner.query(`SELECT d.id,d.state,d.reason,d.attempts,d.attempt_token,d.lease_expires_at,
      d.completed_at,j.state AS job_state FROM staff_notice_delivery d JOIN application_jobs.job j ON j.id=d.id AND j.name=$1`,
    [staffNoticeQueueName])).rows.map(({ id, ...row }) => [id, row]));

    ambiguousDelivery = staffDeliveryId;
    await start(false);
    await parked();
    assert.deepEqual([...sends].sort(), [legacyDelivery, generalAlert, caseAlert].sort());
    const generalNotice = outgoing.get(generalAlert), caseNotice = outgoing.get(caseAlert);
    assert.equal(generalNotice.to, 'support@jambofinance.com');
    assert.equal(caseNotice.to, generalNotice.to);
    assert.notEqual(caseNotice.subject, generalNotice.subject);
    assert.ok(caseNotice.text.includes(`${origin}/sw/staff/work/conversations/${caseId}`));
    assert.doesNotMatch(caseNotice.text, /Synthetic Case source/);
    assert.equal((await owner.query('SELECT state FROM mail_delivery WHERE id=$1', [caseAlert])).rows[0].state, 'accepted');
    assert.equal((await deliveries())[ambiguousDelivery].state, 'pending');
    await worker.stop();
    await start(true);
    await parked();
    const held = (await deliveries())[ambiguousDelivery];
    assert.equal(held.state, 'failed');
    assert.equal(held.reason, 'provider-acceptance-uncertain');
    assert.equal(held.job_state, 'completed');
    await worker.stop();

    const expired = await queueStaffNotice(), pending = await queueStaffNotice();
    await owner.query(`UPDATE staff_notice_delivery SET state='sending',attempts=1,attempt_token=$2,
      lease_expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1`, [expired, randomUUID()]);
    // A crashed sender left both leases. Advance the synthetic queue clock
    // markers so native pg-boss supervision exercises its real retry path.
    await owner.query(`UPDATE application_jobs.job SET state='active',started_on=clock_timestamp()-interval '5 minutes',
      retry_delay=0,retry_backoff=false WHERE name=$1 AND id=$2`, [staffNoticeQueueName, expired]);
    await owner.query('UPDATE application_jobs.queue SET monitor_claim_on=NULL,monitor_on=NULL WHERE name=$1', [staffNoticeQueueName]);
    assert.equal((await deliveries())[expired].job_state, 'active');
    await start(true);
    await parked();
    const afterRollback = await deliveries();
    assert.deepEqual(afterRollback[ambiguousDelivery], held);
    assert.equal(afterRollback[expired].state, 'failed');
    assert.equal(afterRollback[expired].reason, 'provider-acceptance-uncertain');
    assert.equal(afterRollback[expired].attempts, 1);
    assert.equal(afterRollback[expired].attempt_token, null);
    assert.equal(afterRollback[expired].lease_expires_at, null);
    assert.equal(afterRollback[expired].job_state, 'completed');
    assert.equal(afterRollback[pending].state, 'accepted');
    assert.equal(afterRollback[pending].attempts, 1);
    assert.equal(afterRollback[pending].job_state, 'completed');
    assert.deepEqual(sends.slice(3), [ambiguousDelivery, pending]);
    assert.deepEqual(await claimState(), savedClaim);
    assert.deepEqual(await history(), alertHistory);
  });


  test('registered0020 Case notices extend only the frozen0019 schema', async () => {
    const previous = await snapshot(19), current = await snapshot(20);
    const journal = JSON.parse(await read('meta/_journal.json'));
    const entry = journal.entries[20], tag = '0020_tax_filing_case_staff_notices';
    assert.equal(entry.tag, tag); assert.equal(entry.idx, 20); assert.equal(entry.version, '7');
    assert.equal(entry.breakpoints, true); assert.ok(Number.isSafeInteger(entry.when) && entry.when > journal.entries[19].when);
    assert.equal(current.prevId, previous.id); assert.notEqual(current.id, previous.id);
    assert.equal(Object.keys(previous.tables).length, 37); assert.equal(Object.keys(current.tables).length, 38);
    assert.deepEqual(Object.keys(current.tables).filter(name => !Object.hasOwn(previous.tables, name)), ['public.tax_filing_case_staff_notice']);
    const projected = globalThis.structuredClone(current);
    delete projected.tables['public.tax_filing_case_staff_notice'];
    delete projected.tables['public.staff_notice_delivery'].columns.notice_scope;
    delete projected.tables['public.staff_notice_delivery'].checkConstraints.staff_notice_delivery_scope_ck;
    assert.deepEqual({ ...projected, id: previous.id, prevId: previous.prevId }, previous);
    const selected = await selectedSchemaSnapshot({ staffNotices: true, caseStaffNotices: true });
    for (const name of ['public.tax_filing_case_staff_notice', 'public.staff_notice_delivery']) assert.deepEqual(current.tables[name], selected.tables[name]);
    const sql = statements(await read(`${tag}.sql`));
    assert.equal(sql.length, 9); assert.deepEqual(sql, (await generateMigration(previous, current)).map(value => value.trim()));
    for (const value of sql) assert.match(value, /^(?:CREATE TABLE|CREATE (?:UNIQUE )?INDEX|ALTER TABLE)/);
    assert.match(await readFile(path.join(app, 'drizzle.config.ts'), 'utf8'), /src\/database\/tax-filing-case-staff-notices\.ts/);
  });

  test('Case notice upgrade preserves0019 records, held jobs and restricted grants', { timeout: 120000 }, async t => {
    const journal = JSON.parse(await read('meta/_journal.json'));
    const fixture = await createFixture({ schema: 'empty' }), owner = fixture.pool, pools = [];
    t.after(async () => { try { await Promise.all(pools.map(pool => pool.end())); } finally { await fixture.close(); } });
    const roles = { migration: 'fixture_case_notice_migrator', web: 'fixture_case_notice_web', worker: 'fixture_case_notice_worker', operator: 'fixture_case_notice_operator' };
    await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    for (const role of Object.values(roles)) await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    await owner.query(`GRANT CREATE ON DATABASE postgres TO ${roles.migration}`);
    await owner.query(`GRANT CREATE ON SCHEMA public TO ${roles.migration}`);
    const migration = new Pool({ ...owner.options, user: roles.migration, max: 1 }); pools.push(migration);
    const database = drizzle({ client: migration });
    await migrate(database, { migrationsFolder: await copyStage(fixture.directory, journal, 20) });
    await migration.query(await read('drafts/application-jobs.sql'));
    const { deliveryQueueName, staffNoticeQueueName } = await import('@jambo-finance/mail/contracts');
    for (const name of [deliveryQueueName, staffNoticeQueueName]) await migration.query('SELECT application_jobs.create_queue($1,$2::jsonb)', [name, JSON.stringify({ policy: 'standard', partition: false, notify: false })]);
    const requester = 'fixture-notice-client', staff = 'fixture-notice-staff', caseId = randomUUID(), grantId = randomUUID();
    await owner.query('INSERT INTO "user"(id,name,email,email_verified) VALUES($1,$1,$2,true),($3,$3,$4,true)', [requester,'client@example.invalid',staff,'staff@example.invalid']);
    await owner.query("INSERT INTO staff_access(user_id,status,can_handle_support,revision) VALUES($1,'active',true,1)", [staff]);
    await owner.query(`INSERT INTO tax_filing_case(id,tax_year,created_by_user_id,creation_request_id) VALUES($1,2026,$2,$3)`, [caseId,requester,randomUUID()]);
    await owner.query(`INSERT INTO tax_filing_case_support_grant(id,tax_filing_case_id,staff_user_id,staff_revision,kind,granted_by_user_id,grant_reason) VALUES($1,$2,$3,1,'primary',$3,'Synthetic assignment')`, [grantId,caseId,staff]);
    await owner.query("INSERT INTO tax_filing_case_intake(tax_filing_case_id,filing_status) VALUES($1,'single')", [caseId]);
    await owner.query(`INSERT INTO tax_filing_case_guided_intake(tax_filing_case_id,guided_answers,document_receipts) VALUES($1,'{"synthetic":true}','[{"receipt":"synthetic-only"}]')`, [caseId]);
    const pending = randomUUID(), held = randomUUID(), push = randomUUID();
    await owner.query(`INSERT INTO staff_notice_delivery(id,notice_id,channel,recipient_email,locale) VALUES($1,$2,'email','staff@example.invalid','en')`, [pending,randomUUID()]);
    await owner.query(`INSERT INTO staff_notice_delivery(id,notice_id,channel,recipient_email,locale,state,attempts,completed_at,reason) VALUES($1,$2,'email','staff@example.invalid','sw','failed',1,clock_timestamp(),'provider-acceptance-uncertain')`, [held,randomUUID()]);
    await owner.query(`INSERT INTO staff_notice_delivery(id,test_request_id,subscription_id,channel,locale) VALUES($1,$2,$3,'push','en')`, [push,randomUUID(),randomUUID()]);
    for (const id of [pending,held,push]) await owner.query(`INSERT INTO application_jobs.job(id,name,data,state) VALUES($1,$2,$3,$4)`, [id,staffNoticeQueueName,{ deliveryId:id },id===held?'completed':'created']);
    const history = async () => (await owner.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    const retained = async () => ({
      guided: (await owner.query('SELECT to_jsonb(t) AS value FROM tax_filing_case_guided_intake t')).rows,
      delivery: (await owner.query("SELECT to_jsonb(t)-'notice_scope' AS value FROM staff_notice_delivery t ORDER BY id")).rows,
      jobs: (await owner.query('SELECT to_jsonb(t) AS value FROM application_jobs.job t ORDER BY id')).rows,
      relations: (await owner.query(`SELECT c.oid::text,c.relname,c.relowner::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' ORDER BY c.oid`)).rows,
    });
    const before = await retained(), oldHistory = await history();
    await assert.rejects(migrate(database, { migrationsFolder: await copyStage(fixture.directory,journal,21,true) }), error => error.cause?.code==='22012');
    assert.deepEqual(await history(),oldHistory); assert.deepEqual(await retained(),before);
    assert.equal((await owner.query("SELECT to_regclass('public.tax_filing_case_staff_notice') AS name")).rows[0].name,null);
    assert.equal((await owner.query("SELECT count(*)::int AS count FROM information_schema.columns WHERE table_schema='public' AND table_name='staff_notice_delivery' AND column_name='notice_scope'")).rows[0].count,0);
    const candidate = await copyStage(fixture.directory,journal,21);
    await migrate(database,{migrationsFolder:candidate});
    const upgraded = await retained(), accepted = await history();
    assert.deepEqual({...upgraded,relations:upgraded.relations.filter(row=>row.relname!=='tax_filing_case_staff_notice')},before);
    assert.equal(accepted.length,21); assert.deepEqual(accepted.slice(0,20),oldHistory);
    assert.deepEqual(accepted,readMigrationFiles({migrationsFolder:candidate}).map(entry=>({hash:entry.hash,createdAt:String(entry.folderMillis)})));
    assert.deepEqual((await owner.query('SELECT DISTINCT notice_scope FROM staff_notice_delivery')).rows,[{notice_scope:'general-support'}]);
    await migrate(database,{migrationsFolder:candidate}); assert.deepEqual(await history(),accepted); assert.deepEqual(await retained(),upgraded);
    const [{buildGeneralSupportGrantStatements},{buildGeneralSupportMailGrantStatements},{buildCaseNotificationGrantStatements}] = await Promise.all([
      import('../../scripts/general-support-permissions.mjs'),import('../../scripts/general-support-mail-permissions.mjs'),import('../../scripts/case-notification-permissions.mjs')]);
    const plans = {
      web:[...buildGeneralSupportGrantStatements(roles.web,{staffNotices:true,staffPush:true,staffDelivery:true}),...buildGeneralSupportMailGrantStatements(roles.web,'web'),...buildCaseNotificationGrantStatements(roles.web,'web',{staffNotices:true})],
      worker:[...buildGeneralSupportMailGrantStatements(roles.worker,'worker',{staffDelivery:true}),...buildCaseNotificationGrantStatements(roles.worker,'worker',{staffNotices:true})],
      operator:[...buildGeneralSupportMailGrantStatements(roles.operator,'operator'),...buildCaseNotificationGrantStatements(roles.operator,'operator',{staffNotices:true})],
    };
    for (const statements of Object.values(plans)) for (const statement of statements) await migration.query(statement);
    const connections={};for (const profile of ['web','worker','operator']) { connections[profile]=new Pool({...owner.options,user:roles[profile],max:1});pools.push(connections[profile]); }
    const noticeId=randomUUID();
    await connections.web.query(`INSERT INTO tax_filing_case_staff_notice(id,tax_filing_case_id,grant_id,kind,source_id,recipient_user_id,recipient_role,staff_revision,membership_revision,created_at) VALUES($1,$2,$3,'assigned',$3,$4,'staff',1,1,DEFAULT)`,[noticeId,caseId,grantId,staff]);
    assert.equal((await connections.worker.query('SELECT id,grant_id FROM tax_filing_case_staff_notice WHERE id=$1',[noticeId])).rows[0].grant_id,grantId);
    const denied=async(profile,sql)=>assert.rejects(connections[profile].query(sql),error=>error.code==='42501');
    await denied('web',"UPDATE staff_notice_delivery SET state='accepted'");
    for (const sql of ['SELECT body FROM tax_filing_case_message','SELECT name FROM "user"','SELECT grant_reason FROM tax_filing_case_support_grant','SELECT token FROM session','SELECT secret FROM two_factor','SELECT password FROM account','SELECT created_at FROM tax_filing_case_staff_notice','DELETE FROM tax_filing_case_staff_notice','UPDATE tax_filing_case_staff_notice SET staff_revision=2','UPDATE application_jobs.version SET version=47','CREATE TABLE public.unapproved(id int)']) await denied('worker',sql);
    for (const sql of ['SELECT * FROM tax_filing_case_staff_notice','SELECT encrypted_payload FROM mail_delivery','SELECT recipient_email FROM mail_delivery','UPDATE tax_filing_case_staff_notice SET staff_revision=2']) await denied('operator',sql);
    const insertNotice=(kind,source,role='staff',revision=1)=>owner.query(`INSERT INTO tax_filing_case_staff_notice(tax_filing_case_id,grant_id,kind,source_id,recipient_user_id,recipient_role,staff_revision,membership_revision) VALUES($1,$2,$3,$4,$5,$6,$7,1)`,[caseId,grantId,kind,source,staff,role,revision]);
    await assert.rejects(insertNotice('assigned',grantId),error=>error.code==='23505');
    for (const args of [['other',randomUUID()],['assigned',randomUUID()],['assigned',grantId,'client'],['assigned',grantId,'staff',0]]) await assert.rejects(insertNotice(...args),error=>error.code==='23514');
    await assert.rejects(owner.query('DELETE FROM tax_filing_case_support_grant WHERE id=$1',[grantId]),error=>['23001','23503'].includes(error.code) && error.constraint.startsWith('tax_filing_case_staff_notice_grant_id_'));
    for (const scope of ['unapproved','tax-filing-case']) await assert.rejects(owner.query(`INSERT INTO staff_notice_delivery(id,test_request_id,subscription_id,channel,locale,notice_scope) VALUES($1,$2,$3,'push','en',$4)`,[randomUUID(),randomUUID(),randomUUID(),scope]),error=>error.code==='23514');
    // Older0019 application rollback leaves additive schema, held jobs and grants in place.
    await migrate(database,{migrationsFolder:await copyStage(fixture.directory,journal,20)});
    assert.deepEqual(await history(),accepted);
    assert.deepEqual((await owner.query('SELECT to_jsonb(t) AS value FROM application_jobs.job t ORDER BY id')).rows,before.jobs);
    assert.equal((await owner.query('SELECT state,reason FROM staff_notice_delivery WHERE id=$1',[held])).rows[0].reason,'provider-acceptance-uncertain');
    assert.equal((await owner.query("SELECT count(*)::int AS count FROM tax_filing_case_staff_notice")).rows[0].count,1);


    // Exercise actual enqueue and restricted dispatch after the real0020
    // migrator, without fixture DDL or touching the saved General/Push jobs.
    const wakeNames = ['MAIL_WAKE_SOCKET_PATH', 'MAIL_WAKE_RELAY_SECRET'];
    const previousWake = wakeNames.map(name => process.env[name]);
    wakeNames.forEach(name => { delete process.env[name]; });
    t.after(() => wakeNames.forEach((name, index) => {
      if (previousWake[index] === undefined) delete process.env[name];
      else process.env[name] = previousWake[index];
    }));
    const [{ enqueueCaseStaffNotice, fromDrizzle }, { PostgresStaffNoticeDeliveryRepository, createStaffNoticeProcessor }] = await Promise.all([
      import('@jambo-finance/mail/queue'), import('../../../worker/dist/staff-notice-delivery.js'),
    ]);
    const { sql } = require('drizzle-orm');
    const webDatabase = drizzle({ client: connections.web });
    const queueNotice = (id, locale = 'en') => webDatabase.transaction(transaction =>
      enqueueCaseStaffNotice(fromDrizzle(transaction, sql), { noticeId: id, recipientEmail: 'staff@example.invalid', locale }));
    await owner.query("INSERT INTO staff_workspace_membership(user_id,role,state,revision) VALUES($1,'staff','active',1)", [staff]);
    await owner.query(`INSERT INTO audit_event(actor_kind,actor_user_id,actor_session_id,subject_user_id,
      tax_filing_case_id,resource_id,action,request_id,previous_revision,revision,grant_kind)
      VALUES('user',$1,'synthetic-assignment-session',$1,$2,$3,'support.granted',$4,1,2,'primary')`,
    [staff, caseId, grantId, randomUUID()]);
    await queueNotice(noticeId);
    await queueNotice(noticeId);
    const noticeJob = async id => {
      const rows = (await owner.query(`SELECT d.id,d.notice_scope,d.channel,d.subscription_id,d.test_request_id,j.id AS job_id,j.data
        FROM staff_notice_delivery d JOIN application_jobs.job j ON j.id=d.id AND j.name=$2
        WHERE d.notice_id=$1 AND d.notice_scope='tax-filing-case'`, [id, staffNoticeQueueName])).rows;
      assert.equal(rows.length, 1);
      const row = rows[0];
      assert.deepEqual(row, { id: row.id, notice_scope: 'tax-filing-case', channel: 'email', subscription_id: null,
        test_request_id: null, job_id: row.id, data: { deliveryId: row.id } });
      return row.id;
    };
    const assignmentDelivery = await noticeJob(noticeId), sent = [], outcomes = [];
    const origin = 'https://case-upgrade.example.invalid';
    const processor = createStaffNoticeProcessor({
      repository: new PostgresStaffNoticeDeliveryRepository(connections.worker), origin,
      send: async message => { sent.push(message); return 'synthetic-acceptance'; },
      emailPace: work => work(() => {}), pushPace: work => work(() => {}),
      push: null, invalidPushConfiguration: false, log: entry => outcomes.push(entry),
    });
    const processDelivery = id => processor(id, new globalThis.AbortController().signal, false);
    const deliveryState = async id => (await owner.query(`SELECT state,reason,attempts,attempt_token,lease_expires_at,
      completed_at IS NOT NULL AS completed FROM staff_notice_delivery WHERE id=$1`, [id])).rows[0];
    await processDelivery(assignmentDelivery);
    await processDelivery(assignmentDelivery);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].clientReference, assignmentDelivery);
    assert.equal(sent[0].to, 'staff@example.invalid');
    assert.equal(sent[0].omitReplyTo, true);
    assert.ok(sent[0].text.includes(`${origin}/en/staff/work/conversations/${caseId}`));
    const acceptedState = { state: 'accepted', reason: null, attempts: 1, attempt_token: null, lease_expires_at: null, completed: true };
    assert.deepEqual(await deliveryState(assignmentDelivery), acceptedState);

    const messageId = randomUUID(), replyNotice = randomUUID();
    const privateBody = 'PRIVATE synthetic migrated client reply excluded from email';
    await owner.query(`INSERT INTO tax_filing_case_message(id,tax_filing_case_id,message_number,author_user_id,client_request_id,body)
      VALUES($1,$2,1,$3,$4,$5)`, [messageId, caseId, requester, randomUUID(), privateBody]);
    await owner.query(`INSERT INTO audit_event(actor_kind,actor_user_id,actor_session_id,tax_filing_case_id,
      resource_id,action,request_id,previous_revision,revision,message_number)
      VALUES('user',$1,'synthetic-client-session',$2,$3,'message.created',$4,2,3,1)`, [requester, caseId, messageId, randomUUID()]);
    await webDatabase.transaction(async transaction => {
      const db = fromDrizzle(transaction, sql);
      await db.executeSql(`INSERT INTO tax_filing_case_staff_notice(id,tax_filing_case_id,grant_id,message_id,kind,
        source_id,recipient_user_id,recipient_role,staff_revision,membership_revision)
        VALUES($1,$2,$3,$4,'client-reply',$4,$5,'staff',1,1)`, [replyNotice, caseId, grantId, messageId, staff]);
      await enqueueCaseStaffNotice(db, { noticeId: replyNotice, recipientEmail: 'staff@example.invalid', locale: 'sw' });
    });
    await queueNotice(replyNotice, 'sw');
    const revokedDelivery = await noticeJob(replyNotice);
    assert.deepEqual(await deliveryState(revokedDelivery), { state: 'pending', reason: null, attempts: 0,
      attempt_token: null, lease_expires_at: null, completed: false });
    await owner.query(`UPDATE tax_filing_case_support_grant SET revoked_at=clock_timestamp(),
      revoked_by_user_id=$2,revocation_reason='Synthetic revocation before dispatch' WHERE id=$1`, [grantId, staff]);
    await processDelivery(revokedDelivery);
    await processDelivery(revokedDelivery);
    assert.equal(sent.length, 1);
    assert.deepEqual(await deliveryState(revokedDelivery), { state: 'skipped', reason: 'recipient-unavailable',
      attempts: 1, attempt_token: null, lease_expires_at: null, completed: true });
    assert.deepEqual(await deliveryState(assignmentDelivery), acceptedState);
    assert.ok(sent.every(message => !message.text.includes(privateBody) && !message.html.includes(privateBody)));
    assert.deepEqual(outcomes.map(({ deliveryId, state, reason }) => ({ deliveryId, state, reason })), [
      { deliveryId: assignmentDelivery, state: 'accepted', reason: undefined },
      { deliveryId: revokedDelivery, state: 'skipped', reason: 'recipient-unavailable' },
    ]);
    const preservedIds = [pending, held, push];
    assert.deepEqual((await owner.query("SELECT to_jsonb(t)-'notice_scope' AS value FROM staff_notice_delivery t WHERE id=ANY($1::uuid[]) ORDER BY id", [preservedIds])).rows, before.delivery);
    assert.deepEqual((await owner.query('SELECT to_jsonb(t) AS value FROM application_jobs.job t WHERE id=ANY($1::uuid[]) ORDER BY id', [preservedIds])).rows, before.jobs);
    assert.deepEqual(await history(), accepted);
    t.diagnostic('Real0020 migrator + restricted Web transaction + actual queue and worker repository: one fake acceptance, revoked reply skipped, prior General/held/Push rows and jobs unchanged. Queue supervision is covered separately by historical worker rollback.');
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
});

describe('Case mail upgrade', () => {
  const app = fileURLToPath(new URL('../../', import.meta.url));
  const draft = path.join(app, 'migrations/drafts');
  const addedColumns = ['case_message_id', 'case_payload_hash', 'membership_revision', 'tax_filing_case_id'];
  const statements = sql => sql.split('--> statement-breakpoint')
    .map(value => value.replace(/^--[^\n]*(?:\n|$)/gm, '').trim()).filter(Boolean);
  async function artifacts() {
    const [before, after, sql] = await Promise.all([
      readFile(path.join(draft, 'case-mail-delivery.general.snapshot.json'), 'utf8').then(JSON.parse),
      readFile(path.join(draft, 'case-mail-delivery.case.snapshot.json'), 'utf8').then(JSON.parse),
      readFile(path.join(draft, 'case-mail-delivery.sql'), 'utf8'),
    ]);
    return { before, after, sql: statements(sql) };
  }

  test('additive draft matches the frozen General baseline and current Case mail schema', async () => {
    const { before, after, sql } = await artifacts();
    assert.deepEqual(Object.keys(before.tables), ['public.mail_delivery']);
    assert.deepEqual(Object.keys(after.tables), ['public.mail_delivery']);
    assert.equal(after.prevId, before.id);
    const old = before.tables['public.mail_delivery'], current = after.tables['public.mail_delivery'];
    assert.deepEqual(Object.keys(current.columns).filter(key => !Object.hasOwn(old.columns, key)).sort(), addedColumns);
    for (const [name, column] of Object.entries(old.columns)) {
      assert.deepEqual(current.columns[name], name === 'ticket_id' ? { ...column, notNull: false } : column,
        `Existing ${name} retains its complete definition except reviewed ticket nullability`);
    }
    assert.deepEqual(sql, (await generateMigration(before, after)).map(value => value.trim()));
    const queueNotice = statements(await readFile(path.join(migrationsFolder, '0015_general_support_queue_notice.sql'), 'utf8'));
    const registeredDelivery = (await readSnapshot(15)).tables['public.mail_delivery'];
    assert.deepEqual((await generateMigration(after, { ...after, tables: { 'public.mail_delivery': registeredDelivery } }))
      .map(value => value.trim()), queueNotice);
    assert.equal(sql.filter(value => value.includes(' ADD COLUMN ')).length, 4);
    assert.ok(sql.some(value => value.includes('ALTER COLUMN "ticket_id" DROP NOT NULL')));
    assert.ok(sql.some(value => value.startsWith('CREATE UNIQUE INDEX "mail_delivery_case_recipient_uq"')));
    assert.ok(sql.some(value => value.startsWith('CREATE INDEX "mail_delivery_case_expiry_ix"')));
    for (const value of sql) {
      assert.match(value, /^(ALTER TABLE "mail_delivery"|CREATE (UNIQUE )?INDEX)/);
      assert.doesNotMatch(value, /DROP TABLE|DROP COLUMN|TRUNCATE|^INSERT|^UPDATE|^DELETE/);
    }
  });

  const columns = {
    id: 'id', kind: 'kind', sourceId: 'source_id', ticketId: 'ticket_id', requesterUserId: 'requester_user_id',
    requesterGuestId: 'requester_guest_id', recipientEmail: 'recipient_email', locale: 'locale', origin: 'origin',
    challengeGeneration: 'challenge_generation', encryptedPayload: 'encrypted_payload', expiresAt: 'expires_at',
    taxFilingCaseId: 'tax_filing_case_id', caseMessageId: 'case_message_id', membershipRevision: 'membership_revision',
    casePayloadHash: 'case_payload_hash', createdAt: 'created_at', state: 'state', payloadPurgedAt: 'payload_purged_at',
    payloadPurgeReason: 'payload_purge_reason', acceptedAt: 'accepted_at', providerMessageId: 'provider_message_id',
  };
  async function insert(client, values) {
    const entries = Object.entries(values);
    for (const [key] of entries) assert.ok(Object.hasOwn(columns, key), 'Test insert fields are explicitly bounded');
    return client.query(`INSERT INTO mail_delivery (${entries.map(([key]) => `"${columns[key]}"`).join(',')})
    VALUES (${entries.map((_, index) => `$${index + 1}`).join(',')}) RETURNING id`, entries.map(([, value]) => value));
  }

  test('populated General mail rows survive the private additive upgrade and Case constraints reject invalid data', { timeout: 120000 }, async t => {
    const fixture = await createFixture({ schema: 'empty' });
    const client = await fixture.pool.connect();
    try {
      const version = (await client.query('SHOW server_version')).rows[0].server_version;
      assert.match(version, /^18\./, 'Use existing PostgreSQL18 server tools for this planned acceptance');
      const { before, sql } = await artifacts();
      for (const statement of await generateMigration(generateDrizzleJson({}), before)) await client.query(statement);
      const now = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now;
      const oldRows = [];
      for (const kind of ['proof-code', 'received', 'staff-reply', 'resolved']) {
        const row = { id: randomUUID(), kind, sourceId: randomUUID(), ticketId: randomUUID(), recipientEmail: 'synthetic@example.invalid',
          locale: 'en', origin: 'https://example.invalid', createdAt: now,
          ...(kind === 'proof-code' ? { requesterGuestId: randomUUID(), challengeGeneration: 1,
            encryptedPayload: 'v1.synthetic-private-code', expiresAt: new Date(now.getTime() + 600000) }
            : { requesterUserId: 'synthetic-client' }) };
        await insert(client, row); oldRows.push(row);
      }
      const originals = async () => (await client.query(`SELECT id,xmin::text,ctid::text,
      (to_jsonb(d)-$1::text[])::text AS retained FROM mail_delivery d WHERE id=ANY($2::uuid[]) ORDER BY id`,
      [addedColumns, oldRows.map(row => row.id)])).rows;
      const retained = await originals();
      await client.query('BEGIN');
      try { for (const statement of sql) await client.query(statement); await client.query('COMMIT'); }
      catch (error) { await client.query('ROLLBACK'); throw error; }
      await t.test('General values, row versions, physical rows and single-requester uniqueness remain intact', async () => {
        assert.deepEqual(await originals(), retained);
        assert.equal((await client.query('SELECT count(*)::integer AS count FROM mail_delivery')).rows[0].count, 4);
        const previous = oldRows.find(row => row.kind === 'received');
        await assert.rejects(insert(client, { ...previous, id: randomUUID() }), error => error.code === '23505');
      });
      const caseRow = changes => ({ id: randomUUID(), kind: 'case-reply', sourceId: randomUUID(), ticketId: null,
        requesterUserId: 'synthetic-client', recipientEmail: 'synthetic@example.invalid', locale: 'sw', origin: 'https://example.invalid',
        taxFilingCaseId: randomUUID(), caseMessageId: randomUUID(), membershipRevision: 1, casePayloadHash: 'a'.repeat(64),
        encryptedPayload: 'case-v1.synthetic-ciphertext', expiresAt: new Date(now.getTime() + 3600000), createdAt: now, ...changes });
      await t.test('one canonical message may notify two explicitly separate client participants', async () => {
        const row = caseRow(); await insert(client, row);
        await insert(client, { ...row, id: randomUUID(), sourceId: randomUUID(), requesterUserId: 'synthetic-spouse', recipientEmail: 'synthetic+spouse@example.invalid' });
        await assert.rejects(insert(client, { ...row, id: randomUUID(), sourceId: randomUUID() }), error => error.code === '23505');
      });
      await t.test('Case fields are mandatory, positive and separate from General ticket fields', async () => {
        for (const change of [{ taxFilingCaseId: null }, { caseMessageId: null }, { membershipRevision: null }, { membershipRevision: 0 },
          { casePayloadHash: null }, { casePayloadHash: 'invalid' }, { ticketId: randomUUID() }, { requesterUserId: null },
          { requesterGuestId: randomUUID() }, { challengeGeneration: 1 }, { expiresAt: null }]) {
          await assert.rejects(insert(client, caseRow(change)), error => error.code === '23514', JSON.stringify(change));
        }
        const previous = oldRows.find(row => row.kind === 'received');
        await assert.rejects(insert(client, { ...previous, id: randomUUID(), sourceId: randomUUID(), taxFilingCaseId: randomUUID() }), error => error.code === '23514');
      });
      await t.test('Case ciphertext accepts its exact bounded maximum and rejects overflow or overlong retention', async () => {
        await insert(client, caseRow({ encryptedPayload: 'x'.repeat(786432) }));
        for (const change of [{ encryptedPayload: 'x'.repeat(786433) }, { expiresAt: new Date(now.getTime() + 604800001) },
          { expiresAt: new Date(now.getTime() - 1) }]) {
          await assert.rejects(insert(client, caseRow(change)), error => error.code === '23514');
        }
      });
      await t.test('Case payload purging retains only honest outcome metadata', async () => {
        await insert(client, caseRow({ state: 'accepted', encryptedPayload: null, payloadPurgedAt: new Date(now.getTime() + 1),
          payloadPurgeReason: 'accepted', acceptedAt: new Date(now.getTime() + 1), providerMessageId: 'synthetic-provider' }));
        for (const change of [{ encryptedPayload: null }, { encryptedPayload: null, payloadPurgedAt: now, payloadPurgeReason: 'consumed' },
          { encryptedPayload: null, payloadPurgedAt: now, payloadPurgeReason: 'expired' }]) {
          await assert.rejects(insert(client, caseRow(change)), error => error.code === '23514');
        }
        assert.deepEqual(await originals(), retained);
      });
    } finally { client.release(); await fixture.close(); }
  });
});

describe('Passkey migration', () => {
  const app = fileURLToPath(new URL('../..', import.meta.url));
  const require = createRequire(path.join(app, 'package.json'));
  const { drizzle } = require('drizzle-orm/node-postgres');
  const { migrate } = require('drizzle-orm/node-postgres/migrator');
  const { readMigrationFiles } = require('drizzle-orm/migrator');
  const migrationsFolder = path.join(app, 'migrations');
  const reportsFolder = path.join(app, '../../docs/output/.tmp/authentication');
  const credentialId = Buffer.from('Synthetic duplicate credential for migration rehearsal').toString('base64url');
  const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

  function duplicateCredential(error) {
    const seen = new Set();
    for (let current = error; current && !seen.has(current); current = current.cause) {
      seen.add(current);
      if (current.code === '23505') return true;
    }
    return false;
  }

  test('0007 refuses existing duplicate passkeys atomically and succeeds after explicit fixture repair', { timeout: 120000 }, async (t) => {
    const fixture = await createFixture({ schema: 'empty' });
    const { pool } = fixture;
    const database = drizzle({ client: pool });
    const cases = [];
    let testsComplete = false;
    let fixtureRemoved = false;
    let sourceHashes;
    t.after(async () => {
      try {
        await fixture.close();
        await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
        fixtureRemoved = true;
        t.diagnostic(`Stopped and removed disposable passkey migration fixture: ${fixture.directory}`);
      } finally {
        await mkdir(reportsFolder, { recursive: true });
        await writeFile(path.join(reportsFolder, 'passkey-migration-postgresql-probe.json'), JSON.stringify({
          status: testsComplete && fixtureRemoved ? 'PASS' : 'FAIL',
          checkedAt: new Date().toISOString(), node: process.version,
          count: cases.length, cases, sourceSha256: sourceHashes,
          fixtureDirectory: fixture.directory, fixtureStoppedAndRemoved: fixtureRemoved,
          method: 'Real installed Drizzle migrator and saved SQL on a guarded disposable Unix-socket PostgreSQL cluster. Duplicate rows are synthetic migration data, not accepted WebAuthn credentials.',
          limitations: ['No existing application database, private settings, runtime Auth request, browser, email or provider is accessed. Native registration races are covered separately.'],
        }, null, 2) + '\n');
      }
    });
    t.diagnostic(`Disposable passkey migration fixture: ${fixture.directory}; TCP disabled`);
    async function check(name, work) {
      await t.test(name, async () => {
        await work();
        cases.push({ name, passed: true });
      });
    }
    const journal = JSON.parse(await readFile(path.join(migrationsFolder, 'meta/_journal.json'), 'utf8'));
    assert.deepEqual(journal.entries.slice(0, 8).map((entry) => entry.tag), [
      '0000_authentication', '0001_authentication_evidence', '0002_authenticator_version',
      '0003_session_references', '0004_case_foundation', '0005_filing_request_names',
      '0006_tax_filing_case_names', '0007_passkey_credential_uniqueness',
    ]);
    const guardedSources = journal.entries.slice(0, 8).flatMap((entry) => [
      `${entry.tag}.sql`, `meta/${String(entry.idx).padStart(4, '0')}_snapshot.json`,
    ]);
    async function hashes() {
      return Object.fromEntries(await Promise.all(guardedSources.map(async (name) => [
        `apps/web/migrations/${name}`, sha256(await readFile(path.join(migrationsFolder, name))),
      ])));
    }
    sourceHashes = await hashes();
    const prefixFolder = path.join(fixture.directory, 'through-0006');
    const upgradeFolder = path.join(fixture.directory, 'through-0007');
    // Keep this regression scoped to the actual 0007 upgrade. Later migrations
    // belong to the separate current-chain suite and must not change this fixture.
    for (const [folder, entries] of [[prefixFolder, journal.entries.slice(0, 7)], [upgradeFolder, journal.entries.slice(0, 8)]]) {
      await mkdir(path.join(folder, 'meta'), { recursive: true });
      await writeFile(path.join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
      for (const entry of entries) {
        await writeFile(path.join(folder, `${entry.tag}.sql`), await readFile(path.join(migrationsFolder, `${entry.tag}.sql`)));
      }
    }
    async function history() {
      return (await pool.query('SELECT id,hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    }
    async function rows() {
      return (await pool.query('SELECT to_jsonb(p)::text AS row FROM public.passkey p ORDER BY id')).rows;
    }
    async function catalog() {
      return (await pool.query(`SELECT c.oid::text AS oid,c.relname AS name,c.relkind AS kind,
      pg_get_userbyid(c.relowner) AS owner,c.relacl::text AS acl,
      (SELECT json_agg(json_build_object('name',k.conname,'definition',pg_get_constraintdef(k.oid)) ORDER BY k.conname)
       FROM pg_constraint k WHERE k.conrelid=c.oid) AS constraints,
      CASE WHEN c.relkind='i' THEN pg_get_indexdef(c.oid) END AS index_definition
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','i','S') ORDER BY c.oid`)).rows;
    }
    async function indexState() {
      return (await pool.query(`SELECT to_regclass('public."passkey_credentialID_idx"') IS NOT NULL AS ordinary_index,
      EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.passkey'::regclass
        AND conname='passkey_credential_id_unique' AND contype='u' AND convalidated) AS unique_constraint,
      to_regclass('public.passkey_credential_id_unique') IS NOT NULL AS unique_index`)).rows[0];
    }
    let beforeRows;
    let beforeCatalog;
    let beforeHistory;
    await check('actual0000–0006 accepts two synthetic rows sharing a credential ID', async () => {
      await migrate(database, { migrationsFolder: prefixFolder });
      await pool.query(`INSERT INTO public."user"(id,name,email) VALUES
      ('passkey-migration-owner-A','Synthetic A','passkey-migration-A@example.invalid'),
      ('passkey-migration-owner-B','Synthetic B','passkey-migration-B@example.invalid')`);
      await pool.query(`INSERT INTO public.passkey(id,public_key,user_id,credential_id,counter,device_type,backed_up,created_at)
      VALUES ('passkey-migration-A','synthetic-public-key-A','passkey-migration-owner-A',$1,7,'singleDevice',false,$2),
      ('passkey-migration-B','synthetic-public-key-B','passkey-migration-owner-B',$1,11,'singleDevice',false,$2)`,
      [credentialId, '2026-11-07T10:11:12.123456Z']);
      beforeRows = await rows();
      beforeCatalog = await catalog();
      beforeHistory = await history();
      assert.equal(beforeRows.length, 2);
      assert.equal(beforeHistory.length, 7);
      assert.deepEqual(await indexState(), { ordinary_index: true, unique_constraint: false, unique_index: false });
    });
    await check('duplicate failure restores the old index and preserves rows, owners, keys and journal', async () => {
      await assert.rejects(migrate(database, { migrationsFolder: upgradeFolder }), duplicateCredential);
      assert.deepEqual(await rows(), beforeRows);
      assert.deepEqual(await catalog(), beforeCatalog, 'Transactional DROP INDEX must roll back, including its original OID');
      assert.deepEqual(await history(), beforeHistory);
      assert.deepEqual(await indexState(), { ordinary_index: true, unique_constraint: false, unique_index: false });
    });
    let repairedRows;
    await check('explicit fixture-only duplicate removal permits0007 without rewriting the retained credential', async () => {
      const removed = await pool.query('DELETE FROM public.passkey WHERE id=$1', ['passkey-migration-B']);
      assert.equal(removed.rowCount, 1);
      repairedRows = beforeRows.filter((entry) => JSON.parse(entry.row).id === 'passkey-migration-A');
      assert.deepEqual(await rows(), repairedRows);
      await migrate(database, { migrationsFolder: upgradeFolder });
      assert.deepEqual(await rows(), repairedRows);
      assert.deepEqual(await indexState(), { ordinary_index: false, unique_constraint: true, unique_index: true });
      const actual = (await history()).map(({ hash, createdAt }) => ({ hash, createdAt }));
      assert.deepEqual(actual, readMigrationFiles({ migrationsFolder: upgradeFolder }).map((entry) => ({ hash: entry.hash, createdAt: String(entry.folderMillis) })));
      assert.equal(actual.length, 8);
    });
    await check('the installed constraint rejects duplicate IDs within and across accounts', async () => {
      for (const userId of ['passkey-migration-owner-A', 'passkey-migration-owner-B']) {
        await assert.rejects(pool.query(`INSERT INTO public.passkey(id,public_key,user_id,credential_id,counter,device_type,backed_up)
        VALUES ($1,'synthetic-rejected-key',$2,$3,0,'singleDevice',false)`,
        [`duplicate-${userId}`, userId, credentialId]), (error) =>
          error.code === '23505' && error.constraint === 'passkey_credential_id_unique');
        assert.deepEqual(await rows(), repairedRows);
      }
    });
    await check('official migration rerun is a no-op and historical source bytes remain unchanged', async () => {
      const savedHistory = await history();
      const savedCatalog = await catalog();
      await migrate(database, { migrationsFolder: upgradeFolder });
      assert.deepEqual(await history(), savedHistory);
      assert.deepEqual(await catalog(), savedCatalog);
      assert.deepEqual(await rows(), repairedRows);
      assert.deepEqual(await hashes(), sourceHashes);
    });
    assert.equal(cases.length, 5);
    testsComplete = true;
  });
});
