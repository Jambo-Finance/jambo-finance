// Explicit local integration runner. It is never imported by an application route.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { parseEnv } from 'node:util';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { prepareLocalTaxFilingCases, seedSyntheticAccounts, provisionSyntheticFounders,
  approveSyntheticStaff, cleanupSyntheticAccounts } from '../../scripts/prepare-local-tax-filing-cases.mjs';
import { startWorkspaceHost } from './workspace-host.mjs';

const app = fileURLToPath(new URL('../../', import.meta.url));
const root = path.resolve(app, '../..');
const { Headers, Request, Response } = globalThis;
const requireApp = createRequire(path.join(app, 'package.json'));
const requireAuth = createRequire(requireApp.resolve('better-auth'));
const kitRequire = createRequire(await realpath(path.join(app, 'node_modules/drizzle-kit/bin.cjs')));
const { build } = kitRequire('esbuild');
const args = process.argv.slice(2);
assert.ok(args.length <= 1 && (!args.length || ['--preview', '--apply'].includes(args[0])), 'Use --preview (default) or --apply.');
const prepared = await prepareLocalTaxFilingCases({ mode: args[0] === '--apply' ? 'apply' : 'preview' });
console.log(JSON.stringify({ status: prepared.status, target: prepared.target, migrations: prepared.history.length,
  tables: prepared.tables.length, authPermissionsUnchanged: true }));
if (args[0] !== '--apply') process.exit(0);

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

const port = await freePort();
const origin = `http://127.0.0.1:${port}`;
const capability = randomBytes(32).toString('base64url');
const stateKey = `__jamboLocalCase${randomBytes(8).toString('hex')}`;
const state = globalThis[stateKey] = { messages: [], pending: new Set(), failures: 0 };
const runDirectory = await mkdtemp(path.join(root, '.local/tax-filing-case-browser-'));
const compiledDirectory = await mkdtemp(path.join(os.tmpdir(), 'jambo-local-case-runtime-'));
let runtime, accounts, bridge, runFailure;
let seedProgress;
const caseIds = [];
const lostReceipts = new Set();
const rateLimitKeys = new Set();
let observedRateLimitKeys = [];
const oldConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
let nativeLogCount = 0;
let nativeCalls = 0;
async function native(work) {
  // Concurrent requests share the process console. Restore it only after the
  // final native operation finishes, never while another operation is active.
  if (nativeCalls++ === 0) for (const key of Object.keys(oldConsole)) console[key] = () => { nativeLogCount++; };
  try { return await work(); }
  finally { if (--nativeCalls === 0) Object.assign(console, oldConsole); }
}
async function settle() {
  while (state.pending.size) await Promise.all([...state.pending]);
  assert.equal(state.failures, 0, 'Captured background email must complete.');
}
const headersFor = (person) => new Headers({ origin, cookie: person.cookie, 'x-forwarded-for': person.ip });
const json = (value, status = 200, headers = {}) => Response.json(value, {
  status, headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
});

async function saveManifest() {
  const people = accounts ? [...accounts.founders, accounts.staff, accounts.client] : [];
  await writeFile(path.join(runDirectory, 'fixture.json'), JSON.stringify({
    runId: accounts?.runId ?? seedProgress?.runId,
    plannedEmails: seedProgress?.plannedEmails ?? [], users: seedProgress?.users ?? [],
    nativeRequests: seedProgress?.nativeRequests ?? [],
    accounts: people.map(({ userId, email, ip }) => ({ userId, email, ip })), caseIds,
    founderRequestId: accounts?.founderRequestId,
    rateLimitKeys: [...rateLimitKeys], observedRateLimitKeys,
  }, null, 2) + '\n', { mode: 0o600 });
}

function readIncoming(incoming) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    const fail = (statusCode) => finish(Object.assign(new Error('LOCAL_REQUEST_BODY_REJECTED'), { statusCode }));
    const onData = (chunk) => {
      size += chunk.length;
      if (size > 204_800) { incoming.pause(); fail(413); }
      else chunks.push(chunk);
    };
    const onEnd = () => finish(null, Buffer.concat(chunks, size));
    const onError = () => fail(400);
    const timeout = setTimeout(() => { incoming.pause(); fail(408); }, 5_000);
    function finish(error, value) {
      clearTimeout(timeout);
      incoming.removeListener('data', onData); incoming.removeListener('end', onEnd);
      incoming.removeListener('error', onError); incoming.removeListener('aborted', onError);
      if (error) reject(error); else resolve(value);
    }
    incoming.on('data', onData); incoming.once('end', onEnd);
    incoming.once('error', onError); incoming.once('aborted', onError);
  });
}

try {
  const settings = parseEnv(await readFile(path.join(app, '.env.development.local'), 'utf8'));
  process.env.DATABASE_URL = settings.DATABASE_URL;
  process.env.BETTER_AUTH_URL = origin;
  process.env.BETTER_AUTH_SECRET = randomBytes(48).toString('base64url');
  process.env.NODE_ENV = 'development';
  delete process.env.PGOPTIONS; delete process.env.PGSERVICE; delete process.env.PGHOSTADDR;
  const output = path.join(compiledDirectory, 'runtime.mjs');
  await build({ stdin: { contents: `
    export { getAuthentication } from './authentication/server';
    export { resolveCurrentSession } from './authentication/current-session';
    export { getDatabase } from './database';
    export { createTaxFilingCase } from './tax-filing-cases/creation';
    export { createTaxFilingWorkspaceRequestHandler } from './tax-filing-cases/workspace-http';
  `, resolveDir: path.join(app, 'src/server-adapters'), loader: 'ts', sourcefile: 'local-case-runtime.ts' },
  outfile: output, bundle: true, format: 'esm', platform: 'node', target: 'node24', logLevel: 'silent',
  plugins: [{ name: 'local-case-boundaries', setup(builder) {
    builder.onResolve({ filter: /^server-only$/ }, () => ({ path: 'server-only', namespace: 'fixture' }));
    builder.onResolve({ filter: /^next\/server$/ }, () => ({ path: 'after', namespace: 'fixture' }));
    builder.onResolve({ filter: /^\.\.\/email$/ }, ({ importer }) => importer.endsWith('/server-adapters/authentication/email.ts')
      ? { path: 'capture-email', namespace: 'fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: name }) => ({ contents: {
      'server-only': '',
      after: `export function after(work){const s=globalThis.${stateKey};let task;task=Promise.resolve(typeof work==='function'?work():work).catch(()=>{s.failures++}).finally(()=>s.pending.delete(task));s.pending.add(task);}`,
      'capture-email': `export async function sendEmail(message){if(!/^jambo-case-[a-z0-9-]+@example.invalid$/.test(message.to))throw new Error('Only synthetic recipients allowed');globalThis.${stateKey}.messages.push(message);return 'local-capture';}`,
    }[name], loader: 'js' }));
    builder.onResolve({ filter: /^[^./]/ }, async ({ path: name, namespace, importer, kind, pluginData }) => {
      if (namespace === 'fixture' || name.startsWith('node:') || pluginData?.nativeResolution) return;
      const resolved = await builder.resolve(name, { resolveDir: path.dirname(importer || path.join(app, 'package.json')),
        kind, pluginData: { nativeResolution: true } });
      return resolved.errors.length ? { errors: resolved.errors } : { path: resolved.path, external: true };
    });
  } }] });
  runtime = await import(pathToFileURL(output));
  // Prove the *actual imported runtime* uses the restricted target before native
  // Auth writes. A valid URL checked by a different helper is not enough.
  const { rows: [databaseIdentity] } = await runtime.getDatabase().$client.query(`
    SELECT current_database() AS database, current_user AS role, session_user AS login,
      host(inet_server_addr()) AS host, inet_server_port() AS port,
      r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls,
      pg_catalog.pg_has_role(current_user,'jambo_finance_migrator','MEMBER') AS migration_member,
      pg_catalog.has_schema_privilege(current_user,'public','CREATE') AS schema_create,
      pg_catalog.has_database_privilege(current_user,current_database(),'CREATE') AS database_create
    FROM pg_catalog.pg_roles r WHERE r.rolname=current_user`);
  assert.ok(databaseIdentity && databaseIdentity.database === prepared.target.database
    && databaseIdentity.role === prepared.target.runtimeRole && databaseIdentity.login === databaseIdentity.role
    && databaseIdentity.host === prepared.target.host && databaseIdentity.port === prepared.target.port
    && ['rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'rolbypassrls',
      'migration_member', 'schema_create', 'database_create'].every((key) => databaseIdentity[key] === false),
  'Actual native runtime must use the exact restricted local database role.');
  const auth = runtime.getAuthentication();
  const context = await auth.$context;
  assert.ok(context.rateLimit.enabled === true && context.options.rateLimit.storage === 'database',
    'Native database rate limiting must remain enabled.');
  const { normalizeIP, createRateLimitKey } = await import(pathToFileURL(requireAuth.resolve('@better-auth/core/utils/ip')));
  async function recordNativeRequest({ ip, path: endpoint }) {
    assert.ok(typeof ip === 'string' && ip.startsWith('2001:db8:')
      && ['/sign-up/email', '/verify-email', '/sign-in/email', '/sign-out'].includes(endpoint),
    'Only owned native fixture request keys may be tracked.');
    const key = createRateLimitKey(normalizeIP(ip), endpoint);
    if (!rateLimitKeys.has(key)) {
      const existing = await runtime.getDatabase().$client.query('SELECT id FROM public.rate_limit WHERE key=$1', [key]);
      assert.equal(existing.rows.length, 0, 'A new fixture key must not already belong to another request.');
      rateLimitKeys.add(key);
    }
    await saveManifest();
  }
  async function observeRateKeys() {
    observedRateLimitKeys = (await runtime.getDatabase().$client.query(
      'SELECT key FROM public.rate_limit WHERE key=ANY($1::text[]) ORDER BY key', [[...rateLimitKeys]],
    )).rows.map(({ key }) => key);
    await saveManifest();
  }
  accounts = await native(() => seedSyntheticAccounts({ auth, origin, settle,
    onProgress: async (progress) => { seedProgress = progress; await saveManifest(); },
    onNativeRequest: recordNativeRequest,
    takeVerificationUrl(email) {
      const message = state.messages.find((item) => item.to === email);
      assert.ok(message, 'Captured verification email required.');
      return message.text.match(/http:\/\/[^\s]+/)?.[0];
    } }));
  // The manifest contains IDs for exact cleanup, never cookies/passwords/tokens.
  await observeRateKeys();
  await provisionSyntheticFounders({ accounts });
  await approveSyntheticStaff({ accounts, auth, origin });
  const filing = await native(() => runtime.createTaxFilingCase(headersFor(accounts.client), {
    taxYear: 2026, serviceCode: 'individual_return', creationRequestId: randomUUID(),
  }));
  caseIds.push(filing.taxFilingCase.id);
  await saveManifest();
  console.log(JSON.stringify({ status: 'prepared', syntheticAccounts: 4, taxFilingCases: caseIds.length,
    databaseRole: 'jambo_web_local', outgoingEmail: 'captured locally', publicRoutes: 'unchanged/closed' }));

  // Deliberately limited local policy: proves current account/session and case
  // authorization. It does not implement the unfinished production MFA/idle gate.
  const handleWorkspace = runtime.createTaxFilingWorkspaceRequestHandler({ origin,
    assertResourceAccess: async (headers) => { await runtime.resolveCurrentSession(headers); } });
  const selections = { founder1: accounts.founders[0], founder2: accounts.founders[1], staff: accounts.staff, client: accounts.client };
  async function fixture(request) {
    if (request.headers.get('origin') !== origin || request.headers.get('content-type') !== 'application/json') return json({}, 403);
    const text = await request.text();
    if (Buffer.byteLength(text) > 1024) return json({}, 413);
    let input;
    try { input = JSON.parse(text); } catch { return json({}, 400); }
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['operation', 'account'].includes(key))) return json({}, 400);
    if (input.operation === 'login' && Object.hasOwn(selections, input.account)) {
      const person = selections[input.account];
      await runtime.resolveCurrentSession(headersFor(person));
      const result = json({ selected: input.account });
      for (const cookie of person.setCookies) result.headers.append('set-cookie', cookie);
      return result;
    }
    const binding = await runtime.resolveCurrentSession(request.headers);
    if (input.operation === 'loseReplyResponse') { lostReceipts.add(binding.sessionId); return json({ armed: true }); }
    if (input.operation === 'revoke') {
      const person = Object.values(selections).find((candidate) => candidate.userId === binding.userId);
      assert.ok(person, 'Only a current synthetic fixture account may be revoked.');
      await recordNativeRequest({ ip: person.ip, path: '/sign-out' });
      const authHeaders = new Headers(request.headers);
      authHeaders.set('x-forwarded-for', person.ip);
      const result = await auth.handler(new Request(`${origin}/api/auth/sign-out`, {
        method: 'POST', headers: authHeaders, body: '{}',
      }));
      await observeRateKeys();
      assert.equal(result.status, 200);
      const response = json({ revoked: true });
      for (const cookie of result.headers.getSetCookie()) response.headers.append('set-cookie', cookie);
      return response;
    }
    return json({}, 400);
  }

  bridge = http.createServer(async (incoming, outgoing) => {
    try {
      if (incoming.method !== 'POST' || incoming.headers.host !== `127.0.0.1:${bridge.address().port}`
        || incoming.headers['x-jambo-local-capability'] !== capability
        || !['/workspace', '/fixture'].includes(incoming.url)) {
        outgoing.writeHead(403, { 'Cache-Control': 'no-store' }); outgoing.end(); return;
      }
      const headers = new Headers();
      for (const name of ['origin', 'content-type', 'content-encoding', 'cookie', 'sec-fetch-site']) {
        if (typeof incoming.headers[name] === 'string') headers.set(name, incoming.headers[name]);
      }
      headers.set('host', `127.0.0.1:${port}`);
      // Buffer once with byte/time bounds before any clone/JSON operation. Both
      // test controls and the production dispatcher receive this bounded body.
      const body = await readIncoming(incoming);
      const request = new Request(origin + incoming.url, { method: 'POST', headers, body });
      let result;
      if (incoming.url === '/fixture') result = await native(() => fixture(request));
      else {
        result = await native(() => handleWorkspace(request));
        // Inspection is bounded and occurs only after successful validation.
        const payload = result.ok && lostReceipts.size ? JSON.parse(body.toString('utf8')) : null;
        if (payload?.operation === 'reply') {
          const binding = await native(() => runtime.resolveCurrentSession(request.headers));
          if (lostReceipts.delete(binding.sessionId)) result = json({ code: 'TEST_RESPONSE_WITHHELD' }, 503);
        }
      }
      const responseHeaders = Object.fromEntries([...result.headers].filter(([name]) => name !== 'set-cookie'));
      const cookies = result.headers.getSetCookie();
      if (cookies.length) responseHeaders['set-cookie'] = cookies;
      outgoing.writeHead(result.status, responseHeaders); outgoing.end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      if (!outgoing.destroyed && !outgoing.headersSent) {
        outgoing.writeHead([400, 408, 413].includes(error.statusCode) ? error.statusCode : 500,
          { 'Cache-Control': 'private, no-store', Connection: 'close' });
        outgoing.end('{}', () => incoming.destroy());
      } else outgoing.destroy();
    }
  });
  bridge.requestTimeout = 10_000; bridge.headersTimeout = 5_000;
  await new Promise((resolve, reject) => { bridge.once('error', reject); bridge.listen(0, '127.0.0.1', resolve); });
  await startWorkspaceHost({ port, fixtureFile: path.join(app, 'tests/browser/tax-filing-case-local-fixture.tsx'),
    pageProps: { taxFilingCaseId: caseIds[0], accounts: Object.entries(selections).map(([key, person]) => ({ key, name: person.name })) },
    bridge: { origin: `http://127.0.0.1:${bridge.address().port}`, capability } });
} catch (error) {
  runFailure = error;
} finally {
  const failures = [];
  async function cleanupStep(code, work) {
    try { await work(); } catch { failures.push(new Error(code)); }
  }
  await cleanupStep('LOCAL_BRIDGE_CLOSE_FAILED', async () => {
    if (bridge) await new Promise((resolve) => { bridge.close(resolve); bridge.closeAllConnections(); });
  });
  await cleanupStep('CAPTURED_BACKGROUND_TASK_FAILED', settle);
  await cleanupStep('LOCAL_RUNTIME_CLOSE_FAILED', async () => { if (runtime) await runtime.getDatabase().$client.end(); });
  await cleanupStep('OWNED_SYNTHETIC_CLEANUP_NOT_CONFIRMED', async () => {
    if (!accounts) return; // Ambiguous partial setup stays in the private recovery manifest.
    const cleanup = await cleanupSyntheticAccounts({ accounts, caseIds, rateLimitKeys: observedRateLimitKeys });
    console.log(JSON.stringify({ status: 'synthetic cleanup complete', ...cleanup, nativeLogsWithheld: nativeLogCount }));
    await writeFile(path.join(runDirectory, 'cleanup.json'), JSON.stringify(cleanup) + '\n', { mode: 0o600 });
  });
  state.messages.length = 0;
  delete globalThis[stateKey];
  await cleanupStep('LOCAL_RUNTIME_DIRECTORY_REMOVE_FAILED', () => rm(compiledDirectory, { recursive: true, force: true }));
  if (failures.length) runFailure = new AggregateError([...(runFailure ? [runFailure] : []), ...failures],
    'Local run or cleanup incomplete; inspect the private recovery manifest.');
}

if (runFailure) throw runFailure;
