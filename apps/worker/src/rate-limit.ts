import { setTimeout } from 'node:timers/promises';
import type { EmailMessage } from '@jambo-finance/mail/transport';

/** One supervised worker/concurrency one; this process-local pace enforces at
 * most one submission start per second. It is not a distributed quota service. */
export function paceSender(send: (message: EmailMessage, signal?: AbortSignal) => Promise<string | undefined>) {
  let nextStart = 0;
  return async (message: EmailMessage, signal?: AbortSignal) => {
    const wait = Math.max(0, nextStart - Date.now());
    if (wait) await setTimeout(wait, undefined, { signal });
    signal?.throwIfAborted();
    nextStart = Date.now() + 1000;
    return send(message, signal);
  };
}
