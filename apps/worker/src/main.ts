import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { createZeptoMailSender } from '@jambo-finance/mail/transport';
import type { MailWorkerSnapshot } from '@jambo-finance/mail/wake';
import { readWorkerSettings } from './settings.js';
import { createSendPacer } from './rate-limit.js';
import { drainMail, requireCasePostSendFixtureSettings } from './drain.js';
import { listenForMailWake } from './wake-server.js';
import type { MailSender, SafeLog } from './contracts.js';
import type { DeliveryProcessorOptions } from './process-delivery.js';
import { createStaffPushSender, type StaffPushSender } from './staff-push.js';
import { createCaseProviderReferenceRuntime } from './case-outbound-reference.js';
import type { CaseReferencePorts } from './case-reference-jobs.js';
import type { DocumentProcessingPorts, DocumentProcessingPolicy } from './document-processing-jobs.js';
export { requireEmptyDocumentQueue } from './document-processing-jobs.js';

const safeLog: SafeLog = event => { process.stdout.write(`${JSON.stringify(event)}\n`); };

type WorkerDependencies = Readonly<{
  send?: MailSender; push?: StaffPushSender; referenceCapture?: CaseReferencePorts;
  documentProcessing?: Readonly<{ ports: DocumentProcessingPorts; policy: DocumentProcessingPolicy;
    requireCurrentSignatures?: () => void }>;
  documentProcessingOnly?: boolean;
  readReviewReadyLink?: DeliveryProcessorOptions['readReviewReadyLink'];
  readReplacementNeededLink?: DeliveryProcessorOptions['readReplacementNeededLink'];
  readFilingUpdateLink?: DeliveryProcessorOptions['readFilingUpdateLink'];
  readDocumentRequestLink?: DeliveryProcessorOptions['readDocumentRequestLink'];
}>;

export async function startWorker(environment: NodeJS.ProcessEnv, log: SafeLog = safeLog, dependencies: WorkerDependencies = {}) {
  if (dependencies.documentProcessingOnly !== undefined && typeof dependencies.documentProcessingOnly !== 'boolean') {
    throw new Error('Invalid document worker mode.');
  }
  const documentProcessingOnly = dependencies.documentProcessingOnly === true;
  const { readReviewReadyLink, readReplacementNeededLink, readFilingUpdateLink, readDocumentRequestLink } = dependencies;
  const caseNoticeReaders = [readReviewReadyLink, readReplacementNeededLink, readFilingUpdateLink, readDocumentRequestLink]
    .filter(reader => reader !== undefined);
  const casePostSendRehearsal = caseNoticeReaders.length > 0;
  if (casePostSendRehearsal && (typeof dependencies.send !== 'function' || environment.NODE_ENV !== 'test'
    || documentProcessingOnly || dependencies.documentProcessing
    || caseNoticeReaders.some(reader => typeof reader !== 'function'))) {
    throw new Error('Case post-Send rehearsal requires a test caller and an explicit synthetic sender.');
  }
  if (documentProcessingOnly && !dependencies.documentProcessing) {
    throw new Error('Document-only processing requires its composed service.');
  }
  const settings = documentProcessingOnly
    ? readWorkerSettings(environment, { documentProcessingOnly: true }) : readWorkerSettings(environment);
  const mailSettings = 'documentProcessingOnly' in settings ? null : settings;
  if (casePostSendRehearsal) {
    if (mailSettings?.caseNoticeReaderSocketPath) throw new Error('Case post-Send rehearsal cannot use the private reader socket.');
    requireCasePostSendFixtureSettings(settings);
  }
  const lifetime = new AbortController();
  const pace = mailSettings ? createSendPacer(mailSettings.sendStartsPerSecond) : null;
  const send = mailSettings ? dependencies.send ?? createZeptoMailSender(mailSettings.zeptoMail) : null;
  const pushPace = mailSettings ? createSendPacer(2) : null;
  const push = mailSettings?.push ? dependencies.push ?? createStaffPushSender(mailSettings.push) : null;
  // Construction is pure. Restricted reference connections are opened only
  // inside a drain operation and closed before this worker reports idle.
  const references = mailSettings?.referenceCapture
    ? dependencies.referenceCapture ?? createCaseProviderReferenceRuntime(mailSettings.referenceCapture) : null;
  let current: MailWorkerSnapshot = { phase: 'starting', concurrency: 'documentProcessingOnly' in settings
    ? settings.parallelDocumentChecks === true ? 2 : 1 : settings.concurrency,
    // The inherited private status protocol requires a positive pacing value.
    // This compatibility field constructs no sender or Mail lane in document-only mode.
    sendStartsPerSecond: mailSettings?.sendStartsPerSecond ?? 1, observedAt: null, queuedCount: null,
    oldestQueuedAt: null, nextDueAt: null, lastOutcome: null };
  const unavailableDocumentStatus = (): MailWorkerSnapshot => ({
    ...current, phase: 'degraded', observedAt: null, queuedCount: null, oldestQueuedAt: null, nextDueAt: null,
  });
  const requireCurrentSignatures = documentProcessingOnly ? dependencies.documentProcessing?.requireCurrentSignatures : undefined;
  const snapshot = () => {
    // Definitions can expire while the queue is idle. Check the loaded profile
    // without changing the drain, waking the worker or opening storage.
    if (requireCurrentSignatures && (current.phase === 'idle' || current.phase === 'draining')) {
      try { requireCurrentSignatures(); } catch { return unavailableDocumentStatus(); }
    }
    return { ...current, lastOutcome: current.lastOutcome && { ...current.lastOutcome } };
  };
  const report: SafeLog = event => {
    if (event.event === 'mail.outcome' && (event.state === 'accepted' || event.state === 'skipped' || event.state === 'failed')) {
      current = { ...current, lastOutcome: { state: event.state, at: new Date().toISOString() } };
    }
    log(event);
  };
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerDue = 0;
  let active: Promise<void> | undefined;
  let stopped: Promise<void> | undefined;
  let accepting = false;
  let startupCleanupDone = false;
  const retryMinimum = Math.min(settings.pollSeconds * 1000, 5000);
  const documentPolicy = dependencies.documentProcessing?.policy;
  let retryMs = retryMinimum;

  const run = async () => {
    current = { ...current, phase: 'draining' };
    try {
      const drained = await drainMail({ settings, log: report, send, pace, push, pushPace, references, signal: lifetime.signal,
        generation: () => generation, documentProcessing: dependencies.documentProcessing, documentProcessingOnly,
        readReviewReadyLink, readReplacementNeededLink, readFilingUpdateLink, readDocumentRequestLink,
        startupCleanup: async repository => {
          if (documentProcessingOnly || startupCleanupDone) return;
          while (!lifetime.signal.aborted && await repository.purgeExpiredCasePayloads() === 100) { /* Next bounded batch. */ }
          while (!lifetime.signal.aborted && await repository.purgeExpiredProofPayloads() === 100) { /* Next bounded batch. */ }
          startupCleanupDone = true;
        },
        observe: observed => {
          if (lifetime.signal.aborted) return;
          if (!observed) { current = unavailableDocumentStatus(); return; }
          current = { ...current, phase: 'draining', observedAt: observed.observedAt.toISOString(), queuedCount: observed.queuedCount,
            oldestQueuedAt: observed.oldestQueuedAt?.toISOString() ?? null, nextDueAt: observed.nextDueAt?.toISOString() ?? null };
        },
      });
      if (!drained || lifetime.signal.aborted) return;
      retryMs = retryMinimum;
      // The database pools have closed. Check for an arm received during close
      // before declaring a parked worker or relying on the previously seen due time.
      if (drained.generation !== generation) { schedule(0); return; }
      current = { ...current, phase: documentProcessingOnly && !current.observedAt ? 'degraded' : 'idle' };
      if (documentPolicy && 'recoverMissedDocumentWake' in settings) {
        // Recovery does not hold a database connection open while parked.
        // The regular socket can bring this deadline forward immediately.
        // Leave the full processor budget before the queue age limit.
        const { maxAgeMilliseconds, processorBudgetMilliseconds } = documentPolicy;
        schedule(Math.min(120_000, Math.max(1000, maxAgeMilliseconds - processorBudgetMilliseconds - 1000)));
      }
      const { observedAt, observedMonotonic } = drained.observation;
      const nextDueAt = drained.nextDueAt;
      if (nextDueAt) {
        const untilDue = nextDueAt.getTime() - observedAt.getTime();
        const elapsed = performance.now() - observedMonotonic;
        // A due row that was not claimable needs an active recheck. Future work
        // uses its own deadline and does not retain either database pool.
        schedule(untilDue <= 0 ? settings.pollSeconds * 1000 : Math.max(0, untilDue - elapsed));
      }
    } catch {
      if (lifetime.signal.aborted) return;
      if (documentProcessingOnly) current = unavailableDocumentStatus();
      else current = { ...current, phase: 'degraded' };
      report({ event: documentProcessingOnly ? 'document-processing.drain-unavailable' : 'mail.drain-unavailable' });
      schedule(retryMs);
      retryMs = Math.min(retryMs * 2, 30_000);
    } finally {
      active = undefined;
    }
  };

  function schedule(delay: number) {
    if (lifetime.signal.aborted) return;
    const boundedDelay = Math.min(delay, 2_147_483_647);
    const due = performance.now() + boundedDelay;
    if (timer) {
      if (timerDue <= due) return;
      clearTimeout(timer);
    }
    timerDue = due;
    timer = setTimeout(() => {
      timer = undefined;
      if (!lifetime.signal.aborted) active = run();
    }, boundedDelay);
  }

  let listener: Awaited<ReturnType<typeof listenForMailWake>>;
  try {
    listener = await listenForMailWake(settings.socketPath, () => {
      if (!accepting) return false;
      generation++;
      if (!active) schedule(0);
      return true;
    }, snapshot);
  } catch {
    mailSettings?.deliveryKey.fill(0);
    throw new Error('Mail worker startup failed.');
  }
  accepting = true;
  schedule(0); // Startup reconciliation recovers acknowledged arms from the previous worker.
  log({ event: documentProcessingOnly ? 'document-processing.worker-started' : 'mail.worker-started' });
  if (mailSettings?.invalidPushConfiguration) log({ event: 'staff-notice.push-configuration-unavailable' });

  const stop = () => {
    stopped ??= (async () => {
      accepting = false;
      current = { ...current, phase: 'stopping' };
      lifetime.abort();
      if (timer) clearTimeout(timer);
      try {
        const closed = await Promise.allSettled([listener.close(), active]);
        if (closed.some(result => result.status === 'rejected')) throw new Error('Mail worker shutdown failed.');
      }
      finally {
        mailSettings?.deliveryKey.fill(0);
        log({ event: documentProcessingOnly ? 'document-processing.worker-stopped' : 'mail.worker-stopped' });
      }
    })();
    return stopped;
  };
  return { stop, snapshot };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const worker = await startWorker(process.env);
    const stop = () => { void worker.stop().catch(() => { process.exitCode = 1; }); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  } catch {
    safeLog({ event: 'mail.worker-startup-failed' }); process.exitCode = 1;
  }
}
