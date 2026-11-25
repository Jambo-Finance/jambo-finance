import 'server-only';

import { isAPIError } from 'better-auth/api';
import type { TaxFilingCaseResourceAccess, TaxFilingCaseStaffReadAccess } from './transactions';
import { createCaseConversationOperations } from './conversation-operations';
import { readRequestBody } from './request';

// A valid 32 KiB reply can expand sixfold through JSON escaping; leave bounded
// room for the operation metadata without shrinking the existing service limit.
const maximumBodyBytes = 204_800;
const operations = ['read', 'readNewMessages', 'team', 'staff', 'reply', 'assign', 'revoke'] as const;
type Operation = typeof operations[number];

function response(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: {
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    Vary: 'Cookie, Origin',
  } });
}

function failure(status: number): Response {
  // Browser copy is localized locally. Never return native errors, SQL or tokens.
  return response({ code: status === 401 ? 'UNAUTHORIZED'
    : status === 403 ? 'FORBIDDEN' : status === 409 ? 'CONFLICT'
      : status >= 500 ? 'UNAVAILABLE' : 'INVALID_REQUEST' }, status);
}

/** Request adapter. Its route composition supplies the applicable Auth resource policy.
 * Current-session facts alone are insufficient for production staff exposure. */
export function createCaseConversationRequestHandler(options: {
  origin: string;
  assertResourceAccess: (headers: Headers) => Promise<void>;
  recheckResourceAccess?: TaxFilingCaseResourceAccess;
  lockStaffReadAccess?: TaxFilingCaseStaffReadAccess;
}) {
  const origin = new URL(options.origin).origin;
  if (origin !== options.origin || !['http:', 'https:'].includes(new URL(origin).protocol)
    || typeof options.assertResourceAccess !== 'function') throw new Error('Explicit origin and resource policy required.');
  const { assertResourceAccess, lockStaffReadAccess } = options;
  const resourcePolicy = Object.freeze({ recheckResourceAccess: options.recheckResourceAccess });
  if (resourcePolicy.recheckResourceAccess !== undefined && typeof resourcePolicy.recheckResourceAccess !== 'function') {
    throw new Error('The transaction resource policy must be a function.');
  }
  if (lockStaffReadAccess !== undefined && typeof lockStaffReadAccess !== 'function') {
    throw new Error('The Staff read access guard must be a function.');
  }

  return async function handle(request: Request): Promise<Response> {
    const timing = process.env.NODE_ENV === 'development' ? { enteredAt: performance.now() } : undefined;
    const url = new URL(request.url);
    if (url.origin !== origin || request.headers.get('origin') !== origin
      || (request.headers.has('host') && request.headers.get('host') !== url.host)
      || ['cross-site', 'none'].includes(request.headers.get('sec-fetch-site') ?? '')) return failure(403);
    if (request.method !== 'POST') return failure(405);
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure(415);
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBodyBytes)) return failure(413);

    let payload: unknown;
    try { payload = await readRequestBody(request); } catch { return failure(400); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return failure(400);
    const fields = payload as Record<string, unknown>;
    if (Object.keys(fields).some((key) => key !== 'operation' && key !== 'input')
      || !operations.includes(fields.operation as Operation) || !fields.input
      || typeof fields.input !== 'object' || Array.isArray(fields.input)) return failure(400);

    try {
      // The browser cannot provide a principal. Services resolve and recheck the
      // native session and case permissions on their own transaction connection.
      const headers = new Headers(request.headers);
      if (fields.operation === 'readNewMessages' && !lockStaffReadAccess) return failure(403);
      const readGuard = fields.operation === 'read' || fields.operation === 'readNewMessages' ? lockStaffReadAccess : undefined;
      if (!readGuard) await assertResourceAccess(headers);
      const port = createCaseConversationOperations(headers, readGuard ? { lockStaffReadAccess: readGuard } : resourcePolicy);
      // Input validation remains in the existing service; the operation envelope
      // contains no authority, grant inference or role selection.
      const run = port[fields.operation as Operation] as (input: unknown, signal: AbortSignal) => Promise<unknown>;
      const respond = async () => response(await run(fields.input, request.signal));
      if (process.env.NODE_ENV === 'development' && fields.operation === 'read') {
        const { traceAuthRequest } = await import('../authentication/database-trace');
        return await traceAuthRequest('staff_conversation', respond, timing);
      }
      return await respond();
    } catch (error) {
      if (isAPIError(error)) return failure([400, 401, 403, 409, 429].includes(error.statusCode) ? error.statusCode : 500);
      return failure(500);
    }
  };
}
