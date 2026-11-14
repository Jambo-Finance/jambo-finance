import type { ConversationOperations } from './conversation-contracts';

type Operation = keyof ConversationOperations;

function requestFailed(statusCode: number): Error & { statusCode: number; body: { code: string } } {
  const code = statusCode === 401 ? 'UNAUTHORIZED'
    : statusCode === 403 ? 'FORBIDDEN'
      : statusCode === 409 ? 'TAX_FILING_CASE_CHANGED'
        : 'WORKSPACE_REQUEST_FAILED';
  // Product copy comes from the caller's catalog, never a remote error message.
  return Object.assign(new Error('Workspace request failed.'), { statusCode, body: { code } });
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Browser transport only: cookies identify the caller to the server services. */
export function createConversationHttpClient(endpoint = '/api/tax-filing-cases/workspace'): ConversationOperations {
  // A literal root-relative path cannot redirect credentials to another origin.
  // Reject URL normalization ambiguities, query strings and fragments as well.
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\/?$/.test(endpoint)) {
    throw new Error('The workspace endpoint must be a same-origin absolute path.');
  }

  async function request<T>(operation: Operation, input: object, signal: AbortSignal): Promise<T> {
    const deadline = AbortSignal.timeout(15_000);
    const requestSignal = AbortSignal.any([signal, deadline]);
    function checkCancellation() {
      if (signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      // The server may already have committed. The controller retains the original write for retry.
      if (deadline.aborted) throw requestFailed(503);
    }

    checkCancellation();
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ operation, input }), signal: requestSignal,
      });
    } catch {
      checkCancellation();
      throw requestFailed(503);
    }
    checkCancellation();
    if (!response.ok) throw requestFailed(response.status);
    if (response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      throw requestFailed(502);
    }
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      checkCancellation();
      throw requestFailed(502);
    }
    checkCancellation();
    if (!record(value) || typeof value.viewerUserId !== 'string' || !value.viewerUserId
      || (operation === 'read' && !record(value.workspace))
      || (operation === 'readNewMessages' && (typeof value.taxFilingCaseId !== 'string'
        || !Array.isArray(value.messages) || value.messages.length > 25
        || !value.messages.every(row => record(row) && typeof row.id === 'string'
          && typeof row.number === 'string' && /^[1-9][0-9]{0,18}$/.test(row.number)
          && typeof row.authorUserId === 'string' && typeof row.body === 'string' && typeof row.createdAt === 'string')
        || !(value.nextAfter === null || (typeof value.nextAfter === 'string'
          && value.nextAfter === value.messages.at(-1)?.number))))) {
      throw requestFailed(502);
    }
    return value as T;
  }

  // Explicit projections keep credentials, browser role flags and actor IDs out
  // of the wire contract even if a JavaScript caller supplies extra properties.
  return {
    read: ({ taxFilingCaseId, after }, signal) => request('read', { taxFilingCaseId, after }, signal),
    readNewMessages: ({ taxFilingCaseId, after, grantId, expectedViewerUserId, expectedViewerSessionId }, signal) => request(
      'readNewMessages', { taxFilingCaseId, after, grantId, expectedViewerUserId, expectedViewerSessionId }, signal,
    ),
    team: ({ taxFilingCaseId, cursor }, signal) => request('team', {
      taxFilingCaseId, cursor: { userId: cursor.userId, supportRole: cursor.supportRole },
    }, signal),
    staff: ({ taxFilingCaseId, afterUserId }, signal) => request('staff', { taxFilingCaseId, afterUserId }, signal),
    reply: ({ taxFilingCaseId, grantId, clientRequestId, body }, signal) => request('reply', {
      taxFilingCaseId, grantId, clientRequestId, body,
    }, signal),
    revoke: ({ taxFilingCaseId, grantId, expectedTaxFilingCaseRevision, reason, requestId }, signal) => request('revoke', {
      taxFilingCaseId, grantId, expectedTaxFilingCaseRevision, reason, requestId,
    }, signal),
    assign: ({ taxFilingCaseId, staffUserId, kind, expectedTaxFilingCaseRevision, reason, requestId }, signal) => request('assign', {
      taxFilingCaseId, staffUserId, kind, expectedTaxFilingCaseRevision, reason, requestId,
    }, signal),
  };
}
