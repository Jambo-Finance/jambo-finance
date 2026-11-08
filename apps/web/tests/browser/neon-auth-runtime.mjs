// Operator test infrastructure only. Never imported by a product route.
// Connection approval, verified TLS, role checks and synthetic-row ownership
// belong to the caller. This module accepts no URL, password or cloud client.
import assert from 'node:assert/strict';
import console from 'node:console';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const kitRequire = createRequire(await realpath(path.join(app, 'node_modules/drizzle-kit/bin.cjs')));
const { build } = kitRequire('esbuild');
const environmentKeys = ['BETTER_AUTH_URL', 'BETTER_AUTH_SECRET', 'NODE_ENV'];
const consoleKeys = ['log', 'info', 'warn', 'error', 'debug'];
let activeRuntime;

export class NeonSyntheticRuntimeError extends Error {
  constructor(code) { super(code); this.name = 'NeonSyntheticRuntimeError'; this.code = code; }
}
function requireThat(value, code) { if (!value) throw new NeonSyntheticRuntimeError(code); }
function validateOrigin(value) {
  let location;
  try { location = new URL(value); } catch { throw new NeonSyntheticRuntimeError('SYNTHETIC_AUTH_ORIGIN_REQUIRED'); }
  const loopback = location.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(location.hostname)
    && location.port;
  const reserved = location.protocol === 'https:' && !location.port
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.example\.invalid$/.test(location.hostname);
  requireThat(value === location.origin && !location.username && !location.password && (loopback || reserved),
    'SYNTHETIC_AUTH_ORIGIN_REQUIRED');
}
function validateOptions(options) {
  requireThat(options && Object.getPrototypeOf(options) === Object.prototype
    && Object.keys(options).length === 3
    && ['database', 'origin', 'plannedEmails'].every(key => Object.hasOwn(options, key)), 'SYNTHETIC_AUTH_OPTIONS_REQUIRED');
  const { database, origin, plannedEmails } = options;
  requireThat(database && typeof database.transaction === 'function'
    && database.$client && typeof database.$client.query === 'function'
    && typeof database.$client.connect === 'function', 'CALLER_OWNED_DATABASE_REQUIRED');
  validateOrigin(origin);
  requireThat(Array.isArray(plannedEmails) && plannedEmails.length > 0 && plannedEmails.length <= 16
    && Array.from(plannedEmails).every(email => typeof email === 'string'
      && /^[a-z0-9][a-z0-9._+-]{0,63}@example\.invalid$/.test(email))
    && new Set(plannedEmails).size === plannedEmails.length, 'EXACT_SYNTHETIC_RECIPIENT_PLAN_REQUIRED');
}

/** Caller supplies an already-approved Drizzle instance. Its pool remains caller-owned. */
export async function createNeonSyntheticAuthRuntime(options) {
  validateOptions(options);
  requireThat(!activeRuntime, 'ONE_SYNTHETIC_AUTH_RUNTIME_PER_PROCESS');
  const { database, origin, plannedEmails } = options;
  const stateKey = `__jamboNeonSyntheticAuth${randomBytes(16).toString('hex')}`;
  activeRuntime = stateKey; // Reserve before the first await, including compilation.
  const state = { database, messages: [], pending: new Set(), failures: 0,
    plannedEmails: new Set(plannedEmails), closed: false };
  globalThis[stateKey] = state;
  const savedEnvironment = Object.fromEntries(environmentKeys.map(key => [key, process.env[key]]));
  const savedConsole = Object.fromEntries(consoleKeys.map(key => [key, console[key]]));
  let directory, nativeCalls = 0, nativeLogCount = 0, runtime;
  let sourceHashes;

  async function assertSourceUnchanged() {
    requireThat(sourceHashes, 'SYNTHETIC_AUTH_SOURCE_CAPTURE_REQUIRED');
    for (const [name, digest] of Object.entries(sourceHashes)) {
      requireThat(createHash('sha256').update(await readFile(path.join(app, name))).digest('hex') === digest,
        'SYNTHETIC_AUTH_SOURCE_CHANGED');
    }
  }
  async function native(work) {
    requireThat(!state.closed && typeof work === 'function', 'SYNTHETIC_AUTH_RUNTIME_CLOSED');
    if (nativeCalls++ === 0) for (const key of consoleKeys) console[key] = () => { nativeLogCount++; };
    try { return await work(); }
    finally { if (--nativeCalls === 0) Object.assign(console, savedConsole); }
  }
  async function settle() {
    while (state.pending.size) await Promise.all([...state.pending]);
    requireThat(state.failures === 0, 'SYNTHETIC_AUTH_BACKGROUND_TASK_FAILED');
  }
  let closing;
  async function close() {
    if (closing) return closing;
    closing = (async () => {
      state.closed = true;
      const failures = [];
      try { await settle(); } catch { failures.push(new NeonSyntheticRuntimeError('SYNTHETIC_AUTH_BACKGROUND_TASK_FAILED')); }
      state.messages.length = 0;
      delete globalThis[stateKey];
      Object.assign(console, savedConsole);
      for (const key of environmentKeys) {
        if (savedEnvironment[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnvironment[key];
      }
      if (activeRuntime === stateKey) activeRuntime = undefined;
      try { if (directory) await rm(directory, { recursive: true, force: true }); }
      catch { failures.push(new NeonSyntheticRuntimeError('SYNTHETIC_AUTH_RUNTIME_REMOVE_FAILED')); }
      if (failures.length) throw new AggregateError(failures, 'Synthetic Auth runtime cleanup incomplete.');
      // Deliberately no database.$client.end(): the caller owns its TLS pool,
      // transaction/cleanup connections and their separate shutdown order.
    })();
    return closing;
  }

  try {
    const sourceFiles = (await Promise.all(['src/database', 'src/server-adapters'].map(async folder =>
      (await readdir(path.join(app, folder), { recursive: true })).filter(name => name.endsWith('.ts'))
        .map(name => path.join(folder, name))))).flat().sort();
    sourceHashes = Object.freeze(Object.fromEntries(await Promise.all(sourceFiles.map(async name =>
      [name, createHash('sha256').update(await readFile(path.join(app, name))).digest('hex')]))));
    directory = await mkdtemp(path.join(os.tmpdir(), 'jambo-neon-synthetic-auth-'));
    // Run only in the caller's dedicated test process. These three values are
    // ephemeral, restored on close; DATABASE_URL and the app singleton are never read or set.
    process.env.BETTER_AUTH_URL = origin;
    process.env.BETTER_AUTH_SECRET = randomBytes(48).toString('base64url');
    process.env.NODE_ENV = 'test';
    const output = path.join(directory, 'runtime.mjs');
    const databasePath = path.join(app, 'src/server-adapters/database.ts');
    await build({ stdin: { contents: `
      export { getAuthentication } from './authentication/server';
      export { getDatabase } from './database';
      export { resolveCurrentSession, recheckCurrentSession } from './authentication/current-session';
      export { readSessionPolicyStatus, recheckSessionAccess, recordSessionActivity, lockCurrentSignIn } from './authentication/resource-session';
      export { acknowledgeRecoveryCodes } from './authentication/recovery-code-acknowledgement';
      export { readOnboardingStatus } from './authentication/onboarding';
      export { handleOnboardingRequest } from './authentication/onboarding-http';
      export { createTaxFilingCase } from './tax-filing-cases/creation';
      export { listTaxFilingCases } from './tax-filing-cases/inbox';
      export { assignSupport, revokeSupport } from './tax-filing-cases/support';
      export { readTaxFilingCaseWorkspace, replyAsStaff, replyAsClient } from './tax-filing-cases/conversations';
      export { readTaxFilingCaseSupportTeam, listAssignableSupportStaff } from './tax-filing-cases/team';
      export { createTaxFilingCaseWorkspacePort } from './tax-filing-cases/workspace';
      export { createTaxFilingWorkspaceRequestHandler } from './tax-filing-cases/workspace-http';
      export { recheckSetupForTaxFilingCase } from './tax-filing-cases/casepolicy';
      export { createStaffSessionRequestHandler } from './staff-session/http';
      export { assertCurrentSupportStaff } from './staff-session/access';
    `, resolveDir: path.join(app, 'src/server-adapters'), loader: 'ts', sourcefile: 'neon-synthetic-runtime.ts' },
    outfile: output, bundle: true, format: 'esm', platform: 'node', target: 'node24', logLevel: 'silent',
    plugins: [{ name: 'neon-synthetic-runtime-boundaries', setup(builder) {
      builder.onResolve({ filter: /^(?:\.|\/)/ }, args => {
        const candidate = path.resolve(args.resolveDir, args.path);
        return candidate === databasePath || `${candidate}.ts` === databasePath
          ? { path: 'caller-database', namespace: 'neon-synthetic' } : undefined;
      });
      builder.onResolve({ filter: /^server-only$/ }, () => ({ path: 'server-only', namespace: 'neon-synthetic' }));
      builder.onResolve({ filter: /^next\/server$/ }, () => ({ path: 'after', namespace: 'neon-synthetic' }));
      builder.onResolve({ filter: /^\.\.\/email$/ }, ({ importer }) => importer.endsWith('/server-adapters/authentication/email.ts')
        ? { path: 'capture-email', namespace: 'neon-synthetic' } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'neon-synthetic' }, ({ path: name }) => ({ contents: {
        'server-only': '',
        'caller-database': `export function getDatabase(){const s=globalThis.${stateKey};if(!s||s.closed)throw new Error('SYNTHETIC_AUTH_RUNTIME_CLOSED');return s.database;}`,
        after: `export function after(work){const s=globalThis.${stateKey};if(!s||s.closed)throw new Error('SYNTHETIC_AUTH_RUNTIME_CLOSED');let task;task=Promise.resolve(typeof work==='function'?work():work).catch(()=>{s.failures++}).finally(()=>s.pending.delete(task));s.pending.add(task);}`,
        'capture-email': `export async function sendEmail(message){const s=globalThis.${stateKey};if(!s||s.closed||!message||!s.plannedEmails.has(message.to)||typeof message.subject!=='string'||typeof message.text!=='string')throw new Error('EXACT_SYNTHETIC_RECIPIENT_PLAN_REQUIRED');s.messages.push({...message});return 'synthetic-local-capture';}`,
      }[name], loader: 'js' }));
      builder.onResolve({ filter: /^[^./]/ }, async ({ path: name, namespace, importer, kind, pluginData }) => {
        if (namespace === 'neon-synthetic' || name.startsWith('node:') || pluginData?.nativeResolution) return;
        const resolved = await builder.resolve(name, { resolveDir: path.dirname(importer || path.join(app, 'package.json')),
          kind, pluginData: { nativeResolution: true } });
        return resolved.errors.length ? { errors: resolved.errors } : { path: resolved.path, external: true };
      });
    } }] });
    runtime = await import(pathToFileURL(output));
    await assertSourceUnchanged();
    assert.equal(runtime.getDatabase(), database, 'The exact caller-owned database must replace the app singleton.');
    const auth = runtime.getAuthentication();
    const context = await auth.$context;
    requireThat(context.rateLimit.enabled === true && context.options.rateLimit.storage === 'database',
      'NATIVE_DATABASE_LIMITER_REQUIRED');
    return Object.freeze({ runtime, auth, directory, sourceHashes, native, settle, close,
      assertSourceUnchanged, messages: state.messages, logsWithheld: () => nativeLogCount });
  } catch (error) {
    try { await close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Synthetic Auth setup and cleanup failed.', { cause: cleanupError }); }
    throw error;
  }
}
