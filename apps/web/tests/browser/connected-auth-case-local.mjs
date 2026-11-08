// Explicit existing-local-DB browser test; never imported by a product route.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, URL } from 'node:url';
import { prepareLocalTaxFilingCases, beginSyntheticBrowserRun, getSyntheticBrowserPlan,
  recordSyntheticBrowserRequest, observeSyntheticBrowserVerification, registerSyntheticBrowserSession,
  completeSyntheticBrowserRun, provisionSyntheticFounders, approveSyntheticStaff,
  cleanupSyntheticBrowserRun, validateSyntheticBrowserNativeRequests } from '../../scripts/prepare-local-tax-filing-cases.mjs';
import { createLocalAuthRuntime } from './local-auth-runtime.mjs';
import { readLocalBody } from './local-http.mjs';
import { startWorkspaceHost } from './workspace-host.mjs';

const { Headers, Request, Response } = globalThis;
const app = fileURLToPath(new URL('../../', import.meta.url));
const root = path.resolve(app, '../..');
const args = process.argv.slice(2);
assert.ok(args.length <= 1 && (!args.length || ['--preview', '--apply'].includes(args[0])), 'Use --preview (default) or --apply.');
const inspected = await prepareLocalTaxFilingCases({ mode: args[0] === '--apply' ? 'apply' : 'preview' });
console.log(JSON.stringify({ status: inspected.status, target: inspected.target, schema: inspected.schemaSha256 }));
if (args[0] !== '--apply') process.exit(0);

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
const caseRequestId = randomUUID();
let run, local, bridge, failure, currentPlanKey = 'founder-1', prepared = false, preparing;
let testInputsPath;
const activeRequests = new Set();
let stopping = false;
const testInputs = { password: `Synthetic-${randomBytes(24).toString('base64url')}-9!`, totpUris: {} };
const json = (value, status = 200) => Response.json(value, { status, headers: {
  'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
} });
let progress;
async function manifest() {
  await writeFile(path.join(runDirectory, 'fixture.json'), JSON.stringify({ ...progress, caseIds, prepared }, null, 2) + '\n', { mode: 0o600 });
}
const safeState = (key) => ({ registered: registered.size, total: 4, prepared,
  taxFilingCaseId: caseIds[0] ?? null, showWorkspace: prepared && key !== 'client', canPrepare: key === 'founder-1' && registered.size === 4 && caseIds.length === 1 });

try {
  run = await beginSyntheticBrowserRun({ origin, onProgress: async (value) => { progress = value; await manifest(); } });
  const plan = getSyntheticBrowserPlan(run);
  local = await createLocalAuthRuntime({ origin, acceptRecipient: (email) => plan.some((person) => person.email === email),
    additionalExports: `
      export { handleOnboardingRequest } from './authentication/onboarding-http';
      export { readOnboardingStatus } from './authentication/onboarding';
      export { recheckSetupForTaxFilingCase } from './tax-filing-cases/casepolicy';
    ` });
  const { runtime, auth } = local;
  const policy = { recheckResourceAccess: runtime.recheckSetupForTaxFilingCase };
  testInputsPath = path.join(local.directory, 'browser-inputs.json');
  await writeFile(testInputsPath, JSON.stringify(testInputs), { mode: 0o600 });
  const workspace = runtime.createTaxFilingWorkspaceRequestHandler({ origin, ...policy,
    assertResourceAccess: async (headers) => {
      await runtime.resolveCurrentSession(headers);
      // Setup assurance is rechecked on the case transaction, not inferred from
      // a ready DTO fetched before a competing recovery/factor write.
    } });

  async function nativeRequest(request) {
    const url = new URL(request.url);
    const endpoint = url.pathname.slice('/api/auth'.length);
    if (['/verify-email', '/passkey/generate-authenticate-options', '/passkey/verify-authentication'].includes(endpoint)) return json({}, 404);
    // Captured JWT never enters browser URLs/logs. Anonymous passkey sign-in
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
    const ledger = await recordSyntheticBrowserRequest({ run, key: currentPlanKey, path: endpoint });
    const headers = new Headers(request.headers);
    headers.set('x-forwarded-for', ledger.ip);
    headers.set('user-agent', 'jambo-connected-native-browser');
    const response = await local.native(() => auth.handler(new Request(request, { headers })));
    await local.settle();
    await observeSyntheticBrowserVerification({ run });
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
    const person = await registerSyntheticBrowserSession({ run, auth, headers });
    registered.set(person.key, person.userId);
    if (person.key === 'client' && !caseIds.length) {
      const created = await runtime.createTaxFilingCase(headers, {
        taxYear: 2026, serviceCode: 'individual_return', creationRequestId: caseRequestId,
      }, policy);
      caseIds.push(created.taxFilingCase.id);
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
      const link = new URL(message.text.match(/https?:\/\/[^\s]+/)?.[0]);
      assert.ok(link.origin === origin && link.pathname === '/api/auth/verify-email' && link.searchParams.get('token'));
      const ledger = await recordSyntheticBrowserRequest({ run, key: person.key, path: '/verify-email' });
      const headers = new Headers({ origin, host: new URL(origin).host, 'x-forwarded-for': ledger.ip });
      const result = await local.native(() => auth.handler(new Request(link, { headers })));
      await observeSyntheticBrowserVerification({ run });
      return json({ verified: [200, 302].includes(result.status) }, [200, 302].includes(result.status) ? 200 : 400);
    }
    if (input.operation === 'adopt') {
      const person = await adopt(request.headers); return json(safeState(person.key));
    }
    if (input.operation === 'prepare') {
      const person = await adopt(request.headers);
      if (person.key !== 'founder-1' || registered.size !== 4 || !caseIds.length) return json({}, 403);
      if (!prepared) {
        preparing ??= (async () => {
          const accounts = await completeSyntheticBrowserRun({ run });
          await provisionSyntheticFounders({ accounts });
          await approveSyntheticStaff({ accounts, auth, origin });
          prepared = true; await manifest();
        })();
        await preparing;
      }
      return json(safeState(person.key));
    }
    if (input.operation === 'loseReplyResponse') {
      const binding = await runtime.resolveCurrentSession(request.headers);
      lostReceipts.add(binding.sessionId); return json({ armed: true });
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
      for (const name of ['origin', 'content-type', 'content-encoding', 'cookie', 'sec-fetch-site', 'user-agent']) {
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
      else if (url.pathname.startsWith('/api/onboarding/')) result = await runtime.handleOnboardingRequest(request, { origin });
      else if (url.pathname === '/api/fixture') result = await local.native(() => fixture(request));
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
    } catch {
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
    pageProps: { plan: plan.map(({ key, email, name }) => ({ key, email, name })) },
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
  if (drained) await step('CONNECTED_NATIVE_RUNTIME_CLOSE_FAILED', async () => { if (local) await local.close(); });
  if (drained) await step('CONNECTED_OWNED_FIXTURE_CLEANUP_FAILED', async () => {
    if (!run) return;
    const result = await cleanupSyntheticBrowserRun({ run, caseIds });
    await writeFile(path.join(runDirectory, 'cleanup.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
    console.log(JSON.stringify({ status: 'connected native fixture cleaned', ...result }));
  });
  if (failures.length) failure = new AggregateError([...(failure ? [failure] : []), ...failures], 'Connected local cleanup incomplete; inspect the private manifest.');
}
if (failure) throw failure;
