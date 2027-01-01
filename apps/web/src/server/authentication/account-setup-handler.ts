import 'server-only';

import { isAPIError } from 'better-auth/api';
import type { OnboardingHttpErrorCode } from '../../features/authentication/contracts';
import { readAccountSetupStatus } from './account-setup';
import { acknowledgeRecoveryCodes } from './recovery-code-acknowledgement';

const maximumBodyBytes = 1024;

function response(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: {
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Cookie, Origin, Sec-Fetch-Site',
  } });
}

function failure(code: OnboardingHttpErrorCode, status: number): Response {
  return response({ code }, status);
}

async function readSetupBody(request: Request): Promise<unknown> {
  if (!request.body) throw new Error('INVALID_BODY');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        void reader.cancel().catch(() => {});
        reject(new Error('INVALID_BODY'));
      }, 5_000);
    });
    const consume = async () => {
      while (true) {
        request.signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > maximumBodyBytes) {
          void reader.cancel().catch(() => {});
          throw new Error('INVALID_BODY');
        }
        chunks.push(part.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    };
    return await Promise.race([consume(), deadline]);
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
  }
}

/** Same-origin facade. Its host must independently enforce environment admission. */
export async function handleAccountSetupRequest(request: Request, options: {
  origin: string;
}): Promise<Response> {
  const origin = new URL(options.origin);
  if (origin.origin !== options.origin || !['http:', 'https:'].includes(origin.protocol)) {
    throw new Error('An exact trusted origin is required.');
  }
  const url = new URL(request.url);
  const suppliedOrigin = request.headers.get('origin');
  const fetchSite = request.headers.get('sec-fetch-site');
  const safeRead = request.method === 'GET' && suppliedOrigin === null && fetchSite === 'same-origin';
  if (url.origin !== origin.origin || request.headers.get('host') !== origin.host
    || (suppliedOrigin !== origin.origin && !safeRead)
    || (fetchSite !== null && fetchSite !== 'same-origin')) return failure('FORBIDDEN', 403);
  if (url.search || url.hash) return failure('INVALID_REQUEST', 400);

  try {
    if (url.pathname === '/api/onboarding/status') {
      if (request.method !== 'GET') return failure('INVALID_REQUEST', 405);
      return response(await readAccountSetupStatus(new Headers(request.headers)));
    }
    const recovery = url.pathname === '/api/onboarding/recover-authenticator';
    if (!recovery && url.pathname !== '/api/onboarding/acknowledge-recovery-codes') return failure('INVALID_REQUEST', 404);
    if (request.method !== 'POST') return failure('INVALID_REQUEST', 405);
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure('INVALID_REQUEST', 415);
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBodyBytes)) return failure('INVALID_REQUEST', 413);
    let payload: unknown;
    try { payload = await readSetupBody(request); } catch { return failure('INVALID_REQUEST', 400); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return failure('INVALID_REQUEST', 400);
    if (recovery) {
      const { handleSelfRecovery } = await import('./self-recovery');
      request.signal.throwIfAborted();
      return response(await handleSelfRecovery(new Headers(request.headers), payload));
    }
    const fields = payload as Record<string, unknown>;
    if (Object.keys(fields).length !== 1 || !Object.hasOwn(fields, 'recoveryCodesVersion')) return failure('INVALID_REQUEST', 400);
    const acknowledgement = await acknowledgeRecoveryCodes(new Headers(request.headers), fields.recoveryCodesVersion);
    return response(acknowledgement ? { ok: true, acknowledgement } : { ok: true });
  } catch (error) {
    if (isAPIError(error)) {
      if (error.statusCode === 401) return failure('UNAUTHORIZED', 401);
      if (error.statusCode === 400) return failure('INVALID_REQUEST', 400);
      if (url.pathname === '/api/onboarding/recover-authenticator' && [403, 409, 429].includes(error.statusCode)) {
        return response({ code: 'RECOVERY_UNAVAILABLE' }, error.statusCode);
      }
      if (error.statusCode === 409 && error.body?.code === 'RECOVERY_CODES_CHANGED') return failure('RECOVERY_CODES_CHANGED', 409);
    }
    // Only fixed codes cross this boundary; never native messages, SQL or tokens.
    return failure('UNAVAILABLE', 503);
  }
}
