import { performance } from 'node:perf_hooks';
import { Pool } from 'pg';
import { PgBoss, type JobWithMetadata } from 'pg-boss';
import { deliveryMaximumAttempts, deliveryQueueName, deliveryReviewReason, staffNoticeMaximumAttempts, staffNoticeQueueName,
  type DeliveryOutcome } from '@jambo-finance/mail/contracts';
import { mailQueueSchema } from '@jambo-finance/mail/migrations';
import { mailWakeLock } from '@jambo-finance/mail/wake';
import type { MailSender, SafeLog } from './contracts.js';
import { PostgresDeliveryRepository } from './postgres-repository.js';
import { createDeliveryProcessor } from './process-delivery.js';
import type { SendPacer } from './rate-limit.js';
import { createStaffNoticeProcessor, PostgresStaffNoticeDeliveryRepository } from './staff-notice-delivery.js';
import type { StaffPushSender } from './staff-push.js';
import type { readWorkerSettings } from './settings.js';
import { caseReferenceQueueName, createCaseReferenceJobs, createCaseReferenceRateLimitSettlement,
  type CaseReferencePorts } from './case-reference-jobs.js';

const monitorSeconds = 5;
const maxAttemptMs = 45_000;
const invalidJob = { reason: 'invalid-job' };
const retryJob = { reason: 'retry-or-review' };

type Observation = {
  observedAt: Date;
  queuedCount: number;
  oldestQueuedAt: Date | null;
  nextDueAt: Date | null;
};

async function observeQueue(pool: Pool, queues: readonly string[]): Promise<Observation & { observedMonotonic: number }> {
  // Read the actual queue after the commit barrier. Supervisor counters can lag
  // a committed producer, and a cached zero cannot justify closing the pools.
  const result = await pool.query<Observation & { queueCount: number }>(`SELECT ${mailQueueSchema}.job_now() AS "observedAt",
    count(q.name)::integer AS "queueCount", sum(jobs.count)::integer AS "queuedCount", min(jobs.oldest) AS "oldestQueuedAt",
    min(LEAST(jobs.ready_at, CASE WHEN jobs.expired_at IS NOT NULL THEN GREATEST(jobs.expired_at,
      COALESCE(q.monitor_claim_on,q.monitor_on)+$2::integer*interval '1 second') END)) AS "nextDueAt"
    FROM ${mailQueueSchema}.queue q CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE state IN ('created','retry'))::integer AS count,
        min(created_on) FILTER (WHERE state IN ('created','retry')) AS oldest,
        min(start_after) FILTER (WHERE state IN ('created','retry') AND NOT blocked) AS ready_at,
        min(LEAST(started_on+expire_seconds*interval '1 second',
          heartbeat_on+heartbeat_seconds*interval '1 second')) FILTER (WHERE state='active') AS expired_at
      FROM ${mailQueueSchema}.job WHERE name=q.name AND state IN ('created','retry','active')
    ) jobs WHERE q.name=ANY($1::text[])`, [queues, monitorSeconds]);
  const row = result.rows[0];
  if (!row || row.queueCount !== queues.length) throw new Error('A delivery queue is unavailable.');
  return { observedAt: row.observedAt, queuedCount: row.queuedCount,
    oldestQueuedAt: row.oldestQueuedAt, nextDueAt: row.nextDueAt, observedMonotonic: performance.now() };
}

type DrainOptions = {
  settings: ReturnType<typeof readWorkerSettings>;
  log: SafeLog;
  send: MailSender;
  pace: SendPacer;
  push: StaffPushSender | null;
  pushPace: SendPacer;
  references?: CaseReferencePorts | null;
  signal: AbortSignal;
  generation: () => number;
  startupCleanup: (repository: PostgresDeliveryRepository) => Promise<void>;
  observe: (observation: Observation) => void;
};

type Job = JobWithMetadata<{ deliveryId: string }>;

export async function drainMail(options: DrainOptions) {
  const { settings, log, signal } = options;
  const poolOptions = { connectionString: settings.databaseUrl, max: 2,
    connectionTimeoutMillis: 5000, query_timeout: 5000, statement_timeout: 5000 };
  const pool = new Pool({ ...poolOptions, application_name: 'jambo-finance-mail-delivery' });
  const queuePool = new Pool({ ...poolOptions, application_name: 'jambo-finance-mail-queue' });
  const boss = new PgBoss({ db: { executeSql: (statement, values) => queuePool.query(statement, values) },
    schema: mailQueueSchema, migrate: false, createSchema: false, schedule: false,
    // Keep native claim recovery running through sustained traffic. Stopping
    // this drain stops supervision and closes the queue's owned pool.
    supervise: true, monitorIntervalSeconds: monitorSeconds, registerInstance: false,
    useListenNotify: false, persistWarnings: false, persistQueueStats: false });
  const repository = new PostgresDeliveryRepository(pool);
  const processDelivery = createDeliveryProcessor({ repository, deliveryKey: settings.deliveryKey,
    origin: settings.origin, send: options.send, pace: options.pace, log });
  const staffNotice = settings.staffNotices ? createStaffNoticeProcessor({
    repository: new PostgresStaffNoticeDeliveryRepository(pool), origin: settings.origin, send: options.send,
    emailPace: options.pace, push: options.push, pushPace: options.pushPace,
    invalidPushConfiguration: settings.invalidPushConfiguration, log,
  }) : null;
  const queues = staffNotice ? [deliveryQueueName, staffNoticeQueueName] : [deliveryQueueName];
  const referenceJobs = settings.referenceCapture && options.references
    ? createCaseReferenceJobs({ boss, ports: options.references, since: settings.referenceCapture.since, log,
      settleRateLimited: createCaseReferenceRateLimitSettlement({ boss, queuePool }) }) : null;
  let referenceReady = false;
  let referenceQueueInstalled = false;
  let referenceUnavailable = false;
  let referenceRetryAt = 0;
  let processedInRound = 0;
  let queueTurn = 0;
  const roundLimit = 64;
  const unavailableReference = () => {
    referenceReady = false; referenceUnavailable = true;
    referenceRetryAt = performance.now() + settings.pollSeconds * 1000;
    log({ event: 'case-reference.unavailable' });
  };
  const reconcileReferences = async () => {
    if (!referenceReady || !referenceJobs || signal.aborted) return false;
    try { return await referenceJobs.reconcile(signal); }
    catch {
      if (signal.aborted) return false;
      unavailableReference(); return false;
    }
  };
  boss.on('error', () => log({ event: 'mail.queue-error' }));
  boss.on('warning', () => log({ event: 'mail.queue-warning' }));
  for (const connectionPool of [pool, queuePool]) {
    connectionPool.on('error', () => log({ event: 'mail.database-error' }));
  }

  const processJob = async (job: Job, fetchStarted: number, queue: string) => {
    const attempt = { id: job.id, retryCount: job.retryCount };
    if (!job.data || Object.keys(job.data).length !== 1 || typeof job.data.deliveryId !== 'string'
      || job.heartbeatSeconds !== null || !Number.isSafeInteger(job.expireInSeconds) || job.expireInSeconds < 1) {
      await boss.fail(queue, attempt, invalidJob);
      return;
    }
    // The application lease lasts 60 seconds. Bound the attempt sooner and
    // subtract the entire fetch latency, without comparing two host clocks.
    const expiresInMs = job.expireInSeconds * 1000 - Math.ceil(performance.now() - fetchStarted);
    if (expiresInMs <= 0) return; // Native supervision will recover it.
    const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(maxAttemptMs, expiresInMs))]);
    let outcome: DeliveryOutcome | undefined;
    try {
      if (queue === staffNoticeQueueName && staffNotice) {
        await staffNotice(job.data.deliveryId, attemptSignal,
          job.retryCount >= Math.min(job.retryLimit, staffNoticeMaximumAttempts - 1));
      } else {
        outcome = await processDelivery(job.data.deliveryId, attemptSignal,
          job.retryCount >= Math.min(job.retryLimit, deliveryMaximumAttempts - 1));
      }
    } catch {
      await boss.fail(queue, attempt, retryJob);
      return;
    }
    // A connection loss during settlement can be ambiguous. If complete fails,
    // leave native expiry recovery to reconcile the attempt.
    const review = outcome?.state === 'failed' && outcome.reason === 'transport-failed';
    await boss.complete(queue, attempt, review ? { reason: deliveryReviewReason } : undefined);
  };

  const drainLane = async () => {
    const laneQueues = referenceJobs ? [...queues, caseReferenceQueueName] : queues;
    while (!signal.aborted) {
      if (referenceJobs && processedInRound >= roundLimit) return;
      const first = queueTurn++ % laneQueues.length;
      let found = false;
      for (let offset = 0; offset < laneQueues.length && !signal.aborted; offset++) {
        const queue = laneQueues[(first + offset) % laneQueues.length];
        if (queue === caseReferenceQueueName && !referenceReady) continue;
        const fetchStarted = performance.now();
        const [job] = await boss.fetch<{ deliveryId: string }>(queue, { batchSize: 1, includeMetadata: true });
        if (!job) continue;
        processedInRound++;
        found = true;
        if (queue === caseReferenceQueueName && referenceJobs) {
          try { await referenceJobs.process(job, fetchStarted, signal); }
          catch {
            if (signal.aborted) return;
            // Native lease expiry owns an uncertain acknowledgement. Disable
            // this lane for the round without changing ordinary mail outcomes.
            unavailableReference();
          }
        } else await processJob(job, fetchStarted, queue);
        break;
      }
      if (!found) return;
    }
  };

  const drainUntilIdle = async () => {
    let queueStarted = false;
    while (!signal.aborted) {
      const generation = options.generation();
      // One autocommit transaction holds the exclusive lock solely as a commit
      // barrier. Queue reads occur in fresh statements after that transaction.
      await pool.query('SELECT pg_advisory_xact_lock($1::bigint)', [mailWakeLock]);
      if (signal.aborted) return;
      if (!queueStarted) {
        await boss.start({ attempts: 1 });
        for (const name of queues) {
          const queue = await boss.getQueue(name);
          if (!queue || queue.policy !== 'standard' || queue.heartbeatSeconds !== null
            || name === staffNoticeQueueName && (queue.partition || queue.notify)) {
            throw new Error('A reviewed delivery queue is not installed.');
          }
        }
        if (referenceJobs) {
          try {
            await referenceJobs.validate();
            referenceReady = true; referenceQueueInstalled = true;
          } catch { unavailableReference(); }
        }
        await options.startupCleanup(repository);
        queueStarted = true;
      }
      if (signal.aborted) return;
      if (referenceJobs && !referenceReady && performance.now() >= referenceRetryAt) {
        try {
          await referenceJobs.validate();
          referenceReady = true; referenceQueueInstalled = true; referenceUnavailable = false;
        } catch { unavailableReference(); }
      }
      for (const queue of queues) await boss.supervise(queue, { reindex: false });
      if (referenceReady) {
        try { await boss.supervise(caseReferenceQueueName, { reindex: false }); }
        catch { unavailableReference(); }
      }
      await reconcileReferences();
      processedInRound = 0;
      const lanes = await Promise.allSettled(Array.from({ length: settings.concurrency }, drainLane));
      if (lanes.some(lane => lane.status === 'rejected')) throw new Error('A mail drain lane failed.');
      if (signal.aborted) return;
      // Newly accepted sends become durable capture intent in this same drain.
      // A full page keeps the keyset cursor moving past retained terminal jobs.
      const moreReferences = await reconcileReferences();
      const observation = await observeQueue(pool, queues);
      let nextDueAt = observation.nextDueAt;
      if (referenceQueueInstalled) {
        const referenceObservation = await observeQueue(pool, [caseReferenceQueueName]);
        if (referenceObservation.nextDueAt && (!nextDueAt || referenceObservation.nextDueAt < nextDueAt)) {
          nextDueAt = referenceObservation.nextDueAt;
        }
      }
      if (referenceUnavailable) {
        const retryAt = new Date(observation.observedAt.getTime() + Math.max(0, referenceRetryAt - performance.now()));
        if (!nextDueAt || nextDueAt > retryAt) nextDueAt = retryAt;
      }
      options.observe(observation);
      if (moreReferences || referenceJobs && processedInRound >= roundLimit) continue;
      if (generation === options.generation()) return { generation, observation, nextDueAt };
    }
  };
  let result: Awaited<ReturnType<typeof drainUntilIdle>>;
  let drainFailure: { error: unknown } | undefined;
  try { result = await drainUntilIdle(); }
  catch (error) { drainFailure = { error }; }
  let stopFailure: { error: unknown } | undefined;
  try { await boss.stop({ graceful: false }); }
  catch (error) { stopFailure = { error }; }
  const closed = await Promise.allSettled([pool, queuePool].map(async connectionPool => connectionPool.end()));
  // Preserve the former nested cleanup's error precedence after every owned
  // closer has run: pool closure, native supervisor stop, then drain failure.
  if (closed.some(outcome => outcome.status === 'rejected')) throw new Error('Mail database resources could not close.');
  if (stopFailure) throw stopFailure.error;
  if (drainFailure) throw drainFailure.error;
  return result;
}
