// One-shot deployment preflight. It never imports the app, migrates or sends mail.
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const canonicalOrigin = 'https://jambofinance.com';
const forbiddenKeys = [
  'JAMBO_LOCAL_AUTH_ENABLED', 'JAMBO_LOCAL_AUTH_UPSTREAM_ORIGIN',
  'MIGRATION_DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'FOUNDER_PROVISION_PASSWORD',
  'PGPASSWORD', 'PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE',
  'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED',
];
const limits = [
  'Configuration checks do not prove the selected Neon branch or shared Auth-key compatibility.',
  'Purpose-key checks do not prove independent generation or compatibility with existing proofs and queued ciphertext.',
  'Readiness checks do not prove complete schema/grants, SES authorization, delivery or credential renewal.',
];

function scalar(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && [...value].every(character => character.codePointAt(0) >= 32 && character.codePointAt(0) !== 127);
}

function email(value) {
  return scalar(value) && value.length <= 320
    && /^[^@\s<>,]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(value);
}

// Match the maintained mail library's canonical base64 32-byte key contract.
// Keep this checker dependency-free: CI runs it before installing packages.
function purposeKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(value)) return false;
  const decoded = Buffer.from(value, 'base64');
  try { return decoded.length === 32 && decoded.toString('base64') === value; }
  finally { decoded.fill(0); }
}

function database(value) {
  if (!scalar(value)) return undefined;
  try {
    const url = new URL(value);
    const keys = [...url.searchParams.keys()];
    if (!['postgres:', 'postgresql:'].includes(url.protocol)
      || (url.port && url.port !== '5432') || url.hash
      || !/^ep-[a-z0-9-]+-pooler(?:\.c-[0-9]+)?\.[a-z0-9-]+\.(?:aws|azure)\.neon\.tech$/.test(url.hostname)
      || new Set(keys).size !== keys.length
      || !keys.every(key => ['sslmode', 'channel_binding'].includes(key))
      || !['require', 'verify-full'].includes(url.searchParams.get('sslmode'))
      || (url.searchParams.has('channel_binding') && url.searchParams.get('channel_binding') !== 'require')) return undefined;
    const name = decodeURIComponent(url.pathname.slice(1));
    const user = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    if (!scalar(name) || name.includes('/') || !scalar(user) || !scalar(password)) return undefined;
    return { host: url.hostname, port: 5432, database: name, user, password };
  } catch {
    return undefined;
  }
}

/** Returns fixed labels only: never include an input value or provider exception. */
export function validateRuntime(env) {
  const errors = [];
  const check = (code, passed) => { if (!passed) errors.push(code); return passed; };
  const checks = {
    canonicalOrigin: check('BETTER_AUTH_URL_INVALID', env.BETTER_AUTH_URL === canonicalOrigin),
    authSecret: check('BETTER_AUTH_SECRET_INVALID', scalar(env.BETTER_AUTH_SECRET) && env.BETTER_AUTH_SECRET.length >= 32),
    // Outbound mail links are independent of per-instance Auth transport. This
    // deployed website has one selected public origin; local/ngrok keep theirs.
    mailOrigin: check('PUBLIC_APP_ORIGIN_INVALID', env.PUBLIC_APP_ORIGIN === canonicalOrigin),
    mailDeliveryKey: check('MAIL_DELIVERY_KEY_INVALID', purposeKey(env.MAIL_DELIVERY_KEY)),
    supportProofKey: check('GENERAL_SUPPORT_PROOF_KEY_INVALID', purposeKey(env.GENERAL_SUPPORT_PROOF_KEY)),
    databaseUrl: check('DATABASE_URL_INVALID', Boolean(database(env.DATABASE_URL))),
    awsRegion: check('AWS_REGION_INVALID', env.AWS_REGION === 'us-east-2'),
    sesSender: check('SES_FROM_ADDRESS_INVALID', env.SES_FROM_ADDRESS === 'accounts@jambofinance.com'),
    sesConfigurationSet: check('SES_CONFIGURATION_SET_INVALID', scalar(env.SES_CONFIGURATION_SET)
      && /^[A-Za-z0-9_-]{1,64}$/.test(env.SES_CONFIGURATION_SET)),
    productionRuntime: check('RUNTIME_CONSTANTS_INVALID', env.NODE_ENV === 'production'
      && env.HOSTNAME === '0.0.0.0' && env.PORT === '3000'),
    noOperatorOverrides: check('FORBIDDEN_RUNTIME_OVERRIDE', forbiddenKeys.every(key => env[key] === undefined)),
  };
  const encodedAuthSecret = typeof env.BETTER_AUTH_SECRET === 'string'
    ? Buffer.from(env.BETTER_AUTH_SECRET, 'utf8').toString('base64') : undefined;
  checks.distinctPurposeKeys = checks.mailDeliveryKey && checks.supportProofKey
    && env.MAIL_DELIVERY_KEY !== env.GENERAL_SUPPORT_PROOF_KEY
    && [env.MAIL_DELIVERY_KEY, env.GENERAL_SUPPORT_PROOF_KEY]
      .every(value => value !== env.BETTER_AUTH_SECRET && value !== encodedAuthSecret);
  if (checks.mailDeliveryKey && checks.supportProofKey) {
    check('PURPOSE_KEYS_REUSED', checks.distinctPurposeKeys);
  }
  for (const key of ['SES_REPLY_TO_ADDRESS', 'SES_FEEDBACK_ADDRESS']) {
    check(`${key}_INVALID`, env[key] === undefined || env[key] === '' || email(env[key]));
  }
  const access = scalar(env.AWS_ACCESS_KEY_ID);
  const secret = scalar(env.AWS_SECRET_ACCESS_KEY);
  const token = scalar(env.AWS_SESSION_TOKEN);
  const supplied = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']
    .some(key => env[key] !== undefined);
  checks.environmentCredentials = check('AWS_ENV_CREDENTIALS_INCOMPLETE', !supplied
    || (access && secret && (env.AWS_SESSION_TOKEN === undefined || token)));
  return {
    ok: errors.length === 0,
    mode: 'config',
    checks,
    credentialSource: supplied ? 'environment-pair' : 'external-provider-required',
    errors,
    limits,
  };
}

function defaultDatabaseClient(options) {
  // The runtime copy sits beside the standalone app's server.js/node_modules.
  const require = createRequire(new URL('./server.js', import.meta.url));
  const { Client } = require('pg');
  return new Client(options);
}

async function defaultCredentials(env) {
  const require = createRequire(new URL('./server.js', import.meta.url));
  const { SESv2Client } = require('@aws-sdk/client-sesv2');
  const client = new SESv2Client({ region: env.AWS_REGION });
  try { return await client.config.credentials(); }
  finally { client.destroy(); }
}

/** Dependency injection keeps fixtures offline; the CLI alone uses runtime providers. */
export async function checkReadiness(env, {
  createDatabaseClient = defaultDatabaseClient,
  resolveCredentials = defaultCredentials,
  now = Date.now,
} = {}) {
  const result = { ...validateRuntime(env), mode: 'readiness' };
  result.checks = { ...result.checks, databaseConnection: false, databaseIdentity: false,
    restrictedDatabaseRole: false, credentialsResolved: false };
  if (!result.ok) return result;

  const expected = database(env.DATABASE_URL);
  let client;
  let transaction = false;
  let databaseError = false;
  try {
    client = createDatabaseClient({ ...expected, enableChannelBinding: true,
      connectionTimeoutMillis: 5_000, query_timeout: 5_000, statement_timeout: 5_000,
      ssl: { rejectUnauthorized: true, servername: expected.host } });
    // pg can emit an idle connection error between awaited queries. Handle it
    // without allowing Node's unhandled-event stack to expose provider details.
    client.on('error', () => { databaseError = true; });
    await client.connect();
    if (client.ssl?.rejectUnauthorized !== true || !client.connection?.stream?.encrypted
      || client.connection.stream.authorized !== true || client.connection.stream.authorizationError) throw new Error();
    result.checks.databaseConnection = true;
    await client.query('BEGIN READ ONLY');
    transaction = true;
    const ping = await client.query('SELECT 1 AS ready');
    if (ping.rows?.length !== 1 || ping.rows[0].ready !== 1) throw new Error();
    const identity = await client.query(`SELECT current_database() AS database_name,
      current_user AS role_name, r.rolsuper, r.rolcreaterole, r.rolcreatedb,
      r.rolbypassrls, r.rolreplication, (r.oid = d.datdba) AS owns_database
      FROM pg_catalog.pg_roles r CROSS JOIN pg_catalog.pg_database d
      WHERE r.rolname = current_user AND d.datname = current_database()`);
    const row = identity.rows?.length === 1 ? identity.rows[0] : undefined;
    result.checks.databaseIdentity = Boolean(row && row.database_name === expected.database && row.role_name === expected.user);
    result.checks.restrictedDatabaseRole = Boolean(row && ['rolsuper', 'rolcreaterole', 'rolcreatedb',
      'rolbypassrls', 'rolreplication', 'owns_database'].every(key => row[key] === false));
    if (databaseError || !result.checks.databaseIdentity || !result.checks.restrictedDatabaseRole) throw new Error();
  } catch {
    result.errors.push('DATABASE_READINESS_FAILED');
  } finally {
    if (transaction) {
      try { await client.query('ROLLBACK'); }
      catch { result.errors.push('DATABASE_ROLLBACK_FAILED'); }
    }
    if (client) {
      try { await client.end(); }
      catch { result.errors.push('DATABASE_CLOSE_FAILED'); }
    }
  }
  if (databaseError && !result.errors.includes('DATABASE_READINESS_FAILED')) result.errors.push('DATABASE_READINESS_FAILED');
  if (result.errors.length === 0) {
    try {
      const credentials = await resolveCredentials(env);
      const expiration = credentials?.expiration;
      if (!scalar(credentials?.accessKeyId) || !scalar(credentials?.secretAccessKey)
        || (credentials.sessionToken !== undefined && !scalar(credentials.sessionToken))
        || (expiration !== undefined && (!(expiration instanceof Date)
          || !Number.isFinite(expiration.getTime()) || expiration.getTime() <= now()))) throw new Error();
      result.checks.credentialsResolved = true;
    } catch {
      result.errors.push('AWS_CREDENTIAL_RESOLUTION_FAILED');
    }
  }
  result.ok = result.errors.length === 0;
  return result;
}

async function main() {
  const mode = process.argv[2] ?? 'config';
  if (process.argv.length > 3 || !['config', 'readiness'].includes(mode)) {
    process.stderr.write('Runtime check refused: expected config or readiness.\n');
    process.exitCode = 2;
    return;
  }
  try {
    const result = mode === 'readiness' ? await checkReadiness(process.env) : validateRuntime(process.env);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } catch {
    process.stderr.write('Runtime check failed without exposing configuration details.\n');
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
