import 'server-only';

import { isAPIError } from 'better-auth/api';
import { isSameOriginRequest, privateJson } from '../authentication/session-policy-handler';
import { readClientCaseConversation, replyToClientCaseConversation } from './client-conversation';
import { readRequestBody } from './request';

const maximumBodyBytes = 204_800;
const operations = { read: readClientCaseConversation, reply: replyToClientCaseConversation };
const failure = (status: number) => privateJson({ code: status === 401 ? 'UNAUTHORIZED'
  : status === 403 ? 'FORBIDDEN' : status === 409 ? 'CONFLICT'
    : status >= 500 ? 'UNAVAILABLE' : 'INVALID_REQUEST' }, status);

/** This client-only transport has no staff directory, assignment or role mode.
 * Native account assurance and current case membership remain service checks. */
export function createClientCaseConversationRequestHandler(options: { origin: string }) {
  const location = new URL(options.origin);
  if (location.origin !== options.origin || !['http:', 'https:'].includes(location.protocol)) {
    throw new Error('An exact origin is required.');
  }
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (!isSameOriginRequest(request, location)) return failure(403);
    if (url.pathname !== '/api/tax-filing-cases/conversation') return failure(404);
    if (url.search || url.hash) return failure(400);
    if (request.method !== 'POST') return failure(405);
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure(415);
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBodyBytes)) return failure(413);
    let value: unknown;
    try { value = await readRequestBody(request, maximumBodyBytes); } catch { return failure(400); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return failure(400);
    const payload = value as Record<string, unknown>;
    if (Object.keys(payload).length !== 2 || !Object.hasOwn(payload, 'operation') || !Object.hasOwn(payload, 'input')
      || typeof payload.operation !== 'string' || !Object.hasOwn(operations, payload.operation)
      || !payload.input || typeof payload.input !== 'object' || Array.isArray(payload.input)) return failure(400);
    try {
      request.signal.throwIfAborted();
      const result = await operations[payload.operation as keyof typeof operations](new Headers(request.headers), payload.input);
      request.signal.throwIfAborted();
      return privateJson(result);
    } catch (error) {
      if (isAPIError(error)) {
        // Both a missing case and a case denied to this client use this code.
        // Session and request failures must not be treated as a missing case.
        if (payload.operation === 'read' && error.statusCode === 403 && error.body?.code === 'TAX_FILING_CASE_ACCESS_DENIED') {
          return privateJson({ code: 'TAX_FILING_CASE_ACCESS_DENIED' }, 403);
        }
        if ([400, 401, 403, 409, 429].includes(error.statusCode)) return failure(error.statusCode);
      }
      return failure(503);
    }
  };
}
