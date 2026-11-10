import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { checkServerIdentity, TLSSocket } from 'node:tls';
import { pathToFileURL } from 'node:url';
import { TextDecoder } from 'node:util';
import pg from 'pg';

const { Client } = pg;
const manifestLimit = 32768;
const bootstrapLock = 'jambo-finance.support-founder-bootstrap.v1';
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const hashPattern = /^[0-9a-f]{64}$/;

export class ProvisioningError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProvisioningError';
    this.code = code;
  }
}

function fail(code, message) { throw new ProvisioningError(code, message); }
function invalid() { fail('INVALID_MANIFEST', 'Use a complete, reviewed founder manifest.'); }
function object(value, keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype
    || Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) invalid();
  return value;
}
function text(value, maximumBytes) {
  if (typeof value !== 'string' || !value || value.trim() !== value
    || value.includes('\u0000') || value !== value.toWellFormed()
    || Buffer.byteLength(value) > maximumBytes) invalid();
  return value;
}

export function validateManifest(value) {
  const single = value?.version === 2;
  const input = object(value, single
    ? ['version', 'stage', 'requestId', 'founderUserId', 'target']
    : ['version', 'requestId', 'founderUserIds', 'target']);
  if (typeof input.requestId !== 'string' || !uuidPattern.test(input.requestId)) invalid();
  let founderUserIds;
  if (single) {
    if (input.stage !== 'single-initial') invalid();
    founderUserIds = [text(input.founderUserId, 256)];
  } else {
    // Version 1 remains the exact two-target contract; one-item arrays and
    // unrecognized versions never acquire the new staged semantics implicitly.
    if (input.version !== 1 || !Array.isArray(input.founderUserIds) || input.founderUserIds.length !== 2) invalid();
    founderUserIds = input.founderUserIds.map((id) => text(id, 256)).sort();
    if (founderUserIds[0] === founderUserIds[1]) invalid();
  }
  const target = object(input.target, ['host', 'port', 'transport', 'database', 'role', 'schemaFingerprint', 'history']);
  const host = text(target.host, 1024);
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535
    || !['unix', 'tls', 'loopback'].includes(target.transport)) invalid();
  if (target.transport === 'unix' ? !path.isAbsolute(host) : /[\s/?#@]/.test(host)) invalid();
  if (target.transport === 'loopback' && (host !== '127.0.0.1' || target.port !== 5433
    || target.database !== 'jambo_finance_development')) invalid();
  if (typeof target.schemaFingerprint !== 'string' || !hashPattern.test(target.schemaFingerprint)
    || !Array.isArray(target.history) || !target.history.length || target.history.length > 128) invalid();
  const history = target.history.map((entry) => {
    object(entry, ['hash', 'createdAt']);
    if (typeof entry.hash !== 'string' || !hashPattern.test(entry.hash)
      || typeof entry.createdAt !== 'string' || !/^[1-9][0-9]{0,18}$/.test(entry.createdAt)
      || BigInt(entry.createdAt) > BigInt('9223372036854775807')) invalid();
    return Object.freeze({ hash: entry.hash, createdAt: entry.createdAt });
  });
  if (new Set(history.map((entry) => entry.hash)).size !== history.length
    || history.some((entry, i) => i > 0 && BigInt(entry.createdAt) <= BigInt(history[i - 1].createdAt))) invalid();
  const reviewedTarget = Object.freeze({
      host, port: target.port, transport: target.transport,
      database: text(target.database, 63), role: text(target.role, 63),
      schemaFingerprint: target.schemaFingerprint, history: Object.freeze(history),
    });
  return single
    ? Object.freeze({ version: 2, stage: 'single-initial', requestId: input.requestId.toLowerCase(),
      founderUserId: founderUserIds[0], target: reviewedTarget })
    : Object.freeze({ version: 1, requestId: input.requestId.toLowerCase(),
      founderUserIds: Object.freeze(founderUserIds), target: reviewedTarget });
}

/** Operates only on the validated immutable v1 or explicit v2 contract. */
export function provisioningUserIds(manifest) {
  return manifest.version === 1 ? manifest.founderUserIds : Object.freeze([manifest.founderUserId]);
}

export function founderAuditRequestId(manifest) {
  if (manifest.version === 1) return manifest.requestId;
  // A v2 retry must not reinterpret an externally truncated v1 pair as complete
  // single-target evidence. v1 requests are UUIDv4; use a deterministic UUIDv8
  // correlation for the separately versioned v2 intent, without schema changes.
  const hex = createHash('sha256').update(JSON.stringify({ version: 2, stage: 'single-initial',
    requestId: manifest.requestId, founderUserId: manifest.founderUserId })).digest('hex').slice(0, 32).split('');
  hex[12] = '8'; hex[16] = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16);
  const value = hex.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

async function schemaObjects(client) {
  const { rows } = await client.query(`
    SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind,
      c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls,
      pg_catalog.pg_get_userbyid(c.relowner) AS owner,
      pg_catalog.pg_has_role(current_user, c.relowner, 'MEMBER') AS owner_member,
      pg_catalog.pg_has_role(current_user, n.nspowner, 'MEMBER') AS schema_owner_member,
      pg_catalog.has_schema_privilege(current_user, n.oid, 'CREATE') AS schema_create,
      (SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
        'name', a.attname, 'type', pg_catalog.format_type(a.atttypid, a.atttypmod),
        'notNull', a.attnotnull, 'default', pg_catalog.pg_get_expr(d.adbin, d.adrelid)) ORDER BY a.attnum)
       FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d
         ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
      COALESCE((SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
        'name', k.conname, 'definition', pg_catalog.pg_get_constraintdef(k.oid)) ORDER BY k.conname)
       FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid), '[]'::json) AS constraints,
      COALESCE((SELECT pg_catalog.json_agg(pg_catalog.pg_get_indexdef(i.indexrelid) ORDER BY i.indexrelid::regclass::text)
       FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid), '[]'::json) AS indexes,
      COALESCE((SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
        'name', t.tgname, 'definition', pg_catalog.pg_get_triggerdef(t.oid),
        'function', pg_catalog.pg_get_functiondef(t.tgfoid)) ORDER BY t.tgname)
       FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal), '[]'::json) AS triggers
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE (n.nspname, c.relname) IN (('public', 'user'), ('public', 'staff_access'),
      ('public', 'audit_event'), ('drizzle', '__drizzle_migrations'))
    ORDER BY n.nspname, c.relname
  `);
  if (rows.length !== 4 || rows.some((row) => row.kind !== 'r' || row.rls || row.force_rls)) {
    fail('SCHEMA_NOT_READY', 'Required tables must exist with the reviewed schema and visibility policy.');
  }
  return rows;
}

function fingerprint(objects) {
  // Privileges depend on the caller; physical schema identity does not.
  const shape = objects.map(({ owner_member, schema_owner_member, schema_create, ...row }) => {
    void owner_member; void schema_owner_member; void schema_create;
    return row;
  });
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex');
}

async function history(client) {
  const { rows } = await client.query(`SELECT hash, created_at::text AS "createdAt"
    FROM drizzle.__drizzle_migrations ORDER BY created_at, id LIMIT 129`);
  return rows;
}

// Read-only metadata for the release operator to review and pin in a private
// manifest. Inspecting this information does not approve or provision anything.
export async function inspectProvisioningTarget(client) {
  if (!(client instanceof Client)) fail('INVALID_CONNECTION', 'Use a dedicated connected PostgreSQL client.');
  let started = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); started = true;
    await client.query('SET LOCAL search_path = pg_catalog');
    await client.query("SET LOCAL statement_timeout = '5s'");
    const objects = await schemaObjects(client);
    const result = { schemaFingerprint: fingerprint(objects), history: await history(client) };
    await client.query('ROLLBACK'); started = false;
    return result;
  } finally { if (started) await client.query('ROLLBACK'); }
}

// pg_stat_ssl describes the backend hop, which can differ from the verified
// client-to-provider TLS hop. Inspect the actual socket owned by this pg client.
export function assertVerifiedPostgresTls(client, hostname) {
  const stream = client?.connection?.stream;
  if (!(client instanceof Client) || !(stream instanceof TLSSocket)
    || client.ssl?.rejectUnauthorized !== true || !stream.encrypted || !stream.authorized
    || stream.authorizationError || checkServerIdentity(hostname, stream.getPeerCertificate())) {
    fail('WRONG_TARGET', 'The connection requires verified TLS for the reviewed hostname.');
  }
}

async function checkTarget(client, manifest, mode) {
  const expected = manifest.target;
  if (client.host !== expected.host || Number(client.port) !== expected.port
    || client.database !== expected.database || client.user !== expected.role
    || (expected.transport !== 'tls' ? client.ssl !== false
      : !client.ssl || client.ssl.rejectUnauthorized !== true)) {
    fail('WRONG_TARGET', 'The connection does not match the reviewed target.');
  }
  if (expected.transport === 'tls') assertVerifiedPostgresTls(client, expected.host);
  const { rows: [identity] } = await client.query(`SELECT current_database() AS database,
    current_user AS role, session_user AS login, r.rolsuper, r.rolcreaterole,
    r.rolcreatedb, r.rolreplication, r.rolbypassrls,
    COALESCE((SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid = pg_backend_pid()), false) AS tls
    FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`);
  if (identity?.database !== expected.database || identity.role !== expected.role || identity.login !== expected.role
    || (expected.transport !== 'tls' && identity.tls)) fail('WRONG_TARGET', 'The database identity does not match the reviewed target.');
  if (identity.rolsuper || identity.rolcreaterole || identity.rolcreatedb || identity.rolreplication || identity.rolbypassrls) {
    fail('UNSAFE_ROLE', 'Use a dedicated restricted operator or preview role.');
  }
  const objects = await schemaObjects(client);
  if (objects.some((row) => row.owner_member || row.schema_owner_member || row.schema_create)) {
    fail('UNSAFE_ROLE', 'The provisioning connection must not own or create application schema objects.');
  }
  if (fingerprint(objects) !== expected.schemaFingerprint) fail('SCHEMA_CHANGED', 'The schema differs from the reviewed target.');
  if (JSON.stringify(await history(client)) !== JSON.stringify(expected.history)) {
    fail('HISTORY_CHANGED', 'The migration history differs from the reviewed target.');
  }
  if (mode === 'apply') await checkApplyPrivileges(client);
}

async function checkApplyPrivileges(client) {
  const { rows: [rights] } = await client.query(`SELECT
    pg_catalog.has_column_privilege(current_user, 'public.user', 'updated_at', 'UPDATE')
      AND pg_catalog.has_column_privilege(current_user, 'public.staff_access', 'updated_at', 'UPDATE') AS locks,
    NOT EXISTS (SELECT 1 FROM (VALUES
      ('public.staff_access', 'user_id'), ('public.staff_access', 'status'),
      ('public.staff_access', 'can_handle_support'), ('public.staff_access', 'can_manage_support'),
      ('public.staff_access', 'revision'), ('public.audit_event', 'actor_kind'),
      ('public.audit_event', 'subject_user_id'), ('public.audit_event', 'action'),
      ('public.audit_event', 'request_id'), ('public.audit_event', 'revision'),
      ('public.audit_event', 'staff_status'), ('public.audit_event', 'can_handle_support'),
      ('public.audit_event', 'can_manage_support')) AS v(relation, column_name)
      WHERE NOT pg_catalog.has_column_privilege(current_user, v.relation, v.column_name, 'INSERT')) AS inserts,
    EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
      WHERE a.attrelid IN ('public.user'::regclass, 'public.staff_access'::regclass)
        AND a.attnum > 0 AND NOT a.attisdropped AND a.attname <> 'updated_at'
        AND pg_catalog.has_column_privilege(current_user, a.attrelid, a.attnum, 'UPDATE')) AS protected_updates,
    pg_catalog.has_table_privilege(current_user, 'public.user', 'INSERT,DELETE,TRUNCATE,TRIGGER')
      OR pg_catalog.has_table_privilege(current_user, 'public.staff_access', 'DELETE,TRUNCATE,TRIGGER')
      OR pg_catalog.has_table_privilege(current_user, 'public.audit_event', 'DELETE,TRUNCATE,TRIGGER')
      OR pg_catalog.has_any_column_privilege(current_user, 'public.audit_event', 'UPDATE')
      OR pg_catalog.has_table_privilege(current_user, 'drizzle.__drizzle_migrations', 'INSERT,DELETE,TRUNCATE,TRIGGER')
      OR pg_catalog.has_any_column_privilege(current_user, 'drizzle.__drizzle_migrations', 'UPDATE') AS excess
  `);
  if (!rights.locks || !rights.inserts || rights.protected_updates || rights.excess) {
    fail('UNSAFE_PRIVILEGES', 'Use the reviewed provisioning privileges, separate from the web and migration roles.');
  }
}

async function checkState(client, manifest) {
  const ids = provisioningUserIds(manifest);
  const auditRequestId = founderAuditRequestId(manifest);
  const { rows: users } = await client.query('SELECT id, email_verified FROM public."user" WHERE id = ANY($1::text[])', [ids]);
  if (users.length !== ids.length || users.some((row) => row.email_verified !== true)) {
    fail('ACCOUNTS_NOT_READY', manifest.version === 1 ? 'Both approved existing accounts must have verified email.'
      : 'The approved existing single account must have verified email.');
  }
  const { rows: selected } = await client.query(`SELECT user_id, status, can_handle_support,
    can_manage_support, revision FROM public.staff_access WHERE user_id = ANY($1::text[])`, [ids]);
  const { rows: managers } = await client.query('SELECT user_id FROM public.staff_access WHERE can_manage_support LIMIT 3');
  // Check retained bootstrap history too: removed capabilities must not make a
  // second first-time bootstrap possible. Other actions cannot reuse this UUID.
  const { rows: events } = await client.query(`SELECT actor_kind, actor_user_id,
    actor_session_id, subject_user_id, tax_filing_case_id, resource_id, action, request_id,
    previous_revision, revision, staff_status, can_handle_support, can_manage_support,
    grant_kind, message_number FROM public.audit_event
    WHERE action = 'staff.bootstrap' OR request_id = $1 OR request_id = $2 LIMIT 4`, [manifest.requestId, auditRequestId]);
  if (!events.length && !selected.length && !managers.length) return 'ready';
  const exactTargets = (rows, key) => rows.length === ids.length && rows.map((row) => row[key]).sort().every((id, i) => id === ids[i]);
  const exactEvents = exactTargets(events, 'subject_user_id') && events.every((event) =>
    event.actor_kind === 'bootstrap' && event.action === 'staff.bootstrap'
    && event.request_id === auditRequestId && event.revision === 1
    && event.staff_status === 'active' && event.can_handle_support && event.can_manage_support
    && ['actor_user_id', 'actor_session_id', 'tax_filing_case_id', 'resource_id', 'previous_revision', 'grant_kind', 'message_number']
      .every((key) => event[key] === null));
  if (exactEvents && exactTargets(managers, 'user_id') && exactTargets(selected, 'user_id')
    && selected.every((row) => row.status === 'active' && row.can_handle_support && row.can_manage_support && row.revision === 1)) {
    return 'already_provisioned';
  }
  fail('BOOTSTRAP_STATE_CHANGED', 'Existing staff or bootstrap history requires a separate review.');
}

export async function provisionFounders(client, value, { mode = 'preview' } = {}) {
  const manifest = validateManifest(value);
  const ids = provisioningUserIds(manifest);
  const auditRequestId = founderAuditRequestId(manifest);
  if (!['preview', 'apply'].includes(mode)) fail('INVALID_MODE', 'Choose preview or apply.');
  if (!(client instanceof Client)) fail('INVALID_CONNECTION', 'Use a dedicated connected PostgreSQL client.');
  let started = false;
  try {
    await client.query(mode === 'preview'
      ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
      : 'BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE');
    started = true;
    await client.query('SET LOCAL search_path = pg_catalog');
    await client.query("SET LOCAL statement_timeout = '5s'");
    await client.query("SET LOCAL lock_timeout = '5s'");
    await checkTarget(client, manifest, mode);
    if (mode === 'apply') {
      await client.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [bootstrapLock]);
      for (const id of ids) {
        await client.query('SELECT id FROM public."user" WHERE id = $1 FOR NO KEY UPDATE', [id]);
      }
      for (const id of ids) {
        await client.query('SELECT user_id FROM public.staff_access WHERE user_id = $1 FOR UPDATE', [id]);
      }
      await checkTarget(client, manifest, mode);
    }
    const state = await checkState(client, manifest);
    if (mode === 'apply' && state === 'ready') {
      for (const id of ids) {
        await client.query(`INSERT INTO public.staff_access
          (user_id, status, can_handle_support, can_manage_support, revision)
          VALUES ($1, 'active', true, true, 1)`, [id]);
        await client.query(`INSERT INTO public.audit_event
          (actor_kind, subject_user_id, action, request_id, revision,
            staff_status, can_handle_support, can_manage_support)
          VALUES ('bootstrap', $1, 'staff.bootstrap', $2, 1, 'active', true, true)`, [id, auditRequestId]);
      }
      if (await checkState(client, manifest) !== 'already_provisioned') fail('BOOTSTRAP_STATE_CHANGED', 'The bootstrap could not be confirmed.');
    }
    await checkTarget(client, manifest, mode);
    await client.query(mode === 'preview' ? 'ROLLBACK' : 'COMMIT');
    started = false;
    return { mode, status: mode === 'apply' && state === 'ready' ? 'provisioned' : state,
      founderCount: ids.length, requestId: manifest.requestId,
      ...(manifest.version === 2 ? { auditRequestId } : {}) };
  } catch (error) {
    if (started) { try { await client.query('ROLLBACK'); } catch { /* Preserve the safe original outcome. */ } }
    if (error instanceof ProvisioningError) throw error;
    fail('PROVISIONING_NOT_CONFIRMED', 'Provisioning could not be confirmed. Retry the same reviewed request after investigation.');
  }
}

export function parseArguments(args) {
  if (args.length === 1 && args[0] === '--help') return { help: true };
  let manifestPath; let mode = 'preview'; let modeChosen = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--manifest' && !manifestPath && args[i + 1] && !args[i + 1].startsWith('--')) manifestPath = args[++i];
    else if (['--preview', '--apply'].includes(args[i]) && !modeChosen) { mode = args[i].slice(2); modeChosen = true; }
    else fail('INVALID_ARGUMENTS', 'Use --manifest PATH with optional --preview or explicit --apply.');
  }
  if (!manifestPath) fail('INVALID_ARGUMENTS', 'A private reviewed --manifest file is required.');
  return { manifestPath, mode };
}

export async function readManifest(filename) {
  let handle;
  try {
    handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > manifestLimit
      || (process.getuid && stat.uid !== process.getuid())) fail('PRIVATE_MANIFEST_REQUIRED', 'Use an owned regular manifest file readable only by its owner.');
    const buffer = Buffer.alloc(manifestLimit + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > manifestLimit) invalid();
    return validateManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead))));
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    fail('MANIFEST_UNAVAILABLE', 'The private reviewed manifest could not be read.');
  } finally { await handle?.close(); }
}

export async function main(args = process.argv.slice(2), environment = process.env) {
  let client;
  try {
    const options = parseArguments(args);
    if (options.help) {
      process.stdout.write('Usage: node scripts/provision-founders.mjs --manifest PATH [--preview | --apply]\nPreview is the read-only default. Manifest v1 provisions the exact pair; v2 single-initial provisions one initial target only. No Auth accounts or migrations are created.\n');
      return 0;
    }
    const manifest = await readManifest(options.manifestPath);
    const target = manifest.target;
    const password = environment.FOUNDER_PROVISION_PASSWORD;
    if (password !== undefined && typeof password !== 'string') fail('OPERATOR_PASSWORD_REQUIRED', 'Use only the dedicated operator password source.');
    if (target.transport !== 'unix' && !password) fail('OPERATOR_PASSWORD_REQUIRED', 'The operator connection requires its dedicated password.');
    // No DATABASE_URL, PGPASSWORD or application environment-file fallback.
    client = new Client({ host: target.host, port: target.port, database: target.database, user: target.role,
      // pg treats a plain empty string as absent. A provider function prevents
      // both PGPASSWORD and the driver's automatic pgpass-file fallback.
      password: () => password ?? '',
      ssl: target.transport === 'tls' ? { rejectUnauthorized: true } : false,
      client_encoding: 'UTF8',
      options: '-c search_path=pg_catalog', application_name: 'jambo-finance-founder-provisioning',
      connectionTimeoutMillis: 5000, query_timeout: 10000 });
    // Query/connect failures are handled below; never let an idle driver error
    // bypass the CLI's credential-safe error output.
    client.on('error', () => {});
    await client.connect();
    process.stdout.write(`${JSON.stringify(await provisionFounders(client, manifest, { mode: options.mode }))}\n`);
    return 0;
  } catch (error) {
    const safe = error instanceof ProvisioningError ? error
      : new ProvisioningError('PROVISIONING_NOT_CONFIRMED', 'Provisioning could not be confirmed. Check the reviewed target and retry the same request.');
    process.stderr.write(`${JSON.stringify({ code: safe.code, message: safe.message })}\n`);
    return 1;
  } finally { if (client) { try { await client.end(); } catch { /* No credential-bearing driver errors on stderr. */ } } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
