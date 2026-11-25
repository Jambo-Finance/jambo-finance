import { performance } from 'node:perf_hooks';
import type { PgBoss, JobWithMetadata, Queue, Db } from 'pg-boss';
import type { Pool } from 'pg';
import { mailQueueSchema } from '@jambo-finance/mail/migrations';
import { ZeptoMailReferenceError } from './zeptomail-reference.js';

export const caseReferenceQueueName = 'case-reference-capture';
export const caseReferenceQueueOptions = Object.freeze({
  policy: 'standard' as const, partition: false, notify: false,
  retryLimit: 11, retryDelay: 30, retryBackoff: true, retryDelayMax: 900,
  expireInSeconds: 120, retentionSeconds: 691_200, deleteAfterSeconds: 691_200,
});
export type CaseReferenceCursor = Readonly<{ acceptedAt: Date; id: string }>;
export type CaseReferenceCandidate = Readonly<{ deliveryId: string; acceptedAt: Date }>;
export type CaseReferencePorts = Readonly<{
  listMissingAccepted(input: Readonly<{ since: Date; after?: CaseReferenceCursor; limit: number }>, signal?: AbortSignal): Promise<readonly CaseReferenceCandidate[]>;
  captureDelivery(deliveryId: string, signal?: AbortSignal): Promise<unknown>;
}>;
type Boss = Pick<PgBoss, 'getQueue' | 'send' | 'findJobs' | 'fail' | 'complete'>;
type Job = JobWithMetadata<{ deliveryId: string }>;
export type CaseReferenceAttempt = Readonly<{ id: string; retryCount: number }>;
export type CaseReferenceRateLimitSettlement = (attempt: CaseReferenceAttempt, notBefore: Date) => Promise<void>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const unavailable = () => new Error('Case reference jobs are unavailable.');
const pageSize = 100;

export function validateCaseReferenceQueue(queue: Queue | null) {
  if (!queue || queue.name !== caseReferenceQueueName || queue.heartbeatSeconds !== null
    || queue.policy !== 'standard' || queue.partition !== false || queue.notify !== false
    || queue.retryLimit !== caseReferenceQueueOptions.retryLimit || queue.retryDelay !== caseReferenceQueueOptions.retryDelay
    || queue.retryBackoff !== true || queue.retryDelayMax !== caseReferenceQueueOptions.retryDelayMax
    || queue.expireInSeconds !== caseReferenceQueueOptions.expireInSeconds
    || queue.retentionSeconds !== caseReferenceQueueOptions.retentionSeconds
    || queue.deleteAfterSeconds !== caseReferenceQueueOptions.deleteAfterSeconds
    || queue.deadLetter != null) throw unavailable();
}

function requireJob(job: Job, deliveryId: string) {
  if (!job || job.name !== caseReferenceQueueName || job.id !== deliveryId || !uuid.test(deliveryId)
    || !job.data || Object.keys(job.data).length !== 1 || job.data.deliveryId !== deliveryId
    || job.policy !== 'standard' || job.heartbeatSeconds !== null || job.blocked || job.blocking
    || job.pendingDependencies !== 0 || job.deadLetter !== null
    || job.retryLimit !== caseReferenceQueueOptions.retryLimit || job.retryDelay !== caseReferenceQueueOptions.retryDelay
    || job.retryBackoff !== true || job.retryDelayMax !== caseReferenceQueueOptions.retryDelayMax
    || job.expireInSeconds !== caseReferenceQueueOptions.expireInSeconds
    || job.deleteAfterSeconds !== caseReferenceQueueOptions.deleteAfterSeconds
    || !Number.isSafeInteger(job.retryCount) || job.retryCount < 0 || job.retryCount > job.retryLimit
    || !(job.keepUntil instanceof Date) || !(job.createdOn instanceof Date)
    || !Number.isFinite(job.keepUntil.getTime()) || !Number.isFinite(job.createdOn.getTime())
    || job.keepUntil.getTime() - job.createdOn.getTime() < 604_800_000) throw unavailable();
}

/** Settle and defer one native claim atomically. Provider I/O is already over;
 * the job lock prevents a new claim from observing a fail/update gap. */
export function createCaseReferenceRateLimitSettlement(options: Readonly<{
  boss: Pick<PgBoss, 'findJobs' | 'fail' | 'update'>; queuePool: Pick<Pool, 'connect'>;
}>): CaseReferenceRateLimitSettlement {
  const { boss, queuePool } = options;
  return async (attempt, notBefore) => {
    if (!uuid.test(attempt?.id ?? '') || !Number.isSafeInteger(attempt.retryCount) || attempt.retryCount < 0
      || !(notBefore instanceof Date) || !Number.isFinite(notBefore.getTime())
      || notBefore.getTime() > Date.now() + 86_400_000) throw unavailable();
    const deadline = new Date(notBefore);
    const connection = await queuePool.connect();
    let failed = false;
    const db: Db = { executeSql: (statement, values) => connection.query(statement, values) };
    try {
      await connection.query('BEGIN');
      await connection.query("SELECT set_config('lock_timeout','5s',true),set_config('statement_timeout','10s',true)");
      const lock = await connection.query(`SELECT id FROM ${mailQueueSchema}.job
        WHERE name=$1 AND id=$2::uuid AND state='active' AND retry_count=$3::integer FOR UPDATE`,
      [caseReferenceQueueName, attempt.id, attempt.retryCount]);
      if (lock.rows.length === 0) { await connection.query('COMMIT'); return; }
      if (lock.rows.length !== 1) throw unavailable();
      const load = async () => {
        const rows = await boss.findJobs<{ deliveryId: string }>(caseReferenceQueueName, { id: attempt.id, limit: 1, db });
        if (rows.length !== 1) throw unavailable();
        const row = rows[0]; requireJob(row, attempt.id);
        if (row.retryCount !== attempt.retryCount) throw unavailable();
        return row;
      };
      if ((await load()).state !== 'active') throw unavailable();
      const result = await boss.fail(caseReferenceQueueName, attempt, { reason: 'reference-rate-limited' }, { db });
      // pg-boss12.38.1 returns this count at runtime; CommandResponse's empty
      // declaration does not expose it. Confirm the persisted state as well.
      if ((result as { affected?: unknown }).affected !== 1) throw unavailable();
      const saved = await load();
      if (saved.state === 'retry') {
        if (!(saved.startAfter instanceof Date) || !Number.isFinite(saved.startAfter.getTime())) throw unavailable();
        const startAfter = new Date(Math.max(saved.startAfter.getTime(), deadline.getTime()));
        const updated = await boss.update(caseReferenceQueueName, undefined, { id: attempt.id, startAfter, db });
        if (updated.updated !== 1 || updated.jobs.length !== 1 || updated.jobs[0] !== attempt.id) throw unavailable();
        const deferred = await load();
        if (deferred.state !== 'retry' || !(deferred.startAfter instanceof Date)
          || !Number.isFinite(deferred.startAfter.getTime()) || deferred.startAfter < startAfter) throw unavailable();
      } else if (saved.state !== 'failed') throw unavailable();
      await connection.query('COMMIT');
    } catch {
      failed = true;
      try { await connection.query('ROLLBACK'); } catch { /* Destroy this owned client below. */ }
      throw unavailable();
    } finally { connection.release(failed); }
  };
}

/** Native pg-boss owns claims, retries and recovery. This adapter carries only
 * delivery IDs and has no email sender or delivery-state mutation capability. */
export function createCaseReferenceJobs(options: Readonly<{
  boss: Boss; ports: CaseReferencePorts; since: Date;
  settleRateLimited?: CaseReferenceRateLimitSettlement;
  log?: (event: Readonly<{ event: string }>) => void;
  now?: () => Date;
}>) {
  if (!options?.boss || typeof options.ports?.listMissingAccepted !== 'function'
    || typeof options.ports?.captureDelivery !== 'function' || !(options.since instanceof Date)
    || !Number.isFinite(options.since.getTime())) throw unavailable();
  const { boss, ports } = options;
  const since = new Date(options.since);
  let after: CaseReferenceCursor | undefined;
  return Object.freeze({
    async validate() { validateCaseReferenceQueue(await boss.getQueue(caseReferenceQueueName)); },
    async reconcile(signal: AbortSignal): Promise<boolean> {
      signal.throwIfAborted();
      const rows = await ports.listMissingAccepted({ since: new Date(since),
        ...(after ? { after: { acceptedAt: new Date(after.acceptedAt), id: after.id } } : {}), limit: pageSize }, signal);
      signal.throwIfAborted();
      if (!Array.isArray(rows) || rows.length > pageSize) throw unavailable();
      let previous = after;
      // Snapshot and validate a whole bounded page before scheduling any job.
      const candidates = rows.map(row => {
        const acceptedAt = row?.acceptedAt instanceof Date ? new Date(row.acceptedAt) : null;
        if (typeof row?.deliveryId !== 'string' || !uuid.test(row.deliveryId) || !acceptedAt
          || !Number.isFinite(acceptedAt.getTime()) || acceptedAt < since
          || previous && (acceptedAt < previous.acceptedAt
            || acceptedAt.getTime() === previous.acceptedAt.getTime() && row.deliveryId <= previous.id)) throw unavailable();
        previous = Object.freeze({ acceptedAt, id: row.deliveryId });
        return Object.freeze({ deliveryId: row.deliveryId, acceptedAt });
      });
      for (const row of candidates) {
        signal.throwIfAborted();
        const id = await boss.send(caseReferenceQueueName, { deliveryId: row.deliveryId }, {
          id: row.deliveryId, retryLimit: caseReferenceQueueOptions.retryLimit,
          retryDelay: caseReferenceQueueOptions.retryDelay, retryBackoff: true,
          retryDelayMax: caseReferenceQueueOptions.retryDelayMax,
          expireInSeconds: caseReferenceQueueOptions.expireInSeconds,
          retentionSeconds: caseReferenceQueueOptions.retentionSeconds,
          deleteAfterSeconds: caseReferenceQueueOptions.deleteAfterSeconds,
        });
        signal.throwIfAborted();
        if (id !== null && id !== row.deliveryId) throw unavailable();
        if (id === null) {
          const saved = await boss.findJobs<{ deliveryId: string }>(caseReferenceQueueName, { id: row.deliveryId, limit: 1 });
          signal.throwIfAborted();
          if (saved.length !== 1) throw unavailable();
          requireJob(saved[0], row.deliveryId);
        }
        after = Object.freeze({ acceptedAt: new Date(row.acceptedAt), id: row.deliveryId });
      }
      const more = candidates.length === pageSize;
      if (!more) after = undefined;
      return more;
    },
    async process(job: Job, fetchStarted: number, signal: AbortSignal) {
      const attempt = { id: job.id, retryCount: job.retryCount };
      try {
        requireJob(job, job.data?.deliveryId);
        if (job.state !== 'active') throw unavailable();
      }
      catch { await boss.fail(caseReferenceQueueName, attempt, { reason: 'invalid-reference-job' }); return; }
      signal.throwIfAborted();
      const remaining = job.expireInSeconds * 1000 - Math.ceil(performance.now() - fetchStarted);
      if (remaining <= 0) return; // Native expiry recovery retains the attempt.
      const active = AbortSignal.any([signal, AbortSignal.timeout(Math.min(45_000, remaining))]);
      try {
        await ports.captureDelivery(job.data.deliveryId, active);
        active.throwIfAborted();
      } catch (error) {
        if (signal.aborted) throw unavailable();
        if (error instanceof ZeptoMailReferenceError && !error.retryable) {
          await boss.complete(caseReferenceQueueName, attempt, { reason: 'reference-review-required' });
          options.log?.({ event: 'case-reference.review-required' });
          return;
        }
        if (error instanceof ZeptoMailReferenceError && error.reason === 'RATE_LIMITED' && options.settleRateLimited) {
          const delay = error.retryAfterMs, now = (options.now ?? (() => new Date()))();
          if (!Number.isSafeInteger(delay) || delay! < 1 || delay! > 86_400_000
            || !(now instanceof Date) || !Number.isFinite(now.getTime())) throw unavailable();
          await options.settleRateLimited(attempt, new Date(now.getTime() + delay!));
          return;
        }
        await boss.fail(caseReferenceQueueName, attempt, { reason: 'reference-unavailable' });
        return;
      }
      // Lost completion acknowledgement is reconciled by native retry and the
      // append-only reference writer, never by resending an outbound message.
      await boss.complete(caseReferenceQueueName, attempt);
    },
  });
}
