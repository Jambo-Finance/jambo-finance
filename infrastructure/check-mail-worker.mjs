import { readMailWorkerSnapshot } from './mail-wake/wake.js';

try {
  const [mode, ...extra] = process.argv.slice(2);
  if (extra.length || (mode !== undefined && mode !== 'staff-config' && mode !== 'staff-ready')) throw new Error();
  if (mode) {
    // These checks run in the reviewed worker image. Its socket first records
    // an observation only after the enabled drain verifies both queues.
    const { readWorkerSettings } = await import('./dist/settings.js');
    const settings = readWorkerSettings(process.env);
    settings.deliveryKey.fill(0);
    if (!settings.staffNotices || settings.invalidPushConfiguration) throw new Error();
  }
  if (mode === 'staff-config') process.exit(0);
  const { phase, observedAt } = await readMailWorkerSnapshot(process.env.MAIL_WAKE_SOCKET_PATH ?? '');
  if (!observedAt || (phase !== 'idle' && phase !== 'draining')) process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
