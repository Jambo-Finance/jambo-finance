import 'server-only';

import type { MailWorkerSnapshot } from '@jambo-finance/mail/wake';
import { APIError } from 'better-auth/api';
import { readAdminMailWorkerStatus } from '../mail-worker/admin-status';
import { object, text } from '../staff-workspace/validation';
import { readEngineeringReport } from './report-reader';
import { engineeringHealthScope, engineeringHealthStaleAfterMilliseconds,
  engineeringHealthClockSkewToleranceMilliseconds, projectEngineeringHostHealth,
  type EngineeringHealthReadInput, type EngineeringHealthReadResult,
  type EngineeringHealthReport, type EngineeringMailWorkerHealth } from './health-contracts';

const queueStaleAfterMilliseconds = engineeringHealthStaleAfterMilliseconds;
const queueClockSkewToleranceMilliseconds = engineeringHealthClockSkewToleranceMilliseconds;
const workerPhases = ['starting', 'idle', 'draining', 'degraded', 'stopping'] as const;
const outcomeStates = ['accepted', 'skipped', 'failed'] as const;

function instant(value: string | null): string | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}
function nonnegativeInteger(value: number | null): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function unavailableWorker(reason: 'worker-status-unavailable' | 'invalid-worker-status'): EngineeringMailWorkerHealth {
  return { status: 'unavailable', reason, phase: null, concurrency: null, sendStartsPerSecond: null,
    queue: { observedAt: null, freshness: 'unavailable', ageMilliseconds: null,
      staleAfterMilliseconds: queueStaleAfterMilliseconds,
      clockSkewToleranceMilliseconds: queueClockSkewToleranceMilliseconds,
      queuedCount: null, oldestQueuedAt: null, nextDueAt: null }, lastOutcome: null };
}

function mailWorker(snapshot: MailWorkerSnapshot | null, checkedAt: number): EngineeringMailWorkerHealth {
  if (!snapshot) return unavailableWorker('worker-status-unavailable');
  const observedAt = instant(snapshot.observedAt);
  const oldestQueuedAt = instant(snapshot.oldestQueuedAt);
  const nextDueAt = instant(snapshot.nextDueAt);
  const outcomeAt = instant(snapshot.lastOutcome?.at ?? null);
  if (!workerPhases.includes(snapshot.phase) || !nonnegativeInteger(snapshot.concurrency) || snapshot.concurrency < 1
    || snapshot.concurrency > 32 || !Number.isFinite(snapshot.sendStartsPerSecond)
    || snapshot.sendStartsPerSecond <= 0 || snapshot.sendStartsPerSecond > 100
    || (snapshot.queuedCount !== null && !nonnegativeInteger(snapshot.queuedCount))
    || (snapshot.observedAt !== null && !observedAt) || (snapshot.oldestQueuedAt !== null && !oldestQueuedAt)
    || (snapshot.nextDueAt !== null && !nextDueAt)
    || (snapshot.lastOutcome !== null && (!outcomeAt || !outcomeStates.includes(snapshot.lastOutcome.state)))) {
    return unavailableWorker('invalid-worker-status');
  }
  const elapsed = observedAt === null ? null : checkedAt - Date.parse(observedAt);
  const clockMismatch = elapsed !== null && elapsed < -queueClockSkewToleranceMilliseconds;
  const ageMilliseconds = elapsed === null || clockMismatch ? null : Math.max(0, elapsed);
  return { status: 'reported', reason: null, phase: snapshot.phase, concurrency: snapshot.concurrency,
    sendStartsPerSecond: snapshot.sendStartsPerSecond,
    queue: { observedAt, freshness: elapsed === null ? 'unavailable' : clockMismatch ? 'clock-mismatch'
      : elapsed >= queueStaleAfterMilliseconds ? 'stale' : 'current', ageMilliseconds,
      staleAfterMilliseconds: queueStaleAfterMilliseconds,
      clockSkewToleranceMilliseconds: queueClockSkewToleranceMilliseconds,
      queuedCount: snapshot.queuedCount, oldestQueuedAt, nextDueAt },
    lastOutcome: snapshot.lastOutcome && outcomeAt ? { state: snapshot.lastOutcome.state, at: outcomeAt } : null };
}

/** Pure projection for real or fictional worker snapshots. An old queue
 * observation stays old even when the worker answers now. It does not establish
 * that an idle worker has stopped. No missing host or provider fact is inferred. */
export function projectEngineeringHealth(snapshot: MailWorkerSnapshot | null, checkedAt: Date,
  hostReport: unknown = null,
): EngineeringHealthReport {
  const time = checkedAt.getTime();
  if (!Number.isFinite(time)) throw new RangeError('Invalid health response time.');
  return { checkedAt: checkedAt.toISOString(), mailWorker: mailWorker(snapshot, time),
    ...projectEngineeringHostHealth(hostReport, checkedAt) };
}

function readInput(value: unknown): EngineeringHealthReadInput {
  const input = object(value, ['scope', 'expectedViewer']);
  if (input.scope !== engineeringHealthScope) throw new APIError('BAD_REQUEST', { code: 'INVALID_REQUEST' });
  const viewer = object(input.expectedViewer, ['userId', 'sessionId']);
  return { scope: engineeringHealthScope,
    expectedViewer: { userId: text(viewer.userId, 256), sessionId: text(viewer.sessionId, 256) } };
}

/** The existing reader owns native Admin admission and its completion checks.
 * This reads a trusted report without waking workers or probing providers. */
export async function readEngineeringHealth(headers: Headers, value: unknown): Promise<EngineeringHealthReadResult> {
  const input = readInput(value);
  return readAdminMailWorkerStatus(new Headers(headers), input.expectedViewer, async snapshot => {
    const hostReport = await readEngineeringReport('health');
    return { scope: engineeringHealthScope, viewer: { ...input.expectedViewer },
      ...projectEngineeringHealth(snapshot, new Date(), hostReport) };
  });
}
