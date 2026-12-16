import { createConnection } from 'node:net';
import { canonicalOrigin, requireUuid } from '@jambo-finance/mail/config';
import { requireMailWakeSocketPath } from '@jambo-finance/mail/wake';

type NoticeKind = 'review-ready' | 'replacement-needed' | 'filing-update' | 'document-request';
type DeliveryAttempt = Readonly<{ deliveryId: string; attemptToken: string }>;

const responseLimit = 2048;
const deadlineMs = 5_000;

/** Private request to the Web-owned authority socket. The worker never sends
 * the recipient, publication fields, request instructions or provider data. */
export function createCaseNoticeReader(socketPath: string, configuredOrigin: string) {
  requireMailWakeSocketPath(socketPath);
  const origin = canonicalOrigin(configuredOrigin);
  return (kind: NoticeKind, { deliveryId, attemptToken }: DeliveryAttempt, signal?: AbortSignal): Promise<string | null> => {
    requireUuid(deliveryId);
    requireUuid(attemptToken);
    signal?.throwIfAborted();
    const request = `${JSON.stringify({ kind, deliveryId, attemptToken })}\n`;
    return new Promise((resolve, reject) => {
      const socket = createConnection(socketPath);
      let response = Buffer.alloc(0);
      let settled = false;
      const finish = (href?: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', unavailable);
        socket.destroy();
        if (href === undefined) reject(new Error('Current Case notice lookup unavailable.'));
        else resolve(href);
      };
      const unavailable = () => finish();
      const timer = setTimeout(unavailable, deadlineMs);
      signal?.addEventListener('abort', unavailable, { once: true });
      socket.on('error', unavailable);
      socket.on('close', unavailable);
      socket.on('connect', () => socket.write(request));
      socket.on('data', (bytes: Buffer) => {
        if (response.length + bytes.length > responseLimit) return unavailable();
        response = Buffer.concat([response, bytes]);
      });
      socket.on('end', () => {
        const end = response.indexOf(10);
        if (end === -1 || end !== response.length - 1) return unavailable();
        try {
          const value: unknown = JSON.parse(response.toString('utf8', 0, end));
          if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2
            || !('ok' in value) || value.ok !== true || !('href' in value)) return unavailable();
          if (value.href === null) return finish(null);
          if (typeof value.href !== 'string') return unavailable();
          const url = new URL(value.href);
          if (url.origin !== origin || url.href !== value.href || url.username || url.password || url.hash) return unavailable();
          finish(value.href);
        } catch { unavailable(); }
      });
    });
  };
}
