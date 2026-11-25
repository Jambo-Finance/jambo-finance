import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';

const appDirectory = fileURLToPath(new URL('../../', import.meta.url));
const appRequire = createRequire(path.join(appDirectory, 'package.json'));
const typescript = appRequire('typescript');
const { drizzle } = appRequire('drizzle-orm/node-postgres');
const { sql } = appRequire('drizzle-orm');
const { drizzleAdapter } = appRequire('better-auth/adapters/drizzle');
const { betterAuth } = appRequire('better-auth/minimal');
const { Headers } = globalThis;
const origin = 'https://tax-filing-case-fixture.example.test';
const password = 'Synthetic-Tax-Filing-Case-Fixture-Password-92!';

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

export async function createRuntime(pool, { fixtureOwnerPool = pool, caseNotifications, caseStaffNotices } = {}) {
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
  https.request = forbiddenNetwork;
  https.get = forbiddenNetwork;
  let closed = false;
  function close() {
    if (closed) return;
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
    // Only this compiled configuration sees a synthetic Nginx profile. Do not
    // change process.env or load any private application environment file.
    const admissionEnvironment = Object.freeze({ NODE_ENV: 'production', BETTER_AUTH_URL: origin,
      HOSTNAME: 'localhost', PORT: '3000' });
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
    auth = betterAuth({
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

    async function signedInPerson(id, email) {
      const response = await auth.api.signInEmail({
        headers: new Headers({ origin, 'user-agent': 'in-process-tax-filing-case-fixture' }),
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
        headers: new Headers({ origin, cookie: cookies.join('; '), 'user-agent': 'in-process-tax-filing-case-fixture' }),
        sessionId: session.id,
        token: session.token, // Synthetic fixture metadata only; never an app DTO.
      };
      people.set(person, { email, token: session.token });
      return person;
    }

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
      caseRoutes, caseRequestOrigin: origin,
      seed, signIn, native, observe, close };
  } catch (error) {
    close();
    throw error;
  }
}
