// Operator-only, preview-first release tooling. Never import from a route.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { parseEnv, TextDecoder } from 'node:util';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { buildNeonRuntimeGrantStatements } from './neon-runtime-profile.mjs';
import { assertVerifiedPostgresTls } from './provision-founders.mjs';
import { inspectNeonFounderTarget, readNeonFounderPlan, reviewedMigrationHistory } from './preflight-neon-founders.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const migrations = path.join(root, 'apps/web/migrations');
const pinned = Object.freeze({ project: 'lucky-mud-36999140', branch: 'br-muddy-poetry-bdig5pqy',
  endpoint: 'ep-weathered-frog-bd5x875k', host: 'ep-weathered-frog-bd5x875k.c-8.us-east-2.aws.neon.tech',
  database: 'neondb', region: 'aws-us-east-2', org: 'org-fancy-hat-95722375' });
const roles = Object.freeze({ migration: 'jambo_migration_owner', runtime: 'jambo_web', operator: 'jambo_founder_operator' });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const check = (value, code) => { if (!value) throw new Error(code); };

export function validateDevelopmentMapping(plan, metadata) {
  check(plan.mapping.projectId === pinned.project && plan.mapping.branchId === pinned.branch
    && plan.mapping.endpointId === pinned.endpoint && plan.mapping.region === pinned.region
    && plan.target.host === pinned.host && plan.target.database === pinned.database && plan.target.port === 5432
    && plan.postgresMajor === 18 && Object.keys(roles).every(key => plan.roles[key] === roles[key]), 'DEVELOPMENT_TARGET_REQUIRED');
  check(metadata.project?.id === pinned.project && metadata.project.name === 'jambo-finance-development'
    && metadata.project.org_id === pinned.org && metadata.project.region_id === pinned.region && metadata.project.pg_version === 18
    && metadata.branch?.id === pinned.branch && metadata.branch.project_id === pinned.project
    && metadata.branch.name === 'development' && metadata.branch.protected === false
    && metadata.endpoints?.some(item => item.id === pinned.endpoint && item.project_id === pinned.project
      && item.branch_id === pinned.branch && item.host === pinned.host && item.type === 'read_write'), 'DEVELOPMENT_PROVIDER_MAPPING_REQUIRED');
}

export async function readPrivateDevelopmentFile(filename, maximum = 65536) {
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    check(stat.isFile() && stat.size <= maximum && (stat.mode & 0o077) === 0
      && (!process.getuid || stat.uid === process.getuid()), 'PRIVATE_DEVELOPMENT_FILE_REQUIRED');
    const bytes = Buffer.alloc(maximum + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    check(bytesRead <= maximum, 'DEVELOPMENT_FILE_TOO_LARGE');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead));
  } finally { await handle.close(); }
}

export function validateBootstrapEnvironment(environment, context) {
  const direct = new URL(environment.DATABASE_URL_UNPOOLED), pooled = new URL(environment.DATABASE_URL);
  for (const url of [direct, pooled]) {
    const keys = [...url.searchParams.keys()];
    check(['postgres:', 'postgresql:'].includes(url.protocol) && (!url.port || url.port === '5432') && !url.hash
      && new Set(keys).size === keys.length && keys.every(key => ['sslmode', 'channel_binding'].includes(key))
      && ['require', 'verify-full'].includes(url.searchParams.get('sslmode'))
      && (!url.searchParams.has('channel_binding') || url.searchParams.get('channel_binding') === 'require'), 'REVIEWED_BOOTSTRAP_URL_REQUIRED');
  }
  check(direct.hostname === pinned.host && pooled.hostname === pinned.host.replace('.', '-pooler.')
    && direct.pathname === `/${pinned.database}` && pooled.pathname === direct.pathname
    && direct.username === 'neondb_owner' && pooled.username === direct.username
    && direct.password && direct.password === pooled.password
    && context.orgId === pinned.org && context.projectId === pinned.project && context.branch === 'development'
    && environment.NEON_BRANCH === context.branch && environment.NEON_BRANCH_ID === pinned.branch, 'REVIEWED_BOOTSTRAP_TARGET_REQUIRED');
  return decodeURIComponent(direct.password);
}

export function developmentClientConfig(role, password, { pooled = false } = {}) {
  check(['neondb_owner', ...Object.values(roles)].includes(role) && typeof password === 'string' && password.length >= 16,
    'DEVELOPMENT_ROLE_CREDENTIAL_REQUIRED');
  return { host: pooled ? pinned.host.replace('.', '-pooler.') : pinned.host, port: 5432,
    database: pinned.database, user: role, password: () => password,
    ssl: { rejectUnauthorized: true }, enableChannelBinding: true,
    connectionTimeoutMillis: 15_000, query_timeout: 30_000,
    application_name: 'jambo-development-neon-cutover' };
}

export async function connectDevelopmentRole(role, password, options) {
  const client = new pg.Client(developmentClientConfig(role, password, options));
  client.on('error', () => {});
  try {
    await client.connect(); assertVerifiedPostgresTls(client, client.host);
    const { rows: [identity] } = await client.query(`SELECT current_database() AS database,current_user AS role,
      session_user AS login,current_setting('server_version_num')::int AS version`);
    check(identity.database === pinned.database && identity.role === role && identity.login === role
      && Math.floor(identity.version / 10000) === 18, 'DEVELOPMENT_DATABASE_IDENTITY_REQUIRED');
    return client;
  } catch (error) { await client.end().catch(() => {}); throw error; }
}

async function emptyTarget(client) {
  const relations = (await client.query(`SELECT n.nspname AS schema,c.relname AS name FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','drizzle','neon_auth')
    AND c.relkind IN ('r','p','v','m','f','S') ORDER BY n.nspname,c.relname`)).rows;
  check(relations.length === 0, 'EMPTY_DEVELOPMENT_DATABASE_REQUIRED');
  check((await client.query('SELECT rolname FROM pg_roles WHERE rolname=ANY($1::text[])', [Object.values(roles)])).rowCount === 0,
    'FRESH_DEVELOPMENT_ROLE_NAMES_REQUIRED');
  check((await client.query("SELECT 1 FROM pg_namespace WHERE nspname='drizzle'")).rowCount === 0,
    'FRESH_DRIZZLE_SCHEMA_REQUIRED');
  const before = (await client.query(`SELECT clock_timestamp()::text AS at,current_database() AS database,
    current_user AS role,current_setting('server_version_num')::int AS version,
    (SELECT datacl::text FROM pg_database WHERE datname=current_database()) AS database_acl,
    (SELECT nspacl::text FROM pg_namespace WHERE nspname='public') AS public_schema_acl`)).rows[0];
  return { ...before, relations, applicationRows: 0, existingNamedRoles: 0 };
}

async function transaction(client, work) {
  await client.query('BEGIN');
  try { const value = await work(); await client.query('COMMIT'); return value; }
  catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
}

export function operatorGrantStatements(role = roles.operator) {
  check(role === roles.operator, 'REVIEWED_OPERATOR_ROLE_REQUIRED');
  return [
    `GRANT USAGE ON SCHEMA drizzle TO "${role}"`,
    `GRANT SELECT(id,email_verified),UPDATE(updated_at) ON public."user" TO "${role}"`,
    `GRANT SELECT,UPDATE(updated_at) ON public.staff_access TO "${role}"`,
    `GRANT SELECT ON public.audit_event,drizzle.__drizzle_migrations TO "${role}"`,
    `GRANT INSERT(user_id,status,can_handle_support,can_manage_support,revision) ON public.staff_access TO "${role}"`,
    `GRANT INSERT(actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
      ON public.audit_event TO "${role}"`,
  ];
}

export async function readDevelopmentCredentials(filename) {
  const value = JSON.parse(await readPrivateDevelopmentFile(filename));
  check(value.version === 1 && value.projectId === pinned.project && value.branchId === pinned.branch
    && value.host === pinned.host && value.database === pinned.database
    && Object.keys(value.passwords ?? {}).sort().join(',') === Object.values(roles).sort().join(',')
    && Object.values(value.passwords).every(password => typeof password === 'string' && /^[A-Za-z0-9_-]{43}$/.test(password)),
  'PRIVATE_DEVELOPMENT_CREDENTIALS_REQUIRED');
  return value;
}

export function parseDevelopmentArguments(args) {
  const result = { apply: false };
  for (let index = 0; index < args.length; index++) {
    const item = args[index];
    if (item === '--apply') { check(!result.apply, 'INVALID_DEVELOPMENT_ARGUMENTS'); result.apply = true; }
    else if (['--plan', '--metadata', '--secrets'].includes(item)) {
      const key = item.slice(2); check(!result[key] && args[index + 1] && path.isAbsolute(args[index + 1]), 'INVALID_DEVELOPMENT_ARGUMENTS');
      result[key] = args[++index];
    } else throw new Error('INVALID_DEVELOPMENT_ARGUMENTS');
  }
  check(result.plan && result.metadata && result.secrets, 'DEVELOPMENT_REVIEW_INPUTS_REQUIRED');
  return result;
}

export async function main(args = process.argv.slice(2)) {
  let admin, migrator, operator, frozen;
  let phase = 'REVIEW_INPUTS', rolesCreated = false;
  try {
    if (args.length === 0 || args.length === 1 && args[0] === '--help') {
      process.stdout.write('Usage: node scripts/apply-neon-development.mjs --plan ABS_PATH --metadata ABS_PATH --secrets ABS_PATH [--apply]\nDefault connects read-only to preview the pinned empty development target. No founder provisioning or app env switch.\n'); return 0;
    }
    const options = parseDevelopmentArguments(args);
    check(options.secrets === path.join(root, '.env.neon-development-roles.json'), 'IGNORED_DEVELOPMENT_CREDENTIAL_FILE_REQUIRED');
    const { plan, schema } = await readNeonFounderPlan(options.plan);
    const metadata = JSON.parse(await readPrivateDevelopmentFile(options.metadata));
    validateDevelopmentMapping(plan, metadata);
    assert.deepEqual(plan.history, await reviewedMigrationHistory());
    const environment = parseEnv(await readPrivateDevelopmentFile(path.join(root, '.env.local')));
    const context = JSON.parse(await readFile(path.join(root, '.neon'), 'utf8'));
    const bootstrapPassword = validateBootstrapEnvironment(environment, context);
    // No ambient libpq settings may redirect or alter these dedicated clients.
    for (const name of ['PGOPTIONS', 'PGSERVICE', 'PGSERVICEFILE', 'PGHOSTADDR']) delete process.env[name];
    phase = 'READ_ONLY_PREVIEW';
    admin = await connectDevelopmentRole('neondb_owner', bootstrapPassword);
    await admin.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const before = await emptyTarget(admin);
    await admin.query('ROLLBACK');
    if (!options.apply) {
      process.stdout.write(`${JSON.stringify({ status: 'development_preview_passed', target: plan.target,
        before, roles: plan.roles, migrations: plan.history.length, writes: 0, realFoundersGranted: false })}\n`); return 0;
    }

    // Freeze reviewed bytes before the first remote write. Drizzle receives the
    // exact saved journal and SQL, not a fresh schema generation or schema push.
    frozen = await mkdtemp('/tmp/jambo-neon-reviewed-migrations-');
    await mkdir(path.join(frozen, 'meta'));
    const journal = await readFile(path.join(migrations, 'meta/_journal.json'));
    check(JSON.parse(journal).entries.length === plan.history.length, 'RELEASE_CHANGED_BEFORE_APPLY');
    await writeFile(path.join(frozen, 'meta/_journal.json'), journal);
    for (const [index, item] of JSON.parse(journal).entries.entries()) {
      check(item.idx === index && typeof item.tag === 'string'
        && new RegExp(`^${String(index).padStart(4, '0')}_[a-z0-9_]+$`).test(item.tag), 'RELEASE_CHANGED_BEFORE_APPLY');
      const bytes = await readFile(path.join(migrations, `${item.tag}.sql`));
      check(hash(bytes) === plan.history[index]?.hash && String(item.when) === plan.history[index].createdAt,
        'RELEASE_CHANGED_BEFORE_APPLY');
      await writeFile(path.join(frozen, `${item.tag}.sql`), bytes);
    }
    assert.deepEqual(readMigrationFiles({ migrationsFolder: frozen }).map(item => ({
      hash: item.hash, createdAt: String(item.folderMillis),
    })), plan.history);
    const passwords = Object.fromEntries(Object.values(roles).map(role => [role, randomBytes(32).toString('base64url')]));
    await writeFile(options.secrets, JSON.stringify({ version: 1, projectId: pinned.project, branchId: pinned.branch,
      host: pinned.host, database: pinned.database, passwords }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    phase = 'CREATE_DISABLED_ROLES';
    await transaction(admin, async () => {
      // Transaction-scoped lock serializes this release without persistent pool state.
      await admin.query("SELECT pg_advisory_xact_lock(hashtextextended('jambo.neon.development.release.v1',0))");
      await emptyTarget(admin);
      await admin.query('REVOKE ALL ON DATABASE neondb FROM PUBLIC');
      await admin.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
      for (const role of Object.values(roles)) {
        // Credentials are random base64url; identifiers are reviewed constants.
        await admin.query(`CREATE ROLE "${role}" ${role === roles.migration ? 'LOGIN' : 'NOLOGIN'}
          NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${passwords[role]}'`);
        await admin.query(`GRANT CONNECT ON DATABASE neondb TO "${role}"`);
      }
      await admin.query(`GRANT CREATE ON DATABASE neondb TO "${roles.migration}"`);
      await admin.query(`GRANT USAGE,CREATE ON SCHEMA public TO "${roles.migration}"`);
    });
    rolesCreated = true;
    phase = 'JOURNALED_MIGRATIONS';
    migrator = await connectDevelopmentRole(roles.migration, passwords[roles.migration]);
    const database = drizzle({ client: migrator });
    // Native migrator owns its transaction. Never wrap it in an outer BEGIN.
    await migrate(database, { migrationsFolder: frozen });
    const history = (await migrator.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    assert.deepEqual(history, plan.history);
    await migrate(database, { migrationsFolder: frozen });
    assert.deepEqual((await migrator.query('SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows, history);
    phase = 'INSTALL_RESTRICTED_GRANTS';
    // Grant relation rights as their actual owner, not by assuming the managed
    // bootstrap administrator is a PostgreSQL superuser. Public-schema USAGE is
    // separately granted by the database/schema administrator.
    await transaction(migrator, async () => {
      for (const statement of buildNeonRuntimeGrantStatements(roles.runtime).slice(1)) await migrator.query(statement);
      for (const statement of operatorGrantStatements()) await migrator.query(statement);
    });
    phase = 'ENABLE_RESTRICTED_LOGINS';
    await transaction(admin, async () => {
      for (const role of [roles.runtime, roles.operator]) await admin.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
      for (const role of [roles.runtime, roles.operator]) await admin.query(`ALTER ROLE "${role}" LOGIN`);
    });
    phase = 'READ_ONLY_ACCEPTANCE';
    operator = await connectDevelopmentRole(roles.operator, passwords[roles.operator]);
    const acceptance = await inspectNeonFounderTarget(operator, plan, schema);
    const flags = (await operator.query(`SELECT has_database_privilege($1,current_database(),'TEMP') AS temporary,
      has_database_privilege($1,current_database(),'CREATE') AS create`, [roles.runtime])).rows[0];
    check(flags.temporary === false && flags.create === false, 'UNREVIEWED_RUNTIME_DATABASE_PRIVILEGES');
    const counts = (await migrator.query(`SELECT (SELECT count(*)::int FROM public."user") AS users,
      (SELECT count(*)::int FROM staff_access) AS staff,(SELECT count(*)::int FROM tax_filing_case) AS cases`)).rows[0];
    check(Object.values(counts).every(value => value === 0), 'EMPTY_RELEASE_ACCOUNT_STATE_REQUIRED');
    process.stdout.write(`${JSON.stringify({ status: 'development_schema_and_roles_applied', before, acceptance,
      historyRows: history.length, migrationRerun: 'no_op', runtimeDatabasePrivileges: flags, counts,
      productionRoutesOpened: false, realFoundersGranted: false, appEnvironmentSwitched: false })}\n`);
    return 0;
  } catch (error) {
    let restrictedLoginsDisabled = null;
    if (rolesCreated && admin) {
      try {
        await transaction(admin, async () => {
          for (const role of [roles.runtime, roles.operator]) await admin.query(`ALTER ROLE "${role}" NOLOGIN`);
        });
        restrictedLoginsDisabled = true;
      } catch { restrictedLoginsDisabled = false; }
    }
    // Never print SQL, connection strings, password-bearing errors or parameters.
    process.stderr.write(`${JSON.stringify({ status: 'development_cutover_not_confirmed', phase,
      code: /^[0-9A-Z_]{1,80}$/.test(error?.message ?? '') ? error.message : 'REVIEW_REQUIRED',
      sqlState: /^[0-9A-Z]{5}$/.test(error?.code ?? '') ? error.code : null,
      automaticRetry: false, restrictedLoginsDisabled,
      note: 'Retain private credentials and inspect this checkpoint; do not repeat apply blindly.' })}\n`);
    return 1;
  } finally {
    await Promise.allSettled([operator, migrator, admin].filter(Boolean).map(client => client.end()));
    if (frozen) await rm(frozen, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main();
