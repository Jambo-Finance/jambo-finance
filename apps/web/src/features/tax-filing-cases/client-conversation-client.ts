import type { ClientConversationMessage, ClientConversationPort, ClientConversationRead,
  ClientConversationReply, ClientConversationResponse, ClientConversationReplyResponse } from './client-conversation-contracts';
import { isEmailDeliveryState } from './email-delivery';

export class ClientConversationRequestError extends Error {
  constructor(public readonly statusCode: number, public readonly resourceDenied = false) {
    super('The case conversation request could not be confirmed.');
  }
}
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const text = (value: unknown, maximum = 256): value is string => typeof value === 'string' && value.length > 0 && value.length <= maximum;
const uuid = (value: unknown) => typeof value === 'string' && value.length === 36 && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const sequence = (value: unknown) => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value)
  && BigInt(value) <= BigInt('9223372036854775807');
const revision = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
const validMessage = (value: unknown): value is ClientConversationMessage => record(value)
  && exact(value, ['id', 'number', 'authorUserId', 'authorName', 'body', 'createdAt', ...(Object.hasOwn(value, 'emailDelivery') ? ['emailDelivery'] : [])])
  && (!Object.hasOwn(value, 'emailDelivery') || isEmailDeliveryState(value.emailDelivery))
  && uuid(value.id) && sequence(value.number) && text(value.authorUserId)
  && (value.authorName === null || text(value.authorName, 4096))
  && text(value.body, 32768) && value.body === value.body.toWellFormed() && !value.body.includes('\0')
  && new TextEncoder().encode(value.body).byteLength <= 32768
  && text(value.createdAt, 40) && Number.isFinite(Date.parse(value.createdAt));

function validate(operation: 'read' | 'reply', value: unknown): void {
  const fail = () => { throw new ClientConversationRequestError(502); };
  if (!record(value) || !text(value.viewerUserId) || !text(value.viewerSessionId)) return fail();
  if (operation === 'reply') {
    if (!exact(value, ['viewerUserId', 'viewerSessionId', 'message']) || !validMessage(value.message)) return fail();
    return;
  }
  if (!exact(value, ['viewerUserId', 'viewerSessionId', 'workspace']) || !record(value.workspace)) return fail();
  const workspace = value.workspace, filing = workspace.taxFilingCase;
  if (!exact(workspace, ['taxFilingCase', 'membershipRevision', 'messages', 'nextAfter'])
    || !record(filing) || !exact(filing, ['id', 'taxYear', 'workflowState', 'revision']) || !uuid(filing.id)
    || !Number.isInteger(filing.taxYear) || Number(filing.taxYear) < 1900 || Number(filing.taxYear) > 9999
    || !text(filing.workflowState, 64) || !/^[A-Z_]+$/.test(filing.workflowState) || !revision(filing.revision)
    || !revision(workspace.membershipRevision) || !Array.isArray(workspace.messages)
    || workspace.messages.length > 50 || !workspace.messages.every(validMessage)
    || !(workspace.nextAfter === null || sequence(workspace.nextAfter))) return fail();
  const numbers = workspace.messages.map(message => BigInt(message.number));
  if (new Set(workspace.messages.map(message => message.id)).size !== numbers.length
    || numbers.some((number, index) => index > 0 && number <= numbers[index - 1])
    || (workspace.nextAfter !== null && workspace.nextAfter !== workspace.messages.at(-1)?.number)) fail();
}

/** Cookies carry identity. Expected viewer fields only prevent an old UI command
 * from being applied after the native cookie switches to another sign-in. */
export function createClientConversationClient(endpoint = '/api/tax-filing-cases/conversation', initialLocale: 'en' | 'sw' = 'en'):
  ClientConversationPort & { setLocale(locale: 'en' | 'sw'): void } {
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(endpoint)) throw new Error('An exact same-origin conversation endpoint is required.');
  let locale = initialLocale;
  async function request<Result>(operation: 'read' | 'reply', input: object, signal: AbortSignal): Promise<Result> {
    const current = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    try {
      const response = await fetch(endpoint, { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: current,
        headers: { accept: 'application/json', 'content-type': 'application/json', 'x-jambo-finance-locale': locale }, body: JSON.stringify({ operation, input }) });
      const deniedRead = operation === 'read' && response.status === 403;
      if (!response.ok && !deniedRead) {
        void response.body?.cancel().catch(() => {});
        throw new ClientConversationRequestError(response.status);
      }
      if (response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
        void response.body?.cancel().catch(() => {});
        throw new ClientConversationRequestError(deniedRead ? 403 : 502);
      }
      const reader = response.body.getReader(), chunks: Uint8Array[] = []; let length = 0;
      try {
        while (true) {
          current.throwIfAborted();
          const part = await reader.read(); if (part.done) break;
          length += part.value.byteLength;
          // Fifty maximum UTF-8 bodies may expand sixfold under JSON escaping.
          if (length > (deniedRead ? 1024 : 12_582_912)) throw new ClientConversationRequestError(deniedRead ? 403 : 502);
          chunks.push(part.value);
        }
      } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
      const bytes = new Uint8Array(length); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      let value: unknown;
      try {
        value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      } catch (error) {
        if (deniedRead) throw new ClientConversationRequestError(403);
        throw error;
      }
      current.throwIfAborted();
      if (deniedRead) {
        throw new ClientConversationRequestError(403,
          record(value) && exact(value, ['code']) && value.code === 'TAX_FILING_CASE_ACCESS_DENIED');
      }
      validate(operation, value); return value as Result;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ClientConversationRequestError) throw error;
      throw new ClientConversationRequestError(503);
    }
  }
  return {
    setLocale(value) { if (value !== 'en' && value !== 'sw') throw new Error('An implemented conversation locale is required.'); locale = value; },
    read: ({ taxFilingCaseId, after, limit, expectedViewerUserId, expectedViewerSessionId }: ClientConversationRead, signal) =>
      request<ClientConversationResponse>('read', { taxFilingCaseId, after, limit, expectedViewerUserId, expectedViewerSessionId }, signal),
    reply: ({ taxFilingCaseId, membershipRevision, clientRequestId, body, expectedViewerUserId, expectedViewerSessionId }: ClientConversationReply, signal) =>
      request<ClientConversationReplyResponse>('reply', { taxFilingCaseId, membershipRevision, clientRequestId, body, expectedViewerUserId, expectedViewerSessionId }, signal),
  };
}
