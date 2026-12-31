import 'server-only';

import { isIP } from 'node:net';
import { isAPIError } from 'better-auth/api';
import type { GuestOperation } from '../../features/general-support/guest-contracts';
import type { GuestRequestServices } from './guest-requests';

const operations = ['challenge', 'verify', 'status', 'create', 'read', 'reply', 'reopen', 'close'] as const;
const maximumBytes = 204_800;
function response(value: unknown, status = 200, cookie?: string, retry = false) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff', Vary: 'Cookie, Origin, Sec-Fetch-Site',
    ...(cookie ? { 'Set-Cookie': cookie } : {}), ...(retry ? { 'Retry-After': '60' } : {}) } });
}
const failure = (status: number, code = 'GENERAL_GUEST_INVALID_INPUT') => response({ code }, status, undefined, status === 429);
async function body(request: Request) {
  if (!request.body) throw new Error('INVALID_BODY');
  const reader = request.body.getReader(); let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => {
      void reader.cancel().catch(() => {}); reject(new Error('INVALID_BODY'));
    }, 5000); });
    const consume = async () => {
      const chunks: Uint8Array[] = []; let bytes = 0;
      while (true) {
        request.signal.throwIfAborted(); const chunk = await reader.read();
        if (chunk.done) break; bytes += chunk.value.byteLength;
        if (bytes > maximumBytes) throw new Error('INVALID_BODY'); chunks.push(chunk.value);
      }
      const joined = new Uint8Array(bytes); let offset = 0;
      for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(joined)) as unknown;
    };
    return await Promise.race([consume(), timeout]);
  } finally { clearTimeout(timer); void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

/** The outer route must first validate the configured proxy transport. This
 * facade never reads Auth cookies or dispatches account/sign-in/recovery APIs. */
export function createGuestRequestHandler(options: { origin: string; services: GuestRequestServices }) {
  const origin = new URL(options.origin);
  if (origin.origin !== options.origin || !['http:', 'https:'].includes(origin.protocol)) throw new Error('Exact guest origin required');
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin !== origin.origin || request.headers.get('host') !== origin.host || request.headers.get('origin') !== origin.origin
      || (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')) return failure(403, 'GENERAL_GUEST_ACCESS_REQUIRED');
    if (request.method !== 'POST') return failure(405);
    if (url.pathname !== '/api/general-support/guest' || url.search || url.hash) return failure(400);
    const forwarded = request.headers.get('x-forwarded-for');
    const clientAddress = origin.hostname === 'localhost' ? 'loopback' : forwarded;
    if (!clientAddress || (clientAddress !== 'loopback' && (clientAddress.includes('%') || !isIP(clientAddress)))) return failure(403, 'GENERAL_GUEST_ACCESS_REQUIRED');
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure(415);
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBytes)) return failure(413);
    let payload: unknown;
    try { payload = await body(request); } catch { return failure(400); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return failure(400);
    const envelope = payload as Record<string, unknown>;
    if (Object.keys(envelope).some(key => key !== 'operation' && key !== 'input')
      || !operations.includes(envelope.operation as GuestOperation) || !envelope.input || typeof envelope.input !== 'object'
      || Array.isArray(envelope.input)) return failure(400);
    try {
      request.signal.throwIfAborted();
      const result = await options.services[envelope.operation as GuestOperation](new Headers(request.headers), envelope.input,
        { origin: options.origin, clientAddress });
      if (!result.data || result.data.scope !== 'general-support-guest') throw new Error('Invalid guest result');
      return response({ data: result.data }, 200, result.cookie);
    } catch (error) {
      if (envelope.operation === 'challenge' && isAPIError(error) && error.statusCode === 503
        && error.body?.code === 'GENERAL_GUEST_CODE_NOT_QUEUED') {
        return failure(503, 'GENERAL_GUEST_CODE_NOT_QUEUED');
      }
      if (isAPIError(error) && [400, 403, 409, 429].includes(error.statusCode)) {
        const code = typeof error.body?.code === 'string' && /^GENERAL_GUEST_[A-Z_]{1,80}$/.test(error.body.code)
          ? error.body.code : 'GENERAL_GUEST_UNAVAILABLE';
        return failure(error.statusCode, code);
      }
      return failure(503, 'GENERAL_GUEST_UNAVAILABLE');
    }
  };
}
