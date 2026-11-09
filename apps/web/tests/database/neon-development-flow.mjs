// Explicit remote development acceptance. Never imported by application startup.
// No arguments means help: importing this module never connects or mutates data.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { checkServerIdentity, TLSSocket } from 'node:tls';
import { parseEnv, TextDecoder } from 'node:util';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { connectDevelopmentRole, developmentClientConfig, readDevelopmentCredentials, readPrivateDevelopmentFile } from '../../scripts/apply-neon-development.mjs';
import { inspectNeonFounderTarget, readNeonFounderPlan, reviewedMigrationHistory } from '../../scripts/preflight-neon-founders.mjs';
import { assertVerifiedPostgresTls, inspectProvisioningTarget, provisionFounders } from '../../scripts/provision-founders.mjs';
import { createNeonApplicationAuthRuntime, createNeonSyntheticAuthRuntime } from '../browser/neon-auth-runtime.mjs';
import { createSoftwareAuthenticator } from '../authentication/passkey-authenticator.mjs';

const { AbortController, Headers, Request } = globalThis;
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const require = createRequire(import.meta.url), authRequire = createRequire(require.resolve('better-auth'));
const { createOTP } = authRequire('@better-auth/utils/otp');
const { base32 } = authRequire('@better-auth/utils/base32');
const { getIP, normalizeIP, createRateLimitKey } = authRequire('@better-auth/core/utils/ip');
const { normalizePathname } = authRequire('@better-auth/core/utils/url');
const roleNames = { migration: 'jambo_migration_owner', runtime: 'jambo_web', operator: 'jambo_founder_operator' };
const appTables = ['account', 'audit_event', 'passkey', 'rate_limit', 'session', 'session_reference', 'sign_in_policy',
  'staff_access', 'tax_filing_case', 'tax_filing_case_client_access', 'tax_filing_case_message',
  'tax_filing_case_support_grant', 'two_factor', 'user', 'verification'];
const origin = 'https://jambo-neon-synthetic.example.invalid';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const quote = value => `"${value.replaceAll('"', '""')}"`;
const check = (condition, code) => { if (!condition) throw new Error(code); };
const usage = 'Usage: node tests/database/neon-development-flow.mjs --run-synthetic --plan ABS_PATH --secrets ABS_PATH [--use-local-app-database]\nDefault: help only, no private input reads, connections or writes. Requires the reviewed empty development database; captures all email locally.\n';

export function parseNeonFlowArguments(args) {
  if (args.length === 0 || args.length === 1 && args[0] === '--help') return { help: true };
  const result = {};
  for (let index = 0; index < args.length; index++) {
    const item = args[index];
    if (item === '--run-synthetic') { check(!result.run, 'INVALID_SYNTHETIC_ARGUMENTS'); result.run = true; }
    else if (item === '--use-local-app-database') {
      check(!result.useLocalAppDatabase, 'INVALID_SYNTHETIC_ARGUMENTS'); result.useLocalAppDatabase = true;
    }
    else if (['--plan', '--secrets'].includes(item)) {
      const key = item.slice(2);
      check(!result[key] && args[index + 1] && path.isAbsolute(args[index + 1]), 'ABSOLUTE_SYNTHETIC_INPUTS_REQUIRED');
      result[key] = args[++index];
    } else throw new Error('INVALID_SYNTHETIC_ARGUMENTS');
  }
  check(result.run === true && result.plan && result.secrets, 'EXPLICIT_SYNTHETIC_RUN_REQUIRED');
  check(result.secrets === path.join(root, '.env.neon-development-roles.json'), 'IGNORED_DEVELOPMENT_CREDENTIAL_FILE_REQUIRED');
  return result;
}

export function validateLocalAppDatabaseUrl(value, password) {
  let url;
  try { url = new URL(value); } catch { throw new Error('REVIEWED_LOCAL_APP_DATABASE_URL_REQUIRED'); }
  const expected = developmentClientConfig(roleNames.runtime, password, { pooled: true });
  const keys = [...url.searchParams.keys()];
  check(['postgres:', 'postgresql:'].includes(url.protocol) && url.hostname === expected.host
    && (!url.port || url.port === '5432') && url.pathname === `/${expected.database}` && !url.hash
    && decodeURIComponent(url.username) === expected.user && decodeURIComponent(url.password) === password
    && new Set(keys).size === keys.length && keys.every(key => ['sslmode', 'channel_binding'].includes(key))
    && url.searchParams.get('sslmode') === 'verify-full'
    && (!url.searchParams.has('channel_binding') || url.searchParams.get('channel_binding') === 'require'),
  'REVIEWED_LOCAL_APP_DATABASE_URL_REQUIRED');
  return Object.freeze({ host: expected.host, database: expected.database, user: expected.user, sslmode: 'verify-full' });
}

class CookieJar {
  values = new Map();
  update(headers) {
    for (const entry of headers.getSetCookie()) {
      const [first] = entry.split(';'), equal = first.indexOf('=');
      const name = first.slice(0, equal), value = first.slice(equal + 1);
      if (!value || /max-age=0/i.test(entry)) this.values.delete(name); else this.values.set(name, value);
    }
  }
  header() { return [...this.values].map(([name, value]) => `${name}=${value}`).join('; '); }
}

function verifiedRuntimePool(password, tlsProofs) {
  const config = developmentClientConfig(roleNames.runtime, password, { pooled: true });
  class VerifiedClient extends pg.Client {
    connect(callback) {
      if (!callback) return new Promise((resolve, reject) => this.connect(error => error ? reject(error) : resolve()));
      return super.connect(error => {
        if (error) { callback(error); return; }
        try {
          check(this.host === config.host && this.database === config.database && this.user === config.user,
            'POOLED_RUNTIME_TARGET_CHANGED');
          assertVerifiedPostgresTls(this, config.host);
          tlsProofs.push({ hostname: config.host, certificateVerified: true, protocol: this.connection.stream.getProtocol() });
        } catch (failure) { void this.end().then(() => callback(failure), () => callback(failure)); return; }
        callback(null);
      });
    }
  }
  return new pg.Pool({ ...config, Client: VerifiedClient, max: 4 });
}

// Observe the ORIGINAL application's Pool; never replace its Client/configuration.
// pg8.23 parses verify-full as ssl:{}: undefined rejectUnauthorized retains Node's
// strict default. Prove the actual socket/certificate rather than requiring an
// explicit boolean that this ordinary URL configuration does not supply.
export function observeApplicationPool(pool, url, target, tlsProofs) {
  check(pool instanceof pg.Pool && pool.options.connectionString === url
    && pool.options.max === 10 && pool.options.connectionTimeoutMillis === 5_000
    && pool.options.enableChannelBinding === true, 'ORIGINAL_APPLICATION_POOL_REQUIRED');
  const verified = new WeakSet();
  let failure;
  function verify(client) {
    check(client.host === target.host && client.user === target.user && client.database === target.database
      && client.ssl && client.ssl.rejectUnauthorized !== false && client.ssl.checkServerIdentity === undefined,
    'ORIGINAL_APPLICATION_TLS_CONFIG_REQUIRED');
    const stream = client.connection?.stream;
    check(stream instanceof TLSSocket && stream.encrypted && stream.authorized && !stream.authorizationError
      && checkServerIdentity(target.host, stream.getPeerCertificate()) === undefined, 'ORIGINAL_APPLICATION_TLS_REQUIRED');
    if (!verified.has(client)) {
      verified.add(client);
      tlsProofs.push({ hostname: target.host, certificateVerified: true, protocol: stream.getProtocol(),
        source: 'original_application_pool' });
    }
  }
  pool.on('connect', client => {
    try { verify(client); }
    catch (error) { failure = error; void client.end().catch(() => {}); }
  });
  return { verify, assert: () => { if (failure) throw failure; } };
}

export async function compositionAndCounts(client) {
  const relations = (await client.query(`SELECT n.nspname AS schema,c.relname AS name,c.relkind AS kind
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname IN ('public','drizzle','neon_auth') AND c.relkind IN ('r','p','v','m','f')
    ORDER BY n.nspname,c.relname`)).rows;
  assert.deepEqual(relations, [{ schema: 'drizzle', name: '__drizzle_migrations', kind: 'r' },
    ...appTables.map(name => ({ schema: 'public', name, kind: 'r' }))]);
  const counts = {};
  for (const table of appTables) counts[table] = (await client.query(`SELECT count(*)::int AS n FROM public.${quote(table)}`)).rows[0].n;
  return counts;
}

async function transaction(client, work) {
  await client.query('BEGIN');
  try { const value = await work(); await client.query('COMMIT'); return value; }
  catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
}

// Ownership is a recorded native ID plus its exact planned email, never a
// wildcard domain, row-count difference, name or role supplied by a browser.
export async function cleanSyntheticRows(client, ledger) {
  const plannedEmails = ledger.actors.map(actor => actor.email);
  const discovered = (await client.query('SELECT id,email FROM public."user" WHERE email=ANY($1::text[])', [plannedEmails])).rows;
  for (const row of discovered) {
    const actor = ledger.actors.find(value => value.email === row.email);
    check(actor && (!actor.userId || actor.userId === row.id), 'SYNTHETIC_USER_IDENTITY_CHANGED');
    actor.userId = row.id;
  }
  const userIds = ledger.actors.map(actor => actor.userId).filter(Boolean).sort();
  return transaction(client, async () => {
    for (const id of userIds) {
      const row = (await client.query('SELECT id,email FROM public."user" WHERE id=$1 FOR UPDATE', [id])).rows[0];
      check(!row || ledger.actors.some(actor => actor.userId === row.id && actor.email === row.email), 'SYNTHETIC_USER_IDENTITY_CHANGED');
    }
    const cases = (await client.query(`SELECT id,created_by_user_id,creation_request_id FROM public.tax_filing_case
      WHERE id=ANY($1::uuid[]) OR created_by_user_id=ANY($2::text[]) ORDER BY id FOR UPDATE`, [ledger.caseIds, userIds])).rows;
    for (const row of cases) {
      const clientActor = ledger.actors.find(actor => actor.key === 'client');
      check(row.created_by_user_id === clientActor?.userId && row.creation_request_id === ledger.caseRequestId,
        'UNTRACKED_SYNTHETIC_CASE_REFERENCE');
      if (!ledger.caseIds.includes(row.id)) ledger.caseIds.push(row.id); // Recover one ambiguous creation acknowledgement by its recorded UUID.
    }
    const scope = [ledger.caseIds, userIds];
    const links = (await client.query(`SELECT tax_filing_case_id AS case_id,user_id,granted_by_user_id AS granter,revoked_by_user_id AS revoker
      FROM public.tax_filing_case_client_access WHERE tax_filing_case_id=ANY($1::uuid[]) OR user_id=ANY($2::text[])
        OR granted_by_user_id=ANY($2::text[]) OR revoked_by_user_id=ANY($2::text[])
      UNION ALL SELECT tax_filing_case_id,staff_user_id,granted_by_user_id,revoked_by_user_id
      FROM public.tax_filing_case_support_grant WHERE tax_filing_case_id=ANY($1::uuid[]) OR staff_user_id=ANY($2::text[])
        OR granted_by_user_id=ANY($2::text[]) OR revoked_by_user_id=ANY($2::text[])
      UNION ALL SELECT tax_filing_case_id,author_user_id,NULL,NULL FROM public.tax_filing_case_message
      WHERE tax_filing_case_id=ANY($1::uuid[]) OR author_user_id=ANY($2::text[])`, scope)).rows;
    check(links.every(row => ledger.caseIds.includes(row.case_id)
      && [row.user_id, row.granter, row.revoker].every(id => id === null || userIds.includes(id))), 'FOREIGN_SYNTHETIC_CASE_REFERENCE');
    const resourceIds = new Set([...ledger.caseIds, ...(await client.query(`SELECT id FROM public.tax_filing_case_support_grant
      WHERE tax_filing_case_id=ANY($1::uuid[]) UNION SELECT id FROM public.tax_filing_case_message
      WHERE tax_filing_case_id=ANY($1::uuid[])`, [ledger.caseIds])).rows.map(row => row.id)]);
    const audits = (await client.query(`SELECT actor_user_id,subject_user_id,tax_filing_case_id,resource_id FROM public.audit_event
      WHERE actor_user_id=ANY($2::text[]) OR subject_user_id=ANY($2::text[]) OR tax_filing_case_id=ANY($1::uuid[])`, scope)).rows;
    check(audits.every(row => [row.actor_user_id, row.subject_user_id].every(id => id === null || userIds.includes(id))
      && (row.tax_filing_case_id === null || ledger.caseIds.includes(row.tax_filing_case_id))
      && (row.resource_id === null || resourceIds.has(row.resource_id))), 'FOREIGN_SYNTHETIC_AUDIT_REFERENCE');
    const verificationIds = [...ledger.verification.keys()];
    const verificationRows = (await client.query('SELECT id,identifier FROM public.verification WHERE id=ANY($1::text[]) FOR UPDATE', [verificationIds])).rows;
    check(verificationRows.every(row => ledger.verification.get(row.id) === row.identifier), 'SYNTHETIC_VERIFICATION_IDENTITY_CHANGED');
    const deleted = {};
    deleted.audit_event = (await client.query(`DELETE FROM public.audit_event WHERE actor_user_id=ANY($2::text[])
      OR subject_user_id=ANY($2::text[]) OR tax_filing_case_id=ANY($1::uuid[])`, scope)).rowCount;
    for (const table of ['tax_filing_case_message', 'tax_filing_case_support_grant', 'tax_filing_case_client_access']) {
      deleted[table] = (await client.query(`DELETE FROM public.${quote(table)} WHERE tax_filing_case_id=ANY($1::uuid[])`, [ledger.caseIds])).rowCount;
    }
    deleted.tax_filing_case = (await client.query('DELETE FROM public.tax_filing_case WHERE id=ANY($1::uuid[])', [ledger.caseIds])).rowCount;
    deleted.staff_access = (await client.query('DELETE FROM public.staff_access WHERE user_id=ANY($1::text[])', [userIds])).rowCount;
    deleted.user = (await client.query('DELETE FROM public."user" WHERE id=ANY($1::text[])', [userIds])).rowCount;
    deleted.verification = (await client.query(`DELETE FROM public.verification v USING unnest($1::text[],$2::text[]) AS owned(id,identifier)
      WHERE v.id=owned.id AND v.identifier=owned.identifier`, [verificationIds, [...ledger.verification.values()]])).rowCount;
    deleted.rate_limit = (await client.query('DELETE FROM public.rate_limit WHERE key=ANY($1::text[])', [[...ledger.rateKeys]])).rowCount;
    return deleted;
  });
}

export async function main(args = process.argv.slice(2)) {
  let phase = 'ARGUMENTS', options, plan, schema, migrator, operator, pool, local, directory, leased = false;
  let wrote = false, failure, cleanupFailure, cleanupReport, beforePreflight, afterPreflight, lastNative;
  let applicationPoolObserver, applicationAdapter, localAppEnvironmentSha256;
  const postgresEnvironment = new Map();
  const passed = [], tlsProofs = [], connections = new Set();
  const runId = randomUUID(), password = `Synthetic-${randomBytes(24).toString('base64url')}-9!`;
  const labels = [['founder-a', 'Synthetic Founder A'], ['founder-b', 'Synthetic Founder B'],
    ['staff', 'Synthetic Support Staff'], ['client', 'Synthetic Client'], ['outsider', 'Synthetic Outsider']];
  const actors = labels.map(([key, name], index) => ({ key, name: `${name} (Neon development)`,
    email: `jambo-neon-${runId}-${key}@example.invalid`, ip: `2001:db8:${runId.slice(0, 4)}:${index + 1}::1`, jar: new CookieJar() }));
  const ledger = { runId, actors, caseIds: [], caseRequestId: randomUUID(), founderRequestId: randomUUID(),
    staffRequestId: randomUUID(), verification: new Map(), rateKeys: new Set() };
  let save = Promise.resolve();
  async function persist() {
    if (!directory) return;
    const snapshot = JSON.stringify({ version: 1, runId, phase, caseIds: ledger.caseIds, caseRequestId: ledger.caseRequestId,
      founderRequestId: ledger.founderRequestId, staffRequestId: ledger.staffRequestId,
      actors: actors.map(({ key, name, email, ip, userId }) => ({ key, name, email, ip, userId })),
      verification: [...ledger.verification].map(([id, identifier]) => ({ id, identifier })), rateKeys: [...ledger.rateKeys] }, null, 2) + '\n';
    save = save.then(async () => {
      const temporary = path.join(directory, 'manifest.pending.json');
      await writeFile(temporary, snapshot, { mode: 0o600 });
      await rename(temporary, path.join(directory, 'manifest.json'));
    });
    await save;
  }
  async function checkStep(name, work) {
    phase = name; await persist(); await work(); applicationPoolObserver?.assert(); passed.push(name);
  }
  const person = key => actors.find(actor => actor.key === key);
  try {
    options = parseNeonFlowArguments(args);
    if (options.help) { process.stdout.write(usage); return 0; }
    phase = 'REVIEW_INPUTS';
    ({ plan, schema } = await readNeonFounderPlan(options.plan));
    assert.deepEqual(plan.history, await reviewedMigrationHistory());
    const credentials = await readDevelopmentCredentials(options.secrets);
    const config = developmentClientConfig(roleNames.runtime, credentials.passwords[roleNames.runtime]);
    check(config.host === plan.target.host && config.database === plan.target.database
      && plan.mapping.projectId === credentials.projectId && plan.mapping.branchId === credentials.branchId
      && Object.keys(roleNames).every(key => plan.roles[key] === roleNames[key]) && plan.postgresMajor === 18,
    'REVIEWED_DEVELOPMENT_PLAN_REQUIRED');
    for (const key of ['PGOPTIONS', 'PGSERVICE', 'PGSERVICEFILE', 'PGHOSTADDR']) {
      postgresEnvironment.set(key, process.env[key]); delete process.env[key];
    }
    operator = await connectDevelopmentRole(roleNames.operator, credentials.passwords[roleNames.operator]);
    migrator = await connectDevelopmentRole(roleNames.migration, credentials.passwords[roleNames.migration]);
    const lease = (await migrator.query("SELECT pg_try_advisory_lock(hashtextextended('jambo.neon.development.synthetic.v1',0)) AS locked")).rows[0];
    check(lease.locked, 'ANOTHER_SYNTHETIC_RUN_HOLDS_LEASE'); leased = true;
    await checkStep('FULL_READ_ONLY_PREFLIGHT_AND_EMPTY_BASELINE', async () => {
      beforePreflight = await inspectNeonFounderTarget(operator, plan, schema);
      check(beforePreflight.tableCount === 16, 'EXACT_APPLICATION_AND_JOURNAL_COMPOSITION_REQUIRED');
      check(Object.values(await compositionAndCounts(migrator)).every(count => count === 0), 'EMPTY_DEVELOPMENT_SYNTHETIC_BASELINE_REQUIRED');
    });
    await mkdir(path.join(root, '.local'), { recursive: true, mode: 0o700 });
    directory = await mkdtemp(path.join(root, '.local/neon-synthetic-'));
    await persist();
    let database;
    if (options.useLocalAppDatabase) {
      const text = await readPrivateDevelopmentFile(path.join(root, 'apps/web/.env.development.local'));
      const url = parseEnv(text).DATABASE_URL;
      const target = validateLocalAppDatabaseUrl(url, credentials.passwords[roleNames.runtime]);
      localAppEnvironmentSha256 = createHash('sha256').update(text).digest('hex');
      postgresEnvironment.set('DATABASE_URL', process.env.DATABASE_URL); process.env.DATABASE_URL = url;
      local = await createNeonApplicationAuthRuntime({ origin, plannedEmails: actors.map(actor => actor.email) });
      database = local.runtime.getDatabase(); pool = database.$client;
      check(local.database === database && local.client === pool && globalThis.jamboFinanceDatabase === database
        && local.runtime.getDatabase() === database, 'ORIGINAL_APPLICATION_SINGLETON_REQUIRED');
      applicationPoolObserver = observeApplicationPool(pool, url, target, tlsProofs);
      const client = await pool.connect();
      try { applicationPoolObserver.verify(client); } finally { client.release(); }
      applicationAdapter = { databaseSource: 'src/server/database.ts', databaseInjected: false,
        poolMax: pool.options.max, connectionTimeoutMillis: pool.options.connectionTimeoutMillis,
        enableChannelBinding: pool.options.enableChannelBinding, singletonIdentityVerified: true };
    } else {
      pool = verifiedRuntimePool(credentials.passwords[roleNames.runtime], tlsProofs);
      database = drizzle({ client: pool });
      local = await createNeonSyntheticAuthRuntime({ database, origin, plannedEmails: actors.map(actor => actor.email) });
    }
    pool.on('error', () => {});
    const { runtime, auth } = local, context = await auth.$context;
    const originalCreateVerification = context.internalAdapter.createVerificationValue;
    context.internalAdapter.createVerificationValue = async function (...parameters) {
      const row = await originalCreateVerification.apply(this, parameters);
      check(typeof row?.id === 'string' && typeof row.identifier === 'string', 'NATIVE_VERIFICATION_METADATA_REQUIRED');
      check(!ledger.verification.has(row.id) || ledger.verification.get(row.id) === row.identifier,
        'NATIVE_VERIFICATION_METADATA_CHANGED');
      ledger.verification.set(row.id, row.identifier); await persist();
      return row;
    };
    const headersFor = actor => new Headers({ origin, host: new URL(origin).host,
      cookie: actor.jar.header(), 'user-agent': 'jambo-neon-synthetic-acceptance', 'x-forwarded-for': actor.ip });
    const policy = { recheckResourceAccess: runtime.recheckTaxFilingCaseSessionAccess };
    async function native(actor, endpoint, body, url) {
      check(actors.includes(actor), 'PLANNED_NATIVE_ACTOR_REQUIRED');
      const headers = headersFor(actor);
      if (body !== undefined) headers.set('content-type', 'application/json');
      const request = new Request(url ?? `${origin}/api/auth${endpoint}`, { method: body === undefined ? 'GET' : 'POST', headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'manual' });
      const actualIp = getIP(request, context.options);
      check(actualIp === normalizeIP(actor.ip), 'EXACT_SYNTHETIC_LIMITER_IP_REQUIRED');
      const endpointPath = normalizePathname(request.url, new URL(context.baseURL).pathname);
      const key = createRateLimitKey(actualIp, endpointPath);
      if (!ledger.rateKeys.has(key)) {
        check((await pool.query('SELECT 1 FROM public.rate_limit WHERE key=$1', [key])).rowCount === 0,
          'SYNTHETIC_LIMITER_KEY_ALREADY_EXISTS');
        ledger.rateKeys.add(key); await persist();
      }
      wrote = true;
      const response = await local.native(() => auth.handler(request));
      actor.jar.update(response.headers);
      await local.settle();
      const text = await response.text();
      let data; try { data = JSON.parse(text); } catch { data = null; }
      lastNative = { path: new URL(request.url).pathname, status: response.status,
        code: /^[A-Z0-9_]{1,80}$/.test(data?.code ?? '') ? data.code : null };
      return { status: response.status, data };
    }
    const expectSuccess = result => check(result.status === 200, 'NATIVE_OPERATION_NOT_CONFIRMED');
    const denied = async (work, status = 403) => {
      let error;
      try { await work(); } catch (caught) { error = caught; }
      check(error?.statusCode === status, 'EXPECTED_PERMISSION_DENIAL_NOT_CONFIRMED');
    };
    async function nativeLogin(actor) {
      actor.jar = new CookieJar();
      const pending = await native(actor, '/sign-in/email', { email: actor.email, password });
      expectSuccess(pending); check(pending.data.twoFactorRedirect === true, 'NATIVE_TOTP_CHALLENGE_REQUIRED');
      expectSuccess(await native(actor, '/two-factor/verify-totp', { code: await createOTP(actor.totpSecret).totp() }));
    }
    const domainState = async id => (await migrator.query(`SELECT revision,last_message_number,
      (SELECT count(*)::int FROM public.tax_filing_case_message WHERE tax_filing_case_id=$1) AS messages,
      (SELECT count(*)::int FROM public.audit_event WHERE tax_filing_case_id=$1) AS audits
      FROM public.tax_filing_case WHERE id=$1`, [id])).rows[0];

    await checkStep('POOLED_TLS_IDENTITIES_PARALLEL_TRANSACTIONS_AND_SAVEPOINT', async () => {
      const held = [];
      try {
        const attempts = await Promise.allSettled([0, 1, 2].map(async () => {
          const client = await pool.connect(); held.push(client); connections.add(client);
          applicationPoolObserver?.verify(client);
          await client.query('BEGIN READ ONLY');
          const identity = (await client.query(`SELECT current_user AS role,session_user AS login,current_database() AS database,
            current_setting('server_version_num')::int AS version,pg_backend_pid() AS pid`)).rows[0];
          check(identity.role === roleNames.runtime && identity.login === roleNames.runtime
            && identity.database === plan.target.database && Math.floor(identity.version / 10000) === 18, 'POOLED_DATABASE_IDENTITY_REQUIRED');
          return identity.pid;
        }));
        check(attempts.every(result => result.status === 'fulfilled'), 'PARALLEL_POOLED_TRANSACTION_FAILED');
        const pids = attempts.map(result => result.value);
        check(new Set(pids).size === 3, 'PARALLEL_POOLED_BACKENDS_NOT_DISTINCT');
      } finally {
        await Promise.allSettled(held.map(async client => {
          try { await client.query('ROLLBACK'); } finally { connections.delete(client); client.release(); }
        }));
      }
      const kept = `neon-${runId}-kept`, rolledBack = `neon-${runId}-rolled-back`;
      const identifier = `neon-savepoint-${runId}`;
      ledger.verification.set(kept, identifier); ledger.verification.set(rolledBack, identifier); await persist(); wrote = true;
      await database.transaction(async tx => {
        const pid = (await tx.execute(sql`SELECT pg_backend_pid() AS pid`)).rows[0].pid;
        await tx.execute(sql`INSERT INTO public.verification(id,identifier,value,expires_at)
          VALUES(${kept},${identifier},'synthetic-kept',clock_timestamp()+interval '1 hour')`);
        let nestedFailed = false;
        try {
          await tx.transaction(async nested => {
            check((await nested.execute(sql`SELECT pg_backend_pid() AS pid`)).rows[0].pid === pid, 'SAVEPOINT_BACKEND_CHANGED');
            await nested.execute(sql`INSERT INTO public.verification(id,identifier,value,expires_at)
              VALUES(${rolledBack},${identifier},'synthetic-rolled-back',clock_timestamp()+interval '1 hour')`);
            throw new Error('INTENTIONAL_SYNTHETIC_SAVEPOINT_ROLLBACK');
          });
        } catch (error) { check(error.message === 'INTENTIONAL_SYNTHETIC_SAVEPOINT_ROLLBACK', 'UNEXPECTED_SAVEPOINT_FAILURE'); nestedFailed = true; }
        check(nestedFailed && (await tx.execute(sql`SELECT pg_backend_pid() AS pid`)).rows[0].pid === pid, 'SAVEPOINT_ROLLBACK_NOT_CONFIRMED');
        check((await tx.execute(sql`SELECT count(*)::int AS n FROM public.verification WHERE id=${rolledBack}`)).rows[0].n === 0,
          'SAVEPOINT_ROW_SURVIVED_ROLLBACK');
      });
      check((await pool.query('SELECT count(*)::int AS n FROM public.verification WHERE id=$1', [kept])).rows[0].n === 1,
        'OUTER_TRANSACTION_NOT_COMMITTED');
    });

    await checkStep('FIVE_NATIVE_SIGNUPS_VERIFIED_EMAIL_TOTP_AND_EXACT_RECOVERY_ACKNOWLEDGEMENT', async () => {
      for (const actor of actors) {
        expectSuccess(await native(actor, '/sign-up/email', { name: actor.name, email: actor.email, password }));
        const row = (await migrator.query('SELECT id,email,email_verified FROM public."user" WHERE email=$1', [actor.email])).rows[0];
        check(row?.email === actor.email && row.email_verified === false, 'NATIVE_SYNTHETIC_SIGNUP_REQUIRED');
        actor.userId = row.id; await persist();
        const message = local.messages.find(value => value.to === actor.email);
        const link = new URL(message?.text.match(/https?:\/\/[^\s<>"']+/)?.[0]);
        check(link.origin === origin && link.pathname === '/api/auth/verify-email' && link.searchParams.get('token'),
          'CAPTURED_NATIVE_VERIFICATION_LINK_REQUIRED');
        const verified = await native(actor, '/verify-email', undefined, link.href);
        check([200, 302].includes(verified.status), 'NATIVE_EMAIL_VERIFICATION_NOT_CONFIRMED');
        expectSuccess(await native(actor, '/sign-in/email', { email: actor.email, password }));
        const enrollment = await native(actor, '/two-factor/enable', { password }); expectSuccess(enrollment);
        const encoded = new URL(enrollment.data.totpURI).searchParams.get('secret'); check(encoded, 'NATIVE_TOTP_URI_REQUIRED');
        actor.totpSecret = new TextDecoder().decode(base32.decode(encoded));
        expectSuccess(await native(actor, '/two-factor/verify-totp', { code: await createOTP(actor.totpSecret).totp() }));
        await local.native(() => runtime.acknowledgeRecoveryCodes(headersFor(actor), enrollment.data.recoveryCodesVersion));
        const state = await local.native(() => runtime.readAccountSetupStatus(headersFor(actor)));
        check(state.state === 'authenticated' && state.account.id === actor.userId && state.account.email === actor.email
          && state.setupComplete && state.session.factorMethod === 'totp'
          && state.recoveryCodesVersion === state.recoveryCodesAcknowledgedVersion, 'NATIVE_CURRENT_SETUP_REQUIRED');
      }
      check(local.messages.every(message => actors.some(actor => actor.email === message.to)), 'UNPLANNED_EMAIL_CAPTURE');
    });

    await checkStep('SOFTWARE_WEBAUTHN_REGISTRATION_AUTHENTICATION_AND_EXACT_FACTOR_BINDING', async () => {
      const client = person('client'), authenticator = createSoftwareAuthenticator();
      const options = await native(client, '/passkey/generate-register-options'); expectSuccess(options);
      check(options.data.authenticatorSelection.userVerification === 'required', 'WEBAUTHN_UV_REQUIRED');
      const registered = await native(client, '/passkey/verify-registration', { response: authenticator.registration(options.data, { origin }) });
      expectSuccess(registered);
      const originalJar = client.jar; client.jar = new CookieJar();
      try {
        const challenge = await native(client, '/passkey/generate-authenticate-options'); expectSuccess(challenge);
        const signedIn = await native(client, '/passkey/verify-authentication', { response: authenticator.authentication(challenge.data, { origin }) });
        expectSuccess(signedIn);
        const binding = await runtime.resolveCurrentSession(headersFor(client));
        const proof = (await migrator.query(`SELECT s.factor_method,s.factor_passkey_id,p.id,p.counter
          FROM public.session s JOIN public.passkey p ON p.id=s.factor_passkey_id WHERE s.id=$1`, [binding.sessionId])).rows[0];
        check(proof?.factor_method === 'passkey' && proof.factor_passkey_id === registered.data.id && proof.counter > 0,
          'NATIVE_PASSKEY_BINDING_NOT_CONFIRMED');
        const status = await local.native(() => runtime.readSessionPolicyStatus(headersFor(client), 'client'));
        check(['active', 'warning'].includes(status.state), 'NATIVE_PASSKEY_RESOURCE_ACCESS_NOT_CONFIRMED');
        expectSuccess(await native(client, '/sign-out', {}));
      } finally { client.jar = originalJar; }
    });

    await checkStep('SYNTHETIC_FOUNDERS_PROVISIONED_ONLY_THROUGH_RESTRICTED_OPERATOR', async () => {
      const inspected = await inspectProvisioningTarget(operator);
      const manifest = { version: 1, requestId: ledger.founderRequestId,
        founderUserIds: [person('founder-a').userId, person('founder-b').userId],
        target: { host: plan.target.host, port: 5432, transport: 'tls', database: plan.target.database,
          role: plan.roles.operator, ...inspected } };
      check((await provisionFounders(operator, manifest)).status === 'ready', 'SYNTHETIC_FOUNDER_PREVIEW_NOT_READY');
      check((await provisionFounders(operator, manifest, { mode: 'apply' })).status === 'provisioned', 'SYNTHETIC_FOUNDER_PROVISIONING_NOT_CONFIRMED');
      check((await provisionFounders(operator, manifest, { mode: 'apply' })).status === 'already_provisioned', 'SYNTHETIC_FOUNDER_RETRY_CHANGED_STATE');
      // Real sign-in refreshes assurance/activity after staff eligibility makes
      // the current five-minute profile apply. Never edit policy timestamps.
      await nativeLogin(person('founder-a')); await nativeLogin(person('founder-b'));
    });

    await checkStep('SYNTHETIC_STAFF_APPROVAL_USES_ORDERED_USER_LOCKS_AND_CURRENT_FOUNDER_SESSION', async () => {
      const founder = person('founder-a'), staff = person('staff');
      const binding = await runtime.resolveCurrentSession(headersFor(founder));
      await drizzle({ client: migrator }).transaction(async tx => {
        for (const id of [founder.userId, staff.userId].sort()) await tx.execute(sql`SELECT id FROM public."user" WHERE id=${id} FOR NO KEY UPDATE`);
        await runtime.recheckCurrentSession(tx, binding); await runtime.recheckTaxFilingCaseSessionAccess(tx, binding);
        const manager = await tx.execute(sql`SELECT status,can_handle_support,can_manage_support FROM public.staff_access WHERE user_id=${founder.userId} FOR UPDATE`);
        check(manager.rows[0]?.status === 'active' && manager.rows[0].can_manage_support && manager.rows[0].can_handle_support,
          'CURRENT_SYNTHETIC_FOUNDER_APPROVAL_REQUIRED');
        check((await tx.execute(sql`SELECT user_id FROM public.staff_access WHERE user_id=${staff.userId} FOR UPDATE`)).rows.length === 0,
          'SYNTHETIC_STAFF_ALREADY_APPROVED');
        await tx.execute(sql`INSERT INTO public.staff_access(user_id,status,can_handle_support,can_manage_support)
          VALUES(${staff.userId},'active',true,false)`);
        await tx.execute(sql`INSERT INTO public.audit_event(actor_kind,actor_user_id,actor_session_id,subject_user_id,
          action,request_id,revision,staff_status,can_handle_support,can_manage_support)
          VALUES('user',${founder.userId},${binding.sessionId},${staff.userId},'staff.approved',${ledger.staffRequestId},1,'active',true,false)`);
        await runtime.recheckTaxFilingCaseSessionAccess(tx, binding);
      });
    });

    let filing, grant;
    await checkStep('CLIENT_CREATION_RETRY_SCOPED_LISTS_AND_OUTSIDER_DENIAL', async () => {
      const client = person('client'), input = { taxYear: 2026, serviceCode: 'individual_return', creationRequestId: ledger.caseRequestId };
      const created = await local.native(() => runtime.createTaxFilingCase(headersFor(client), input, policy));
      filing = created.taxFilingCase; ledger.caseIds.push(filing.id); await persist();
      assert.deepEqual(await local.native(() => runtime.createTaxFilingCase(headersFor(client), input, policy)), created);
      check((await local.native(() => runtime.listTaxFilingCases(headersFor(client), {}, policy))).taxFilingCases.length === 1, 'CLIENT_CASE_SCOPE_NOT_CONFIRMED');
      check((await local.native(() => runtime.listTaxFilingCases(headersFor(person('outsider')), {}, policy))).taxFilingCases.length === 0, 'OUTSIDER_CASE_SCOPE_NOT_EMPTY');
      await denied(() => local.native(() => runtime.readTaxFilingCaseConversation(headersFor(person('outsider')), { taxFilingCaseId: filing.id }, policy)));
      check((await local.native(() => runtime.listTaxFilingCases(headersFor(person('founder-a')), { scope: 'manager' }, policy))).taxFilingCases.length === 1,
        'FOUNDER_CASE_SCOPE_NOT_CONFIRMED');
    });
    await checkStep('FOUNDER_PICKER_NAMES_ROLES_ASSIGNMENT_AND_INTERNAL_TEAM', async () => {
      const founder = person('founder-a'), staff = person('staff');
      const picker = await local.native(() => runtime.listAssignableSupportStaff(headersFor(founder), { taxFilingCaseId: filing.id }, policy));
      for (const key of ['founder-a', 'founder-b', 'staff']) {
        const actor = person(key), row = picker.staff.find(value => value.userId === actor.userId);
        check(row?.fullName === actor.name && row.role === (key === 'staff' ? 'supportStaff' : 'founder'), 'NAMED_FOUNDER_PICKER_NOT_CONFIRMED');
      }
      grant = await local.native(() => runtime.assignSupport(headersFor(founder), { taxFilingCaseId: filing.id,
        staffUserId: staff.userId, kind: 'primary', expectedTaxFilingCaseRevision: filing.revision,
        reason: 'Synthetic remote acceptance assignment', requestId: randomUUID() }, policy));
      const team = await local.native(() => runtime.readTaxFilingCaseSupportTeam(headersFor(staff), { taxFilingCaseId: filing.id }, policy));
      check(team.members.length === 1 && team.members[0].fullName === staff.name && team.members[0].role === 'supportStaff'
        && team.members[0].supportRole === 'primary', 'NAMED_SUPPORT_TEAM_NOT_CONFIRMED');
      await denied(() => local.native(() => runtime.listAssignableSupportStaff(headersFor(staff), { taxFilingCaseId: filing.id }, policy)));
    });
    await checkStep('CLIENT_STAFF_HISTORY_AND_UNKNOWN_ACKNOWLEDGEMENT_EXACT_RETRY', async () => {
      const client = person('client'), staff = person('staff');
      await local.native(() => runtime.replyAsClient(headersFor(client), { taxFilingCaseId: filing.id,
        membershipRevision: 1, clientRequestId: randomUUID(), body: 'Synthetic client support question.' }, policy));
      const input = { taxFilingCaseId: filing.id, grantId: grant.grantId, clientRequestId: randomUUID(),
        body: 'Synthetic staff reply; first acknowledgement deliberately discarded by the test driver.' };
      // This simulates an unknown acknowledgement at the caller boundary; it
      // proves persisted idempotency, not an actual network fault injection.
      await local.native(() => runtime.replyAsStaff(headersFor(staff), input, policy));
      const before = await domainState(filing.id);
      const receipt = await local.native(() => runtime.replyAsStaff(headersFor(staff), input, policy));
      assert.deepEqual(await domainState(filing.id), before); check(receipt.body === input.body, 'REPLY_RETRY_NOT_CONFIRMED');
      const history = await local.native(() => runtime.readTaxFilingCaseConversation(headersFor(client), { taxFilingCaseId: filing.id }, policy));
      check(history.messages.length === 2 && history.messages[1].id === receipt.id, 'CLIENT_CONVERSATION_HISTORY_NOT_CONFIRMED');
    });
    await checkStep('GRANT_REVOCATION_INVALIDATES_PREVIOUSLY_CREATED_STAFF_PORT', async () => {
      const founder = person('founder-a'), staff = person('staff');
      const port = runtime.createCaseConversationOperations(headersFor(staff), policy), signal = new AbortController().signal;
      await local.native(() => port.read({ taxFilingCaseId: filing.id }, signal));
      const revoked = await local.native(() => runtime.revokeSupport(headersFor(founder), { taxFilingCaseId: filing.id,
        grantId: grant.grantId, expectedTaxFilingCaseRevision: grant.taxFilingCaseRevision,
        requestId: randomUUID(), reason: 'Synthetic remote acceptance revocation' }, policy));
      await denied(() => local.native(() => port.read({ taxFilingCaseId: filing.id }, signal)));
      await denied(() => local.native(() => runtime.replyAsStaff(headersFor(staff), { taxFilingCaseId: filing.id,
        grantId: grant.grantId, clientRequestId: randomUUID(), body: 'Must be denied after grant revocation.' }, policy)));
      grant = await local.native(() => runtime.assignSupport(headersFor(founder), { taxFilingCaseId: filing.id,
        staffUserId: staff.userId, kind: 'primary', expectedTaxFilingCaseRevision: revoked.taxFilingCaseRevision,
        requestId: randomUUID(), reason: 'Synthetic race setup with a fresh grant generation' }, policy));
    });
    await checkStep('OBSERVED_POOLED_USER_LOCK_REVOCATION_WINS_WITH_NO_REPLY_WRITES', async () => {
      const staff = person('staff');
      await nativeLogin(staff);
      const binding = await runtime.resolveCurrentSession(headersFor(staff));
      const before = await domainState(filing.id);
      let outcome, gateOpen = false;
      try {
        await migrator.query('BEGIN'); gateOpen = true;
        const blocker = (await migrator.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        await migrator.query('SELECT id FROM public."user" WHERE id=$1 FOR NO KEY UPDATE', [staff.userId]);
        check((await migrator.query('DELETE FROM public.session WHERE id=$1 AND user_id=$2', [binding.sessionId, staff.userId])).rowCount === 1,
          'EXACT_SYNTHETIC_SESSION_REVOCATION_REQUIRED');
        outcome = local.native(() => runtime.replyAsStaff(headersFor(staff), { taxFilingCaseId: filing.id,
          grantId: grant.grantId, clientRequestId: randomUUID(), body: 'Must not commit after the observed revocation wait.' }, policy))
          .then(value => ({ ok: true, value }), error => ({ ok: false, error }));
        const deadline = Date.now() + 3_500; let blocked = false;
        while (Date.now() < deadline) {
          const waiting = (await migrator.query(`SELECT pid FROM pg_stat_activity
            WHERE datname=current_database() AND usename=$1 AND $2::int=ANY(pg_blocking_pids(pid))`, [roleNames.runtime, blocker])).rows;
          if (waiting.length) { blocked = true; break; }
          await delay(10);
        }
        check(blocked, 'POOLED_USER_LOCK_WAIT_NOT_OBSERVED');
        await migrator.query('COMMIT'); gateOpen = false;
        const result = await outcome;
        check(!result.ok && result.error.statusCode === 401, 'REVOKED_POOLED_REPLY_NOT_DENIED');
        assert.deepEqual(await domainState(filing.id), before);
      } finally {
        try { if (gateOpen) await migrator.query('ROLLBACK'); }
        finally { if (outcome) await outcome; }
      }
    });
    await checkStep('NATIVE_LOGOUT_INVALIDATES_A_RETAINED_FOUNDER_PORT', async () => {
      const actor = person('founder-b'), port = runtime.createCaseConversationOperations(headersFor(actor), policy);
      const signal = new AbortController().signal;
      await local.native(() => port.read({ taxFilingCaseId: filing.id }, signal));
      const binding = await runtime.resolveCurrentSession(headersFor(actor));
      expectSuccess(await native(actor, '/sign-out', {}));
      await denied(() => local.native(() => port.read({ taxFilingCaseId: filing.id }, signal)), 401);
      check((await migrator.query('SELECT count(*)::int AS n FROM public.session_reference WHERE native_session_id=$1', [binding.sessionId])).rows[0].n === 1,
        'NATIVE_LOGOUT_REFERENCE_NOT_RETAINED');
    });
    await checkStep('REAL_BACKEND_DENIES_UNSUPPORTED_RUNTIME_WRITES', async () => {
      for (const statement of ['UPDATE public."user" SET email=email', 'UPDATE public.account SET password=password',
        'UPDATE public.session SET expires_at=expires_at', 'UPDATE public.session_reference SET sign_in_id=sign_in_id',
        'UPDATE public.staff_access SET can_manage_support=true', 'DELETE FROM public.audit_event',
        'DELETE FROM public.tax_filing_case_message', 'CREATE TABLE public.unapproved_synthetic_table(id int)',
        'SELECT * FROM drizzle.__drizzle_migrations']) {
        let error; try { await pool.query(statement); } catch (caught) { error = caught; }
        check(error?.code === '42501', 'EXPECTED_RUNTIME_SQL_DENIAL_NOT_CONFIRMED');
      }
      await local.assertSourceUnchanged();
    });
  } catch (error) { failure = error; }
  finally {
    // Drain/close request infrastructure before privileged cleanup so no late
    // native SQL can commit behind deletion. The pool belongs to this driver.
    try { if (local) await local.close(); } catch { cleanupFailure = new Error('SYNTHETIC_NATIVE_DRAIN_NOT_CONFIRMED'); }
    for (const client of connections) { try { await client.query('ROLLBACK'); } catch { /* Pool shutdown follows. */ } client.release(); }
    let poolDrained = !pool;
    try { if (pool) await pool.end(); poolDrained = true; }
    catch { cleanupFailure ??= new Error('SYNTHETIC_POOL_CLOSE_NOT_CONFIRMED'); }
    if (wrote && migrator && poolDrained) {
      try {
        cleanupReport = await cleanSyntheticRows(migrator, ledger);
        await persist();
        check(Object.values(await compositionAndCounts(migrator)).every(count => count === 0), 'SYNTHETIC_OR_UNOWNED_ROWS_REMAIN');
        afterPreflight = await inspectNeonFounderTarget(operator, plan, schema);
        check(digest(afterPreflight) === digest(beforePreflight), 'SCHEMA_HISTORY_OR_ROLES_CHANGED_DURING_SYNTHETIC_RUN');
        passed.push('EXACT_OWNED_CLEANUP_AND_UNCHANGED_SCHEMA_HISTORY_ROLES');
      } catch (error) { cleanupFailure ??= error; }
    }
    if (leased && migrator) {
      try {
        const unlocked = (await migrator.query("SELECT pg_advisory_unlock(hashtextextended('jambo.neon.development.synthetic.v1',0)) AS unlocked")).rows[0];
        check(unlocked?.unlocked, 'SYNTHETIC_LEASE_RELEASE_NOT_CONFIRMED');
      } catch { cleanupFailure ??= new Error('SYNTHETIC_LEASE_RELEASE_NOT_CONFIRMED'); }
    }
    const ended = await Promise.allSettled([operator, migrator].filter(Boolean).map(client => client.end()));
    if (ended.some(result => result.status === 'rejected')) cleanupFailure ??= new Error('SYNTHETIC_DIRECT_CONNECTION_CLOSE_NOT_CONFIRMED');
    for (const [key, value] of postgresEnvironment) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (!cleanupFailure && directory) {
      try { await rm(directory, { recursive: true, force: true }); }
      catch { cleanupFailure = new Error('SYNTHETIC_MANIFEST_REMOVE_NOT_CONFIRMED'); }
    }
  }
  if (options?.help) return 0;
  const safeError = error => ({ code: /^[A-Z0-9_]{1,80}$/.test(error?.body?.code ?? error?.message ?? '')
    ? error.body?.code ?? error.message : 'REVIEW_REQUIRED',
  sqlState: /^[0-9A-Z]{5}$/.test(error?.code ?? '') ? error.code : null,
  statusCode: Number.isInteger(error?.statusCode) ? error.statusCode : null });
  const report = { status: !failure && !cleanupFailure ? 'development_synthetic_acceptance_passed' : 'development_synthetic_acceptance_not_confirmed',
    runId, phase, passedChecks: passed, passedCount: passed.length,
    ...(failure ? { failure: safeError(failure), lastNative } : {}), ...(cleanupFailure ? { cleanupFailure: safeError(cleanupFailure), retainedManifest: directory } : {}),
    tls: { directOperatorAndMigratorVerified: Boolean(beforePreflight), pooledSockets: tlsProofs.length, pooled: tlsProofs },
    cleanup: cleanupReport ?? null, remoteNeon: Boolean(beforePreflight), realFounderAccountsGranted: false,
    databaseMode: options?.useLocalAppDatabase ? 'original_local_application_adapter' : 'injected_test_pool',
    ...(applicationAdapter ? { applicationAdapter, localAppEnvironmentSha256 } : {}),
    liveEmailsSent: false, appEnvironmentSwitched: false, productionRoutesOpened: false,
    limits: ['No browser or hardware authenticator acceptance', 'No memory or throughput measurement',
      'Unknown acknowledgement is simulated at the caller boundary', 'Synthetic test data only; no real founder provisioning'] };
  process.stdout.write(`${JSON.stringify(report)}\n`);
  return failure || cleanupFailure ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main();
