import 'server-only';

import { isAPIError } from 'better-auth/api';
import { approvePreparationMemberAccess, mutatePreparationPickup, preparationOperations, readPreparationMemberAccess,
  readPreparationQueue, readPreparationTransferCandidates, type PreparationOperation } from './preparation-pickup';
import { readRequestBody } from './request';

const maximumBytes = 4_096;
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
  Vary: 'Cookie, Origin, Sec-Fetch-Site' };
const failure = (code: string, status: number) => Response.json({ code }, { status, headers });

export function createPreparationRequestHandler({ origin }: { origin: string }) {
  if (new URL(origin).origin !== origin) throw new Error('Exact preparation origin required');
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin !== origin || request.headers.get('origin') !== origin
      || request.headers.get('host') !== url.host
      || (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')) {
      return failure('FORBIDDEN', 403);
    }
    if (request.method !== 'POST') return failure('INVALID_REQUEST', 405);
    if (url.search || url.hash) return failure('INVALID_REQUEST', 400);
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure('INVALID_REQUEST', 415);
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBytes)) return failure('INVALID_REQUEST', 413);
    let payload: unknown;
    try { payload = await readRequestBody(request, maximumBytes); }
    catch { return failure('INVALID_REQUEST', 400); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return failure('INVALID_REQUEST', 400);
    const { operation, input, ...extra } = payload as Record<string, unknown>;
    if (Object.keys(extra).length ||
      (operation === 'read' ? input !== undefined && (!input || typeof input !== 'object'
        || Array.isArray(input) || Object.keys(input).length > 0)
        : operation !== 'transferCandidates' && operation !== 'memberAccess' && operation !== 'approveMemberAccess'
          && !preparationOperations.includes(operation as PreparationOperation))) {
      return failure('INVALID_REQUEST', 400);
    }
    try {
      request.signal.throwIfAborted();
      const data = operation === 'read' ? await readPreparationQueue(request.headers)
        : operation === 'transferCandidates' ? await readPreparationTransferCandidates(request.headers, input)
        : operation === 'memberAccess' ? await readPreparationMemberAccess(request.headers, input)
        : operation === 'approveMemberAccess' ? await approvePreparationMemberAccess(request.headers, input)
        : await mutatePreparationPickup(request.headers, operation as PreparationOperation, input);
      return Response.json({ data }, { headers });
    } catch (error) {
      if (isAPIError(error) && [400, 401, 403, 409, 429].includes(error.statusCode)) {
        const code = typeof error.body?.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.body.code)
          ? error.body.code : 'WORKSPACE_UNAVAILABLE';
        return failure(code, error.statusCode);
      }
      return failure('WORKSPACE_UNAVAILABLE', 503);
    }
  };
}
