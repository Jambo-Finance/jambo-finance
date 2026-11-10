import { createHash } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { ProvisioningError, validateManifest, provisioningUserIds, readManifest, parseArguments, assertVerifiedPostgresTls } from './provision-founders.mjs';

const { Client } = pg;
const writeLock = 'jambo-finance.staff-workspace-membership.v1';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const stagedFounderRequest = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const relations = ['public.user', 'public.two_factor', 'public.staff_access', 'public.audit_event',
  'public.staff_workspace_membership', 'public.staff_workspace_invitation',
  'public.staff_workspace_admin_removal', 'public.staff_workspace_event', 'drizzle.__drizzle_migrations'];
function fail(code, message) { throw new ProvisioningError(code, message); }
function digest(value) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

async function schemaObjects(client) {
  const { rows } = await client.query(`SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind,
    c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls,
    pg_catalog.pg_get_userbyid(c.relowner) AS owner,
    pg_catalog.pg_has_role(current_user,c.relowner,'MEMBER') AS owner_member,
    pg_catalog.pg_has_role(current_user,n.nspowner,'MEMBER') AS schema_owner_member,
    pg_catalog.has_schema_privilege(current_user,n.oid,'CREATE') AS schema_create,
    (SELECT pg_catalog.json_agg(pg_catalog.json_build_object('name',a.attname,
      'type',pg_catalog.format_type(a.atttypid,a.atttypmod),'notNull',a.attnotnull,
      'default',pg_catalog.pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum)
      FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
      WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS columns,
    COALESCE((SELECT pg_catalog.json_agg(pg_catalog.json_build_object('name',k.conname,
      'definition',pg_catalog.pg_get_constraintdef(k.oid)) ORDER BY k.conname)
      FROM pg_catalog.pg_constraint k WHERE k.conrelid=c.oid),'[]'::json) AS constraints,
    COALESCE((SELECT pg_catalog.json_agg(pg_catalog.pg_get_indexdef(i.indexrelid) ORDER BY i.indexrelid::regclass::text)
      FROM pg_catalog.pg_index i WHERE i.indrelid=c.oid),'[]'::json) AS indexes,
    COALESCE((SELECT pg_catalog.json_agg(pg_catalog.json_build_object('name',t.tgname,
      'definition',pg_catalog.pg_get_triggerdef(t.oid),'function',pg_catalog.pg_get_functiondef(t.tgfoid)) ORDER BY t.tgname)
      FROM pg_catalog.pg_trigger t WHERE t.tgrelid=c.oid AND NOT t.tgisinternal),'[]'::json) AS triggers
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname||'.'||c.relname=ANY($1::text[]) ORDER BY n.nspname,c.relname`, [relations]);
  if (rows.length !== relations.length || rows.some(row => row.kind !== 'r' || row.rls || row.force_rls)) {
    fail('SCHEMA_NOT_READY', 'Required reviewed tables must exist without an unreviewed visibility policy.');
  }
  return rows;
}
function fingerprint(objects) {
  return digest(objects.map(({ owner_member, schema_owner_member, schema_create, ...row }) => {
    void owner_member; void schema_owner_member; void schema_create; return row;
  }));
}
async function history(client) {
  return (await client.query(`SELECT hash,created_at::text AS "createdAt"
    FROM drizzle.__drizzle_migrations ORDER BY created_at,id LIMIT 129`)).rows;
}

/** Read-only review metadata. This does not select a target or authorize apply. */
export async function inspectWorkspaceProvisioningTarget(client) {
  if (!(client instanceof Client)) fail('INVALID_CONNECTION', 'Use a dedicated connected PostgreSQL client.');
  let started = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); started = true;
    await client.query('SET LOCAL search_path=pg_catalog');
    await client.query("SET LOCAL statement_timeout='5s'");
    const result = { schemaFingerprint: fingerprint(await schemaObjects(client)), history: await history(client) };
    await client.query('ROLLBACK'); started = false; return result;
  } finally { if (started) await client.query('ROLLBACK'); }
}

async function checkPrivileges(client) {
  const inserts = [
    ['public.staff_workspace_membership', ['user_id', 'role', 'state', 'revision']],
    ['public.staff_workspace_event', ['actor_kind', 'operator_role', 'target_user_id', 'action', 'request_id', 'payload_hash', 'resource_id', 'revision']],
  ];
  const { rows } = await client.query(`SELECT n.nspname||'.'||c.relname AS relation,a.attname AS column,
    pg_catalog.has_column_privilege(current_user,c.oid,a.attnum,'INSERT') AS insert,
    pg_catalog.has_column_privilege(current_user,c.oid,a.attnum,'UPDATE') AS update
    FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname||'.'||c.relname=ANY($1::text[]) AND a.attnum>0 AND NOT a.attisdropped`, [relations]);
  const lockTables = ['public.user', 'public.staff_access', 'public.staff_workspace_membership'];
  if (lockTables.some(table => !rows.some(row => row.relation === table && row.column === 'updated_at' && row.update))
    || inserts.some(([table, columns]) => columns.some(column => !rows.some(row => row.relation === table && row.column === column && row.insert)))
    || rows.some(row => (row.update && (!lockTables.includes(row.relation) || row.column !== 'updated_at'))
      || (row.insert && !inserts.some(([table, columns]) => table === row.relation && columns.includes(row.column))))) {
    fail('UNSAFE_PRIVILEGES', 'Use the separate reviewed workspace operator privileges.');
  }
  const { rows: [excess] } = await client.query(`SELECT EXISTS(SELECT 1 FROM unnest($1::text[]) AS relation
    WHERE pg_catalog.has_table_privilege(current_user,relation,'DELETE,TRUNCATE,TRIGGER')) AS forbidden`, [relations]);
  if (excess.forbidden) fail('UNSAFE_PRIVILEGES', 'The workspace operator must not delete or rewrite retained evidence.');
}
async function checkTarget(client, manifest, mode) {
  const target = manifest.target;
  if (client.host !== target.host || Number(client.port) !== target.port || client.database !== target.database
    || client.user !== target.role || (target.transport === 'tls'
      ? !client.ssl || client.ssl.rejectUnauthorized !== true : client.ssl !== false)) {
    fail('WRONG_TARGET', 'The connection does not match the reviewed workspace target.');
  }
  if (target.transport === 'tls') assertVerifiedPostgresTls(client, target.host);
  const { rows: [identity] } = await client.query(`SELECT current_database() AS database,current_user AS role,session_user AS login,
    r.rolsuper,r.rolcreaterole,r.rolcreatedb,r.rolreplication,r.rolbypassrls,
    COALESCE((SELECT ssl FROM pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid()),false) AS tls
    FROM pg_catalog.pg_roles r WHERE r.rolname=current_user`);
  if (identity?.database !== target.database || identity.role !== target.role || identity.login !== target.role
    || (target.transport !== 'tls' && identity.tls)) fail('WRONG_TARGET', 'The database identity differs from the reviewed target.');
  if (identity.rolsuper || identity.rolcreaterole || identity.rolcreatedb || identity.rolreplication || identity.rolbypassrls) {
    fail('UNSAFE_ROLE', 'Use a restricted dedicated workspace operator or preview role.');
  }
  const objects = await schemaObjects(client);
  if (objects.some(row => row.owner_member || row.schema_owner_member || row.schema_create)) {
    fail('UNSAFE_ROLE', 'The workspace operator must not own or create application schema.');
  }
  if (fingerprint(objects) !== target.schemaFingerprint) fail('SCHEMA_CHANGED', 'The reviewed workspace schema has changed.');
  if (JSON.stringify(await history(client)) !== JSON.stringify(target.history)) fail('HISTORY_CHANGED', 'The reviewed migration history has changed.');
  if (mode === 'apply') await checkPrivileges(client);
}

function exactTargets(rows, key, ids) {
  return rows.length === ids.length && rows.map(row => row[key]).sort().every((id, i) => id === ids[i]);
}
async function checkState(client, manifest) {
  const ids = provisioningUserIds(manifest);
  const { rows: users } = await client.query(`SELECT id,email_verified,two_factor_enabled,authenticator_version,
    recovery_codes_version,recovery_codes_acknowledged_version,
    (SELECT count(*)::int FROM public.two_factor f WHERE f.user_id=u.id) AS factors,
    (SELECT count(*)::int FROM public.two_factor f WHERE f.user_id=u.id AND f.verified=true) AS verified_factors
    FROM public."user" u WHERE id=ANY($1::text[])`, [ids]);
  if (!exactTargets(users, 'id', ids) || users.some(row => !row.email_verified || row.two_factor_enabled !== true
    || row.factors !== 1 || row.verified_factors !== 1 || !uuid.test(row.authenticator_version ?? '')
    || !uuid.test(row.recovery_codes_version ?? '') || row.recovery_codes_acknowledged_version !== row.recovery_codes_version)) {
    fail('ACCOUNTS_NOT_READY', manifest.version === 1 ? 'Both retained founder accounts must have current verified native security setup.'
      : 'The retained single founder account must have current verified native security setup.');
  }
  const { rows: founders } = await client.query(`SELECT subject_user_id,actor_kind,actor_user_id,actor_session_id,
    tax_filing_case_id,resource_id,previous_revision,revision,staff_status,can_handle_support,can_manage_support,
    grant_kind,message_number,request_id FROM public.audit_event WHERE action='staff.bootstrap' LIMIT 3`);
  const founderRequestNamespace = manifest.version === 1 ? uuid : stagedFounderRequest;
  if (!exactTargets(founders, 'subject_user_id', ids) || founders.some(row => row.actor_kind !== 'bootstrap'
    // A remaining v1 row after external deletion of its partner is not v2
    // initial-single evidence, even before any workspace history exists.
    || !founderRequestNamespace.test(row.request_id ?? '')
    || row.revision !== 1 || row.staff_status !== 'active' || !row.can_handle_support || !row.can_manage_support
    || ['actor_user_id', 'actor_session_id', 'tax_filing_case_id', 'resource_id', 'previous_revision', 'grant_kind', 'message_number'].some(key => row[key] !== null))
    || founders.some(row => row.request_id !== founders[0].request_id)) {
    fail('FOUNDER_EVIDENCE_REQUIRED', manifest.version === 1 ? 'The exact existing retained founder pair requires separate verification.'
      : 'The exact existing single-founder evidence requires separate verification.');
  }
  const { rows: eligibility } = await client.query(`SELECT user_id,status,can_handle_support,can_manage_support
    FROM public.staff_access WHERE can_manage_support OR user_id=ANY($1::text[]) LIMIT 3`, [ids]);
  if (!exactTargets(eligibility, 'user_id', ids) || eligibility.some(row => row.status !== 'active' || !row.can_handle_support || !row.can_manage_support)) {
    fail('FOUNDER_ELIGIBILITY_CHANGED', 'Existing founder eligibility must remain active and unchanged by this operation.');
  }
  const { rows: members } = await client.query(`SELECT user_id,role,state,revision FROM public.staff_workspace_membership
    WHERE role='admin' OR user_id=ANY($1::text[]) LIMIT 3`, [ids]);
  const { rows: events } = await client.query(`SELECT actor_kind,actor_user_id,actor_session_id,operator_role,
    target_user_id,action,request_id,payload_hash,resource_id,revision,reason FROM public.staff_workspace_event
    WHERE action='workspace.bootstrapped' OR request_id=$1 LIMIT 4`, [manifest.requestId]);
  if (!events.length && !members.length) {
    const { rows: [row] } = await client.query(`SELECT
      EXISTS(SELECT 1 FROM public.staff_workspace_membership) OR EXISTS(SELECT 1 FROM public.staff_workspace_event)
      OR EXISTS(SELECT 1 FROM public.staff_workspace_invitation) OR EXISTS(SELECT 1 FROM public.staff_workspace_admin_removal) AS existing`);
    if (!row.existing) return 'ready';
  }
  if (exactTargets(members, 'user_id', ids) && members.every(row => row.role === 'admin' && row.state === 'active' && row.revision === 1)
    && exactTargets(events, 'target_user_id', ids) && events.every(row => row.actor_kind === 'operator'
      && row.actor_user_id === null && row.actor_session_id === null && row.operator_role === manifest.target.role
      && row.action === 'workspace.bootstrapped' && row.request_id === manifest.requestId && row.payload_hash === digest(manifest)
      && row.resource_id === row.target_user_id && row.revision === 1 && row.reason === null)) return 'already_provisioned';
  fail('BOOTSTRAP_STATE_CHANGED', 'Workspace membership or retained provisioning history requires separate review.');
}

/** No Auth account, factor, session, founder eligibility or case grant is created. */
export async function provisionWorkspaceAdmins(client, value, { mode = 'preview' } = {}) {
  const manifest = validateManifest(value);
  const ids = provisioningUserIds(manifest);
  if (!['preview', 'apply'].includes(mode)) fail('INVALID_MODE', 'Choose preview or apply.');
  if (!(client instanceof Client)) fail('INVALID_CONNECTION', 'Use a dedicated connected PostgreSQL client.');
  let started = false;
  try {
    await client.query(mode === 'preview' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE');
    started = true;
    await client.query('SET LOCAL search_path=pg_catalog');
    await client.query("SET LOCAL statement_timeout='5s'"); await client.query("SET LOCAL lock_timeout='5s'");
    await checkTarget(client, manifest, mode);
    if (mode === 'apply') {
      await client.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))', [writeLock]);
      for (const id of ids) await client.query('SELECT id FROM public."user" WHERE id=$1 FOR NO KEY UPDATE', [id]);
      for (const id of ids) await client.query('SELECT user_id FROM public.staff_access WHERE user_id=$1 FOR SHARE', [id]);
      for (const id of ids) await client.query('SELECT user_id FROM public.staff_workspace_membership WHERE user_id=$1 FOR UPDATE', [id]);
      await checkTarget(client, manifest, mode);
    }
    const state = await checkState(client, manifest);
    if (mode === 'apply' && state === 'ready') {
      for (const id of ids) {
        await client.query(`INSERT INTO public.staff_workspace_membership(user_id,role,state,revision) VALUES($1,'admin','active',1)`, [id]);
        await client.query(`INSERT INTO public.staff_workspace_event
          (actor_kind,operator_role,target_user_id,action,request_id,payload_hash,resource_id,revision)
          VALUES('operator',current_user,$1,'workspace.bootstrapped',$2,$3,$1,1)`, [id, manifest.requestId, digest(manifest)]);
      }
      if (await checkState(client, manifest) !== 'already_provisioned') fail('BOOTSTRAP_STATE_CHANGED', 'The complete workspace bootstrap could not be confirmed.');
    }
    await checkTarget(client, manifest, mode);
    await client.query(mode === 'preview' ? 'ROLLBACK' : 'COMMIT'); started = false;
    return { mode, status: mode === 'apply' && state === 'ready' ? 'provisioned' : state, adminCount: ids.length, requestId: manifest.requestId };
  } catch (error) {
    if (started) { try { await client.query('ROLLBACK'); } catch { /* Keep the sanitized original outcome. */ } }
    if (error instanceof ProvisioningError) throw error;
    fail('PROVISIONING_NOT_CONFIRMED', 'Workspace provisioning could not be confirmed. Investigate and retry the same reviewed request.');
  }
}

export async function main(args = process.argv.slice(2), environment = process.env) {
  let client;
  try {
    const options = parseArguments(args);
    if (options.help) {
      process.stdout.write('Usage: node scripts/provision-workspace-admins.mjs --manifest PATH [--preview | --apply]\nPreview is read-only. Manifest v1 requires the exact retained founder pair; v2 single-initial requires one initial retained founder only. No accounts, factors, case grants or migrations are created.\n');
      return 0;
    }
    const manifest = await readManifest(options.manifestPath), target = manifest.target;
    const password = environment.WORKSPACE_PROVISION_PASSWORD;
    if ((password !== undefined && typeof password !== 'string') || (target.transport !== 'unix' && !password)) {
      fail('OPERATOR_PASSWORD_REQUIRED', 'Use only the dedicated workspace operator password source.');
    }
    // No application env, DATABASE_URL, PGPASSWORD or automatic pgpass fallback.
    client = new Client({ host: target.host, port: target.port, database: target.database, user: target.role,
      password: () => password ?? '', ssl: target.transport === 'tls' ? { rejectUnauthorized: true } : false,
      client_encoding: 'UTF8', options: '-c search_path=pg_catalog', application_name: 'jambo-finance-workspace-provisioning',
      connectionTimeoutMillis: 5000, query_timeout: 10000 });
    client.on('error', () => {});
    await client.connect();
    process.stdout.write(`${JSON.stringify(await provisionWorkspaceAdmins(client, manifest, { mode: options.mode }))}\n`);
    return 0;
  } catch (error) {
    const safe = error instanceof ProvisioningError ? error : new ProvisioningError('PROVISIONING_NOT_CONFIRMED', 'Workspace provisioning could not be confirmed. Check the reviewed target.');
    process.stderr.write(`${JSON.stringify({ code: safe.code, message: safe.message })}\n`); return 1;
  } finally { if (client) { try { await client.end(); } catch { /* Never print driver credentials. */ } } }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main();
