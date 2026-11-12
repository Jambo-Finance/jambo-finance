import 'server-only';

import { mailWakePath, mailWakeSignatureWindowMs, sendMailWorkerArm, verifyMailWakeRequest } from '@jambo-finance/mail/wake';
import { validateResourceRequest } from '@/configuration/authentication-access';

const acceptedNonces = new Map<string, number>();
const maximumNonces = 4096;
const reply = (status: number) => new Response(null, { status, headers: { 'Cache-Control': 'private, no-store' } });

export function closeMailWakeRequest() { return reply(404); }

async function hasEmptyBody(request: Request) {
  const length = request.headers.get('content-length');
  if ((length !== null && length !== '0') || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return false;
  if (!request.body) return true;
  const reader = request.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const empty = async () => {
      while (!request.signal.aborted) {
        const chunk = await reader.read();
        if (chunk.done) return true;
        if (chunk.value.byteLength !== 0) return false;
      }
      return false;
    };
    return await Promise.race([empty(), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 500); })]);
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function handleMailWakeRequest(request: Request) {
  const origin = process.env.PUBLIC_APP_ORIGIN;
  const secret = process.env.MAIL_WAKE_RELAY_SECRET;
  const socketPath = process.env.MAIL_WAKE_SOCKET_PATH;
  if (request.method !== 'POST' || !origin || !secret || !socketPath) return closeMailWakeRequest();

  try {
    const admitted = validateResourceRequest(request);
    if (!admitted) return closeMailWakeRequest();
    const url = new URL(admitted.url);
    if (url.origin !== origin || url.pathname !== mailWakePath || url.search || url.hash) return closeMailWakeRequest();
    const now = Date.now();
    const nonce = verifyMailWakeRequest(admitted.headers, secret, now);
    if (!nonce || !await hasEmptyBody(admitted)) return closeMailWakeRequest();
    for (const [previous, expires] of acceptedNonces) {
      if (expires > now) break;
      acceptedNonces.delete(previous);
    }
    if (acceptedNonces.has(nonce)) return closeMailWakeRequest();
    if (acceptedNonces.size >= maximumNonces) return reply(503);
    // A valid signature can be dated up to one window ahead of this receipt.
    acceptedNonces.set(nonce, now + 2 * mailWakeSignatureWindowMs);
  } catch {
    return closeMailWakeRequest();
  }

  try {
    await sendMailWorkerArm(socketPath);
    return reply(204);
  } catch {
    return reply(503);
  }
}
