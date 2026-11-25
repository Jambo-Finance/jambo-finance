import 'server-only';

import { isAPIError } from 'better-auth/api';
import { isUuid } from '../../lib/route-identifiers';
import { caseEmailActions, readCaseEmailPage, readCaseEmailReceipt, type CaseEmailCommand, type CaseEmailPage, type CaseEmailRead,
  type CaseEmailReceipt } from '../../features/staff-workspace/case-email-contract';
import { readRequestBody } from '../tax-filing-cases/request';
import { withWorkspaceActor, type WorkspaceContext } from './access';

/** Case owns mailbox/record grants, bounded reads and durable idempotent job intent.
 * Implementations must use this transaction, recheck their domain grants after waits
 * and before completion, and never perform mailbox/storage I/O in a browser request.
 * No production adapter is composed until Case supplies those durable contracts. */
export type CaseEmailAdminService = {
  read(context: WorkspaceContext, input: CaseEmailRead): Promise<CaseEmailPage>;
  enqueue(context: WorkspaceContext, input: CaseEmailCommand): Promise<CaseEmailReceipt>;
};

const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
  Vary: 'Cookie, Origin, Sec-Fetch-Site' };
const failure = (code: string, status: number) => Response.json({ code }, { status, headers });
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const identifier = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128;
const uuid = (v: unknown): v is string => typeof v === 'string' && isUuid(v);

function readInput(value: unknown, operation: unknown): CaseEmailRead | CaseEmailCommand | null {
  if (!object(value) || !object(value.viewer) || Object.keys(value.viewer).sort().join(',') !== 'sessionId,userId'
    || !identifier(value.viewer.userId) || !identifier(value.viewer.sessionId)) return null;
  if (operation === 'read') {
    if (Object.keys(value).some(key => !['viewer', 'mailboxId', 'after'].includes(key))
      || value.mailboxId !== undefined && !uuid(value.mailboxId)
      || value.after !== undefined && (!uuid(value.after) || !uuid(value.mailboxId))) return null;
    return value as CaseEmailRead;
  }
  if (operation !== 'enqueue' || Object.keys(value).sort().join(',') !== 'action,mailboxId,messageId,requestId,viewer'
    || !caseEmailActions.includes(value.action as CaseEmailCommand['action']) || !uuid(value.mailboxId)
    || !uuid(value.requestId) || (value.action === 'checkReplies' ? value.messageId !== null : !uuid(value.messageId))) return null;
  return value as CaseEmailCommand;
}

export function createCaseEmailAdminHandler({ origin, service }: { origin: string; service?: CaseEmailAdminService }) {
  if (new URL(origin).origin !== origin) throw new Error('Exact Staff origin required.');
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin !== origin || request.headers.get('origin') !== origin || request.headers.get('host') !== url.host
      || request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin') return failure('FORBIDDEN', 403);
    if (request.method !== 'POST') return failure('INVALID_REQUEST', 405);
    if (url.pathname !== '/api/staff-workspace/case-email' || url.search || url.hash) return failure('INVALID_REQUEST', 400);
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure('INVALID_REQUEST', 415);
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > 4096)) return failure('INVALID_REQUEST', 413);
    let payload: unknown;
    try { payload = await readRequestBody(request, 4096); } catch { return failure('INVALID_REQUEST', 400); }
    if (!object(payload) || Object.keys(payload).sort().join(',') !== 'input,operation') return failure('INVALID_REQUEST', 400);
    const input = readInput(payload.input, payload.operation);
    if (!input) return failure('INVALID_REQUEST', 400);
    try {
      request.signal.throwIfAborted();
      const data = await withWorkspaceActor(new Headers(request.headers), { admin: true, expectedViewer: input.viewer }, async context => {
        if (!service) {
          if (payload.operation !== 'read') return null;
          return { viewer: { userId: context.binding.userId, sessionId: context.binding.sessionId }, available: false,
            mailboxes: [], selectedMailboxId: null, messages: [], operations: [], nextAfter: null } satisfies CaseEmailPage;
        }
        const result = payload.operation === 'read' ? readCaseEmailPage(await service.read(context, input))
          : readCaseEmailReceipt(await service.enqueue(context, input as CaseEmailCommand));
        if (result.viewer.userId !== context.binding.userId || result.viewer.sessionId !== context.binding.sessionId) {
          throw new Error('Case email viewer changed.');
        }
        if ('operation' in result && 'action' in input && (result.operation.action !== input.action
          || result.operation.mailboxId !== input.mailboxId || result.operation.messageId !== input.messageId
          || result.operation.requestId !== input.requestId)) throw new Error('Case email operation changed.');
        if ('available' in result && input.mailboxId && result.available && result.selectedMailboxId !== input.mailboxId) {
          throw new Error('Case email mailbox changed.');
        }
        await context.assertLive();
        request.signal.throwIfAborted();
        return result;
      });
      request.signal.throwIfAborted();
      return data === null ? failure('EMAIL_ADMIN_UNAVAILABLE', 503) : Response.json({ data }, { headers });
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
