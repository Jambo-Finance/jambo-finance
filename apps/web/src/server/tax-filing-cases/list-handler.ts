import 'server-only';

import { isAPIError } from 'better-auth/api';
import { resolveCurrentSession } from '../authentication/current-session';
import { listTaxFilingCases } from './case-lists';
import { readRequestBody } from './request';
import type { TaxFilingCaseResourceAccess } from './transactions';

function response(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: {
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    Vary: 'Cookie, Origin',
  } });
}

function failure(status: number): Response {
  return response({ code: status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN'
    : status === 409 ? 'CONFLICT' : status >= 500 ? 'UNAVAILABLE' : 'INVALID_REQUEST' }, status);
}

/** Internal staff conversation lists; client case listing is a separate surface. */
export function createCaseListRequestHandler(options: {
  origin: string;
  assertResourceAccess: (headers: Headers) => Promise<void>;
  recheckResourceAccess: TaxFilingCaseResourceAccess;
}) {
  const origin = new URL(options.origin).origin;
  if (origin !== options.origin || !['http:', 'https:'].includes(new URL(origin).protocol)
    || typeof options.assertResourceAccess !== 'function' || typeof options.recheckResourceAccess !== 'function') {
    throw new Error('Explicit origin and transaction resource policy required.');
  }
  const assertResourceAccess = options.assertResourceAccess;
  const policy = Object.freeze({ recheckResourceAccess: options.recheckResourceAccess });
  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin !== origin || request.headers.get('origin') !== origin
      || (request.headers.has('host') && request.headers.get('host') !== url.host)
      || ['cross-site', 'none'].includes(request.headers.get('sec-fetch-site') ?? '')) return failure(403);
    if (request.method !== 'POST') return failure(405);
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure(415);
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > 4_096)) return failure(413);
    let payload: unknown;
    try { payload = await readRequestBody(request, 4_096); } catch { return failure(400); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return failure(400);
    const input = payload as Record<string, unknown>;
    if (Object.keys(input).some(key => !['scope', 'cursor', 'limit'].includes(key))
      || !['staff', 'manager'].includes(input.scope as string)) return failure(400);
    try {
      const headers = new Headers(request.headers);
      await assertResourceAccess(headers);
      const viewer = await resolveCurrentSession(headers);
      request.signal.throwIfAborted();
      const page = await listTaxFilingCases(headers, input, policy);
      return response({ viewerUserId: viewer.userId, scope: input.scope, ...page });
    } catch (error) {
      return failure(isAPIError(error) && [400, 401, 403, 409, 429].includes(error.statusCode)
        ? error.statusCode : 500);
    }
  };
}
