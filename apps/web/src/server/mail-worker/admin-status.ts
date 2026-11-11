import 'server-only';

import { readMailWorkerSnapshot, type MailWorkerSnapshot } from '@jambo-finance/mail/wake';
import { withWorkspaceActor } from '../staff-workspace/access';

/** Admin dashboard service. Read the local process without starting a queue drain. */
export function readAdminMailWorkerStatus(headers: Headers): Promise<MailWorkerSnapshot | null> {
  return withWorkspaceActor(headers, { admin: true }, async context => {
    const socketPath = process.env.MAIL_WAKE_SOCKET_PATH;
    const snapshot = socketPath ? await readMailWorkerSnapshot(socketPath).catch(() => null) : null;
    await context.assertLive();
    return snapshot;
  });
}
