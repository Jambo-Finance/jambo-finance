// Operator-only connectivity check. Never import from application startup.
import { Buffer } from 'node:buffer';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { parseEnv, TextDecoder } from 'node:util';
import { fileURLToPath, URL } from 'node:url';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { assertVerifiedPostgresTls } from './provision-founders.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const expectedTables = ['account','audit_event','passkey','rate_limit','session','session_reference','sign_in_policy',
  'staff_access','tax_filing_case','tax_filing_case_client_access','tax_filing_case_message',
  'tax_filing_case_support_grant','two_factor','user','verification'];
function check(value) { if (!value) throw new Error('UNCONFIRMED'); }
function connection(value) {
  const url = new URL(value);
  check(['postgres:', 'postgresql:'].includes(url.protocol) && (!url.port || url.port === '5432') && !url.hash
    && /^ep-[a-z0-9-]+(?:\.c-[0-9]+)?\.[a-z0-9-]+\.(?:aws|azure)\.neon\.tech$/.test(url.hostname));
  const keys = [...url.searchParams.keys()];
  check(new Set(keys).size === keys.length && keys.every(key => ['sslmode','channel_binding'].includes(key))
    && ['require','verify-full'].includes(url.searchParams.get('sslmode'))
    && (!url.searchParams.has('channel_binding') || url.searchParams.get('channel_binding') === 'require'));
  const result = { host: url.hostname, database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
  check(result.database && !result.database.includes('/') && result.user && result.password);
  return result;
}

let client, phase = 'SETTINGS', started = false;
try {
  check(process.argv.length === 2 || process.argv.length === 3 && process.argv[2] === '--help');
  if (process.argv[2] === '--help') {
    process.stdout.write('Usage: node scripts/check-neon.mjs\nReads private root .env.local and .neon; connects with verified TLS for read-only metadata. No migrations or grants.\n');
  } else {
    const context = JSON.parse(await readFile(path.join(root, '.neon'), 'utf8'));
    const handle = await open(path.join(root, '.env.local'), constants.O_RDONLY | constants.O_NOFOLLOW);
    let environment;
    try {
      const stat = await handle.stat();
      check(stat.isFile() && stat.size <= 65536 && (stat.mode & 0o077) === 0
        && (!process.getuid || stat.uid === process.getuid()));
      const bytes = Buffer.alloc(65537);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0); check(bytesRead <= 65536);
      environment = parseEnv(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)));
    } finally { await handle.close(); }
    check(typeof context.orgId === 'string' && /^org-[a-z0-9-]+$/.test(context.orgId)
      && typeof context.projectId === 'string' && /^[a-z0-9-]+$/.test(context.projectId)
      && typeof context.branch === 'string' && context.branch.length > 0
      && context.branch === environment.NEON_BRANCH && /^br-[a-z0-9-]+$/.test(environment.NEON_BRANCH_ID ?? ''));
    const direct = connection(environment.DATABASE_URL_UNPOOLED);
    const runtime = connection(environment.DATABASE_URL);
    check(!direct.host.includes('-pooler.') && runtime.host.replace(/-pooler(?=\.)/, '') === direct.host
      && runtime.database === direct.database && runtime.user === direct.user && runtime.password === direct.password);
    phase = 'CONNECTION';
    client = new pg.Client({ host: direct.host, port: 5432, database: direct.database, user: direct.user,
      password: () => direct.password, ssl: { rejectUnauthorized: true }, enableChannelBinding: true,
      options: '-c default_transaction_read_only=on -c search_path=pg_catalog',
      connectionTimeoutMillis: 5000, query_timeout: 10000, application_name: 'jambo-neon-read-only-check' });
    client.on('error', () => {}); await client.connect();
    assertVerifiedPostgresTls(client, direct.host);
    phase = 'READ_ONLY_METADATA';
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); started = true;
    await client.query("SET LOCAL statement_timeout='5s'");
    const database = drizzle({ client });
    const identity = (await database.execute(sql`SELECT current_database() AS database,current_user AS role,
      session_user AS login,current_setting('server_version_num') AS version,
      r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
      EXISTS(SELECT 1 FROM pg_roles a WHERE a.rolname='neon_superuser' AND pg_has_role(current_user,a.oid,'MEMBER')) AS neon_admin
      FROM pg_roles r WHERE r.rolname=current_user`)).rows[0];
    check(identity?.database === direct.database && identity.role === direct.user && identity.login === direct.user);
    const relations = (await database.execute(sql`SELECT n.nspname AS schema,c.relname AS name,c.relkind AS kind
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('public','drizzle','neon_auth') AND c.relkind IN ('r','p','v','m','f') ORDER BY n.nspname,c.relname`)).rows;
    await client.query('ROLLBACK'); started = false;
    const present = relations.filter(row => row.schema === 'public').map(row => row.name);
    process.stdout.write(`${JSON.stringify({ connection: 'PASS', tlsCertificateVerified: true,
      context: { orgId: context.orgId, projectId: context.projectId, branch: context.branch, branchId: environment.NEON_BRANCH_ID },
      host: direct.host, database: identity.database, role: identity.role, postgresVersion: identity.version,
      adminRole: ['rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls','neon_admin'].some(key => identity[key] === true),
      relations, missingApplicationTables: expectedTables.filter(name => !present.includes(name)),
      applicationReady: false, gate: 'reviewed-schema-history-and-runtime-role-required' })}\n`);
  }
} catch {
  process.stderr.write(`${JSON.stringify({ connection: 'FAIL', applicationReady: false, code: `NEON_CHECK_${phase}_NOT_CONFIRMED` })}\n`);
  process.exitCode = 1;
} finally {
  if (started) await client.query('ROLLBACK').catch(() => {});
  if (client) await client.end().catch(() => {});
}
