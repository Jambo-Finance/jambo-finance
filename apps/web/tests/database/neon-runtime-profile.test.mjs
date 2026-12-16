import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import test, { describe, before } from 'node:test';
import { URL, fileURLToPath } from 'node:url';
import { buildNeonRuntimeGrantStatements, getNeonRuntimeProfile,
  buildNeonDocumentGrantStatements, getNeonDocumentProfile } from '../../scripts/neon-runtime-profile.mjs';
import { buildGeneralSupportMailGrantStatements, buildPgBossQueueGrantStatements } from '../../scripts/general-support-mail-permissions.mjs';
import { readNeonEffectivePrivileges, readPortableNeonSchema } from '../../scripts/preflight-neon-founders.mjs';
import {
  assertDisposableCaseDatabaseClosed,
  closeDisposableCaseDatabase,
  createDisposableRestrictedCaseDatabase,
  getDisposableCaseDatabase,
} from '../browser/disposable-case-database.mjs';
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { TextDecoder } from 'node:util';
import { createLocalAuthRuntime } from '../browser/local-auth-runtime.mjs';
import { findCapturedVerificationCode } from '../browser/captured-verification.mjs';
import { createSoftwareAuthenticator } from '../authentication/passkey-authenticator.mjs';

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
  const baseOptions = { intake: true, guidedQuestions: true, staffWorkspace: true };
  const base = getNeonRuntimeProfile(baseOptions);
  assert.deepEqual(getNeonRuntimeProfile({ ...baseOptions, intakeSubmissions: false }), base);
  for (const options of [{ intakeSubmissions: true }, { ...baseOptions, staffWorkspace: false, intakeSubmissions: true },
    { ...baseOptions, guidedQuestions: false, intakeSubmissions: true }]) {
    assert.throws(() => getNeonRuntimeProfile(options), /INVALID_RUNTIME_PROFILE_OPTIONS/);
  }
  const submissions = getNeonRuntimeProfile({ ...baseOptions, intakeSubmissions: true });
  assert.equal(submissions.version, 6);
  assert.deepEqual(submissions.tables.slice(0, base.tables.length), base.tables);
  const added = submissions.tables.slice(base.tables.length);
  assert.equal(added.length, 6);
  assert.ok(added.every(row => row.select && row.update.length === 0 && row.delete === false));
  assert.deepEqual(added.filter(row => row.insert).map(row => row.table), [
    'tax_filing_case_guided_intake_handoff', 'tax_filing_case_intake_rule_selection', 'tax_filing_case_intake_submission_versions',
  ]);
  assert.deepEqual(added.filter(row => !row.insert).map(row => row.table), [
    'tax_filing_case_intake_rule_version', 'tax_filing_case_taxslayer_mapping_version', 'tax_filing_case_intake_review_grant',
  ]);
  const original = new Set(buildNeonRuntimeGrantStatements('fixture_runtime', baseOptions));
  const delta = buildNeonRuntimeGrantStatements('fixture_runtime', { ...baseOptions, intakeSubmissions: true })
    .filter(statement => !original.has(statement));
  assert.equal(delta.length, 6);
  assert.ok(delta.every(statement => /^GRANT SELECT(?:, INSERT)? ON TABLE/.test(statement)));
  const submissionOptions = { ...baseOptions, intakeSubmissions: true };
  assert.deepEqual(getNeonRuntimeProfile({ ...submissionOptions, intakeSpousePermissions: false }), submissions);
  for (const options of [{ intakeSpousePermissions: true }, { ...baseOptions, intakeSpousePermissions: true }]) {
    assert.throws(() => getNeonRuntimeProfile(options), /INVALID_RUNTIME_PROFILE_OPTIONS/);
  }
  const permissions = getNeonRuntimeProfile({ ...submissionOptions, intakeSpousePermissions: true });
  assert.equal(permissions.version, 7);
  assert.deepEqual(permissions.tables.slice(0, -1), submissions.tables);
  assert.deepEqual(permissions.tables.at(-1), { schema: 'public', table: 'tax_filing_case_intake_spouse_permission',
    select: true, insert: true, update: [], delete: false });
  const previousGrants = new Set(buildNeonRuntimeGrantStatements('fixture_runtime', submissionOptions));
  assert.deepEqual(buildNeonRuntimeGrantStatements('fixture_runtime', { ...submissionOptions, intakeSpousePermissions: true })
    .filter(statement => !previousGrants.has(statement)), [
    'GRANT SELECT, INSERT ON TABLE "public"."tax_filing_case_intake_spouse_permission" TO "fixture_runtime"',
  ]);
});

test('Ordinary Intake Staff handoff permissions keep release approvals and evidence read only', () => {
  const option = { ordinaryIntakeStaffHandoff: true };
  const baseline = getNeonDocumentProfile('web');
  for (const profile of ['operator', 'processor']) {
    assert.throws(() => getNeonDocumentProfile(profile, option), /INVALID_DOCUMENT_RUNTIME_OPTIONS/);
  }
  assert.deepEqual(getNeonDocumentProfile('web', { ordinaryIntakeStaffHandoff: false }), baseline);
  const { tables, version } = getNeonDocumentProfile('web', option);
  assert.equal(version, 13);
  const read = name => tables.find(row => row.table === name);
  const approval = read('tax_filing_case_intake_release_approval');
  const authority = read('tax_filing_case_intake_case_authority');
  for (const row of [approval, authority]) {
    assert.ok(Array.isArray(row.select));
    assert.equal(row.insert, false);
    assert.equal(row.delete, false);
    assert.deepEqual(row.update, []);
  }
  const handoff = read('tax_filing_case_intake_staff_handoff');
  assert.deepEqual(handoff.select, ['tax_filing_case_id', 'submission_id', 'case_authority_id', 'authority_sha256']);
  assert.deepEqual(handoff.insert, handoff.select);
  assert.deepEqual(handoff.update, []);
  assert.equal(handoff.delete, false);
  assert.deepEqual(read('tax_filing_case').update, ['updated_at', 'workflow_state', 'revision']);
  assert.deepEqual(read('tax_filing_preparation_pickup').insert,
    ['id', 'case_id', 'worker_id', 'worker_revision', 'state', 'requested_at', 'decided_at']);
  assert.match(buildNeonDocumentGrantStatements('fixture_runtime', 'web', option).join('\n'),
    /GRANT INSERT \("tax_filing_case_id", "submission_id", "case_authority_id", "authority_sha256"\) ON TABLE "public"\."tax_filing_case_intake_staff_handoff"/);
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

describe('Intake runtime profile', () => {
  const role = 'fixture_intake_runtime';
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const intakeNames = ['tax_filing_case_intake', 'tax_filing_case_intake_command'];

  test('intake omission and false preserve all four released profile and SQL modes byte for byte', () => {
    for (const [options, profileHash, grantsHash] of [
      [{}, '19121e3d91b3f3654639502556847ba6484a940c4606b648ba390ce1277b683b',
        'b1a23cf8f75d35e48b476a34d0115cec0e8e257e02d8fa9cfaa7673b0a6bd5e9'],
      [{ pendingSetupCancellation: true }, '53a7e21a20565cb271a595e2be858cad4b0d609fc740d93526998377ecbf83e9',
        '96b0d508c5a1a8d866f43042e381da955b35385e183b946770913c661280a733'],
      [{ staffWorkspace: true }, 'a4bf96fdc4283d2004fc338b2d52150a8e8faea9bfef3343ba4e7b6087a9eaf2',
        '12834655711f5b93ad2c5e33c28a00c7edc330213e49b62346a5786462a54724'],
      [{ staffWorkspace: true, pendingSetupCancellation: true }, '58aabbabec9d4cd7d072fbec94b18c97d784a18724ec0cfa8e06152d14ed96b4',
        '640704b7147967ba8085cf22cab41455834e7f910c5e342d8e1fa63b27189677'],
    ]) {
      assert.equal(digest(getNeonRuntimeProfile(options)), profileHash);
      assert.equal(digest(buildNeonRuntimeGrantStatements(role, options)), grantsHash);
      for (const intake of [false, undefined]) {
        assert.deepEqual(getNeonRuntimeProfile({ ...options, intake }), getNeonRuntimeProfile(options));
        assert.deepEqual(buildNeonRuntimeGrantStatements(role, { ...options, intake }), buildNeonRuntimeGrantStatements(role, options));
      }
    }
  });

  test('intake is an explicit boolean option and cannot smuggle identifiers or optional capabilities', () => {
    for (const options of [{ intake: 'true' }, { intake: 1 }, { intake: null }, { intake: {} },
      { intake: true, typo: true }, Object.assign(Object.create({ intake: true }), {})]) {
      assert.throws(() => getNeonRuntimeProfile(options), /INVALID_RUNTIME_PROFILE_OPTIONS/);
      assert.throws(() => buildNeonRuntimeGrantStatements(role, options), /INVALID_RUNTIME_PROFILE_OPTIONS/);
    }
    for (const invalidRole of ['', 'Role', 'runtime;GRANT ALL', 'x'.repeat(64)]) {
      assert.throws(() => buildNeonRuntimeGrantStatements(invalidRole, { intake: true }), /INVALID_RUNTIME_ROLE_IDENTIFIER/);
    }
  });

  test('intake alone adds own-draft writes and only the retained-membership read needed for account timing', () => {
    const baseline = getNeonRuntimeProfile(), enabled = getNeonRuntimeProfile({ intake: true });
    assert.equal(enabled.version, 3); assert.equal(enabled.intake, true);
    assert.equal(enabled.tables.length, 18);
    assert.equal(Object.hasOwn(enabled, 'staffWorkspace'), false);
    assert.deepEqual(enabled.tables.slice(0, baseline.tables.length), baseline.tables);
    assert.deepEqual(enabled.tables.find(row => row.table === 'staff_workspace_membership'), {
      schema: 'public', table: 'staff_workspace_membership', select: true, insert: false, update: [], delete: false,
    });
    assert.deepEqual(enabled.tables.find(row => row.table === 'tax_filing_case_intake'), {
      schema: 'public', table: 'tax_filing_case_intake', select: true, insert: true,
      update: ['revision', 'filing_status', 'residence_state', 'dependent_count', 'updated_at'], delete: false,
    });
    assert.deepEqual(enabled.tables.find(row => row.table === 'tax_filing_case_intake_command'), {
      schema: 'public', table: 'tax_filing_case_intake_command', select: true, insert: true, update: [], delete: false,
    });
    assert.deepEqual(enabled.boundaries, baseline.boundaries);
  });

  test('intake composes with workspace permissions without duplicate relations or changing its existing rights', () => {
    const workspace = getNeonRuntimeProfile({ staffWorkspace: true });
    const enabled = getNeonRuntimeProfile({ staffWorkspace: true, intake: true });
    assert.equal(enabled.version, 3); assert.equal(enabled.staffWorkspace, true);
    assert.equal(enabled.tables.length, 21);
    assert.equal(new Set(enabled.tables.map(row => row.table)).size, enabled.tables.length);
    assert.deepEqual(enabled.tables.slice(0, workspace.tables.length), workspace.tables);
    assert.deepEqual(enabled.tables.slice(workspace.tables.length).map(row => row.table), intakeNames);
    assert.deepEqual(buildNeonRuntimeGrantStatements(role, { staffWorkspace: true, intake: true })
      .slice(0, buildNeonRuntimeGrantStatements(role, { staffWorkspace: true }).length),
    buildNeonRuntimeGrantStatements(role, { staffWorkspace: true }));
  });

  test('rendered intake grants are append-only for receipts and exclude ownership, workflow and identity writes', () => {
    const baseline = buildNeonRuntimeGrantStatements(role);
    const enabled = buildNeonRuntimeGrantStatements(role, { intake: true });
    assert.deepEqual(enabled.slice(0, baseline.length), baseline);
    assert.deepEqual(enabled.slice(baseline.length), [
      `GRANT SELECT ON TABLE "public"."staff_workspace_membership" TO "${role}"`,
      `GRANT SELECT, INSERT ON TABLE "public"."tax_filing_case_intake" TO "${role}"`,
      `GRANT UPDATE ("revision", "filing_status", "residence_state", "dependent_count", "updated_at") ON TABLE "public"."tax_filing_case_intake" TO "${role}"`,
      `GRANT SELECT, INSERT ON TABLE "public"."tax_filing_case_intake_command" TO "${role}"`,
    ]);
    for (const statement of enabled.slice(baseline.length)) {
      assert.doesNotMatch(statement, /\b(DELETE|TRUNCATE|REFERENCES|TRIGGER|MAINTAIN|GRANT OPTION|ALL|CREATE|ROLE)\b/);
      assert.doesNotMatch(statement, /"(?:actor_user_id|request_id|tax_filing_case_id|created_at|result_revision|workflow_state|role)"/);
    }
  });

  test('pending setup cancellation stays independent and the resulting profile remains immutable', () => {
    for (const staffWorkspace of [false, true]) {
      const options = { intake: true, staffWorkspace };
      const normal = getNeonRuntimeProfile(options);
      const cancellation = getNeonRuntimeProfile({ ...options, pendingSetupCancellation: true });
      assert.deepEqual(cancellation.tables.filter(row => row.table !== 'two_factor'), normal.tables.filter(row => row.table !== 'two_factor'));
      assert.equal(normal.tables.find(row => row.table === 'two_factor').delete, false);
      assert.equal(cancellation.tables.find(row => row.table === 'two_factor').delete, true);
      assert.throws(() => normal.tables.find(row => row.table === intakeNames[0]).update.push('created_at'), TypeError);
      assert.throws(() => normal.tables.push({ table: 'forged' }), TypeError);
    }
  });
});

describe('runtime profile cannot render injected roles or enable unreviewed document permissions', () => {
  const role = 'fixture_document_runtime';
  const safetyPrefix = 'tax_filing_case_document_';
  const preparationPrefix = 'tax_filing_preparation_';
  const revocation = ['revoked_at', 'revoked_by_user_id', 'revocation_reason'];
  const byName = (profile, name) => profile.tables.find(row => row.table === name);

  test('document capabilities are explicit, frozen and cannot broaden earlier runtime options', () => {
    const options = { intake: true, guidedQuestions: true, staffWorkspace: true, intakeSubmissions: true,
      intakeSpousePermissions: true, passkeyManagement: true, pendingSetupCancellation: true };
    const priorProfile = JSON.stringify(getNeonRuntimeProfile(options));
    const priorGrants = JSON.stringify(buildNeonRuntimeGrantStatements(role, options));
    for (const profile of ['web', 'processor', 'operator']) {
      const selected = getNeonDocumentProfile(profile);
      assert.equal(selected.additive, true);
      assert.equal(selected.profile, profile);
      assert.equal(new Set(selected.tables.map(row => row.table)).size, selected.tables.length);
      assert.ok(selected.tables.every(row => row.delete === false));
      assert.throws(() => selected.tables.push({ table: 'injected' }), TypeError);
      assert.throws(() => selected.tables[0].update.push('id'), TypeError);
      for (const statement of buildNeonDocumentGrantStatements(role, profile)) {
        assert.doesNotMatch(statement, /\b(?:DELETE|TRUNCATE|REFERENCES|TRIGGER|MAINTAIN|GRANT OPTION|CREATE|ALTER|ROLE)\b/);
        assert.doesNotMatch(statement, /"(?:drizzle|account|session|passkey|mail_delivery|audit_event)"/);
      }
    }
    assert.equal(JSON.stringify(getNeonRuntimeProfile(options)), priorProfile);
    assert.equal(JSON.stringify(buildNeonRuntimeGrantStatements(role, options)), priorGrants);
    assert.ok(!getNeonRuntimeProfile(options).tables.some(row => row.table.startsWith(safetyPrefix)
      || row.table.startsWith(preparationPrefix)));
    assert.throws(() => getNeonRuntimeProfile({ documentSafety: true }), /INVALID_RUNTIME_PROFILE_OPTIONS/);
    for (const profile of ['', 'worker', null, {}, ['web']]) {
      assert.throws(() => getNeonDocumentProfile(profile), /INVALID_DOCUMENT_RUNTIME_PROFILE/);
      assert.throws(() => buildNeonDocumentGrantStatements(role, profile), /INVALID_DOCUMENT_RUNTIME_PROFILE/);
    }
    for (const invalidRole of ['', 'Role', 'runtime;GRANT ALL', 'x'.repeat(64), null]) {
      assert.throws(() => buildNeonDocumentGrantStatements(invalidRole), /INVALID_RUNTIME_ROLE_IDENTIFIER/);
      assert.throws(() => buildPgBossQueueGrantStatements(invalidRole), /INVALID_QUEUE_ROLE_IDENTIFIER/);
    }
  });

  test('web upload and facts writes cannot administer grants or mutate retained safety history', () => {
    const profile = getNeonDocumentProfile('web');
    assert.equal(profile.tables.filter(row => row.table.startsWith(safetyPrefix)).length, 5);
    assert.equal(profile.tables.filter(row => row.table.startsWith(preparationPrefix)).length, 8);
    assert.deepEqual(profile.tables.filter(row => row.insert).map(row => row.table), [
      `${safetyPrefix}version`, `${safetyPrefix}current`, `${preparationPrefix}fact_review`,
    ]);
    assert.deepEqual(profile.tables.filter(row => row.update.length).map(row => [row.table, row.update]), [
      [`${safetyPrefix}current`, ['version_id', 'revision', 'updated_at']],
      ['tax_filing_case', ['updated_at']], ['general_support_staff_access', ['updated_at']],
    ]);
    for (const name of [`${safetyPrefix}version`, `${safetyPrefix}processing_attempt`, `${safetyPrefix}processing_result`,
      `${safetyPrefix}preview_grant`, `${preparationPrefix}fact_review`, `${preparationPrefix}fact_review_grant`]) {
      assert.deepEqual(byName(profile, name).update, []);
    }
    assert.equal(byName(profile, `${safetyPrefix}preview_grant`).insert, false);
    assert.equal(byName(profile, `${preparationPrefix}fact_review_grant`).insert, false);
    assert.equal(byName(profile, `${preparationPrefix}worker`).insert, false);
    assert.equal(profile.queue, 'producer');
    assert.deepEqual(buildNeonDocumentGrantStatements(role, 'web').slice(-3), buildPgBossQueueGrantStatements(role, 'producer'));
  });

  test('processor can append exact attempts and results and reconcile jobs without Auth or pointer writes', () => {
    const profile = getNeonDocumentProfile('processor');
    assert.deepEqual(profile.tables.map(row => row.table), ['tax_filing_case', `${safetyPrefix}version`,
      `${safetyPrefix}current`, `${safetyPrefix}processing_attempt`, `${safetyPrefix}processing_result`]);
    assert.deepEqual(profile.tables.filter(row => row.insert).map(row => row.table), [
      `${safetyPrefix}processing_attempt`, `${safetyPrefix}processing_result`,
    ]);
    assert.deepEqual(profile.tables.filter(row => row.update.length).map(row => [row.table, row.update]), [
      ['tax_filing_case', ['updated_at']],
    ]);
    assert.deepEqual(buildNeonDocumentGrantStatements(role, 'processor').slice(-3), buildPgBossQueueGrantStatements(role, 'producer'));
  });

  test('setup operator inserts bounded authority records and can only revoke grants or end enrollment and assignment', () => {
    const profile = getNeonDocumentProfile('operator');
    for (const name of [`${safetyPrefix}preview_grant`, `${preparationPrefix}fact_review_grant`, 'tax_filing_case_intake_review_grant']) {
      const row = byName(profile, name);
      assert.ok(Array.isArray(row.insert));
      assert.deepEqual(row.update, revocation);
      assert.ok(!row.update.some(column => ['id', 'user_id', 'reviewer_user_id', 'membership_revision',
        'version_id', 'case_id', 'expires_at', 'can_record', 'can_correct', 'can_approve'].includes(column)));
    }
    assert.deepEqual(byName(profile, `${preparationPrefix}worker`).update, ['revoked_at']);
    assert.deepEqual(byName(profile, `${preparationPrefix}pickup`).update, ['ended_at']);
    assert.ok(Array.isArray(byName(profile, `${preparationPrefix}access_review`).insert));
    assert.ok(Array.isArray(byName(profile, `${preparationPrefix}case`).insert));
    for (const name of [`${safetyPrefix}version`, `${safetyPrefix}current`, `${safetyPrefix}processing_attempt`,
      `${safetyPrefix}processing_result`, `${preparationPrefix}fact_review`, `${preparationPrefix}action`]) {
      assert.equal(byName(profile, name).insert, false);
      assert.deepEqual(byName(profile, name).update, []);
    }
    assert.deepEqual(byName(profile, 'user').select, ['id', 'email_verified']);
    assert.deepEqual(byName(profile, 'staff_workspace_membership').update, ['updated_at']);
    assert.equal(profile.queue, null);
    assert.ok(buildNeonDocumentGrantStatements(role, 'operator').every(statement => !statement.includes('application_jobs')));
  });

  test('Admin self-preparation is a separate Web-only opt-in preserving default profile and grant output', () => {
    for (const profile of ['web', 'processor', 'operator']) {
      const descriptor = getNeonDocumentProfile(profile);
      const statements = buildNeonDocumentGrantStatements(role, profile);
      assert.equal(Object.hasOwn(descriptor, 'adminSelfPreparation'), false);
      for (const value of [false, undefined]) {
        assert.deepEqual(getNeonDocumentProfile(profile, { adminSelfPreparation: value }), descriptor);
        assert.deepEqual(buildNeonDocumentGrantStatements(role, profile, { adminSelfPreparation: value }), statements);
      }
    }
    for (const profile of ['processor', 'operator']) {
      assert.throws(() => getNeonDocumentProfile(profile, { adminSelfPreparation: true }), /INVALID_DOCUMENT_RUNTIME_OPTIONS/);
      assert.throws(() => buildNeonDocumentGrantStatements(role, profile, { adminSelfPreparation: true }), /INVALID_DOCUMENT_RUNTIME_OPTIONS/);
    }
    for (const options of [null, [], { adminSelfPreparation: 'true' }, { adminSelfPreparation: 1 },
      { adminSelfPreparation: null }, { adminSelfPreparation: true, role: 'admin' }, Object.create({ adminSelfPreparation: true })]) {
      assert.throws(() => getNeonDocumentProfile('web', options), /INVALID_DOCUMENT_RUNTIME_OPTIONS/);
      assert.throws(() => buildNeonDocumentGrantStatements(role, 'web', options), /INVALID_DOCUMENT_RUNTIME_OPTIONS/);
    }
  });

  test('Admin admission adds exact scope, assignment and command INSERT columns and only the workflow UPDATE', () => {
    const base = getNeonDocumentProfile('web');
    const enabled = getNeonDocumentProfile('web', { adminSelfPreparation: true });
    const inserts = {
      tax_filing_preparation_case: ['case_id', 'scope_key', 'review_mode', 'consent_current', 'readiness_current',
        'primary_approver_id', 'backup_approver_id', 'operations_user_id'],
      tax_filing_preparation_pickup: ['id', 'case_id', 'worker_id', 'worker_revision', 'state', 'approver_id',
        'requested_at', 'expires_at', 'decided_at', 'ended_at', 'source_assignment_id'],
      tax_filing_preparation_action: ['actor_user_id', 'actor_session_id', 'request_id', 'operation', 'input_id',
        'pickup_id', 'target_user_id', 'payload_hash', 'occurred_at'],
    };
    assert.equal(enabled.version, 2);
    assert.equal(enabled.adminSelfPreparation, true);
    assert.equal(enabled.tables.length, base.tables.length);
    for (const row of base.tables) {
      assert.deepEqual(byName(enabled, row.table), inserts[row.table] ? { ...row, insert: inserts[row.table] }
        : row.table === 'tax_filing_case' ? { ...row, update: ['updated_at', 'workflow_state'] } : row);
    }
    assert.throws(() => byName(enabled, 'tax_filing_preparation_case').insert.push('unreviewed_column'), TypeError);
    const original = new Set(buildNeonDocumentGrantStatements(role, 'web'));
    const added = buildNeonDocumentGrantStatements(role, 'web', { adminSelfPreparation: true })
      .filter(statement => !original.has(statement));
    assert.equal(added.length, 4);
    assert.equal(added.filter(statement => statement.startsWith('GRANT INSERT (')).length, 3);
    assert.ok(added.includes(`GRANT UPDATE ("updated_at", "workflow_state") ON TABLE "public"."tax_filing_case" TO "${role}"`));
    assert.ok(added.every(statement => !/DELETE|TRUNCATE|GRANT OPTION|UPDATE ON TABLE|INSERT ON TABLE/.test(statement)));
  });

  test('Admin admission does not grant authority administration, qualification writes or existing-assignment mutation', () => {
    const base = getNeonDocumentProfile('web');
    const enabled = getNeonDocumentProfile('web', { adminSelfPreparation: true });
    for (const name of [`${preparationPrefix}worker`, `${preparationPrefix}access_review`,
      `${preparationPrefix}fact_review_grant`, `${safetyPrefix}preview_grant`, `${preparationPrefix}contributor`]) {
      const row = byName(enabled, name);
      assert.deepEqual(row, byName(base, name));
      assert.equal(row.insert, false);
      assert.deepEqual(row.update, []);
    }
    for (const name of [`${preparationPrefix}case`, `${preparationPrefix}pickup`, `${preparationPrefix}action`]) {
      assert.deepEqual(byName(enabled, name).update, []);
      assert.equal(byName(enabled, name).delete, false);
    }
    assert.equal(byName(enabled, 'tax_filing_case_intake_review_grant'), undefined);
    assert.equal(byName(enabled, 'staff_workspace_membership'), undefined);
    assert.deepEqual(enabled.boundaries, base.boundaries);
    assert.deepEqual(buildNeonDocumentGrantStatements(role, 'web', { adminSelfPreparation: true }).slice(-3),
      buildPgBossQueueGrantStatements(role, 'producer'));
  });

  test('optional document and spouse capabilities require explicit compatible runtime profiles', () => {
    const keys = ['requestedPageReplacement', 'reviewedReturn', 'practiceAuthorization', 'practiceFiling', 'spouseIntakeInvitations',
      'originalDocumentExport', 'originalDocumentExportCustody', 'manualFiling', 'preparationFees'];
    const omitted = Object.fromEntries(keys.map(key => [key, false]));
    for (const profile of ['web', 'processor', 'operator']) {
      assert.deepEqual(getNeonDocumentProfile(profile, omitted), getNeonDocumentProfile(profile));
      assert.deepEqual(buildNeonDocumentGrantStatements(role, profile, omitted), buildNeonDocumentGrantStatements(role, profile));
      for (const key of keys) {
        assert.throws(() => getNeonDocumentProfile(profile, { [key]: 'true' }), /INVALID_DOCUMENT_RUNTIME_OPTIONS/);
        if (profile === 'processor' || profile === 'operator' && key !== 'requestedPageReplacement') {
          assert.throws(() => buildNeonDocumentGrantStatements(role, profile, { [key]: true }), /INVALID_DOCUMENT_RUNTIME_OPTIONS/);
        }
      }
    }
  });

  test('manual filing and fee options grant record inserts while authority and filing evidence stay read-only', () => {
    const baseOptions = { fileRequests: true };
    const base = getNeonDocumentProfile('web', baseOptions);
    const selected = getNeonDocumentProfile('web', { ...baseOptions, manualFiling: true, preparationFees: true });
    assert.equal(selected.version, 11);
    assert.deepEqual(selected.tables.slice(0, base.tables.length), base.tables);
    const added = selected.tables.slice(base.tables.length);
    assert.equal(added.length, 7);
    assert.deepEqual(added.filter(row => row.insert).map(row => row.table), [
      'tax_filing_case_manual_filing_event', 'tax_filing_case_preparation_fee_agreement',
      'tax_filing_case_preparation_fee_invoice', 'tax_filing_case_preparation_fee_event',
    ]);
    for (const row of added) {
      assert.ok(Array.isArray(row.select));
      assert.deepEqual(row.update, []);
      assert.equal(row.delete, false);
      if (row.insert) assert.deepEqual(row.insert,
        row.select.filter(column => row.table !== 'tax_filing_case_manual_filing_event' || column !== 'recorded_at'));
    }
    const evidence = added.find(row => row.table === 'tax_filing_case_manual_filing_evidence');
    assert.ok(evidence.select.includes('transmission_binding_id'));
    assert.ok(!evidence.select.includes('custody_id'));
  });

  test('preparation fee evidence adds only the selected Web read columns', () => {
    const options = { preparationFees: true };
    const enabled = { ...options, preparationFeeEvidence: true };
    assert.throws(() => getNeonDocumentProfile('web', { preparationFeeEvidence: true }), /INVALID_DOCUMENT_RUNTIME_OPTIONS/);
    for (const profile of ['operator', 'processor']) {
      assert.throws(() => getNeonDocumentProfile(profile, enabled), /INVALID_DOCUMENT_RUNTIME_OPTIONS/);
    }
    const base = getNeonDocumentProfile('web', options);
    assert.equal(base.version, 11);
    const selected = getNeonDocumentProfile('web', enabled);
    assert.equal(selected.version, 12);
    assert.deepEqual(selected.tables.slice(0, base.tables.length), base.tables);
    const [evidence] = selected.tables.slice(base.tables.length);
    assert.equal(evidence.table, 'tax_filing_case_preparation_fee_evidence');
    assert.deepEqual(evidence.select, ['id', 'kind', 'action', 'previous_id', 'agreement_id', 'invoice_id',
      'provider_account_id', 'provider_invoice_ref', 'provider_evidence_ref', 'amount_cents', 'currency', 'status',
      'occurred_at', 'verified_at', 'checkout_origin', 'checkout_locator', 'checkout_expires_at']);
    const original = new Set(buildNeonDocumentGrantStatements(role, 'web', options));
    const added = buildNeonDocumentGrantStatements(role, 'web', enabled).filter(statement => !original.has(statement));
    assert.deepEqual(added, [`GRANT SELECT (${evidence.select.map(name => `"${name}"`).join(', ')}) `
      + `ON TABLE "public"."${evidence.table}" TO "${role}"`]);
  });

  test('original document export reads the exact grant columns and only appends its authorization record', () => {
    const baseOptions = { spouseIntakeInvitations: true };
    const options = { ...baseOptions, originalDocumentExport: true };
    const prior = getNeonDocumentProfile('web', baseOptions);
    const selected = getNeonDocumentProfile('web', options);
    assert.equal(selected.version, 6);
    assert.deepEqual(selected.tables.slice(0, prior.tables.length), prior.tables);
    const [grant, authorization] = selected.tables.slice(prior.tables.length);
    assert.equal(grant.table, 'tax_filing_case_document_original_export_grant');
    assert.deepEqual(grant.select, ['id', 'tax_filing_case_id', 'version_id', 'user_id', 'membership_revision',
      'purpose', 'granted_at', 'expires_at', 'revoked_at']);
    assert.equal(grant.insert, false);
    assert.equal(authorization.table, 'tax_filing_case_document_original_export_authorization');
    assert.equal(authorization.select, false);
    assert.deepEqual(authorization.insert, ['id', 'grant_id', 'tax_filing_case_id', 'version_id', 'user_id', 'membership_revision',
      'purpose', 'actor_session_id', 'reason', 'source_sha256', 'authorized_at']);
    const original = new Set(buildNeonDocumentGrantStatements(role, 'web', baseOptions));
    const added = buildNeonDocumentGrantStatements(role, 'web', options).filter(statement => !original.has(statement));
    const columns = list => list.map(name => `"${name}"`).join(', ');
    assert.deepEqual(added, [
      `GRANT SELECT (${columns(grant.select)}) ON TABLE "public"."${grant.table}" TO "${role}"`,
      `GRANT INSERT (${columns(authorization.insert)}) ON TABLE "public"."${authorization.table}" TO "${role}"`,
    ]);
  });

  test('original document export custody grants Web only the exact decision columns', () => {
    const table = 'tax_filing_case_document_original_export_custody';
    const options = { originalDocumentExport: true };
    const enabled = { ...options, originalDocumentExportCustody: true };
    assert.throws(() => getNeonDocumentProfile('web', { originalDocumentExportCustody: true }),
      /INVALID_DOCUMENT_RUNTIME_OPTIONS/);
    const prior = getNeonDocumentProfile('web', options);
    const selected = getNeonDocumentProfile('web', enabled);
    assert.equal(selected.version, 7);
    assert.deepEqual(selected.tables.slice(0, prior.tables.length), prior.tables);
    const statements = new Set(buildNeonDocumentGrantStatements(role, 'web', options));
    const added = buildNeonDocumentGrantStatements(role, 'web', enabled).filter(statement => !statements.has(statement));
    assert.deepEqual(added, [
      `GRANT SELECT ("tax_filing_case_id", "version_id", "retained", "hold_blocks_export", "revision") ON TABLE "public"."${table}" TO "${role}"`,
    ]);
  });

  test('private file request grants let Web insert the instruction and update only the selected slot version', () => {
    const baseOptions = { requestedPageReplacement: true, originalDocumentExport: true, originalDocumentExportCustody: true };
    const options = { ...baseOptions, fileRequests: true };
    const prior = getNeonDocumentProfile('web', baseOptions);
    const enabled = getNeonDocumentProfile('web', options);
    assert.equal(enabled.version, 9);
    assert.equal(enabled.fileRequests, true);
    assert.deepEqual(enabled.tables.slice(0, prior.tables.length), prior.tables);
    assert.deepEqual(getNeonDocumentProfile('web', { ...baseOptions, fileRequests: false }), prior);
    assert.throws(() => getNeonDocumentProfile('web', { fileRequests: 'true' }), /INVALID_DOCUMENT_RUNTIME_OPTIONS/);
    for (const profile of ['processor', 'operator']) {
      assert.throws(() => buildNeonDocumentGrantStatements(role, profile, { fileRequests: true }),
        /INVALID_DOCUMENT_RUNTIME_OPTIONS/);
    }

    const request = '"public"."tax_filing_case_file_request"';
    const slot = '"public"."tax_filing_case_file_request_slot"';
    const binding = ['id', 'tax_filing_case_id', 'submission_id', 'assignment_id', 'staff_user_id', 'staff_session_id',
      'staff_membership_revision', 'client_user_id', 'client_access_revision', 'instruction'];
    const slotFields = ['id', 'tax_filing_case_id', 'request_id', 'position', 'tag', 'allowed_content_types'];
    const columns = names => names.map(name => `"${name}"`).join(', ');
    const earlierGrants = new Set(buildNeonDocumentGrantStatements(role, 'web', baseOptions));
    assert.deepEqual(buildNeonDocumentGrantStatements(role, 'web', options).filter(statement => !earlierGrants.has(statement)), [
      `GRANT SELECT (${columns([...binding, 'created_at'])}) ON TABLE ${request} TO "${role}"`,
      `GRANT INSERT (${columns(binding)}) ON TABLE ${request} TO "${role}"`,
      `GRANT SELECT (${columns([...slotFields, 'version_id'])}) ON TABLE ${slot} TO "${role}"`,
      `GRANT INSERT (${columns(slotFields)}) ON TABLE ${slot} TO "${role}"`,
      `GRANT UPDATE ("version_id") ON TABLE ${slot} TO "${role}"`,
    ]);
  });

  test('spouse invitation grants leave the existing Web profile intact and limit updates to acceptance and revocation', () => {
    const previousOptions = { practiceFiling: true };
    const options = { ...previousOptions, spouseIntakeInvitations: true };
    const prior = getNeonDocumentProfile('web', previousOptions);
    const selected = getNeonDocumentProfile('web', options);
    assert.equal(prior.version, 4);
    assert.equal(selected.version, 5);
    assert.deepEqual(selected.tables.slice(0, prior.tables.length), prior.tables);
    const added = selected.tables.slice(prior.tables.length);
    assert.deepEqual(added.map(row => row.table), [
      'tax_filing_case_intake_spouse_invitation', 'tax_filing_case_intake_spouse_invitation_command',
    ]);
    const [invitation, command] = added;
    assert.deepEqual([invitation.select.length, command.select.length], [16, 9]);
    assert.deepEqual(invitation.insert, invitation.select);
    assert.deepEqual(command.insert, command.select);
    assert.deepEqual(invitation.update, ['accepted_by_user_id', 'accepted_at', 'revoked_by_user_id', 'revoked_at']);
    assert.deepEqual(command.update, []);
    assert.equal(invitation.delete, false);
    assert.equal(command.delete, false);
    const statements = buildNeonDocumentGrantStatements(role, 'web', options)
      .filter(statement => statement.includes('tax_filing_case_intake_spouse_invitation'));
    assert.deepEqual(statements.map(statement => statement.split(' (')[0]),
      ['GRANT SELECT', 'GRANT INSERT', 'GRANT UPDATE', 'GRANT SELECT', 'GRANT INSERT']);
  });

  test('Web grants only exact reads, append-only history and the existing case workflow-state column', () => {
    const reviewOptions = { adminSelfPreparation: true, requestedPageReplacement: true, reviewedReturn: true, practiceAuthorization: true };
    const options = { ...reviewOptions, practiceFiling: true };
    const prior = getNeonDocumentProfile('web', { adminSelfPreparation: true });
    const selected = getNeonDocumentProfile('web', options);
    const reviewProfile = getNeonDocumentProfile('web', reviewOptions);
    assert.equal(reviewProfile.version, 3);
    assert.equal(selected.version, 4);
    const filingEvent = 'tax_filing_case_filing_practice_event';
    const reviewWithoutFilingEvent = reviewProfile.tables.filter(row => row.table !== filingEvent);
    assert.deepEqual(selected.tables.slice(0, reviewWithoutFilingEvent.length), reviewWithoutFilingEvent);
    assert.deepEqual(reviewProfile.tables.filter(row => row.table === filingEvent), [{
      schema: 'public', table: filingEvent, select: ['case_id', 'action'], insert: false, update: [], delete: false,
    }]);
    const eventGrants = opts => buildNeonDocumentGrantStatements(role, 'web', opts)
      .filter(statement => statement.includes(`"public"."${filingEvent}"`));
    assert.deepEqual(eventGrants({}), []);
    assert.deepEqual(eventGrants({ reviewedReturn: true }), [
      `GRANT SELECT ("case_id", "action") ON TABLE "public"."${filingEvent}" TO "${role}"`,
    ]);
    assert.deepEqual(eventGrants({ ...reviewOptions, practiceFiling: false }), eventGrants({ reviewedReturn: true }));
    assert.deepEqual(eventGrants(options), eventGrants({ practiceFiling: true }));
    assert.deepEqual(selected.tables.slice(0, prior.tables.length), prior.tables);
    assert.deepEqual(byName(getNeonDocumentProfile('web', { requestedPageReplacement: true }), 'tax_filing_case').update,
      ['updated_at', 'workflow_state']);
    const additions = selected.tables.slice(prior.tables.length);
    const expected = {
      tax_filing_case_intake_page_request: [21, true],
      tax_filing_case_intake_page_response: [11, true],
      tax_filing_case_reviewed_return_artifact: [12, false],
      tax_filing_case_reviewed_return_grant: [10, false],
      tax_filing_case_reviewed_return_version: [7, true],
      tax_filing_case_reviewed_return_event: [14, true],
      identity_review_subject: [9, false],
      identity_practice_signer_grant: [11, false],
      identity_practice_authorization: [14, true],
      identity_practice_authorization_command: [5, true],
      tax_filing_case_filing_practice_artifact: [11, false],
      tax_filing_case_filing_practice_grant: [9, false],
      tax_filing_case_filing_practice_event: [24, true],
    };
    assert.deepEqual(additions.map(row => row.table), Object.keys(expected));
    for (const row of additions) {
      const [count, append] = expected[row.table];
      assert.equal(row.select.length, count);
      assert.equal(new Set(row.select).size, count);
      assert.deepEqual(row.insert, append ? row.select : false);
      assert.deepEqual(row.update, []);
      assert.equal(row.delete, false);
      const statements = buildNeonDocumentGrantStatements(role, 'web', options)
        .filter(statement => statement.includes(`"public"."${row.table}"`));
      assert.deepEqual(statements.map(statement => statement.split(' (')[0]), append ? ['GRANT SELECT', 'GRANT INSERT'] : ['GRANT SELECT']);
    }
    assert.deepEqual(byName(selected, 'identity_practice_authorization_command').insert,
      ['actor_user_id', 'request_id', 'payload_hash', 'authorization_id', 'created_at']);
    assert.equal(byName(selected, 'identity_review_input'), undefined);
    assert.equal(byName(selected, 'identity_review_evidence_version'), undefined);
  });

  test('operator can set the replacement flag only when issuing an existing preparation grant', () => {
    const table = 'tax_filing_preparation_fact_review_grant';
    const base = getNeonDocumentProfile('operator');
    const enabled = getNeonDocumentProfile('operator', { requestedPageReplacement: true });
    assert.deepEqual(enabled.tables, base.tables.map(row => row.table === table
      ? { ...row, insert: [...row.insert, 'can_request_replacement'] } : row));
    const prior = new Set(buildNeonDocumentGrantStatements(role, 'operator'));
    const additional = buildNeonDocumentGrantStatements(role, 'operator', { requestedPageReplacement: true })
      .filter(statement => !prior.has(statement));
    assert.equal(additional.length, 1);
    assert.match(additional[0], /^GRANT INSERT \(.+"can_request_replacement"\) ON TABLE "public"\."tax_filing_preparation_fact_review_grant" TO "fixture_document_runtime"$/);
  });

  test('document producer uses exactly the owning thirteen job columns including heartbeat and no queue administration', () => {
    const grants = buildPgBossQueueGrantStatements(role, 'producer');
    assert.deepEqual(grants, [
      `GRANT USAGE ON SCHEMA "application_jobs" TO "${role}"`,
      `GRANT INSERT ("id", "name", "data", "policy", "retry_limit", "retry_delay", "retry_backoff", "retry_delay_max", "expire_seconds", "heartbeat_seconds", "deletion_seconds", "keep_until", "start_after")
      ON TABLE "application_jobs"."job" TO "${role}"`,
      `GRANT SELECT ON TABLE "application_jobs"."job" TO "${role}"`,
    ]);
    assert.ok(grants.every(statement => !/UPDATE|DELETE|ALL TABLES|CREATE|"public"|"queue"/.test(statement)));
  });

  test('queue-only worker reuses released PgBoss rights without Mail or Auth permissions and leaves Mail defaults intact', () => {
    const queue = buildPgBossQueueGrantStatements(role, 'worker');
    assert.ok(queue.every(statement => statement.includes('"application_jobs"') && !statement.includes('"public"')));
    for (const staffDelivery of [false, true]) {
      const mail = buildGeneralSupportMailGrantStatements(role, 'worker', { staffDelivery });
      assert.deepEqual(mail.filter(statement => statement.includes('ON TABLE "application_jobs"')
        || statement.includes('ON ALL TABLES IN SCHEMA "application_jobs"')), queue.slice(1));
      assert.ok(mail.some(statement => statement.includes('"public"."mail_delivery"')));
    }
    const oldWeb = buildGeneralSupportMailGrantStatements(role, 'web');
    assert.ok(oldWeb.includes(`GRANT INSERT ("id", "name", "data", "policy", "retry_limit", "retry_delay", "retry_backoff", "retry_delay_max", "expire_seconds", "deletion_seconds", "keep_until", "start_after", "priority") ON TABLE "application_jobs"."job" TO "${role}"`));
    const oldOperator = buildGeneralSupportMailGrantStatements(role, 'operator');
    assert.ok(oldOperator.includes(`GRANT INSERT ("id", "name", "data", "policy", "retry_limit", "retry_delay", "retry_backoff", "retry_delay_max", "expire_seconds", "deletion_seconds", "keep_until", "start_after") ON TABLE "application_jobs"."job" TO "${role}"`));
    assert.ok([...oldWeb, ...oldOperator].every(statement => !statement.includes('heartbeat_seconds')));
    assert.throws(() => buildPgBossQueueGrantStatements(role, 'operator'), /INVALID_QUEUE_RUNTIME_PROFILE/);
  });
});

describe('Passkey permissions', () => {
  describe('Passkey runtime profile', () => {
    test('passkey management is an explicit opt-in preserving existing profile descriptors and grant bytes', () => {
      for (const staffWorkspace of [false, true]) for (const intake of [false, true]) {
        const options = { pendingSetupCancellation: true, staffWorkspace, intake };
        const prior = getNeonRuntimeProfile(options);
        const before = JSON.stringify(prior);
        assert.deepEqual(getNeonRuntimeProfile({ ...options, passkeyManagement: false }), prior);
        assert.deepEqual(buildNeonRuntimeGrantStatements('runtime_fixture', { ...options, passkeyManagement: false }),
          buildNeonRuntimeGrantStatements('runtime_fixture', options));
        const managed = getNeonRuntimeProfile({ ...options, passkeyManagement: true });
        assert.equal(managed.version, 4);
        assert.equal(managed.passkeyManagement, true);
        assert.equal(JSON.stringify(prior), before, 'Selecting management cannot mutate a frozen earlier profile.');
        for (const row of prior.tables) {
          const next = managed.tables.find(value => value.table === row.table);
          assert.deepEqual(next, row.table === 'passkey' ? { ...row, update: ['counter', 'name'], delete: true } : row);
        }
        assert.equal(Object.isFrozen(managed.tables.find(row => row.table === 'passkey').update), true);
      }
    });

    test('management grants passkey naming and deletion without credential, ownership or general role writes', () => {
      const statements = buildNeonRuntimeGrantStatements('runtime_fixture', { passkeyManagement: true });
      const keyStatements = statements.filter(value => value.includes('"passkey"'));
      assert.deepEqual(keyStatements, [
        'GRANT SELECT, INSERT, DELETE ON TABLE "public"."passkey" TO "runtime_fixture"',
        'GRANT UPDATE ("counter", "name") ON TABLE "public"."passkey" TO "runtime_fixture"',
      ]);
      assert(!keyStatements.some(value => /UPDATE ON TABLE|credential_id|public_key|user_id|TRUNCATE|GRANT OPTION/.test(value)));
      assert.deepEqual(statements.filter(value => !value.includes('"passkey"')),
        buildNeonRuntimeGrantStatements('runtime_fixture').filter(value => !value.includes('"passkey"')));
    });

    test('invalid management options cannot silently select a permissive capability', () => {
      for (const value of [1, 'true', null, {}, []]) {
        assert.throws(() => getNeonRuntimeProfile({ passkeyManagement: value }), /INVALID_RUNTIME_PROFILE_OPTIONS/);
      }
    });
  });

  describe('Passkey permission operator', () => {
    let permissions;
    before(async () => {
      permissions = await import('../../scripts/passkey-permissions.mjs');
    });

    const owner = 'jambo_migration_owner';
    const history = [{ hash: 'reviewed-migration-hash', createdAt: '1794260668945' }];
    const passkeyColumns = ['id', 'name', 'public_key', 'user_id', 'credential_id', 'counter',
      'device_type', 'backed_up', 'transports', 'created_at', 'aaguid'];
    const forbidden = ['references', 'selectGrant', 'insertGrant', 'updateGrant',
      'referencesGrant', 'truncate', 'trigger', 'maintain'];

    function pendingState() {
      const column = name => ({ relation: 'public.passkey', column: name, select: true, insert: true,
        update: name === 'counter', delete: false, ...Object.fromEntries(forbidden.map(key => [key, false])) });
      return {
        identity: { database: 'neondb', role: owner, login: owner, version: 180006 },
        roles: { rolname: 'jambo_web', rolcanlogin: true, rolsuper: false, rolcreatedb: false,
          rolcreaterole: false, rolreplication: false, rolbypassrls: false, membership: false,
          database_owner: false, database_create: false, database_temp: false },
        runtimeOid: '16385',
        schema: { version: 1, tables: [{ schema: 'public', name: 'passkey', rls: false, forceRls: false,
          columns: passkeyColumns.map(name => ({ name })), triggers: [], constraints: [], indexes: [] }] },
        effective: {
          columns: [...passkeyColumns.map(column), { ...column('updated_at'), relation: 'public.staff_access',
            insert: false, update: true }],
          schemas: [{ schema: 'public', usage: true, create: false }, { schema: 'drizzle', usage: false, create: false }],
          sequences: [],
        },
        relations: [{ relation: 'public.passkey', owner }, { relation: 'public.staff_access', owner }],
        acls: [{ relation: 'public.passkey', column: '', grantor: owner, grantee: '16385', privilege: 'SELECT', grantable: false }],
        other: { schemas: [], database_acl: 'saved-database-acl', defaults: null, future_grants: false, security_definer: false },
        history: globalThis.structuredClone(history),
        records: { user: { count: '2', versions: 'user-row-versions' }, passkey: { count: '3', versions: 'passkey-row-versions' } },
      };
    }

    function transactionFixture(states, { failQuery, locked = true } = {}) {
      const events = [];
      let index = 0;
      const client = { async query(sql) {
        events.push(sql);
        if (failQuery?.(sql)) throw new Error('Synthetic transport failure; never publish this raw message.');
        return { rows: [{ locked }] };
      } };
      const inspect = async actual => {
        assert.equal(actual, client, 'Every inspection must use the caller connection.');
        events.push('INSPECT');
        assert(index < states.length, 'Unexpected metadata reread or automatic retry.');
        return globalThis.structuredClone(states[index++]);
      };
      return { client, events, inspect, inspections: () => index };
    }

    test('the CLI defaults to preview and rejects alternate targets or ambiguous modes', () => {
      assert.deepEqual(permissions.parsePasskeyPermissionArguments([]), { apply: false, help: false });
      assert.deepEqual(permissions.parsePasskeyPermissionArguments(['--apply']), { apply: true, help: false });
      assert.deepEqual(permissions.parsePasskeyPermissionArguments(['--help']), { apply: false, help: true });
      for (const args of [null, ['--apply', '--apply'], ['--help', '--apply'], ['--role', 'neondb_owner'], ['--host=x'], ['--reset']]) {
        assert.throws(() => permissions.parsePasskeyPermissionArguments(args), /INVALID_PASSKEY_PERMISSION_ARGUMENTS/);
      }
    });

    test('the activation contains only the selected column UPDATE and table DELETE grants', () => {
      assert.deepEqual(permissions.passkeyPermissionStatements, [
        'GRANT UPDATE ("name") ON TABLE "public"."passkey" TO "jambo_web"',
        'GRANT DELETE ON TABLE "public"."passkey" TO "jambo_web"',
      ]);
      assert.equal(Object.isFrozen(permissions.passkeyPermissionStatements), true);
    });

    test('the expected delta preserves account records and independent permissions without mutating its input', () => {
      const before = pendingState(), original = globalThis.structuredClone(before);
      const after = permissions.expectedPasskeyPermissionState(before);
      assert.equal(permissions.assertPasskeyPermissionState(before, { history }), 'pending');
      assert.equal(permissions.assertPasskeyPermissionState(after, { history }), 'active');
      assert.deepEqual(before, original);
      assert.deepEqual(after.records, before.records);
      assert.deepEqual(after.other, before.other);
      assert.deepEqual(after.history, before.history);
      assert.deepEqual(after.effective.columns.filter(row => row.relation !== 'public.passkey'),
        before.effective.columns.filter(row => row.relation !== 'public.passkey'));
      assert.equal(after.acls.length - before.acls.length, 2);
      assert.deepEqual(permissions.expectedPasskeyPermissionState(after), after, 'Planning twice cannot duplicate ACL rows.');
    });

    test('unsafe target, role, schema and inherited authority are rejected', () => {
      const changes = [
        state => { state.identity.database = 'other_database'; },
        state => { state.identity.login = 'neondb_owner'; },
        state => { state.roles.rolsuper = true; },
        state => { state.roles.membership = true; },
        state => { state.relations[0].owner = 'jambo_web'; },
        state => { state.schema.tables[0].columns.pop(); },
        state => { state.schema.tables[0].triggers.push({ name: 'unreviewed_trigger' }); },
        state => { state.effective.schemas[0].create = true; },
        state => { state.effective.columns[0].updateGrant = true; },
        state => { state.acls[0].grantee = '0'; },
        state => { state.other.future_grants = true; },
        state => { state.other.security_definer = true; },
      ];
      for (const change of changes) {
        const state = pendingState(); change(state);
        assert.throws(() => permissions.assertPasskeyPermissionState(state, { history }));
      }
      assert.throws(() => permissions.assertPasskeyPermissionState(pendingState(), { history: [] }), /UNEXPECTED_PASSKEY_MIGRATION_HISTORY/);
    });

    test('credential and ownership columns cannot gain UPDATE through the management activation', () => {
      for (const name of passkeyColumns.filter(name => !['name', 'counter'].includes(name))) {
        const state = permissions.expectedPasskeyPermissionState(pendingState());
        state.effective.columns.find(row => row.relation === 'public.passkey' && row.column === name).update = true;
        assert.throws(() => permissions.assertPasskeyPermissionState(state, { history }), /UNSAFE_PASSKEY_COLUMN_ACCESS/, name);
      }
    });

    test('runtime DELETE grant options are denied while unrelated owner grant options remain intact', () => {
      const before = pendingState();
      const ownerGrant = { relation: 'public.session', column: '', grantor: owner,
        grantee: '16384', privilege: 'DELETE', grantable: true };
      before.acls.push(ownerGrant);
      assert.equal(permissions.assertPasskeyPermissionState(before, { history }), 'pending');
      const after = permissions.expectedPasskeyPermissionState(before);
      assert.equal(permissions.assertPasskeyPermissionState(after, { history }), 'active');
      assert(after.acls.some(row => JSON.stringify(row) === JSON.stringify(ownerGrant)));
      const unsafe = pendingState();
      unsafe.acls.push({ ...ownerGrant, grantee: unsafe.runtimeOid });
      assert.throws(() => permissions.assertPasskeyPermissionState(unsafe, { history }), /UNSAFE_PASSKEY_INHERITED_ACCESS/);
    });

    test('partial or inconsistent prior activation stops before any grant', async () => {
      for (const mutation of [
        state => { state.effective.columns.find(row => row.column === 'name').update = true; },
        state => { for (const row of state.effective.columns.filter(row => row.relation === 'public.passkey')) row.delete = true; },
        state => { state.effective.columns[0].delete = true; },
      ]) {
        const state = pendingState(); mutation(state);
        const fixture = transactionFixture([state]);
        await assert.rejects(permissions.runPasskeyPermissionChange(fixture.client, { apply: true, inspect: fixture.inspect, history }),
          /PARTIAL_PASSKEY_PERMISSIONS/);
        assert.equal(fixture.events.some(sql => sql.startsWith('GRANT ')), false);
        assert.equal(fixture.events.at(-1), 'ROLLBACK');
      }
    });

    test('preview inspects one read-only transaction without issuing grants or a commit', async () => {
      const fixture = transactionFixture([pendingState()]);
      const receipt = await permissions.runPasskeyPermissionChange(fixture.client, { inspect: fixture.inspect, history });
      assert.equal(fixture.events[0], 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      assert.equal(fixture.events.at(-1), 'ROLLBACK');
      assert.equal(fixture.inspections(), 1);
      assert.equal(fixture.events.some(sql => sql.startsWith('GRANT ') || sql === 'COMMIT'), false);
      assert.deepEqual({ status: receipt.status, mode: receipt.mode, grants: receipt.grants }, { status: 'pending', mode: 'preview', grants: 0 });
    });

    test('an already active target is verified without replaying the grants', async () => {
      const fixture = transactionFixture([permissions.expectedPasskeyPermissionState(pendingState())]);
      const receipt = await permissions.runPasskeyPermissionChange(fixture.client, { apply: true, inspect: fixture.inspect, history });
      assert.equal(receipt.status, 'active'); assert.equal(receipt.grants, 0);
      assert.equal(fixture.events.at(-1), 'ROLLBACK');
      assert.equal(fixture.events.some(sql => sql.startsWith('GRANT ') || sql === 'COMMIT'), false);
    });

    test('activation verifies the exact delta on the same connection before committing both grants', async () => {
      const before = pendingState(), after = permissions.expectedPasskeyPermissionState(before);
      const fixture = transactionFixture([before, after]);
      const receipt = await permissions.runPasskeyPermissionChange(fixture.client, { apply: true, inspect: fixture.inspect, history });
      assert.deepEqual(fixture.events.filter(sql => sql.startsWith('GRANT ')), permissions.passkeyPermissionStatements);
      assert(fixture.events.indexOf('INSPECT') < fixture.events.indexOf(permissions.passkeyPermissionStatements[0]));
      assert.equal(fixture.events.at(-2), 'INSPECT'); assert.equal(fixture.events.at(-1), 'COMMIT');
      assert.equal(fixture.inspections(), 2);
      assert.equal(receipt.status, 'active'); assert.equal(receipt.grants, 2);
      assert.equal(receipt.exactDeltaVerified, true); assert.equal(receipt.accountRecordsPreserved, true);
    });

    test('a failed second grant rolls back the whole activation and never reports success', async () => {
      const fixture = transactionFixture([pendingState()], { failQuery: sql => sql === permissions.passkeyPermissionStatements[1] });
      await assert.rejects(permissions.runPasskeyPermissionChange(fixture.client, { apply: true, inspect: fixture.inspect, history }), /Synthetic transport failure/);
      assert.equal(fixture.inspections(), 1);
      assert.equal(fixture.events.includes('COMMIT'), false);
      assert.equal(fixture.events.at(-1), 'ROLLBACK');
    });

    test('postflight detects unrelated privilege or account-row drift and rolls back', async () => {
      for (const mutation of [
        state => { state.effective.columns.find(row => row.relation === 'public.staff_access').insert = true; },
        state => { state.records.user.versions = 'unexpected-row-write'; },
        state => { state.other.database_acl = 'unexpected-grant'; },
      ]) {
        const before = pendingState(), after = permissions.expectedPasskeyPermissionState(before); mutation(after);
        const fixture = transactionFixture([before, after]);
        await assert.rejects(permissions.runPasskeyPermissionChange(fixture.client, { apply: true, inspect: fixture.inspect, history }),
          /UNEXPECTED_PASSKEY_PERMISSION_DELTA/);
        assert.equal(fixture.events.includes('COMMIT'), false);
        assert.equal(fixture.events.at(-1), 'ROLLBACK');
      }
    });

    test('a held permission-writer lease prevents inspection and writes', async () => {
      const fixture = transactionFixture([], { locked: false });
      await assert.rejects(permissions.runPasskeyPermissionChange(fixture.client, { apply: true, inspect: fixture.inspect, history }), /PASSKEY_PERMISSION_WRITER_BUSY/);
      assert.equal(fixture.inspections(), 0);
      assert.equal(fixture.events.some(sql => sql.startsWith('GRANT ')), false);
      assert.equal(fixture.events.at(-1), 'ROLLBACK');
    });

    test('an uncertain commit has a fixed inspection-required error and never replays writes', async () => {
      const before = pendingState();
      const fixture = transactionFixture([before, permissions.expectedPasskeyPermissionState(before)], { failQuery: sql => sql === 'COMMIT' });
      await assert.rejects(permissions.runPasskeyPermissionChange(fixture.client, { apply: true, inspect: fixture.inspect, history }),
        { message: 'PASSKEY_PERMISSION_COMMIT_UNCONFIRMED' });
      assert.equal(fixture.events.filter(sql => sql === 'COMMIT').length, 1);
      assert.deepEqual(fixture.events.filter(sql => sql.startsWith('GRANT ')), permissions.passkeyPermissionStatements);
      assert.equal(fixture.inspections(), 2);
      assert.equal(fixture.events.at(-1), 'ROLLBACK');
    });

    test('help exits without private inputs and invalid arguments expose only a fixed code', () => {
      const script = fileURLToPath(new URL('../../scripts/passkey-permissions.mjs', import.meta.url));
      const output = execFileSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
      assert.match(output, /Default: read-only preview/);
      assert.throws(() => execFileSync(process.execPath, [script, '--password=synthetic-secret'], { encoding: 'utf8', stdio: 'pipe' }), error => {
        assert.equal(error.status, 1);
        assert.equal(error.stdout, '');
        const value = JSON.parse(error.stderr);
        assert.equal(value.code, 'INVALID_PASSKEY_PERMISSION_ARGUMENTS');
        assert.equal(value.committed, false); assert.equal(value.inspectBeforeRetry, false);
        assert.equal(error.stderr.includes('synthetic-secret'), false);
        return true;
      });
    });
  });
});

describe('Restricted Auth runtime', () => {
  // Native SQL acceptance for the candidate runtime role, never a release tool.
  const require = createRequire(import.meta.url);
  const authRequire = createRequire(require.resolve('better-auth'));
  const { createOTP } = authRequire('@better-auth/utils/otp');
  const { base32 } = authRequire('@better-auth/utils/base32');
  const { Headers, Request, fetch: savedFetch } = globalThis;
  const origin = 'http://localhost:3497';
  const password = 'Synthetic-Restricted-Profile-Password-92!';
  const email = 'restricted-native-profile@example.invalid';
  const pendingEmail = 'restricted-native-pending@example.invalid';
  const profile = getNeonRuntimeProfile();

  class CookieJar {
    values = new Map();
    update(headers) {
      for (const entry of headers.getSetCookie()) {
        const [first] = entry.split(';');
        const equal = first.indexOf('=');
        const name = first.slice(0, equal), value = first.slice(equal + 1);
        if (!value || /max-age=0/i.test(entry)) this.values.delete(name);
        else this.values.set(name, value);
      }
    }
    header() { return [...this.values].map(([name, value]) => `${name}=${value}`).join('; '); }
  }

  // Observe real driver errors without retaining SQL, bound values or messages.
  // Native hooks may sanitize the response; the actual PostgreSQL SQLSTATE still
  // proves that removing a grant caused the failure rather than a mocked adapter.
  async function observeSqlErrors(pool) {
    const observed = [], instrumented = new WeakSet();
    function instrument(client) {
      if (instrumented.has(client)) return;
      instrumented.add(client);
      const query = client.query;
      const record = error => {
        if (typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)) {
          const name = error.message?.match(/^permission denied for (?:table|relation) ([a-z_]+)$/)?.[1];
          const table = profile.tables.some(row => row.table === name) ? name : null;
          observed.push({ code: error.code, table });
        }
        return error;
      };
      client.query = function (statement, ...args) {
        const callback = args.at(-1);
        if (typeof callback === 'function') {
          return query.call(client, statement, ...args.slice(0, -1), (error, result) => {
            if (error) record(error);
            callback(error, result);
          });
        }
        const result = query.call(client, statement, ...args);
        return result && typeof result.catch === 'function'
          ? result.catch(error => { record(error); throw error; }) : result;
      };
    }
    pool.on('connect', instrument);
    const client = await pool.connect();
    try { instrument(client); } finally { client.release(); }
    return observed;
  }

  test('actual native Auth accepts the shared restricted runtime profile and exposes missing grants',
    { timeout: 120_000 }, async t => {
      const handle = await createDisposableRestrictedCaseDatabase({ workspace: true });
      const target = getDisposableCaseDatabase(handle), owner = target.ownerPool;
      let local, externalAttempts = 0;
      t.after(async () => {
        globalThis.fetch = savedFetch;
        try { if (local) await local.close(); }
        finally {
          await closeDisposableCaseDatabase(handle);
          await assertDisposableCaseDatabaseClosed(handle);
        }
      });
      globalThis.fetch = async () => { externalAttempts++; throw new Error('External HTTP is forbidden in restricted native acceptance.'); };
      local = await createLocalAuthRuntime({ origin, plannedEmails: [email, pendingEmail], disposableDatabase: handle,
        acceptRecipient: recipient => [email, pendingEmail].includes(recipient),
        additionalExports: `
        export { acknowledgeRecoveryCodes } from './authentication/recovery-code-acknowledgement';
        export { readAccountSetupStatus } from './authentication/account-setup';
        export { readSessionPolicyStatus } from './authentication/session-access';
      `,
      });
      const pool = local.runtime.getDatabase().$client;
      const errors = await observeSqlErrors(pool);
      const context = await local.auth.$context;
      let requestNumber = 0, userId, primaryJar = new CookieJar(), enrollment, totpSecret, currentBatch, credential;
      const headersFor = (jar, ip) => new Headers({ origin, host: new URL(origin).host,
        cookie: jar.header(), 'user-agent': 'restricted-native-acceptance',
        // Every ordinary operation gets an independent documentation /64. The
        // dedicated limiter test alone intentionally repeats one IP/path bucket.
        'x-forwarded-for': ip ?? `2001:db8:cafe:${(++requestNumber).toString(16)}::1`,
      });
      async function call(endpoint, body, jar = new CookieJar(), { ip, url } = {}) {
        const headers = headersFor(jar, ip);
        if (body !== undefined) headers.set('content-type', 'application/json');
        const response = await local.native(() => local.auth.handler(new Request(url ?? `${origin}/api/auth${endpoint}`, {
          method: body === undefined ? 'GET' : 'POST', headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'manual',
        })));
        jar.update(response.headers);
        const text = await response.text();
        let data;
        try { data = JSON.parse(text); } catch { data = null; }
        return { response, status: response.status, data, jar };
      }
      const successful = result => assert.equal(result.status, 200,
        `Native request failed with status ${result.status}; safe code ${result.data?.code ?? 'none'}; PostgreSQL errors ${JSON.stringify(errors)}`);
      const status = jar => local.native(() => local.runtime.readSessionPolicyStatus(headersFor(jar), 'client'));
      async function verifyMailbox(recipient) {
        await local.settle();
        const message = local.messages.find(value => value.to === recipient);
        assert.ok(message, 'The configured email transport must capture the actual native verification message.');
        const otp = findCapturedVerificationCode(message);
        const verified = await call('/email-otp/verify-email', { email: recipient, otp });
        successful(verified);
        assert.equal(verified.data.status, true);
        assert.equal(verified.data.token, null);
        assert.equal(verified.data.user.email, recipient);
        assert.equal(verified.data.user.emailVerified, true);
        assert.equal(verified.response.headers.getSetCookie().length, 0);
      }
      async function signInWithTotp(jar = new CookieJar()) {
        const pending = await call('/sign-in/email', { email, password }, jar);
        successful(pending); assert.equal(pending.data.twoFactorRedirect, true);
        const verified = await call('/two-factor/verify-totp', { code: await createOTP(totpSecret).totp() }, jar);
        successful(verified);
        return jar;
      }

      await t.test('the actual login has only the explicit candidate table and column privileges', async () => {
        const identity = (await pool.query(`SELECT current_user AS role,session_user AS login,
        current_database() AS database,current_setting('server_version_num')::int AS version,
        inet_server_addr() AS address`)).rows[0];
        assert.equal(identity.role, target.settings.runtimeRole); assert.equal(identity.login, identity.role);
        assert.equal(identity.database, 'postgres'); assert.equal(identity.address, null);
        assert.equal(identity.version, target.metadata.serverVersionNum);
        assert.equal(target.metadata.runtimeProfile, 'restricted');
        t.diagnostic(`Native acceptance PostgreSQL server_version_num=${identity.version}; shared candidate profile version=${profile.version}.`);
        assert.equal(context.rateLimit.enabled, true); assert.equal(context.options.rateLimit.storage, 'database');
        for (const row of profile.tables) {
          const name = `${row.schema}.${row.table}`;
          const rights = (await pool.query(`SELECT has_table_privilege(current_user,$1,'SELECT') AS read,
          has_table_privilege(current_user,$1,'INSERT') AS insert,
          has_table_privilege(current_user,$1,'UPDATE') AS broad_update,
          has_table_privilege(current_user,$1,'DELETE') AS delete`, [name])).rows[0];
          assert.deepEqual(rights, { read: row.select, insert: row.insert, broad_update: false, delete: row.delete }, name);
          const columns = (await pool.query(`SELECT a.attname AS name FROM pg_attribute a
          WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped
          AND has_column_privilege(current_user,a.attrelid,a.attname,'UPDATE') ORDER BY a.attname`, [name])).rows.map(value => value.name);
          assert.deepEqual(columns, [...row.update].sort(), `${name} exact UPDATE columns`);
        }
        assert.equal((await pool.query(`SELECT has_schema_privilege(current_user,'public','CREATE') AS create,
        has_schema_privilege(current_user,'drizzle','USAGE') AS migration_schema`)).rows[0].create, false);
        assert.equal((await pool.query(`SELECT has_schema_privilege(current_user,'drizzle','USAGE') AS allowed`)).rows[0].allowed, false);
      });

      await t.test('native signup, captured verification and verified password login use the restricted role', async () => {
        successful(await call('/sign-up/email', { name: 'Synthetic Restricted Native Person', email, password }));
        assert.equal((await owner.query('SELECT email_verified FROM "user" WHERE email=$1', [email])).rows[0].email_verified, false);
        const denied = await call('/sign-in/email', { email, password });
        assert.equal(denied.status, 403); assert.equal(denied.data.code, 'EMAIL_NOT_VERIFIED');
        await verifyMailbox(email);
        const loggedIn = await call('/sign-in/email', { email, password }, primaryJar); successful(loggedIn);
        const current = await call('/get-session', undefined, primaryJar); successful(current);
        userId = current.data.user.id;
        assert.equal(current.data.user.emailVerified, true);
        assert.equal((await status(primaryJar)).reason, 'ACCOUNT_SETUP_REQUIRED');
        assert.equal(errors.length, 0, 'The normal native lifecycle must not rely on swallowed SQL permission errors.');
      });

      await t.test('a real missing reference INSERT privilege rolls native login back without a usable cookie', async () => {
        const ownedState = async () => (await owner.query(`SELECT
        (SELECT count(*)::int FROM session WHERE user_id=$1) AS sessions,
        (SELECT count(*)::int FROM session_reference WHERE user_id=$1) AS references,
        (SELECT count(*)::int FROM sign_in_policy WHERE user_id=$1) AS policies`, [userId])).rows[0];
        const before = await ownedState();
        const start = errors.length;
        await owner.query(`REVOKE INSERT ON public.session_reference FROM "${target.settings.runtimeRole}"`);
        let result;
        try { result = await call('/sign-in/email', { email, password }); }
        finally { await owner.query(`GRANT INSERT ON public.session_reference TO "${target.settings.runtimeRole}"`); }
        assert.equal(result.status, 503);
        assert.equal(result.data.code, 'PASSWORD_OPERATION_UNAVAILABLE');
        assert.equal(result.response.headers.getSetCookie().length, 0);
        assert.ok(errors.slice(start).some(error => error.code === '42501' && error.table === 'session_reference'));
        assert.deepEqual(await ownedState(), before);
        assert.equal((await call('/get-session', undefined, result.jar)).data, null);
      });

      await t.test('native TOTP enrollment, verification and exact-batch acknowledgement establish current proof', async () => {
        const start = errors.length;
        const enabled = await call('/two-factor/enable', { password }, primaryJar); successful(enabled);
        enrollment = enabled.data;
        assert.equal(enrollment.backupCodes.length, 10); assert.ok(enrollment.recoveryCodesVersion);
        const encodedSecret = new URL(enrollment.totpURI).searchParams.get('secret'); assert.ok(encodedSecret);
        // The pinned OTP helper takes the original UTF-8 string, while its QR
        // URI exposes that same string encoded as base32 for authenticator apps.
        totpSecret = new TextDecoder().decode(base32.decode(encodedSecret));
        successful(await call('/two-factor/verify-totp', { code: await createOTP(totpSecret).totp() }, primaryJar));
        await local.native(() => local.runtime.acknowledgeRecoveryCodes(headersFor(primaryJar), enrollment.recoveryCodesVersion));
        currentBatch = enrollment.recoveryCodesVersion;
        const state = await local.native(() => local.runtime.readAccountSetupStatus(headersFor(primaryJar)));
        assert.equal(state.authenticator, 'verified'); assert.equal(state.setupComplete, true);
        assert.equal(state.session.factorMethod, 'totp'); assert.equal(state.recoveryCodesAcknowledgedVersion, currentBatch);
        assert.ok(['active', 'warning'].includes((await status(primaryJar)).state));
        assert.deepEqual(errors.slice(start), []);
      });

      await t.test('native wrong-TOTP failures commit the counter, enforce account lockout and clear an expired lock', async () => {
        const start = errors.length, otp = createOTP(totpSecret);
        let wrongCode = '000000';
        while (await otp.verify(wrongCode)) wrongCode = String(Number(wrongCode) + 1).padStart(6, '0');
        for (let attempt = 1; attempt <= 10; attempt++) {
          const jar = new CookieJar();
          const pending = await call('/sign-in/email', { email, password }, jar);
          successful(pending); assert.equal(pending.data.twoFactorRedirect, true);
          const rejected = await call('/two-factor/verify-totp', { code: wrongCode }, jar);
          assert.equal(rejected.status, 401); assert.equal(rejected.data.code, 'INVALID_CODE');
          const factor = (await owner.query('SELECT failed_verification_count,locked_until FROM two_factor WHERE user_id=$1', [userId])).rows[0];
          assert.equal(factor.failed_verification_count, attempt);
          if (attempt < 10) assert.equal(factor.locked_until, null);
          else assert.ok(factor.locked_until.getTime() > Date.now());
        }
        const blockedJar = new CookieJar();
        successful(await call('/sign-in/email', { email, password }, blockedJar));
        const blocked = await call('/two-factor/verify-totp', { code: await otp.totp() }, blockedJar);
        assert.equal(blocked.status, 429); assert.equal(blocked.data.code, 'ACCOUNT_TEMPORARILY_LOCKED');
        // Only fixture time is aged; the next native handler performs the real
        // conditional expiry/reset writes through the restricted runtime role.
        await owner.query("UPDATE two_factor SET locked_until=clock_timestamp()-interval '1 second' WHERE user_id=$1", [userId]);
        successful(await call('/two-factor/verify-totp', { code: await otp.totp() }, blockedJar));
        assert.deepEqual((await owner.query('SELECT failed_verification_count,locked_until FROM two_factor WHERE user_id=$1', [userId])).rows[0],
          { failed_verification_count: 0, locked_until: null });
        assert.deepEqual(errors.slice(start), []);
      });

      await t.test('native recovery regeneration changes the exact batch; stale acknowledgement rejects and current acknowledgement succeeds', async () => {
        const start = errors.length;
        const generated = await call('/two-factor/generate-backup-codes', { password }, primaryJar); successful(generated);
        assert.notEqual(generated.data.recoveryCodesVersion, currentBatch);
        assert.equal(generated.data.backupCodes.length, 10);
        await assert.rejects(local.native(() => local.runtime.acknowledgeRecoveryCodes(headersFor(primaryJar), currentBatch)),
          error => error.statusCode === 409 && error.body.code === 'RECOVERY_CODES_CHANGED');
        currentBatch = generated.data.recoveryCodesVersion;
        enrollment.backupCodes = generated.data.backupCodes;
        await local.native(() => local.runtime.acknowledgeRecoveryCodes(headersFor(primaryJar), currentBatch));
        assert.ok(['active', 'warning'].includes((await status(primaryJar)).state));
        assert.deepEqual(errors.slice(start), []);
      });

      await t.test('native password plus TOTP and recovery sign-ins bind their actual current generations', async () => {
        const start = errors.length;
        const totpJar = await signInWithTotp();
        assert.ok(['active', 'warning'].includes((await status(totpJar)).state));
        const recoveryJar = new CookieJar();
        const pending = await call('/sign-in/email', { email, password }, recoveryJar); successful(pending);
        assert.equal(pending.data.twoFactorRedirect, true);
        successful(await call('/two-factor/verify-backup-code', { code: enrollment.backupCodes[0] }, recoveryJar));
        assert.equal((await status(recoveryJar)).reason, 'RECOVERY_SESSION_RESTRICTED');
        const current = await call('/get-session', undefined, recoveryJar); successful(current);
        const proof = (await owner.query(`SELECT s.factor_method,s.factor_authenticator_version,s.factor_recovery_codes_version,
        u.authenticator_version,u.recovery_codes_version FROM session s JOIN "user" u ON u.id=s.user_id WHERE s.id=$1`,
        [current.data.session.id])).rows[0];
        assert.equal(proof.factor_method, 'recovery-code');
        assert.equal(proof.factor_authenticator_version, proof.authenticator_version);
        assert.equal(proof.factor_recovery_codes_version, proof.recovery_codes_version);
        const reuseJar = new CookieJar();
        successful(await call('/sign-in/email', { email, password }, reuseJar));
        assert.notEqual((await call('/two-factor/verify-backup-code', { code: enrollment.backupCodes[0] }, reuseJar)).status, 200);
        assert.deepEqual(errors.slice(start), []);
      });

      await t.test('signed software WebAuthn registration and authentication write only the permitted credential fields', async () => {
        const start = errors.length;
        credential = createSoftwareAuthenticator();
        const options = await call('/passkey/generate-register-options', undefined, primaryJar); successful(options);
        assert.equal(options.data.authenticatorSelection.userVerification, 'required');
        const registered = await call('/passkey/verify-registration',
          { response: credential.registration(options.data, { origin }) }, primaryJar); successful(registered);
        const jar = new CookieJar();
        const challenge = await call('/passkey/generate-authenticate-options', undefined, jar); successful(challenge);
        assert.equal(challenge.data.userVerification, 'required');
        const signedIn = await call('/passkey/verify-authentication',
          { response: credential.authentication(challenge.data, { origin }) }, jar); successful(signedIn);
        const state = await status(jar); assert.ok(['active', 'warning'].includes(state.state));
        const proof = (await owner.query(`SELECT s.factor_method,s.factor_passkey_id,p.id,p.counter
        FROM session s JOIN passkey p ON p.id=s.factor_passkey_id WHERE s.id=$1`, [signedIn.data.session.id])).rows[0];
        assert.equal(proof.factor_method, 'passkey'); assert.equal(proof.factor_passkey_id, registered.data.id);
        assert.ok(proof.counter > 0);
        assert.deepEqual(errors.slice(start), []);
      });

      await t.test('native database limiter persists and enforces its actual repeated-path attempt cap', async () => {
        const start = errors.length, ip = '192.0.2.254';
        const results = [];
        // The planned address passes the fixture's signup policy; missing required
        // fields still exercise native validation and its database-backed limiter.
        for (let index = 0; index < 4; index++) results.push(await call('/sign-up/email', { email }, new CookieJar(), { ip }));
        assert.ok(results.slice(0, 3).every(result => result.status === 400));
        assert.equal(results[3].status, 429);
        assert.ok(Number(results[3].response.headers.get('x-retry-after')) > 0);
        assert.ok((await owner.query('SELECT count(*)::int AS n FROM rate_limit WHERE count>=3')).rows[0].n > 0);
        assert.deepEqual(errors.slice(start), []);
      });

      await t.test('native handlers clean expired verification, limiter and session rows without broader grants', async () => {
        const start = errors.length;
        const verificationBefore = new Set((await owner.query('SELECT id FROM verification')).rows.map(row => row.id));
        const expiredJar = new CookieJar();
        successful(await call('/sign-in/email', { email, password }, expiredJar));
        const challengeIds = (await owner.query('SELECT id FROM verification')).rows.map(row => row.id)
          .filter(id => !verificationBefore.has(id));
        assert.ok(challengeIds.length > 0);
        await owner.query("UPDATE verification SET expires_at=clock_timestamp()-interval '1 second' WHERE id=ANY($1::text[])", [challengeIds]);
        const rejected = await call('/two-factor/verify-totp', { code: await createOTP(totpSecret).totp() }, expiredJar);
        assert.equal(rejected.status, 401); assert.equal(rejected.data.code, 'INVALID_TWO_FACTOR_COOKIE');
        assert.equal((await owner.query('SELECT count(*)::int AS n FROM verification WHERE id=ANY($1::text[])', [challengeIds])).rows[0].n, 0);

        const limiterBefore = new Set((await owner.query('SELECT id FROM rate_limit')).rows.map(row => row.id));
        for (const ip of ['192.0.2.252', '192.0.2.253']) successful(await call('/get-session', undefined, new CookieJar(), { ip }));
        const limiterIds = (await owner.query('SELECT id FROM rate_limit')).rows.map(row => row.id)
          .filter(id => !limiterBefore.has(id));
        assert.equal(limiterIds.length, 2);
        await owner.query(`UPDATE rate_limit SET last_request=floor(extract(epoch FROM clock_timestamp()-interval '4 hours')*1000)::bigint
        WHERE id=ANY($1::text[])`, [limiterIds]);
        successful(await call('/get-session', undefined, new CookieJar(), { ip: '192.0.2.252' }));
        await local.settle();
        assert.equal((await owner.query('SELECT count(*)::int AS n FROM rate_limit WHERE id=ANY($1::text[])', [limiterIds])).rows[0].n, 1,
          'Native window rollover retains the reset row and prunes its expired peer.');

        const sessionJar = await signInWithTotp();
        const current = await call('/get-session', undefined, sessionJar); successful(current);
        const sessionId = current.data.session.id;
        await owner.query("UPDATE session SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [sessionId]);
        const expired = await call('/get-session', undefined, sessionJar); successful(expired); assert.equal(expired.data, null);
        assert.equal((await owner.query('SELECT count(*)::int AS n FROM session WHERE id=$1', [sessionId])).rows[0].n, 0);
        assert.equal((await owner.query('SELECT count(*)::int AS n FROM session_reference WHERE native_session_id=$1', [sessionId])).rows[0].n, 1);
        assert.deepEqual(errors.slice(start), []);
      });

      await t.test('pending authenticator cancellation requires the one explicit optional DELETE grant', async () => {
        successful(await call('/sign-up/email', { name: 'Synthetic Pending Native Person', email: pendingEmail, password }));
        await verifyMailbox(pendingEmail);
        const pendingJar = new CookieJar();
        successful(await call('/sign-in/email', { email: pendingEmail, password }, pendingJar));
        successful(await call('/two-factor/enable', { password }, pendingJar));
        const before = (await owner.query('SELECT id FROM two_factor WHERE user_id=(SELECT id FROM "user" WHERE email=$1)', [pendingEmail])).rows;
        const start = errors.length;
        const denied = await call('/two-factor/disable', { password }, pendingJar);
        assert.equal(denied.status, 500);
        assert.ok(errors.slice(start).some(error => error.code === '42501' && error.table === 'two_factor'));
        assert.deepEqual((await owner.query('SELECT id FROM two_factor WHERE user_id=(SELECT id FROM "user" WHERE email=$1)', [pendingEmail])).rows, before);
        // Apply the reviewed optional profile on this same fresh synthetic role.
        // It adds only DELETE(two_factor), never broad Auth CRUD or ownership.
        for (const statement of buildNeonRuntimeGrantStatements(target.settings.runtimeRole, { pendingSetupCancellation: true })) {
          await owner.query(statement);
        }
        const optionalStart = errors.length;
        successful(await call('/two-factor/disable', { password }, pendingJar));
        assert.deepEqual(errors.slice(optionalStart), []);
        assert.equal((await owner.query('SELECT count(*)::int AS n FROM two_factor WHERE user_id=(SELECT id FROM "user" WHERE email=$1)', [pendingEmail])).rows[0].n, 0);
        assert.equal((await local.native(() => local.runtime.readAccountSetupStatus(headersFor(pendingJar)))).authenticator, 'absent');
      });

      await t.test('the optional pending-cancellation grant never authorizes native removal of an active factor', async () => {
        const start = errors.length;
        const factorState = async () => (await owner.query(`SELECT id,verified,
        encode(sha256(secret::bytea),'hex') AS secret_hash,
        encode(sha256(backup_codes::bytea),'hex') AS codes_hash FROM two_factor WHERE user_id=$1`, [userId])).rows;
        const before = await factorState();
        const rejected = await call('/two-factor/disable', { password }, primaryJar);
        assert.equal(rejected.status, 403); assert.equal(rejected.data.code, 'AUTHENTICATOR_REPLACEMENT_REQUIRED');
        assert.deepEqual(await factorState(), before);
        assert.deepEqual(errors.slice(start), []);
      });

      await t.test('native group logout deletes live sessions, retains references and invalidates the presented cookie', async () => {
        const start = errors.length;
        const current = await call('/get-session', undefined, primaryJar); successful(current);
        const sessionId = current.data.session.id;
        successful(await call('/sign-out', {}, primaryJar));
        assert.equal((await call('/get-session', undefined, primaryJar)).data, null);
        assert.equal((await owner.query('SELECT count(*)::int AS n FROM session WHERE id=$1', [sessionId])).rows[0].n, 0);
        assert.equal((await owner.query('SELECT count(*)::int AS n FROM session_reference WHERE native_session_id=$1', [sessionId])).rows[0].n, 1);
        assert.deepEqual(errors.slice(start), []);
      });

      await t.test('native acceptance leaves unsupported administration, object creation and retained history rewriting denied', async () => {
        for (const statement of ['UPDATE "user" SET email=email', 'UPDATE account SET password=password',
          'UPDATE passkey SET user_id=user_id', 'UPDATE session SET user_id=user_id',
          'DELETE FROM "user"', 'DELETE FROM account', 'DELETE FROM passkey', 'DELETE FROM session_reference',
          'DELETE FROM sign_in_policy', 'UPDATE staff_access SET can_manage_support=true',
          'DELETE FROM tax_filing_case_message', 'UPDATE audit_event SET action=action',
          'TRUNCATE verification', 'CREATE TABLE public.unapproved_native_table(id integer)',
          'SELECT * FROM drizzle.__drizzle_migrations']) {
          await assert.rejects(pool.query(statement), error => error.code === '42501');
        }
        assert.equal(externalAttempts, 0);
        assert.ok(local.messages.every(message => [email, pendingEmail].includes(message.to)));
        await local.settle();
        await local.assertSourceUnchanged();
      });
      t.diagnostic('Actual server.ts + Better Auth 1.7.19; captured invalid-domain mail; software WebAuthn only; no browser/hardware/provider/Neon claim.');
    });
});
