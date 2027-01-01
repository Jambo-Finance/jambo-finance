// Runs once in the accepted Web image with no network, host mounts or service
// settings. The host supplies only bounded measurements, never a command.
import { readFileSync } from 'node:fs';
import process from 'node:process';

function requireValue(ok) {
  if (!ok) throw new Error('Invalid measurement');
}

function count(value, limit = Number.MAX_SAFE_INTEGER) {
  requireValue(Number.isSafeInteger(value) && value >= 0 && value <= limit);
  return value;
}

function reading(value, fn) {
  return value == null ? null : fn(value);
}

function time(value) {
  return new Date(count(value)).toISOString();
}

function observed(sample, project) {
  return reading(sample, item => ({ observedAt: time(item.at), ...project(item) }));
}

function flag(value) {
  requireValue(typeof value === 'boolean');
  return value;
}

function choice(value, options) {
  requireValue(options.includes(value));
  return value;
}

function percent(busy, elapsed, max) {
  if (busy == null || elapsed == null || count(elapsed) === 0) return null;
  const value = count(busy) * 100 / elapsed;
  return value <= max ? Math.round(value * 100) / 100 : null;
}

function container(value) {
  return observed(value, item => ({
    state: choice(item.state, ['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead']),
    health: choice(item.health, ['none', 'starting', 'healthy', 'unhealthy']),
    restartCount: count(item.restartCount, 2147483647),
    outOfMemory: flag(item.outOfMemory),
    resources: {
      cpuPercent: percent(item.busy, item.elapsed, 10000),
      memoryUsedBytes: reading(item.used, count),
      memoryLimitBytes: reading(item.limit, count),
    },
  }));
}

function schedule(value) {
  return observed(value, item => ({
    enabled: flag(item.enabled), active: flag(item.active),
    lastTriggeredAt: reading(item.triggered, time), lastFinishedAt: reading(item.finished, time),
    lastResult: choice(item.result, ['success', 'failed', 'running', 'never', 'unknown']),
    nextRunAt: reading(item.next, time),
  }));
}

function credential(value) {
  return observed(value, item => ({ expiresAt: time(item.expires), lastVerifiedAt: null }));
}

function report(input) {
  requireValue(input.version === 1);
  const { web, mailWorker, documentWorker } = input.containers;
  return {
    schemaVersion: 1, generatedAt: time(input.generated),
    sections: {
      app: null,
      containers: {
        web: container(web), mailWorker: container(mailWorker), documentWorker: container(documentWorker),
      },
      hostResources: observed(input.host, item => ({
        cpuPercent: percent(item.busy, item.elapsed, 100),
        memoryUsedBytes: item.available == null ? null : count(count(item.total) - count(item.available)),
        memoryTotalBytes: reading(item.total, count), diskFreeBytes: reading(item.free, count),
      })),
      documentWorker: observed(input.connection, item => ({ ready: flag(item.ready) })),
      scanner: observed(input.scanner, item => ({
        definitionsPublishedAt: time(item.published), definitionsVerifiedAt: time(item.verified),
        definitionsExpireAt: time(Math.min(item.published, item.verified) + 86400000),
        inventoryMatches: flag(item.matches),
      })),
      credentials: {
        webStorage: credential(input.webStorage), documentWorkerStorage: credential(input.scannerStorage),
        mailProvider: null,
      },
      schedules: { scannerRefresh: schedule(input.refresh), storageRenewal: schedule(input.renew) },
      providers: { mail: null, storage: null }, suppression: null, archives: null,
    },
  };
}

try {
  const bytes = readFileSync(0);
  requireValue(bytes.length > 0 && bytes.length <= 16384);
  const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  process.stdout.write(JSON.stringify(report(input)));
} catch {
  process.exitCode = 1;
}
