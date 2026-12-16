import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import {
  approveSyntheticStaff,
  beginSyntheticBrowserRun,
  cleanupSyntheticAccounts,
  cleanupSyntheticBrowserRun,
  completeSyntheticBrowserRun,
  getSyntheticBrowserPlan,
  observeSyntheticBrowserVerification,
  provisionSyntheticFounders,
  recordSyntheticBrowserRequest,
  registerSyntheticBrowserSession,
  seedSyntheticAccounts,
  validateLocalRuntimeUrl,
  validateSyntheticBrowserNativeRequests,
  validateSyntheticBrowserOrigin,
} from '../../scripts/prepare-local-tax-filing-cases.mjs';
import process from 'node:process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { URL } from 'node:url';
import {
  createDisposableCaseDatabase,
  createDisposableRestrictedCaseDatabase,
  getDisposableCaseDatabase,
  closeDisposableCaseDatabase,
  provisionDisposableCaseFounders,
  assertDisposableCaseDatabaseClosed,
} from '../browser/disposable-case-database.mjs';

const [mode, ...modeArguments] = process.argv.slice(2);
if (mode) {
  assert.equal(mode, '--connected-auth-case', 'Select the connected Auth and Case fixture through pnpm test');
  await connectedAuthCase(modeArguments);
  process.exit(process.exitCode ?? 0);
}

const { Headers } = globalThis;

describe('Local target guards', () => {
  test('local preparation rejects remote, ambiguous and other application targets before SQL', () => {
    const valid = 'postgresql://jambo_web_local:synthetic@127.0.0.1:5433/jambo_finance_development';
    assert.equal(validateLocalRuntimeUrl(valid), valid);
    for (const value of [undefined, '', 'not-a-url', valid.replace('127.0.0.1', 'localhost'),
      valid.replace('127.0.0.1', '192.0.2.1'), valid.replace('5433', '5432'),
      valid.replace('jambo_finance_development', 'production'), valid.replace('jambo_web_local', 'postgres'),
      valid.replace(':synthetic', ''), `${valid}?sslmode=disable`, `${valid}#other`,
      valid.replace('postgresql:', 'https:')]) {
      assert.throws(() => validateLocalRuntimeUrl(value), { code: 'EXACT_LOCAL_RUNTIME_URL_REQUIRED' });
    }
  });

  test('synthetic founder provisioning refuses fabricated account manifests before connecting', async () => {
    await assert.rejects(provisionSyntheticFounders({ accounts: { founders: ['real-user-id'] } }),
      { code: 'CURRENT_IN_MEMORY_SYNTHETIC_ACCOUNTS_REQUIRED' });
    await assert.rejects(approveSyntheticStaff({ accounts: {} }),
      { code: 'CURRENT_IN_MEMORY_SYNTHETIC_ACCOUNTS_REQUIRED' });
    await assert.rejects(cleanupSyntheticAccounts({ accounts: {}, caseIds: [] }),
      { code: 'CURRENT_IN_MEMORY_SYNTHETIC_ACCOUNTS_REQUIRED' });
  });

  test('native account setup requires captured mail and a loopback browser origin before connecting', async () => {
    await assert.rejects(seedSyntheticAccounts({}), { code: 'CAPTURED_NATIVE_AUTH_REQUIRED' });
    const config = { auth: { handler() {}, api: { getSession() {} } }, takeVerificationUrl() {} };
    for (const origin of ['https://production.example', 'http://localhost:3000', 'http://127.0.0.1',
      'http://127.0.0.1:3000/another', 'http://127.0.0.1:3000/?other=1']) {
      await assert.rejects(seedSyntheticAccounts({ ...config, origin }), { code: 'LOOPBACK_BROWSER_ORIGIN_REQUIRED' });
    }
  });
});

describe('Synthetic browser ledger', () => {
  test('browser inventory accepts exact local origins and rejects normalized aliases or URL credentials', () => {
    for (const origin of ['http://localhost:3421', 'http://127.0.0.1:3421']) {
      assert.equal(validateSyntheticBrowserOrigin(origin), origin);
    }
    for (const origin of [undefined, '', 'http://localhost', 'http://127.0.0.1:80', 'https://localhost:3421',
      'http://127.1:3421', 'http://2130706433:3421', 'http://127.000.000.001:3421',
      'http://LOCALHOST:3421', 'http://localhost.:3421', 'http://[::1]:3421',
      'http://192.0.2.1:3421', 'http://sub.localhost:3421', 'http://localhost:3421/',
      'http://localhost:3421/other', 'http://localhost:3421?other=1', 'http://localhost:3421#other',
      'http://operator:secret@localhost:3421']) {
      assert.throws(() => validateSyntheticBrowserOrigin(origin), { code: 'LOOPBACK_BROWSER_ORIGIN_REQUIRED' });
    }
  });

  test('native request ledger canonicalizes only installed, explicitly supported Auth paths', () => {
    const paths = ['/sign-up/email', '/sign-in/email', '/send-verification-email', '/verify-email', '/sign-out',
      '/email-otp/send-verification-otp', '/email-otp/verify-email',
      '/get-session', '/two-factor/enable', '/two-factor/get-totp-uri', '/two-factor/verify-totp',
      '/two-factor/generate-backup-codes', '/two-factor/verify-backup-code', '/passkey/generate-register-options',
      '/passkey/verify-registration', '/passkey/generate-authenticate-options', '/passkey/verify-authentication'];
    const requests = paths.map((path, index) => ({ key: ['founder-1', 'founder-2', 'client', 'staff'][index % 4],
      path: index % 2 ? `/api/auth${path}` : path }));
    const result = validateSyntheticBrowserNativeRequests(requests);
    assert.deepEqual(result.map((row) => row.path), paths);
    assert.equal(Object.isFrozen(result), true);
    assert.ok(result.every(Object.isFrozen));
    requests[0].path = '/delete-user';
    assert.equal(result[0].path, '/sign-up/email');
  });

  test('native ledger refuses wildcards, foreign IP claims, malformed arrays and hidden path suffixes', () => {
    for (const path of ['/api/authentication/sign-in/email', '/api/auth//sign-in/email',
      '/api/auth/sign-in/email?next=other', '/api/auth/sign-in/email#other', '/api/auth/../sign-in/email',
      '/api/auth/%73ign-in/email', '/api/auth/sign-in/email/', '/api/auth/sign-in/email/extra',
      '/two-factor/unknown', '/delete-user', 'https://localhost:3421/api/auth/sign-in/email']) {
      assert.throws(() => validateSyntheticBrowserNativeRequests([{ key: 'client', path }]),
        { code: 'KNOWN_NATIVE_BROWSER_REQUEST_REQUIRED' });
    }
    for (const value of [null, {}, 'requests', new Array(1), new Array(513).fill({ key: 'client', path: '/get-session' }),
      [null], [[]], [{ key: 'founder', path: '/get-session' }], [{ key: 'client', path: 1 }],
      [{ key: 'client', path: '/get-session', ip: '192.0.2.1' }]]) {
      assert.throws(() => validateSyntheticBrowserNativeRequests(value), { code: 'KNOWN_NATIVE_BROWSER_REQUEST_REQUIRED' });
    }
  });

  test('fabricated or serialized run handles cannot expose plans, register identities, provision or clean', async () => {
    let nativeCalls = 0;
    const auth = { api: { getSession() { nativeCalls += 1; return { user: { id: 'claimed-founder' } }; } } };
    for (const run of [undefined, null, {}, { runId: 'claimed-run' }, Object.freeze({ runId: 'claimed-run' })]) {
      assert.throws(() => getSyntheticBrowserPlan(run), { code: 'CURRENT_SYNTHETIC_BROWSER_RUN_REQUIRED' });
      for (const work of [
        () => recordSyntheticBrowserRequest({ run, key: 'founder-1', path: '/sign-up/email' }),
        () => registerSyntheticBrowserSession({ run, auth, headers: new Headers({ origin: 'http://localhost:3421', cookie: 'synthetic=only' }) }),
        () => completeSyntheticBrowserRun({ run }),
        () => observeSyntheticBrowserVerification({ run }),
        () => cleanupSyntheticBrowserRun({ run, caseIds: [], verificationIds: ['claimed-row'], rateLimitKeys: ['claimed-key'] }),
      ]) await assert.rejects(work, { code: 'CURRENT_SYNTHETIC_BROWSER_RUN_REQUIRED' });
    }
    assert.equal(nativeCalls, 0);
  });

  test('invalid startup fails before local settings, database or native-handler use', async () => {
    await assert.rejects(() => beginSyntheticBrowserRun({ origin: 'https://production.example' }),
      { code: 'LOOPBACK_BROWSER_ORIGIN_REQUIRED' });
    await assert.rejects(() => beginSyntheticBrowserRun({ origin: 'http://localhost:3421', onProgress: false }),
      { code: 'SYNTHETIC_PROGRESS_CALLBACK_REQUIRED' });
  });
});

describe('Disposable browser database', () => {
  const require = createRequire(import.meta.url);
  const { Client } = require('pg');

  test('disposable browser DB capabilities reject copied/fabricated handles and all target options', async () => {
    for (const handle of [undefined, null, {}, Object.freeze({ runtimeUrl: 'postgresql://remote.invalid/production' })]) {
      assert.throws(() => getDisposableCaseDatabase(handle), { code: 'DISPOSABLE_CASE_HANDLE_REQUIRED' });
      await assert.rejects(closeDisposableCaseDatabase(handle), { code: 'DISPOSABLE_CASE_HANDLE_REQUIRED' });
      await assert.rejects(provisionDisposableCaseFounders(handle, {}), { code: 'DISPOSABLE_CASE_HANDLE_REQUIRED' });
    }
    for (const options of [undefined, {}, { runtimeUrl: 'postgresql://remote.invalid/production' }]) {
      for (const create of [createDisposableCaseDatabase, createDisposableRestrictedCaseDatabase]) {
        await assert.rejects(create(options), { code: 'DISPOSABLE_CASE_OPTIONS_NOT_SUPPORTED' });
      }
    }
  });

  test('disposable browser DB replays the entire saved chain with distinct restricted roles and exact cleanup',
    { timeout: 120_000 }, async (t) => {
      const savedUrl = process.env.DATABASE_URL;
      const savedPassword = process.env.PGPASSWORD;
      process.env.DATABASE_URL = 'postgresql://must-not-use:private@remote.invalid/production';
      process.env.PGPASSWORD = 'must-not-read-owner-credentials';
      let handle, client;
      t.after(async () => {
        try { if (client) await client.end(); }
        finally {
          try { if (handle) await closeDisposableCaseDatabase(handle); }
          finally {
            if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl;
            if (savedPassword === undefined) delete process.env.PGPASSWORD; else process.env.PGPASSWORD = savedPassword;
          }
        }
      });
      handle = await createDisposableCaseDatabase();
      const target = getDisposableCaseDatabase(handle);
      assert.ok(Object.isFrozen(handle) && Object.isFrozen(target) && Object.isFrozen(target.settings));
      assert.throws(() => getDisposableCaseDatabase({ ...handle }), { code: 'DISPOSABLE_CASE_HANDLE_REQUIRED' });
      assert.match(target.settings.host, /^\/tmp\/tax-filing-case-schema-[A-Za-z0-9]+$/);
      assert.equal(target.settings.database, 'postgres');
      assert.equal(new Set([target.settings.runtimeRole, target.settings.migrationOwner, target.settings.operatorRole]).size, 3);
      assert.ok(target.history.length > 0 && target.tables.length > 0);
      assert.ok(target.tables.every((table) => table.owner === target.settings.migrationOwner));
      assert.ok(!JSON.stringify(target).includes('postgresql:') && !JSON.stringify(target).includes('private@'));
      client = new Client({ connectionString: target.runtimeUrl, connectionTimeoutMillis: 5_000 });
      await client.connect();
      const identity = (await client.query(`SELECT current_database() AS database,current_user AS role,
      session_user AS login,inet_server_addr() AS address`)).rows[0];
      assert.deepEqual(identity, { database: 'postgres', role: target.settings.runtimeRole,
        login: target.settings.runtimeRole, address: null });
      const flags = (await client.query(`SELECT rolinherit,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls
      FROM pg_roles WHERE rolname=current_user`)).rows[0];
      assert.ok(Object.values(flags).every((value) => value === false));
      for (const statement of [
        'CREATE TABLE public.unapproved_disposable_table(id integer)',
        `SET ROLE ${target.settings.migrationOwner}`,
        `SET ROLE ${target.settings.operatorRole}`,
        'SELECT * FROM drizzle.__drizzle_migrations',
        'INSERT INTO staff_access(user_id) VALUES (\'unapproved\')',
        'UPDATE staff_access SET can_manage_support=true',
        'UPDATE audit_event SET revision=2',
        'DELETE FROM tax_filing_case_message',
      ]) await assert.rejects(client.query(statement), (error) => error.code === '42501');
      for (const table of target.tables) await client.query(`SELECT * FROM public."${table.name}" LIMIT 0`);
      const installed = (await target.ownerPool.query(`SELECT hash,created_at::text AS "createdAt"
      FROM drizzle.__drizzle_migrations ORDER BY id`)).rows;
      assert.deepEqual(installed, target.history);

      const founderUserIds = ['opaque-disposable-founder-a', 'opaque-disposable-founder-b'];
      for (const id of [...founderUserIds, 'opaque-disposable-third-account']) {
        await target.ownerPool.query(`INSERT INTO public."user"(id,name,email,email_verified,created_at,updated_at)
        VALUES($1,'Synthetic disposable founder',$2,true,clock_timestamp(),clock_timestamp())`,
        [id, `${id}@example.invalid`]);
      }
      const intent = { founderUserIds, requestId: randomUUID() };
      assert.equal((await provisionDisposableCaseFounders(handle, intent)).status, 'ready');
      assert.equal((await target.ownerPool.query('SELECT count(*)::int AS n FROM staff_access')).rows[0].n, 0);
      assert.equal((await provisionDisposableCaseFounders(handle, { ...intent, mode: 'apply' })).status, 'provisioned');
      assert.equal((await provisionDisposableCaseFounders(handle, {
        ...intent, founderUserIds: [...founderUserIds].reverse(), mode: 'apply',
      })).status, 'already_provisioned');
      await assert.rejects(provisionDisposableCaseFounders(handle, { ...intent, requestId: randomUUID(), mode: 'apply' }),
        { code: 'DISPOSABLE_CASE_FOUNDER_INTENT_CHANGED' });
      await assert.rejects(provisionDisposableCaseFounders(handle, { ...intent,
        founderUserIds: [founderUserIds[0], 'opaque-disposable-third-account'], mode: 'apply' }),
      { code: 'DISPOSABLE_CASE_FOUNDER_INTENT_CHANGED' });
      assert.deepEqual((await target.ownerPool.query('SELECT user_id FROM staff_access WHERE can_manage_support ORDER BY user_id')).rows,
        [...founderUserIds].sort().map((user_id) => ({ user_id })));
      assert.equal((await target.ownerPool.query("SELECT count(*)::int AS n FROM audit_event WHERE action='staff.bootstrap'")).rows[0].n, 2);
      await client.end(); client = undefined;
      await closeDisposableCaseDatabase(handle);
      await assertDisposableCaseDatabaseClosed(handle);
      assert.throws(() => getDisposableCaseDatabase(handle), { code: 'DISPOSABLE_CASE_HANDLE_CLOSED' });
      await closeDisposableCaseDatabase(handle); // An exact cleanup retry is harmless.
    });
});

async function connectedAuthCase(args) {
  // Explicit local browser fixture; never imported by a product route.
  const { default: assert } = await import('node:assert/strict');
  const { Buffer } = await import('node:buffer');
  const { default: console } = await import('node:console');
  const { randomBytes, randomUUID } = await import('node:crypto');
  const { mkdtemp, readFile, writeFile } = await import('node:fs/promises');
  const { default: http } = await import('node:http');
  const { default: net } = await import('node:net');
  const { default: path } = await import('node:path');
  const { clearTimeout, setTimeout } = await import('node:timers');
  const { fileURLToPath, URL } = await import('node:url');
  const { prepareLocalTaxFilingCases, beginSyntheticBrowserRun, getSyntheticBrowserPlan, recordSyntheticBrowserRequest, observeSyntheticBrowserVerification, registerSyntheticBrowserSession, completeSyntheticBrowserRun, provisionSyntheticFounders, approveSyntheticStaff, cleanupSyntheticBrowserRun, validateSyntheticBrowserNativeRequests } = await import('../../scripts/prepare-local-tax-filing-cases.mjs');
  const { createLocalAuthRuntime } = await import('../browser/local-auth-runtime.mjs');
  const { findCapturedVerificationCode } = await import('../browser/captured-verification.mjs');
  const { createClientConversationRequestHandler } = await import('../browser/client-conversation-request.mjs');
  const { readLocalBody } = await import('../browser/local-http.mjs');
  const { startWorkspaceHost } = await import('../browser/workspace-host.mjs');
  const { createDisposableCaseDatabase, getDisposableCaseDatabase, closeDisposableCaseDatabase, assertDisposableCaseDatabaseClosed } = await import('../browser/disposable-case-database.mjs');
  const { createNeonBrowserFlow, parseNeonBrowserArguments } = await import('../browser/neon-browser-flow.mjs');

  const { Headers, Request, Response } = globalThis;
  const app = fileURLToPath(new URL('../..', import.meta.url));
  const root = path.resolve(app, '../..');
  const neonOptions = args[0] === '--neon-development' ? parseNeonBrowserArguments(args) : null;
  assert.ok(neonOptions || args.length <= 1 && (!args.length || ['--preview', '--apply', '--disposable'].includes(args[0])),
    'Use --preview (default), --apply, --disposable or explicit --neon-development with reviewed private inputs.');
  const disposableMode = args[0] === '--disposable';
  if (!disposableMode && !neonOptions) {
    const inspected = await prepareLocalTaxFilingCases({ mode: args[0] === '--apply' ? 'apply' : 'preview' });
    console.log(JSON.stringify({ status: inspected.status, target: inspected.target, schema: inspected.schemaSha256 }));
    if (args[0] !== '--apply') return;
  }

  async function freePort() {
    const socket = net.createServer();
    await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
    const port = socket.address().port;
    await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
    return port;
  }
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  const capability = randomBytes(32).toString('base64url');
  const runDirectory = await mkdtemp(path.join(root, '.local/connected-auth-case-'));
  const caseIds = [];
  const registered = new Map();
  const lostReceipts = new Set();
  const lostLockReceipts = new Set();
  const caseRequestId = randomUUID();
  let run, local, bridge, failure, currentPlanKey = 'founder-1', prepared = false, preparing;
  let testInputsPath, creatingClientCase;
  let disposableDatabase, disposableFlow, neonFlow;
  const activeRequests = new Set();
  let stopping = false;
  const testInputs = { password: `Synthetic-${randomBytes(24).toString('base64url')}-9!`, totpUris: {}, verificationCodes: {} };
  const json = (value, status = 200) => Response.json(value, { status, headers: {
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
  } });
  let progress;
  async function manifest() {
    await writeFile(path.join(runDirectory, 'fixture.json'), JSON.stringify({ ...progress, caseIds, prepared,
      runtimeSources: local?.sourceHashes }, null, 2) + '\n', { mode: 0o600 });
  }
  const safeState = (key) => ({ registered: registered.size, total: 4, prepared,
    taxFilingCaseId: caseIds[0] ?? null, client: key === 'client', showWorkspace: prepared || key === 'client', canPrepare: key === 'founder-1' && registered.size === 4 && caseIds.length === 1 });

  try {
    const onProgress = async (value) => { progress = value; await manifest(); };
    if (neonOptions) {
      neonFlow = await createNeonBrowserFlow({ origin, onProgress, caseRequestId, ...neonOptions });
      disposableFlow = neonFlow;
      console.log(JSON.stringify({ status: 'restricted-neon-browser-ready', target: 'development', liveEmailsSent: false }));
    } else if (disposableMode) {
      disposableDatabase = await createDisposableCaseDatabase();
      const { ownerPool, settings } = getDisposableCaseDatabase(disposableDatabase);
      const { buildGeneralSupportMailGrantStatements } = await import('../../scripts/general-support-mail-permissions.mjs');
      const { buildCaseNotificationGrantStatements } = await import('../../scripts/case-notification-permissions.mjs');
      const queueSql = await readFile(path.join(app, 'migrations/drafts/application-jobs.sql'), 'utf8');
      await ownerPool.query(queueSql);
      for (const statement of buildGeneralSupportMailGrantStatements(settings.runtimeRole, 'web')) await ownerPool.query(statement);
      for (const statement of buildCaseNotificationGrantStatements(settings.runtimeRole, 'web')) await ownerPool.query(statement);
      // Run the real enqueue path with a run-scoped key and no worker wake target.
      process.env.PUBLIC_APP_ORIGIN = origin;
      process.env.MAIL_DELIVERY_KEY = randomBytes(32).toString('base64');
      delete process.env.MAIL_WAKE_SOCKET_PATH;
      delete process.env.MAIL_WAKE_RELAY_SECRET;
      disposableFlow = await createDisposableBrowserFlow(disposableDatabase, { origin, onProgress });
      console.log(JSON.stringify({ status: 'owned-disposable-ready', ...getDisposableCaseDatabase(disposableDatabase).metadata }));
    } else run = await beginSyntheticBrowserRun({ origin, onProgress });
    const plan = disposableFlow ? disposableFlow.plan : getSyntheticBrowserPlan(run);
    const record = (key, path) => disposableFlow ? disposableFlow.record(key, path) : recordSyntheticBrowserRequest({ run, key, path });
    const observe = () => disposableFlow ? Promise.resolve() : observeSyntheticBrowserVerification({ run });
    local = neonFlow?.local ?? await createLocalAuthRuntime({ origin, plannedEmails: plan.map(person => person.email),
      disposableDatabase, acceptRecipient: (email) => plan.some((person) => person.email === email),
      additionalExports: `
      export { handleAccountSetupRequest } from './authentication/account-setup-handler';
      export { readAccountSetupStatus } from './authentication/account-setup';
      export { readTaxFilingCaseConversation, replyAsClient } from './tax-filing-cases/conversations';
      export { recheckTaxFilingCaseSessionAccess } from './tax-filing-cases/session-access';
      export { recheckSessionAccess } from './authentication/session-access';
      export { readSessionPolicyStatus } from './authentication/session-access';
      export { sessionTiming } from './authentication/session-policy';
      export { createStaffSessionRequestHandler } from './staff-session/http-handler';
      export { assertCurrentSupportStaff } from './staff-session/support-eligibility';
    ` });
    const { runtime, auth } = local;
    await manifest();
    const policy = { recheckResourceAccess: runtime.recheckTaxFilingCaseSessionAccess };
    const staffSession = runtime.createStaffSessionRequestHandler({ origin, assertStaff: runtime.assertCurrentSupportStaff });
    const clientWorkspace = createClientConversationRequestHandler({ origin, runtime, policy });
    testInputsPath = path.join(local.directory, 'browser-inputs.json');
    await writeFile(testInputsPath, JSON.stringify(testInputs), { mode: 0o600 });
    const workspace = runtime.createCaseConversationRequestHandler({ origin, ...policy,
      assertResourceAccess: async (headers) => {
        await runtime.resolveCurrentSession(headers);
        // Setup assurance is rechecked on the case transaction, not inferred from
        // a ready DTO fetched before a competing recovery/factor write.
      } });

    async function nativeRequest(request) {
      const url = new URL(request.url);
      const endpoint = url.pathname.slice('/api/auth'.length);
      if (['/verify-email', '/send-verification-email'].includes(endpoint) || (!disposableMode
        && ['/passkey/generate-authenticate-options', '/passkey/verify-authentication'].includes(endpoint))) return json({}, 404);
      // Old link issuance stays closed; current signup verifies a body-only code.
      // Anonymous passkey sign-in
      // challenges are excluded because this bounded fixture cannot own them.
      try { validateSyntheticBrowserNativeRequests([{ key: currentPlanKey, path: endpoint }]); }
      catch { return json({}, 404); }
      const get = ['/get-session', '/passkey/generate-register-options', '/passkey/generate-authenticate-options'].includes(endpoint);
      if (request.method !== (get ? 'GET' : 'POST')) return json({}, 405);
      let payload;
      if (!get) {
        if (request.headers.get('content-type')?.split(';', 1)[0] !== 'application/json') return json({}, 415);
        try { payload = await request.clone().json(); } catch { return json({}, 400); }
        if (payload?.email !== undefined) {
          const person = plan.find((entry) => entry.email === payload.email);
          if (!person) return json({}, 403);
          currentPlanKey = person.key;
        }
      }
      const ledger = await record(currentPlanKey, endpoint);
      const headers = new Headers(request.headers);
      headers.set('x-forwarded-for', ledger.ip);
      headers.set('user-agent', 'jambo-connected-native-browser');
      const response = await local.native(() => auth.handler(new Request(request, { headers })));
      await local.settle();
      await observe();
      if (response.ok && ['/sign-up/email', '/email-otp/send-verification-otp'].includes(endpoint)) {
        const person = plan.find(entry => entry.email === payload?.email);
        if (person) {
          const message = [...local.messages].reverse().find(item => item.to === person.email);
          testInputs.verificationCodes[person.email] = findCapturedVerificationCode(message);
          await writeFile(testInputsPath, JSON.stringify(testInputs), { mode: 0o600 });
        }
      }
      // Software-authenticator material belongs only to this private temporary
      // test file. Never expose a recovery/secret endpoint, props or log output.
      if (response.ok && ['/two-factor/enable', '/two-factor/get-totp-uri'].includes(endpoint)) {
        const data = await response.clone().json();
        if (typeof data.totpURI === 'string' && data.totpURI.startsWith('otpauth://')) {
          const session = await local.native(() => auth.api.getSession({ headers,
            query: { disableCookieCache: true, disableRefresh: true } }));
          if (plan.some((person) => person.email === session?.user.email)) {
            testInputs.totpUris[session.user.email] = data.totpURI;
            await writeFile(testInputsPath, JSON.stringify(testInputs), { mode: 0o600 });
          }
        }
      }
      return response;
    }

    async function adopt(headers) {
      const person = disposableFlow ? await disposableFlow.register(runtime, auth, headers)
        : await registerSyntheticBrowserSession({ run, auth, headers });
      registered.set(person.key, person.userId);
      if (person.key === 'client' && !caseIds.length) {
        // Automatic onboarding and the readiness control can adopt the same client together.
        creatingClientCase ??= (async () => {
          const { taxFilingCase } = await runtime.createTaxFilingCase(headers, {
            taxYear: 2026, serviceCode: 'individual_return', creationRequestId: caseRequestId,
          }, policy);
          if (neonFlow) await neonFlow.recordCase(taxFilingCase.id);
          caseIds.push(taxFilingCase.id);
        })().finally(() => { creatingClientCase = undefined; });
        await creatingClientCase;
      }
      await manifest();
      return person;
    }

    async function fixture(request) {
      if (request.method !== 'POST' || request.headers.get('content-type')?.split(';', 1)[0] !== 'application/json') return json({}, 415);
      let input;
      try { input = await request.json(); } catch { return json({}, 400); }
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some((key) => !['operation', 'key'].includes(key))) return json({}, 400);
      if (input.operation === 'selectPlan') {
        if (!plan.some((person) => person.key === input.key)) return json({}, 400);
        currentPlanKey = input.key; return json({ selected: true }); // Request ledger only, never identity.
      }
      if (input.operation === 'verifyEmail') {
        const person = plan.find((entry) => entry.key === input.key);
        if (!person) return json({}, 400);
        const message = [...local.messages].reverse().find((item) => item.to === person.email);
        if (!message) return json({}, 404);
        const otp = findCapturedVerificationCode(message);
        const ledger = await record(person.key, '/email-otp/verify-email');
        const headers = new Headers({ origin, host: new URL(origin).host, 'x-forwarded-for': ledger.ip,
          'content-type': 'application/json' });
        const result = await local.native(() => auth.handler(new Request(`${origin}/api/auth/email-otp/verify-email`, {
          method: 'POST', headers, body: JSON.stringify({ email: person.email, otp }),
        })));
        await observe();
        const data = await result.json();
        const verified = result.status === 200 && data.status === true && data.token === null;
        return json({ verified }, verified ? 200 : 400);
      }
      if (input.operation === 'adopt') {
        const person = await adopt(request.headers); return json(safeState(person.key));
      }
      if (input.operation === 'prepare') {
        const person = await adopt(request.headers);
        if (person.key !== 'founder-1' || registered.size !== 4 || !caseIds.length) return json({}, 403);
        if (!prepared) {
          preparing ??= (async () => {
            if (disposableFlow) await disposableFlow.prepare(runtime, auth, request.headers);
            else {
              const accounts = await completeSyntheticBrowserRun({ run });
              await provisionSyntheticFounders({ accounts });
              await approveSyntheticStaff({ accounts, auth, origin });
            }
            prepared = true; await manifest();
          })().finally(() => { preparing = undefined; });
          await preparing;
        }
        return json(safeState(person.key));
      }
      if (input.operation === 'loseReplyResponse') {
        const binding = await runtime.resolveCurrentSession(request.headers);
        lostReceipts.add(binding.sessionId); return json({ armed: true });
      }
      if (disposableMode && ['warnSession', 'expireSession', 'expireAbsolute'].includes(input.operation)) {
        await disposableFlow.agePolicy(runtime, request.headers, input.operation); return json({ transitioned: true });
      }
      if (disposableMode && input.operation === 'loseLockResponse') {
        const binding = await runtime.resolveCurrentSession(request.headers);
        lostLockReceipts.add(binding.sessionId); return json({ armed: true });
      }
      return json({}, 400);
    }

    async function handleBridgeRequest(incoming, outgoing) {
      try {
        if (!['GET', 'POST'].includes(incoming.method) || incoming.headers.host !== `127.0.0.1:${bridge.address().port}`
          || incoming.headers['x-jambo-local-capability'] !== capability) {
          outgoing.writeHead(403, { 'Cache-Control': 'private, no-store' }); outgoing.end(); return;
        }
        const url = new URL(incoming.url, origin);
        if (url.origin !== origin) { outgoing.writeHead(403, { 'Cache-Control': 'private, no-store' }); outgoing.end(); return; }
        const headers = new Headers({ host: new URL(origin).host });
        for (const name of ['origin', 'content-type', 'content-encoding', 'cookie', 'sec-fetch-site', 'user-agent', 'x-jambo-finance-locale']) {
          if (typeof incoming.headers[name] === 'string') headers.set(name, incoming.headers[name]);
        }
        if (incoming.method === 'POST' && headers.get('origin') !== origin) {
          outgoing.writeHead(403, { 'Cache-Control': 'private, no-store' }); outgoing.end(); return;
        }
        if ((headers.has('origin') && headers.get('origin') !== origin)
          || (headers.has('sec-fetch-site') && headers.get('sec-fetch-site') !== 'same-origin')) {
          outgoing.writeHead(403, { 'Cache-Control': 'private, no-store' }); outgoing.end(); return;
        }
        const body = incoming.method === 'POST' ? await readLocalBody(incoming) : undefined;
        const request = new Request(url, { method: incoming.method, headers, ...(body ? { body } : {}) });
        let result;
        if (url.pathname.startsWith('/api/auth/')) result = await nativeRequest(request);
        else if (url.pathname.startsWith('/api/onboarding/')) result = await runtime.handleAccountSetupRequest(request, { origin });
        else if (url.pathname.startsWith('/api/session-policy/')) {
          result = await local.native(() => staffSession(request));
          if (result.ok && url.pathname === '/api/session-policy/lock') {
            const binding = await runtime.resolveCurrentSession(headers);
            if (lostLockReceipts.delete(binding.sessionId)) result = json({ code: 'TEST_RESPONSE_WITHHELD' }, 503);
          }
        }
        else if (url.pathname === '/api/fixture') result = await local.native(() => fixture(request));
        else if (url.pathname === '/api/client-workspace') result = await local.native(() => clientWorkspace(request));
        else if (url.pathname === '/api/workspace') {
          result = await local.native(() => workspace(request));
          if (result.ok && lostReceipts.size && JSON.parse(Buffer.from(body).toString('utf8')).operation === 'reply') {
            const binding = await runtime.resolveCurrentSession(headers);
            if (lostReceipts.delete(binding.sessionId)) result = json({ code: 'TEST_RESPONSE_WITHHELD' }, 503);
          }
        } else result = json({}, 404);
        const responseHeaders = Object.fromEntries([...result.headers].filter(([name]) => name !== 'set-cookie'));
        if (result.headers.getSetCookie().length) responseHeaders['set-cookie'] = result.headers.getSetCookie();
        outgoing.writeHead(result.status, responseHeaders); outgoing.end(Buffer.from(await result.arrayBuffer()));
      } catch (error) {
        const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'UNCLASSIFIED';
        console.error(JSON.stringify({ localTestFailure: 'CONNECTED_HANDLER_FAILED', code }));
        if (!outgoing.headersSent && !outgoing.destroyed) { outgoing.writeHead(503, { 'Cache-Control': 'private, no-store' }); outgoing.end('{}'); }
        else outgoing.destroy();
      }
    }
    bridge = http.createServer((incoming, outgoing) => {
      if (stopping) { outgoing.writeHead(503); outgoing.end(); return; }
      const task = handleBridgeRequest(incoming, outgoing);
      activeRequests.add(task);
      void task.finally(() => activeRequests.delete(task));
    });
    bridge.requestTimeout = 10_000; bridge.headersTimeout = 5_000;
    await new Promise((resolve, reject) => { bridge.once('error', reject); bridge.listen(0, '127.0.0.1', resolve); });
    console.log(`Private software-authenticator inputs: ${testInputsPath} (deleted on stop; values never logged)`);
    await startWorkspaceHost({ port, hostname: 'localhost', nativeAuth: true,
      fixtureFile: path.join(app, 'tests/browser/connected-auth-case-fixture.tsx'),
      pageProps: { plan: plan.map(({ key, email, name }) => ({ key, email, name })), disposable: disposableMode },
      bridge: { origin: `http://127.0.0.1:${bridge.address().port}`, capability } });
  } catch (error) { failure = error; }
  finally {
    const failures = [];
    async function step(code, work) { try { await work(); } catch { failures.push(new Error(code)); } }
    stopping = true;
    let drained = !bridge;
    await step('CONNECTED_BRIDGE_DRAIN_FAILED', async () => {
      if (!bridge) return;
      const closed = new Promise((resolve) => { bridge.close(resolve); bridge.closeAllConnections(); });
      let timer;
      try {
        await Promise.race([
          Promise.all([closed, ...activeRequests]),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('ACTIVE_REQUESTS_RETAINED')), 15_000); }),
        ]);
        drained = true;
      } finally { clearTimeout(timer); }
    });
    // Never race cleanup or pool shutdown with a still-running native write.
    // A drain failure retains the private manifest/runtime for investigation.
    if (drained) await step('CONNECTED_BACKEND_SOURCE_CHANGED', async () => { if (local) await local.assertSourceUnchanged(); });
    if (drained) await step('CONNECTED_NATIVE_RUNTIME_CLOSE_FAILED', async () => { if (local) await local.close(); });
    if (drained) await step('CONNECTED_OWNED_FIXTURE_CLEANUP_FAILED', async () => {
      if (neonFlow) {
        const result = await neonFlow.close();
        await writeFile(path.join(runDirectory, 'cleanup.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
        console.log(JSON.stringify(result));
        return;
      }
      if (disposableDatabase) {
        const owned = getDisposableCaseDatabase(disposableDatabase);
        let accounts = null, messages = null, queuedCaseNotices = null, countFailure;
        try {
          accounts = Number((await owned.ownerPool.query('SELECT count(*) AS n FROM public."user"')).rows[0].n);
          messages = Number((await owned.ownerPool.query('SELECT count(*) AS n FROM public.tax_filing_case_message')).rows[0].n);
          queuedCaseNotices = Number((await owned.ownerPool.query("SELECT count(*) AS n FROM public.mail_delivery WHERE kind='case-reply' AND state='pending'")).rows[0].n);
        } catch (error) { countFailure = error; }
        finally { await closeDisposableCaseDatabase(disposableDatabase); }
        await assertDisposableCaseDatabaseClosed(disposableDatabase);
        const result = { status: 'owned-disposable-removed', tables: owned.tables.length, accounts, messages, queuedCaseNotices };
        await writeFile(path.join(runDirectory, 'cleanup.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
        console.log(JSON.stringify(result));
        if (countFailure) throw new Error('Owned fixture stopped, but diagnostic counts could not be read.');
        return;
      }
      if (!run) return;
      const result = await cleanupSyntheticBrowserRun({ run, caseIds });
      await writeFile(path.join(runDirectory, 'cleanup.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
      console.log(JSON.stringify({ status: 'connected native fixture cleaned', ...result }));
    });
    if (failures.length) failure = new AggregateError([...(failure ? [failure] : []), ...failures], 'Connected local cleanup incomplete; inspect the private manifest.');
  }
  if (failure) throw failure;
}

// Test-account lifecycle for the owned disposable browser cluster.
async function createDisposableBrowserFlow(handle, { origin, onProgress }) {
  const require = createRequire(import.meta.url);
  const { drizzle } = require('drizzle-orm/node-postgres');
  const { sql } = require('drizzle-orm');
  const database = getDisposableCaseDatabase(handle);
  const location = new URL(origin);
  assert.ok(location.origin === origin && location.hostname === 'localhost' && location.protocol === 'http:' && location.port);
  assert.equal(typeof onProgress, 'function');
  const runId = randomUUID();
  const founderRequestId = randomUUID();
  const approvalRequestId = randomUUID();
  const names = { 'founder-1': 'Synthetic Founder One', 'founder-2': 'Synthetic Founder Two',
    client: 'Synthetic Client', staff: 'Synthetic Support Staff' };
  const plan = Object.freeze(Object.entries(names).map(([key, name], index) => Object.freeze({
    key, name: `${name} (development)`, email: `jambo-case-${runId}-${key}@example.invalid`,
    // Better Auth normalizes IPv6 to /64. Give each synthetic actor a distinct
    // /64 so a fast four-account run does not share one signup attempt bucket.
    ip: `2001:db8:${runId.slice(0, 4)}:${index + 1}::${runId.slice(4, 8)}`,
  })));
  const registered = new Map();
  await onProgress({ runId, target: 'owned-disposable', plannedEmails: plan.map(person => person.email), userIds: [] });
  async function register(runtime, auth, headers) {
    const session = await auth.api.getSession({ headers, query: { disableCookieCache: true, disableRefresh: true } });
    const person = plan.find(value => value.email === session?.user.email);
    assert.ok(person && session.user.emailVerified && session.session.userId === session.user.id);
    const stored = (await database.ownerPool.query(`SELECT u.id,u.email,u.email_verified FROM public."user" u
      JOIN public.session s ON s.user_id=u.id WHERE u.id=$1 AND s.id=$2 AND s.token=$3
      AND s.expires_at>clock_timestamp()`, [session.user.id, session.session.id, session.session.token])).rows;
    assert.ok(stored.length === 1 && stored[0].email === person.email && stored[0].email_verified);
    const status = await runtime.readAccountSetupStatus(new Headers(headers));
    assert.ok(status.state === 'authenticated' && status.account.id === session.user.id && status.setupComplete
      && ['totp', 'passkey'].includes(status.session.factorMethod));
    assert.ok(!registered.has(person.key) || registered.get(person.key).userId === session.user.id);
    const result = Object.freeze({ key: person.key, userId: session.user.id, email: person.email });
    registered.set(person.key, result);
    await onProgress({ runId, target: 'owned-disposable', plannedEmails: plan.map(value => value.email),
      userIds: [...registered.values()].map(value => value.userId) });
    return result;
  }
  async function prepare(runtime, auth, headers) {
    for (const name of ['resolveCurrentSession', 'recheckCurrentSession', 'recheckSessionAccess']) {
      assert.equal(typeof runtime[name], 'function', 'The captured native policy exports must be complete before provisioning.');
    }
    const actor = await register(runtime, auth, headers);
    assert.ok(actor.key === 'founder-1' && registered.size === 4);
    const ids = [registered.get('founder-1').userId, registered.get('founder-2').userId];
    const intent = { founderUserIds: ids, requestId: founderRequestId };
    await provisionDisposableCaseFounders(handle, intent);
    await provisionDisposableCaseFounders(handle, { ...intent, mode: 'apply' });
    const staffId = registered.get('staff').userId;
    const binding = await runtime.resolveCurrentSession(new Headers(headers));
    assert.equal(binding.userId, actor.userId);
    // Synthetic ordinary-staff approval only. The real founder bootstrap above
    // uses the restricted provisioner; this fixture does not expose admin SQL.
    await drizzle({ client: database.ownerPool }).transaction(async transaction => {
      for (const id of [actor.userId, staffId].sort()) {
        await transaction.execute(sql`SELECT id FROM public."user" WHERE id=${id} FOR NO KEY UPDATE`);
      }
      await runtime.recheckCurrentSession(transaction, binding);
      await runtime.recheckTaxFilingCaseSessionAccess(transaction, binding);
      const manager = await transaction.execute(sql`SELECT status,can_handle_support,can_manage_support
        FROM public.staff_access WHERE user_id=${actor.userId} FOR UPDATE`);
      assert.ok(manager.rows[0]?.status === 'active' && manager.rows[0].can_handle_support && manager.rows[0].can_manage_support);
      const existing = await transaction.execute(sql`SELECT user_id FROM public.staff_access WHERE user_id=${staffId} FOR UPDATE`);
      if (!existing.rows.length) {
        await transaction.execute(sql`INSERT INTO public.staff_access(user_id,status,can_handle_support,can_manage_support)
          VALUES(${staffId},'active',true,false)`);
        await transaction.execute(sql`INSERT INTO public.audit_event(actor_kind,actor_user_id,actor_session_id,subject_user_id,
          action,request_id,revision,staff_status,can_handle_support,can_manage_support)
          VALUES('user',${actor.userId},${binding.sessionId},${staffId},'staff.approved',${approvalRequestId},1,'active',true,false)`);
      }
      await runtime.recheckTaxFilingCaseSessionAccess(transaction, binding);
    });
  }
  async function agePolicy(runtime, headers, operation) {
    assert.ok(['warnSession', 'expireSession', 'expireAbsolute'].includes(operation));
    const binding = await runtime.resolveCurrentSession(new Headers(headers));
    assert.ok([...registered.values()].some(value => value.userId === binding.userId));
    const status = await runtime.readSessionPolicyStatus(new Headers(headers));
    const timing = runtime.sessionTiming(status.policy);
    const offset = `${operation === 'warnSession' ? timing.idleSeconds - timing.warningSeconds + 5 : timing.idleSeconds + 1} seconds`;
    // Fixed test transitions only. Neither timestamps nor arbitrary IDs are
    // accepted from a browser. Current native identity selects its own group.
    const result = await database.ownerPool.query(`WITH current_clock AS (SELECT clock_timestamp() AS at)
      UPDATE public.sign_in_policy p SET signed_in_at=LEAST(p.signed_in_at,c.at-interval '1 hour'),
      absolute_expires_at=LEAST(p.absolute_expires_at,c.at+interval '7 hours'),
      last_activity_at=LEAST(p.last_activity_at,c.at-$2::interval),revision=$3
      FROM public.session_reference r,current_clock c WHERE r.native_session_id=$1
      AND p.sign_in_id=r.sign_in_id AND p.user_id=$4 AND p.locked_at IS NULL RETURNING p.sign_in_id`,
    [binding.sessionId, offset, randomUUID(), binding.userId]);
    assert.equal(result.rowCount, 1);
    if (operation === 'expireAbsolute') await database.ownerPool.query(`WITH current_clock AS (SELECT clock_timestamp() AS at)
      UPDATE public.sign_in_policy p SET signed_in_at=LEAST(p.signed_in_at,c.at-interval '8 hours 2 seconds'),
      absolute_expires_at=LEAST(p.absolute_expires_at,c.at-interval '2 seconds',p.signed_in_at+interval '8 hours'),
      last_activity_at=LEAST(p.last_activity_at,c.at-interval '3 seconds'),revision=$2
      FROM public.session_reference r,current_clock c WHERE r.native_session_id=$1
      AND p.sign_in_id=r.sign_in_id AND p.user_id=$3 AND p.locked_at IS NULL`,
    [binding.sessionId, randomUUID(), binding.userId]);
  }
  return Object.freeze({ plan, register, prepare, agePolicy,
    record(key, path) {
      validateSyntheticBrowserNativeRequests([{ key, path }]);
      const person = plan.find(value => value.key === key); assert.ok(person);
      return { key, path, ip: person.ip };
    },
    registeredCount: () => registered.size,
  });
}
