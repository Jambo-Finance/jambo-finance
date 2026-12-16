import 'server-only';

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { appendFile, open } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { getDatabase } from '../database';

type Operation = 'heartbeat' | 'intake' | 'dashboard' | 'passkey_list' | 'passkey_rename' | 'passkey_remove'
  | 'staff_workspace' | 'staff_intake' | 'staff_activity' | 'staff_conversation' | 'staff_preparation' | 'approved_return_pdf';
type ProtectedFilePhase = 'initial_admission' | 'private_file_read' | 'final_admission';
export type MeasureProtectedFile = <T>(phase: ProtectedFilePhase, work: () => Promise<T>) => Promise<T>;
type ProtectedFileTiming = { phase: ProtectedFilePhase; startedMs: number; durationMs: number; failed: boolean };
type ServerRouteTiming = Readonly<{ enteredAt: number }>;
type Checkout = {
  durationMs: number; total: number; idle: number; waiting: number;
  connection: 'new' | 'reused' | 'unknown'; failed: boolean;
};
type Statement = { phase: string; startedMs: number; durationMs: number; failed: boolean };
type Trace = {
  runId: string; traceId: string; started: number; active: boolean;
  checkouts: Checkout[]; statements: Statement[]; protectedFile: ProtectedFileTiming[]; omitted: number;
};
type ConnectCallback = Parameters<Pool['connect']>[0];
type PoolTraceHooks = { users: number; restore: () => void };
type TraceRuntime = { storage: AsyncLocalStorage<Trace>; poolHooks: WeakMap<Pool, PoolTraceHooks> };
const captureId = /^[0-9a-f]{16}$/;
const traceGlobal = globalThis as typeof globalThis & { jamboFinanceDatabaseTrace?: TraceRuntime };
// Separate Next route bundles and hot updates must share the same trace scope
// and hook lifetime when they use the same development pool.
const { storage: traceStorage, poolHooks } = traceGlobal.jamboFinanceDatabaseTrace ??= {
  storage: new AsyncLocalStorage<Trace>(), poolHooks: new WeakMap<Pool, PoolTraceHooks>(),
};
const milliseconds = (value: number) => Math.round(value * 1_000) / 1_000;
const rowLockPhases = new Map([
  ['user', 'user_row_lock'], ['session', 'session_row_lock'],
  ['sign_in_policy', 'policy_row_lock'], ['passkey', 'passkey_row_lock'],
]);

function record<T>(trace: Trace, entries: T[], value: T) {
  if (!trace.active) return;
  if (entries.length < 128) entries.push(value);
  else trace.omitted++;
}

export const measureProtectedFile: MeasureProtectedFile = async (phase, work) => {
  const trace = traceStorage.getStore();
  if (!trace?.active || (phase !== 'initial_admission' && phase !== 'private_file_read' && phase !== 'final_admission')) return work();
  const started = performance.now();
  let failed = true;
  try {
    const result = await work();
    failed = false;
    return result;
  } finally {
    record(trace, trace.protectedFile, { phase, startedMs: milliseconds(started - trace.started),
      durationMs: milliseconds(performance.now() - started), failed });
  }
};

function statementPhase(text: string): { phase: string; tag?: true } {
  if (/^begin\b/i.test(text)) return { phase: 'begin' };
  if (/^(commit|rollback)\b/i.test(text)) return { phase: /^commit\b/i.test(text) ? 'commit' : 'rollback' };
  const locks = text.match(/\bfor\s+(?:no key update|key share|update|share)\b/gi);
  if (locks) {
    const explicit = [...text.matchAll(/\bfor\s+(?:no key update|key share|update|share)\s+of\s+([^\s,;()]+(?:\s*,\s*[^\s,;()]+)*)/gi)];
    if (explicit.length) {
      // OF names the locked relation; nested FROM clauses do not. Unknown
      // aliases retain a generic label rather than guessing their table.
      const targets = new Set(explicit.flatMap(match => match[1].split(/\s*,\s*/).map(target => target
        .replace(/^(?:"public"|public)\./i, '').replace(/^"([^"]+)"$/, '$1').toLowerCase())));
      const phase = targets.size > 1 || locks.length > explicit.length ? 'combined_row_locks'
        : rowLockPhases.get([...targets][0]) ?? 'row_lock';
      return { phase, tag: true };
    }
    // Unqualified joins/subqueries can lock more than their first FROM table.
    if (/\b(?:join|with)\b|\(\s*select\b/i.test(text)) return { phase: 'row_lock', tag: true };
    if (/\bfrom (?:"public"\.)?"user"(?=\s|$)/i.test(text)) return { phase: 'user_row_lock', tag: true };
    if (/\bfrom (?:"public"\.)?"passkey"(?=\s|$)/i.test(text)) return { phase: 'passkey_row_lock', tag: true };
    return { phase: 'row_lock', tag: true };
  }
  if (/\bupdate "sign_in_policy"\s+set\s+last_activity_at\b/i.test(text)) return { phase: 'activity_write', tag: true };
  if (/^(?:update|delete from) "passkey"(?=\s|$)/i.test(text)) return { phase: 'passkey_write', tag: true };
  if (/\b"rate_limit"/i.test(text)) return { phase: 'rate_limit' };
  if (/^select\b/i.test(text) && /\bfrom "session"(?=\s|$)/i.test(text)) return { phase: 'session_lookup' };
  return { phase: 'other_sql' };
}

function observeClient(client: PoolClient): () => void {
  const original = client.query;
  const wrapped = function (...args: unknown[]) {
    const trace = traceStorage.getStore();
    const statement = args[0];
    const config = typeof statement === 'object' && statement !== null && 'text' in statement
      && !('submit' in statement) ? statement as { text: unknown; name?: unknown } : undefined;
    const sql = typeof statement === 'string' ? statement : config?.text;
    if (!trace?.active || typeof sql !== 'string') return Reflect.apply(original, client, args);
    const { phase, tag } = statementPhase(sql.trimStart());
    if (tag && !config?.name) {
      const text = `/* jambo-auth-trace:${trace.runId}:${trace.traceId}:${phase} */ ${sql}`;
      args[0] = config ? { ...config, text } : text;
    }
    const started = performance.now();
    const complete = (failed: boolean) => record(trace, trace.statements, {
      phase, startedMs: milliseconds(started - trace.started),
      durationMs: milliseconds(performance.now() - started), failed,
    });
    const callback = args.at(-1);
    if (typeof callback === 'function') {
      args[args.length - 1] = function (this: unknown, ...values: unknown[]) {
        complete(Boolean(values[0]));
        return traceStorage.run(trace, () => Reflect.apply(callback, this, values));
      };
    }
    try {
      const result: unknown = Reflect.apply(original, client, args);
      if (typeof callback !== 'function' && result instanceof Promise) {
        return result.then(value => { complete(false); return value; },
          error => { complete(true); throw error; });
      }
      return result;
    } catch (error) {
      complete(true);
      throw error;
    }
  } as PoolClient['query'];
  client.query = wrapped;
  return () => { if (client.query === wrapped) client.query = original; };
}

function installPoolTrace(pool: Pool): () => void {
  let hooks = poolHooks.get(pool);
  if (!hooks) {
    const original = pool.connect;
    const newClients = new WeakSet<PoolClient>();
    const acquisitions = new WeakMap<PoolClient, Checkout['connection']>();
    const clients = new Map<PoolClient, () => void>();
    const onConnect = (client: PoolClient) => newClients.add(client);
    const onAcquire = (client: PoolClient) => acquisitions.set(client, newClients.delete(client) ? 'new' : 'reused');
    pool.on('connect', onConnect).on('acquire', onAcquire);

    function connect(): Promise<PoolClient>;
    function connect(callback: ConnectCallback): void;
    function connect(callback?: ConnectCallback): Promise<PoolClient> | void {
      const trace = traceStorage.getStore();
      if (!trace?.active) {
        if (callback) {
          original.bind(pool)((error, client, done) => traceStorage.exit(() => callback(error, client, done)));
          return;
        }
        return original.bind(pool)();
      }
      const started = performance.now();
      const occupancy = { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount };
      const complete = (client?: PoolClient) => {
        record(trace, trace.checkouts, { ...occupancy, durationMs: milliseconds(performance.now() - started),
          connection: client ? acquisitions.get(client) ?? 'unknown' : 'unknown', failed: !client });
        if (trace.active && client && !clients.has(client)) clients.set(client, observeClient(client));
      };
      if (callback) {
        original.bind(pool)((error, client, done) => {
          complete(error ? undefined : client);
          traceStorage.run(trace, () => callback(error, client, done));
        });
        return;
      }
      return original.bind(pool)().then(client => { complete(client); return client; },
        error => { complete(); throw error; });
    }
    pool.connect = connect;
    hooks = { users: 0, restore: () => {
      if (pool.connect === connect) pool.connect = original;
      pool.off('connect', onConnect).off('acquire', onAcquire);
      for (const restore of clients.values()) restore();
      poolHooks.delete(pool);
    } };
    poolHooks.set(pool, hooks);
  }
  const installed = hooks;
  installed.users++;
  return () => { if (--installed.users === 0) installed.restore(); };
}

export async function captureAuthDatabaseTiming<T>(pool: Pool, traceId: string, runId: string, work: () => Promise<T>) {
  if (!captureId.test(runId) || !captureId.test(traceId)) throw new Error('Invalid Auth trace identifier.');
  const release = installPoolTrace(pool);
  const trace: Trace = { traceId, runId, started: performance.now(), active: true, checkouts: [], statements: [], protectedFile: [], omitted: 0 };
  try {
    const result = await traceStorage.run(trace, work);
    return { result, timing: { durationMs: milliseconds(performance.now() - trace.started),
      checkouts: trace.checkouts, statements: trace.statements, omitted: trace.omitted,
      ...(trace.protectedFile.length ? { protectedFile: trace.protectedFile } : {}) } };
  } finally {
    trace.active = false;
    release();
  }
}

async function activeCapture(directory: string): Promise<string | undefined> {
  try {
    const file = await open(resolve(directory, 'active.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.size > 256 || (metadata.mode & 0o077) !== 0) return;
      const value = JSON.parse(await file.readFile('utf8'));
      const remaining = value?.expiresAt - Date.now();
      if (typeof value?.runId === 'string' && captureId.test(value.runId)
        && typeof value.expiresAt === 'number' && remaining > 0 && remaining <= 30 * 60_000) return value.runId;
    } finally { await file.close(); }
  } catch { /* A missing or invalid local capture file leaves tracing inactive. */ }
}

function readServerRouteTiming(context: ServerRouteTiming | undefined, captureStarted: number, captureUtc: number) {
  try {
    if (!context || typeof context !== 'object') return;
    const enteredAt = context.enteredAt;
    if (typeof enteredAt !== 'number' || !Number.isFinite(enteredAt) || enteredAt < 0) return;
    const elapsed = captureStarted - enteredAt;
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > 30 * 60_000) return;
    return { enteredAt: new Date(captureUtc - elapsed).toISOString(), preludeMs: milliseconds(elapsed) };
  } catch { /* Optional diagnostics must not interrupt application work. */ }
}

export async function traceAuthRequest(operation: Operation, work: () => Promise<Response>,
  serverTiming?: ServerRouteTiming): Promise<Response> {
  if (process.env.NODE_ENV !== 'development') return work();
  // next dev runs from apps/web. The ignored, short-lived capture file arms
  // the existing process without replacing its warmed pool or restarting it.
  const directory = resolve(process.cwd(), '../../.local/auth-trace');
  const runId = await activeCapture(directory);
  if (!runId) return work();
  let pool: Pool;
  try { pool = getDatabase().$client; }
  catch { return work(); }
  const traceId = randomBytes(8).toString('hex');
  const captureStarted = performance.now();
  const captureUtc = new Date();
  const startedAt = captureUtc.toISOString();
  const routeTiming = readServerRouteTiming(serverTiming, captureStarted, captureUtc.getTime());
  const { result, timing } = await captureAuthDatabaseTiming(pool, traceId, runId, work);
  void appendFile(resolve(directory, `${runId}-requests.ndjson`),
    JSON.stringify({ traceId, operation, startedAt, ...(routeTiming ? { routeTiming } : {}),
      status: result.status, ...timing }) + '\n',
    { mode: 0o600, flag: constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW })
    .catch(() => {});
  return result;
}
