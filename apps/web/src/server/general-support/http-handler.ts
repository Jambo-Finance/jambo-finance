import 'server-only';

import { isAPIError } from 'better-auth/api';
import { createGeneralSupportServices, type GeneralSupportServices } from './tickets';

export const generalSupportOperations = {
  create: 'createTicket', listOwn: 'listOwnTickets', listStaff: 'listStaffTickets',
  read: 'readTicket', readStaff: 'readStaffTicket', replyRequester: 'replyAsRequester',
  replyStaff: 'replyAsStaff', assign: 'assignTicket', resolve: 'resolveTicket',
  listClaims: 'listTicketClaims', requestClaim: 'requestClaim', claimForSelf: 'claimForSelf', decideClaim: 'decideClaim',
  listStaffNotices: 'listStaffNotices',
  reopen: 'reopenTicket', staff: 'listAssignableStaff', listAccess: 'listAccess', setAccess: 'setAccess',
} as const;
type Operation = keyof typeof generalSupportOperations;
const maximumBodyBytes = 204_800;

function response(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff', Vary: 'Cookie, Origin, Sec-Fetch-Site' } });
}
const failure = (status: number, code = 'GENERAL_SUPPORT_INVALID_INPUT') => response({ code }, status);

async function body(request: Request) {
  if (!request.body) throw new Error('INVALID_BODY');
  const reader = request.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { void reader.cancel().catch(() => {}); reject(new Error('INVALID_BODY')); }, 5000);
    });
    const consume = async () => {
      const chunks: Uint8Array[] = []; let size = 0;
      while (true) {
        request.signal.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > maximumBodyBytes) throw new Error('INVALID_BODY');
        chunks.push(chunk.value);
      }
      const joined = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(joined)) as unknown;
    };
    return await Promise.race([consume(), deadline]);
  } finally { clearTimeout(timer); void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

/** HTTP selects only implemented account/staff operations. Domain services own
 * current native identity, Workspace membership, approvals and transactional writes. */
export function createGeneralSupportRequestHandler(options: { origin: string; services?: GeneralSupportServices }) {
  const origin = new URL(options.origin);
  if (origin.origin !== options.origin || !['http:', 'https:'].includes(origin.protocol)) throw new Error('Exact general-support origin required.');
  const services = options.services ?? createGeneralSupportServices();
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin !== origin.origin || request.headers.get('host') !== origin.host
      || request.headers.get('origin') !== origin.origin
      || (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')) return failure(403, 'FORBIDDEN');
    if (request.method !== 'POST') return failure(405);
    if (url.pathname !== '/api/general-support' || url.search || url.hash) return failure(400);
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure(415);
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBodyBytes)) return failure(413);
    let payload: unknown;
    try { payload = await body(request); } catch { return failure(400); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return failure(400);
    const envelope = payload as Record<string, unknown>;
    if (Object.keys(envelope).some(key => key !== 'operation' && key !== 'input')
      || typeof envelope.operation !== 'string' || !Object.hasOwn(generalSupportOperations, envelope.operation)
      || !envelope.input || typeof envelope.input !== 'object' || Array.isArray(envelope.input)) return failure(400);
    try {
      request.signal.throwIfAborted();
      const method = generalSupportOperations[envelope.operation as Operation];
      const result = await services[method](new Headers(request.headers), envelope.input);
      if (!result || typeof result.viewerUserId !== 'string' || !result.viewerUserId
        || typeof result.viewerSessionId !== 'string' || !result.viewerSessionId) throw new Error('Unbound service result');
      return response({ data: result });
    } catch (error) {
      if (isAPIError(error) && [400, 401, 403, 409, 429].includes(error.statusCode)) {
        const code = typeof error.body?.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.body.code)
          ? error.body.code : 'GENERAL_SUPPORT_UNAVAILABLE';
        return failure(error.statusCode, code);
      }
      return failure(503, 'GENERAL_SUPPORT_UNAVAILABLE');
    }
  };
}
