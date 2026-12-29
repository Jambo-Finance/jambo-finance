import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { PgBoss, type JobWithMetadata } from 'pg-boss';
import { deliveryMaximumAttempts, deliveryQueueName, deliveryReviewReason, staffNoticeMaximumAttempts, staffNoticeQueueName,
  type DeliveryOutcome } from '@jambo-finance/mail/contracts';
import { mailQueueSchema } from '@jambo-finance/mail/migrations';
import { mailWakeLock } from '@jambo-finance/mail/wake';
import type { MailSender, SafeLog } from './contracts.js';
import { createCaseNoticeReader } from './case-notice-reader.js';
import { PostgresDeliveryRepository } from './postgres-repository.js';
import { createDeliveryProcessor, type DeliveryProcessorOptions } from './process-delivery.js';
import type { SendPacer } from './rate-limit.js';
import { createStaffNoticeProcessor, PostgresStaffNoticeDeliveryRepository } from './staff-notice-delivery.js';
import type { StaffPushSender } from './staff-push.js';
import type { WorkerSettings } from './settings.js';
import { caseReferenceQueueName, createCaseReferenceJobs, createCaseReferenceRateLimitSettlement,
  type CaseReferencePorts } from './case-reference-jobs.js';
import { createDocumentProcessingJobs, type DocumentProcessingPorts, type DocumentProcessingPolicy,
  type DocumentProcessingTask } from './document-processing-jobs.js';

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
  if (queues.length === 0) {
    // An unavailable document queue still needs the database clock for its retry.
    // Do not observe ordinary Mail queues in document-only mode.
    const result = await pool.query<{ observedAt: Date }>(`SELECT ${mailQueueSchema}.job_now() AS "observedAt"`);
    return { observedAt: result.rows[0].observedAt, queuedCount: 0, oldestQueuedAt: null,
      nextDueAt: null, observedMonotonic: performance.now() };
  }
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
  settings: WorkerSettings;
  log: SafeLog;
  send?: MailSender | null;
  pace?: SendPacer | null;
  push?: StaffPushSender | null;
  pushPace?: SendPacer | null;
  references?: CaseReferencePorts | null;
  documentProcessing?: Readonly<{ ports: DocumentProcessingPorts; policy: DocumentProcessingPolicy }> | null;
  documentProcessingOnly?: boolean;
  readReviewReadyLink?: DeliveryProcessorOptions['readReviewReadyLink'];
  readReplacementNeededLink?: DeliveryProcessorOptions['readReplacementNeededLink'];
  readFilingUpdateLink?: DeliveryProcessorOptions['readFilingUpdateLink'];
  readDocumentRequestLink?: DeliveryProcessorOptions['readDocumentRequestLink'];
  signal: AbortSignal;
  generation: () => number;
  startupCleanup: (repository: PostgresDeliveryRepository) => Promise<void>;
  observe: (observation: Observation | null) => void;
};

type Job = JobWithMetadata<{ deliveryId: string }>;

/** The test host already owns the fixture and the Case authorization reader.
 * Refuse network PostgreSQL or other delivery lanes before opening any pools. */
export function requireCasePostSendFixtureSettings(settings: WorkerSettings): void {
  if ('documentProcessingOnly' in settings || settings.staffNotices || settings.referenceCapture) {
    throw new Error('Case post-Send rehearsal requires the isolated mail lane.');
  }
  try {
    const database = new URL(settings.databaseUrl);
    const [directory] = database.searchParams.getAll('host');
    if (!['postgresql:', 'postgres:'].includes(database.protocol) || database.hostname !== 'localhost'
      || !database.username || database.password || database.hash || database.pathname.length <= 1
      || !directory?.startsWith('/') || directory.includes('\0')
      || database.searchParams.getAll('host').length !== 1
      || database.searchParams.getAll('sslmode').length > 1
      || (database.searchParams.has('sslmode') && database.searchParams.get('sslmode') !== 'disable')
      || [...database.searchParams.keys()].some(key => key !== 'host' && key !== 'sslmode')) throw new Error();
  } catch { throw new Error('Case post-Send rehearsal requires a local PostgreSQL socket.'); }
}

export async function drainMail(options: DrainOptions) {
  const { settings, log, signal } = options;
  if (options.documentProcessingOnly !== undefined && typeof options.documentProcessingOnly !== 'boolean') {
    throw new Error('Invalid document worker mode.');
  }
  const documentProcessingOnly = options.documentProcessingOnly === true;
  const mailSettings = 'documentProcessingOnly' in settings ? null : settings;
  if (documentProcessingOnly !== (mailSettings === null) || documentProcessingOnly && !options.documentProcessing) {
    throw new Error('Document-only processing requires its settings and composed service.');
  }
  const documentConcurrency = documentProcessingOnly && 'parallelDocumentChecks' in settings
    && settings.parallelDocumentChecks === true ? 2 : 1;
  if (options.documentProcessing?.policy?.queueName === 'case-document-processing-hosted'
    && (!documentProcessingOnly || !('recoverMissedDocumentWake' in settings) || documentConcurrency !== 1)) {
    throw new Error('Hosted document processing requires its dedicated singleton worker.');
  }
  const { readReviewReadyLink, readReplacementNeededLink, readFilingUpdateLink, readDocumentRequestLink } = options;
  const caseNoticeReaders = [readReviewReadyLink, readReplacementNeededLink, readFilingUpdateLink, readDocumentRequestLink]
    .filter(reader => reader !== undefined);
  const casePostSendRehearsal = caseNoticeReaders.length > 0;
  if (casePostSendRehearsal) {
    if (options.documentProcessing || mailSettings?.caseNoticeReaderSocketPath
      || caseNoticeReaders.some(reader => typeof reader !== 'function')) {
      throw new Error('Invalid Case post-Send rehearsal composition.');
    }
    requireCasePostSendFixtureSettings(settings);
  }
  // Mixed composition must leave an existing ordinary Mail lane.
  if (!documentProcessingOnly && options.documentProcessing && settings.concurrency < 2) {
    throw new Error('Document processing requires two existing worker lanes.');
  }
  if (mailSettings && (!options.send || !options.pace || !options.pushPace || !options.startupCleanup)) {
    throw new Error('Mail processing requires its delivery dependencies.');
  }
  const caseNoticeReader = mailSettings?.caseNoticeReaderSocketPath
    ? createCaseNoticeReader(mailSettings.caseNoticeReaderSocketPath, mailSettings.origin) : null;
  const poolOptions = { connectionString: settings.databaseUrl, max: 2,
    connectionTimeoutMillis: 5000, query_timeout: 5000, statement_timeout: 5000 };
  const pool = new Pool({ ...poolOptions, application_name: 'jambo-finance-mail-delivery' });
  const queuePool = new Pool({ ...poolOptions, application_name: 'jambo-finance-mail-queue' });
  const boss = new PgBoss({ db: { executeSql: (statement, values) => queuePool.query(statement, values) },
    schema: mailQueueSchema, migrate: false, createSchema: false, schedule: false,
    // Keep native claim recovery running through sustained traffic. Stopping
    // this drain stops supervision and closes the queue's owned pool.
    supervise: !documentProcessingOnly, monitorIntervalSeconds: monitorSeconds, registerInstance: false,
    useListenNotify: false, persistWarnings: false, persistQueueStats: false });
  const repository = mailSettings ? new PostgresDeliveryRepository(pool) : null;
  const processDelivery = mailSettings && repository ? createDeliveryProcessor({ repository, deliveryKey: mailSettings.deliveryKey,
    origin: settings.origin, send: options.send!, pace: options.pace!, log,
    readReviewReadyLink: caseNoticeReader ? (source, signal) => caseNoticeReader('review-ready', source, signal) : readReviewReadyLink,
    readReplacementNeededLink: caseNoticeReader ? (source, signal) => caseNoticeReader('replacement-needed', source, signal) : readReplacementNeededLink,
    readFilingUpdateLink: caseNoticeReader ? (source, signal) => caseNoticeReader('filing-update', source, signal) : readFilingUpdateLink,
    readDocumentRequestLink: caseNoticeReader ? (source, signal) => caseNoticeReader('document-request', source, signal) : readDocumentRequestLink }) : null;
  const staffNotice = mailSettings?.staffNotices ? createStaffNoticeProcessor({
    repository: new PostgresStaffNoticeDeliveryRepository(pool), origin: settings.origin, send: options.send!,
    emailPace: options.pace!, push: options.push ?? null, pushPace: options.pushPace!,
    invalidPushConfiguration: mailSettings.invalidPushConfiguration, log,
  }) : null;
  const queues = documentProcessingOnly ? [] : staffNotice ? [deliveryQueueName, staffNoticeQueueName] : [deliveryQueueName];
  const referenceJobs = mailSettings?.referenceCapture && options.references
    ? createCaseReferenceJobs({ boss, ports: options.references, since: mailSettings.referenceCapture.since, log,
      settleRateLimited: createCaseReferenceRateLimitSettlement({ boss, queuePool }) }) : null;
  let documentJobs: ReturnType<typeof createDocumentProcessingJobs> | null = null;
  try {
    if (options.documentProcessing) documentJobs = createDocumentProcessingJobs({ boss, queuePool,
      ports: options.documentProcessing.ports, policy: options.documentProcessing.policy, concurrency: documentConcurrency });
  } catch {
    await Promise.allSettled([pool, queuePool].map(connectionPool => connectionPool.end()));
    throw new Error('Document processing composition is invalid.');
  }
  let documentReady = false;
  const dedicatedDocumentSocket = documentProcessingOnly && 'recoverMissedDocumentWake' in settings;
  let documentClaimChecked = false;
  let documentQueueInstalled = false;
  let documentUnavailable = false;
  let documentRetryAt = 0;
  let documentClaim: Promise<void> | undefined;
  const documentAttempts = new Set<Promise<void>>();
  let documentProgress = new AbortController();
  const documentStop = documentJobs ? new AbortController() : null;
  const documentSignal = documentStop ? AbortSignal.any([signal, documentStop.signal]) : signal;
  let documentEmptyGeneration: number | undefined;
  const documentBusy = () => documentClaim !== undefined || documentAttempts.size > 0;
  const wakeDocumentDrain = () => {
    documentProgress.abort();
    documentProgress = new AbortController();
  };
  const unavailableDocument = () => {
    documentReady = false; documentUnavailable = true;
    documentClaimChecked = false;
    if (dedicatedDocumentSocket) options.observe(null);
    documentRetryAt = performance.now() + options.documentProcessing!.policy.retryDelay * 1000;
    log({ event: 'document-processing.unavailable' });
  };
  const reconcileDocuments = async () => {
    if (!documentReady || !documentJobs || documentSignal.aborted) return false;
    try { return await documentJobs.reconcile(documentSignal); }
    catch { if (!documentSignal.aborted) unavailableDocument(); return false; }
  };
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
    // pg emits socket errors on checked-out clients as well as rejecting their
    // queries. The Pool error event only covers clients while they are idle.
    connectionPool.on('connect', client => {
      client.on('error', () => log({ event: 'mail.database-error' }));
    });
    connectionPool.on('error', () => log({ event: 'mail.database-error' }));
  }

  const processJob = async (job: Job, fetchStarted: number, queue: string) => {
    if (!processDelivery) throw new Error('Mail delivery is not composed.');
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
    const laneQueues = [...queues, ...(referenceJobs ? [caseReferenceQueueName] : [])];
    while (!signal.aborted) {
      if ((referenceJobs || documentJobs) && processedInRound >= roundLimit) return;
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

  const startDocumentClaim = (generation: number) => {
    if (!documentJobs || !documentReady || documentClaim || documentAttempts.size >= documentConcurrency
      || documentEmptyGeneration === generation || documentSignal.aborted) return;
    const jobs = documentJobs;
    documentClaim = (async () => {
      // Reconcile once when starting or refilling an empty processor. A spare
      // slot may check the existing queue without interrupting another file.
      const moreDocuments = !documentAttempts.size && await reconcileDocuments();
      if (!documentReady || documentSignal.aborted) return;
      const fetchStarted = performance.now();
      const job = documentConcurrency === 2 ? await jobs.claim(documentSignal)
        : (await boss.fetch<DocumentProcessingTask>(jobs.queueName, { batchSize: 1, includeMetadata: true }))[0];
      documentClaimChecked = true;
      if (!job) {
        if (!moreDocuments) documentEmptyGeneration = generation;
        return;
      }
      if (documentSignal.aborted) return;
      const attempt = jobs.process(job, fetchStarted, documentSignal)
        .catch(() => { if (!documentSignal.aborted) unavailableDocument(); })
        .finally(() => {
          documentAttempts.delete(attempt);
          documentEmptyGeneration = undefined;
          wakeDocumentDrain();
        });
      documentAttempts.add(attempt);
    })().catch(() => { if (!documentSignal.aborted) unavailableDocument(); })
      .finally(() => { documentClaim = undefined; wakeDocumentDrain(); });
  };
  const waitForDocumentOrWake = async (generation: number, progress: AbortSignal) => {
    const waiting = AbortSignal.any([signal, progress]);
    // Match the producer's existing wake generation while claims are busy.
    // No SQL polling or timer survives a settled task or stopped worker.
    while (documentBusy() && !waiting.aborted && generation === options.generation()) {
      try { await delay(100, undefined, { signal: waiting }); } catch { return; }
    }
  };

  const drainUntilIdle = async () => {
    let queueStarted = false, renewalChecked = false;
    while (!signal.aborted) {
      const generation = options.generation();
      // Legacy producers signal inside their transaction and need the commit
      // barrier. The dedicated document socket signals only after commit.
      if (!('recoverMissedDocumentWake' in settings)) {
        await pool.query('SELECT pg_advisory_xact_lock($1::bigint)', [mailWakeLock]);
      }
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
        if (documentJobs) {
          try { await documentJobs.validate(documentSignal); documentReady = true; documentQueueInstalled = true; }
          catch { unavailableDocument(); }
        }
        if (repository) await options.startupCleanup(repository);
        queueStarted = true;
      }
      if (signal.aborted) return;
      if (referenceJobs && !referenceReady && performance.now() >= referenceRetryAt) {
        try {
          await referenceJobs.validate();
          referenceReady = true; referenceQueueInstalled = true; referenceUnavailable = false;
        } catch { unavailableReference(); }
      }
      if (documentJobs && !documentReady && !documentBusy() && performance.now() >= documentRetryAt) {
        try { await documentJobs.validate(documentSignal); documentReady = true; documentQueueInstalled = true; documentUnavailable = false;
          documentEmptyGeneration = undefined; }
        catch { unavailableDocument(); }
      }
      for (const queue of queues) await boss.supervise(queue, { reindex: false });
      if (referenceReady) {
        try { await boss.supervise(caseReferenceQueueName, { reindex: false }); }
        catch { unavailableReference(); }
      }
      if (documentReady && documentJobs) {
        try { await boss.supervise(documentJobs.queueName, { reindex: false }); }
        catch { unavailableDocument(); }
      }
      await reconcileReferences();
      processedInRound = 0;
      const progress = documentProgress.signal;
      startDocumentClaim(generation);
      const lanes = await Promise.allSettled(Array.from({ length: documentProcessingOnly ? 0 : settings.concurrency - (documentJobs ? 1 : 0) }, drainLane));
      if (lanes.some(lane => lane.status === 'rejected')) throw new Error('A mail drain lane failed.');
      if (signal.aborted) return;
      // Newly accepted sends become durable capture intent in this same drain.
      // A full page keeps the keyset cursor moving past retained terminal jobs.
      const moreReferences = await reconcileReferences();
      const observation = await observeQueue(pool, documentProcessingOnly && documentQueueInstalled && documentJobs
        ? [documentJobs.queueName] : queues);
      let nextDueAt = observation.nextDueAt;
      if (referenceQueueInstalled) {
        const referenceObservation = await observeQueue(pool, [caseReferenceQueueName]);
        if (referenceObservation.nextDueAt && (!nextDueAt || referenceObservation.nextDueAt < nextDueAt)) {
          nextDueAt = referenceObservation.nextDueAt;
        }
      }
      if (!documentProcessingOnly && documentQueueInstalled && documentJobs && !documentUnavailable) {
        try {
          const documentObservation = await observeQueue(pool, [documentJobs.queueName]);
          if (documentObservation.nextDueAt && (!nextDueAt || nextDueAt > documentObservation.nextDueAt)) nextDueAt = documentObservation.nextDueAt;
        } catch { if (!signal.aborted) unavailableDocument(); }
      }
      if (documentUnavailable) {
        const retryAt = new Date(observation.observedAt.getTime() + Math.max(0, documentRetryAt - performance.now()));
        if (!nextDueAt || nextDueAt > retryAt) nextDueAt = retryAt;
      }
      if (referenceUnavailable) {
        const retryAt = new Date(observation.observedAt.getTime() + Math.max(0, referenceRetryAt - performance.now()));
        if (!nextDueAt || nextDueAt > retryAt) nextDueAt = retryAt;
      }
      // A clock sample can schedule recovery even when the queue is missing.
      // Publish document readiness only after reconciliation and a successful fetch.
      if (!dedicatedDocumentSocket || (documentReady && documentClaimChecked)) options.observe(observation);
      if (documentBusy() || progress.aborted) {
        await waitForDocumentOrWake(generation, progress);
        continue;
      }
      if (moreReferences || (referenceJobs || documentJobs) && processedInRound >= roundLimit) continue;
      // Initial uploads have priority. Announce a successful empty fetch before
      // using the hosted slot for at most one renewal, then refresh the clock.
      if (!renewalChecked && dedicatedDocumentSocket && documentReady && documentJobs
        && options.documentProcessing?.ports.renewExpired && documentEmptyGeneration === generation
        && generation === options.generation() && !nextDueAt && !documentSignal.aborted) {
        renewalChecked = true;
        try {
          if (await documentJobs.reconcile(documentSignal, true)) continue;
        } catch {
          if (!documentSignal.aborted) unavailableDocument();
          continue;
        }
      }
      // Another worker can hold both database slots while a pending version is
      // already due. Do not keep rebuilding the idle drain until a slot opens.
      if (documentConcurrency === 2 && documentEmptyGeneration === generation && nextDueAt && nextDueAt <= observation.observedAt) {
        nextDueAt = new Date(observation.observedAt.getTime() + Math.min(settings.pollSeconds, 5) * 1000);
      }
      if (generation === options.generation()) return { generation, observation, nextDueAt };
    }
  };
  let result: Awaited<ReturnType<typeof drainUntilIdle>>;
  let drainFailure: { error: unknown } | undefined;
  try {
    if (casePostSendRehearsal) {
      const admission = await pool.query<{ accepted: boolean }>(`SELECT inet_server_addr() IS NULL AND
        NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls) AS accepted
        FROM pg_roles WHERE rolname = current_user`);
      if (admission.rows[0]?.accepted !== true) throw new Error('Case post-Send rehearsal requires a restricted local role.');
    }
    result = await drainUntilIdle();
  }
  catch (error) { drainFailure = { error }; }
  documentStop?.abort();
  if (documentClaim) await documentClaim;
  await Promise.all(documentAttempts);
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
