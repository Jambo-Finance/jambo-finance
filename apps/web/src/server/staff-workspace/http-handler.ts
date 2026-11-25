import 'server-only';

import { isAPIError } from 'better-auth/api';
import type { StaffPasswordResetReceipt } from '../../features/staff-workspace/password-reset-contract';
import type { InvitationIssue } from './contracts';
import { createStaffWorkspaceServices, type StaffWorkspaceServices } from './services';

const maximumBytes = 8192;
const operations = ['admission', 'entry', 'overview', 'summary', 'listCaseStaffNotices', 'listMembers', 'listInvitations', 'invite',
  'resendInvitation', 'cancelInvitation', 'invitationStatus', 'acceptInvitation', 'revokeStaff',
  'listAdminRemovalRequests', 'requestAdminRemoval', 'respondToAdminRemoval', 'requestStaffPasswordReset'] as const;
type Operation = typeof operations[number];

function response(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: {
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    Vary: 'Cookie, Origin, Sec-Fetch-Site',
  } });
}
const failure = (code: string, status: number) => response({ code }, status);

async function readBody(request: Request): Promise<unknown> {
  if (!request.body) throw new Error('INVALID_REQUEST');
  const reader = request.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { void reader.cancel().catch(() => {}); reject(new Error('INVALID_REQUEST')); }, 5000);
    });
    const consume = async () => {
      const chunks: Uint8Array[] = []; let length = 0;
      while (true) {
        request.signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        length += part.value.byteLength;
        if (length > maximumBytes) { void reader.cancel().catch(() => {}); throw new Error('INVALID_REQUEST'); }
        chunks.push(part.value);
      }
      const body = new Uint8Array(length); let offset = 0;
      for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown;
    };
    return await Promise.race([consume(), deadline]);
  } finally { clearTimeout(timer); reader.releaseLock(); }
}

/** The route validates/canonicalizes the configured transport before calling this
 * exact-origin facade. Native identity, membership and action checks stay in services. */
export function createStaffWorkspaceRequestHandler(options: {
  origin: string;
  deliverInvitation?: (delivery: NonNullable<InvitationIssue['delivery']>, locale: 'en' | 'sw') => Promise<void>;
  requestStaffPasswordReset?: (headers: Headers, input: unknown, options: {
    origin: string; locale: 'en' | 'sw';
  }) => Promise<StaffPasswordResetReceipt>;
  services?: StaffWorkspaceServices;
}) {
  const origin = new URL(options.origin);
  if (origin.origin !== options.origin || !['https:', 'http:'].includes(origin.protocol)) throw new Error('Exact workspace origin required.');
  const services = options.services ?? createStaffWorkspaceServices();
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin !== origin.origin || request.headers.get('host') !== origin.host
      || request.headers.get('origin') !== origin.origin
      || (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')) return failure('FORBIDDEN', 403);
    if (request.method !== 'POST') return failure('INVALID_REQUEST', 405);
    if (url.search || url.hash) return failure('INVALID_REQUEST', 400);
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure('INVALID_REQUEST', 415);
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBytes)) return failure('INVALID_REQUEST', 413);
    let body: unknown;
    try { body = await readBody(request); } catch { return failure('INVALID_REQUEST', 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return failure('INVALID_REQUEST', 400);
    const fields = body as Record<string, unknown>;
    if (Object.keys(fields).some(key => key !== 'operation' && key !== 'input')
      || !operations.includes(fields.operation as Operation)
      || !fields.input || typeof fields.input !== 'object' || Array.isArray(fields.input)) return failure('INVALID_REQUEST', 400);
    const operation = fields.operation as Operation;
    if (['admission', 'overview', 'summary'].includes(operation) && Object.keys(fields.input).length) return failure('INVALID_REQUEST', 400);
    try {
      request.signal.throwIfAborted();
      const headers = new Headers(request.headers);
      if (operation === 'requestStaffPasswordReset') {
        const run = options.requestStaffPasswordReset
          ?? (await import('./password-reset')).requestStaffPasswordReset;
        return response({ data: await run(headers, fields.input, {
          origin: origin.origin, locale: headers.get('x-jambo-finance-locale') === 'sw' ? 'sw' : 'en',
        }) });
      }
      if (operation === 'invite' || operation === 'resendInvitation') {
        const issue = await services[operation](headers, fields.input);
        let deliveryState: 'not_sent' | 'submitted' | 'failed' | 'replayed' = issue.replayed ? 'replayed' : 'not_sent';
        if (issue.delivery && options.deliverInvitation) {
          try {
            await options.deliverInvitation(issue.delivery, headers.get('x-jambo-finance-locale') === 'sw' ? 'sw' : 'en');
            deliveryState = 'submitted';
          } catch { deliveryState = 'failed'; }
        }
        // The issue's raw token is server delivery material, never a JSON DTO.
        return response({ data: { invitation: issue.invitation, replayed: issue.replayed, deliveryState } });
      }
      const run = services[operation] as (headers: Headers, input: unknown) => Promise<unknown>;
      return response({ data: await run(headers, fields.input) });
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
