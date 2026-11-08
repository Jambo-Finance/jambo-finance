// Owner-local test runtime. Never import this module from application code.
import assert from 'node:assert/strict';
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { parseEnv } from 'node:util';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { validateLocalRuntimeUrl } from '../../scripts/prepare-local-tax-filing-cases.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const kitRequire = createRequire(await realpath(path.join(app, 'node_modules/drizzle-kit/bin.cjs')));
const { build } = kitRequire('esbuild');

export async function createLocalAuthRuntime({ origin, additionalExports = '', acceptRecipient = (email) =>
  /^jambo-case-[a-z0-9-]+@example.invalid$/.test(email) }) {
  const location = new URL(origin);
  assert.ok(['localhost', '127.0.0.1'].includes(location.hostname) && location.protocol === 'http:'
    && location.port && location.origin === origin, 'Explicit loopback test origin required.');
  const stateKey = `__jamboLocalAuth${randomBytes(12).toString('hex')}`;
  const state = globalThis[stateKey] = { messages: [], pending: new Set(), failures: 0, acceptRecipient };
  const directory = await mkdtemp(path.join(os.tmpdir(), 'jambo-local-auth-runtime-'));
  const savedConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  let nativeCalls = 0, nativeLogCount = 0, runtime;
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
    try { await rm(directory, { recursive: true, force: true }); } catch { failures.push(new Error('LOCAL_RUNTIME_REMOVE_FAILED')); }
    if (failures.length) throw new AggregateError(failures, 'Local runtime cleanup incomplete.');
  }
  try {
    const settings = parseEnv(await readFile(path.join(app, '.env.development.local'), 'utf8'));
    process.env.DATABASE_URL = validateLocalRuntimeUrl(settings.DATABASE_URL);
    process.env.BETTER_AUTH_URL = origin;
    process.env.BETTER_AUTH_SECRET = randomBytes(48).toString('base64url');
    process.env.NODE_ENV = 'development';
    delete process.env.PGOPTIONS; delete process.env.PGSERVICE; delete process.env.PGHOSTADDR;
    const output = path.join(directory, 'runtime.mjs');
    await build({ stdin: { contents: `
      export { getAuthentication } from './authentication/server';
      export { resolveCurrentSession } from './authentication/current-session';
      export { getDatabase } from './database';
      export { createTaxFilingCase } from './tax-filing-cases/creation';
      export { createTaxFilingWorkspaceRequestHandler } from './tax-filing-cases/workspace-http';
      ${additionalExports}
    `, resolveDir: path.join(app, 'src/server-adapters'), loader: 'ts', sourcefile: 'local-auth-runtime.ts' },
    outfile: output, bundle: true, format: 'esm', platform: 'node', target: 'node24', logLevel: 'silent',
    plugins: [{ name: 'local-auth-boundaries', setup(builder) {
      builder.onResolve({ filter: /^server-only$/ }, () => ({ path: 'server-only', namespace: 'fixture' }));
      builder.onResolve({ filter: /^next\/server$/ }, () => ({ path: 'after', namespace: 'fixture' }));
      builder.onResolve({ filter: /^\.\.\/email$/ }, ({ importer }) => importer.endsWith('/server-adapters/authentication/email.ts')
        ? { path: 'capture-email', namespace: 'fixture' } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: name }) => ({ contents: {
        'server-only': '',
        after: `export function after(work){const s=globalThis.${stateKey};let task;task=Promise.resolve(typeof work==='function'?work():work).catch(()=>{s.failures++}).finally(()=>s.pending.delete(task));s.pending.add(task);}`,
        'capture-email': `export async function sendEmail(message){const s=globalThis.${stateKey};if(!s.acceptRecipient(message.to))throw new Error('Only planned synthetic recipients allowed');s.messages.push(message);return 'local-capture';}`,
      }[name], loader: 'js' }));
      builder.onResolve({ filter: /^[^./]/ }, async ({ path: name, namespace, importer, kind, pluginData }) => {
        if (namespace === 'fixture' || name.startsWith('node:') || pluginData?.nativeResolution) return;
        const resolved = await builder.resolve(name, { resolveDir: path.dirname(importer || path.join(app, 'package.json')),
          kind, pluginData: { nativeResolution: true } });
        return resolved.errors.length ? { errors: resolved.errors } : { path: resolved.path, external: true };
      });
    } }] });
    runtime = await import(pathToFileURL(output));
    const { rows: [identity] } = await runtime.getDatabase().$client.query(`SELECT current_database() AS database,
      current_user AS role,session_user AS login,host(inet_server_addr()) AS host,inet_server_port() AS port,
      r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
      pg_catalog.pg_has_role(current_user,'jambo_finance_migrator','MEMBER') AS migration_member,
      pg_catalog.has_schema_privilege(current_user,'public','CREATE') AS schema_create,
      pg_catalog.has_database_privilege(current_user,current_database(),'CREATE') AS database_create
      FROM pg_catalog.pg_roles r WHERE r.rolname=current_user`);
    assert.ok(identity?.database === 'jambo_finance_development' && identity.role === 'jambo_web_local'
      && identity.login === identity.role && identity.host === '127.0.0.1' && identity.port === 5433
      && ['rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls','migration_member','schema_create','database_create']
        .every((key) => identity[key] === false), 'Actual native runtime must use the restricted local target.');
    const auth = runtime.getAuthentication();
    const context = await auth.$context;
    assert.ok(context.rateLimit.enabled === true && context.options.rateLimit.storage === 'database',
      'Native database rate limits remain enabled.');
    return { runtime, auth, directory, messages: state.messages, native, settle, close,
      logsWithheld: () => nativeLogCount };
  } catch (error) {
    try { await close(); } catch { /* Preserve the first failure; private runtime had no account writes. */ }
    throw error;
  }
}
