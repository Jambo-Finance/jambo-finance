import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { TLSSocket, createSecureContext } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { createFixture } from './fixture.mjs';
import { inspectProvisioningTarget, provisionFounders } from '../../scripts/provision-founders.mjs';
import { buildNeonClientConfig, inspectNeonFounderTarget, parseNeonPreflightArguments,
  readNeonEffectivePrivileges, readNeonFounderPlan, readPortableNeonSchema, reviewedMigrationHistory,
  validateNeonFounderPlan, validatePortableNeonSchema } from '../../scripts/preflight-neon-founders.mjs';

const execute = promisify(execFile);
const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const { Client, Pool } = require('pg');
const { drizzle } = require('drizzle-orm/node-postgres');
const { migrate } = require('drizzle-orm/node-postgres/migrator');
const script = path.join(app, 'scripts/preflight-neon-founders.mjs');
const host = 'ep-synthetic-test.us-east-2.aws.neon.tech';
const roles = { operator: 'fixture_neon_operator', runtime: 'fixture_neon_runtime', migration: 'fixture_neon_migration' };
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function plan(overrides = {}) {
  return { version: 1, mapping: { projectId: 'synthetic-project', branchId: 'br-synthetic', region: 'aws-us-east-2', endpointId: 'ep-synthetic-test' },
    target: { host, port: 5432, database: 'postgres' }, roles: { ...roles }, postgresMajor: 18,
    schema: { path: '/private/reviewed/schema.json', sha256: 'a'.repeat(64), owners: { 'public.user': roles.migration } },
    history: [{ hash: 'b'.repeat(64), createdAt: '1000' }], runtimePrivilegesSha256: 'c'.repeat(64), ...overrides };
}

test('offline plans pin direct Neon mapping and reject aliases, broad input and mode changes', () => {
  const input = plan();
  const checked = validateNeonFounderPlan(input);
  input.target.host = 'changed.example.invalid'; input.roles.operator = 'changed';
  assert.equal(checked.target.host, host); assert.equal(checked.roles.operator, roles.operator);
  assert.ok(Object.isFrozen(checked.mapping) && Object.isFrozen(checked.schema.owners));
  for (const target of [{ host: host.replace('test.', 'test-pooler.') }, { host: `${host}.evil.invalid` },
    { host: '127.0.0.1' }, { host: host.toUpperCase() }, { host: `user@${host}` }, { port: 5433 }, { port: '5432' }]) {
    assert.throws(() => validateNeonFounderPlan(plan({ target: { ...plan().target, ...target } })), { code: 'INVALID_NEON_PLAN' });
  }
  assert.throws(() => validateNeonFounderPlan(plan({ mapping: { ...plan().mapping, region: 'aws-us-west-2' } })), { code: 'INVALID_NEON_PLAN' });
  assert.throws(() => validateNeonFounderPlan(plan({ roles: { ...roles, runtime: roles.operator } })), { code: 'INVALID_NEON_PLAN' });
  assert.equal(validateNeonFounderPlan(plan({ target: { ...plan().target, host: host.replace('.us-', '.c-2.us-') } })).target.port, 5432);
  assert.deepEqual(parseNeonPreflightArguments([]), { help: true });
  assert.deepEqual(parseNeonPreflightArguments(['--plan', '/private/plan']), { planPath: '/private/plan', connect: false });
  for (const args of [['--apply'], ['--plan', 'file', '--apply'], ['--connect'], ['--plan', 'file', '--connect', '--connect']]) {
    assert.throws(() => parseNeonPreflightArguments(args));
  }
});

test('dedicated password provider has no pg environment or URL fallback', async () => {
  let called = 0;
  const config = buildNeonClientConfig(plan(), () => { called++; return 'SYNTHETIC_ONLY_SECRET'; });
  assert.equal(called, 0); assert.equal(config.connectionString, undefined);
  assert.deepEqual(config.ssl, { rejectUnauthorized: true });
  assert.equal(config.host, host); assert.equal(config.enableChannelBinding, true);
  assert.equal(await config.password(), 'SYNTHETIC_ONLY_SECRET'); assert.equal(called, 1);
  await assert.rejects(buildNeonClientConfig(plan(), () => '').password(), { code: 'DEDICATED_PASSWORD_REQUIRED' });
});

test('read-only Neon preflight and founder TLS proof on disposable PostgreSQL behind a TLS proxy', { timeout: 120000 }, async (t) => {
  const fixture = await createFixture({ schema: 'empty' });
  const clients = new Set();
  const sockets = new Set();
  let proxy, migrationPool;
  const directory = await mkdtemp('/tmp/neon-founder-preflight-');
  t.after(async () => {
    await Promise.allSettled([...clients].map((client) => client.end()));
    for (const socket of sockets) socket.destroy();
    if (proxy) await new Promise((resolve) => proxy.close(resolve));
    await migrationPool?.end();
    await fixture.close(); await rm(directory, { recursive: true, force: true });
  });
  const { pool } = fixture;
  await pool.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  for (const role of Object.values(roles)) {
    await pool.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    await pool.query(`GRANT CONNECT ON DATABASE postgres TO ${role}`);
    await pool.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  }
  await pool.query(`GRANT CREATE ON DATABASE postgres TO ${roles.migration}`);
  await pool.query(`GRANT CREATE ON SCHEMA public TO ${roles.migration}`);
  migrationPool = new Pool({ host: fixture.directory, port: 59438, user: roles.migration, database: 'postgres',
    password: () => '', ssl: false, max: 1, connectionTimeoutMillis: 5000 });
  await migrate(drizzle({ client: migrationPool }), { migrationsFolder: path.join(app, 'migrations') });
  for (const role of [roles.operator, roles.runtime]) await pool.query(`GRANT USAGE ON SCHEMA drizzle TO ${role}`);
  await pool.query(`GRANT SELECT(id,email_verified),UPDATE(updated_at) ON public."user" TO ${roles.operator}`);
  await pool.query(`GRANT SELECT,UPDATE(updated_at) ON public.staff_access TO ${roles.operator}`);
  await pool.query(`GRANT SELECT ON public.audit_event,drizzle.__drizzle_migrations TO ${roles.operator}`);
  await pool.query(`GRANT INSERT(user_id,status,can_handle_support,can_manage_support,revision) ON public.staff_access TO ${roles.operator}`);
  await pool.query(`GRANT INSERT(actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
    ON public.audit_event TO ${roles.operator}`);
  // Synthetic reviewed runtime profile only: this is not a production Auth ACL.
  await pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${roles.runtime}`);
  const major = Number((await pool.query('SHOW server_version_num')).rows[0].server_version_num.slice(0, -4));
  const direct = new Client({ host: fixture.directory, port: 59438, user: roles.operator, database: 'postgres', password: () => '', ssl: false });
  await direct.connect(); clients.add(direct);
  await direct.query('BEGIN READ ONLY'); await direct.query('SET LOCAL search_path=pg_catalog');
  const schema = await readPortableNeonSchema(direct);
  const profile = await readNeonEffectivePrivileges(direct, roles.runtime, major);
  const owners = Object.fromEntries((await direct.query(`SELECT n.nspname||'.'||c.relname AS name,pg_get_userbyid(c.relowner) AS owner
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('public','drizzle') AND c.relkind='r'
    ORDER BY n.nspname,c.relname`)).rows.map(({ name, owner }) => [name, owner]));
  await direct.query('ROLLBACK');
  const bytes = JSON.stringify(schema, null, 2) + '\n';
  const schemaPath = path.join(directory, 'schema.json');
  await writeFile(schemaPath, bytes, { mode: 0o600 });
  const input = plan({ postgresMajor: major, schema: { path: schemaPath,
    sha256: createHash('sha256').update(bytes).digest('hex'), owners }, history: await reviewedMigrationHistory(), runtimePrivilegesSha256: digest(profile) });
  const planPath = path.join(directory, 'plan.json');
  await writeFile(planPath, JSON.stringify(input), { mode: 0o600 });

  await t.test('offline validation reads only owned pinned files, checks journal and prints no connection secret', async () => {
    assert.deepEqual((await readNeonFounderPlan(planPath)).schema, schema);
    const result = await execute(process.execPath, [script, '--plan', planPath], { cwd: app, env: {
      PATH: process.env.PATH, DATABASE_URL: 'postgresql://nobody:PRIVATE_SENTINEL@127.0.0.1:1/wrong',
      PGPASSWORD: 'PRIVATE_SENTINEL', NEON_FOUNDER_PREFLIGHT_PASSWORD: 'PRIVATE_SENTINEL',
    } });
    assert.equal(JSON.parse(result.stdout).status, 'offline_plan_valid');
    assert.equal(JSON.parse(result.stdout).connected, false);
    assert.equal(`${result.stdout}${result.stderr}`.includes('PRIVATE_SENTINEL'), false);
    await chmod(planPath, 0o644);
    await assert.rejects(readNeonFounderPlan(planPath), { code: 'PRIVATE_REVIEW_FILE_REQUIRED' });
    await chmod(planPath, 0o600);
    const alias = path.join(directory, 'alias'); await symlink(planPath, alias);
    await assert.rejects(readNeonFounderPlan(alias), { code: 'REVIEW_FILE_UNAVAILABLE' });
    await writeFile(schemaPath, bytes + ' ', { mode: 0o600 });
    await assert.rejects(readNeonFounderPlan(planPath), { code: 'REVIEWED_SCHEMA_FILE_CHANGED' });
    await writeFile(schemaPath, bytes, { mode: 0o600 });
  });

  // Fresh test CA and server certificate; no certificate/key enters the repo.
  await execute('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-keyout',path.join(directory,'ca.key'),
    '-out',path.join(directory,'ca.pem'),'-subj','/CN=Synthetic preflight CA','-days','1']);
  await execute('openssl', ['req','-newkey','rsa:2048','-nodes','-keyout',path.join(directory,'server.key'),
    '-out',path.join(directory,'server.csr'),'-subj',`/CN=${host}`]);
  await writeFile(path.join(directory,'extensions'), `subjectAltName=DNS:${host}\nextendedKeyUsage=serverAuth\n`);
  await execute('openssl', ['x509','-req','-in',path.join(directory,'server.csr'),'-CA',path.join(directory,'ca.pem'),
    '-CAkey',path.join(directory,'ca.key'),'-CAcreateserial','-out',path.join(directory,'server.pem'),'-days','1',
    '-extfile',path.join(directory,'extensions')]);
  const ca = await readFile(path.join(directory,'ca.pem'));
  const secureContext = createSecureContext({ key: await readFile(path.join(directory,'server.key')), cert: await readFile(path.join(directory,'server.pem')) });
  proxy = net.createServer((socket) => {
    sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket));
    socket.once('data', (data) => {
      if (data.length !== 8 || data.readInt32BE(0) !== 8 || data.readInt32BE(4) !== 80877103) { socket.destroy(); return; }
      socket.write('S');
      const secure = new TLSSocket(socket, { isServer: true, secureContext });
      sockets.add(secure); secure.on('error', () => {}); secure.on('close', () => sockets.delete(secure));
      const backend = net.connect(path.join(fixture.directory,'.s.PGSQL.59438'));
      sockets.add(backend); backend.on('error', () => secure.destroy()); backend.on('close', () => { sockets.delete(backend); secure.destroy(); });
      secure.on('close', () => backend.destroy()); secure.pipe(backend); backend.pipe(secure);
    });
  });
  await new Promise((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve); });
  function redirectedSocket() {
    const socket = new net.Socket();
    const connect = socket.connect;
    socket.connect = function () { return connect.call(this, { host: '127.0.0.1', port: proxy.address().port }); };
    return socket;
  }
  async function tlsClient({ trusted = true, hostname = host, rejectUnauthorized = true } = {}) {
    const client = new Client({ ...buildNeonClientConfig(input, () => 'SYNTHETIC_PROXY_TRUST_AUTH'), host: hostname,
      ssl: { rejectUnauthorized, ...(trusted ? { ca } : {}) }, stream: redirectedSocket });
    clients.add(client); client.on('error', () => {});
    try { await client.connect(); return client; } catch (error) { await client.end(); clients.delete(client); throw error; }
  }
  const client = await tlsClient();
  const currentPlan = validateNeonFounderPlan(input);

  await t.test('actual authorized TLS passes with a plaintext PostgreSQL backend and makes no writes', async () => {
    const before = await pool.query('SELECT (SELECT count(*) FROM staff_access) AS staff,(SELECT count(*) FROM audit_event) AS audit');
    const result = await inspectNeonFounderTarget(client, currentPlan, schema);
    assert.equal(result.status, 'read_only_preflight_passed'); assert.equal(result.backendTls, false);
    assert.equal(result.permissionsGranted, false); assert.equal(result.founderAccounts, 'not_evaluated');
    assert.equal(result.tableCount, schema.tables.length);
    assert.deepEqual((await pool.query('SELECT (SELECT count(*) FROM staff_access) AS staff,(SELECT count(*) FROM audit_event) AS audit')).rows, before.rows);
    assert.equal((await client.query('SHOW transaction_read_only')).rows[0].transaction_read_only, 'off');
  });
  await t.test('wrong-host, untrusted, verification-disabled and plaintext connections fail', async () => {
    await assert.rejects(tlsClient({ hostname: 'ep-wrong.us-east-2.aws.neon.tech' }), (error) => error.code === 'ERR_TLS_CERT_ALTNAME_INVALID');
    await assert.rejects(tlsClient({ trusted: false }));
    const insecure = await tlsClient({ rejectUnauthorized: false });
    await assert.rejects(inspectNeonFounderTarget(insecure, currentPlan, schema), { code: 'VERIFIED_NEON_TLS_REQUIRED' });
    await assert.rejects(inspectNeonFounderTarget(direct, currentPlan, schema), { code: 'WRONG_NEON_TARGET' });
  });
  await t.test('the existing founder preview also accepts verified external TLS with a plaintext backend', async () => {
    await pool.query(`INSERT INTO public."user"(id,name,email,email_verified) VALUES
      ('neon-synthetic-founder-a','Synthetic Founder A','a@example.invalid',true),
      ('neon-synthetic-founder-b','Synthetic Founder B','b@example.invalid',true)`);
    const inspected = await inspectProvisioningTarget(client);
    const bootstrap = { version: 1, requestId: randomUUID(), founderUserIds: ['neon-synthetic-founder-a','neon-synthetic-founder-b'],
      target: { host, port: 5432, database: 'postgres', role: roles.operator, transport: 'tls', ...inspected } };
    assert.equal((await provisionFounders(client, bootstrap)).status, 'ready');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM staff_access')).rows[0].n, 0);
  });
  await t.test('role membership, excess operator grants, PUBLIC/default access and runtime ACL drift fail closed', async () => {
    await pool.query(`ALTER ROLE ${roles.runtime} NOLOGIN`);
    await assert.rejects(inspectNeonFounderTarget(client, currentPlan, schema), { code: 'UNSAFE_NEON_ROLE' });
    await pool.query(`ALTER ROLE ${roles.runtime} LOGIN`);
    await pool.query('CREATE ROLE fixture_neon_privileged NOLOGIN');
    await pool.query(`GRANT fixture_neon_privileged TO ${roles.operator}`);
    await assert.rejects(inspectNeonFounderTarget(client, currentPlan, schema), { code: 'UNSAFE_NEON_ROLE' });
    await pool.query(`REVOKE fixture_neon_privileged FROM ${roles.operator}`);
    await pool.query(`GRANT SELECT ON public.session TO ${roles.operator}`);
    await assert.rejects(inspectNeonFounderTarget(client, currentPlan, schema), { code: 'UNSAFE_OPERATOR_PRIVILEGES' });
    await pool.query(`REVOKE SELECT ON public.session FROM ${roles.operator}`);
    await pool.query('GRANT SELECT ON public.session TO PUBLIC');
    await assert.rejects(inspectNeonFounderTarget(client, currentPlan, schema), { code: 'UNREVIEWED_PUBLIC_OR_DEFINER_ACCESS' });
    await pool.query('REVOKE SELECT ON public.session FROM PUBLIC');
    await pool.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${roles.migration} IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC`);
    await assert.rejects(inspectNeonFounderTarget(client, currentPlan, schema), { code: 'UNREVIEWED_PUBLIC_OR_DEFINER_ACCESS' });
    await pool.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${roles.migration} IN SCHEMA public REVOKE SELECT ON TABLES FROM PUBLIC`);
    await pool.query(`GRANT UPDATE(updated_at) ON public."user" TO ${roles.runtime}`);
    await assert.rejects(inspectNeonFounderTarget(client, currentPlan, schema), { code: 'NEON_RUNTIME_PRIVILEGES_CHANGED' });
    await pool.query(`REVOKE UPDATE(updated_at) ON public."user" FROM ${roles.runtime}`);
  });
  await t.test('owner, migration history, full schema, trigger and RLS drift fail closed', async () => {
    const wrongOwners = { ...input, schema: { ...input.schema, owners: { ...input.schema.owners, 'public.user': roles.runtime } } };
    await assert.rejects(inspectNeonFounderTarget(client, wrongOwners, schema), { code: 'NEON_OWNERS_CHANGED' });
    const first = input.history[0];
    await pool.query('UPDATE drizzle.__drizzle_migrations SET hash=$1 WHERE created_at=$2', ['e'.repeat(64),first.createdAt]);
    await assert.rejects(inspectNeonFounderTarget(client, currentPlan, schema), { code: 'NEON_HISTORY_CHANGED' });
    await pool.query('UPDATE drizzle.__drizzle_migrations SET hash=$1 WHERE created_at=$2', [first.hash,first.createdAt]);
    await pool.query('ALTER TABLE public."user" ADD COLUMN unexpected text');
    await assert.rejects(inspectNeonFounderTarget(client, currentPlan, schema), { code: 'NEON_SCHEMA_CHANGED' });
    await pool.query('ALTER TABLE public."user" DROP COLUMN unexpected');
    await pool.query('ALTER TABLE public."user" ENABLE ROW LEVEL SECURITY');
    await assert.rejects(inspectNeonFounderTarget(client, currentPlan, schema), { code: 'NEON_SCHEMA_CHANGED' });
    await pool.query('ALTER TABLE public."user" DISABLE ROW LEVEL SECURITY');
    await pool.query('CREATE FUNCTION public.fixture_noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$');
    await pool.query('CREATE TRIGGER unexpected BEFORE INSERT ON public."user" FOR EACH ROW EXECUTE FUNCTION public.fixture_noop()');
    await assert.rejects(inspectNeonFounderTarget(client, currentPlan, schema), { code: 'NEON_SCHEMA_CHANGED' });
    await pool.query('DROP TRIGGER unexpected ON public."user"'); await pool.query('DROP FUNCTION public.fixture_noop()');
    assert.equal((await inspectNeonFounderTarget(client, currentPlan, schema)).status, 'read_only_preflight_passed');
  });
  await t.test('portable composition accepts reviewed additions without hardcoding the Auth table count', async () => {
    await pool.query(`CREATE TABLE public.synthetic_next_auth_policy(id text PRIMARY KEY)`);
    const owner = (await pool.query(`SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid='public.synthetic_next_auth_policy'::regclass`)).rows[0].owner;
    await direct.query('BEGIN READ ONLY'); await direct.query('SET LOCAL search_path=pg_catalog');
    const expanded = await readPortableNeonSchema(direct); await direct.query('ROLLBACK');
    assert.equal(validatePortableNeonSchema(expanded).tables.length, schema.tables.length + 1);
    const expandedPlan = { ...input, schema: { ...input.schema,
      owners: Object.fromEntries(Object.entries({ ...owners, 'public.synthetic_next_auth_policy': owner }).sort(([a],[b]) => a.localeCompare(b))) } };
    // Extra table exists but the old reviewed composition still denies admission.
    await assert.rejects(inspectNeonFounderTarget(client, currentPlan, schema), { code: 'NEON_SCHEMA_CHANGED' });
    assert.equal(validateNeonFounderPlan(expandedPlan).schema.owners['public.synthetic_next_auth_policy'], owner);
    await pool.query('DROP TABLE public.synthetic_next_auth_policy');
  });
  await t.test('founder promotion waits behind an existing user SHARE lock before creating absent staff rows', async () => {
    const held = await pool.connect();
    let result;
    try {
      await held.query('BEGIN');
      await held.query(`SELECT id FROM public."user" WHERE id='neon-synthetic-founder-a' FOR SHARE`);
      const inspected = await inspectProvisioningTarget(client);
      const bootstrap = { version: 1, requestId: randomUUID(), founderUserIds: ['neon-synthetic-founder-a','neon-synthetic-founder-b'],
        target: { host, port: 5432, database: 'postgres', role: roles.operator, transport: 'tls', ...inspected } };
      result = provisionFounders(client, bootstrap, { mode: 'apply' }).then((value) => ({ value }), (error) => ({ error }));
      const deadline = Date.now() + 4000;
      let blocked = false;
      while (Date.now() < deadline) {
        blocked = (await pool.query('SELECT $1=ANY(pg_blocking_pids($2)) AS blocked', [held.processID,client.processID])).rows[0].blocked;
        if (blocked) break;
        await delay(5);
      }
      assert.equal(blocked, true, 'The controlled writer must acquire NO KEY UPDATE before eligibility can change.');
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM staff_access')).rows[0].n, 0);
    } finally { await held.query('ROLLBACK'); held.release(); }
    const completed = await result;
    if (completed.error) throw completed.error;
    assert.equal(completed.value.status, 'provisioned');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM staff_access')).rows[0].n, 2);
  });
  t.diagnostic('Disposable PostgreSQL and local TLS proxy only; no private configuration, existing database, Neon or provider contacted.');
});
