import 'server-only';

import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';

const names = { health: 'health.json', migrations: 'migrations.json' } as const;
const maximumReportBytes = 256 * 1024;
const productionReportDirectory = '/run/jambo-finance-aws/reports';

/** Fixed, private mount supplied by the operator. No request supplies a path.
 * Local development may use an owner-only fixture directory. Production
 * accepts only an operator-owned directory and file, with no write access for
 * other users. The deployment must mount this directory read-only in Web. */
export async function readEngineeringReport(kind: keyof typeof names,
  environment: NodeJS.ProcessEnv = process.env): Promise<unknown | null> {
  const directory = environment.JAMBO_ENGINEERING_REPORT_DIRECTORY
    ?? (environment.NODE_ENV === 'production' ? productionReportDirectory : undefined);
  if (!directory || !isAbsolute(directory) || !Object.hasOwn(names, kind)) return null;
  const owner = environment.NODE_ENV === 'development' || environment.NODE_ENV === 'test'
    ? process.getuid?.() : 0;
  if (owner === undefined) return null;
  try {
    const resolved = await realpath(directory);
    const folder = await lstat(directory);
    if (resolved !== directory || !folder.isDirectory() || folder.uid !== owner || (folder.mode & 0o022) !== 0) return null;
    const filename = join(directory, names[kind]);
    const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.uid !== owner || (info.mode & 0o022) !== 0
        || info.nlink !== 1 || info.size < 1 || info.size > maximumReportBytes) return null;
      // Bound the actual read as well as the initial stat, including a file
      // that grows during the read. Publication is by atomic replacement.
      const buffer = Buffer.alloc(maximumReportBytes + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const part = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
        if (part.bytesRead === 0) break;
        bytes += part.bytesRead;
      }
      if (bytes !== info.size || bytes > maximumReportBytes) return null;
      const after = await handle.stat();
      if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) return null;
      const report: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes)));
      // The default mount survives Web replacement. Wait for the first new
      // snapshot even if the previous release's file is only seconds old.
      if (kind === 'health' && environment.NODE_ENV === 'production' && directory === productionReportDirectory) {
        if (typeof report !== 'object' || !report || !('generatedAt' in report) || typeof report.generatedAt !== 'string'
          || !(Date.parse(report.generatedAt) >= performance.timeOrigin)) return null;
      }
      return report;
    } finally { await handle.close(); }
  } catch { return null; }
}
