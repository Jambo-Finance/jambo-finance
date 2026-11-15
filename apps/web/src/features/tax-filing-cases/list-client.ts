import type { ConversationListOperations, ConversationListResponse, ConversationListScope } from './list-contracts';

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
function failed(statusCode: number) {
  return Object.assign(new Error('Conversation list request failed.'), { statusCode });
}

export function readConversationListResponse(value: unknown, scope: ConversationListScope): ConversationListResponse {
  if (!record(value) || typeof value.viewerUserId !== 'string' || !value.viewerUserId || value.scope !== scope
    || !Array.isArray(value.taxFilingCases) || value.taxFilingCases.length > 50
    || !value.taxFilingCases.every(row => record(row) && typeof row.id === 'string'
      && typeof row.taxYear === 'number' && typeof row.workflowState === 'string' && typeof row.revision === 'number'
      && typeof row.createdAt === 'string' && (row.primarySupport === null || (record(row.primarySupport)
        && typeof row.primarySupport.userId === 'string'
        && (row.primarySupport.fullName === null || typeof row.primarySupport.fullName === 'string')
        && ['founder', 'supportStaff'].includes(row.primarySupport.role as string) && row.primarySupport.supportRole === 'primary')))
    || !(value.nextCursor === null || (record(value.nextCursor)
      && typeof value.nextCursor.id === 'string' && typeof value.nextCursor.createdAt === 'string'))) throw failed(502);
  return value as ConversationListResponse;
}

/** Same-origin transport; selected list scope is a request, never authority. */
export function createConversationListHttpClient(endpoint = '/api/tax-filing-cases/inbox'): ConversationListOperations {
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\/?$/.test(endpoint)) {
    throw new Error('The list endpoint must be a same-origin absolute path.');
  }
  return { async list({ scope, cursor }, signal) {
    let response: Response;
    try {
      response = await fetch(endpoint, { method: 'POST', credentials: 'same-origin', cache: 'no-store',
        redirect: 'error', headers: { 'content-type': 'application/json', accept: 'application/json' }, signal,
        body: JSON.stringify({ scope, ...(cursor ? { cursor: { id: cursor.id, createdAt: cursor.createdAt } } : {}) }),
      });
    } catch {
      if (signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      throw failed(503);
    }
    if (!response.ok) throw failed(response.status);
    if (response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) throw failed(502);
    let value: unknown;
    try { value = await response.json(); } catch {
      if (signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      throw failed(502);
    }
    signal.throwIfAborted();
    return readConversationListResponse(value, scope);
  } };
}
