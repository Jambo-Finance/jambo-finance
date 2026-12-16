import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { buildNeonRuntimeGrantStatements } from '../../scripts/neon-runtime-profile.mjs';
import { createIntakeRuntime } from './tax-filing-case-intake-fixture.mjs';
import { createFixture } from './fixture.mjs';
import { copyIntakeMigrationPrefix } from './migration-prefix.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const appRequire = createRequire(path.join(app, 'package.json'));
const ts = appRequire('typescript');
const { generateDrizzleJson, generateMigration } = appRequire('drizzle-kit/api');
const { drizzle } = appRequire('drizzle-orm/node-postgres');
const { sql } = appRequire('drizzle-orm');
const { migrate } = appRequire('drizzle-orm/node-postgres/migrator');
const { readMigrationFiles } = appRequire('drizzle-orm/migrator');
const file = name => path.join(app, 'src', `${name}.ts`);
const schemas = ['authentication', 'session-references', 'sign-in-policy', 'staff-access',
  'tax-filing-cases', 'tax-filing-case-messages', 'audit-events', 'staff-workspace', 'tax-filing-case-intake'];
export const identityReviewTables = Object.freeze([
  'identity_review_subject', 'identity_review_case_association', 'identity_review_input',
  'identity_review_evidence_version', 'identity_review_submission', 'identity_review_reviewer_grant',
  'identity_review_claim', 'identity_review_decision', 'identity_review_command', 'identity_review_event',
]);
export const identityReviewRuntimeRole = 'fixture_identity_review_runtime';
export const identityReviewReceiptSecret = 'Synthetic-Identity-Review-Receipt-Key-Only-For-Disposable-Fixtures';

async function loader(names, replacements = new Map(), origin) {
  const compiled = new Map();
  for (const name of names) compiled.set(file(name), ts.transpileModule(await readFile(file(name), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    fileName: file(name),
  }).outputText);
  const modules = new Map();
  function load(filename) {
    if (replacements.has(filename)) return replacements.get(filename);
    if (modules.has(filename)) return modules.get(filename).exports;
    assert.ok(compiled.has(filename), `Unapproved identity-review fixture import: ${filename}`);
    const entry = { exports: {} }; modules.set(filename, entry);
    const require = name => {
      if (name === 'server-only') return {};
      if (name.startsWith('@/')) return load(file(name.slice(2)));
      if (!name.startsWith('.')) return appRequire(name);
      const target = path.resolve(path.dirname(filename), name);
      if (name.endsWith('.ts')) return load(target);
      if (name.endsWith('.js')) {
        const stem = target.slice(0, -3);
        const source = [`${stem}.ts`, `${stem}.tsx`].find(candidate => compiled.has(candidate) || replacements.has(candidate));
        assert.ok(source, `Unapproved identity-review fixture import: ${name}`);
        return load(source);
      }
      return load(`${target}.ts`);
    };
    if (filename === file('configuration/authentication-access') || filename === file('server/identity-review/services')) {
      const environment = Object.freeze({ NODE_ENV: 'production', BETTER_AUTH_URL: origin,
        BETTER_AUTH_SECRET: identityReviewReceiptSecret, HOSTNAME: 'localhost', PORT: '3000' });
      new Function('require', 'module', 'exports', 'process', compiled.get(filename))(
        require, entry, entry.exports, Object.freeze({ env: environment }));
    } else new Function('require', 'module', 'exports', compiled.get(filename))(require, entry, entry.exports);
    return entry.exports;
  }
  return name => load(file(name));
}

export async function identityReviewSchemaSnapshot() {
  const load = await loader([...schemas, 'identity-review'].map(name => `database/${name}`));
  const baseline = Object.assign({}, ...schemas.map(name => load(`database/${name}`)));
  const before = generateDrizzleJson(baseline);
  const current = generateDrizzleJson({ ...baseline, ...load('database/identity-review') });
  for (const [name, table] of Object.entries(before.tables)) assert.deepEqual(current.tables[name], table,
    `The identity module must preserve existing schema ${name}`);
  assert.deepEqual(Object.keys(current.tables).filter(name => !Object.hasOwn(before.tables, name)).sort(),
    identityReviewTables.map(name => `public.${name}`).sort());
  return current;
}

export async function identityReviewDraftStatements() {
  const source = await readFile(new URL('../../migrations/0030_identity_review.sql', import.meta.url), 'utf8');
  return ownedIdentityMigrationStatements(source, identityReviewTables);
}

function ownedIdentityMigrationStatements(source, tables) {
  // Apply the numbered source on the intentionally frozen 0010 fixture. Only
  // these Identity tables/indexes and their generated foreign keys are allowed.
  const statements = source.split('--> statement-breakpoint').map(value => value.trim()).filter(Boolean);
  for (const statement of statements) {
    const table = statement.match(/^CREATE TABLE "([a-z_]+)"/)
      ?? statement.match(/^CREATE (?:UNIQUE )?INDEX "[a-z_]+" ON "([a-z_]+)"/)
      ?? statement.match(/^ALTER TABLE "([a-z_]+)" ADD CONSTRAINT "[a-z_]+" FOREIGN KEY /);
    assert.ok(table && tables.includes(table[1]), 'Only the exact registered Identity tables may be changed.');
    assert.doesNotMatch(statement, /\b(?:GRANT|REVOKE|TRUNCATE|CREATE ROLE|DROP|INSERT INTO|DELETE FROM)\b/i);
    assert.doesNotMatch(statement.replace(/;\s*$/, ''), /;/, 'Each generated chunk must contain one statement.');
  }
  assert.deepEqual(statements.filter(value => /^CREATE TABLE/.test(value))
    .map(value => value.match(/^CREATE TABLE "([a-z_]+)"/)[1]).sort(), [...tables].sort());
  return statements;
}

export async function createIdentityReviewFixture() {
  const fixture = await createFixture({ schema: 'empty' });
  try {
    // Rehearse the numbered Identity source on its reviewed 0010 baseline. Later migrations
    // remain covered by the registered chain tests.
    const migrationsFolder = await copyIntakeMigrationPrefix(fixture.directory);
    await migrate(drizzle({ client: fixture.pool }), { migrationsFolder });
    const applied = (await fixture.pool.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    assert.deepEqual(applied, readMigrationFiles({ migrationsFolder }).map(row => ({ hash: row.hash, createdAt: String(row.folderMillis) })));
    assert.equal((await fixture.pool.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'")).rows[0].n, 21);
    return fixture;
  } catch (error) {
    try { await fixture.close(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Identity fixture setup and cleanup failed', { cause: cleanupError });
    }
    throw error;
  }
}

export async function installIdentityReviewFixtureRole(owner) {
  assert.equal(owner.options.user, 'tax_filing_case_schema_fixture');
  assert.match(owner.options.host, /^\/tmp\/tax-filing-case-schema-[A-Za-z0-9]+$/);
  await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  await owner.query(`CREATE ROLE ${identityReviewRuntimeRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  // Keep the intake baseline. Membership has one harmless UPDATE column solely
  // because the existing real Staff guard's FOR SHARE requires an UPDATE right;
  // no membership state/role/revision/provisioning writer is granted here.
  for (const statement of buildNeonRuntimeGrantStatements(identityReviewRuntimeRole, { intake: true })) await owner.query(statement);
  await owner.query(`GRANT UPDATE (updated_at) ON staff_workspace_membership TO ${identityReviewRuntimeRole}`);
}

export async function applyIdentityReviewFixtureDraft(owner, runtimeRole = identityReviewRuntimeRole) {
  assert.equal(owner.options.user, 'tax_filing_case_schema_fixture');
  assert.match(runtimeRole, /^fixture_[a-z_]+$/);
  assert.match(owner.options.host, /^\/tmp\/tax-filing-case-schema-[A-Za-z0-9]+$/);
  const statements = await identityReviewDraftStatements();
  const snapshot = await identityReviewSchemaSnapshot();
  for (const statement of statements) await owner.query(statement);
  const actual = (await owner.query(`SELECT tablename FROM pg_tables
    WHERE schemaname='public' AND tablename LIKE 'identity_review_%' ORDER BY tablename`)).rows.map(row => row.tablename);
  assert.deepEqual(actual, [...identityReviewTables].sort());
  // Check real DDL column presence/nullability against the actual schema source;
  // referential/check constraints are exercised with writes in the service suite.
  for (const name of identityReviewTables) {
    const columns = (await owner.query(`SELECT column_name AS name,is_nullable AS nullable
      FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY column_name`, [name])).rows;
    const expected = Object.values(snapshot.tables[`public.${name}`].columns)
      .map(column => ({ name: column.name, nullable: column.notNull ? 'NO' : 'YES' }))
      .sort((left, right) => left.name.localeCompare(right.name));
    assert.deepEqual(columns, expected, `Hand-authored draft columns must match ${name}`);
  }
  for (const table of identityReviewTables) {
    const privileges = table === 'identity_review_reviewer_grant' ? 'SELECT' : 'SELECT, INSERT';
    await owner.query(`GRANT ${privileges} ON TABLE "${table}" TO ${runtimeRole}`);
  }
  await owner.query(`GRANT UPDATE (taxpayer_user_id,current_input_revision,revision,updated_at)
    ON identity_review_subject TO ${runtimeRole}`);
  await owner.query(`GRANT UPDATE (revision,ended_at,ended_by_user_id,end_reason)
    ON identity_review_claim TO ${runtimeRole}`);
  // This table belongs only to the disposable harness. It proves a document
  // callback's writes use the protected caller transaction and roll back.
  await owner.query(`CREATE TABLE fixture_identity_document_marker (
    id uuid PRIMARY KEY, stage text NOT NULL CHECK (stage IN ('issue','complete')))`);
  await owner.query(`GRANT SELECT,INSERT ON fixture_identity_document_marker TO ${runtimeRole}`);
  // Evidence gate updates and reviewer-grant writes are deliberately absent.
}

export async function applyPracticeAuthorizationFixtureDraft(owner, runtimeRole = identityReviewRuntimeRole) {
  assert.equal(owner.options.user, 'tax_filing_case_schema_fixture');
  assert.match(runtimeRole, /^fixture_[a-z_]+$/);
  assert.match(owner.options.host, /^\/tmp\/tax-filing-case-schema-[A-Za-z0-9]+$/);
  const source = await readFile(new URL('../../migrations/0031_identity_practice_authorizations.sql', import.meta.url), 'utf8');
  const tables = ['identity_practice_signer_grant', 'identity_practice_authorization', 'identity_practice_authorization_command'];
  const statements = ownedIdentityMigrationStatements(source, tables);
  const names = [...schemas, 'identity-review', 'identity-practice-authorizations'];
  const load = await loader(names.map(name => `database/${name}`));
  const snapshot = generateDrizzleJson(Object.assign({}, ...names.map(name => load(`database/${name}`))));
  const before = await identityReviewSchemaSnapshot();
  for (const [name, table] of Object.entries(before.tables)) assert.deepEqual(snapshot.tables[name], table);
  assert.deepEqual(Object.keys(snapshot.tables).filter(name => !Object.hasOwn(before.tables, name)).sort(),
    tables.map(name => `public.${name}`).sort());
  for (const statement of statements) await owner.query(statement);
  for (const name of tables) {
    const columns = (await owner.query(`SELECT column_name AS name,is_nullable AS nullable
      FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY column_name`, [name])).rows;
    const expected = Object.values(snapshot.tables[`public.${name}`].columns)
      .map(column => ({ name: column.name, nullable: column.notNull ? 'NO' : 'YES' }))
      .sort((left, right) => left.name.localeCompare(right.name));
    assert.deepEqual(columns, expected, `Hand-authored practice draft columns must match ${name}`);
  }
  await owner.query(`GRANT SELECT ON identity_practice_signer_grant TO ${runtimeRole}`);
  await owner.query(`GRANT SELECT,INSERT ON identity_practice_authorization,identity_practice_authorization_command TO ${runtimeRole}`);
}

export async function createIdentityReviewRuntime(pool, options) {
  const runtime = await createIntakeRuntime(pool, options);
  try {
    const names = [...schemas, 'identity-review', 'identity-practice-authorizations', 'general-support'].map(name => `database/${name}`);
    names.push('server/authentication/account-session-policy', 'server/authentication/own-account',
      'server/tax-filing-cases/transactions', 'server/staff-workspace/access', 'server/staff-workspace/validation',
      'server/tax-filing-cases/document-model', 'features/client-account/intake-contracts',
      'server/general-support/capabilities', 'server/identity-review/custody', 'server/identity-review/errors',
      'server/identity-review/policy', 'server/identity-review/services', 'server/identity-review/handler',
      'server/identity-review/practice-authorization', 'server/tax-filing-cases/reviewed-return-model',
      'features/client-account/residence-states',
      'configuration/authentication-access', 'server/authentication/session-policy-handler',
      'server/tax-filing-cases/request', 'app/api/account/identity-review/route', 'app/api/staff/identity-review/route');
    const replacements = new Map([
      [file('server/database'), { getDatabase: () => runtime.database }],
      [file('server/tax-filing-cases/case-lists'), {
        countStaffCasePage: runtime.countStaffCasePage,
        readWorkspaceCaseInbox: runtime.readWorkspaceCaseInbox,
      }],
      [file('server/authentication/current-session'), {
        resolveCurrentSession: runtime.resolveCurrentSession, recheckCurrentSession: runtime.recheckCurrentSession,
      }],
      [file('server/authentication/session-access'), {
        recheckSessionAccess: runtime.recheckSessionAccess,
        lockResourceSessionAccess: runtime.lockResourceSessionAccess,
        lockDashboardSessionAccess: runtime.lockDashboardSessionAccess,
        readSessionPolicyStatus: runtime.readSessionPolicyStatus,
        lockCurrentSignIn: runtime.lockCurrentSignIn, recordSessionActivity: runtime.recordSessionActivity,
      }],
      [file('server/staff-session/policy-selection'), { selectApplicationSessionPolicy: runtime.selectApplicationSessionPolicy }],
      [file('server/staff-session/founder-evidence'), { hasRetainedFounderEvidence: runtime.hasRetainedFounderEvidence,
        retainedFounderEvidencePredicate: runtime.retainedFounderEvidencePredicate }],
    ]);
    const load = await loader(names, replacements, runtime.caseRequestOrigin);
    return { ...runtime, ...load('server/identity-review/services'), ...load('server/authentication/own-account'),
      ...load('server/identity-review/practice-authorization'), ...load('server/tax-filing-cases/reviewed-return-model'),
      ...load('server/identity-review/handler'),
      clientIdentityRoute: load('app/api/account/identity-review/route'),
      staffIdentityRoute: load('app/api/staff/identity-review/route') };
  } catch (error) { runtime.close(); throw error; }
}

export async function loadIdentityReviewClientModules() {
  const load = await loader(['features/client-identity/contracts', 'features/client-identity/practice-authorization-contracts',
    'features/client-identity/http-client', 'features/client-identity/controller', 'lib/route-identifiers']);
  return { ...load('features/client-identity/http-client'), ...load('features/client-identity/controller'),
    ...load('features/client-identity/practice-authorization-contracts') };
}

export async function loadAuthenticateClient() {
  const clientModule = 'server/identity-review/authenticate-client';
  return (await loader([clientModule]))(clientModule);
}

export async function loadPracticeCopyReaders(reviewedReturnService) {
  const approved = 'server/identity-review/practice-reviewed-return';
  const custody = 'server/tax-filing-cases/reviewed-return-custody';
  const load = await loader([approved, custody, 'lib/route-identifiers'],
    new Map([[file('server/tax-filing-cases/reviewed-return'), reviewedReturnService]]));
  return { ...load(approved), ...load(custody) };
}

export async function loadPracticeVerificationModule() {
  const name = 'server/identity-review/form-8879-verification';
  const base = [...schemas, 'identity-review', 'identity-practice-authorizations', 'identity-practice-verification'];
  const policy = 'server/identity-review/policy';
  const modlet = 'server/identity-review/modlet-client';
  const load = await loader([...base.map(item => `database/${item}`), policy, modlet, name]);
  return { ...load(name), practiceAdultInputDecision: load(policy).practiceAdultInputDecision, modlet: load(modlet) };
}

async function practiceEventDdl(candidate) {
  const base = [...schemas, 'identity-review', 'identity-practice-authorizations'].map(name => `database/${name}`);
  const load = await loader([...base, candidate]);
  const existing = Object.assign({}, ...base.map(load));
  return generateMigration(generateDrizzleJson(existing), generateDrizzleJson({ ...existing, ...load(candidate) }));
}

export function practiceSigningRequestCandidateDdl() {
  return practiceEventDdl('database/identity-practice-signing-requests');
}

export async function applyPracticeVerificationFixture(owner) {
  assert.equal(owner.options.user, 'tax_filing_case_schema_fixture');
  assert.match(owner.options.host, /^\/tmp\/tax-filing-case-schema-[A-Za-z0-9]+$/);
  const table = 'identity_practice_verification_event';
  const tag = '0050_identity_practice_verification';
  const migration = name => readFile(path.join(app, 'migrations', name), 'utf8');
  const before = JSON.parse(await migration('meta/0049_snapshot.json'));
  const after = JSON.parse(await migration('meta/0050_snapshot.json'));
  const journal = JSON.parse(await migration('meta/_journal.json'));
  assert.equal(journal.entries[50].tag, tag);
  assert.equal(journal.entries[50].idx, 50);
  assert.equal(after.prevId, before.id);
  assert.notEqual(after.id, before.id);
  assert.ok(after.tables[`public.${table}`]);
  delete after.tables[`public.${table}`];
  assert.deepEqual(after, { ...before, id: after.id, prevId: before.id });
  const marker = '--> statement-breakpoint';
  const parts = (await migration(`${tag}.sql`)).trim().split(marker);
  const revoke = parts.pop()?.trim();
  assert.equal(revoke, `REVOKE ALL ON public.${table} FROM PUBLIC;`);
  const statements = ownedIdentityMigrationStatements(parts.join(marker), [table]);
  const generated = await practiceEventDdl('database/identity-practice-verification');
  assert.deepEqual(statements, generated.map(statement => statement.trim()));
  const connection = await owner.connect();
  try {
    await connection.query('BEGIN');
    await connection.query('SAVEPOINT before_verification');
    for (const statement of [...statements, revoke]) await connection.query(statement);
    await connection.query('ROLLBACK TO before_verification');
    assert.equal((await connection.query('SELECT to_regclass($1) AS relation', [table])).rows[0].relation, null);
    for (const statement of [...statements, revoke]) await connection.query(statement);
    await connection.query(`GRANT SELECT,INSERT ON ${table} TO ${identityReviewRuntimeRole}`);
    await connection.query('COMMIT');
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  } finally {
    connection.release();
  }
}

// Only the three-person app gets write access to the two practice tables.
// The saved joint case has already installed 0050 in this private database.
export async function applyPracticeSignatureFixture(owner, runtimeRole) {
  assert.equal(owner.options.user, 'tax_filing_case_schema_fixture');
  assert.match(owner.options.host, /^\/tmp\/tax-filing-case-schema-[A-Za-z0-9]+$/);
  assert.equal(runtimeRole, 'fixture_normal_intake_runtime');
  const tables = ['identity_practice_signing_action', 'identity_practice_completed_copy'];
  const migration = name => readFile(path.join(app, 'migrations', name), 'utf8');
  const { entries } = JSON.parse(await migration('meta/_journal.json'));
  assert.equal(entries[50].tag, '0050_identity_practice_verification');
  assert.equal(entries[51].tag, '0051_identity_practice_signatures');
  const marker = '--> statement-breakpoint';
  const parts = (await migration('0051_identity_practice_signatures.sql')).trim().split(marker);
  const revocations = parts.splice(-2).map(value => value.trim());
  assert.deepEqual(revocations, tables.map(table => `REVOKE ALL ON public.${table} FROM PUBLIC;`));
  const statements = ownedIdentityMigrationStatements(parts.join(marker), tables);
  const connection = await owner.connect();
  try {
    await connection.query('BEGIN');
    const { rows: [local] } = await connection.query(`SELECT current_database() AS name, current_user AS role,
      session_user AS login, inet_server_addr() AS address, current_setting('data_directory') AS directory,
      to_regclass('public.identity_practice_verification_event') IS NOT NULL AS verified`);
    assert.ok(local.name === 'postgres' && local.role === owner.options.user && local.login === local.role
      && local.address === null && local.directory === path.join(owner.options.host, 'data') && local.verified);
    for (const statement of [...statements, ...revocations]) await connection.query(statement);
    for (const table of tables) await connection.query(`GRANT SELECT,INSERT ON public.${table} TO ${runtimeRole}`);
    await connection.query('COMMIT');
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  } finally {
    connection.release();
  }
}

export async function applyPracticeSigningRequestFixture(owner, runtimeRole = identityReviewRuntimeRole) {
  assert.equal(owner.options.user, 'tax_filing_case_schema_fixture');
  assert.match(owner.options.host, /^\/tmp\/tax-filing-case-schema-[A-Za-z0-9]+$/);
  assert.match(runtimeRole, /^fixture_[a-z_]+$/);
  const preference = 'tax_filing_case_notification_preference';
  const request = 'identity_practice_signing_request';
  const preferenceSource = await readFile(new URL('../../migrations/0013_tax_filing_case_notifications.sql', import.meta.url), 'utf8');
  const requestSource = await readFile(new URL('../../migrations/0045_identity_practice_signing_requests.sql', import.meta.url), 'utf8');
  const marker = '--> statement-breakpoint';
  const parts = requestSource.trim().split(marker);
  const revokePublic = parts.pop()?.trim();
  assert.equal(revokePublic, 'REVOKE ALL ON public.identity_practice_signing_request FROM PUBLIC;');
  const statements = ownedIdentityMigrationStatements(parts.join(marker), [request]);
  assert.deepEqual(statements, (await practiceSigningRequestCandidateDdl()).map(statement => statement.trim()));
  const connection = await owner.connect();
  try {
    await connection.query('BEGIN');
    for (const statement of ownedIdentityMigrationStatements(preferenceSource, [preference])) await connection.query(statement);
    for (const statement of statements) await connection.query(statement);
    await connection.query(revokePublic);
    await connection.query(`GRANT SELECT (tax_filing_case_id,user_id,membership_revision,locale) ON ${preference} TO ${runtimeRole}`);
    await connection.query(`GRANT SELECT,INSERT ON ${request} TO ${runtimeRole}`);
    await connection.query('COMMIT');
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  } finally {
    connection.release();
  }
}

export async function loadPracticeSigningRequestModule() {
  const requestModule = 'server/identity-review/practice-signing-requests';
  const load = await loader([...schemas, 'identity-review', 'identity-practice-authorizations',
    'identity-practice-signing-requests', 'tax-filing-case-notifications'].map(name => `database/${name}`).concat(
    requestModule, 'features/tax-filing-cases/client-routes', 'features/client-identity/practice-authorization-contracts', 'lib/route-identifiers'));
  return load(requestModule);
}

/** A fixture-only issuer. The caller names an existing fictional grant, never
 * supplies the recipient's session or creates a grant in this command. */
export async function issuePracticeSigningRequestBeforeSignIn({ ownerPool, selection, signerGrantId,
  recipientUserId, readApprovedReturnInTransaction, policy, parseExpected, recordPracticeSigningRequest }) {
  assert.equal(ownerPool?.options?.user, 'tax_filing_case_schema_fixture');
  const directory = ownerPool.options.host;
  assert.match(directory, /^\/tmp\/tax-filing-case-schema-[A-Za-z0-9]+$/);
  assert.ok(!policy?.deployment && policy?.practiceCases?.some(scope => scope.taxFilingCaseId === selection.taxFilingCaseId),
    'The signing-request issuer accepts only its explicit fictional case.');
  const { taxFilingCaseId, returnVersionId, reviewRevision } = selection;
  return drizzle({ client: ownerPool }).transaction(async transaction => {
    const { rows: [owner] } = await transaction.execute(sql`SELECT current_database() AS database,
      current_user AS role,session_user AS login,inet_server_addr() AS address,
      current_setting('data_directory') AS directory`);
    assert.ok(owner && owner.database === 'postgres' && owner.role === 'tax_filing_case_schema_fixture'
      && owner.login === owner.role && owner.address === null && owner.directory === path.join(directory, 'data'),
    'The invitation operator accepts only its owned disposable database.');
    await transaction.execute(sql`SET LOCAL lock_timeout = '5s'`);
    await transaction.execute(sql`SET LOCAL statement_timeout = '10s'`);
    const { rows: [recipient] } = await transaction.execute(sql`SELECT id FROM "user"
      WHERE id=${recipientUserId} AND email_verified=true FOR SHARE`);
    if (!recipient) return null;
    const { rows: [filing] } = await transaction.execute(sql`SELECT tax_year FROM tax_filing_case
      WHERE id=${taxFilingCaseId}::uuid AND workflow_state='PREP_IN_PROGRESS' FOR UPDATE`);
    if (!filing) return null;
    const { rows: grants } = await transaction.execute(sql`SELECT g.id,g.revision,s.id AS subject_id,
      s.current_input_revision,s.revision AS subject_revision,g.identity_input_revision,g.return_version_id,
      g.authorization_document_version_id,g.jurisdiction
      FROM identity_practice_signer_grant g
      JOIN identity_review_subject s ON s.id=g.taxpayer_subject_id AND s.tax_filing_case_id=g.tax_filing_case_id
      JOIN tax_filing_case_client_access a ON a.tax_filing_case_id=g.tax_filing_case_id AND a.user_id=g.actor_user_id
      WHERE g.tax_filing_case_id=${taxFilingCaseId}::uuid AND g.actor_user_id=${recipientUserId}
        AND s.taxpayer_user_id=${recipientUserId} AND s.purpose='document_collection' AND a.revoked_at IS NULL
        AND g.revoked_at IS NULL AND g.granted_at <= clock_timestamp()
      ORDER BY g.id LIMIT 2 FOR SHARE OF a,s,g`);
    const [grant] = grants;
    if (grants.length !== 1 || grant.id !== signerGrantId || grant.return_version_id !== returnVersionId
      || grant.identity_input_revision !== grant.current_input_revision || grant.jurisdiction !== 'federal') return null;

    const read = () => readApprovedReturnInTransaction(transaction, selection, policy);
    const { record } = await read();
    if (!record || record.taxFilingCaseId !== taxFilingCaseId || record.taxYear !== filing.tax_year
      || record.phase !== 'approved' || record.reviewRevision !== reviewRevision || record.version.returnVersionId !== returnVersionId
      || record.approval?.action !== 'approve' || record.approval.actorKind !== 'staff'
      || record.approval.reviewRevision !== reviewRevision || record.approval.returnVersionId !== returnVersionId
      || record.version.form8879?.artifactVersionId !== grant.authorization_document_version_id || !record.version.returnCopy) return null;
    const expected = parseExpected({ taxFilingCaseId, taxYear: record.taxYear, returnVersionId,
      returnRevision: record.version.returnRevision, reviewRevision, approvalEventId: record.approval.eventId,
      source: record.version.source, returnCopy: record.version.returnCopy, form8879: record.version.form8879,
      taxpayerSubjectId: grant.subject_id, signerGrantId: grant.id, signerGrantRevision: grant.revision,
      identityInputRevision: grant.current_input_revision, identitySubjectRevision: grant.subject_revision, jurisdiction: 'federal' });
    const { rows: [alreadyConfirmed] } = await transaction.execute(sql`SELECT 1 FROM identity_practice_authorization
      WHERE tax_filing_case_id=${taxFilingCaseId}::uuid AND taxpayer_subject_id=${grant.subject_id}::uuid
        AND actor_user_id=${recipientUserId} AND expected=${JSON.stringify(expected)}::jsonb LIMIT 1`);
    if (alreadyConfirmed) return null;

    const publication = await recordPracticeSigningRequest(transaction, expected, recipientUserId);
    const latest = await read();
    assert.deepEqual(latest.record, record, 'The approved pair changed while capturing the practice request.');
    const { rows: [current] } = await transaction.execute(sql`SELECT (${latest.currentSourcePredicate}) AS valid`);
    assert.equal(current?.valid, true, 'The current source and artifacts are required before capture commits.');
    return publication;
  }, { isolationLevel: 'read committed' });
}

/** Private operator setup only. The caller resolves the actual Client before
 * entering this helper and supplies the guards from that same native runtime.
 * A spouse must be selected explicitly by the owning fixture and have current
 * Case access. An Intake invitation does not issue practice signer authority.
 * This does not authenticate copied IDs, issue through a Web route, or create
 * identity inputs, evidence, verification, signature or factor facts. */
export async function preparePracticeSignerForApprovedReturn({ ownerPool, native,
  readApprovedReturnInTransaction, policy, taxFilingCaseId, viewer, expected, spouse }) {
  assert.equal(ownerPool?.options?.user, 'tax_filing_case_schema_fixture');
  const directory = ownerPool.options.host;
  assert.match(directory, /^\/tmp\/tax-filing-case-schema-[A-Za-z0-9]+$/);
  const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
  const reference = (value, maximum) => typeof value === 'string' && value.length > 0
    && value.length <= maximum && value === value.trim() && value === value.toWellFormed();
  assert.ok(uuid(taxFilingCaseId) && expected && uuid(expected.returnVersionId)
    && Number.isSafeInteger(expected.reviewRevision) && expected.reviewRevision > 0);
  assert.ok(viewer && reference(viewer.userId, 256) && reference(viewer.sessionId, 512));
  if (spouse !== undefined) {
    assert.ok(spouse && reference(spouse.primaryUserId, 256) && spouse.primaryUserId !== viewer.userId,
      'The spouse fixture requires a different, explicitly named primary Client.');
  }
  const primaryUserId = spouse?.primaryUserId ?? viewer.userId;
  assert.equal(typeof native?.lockResourceSessionAccess, 'function');
  assert.equal(typeof native?.selectApplicationSessionPolicy, 'function');
  assert.equal(typeof readApprovedReturnInTransaction, 'function');

  return drizzle({ client: ownerPool }).transaction(async transaction => {
    const { rows: [owner] } = await transaction.execute(sql`SELECT current_database() AS database,
      current_user AS role,session_user AS login,inet_server_addr() AS address,
      current_setting('data_directory') AS directory`);
    assert.ok(owner && owner.database === 'postgres' && owner.role === 'tax_filing_case_schema_fixture'
      && owner.login === owner.role && owner.address === null && owner.directory === path.join(directory, 'data'),
    'The signer operator accepts only its exact owned socket fixture.');
    await transaction.execute(sql`SET LOCAL lock_timeout = '5s'`);
    await transaction.execute(sql`SET LOCAL statement_timeout = '10s'`);
    const { rows: accounts } = await transaction.execute(sql`SELECT id FROM "user"
      WHERE id=${viewer.userId} AND email_verified=true FOR SHARE`);
    assert.equal(accounts.length, 1, 'The native Client account must already exist and be verified.');
    // Preserve the original binding object: its proof belongs to the resolver's
    // WeakMap. The native guard rejects a plain or IPC-copied viewer here.
    const session = await native.lockResourceSessionAccess(transaction, viewer, native.selectApplicationSessionPolicy);
    await session.assertCurrent();
    const { rows: cases } = await transaction.execute(sql`SELECT id,created_by_user_id,tax_year,workflow_state
      FROM tax_filing_case WHERE id=${taxFilingCaseId}::uuid FOR UPDATE`);
    await session.assertCurrent();
    assert.equal(cases.length, 1, 'The prepared fixture case must already exist.');
    assert.ok(cases[0].created_by_user_id === primaryUserId && cases[0].workflow_state === 'PREP_IN_PROGRESS',
      'The exact primary Client must own the prepared fixture case.');
    const { rows: clients } = await transaction.execute(sql`SELECT user_id FROM tax_filing_case_client_access
      WHERE tax_filing_case_id=${taxFilingCaseId}::uuid AND user_id=${viewer.userId} AND revoked_at IS NULL FOR SHARE`);
    await session.assertCurrent();
    assert.equal(clients.length, 1, 'The selected Client needs current case access.');
    const read = () => readApprovedReturnInTransaction(transaction,
      { taxFilingCaseId, returnVersionId: expected.returnVersionId, reviewRevision: expected.reviewRevision }, policy);
    const approved = await read();
    const record = approved.record;
    assert.ok(record && record.taxFilingCaseId === taxFilingCaseId && record.taxYear === cases[0].tax_year
      && record.phase === 'approved' && record.reviewRevision === expected.reviewRevision
      && record.version.returnVersionId === expected.returnVersionId && record.version.form8879 && record.version.returnCopy,
    'The exact current approved return and its separate form must be ready.');
    const formVersion = record.version.form8879.artifactVersionId;

    const { rows: subjects } = await transaction.execute(sql`SELECT id,current_input_revision,revision,created_by_user_id
      FROM identity_review_subject WHERE tax_filing_case_id=${taxFilingCaseId}::uuid
        AND taxpayer_user_id=${viewer.userId} AND purpose='document_collection' FOR UPDATE`);
    await session.assertCurrent();
    assert.ok(subjects.length <= 1, 'Ambiguous taxpayer subjects cannot be selected by the operator.');
    let subject = subjects[0];
    if (subject) assert.equal(subject.created_by_user_id, viewer.userId, 'The existing subject must retain its own Client binding.');
    else {
      const result = await transaction.execute(sql`INSERT INTO identity_review_subject
        (tax_filing_case_id,taxpayer_user_id,created_by_user_id)
        VALUES(${taxFilingCaseId}::uuid,${viewer.userId},${viewer.userId})
        RETURNING id,current_input_revision,revision,created_by_user_id`);
      [subject] = result.rows;
    }
    const { rows: grants } = await transaction.execute(sql`SELECT id,taxpayer_subject_id,actor_user_id,return_version_id,
      authorization_document_version_id,identity_input_revision,revision,jurisdiction,revoked_at
      FROM identity_practice_signer_grant WHERE tax_filing_case_id=${taxFilingCaseId}::uuid
        AND (taxpayer_subject_id=${subject.id}::uuid OR actor_user_id=${viewer.userId}) ORDER BY id FOR UPDATE`);
    await session.assertCurrent();
    const exact = grant => grant.taxpayer_subject_id === subject.id && grant.actor_user_id === viewer.userId
      && grant.return_version_id === record.version.returnVersionId && grant.authorization_document_version_id === formVersion
      && grant.identity_input_revision === subject.current_input_revision && grant.jurisdiction === 'federal';
    const active = grants.filter(grant => grant.revoked_at === null);
    assert.ok(active.length <= 1, 'Ambiguous active signer grants are not repaired automatically.');
    let grant = active[0];
    if (grant) assert.ok(exact(grant), 'A mismatched active signer grant must be resolved explicitly.');
    else {
      assert.ok(!grants.some(exact), 'A previously revoked exact grant must not be restored by retry.');
      const result = await transaction.execute(sql`INSERT INTO identity_practice_signer_grant
        (tax_filing_case_id,taxpayer_subject_id,actor_user_id,return_version_id,authorization_document_version_id,identity_input_revision)
        VALUES(${taxFilingCaseId}::uuid,${subject.id}::uuid,${viewer.userId},${record.version.returnVersionId}::uuid,
          ${formVersion}::uuid,${subject.current_input_revision}) RETURNING id,revision`);
      [grant] = result.rows;
    }
    const latest = await read();
    assert.deepEqual(latest.record, record, 'The approved pair must remain unchanged through operator setup.');
    assert.equal(typeof latest.currentSourcePredicate?.getSQL, 'function');
    await session.assertCurrent(sql`(${latest.currentSourcePredicate}) AND EXISTS (
      SELECT 1 FROM identity_practice_signer_grant g
      JOIN identity_review_subject s ON s.id=g.taxpayer_subject_id AND s.tax_filing_case_id=g.tax_filing_case_id
      JOIN tax_filing_case c ON c.id=g.tax_filing_case_id
      JOIN tax_filing_case_client_access a ON a.tax_filing_case_id=c.id AND a.user_id=g.actor_user_id
      WHERE g.id=${grant.id}::uuid AND g.tax_filing_case_id=${taxFilingCaseId}::uuid
        AND g.taxpayer_subject_id=${subject.id}::uuid AND g.actor_user_id=${viewer.userId}
        AND g.return_version_id=${record.version.returnVersionId}::uuid
        AND g.authorization_document_version_id=${formVersion}::uuid AND g.jurisdiction='federal'
        AND g.identity_input_revision=${subject.current_input_revision} AND g.revision=${grant.revision}
        AND g.revoked_at IS NULL AND g.granted_at <= clock_timestamp()
        AND s.taxpayer_user_id=${viewer.userId} AND s.revision=${subject.revision}
        AND s.current_input_revision=${subject.current_input_revision}
        AND c.created_by_user_id=${primaryUserId} AND c.workflow_state='PREP_IN_PROGRESS' AND a.revoked_at IS NULL
    )`);
    return { taxpayerSubjectId: subject.id, signerGrantId: grant.id };
  }, { isolationLevel: 'read committed' });
}

/** A synthetic custody store, not an adapter that reflects supplied safety facts.
 * Tests seed an immutable full binding before submission; every inspection must
 * match its case, actual subject, next input, uploader, purpose and exact version. */
export function createSyntheticIdentityCustody() {
  const records = new Map();
  const inspections = [];
  let active = true;
  let policyVersion = 'synthetic-manual-package-v1';
  const key = reference => JSON.stringify([reference.artifactId, reference.artifactVersion]);
  return {
    inspections,
    setReady(value) { active = value; },
    setPolicyVersion(value) { policyVersion = value; },
    put(binding, metadata = {}) {
      const artifact = Object.freeze({ ...binding, artifactId: randomUUID(), artifactVersion: randomUUID(),
        policyVersion, sha256: 'a'.repeat(64), contentType: 'image/png', sizeBytes: 1024, ...metadata });
      records.set(key(artifact), artifact);
      return { artifactId: artifact.artifactId, artifactVersion: artifact.artifactVersion };
    },
    remove(reference) { records.delete(key(reference)); },
    replace(reference, changes) {
      const previous = records.get(key(reference)); assert.ok(previous);
      records.set(key(reference), Object.freeze({ ...previous, ...changes }));
    },
    async readiness() { return { ready: active, policyVersion: active ? policyVersion : null }; },
    async inspect(binding, reference) {
      inspections.push({ binding: { ...binding }, reference: { artifactId: reference.artifactId, artifactVersion: reference.artifactVersion } });
      if (!active) return null;
      const artifact = records.get(key(reference));
      if (!artifact || artifact.policyVersion !== policyVersion
        || Object.entries(binding).some(([name, value]) => artifact[name] !== value)) return null;
      return { ...artifact };
    },
  };
}
