import 'server-only';

import { readMailWorkerSnapshot, type MailWorkerSnapshot } from '@jambo-finance/mail/wake';
import type { CurrentSessionBinding } from '../authentication/current-session';
import { withWorkspaceActor } from '../staff-workspace/access';

/** Admin dashboard service. Read the local process without starting a queue drain. */
export function readAdminMailWorkerStatus(headers: Headers,
  expectedViewer?: Pick<CurrentSessionBinding, 'userId' | 'sessionId'>,
): Promise<MailWorkerSnapshot | null>;
export function readAdminMailWorkerStatus<Result>(headers: Headers,
  expectedViewer: Pick<CurrentSessionBinding, 'userId' | 'sessionId'>,
  project: (snapshot: MailWorkerSnapshot | null) => Promise<Result>,
): Promise<Result>;
export function readAdminMailWorkerStatus(headers: Headers,
  expectedViewer?: Pick<CurrentSessionBinding, 'userId' | 'sessionId'>,
  project?: (snapshot: MailWorkerSnapshot | null) => Promise<unknown>,
): Promise<unknown> {
  return withWorkspaceActor(headers, { admin: true, expectedViewer }, async context => {
    const socketPath = process.env.MAIL_WAKE_SOCKET_PATH;
    const snapshot = socketPath ? await readMailWorkerSnapshot(socketPath).catch(() => null) : null;
    // Related read-only facts stay inside this admission and completion check.
    const result = project ? await project(snapshot) : snapshot;
    await context.assertLive();
    return result;
  });
}
