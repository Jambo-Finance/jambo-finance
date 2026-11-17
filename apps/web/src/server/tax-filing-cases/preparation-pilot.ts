import 'server-only';

import { lstatSync } from 'node:fs';

/** This route accepts only the owned Case database fixture in a local dev app. */
export function isLocalPreparationPilotEnabled(environment = process.env): boolean {
  if (environment.NODE_ENV !== 'development' || environment.JAMBO_LOCAL_AUTH_ENABLED !== 'true'
    || environment.JAMBO_LOCAL_PREPARATION_ENABLED !== 'true'
    || environment.GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED === 'true'
    || environment.CASE_SUPPORT_QUEUE_NOTICE_ENABLED === 'true') return false;
  try {
    const origin = new URL(environment.BETTER_AUTH_URL ?? '');
    if (!['http:', 'https:'].includes(origin.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
      || origin.origin !== environment.BETTER_AUTH_URL) return false;
    const database = new URL(environment.DATABASE_URL ?? '');
    const [directory] = database.searchParams.getAll('host');
    if (!['postgres:', 'postgresql:'].includes(database.protocol) || database.hostname !== 'localhost'
      || database.pathname !== '/postgres' || database.hash || database.searchParams.getAll('host').length !== 1
      || [...database.searchParams.keys()].some(key => key !== 'host' && key !== 'sslmode')
      || !/^\/tmp\/tax-filing-case-schema-[a-zA-Z0-9]+$/.test(directory ?? '')) return false;
    const folder = lstatSync(directory);
    const socket = lstatSync(`${directory}/.s.PGSQL.${database.port || '5432'}`);
    return folder.isDirectory() && folder.uid === process.getuid?.() && (folder.mode & 0o077) === 0
      && socket.isSocket() && socket.uid === folder.uid;
  } catch { return false; }
}
