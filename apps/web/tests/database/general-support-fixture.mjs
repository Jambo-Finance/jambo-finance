import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { createFixture, taxFilingCaseTables } from './fixture.mjs';

const appDirectory = fileURLToPath(new URL('../../', import.meta.url));
const appRequire = createRequire(path.join(appDirectory, 'package.json'));
const typescript = appRequire('typescript');
const { generateDrizzleJson, generateMigration } = appRequire('drizzle-kit/api');
const baselineSchemaNames = [
  'authentication', 'session-references', 'sign-in-policy', 'staff-access',
  'tax-filing-cases', 'tax-filing-case-messages', 'audit-events',
  'staff-workspace', 'tax-filing-case-intake',
];
const schemaNames = [...baselineSchemaNames, 'general-support'];

export const generalSupportTables = [
  'general_support_staff_access', 'general_support_ticket',
  'general_support_message', 'general_support_event',
];

// Compile only the named repository schema sources. No application startup,
// environment file, saved migration or connection string is read by this loader.
async function schemaSnapshots() {
  const compiled = new Map();
  for (const name of schemaNames) {
    const filename = path.join(appDirectory, 'src/database', `${name}.ts`);
    compiled.set(filename, typescript.transpileModule(await readFile(filename, 'utf8'), {
      compilerOptions: {
        module: typescript.ModuleKind.CommonJS,
        target: typescript.ScriptTarget.ES2022,
      },
      fileName: filename,
    }).outputText);
  }
  const modules = new Map();
  function load(filename) {
    if (modules.has(filename)) return modules.get(filename).exports;
    assert.ok(compiled.has(filename), `Unexpected general-support schema import: ${filename}`);
    const entry = { exports: {} };
    modules.set(filename, entry);
    const requireSchema = (specifier) => specifier.startsWith('.')
      ? load(path.resolve(path.dirname(filename), `${specifier}.ts`))
      : appRequire(specifier);
    // Only these trusted repository modules are executed, never uploaded text.
    const execute = new Function('require', 'module', 'exports', compiled.get(filename));
    execute(requireSchema, entry, entry.exports);
    return entry.exports;
  }
  const exportsFor = (names) => Object.assign({}, ...names.map((name) =>
    load(path.join(appDirectory, 'src/database', `${name}.ts`))));
  const baselineSnapshot = generateDrizzleJson(exportsFor(baselineSchemaNames));
  const snapshot = generateDrizzleJson(exportsFor(schemaNames));
  const tableNames = (value) => Object.keys(value.tables).map((name) => name.replace(/^public\./, ''));
  const baselineTables = tableNames(baselineSnapshot);
  const tables = tableNames(snapshot);
  assert.equal(baselineTables.length, 21, 'Preserve the registered 0010 Auth/Workspace/intake baseline');
  for (const table of taxFilingCaseTables) assert.ok(baselineTables.includes(table));
  assert.equal(tables.length, 25, 'Add exactly four general-support tables');
  assert.deepEqual(tables.filter((name) => name.startsWith('general_support_')).sort(),
    [...generalSupportTables].sort());
  for (const table of baselineTables) {
    assert.ok(tables.includes(table), `Retain baseline table ${table}`);
    assert.deepEqual(snapshot.tables[`public.${table}`], baselineSnapshot.tables[`public.${table}`],
      `General-support composition must not change baseline table ${table}`);
  }
  return { baselineSnapshot, snapshot };
}

function assertFreshDdl(statements) {
  assert.ok(statements.length > 0);
  for (const statement of statements) {
    assert.match(statement, /^\s*(CREATE TABLE|CREATE (UNIQUE )?INDEX|ALTER TABLE)/);
    assert.doesNotMatch(statement, /^\s*(DROP|TRUNCATE|DELETE|UPDATE|INSERT)\b/i);
  }
  return statements;
}

export async function currentGeneralSupportSchemaSnapshot() {
  return (await schemaSnapshots()).snapshot;
}

export async function generalSupportSchemaSql() {
  const { snapshot } = await schemaSnapshots();
  return assertFreshDdl(await generateMigration(generateDrizzleJson({}), snapshot));
}

export async function createGeneralSupportFixture() {
  const { baselineSnapshot, snapshot } = await schemaSnapshots();
  // These are fresh-fixture DDL statements in memory, not saved migrations or
  // permission to upgrade an existing database. The lifecycle verifies its owned
  // Unix-socket cluster before this helper executes the first statement.
  const statements = assertFreshDdl(await generateMigration(generateDrizzleJson({}), snapshot));
  const newSchemaStatements = assertFreshDdl(await generateMigration(baselineSnapshot, snapshot));
  const fixture = await createFixture({ schema: 'empty' });
  try {
    for (const statement of statements) await fixture.pool.query(statement);
    const claims = await readFile(path.join(appDirectory, 'migrations/0016_general_support_claim_requests.sql'), 'utf8');
    for (const statement of claims.split('--> statement-breakpoint').filter(part => part.trim())) await fixture.pool.query(statement);
    return { ...fixture, snapshot, statements, newSchemaStatements,
      statementCount: statements.length };
  } catch (error) {
    try { await fixture.close(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'General-support fixture setup and cleanup failed', { cause: cleanupError });
    }
    throw error;
  }
}

// Use real native sign-ins for a saved code session and an open password
// challenge. Only delivery to fictional registered addresses is substituted.
export async function exerciseSelfServiceRecovery(t) {
  const { Pool } = appRequire('pg');
  const { createOTP } = appRequire('@better-auth/utils/otp');
  const { base32 } = appRequire('@better-auth/utils/base32');
  const { createGeneralSupportRuntime } = await import('./general-support-runtime.mjs');
  const { buildNeonRuntimeGrantStatements } = await import('../../scripts/neon-runtime-profile.mjs');
  const { buildGeneralSupportGrantStatements } = await import('../../scripts/general-support-permissions.mjs');
  const fixture = await createGeneralSupportFixture(), owner = fixture.pool;
  let pool, runtime;
  t.after(async () => {
    runtime?.close();
    try { await pool?.end(); } finally { await fixture.close(); }
  });
  const role = 'fixture_support_recovery';
  await owner.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
  await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
  for (const statement of [...buildNeonRuntimeGrantStatements(role, {
    staffWorkspace: true, pendingSetupCancellation: true, passwordReset: true,
  }),
    ...buildGeneralSupportGrantStatements(role)]) await owner.query(statement);
  pool = new Pool({ ...owner.options, user: role, max: 4 });
  const deliveries = [];
  runtime = await createGeneralSupportRuntime(pool, { fixtureOwnerPool: owner,
    async captureSelfRecoveryEmail(message) { deliveries.push(message); },
  });
  // Each fictional client has one stable loopback address. Native enrollment
  // uses the fixture's own loopback address and the same database limits.
  const initialEnrollment = { ...await runtime.prepareBrowserSignIn(await runtime.seed()), address: '127.0.0.2' };
  assert.ok(initialEnrollment.backupCodes?.length >= 2);
  const { Headers, Request } = globalThis;
  const origin = runtime.caseRequestOrigin, auth = runtime.recoveryFixture.getAuthentication();
  const proxy = address => ({ 'x-forwarded-host': new URL(origin).host, 'x-forwarded-proto': 'https',
    'x-forwarded-port': '443', 'x-forwarded-for': address, 'x-real-ip': address });
  async function onboarding(headers, input, action = 'recover-authenticator') {
    const request = new Request(origin + '/api/onboarding/' + action, {
      method: 'POST', headers, body: JSON.stringify(input),
    });
    const admitted = runtime.recoveryFixture.admitAuthenticationRequest(request, 'onboarding');
    assert.ok(admitted);
    const response = await runtime.recoveryFixture.handleAccountSetupRequest(admitted, { origin });
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    if (!response.ok) throw Object.assign(new Error('Onboarding returned ' + response.status), { statusCode: response.status });
    return response.json();
  }
  async function signIn(client, code, method = 'verify-backup-code') {
    const jar = new Map();
    const headers = () => new Headers({ origin, host: new URL(origin).host, 'sec-fetch-site': 'same-origin',
      'content-type': 'application/json', ...proxy(client.address),
      cookie: [...jar].map(([key, value]) => key + '=' + value).join('; ') });
    async function post(endpoint, body) {
      const admitted = runtime.recoveryFixture.admitAuthenticationRequest(new Request(origin + '/api/auth/' + endpoint,
        { method: 'POST', headers: headers(), body: JSON.stringify(body) }), 'native');
      assert.ok(admitted);
      const response = await auth.handler(admitted);
      await runtime.recoveryFixture.settle();
      assert.equal(response.status, 200, 'Native fixture ' + endpoint);
      for (const cookie of response.headers.getSetCookie()) {
        const [pair] = cookie.split(';'), separator = pair.indexOf('=');
        const name = pair.slice(0, separator), value = pair.slice(separator + 1);
        if (value && !/max-age=0/i.test(cookie)) jar.set(name, value);
        else jar.delete(name);
      }
      return response.json();
    }
    const challenge = await post('sign-in/email', { email: client.email, password: client.password });
    assert.equal(challenge.twoFactorRedirect, true);
    if (code === undefined) {
      assert.equal((await runtime.readSessionPolicyStatus(headers())).state, 'signed-out');
      return { headers: headers() };
    }
    await post('two-factor/' + method, { code });
    const binding = await runtime.resolveCurrentSession(headers());
    assert.equal(binding.userId, client.person.userId);
    return { ...binding, headers: headers(), post };
  }
  const denied = work => assert.rejects(work, error => error.statusCode === 403);
  const passwordStep = (person, fields = {}) => onboarding(person.headers,
    { action: 'send', mode: 'original-password', locale: 'en', ...fields });
  async function passwordPredatesSignIn(client) {
    const { rows } = await pool.query(`SELECT isfinite(created_at) AND isfinite(updated_at)
      AND created_at <= updated_at AND updated_at < (
        SELECT min(signed_in_at) FROM sign_in_policy WHERE user_id=$1
      ) AS prior FROM account WHERE user_id=$1 AND provider_id='credential'`, [client.person.userId]);
    assert.equal(rows.length, 1);
    return rows[0].prior;
  }
  const viewer = person => ({ userId: person.userId, sessionId: person.sessionId });
  const act = (person, fields = {}) => onboarding(person.headers,
    { action: 'send', expectedViewer: viewer(person), locale: 'sw', ...fields });
  await denied(() => act(initialEnrollment.person));
  // The password reset and the Support inbox are the same source of proof.
  // Recover with a code retained from enrollment, never a new credential
  // written by the fixture or a code issued after losing access.
  const enrolled = await resetByMail(initialEnrollment);
  await assert.rejects(() => act(enrolled.person), error => error.statusCode === 401);
  assert.equal(deliveries.length, 0);
  const stored = async (client = enrolled) => (await owner.query(`SELECT authenticator_version, recovery_codes_version,
    recovery_codes_acknowledged_version, two_factor_enabled,
    (SELECT count(*)::int FROM session WHERE user_id=$1) AS sessions,
    (SELECT count(*)::int FROM session_reference WHERE user_id=$1) AS refs,
    (SELECT count(*)::int FROM general_support_ticket) AS tickets FROM "user" WHERE id=$1`, [client.person.userId])).rows[0];
  const actor = await signIn(enrolled, enrolled.backupCodes[0]), other = await signIn(enrolled, enrolled.backupCodes[1]);
  assert.notEqual(actor.sessionId, other.sessionId);
  const before = await stored();
  const services = runtime.createGeneralSupportServices();
  async function restricted(person) {
    const status = await runtime.readSessionPolicyStatus(person.headers);
    assert.equal(status.state, 'recovery-restricted');
    await assert.rejects(() => services.listOwnTickets(person.headers, {}),
      error => error.body?.code === 'RECOVERY_SESSION_RESTRICTED');
  }
  await restricted(actor);
  await restricted(other);
  await denied(() => act(actor, { expectedViewer: viewer(other) }));
  assert.equal(deliveries.length, 0);
  const sent = await act(actor);
  assert.equal(sent.state, 'sent');
  assert.ok(Date.parse(sent.resendAt) < Date.parse(sent.expiresAt));
  await assert.rejects(() => act(actor), error => error.statusCode === 429);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].kind, 'code');
  assert.equal(deliveries[0].locale, 'sw');
  assert.equal(deliveries[0].email, enrolled.email);
  assert.match(deliveries[0].code, /^\d{6}$/);
  const begin = { action: 'begin', challengeId: sent.challengeId, password: enrolled.password, emailCode: deliveries[0].code };
  const wrong = begin.emailCode === '000000' ? '000001' : '000000';
  assert.equal((await act(other, begin)).state, 'expired');
  assert.equal((await act(actor, { ...begin, emailCode: wrong })).state, 'incorrect');
  assert.equal((await act(actor, { ...begin, password: 'synthetic-incorrect' })).state, 'incorrect');
  const setup = await act(actor, begin);
  assert.equal(setup.state, 'setup');
  assert.equal(setup.expiresAt, sent.expiresAt);
  await restricted(actor);
  const seed = new URL(setup.totpURI).searchParams.get('secret');
  const otp = createOTP(base32.decode(seed), runtime.recoveryFixture.authenticatorOptions.totpOptions);
  const confirm = { action: 'confirm', challengeId: sent.challengeId, attemptId: setup.attemptId, code: await otp.totp() };
  assert.equal((await act(actor, { ...confirm, attemptId: randomUUID() })).state, 'expired');
  assert.equal((await act(actor, begin)).state, 'expired');
  assert.deepEqual(await stored(), before);
  assert.equal((await act(actor, confirm)).state, 'completed');
  assert.equal(deliveries.length, 2);
  assert.deepEqual(deliveries[1], { kind: 'completed', locale: 'sw', email: enrolled.email });
  const after = await stored();
  assert.notEqual(after.authenticator_version, before.authenticator_version);
  assert.notEqual(after.recovery_codes_version, before.recovery_codes_version);
  assert.equal(after.recovery_codes_acknowledged_version, null);
  assert.equal(after.two_factor_enabled, true);
  assert.equal(after.sessions, 0);
  assert.equal(after.refs, before.refs);
  assert.equal(after.tickets, 0);
  await assert.rejects(() => act(actor, confirm), error => [401, 403].includes(error.statusCode));
  assert.equal(deliveries.length, 2);
  // The reset challenge and two concurrent recovery sessions use all three
  // sign-ins in Better Auth's ten-second window. Keep the same client and
  // generate the new app's code only after that window closes.
  await wait(10_100);
  const restored = await signIn(enrolled, await otp.totp(), 'verify-totp');
  const status = await runtime.readSessionPolicyStatus(restored.headers);
  assert.equal(status.state, 'setup-required');
  await finishSetup(enrolled, restored, after);

  // A different client has the original password and inbox but no saved
  // code. Its native password challenge must remain signed out throughout.
  const original = { ...await runtime.prepareBrowserSignIn(await runtime.seed()), address: '127.0.0.3' };
  assert.equal(await passwordPredatesSignIn(original), true);
  const pending = await signIn(original);
  const external = new Headers(pending.headers);
  external.set('origin', 'https://unrelated.example.test');
  assert.equal(runtime.recoveryFixture.admitAuthenticationRequest(new Request(origin + '/api/onboarding/recover-authenticator',
    { method: 'POST', headers: external, body: '{}' }), 'onboarding'), undefined);
  await assert.rejects(() => passwordStep(pending, { expectedViewer: viewer(other) }), error => error.statusCode === 400);
  await assert.rejects(() => passwordStep(pending, { email: original.email }), error => error.statusCode === 400);
  const missingProxy = new Headers(pending.headers);
  missingProxy.delete('x-real-ip');
  for (const [path, headers] of [['recover-authenticator', missingProxy], ['recover-authenticator?extra=1', pending.headers]]) {
    const request = new Request(origin + '/api/onboarding/' + path, { method: 'POST', headers, body: '{}' });
    assert.equal(runtime.recoveryFixture.admitAuthenticationRequest(request, 'onboarding'), undefined);
  }
  const initial = await stored(original);
  const challenge = await passwordStep(pending);
  assert.equal(challenge.state, 'sent');
  assert.equal(deliveries.length, 3);
  assert.equal(deliveries[2].kind, 'code');
  assert.equal(deliveries[2].locale, 'en');
  assert.equal(deliveries[2].email, original.email);
  assert.match(deliveries[2].code, /^\d{6}$/);
  const start = { action: 'begin', challengeId: challenge.challengeId,
    emailCode: deliveries[2].code, password: original.password };
  assert.equal((await passwordStep(pending, { ...start, password: 'synthetic-incorrect' })).state, 'incorrect');
  const fresh = await passwordStep(pending, start);
  assert.equal(fresh.state, 'setup');
  assert.equal(fresh.expiresAt, challenge.expiresAt);
  assert.equal((await runtime.readSessionPolicyStatus(pending.headers)).state, 'signed-out');
  assert.deepEqual(await stored(original), initial);
  const replacement = createOTP(base32.decode(new URL(fresh.totpURI).searchParams.get('secret')),
    runtime.recoveryFixture.authenticatorOptions.totpOptions);
  const finish = { action: 'confirm', challengeId: challenge.challengeId, attemptId: fresh.attemptId,
    code: await replacement.totp() };
  assert.equal((await passwordStep(pending, finish)).state, 'completed');
  assert.deepEqual(deliveries[3], { kind: 'completed', locale: 'en', email: original.email });
  const completed = await stored(original);
  assert.notEqual(completed.authenticator_version, initial.authenticator_version);
  assert.equal(completed.sessions, 0);
  assert.equal(completed.refs, initial.refs);
  assert.equal(completed.tickets, 0);
  assert.equal(completed.recovery_codes_acknowledged_version, null);
  await assert.rejects(() => passwordStep(pending, finish), error => [401, 403].includes(error.statusCode));
  const freshLogin = await signIn(original, await replacement.totp(), 'verify-totp');
  assert.equal((await runtime.readSessionPolicyStatus(freshLogin.headers)).state, 'setup-required');
  await finishSetup(original, freshLogin, completed);

  async function finishSetup(client, login, replacementState) {
    const acknowledge = recoveryCodesVersion => onboarding(login.headers, { recoveryCodesVersion }, 'acknowledge-recovery-codes');
    await assert.rejects(() => acknowledge(replacementState.recovery_codes_version), error => error.statusCode === 409);
    const batch = await login.post('two-factor/generate-backup-codes', { password: client.password });
    assert.ok(batch.backupCodes?.length && batch.recoveryCodesVersion !== replacementState.recovery_codes_version);
    assert.equal((await acknowledge(batch.recoveryCodesVersion)).ok, true);
    const confirmed = await stored(client);
    assert.equal(confirmed.recovery_codes_acknowledged_version, batch.recoveryCodesVersion);
    assert.equal((await runtime.readSessionPolicyStatus(login.headers)).state, 'active');
  }

  // The answer limit covers both checks and survives a new browser challenge.
  const changed = { ...await runtime.prepareBrowserSignIn(await runtime.seed()), address: '127.0.0.4' };
  const earlier = await signIn(changed);
  const unconfirmed = await passwordStep(earlier);
  assert.equal(unconfirmed.state, 'sent');
  assert.equal(deliveries.length, 5);
  const exhausted = { action: 'begin', challengeId: unconfirmed.challengeId,
    emailCode: deliveries[4].code, password: changed.password };
  const incorrectCode = exhausted.emailCode === '000000' ? '000001' : '000000';
  for (let attempt = 1; attempt <= 4; attempt++) {
    const response = await passwordStep(earlier, { ...exhausted, emailCode: incorrectCode });
    assert.equal(response.state, 'incorrect');
  }
  assert.equal((await passwordStep(earlier, { ...exhausted, password: 'synthetic-incorrect' })).state, 'expired');
  assert.equal((await passwordStep(earlier, exhausted)).state, 'expired');
  const differentBrowser = await signIn({ ...changed, address: '127.0.0.5' });
  await assert.rejects(() => passwordStep(differentBrowser), error => error.statusCode === 429);
  // The native sign-in deadline takes precedence over the retry budget.
  const liveBeforeExpiry = await stored(changed);
  const expired = await owner.query(`UPDATE verification SET expires_at = clock_timestamp() - interval '1 second'
    WHERE value = $1 AND identifier LIKE '2fa-%' AND identifier NOT LIKE '2fa-attempts-%'`, [changed.person.userId]);
  assert.ok(expired.rowCount > 0);
  await assert.rejects(() => passwordStep(differentBrowser), error => error.statusCode === 401);
  assert.deepEqual(await stored(changed), liveBeforeExpiry);
  assert.equal(deliveries.length, 5);

  // Capture only this disposable client's mailbox. Better Auth issues and
  // consumes its own reset token and writes the new password through the
  // normal restricted connection in both the update and creation cases.
  async function resetByMail(client) {
    const options = (await auth.$context).options.emailAndPassword;
    const previous = options.sendResetPassword;
    let token;
    const headers = new Headers({ origin, host: new URL(origin).host, 'sec-fetch-site': 'same-origin',
      'content-type': 'application/json', ...proxy(client.address) });
    const reset = async (path, body) => {
      const request = runtime.recoveryFixture.admitAuthenticationRequest(new Request(origin + '/api/auth/' + path,
        { method: 'POST', headers, body: JSON.stringify(body) }), 'native');
      assert.ok(request);
      const response = await auth.handler(request);
      await runtime.recoveryFixture.settle();
      assert.equal(response.status, 200, 'Native fixture ' + path);
      assert.equal((await response.json()).status, true);
    };
    try {
      options.sendResetPassword = async data => {
        assert.ok(!token && data.user.id === client.person.userId && data.user.email === client.email);
        token = data.token;
      };
      await reset('request-password-reset', { email: client.email, redirectTo: origin + '/en/reset-password' });
    } finally {
      options.sendResetPassword = previous;
    }
    assert.ok(token);
    const password = randomUUID();
    await reset('reset-password', { token, newPassword: password });
    assert.equal(await passwordPredatesSignIn(client), false);
    const updated = await signIn({ ...client, password });
    await denied(() => passwordStep(updated));
    assert.equal((await runtime.readSessionPolicyStatus(updated.headers)).state, 'signed-out');
    return { ...client, password };
  }
  await resetByMail(changed);
  // Simulate an enrolled client with no password credential on this disposable
  // database only. The runtime role cannot remove an account.
  const removed = await owner.query(`DELETE FROM account WHERE user_id=$1 AND account_id=$1
    AND provider_id='credential'`, [changed.person.userId]);
  assert.equal(removed.rowCount, 1);
  await resetByMail(changed);
  assert.equal(deliveries.length, 5);

  // Expire only the email proof after setup. A valid new app code cannot
  // complete replacement once that independent deadline has passed.
  const late = await signIn({ ...original, address: '127.0.0.6' });
  const unchanged = await stored(original);
  const last = await passwordStep(late);
  assert.equal(last.state, 'sent');
  assert.equal(deliveries.length, 6);
  const prepared = await passwordStep(late, { action: 'begin', challengeId: last.challengeId,
    password: original.password, emailCode: deliveries[5].code });
  assert.equal(prepared.state, 'setup');
  const lateOtp = createOTP(base32.decode(new URL(prepared.totpURI).searchParams.get('secret')),
    runtime.recoveryFixture.authenticatorOptions.totpOptions);
  const ended = await owner.query(`UPDATE verification SET expires_at = clock_timestamp() - interval '1 second'
    WHERE identifier = $1`, ['recovery-email:' + original.person.userId]);
  assert.equal(ended.rowCount, 1);
  const refused = await passwordStep(late, { action: 'confirm', challengeId: last.challengeId,
    attemptId: prepared.attemptId, code: await lateOtp.totp() });
  assert.equal(refused.state, 'expired');
  assert.deepEqual(await stored(original), unchanged);
  assert.equal(deliveries.length, 6);
}
