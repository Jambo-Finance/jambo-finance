import type { GuestBinding, GuestClient, GuestInput, GuestOperation, GuestResults } from './guest-contracts';
import { isGeneralSupportCategory } from '../../lib/general-support-topics';

export class GuestSupportRequestError extends Error {
  constructor(public readonly code: string, public readonly statusCode: number, public readonly retryAfterMs: number | null = null) {
    super('The support action could not be confirmed.');
  }
}
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: readonly string[], optional: readonly string[] = []) =>
  keys.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => keys.includes(key) || optional.includes(key));
const text = (value: unknown, maximum = 4096): value is string => typeof value === 'string' && value.length > 0 && value.length <= maximum;
const nullableText = (value: unknown) => value === null || text(value);
const uuid = (value: unknown): value is string => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const date = (value: unknown): value is string => text(value, 40) && Number.isFinite(Date.parse(value));
const revision = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= 2147483647;
const sequence = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value)
  && BigInt(value) <= BigInt('9223372036854775807');
const binding = (value: unknown): value is GuestBinding => record(value) && exact(value, ['viewerId', 'ticketId', 'revision', 'expiresAt'])
  && text(value.viewerId, 512) && uuid(value.ticketId) && revision(value.revision) && date(value.expiresAt);
const challenge = (value: unknown) => record(value) && exact(value, ['id', 'expiresAt', 'resendAt'])
  && uuid(value.id) && date(value.expiresAt) && date(value.resendAt);
const author = (value: unknown) => record(value) && exact(value, ['fullName', 'role'])
  && nullableText(value.fullName) && ['guest', 'requester', 'staff', 'admin'].includes(String(value.role));
const message = (value: unknown) => record(value) && exact(value, ['id', 'number', 'body', 'author', 'createdAt'])
  && uuid(value.id) && sequence(value.number) && value.number !== '0' && text(value.body, 32768)
  && author(value.author) && date(value.createdAt);
const ticket = (value: unknown) => record(value)
  && exact(value, ['id', 'subject', 'status', 'revision', 'requester', 'assignee', 'createdAt', 'updatedAt', 'resolvedAt'], ['issue', 'category'])
  && (!Object.hasOwn(value, 'issue') || value.issue === 'lostAuthenticator')
  && (!Object.hasOwn(value, 'category') || value.category === null || isGeneralSupportCategory(value.category))
  && uuid(value.id) && text(value.subject, 512) && ['open', 'resolved'].includes(String(value.status)) && revision(value.revision)
  && record(value.requester) && exact(value.requester, ['fullName', 'role']) && value.requester.fullName === null && value.requester.role === 'guest'
  && (value.assignee === null || (author(value.assignee) && ['admin', 'staff'].includes(String((value.assignee as Record<string, unknown>).role))))
  && date(value.createdAt) && date(value.updatedAt) && (value.resolvedAt === null || date(value.resolvedAt));
const statusKeys = ['scope', 'state', 'serverNow', 'binding', 'challenge', 'ticketCreated'] as const;

export function validateGuestSupportResult<Operation extends GuestOperation>(operation: Operation, value: unknown,
  requestedThreadId?: string): asserts value is GuestResults[Operation] {
  const invalid = (): never => { throw new GuestSupportRequestError('GENERAL_GUEST_UNAVAILABLE', 502); };
  if (!record(value) || value.scope !== 'general-support-guest' || !date(value.serverNow) || typeof value.ticketCreated !== 'boolean') invalid();
  const data = value as Record<string, unknown>;
  if (data.state === 'required') {
    if (data.binding !== null || data.challenge !== null || data.ticketCreated !== false) invalid();
  } else if (data.state === 'challenge') {
    if (data.binding !== null || !challenge(data.challenge) || data.ticketCreated !== false) invalid();
  } else if (data.state === 'active') {
    if (!binding(data.binding) || data.challenge !== null) invalid();
  } else invalid();
  const includesThread = operation === 'status' && requestedThreadId !== undefined && Object.hasOwn(data, 'ticket');
  if (operation === 'read' || includesThread) {
    if (!exact(data, [...statusKeys, 'ticket', 'messages', 'nextAfter']) || data.state !== 'active' || data.ticketCreated !== true
      || !ticket(data.ticket) || (data.ticket as { id: string }).id !== (data.binding as GuestBinding).ticketId
      || (includesThread && (data.binding as GuestBinding).ticketId !== requestedThreadId.toLowerCase())
      || !Array.isArray(data.messages) || data.messages.length > (includesThread ? 25 : 50) || !data.messages.every(message)
      || !(data.nextAfter === null || (sequence(data.nextAfter) && data.nextAfter !== '0'))) invalid();
  } else if (operation === 'create' || operation === 'reply' || operation === 'reopen') {
    if (!exact(data, [...statusKeys, 'ticketId', 'eventId', 'revision', 'action', 'occurredAt'], ['message'])
      || data.state !== 'active' || data.ticketCreated !== true || !uuid(data.ticketId)
      || data.ticketId !== (data.binding as GuestBinding).ticketId || !uuid(data.eventId) || !revision(data.revision) || !date(data.occurredAt)
      || data.action !== (operation === 'create' ? 'ticket.created' : operation === 'reply' ? 'message.created' : 'ticket.reopened')
      || ((operation === 'create' || operation === 'reply') && !message(data.message))
      || (data.message !== undefined && !message(data.message))) invalid();
  } else if (!exact(data, statusKeys)
    || (operation === 'challenge' && data.state !== 'challenge')
    || (operation === 'verify' && data.state !== 'active')
    || (operation === 'close' && data.state !== 'required')) invalid();
}

const fields: { [Operation in GuestOperation]: readonly (keyof GuestInput[Operation])[] } = {
  status: ['ticketId', 'challengeRequestId', 'includeThread'], challenge: ['email', 'ticketId', 'requestId', 'locale'], verify: ['challengeId', 'code', 'requestId'],
  create: ['subject', 'body', 'requestId', 'expectedBinding', 'issue', 'category'], read: ['ticketId', 'after', 'limit'],
  reply: ['ticketId', 'body', 'requestId', 'expectedBinding'],
  reopen: ['ticketId', 'expectedRevision', 'requestId', 'expectedBinding'], close: ['requestId', 'expectedBinding'],
};
export function createGuestSupportClient(endpoint = '/api/general-support/guest', locale: 'en' | 'sw' = 'en'): GuestClient {
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(endpoint)) throw new Error('An exact same-origin guest endpoint is required.');
  return { async request<Operation extends GuestOperation>(operation: Operation, input: GuestInput[Operation], signal?: AbortSignal): Promise<GuestResults[Operation]> {
    const current = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
    const supplied = input as Record<string, unknown>;
    const projected = Object.fromEntries((fields[operation] as readonly string[]).filter(key => supplied[key] !== undefined).map(key => {
      const value = supplied[key];
      return [key, key === 'expectedBinding' && record(value)
        ? Object.fromEntries(['viewerId', 'ticketId', 'revision', 'expiresAt'].map(field => [field, value[field]])) : value];
    }));
    try {
      const response = await fetch(endpoint, { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: current,
        headers: { accept: 'application/json', 'content-type': 'application/json', 'x-jambo-finance-locale': locale }, body: JSON.stringify({ operation, input: projected }) });
      if (response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
        throw new GuestSupportRequestError('GENERAL_GUEST_UNAVAILABLE', 502);
      }
      const chunks: Uint8Array[] = []; let length = 0;
      const reader = response.body.getReader();
      try {
        while (true) {
          current.throwIfAborted(); const chunk = await reader.read(); if (chunk.done) break;
          length += chunk.value.byteLength;
          // The maximum page includes JSON escaping and bounded public display names.
          if (length > 12_582_912) throw new GuestSupportRequestError('GENERAL_GUEST_UNAVAILABLE', 502);
          chunks.push(chunk.value);
        }
      } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
      const bytes = new Uint8Array(length); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      let value: unknown;
      try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch { throw new GuestSupportRequestError('GENERAL_GUEST_UNAVAILABLE', 502); }
      current.throwIfAborted();
      if (!response.ok) {
        const code = record(value) && typeof value.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(value.code)
          ? value.code : 'GENERAL_GUEST_UNAVAILABLE';
        const retry = response.headers.get('retry-after');
        const retryAfterMs = retry !== null && /^\d+$/.test(retry) && Number(retry) <= 3600 ? Number(retry) * 1000 : null;
        throw new GuestSupportRequestError(code, response.status, retryAfterMs);
      }
      if (!record(value) || !exact(value, ['data'])) throw new GuestSupportRequestError('GENERAL_GUEST_UNAVAILABLE', 502);
      const requestedThreadId = operation === 'status' && projected.includeThread === true
        && projected.challengeRequestId === undefined && uuid(projected.ticketId) ? projected.ticketId : undefined;
      validateGuestSupportResult(operation, value.data, requestedThreadId);
      return value.data;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof GuestSupportRequestError) throw error;
      throw new GuestSupportRequestError('GENERAL_GUEST_UNAVAILABLE', 503);
    }
  } };
}
export function sameGuestBinding(a: GuestBinding | null, b: GuestBinding | null) {
  return !!a && !!b && a.viewerId === b.viewerId && a.ticketId === b.ticketId && a.revision === b.revision && a.expiresAt === b.expiresAt;
}
