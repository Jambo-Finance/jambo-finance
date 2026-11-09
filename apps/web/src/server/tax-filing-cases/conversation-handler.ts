import 'server-only';

import { isAPIError } from 'better-auth/api';
import type { TaxFilingCaseResourceAccess } from './transactions';
import { createCaseConversationOperations } from './conversation-operations';

// A valid 32 KiB reply can expand sixfold through JSON escaping; leave bounded
// room for the operation metadata without shrinking the existing service limit.
const maximumBodyBytes = 204_800;
const operations = ['read', 'team', 'staff', 'reply', 'assign'] as const;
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

async function readBody(request: Request): Promise<unknown> {
  if (!request.body) throw new Error('INVALID_BODY');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Bound slow/chunked bodies as well as Content-Length. No detached timer survives.
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => { void reader.cancel().catch(() => {}); reject(new Error('INVALID_BODY')); }, 5_000);
    });
    const consume = async () => {
      while (true) {
        request.signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > maximumBodyBytes) { void reader.cancel().catch(() => {}); throw new Error('INVALID_BODY'); }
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

/** Unrouted transport. A host must supply its applicable Auth resource policy.
 * Current-session facts alone are insufficient for production staff exposure. */
export function createCaseConversationRequestHandler(options: {
  origin: string;
  assertResourceAccess: (headers: Headers) => Promise<void>;
  recheckResourceAccess?: TaxFilingCaseResourceAccess;
}) {
  const origin = new URL(options.origin).origin;
  if (origin !== options.origin || !['http:', 'https:'].includes(new URL(origin).protocol)
    || typeof options.assertResourceAccess !== 'function') throw new Error('Explicit origin and resource policy required.');
  const resourcePolicy = Object.freeze({ recheckResourceAccess: options.recheckResourceAccess });
  if (resourcePolicy.recheckResourceAccess !== undefined && typeof resourcePolicy.recheckResourceAccess !== 'function') {
    throw new Error('The transaction resource policy must be a function.');
  }

  return async function handle(request: Request): Promise<Response> {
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
    try { payload = await readBody(request); } catch { return failure(400); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return failure(400);
    const fields = payload as Record<string, unknown>;
    if (Object.keys(fields).some((key) => key !== 'operation' && key !== 'input')
      || !operations.includes(fields.operation as Operation) || !fields.input
      || typeof fields.input !== 'object' || Array.isArray(fields.input)) return failure(400);

    try {
      // The browser cannot provide a principal. Services resolve and recheck the
      // native session and case permissions on their own transaction connection.
      const headers = new Headers(request.headers);
      await options.assertResourceAccess(headers);
      const port = createCaseConversationOperations(headers, resourcePolicy);
      // Input validation remains in the existing service; the operation envelope
      // contains no authority, grant inference or role selection.
      const run = port[fields.operation as Operation] as (input: unknown, signal: AbortSignal) => Promise<unknown>;
      return response(await run(fields.input, request.signal));
    } catch (error) {
      if (isAPIError(error)) return failure([400, 401, 403, 409, 429].includes(error.statusCode) ? error.statusCode : 500);
      return failure(500);
    }
  };
}
