import type { EngineeringHealthReadResult } from '@/server/engineering-settings/health-contracts';

const services = ['web', 'documentWorker', 'mailWorker'] as const;
export type Service = typeof services[number];
export type Metric = 'memory' | 'cpu';

export function memoryPercentage(used: number | null, capacity: number | null) {
  return used === null || capacity === null || capacity <= 0 || used > capacity ? null : used / capacity * 100;
}

/** Tower height compares recent readings to their maximum. Pie slices and
 * horizontal bars instead show each service's share of the complete set. */
export function resourceUsage(health: EngineeringHealthReadResult, metric: Metric) {
  const host = health.hostResources;
  const readings = services.map(id => {
    const container = health.containers[id];
    const current = container.freshness === 'current';
    const { cpuPercent, memoryUsedBytes, memoryLimitBytes } = container.resources;
    return { id, container, current, value: current ? (metric === 'cpu' ? cpuPercent : memoryUsedBytes) : null,
      limitPercent: current ? memoryPercentage(memoryUsedBytes, memoryLimitBytes) : null };
  });
  const maximum = Math.max(...readings.map(item => item.value ?? 0));
  // A share needs the complete monitored set. Never divide a partial sample
  // by the host total, or silently substitute zero for an unreported service.
  const total = readings.every(item => item.value !== null)
    ? readings.reduce((sum, item) => sum + item.value!, 0) : null;
  const columns = readings.map(item => ({ ...item, share: total && item.value !== null ? item.value / total : null,
    fraction: item.value === null ? null
    : maximum > 0 ? item.value / maximum : 0 }));
  return {
    total, columns,
    ranked: [...columns].sort((a, b) => (b.value ?? -1) - (a.value ?? -1)),
    running: readings.every(item => item.current) ? readings.filter(item => item.container.state === 'running').length : null,
    hostMemory: host.freshness === 'current' ? memoryPercentage(host.memoryUsedBytes, host.memoryTotalBytes) : null,
    hostCpu: host.freshness === 'current' ? host.cpuPercent : null,
    diskFree: host.freshness === 'current' ? host.diskFreeBytes : null,
  };
}

export function formatMemory(bytes: number, locale: string) {
  const index = Math.min(5, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  const value = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(bytes / 1024 ** index);
  return value + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'][index];
}
