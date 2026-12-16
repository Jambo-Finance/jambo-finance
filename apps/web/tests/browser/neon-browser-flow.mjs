// Explicit development-test lifecycle. Never import from product routes/startup.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { parseEnv } from 'node:util';
import { fileURLToPath, URL } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { connectDevelopmentRole, developmentClientConfig, readDevelopmentCredentials,
  readPrivateDevelopmentFile } from '../../scripts/apply-neon-development.mjs';
import { inspectNeonFounderTarget, readNeonFounderPlan, reviewedMigrationHistory } from '../../scripts/preflight-neon-founders.mjs';
import { inspectProvisioningTarget, provisionFounders } from '../../scripts/provision-founders.mjs';
import { validateSyntheticBrowserNativeRequests } from '../../scripts/prepare-local-tax-filing-cases.mjs';
import { createNeonApplicationAuthRuntime } from './neon-auth-runtime.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const secretsFile = path.join(root, '.env.neon-development-roles.json');
const roleNames = Object.freeze({ migration: 'jambo_migration_owner', runtime: 'jambo_web', operator: 'jambo_founder_operator' });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const require = createRequire(import.meta.url), authRequire = createRequire(require.resolve('better-auth'));
const { getIP, normalizeIP, createRateLimitKey } = authRequire('@better-auth/core/utils/ip');
const { normalizePathname } = authRequire('@better-auth/core/utils/url');
const { Headers, Request } = globalThis;
const check = (value, code) => { if (!value) throw new NeonBrowserFlowError(code); };
const absolute = value => typeof value === 'string' && value.length <= 4096 && !value.includes('\0')
  && path.isAbsolute(value) && path.normalize(value) === value;

export class NeonBrowserFlowError extends Error {
  constructor(code) { super(code); this.name = 'NeonBrowserFlowError'; this.code = code; }
}

export function parseNeonBrowserArguments(args) {
  check(Array.isArray(args) && args[0] === '--neon-development', 'EXPLICIT_NEON_BROWSER_MODE_REQUIRED');
  const result = {};
  const flags = { '--plan': 'planPath', '--secrets': 'secretsPath' };
  for (let index = 1; index < args.length; index++) {
    const flag = args[index];
    check(Object.hasOwn(flags, flag), 'REVIEWED_NEON_BROWSER_ARGUMENTS_REQUIRED');
    const key = flags[flag];
    check(!Object.hasOwn(result, key) && absolute(args[index + 1]), 'REVIEWED_NEON_BROWSER_ARGUMENTS_REQUIRED');
    result[key] = args[++index];
  }
  check(result.planPath && result.secretsPath === secretsFile, 'REVIEWED_NEON_BROWSER_ARGUMENTS_REQUIRED');
  return Object.freeze(result);
}

export function validateNeonBrowserOptions(options) {
  const keys = ['origin', 'onProgress', 'planPath', 'secretsPath', 'caseRequestId'];
  check(options && Object.getPrototypeOf(options) === Object.prototype && Object.keys(options).length === keys.length
    && keys.every(key => Object.hasOwn(options, key)), 'NEON_BROWSER_OPTIONS_REQUIRED');
  let location;
  try { location = new URL(options.origin); } catch { throw new NeonBrowserFlowError('NEON_BROWSER_LOOPBACK_ORIGIN_REQUIRED'); }
  check(location.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(location.hostname)
    && Number(location.port) >= 1024 && Number(location.port) <= 65535
    && !location.username && !location.password && options.origin === location.origin,
  'NEON_BROWSER_LOOPBACK_ORIGIN_REQUIRED');
  check(typeof options.onProgress === 'function' && absolute(options.planPath) && options.secretsPath === secretsFile
    && typeof options.caseRequestId === 'string' && uuid.test(options.caseRequestId), 'REVIEWED_NEON_BROWSER_INPUTS_REQUIRED');
  return Object.freeze({ ...options });
}

export function createNeonBrowserPlan(runId) {
  check(typeof runId === 'string' && uuid.test(runId), 'NEON_BROWSER_RUN_ID_REQUIRED');
  const names = { 'founder-1': 'Synthetic Founder One', 'founder-2': 'Synthetic Founder Two',
    client: 'Synthetic Client', staff: 'Synthetic Support Staff' };
  return Object.freeze(Object.entries(names).map(([key, name], index) => Object.freeze({ key,
    name: `${name} (development)`, email: `jambo-neon-${runId}-${key}@example.invalid`,
    ip: `2001:db8:${runId.slice(0, 4)}:${index + 1}::${runId.slice(4, 8)}` })));
}

export function validateNeonBrowserTarget(plan, credentials) {
  const expected = developmentClientConfig(roleNames.runtime, 'synthetic-validation-only', { pooled: false });
  check(plan?.mapping?.projectId === 'lucky-mud-36999140' && plan.mapping.branchId === 'br-muddy-poetry-bdig5pqy'
    && plan.mapping.endpointId === 'ep-weathered-frog-bd5x875k' && plan.mapping.region === 'aws-us-east-2'
    && credentials?.projectId === plan.mapping.projectId && credentials.branchId === plan.mapping.branchId
    && credentials.host === expected.host && credentials.database === expected.database
    && plan.target?.host === expected.host && plan.target.database === expected.database && plan.target.port === 5432
    && plan.postgresMajor === 18 && Object.keys(roleNames).every(key => plan.roles?.[key] === roleNames[key]),
  'REVIEWED_NEON_BROWSER_TARGET_REQUIRED');
}

// Pure DTO validation is not authentication: register also performs native
// resolution and locked, current DB/session/factor checks before using this.
export function validateNeonBrowserIdentity(person, session, status, binding, stored, previousId) {
  check(person && typeof session?.user?.id === 'string' && session.user.id.length > 0
    && session.user.email === person.email && session.user.emailVerified === true
    && session.session?.userId === session.user.id && typeof session.session.token === 'string' && session.session.token.length > 0
    && binding?.userId === session.user.id && typeof binding.sessionId === 'string' && binding.sessionId.length > 0
    && binding.sessionId === session.session.id
    && status?.state === 'authenticated' && status.account?.id === session.user.id
    && status.account.email === person.email && status.account.emailVerified === true
    && status.session?.id === binding.sessionId && ['totp', 'passkey'].includes(status.session.factorMethod)
    && status.setupComplete === true && typeof status.recoveryCodesVersion === 'string'
    && status.recoveryCodesVersion.length > 0 && status.recoveryCodesAcknowledgedVersion === status.recoveryCodesVersion
    && stored?.id === session.user.id && stored.email === person.email && stored.email_verified === true
    && stored.session_id === binding.sessionId && (!previousId || previousId === session.user.id),
  'CURRENT_PLANNED_NATIVE_IDENTITY_REQUIRED');
  return Object.freeze({ key: person.key, userId: session.user.id, email: person.email });
}

/** Caller must stop/drain the loopback bridge before close. No web listener is
 * created here. The returned runtime uses the original application's Pool. */
export async function createNeonBrowserFlow(input) {
  const { origin, onProgress, planPath, secretsPath, caseRequestId } = validateNeonBrowserOptions(input);
  const { cleanSyntheticRows, compositionAndCounts, observeApplicationPool, validateLocalAppDatabaseUrl } =
    await import('../database/neon-development-release.test.mjs');
  const runId = randomUUID(), plan = createNeonBrowserPlan(runId);
  const ledger = { runId, actors: plan.map(person => ({ ...person })), caseIds: [], caseRequestId,
    founderRequestId: randomUUID(), staffRequestId: randomUUID(), verification: new Map(), rateKeys: new Set() };
  const registered = new Map(), active = new Set(), reservations = new Map(), tlsProofs = [];
  const environment = new Map();
  let operator, migrator, local, pool, context, observer, before, reviewedPlan, reviewedSchema, directory;
  let phase = 'REVIEW_INPUTS', leased = false, baseline = false, closing = false, closed, preparing;
  let save = Promise.resolve(), inspection = Promise.resolve();
  const inspect = work => {
    const next = inspection.then(work); inspection = next.then(() => {}, () => {}); return next;
  };
  async function persist() {
    const progress = { runId, target: 'neon-development', phase, plannedEmails: plan.map(person => person.email),
      userIds: [...registered.values()].map(person => person.userId), caseIds: [...ledger.caseIds] };
    const bytes = JSON.stringify({ version: 1, ...progress, caseRequestId, founderRequestId: ledger.founderRequestId,
      staffRequestId: ledger.staffRequestId, actors: ledger.actors,
      verification: [...ledger.verification].map(([id, identifier]) => ({ id, identifier })), rateKeys: [...ledger.rateKeys] }, null, 2) + '\n';
    save = save.then(async () => {
      if (directory) {
        await writeFile(path.join(directory, 'manifest.pending.json'), bytes, { mode: 0o600 });
        await rename(path.join(directory, 'manifest.pending.json'), path.join(directory, 'manifest.json'));
      }
      await onProgress(progress);
    });
    await save;
  }
  async function operate(work) {
    check(!closing, 'NEON_BROWSER_FLOW_CLOSED');
    let finish;
    const completion = new Promise(resolve => { finish = resolve; }); active.add(completion);
    try { const result = await work(); observer?.assert(); return result; }
    finally { active.delete(completion); finish(); }
  }
  function ownedRuntime(runtime, auth) {
    check(runtime === local.runtime && auth === local.auth, 'OWNED_NEON_BROWSER_RUNTIME_REQUIRED');
  }
  async function registerCurrent(runtime, auth, headers) {
    ownedRuntime(runtime, auth);
    const copied = new Headers(headers);
    return local.native(async () => {
      const session = await auth.api.getSession({ headers: copied, query: { disableCookieCache: true, disableRefresh: true } });
      const person = plan.find(value => value.email === session?.user.email);
      check(person, 'CURRENT_PLANNED_NATIVE_IDENTITY_REQUIRED');
      const status = await runtime.readAccountSetupStatus(copied), binding = await runtime.resolveCurrentSession(copied);
      return inspect(async () => {
        const stored = await drizzle({ client: migrator }).transaction(async tx => {
          await tx.execute(sql`SELECT id FROM public."user" WHERE id=${binding.userId} FOR SHARE`);
          await runtime.recheckCurrentSession(tx, binding);
          await runtime.recheckTaxFilingCaseSessionAccess(tx, binding);
          return (await tx.execute(sql`SELECT u.id,u.email,u.email_verified,s.id AS session_id
            FROM public."user" u JOIN public.session s ON s.user_id=u.id
            WHERE u.id=${session.user.id} AND s.id=${session.session.id} AND s.token=${session.session.token}
            AND s.expires_at>clock_timestamp()`)).rows[0];
        });
        const result = validateNeonBrowserIdentity(person, session, status, binding, stored, registered.get(person.key)?.userId);
        check(![...registered.values()].some(value => value.key !== person.key && value.userId === result.userId),
          'SYNTHETIC_NATIVE_IDENTITIES_MUST_BE_DISTINCT');
        const actor = ledger.actors.find(value => value.key === person.key);
        check(!actor.userId || actor.userId === result.userId, 'SYNTHETIC_USER_IDENTITY_CHANGED');
        actor.userId = result.userId; registered.set(person.key, result); await persist();
        return result;
      });
    });
  }
  async function close() {
    if (closed) return closed;
    closing = true;
    closed = (async () => {
      const failures = [], result = { status: 'neon-browser-fixture-cleaned', realFoundersGranted: false,
        productionRoutesOpened: false, liveEmailsSent: false, appEnvironmentSwitched: false };
      await Promise.all([...active]);
      try { if (local) await local.assertSourceUnchanged(); }
      catch { failures.push('NEON_BROWSER_SOURCE_CHANGED'); }
      try { if (local) await local.close(); }
      catch { failures.push('NEON_BROWSER_NATIVE_DRAIN_NOT_CONFIRMED'); }
      let drained = !pool;
      try { if (pool) await pool.end(); drained = true; }
      catch { failures.push('NEON_BROWSER_POOL_DRAIN_NOT_CONFIRMED'); }
      if (baseline && migrator && drained) {
        try {
          phase = 'OWNED_CLEANUP';
          result.cleanup = await cleanSyntheticRows(migrator, ledger);
          await persist();
          check(Object.values(await compositionAndCounts(migrator)).every(count => count === 0), 'SYNTHETIC_OR_UNOWNED_ROWS_REMAIN');
          const after = await inspectNeonFounderTarget(operator, reviewedPlan, reviewedSchema);
          assert.deepEqual(after, before);
          result.preflightUnchanged = true; result.applicationTablesEmpty = 15; result.pooledTlsSockets = tlsProofs.length;
        } catch { failures.push('NEON_BROWSER_OWNED_CLEANUP_NOT_CONFIRMED'); }
      }
      if (leased && migrator) {
        try {
          const row = (await migrator.query("SELECT pg_advisory_unlock(hashtextextended('jambo.neon.development.synthetic.v1',0)) AS unlocked")).rows[0];
          check(row?.unlocked, 'NEON_BROWSER_LEASE_RELEASE_NOT_CONFIRMED');
        } catch { failures.push('NEON_BROWSER_LEASE_RELEASE_NOT_CONFIRMED'); }
      }
      const ended = await Promise.allSettled([operator, migrator].filter(Boolean).map(client => client.end()));
      if (ended.some(value => value.status === 'rejected')) failures.push('NEON_BROWSER_DIRECT_CLOSE_NOT_CONFIRMED');
      for (const [key, value] of environment) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      if (!failures.length && directory) {
        try { await rm(directory, { recursive: true, force: true }); }
        catch { failures.push('NEON_BROWSER_MANIFEST_REMOVE_NOT_CONFIRMED'); }
      }
      if (failures.length) {
        const error = new NeonBrowserFlowError(failures[0]);
        error.failures = failures; error.retainedManifest = directory; throw error;
      }
      return Object.freeze(result);
    })();
    return closed;
  }
  try {
    ({ plan: reviewedPlan, schema: reviewedSchema } = await readNeonFounderPlan(planPath));
    assert.deepEqual(reviewedPlan.history, await reviewedMigrationHistory());
    const credentials = await readDevelopmentCredentials(secretsPath);
    validateNeonBrowserTarget(reviewedPlan, credentials);
    for (const key of ['PGOPTIONS', 'PGSERVICE', 'PGSERVICEFILE', 'PGHOSTADDR', 'DATABASE_URL']) environment.set(key, process.env[key]);
    for (const key of ['PGOPTIONS', 'PGSERVICE', 'PGSERVICEFILE', 'PGHOSTADDR']) delete process.env[key];
    operator = await connectDevelopmentRole(roleNames.operator, credentials.passwords[roleNames.operator]);
    migrator = await connectDevelopmentRole(roleNames.migration, credentials.passwords[roleNames.migration]);
    check((await migrator.query("SELECT pg_try_advisory_lock(hashtextextended('jambo.neon.development.synthetic.v1',0)) AS locked")).rows[0]?.locked,
      'ANOTHER_SYNTHETIC_RUN_HOLDS_LEASE'); leased = true;
    before = await inspectNeonFounderTarget(operator, reviewedPlan, reviewedSchema);
    check(before.tableCount === 16 && Object.values(await compositionAndCounts(migrator)).every(count => count === 0),
      'EMPTY_NEON_BROWSER_BASELINE_REQUIRED'); baseline = true;
    await mkdir(path.join(root, '.local'), { recursive: true, mode: 0o700 });
    directory = await mkdtemp(path.join(root, '.local/neon-browser-'));
    await persist();
    const url = parseEnv(await readPrivateDevelopmentFile(path.join(root, 'apps/web/.env.development.local'))).DATABASE_URL;
    const target = validateLocalAppDatabaseUrl(url, credentials.passwords[roleNames.runtime]);
    process.env.DATABASE_URL = url;
    local = await createNeonApplicationAuthRuntime({ origin, plannedEmails: plan.map(person => person.email) });
    pool = local.client; pool.on('error', () => {});
    check(local.database === local.runtime.getDatabase() && local.database.$client === pool
      && globalThis.jamboFinanceDatabase === local.database, 'ORIGINAL_APPLICATION_SINGLETON_REQUIRED');
    observer = observeApplicationPool(pool, url, target, tlsProofs);
    const client = await pool.connect();
    try {
      observer.verify(client);
      const identity = (await client.query('SELECT current_user AS role,session_user AS login,current_database() AS database')).rows[0];
      check(identity.role === roleNames.runtime && identity.login === roleNames.runtime && identity.database === reviewedPlan.target.database,
        'ORIGINAL_APPLICATION_IDENTITY_REQUIRED');
    } finally { client.release(); }
    context = await local.auth.$context;
    const original = context.internalAdapter.createVerificationValue;
    context.internalAdapter.createVerificationValue = async function (...parameters) {
      const row = await original.apply(this, parameters);
      check(typeof row?.id === 'string' && typeof row.identifier === 'string', 'NATIVE_VERIFICATION_METADATA_REQUIRED');
      check(!ledger.verification.has(row.id) || ledger.verification.get(row.id) === row.identifier, 'NATIVE_VERIFICATION_METADATA_CHANGED');
      ledger.verification.set(row.id, row.identifier); await persist(); return row;
    };
    phase = 'BROWSER_READY'; await persist();
    return Object.freeze({ plan, local,
      record: (key, endpoint) => operate(async () => {
        const [request] = validateSyntheticBrowserNativeRequests([{ key, path: endpoint }]);
        const actor = plan.find(person => person.key === key); check(actor, 'PLANNED_NEON_BROWSER_ACTOR_REQUIRED');
        const probe = new Request(`${origin}/api/auth${request.path}`, { headers: { origin,
          host: new URL(origin).host, 'x-forwarded-for': actor.ip } });
        const ip = getIP(probe, context.options);
        check(ip === normalizeIP(actor.ip), 'EXACT_SYNTHETIC_LIMITER_IP_REQUIRED');
        const rateKey = createRateLimitKey(ip, normalizePathname(probe.url, new URL(context.baseURL).pathname));
        if (!reservations.has(rateKey)) reservations.set(rateKey, (async () => {
          check((await pool.query('SELECT 1 FROM public.rate_limit WHERE key=$1', [rateKey])).rowCount === 0,
            'SYNTHETIC_LIMITER_KEY_ALREADY_EXISTS');
          ledger.rateKeys.add(rateKey); await persist();
        })());
        await reservations.get(rateKey);
        return Object.freeze({ key, path: request.path, ip: actor.ip });
      }),
      register: (runtime, auth, headers) => operate(() => registerCurrent(runtime, auth, headers)),
      recordCase: id => operate(() => inspect(async () => {
        check(typeof id === 'string' && uuid.test(id), 'OWNED_NEON_BROWSER_CASE_REQUIRED');
        const row = (await migrator.query('SELECT created_by_user_id,creation_request_id FROM public.tax_filing_case WHERE id=$1', [id])).rows[0];
        check(row && row.created_by_user_id === registered.get('client')?.userId && row.creation_request_id === caseRequestId
          && (!ledger.caseIds.length || ledger.caseIds.includes(id)), 'OWNED_NEON_BROWSER_CASE_REQUIRED');
        if (!ledger.caseIds.includes(id)) ledger.caseIds.push(id); await persist();
      })),
      prepare: (runtime, auth, headers) => operate(async () => {
        ownedRuntime(runtime, auth);
        const actor = await registerCurrent(runtime, auth, headers);
        check(actor.key === 'founder-1' && registered.size === 4 && ledger.caseIds.length === 1, 'CURRENT_SYNTHETIC_FOUNDER_REQUIRED');
        preparing ??= (async () => {
          phase = 'SYNTHETIC_PREPARATION'; await persist();
          const target = await inspectProvisioningTarget(operator);
          const manifest = { version: 1, requestId: ledger.founderRequestId,
            founderUserIds: [registered.get('founder-1').userId, registered.get('founder-2').userId],
            target: { ...reviewedPlan.target, transport: 'tls', role: roleNames.operator, ...target } };
          check(['ready', 'already_provisioned'].includes((await provisionFounders(operator, manifest)).status), 'SYNTHETIC_FOUNDER_PREVIEW_REQUIRED');
          check(['provisioned', 'already_provisioned'].includes((await provisionFounders(operator, manifest, { mode: 'apply' })).status),
            'SYNTHETIC_FOUNDER_PROVISIONING_NOT_CONFIRMED');
          const binding = await runtime.resolveCurrentSession(new Headers(headers));
          check(binding.userId === actor.userId, 'CURRENT_SYNTHETIC_FOUNDER_REQUIRED');
          const staffId = registered.get('staff').userId;
          await inspect(() => drizzle({ client: migrator }).transaction(async tx => {
            for (const id of [actor.userId, staffId].sort()) await tx.execute(sql`SELECT id FROM public."user" WHERE id=${id} FOR NO KEY UPDATE`);
            await runtime.recheckCurrentSession(tx, binding); await runtime.recheckTaxFilingCaseSessionAccess(tx, binding);
            const manager = (await tx.execute(sql`SELECT status,can_handle_support,can_manage_support FROM public.staff_access
              WHERE user_id=${actor.userId} FOR UPDATE`)).rows[0];
            check(manager?.status === 'active' && manager.can_handle_support && manager.can_manage_support, 'CURRENT_SYNTHETIC_FOUNDER_REQUIRED');
            const existing = (await tx.execute(sql`SELECT status,can_handle_support,can_manage_support,revision FROM public.staff_access
              WHERE user_id=${staffId} FOR UPDATE`)).rows[0];
            if (!existing) {
              await tx.execute(sql`INSERT INTO public.staff_access(user_id,status,can_handle_support,can_manage_support)
                VALUES(${staffId},'active',true,false)`);
              await tx.execute(sql`INSERT INTO public.audit_event(actor_kind,actor_user_id,actor_session_id,subject_user_id,
                action,request_id,revision,staff_status,can_handle_support,can_manage_support)
                VALUES('user',${actor.userId},${binding.sessionId},${staffId},'staff.approved',${ledger.staffRequestId},1,'active',true,false)`);
            } else {
              const audit = (await tx.execute(sql`SELECT actor_user_id,subject_user_id,action FROM public.audit_event
                WHERE request_id=${ledger.staffRequestId}`)).rows;
              check(existing.status === 'active' && existing.can_handle_support && !existing.can_manage_support && existing.revision === 1
                && audit.length === 1 && audit[0].actor_user_id === actor.userId && audit[0].subject_user_id === staffId
                && audit[0].action === 'staff.approved', 'SYNTHETIC_STAFF_RETRY_STATE_CHANGED');
            }
            await runtime.recheckTaxFilingCaseSessionAccess(tx, binding);
          }));
          phase = 'BROWSER_PREPARED'; await persist();
        })().finally(() => { preparing = undefined; });
        return preparing;
      }),
      close,
    });
  } catch (error) {
    try { await close(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'Neon browser setup and cleanup not confirmed.', { cause: cleanup }); }
    throw error;
  }
}
