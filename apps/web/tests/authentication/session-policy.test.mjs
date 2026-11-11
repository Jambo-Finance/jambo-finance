import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { createFixture } from '../database/fixture.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(path.join(app, 'package.json'));
const typescript = require('typescript');
const { Pool } = require('pg');
const { drizzle } = require('drizzle-orm/node-postgres');
const { drizzleAdapter } = require('better-auth/adapters/drizzle');
const { betterAuth } = require('better-auth/minimal');
const { Headers, fetch: nativeFetch } = globalThis;
const origin = 'https://resource-policy-fixture.example.test';
const password = 'Synthetic-Resource-Policy-Password-92!';
const role = 'resource_policy_runtime_fixture';
const staffResource = { policy: 'staff', action: 'resource' };
const founderExport = { policy: 'staff', action: 'founder-original-export' };
const sourceNames = [
  'database/authentication', 'database/session-references', 'database/sign-in-policy',
  'database/staff-access', 'database/staff-workspace', 'database/audit-events', 'database/tax-filing-cases',
  'server/staff-session/policy-selection', 'server/staff-session/founder-evidence',
  'server/authentication/options', 'server/authentication/session-policy', 'server/authentication/account-session-policy',
  'server/authentication/current-session', 'server/authentication/session-access',
];

async function loadRuntime(pool) {
  const database = drizzle({ client: pool });
  const compiled = new Map(), loaded = new Map(), hashes = {};
  let auth;
  for (const name of sourceNames) {
    const filename = path.join(app, 'src', `${name}.ts`);
    const source = await readFile(filename, 'utf8');
    hashes[`apps/web/src/${name}.ts`] = createHash('sha256').update(source).digest('hex');
    compiled.set(filename, typescript.transpileModule(source, {
      compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2022, esModuleInterop: true },
      fileName: filename,
    }).outputText);
  }
  function load(filename) {
    if (filename === path.join(app, 'src/server/database.ts')) return { getDatabase: () => database };
    if (filename === path.join(app, 'src/server/authentication/server.ts')) return { getAuthentication: () => auth };
    if (loaded.has(filename)) return loaded.get(filename).exports;
    assert(compiled.has(filename), `Unexpected resource policy fixture import: ${filename}`);
    const entry = { exports: {} }; loaded.set(filename, entry);
    const requireSource = specifier => specifier === 'server-only' ? {}
      : specifier.startsWith('.') ? load(path.resolve(path.dirname(filename), `${specifier}.ts`)) : require(specifier);
    new Function('require', 'module', 'exports', compiled.get(filename))(requireSource, entry, entry.exports);
    return entry.exports;
  }
  const named = name => load(path.join(app, 'src', `${name}.ts`));
  const schema = named('database/authentication');
  const { authenticationOptions } = named('server/authentication/options');
  // Native credential/session handling supplies genuine signed-cookie bindings.
  // The core server hook chain is covered separately; policy tuples below are
  // explicit synthetic rows, never represented as actual MFA ceremonies.
  auth = betterAuth({
    ...authenticationOptions,
    baseURL: origin, secret: 'synthetic-resource-policy-fixture-secret-with-no-production-use-1234567890',
    database: drizzleAdapter(database, { provider: 'pg', schema, transaction: true }),
    rateLimit: { enabled: false }, logger: { disabled: true },
    emailVerification: { ...authenticationOptions.emailVerification,
      sendVerificationEmail: async () => { throw new Error('Fixture mail is forbidden'); } },
  });
  const context = await auth.$context;
  let passwordHash;
  async function signedSession(id, email) {
    const response = await auth.api.signInEmail({ headers: new Headers({ origin }), body: { email, password }, asResponse: true });
    assert.equal(response.status, 200); const result = await response.json();
    assert.equal(result.twoFactorRedirect, undefined);
    const [session] = (await pool.query('SELECT id,token,expires_at FROM session WHERE token=$1', [result.token])).rows;
    const cookie = response.headers.getSetCookie().map(entry => entry.split(';', 1)[0]).join('; ');
    return { id, email, session, headers: new Headers({ origin, host: new URL(origin).host, cookie }) };
  }
  async function person({ secondSession = false } = {}) {
    passwordHash ??= await context.password.hash(password);
    const id = randomUUID(), email = `resource-policy-${id}@example.invalid`;
    await database.insert(schema.user).values({ id, name: 'Synthetic Policy Person', email, emailVerified: true });
    await context.internalAdapter.createAccount({ userId: id, accountId: id, providerId: 'credential', password: passwordHash });
    const first = await signedSession(id, email);
    if (secondSession) first.otherSession = await signedSession(id, email);
    return first;
  }
  return { database, auth, person, hashes,
    ...named('server/staff-session/policy-selection'),
    ...named('server/authentication/current-session'),
    ...named('server/authentication/session-access') };
}

test('resource session policy uses current proof, server deadlines and the caller transaction', { timeout: 120_000 }, async t => {
  const fixture = await createFixture({ workspace: true }), owner = fixture.pool;
  let pool, runtime, complete = false, expectedCases = 0;
  const cases = [], waits = [], requests = new AsyncLocalStorage();
  t.after(async () => {
    globalThis.fetch = nativeFetch;
    try { if (pool) await pool.end(); }
    finally {
      await fixture.close(); await assert.rejects(access(fixture.directory), { code: 'ENOENT' });
      await mkdir(path.join(app, 'test-results/authentication'), { recursive: true });
      await writeFile(path.join(app, 'test-results/authentication/resource-policy-postgresql.json'), JSON.stringify({
        checkedAt: new Date().toISOString(), status: complete ? 'PASS' : 'FAIL', count: cases.length, cases,
        sourceSha256: runtime?.hashes, observedIndependentLockWaits: waits,
        fixtureStoppedAndRemoved: true, fixtureDirectory: fixture.directory,
        method: 'Saved policy/current-session modules, native signed cookies, restricted login, actual disposable PostgreSQL and observed independent lock waits. Factor proof rows are synthetic policy fixtures, not TOTP/WebAuthn ceremony evidence.',
        limits: ['No existing database, environment files, public routes, SES or Neon.',
          'Native generation binding, new-sign-in unlock and passkey ceremonies have separate endpoint tests; this suite never claims an in-place unlock.'],
      }, null, 2) + '\n');
    }
  });
  await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  await owner.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
  await owner.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  for (const table of ['user', 'session', 'account', 'two_factor', 'passkey', 'rate_limit', 'verification', 'session_reference', 'sign_in_policy']) {
    await owner.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON public."${table}" TO ${role}`);
  }
  await owner.query(`GRANT SELECT ON public.staff_access,public.staff_workspace_membership,public.audit_event TO ${role}`);
  pool = new Pool({ ...owner.options, user: role, max: 4, statement_timeout: 10_000 });
  pool.on('connect', client => {
    const realQuery = client.query;
    client.query = function (query, ...args) {
      const observation = requests.getStore();
      if (!observation) return realQuery.call(client, query, ...args);
      const details = { sql: typeof query === 'string' ? query : query?.text ?? '', processId: client.processID };
      observation.pids.add(details.processId); observation.queries.push(details);
      const callback = args.at(-1);
      const run = () => requests.exit(() => typeof callback !== 'function' ? realQuery.call(client, query, ...args)
        : new Promise((resolve, reject) => realQuery.call(client, query, ...args.slice(0, -1),
          (error, result) => error ? reject(error) : resolve(result))));
      const result = requests.exit(() => Promise.resolve().then(() => observation.query ? observation.query(details, run) : run()));
      if (typeof callback === 'function') { result.then(value => callback(null, value), callback); return; }
      return result;
    };
  });
  globalThis.fetch = () => { throw new Error('External HTTP is forbidden in resource policy fixture'); };
  runtime = await loadRuntime(pool);
  const check = (name, work) => {
    expectedCases++;
    return t.test(name, async () => { await work(); cases.push({ name, passed: true }); });
  };
  function observe(work, query) {
    const observation = { pids: new Set(), queries: [], query };
    const done = requests.run(observation, () => Promise.resolve().then(work))
      .then(value => ({ ok: true, value }), error => ({ ok: false, error }));
    return { done, ...observation };
  }
  async function waitForBlock(operation, blockerPid) {
    const end = Date.now() + 5_000;
    while (Date.now() < end) {
      for (const pid of operation.pids) if (pid !== blockerPid
        && (await owner.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked', [blockerPid, pid])).rows[0].blocked) {
        waits.push({ blockerPid, blockedPid: pid }); return pid;
      }
      await delay(10);
    }
    assert.fail('PostgreSQL did not confirm the intended independent policy lock wait');
  }
  function expectDenied(outcome, code, status = 403) {
    assert.equal(outcome.ok, false); assert.equal(outcome.error.statusCode, status); assert.equal(outcome.error.body.code, code);
  }
  async function policy(person, method = 'totp') {
    // Most existing cases deliberately exercise ordinary staff timing. Retained
    // presence is fixture data, not a claim of real staff admission.
    await owner.query(`INSERT INTO staff_access(user_id,status) VALUES($1,'suspended') ON CONFLICT(user_id) DO NOTHING`, [person.id]);
    person.authenticatorVersion ??= randomUUID(); person.recoveryVersion ??= randomUUID();
    await owner.query(`UPDATE "user" SET two_factor_enabled=true,authenticator_version=$2,recovery_codes_version=$3,
      recovery_codes_acknowledged_version=$3 WHERE id=$1`, [person.id, person.authenticatorVersion, person.recoveryVersion]);
    if ((await owner.query('SELECT id FROM two_factor WHERE user_id=$1', [person.id])).rows.length === 0) {
      await owner.query(`INSERT INTO two_factor(id,user_id,secret,backup_codes,verified)
        VALUES($1,$2,'SYNTHETIC_POLICY_SECRET','SYNTHETIC_POLICY_CODES',true)`, [randomUUID(), person.id]);
    }
    person.signInId = randomUUID(); person.revision = randomUUID();
    if (method === 'passkey') {
      person.passkeyId = randomUUID();
      await owner.query(`INSERT INTO passkey(id,user_id,public_key,credential_id,counter,device_type,backed_up)
        VALUES($1,$2,'SYNTHETIC_POLICY_PUBLIC_KEY',$3,0,'singleDevice',false)`, [person.passkeyId, person.id, randomUUID()]);
    }
    await owner.query(`UPDATE session SET factor_method=$2,factor_verified_at=clock_timestamp()-interval '30 seconds',
      factor_authenticator_version=$3,factor_recovery_codes_version=$4,factor_passkey_id=$5 WHERE id=$1`,
    [person.session.id, method, method === 'passkey' ? null : person.authenticatorVersion,
      method === 'recovery-code' ? person.recoveryVersion : null, person.passkeyId ?? null]);
    await owner.query(`INSERT INTO session_reference(token_fingerprint,native_session_id,user_id,sign_in_id,retain_until)
      VALUES($1,$2,$3,$4,$5::timestamptz+interval '8 hours 5 minutes')`,
    [createHash('sha256').update(person.session.token).digest('hex'), person.session.id, person.id, person.signInId, person.session.expires_at]);
    await owner.query(`WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS now)
      INSERT INTO sign_in_policy(sign_in_id,user_id,signed_in_at,absolute_expires_at,last_activity_at,revision)
      SELECT $1,$2,clock.now-interval '1 minute',clock.now+interval '7 hours 59 minutes',clock.now-interval '10 seconds',$3 FROM clock`,
    [person.signInId, person.id, person.revision]);
    return person;
  }
  const ready = async method => policy(await runtime.person(), method);
  async function lockedOperation(person, options = staffResource, work) {
    const binding = await runtime.resolveCurrentSession(person.headers);
    return runtime.database.transaction(async transaction => {
      await transaction.execute(require('drizzle-orm').sql`SET LOCAL lock_timeout = '5s'`);
      await transaction.execute(require('drizzle-orm').sql`SELECT id FROM "user" WHERE id=${binding.userId} FOR SHARE`);
      const status = await runtime.recheckSessionAccess(transaction, binding, options);
      return work ? work(transaction, binding, status) : status;
    }, { isolationLevel: 'read committed' });
  }
  async function times(person, { signedInAgo = 600, activityAgo = 1, absoluteAfter = 28_200, factorAgo = 30 } = {}) {
    await owner.query(`WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS now)
      UPDATE sign_in_policy SET signed_in_at=clock.now-$2*interval '1 second',
      absolute_expires_at=clock.now+$3*interval '1 second',last_activity_at=clock.now-$4*interval '1 second' FROM clock WHERE sign_in_id=$1`,
    [person.signInId, signedInAgo, absoluteAfter, activityAgo]);
    await owner.query(`UPDATE session SET factor_verified_at=clock_timestamp()-$2*interval '1 second' WHERE id=$1`, [person.session.id, factorAgo]);
  }
  async function shortenNativeSession(person) {
    const [session] = (await owner.query(`UPDATE session SET expires_at=clock_timestamp()+interval '2 seconds'
      WHERE id=$1 RETURNING expires_at`, [person.session.id])).rows;
    return session.expires_at;
  }
  async function waitForNativeExpiry(expiresAt) {
    await owner.query(`SELECT pg_sleep(GREATEST(0,
      extract(epoch FROM $1::timestamptz - clock_timestamp()) + 0.01))`, [expiresAt]);
  }
  const selectedResource = { policy: (transaction, userId) => runtime.selectApplicationSessionPolicy(transaction, userId), action: 'resource' };
  async function privileged({ founder = true, admin = true } = {}) {
    const person = await ready();
    if (founder) await owner.query(`UPDATE staff_access SET status='active',can_handle_support=true,can_manage_support=true WHERE user_id=$1`, [person.id]);
    if (admin) await owner.query(`INSERT INTO staff_workspace_membership(user_id,role,state,revision) VALUES($1,'admin','active',1)`, [person.id]);
    await owner.query(`INSERT INTO audit_event(actor_kind,subject_user_id,action,request_id,revision,staff_status,can_handle_support,can_manage_support)
      VALUES('bootstrap',$1,'staff.bootstrap',$2,1,'active',true,true)`, [person.id, randomUUID()]);
    return person;
  }

  await check('restricted policy login has no schema or role administration powers', async () => {
    const result = (await pool.query(`SELECT current_user AS name,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,
      has_schema_privilege(current_user,'public','CREATE') AS can_create FROM pg_roles WHERE rolname=current_user`)).rows[0];
    assert.deepEqual(result, { name: role, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false, can_create: false });
  });
  await check('current TOTP proof returns safe deadlines without leaking credentials', async () => {
    const person = await ready(), status = await runtime.readSessionPolicyStatus(person.headers);
    assert.equal(status.state, 'active'); assert.equal(status.reason, null); assert.equal(status.signInId, person.signInId);
    assert.deepEqual(Object.keys(status).sort(), ['absoluteExpiresAt','idleExpiresAt','policy','reason','revision','serverNow','signInId','state','warningAt'].sort());
    assert.equal(Date.parse(status.idleExpiresAt) - Date.parse(status.warningAt), 60_000);
    assert(!JSON.stringify(status).includes(person.session.token)); assert(!JSON.stringify(status).includes('SYNTHETIC_POLICY_'));
  });
  await check('caller resource checks preserve user then session locks on one transaction and never run native cleanup', async () => {
    const person = await ready(), operation = observe(() => lockedOperation(person));
    assert.equal((await operation.done).ok, true);
    const begin = operation.queries.findIndex(({sql}) => /^begin/i.test(sql));
    const commit = operation.queries.findIndex(({sql}) => /^commit/i.test(sql));
    const userLock = operation.queries.findIndex(({sql}, i) => i > begin && /from "user".*for share/i.test(sql));
    const sessionLock = operation.queries.findIndex(({sql}, i) => i > userLock && /for share of "session"/i.test(sql));
    const policyLock = operation.queries.findIndex(({sql}, i) => i > sessionLock && /for share of "sign_in_policy"/i.test(sql));
    assert(begin >= 0 && userLock > begin && sessionLock > userLock && policyLock > sessionLock && commit > policyLock);
    assert(operation.queries.slice(begin, commit + 1).every(query => query.processId === operation.queries[begin].processId));
    assert(!operation.queries.slice(begin, commit + 1).some(({sql}) => /^delete/i.test(sql)));
  });
  await check('missing or forged cookies return the fixed signed-out policy DTO', async () => {
    for (const headers of [new Headers(),new Headers({cookie:'better-auth.session_token=forged'})]) {
      const status = await runtime.readSessionPolicyStatus(headers); assert.equal(status.state,'signed-out'); assert.equal(status.reason,'SESSION_REQUIRED');
      assert.equal(status.signInId,null); assert.equal(status.serverNow,null);
    }
  });
  await check('a copied binding cannot authorize policy access', async () => {
    const person = await ready(), binding = await runtime.resolveCurrentSession(person.headers);
    const transaction = new Proxy({}, {get(){assert.fail('Forged binding must reject before database work');}});
    expectDenied(await observe(() => runtime.recheckSessionAccess(transaction,{...binding},staffResource)).done,'UNAUTHORIZED',401);
  });
  await check('missing group reference or policy cannot acquire protected access', async () => {
    for (const table of ['session_reference','sign_in_policy']) {
      const person = await ready(); await owner.query(`DELETE FROM ${table} WHERE sign_in_id=$1`,[person.signInId]);
      const status = await runtime.readSessionPolicyStatus(person.headers); assert.equal(status.reason,'SESSION_POLICY_REQUIRED');
      expectDenied(await observe(() => lockedOperation(person)).done,'SESSION_POLICY_REQUIRED');
    }
  });
  await check('unacknowledged or unverified setup stays outside protected resources', async () => {
    const person = await ready(); await owner.query('UPDATE "user" SET recovery_codes_acknowledged_version=null WHERE id=$1',[person.id]);
    assert.equal((await runtime.readSessionPolicyStatus(person.headers)).reason,'ACCOUNT_SETUP_REQUIRED');
    expectDenied(await observe(() => lockedOperation(person)).done,'ACCOUNT_SETUP_REQUIRED');
    await owner.query('UPDATE "user" SET recovery_codes_acknowledged_version=recovery_codes_version,email_verified=false WHERE id=$1',[person.id]);
    assert.equal((await runtime.readSessionPolicyStatus(person.headers)).reason,'ACCOUNT_SETUP_REQUIRED');
  });
  await check('missing proof and old authenticator generation are denied', async () => {
    const missing = await ready(); await owner.query('UPDATE session SET factor_method=null,factor_verified_at=null,factor_authenticator_version=null WHERE id=$1',[missing.session.id]);
    expectDenied(await observe(() => lockedOperation(missing)).done,'SESSION_FACTOR_REQUIRED');
    const old = await ready(); await owner.query('UPDATE "user" SET authenticator_version=$2 WHERE id=$1',[old.id,randomUUID()]);
    expectDenied(await observe(() => lockedOperation(old)).done,'SESSION_FACTOR_CHANGED');
  });
  await check('future or pre-sign-in factor evidence never establishes current assurance', async () => {
    const person = await ready();
    for (const expression of ["clock_timestamp()+interval '1 minute'","clock_timestamp()-interval '2 minutes'"]) {
      await owner.query(`UPDATE session SET factor_verified_at=${expression} WHERE id=$1`,[person.session.id]);
      expectDenied(await observe(() => lockedOperation(person)).done,'SESSION_FACTOR_CHANGED');
    }
  });
  await check('recovery sessions are restricted and replacement invalidates their exact batch proof', async () => {
    const person = await ready('recovery-code');
    assert.equal((await runtime.readSessionPolicyStatus(person.headers)).state,'recovery-restricted');
    expectDenied(await observe(() => lockedOperation(person)).done,'RECOVERY_SESSION_RESTRICTED');
    const replacement = randomUUID(); await owner.query('UPDATE "user" SET recovery_codes_version=$2,recovery_codes_acknowledged_version=$2 WHERE id=$1',[person.id,replacement]);
    expectDenied(await observe(() => lockedOperation(person)).done,'SESSION_FACTOR_CHANGED');
  });
  await check('passkey proof requires its exact currently owned credential, not another key presence', async () => {
    const person = await ready('passkey'); assert.equal((await lockedOperation(person)).state,'active');
    await owner.query(`INSERT INTO passkey(id,user_id,public_key,credential_id,counter,device_type,backed_up)
      VALUES($1,$2,'SYNTHETIC_OTHER_KEY',$3,0,'singleDevice',false)`,[randomUUID(),person.id,randomUUID()]);
    await owner.query('DELETE FROM passkey WHERE id=$1',[person.passkeyId]);
    expectDenied(await observe(() => lockedOperation(person)).done,'SESSION_FACTOR_CHANGED');
  });
  await check('four-minute warning and five-minute idle expiry use server time', async () => {
    const person = await ready(); await times(person,{activityAgo:241});
    const warning = await runtime.readSessionPolicyStatus(person.headers); assert.equal(warning.state,'warning'); assert.equal(warning.reason,null);
    assert.equal((await lockedOperation(person)).state,'warning');
    await times(person,{activityAgo:301}); const locked = await runtime.readSessionPolicyStatus(person.headers);
    assert.equal(locked.state,'locked'); assert.equal(locked.reason,'SESSION_IDLE_EXPIRED');
    expectDenied(await observe(() => lockedOperation(person)).done,'SESSION_IDLE_EXPIRED');
  });
  await check('client resource timing permits fifteen minutes with a fourteen-minute warning independently of staff timing', async () => {
    const person = await ready(), clientResource = {policy:'client',action:'resource'};
    await times(person,{activityAgo:360});
    assert.equal((await lockedOperation(person,clientResource)).state,'active');
    expectDenied(await observe(()=>lockedOperation(person)).done,'SESSION_IDLE_EXPIRED');
    await times(person,{signedInAgo:1200,activityAgo:841,absoluteAfter:27_600});
    assert.equal((await lockedOperation(person,clientResource)).state,'warning');
    await times(person,{signedInAgo:1200,activityAgo:901,absoluteAfter:27_600});
    expectDenied(await observe(()=>lockedOperation(person,clientResource)).done,'SESSION_IDLE_EXPIRED');
  });
  await check('server-selected client status and foreground activity use the fifteen-minute deadline', async () => {
    const person=await ready();await times(person,{signedInAgo:1200,activityAgo:841,absoluteAfter:27_600});
    const before=await runtime.readSessionPolicyStatus(person.headers,'client');
    assert.equal(before.policy,'client');assert.equal(before.state,'warning');
    const after=await runtime.recordSessionActivity(person.headers,{signInId:person.signInId,revision:before.revision},'client');
    assert.equal(after.policy,'client');assert.equal(after.state,'active');assert.notEqual(after.revision,before.revision);
    assert.equal(after.absoluteExpiresAt,before.absoluteExpiresAt);
    const idleDuration=Date.parse(after.idleExpiresAt)-Date.parse(after.serverNow);
    assert(idleDuration>899_000&&idleDuration<=900_000);
    const locked=await runtime.lockCurrentSignIn(person.headers,{signInId:person.signInId},'client');
    assert.equal(locked.policy,'client');assert.equal(locked.reason,'SESSION_LOCKED');
  });
  await check('current founder and independent active Workspace Admin each receive the30-minute policy across status and resources', async () => {
    for (const roles of [{ founder: true, admin: false }, { founder: false, admin: true }]) {
      const person = await privileged(roles);
      await times(person, { signedInAgo: 3600, activityAgo: 600, absoluteAfter: 25_200 });
      const status = await runtime.readSessionPolicyStatus(person.headers);
      assert.equal(status.policy, 'admin'); assert.equal(status.state, 'active');
      assert.equal((await lockedOperation(person, selectedResource)).policy, 'admin');
      const activity = (await owner.query('SELECT last_activity_at FROM sign_in_policy WHERE sign_in_id=$1', [person.signInId])).rows[0].last_activity_at;
      assert.equal(Date.parse(status.idleExpiresAt) - activity.getTime(), 1_800_000);
      assert.equal(Date.parse(status.idleExpiresAt) - Date.parse(status.warningAt), 60_000);
    }
  });
  await check('Admin warning starts at29minutes and expiry at30minutes cannot be revived by activity', async () => {
    const person = await privileged();
    await times(person, { signedInAgo: 3600, activityAgo: 1741, absoluteAfter: 25_200 });
    assert.equal((await runtime.readSessionPolicyStatus(person.headers)).state, 'warning');
    assert.equal((await lockedOperation(person, selectedResource)).state, 'warning');
    await times(person, { signedInAgo: 3600, activityAgo: 1801, absoluteAfter: 25_200 });
    const expired = await runtime.readSessionPolicyStatus(person.headers);
    assert.equal(expired.policy, 'admin'); assert.equal(expired.reason, 'SESSION_IDLE_EXPIRED');
    expectDenied(await observe(() => lockedOperation(person, selectedResource)).done, 'SESSION_IDLE_EXPIRED');
    expectDenied(await observe(() => runtime.recordSessionActivity(person.headers,
      { signInId: person.signInId, revision: person.revision })).done, 'SESSION_IDLE_EXPIRED');
  });
  await check('Admin foreground activity uses the same30-minute SQL predicate without extending absolute lifetime', async () => {
    const person = await privileged();
    await times(person, { signedInAgo: 3600, activityAgo: 1741, absoluteAfter: 25_200 });
    const before = await runtime.readSessionPolicyStatus(person.headers);
    const after = await runtime.recordSessionActivity(person.headers, { signInId: person.signInId, revision: before.revision });
    assert.equal(after.policy, 'admin'); assert.equal(after.state, 'active');
    assert.equal(after.absoluteExpiresAt, before.absoluteExpiresAt);
    const remaining = Date.parse(after.idleExpiresAt) - Date.parse(after.serverNow);
    assert(remaining > 1_799_000 && remaining <= 1_800_000);
    const locked = await runtime.lockCurrentSignIn(person.headers, { signInId: person.signInId });
    assert.equal(locked.policy, 'admin'); assert.equal(locked.reason, 'SESSION_LOCKED');
    expectDenied(await observe(() => lockedOperation(person, selectedResource)).done, 'SESSION_LOCKED');
  });
  await check('suspended case authority preserves independent active Admin timing but losing both immediately tightens to staff', async () => {
    const person = await privileged();
    await times(person, { signedInAgo: 3600, activityAgo: 600, absoluteAfter: 25_200 });
    await owner.query(`UPDATE staff_access SET status='suspended' WHERE user_id=$1`, [person.id]);
    assert.equal((await runtime.readSessionPolicyStatus(person.headers)).policy, 'admin');
    await owner.query(`UPDATE staff_workspace_membership SET state='revoked',revision=2 WHERE user_id=$1`, [person.id]);
    const tightened = await runtime.readSessionPolicyStatus(person.headers);
    assert.equal(tightened.policy, 'staff'); assert.equal(tightened.reason, 'SESSION_IDLE_EXPIRED');
    expectDenied(await observe(() => lockedOperation(person, selectedResource)).done, 'SESSION_IDLE_EXPIRED');
    expectDenied(await observe(() => runtime.recordSessionActivity(person.headers,
      { signInId: person.signInId, revision: person.revision })).done, 'SESSION_IDLE_EXPIRED');
  });
  for (const operationKind of ['status', 'activity', 'resource']) await check(`role removal winning the user-lock wait selects current staff timing for ${operationKind}`, async () => {
    const person = await privileged(), gate = await owner.connect(); let operation;
    await times(person, { signedInAgo: 3600, activityAgo: 600, absoluteAfter: 25_200 });
    try {
      await gate.query('BEGIN'); await gate.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [person.id]);
      operation = observe(() => operationKind === 'status' ? runtime.readSessionPolicyStatus(person.headers)
        : operationKind === 'activity' ? runtime.recordAccountSessionActivity(person.headers, { signInId: person.signInId, revision: person.revision })
          : lockedOperation(person, selectedResource));
      await waitForBlock(operation, gate.processID);
      await gate.query(`UPDATE staff_access SET status='suspended' WHERE user_id=$1`, [person.id]);
      await gate.query(`UPDATE staff_workspace_membership SET state='revoked',revision=2 WHERE user_id=$1`, [person.id]);
      await gate.query('COMMIT');
      const result = await operation.done;
      if (operationKind === 'status') {
        assert.equal(result.ok, true); assert.equal(result.value.policy, 'staff'); assert.equal(result.value.reason, 'SESSION_IDLE_EXPIRED');
      } else expectDenied(result, 'SESSION_IDLE_EXPIRED');
    } finally { await gate.query('ROLLBACK'); gate.release(); await operation?.done; }
  });
  await check('Admin idle policy preserves five-minute founder-export assurance and the eight-hour maximum', async () => {
    const person = await privileged();
    await times(person, { signedInAgo: 3600, activityAgo: 600, absoluteAfter: 25_200, factorAgo: 301 });
    assert.equal((await lockedOperation(person, selectedResource)).state, 'active');
    expectDenied(await observe(() => lockedOperation(person,
      { ...selectedResource, action: 'founder-original-export' })).done, 'STEP_UP_REQUIRED');
    await times(person, { signedInAgo: 28_801, activityAgo: 2, absoluteAfter: -1 });
    const expired = await runtime.readSessionPolicyStatus(person.headers);
    assert.equal(expired.policy, 'admin'); assert.equal(expired.reason, 'SESSION_ABSOLUTE_EXPIRED');
  });
  await check('status polling never changes activity, revision or absolute lifetime', async () => {
    const person = await ready();
    const read = async () => (await owner.query('SELECT * FROM sign_in_policy WHERE sign_in_id=$1',[person.signInId])).rows[0];
    const before = await read(); await runtime.readSessionPolicyStatus(person.headers); await runtime.readSessionPolicyStatus(person.headers);
    assert.deepEqual(await read(),before);
  });
  await check('explicit foreground activity uses current revision and cannot extend absolute lifetime', async () => {
    const person = await ready(); await times(person,{activityAgo:245});
    const before = await runtime.readSessionPolicyStatus(person.headers);
    const activity = observe(() => runtime.recordSessionActivity(
      person.headers, { signInId: person.signInId, revision: before.revision },
    ));
    const result = await activity.done;
    if (!result.ok) throw result.error;
    const after = result.value;
    const statements = activity.queries.map(({ sql }) => sql);
    const update = statements.findIndex(sql => /UPDATE "sign_in_policy"\s+SET last_activity_at/i.test(sql));
    const completion = statements.slice(update + 1, -1);
    assert(update > 0);
    assert.match(statements.at(-1), /^commit/i);
    assert.equal(statements.filter(sql => /for share of "session"/i.test(sql)).length, 1);
    assert.equal(completion.length, 2);
    assert.match(completion[0], /for share of "sign_in_policy"/i);
    assert.match(completion[1], /session_clock\.checked_at/i);
    assert.equal(after.state,'active'); assert.notEqual(after.revision,before.revision); assert.equal(after.absoluteExpiresAt,before.absoluteExpiresAt);
    assert(Date.parse(after.idleExpiresAt)>Date.parse(before.idleExpiresAt));
    expectDenied(await observe(() => runtime.recordSessionActivity(person.headers,{signInId:person.signInId,revision:before.revision})).done,'SESSION_POLICY_CHANGED',409);
    expectDenied(await observe(() => runtime.recordSessionActivity(person.headers,{signInId:randomUUID(),revision:after.revision})).done,'SESSION_POLICY_CHANGED',409);
  });
  await check('native expiry during an observed activity UPDATE wait rolls back the timestamp and revision', async () => {
    const person = await ready();
    const gate = await owner.connect();
    const readPolicy = async () => (await owner.query(
      'SELECT last_activity_at, revision FROM sign_in_policy WHERE sign_in_id=$1', [person.signInId],
    )).rows[0];
    let operation;
    try {
      await owner.query(`CREATE FUNCTION hold_activity_update() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(48121, 91); RETURN NEW; END; $$`);
      await owner.query(`CREATE TRIGGER hold_activity_update BEFORE UPDATE ON sign_in_policy
        FOR EACH ROW EXECUTE FUNCTION hold_activity_update()`);
      await gate.query('BEGIN');
      await gate.query('SELECT pg_advisory_xact_lock(48121, 91)');
      const before = await readPolicy();
      const expiresAt = await shortenNativeSession(person);
      operation = observe(() => runtime.recordAccountSessionActivity(
        person.headers, { signInId: person.signInId, revision: before.revision },
      ));
      await waitForBlock(operation, gate.processID);
      await waitForNativeExpiry(expiresAt);
      await gate.query('COMMIT');
      expectDenied(await operation.done, 'UNAUTHORIZED', 401);
      assert.deepEqual(await readPolicy(), before);
    } finally {
      await gate.query('ROLLBACK');
      gate.release();
      await operation?.done;
      await owner.query('DROP TRIGGER IF EXISTS hold_activity_update ON sign_in_policy');
      await owner.query('DROP FUNCTION IF EXISTS hold_activity_update()');
    }
  });
  await check('two account heartbeats with one revision serialize on the sign-in policy', async () => {
    const person = await ready();
    const input = { signInId: person.signInId, revision: person.revision };
    const writeHeld = Promise.withResolvers();
    const release = Promise.withResolvers();
    const first = observe(() => runtime.recordAccountSessionActivity(person.headers, input), async ({ sql, processId }, run) => {
      const result = await run();
      if (/UPDATE "sign_in_policy"\s+SET last_activity_at/i.test(sql)) {
        writeHeld.resolve(processId);
        await release.promise;
      }
      return result;
    });
    let second;
    try {
      const writerPid = await Promise.race([
        writeHeld.promise,
        first.done.then(result => { throw result.ok ? new Error('Heartbeat did not write activity.') : result.error; }),
      ]);
      second = observe(() => runtime.recordAccountSessionActivity(person.headers, input));
      await waitForBlock(second, writerPid);
      assert(second.queries.some(({ sql }) => /from "user".*for share/i.test(sql)));
      assert.match(second.queries.at(-1).sql, /for no key update of "sign_in_policy"/i);
      release.resolve();
      const committed = await first.done;
      if (!committed.ok) throw committed.error;
      expectDenied(await second.done, 'SESSION_POLICY_CHANGED', 409);
      const { rows: [policy] } = await owner.query('SELECT revision FROM sign_in_policy WHERE sign_in_id=$1', [person.signInId]);
      assert.equal(policy.revision, committed.value.revision);
      assert.notEqual(policy.revision, input.revision);
    } finally {
      release.resolve();
      await first.done;
      await second?.done;
    }
  });
  await check('activity cannot revive an idle-expired or explicitly locked group', async () => {
    const person = await ready(); await times(person,{activityAgo:301});
    expectDenied(await observe(() => runtime.recordSessionActivity(person.headers,{signInId:person.signInId,revision:person.revision})).done,'SESSION_IDLE_EXPIRED');
    const status = await runtime.lockCurrentSignIn(person.headers,{signInId:person.signInId}); assert.equal(status.reason,'SESSION_LOCKED');
    await times(person,{activityAgo:0});
    expectDenied(await observe(() => runtime.recordSessionActivity(person.headers,{signInId:person.signInId,revision:status.revision})).done,'SESSION_LOCKED');
  });
  await check('lock now persists across status reads and rejects a foreign group', async () => {
    const person = await ready();
    expectDenied(await observe(() => runtime.lockCurrentSignIn(person.headers,{signInId:randomUUID()})).done,'SESSION_POLICY_CHANGED',409);
    const locked = await runtime.lockCurrentSignIn(person.headers,{signInId:person.signInId}); assert.equal(locked.state,'locked'); assert.equal(locked.reason,'SESSION_LOCKED');
    assert.equal((await runtime.readSessionPolicyStatus(person.headers)).reason,'SESSION_LOCKED');
    expectDenied(await observe(() => lockedOperation(person)).done,'SESSION_LOCKED');
  });
  await check('a separately established strong group cannot unlock the prior locked group', async () => {
    const person = await runtime.person({secondSession:true}); await policy(person);
    const other = {...person.otherSession,authenticatorVersion:person.authenticatorVersion,recoveryVersion:person.recoveryVersion}; await policy(other);
    await runtime.lockCurrentSignIn(person.headers,{signInId:person.signInId});
    assert.equal((await runtime.readSessionPolicyStatus(other.headers)).state,'active');
    assert.equal((await runtime.readSessionPolicyStatus(person.headers)).reason,'SESSION_LOCKED');
  });
  await check('eight-hour policy expiry defeats a still-live native cookie and recent activity', async () => {
    const person = await ready(); await times(person,{signedInAgo:28_801,activityAgo:2,absoluteAfter:-1,factorAgo:5});
    assert(new Date(person.session.expires_at)>new Date());
    assert.equal((await runtime.readSessionPolicyStatus(person.headers)).reason,'SESSION_ABSOLUTE_EXPIRED');
    expectDenied(await observe(() => lockedOperation(person)).done,'SESSION_ABSOLUTE_EXPIRED');
  });
  await check('Lock now on a shorter expired policy returns expiry without an invalid lock write or unavailable response', async () => {
    const person=await ready();await times(person,{signedInAgo:600,activityAgo:2,absoluteAfter:-1,factorAgo:5});
    const read=async()=>(await owner.query('SELECT * FROM sign_in_policy WHERE sign_in_id=$1',[person.signInId])).rows[0];
    const before=await read();assert.equal(before.locked_at,null);
    const result=await runtime.lockCurrentSignIn(person.headers,{signInId:person.signInId});
    assert.equal(result.state,'reauthentication-required');assert.equal(result.reason,'SESSION_ABSOLUTE_EXPIRED');
    assert.deepEqual(await read(),before);
  });
  await check('founder export freshness is action-specific rather than a five-minute ordinary-access limit', async () => {
    for (const method of ['totp','passkey']) {
      const person = await ready(method); await times(person,{factorAgo:301});
      assert.equal((await lockedOperation(person)).state,'active');
      expectDenied(await observe(() => lockedOperation(person,founderExport)).done,'STEP_UP_REQUIRED');
      await times(person,{factorAgo:299}); assert.equal((await lockedOperation(person,founderExport)).reason,null);
    }
  });
  await check('policy database failures return a fixed unavailable DTO without SQL or credential details', async () => {
    const person = await ready(); await owner.query(`REVOKE SELECT ON sign_in_policy FROM ${role}`);
    try {
      const status = await runtime.readSessionPolicyStatus(person.headers); assert.equal(status.state,'unavailable'); assert.equal(status.reason,'SESSION_POLICY_UNAVAILABLE');
      assert.equal(status.signInId,null); assert(!JSON.stringify(status).includes(person.session.token));
    } finally {await owner.query(`GRANT SELECT ON sign_in_policy TO ${role}`);}
  });

  for (const deadline of ['idle','absolute']) {
    await check(`${deadline} expiry during an observed user-lock wait is rejected after the wait`, async () => {
      const person = await ready(), gate = await owner.connect(); let operation;
      if (deadline==='idle') await times(person,{activityAgo:299.4});
      else await times(person,{signedInAgo:28_799,activityAgo:1,absoluteAfter:0.6,factorAgo:2});
      try {
        await gate.query('BEGIN'); await gate.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE',[person.id]);
        operation=observe(()=>lockedOperation(person)); await waitForBlock(operation,gate.processID); await delay(750); await gate.query('COMMIT');
        expectDenied(await operation.done,deadline==='idle'?'SESSION_IDLE_EXPIRED':'SESSION_ABSOLUTE_EXPIRED');
      } finally {await gate.query('ROLLBACK');gate.release();await operation?.done;}
    });
  }
  await check('native expiry while waiting for the exact passkey proof row denies resource access', async () => {
    const person = await ready('passkey');
    const gate = await owner.connect();
    let operation;
    try {
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM passkey WHERE id=$1 FOR UPDATE', [person.passkeyId]);
      const expiresAt = await shortenNativeSession(person);
      operation = observe(() => lockedOperation(person));
      await waitForBlock(operation, gate.processID);
      await waitForNativeExpiry(expiresAt);
      await gate.query('COMMIT');
      expectDenied(await operation.done, 'UNAUTHORIZED', 401);
    } finally {
      await gate.query('ROLLBACK');
      gate.release();
      await operation?.done;
    }
  });
  await check('idle expiry after domain-lock waiting is rechecked before a protected write', async () => {
    const person=await ready(),gate=await owner.connect();let operation;
    const marker=randomUUID();await owner.query('INSERT INTO rate_limit(id,key,count,last_request) VALUES($1,$1,0,0)',[marker]);
    await times(person,{activityAgo:299.3});
    try {
      await gate.query('BEGIN');await gate.query('SELECT id FROM rate_limit WHERE id=$1 FOR UPDATE',[marker]);
      operation=observe(()=>lockedOperation(person,staffResource,async(transaction,binding)=>{
        const {sql}=require('drizzle-orm');await transaction.execute(sql`SELECT id FROM rate_limit WHERE id=${marker} FOR UPDATE`);
        await runtime.recheckSessionAccess(transaction,binding,staffResource);
        await transaction.execute(sql`UPDATE rate_limit SET count=count+1 WHERE id=${marker}`);
      }));
      await waitForBlock(operation,gate.processID);await delay(850);await gate.query('COMMIT');
      expectDenied(await operation.done,'SESSION_IDLE_EXPIRED');assert.equal((await owner.query('SELECT count FROM rate_limit WHERE id=$1',[marker])).rows[0].count,0);
    } finally {await gate.query('ROLLBACK');gate.release();await operation?.done;}
  });
  await check('founder export freshness crossing during a domain wait rejects the protected write', async () => {
    const person=await ready(),gate=await owner.connect();let operation;
    const marker=randomUUID();await owner.query('INSERT INTO rate_limit(id,key,count,last_request) VALUES($1,$1,0,0)',[marker]);
    await times(person,{factorAgo:299.3});
    try {
      await gate.query('BEGIN');await gate.query('SELECT id FROM rate_limit WHERE id=$1 FOR UPDATE',[marker]);
      operation=observe(()=>lockedOperation(person,founderExport,async(transaction,binding)=>{
        const {sql}=require('drizzle-orm');await transaction.execute(sql`SELECT id FROM rate_limit WHERE id=${marker} FOR UPDATE`);
        await runtime.recheckSessionAccess(transaction,binding,founderExport);
        await transaction.execute(sql`UPDATE rate_limit SET count=count+1 WHERE id=${marker}`);
      }));
      await waitForBlock(operation,gate.processID);await delay(850);await gate.query('COMMIT');
      expectDenied(await operation.done,'STEP_UP_REQUIRED');assert.equal((await owner.query('SELECT count FROM rate_limit WHERE id=$1',[marker])).rows[0].count,0);
    } finally {await gate.query('ROLLBACK');gate.release();await operation?.done;}
  });
  await check('native revocation after initial resolution defeats a resource operation waiting on the user', async () => {
    const person=await ready(),gate=await owner.connect();let operation;
    try {
      await gate.query('BEGIN');await gate.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE',[person.id]);
      operation=observe(()=>lockedOperation(person));await waitForBlock(operation,gate.processID);
      assert.equal((await runtime.auth.api.signOut({headers:person.headers,body:{},asResponse:true})).status,200);
      await gate.query('COMMIT');expectDenied(await operation.done,'UNAUTHORIZED',401);
    } finally {await gate.query('ROLLBACK');gate.release();await operation?.done;}
  });
  await check('lock queued first wins over a later resource write without committing its marker', async () => {
    const person=await ready(),gate=await owner.connect();let locking,operation;
    const marker=randomUUID();await owner.query('INSERT INTO rate_limit(id,key,count,last_request) VALUES($1,$1,0,0)',[marker]);
    try {
      await gate.query('BEGIN');await gate.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE',[person.id]);
      locking=observe(()=>runtime.lockCurrentSignIn(person.headers,{signInId:person.signInId}));
      const lockingPid=await waitForBlock(locking,gate.processID);
      operation=observe(()=>lockedOperation(person,staffResource,async transaction=>{
        const {sql}=require('drizzle-orm');await transaction.execute(sql`UPDATE rate_limit SET count=count+1 WHERE id=${marker}`);
      }));
      await waitForBlock(operation,lockingPid);await gate.query('COMMIT');
      assert.equal((await locking.done).value.reason,'SESSION_LOCKED');expectDenied(await operation.done,'SESSION_LOCKED');
      assert.equal((await owner.query('SELECT count FROM rate_limit WHERE id=$1',[marker])).rows[0].count,0);
    } finally {await gate.query('ROLLBACK');gate.release();await locking?.done;await operation?.done;}
  });
  await check('resource write already holding policy locks commits before a later lock and later requests are denied', async () => {
    const person=await ready();let release,reached;
    const barrier=new Promise(resolve=>{release=resolve;}),held=new Promise(resolve=>{reached=resolve;});
    const marker=randomUUID();await owner.query('INSERT INTO rate_limit(id,key,count,last_request) VALUES($1,$1,0,0)',[marker]);
    const operation=observe(()=>lockedOperation(person,staffResource,async(transaction,binding)=>{
      reached();await barrier;await runtime.recheckSessionAccess(transaction,binding,staffResource);
      const {sql}=require('drizzle-orm');await transaction.execute(sql`UPDATE rate_limit SET count=count+1 WHERE id=${marker}`);
    }));
    await held;
    const locking=observe(()=>runtime.lockCurrentSignIn(person.headers,{signInId:person.signInId}));
    try {
      const operationPid=[...operation.pids].at(-1);await waitForBlock(locking,operationPid);release();
      assert.equal((await operation.done).ok,true);assert.equal((await locking.done).value.reason,'SESSION_LOCKED');
      assert.equal((await owner.query('SELECT count FROM rate_limit WHERE id=$1',[marker])).rows[0].count,1);
      expectDenied(await observe(()=>lockedOperation(person)).done,'SESSION_LOCKED');
    } finally {release();await operation.done;await locking.done;}
  });
  assert.equal(cases.length,expectedCases);complete=true;
});
