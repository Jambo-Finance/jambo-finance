import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createConnection } from 'node:net';
import { isAbsolute, normalize, sep } from 'node:path';
import { canonicalOrigin } from './config.js';

export const mailWakePath = '/api/mail-worker/wake';
export const mailWakeLock = '682450930576247809';
export const mailWakeSignatureWindowMs = 30_000;

export type MailWorkerSnapshot = Readonly<{
  phase: 'starting' | 'idle' | 'draining' | 'degraded' | 'stopping';
  concurrency: number;
  sendStartsPerSecond: number;
  observedAt: string | null;
  queuedCount: number | null;
  oldestQueuedAt: string | null;
  nextDueAt: string | null;
  lastOutcome: { state: 'accepted' | 'skipped' | 'failed'; at: string } | null;
}>;

type WakeTarget = Readonly<{ socketPath: string } | { origin: string; secret: string }>;

export function requireMailWakeSocketPath(value: string): string {
  // Linux sockaddr_un supports 107 bytes plus a terminator. The narrower
  // portable bound also works for the macOS disposable worker fixtures.
  if (!isAbsolute(value) || value !== normalize(value) || value.endsWith(sep)
    || /[\u0000-\u001f\u007f]/u.test(value) || Buffer.byteLength(value) > 100) {
    throw new Error('Invalid mail worker socket path.');
  }
  return value;
}

export function readMailWakeTarget(environment: NodeJS.ProcessEnv): WakeTarget | null {
  if (environment.MAIL_WAKE_SOCKET_PATH) {
    return { socketPath: requireMailWakeSocketPath(environment.MAIL_WAKE_SOCKET_PATH) };
  }
  if (environment.MAIL_WAKE_RELAY_SECRET) {
    const origin = canonicalOrigin(environment.PUBLIC_APP_ORIGIN ?? '');
    if (!origin.startsWith('https://')) throw new Error('The mail wake relay requires HTTPS.');
    const key = readRelayKey(environment.MAIL_WAKE_RELAY_SECRET);
    key.fill(0);
    return { origin, secret: environment.MAIL_WAKE_RELAY_SECRET };
  }
  return null;
}

function readRelayKey(secret: string): Buffer {
  const key = Buffer.from(secret, 'base64');
  if (key.length !== 32 || key.toString('base64') !== secret) {
    key.fill(0);
    throw new Error('Invalid mail wake relay key.');
  }
  return key;
}

function sign(secret: string, timestamp: string, nonce: string): Buffer {
  const key = readRelayKey(secret);
  try {
    return createHmac('sha256', key).update(`POST\n${mailWakePath}\n${timestamp}\n${nonce}`).digest();
  } finally { key.fill(0); }
}

export function verifyMailWakeRequest(headers: Headers, secret: string, now = Date.now()): string | null {
  const timestamp = headers.get('x-mail-wake-time') ?? '';
  const nonce = headers.get('x-mail-wake-nonce') ?? '';
  const signature = headers.get('x-mail-wake-signature') ?? '';
  if (!/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > mailWakeSignatureWindowMs
    || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(signature)) return null;
  return timingSafeEqual(Buffer.from(signature, 'hex'), sign(secret, timestamp, nonce)) ? nonce : null;
}

function socketRequest(path: string, operation: 'arm' | 'status'): Promise<unknown> {
  requireMailWakeSocketPath(path);
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const fail = () => { socket.destroy(); reject(new Error('Mail worker unavailable.')); };
    // Wall-clock deadline also bounds a slow partial reply.
    const timeout = setTimeout(fail, 1000);
    let response = '';
    socket.setEncoding('utf8');
    socket.on('close', () => clearTimeout(timeout));
    socket.on('end', fail);
    socket.on('error', fail);
    socket.on('connect', () => socket.write(`${JSON.stringify({ operation })}\n`));
    socket.on('data', chunk => {
      response += chunk;
      if (Buffer.byteLength(response) > 2048) { fail(); return; }
      if (!response.endsWith('\n')) return;
      try {
        const result: unknown = JSON.parse(response);
        if (!result || typeof result !== 'object' || !('ok' in result) || result.ok !== true) { fail(); return; }
        resolve(result);
        socket.destroy();
      } catch { fail(); }
    });
  });
}

export async function sendMailWorkerArm(socketPath: string): Promise<void> {
  await socketRequest(socketPath, 'arm');
}

export async function requestMailWake(target: WakeTarget): Promise<void> {
  if ('socketPath' in target) return sendMailWorkerArm(target.socketPath);
  const timestamp = String(Date.now()), nonce = randomUUID();
  const response = await fetch(new URL(mailWakePath, target.origin), {
    method: 'POST',
    headers: {
      Origin: target.origin,
      'x-mail-wake-time': timestamp,
      'x-mail-wake-nonce': nonce,
      'x-mail-wake-signature': sign(target.secret, timestamp, nonce).toString('hex'),
    },
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(1500),
  });
  if (response.status !== 204) {
    await response.body?.cancel();
    throw new Error('Mail worker unavailable.');
  }
}

function dateOrNull(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
}
function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export async function readMailWorkerSnapshot(socketPath: string): Promise<MailWorkerSnapshot> {
  const result = await socketRequest(socketPath, 'status');
  const snapshot = (result as { snapshot?: Partial<MailWorkerSnapshot> }).snapshot;
  if (!snapshot || !snapshot.phase || !['starting', 'idle', 'draining', 'degraded', 'stopping'].includes(snapshot.phase)
    || !count(snapshot.concurrency) || snapshot.concurrency < 1
    || typeof snapshot.sendStartsPerSecond !== 'number' || !Number.isFinite(snapshot.sendStartsPerSecond)
    || snapshot.sendStartsPerSecond <= 0 || !dateOrNull(snapshot.observedAt)
    || !(snapshot.queuedCount === null || count(snapshot.queuedCount))
    || !dateOrNull(snapshot.oldestQueuedAt) || !dateOrNull(snapshot.nextDueAt)
    || !(snapshot.lastOutcome === null || (snapshot.lastOutcome && ['accepted', 'skipped', 'failed'].includes(snapshot.lastOutcome.state)
      && typeof snapshot.lastOutcome.at === 'string' && dateOrNull(snapshot.lastOutcome.at)))) throw new Error('Invalid mail worker status.');
  return {
    phase: snapshot.phase,
    concurrency: snapshot.concurrency,
    sendStartsPerSecond: snapshot.sendStartsPerSecond,
    observedAt: snapshot.observedAt,
    queuedCount: snapshot.queuedCount,
    oldestQueuedAt: snapshot.oldestQueuedAt,
    nextDueAt: snapshot.nextDueAt,
    lastOutcome: snapshot.lastOutcome && { state: snapshot.lastOutcome.state, at: snapshot.lastOutcome.at },
  };
}
