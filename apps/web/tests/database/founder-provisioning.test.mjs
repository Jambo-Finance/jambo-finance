import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { chmod, readFile, symlink, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { promisify } from 'node:util';
import test, { describe } from 'node:test';
import {
  inspectProvisioningTarget,
  parseArguments,
  provisionFounders,
  readManifest,
  validateManifest,
  founderAuditRequestId,
} from '../../scripts/provision-founders.mjs';
import { createFixture } from './fixture.mjs';
import net from 'node:net';
import { TLSSocket, createSecureContext } from 'node:tls';
import {
  buildNeonClientConfig,
  inspectNeonFounderTarget,
  parseNeonPreflightArguments,
  readNeonEffectivePrivileges,
  readNeonFounderPlan,
  readPortableNeonSchema,
  reviewedMigrationHistory,
  validateNeonFounderPlan,
  validatePortableNeonSchema,
} from '../../scripts/preflight-neon-founders.mjs';

const appDirectory = fileURLToPath(new URL('../../', import.meta.url));
const appRequire = createRequire(path.join(appDirectory, 'package.json'));
const { Client } = appRequire('pg');
const execute = promisify(execFile);
const script = path.join(appDirectory, 'scripts/provision-founders.mjs');
const operatorRole = 'fixture_founder_operator';
const previewRole = 'fixture_founder_preview';
const runtimeRole = 'fixture_tax_filing_case_runtime';
const ownerRole = 'fixture_founder_owner';
const founderIds = ['opaque-founder-A', 'opaque-founder-B'];
const otherIds = ['opaque-founder-C', 'opaque-founder-D'];
const historyRows = [
  { hash: 'a'.repeat(64), createdAt: '1000' },
  { hash: 'b'.repeat(64), createdAt: '2000' },
];

test('controlled founder provisioning on synthetic accounts only', { timeout: 120000 }, async (t) => {
  const fixture = await createFixture();
  const clients = new Set();
  t.after(async () => {
    await Promise.allSettled([...clients].map((client) => client.end()));
    await fixture.close();
  });
  const { pool } = fixture;
  // This is a synthetic history stub for guard tests, not a migration-chain
  // rehearsal. No migration file is read or applied by this suite.
  await pool.query('CREATE SCHEMA drizzle');
  await pool.query(`CREATE TABLE drizzle.__drizzle_migrations (
    id integer PRIMARY KEY, hash text NOT NULL, created_at bigint NOT NULL)`);
  await pool.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  for (const role of [operatorRole, previewRole, runtimeRole, ownerRole]) {
    await pool.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
    await pool.query(`GRANT USAGE ON SCHEMA public, drizzle TO ${role}`);
    await pool.query(`GRANT SELECT (id, email_verified) ON public."user" TO ${role}`);
    await pool.query(`GRANT SELECT ON public.staff_access, public.audit_event,
      drizzle.__drizzle_migrations TO ${role}`);
  }
  await pool.query(`GRANT UPDATE (updated_at) ON public."user", public.staff_access TO ${operatorRole}`);
  await pool.query(`GRANT INSERT (user_id, status, can_handle_support, can_manage_support, revision)
    ON public.staff_access TO ${operatorRole}`);
  await pool.query(`GRANT INSERT (actor_kind, subject_user_id, action, request_id,
    revision, staff_status, can_handle_support, can_manage_support)
    ON public.audit_event TO ${operatorRole}`);
  // The web role deliberately cannot provision staff or rewrite retained audits.
  await pool.query(`GRANT UPDATE (updated_at) ON public.staff_access TO ${runtimeRole}`);

  async function connect(role = operatorRole) {
    const client = new Client({
      host: fixture.directory, port: 59438, database: 'postgres', user: role,
      password: () => '', ssl: false, connectionTimeoutMillis: 5000,
      query_timeout: 10000, application_name: `founder-test-${role}`,
    });
    clients.add(client);
    await client.connect();
    return client;
  }
  async function withClient(role, work) {
    const client = await connect(role);
    try { return await work(client); }
    finally { await client.end(); clients.delete(client); }
  }
  async function reset() {
    await pool.query('DELETE FROM public.audit_event');
    await pool.query('DELETE FROM public.staff_access');
    await pool.query('DELETE FROM public.tax_filing_case_client_access');
    await pool.query('DELETE FROM public.tax_filing_case');
    await pool.query('DELETE FROM public."user"');
    await pool.query('DELETE FROM drizzle.__drizzle_migrations');
    for (const [i, row] of historyRows.entries()) {
      await pool.query('INSERT INTO drizzle.__drizzle_migrations (id, hash, created_at) VALUES ($1, $2, $3)', [i + 1, row.hash, row.createdAt]);
    }
    for (const id of [...founderIds, ...otherIds]) {
      await pool.query(`INSERT INTO public."user" (id, name, email, email_verified)
        VALUES ($1, 'Synthetic Founder Candidate', $2, true)`, [id, `${id.toLowerCase()}@example.invalid`]);
    }
  }
  async function manifest(role = operatorRole, ids = founderIds, requestId = randomUUID()) {
    const client = await pool.connect();
    try {
      const inspected = await inspectProvisioningTarget(client);
      return { version: 1, requestId, founderUserIds: [...ids], target: {
        host: fixture.directory, port: 59438, transport: 'unix', database: 'postgres', role,
        ...inspected,
      } };
    } finally { client.release(); }
  }
  async function state() {
    return {
      staff: (await pool.query(`SELECT user_id, status, can_handle_support,
        can_manage_support, revision FROM public.staff_access ORDER BY user_id`)).rows,
      audits: (await pool.query(`SELECT actor_kind, actor_user_id, actor_session_id,
        subject_user_id, action, request_id, revision, staff_status,
        can_handle_support, can_manage_support FROM public.audit_event ORDER BY subject_user_id, id`)).rows,
    };
  }
  async function singleManifest(role = operatorRole, founderUserId = founderIds[0], requestId = randomUUID()) {
    const { target } = await manifest(role);
    return { version: 2, stage: 'single-initial', requestId, founderUserId, target };
  }
  async function clientIdentityState() {
    const result = {};
    for (const table of ['user', 'account', 'session', 'two_factor', 'passkey', 'verification', 'tax_filing_case', 'tax_filing_case_client_access']) {
      result[table] = (await pool.query(`SELECT * FROM public."${table}" ORDER BY 1,2`)).rows;
    }
    return result;
  }
  async function rejected(work, code) {
    await assert.rejects(work, (error) => {
      assert.equal(error.code, code, error.message);
      assert.equal(error.message.includes('postgresql://'), false);
      return true;
    });
  }
  async function check(name, work) {
    await t.test(name, async () => { await reset(); await work(); });
  }
  async function blocked(client, blockerPid) {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const { rows: [row] } = await pool.query('SELECT $1 = ANY(pg_blocking_pids($2)) AS blocked', [blockerPid, client.processID]);
      if (row.blocked) return;
      await delay(5); // Observe a real wait; never use elapsed sleep to choose its winner.
    }
    assert.fail('PostgreSQL did not report the expected bootstrap lock wait');
  }
  function outcome(promise) {
    return promise.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
  }
  async function cli(args, environment = {}) {
    try {
      const result = await execute(process.execPath, [script, ...args], {
        cwd: appDirectory, timeout: 10000,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', ...environment },
      });
      return { code: 0, ...result };
    } catch (error) {
      if (typeof error.code !== 'number') throw error;
      return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    }
  }

  await check('argument parsing defaults to preview and never accepts ambiguous modes', async () => {
    assert.deepEqual(parseArguments(['--manifest', 'private.json']), { manifestPath: 'private.json', mode: 'preview' });
    assert.deepEqual(parseArguments(['--manifest', 'private.json', '--apply']), { manifestPath: 'private.json', mode: 'apply' });
    assert.deepEqual(parseArguments(['--help']), { help: true });
    for (const args of [[], ['--apply'], ['--manifest', '--apply'], ['--manifest', 'a', '--preview', '--apply'], ['--manifest', 'a', '--unknown']]) {
      assert.throws(() => parseArguments(args), (error) => error.code === 'INVALID_ARGUMENTS');
    }
  });

  await check('manifest is strict, sorted and immutable without assuming UUID account IDs', async () => {
    const input = await manifest();
    input.founderUserIds.reverse();
    const validated = validateManifest(input);
    assert.deepEqual(validated.founderUserIds, founderIds);
    assert.equal(Object.isFrozen(validated), true);
    assert.equal(Object.isFrozen(validated.target), true);
    assert.equal(Object.isFrozen(validated.founderUserIds), true);
    assert.equal(Object.isFrozen(validated.target.history), true);
  });

  await check('duplicate, missing, malformed and extra manifest fields reject before database use', async () => {
    const base = await manifest();
    for (const input of [null, {}, { ...base, version: 2 }, { ...base, requestId: 'not-a-uuid' },
      { ...base, founderUserIds: [founderIds[0], founderIds[0]] },
      { ...base, founderUserIds: [founderIds[0]] }, { ...base, founderUserIds: [founderIds[0], ' '] },
      { ...base, founderUserIds: [founderIds[0], 'bad\u0000id'] },
      { ...base, canManageSupport: true }, { ...base, target: { ...base.target, password: 'secret' } },
      { ...base, target: { ...base.target, port: '59438' } },
      { ...base, target: { ...base.target, history: [] } },
      { ...base, target: { ...base.target, history: [historyRows[0], historyRows[0]] } },
      { ...base, target: { ...base.target, history: [...historyRows].reverse() } },
    ]) assert.throws(() => validateManifest(input), (error) => error.code === 'INVALID_MANIFEST');
  });

  await check('v2 single-initial is explicit, immutable and never weakens v1 pair validation', async () => {
    const input = await singleManifest(), validated = validateManifest(input);
    assert.equal(validated.version, 2); assert.equal(validated.stage, 'single-initial');
    assert.equal(validated.founderUserId, founderIds[0]); assert.equal(Object.hasOwn(validated, 'founderUserIds'), false);
    assert.ok(Object.isFrozen(validated)); assert.ok(Object.isFrozen(validated.target));
    const correlation = founderAuditRequestId(validated);
    assert.match(correlation, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(founderAuditRequestId(validateManifest({ ...input, requestId: input.requestId.toUpperCase() })), correlation);
    assert.notEqual(correlation, input.requestId);
    for (const malformed of [{ ...input, stage: 'addition' }, { ...input, stage: undefined },
      { ...input, version: 3 }, { ...input, founderUserId: ' ' }, { ...input, founderUserIds: [founderIds[1]] },
      { ...input, founderUserId: [founderIds[0]] }, { ...await manifest(), founderUserIds: [founderIds[0]] }]) {
      assert.throws(() => validateManifest(malformed), error => error.code === 'INVALID_MANIFEST');
    }
  });

  await check('v2 CLI previews then grants only founder1; exact replay preserves credentials and client authority', async () => {
    const id = founderIds[0], caseId = randomUUID();
    await pool.query(`INSERT INTO public.account(id,account_id,provider_id,user_id,password,updated_at)
      VALUES($1,$2,'credential',$2,'SYNTHETIC-NOT-A-LOGIN-HASH',clock_timestamp())`, [randomUUID(), id]);
    await pool.query(`INSERT INTO public.session(id,token,user_id,expires_at,updated_at)
      VALUES($1,$2,$3,clock_timestamp()+interval '1 hour',clock_timestamp())`, [randomUUID(), randomUUID(), id]);
    await pool.query(`INSERT INTO public.tax_filing_case(id,tax_year,created_by_user_id,creation_request_id) VALUES($1,2026,$2,$3)`, [caseId, id, randomUUID()]);
    await pool.query(`INSERT INTO public.tax_filing_case_client_access(tax_filing_case_id,user_id,granted_by_user_id) VALUES($1,$2,$2)`, [caseId, id]);
    const before = await clientIdentityState(), input = await singleManifest(previewRole);
    const filename = path.join(fixture.directory, 'single-initial-private.json');
    await writeFile(filename, JSON.stringify(input), { mode: 0o600 });
    const preview = await cli(['--manifest', filename]);
    assert.equal(preview.code, 0, preview.stderr); assert.equal(JSON.parse(preview.stdout).founderCount, 1);
    assert.deepEqual(await state(), { staff: [], audits: [] }); assert.deepEqual(await clientIdentityState(), before);
    const applied = { ...input, target: { ...input.target, role: operatorRole } };
    await writeFile(filename, JSON.stringify(applied), { mode: 0o600 });
    const first = await cli(['--manifest', filename, '--apply']);
    assert.equal(first.code, 0, first.stderr);
    const receipt = JSON.parse(first.stdout);
    assert.equal(receipt.status, 'provisioned'); assert.equal(receipt.founderCount, 1); assert.equal(receipt.requestId, input.requestId);
    assert.equal(receipt.auditRequestId, founderAuditRequestId(validateManifest(applied)));
    const saved = await state();
    assert.deepEqual(saved.staff.map(row => row.user_id), [id]); assert.equal(saved.audits.length, 1);
    assert.equal(saved.audits[0].subject_user_id, id); assert.equal(saved.audits[0].request_id, receipt.auditRequestId);
    assert.equal(saved.staff.some(row => row.user_id === founderIds[1]), false);
    assert.deepEqual(await clientIdentityState(), before);
    const retry = await cli(['--manifest', filename, '--apply']);
    assert.equal(retry.code, 0, retry.stderr); assert.equal(JSON.parse(retry.stdout).status, 'already_provisioned');
    assert.deepEqual(await state(), saved); assert.deepEqual(await clientIdentityState(), before);
  });

  await check('v2 cannot add a later target, expand to v1, reuse changed intent or restore altered eligibility', async () => {
    const input = await singleManifest();
    await withClient(operatorRole, client => provisionFounders(client, input, { mode: 'apply' }));
    const saved = await state();
    for (const changed of [{ ...input, requestId: randomUUID() },
      { ...input, founderUserId: founderIds[1], requestId: randomUUID() }, await manifest()]) {
      await rejected(() => withClient(operatorRole, client => provisionFounders(client, changed, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
    }
    assert.deepEqual(await state(), saved);
    await pool.query("UPDATE public.staff_access SET status='suspended',revision=2 WHERE user_id=$1", [founderIds[0]]);
    const changed = await state();
    await rejected(() => withClient(operatorRole, client => provisionFounders(client, input, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
    assert.deepEqual(await state(), changed);
  });

  await check('v2 cannot reinterpret a truncated legacy v1 pair as an exact single retry', async () => {
    const pair = await manifest();
    await withClient(operatorRole, client => provisionFounders(client, pair, { mode: 'apply' }));
    await pool.query('DELETE FROM public.audit_event WHERE subject_user_id=$1', [founderIds[1]]);
    await pool.query('DELETE FROM public.staff_access WHERE user_id=$1', [founderIds[1]]);
    const before = await state();
    const single = { version: 2, stage: 'single-initial', requestId: pair.requestId, founderUserId: founderIds[0], target: pair.target };
    await rejected(() => withClient(operatorRole, client => provisionFounders(client, single, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
    assert.deepEqual(await state(), before);
  });

  await check('concurrent exact v2 retries serialize to one initial target and one no-op', async () => {
    const input = await singleManifest();
    const results = await Promise.all([1, 2].map(() => withClient(operatorRole, client => provisionFounders(client, input, { mode: 'apply' }))));
    assert.deepEqual(results.map(result => result.status).sort(), ['already_provisioned', 'provisioned']);
    const saved = await state(); assert.equal(saved.staff.length, 1); assert.equal(saved.audits.length, 1);
    assert.equal(saved.staff[0].user_id, founderIds[0]);
  });

  await check('default preview succeeds with a SELECT-only role and writes nothing', async () => {
    const input = await manifest(previewRole);
    const before = await state();
    await withClient(previewRole, async (client) => {
      const sql = [];
      const query = client.query.bind(client);
      client.query = (...args) => { sql.push(typeof args[0] === 'string' ? args[0] : args[0].text); return query(...args); };
      assert.deepEqual(await provisionFounders(client, input), { mode: 'preview', status: 'ready', founderCount: 2, requestId: input.requestId });
      assert.match(sql[0], /READ ONLY/);
      assert.equal(sql.some((statement) => /^(INSERT|UPDATE|DELETE|CREATE|ALTER|GRANT)\b/i.test(statement)), false);
      assert.equal(sql.some((statement) => /FOR (SHARE|UPDATE)/i.test(statement)), false);
    });
    assert.deepEqual(await state(), before);
  });

  await check('restricted synthetic apply creates exactly two support founders and attributable bootstrap audits', async () => {
    const input = await manifest();
    const result = await withClient(operatorRole, (client) => provisionFounders(client, input, { mode: 'apply' }));
    assert.equal(result.status, 'provisioned');
    const saved = await state();
    assert.deepEqual(saved.staff.map((row) => row.user_id), founderIds);
    for (const row of saved.staff) assert.deepEqual(row, {
      user_id: row.user_id, status: 'active', can_handle_support: true, can_manage_support: true, revision: 1,
    });
    assert.equal(saved.audits.length, 2);
    for (const event of saved.audits) {
      assert.equal(event.actor_kind, 'bootstrap');
      assert.equal(event.actor_user_id, null);
      assert.equal(event.actor_session_id, null);
      assert.equal(event.action, 'staff.bootstrap');
      assert.equal(event.request_id, input.requestId);
      assert.equal(event.revision, 1);
    }
    assert.deepEqual(saved.audits.map((event) => event.subject_user_id), founderIds);
  });

  await check('an exact retry, including reversed input order, is a no-op', async () => {
    const input = await manifest();
    await withClient(operatorRole, (client) => provisionFounders(client, input, { mode: 'apply' }));
    const before = await state();
    const result = await withClient(operatorRole, (client) => provisionFounders(client,
      { ...input, founderUserIds: [...input.founderUserIds].reverse() }, { mode: 'apply' }));
    assert.equal(result.status, 'already_provisioned');
    assert.deepEqual(await state(), before);
  });

  await check('same request with a changed pair and a new request over an old pair both reject', async () => {
    const input = await manifest();
    await withClient(operatorRole, (client) => provisionFounders(client, input, { mode: 'apply' }));
    const before = await state();
    await rejected(() => withClient(operatorRole, (client) => provisionFounders(client,
      { ...input, founderUserIds: otherIds }, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
    await rejected(() => withClient(operatorRole, (client) => provisionFounders(client,
      { ...input, requestId: randomUUID() }, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
    assert.deepEqual(await state(), before);
  });

  await check('missing or unverified accounts cannot be provisioned', async () => {
    const input = await manifest();
    await pool.query('UPDATE public."user" SET email_verified = false WHERE id = $1', [founderIds[1]]);
    await rejected(() => withClient(operatorRole, (client) => provisionFounders(client, input, { mode: 'apply' })), 'ACCOUNTS_NOT_READY');
    await pool.query('DELETE FROM public."user" WHERE id = $1', [founderIds[1]]);
    await rejected(() => withClient(previewRole, (client) => provisionFounders(client,
      { ...input, target: { ...input.target, role: previewRole } })), 'ACCOUNTS_NOT_READY');
    assert.deepEqual(await state(), { staff: [], audits: [] });
  });

  await check('existing selected-user staff state is never silently promoted or reset', async () => {
    const input = await manifest();
    await pool.query("INSERT INTO public.staff_access (user_id, status, revision) VALUES ($1, 'suspended', 7)", [founderIds[0]]);
    const before = await state();
    await rejected(() => withClient(operatorRole, (client) => provisionFounders(client, input, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
    assert.deepEqual(await state(), before);
  });

  await check('a third manager blocks bootstrap even while suspended', async () => {
    const input = await manifest();
    await pool.query(`INSERT INTO public.staff_access (user_id, status, can_handle_support, can_manage_support)
      VALUES ($1, 'suspended', true, true)`, [otherIds[0]]);
    const before = await state();
    await rejected(() => withClient(operatorRole, (client) => provisionFounders(client, input, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
    assert.deepEqual(await state(), before);
  });

  await check('removed capabilities or increased eligibility revision cannot make bootstrap reusable', async () => {
    const input = await manifest();
    await withClient(operatorRole, (client) => provisionFounders(client, input, { mode: 'apply' }));
    await pool.query("UPDATE public.staff_access SET status = 'suspended', can_manage_support = false, revision = 2");
    const before = await state();
    await rejected(() => withClient(operatorRole, (client) => provisionFounders(client, input, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
    await pool.query('DELETE FROM public.staff_access');
    await rejected(() => withClient(operatorRole, (client) => provisionFounders(client,
      { ...input, founderUserIds: otherIds, requestId: randomUUID() }, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
    assert.equal(before.audits.length, 2);
    assert.equal((await state()).audits.length, 2);
  });

  await check('a request UUID already used by another audit action cannot bootstrap', async () => {
    const input = await manifest();
    await pool.query(`INSERT INTO public.audit_event
      (actor_kind, actor_user_id, actor_session_id, action, request_id)
      VALUES ('user', $1, 'synthetic-session-correlation', 'staff.approved', $2)`, [founderIds[0], input.requestId]);
    const before = await state();
    await rejected(() => withClient(operatorRole, (client) => provisionFounders(client, input, { mode: 'apply' })), 'BOOTSTRAP_STATE_CHANGED');
    assert.deepEqual(await state(), before);
  });

  await check('audit failure after the first founder rolls back both staff and audit writes', async () => {
    await pool.query(`CREATE FUNCTION public.fail_founder_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.subject_user_id = '${founderIds[1]}' THEN RAISE EXCEPTION 'private synthetic SQL'; END IF; RETURN NEW; END $$`);
    await pool.query('CREATE TRIGGER fail_founder_audit BEFORE INSERT ON public.audit_event FOR EACH ROW EXECUTE FUNCTION public.fail_founder_audit()');
    const input = await manifest(); // Pin the deliberate test trigger so preflight passes.
    try {
      await rejected(() => withClient(operatorRole, (client) => provisionFounders(client, input, { mode: 'apply' })), 'PROVISIONING_NOT_CONFIRMED');
      assert.deepEqual(await state(), { staff: [], audits: [] });
    } finally {
      await pool.query('DROP TRIGGER fail_founder_audit ON public.audit_event');
      await pool.query('DROP FUNCTION public.fail_founder_audit()');
    }
    const cleanInput = await manifest(operatorRole, founderIds, input.requestId);
    assert.equal((await withClient(operatorRole, (client) => provisionFounders(client, cleanInput, { mode: 'apply' }))).status, 'provisioned');
  });

  await check('wrong host, database, role, transport or schema fingerprint rejects', async () => {
    const input = await manifest();
    for (const target of [
      { ...input.target, host: `${fixture.directory}-wrong` },
      { ...input.target, database: 'wrong_database' },
      { ...input.target, role: 'wrong_role' },
      { ...input.target, host: 'localhost', transport: 'tls' },
    ]) await rejected(() => withClient(operatorRole, (client) => provisionFounders(client, { ...input, target })), 'WRONG_TARGET');
    await rejected(() => withClient(operatorRole, (client) => provisionFounders(client,
      { ...input, target: { ...input.target, schemaFingerprint: '0'.repeat(64) } })), 'SCHEMA_CHANGED');
    assert.deepEqual(await state(), { staff: [], audits: [] });
  });

  await check('changed, extra or missing migration-history rows reject without applying SQL', async () => {
    const input = await manifest();
    await pool.query("UPDATE drizzle.__drizzle_migrations SET hash = $1 WHERE id = 1", ['c'.repeat(64)]);
    await rejected(() => withClient(operatorRole, (client) => provisionFounders(client, input)), 'HISTORY_CHANGED');
    await pool.query('UPDATE drizzle.__drizzle_migrations SET hash = $1 WHERE id = 1', [historyRows[0].hash]);
    await pool.query('INSERT INTO drizzle.__drizzle_migrations VALUES (3, $1, 3000)', ['c'.repeat(64)]);
    await rejected(() => withClient(operatorRole, (client) => provisionFounders(client, input)), 'HISTORY_CHANGED');
    await pool.query('DELETE FROM drizzle.__drizzle_migrations WHERE id IN (2, 3)');
    await rejected(() => withClient(operatorRole, (client) => provisionFounders(client, input)), 'HISTORY_CHANGED');
  });

  await check('RLS changes fail closed rather than hiding existing privileged records', async () => {
    const input = await manifest();
    await pool.query('ALTER TABLE public.staff_access ENABLE ROW LEVEL SECURITY');
    try {
      await rejected(() => withClient(operatorRole, (client) => provisionFounders(client, input)), 'SCHEMA_NOT_READY');
    } finally { await pool.query('ALTER TABLE public.staff_access DISABLE ROW LEVEL SECURITY'); }
  });

  await check('superuser and table-owner connections are not accepted provisioning identities', async () => {
    const input = await manifest('tax_filing_case_schema_fixture');
    await rejected(() => withClient('tax_filing_case_schema_fixture', (client) => provisionFounders(client, input)), 'UNSAFE_ROLE');
    await pool.query(`ALTER TABLE public.staff_access OWNER TO ${ownerRole}`);
    try {
      const ownedInput = await manifest(ownerRole);
      await rejected(() => withClient(ownerRole, (client) => provisionFounders(client, ownedInput)), 'UNSAFE_ROLE');
    } finally { await pool.query('ALTER TABLE public.staff_access OWNER TO tax_filing_case_schema_fixture'); }
  });

  await check('the web role cannot invoke or emulate support-founder provisioning', async () => {
    const input = await manifest(runtimeRole);
    await rejected(() => withClient(runtimeRole, (client) => provisionFounders(client, input, { mode: 'apply' })), 'UNSAFE_PRIVILEGES');
    await withClient(runtimeRole, async (client) => {
      await assert.rejects(() => client.query(`INSERT INTO public.staff_access
        (user_id, can_handle_support, can_manage_support) VALUES ($1, true, true)`, [founderIds[0]]), (error) => error.code === '42501');
      await assert.rejects(() => client.query('UPDATE public.staff_access SET can_manage_support = true'), (error) => error.code === '42501');
    });
    assert.deepEqual(await state(), { staff: [], audits: [] });
  });

  await check('excess protected UPDATE or Auth INSERT privilege makes an operator unsafe', async () => {
    const input = await manifest();
    await pool.query(`GRANT UPDATE (can_manage_support) ON public.staff_access TO ${operatorRole}`);
    try {
      await rejected(() => withClient(operatorRole, (client) => provisionFounders(client, input, { mode: 'apply' })), 'UNSAFE_PRIVILEGES');
    } finally { await pool.query(`REVOKE UPDATE (can_manage_support) ON public.staff_access FROM ${operatorRole}`); }
    await pool.query(`GRANT INSERT ON public."user" TO ${operatorRole}`);
    try {
      await rejected(() => withClient(operatorRole, (client) => provisionFounders(client, input, { mode: 'apply' })), 'UNSAFE_PRIVILEGES');
    } finally { await pool.query(`REVOKE INSERT ON public."user" FROM ${operatorRole}`); }
  });

  await check('a final history change rolls back otherwise valid founder writes', async () => {
    await pool.query(`CREATE FUNCTION public.change_founder_history() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
      BEGIN UPDATE drizzle.__drizzle_migrations SET hash = repeat('f', 64) WHERE id = 1; RETURN NEW; END $$`);
    await pool.query('CREATE TRIGGER change_founder_history AFTER INSERT ON public.audit_event FOR EACH ROW EXECUTE FUNCTION public.change_founder_history()');
    const input = await manifest(); // This fixture-only trigger is explicitly pinned.
    try {
      await rejected(() => withClient(operatorRole, (client) => provisionFounders(client, input, { mode: 'apply' })), 'HISTORY_CHANGED');
      assert.deepEqual(await state(), { staff: [], audits: [] });
      assert.equal((await pool.query('SELECT hash FROM drizzle.__drizzle_migrations WHERE id = 1')).rows[0].hash, historyRows[0].hash);
    } finally {
      await pool.query('DROP TRIGGER change_founder_history ON public.audit_event');
      await pool.query('DROP FUNCTION public.change_founder_history()');
    }
  });

  async function concurrentBootstrap(sameRequest) {
    const first = await connect();
    const second = await connect();
    const gate = await pool.connect();
    const input = await manifest();
    let released = false;
    async function release() {
      if (released) return;
      released = true;
      await gate.query('COMMIT'); gate.release();
    }
    await gate.query('BEGIN');
    await gate.query("SELECT pg_advisory_xact_lock(hashtextextended('jambo-finance.support-founder-bootstrap.v1', 0))");
    let firstResult; let secondResult;
    try {
      firstResult = outcome(provisionFounders(first, input, { mode: 'apply' }));
      await blocked(first, gate.processID);
      secondResult = outcome(provisionFounders(second, sameRequest ? input
        : { ...input, founderUserIds: otherIds, requestId: randomUUID() }, { mode: 'apply' }));
      await blocked(second, first.processID);
      await release();
      const a = await firstResult; const b = await secondResult;
      assert.equal(a.ok, true, a.error?.message);
      assert.equal(a.value.status, 'provisioned');
      if (sameRequest) {
        assert.equal(b.ok, true, b.error?.message);
        assert.equal(b.value.status, 'already_provisioned');
      } else {
        assert.equal(b.ok, false);
        assert.equal(b.error.code, 'BOOTSTRAP_STATE_CHANGED');
      }
      assert.equal((await state()).staff.length, 2);
      assert.equal((await state()).audits.length, 2);
    } finally {
      await release();
      await Promise.allSettled([firstResult, secondResult]);
      await first.end(); clients.delete(first);
      await second.end(); clients.delete(second);
    }
  }

  await check('concurrent identical requests serialize and create one pair', () => concurrentBootstrap(true));
  await check('concurrent different founder pairs serialize and the losing pair rejects', () => concurrentBootstrap(false));

  await check('owned private manifest reads safely; public, symlink, malformed and oversized files reject', async () => {
    const input = await manifest();
    const filename = path.join(fixture.directory, 'founders-private.json');
    await writeFile(filename, JSON.stringify(input), { mode: 0o600 });
    assert.deepEqual(await readManifest(filename), validateManifest(input));
    await chmod(filename, 0o640);
    await rejected(() => readManifest(filename), 'PRIVATE_MANIFEST_REQUIRED');
    await chmod(filename, 0o600);
    const linked = path.join(fixture.directory, 'founders-link.json');
    await symlink(filename, linked);
    await rejected(() => readManifest(linked), 'MANIFEST_UNAVAILABLE');
    await writeFile(filename, '{"password":"private-test-value"');
    await rejected(() => readManifest(filename), 'MANIFEST_UNAVAILABLE');
    await writeFile(filename, new Uint8Array([0xc3, 0x28]));
    await rejected(() => readManifest(filename), 'MANIFEST_UNAVAILABLE');
    await writeFile(filename, ' '.repeat(32769));
    await rejected(() => readManifest(filename), 'PRIVATE_MANIFEST_REQUIRED');
  });

  await check('the actual CLI defaults to read-only preview despite noisy application database variables', async () => {
    const input = await manifest(previewRole);
    const filename = path.join(fixture.directory, 'cli-private.json');
    await writeFile(filename, JSON.stringify(input), { mode: 0o600 });
    const before = await state();
    const result = await cli(['--manifest', filename], {
      DATABASE_URL: 'postgresql://nobody:DO_NOT_DISCLOSE@127.0.0.1:1/wrong',
      PGHOST: '127.0.0.1', PGPORT: '1', PGUSER: 'wrong', PGDATABASE: 'wrong', PGPASSWORD: 'DO_NOT_DISCLOSE',
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { mode: 'preview', status: 'ready', founderCount: 2, requestId: input.requestId });
    assert.equal(result.stderr, '');
    assert.equal(result.stdout.includes(founderIds[0]), false);
    assert.equal(result.stdout.includes('DO_NOT_DISCLOSE'), false);
    assert.deepEqual(await state(), before);
  });

  await check('explicit CLI apply provisions only the synthetic pair and a repeat is a no-op', async () => {
    const input = await manifest();
    const filename = path.join(fixture.directory, 'cli-apply-private.json');
    await writeFile(filename, JSON.stringify(input), { mode: 0o600 });
    const first = await cli(['--manifest', filename, '--apply']);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(JSON.parse(first.stdout).status, 'provisioned');
    const before = await state();
    const repeat = await cli(['--manifest', filename, '--apply']);
    assert.equal(repeat.code, 0, repeat.stderr);
    assert.equal(JSON.parse(repeat.stdout).status, 'already_provisioned');
    assert.deepEqual(await state(), before);
    assert.equal(before.staff.length, 2);
    assert.equal(before.audits.length, 2);
  });

  await check('help and argument/manifest errors expose no credentials and never fall back to an application URL', async () => {
    const environment = { DATABASE_URL: 'postgresql://nobody:PRIVATE_CONNECTION_SECRET@127.0.0.1:1/wrong' };
    const help = await cli(['--help'], environment);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /read-only default/);
    const invalid = await cli([], environment);
    assert.equal(invalid.code, 1);
    assert.equal(JSON.parse(invalid.stderr).code, 'INVALID_ARGUMENTS');
    const filename = path.join(fixture.directory, 'cli-malformed.json');
    await writeFile(filename, '{"password":"PRIVATE_CONNECTION_SECRET"', { mode: 0o600 });
    const malformed = await cli(['--manifest', filename], environment);
    assert.equal(malformed.code, 1);
    assert.equal(JSON.parse(malformed.stderr).code, 'MANIFEST_UNAVAILABLE');
    for (const result of [help, invalid, malformed]) {
      assert.equal((result.stdout + result.stderr).includes('PRIVATE_CONNECTION_SECRET'), false);
      assert.equal((result.stdout + result.stderr).includes(founderIds[0]), false);
    }
    assert.deepEqual(await state(), { staff: [], audits: [] });
  });

  await check('CLI credentials never fall back to PGPASSWORD or a password file', async () => {
    const password = 'Synthetic-Fixture-Password-Only-84!';
    const input = await manifest(previewRole);
    const filename = path.join(fixture.directory, 'cli-scram-manifest.json');
    const passfile = path.join(fixture.directory, 'synthetic-pgpass');
    const hba = path.join(fixture.directory, 'data/pg_hba.conf');
    const original = await readFile(hba, 'utf8');
    await writeFile(filename, JSON.stringify(input), { mode: 0o600 });
    await writeFile(passfile, `*:59438:postgres:${previewRole}:${password}\n`, { mode: 0o600 });
    const roleConnection = await pool.connect();
    try {
      await roleConnection.query('BEGIN');
      await roleConnection.query("SET LOCAL password_encryption = 'scram-sha-256'");
      await roleConnection.query(`ALTER ROLE ${previewRole} PASSWORD '${password}'`);
      await roleConnection.query('COMMIT');
    } finally { roleConnection.release(); }
    try {
      // Only this private synthetic role changes authentication inside the fresh
      // cluster; other roles and all existing PostgreSQL installations are untouched.
      await writeFile(hba, `local postgres ${previewRole} scram-sha-256\n${original}`);
      assert.equal((await pool.query('SELECT pg_reload_conf() AS reloaded')).rows[0].reloaded, true);
      const deadline = Date.now() + 4000;
      let scramActive = false;
      while (Date.now() < deadline && !scramActive) {
        const probe = new Client({ host: fixture.directory, port: 59438, database: 'postgres',
          user: previewRole, password: () => 'deliberately-wrong', ssl: false, connectionTimeoutMillis: 1000 });
        try { await probe.connect(); }
        catch (error) { if (error.code === '28P01') scramActive = true; else throw error; }
        finally { await probe.end(); }
        if (!scramActive) await delay(5);
      }
      assert.equal(scramActive, true, 'Synthetic SCRAM rule must be active before testing fallback');
      const environment = { PGPASSWORD: password, PGPASSFILE: passfile,
        DATABASE_URL: `postgresql://unused:${password}@127.0.0.1:1/wrong` };
      const fallback = await cli(['--manifest', filename], environment);
      assert.equal(fallback.code, 1, 'Unrelated PG password sources must not authenticate the CLI');
      assert.equal(JSON.parse(fallback.stderr).code, 'PROVISIONING_NOT_CONFIRMED');
      const passfileOnly = await cli(['--manifest', filename], { PGPASSFILE: passfile });
      assert.equal(passfileOnly.code, 1, 'A password file alone must not authenticate the CLI');
      assert.equal(JSON.parse(passfileOnly.stderr).code, 'PROVISIONING_NOT_CONFIRMED');
      const dedicated = await cli(['--manifest', filename], { ...environment, FOUNDER_PROVISION_PASSWORD: password });
      assert.equal(dedicated.code, 0, dedicated.stderr);
      assert.equal(JSON.parse(dedicated.stdout).mode, 'preview');
      for (const result of [fallback, passfileOnly, dedicated]) {
        assert.equal((result.stdout + result.stderr).includes(password), false);
        assert.equal((result.stdout + result.stderr).includes(founderIds[0]), false);
      }
      assert.deepEqual(await state(), { staff: [], audits: [] });
    } finally {
      await writeFile(hba, original);
      await pool.query('SELECT pg_reload_conf()');
    }
  });

  await check('provisioning leaves Auth rows, credential stores and synthetic history unchanged', async () => {
    const input = await manifest();
    const users = () => pool.query('SELECT * FROM public."user" ORDER BY id');
    const before = (await users()).rows;
    await withClient(operatorRole, (client) => provisionFounders(client, input, { mode: 'apply' }));
    assert.deepEqual((await users()).rows, before);
    for (const table of ['account', 'session', 'two_factor', 'passkey', 'verification']) {
      assert.equal((await pool.query(`SELECT count(*)::int AS count FROM public.${table}`)).rows[0].count, 0);
    }
    const actualHistory = (await pool.query('SELECT hash, created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
    assert.deepEqual(actualHistory, historyRows);
  });

  t.diagnostic(`Private synthetic provisioning fixture: ${fixture.directory}; no migration SQL applied or real founder permissions granted`);
});

describe('Founder loopback', () => {
  function manifest(target = {}) {
    return { version: 1, requestId: randomUUID(), founderUserIds: ['synthetic-founder-b', 'synthetic-founder-a'],
      target: { host: '127.0.0.1', port: 5433, transport: 'loopback',
        database: 'jambo_finance_development', role: 'synthetic_founder_operator',
        schemaFingerprint: 'a'.repeat(64), history: [{ hash: 'b'.repeat(64), createdAt: '1000' }], ...target } };
  }

  test('loopback provisioning pins the literal reviewed target and copies its immutable manifest', () => {
    const input = manifest();
    const result = validateManifest(input);
    assert.deepEqual(result.founderUserIds, ['synthetic-founder-a', 'synthetic-founder-b']);
    assert.equal(result.target.host, '127.0.0.1');
    assert.equal(result.target.port, 5433);
    assert.equal(result.target.database, 'jambo_finance_development');
    input.target.host = '192.0.2.1';
    input.target.history[0].hash = 'c'.repeat(64);
    assert.equal(result.target.host, '127.0.0.1');
    assert.equal(result.target.history[0].hash, 'b'.repeat(64));
    for (const value of [result, result.target, result.target.history, result.target.history[0], result.founderUserIds]) {
      assert.equal(Object.isFrozen(value), true);
    }
  });

  test('unencrypted provisioning refuses loopback aliases, embedded addressing and target coercion', () => {
    const variants = [
      ...['localhost', 'LOCALHOST', '127.1', '127.000.000.001', '2130706433', '0x7f000001',
        '127.0.0.1.', '127.0.0.1 ', '::1', '[::1]', '::ffff:127.0.0.1',
        '127.0.0.1:5433', 'operator@127.0.0.1', '127.0.0.1/path'].map((host) => ({ host })),
      ...[5432, '5433', 0, 65536].map((port) => ({ port })),
      ...['postgres', 'production', 'JAMBO_FINANCE_DEVELOPMENT', 'jambo_finance_development ']
        .map((database) => ({ database })),
      { transport: 'tcp' }, { transport: 'loopback ' }, { ssl: false },
    ];
    for (const target of variants) assert.throws(() => validateManifest(manifest(target)),
      { code: 'INVALID_MANIFEST' }, `Unexpected acceptance: ${JSON.stringify(target)}`);
  });

  test('the local exception preserves separately validated Unix and TLS manifest modes', () => {
    const unix = validateManifest(manifest({ transport: 'unix', host: '/tmp/synthetic-founder-fixture',
      port: 59438, database: 'postgres' }));
    const tls = validateManifest(manifest({ transport: 'tls', host: 'database.example.invalid',
      port: 5432, database: 'reviewed_remote_database' }));
    assert.equal(unix.target.transport, 'unix');
    assert.equal(tls.target.transport, 'tls');
    assert.throws(() => validateManifest(manifest({ transport: 'unix', host: 'relative/socket' })),
      { code: 'INVALID_MANIFEST' });
    assert.throws(() => validateManifest(manifest({ transport: 'tls', host: 'user@database.example.invalid' })),
      { code: 'INVALID_MANIFEST' });
  });
});

describe('Neon founder preflight', () => {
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
});
