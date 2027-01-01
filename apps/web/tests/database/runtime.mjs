import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { createSyntheticSignupPlan, installSyntheticSignupPolicy } from '../authentication/synthetic-signup-policy.mjs';
import { findCapturedVerificationCode } from '../browser/captured-verification.mjs';

const appDirectory = fileURLToPath(new URL('../../', import.meta.url));
const appRequire = createRequire(path.join(appDirectory, 'package.json'));
const typescript = appRequire('typescript');
const { drizzle } = appRequire('drizzle-orm/node-postgres');
const { sql } = appRequire('drizzle-orm');
const { drizzleAdapter } = appRequire('better-auth/adapters/drizzle');
const { betterAuth } = appRequire('better-auth/minimal');
const { Buffer, console, Headers, process, Request, Response, TextDecoder } = globalThis;
const origin = 'https://tax-filing-case-fixture.example.test';
const password = 'Synthetic-Tax-Filing-Case-Fixture-Password-92!';

// The browser exercise uses the app's complete Auth implementation, as the
// connected browser fixture does. Bind it to the already verified socket pool.
async function loadBrowserAuthentication(database, browserOrigin, signup, isolatedAppSecret, captureRecovery) {
  const kitRequire = createRequire(await realpath(path.join(appDirectory, 'node_modules/drizzle-kit/bin.cjs')));
  const { build } = kitRequire('esbuild');
  const stateKey = signup ? `__jamboBrowserSignup${randomBytes(12).toString('hex')}` : undefined;
  const { outputFiles } = await build({
    absWorkingDir: appDirectory,
    stdin: { contents: `
      export { getAuthentication } from './authentication/server';
      export { readAccountSetupStatus } from './authentication/account-setup';
      export { handleAccountSetupRequest } from './authentication/account-setup-handler';
      export { acknowledgeRecoveryCodes } from './authentication/recovery-code-acknowledgement';
      export { admitAuthenticationRequest } from '../configuration/authentication-access';
    `, resolveDir: path.join(appDirectory, 'src/server'), loader: 'ts' },
    bundle: true, write: false, format: 'cjs', platform: 'node', target: 'node24', packages: 'external', logLevel: 'silent',
    plugins: [{ name: 'case-browser-auth-platform', setup(builder) {
      builder.onResolve({ filter: /^(server-only|next\/server)$/ }, ({ path: name }) => ({ path: name, namespace: 'case-browser-auth' }));
      builder.onLoad({ filter: /\/src\/server\/database\.ts$/ }, () => ({ contents: 'export const getDatabase = fixtureDatabase;' }));
      if (stateKey) {
        installSyntheticSignupPolicy(builder, { appDirectory, stateKey });
        builder.onResolve({ filter: /^\.\.\/email$/ }, ({ importer }) => importer.endsWith('/server/authentication/email.ts')
          ? { path: 'capture-email', namespace: 'case-browser-auth' } : undefined);
      } else {
        builder.onLoad({ filter: /\/src\/server\/authentication\/email\.ts$/ }, () => ({ contents: `
          function forbidden() { throw new Error('Browser fixture Auth mail is forbidden'); }
          export { forbidden as sendVerificationEmail, forbidden as sendPasswordResetEmail, forbidden as sendEmailVerificationOTP };
          export const sendSelfRecoveryEmail = browserRecoveryEmail ?? forbidden;`,
        }));
      }
      builder.onLoad({ filter: /.*/, namespace: 'case-browser-auth' }, ({ path: name }) => ({ contents: {
        'server-only': '',
        'next/server': 'export const after = browserAfter;',
        'capture-email': 'export const sendEmail = browserSendEmail;',
      }[name] }));
    } }],
  });
  const env = Object.freeze({
    ...(captureRecovery ? { NODE_ENV: 'production', HOSTNAME: 'localhost', PORT: '43891' }
      : { NODE_ENV: 'development', JAMBO_LOCAL_AUTH_ENABLED: 'true' }),
    BETTER_AUTH_URL: browserOrigin,
    BETTER_AUTH_SECRET: isolatedAppSecret ?? randomBytes(48).toString('base64url') });
  const pending = new Set();
  function browserAfter(work) {
    const task = Promise.resolve().then(() => typeof work === 'function' ? work() : work);
    pending.add(task);
    void task.then(() => pending.delete(task), () => {});
  }
  async function browserSendEmail(message) {
    assert.ok(signup && message?.to === signup.email && message.omitReplyTo === true,
      'Only verification mail for the planned fictional recipient can be captured.');
    signup.verificationCode = findCapturedVerificationCode(message);
    return 'local-capture';
  }
  function dispose() {
    if (stateKey) delete globalThis[stateKey];
    if (signup) {
      signup.verificationCode = undefined;
      signup.getTotpCode = undefined;
      signup.pendingChallengeCookie = undefined;
    }
  }
  const entry = { exports: {} };
  if (stateKey) globalThis[stateKey] = { getPlannedSignupEmails: createSyntheticSignupPlan([signup.email]) };
  try {
    new Function('require', 'module', 'exports', 'process', 'fixtureDatabase', 'browserAfter', 'browserSendEmail', 'browserRecoveryEmail', outputFiles[0].text)(
      name => name === 'better-auth/minimal'
        ? { ...appRequire(name), betterAuth: options => betterAuth({ ...options, baseURL: browserOrigin, secret: env.BETTER_AUTH_SECRET }) }
        : appRequire(name),
      entry, entry.exports, Object.freeze({ env }), () => database, browserAfter, browserSendEmail, captureRecovery);
    return { ...entry.exports, dispose, async settle() { while (pending.size) await Promise.all([...pending]); } };
  } catch (error) {
    dispose();
    throw error;
  }
}

function createBrowserTotpReader(totpURI) {
  const secret = typeof totpURI === 'string' && URL.canParse(totpURI)
    ? new URL(totpURI).searchParams.get('secret') : undefined;
  assert.ok(secret, 'Native fixture enrollment must provide an authenticator.');
  const { base32 } = appRequire('@better-auth/utils/base32');
  const { createOTP } = appRequire('@better-auth/utils/otp');
  const decoded = new TextDecoder().decode(base32.decode(secret));
  return () => createOTP(decoded).totp();
}

// These are trusted repository sources, not user uploads. The two infrastructure
// imports below are replaced only in this test loader; no source file is changed.
const sourceNames = [
  'database/authentication', 'database/sign-in-policy', 'database/staff-access', 'database/tax-filing-cases',
  'database/tax-filing-case-messages', 'database/audit-events', 'database/staff-workspace',
  'database/tax-filing-case-notifications',
  'database/tax-filing-case-staff-notices',
  'server/authentication/options',
  'server/authentication/session-policy',
  'server/authentication/account-session-policy',
  'server/authentication/session-references',
  'server/authentication/transaction-scope',
  'database/session-references',
  'server/authentication/current-session',
  'server/authentication/session-access',
  'server/authentication/logout',
  'server/staff-session/policy-selection', 'server/staff-session/founder-evidence', 'server/staff-session/support-eligibility',
  'database/general-support', 'server/general-support/capabilities',
  'server/staff-workspace/access', 'server/staff-workspace/validation',
  'server/tax-filing-cases/transactions', 'server/tax-filing-cases/support-assignments',
  'server/tax-filing-cases/document-model', 'features/client-account/intake-contracts',
  'server/tax-filing-cases/session-access',
  'server/tax-filing-cases/creation',
  'server/tax-filing-cases/conversations',
  'server/tax-filing-cases/notification-state',
  'server/tax-filing-cases/staff-notices',
  'server/tax-filing-cases/case-lists',
  'server/tax-filing-cases/support-team',
  'server/tax-filing-cases/conversation-operations',
  'server/tax-filing-cases/request',
  'server/tax-filing-cases/conversation-handler',
  'server/tax-filing-cases/list-handler',
  'server/tax-filing-cases/route-handler',
  'configuration/authentication-access',
  'app/api/tax-filing-cases/workspace/route',
  'app/api/tax-filing-cases/inbox/route',
];

/** The explicit real-S3 exercise may use only its existing development
 * bucket and regional role-assumption endpoint. All ordinary fixtures still
 * deny every outbound HTTP request. */
function permitsDevelopmentS3Request(options, bucket) {
  if (!options || typeof options !== 'object') return false;
  // The installed Smithy NodeHttpHandler passes the hostname in `host`,
  // rather than Node's equivalent `hostname` option.
  const hostname = options.hostname ?? options.host;
  if (typeof hostname !== 'string' || options.host !== undefined && options.host !== hostname
    || options.protocol !== undefined && options.protocol !== 'https:'
    || options.port !== undefined && String(options.port) !== '443' || options.socketPath || options.auth
    || typeof options.path !== 'string' || !options.path.startsWith('/') || options.path.startsWith('//')) return false;
  const method = String(options.method ?? '').toUpperCase();
  if (hostname === 'sts.us-east-2.amazonaws.com') return method === 'POST' && options.path === '/';
  if (hostname !== bucket + '.s3.us-east-2.amazonaws.com') return false;
  const url = new URL(options.path, 'https://' + hostname);
  if (url.hostname !== hostname || url.hash
    || !/^\/synthetic\/quarantine\/(?:original\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|derivative\/[0-9a-f]{64})$/.test(url.pathname)) return false;
  const operation = url.searchParams.getAll('x-id');
  if (operation.length > 1 || operation.length && operation[0] !== (method === 'PUT' ? 'PutObject' : 'GetObject')) return false;
  if (method === 'PUT') return [...url.searchParams.keys()].every(key => key === 'x-id');
  if (method !== 'GET' || [...url.searchParams.keys()].some(key => !['x-id','versionId'].includes(key))) return false;
  const exact = url.searchParams.getAll('versionId');
  return exact.length === 1 && exact[0] !== 'null' && /^[!-~]{1,1024}$/.test(exact[0]);
}

export async function createRuntime(pool, { fixtureOwnerPool = pool, caseNotifications, caseStaffNotices, captureRecovery,
  approvedDevelopmentS3Bucket, nativeBrowserOrigin, nativeBrowserSignup = false, isolatedAppSecret } = {}) {
  // Reject an application pool before constructing Auth or creating any records.
  assert.match(pool.options.host, /^\/tmp\/tax-filing-case-schema-[A-Za-z0-9]+$/);
  assert.equal(fixtureOwnerPool.options.user, 'tax_filing_case_schema_fixture');
  assert.equal(pool.options.host, fixtureOwnerPool.options.host);
  assert.equal(pool.options.port, fixtureOwnerPool.options.port);
  assert.equal(fixtureOwnerPool.options.database, 'postgres');
  assert.equal(pool.options.database, 'postgres');
  const { rows: [identity] } = await fixtureOwnerPool.query(`SELECT current_user AS role,
    current_database() AS database, inet_server_addr() AS address,
    current_setting('data_directory') AS data`);
  assert.equal(identity.role, 'tax_filing_case_schema_fixture');
  assert.equal(identity.database, 'postgres');
  assert.equal(identity.address, null);
  assert.equal(await realpath(identity.data), await realpath(path.join(pool.options.host, 'data')));
  const { rows: [runtimeIdentity] } = await pool.query(`SELECT current_user AS role,
    session_user AS login, current_database() AS database, inet_server_addr() AS address`);
  assert.equal(runtimeIdentity.role, pool.options.user);
  assert.equal(runtimeIdentity.login, pool.options.user);
  assert.equal(runtimeIdentity.database, 'postgres');
  assert.equal(runtimeIdentity.address, null);
  if (nativeBrowserOrigin !== undefined) {
    const url = new URL(nativeBrowserOrigin);
    assert.ok(url.origin === nativeBrowserOrigin && url.protocol === 'http:' && url.hostname === 'localhost' && url.port,
      'Native browser Auth requires the application’s exact localhost origin.');
  }
  if (nativeBrowserSignup) assert.ok(nativeBrowserOrigin && approvedDevelopmentS3Bucket === undefined,
    'Browser signup requires the disposable same-origin fixture with outbound requests disabled.');
  const signup = nativeBrowserSignup ? { email: `jambo-case-${randomUUID()}@example.invalid` } : undefined;

  const database = drizzle({ client: pool });
  const requests = new AsyncLocalStorage();
  const originals = new Map();
  function instrument(client) {
    if (originals.has(client)) return;
    const realQuery = client.query;
    originals.set(client, realQuery);
    client.query = function (query, ...args) {
      const observation = requests.getStore();
      if (!observation) return realQuery.call(client, query, ...args);
      const details = {
        sql: typeof query === 'string' ? query : query?.text ?? '',
        processId: client.processID,
      };
      observation.pids.add(details.processId);
      observation.queries.push(details); // Never retain bound values or tokens.
      const callback = args.at(-1);
      const run = () => requests.exit(() => {
        if (typeof callback !== 'function') return realQuery.call(client, query, ...args);
        return new Promise((resolve, reject) => {
          realQuery.call(client, query, ...args.slice(0, -1), (error, result) =>
            error ? reject(error) : resolve(result));
        });
      });
      // Hook queries used to inspect a lock wait must not recursively observe
      // themselves. Application continuations keep their own request context.
      const result = requests.exit(() => Promise.resolve().then(() =>
        observation.query ? observation.query(details, run) : run()));
      if (typeof callback === 'function') {
        result.then((value) => callback(null, value), callback);
        return;
      }
      return result;
    };
  }
  // Reopened runtimes reuse idle clients, so observe every checkout.
  pool.on('acquire', instrument);
  const first = await pool.connect();
  instrument(first);
  first.release();

  const savedNetwork = {
    fetch: globalThis.fetch,
    httpRequest: http.request, httpGet: http.get,
    httpsRequest: https.request, httpsGet: https.get,
  };
  function forbiddenNetwork() { throw new Error('External HTTP/network is forbidden in the tax filing case fixture'); }
  globalThis.fetch = forbiddenNetwork;
  http.request = forbiddenNetwork;
  http.get = forbiddenNetwork;
  if (approvedDevelopmentS3Bucket !== undefined) {
    assert.equal(process.env.JAMBO_INTAKE_STORAGE_BACKEND, 's3-development');
    assert.equal(approvedDevelopmentS3Bucket, process.env.JAMBO_INTAKE_S3_BUCKET);
    assert.match(approvedDevelopmentS3Bucket, /^jambo-finance-tax-dev-[a-z0-9-]+$/);
    https.request = function (options, ...args) {
      if (!permitsDevelopmentS3Request(options, approvedDevelopmentS3Bucket)) {
        const hostname = options?.hostname ?? options?.host;
        console.error('S3_FIXTURE_DIAG '+JSON.stringify({phase:'fixture-network-denial',
          endpoint: hostname === approvedDevelopmentS3Bucket + '.s3.us-east-2.amazonaws.com' ? 'bucket'
            : hostname === 'sts.us-east-2.amazonaws.com' ? 'sts' : 'other',
          method: ['GET','PUT','POST'].includes(options?.method) ? options.method : 'other'}));
        return forbiddenNetwork();
      }
      return savedNetwork.httpsRequest.call(https, options, ...args);
    };
  } else https.request = forbiddenNetwork;
  https.get = forbiddenNetwork;
  let closed = false;
  let browserAuth;
  function close() {
    if (closed) return;
    browserAuth?.dispose();
    pool.off('acquire', instrument);
    for (const [client, realQuery] of originals) client.query = realQuery;
    originals.clear();
    globalThis.fetch = savedNetwork.fetch;
    http.request = savedNetwork.httpRequest;
    http.get = savedNetwork.httpGet;
    https.request = savedNetwork.httpsRequest;
    https.get = savedNetwork.httpsGet;
    closed = true;
  }

  try {
    const compiled = new Map();
    for (const name of sourceNames) {
      const filename = path.join(appDirectory, 'src', `${name}.ts`);
      compiled.set(filename, typescript.transpileModule(await readFile(filename, 'utf8'), {
        compilerOptions: {
          module: typescript.ModuleKind.CommonJS,
          target: typescript.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
        fileName: filename,
      }).outputText);
    }
    const loaded = new Map();
    const databasePath = path.join(appDirectory, 'src/server/database.ts');
    const serverPath = path.join(appDirectory, 'src/server/authentication/server.ts');
    const configurationPath = path.join(appDirectory, 'src/configuration/authentication-access.ts');
    const aliases = new Map([
      ['@/configuration/authentication-access', configurationPath],
      ['@/server/tax-filing-cases/route-handler', path.join(appDirectory, 'src/server/tax-filing-cases/route-handler.ts')],
    ]);
    // The ordinary fixture keeps its synthetic Nginx profile. Browser requests
    // use the app's real loopback admission and need no synthetic proxy.
    const admissionEnvironment = Object.freeze(nativeBrowserOrigin
      ? { NODE_ENV: 'development', BETTER_AUTH_URL: nativeBrowserOrigin, JAMBO_LOCAL_AUTH_ENABLED: 'true' }
      : { NODE_ENV: 'production', BETTER_AUTH_URL: origin, HOSTNAME: 'localhost', PORT: '3000' });
    let auth;
    function load(filename) {
      if (filename === databasePath) return { getDatabase: () => database };
      if (filename === serverPath) return { getAuthentication: () => auth };
      // Permission-only suites isolate this side effect. The composed mail
      // suite supplies the actual caller-transaction writer and state queries.
      if (filename === path.join(appDirectory, 'src/server/tax-filing-cases/notifications.ts')) {
        return caseNotifications ?? {
          enqueueCaseReplyNotification: async () => 'not-requested',
          readCaseEmailDelivery: async () => new Map(),
          caseEmailDeliveryStates: () => sql`ARRAY[]::text[]`,
        };
      }
      if (filename === path.join(appDirectory, 'src/server/tax-filing-cases/staff-notices.ts')) {
        if (caseStaffNotices !== true) return caseStaffNotices ?? {
          recordCaseSupportAssignment: async () => {}, recordCaseClientReply: async () => {},
          readWorkspaceCaseStaffNotices: async ({ actor }) => ({ viewerUserId: actor.userId,
            viewerSessionId: actor.sessionId, notices: [], nextAfterId: null }),
        };
      }
      if (loaded.has(filename)) return loaded.get(filename).exports;
      assert.ok(compiled.has(filename), `Unexpected fixture source import: ${filename}`);
      const entry = { exports: {} };
      loaded.set(filename, entry);
      function requireSource(specifier) {
        if (specifier === 'server-only') return {};
        if (aliases.has(specifier)) return load(aliases.get(specifier));
        if (!specifier.startsWith('.')) return appRequire(specifier);
        if (specifier.endsWith('.ts')) {
          const target = path.resolve(path.dirname(filename), specifier);
          assert.ok(compiled.has(target), `Unexpected fixture source import: ${specifier}`);
          return load(target);
        }
        if (specifier.endsWith('.js')) {
          const base = path.resolve(path.dirname(filename), specifier.slice(0, -3));
          const target = [`${base}.ts`, `${base}.tsx`].find(candidate => compiled.has(candidate));
          assert.ok(target, `Unexpected fixture source import: ${specifier}`);
          return load(target);
        }
        return load(path.resolve(path.dirname(filename), `${specifier}.ts`));
      }
      if (filename === configurationPath) {
        const execute = new Function('require', 'module', 'exports', 'process', compiled.get(filename));
        execute(requireSource, entry, entry.exports, Object.freeze({ env: admissionEnvironment }));
      } else {
        const execute = new Function('require', 'module', 'exports', compiled.get(filename));
        execute(requireSource, entry, entry.exports);
      }
      return entry.exports;
    }
    const loadNamed = (name) => load(path.join(appDirectory, 'src', `${name}.ts`));
    const schema = loadNamed('database/authentication');
    const { authenticationOptions } = loadNamed('server/authentication/options');
    const { confirmLogout } = loadNamed('server/authentication/logout');
    const { createAuthenticationTransactionScope } = loadNamed('server/authentication/transaction-scope');
    const { createSessionReferences } = loadNamed('server/authentication/session-references');
    const { databaseWithTransactionScope, runAuthenticationTransaction } = createAuthenticationTransactionScope(database);
    const references = createSessionReferences(runAuthenticationTransaction);
    if (isolatedAppSecret !== undefined) {
      assert.ok(!signup && /^http:\/\/localhost:(?!3000$)\d+$/.test(nativeBrowserOrigin)
        && /^[a-zA-Z0-9_-]{64}$/.test(isolatedAppSecret), 'Only the disposable Next app can share its enrollment setting.');
    }
    if (captureRecovery) {
      assert.ok(typeof captureRecovery === 'function' && pool.options.user === 'fixture_support_recovery'
        && !nativeBrowserOrigin && !signup && !isolatedAppSecret && !approvedDevelopmentS3Bucket
        && !caseNotifications && !caseStaffNotices);
      // Exercise the deployed HTTPS checks in memory with the fixture's reserved .test host.
      browserAuth = await loadBrowserAuthentication(database, origin, undefined, undefined, captureRecovery);
    } else {
      browserAuth = nativeBrowserOrigin ? await loadBrowserAuthentication(database, nativeBrowserOrigin, signup, isolatedAppSecret) : undefined;
    }
    auth = browserAuth?.getAuthentication() ?? betterAuth({
      ...authenticationOptions,
      baseURL: origin,
      secret: 'synthetic-tax-filing-case-fixture-secret-for-isolated-tests-64-characters-12345',
      database: references.wrapAdapter(drizzleAdapter(databaseWithTransactionScope, { provider: 'pg', schema, transaction: true })),
      rateLimit: { ...authenticationOptions.rateLimit, enabled: false },
      logger: { disabled: true },
      plugins: [references.sessionReferenceTracking(), ...authenticationOptions.plugins, confirmLogout(databaseWithTransactionScope, runAuthenticationTransaction)],
      emailVerification: {
        ...authenticationOptions.emailVerification,
        sendVerificationEmail: async () => { throw new Error('Fixture email is forbidden'); },
      },
    });
    const context = await auth.$context;
    if (browserAuth) assert.ok(context.rateLimit.enabled && context.options.rateLimit.storage === 'database',
      'Browser Auth must keep the native database rate limiter.');
    const currentSession = loadNamed('server/authentication/current-session');
    const resourceSession = loadNamed('server/authentication/session-access');
    const { assertCurrentSupportStaff } = loadNamed('server/staff-session/support-eligibility');
    const support = loadNamed('server/tax-filing-cases/support-assignments');
    const creation = loadNamed('server/tax-filing-cases/creation');
    const conversations = loadNamed('server/tax-filing-cases/conversations');
    const inbox = loadNamed('server/tax-filing-cases/case-lists');
    const staffNotices = loadNamed('server/tax-filing-cases/staff-notices');
    const { readTaxFilingCaseSupportTeam, listAssignableSupportStaff } = loadNamed('server/tax-filing-cases/support-team');
    const { createCaseConversationOperations } = loadNamed('server/tax-filing-cases/conversation-operations');
    const { recheckTaxFilingCaseSessionAccess } = loadNamed('server/tax-filing-cases/session-access');
    const caseRoutes = Object.freeze({
      workspace: loadNamed('app/api/tax-filing-cases/workspace/route'),
      inbox: loadNamed('app/api/tax-filing-cases/inbox/route'),
    });
    let passwordHash;
    const people = new WeakMap();
    const signInOrigin = nativeBrowserOrigin ?? origin;
    const twoFactorCookieName = signup ? context.createAuthCookie('two_factor').name : undefined;
    const { parseCookies } = appRequire('better-auth/cookies');

    async function signedInPerson(id, email) {
      const response = await auth.api.signInEmail({
        headers: new Headers({ origin: signInOrigin, 'user-agent': 'in-process-tax-filing-case-fixture' }),
        body: { email, password }, asResponse: true,
      });
      assert.equal(response.status, 200, 'Native fixture sign-in must succeed');
      const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(';', 1)[0]);
      assert.ok(cookies.length > 0, 'Native sign-in must provide a signed session cookie');
      const body = await response.json();
      const { rows: [session] } = await pool.query('SELECT id, token FROM session WHERE user_id = $1 AND token = $2', [id, body.token]);
      assert.ok(session, 'Native sign-in must persist the fixture session');
      const person = {
        userId: id,
        headers: new Headers({ origin: signInOrigin, cookie: cookies.join('; '), 'user-agent': 'in-process-tax-filing-case-fixture' }),
        sessionId: session.id,
        token: session.token, // Synthetic fixture metadata only; never an app DTO.
      };
      people.set(person, { email, token: session.token });
      return person;
    }

    async function prepareBrowserSignIn(person) {
      assert.ok(browserAuth && people.has(person), 'Only a native browser fixture person can be enrolled.');
      const saved = await auth.api.getSession({ headers: person.headers, query: { disableCookieCache: true, disableRefresh: true } });
      assert.equal(saved?.user.id, person.userId);
      const email = saved.user.email;
      const cookies = new Map((person.headers.get('cookie') ?? '').split('; ').filter(Boolean).map(pair => {
        const equal = pair.indexOf('=');
        return [pair.slice(0, equal), pair.slice(equal + 1)];
      }));
      const requestHeaders = () => new Headers({ origin: signInOrigin, host: new URL(signInOrigin).host,
        ...(captureRecovery ? { 'x-forwarded-host': new URL(origin).host, 'x-forwarded-proto': 'https',
          'x-forwarded-port': '443', 'x-real-ip': '127.0.0.1' } : {}),
        cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '), 'sec-fetch-site': 'same-origin',
        'content-type': 'application/json', 'x-forwarded-for': '127.0.0.1' });
      async function enroll(pathname, body) {
        const request = new Request(signInOrigin + pathname, { method: 'POST', headers: requestHeaders(), body: JSON.stringify(body) });
        const admitted = browserAuth.admitAuthenticationRequest(request, 'native');
        assert.ok(admitted, 'Native browser enrollment must pass normal Auth admission.');
        const response = await auth.handler(admitted);
        await browserAuth.settle();
        assert.equal(response.status, 200, 'Native browser fixture enrollment must succeed.');
        for (const cookie of response.headers.getSetCookie()) {
          const [pair] = cookie.split(';'), equal = pair.indexOf('=');
          const name = pair.slice(0, equal), value = pair.slice(equal + 1);
          if (!value || /max-age=0/i.test(cookie)) cookies.delete(name); else cookies.set(name, value);
        }
        return response.json();
      }
      const enrollment = await enroll('/api/auth/two-factor/enable', { password });
      assert.ok(enrollment.recoveryCodesVersion, 'Native enrollment must return current recovery-code setup.');
      const getTotpCode = createBrowserTotpReader(enrollment.totpURI);
      await enroll('/api/auth/two-factor/verify-totp', { code: await getTotpCode() });
      const headers = requestHeaders();
      const acknowledged = await browserAuth.acknowledgeRecoveryCodes(headers, enrollment.recoveryCodesVersion);
      const ready = await browserAuth.readAccountSetupStatus(headers);
      assert.ok(ready.state === 'authenticated' && ready.setupComplete && ready.account.id === person.userId
        && ready.session.factorMethod === 'totp' && ready.session.id === acknowledged?.sessionId,
      'Native fixture enrollment and recovery acknowledgement must authorize the same actor.');
      const current = await auth.api.getSession({ headers, query: { disableCookieCache: true, disableRefresh: true } });
      assert.equal(current?.session.id, ready.session.id);
      const enrolledPerson = { userId: person.userId, sessionId: ready.session.id, token: current.session.token, headers };
      people.set(enrolledPerson, { email, token: enrolledPerson.token, control: people.get(person).control, browserEnabled: true });
      return { email, password, person: enrolledPerson, getTotpCode,
        ...(captureRecovery
          ? { backupCodes: enrollment.backupCodes } : {}) };
    }

    async function handleBrowserAuth(person, { pathname, method, headers, body }) {
      const browserPerson = people.get(person);
      const firstSignup = signup && person === signup;
      assert.ok(!closed && browserAuth && (browserPerson?.browserEnabled || firstSignup),
        'Only the planned browser fixture person can use the bridge.');
      const endpoints = new Map([['/api/auth/sign-in/email', 'POST'], ['/api/auth/two-factor/verify-totp', 'POST'],
        ['/api/auth/get-session', 'GET'], ['/api/onboarding/status', 'GET']]);
      if (firstSignup) {
        endpoints.set('/api/auth/sign-up/email', 'POST');
        endpoints.set('/api/auth/email-otp/verify-email', 'POST');
        endpoints.set('/api/auth/two-factor/enable', 'POST');
        endpoints.set('/api/onboarding/acknowledge-recovery-codes', 'POST');
      }
      const denied = (status = 403) => Response.json({}, { status, headers: { 'Cache-Control': 'private, no-store' } });
      if (endpoints.get(pathname) !== method) return denied(404);
      const browserHeaders = new Headers(headers), host = new URL(signInOrigin).host;
      if (browserHeaders.has('host') && browserHeaders.get('host') !== host) return denied();
      browserHeaders.set('host', host);
      if (!browserHeaders.has('x-forwarded-for')) browserHeaders.set('x-forwarded-for', '127.0.0.1');
      let json;
      if (method === 'POST') {
        if (browserHeaders.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
          || (browserHeaders.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity') return denied(415);
        json = typeof body === 'string' ? body : JSON.stringify(body);
        if (!json || Buffer.byteLength(json) > 8192) return denied(400);
        if (['/api/auth/sign-in/email', '/api/auth/sign-up/email', '/api/auth/email-otp/verify-email'].includes(pathname)) {
          const expectedEmail = firstSignup ? signup.email : browserPerson.email;
          try { if (JSON.parse(json)?.email !== expectedEmail) return denied(); }
          catch { return denied(400); }
        }
      } else if (body !== undefined) return denied(400);
      const request = new Request(signInOrigin + pathname, { method, headers: browserHeaders,
        ...(json === undefined ? {} : { body: json }) });
      const onboarding = pathname.startsWith('/api/onboarding/');
      const admitted = browserAuth.admitAuthenticationRequest(request, onboarding ? 'onboarding' : 'native');
      if (!admitted) return denied();
      const passwordSignIn = pathname === '/api/auth/sign-in/email';
      const verifyTotp = pathname === '/api/auth/two-factor/verify-totp';
      // Enrollment needs the verified session. A later sign-in can instead
      // present the exact pending cookie Better Auth issued for this address.
      const pendingSignIn = firstSignup && verifyTotp && signup.pendingChallengeCookie
        && parseCookies(admitted.headers.get('cookie') ?? '').get(twoFactorCookieName) === signup.pendingChallengeCookie;
      const needsSignupSession = method === 'POST' && (pathname.startsWith('/api/auth/two-factor/') || onboarding);
      if (firstSignup && (needsSignupSession || method === 'GET' && admitted.headers.has('cookie'))) {
        const current = await auth.api.getSession({ headers: admitted.headers,
          query: { disableCookieCache: true, disableRefresh: true } });
        if (current && current.user.email !== signup.email
          || needsSignupSession && !pendingSignIn && !current?.user.emailVerified) return denied();
      }
      if (firstSignup && passwordSignIn) signup.pendingChallengeCookie = undefined;
      const response = await (onboarding ? browserAuth.handleAccountSetupRequest(admitted, { origin: signInOrigin }) : auth.handler(admitted));
      await browserAuth.settle();
      if (firstSignup && passwordSignIn && response.ok) {
        const pair = response.headers.getSetCookie().find(cookie => cookie.startsWith(`${twoFactorCookieName}=`))?.split(';', 1)[0];
        if (pair) signup.pendingChallengeCookie = parseCookies(pair).get(twoFactorCookieName);
      }
      if (pendingSignIn && response.ok) signup.pendingChallengeCookie = undefined;
      if (firstSignup && pathname === '/api/auth/two-factor/enable' && response.ok) {
        signup.getTotpCode = createBrowserTotpReader((await response.clone().json()).totpURI);
      }
      response.headers.set('Cache-Control', 'private, no-store');
      return response;
    }

    const browserSignup = signup ? Object.freeze({
      email: signup.email,
      password,
      handleAuth: request => handleBrowserAuth(signup, request),
      takeVerificationCode() {
        const code = signup.verificationCode;
        assert.ok(!closed && code, 'The fictional verification message has not been captured or was already read.');
        signup.verificationCode = undefined;
        return code;
      },
      getTotpCode() {
        assert.ok(!closed && signup.getTotpCode, 'The fictional browser has not opened authenticator setup.');
        return signup.getTotpCode();
      },
      async verifyNewAccount(cookie) {
        assert.ok(typeof cookie === 'string' && cookie.length > 0 && cookie.length <= 8192,
          'Use the actual new browser account cookie.');
        const authHeaders = new Headers({ cookie, origin: signInOrigin });
        const response = await handleBrowserAuth(signup, { pathname: '/api/onboarding/status', method: 'GET', headers: authHeaders });
        assert.equal(response.status, 200, 'The new browser must pass native setup admission.');
        const setup = await response.json();
        assert.ok(setup.state === 'authenticated' && setup.setupComplete && setup.account.emailVerified
          && setup.account.email === signup.email && setup.session.factorMethod === 'totp',
        'The browser must hold the fully configured session for the planned fictional recipient.');
        const policy = await resourceSession.readSessionPolicyStatus(authHeaders);
        assert.ok(policy.policy === 'client' && ['active', 'warning'].includes(policy.state) && policy.reason === null,
          'The new browser must have an active Client session.');
        const { rows: [{ count }] } = await pool.query(
          'SELECT count(*)::int AS count FROM tax_filing_case WHERE created_by_user_id = $1', [setup.account.id]);
        assert.equal(count, 0, 'The new browser must reach Dashboard Start without a seeded case.');
        return { userId: setup.account.id, sessionId: setup.session.id, caseCount: count };
      },
    }) : undefined;

    async function signIn(person) {
      const saved = people.get(person);
      assert.ok(saved, 'Only a fixture-seeded person can create another session');
      return signedInPerson(person.userId, saved.email);
    }

    async function prepareNative(person) {
      const saved = people.get(person);
      assert.ok(saved, 'Native control session requires a fixture-seeded person');
      saved.control ??= await signIn(person);
      return saved.control;
    }

    async function seed({ id = randomUUID(), emailVerified = true } = {}) {
      passwordHash ??= await context.password.hash(password);
      const email = `tax-filing-case-${randomUUID()}@example.invalid`;
      await database.insert(schema.user).values({
        id, name: 'Synthetic Tax filing case Fixture', email, emailVerified: true,
      });
      await context.internalAdapter.createAccount({
        userId: id, accountId: id, providerId: 'credential', password: passwordHash,
      });
      const person = await signedInPerson(id, email);
      // Create the independent same-user control session before any race gate.
      // Native revocation must not try to sign in beneath a held tax filing case lock.
      await prepareNative(person);
      if (!emailVerified) await pool.query('UPDATE "user" SET email_verified = false WHERE id = $1', [id]);
      return person;
    }

    async function native(method, person) {
      const methods = {
        'sign-out': 'signOut',
        'revoke-session': 'revokeSession',
        'revoke-sessions': 'revokeSessions',
        'revoke-other-sessions': 'revokeOtherSessions',
      };
      assert.ok(Object.hasOwn(methods, method), 'Unknown native fixture handler');
      const saved = people.get(person);
      assert.ok(saved, 'Native operation requires a fixture-seeded person');
      const caller = method === 'sign-out' ? person : saved.control;
      assert.ok(caller, 'Prepare the native control session before starting a race');
      const response = await auth.api[methods[method]]({
        headers: caller.headers,
        ...(method === 'revoke-session' ? { body: { token: saved.token } } : {}),
        asResponse: true,
      });
      return { status: response.status, data: await response.json(), headers: response.headers };
    }

    function observe(work, query) {
      const observation = { pids: new Set(), queries: [], query };
      const done = requests.run(observation, () => Promise.resolve().then(work))
        .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
      return { done, pids: observation.pids, queries: observation.queries };
    }
    return { ...creation, ...support, ...conversations, ...inbox, ...staffNotices, ...currentSession, ...resourceSession, database,
      ...load(path.join(appDirectory, 'src/server/staff-session/policy-selection.ts')),
      ...load(path.join(appDirectory, 'src/server/staff-session/founder-evidence.ts')),
      assertCurrentSupportStaff,
      readTaxFilingCaseSupportTeam, listAssignableSupportStaff,
      readWorkspaceEntry: loadNamed('server/staff-workspace/access').readWorkspaceEntry,
      withWorkspaceActor: loadNamed('server/staff-workspace/access').withWorkspaceActor,
      withWorkspaceSessionRead: loadNamed('server/staff-workspace/access').withWorkspaceSessionRead,
      lockActiveMembershipForRead: loadNamed('server/staff-workspace/access').lockActiveMembershipForRead,
      lockWorkspaceCaseEligibility: loadNamed('server/staff-workspace/access').lockWorkspaceCaseEligibility,
      createCaseConversationOperations,
      recheckTaxFilingCaseSessionAccess,
      caseRoutes, caseRequestOrigin: signInOrigin,
      ...(captureRecovery ? { recoveryFixture: {
        admitAuthenticationRequest: browserAuth.admitAuthenticationRequest,
        handleAccountSetupRequest: browserAuth.handleAccountSetupRequest, settle: browserAuth.settle,
        getAuthentication: () => auth, authenticatorOptions: loadNamed('server/authentication/options').authenticatorOptions,
      } } : {}),
      ...(browserAuth ? { prepareBrowserSignIn, handleBrowserAuth } : {}),
      ...(browserSignup ? { browserSignup } : {}),
      seed, signIn, native, observe, close };
  } catch (error) {
    close();
    throw error;
  }
}
