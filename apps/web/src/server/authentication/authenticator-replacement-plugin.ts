import 'server-only';

import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint, isAPIError } from 'better-auth/api';
import { authenticatorReplacementEndpoints } from '../../configuration/authentication-access';

const maximumBodyBytes = 4096;
const bodyTimeoutMs = 5000;
const attemptIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const serviceErrorStatuses = {
  UNAUTHORIZED: 401,
  SESSION_CHANGED: 409,
  FRESH_SIGN_IN_REQUIRED: 403,
  INVALID_PASSWORD: 400,
  AUTHENTICATOR_REPLACEMENT_CHANGED: 409,
  AUTHENTICATOR_REPLACEMENT_CODE_INVALID: 400,
} as const;

function privateJson(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: {
    'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff', Vary: 'Cookie, Origin, Sec-Fetch-Site',
  } });
}

function invalidRequest() {
  return new APIError('BAD_REQUEST', { code: 'INVALID_REQUEST' });
}

function hasExactFields(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)));
}

function isViewerId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 512 && Boolean(value.trim());
}

function readAttemptId(fields: Record<string, unknown>): string {
  if (typeof fields.attemptId !== 'string' || fields.attemptId.length !== 36
    || !attemptIdPattern.test(fields.attemptId)) throw invalidRequest();
  return fields.attemptId;
}

async function readReplacementBody(request: Request): Promise<unknown> {
  const { search, hash } = new URL(request.url);
  if (search || hash) throw invalidRequest();
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
    || (request.headers.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity') {
    throw new APIError('UNSUPPORTED_MEDIA_TYPE', { code: 'INVALID_REQUEST' });
  }
  const length = request.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBodyBytes)) {
    throw new APIError('PAYLOAD_TOO_LARGE', { code: 'INVALID_REQUEST' });
  }
  if (!request.body) throw invalidRequest();

  const reader = request.body.getReader();
  const deadline = AbortSignal.any([request.signal, AbortSignal.timeout(bodyTimeoutMs)]);
  const cancelRead = () => { void reader.cancel().catch(() => {}); };
  deadline.addEventListener('abort', cancelRead, { once: true });
  try {
    const bytes = new Uint8Array(maximumBodyBytes);
    let size = 0;
    while (true) {
      deadline.throwIfAborted();
      const part = await reader.read();
      deadline.throwIfAborted();
      if (part.done) break;
      if (size + part.value.byteLength > maximumBodyBytes) {
        throw new APIError('PAYLOAD_TOO_LARGE', { code: 'INVALID_REQUEST' });
      }
      bytes.set(part.value, size);
      size += part.value.byteLength;
    }
    if (length !== null && size !== Number(length)) throw invalidRequest();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))) as unknown;
  } catch (error) {
    throw isAPIError(error) ? error : invalidRequest();
  } finally {
    deadline.removeEventListener('abort', cancelRead);
    cancelRead();
    reader.releaseLock();
  }
}

function replacementEndpoint(
  operation: keyof typeof authenticatorReplacementEndpoints,
  action: (headers: Headers, body: unknown) => Promise<unknown>,
) {
  // The pinned router still applies its request limiter and CSRF middleware.
  // Read only these bodies ourselves so streaming requests are bounded too.
  return createAuthEndpoint(authenticatorReplacementEndpoints[operation], {
    method: 'POST', requireRequest: true, disableBody: true,
  }, async ({ request }) => {
    try {
      const body = await readReplacementBody(request);
      request.signal.throwIfAborted();
      return privateJson(await action(new Headers(request.headers), body));
    } catch (error) {
      if (isAPIError(error)) {
        const code = error.body?.code;
        if (code === 'INVALID_REQUEST' && [400, 413, 415].includes(error.statusCode)) {
          return privateJson({ code }, error.statusCode);
        }
        if (code && Object.hasOwn(serviceErrorStatuses, code)
          && serviceErrorStatuses[code as keyof typeof serviceErrorStatuses] === error.statusCode) {
          return privateJson({ code }, error.statusCode);
        }
      }
      return privateJson({ code: 'AUTHENTICATOR_REPLACEMENT_UNAVAILABLE' }, 503);
    }
  });
}

export function authenticatorReplacementPlugin(): BetterAuthPlugin {
  return {
    id: 'authenticator-replacement',
    rateLimit: [
      { pathMatcher: path => path === authenticatorReplacementEndpoints.start, window: 60, max: 5 },
      { pathMatcher: path => path === authenticatorReplacementEndpoints.confirm, window: 60, max: 10 },
      { pathMatcher: path => path === authenticatorReplacementEndpoints.cancel, window: 60, max: 10 },
    ],
    endpoints: {
      beginAuthenticatorReplacement: replacementEndpoint('start', async (headers, body) => {
        if (!hasExactFields(body, ['password', 'expectedViewer']) || typeof body.password !== 'string'
          || !hasExactFields(body.expectedViewer, ['userId', 'sessionId'])
          || !isViewerId(body.expectedViewer.userId) || !isViewerId(body.expectedViewer.sessionId)) throw invalidRequest();
        const { beginAuthenticatorReplacement } = await import('./authenticator-replacement');
        const { attemptId, totpURI, expiresAt } = await beginAuthenticatorReplacement(headers, body.password, {
          userId: body.expectedViewer.userId, sessionId: body.expectedViewer.sessionId,
        });
        return { attemptId, totpURI, expiresAt };
      }),
      confirmAuthenticatorReplacement: replacementEndpoint('confirm', async (headers, body) => {
        if (!hasExactFields(body, ['attemptId', 'code']) || typeof body.code !== 'string'
          || body.code.length !== 6 || !/^\d{6}$/.test(body.code)) {
          throw invalidRequest();
        }
        const attemptId = readAttemptId(body);
        const { confirmAuthenticatorReplacement } = await import('./authenticator-replacement');
        await confirmAuthenticatorReplacement(headers, attemptId, body.code);
        return { success: true };
      }),
      cancelAuthenticatorReplacement: replacementEndpoint('cancel', async (headers, body) => {
        if (!hasExactFields(body, ['attemptId'])) throw invalidRequest();
        const attemptId = readAttemptId(body);
        const { cancelAuthenticatorReplacement } = await import('./authenticator-replacement');
        await cancelAuthenticatorReplacement(headers, attemptId);
        return { success: true };
      }),
    },
  };
}
