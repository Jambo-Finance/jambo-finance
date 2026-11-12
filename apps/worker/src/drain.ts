import { performance } from 'node:perf_hooks';
import { Pool } from 'pg';
import { PgBoss, type JobWithMetadata } from 'pg-boss';
import { deliveryMaximumAttempts, deliveryQueueName, deliveryReviewReason, type DeliveryOutcome } from '@jambo-finance/mail/contracts';
import { mailQueueSchema } from '@jambo-finance/mail/migrations';
import { mailWakeLock } from '@jambo-finance/mail/wake';
import type { MailSender, SafeLog } from './contracts.js';
import { PostgresDeliveryRepository } from './postgres-repository.js';
import { createDeliveryProcessor } from './process-delivery.js';
import type { SendPacer } from './rate-limit.js';
import type { readWorkerSettings } from './settings.js';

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

async function observeQueue(pool: Pool): Promise<Observation & { observedMonotonic: number }> {
  // Read the actual queue after the commit barrier. Supervisor counters can lag
  // a committed producer, and a cached zero cannot justify closing the pools.
  const result = await pool.query<Observation>(`SELECT ${mailQueueSchema}.job_now() AS "observedAt",
    jobs.count AS "queuedCount", jobs.oldest AS "oldestQueuedAt",
    LEAST(jobs.ready_at, CASE WHEN jobs.expired_at IS NOT NULL THEN GREATEST(jobs.expired_at,
      COALESCE(q.monitor_claim_on,q.monitor_on)+$2::integer*interval '1 second') END) AS "nextDueAt"
    FROM ${mailQueueSchema}.queue q CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE state IN ('created','retry'))::integer AS count,
        min(created_on) FILTER (WHERE state IN ('created','retry')) AS oldest,
        min(start_after) FILTER (WHERE state IN ('created','retry') AND NOT blocked) AS ready_at,
        min(LEAST(started_on+expire_seconds*interval '1 second',
          heartbeat_on+heartbeat_seconds*interval '1 second')) FILTER (WHERE state='active') AS expired_at
      FROM ${mailQueueSchema}.job WHERE name=q.name AND state IN ('created','retry','active')
    ) jobs WHERE q.name=$1`, [deliveryQueueName, monitorSeconds]);
  const row = result.rows[0];
  if (!row) throw new Error('Mail queue is unavailable.');
  return { ...row, observedMonotonic: performance.now() };
}

type DrainOptions = {
  settings: ReturnType<typeof readWorkerSettings>;
  log: SafeLog;
  send: MailSender;
  pace: SendPacer;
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
  boss.on('error', () => log({ event: 'mail.queue-error' }));
  boss.on('warning', () => log({ event: 'mail.queue-warning' }));
  for (const connectionPool of [pool, queuePool]) {
    connectionPool.on('error', () => log({ event: 'mail.database-error' }));
  }

  const processJob = async (job: Job, fetchStarted: number) => {
    const attempt = { id: job.id, retryCount: job.retryCount };
    if (!job.data || Object.keys(job.data).length !== 1 || typeof job.data.deliveryId !== 'string'
      || job.heartbeatSeconds !== null || !Number.isSafeInteger(job.expireInSeconds) || job.expireInSeconds < 1) {
      await boss.fail(deliveryQueueName, attempt, invalidJob);
      return;
    }
    // The application lease lasts 60 seconds. Bound the attempt sooner and
    // subtract the entire fetch latency, without comparing two host clocks.
    const expiresInMs = job.expireInSeconds * 1000 - Math.ceil(performance.now() - fetchStarted);
    if (expiresInMs <= 0) return; // Native supervision will recover it.
    const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(maxAttemptMs, expiresInMs))]);
    let outcome: DeliveryOutcome;
    try {
      outcome = await processDelivery(job.data.deliveryId, attemptSignal,
        job.retryCount >= Math.min(job.retryLimit, deliveryMaximumAttempts - 1));
    } catch {
      await boss.fail(deliveryQueueName, attempt, retryJob);
      return;
    }
    // A connection loss during settlement can be ambiguous. If complete fails,
    // leave native expiry recovery to reconcile the attempt.
    const review = outcome.state === 'failed' && outcome.reason === 'transport-failed';
    await boss.complete(deliveryQueueName, attempt, review ? { reason: deliveryReviewReason } : undefined);
  };

  const drainLane = async () => {
    while (!signal.aborted) {
      const fetchStarted = performance.now();
      const [job] = await boss.fetch<{ deliveryId: string }>(deliveryQueueName, { batchSize: 1, includeMetadata: true });
      if (!job) return;
      await processJob(job, fetchStarted);
    }
  };

  try {
    let queueStarted = false;
    while (!signal.aborted) {
      const generation = options.generation();
      // One autocommit transaction holds the exclusive lock solely as a commit
      // barrier. Queue reads occur in fresh statements after that transaction.
      await pool.query('SELECT pg_advisory_xact_lock($1::bigint)', [mailWakeLock]);
      if (signal.aborted) return;
      if (!queueStarted) {
        await boss.start({ attempts: 1 });
        const queue = await boss.getQueue(deliveryQueueName);
        if (!queue || queue.policy !== 'standard' || queue.heartbeatSeconds !== null) {
          throw new Error('Reviewed mail queue is not installed.');
        }
        await options.startupCleanup(repository);
        queueStarted = true;
      }
      if (signal.aborted) return;
      await boss.supervise(deliveryQueueName, { reindex: false });
      const lanes = await Promise.allSettled(Array.from({ length: settings.concurrency }, drainLane));
      if (lanes.some(lane => lane.status === 'rejected')) throw new Error('A mail drain lane failed.');
      if (signal.aborted) return;
      const observation = await observeQueue(pool);
      options.observe(observation);
      if (generation === options.generation()) return { generation, observation };
    }
  } finally {
    try { await boss.stop({ graceful: false }); }
    finally {
      const closed = await Promise.allSettled([pool.end(), queuePool.end()]);
      if (closed.some(result => result.status === 'rejected')) throw new Error('Mail database resources could not close.');
    }
  }
}
