import type { EngineeringSettingsViewer } from './contracts';

export const engineeringHealthScope = 'system-health' as const;
export const engineeringHealthStaleAfterMilliseconds = 180_000;
export const engineeringHealthClockSkewToleranceMilliseconds = 5_000;

export type EngineeringHealthReadInput = {
  scope: typeof engineeringHealthScope;
  expectedViewer: EngineeringSettingsViewer;
};
export type EngineeringHealthObservation = {
  status: 'reported' | 'unavailable';
  reason: null | 'missing-report' | 'invalid-report' | 'clock-mismatch';
  observedAt: string | null;
  freshness: 'current' | 'stale' | 'unavailable' | 'clock-mismatch';
  ageMilliseconds: number | null;
  staleAfterMilliseconds: number;
  clockSkewToleranceMilliseconds: number;
};
/** Missing reports establish no result and have no observation time. */
export type EngineeringHealthMissingReport = EngineeringHealthObservation & {
  status: 'unavailable'; reason: 'missing-report'; observedAt: null;
};
type ContainerState = 'created' | 'running' | 'paused' | 'restarting' | 'removing' | 'exited' | 'dead';
type ContainerCheck = 'none' | 'starting' | 'healthy' | 'unhealthy';
type ScheduleResult = 'success' | 'failed' | 'running' | 'never' | 'unknown';
type Readiness = 'ready' | 'blocked' | 'unknown';
type HealthData = {
  app: { ready: boolean | null };
  container: {
    state: ContainerState | null; health: ContainerCheck | null;
    restartCount: number | null; outOfMemory: boolean | null;
    resources: { cpuPercent: number | null; memoryUsedBytes: number | null; memoryLimitBytes: number | null };
  };
  hostResources: {
    cpuPercent: number | null; memoryUsedBytes: number | null;
    memoryTotalBytes: number | null; diskFreeBytes: number | null;
  };
  documentWorker: { ready: boolean | null };
  scanner: {
    definitionsPublishedAt: string | null; definitionsVerifiedAt: string | null;
    definitionsExpireAt: string | null; inventoryMatches: boolean | null;
  };
  credential: { expiresAt: string | null; lastVerifiedAt: string | null };
  schedule: {
    enabled: boolean | null; active: boolean | null; lastTriggeredAt: string | null;
    lastFinishedAt: string | null; lastResult: ScheduleResult | null; nextRunAt: string | null;
  };
  readiness: { readiness: Readiness | null };
};
type HealthKind = keyof HealthData;
type HealthSection<Kind extends HealthKind> = EngineeringHealthObservation & HealthData[Kind];
export type EngineeringContainerHealth = HealthSection<'container'>;
export type EngineeringCredentialHealth = HealthSection<'credential'>;
export type EngineeringScheduleHealth = HealthSection<'schedule'>;
export type EngineeringMailWorkerHealth = {
  /** A reported status establishes a worker response, not inbox delivery. */
  status: 'reported' | 'unavailable';
  reason: null | 'worker-status-unavailable' | 'invalid-worker-status';
  phase: 'starting' | 'idle' | 'draining' | 'degraded' | 'stopping' | null;
  concurrency: number | null;
  sendStartsPerSecond: number | null;
  queue: {
    /** This time belongs to the queue observation, not the status read. */
    observedAt: string | null;
    freshness: 'current' | 'stale' | 'unavailable' | 'clock-mismatch';
    ageMilliseconds: number | null;
    staleAfterMilliseconds: number;
    clockSkewToleranceMilliseconds: number;
    queuedCount: number | null;
    oldestQueuedAt: string | null;
    /** Next due queue job, separate from any host timer. */
    nextDueAt: string | null;
  };
  lastOutcome: { state: 'accepted' | 'skipped' | 'failed'; at: string } | null;
};
export type EngineeringHostHealthSections = {
  app: HealthSection<'app'>;
  containers: { web: EngineeringContainerHealth; mailWorker: EngineeringContainerHealth; documentWorker: EngineeringContainerHealth };
  hostResources: HealthSection<'hostResources'>;
  documentWorker: HealthSection<'documentWorker'>;
  scanner: HealthSection<'scanner'>;
  credentials: { webStorage: EngineeringCredentialHealth; documentWorkerStorage: EngineeringCredentialHealth; mailProvider: EngineeringCredentialHealth };
  schedules: { scannerRefresh: EngineeringScheduleHealth; storageRenewal: EngineeringScheduleHealth };
  providers: { mail: HealthSection<'readiness'>; storage: HealthSection<'readiness'> };
  suppression: HealthSection<'readiness'>;
  archives: HealthSection<'readiness'>;
};
export type EngineeringHealthReport = EngineeringHostHealthSections & {
  /** Response time; it never refreshes an underlying observation. */
  checkedAt: string;
  mailWorker: EngineeringMailWorkerHealth;
};
export type EngineeringHealthReadResult = EngineeringHealthReport & {
  scope: typeof engineeringHealthScope;
  viewer: EngineeringSettingsViewer;
};

type Check = (value: unknown) => boolean;
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function exact(value: Record<string, unknown>, names: readonly string[]) {
  return Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}
function member(value: unknown, values: readonly string[]) { return typeof value === 'string' && values.includes(value); }
function integer(value: unknown, maximum = Number.MAX_SAFE_INTEGER) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}
function number(value: unknown, maximum: number) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= maximum;
}
function boolean(value: unknown) { return typeof value === 'boolean'; }
function nullable(check: Check): Check { return value => value === null || check(value); }
/** A fixed UTC format prevents arbitrary report text from reaching a page. */
function instant(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}
const fields: { [Kind in HealthKind]: Record<keyof HealthData[Kind], Check> } = {
  app: { ready: boolean },
  container: {
    state: value => member(value, ['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead']),
    health: value => member(value, ['none', 'starting', 'healthy', 'unhealthy']),
    restartCount: value => integer(value, 2_147_483_647), outOfMemory: boolean,
    resources: value => record(value) && exact(value, ['cpuPercent', 'memoryUsedBytes', 'memoryLimitBytes'])
      && nullable(item => number(item, 10_000))(value.cpuPercent)
      && nullable(integer)(value.memoryUsedBytes) && nullable(integer)(value.memoryLimitBytes),
  },
  hostResources: { cpuPercent: nullable(value => number(value, 100)), memoryUsedBytes: nullable(integer),
    memoryTotalBytes: nullable(integer), diskFreeBytes: nullable(integer) },
  documentWorker: { ready: boolean },
  scanner: { definitionsPublishedAt: nullable(instant), definitionsVerifiedAt: nullable(instant), definitionsExpireAt: nullable(instant), inventoryMatches: boolean },
  credential: { expiresAt: nullable(instant), lastVerifiedAt: nullable(instant) },
  schedule: { enabled: boolean, active: boolean, lastTriggeredAt: nullable(instant), lastFinishedAt: nullable(instant),
    lastResult: value => member(value, ['success', 'failed', 'running', 'never', 'unknown']), nextRunAt: nullable(instant) },
  readiness: { readiness: value => member(value, ['ready', 'blocked', 'unknown']) },
};
const emptyData: HealthData = {
  app: { ready: null },
  container: { state: null, health: null, restartCount: null, outOfMemory: null,
    resources: { cpuPercent: null, memoryUsedBytes: null, memoryLimitBytes: null } },
  hostResources: { cpuPercent: null, memoryUsedBytes: null, memoryTotalBytes: null, diskFreeBytes: null },
  documentWorker: { ready: null },
  scanner: { definitionsPublishedAt: null, definitionsVerifiedAt: null, definitionsExpireAt: null, inventoryMatches: null },
  credential: { expiresAt: null, lastVerifiedAt: null },
  schedule: { enabled: null, active: null, lastTriggeredAt: null, lastFinishedAt: null, lastResult: null, nextRunAt: null },
  readiness: { readiness: null },
};
const observationFields = ['status', 'reason', 'observedAt', 'freshness', 'ageMilliseconds',
  'staleAfterMilliseconds', 'clockSkewToleranceMilliseconds'] as const;
const sectionFields = ['app', 'containers', 'hostResources', 'documentWorker', 'scanner', 'credentials',
  'schedules', 'providers', 'suppression', 'archives'] as const;
function copyData<Kind extends HealthKind>(kind: Kind, value: Record<string, unknown>): HealthData[Kind] {
  const result: Record<string, unknown> = {};
  for (const field of Object.keys(fields[kind])) {
    result[field] = field === 'resources' && record(value.resources)
      ? { cpuPercent: value.resources.cpuPercent, memoryUsedBytes: value.resources.memoryUsedBytes,
        memoryLimitBytes: value.resources.memoryLimitBytes } : value[field];
  }
  return result as HealthData[Kind];
}
function validData(kind: HealthKind, value: Record<string, unknown>) {
  return Object.entries(fields[kind]).every(([field, check]) => check(value[field]))
    && (kind !== 'hostResources' || Object.keys(fields.hostResources).some(field => value[field] !== null));
}
function unavailable<Kind extends HealthKind>(kind: Kind,
  reason: 'missing-report' | 'invalid-report' | 'clock-mismatch', observedAt: string | null = null): HealthSection<Kind> {
  return { ...copyData(kind, emptyData[kind]), status: 'unavailable', reason, observedAt,
    freshness: reason === 'clock-mismatch' ? 'clock-mismatch' : 'unavailable', ageMilliseconds: null,
    staleAfterMilliseconds: engineeringHealthStaleAfterMilliseconds,
    clockSkewToleranceMilliseconds: engineeringHealthClockSkewToleranceMilliseconds };
}
function projectSection<Kind extends HealthKind>(kind: Kind, value: unknown, checkedAt: number,
  generatedAt: number | null, failure: 'missing-report' | 'invalid-report' | 'clock-mismatch' | null): HealthSection<Kind> {
  if (failure) return unavailable(kind, failure);
  if (value === null || value === undefined) return unavailable(kind, 'missing-report');
  if (!record(value) || !exact(value, ['observedAt', ...Object.keys(fields[kind])])
    || !instant(value.observedAt) || !validData(kind, value)) return unavailable(kind, 'invalid-report');
  const observed = Date.parse(value.observedAt);
  if (generatedAt === null || observed > generatedAt + engineeringHealthClockSkewToleranceMilliseconds) {
    return unavailable(kind, 'invalid-report');
  }
  const elapsed = checkedAt - observed;
  if (elapsed < -engineeringHealthClockSkewToleranceMilliseconds) return unavailable(kind, 'clock-mismatch', value.observedAt);
  return { ...copyData(kind, value), status: 'reported', reason: null, observedAt: value.observedAt,
    freshness: elapsed >= engineeringHealthStaleAfterMilliseconds ? 'stale' : 'current', ageMilliseconds: Math.max(0, elapsed),
    staleAfterMilliseconds: engineeringHealthStaleAfterMilliseconds,
    clockSkewToleranceMilliseconds: engineeringHealthClockSkewToleranceMilliseconds };
}
/** Validate each leaf independently after the file reader establishes trust.
 * A recent file publication cannot refresh an older section observation. */
export function projectEngineeringHostHealth(raw: unknown, checkedAt: Date): EngineeringHostHealthSections {
  const time = checkedAt.getTime();
  if (!Number.isFinite(time)) throw new RangeError('Invalid health response time.');
  const envelope = record(raw) && exact(raw, ['schemaVersion', 'generatedAt', 'sections'])
    && raw.schemaVersion === 1 && instant(raw.generatedAt) && record(raw.sections) && exact(raw.sections, sectionFields);
  const generatedAt = envelope ? Date.parse(raw.generatedAt as string) : null;
  const failure = raw === null || raw === undefined ? 'missing-report' : !envelope ? 'invalid-report'
    : generatedAt! > time + engineeringHealthClockSkewToleranceMilliseconds ? 'clock-mismatch' : null;
  const sections = envelope ? raw.sections as Record<string, unknown> : {};
  const leaf = <Kind extends HealthKind>(kind: Kind, value: unknown) => projectSection(kind, value, time, generatedAt, failure);
  const group = (name: string, names: readonly string[]) => {
    const value = sections[name];
    return record(value) && exact(value, names) ? value : null;
  };
  const containers = group('containers', ['web', 'mailWorker', 'documentWorker']);
  const credentials = group('credentials', ['webStorage', 'documentWorkerStorage', 'mailProvider']);
  const schedules = group('schedules', ['scannerRefresh', 'storageRenewal']);
  const providers = group('providers', ['mail', 'storage']);
  const child = <Kind extends HealthKind>(kind: Kind, values: Record<string, unknown> | null, name: string) => values
    ? leaf(kind, values[name]) : projectSection(kind, {}, time, generatedAt, failure);
  return { app: leaf('app', sections.app),
    containers: { web: child('container', containers, 'web'), mailWorker: child('container', containers, 'mailWorker'),
      documentWorker: child('container', containers, 'documentWorker') },
    hostResources: leaf('hostResources', sections.hostResources), documentWorker: leaf('documentWorker', sections.documentWorker),
    scanner: leaf('scanner', sections.scanner),
    credentials: { webStorage: child('credential', credentials, 'webStorage'),
      documentWorkerStorage: child('credential', credentials, 'documentWorkerStorage'), mailProvider: child('credential', credentials, 'mailProvider') },
    schedules: { scannerRefresh: child('schedule', schedules, 'scannerRefresh'), storageRenewal: child('schedule', schedules, 'storageRenewal') },
    providers: { mail: child('readiness', providers, 'mail'), storage: child('readiness', providers, 'storage') },
    suppression: leaf('readiness', sections.suppression), archives: leaf('readiness', sections.archives) };
}
function equal(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  return record(left) && record(right) && exact(left, Object.keys(right))
    && Object.keys(right).every(field => equal(left[field], right[field]));
}
function validSection(kind: HealthKind, value: unknown, checkedAt: number) {
  if (!record(value) || !exact(value, [...observationFields, ...Object.keys(fields[kind])])) return false;
  if (value.status === 'unavailable') {
    if (!member(value.reason, ['missing-report', 'invalid-report', 'clock-mismatch'])) return false;
    const observedAt = value.reason === 'clock-mismatch' && instant(value.observedAt) ? value.observedAt : null;
    if (observedAt !== null && Date.parse(observedAt) <= checkedAt + engineeringHealthClockSkewToleranceMilliseconds) return false;
    return equal(value, unavailable(kind, value.reason as 'missing-report' | 'invalid-report' | 'clock-mismatch', observedAt));
  }
  const raw = { ...copyData(kind, value), observedAt: value.observedAt };
  return equal(value, projectSection(kind, raw, checkedAt, checkedAt, null));
}
/** Shared response validation keeps server and rendered facts on the same
 * field, value and freshness rules. Viewer identity is checked exactly. */
export function parseEngineeringHealthReadResult(value: unknown, expectedViewer: EngineeringSettingsViewer): EngineeringHealthReadResult {
  const invalid = () => { throw new Error('Invalid engineering health response.'); };
  if (!record(value) || !exact(value, ['scope', 'viewer', 'checkedAt', 'mailWorker', ...sectionFields])
    || value.scope !== engineeringHealthScope || !record(value.viewer) || !exact(value.viewer, ['userId', 'sessionId'])
    || value.viewer.userId !== expectedViewer.userId || value.viewer.sessionId !== expectedViewer.sessionId
    || !instant(value.checkedAt)) return invalid();
  const time = Date.parse(value.checkedAt);
  const group = (name: string, names: readonly string[], kind: HealthKind) => {
    const items = value[name];
    return record(items) && exact(items, names) && names.every(name => validSection(kind, items[name], time));
  };
  if (!validSection('app', value.app, time) || !validSection('hostResources', value.hostResources, time)
    || !validSection('documentWorker', value.documentWorker, time) || !validSection('scanner', value.scanner, time)
    || !validSection('readiness', value.suppression, time) || !validSection('readiness', value.archives, time)
    || !group('containers', ['web', 'mailWorker', 'documentWorker'], 'container')
    || !group('credentials', ['webStorage', 'documentWorkerStorage', 'mailProvider'], 'credential')
    || !group('schedules', ['scannerRefresh', 'storageRenewal'], 'schedule') || !group('providers', ['mail', 'storage'], 'readiness')
    || !validMailWorker(value.mailWorker, time)) return invalid();
  return value as unknown as EngineeringHealthReadResult;
}
function validMailWorker(value: unknown, checkedAt: number) {
  if (!record(value) || !exact(value, ['status', 'reason', 'phase', 'concurrency', 'sendStartsPerSecond', 'queue', 'lastOutcome'])
    || !record(value.queue) || !exact(value.queue, ['observedAt', 'freshness', 'ageMilliseconds', 'staleAfterMilliseconds',
      'clockSkewToleranceMilliseconds', 'queuedCount', 'oldestQueuedAt', 'nextDueAt'])) return false;
  const queue = value.queue;
  if (queue.staleAfterMilliseconds !== engineeringHealthStaleAfterMilliseconds
    || queue.clockSkewToleranceMilliseconds !== engineeringHealthClockSkewToleranceMilliseconds) return false;
  const empty = value.phase === null && value.concurrency === null && value.sendStartsPerSecond === null && value.lastOutcome === null
    && queue.observedAt === null && queue.freshness === 'unavailable' && queue.ageMilliseconds === null
    && queue.queuedCount === null && queue.oldestQueuedAt === null && queue.nextDueAt === null;
  if (value.status === 'unavailable') return empty && member(value.reason, ['worker-status-unavailable', 'invalid-worker-status']);
  if (value.status !== 'reported' || value.reason !== null
    || !member(value.phase, ['starting', 'idle', 'draining', 'degraded', 'stopping'])
    || !integer(value.concurrency, 32) || Number(value.concurrency) < 1
    || !number(value.sendStartsPerSecond, 100) || Number(value.sendStartsPerSecond) <= 0
    || !nullable(integer)(queue.queuedCount) || !nullable(instant)(queue.observedAt)
    || !nullable(instant)(queue.oldestQueuedAt) || !nullable(instant)(queue.nextDueAt)
    || !(value.lastOutcome === null || record(value.lastOutcome) && exact(value.lastOutcome, ['state', 'at'])
      && member(value.lastOutcome.state, ['accepted', 'skipped', 'failed']) && instant(value.lastOutcome.at))) return false;
  const elapsed = queue.observedAt === null ? null : checkedAt - Date.parse(queue.observedAt as string);
  const freshness = elapsed === null ? 'unavailable' : elapsed < -engineeringHealthClockSkewToleranceMilliseconds ? 'clock-mismatch'
    : elapsed >= engineeringHealthStaleAfterMilliseconds ? 'stale' : 'current';
  return queue.freshness === freshness && queue.ageMilliseconds === (elapsed === null || freshness === 'clock-mismatch' ? null : Math.max(0, elapsed));
}
