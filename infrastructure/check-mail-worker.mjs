import { readMailWorkerSnapshot } from './mail-wake/wake.js';

try {
  const { phase, observedAt } = await readMailWorkerSnapshot(process.env.MAIL_WAKE_SOCKET_PATH ?? '');
  if (!observedAt || (phase !== 'idle' && phase !== 'draining')) process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
