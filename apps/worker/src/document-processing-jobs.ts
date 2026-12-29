import { performance } from 'node:perf_hooks';
import type { Db, JobWithMetadata, PgBoss, Queue } from 'pg-boss';
import { Client, type Pool, type PoolClient } from 'pg';

export type DocumentProcessingTask = Readonly<{ caseId: string; versionId: string; attemptId: string }>;
export type DocumentProcessingPorts = Readonly<{
  reconcile(signal: AbortSignal): Promise<boolean>;
  renewExpired?(signal: AbortSignal): Promise<boolean>;
  process(task: DocumentProcessingTask, claim: Readonly<{ jobId: string; retryCount: number }>,
    remainingMilliseconds: number, signal: AbortSignal): Promise<void>;
}>;
export type DocumentProcessingQueueName = 'case-document-processing' | 'case-document-processing-hosted';
export type DocumentProcessingPolicy = Readonly<{
  queueName: DocumentProcessingQueueName; policy: 'singleton';
  expireInSeconds: 180; heartbeatSeconds: 60; touchIntervalSeconds: 20;
  processorBudgetMilliseconds: 120000; retryLimit: 2; retryDelay: 5;
  retryBackoff: true; retryDelayMax: 15; maxAgeMilliseconds: 300000;
}>;
type Boss = Pick<PgBoss, 'getQueue' | 'findJobs' | 'touch' | 'complete' | 'fail'>;
type Job = JobWithMetadata<DocumentProcessingTask>;
type Attempt = Readonly<{ id: string; retryCount: number }>;
const localQueueName = 'case-document-processing';
const hostedQueueName = 'case-document-processing-hosted';
const secondSlot = 'document-check-slot-2';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fixed: DocumentProcessingPolicy = Object.freeze({ queueName: localQueueName, policy: 'singleton', expireInSeconds: 180,
  heartbeatSeconds: 60, touchIntervalSeconds: 20, processorBudgetMilliseconds: 120000,
  retryLimit: 2, retryDelay: 5, retryBackoff: true, retryDelayMax: 15, maxAgeMilliseconds: 300000 });
// An ignored callback retains its slot across factories and restarted drains.
// The Case port must kill its processor and fence late domain writes on abort.
let callbackOwner: symbol | undefined;
const activeCallbacks = new Map<string | null, string | null>();
const unavailable = () => new Error('Document processing jobs are unavailable.');

function isDocumentProcessingQueueName(value: unknown): value is DocumentProcessingQueueName {
  return value === localQueueName || value === hostedQueueName;
}

/** The deployment caller must first stop producers. A parked worker snapshot
 * cannot prove that active jobs and future retries have finished. */
export async function requireEmptyDocumentQueue(connectionString: string,
  queueName: DocumentProcessingQueueName = localQueueName): Promise<void> {
  if (!isDocumentProcessingQueueName(queueName)) throw unavailable();
  const client = new Client({ connectionString, enableChannelBinding: true, connectionTimeoutMillis: 5000,
    query_timeout: 10_000, application_name: 'jambo-finance-document-queue-check' });
  client.on('error', () => {});
  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');
    try {
      await client.query("SET LOCAL statement_timeout = '5s'");
      const { rows } = await client.query<{ empty: boolean }>(`SELECT
        current_user = 'jambo_document_queue' AND session_user = current_user
        AND NOT pg_catalog.pg_is_in_recovery()
        AND NOT pg_catalog.row_security_active('application_jobs.job'::regclass)
        AND NOT EXISTS (SELECT 1 FROM application_jobs.job WHERE name = $1
          AND state IN ('created', 'retry', 'active')) AS empty
        FROM application_jobs.queue WHERE name = $1`, [queueName]);
      if (rows.length !== 1 || rows[0]?.empty !== true) throw unavailable();
    } finally { await client.query('ROLLBACK'); }
  } finally { await client.end(); }
}

function active(signal: AbortSignal) { if (signal.aborted) throw unavailable(); }
function plain(value: unknown, keys: readonly string[]) {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const own = Reflect.ownKeys(value);
  return own.length === keys.length && own.every(key => typeof key === 'string' && keys.includes(key)
    && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'));
}
function task(value: DocumentProcessingTask): DocumentProcessingTask {
  if (!plain(value, ['caseId', 'versionId', 'attemptId'])
    || ![value.caseId, value.versionId, value.attemptId].every(id => typeof id === 'string' && uuid.test(id))
    || value.attemptId !== value.versionId) throw unavailable();
  return Object.freeze({ caseId: value.caseId, versionId: value.versionId, attemptId: value.attemptId });
}
function sameTask(left: DocumentProcessingTask, right: DocumentProcessingTask) {
  return left.caseId === right.caseId && left.versionId === right.versionId && left.attemptId === right.attemptId;
}
function requireQueue(value: Queue | null, queueName: DocumentProcessingQueueName) {
  if (!value || value.name !== queueName || value.policy !== 'singleton' || value.partition !== false
    || value.notify !== false || value.deadLetter != null || value.expireInSeconds !== fixed.expireInSeconds
    || value.heartbeatSeconds !== fixed.heartbeatSeconds || value.retryLimit !== fixed.retryLimit
    || value.retryDelay !== fixed.retryDelay || value.retryBackoff !== true || value.retryDelayMax !== fixed.retryDelayMax) throw unavailable();
}
function requireJob(value: Job, expected: DocumentProcessingTask, concurrency: 1 | 2, queueName: DocumentProcessingQueueName) {
  if (!value || value.name !== queueName || value.id !== expected.attemptId || value.state !== 'active'
    || !sameTask(task(value.data), expected) || value.policy !== 'singleton'
    || (value.singletonKey !== null && (concurrency === 1 || value.singletonKey !== secondSlot))
    || value.singletonOn !== null || value.groupId != null || value.groupTier != null
    || value.blocked !== false || value.blocking !== false || value.pendingDependencies !== 0 || value.deadLetter != null
    || value.expireInSeconds !== fixed.expireInSeconds || value.heartbeatSeconds !== fixed.heartbeatSeconds
    || value.retryLimit !== fixed.retryLimit || value.retryDelay !== fixed.retryDelay || value.retryBackoff !== true
    || value.retryDelayMax !== fixed.retryDelayMax || !Number.isInteger(value.retryCount)
    || value.retryCount < 0 || value.retryCount > fixed.retryLimit
    || !(value.createdOn instanceof Date) || !Number.isFinite(value.createdOn.getTime())
    || !(value.startedOn instanceof Date) || !Number.isFinite(value.startedOn.getTime())
    || value.heartbeatOn !== null && (!(value.heartbeatOn instanceof Date) || !Number.isFinite(value.heartbeatOn.getTime()))) throw unavailable();
}
async function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  active(signal);
  let abort: () => void = () => {};
  const canceled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(unavailable()); signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([work, canceled]); }
  finally { signal.removeEventListener('abort', abort); }
}

/** Optional local proof lane only. Case owns atomic production, engine isolation,
 * exact-version policy/actor fences and the first-attempt five-minute deadline.
 * The injected pool is borrowed; this adapter never ends it or installs queues. */
export function createDocumentProcessingJobs(options: Readonly<{
  boss: Boss; queuePool: Pick<Pool, 'connect'>; ports: DocumentProcessingPorts; policy: DocumentProcessingPolicy;
  concurrency?: 1 | 2;
}>) {
  if (!options || !plain(options.policy, Object.keys(fixed))
    || !isDocumentProcessingQueueName(options.policy.queueName)
    || Object.keys(fixed).some(key => key !== 'queueName'
      && options.policy[key as keyof DocumentProcessingPolicy] !== fixed[key as keyof DocumentProcessingPolicy])
    || options.concurrency !== undefined && options.concurrency !== 1 && options.concurrency !== 2
    // The optional two-slot native claim function is tied to the legacy local queue.
    || options.policy.queueName === hostedQueueName && options.concurrency === 2
    || typeof options.queuePool?.connect !== 'function'
    || ['getQueue', 'findJobs', 'touch', 'complete', 'fail'].some(key => typeof options.boss?.[key as keyof Boss] !== 'function')
    || typeof options.ports?.reconcile !== 'function' || typeof options.ports.process !== 'function') throw unavailable();
  const { boss, queuePool } = options;
  const { queueName } = options.policy;
  const concurrency = options.concurrency ?? 1;
  const owner = Symbol();
  const renewExpired = options.ports.renewExpired?.bind(options.ports);
  if (renewExpired && queueName !== hostedQueueName) throw unavailable();
  const reconcile = options.ports.reconcile.bind(options.ports), processTask = options.ports.process.bind(options.ports);

  const activeAttemptIds = () => [...activeCallbacks.values()].filter((id): id is string => id !== null);

  function requireCallbackSlot(versionId?: string | null, attemptId?: string) {
    if (callbackOwner !== undefined && callbackOwner !== owner || activeCallbacks.size >= concurrency
      || activeCallbacks.has(null) || versionId !== undefined && activeCallbacks.has(versionId)
      || versionId === null && activeCallbacks.size > 0 || attemptId !== undefined && activeAttemptIds().includes(attemptId)) throw unavailable();
  }

  function enterCallback(versionId: string | null, attemptId?: string) {
    requireCallbackSlot(versionId, attemptId);
    callbackOwner = owner;
    activeCallbacks.set(versionId, attemptId ?? null);
    return () => {
      activeCallbacks.delete(versionId);
      if (!activeCallbacks.size) callbackOwner = undefined;
    };
  }

  async function queueTransaction<T>(signal: AbortSignal, work: (db: Db) => Promise<T>, beforeCommit?: (value: T) => void) {
    active(signal);
    let client: PoolClient;
    const opening = Promise.resolve().then(() => { active(signal); return queuePool.connect(); });
    try { client = await bounded(opening, signal); }
    catch { void opening.then(value => value.release(true)).catch(() => {}); throw unavailable(); }
    let released = false;
    const release = (destroy = false) => { if (!released) { released = true; client.release(destroy); } };
    const abort = () => release(true);
    signal.addEventListener('abort', abort, { once: true });
    const query: Db['executeSql'] = async (statement, values) => {
      active(signal); if (released) throw unavailable();
      const result = await client.query(statement, values); active(signal); return result;
    };
    const db: Db = { executeSql: query };
    try {
      active(signal);
      await query('BEGIN');
      await query("SELECT set_config('lock_timeout','5s',true),set_config('statement_timeout','10s',true)");
      const value = await work(db);
      beforeCommit?.(value);
      await query('COMMIT');
      return value;
    } catch {
      if (!released) { try { await client.query('ROLLBACK'); } catch { release(true); } }
      throw unavailable();
    } finally { signal.removeEventListener('abort', abort); release(); }
  }

  const fenced = (attempt: Attempt, expected: DocumentProcessingTask, slot: Job['singletonKey'],
    action: 'touch' | 'complete' | 'fail', signal: AbortSignal) =>
    queueTransaction(signal, async db => {
      const lock = await db.executeSql(`SELECT id FROM application_jobs.job
        WHERE name=$1 AND id=$2::uuid AND state='active' AND retry_count=$3::integer FOR UPDATE`,
      [queueName, attempt.id, attempt.retryCount]);
      if (lock.rows.length !== 1) return false;
      const found = await boss.findJobs<DocumentProcessingTask>(queueName, { id: attempt.id, limit: 1, db });
      active(signal);
      if (found.length !== 1) throw unavailable();
      const current = found[0]; requireJob(current, expected, concurrency, queueName);
      if (current.retryCount !== attempt.retryCount || current.singletonKey !== slot) throw unavailable();
      const clock = await db.executeSql('SELECT clock_timestamp() AS now', []);
      const now = clock.rows[0]?.now;
      if (!(now instanceof Date) || !Number.isFinite(now.getTime()) || now < current.createdOn || now < current.startedOn
        || now.getTime() - current.createdOn.getTime() >= fixed.maxAgeMilliseconds
        || now.getTime() - current.startedOn.getTime() >= fixed.expireInSeconds * 1000
        || now.getTime() - (current.heartbeatOn ?? current.startedOn).getTime() >= fixed.heartbeatSeconds * 1000) throw unavailable();
      const result = action === 'touch' ? await boss.touch(queueName, attempt, { db })
        : action === 'complete' ? await boss.complete(queueName, attempt, undefined, { db })
          : await boss.fail(queueName, attempt, { reason: 'document-processing-failed' }, { db });
      active(signal);
      // Installed pg-boss 12.38.1 returns these runtime fields, omitted by its type.
      const count = result as { affected?: unknown; settled?: unknown };
      if (count.affected !== 1 || !Array.isArray(count.settled) || count.settled.length !== 1 || count.settled[0] !== attempt.id) throw unavailable();
      return true;
    });

  return Object.freeze({
    queueName,
    async validate(signal: AbortSignal = new AbortController().signal) {
      if (callbackOwner !== undefined) throw unavailable();
      requireQueue(await boss.getQueue(queueName), queueName);
      if (concurrency === 2) await queueTransaction(signal, async db => {
        const configured = await db.executeSql(`SELECT pg_catalog.has_function_privilege(
          pg_catalog.to_regprocedure('application_jobs.claim_document_processing_job(uuid[])'),'EXECUTE') AS allowed`, []);
        if (configured.rows.length !== 1 || configured.rows[0]?.allowed !== true) throw unavailable();
      });
      if (callbackOwner !== undefined) throw unavailable();
    },
    async claim(signal: AbortSignal) {
      if (concurrency !== 2) throw unavailable();
      requireCallbackSlot();
      return queueTransaction(signal, async db => {
        requireCallbackSlot();
        const claimed = await db.executeSql(`SELECT id, retry_count AS "retryCount"
          FROM application_jobs.claim_document_processing_job($1::uuid[])`, [activeAttemptIds()]);
        if (!claimed.rows.length) return undefined;
        const [winner] = claimed.rows;
        if (claimed.rows.length !== 1 || typeof winner.id !== 'string' || !uuid.test(winner.id)
          || !Number.isSafeInteger(winner.retryCount) || winner.retryCount < 0 || winner.retryCount > fixed.retryLimit) throw unavailable();
        const jobs = await boss.findJobs<DocumentProcessingTask>(queueName, { id: winner.id, limit: 1, db });
        const [job] = jobs;
        if (jobs.length !== 1 || job.id !== winner.id || job.retryCount !== winner.retryCount) throw unavailable();
        requireJob(job, task(job.data), concurrency, queueName);
        return job;
      }, job => {
        if (job) requireCallbackSlot(job.data.versionId, job.id);
      });
    },
    async reconcile(signal: AbortSignal, idle = false): Promise<boolean> {
      active(signal);
      const work = idle ? renewExpired : reconcile;
      if (!work) return false;
      const release = enterCallback(null);
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), fixed.processorBudgetMilliseconds);
      const child = AbortSignal.any([signal, stop.signal]);
      let settled = false;
      const pending = Promise.resolve().then(() => { active(child); return work(child); })
        .then(value => { settled = true; return value; }, () => { settled = true; throw unavailable(); });
      try {
        const result = await bounded(pending, child); active(child);
        if (typeof result !== 'boolean') throw unavailable();
        return result;
      } finally {
        clearTimeout(timer); stop.abort();
        if (settled) release(); else void pending.then(release, release);
      }
    },
    async process(job: Job, fetchStarted: number, signal: AbortSignal): Promise<void> {
      active(signal);
      const expected = task(job?.data); requireJob(job, expected, concurrency, queueName);
      const attempt: Attempt = Object.freeze({ id: job.id, retryCount: job.retryCount });
      const slot = job.singletonKey;
      const elapsed = performance.now() - fetchStarted;
      if (!Number.isFinite(fetchStarted) || !Number.isFinite(elapsed) || elapsed < 0) throw unavailable();
      const deadline = fetchStarted + fixed.processorBudgetMilliseconds;
      if (elapsed >= fixed.processorBudgetMilliseconds) throw unavailable();
      const release = enterCallback(expected.versionId, attempt.id);
      const stop = new AbortController();
      const child = AbortSignal.any([signal, stop.signal]);
      const deadlineTimer = setTimeout(() => stop.abort(), Math.max(1, deadline - performance.now()));
      let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
      let heartbeat: Promise<unknown> | undefined, heartbeatStopped = false;
      let pending: Promise<boolean> | undefined, settled = false;
      const armHeartbeat = () => {
        if (heartbeatStopped || child.aborted) return;
        heartbeatTimer = setTimeout(() => {
          heartbeat = fenced(attempt, expected, slot, 'touch', child).then(touched => {
            if (!touched) stop.abort(); else armHeartbeat();
          }, () => { stop.abort(); });
        }, fixed.touchIntervalSeconds * 1000);
      };
      const stopHeartbeat = async () => {
        heartbeatStopped = true; if (heartbeatTimer) clearTimeout(heartbeatTimer);
        if (heartbeat) await heartbeat;
      };
      try {
        if (!await fenced(attempt, expected, slot, 'touch', child)) return;
        active(child);
        const remaining = Math.floor(deadline - performance.now());
        if (remaining < 1) throw unavailable();
        armHeartbeat();
        pending = Promise.resolve().then(() => {
          active(child);
          const callbackBudget = Math.floor(deadline - performance.now());
          if (callbackBudget < 1) throw unavailable();
          return processTask(expected, Object.freeze({ jobId: attempt.id, retryCount: attempt.retryCount }),
            callbackBudget, child);
        }).then(() => { settled = true; return true; }, () => { settled = true; return false; });
        const succeeded = await bounded(pending, child);
        await stopHeartbeat(); active(child);
        if (!await fenced(attempt, expected, slot, succeeded ? 'complete' : 'fail', child)) throw unavailable();
      } catch { throw unavailable(); }
      finally {
        stop.abort(); clearTimeout(deadlineTimer); await stopHeartbeat();
        if (!pending || settled) release(); else void pending.then(release, release);
      }
    },
  });
}
