// Owner-local test runtime. Never import this module from application code.
import assert from 'node:assert/strict';
import console from 'node:console';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { parseEnv } from 'node:util';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { validateLocalRuntimeUrl } from '../../scripts/prepare-local-tax-filing-cases.mjs';
import { getDisposableCaseDatabase } from './disposable-case-database.mjs';
import { createSyntheticSignupPlan, installSyntheticSignupPolicy } from '../authentication/synthetic-signup-policy.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const kitRequire = createRequire(await realpath(path.join(app, 'node_modules/drizzle-kit/bin.cjs')));
const { build } = kitRequire('esbuild');

export const productionCustomerFixtureOrigin = 'https://auth-customer.example.test';

export async function createLocalAuthRuntime({ origin, plannedEmails, disposableDatabase, additionalExports = '', productionCustomer = false, acceptRecipient = (email) =>
  /^jambo-case-[a-z0-9-]+@example.invalid$/.test(email) }) {
  const location = new URL(origin);
  if (productionCustomer) {
    assert.equal(origin, productionCustomerFixtureOrigin, 'Reserved HTTPS fixture origin required.');
    assert.ok(disposableDatabase, 'Owned disposable database required for the HTTPS fixture.');
  } else {
    assert.ok(['localhost', '127.0.0.1'].includes(location.hostname) && location.protocol === 'http:'
      && location.port && location.origin === origin, 'Explicit loopback test origin required.');
  }
  const disposable = disposableDatabase === undefined ? undefined : getDisposableCaseDatabase(disposableDatabase);
  const getPlannedSignupEmails = createSyntheticSignupPlan(plannedEmails, { allowDeferred: !productionCustomer });
  const mountedSourceFiles = productionCustomer ? [
    'scripts/customer-release-target.mjs',
    'src/app/api/auth/[...all]/route.ts', 'src/app/api/onboarding/[...action]/route.ts',
    'src/app/api/tax-filing-cases/conversation/route.ts', 'src/configuration/authentication-access.ts',
    'src/configuration/customer-release.ts',
    'src/features/authentication/continuation.ts', 'src/features/tax-filing-cases/client-routes.ts',
  ] : [];
  const serverSourceFiles = (await Promise.all(['src/database', 'src/server'].map(async folder =>
    (await readdir(path.join(app, folder), { recursive: true })).filter(name => name.endsWith('.ts'))
      .map(name => path.join(folder, name))))).flat();
  const sourceFiles = [...serverSourceFiles, ...mountedSourceFiles].sort();
  const sourceHashes = Object.freeze(Object.fromEntries(await Promise.all(sourceFiles.map(async name =>
    [name, createHash('sha256').update(await readFile(path.join(app, name))).digest('hex')]))));
  const stateKey = `__jamboLocalAuth${randomBytes(12).toString('hex')}`;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'jambo-local-auth-runtime-'));
  const state = globalThis[stateKey] = { messages: [], pending: new Set(), failures: 0, acceptRecipient, getPlannedSignupEmails };
  const savedConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  const fixtureEnvironment = ['DATABASE_URL', 'BETTER_AUTH_URL', 'BETTER_AUTH_SECRET', 'BETTER_AUTH_SECRETS', 'NODE_ENV',
    'HOSTNAME', 'PORT', 'PGOPTIONS', 'PGSERVICE', 'PGHOSTADDR'];
  const savedEnvironment = productionCustomer ? new Map(fixtureEnvironment.map(name => [name, process.env[name]])) : [];
  const mountedRouteExports = productionCustomer ? `
    export { POST as postNativeAuthentication, GET as getNativeAuthentication } from '../app/api/auth/[...all]/route';
    export { POST as postOnboarding, GET as getOnboarding } from '../app/api/onboarding/[...action]/route';
    export { POST as postClientCaseConversation } from '../app/api/tax-filing-cases/conversation/route';
    export { clientCaseConversationPath } from '../features/tax-filing-cases/client-routes';
    export { readAuthenticationContinuation, withAuthenticationContinuation } from '../features/authentication/continuation';
  ` : '';
  let nativeCalls = 0, nativeLogCount = 0, runtime;
  async function assertSourceUnchanged() {
    for (const name of sourceFiles) assert.equal(createHash('sha256').update(await readFile(path.join(app, name))).digest('hex'),
      sourceHashes[name], `The captured backend source changed: ${name}`);
  }
  async function native(work) {
    if (nativeCalls++ === 0) for (const key of Object.keys(savedConsole)) console[key] = () => { nativeLogCount++; };
    try { return await work(); }
    finally { if (--nativeCalls === 0) Object.assign(console, savedConsole); }
  }
  async function settle() {
    while (state.pending.size) await Promise.all([...state.pending]);
    assert.equal(state.failures, 0, 'Captured background email must complete.');
  }
  async function close() {
    const failures = [];
    try { await settle(); } catch { failures.push(new Error('LOCAL_BACKGROUND_TASK_FAILED')); }
    try { if (runtime) await runtime.getDatabase().$client.end(); } catch { failures.push(new Error('LOCAL_POOL_CLOSE_FAILED')); }
    state.messages.length = 0; delete globalThis[stateKey]; Object.assign(console, savedConsole);
    for (const [name, value] of savedEnvironment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    try { await rm(directory, { recursive: true, force: true }); } catch { failures.push(new Error('LOCAL_RUNTIME_REMOVE_FAILED')); }
    if (failures.length) throw new AggregateError(failures, 'Local runtime cleanup incomplete.');
  }
  try {
    // A disposable target is accepted only through this process's opaque owned
    // factory handle. It never broadens the existing-local URL allowlist.
    const target = disposable?.settings ?? { database: 'jambo_finance_development', runtimeRole: 'jambo_web_local',
      host: '127.0.0.1', port: 5433, migrationOwner: 'jambo_finance_migrator' };
    process.env.DATABASE_URL = disposable ? disposable.runtimeUrl
      : validateLocalRuntimeUrl(parseEnv(await readFile(path.join(app, '.env.development.local'), 'utf8')).DATABASE_URL);
    process.env.BETTER_AUTH_URL = origin;
    process.env.BETTER_AUTH_SECRET = randomBytes(48).toString('base64url');
    process.env.NODE_ENV = productionCustomer ? 'production' : 'development';
    if (productionCustomer) {
      // Match the trusted proxy's upstream settings without opening a listener.
      process.env.HOSTNAME = '127.0.0.1';
      process.env.PORT = '3000';
      delete process.env.BETTER_AUTH_SECRETS;
    }
    delete process.env.PGOPTIONS; delete process.env.PGSERVICE; delete process.env.PGHOSTADDR;
    const output = path.join(directory, 'runtime.mjs');
    await build({ stdin: { contents: `
      export { getAuthentication } from './authentication/server';
      export { resolveCurrentSession, recheckCurrentSession } from './authentication/current-session';
      export { getDatabase } from './database';
      export { createTaxFilingCase } from './tax-filing-cases/creation';
      export { createCaseConversationRequestHandler } from './tax-filing-cases/conversation-handler';
      ${mountedRouteExports}
      ${additionalExports}
    `, resolveDir: path.join(app, 'src/server'), loader: 'ts', sourcefile: 'local-auth-runtime.ts' },
    outfile: output, bundle: true, format: 'esm', platform: 'node', target: 'node24', jsx: 'automatic', logLevel: 'silent',
    plugins: [{ name: 'local-auth-boundaries', setup(builder) {
      installSyntheticSignupPolicy(builder, { appDirectory: app, stateKey });
      builder.onResolve({ filter: /^server-only$/ }, () => ({ path: 'server-only', namespace: 'fixture' }));
      builder.onResolve({ filter: /^next\/server$/ }, () => ({ path: 'after', namespace: 'fixture' }));
      builder.onResolve({ filter: /^\.\.\/email$/ }, ({ importer }) => importer.endsWith('/server/authentication/email.ts')
        ? { path: 'capture-email', namespace: 'fixture' } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: name }) => ({ contents: {
        'server-only': '',
        after: `export function after(work){const s=globalThis.${stateKey};let task;task=Promise.resolve(typeof work==='function'?work():work).catch(()=>{s.failures++}).finally(()=>s.pending.delete(task));s.pending.add(task);}`,
        'capture-email': `export async function sendEmail(message){const s=globalThis.${stateKey};if(!s.getPlannedSignupEmails().has(message.to)||!s.acceptRecipient(message.to))throw new Error('Only planned synthetic recipients allowed');s.messages.push(message);return 'local-capture';}`,
      }[name], loader: 'js' }));
      builder.onResolve({ filter: /^[^./]/ }, async ({ path: name, namespace, importer, kind, pluginData }) => {
        if (namespace === 'fixture' || name.startsWith('node:') || pluginData?.nativeResolution) return;
        const sourceAlias = productionCustomer && name.startsWith('@/');
        const target = sourceAlias ? path.join(app, 'src', name.slice(2)) : name;
        const resolved = await builder.resolve(target, { resolveDir: path.dirname(importer || path.join(app, 'package.json')),
          kind, pluginData: { nativeResolution: true } });
        return resolved.errors.length ? { errors: resolved.errors } : { path: resolved.path, external: !sourceAlias };
      });
    } }] });
    runtime = await import(pathToFileURL(output));
    await assertSourceUnchanged();
    const { rows: [identity] } = await runtime.getDatabase().$client.query(`SELECT current_database() AS database,
      current_user AS role,session_user AS login,host(inet_server_addr()) AS host,current_setting('port')::int AS port,
      r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
      pg_catalog.pg_has_role(current_user,$1,'MEMBER') AS migration_member,
      pg_catalog.has_schema_privilege(current_user,'public','CREATE') AS schema_create,
      pg_catalog.has_database_privilege(current_user,current_database(),'CREATE') AS database_create
      FROM pg_catalog.pg_roles r WHERE r.rolname=current_user`, [target.migrationOwner]);
    assert.ok(identity?.database === target.database && identity.role === target.runtimeRole
      && identity.login === identity.role && identity.host === (disposable ? null : target.host) && identity.port === target.port
      && ['rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls','migration_member','schema_create','database_create']
        .every((key) => identity[key] === false)
      && (!disposable || runtime.getDatabase().$client.options.connectionString === disposable.runtimeUrl),
    'Actual native runtime must use the restricted owned target.');
    const auth = runtime.getAuthentication();
    const context = await auth.$context;
    assert.ok(context.rateLimit.enabled === true && context.options.rateLimit.storage === 'database',
      'Native database rate limits remain enabled.');
    return { runtime, auth, directory, sourceHashes, assertSourceUnchanged, messages: state.messages, native, settle, close,
      logsWithheld: () => nativeLogCount };
  } catch (error) {
    try { await close(); } catch { /* Preserve the first failure; private runtime had no account writes. */ }
    throw error;
  }
}
