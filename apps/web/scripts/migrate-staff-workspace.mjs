// Owner command for the reviewed Staff Workspace migration 0009.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const requireApp = createRequire(path.join(repo, 'apps/web/package.json'));
const { Client } = requireApp('pg');
const { drizzle } = requireApp('drizzle-orm/node-postgres');
const { migrate } = requireApp('drizzle-orm/node-postgres/migrator');
const { readMigrationFiles } = requireApp('drizzle-orm/migrator');
const tags = ['0000_authentication', '0001_authentication_evidence', '0002_authenticator_version',
  '0003_session_references', '0004_case_foundation', '0005_filing_request_names',
  '0006_tax_filing_case_names', '0007_passkey_credential_uniqueness', '0008_session_access_policy', '0009_staff_workspace'];
const workspace = ['staff_workspace_membership', 'staff_workspace_invitation', 'staff_workspace_admin_removal', 'staff_workspace_event'];
const lock = 'jambo.neon.development.release.v1';
const digest = value => createHash('sha256').update(value).digest('hex');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// This plan contains only approved source hashes and migration history.
const reviewPath = 'apps/web/scripts/staff-workspace-0009-review.json';
const reviewSha256 = 'd80cd857191ebd406b723ea5409f7dff09ff22b5e84223680c1650c54cb1b43e';

class MigrationError extends Error {
  constructor(code, migrationMayHaveApplied = false) {
    super(code); this.code = code; this.migrationMayHaveApplied = migrationMayHaveApplied;
  }
}
function check(value, code) { if (!value) throw new MigrationError(code); }

async function reviewedPlan(root) {
  const reviewBytes = await readFile(path.join(root, reviewPath));
  check(digest(reviewBytes) === reviewSha256, 'SOURCE_NOT_CONFIRMED');
  const review = JSON.parse(reviewBytes);
  const bytes = new Map();
  async function read(file, expected) {
    check(typeof expected === 'string' && /^[a-f0-9]{64}$/.test(expected), 'SOURCE_NOT_CONFIRMED');
    const value = await readFile(path.join(root, file));
    check(digest(value) === expected, 'SOURCE_NOT_CONFIRMED'); bytes.set(file, value); return value;
  }
  for (const [file, expected] of Object.entries(review.sourceHashes)) await read(file, expected);
  const journalBytes = bytes.get('apps/web/migrations/meta/_journal.json');
  const journal = JSON.parse(journalBytes);
  check(journal.version === '7' && journal.dialect === 'postgresql' && journal.entries.length === 10
    && same(journal.entries.map(item => item.tag), tags)
    && same(journal.entries.slice(0, 9), review.journalBefore)
    && journal.entries.every((item, index) => item.idx === index && item.version === '7' && item.breakpoints === true
      && Number.isSafeInteger(item.when) && (index === 0 || item.when > journal.entries[index - 1].when)), 'SOURCE_NOT_CONFIRMED');
  const before = JSON.parse(bytes.get('apps/web/migrations/meta/0008_snapshot.json'));
  const after = JSON.parse(bytes.get('apps/web/migrations/meta/0009_snapshot.json'));
  check(after.prevId === before.id && Object.keys(before.tables).length === 15 && Object.keys(after.tables).length === 19
    && Object.entries(before.tables).every(([name, table]) => same(after.tables[name], table))
    && same(Object.keys(after.tables).filter(name => !Object.hasOwn(before.tables, name)).sort(), workspace.map(name => `public.${name}`).sort()), 'SOURCE_NOT_CONFIRMED');
  return { bytes, journalBytes, baseline: Object.keys(before.tables).map(name => name.slice(7)),
    history: journal.entries.map(item => ({ hash: digest(bytes.get(`apps/web/migrations/${item.tag}.sql`)), createdAt: String(item.when) })) };
}

async function history(client) {
  return (await client.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY created_at,id')).rows;
}
async function precheck(client, plan) {
  check(same(await history(client), plan.history.slice(0, 9)), 'PRECHECK_NOT_CONFIRMED');
  const identity = (await client.query('SELECT current_user AS role,session_user AS login,current_database() AS database')).rows[0];
  check(identity.role === client.user && identity.login === client.user && identity.database === client.database, 'PRECHECK_NOT_CONFIRMED');
  const relations = (await client.query(`SELECT n.nspname AS schema,c.relname AS name,c.relkind AS kind,
    pg_catalog.pg_get_userbyid(c.relowner)=current_user AS owned
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE (n.nspname='public' AND c.relname=ANY($1::text[])) OR (n.nspname='drizzle' AND c.relname='__drizzle_migrations')`,
  [[...plan.baseline, ...workspace]])).rows;
  check(relations.length === 16 && relations.every(row => row.owned && row.kind === 'r')
    && !relations.some(row => row.schema === 'public' && workspace.includes(row.name)), 'PRECHECK_NOT_CONFIRMED');
  const defaults = (await client.query(`SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_default_acl d
    CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
    WHERE d.defaclrole=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=current_user)
      AND d.defaclobjtype='r' AND (d.defaclnamespace=0 OR d.defaclnamespace='public'::regnamespace)
      AND a.grantee<>d.defaclrole) AS unsafe`)).rows[0];
  check(defaults.unsafe === false, 'DEFAULT_PRIVILEGES_NOT_CONFIRMED');
}
async function postcheck(client, plan) {
  check(same(await history(client), plan.history), 'POSTCHECK_NOT_CONFIRMED');
  const rows = (await client.query(`SELECT c.relname AS name,c.relkind AS kind,
    pg_catalog.pg_get_userbyid(c.relowner)=current_user AS owned,
    EXISTS(SELECT 1 FROM pg_catalog.aclexplode(COALESCE(c.relacl,pg_catalog.acldefault('r',c.relowner))) a
      WHERE a.grantee<>c.relowner) OR EXISTS(SELECT 1 FROM pg_catalog.pg_attribute t
        CROSS JOIN LATERAL pg_catalog.aclexplode(t.attacl) a WHERE t.attrelid=c.oid AND a.grantee<>c.relowner) AS shared
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname=ANY($1::text[])`, [workspace])).rows;
  check(rows.length === 4 && rows.every(row => row.kind === 'r' && row.owned && !row.shared), 'POSTCHECK_NOT_CONFIRMED');
  for (const name of workspace) check((await client.query(`SELECT count(*)::int AS count FROM public.${name}`)).rows[0].count === 0, 'POSTCHECK_NOT_CONFIRMED');
}

/** Dedicated fresh Client; always closes it. root is for isolated test copies,
 * never a CLI target/credential override. Apply has no outer transaction. */
export async function migrateWorkspace(client, { mode = 'preview', root = repo } = {}) {
  check(client instanceof Client && ['preview', 'apply'].includes(mode), 'INVALID_MIGRATION_INPUT');
  let locked = false, readOnly = false, attempted = false, frozen, phase = 'SOURCE', result, failure;
  async function execute() {
    const plan = await reviewedPlan(root);
    phase = 'PRECHECK';
    await client.query("SET lock_timeout='5s'"); await client.query("SET statement_timeout='30s'");
    await client.query('SET search_path TO public');
    locked = (await client.query('SELECT pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended($1,0)) AS locked', [lock])).rows[0].locked;
    check(locked === true, 'MIGRATION_BUSY');
    if (mode === 'preview') { await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); readOnly = true; }
    await precheck(client, plan);
    if (mode === 'preview') {
      await client.query('ROLLBACK'); readOnly = false;
      return { mode, sourceVerified: true, historyMatches0008: true, workspaceTablesAbsent: true,
        ownershipVerified: true, defaultPrivilegesSafe: true, readyForMigration: true, writesPerformed: false };
    }
    frozen = await mkdtemp('/tmp/jambo-workspace0009-');
    await mkdir(path.join(frozen, 'meta'), { mode: 0o700 });
    await writeFile(path.join(frozen, 'meta/_journal.json'), plan.journalBytes, { mode: 0o600, flag: 'wx' });
    for (const tag of tags) await writeFile(path.join(frozen, `${tag}.sql`),
      plan.bytes.get(`apps/web/migrations/${tag}.sql`), { mode: 0o600, flag: 'wx' });
    check(same(readMigrationFiles({ migrationsFolder: frozen }).map(item => ({ hash: item.hash, createdAt: String(item.folderMillis) })), plan.history), 'SOURCE_NOT_CONFIRMED');
    phase = 'APPLY'; attempted = true;
    await migrate(drizzle({ client }), { migrationsFolder: frozen });
    phase = 'POSTCHECK'; await postcheck(client, plan);
    return { mode, sourceVerified: true, historyMatches0009: true, migrationRows: 10,
      workspaceTableCount: 4, workspaceTablesEmpty: true, ownershipVerified: true, noNewNonOwnerGrants: true,
      writesPerformed: true, grantsPerformed: false, accountsChanged: false };
  }
  try { result = await execute(); }
  catch (error) {
    failure = new MigrationError(attempted ? `${phase}_NOT_CONFIRMED`
      : error instanceof MigrationError ? error.code : `${phase}_NOT_CONFIRMED`, attempted);
  } finally {
    let cleanupFailed = false;
    if (readOnly) await client.query('ROLLBACK').catch(() => { cleanupFailed = true; });
    if (locked) await client.query('SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended($1,0))', [lock]).catch(() => { cleanupFailed = true; });
    await client.end().catch(() => { cleanupFailed = true; });
    if (frozen) await rm(frozen, { recursive: true, force: true }).catch(() => { cleanupFailed = true; });
    if (cleanupFailed && !failure) failure = new MigrationError('CLEANUP_NOT_CONFIRMED', attempted);
  }
  if (failure) throw failure;
  return result;
}

export async function main(args = process.argv.slice(2)) {
  if (args.length === 0 || args.length === 1 && args[0] === '--help') {
    process.stdout.write('Usage: node apps/web/scripts/migrate-staff-workspace.mjs --preview | --apply\nWith no arguments, the command makes no connection. Preview is read-only. Apply runs only the reviewed migration 0009. The command does not grant permissions or change accounts.\n'); return 0;
  }
  let client, handedOff = false, phase = 'SOURCE';
  try {
    check(args.length === 1 && ['--preview', '--apply'].includes(args[0]), 'INVALID_ARGUMENTS');
    await reviewedPlan(repo);
    phase = 'CONNECTION';
    // Importing these helpers never invokes their separately gated installer.
    const { readDevelopmentCredentials, connectDevelopmentRole } = await import('./apply-neon-development.mjs');
    const credentials = await readDevelopmentCredentials(path.join(repo, '.env.neon-development-roles.json'));
    client = await connectDevelopmentRole('jambo_migration_owner', credentials.passwords.jambo_migration_owner);
    handedOff = true;
    process.stdout.write(JSON.stringify(await migrateWorkspace(client, { mode: args[0].slice(2) }), null, 2) + '\n'); return 0;
  } catch (error) {
    const mayHaveApplied = error instanceof MigrationError && error.migrationMayHaveApplied;
    process.stderr.write(JSON.stringify({ code: `WORKSPACE_MIGRATION_${error instanceof MigrationError ? error.code : phase + '_NOT_CONFIRMED'}`,
      migrationMayHaveApplied: mayHaveApplied, stopAndReview: true, retryAutomatically: false }) + '\n'); return 1;
  } finally { if (client && !handedOff) await client.end().catch(() => {}); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main();
