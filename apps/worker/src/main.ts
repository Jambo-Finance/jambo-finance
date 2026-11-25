import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { createZeptoMailSender } from '@jambo-finance/mail/transport';
import type { MailWorkerSnapshot } from '@jambo-finance/mail/wake';
import { readWorkerSettings } from './settings.js';
import { createSendPacer } from './rate-limit.js';
import { drainMail } from './drain.js';
import { listenForMailWake } from './wake-server.js';
import type { MailSender, SafeLog } from './contracts.js';
import { createStaffPushSender, type StaffPushSender } from './staff-push.js';
import { createCaseProviderReferenceRuntime } from './case-outbound-reference.js';
import type { CaseReferencePorts } from './case-reference-jobs.js';

const safeLog: SafeLog = event => { process.stdout.write(`${JSON.stringify(event)}\n`); };

type WorkerDependencies = Readonly<{ send?: MailSender; push?: StaffPushSender; referenceCapture?: CaseReferencePorts }>;

export async function startWorker(environment: NodeJS.ProcessEnv, log: SafeLog = safeLog, dependencies: WorkerDependencies = {}) {
  const settings = readWorkerSettings(environment);
  const lifetime = new AbortController();
  const pace = createSendPacer(settings.sendStartsPerSecond);
  const send = dependencies.send ?? createZeptoMailSender(settings.zeptoMail);
  const pushPace = createSendPacer(2);
  const push = settings.push ? dependencies.push ?? createStaffPushSender(settings.push) : null;
  // Construction is pure. Restricted reference connections are opened only
  // inside a drain operation and closed before this worker reports idle.
  const references = settings.referenceCapture
    ? dependencies.referenceCapture ?? createCaseProviderReferenceRuntime(settings.referenceCapture) : null;
  let current: MailWorkerSnapshot = { phase: 'starting', concurrency: settings.concurrency,
    sendStartsPerSecond: settings.sendStartsPerSecond, observedAt: null, queuedCount: null,
    oldestQueuedAt: null, nextDueAt: null, lastOutcome: null };
  const snapshot = () => ({ ...current, lastOutcome: current.lastOutcome && { ...current.lastOutcome } });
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
  let retryMs = retryMinimum;

  const run = async () => {
    current = { ...current, phase: 'draining' };
    try {
      const drained = await drainMail({ settings, log: report, send, pace, push, pushPace, references, signal: lifetime.signal,
        generation: () => generation,
        startupCleanup: async repository => {
          if (startupCleanupDone) return;
          while (!lifetime.signal.aborted && await repository.purgeExpiredCasePayloads() === 100) { /* Next bounded batch. */ }
          while (!lifetime.signal.aborted && await repository.purgeExpiredProofPayloads() === 100) { /* Next bounded batch. */ }
          startupCleanupDone = true;
        },
        observe: observed => {
          current = { ...current, observedAt: observed.observedAt.toISOString(), queuedCount: observed.queuedCount,
            oldestQueuedAt: observed.oldestQueuedAt?.toISOString() ?? null, nextDueAt: observed.nextDueAt?.toISOString() ?? null };
        },
      });
      if (!drained || lifetime.signal.aborted) return;
      retryMs = retryMinimum;
      // The database pools have closed. Check for an arm received during close
      // before declaring a parked worker or relying on the previously seen due time.
      if (drained.generation !== generation) { schedule(0); return; }
      current = { ...current, phase: 'idle' };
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
      current = { ...current, phase: 'degraded' };
      report({ event: 'mail.drain-unavailable' });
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
    settings.deliveryKey.fill(0);
    throw new Error('Mail worker startup failed.');
  }
  accepting = true;
  schedule(0); // Startup reconciliation recovers acknowledged arms from the previous worker.
  log({ event: 'mail.worker-started' });
  if (settings.invalidPushConfiguration) log({ event: 'staff-notice.push-configuration-unavailable' });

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
        settings.deliveryKey.fill(0);
        log({ event: 'mail.worker-stopped' });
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
