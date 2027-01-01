import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';

const { Headers, Request } = globalThis;
const require = createRequire(new URL('../../package.json', import.meta.url));
const ts = require('typescript');
const nativeApi = await import(require.resolve('better-auth/api'));
const origin = 'https://engineering.example.invalid';
const scope = 'system-health';
const viewer = { userId: 'synthetic-founder', sessionId: 'synthetic-session' };
const section = process.env.JAMBO_TEST_SECTION;
const menu = { 'engineering-settings': 'Offline health report and transport checks' };
if (!section || section === 'menu') process.stdout.write(JSON.stringify(menu, null, 2) + '\n');
else assert.ok(Object.hasOwn(menu, section), 'Select a named engineering-settings section.');

function fictionalHealthReport(now) {
  const observedAt = now.toISOString();
  const leaf = fields => ({ observedAt, ...fields });
  const container = (cpuPercent, used, limit) => leaf({ state: 'running', health: 'healthy', restartCount: 0, outOfMemory: false,
    resources: { cpuPercent, memoryUsedBytes: used * 1024 ** 2, memoryLimitBytes: limit === null ? null : limit * 1024 ** 2 } });
  const credential = () => leaf({ expiresAt: new Date(now.getTime() + 86400000).toISOString(), lastVerifiedAt: observedAt });
  const schedule = () => leaf({ enabled: true, active: true, lastTriggeredAt: observedAt, lastFinishedAt: observedAt,
    lastResult: 'success', nextRunAt: new Date(now.getTime() + 60000).toISOString() });
  return { schemaVersion: 1, generatedAt: observedAt, sections: { app: leaf({ ready: true }),
    containers: { web: container(2.5, 768, 1536), mailWorker: container(8.4, 384, null), documentWorker: container(128.6, 1280, 2048) },
    hostResources: leaf({ cpuPercent: 34.8, memoryUsedBytes: 5024 * 1024 ** 2, memoryTotalBytes: 8589934592, diskFreeBytes: 68719476736 }),
    documentWorker: leaf({ ready: true }), scanner: leaf({ definitionsPublishedAt: observedAt,
      definitionsVerifiedAt: observedAt, definitionsExpireAt: new Date(now.getTime() + 86400000).toISOString(), inventoryMatches: true }),
    credentials: { webStorage: credential(), documentWorkerStorage: credential(), mailProvider: null },
    schedules: { scannerRefresh: schedule(), storageRenewal: schedule() },
    providers: { mail: leaf({ readiness: 'ready' }), storage: leaf({ readiness: 'ready' }) },
    suppression: null, archives: leaf({ readiness: 'unknown' }) } };
}

async function loadSource(name, dependencies = {}, environment = {}) {
  const source = await readFile(new URL(`../../src/server/engineering-settings/${name}.ts`, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, { reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  assert.deepEqual((compiled.diagnostics ?? []).filter(item => item.category === ts.DiagnosticCategory.Error), []);
  const entry = { exports: {} };
  new Function('require', 'module', 'exports', 'process', compiled.outputText)(name => {
    if (name === 'server-only') return {};
    if (Object.hasOwn(dependencies, name)) return dependencies[name];
    if (name.startsWith('node:')) return require(name);
    if (name === 'better-auth/api') return nativeApi;
    if (name === 'drizzle-orm') return require(name);
    assert.ok(Object.hasOwn(dependencies, name), 'Unexpected settings dependency: ' + name);
    return dependencies[name];
  }, entry, entry.exports, { env: environment, getuid: process.getuid });
  return entry.exports;
}

test('private engineering reports accept only bounded regular owner-published files', {
  skip: section !== 'engineering-settings',
}, async t => {
  const reader = await loadSource('report-reader');
  const directory = await realpath(await mkdtemp(path.join(process.env.TMPDIR || '/tmp', 'engineering-report-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const environment = { NODE_ENV: 'test', JAMBO_ENGINEERING_REPORT_DIRECTORY: directory };
  const health = path.join(directory, 'health.json'), migrations = path.join(directory, 'migrations.json');
  const payload = { schemaVersion: 1, generatedAt: '2027-01-01T00:00:00.000Z', sections: {} };
  const read = kind => reader.readEngineeringReport(kind, environment);
  assert.equal(await read('health'), null);
  await writeFile(health, JSON.stringify(payload), { mode: 0o600 });
  assert.deepEqual(await read('health'), payload);
  assert.equal(await read('migrations'), null);
  await symlink(health, migrations);
  assert.equal(await read('migrations'), null);
  await chmod(health, 0o666);
  assert.equal(await read('health'), null);
  await chmod(health, 0o600);
  await writeFile(health, 'x'.repeat(256 * 1024 + 1));
  assert.equal(await read('health'), null);
  await writeFile(health, '{invalid');
  assert.equal(await read('health'), null);
  await writeFile(health, JSON.stringify(payload));
  await chmod(directory, 0o777);
  assert.equal(await read('health'), null);
  await chmod(directory, 0o700);
  assert.equal(await reader.readEngineeringReport('health', { NODE_ENV: 'test' }), null);
  const checkedPaths = [];
  const productionReader = await loadSource('report-reader', { 'node:fs/promises': {
    async realpath(filename) { checkedPaths.push(filename); throw new Error('Synthetic unavailable mount'); },
  } });
  assert.equal(await productionReader.readEngineeringReport('health', { NODE_ENV: 'production' }), null);
  assert.deepEqual(checkedPaths, ['/run/jambo-finance-aws/reports']);
  assert.equal(await productionReader.readEngineeringReport('health', { NODE_ENV: 'development' }), null);
  assert.equal(await productionReader.readEngineeringReport('health', { NODE_ENV: 'production', JAMBO_ENGINEERING_REPORT_DIRECTORY: '' }), null);
  assert.deepEqual(checkedPaths, ['/run/jambo-finance-aws/reports']);
  assert.equal(await productionReader.readEngineeringReport('health', { NODE_ENV: 'production', JAMBO_ENGINEERING_REPORT_DIRECTORY: '/explicit/reports' }), null);
  assert.deepEqual(checkedPaths, ['/run/jambo-finance-aws/reports', '/explicit/reports']);
  const deployed = { NODE_ENV: 'production' };
  const bytes = Buffer.from(JSON.stringify(payload));
  let origin = Date.parse(payload.generatedAt) + 1;
  const mounted = await loadSource('report-reader', {
    'node:perf_hooks': { performance: { get timeOrigin() { return origin; } } },
    'node:fs/promises': {
      realpath: async value => value, lstat: async () => ({ uid: 0, mode: 0o755, isDirectory: () => true }),
      open: async () => ({
        stat: async () => ({ uid: 0, mode: 0o644, nlink: 1, size: bytes.length, isFile: () => true }),
        read: async (target, offset) => ({ bytesRead: bytes.copy(target, offset, offset) }), close: async () => {},
      }),
    },
  });
  assert.equal(await mounted.readEngineeringReport('health', deployed), null, 'Previous process snapshot is withheld');
  assert.deepEqual(await mounted.readEngineeringReport('migrations', deployed), payload);
  assert.deepEqual(await mounted.readEngineeringReport('health', { ...deployed, JAMBO_ENGINEERING_REPORT_DIRECTORY: '/explicit/reports' }), payload);
  origin -= 1;
  assert.deepEqual(await mounted.readEngineeringReport('health', deployed), payload);
});

test('engineering report refresh waits, skips unavailable admission and cancels without overlap', {
  skip: section !== 'engineering-settings',
}, async t => {
  const { scheduleEngineeringReportRefresh } = await loadSource('../../features/engineering-settings/client', {
    react: {}, '../staff-session/http-client': {}, '../staff-workspace/context': {},
    '../staff-workspace/http-client': { createWorkspaceClient: () => ({}) }, './response': {},
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const abort = new globalThis.AbortController();
  let permitted = true, reads = 0, complete;
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
  scheduleEngineeringReportRefresh(abort.signal, () => permitted, async () => {
    reads++; await new Promise(resolve => { complete = resolve; });
  });
  t.mock.timers.tick(59_999); await flush(); assert.equal(reads, 0);
  t.mock.timers.tick(1); await flush(); assert.equal(reads, 1);
  t.mock.timers.tick(180_000); await flush(); assert.equal(reads, 1, 'Slow reports must not overlap');
  complete(); await flush();
  permitted = false;
  t.mock.timers.tick(60_000); await flush(); assert.equal(reads, 1, 'Hidden, denied or writing sessions must not poll');
  permitted = true;
  t.mock.timers.tick(60_000); await flush(); assert.equal(reads, 2);
  abort.abort(); complete(); await flush();
  t.mock.timers.tick(180_000); await flush(); assert.equal(reads, 2, 'A stopped session must not restart polling');
  const before = new globalThis.AbortController(); before.abort();
  scheduleEngineeringReportRefresh(before.signal, () => true, async () => { reads++; });
  t.mock.timers.tick(60_000); await flush(); assert.equal(reads, 2);
  t.mock.timers.reset();
});

test('engineering settings transport admits only bounded same-origin named operations', {
  skip: section !== 'engineering-settings',
}, async () => {
  const healthContracts = await loadSource('health-contracts');
  const http = await loadSource('http-handler', { './health-contracts': healthContracts,
    '../tax-filing-cases/request': await loadSource('../tax-filing-cases/request') });
  const calls = [], result = { scope, viewer };
  let run = async (_headers, input) => { calls.push(input); return { ...result, scope: input.scope }; };
  const handler = http.createEngineeringSettingsRequestHandler({ origin,
    readHealth: (...args) => run(...args) });
  const base = { operation: 'readHealth', input: { scope, expectedViewer: viewer } };
  function request({ body = base, url = origin + '/api/staff-workspace/engineering-settings', headers = {}, method = 'POST', text } = {}) {
    return new Request(url, { method, headers: { origin, host: new URL(origin).host, 'content-type': 'application/json',
      'sec-fetch-site': 'same-origin', ...headers }, ...(method === 'GET' ? {} : { body: text ?? JSON.stringify(body) }) });
  }
  const ok = await handler(request()); assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'private, no-store');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(calls, [base.input]); calls.length = 0;
  for (const [input, status] of [
    [{ headers: { origin: 'https://foreign.example.invalid' } }, 403],
    [{ headers: { host: 'foreign.example.invalid' } }, 403],
    [{ headers: { 'sec-fetch-site': 'cross-site' } }, 403],
    [{ method: 'GET' }, 405], [{ url: origin + '/api/staff-workspace/engineering-settings?env=prod' }, 400],
    [{ headers: { 'content-type': 'text/plain' } }, 415], [{ headers: { 'content-encoding': 'gzip' } }, 415],
    [{ headers: { 'content-length': '4097' } }, 413], [{ text: ' '.repeat(4097) }, 400],
    [{ body: { operation: 'runShell', input: base.input } }, 400],
    [{ body: { ...base, input: { ...base.input, scope: 'environment' } } }, 400],
    [{ body: { ...base, input: { ...base.input, environment: {} } } }, 400],
    [{ body: { operation: 'setGeneralSupportEmail', input: { ...base.input, enabled: false, expectedRevision: 1,
      confirm: false, requestId: randomUUID() } } }, 400],
  ]) assert.equal((await handler(request(input))).status, status);
  assert.equal(calls.length, 0);
  const healthInput = { scope: 'system-health', expectedViewer: viewer };
  assert.equal((await handler(request({ body: { operation: 'readHealth', input: healthInput } }))).status, 200);
  assert.deepEqual(calls, [healthInput]);
  const environmentInput = { scope: 'environment-inventory', expectedViewer: viewer };
  assert.equal((await handler(request({ body: { operation: 'readEnvironment', input: environmentInput } }))).status, 400);
  assert.equal((await handler(request({ body: { operation: 'readGeneralSupportEmail', input: base.input } }))).status, 400);
  assert.deepEqual(calls, [healthInput]);
  run = async () => { throw new nativeApi.APIError('FORBIDDEN', { code: 'WORKSPACE_ADMIN_REQUIRED' }); };
  assert.deepEqual(await (await handler(request())).json(), { code: 'WORKSPACE_ADMIN_REQUIRED' });
  run = async () => ({ ...result, viewer: { ...viewer, sessionId: 'changed' } });
  assert.equal((await handler(request())).status, 503);
  run = async () => { throw new Error('Synthetic private host and credential detail'); };
  assert.deepEqual(await (await handler(request())).json(), { code: 'ENGINEERING_SETTINGS_UNAVAILABLE' });
});

test('engineering health keeps missing, old and unavailable evidence distinct', {
  skip: section !== 'engineering-settings',
}, async () => {
  const healthContracts = await loadSource('health-contracts');
  const calls = [];
  const health = await loadSource('health', { './health-contracts': healthContracts,
    '../staff-workspace/validation': await loadSource('../staff-workspace/validation'),
    './report-reader': { async readEngineeringReport(kind) { assert.equal(kind, 'health'); return null; } },
    '../mail-worker/admin-status': { async readAdminMailWorkerStatus(_headers, expectedViewer, project) { calls.push(expectedViewer); return project(null); } } });
  const time = new Date('2026-12-31T12:00:00Z');
  const snapshot = { phase: 'idle', concurrency: 2, sendStartsPerSecond: 1, observedAt: time.toISOString(),
    queuedCount: 0, oldestQueuedAt: null, nextDueAt: null, lastOutcome: null,
    secret: 'SYNTHETIC-NEVER-SERIALIZE', container: 'SYNTHETIC-UNTRUSTED' };
  const current = health.projectEngineeringHealth(snapshot, time);
  const response = await loadSource('../../features/engineering-settings/response', { '@/server/engineering-settings/health-contracts': healthContracts,
    '@/lib/route-identifiers': await loadSource('../../lib/route-identifiers') });
  const page = { scope: 'system-health', viewer, ...current };
  assert.deepEqual(response.readEngineeringHealthResponse(page, viewer.userId, viewer.sessionId), page);
  assert.throws(() => response.readEngineeringHealthResponse(page, viewer.userId, 'different-session'));
  assert.throws(() => response.readEngineeringHealthResponse({ ...page, rawHostLog: 'SYNTHETIC' }, viewer.userId, viewer.sessionId));
  assert.throws(() => response.readEngineeringHealthResponse({ ...page, app: { ...page.app, status: 'healthy' } }, viewer.userId, viewer.sessionId));
  assert.equal(current.mailWorker.status, 'reported'); assert.equal(current.mailWorker.queue.freshness, 'current');
  for (const item of [current.app, current.scanner, ...Object.values(current.containers), ...Object.values(current.credentials),
    ...Object.values(current.schedules), current.hostResources, current.suppression, current.archives]) {
    assert.equal(item.status, 'unavailable'); assert.equal(item.observedAt, null);
  }
  assert.ok(!JSON.stringify(current).includes('SYNTHETIC'));
  const old = health.projectEngineeringHealth({ ...snapshot, observedAt: '2026-12-31T11:56:59Z' }, time);
  assert.equal(old.mailWorker.status, 'reported'); assert.equal(old.mailWorker.phase, 'idle');
  assert.equal(old.mailWorker.queue.freshness, 'stale');
  assert.equal(old.mailWorker.queue.observedAt, '2026-12-31T11:56:59.000Z');
  assert.equal(health.projectEngineeringHealth({ ...snapshot, observedAt: '2026-12-31T12:01:00Z' }, time).mailWorker.queue.freshness, 'clock-mismatch');
  assert.equal(health.projectEngineeringHealth(null, time).mailWorker.status, 'unavailable');
  assert.equal(health.projectEngineeringHealth({ ...snapshot, concurrency: -1 }, time).mailWorker.reason, 'invalid-worker-status');
  const report = fictionalHealthReport(time);
  const reported = health.projectEngineeringHealth(snapshot, time, report);
  assert.equal(reported.containers.web.status, 'reported'); assert.equal(reported.containers.web.resources.cpuPercent, 2.5);
  assert.equal(reported.credentials.mailProvider.status, 'unavailable');
  assert.equal(reported.hostResources.memoryUsedBytes, 5024 * 1024 ** 2);
  assert.equal(reported.schedules.scannerRefresh.freshness, 'current');
  const { resourceUsage, memoryPercentage, formatMemory } = await loadSource('../../features/engineering-settings/resource-usage');
  const memory = resourceUsage(reported, 'memory');
  assert.equal(memory.running, 3);
  assert.equal(memory.hostMemory, 5024 / 8192 * 100);
  assert.equal(memory.hostCpu, 34.8);
  assert.deepEqual(memory.ranked.map(item => item.id), ['documentWorker', 'web', 'mailWorker']);
  assert.equal(memory.ranked[0].share, 1280 / (1280 + 768 + 384));
  assert.equal(memory.ranked[0].limitPercent, 62.5);
  assert.equal(memory.ranked[2].limitPercent, null);
  assert.equal(formatMemory(memory.ranked[0].value, 'en'), '1.25 GiB');
  const cpu = resourceUsage(reported, 'cpu');
  assert.equal(cpu.hostCpu, 34.8);
  assert.equal(cpu.ranked[0].value, 128.6);
  assert.equal(cpu.ranked[0].share, 128.6 / (2.5 + 128.6 + 8.4));
  assert.equal(formatMemory(reported.hostResources.memoryUsedBytes, 'en'), '4.91 GiB');
  assert.equal(formatMemory(reported.hostResources.memoryTotalBytes, 'en'), '8 GiB');
  assert.equal(formatMemory(reported.containers.web.resources.memoryUsedBytes, 'en'), '768 MiB');
  assert.equal(resourceUsage(reported, 'cpu').ranked[1].id, 'mailWorker');
  assert.equal(memoryPercentage(0, 0), null);
  assert.equal(memoryPercentage(9, 8), null);
  assert.equal(memoryPercentage(0, 8), 0);
  const tied = globalThis.structuredClone(reported);
  for (const row of Object.values(tied.containers)) row.resources.cpuPercent = 0;
  const zero = resourceUsage(tied, 'cpu');
  assert.equal(zero.total, 0);
  assert.ok(zero.ranked.every(row => row.fraction === 0 && row.share === null));
  for (const row of Object.values(tied.containers)) row.resources.cpuPercent = 4;
  assert.ok(resourceUsage(tied, 'cpu').ranked.every(row => row.fraction === 1 && row.share === 1 / 3));
  tied.containers.web.resources.cpuPercent = null;
  assert.equal(resourceUsage(tied, 'cpu').total, null);
  const stale = resourceUsage(health.projectEngineeringHealth(snapshot, new Date(time.getTime() + 180000), report), 'memory');
  assert.equal(stale.running, null);
  assert.equal(stale.hostCpu, null);
  assert.ok(stale.ranked.every(row => row.value === null && row.share === null));
  assert.equal(health.projectEngineeringHealth(snapshot, new Date(time.getTime() + 180001), report).app.freshness, 'stale');
  const malformed = globalThis.structuredClone(report); malformed.sections.containers.web.rawLog = 'SYNTHETIC-PRIVATE';
  const partial = health.projectEngineeringHealth(snapshot, time, malformed);
  assert.equal(partial.containers.web.reason, 'invalid-report'); assert.equal(partial.containers.mailWorker.status, 'reported');
  assert.ok(!JSON.stringify(partial).includes('SYNTHETIC-PRIVATE'));
  const incomplete = resourceUsage(partial, 'memory');
  assert.equal(incomplete.ranked.at(-1).value, null);
  assert.equal(incomplete.ranked[0].value, memory.ranked[0].value);
  assert.equal(incomplete.running, null);
  assert.ok(incomplete.columns.every(row => row.share === null));
  assert.equal(health.projectEngineeringHealth(snapshot, time, { ...report, generatedAt: '2027-01-01T00:00:00.000Z' }).app.reason, 'clock-mismatch');
  const input = { scope: 'system-health', expectedViewer: viewer };
  assert.deepEqual((await health.readEngineeringHealth(new Headers(), input)).viewer, viewer);
  assert.deepEqual(calls, [viewer]);
  await assert.rejects(() => health.readEngineeringHealth(new Headers(), { ...input, shell: true }), error => error.statusCode === 400);
});

test('engineering settings source uses the installed TypeScript contracts', {
  skip: section !== 'engineering-settings',
}, async () => {
  const app = fileURLToPath(new URL('../../', import.meta.url));
  const roots = [];
  for (const folder of ['src/server/engineering-settings', 'src/features/engineering-settings']) {
    for (const name of await readdir(path.join(app, folder))) if (/\.tsx?$/.test(name)) roots.push(path.join(app, folder, name));
  }
  roots.push(path.join(app, 'src/server/mail-worker/admin-status.ts'),
    path.join(app, 'src/app/api/staff-workspace/engineering-settings/route.ts'),
    path.join(app, 'src/app/[locale]/(staff)/staff/administration/engineering/page.tsx'));
  const config = ts.readConfigFile(path.join(app, 'tsconfig.json'), ts.sys.readFile);
  assert.equal(config.error, undefined);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, app);
  const program = ts.createProgram([...roots, ...parsed.fileNames.filter(name => name.endsWith('.d.ts'))],
    { ...parsed.options, noEmit: true, incremental: false, composite: false });
  const selected = new Set(roots);
  const errors = ts.getPreEmitDiagnostics(program).filter(item => item.category === ts.DiagnosticCategory.Error
    && (!item.file || selected.has(item.file.fileName)));
  assert.deepEqual(errors.map(item => `${item.file?.fileName ?? 'configuration'}: ${ts.flattenDiagnosticMessageText(item.messageText, '\n')}`), []);
});
