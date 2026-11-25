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
const { generateDrizzleJson } = appRequire('drizzle-kit/api');
const { drizzle } = appRequire('drizzle-orm/node-postgres');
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
    const require = name => name === 'server-only' ? {} : name.startsWith('@/')
      ? load(file(name.slice(2))) : name.startsWith('.')
        ? load(path.resolve(path.dirname(filename), `${name}.ts`)) : appRequire(name);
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
  const source = await readFile(new URL('../../migrations/drafts/identity-review.sql', import.meta.url), 'utf8');
  // This exact reviewed draft contains no procedural SQL or semicolons in data.
  // Execute it, rather than replacing a broken hand-authored draft with generated
  // DDL. These assertions only constrain its permitted disposable-fixture scope.
  const statements = source.replace(/^\s*--[^\n]*$/gm, '').split(';').map(value => value.trim()).filter(Boolean);
  for (const statement of statements) {
    assert.match(statement, /^CREATE (?:TABLE|(?:UNIQUE )?INDEX) "identity_review_[a-z_]+"/);
    assert.doesNotMatch(statement, /\b(?:GRANT|REVOKE|TRUNCATE|CREATE ROLE|ALTER TABLE)\b/i);
  }
  assert.deepEqual(statements.filter(value => /^CREATE TABLE/.test(value))
    .map(value => value.match(/^CREATE TABLE "([a-z_]+)"/)[1]).sort(), [...identityReviewTables].sort());
  return statements;
}

export async function createIdentityReviewFixture() {
  const fixture = await createFixture({ schema: 'empty' });
  try {
    // Rehearse the draft on its reviewed 0010 baseline. Later migrations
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

export async function applyIdentityReviewFixtureDraft(owner) {
  assert.equal(owner.options.user, 'tax_filing_case_schema_fixture');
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
    await owner.query(`GRANT ${privileges} ON TABLE "${table}" TO ${identityReviewRuntimeRole}`);
  }
  await owner.query(`GRANT UPDATE (taxpayer_user_id,current_input_revision,revision,updated_at)
    ON identity_review_subject TO ${identityReviewRuntimeRole}`);
  await owner.query(`GRANT UPDATE (revision,ended_at,ended_by_user_id,end_reason)
    ON identity_review_claim TO ${identityReviewRuntimeRole}`);
  // This table belongs only to the disposable harness. It proves a document
  // callback's writes use the protected caller transaction and roll back.
  await owner.query(`CREATE TABLE fixture_identity_document_marker (
    id uuid PRIMARY KEY, stage text NOT NULL CHECK (stage IN ('issue','complete')))`);
  await owner.query(`GRANT SELECT,INSERT ON fixture_identity_document_marker TO ${identityReviewRuntimeRole}`);
  // Evidence gate updates and reviewer-grant writes are deliberately absent.
}

export async function createIdentityReviewRuntime(pool, options) {
  const runtime = await createIntakeRuntime(pool, options);
  try {
    const names = [...schemas, 'identity-review', 'general-support'].map(name => `database/${name}`);
    names.push('server/authentication/account-session-policy', 'server/authentication/own-account',
      'server/tax-filing-cases/transactions', 'server/staff-workspace/access', 'server/staff-workspace/validation',
      'server/general-support/capabilities', 'server/identity-review/custody', 'server/identity-review/errors',
      'server/identity-review/policy', 'server/identity-review/services', 'server/identity-review/handler',
      'configuration/authentication-access', 'server/authentication/session-policy-handler',
      'server/tax-filing-cases/request', 'app/api/account/identity-review/route', 'app/api/staff/identity-review/route');
    const replacements = new Map([
      [file('server/database'), { getDatabase: () => runtime.database }],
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
      clientIdentityRoute: load('app/api/account/identity-review/route'),
      staffIdentityRoute: load('app/api/staff/identity-review/route') };
  } catch (error) { runtime.close(); throw error; }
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
