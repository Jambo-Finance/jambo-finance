import { staffNoticeKinds, type Operation, type StaffNotice, type SupportClient, type Viewer } from './contracts';
import { isGeneralSupportCategory } from '../../lib/general-support-topics';

export class GeneralSupportRequestError extends Error {
  constructor(public readonly code: string, public readonly statusCode: number) {
    super('The support request could not be confirmed.');
  }
}
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, maximum = 4096): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= maximum;
const uuid = (value: unknown) => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const nullableText = (value: unknown) => value === null || text(value);
const revision = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
const date = (value: unknown) => text(value, 40) && Number.isFinite(Date.parse(value));
const nullableDate = (value: unknown) => value === null || date(value);
const cursor = (value: unknown) => value === null || text(value, 512);
const sequence = (value: unknown) => typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value)
  && BigInt(value) <= BigInt('9223372036854775807');
const exact = (value: Record<string, unknown>, required: string[], optional: string[] = []) =>
  required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => [...required, ...optional].includes(key));
const identity = (value: unknown, roles: string[]) => record(value)
  && nullableText(value.userId) && nullableText(value.fullName) && roles.includes(String(value.role));
const staff = (value: unknown) => record(value) && identity(value, ['admin', 'staff'])
  && text(value.userId) && revision(value.staffRevision) && revision(value.membershipRevision);
const actor = (value: unknown) => record(value) && ['admin', 'staff'].includes(String(value.role))
  && revision(value.revision) && revision(value.membershipRevision);
const message = (value: unknown) => record(value) && text(value.id, 512) && sequence(value.number)
  && value.number !== '0' && text(value.body, 32768) && date(value.createdAt)
  && identity(value.author, ['admin', 'staff', 'requester', 'guest']);
const ticket = (value: unknown) => record(value) && text(value.id, 512) && text(value.subject, 512)
  && (!Object.hasOwn(value, 'category') || value.category === null || isGeneralSupportCategory(value.category))
  && (!Object.hasOwn(value, 'issue') || value.issue === 'lostAuthenticator')
  && ['open', 'resolved'].includes(String(value.status)) && revision(value.revision)
  && identity(value.requester, ['requester', 'guest']) && (value.assignee === null || staff(value.assignee))
  && date(value.createdAt) && date(value.updatedAt) && nullableDate(value.resolvedAt);
const member = (value: unknown) => record(value) && identity(value, ['staff']) && text(value.userId)
  && revision(value.membershipRevision) && Number.isSafeInteger(value.accessRevision) && Number(value.accessRevision) >= 0
  && typeof value.approved === 'boolean';
const array = (value: unknown, item: (value: unknown) => boolean, maximum = 50) =>
  Array.isArray(value) && value.length <= maximum && value.every(item);

const claim = (value: unknown) => record(value)
  && exact(value, ['claimId', 'ticketId', 'state', 'requestedAt'], ['requester', 'eligibleToApprove'])
  && uuid(value.claimId) && uuid(value.ticketId) && date(value.requestedAt)
  && ['pending', 'approved', 'declined', 'superseded'].includes(String(value.state))
  && (Object.hasOwn(value, 'requester')
    ? record(value.requester) && exact(value.requester, ['userId', 'fullName']) && text(value.requester.userId)
      && nullableText(value.requester.fullName) && typeof value.eligibleToApprove === 'boolean'
    : !Object.hasOwn(value, 'eligibleToApprove'));

export function validateGeneralSupportResult(operation: Operation, value: unknown): asserts value is Viewer {
  const unavailable = () => { throw new GeneralSupportRequestError('GENERAL_SUPPORT_UNAVAILABLE', 502); };
  if (!record(value) || !text(value.viewerUserId, 512) || !text(value.viewerSessionId, 512)) unavailable();
  const data = value as Record<string, unknown>;
  const viewer = ['viewerUserId', 'viewerSessionId'];
  if (operation === 'listOwn' || operation === 'listStaff') {
    if (!exact(data, [...viewer, 'tickets', 'nextAfterId'], ['staff']) || !array(data.tickets, ticket)
      || !cursor(data.nextAfterId) || (operation === 'listStaff' && !actor(data.staff))) unavailable();
  } else if (operation === 'read' || operation === 'readStaff') {
    const permission = data.permissions;
    if (!exact(data, [...viewer, 'ticket', 'messages', 'nextAfter', 'permissions']) || !ticket(data.ticket)
      || !array(data.messages, message) || !(data.nextAfter === null || sequence(data.nextAfter))
      || !record(permission) || !exact(permission, ['requester', 'staffRevision', 'membershipRevision', 'assign', 'resolve'])
      || typeof permission.requester !== 'boolean' || typeof permission.assign !== 'boolean' || typeof permission.resolve !== 'boolean'
      || !(permission.staffRevision === null || revision(permission.staffRevision))
      || !(permission.membershipRevision === null || revision(permission.membershipRevision))) unavailable();
  } else if (operation === 'listStaffNotices') {
    if (!exact(data, [...viewer, 'notices', 'nextAfterId']) || !array(data.notices, value => record(value)
      && exact(value, ['id', 'ticketId', 'claimId', 'kind', 'createdAt'])
      && uuid(value.id) && uuid(value.ticketId) && (value.claimId === null || uuid(value.claimId))
      && staffNoticeKinds.includes(value.kind as StaffNotice['kind']) && date(value.createdAt))
      || !(data.nextAfterId === null || uuid(data.nextAfterId))) unavailable();
  } else if (operation === 'listClaims') {
    if (!exact(data, [...viewer, 'claims', 'nextAfterId']) || !array(data.claims, claim)
      || !(data.nextAfterId === null || uuid(data.nextAfterId))) unavailable();
  } else if (operation === 'requestClaim' || operation === 'decideClaim') {
    const property = operation === 'requestClaim' ? 'initialState' : 'state';
    if (!exact(data, [...viewer, 'ticketId', 'claimId', property]) || !uuid(data.ticketId) || !uuid(data.claimId)
      || (property === 'initialState' ? data.initialState !== 'pending' : data.state !== 'approved' && data.state !== 'declined')) unavailable();
  } else if (operation === 'staff') {
    if (!exact(data, [...viewer, 'staff', 'nextAfterUserId']) || !array(data.staff, staff) || !cursor(data.nextAfterUserId)) unavailable();
  } else if (operation === 'listAccess') {
    if (!exact(data, [...viewer, 'staff', 'members', 'nextAfterUserId']) || !actor(data.staff)
      || !array(data.members, member) || !cursor(data.nextAfterUserId)) unavailable();
  } else if (operation === 'setAccess') {
    if (!exact(data, [...viewer, 'targetUserId', 'approved', 'revision', 'membershipRevision', 'eventId', 'action', 'occurredAt'])
      || !text(data.targetUserId) || typeof data.approved !== 'boolean' || !revision(data.revision)
      || !revision(data.membershipRevision) || !text(data.eventId) || !text(data.action) || !date(data.occurredAt)) unavailable();
  } else if (!exact(data, [...viewer, 'ticketId', 'eventId', 'revision', 'action', 'occurredAt'], ['message'])
    || !text(data.ticketId, 512) || !text(data.eventId, 512) || !revision(data.revision) || !text(data.action)
    || !date(data.occurredAt) || (data.message !== undefined && !message(data.message))
    || (['create', 'replyRequester', 'replyStaff'].includes(operation) && !message(data.message))) unavailable();
}

const fields: Record<Operation, readonly string[]> = {
  create: ['subject', 'body', 'category', 'requestId', 'expectedViewerUserId'],
  listOwn: ['afterId', 'limit'], listStaff: ['afterId', 'limit', 'queue'],
  read: ['ticketId', 'after', 'limit'], readStaff: ['ticketId', 'after', 'limit'],
  replyRequester: ['ticketId', 'body', 'requestId', 'expectedViewerUserId'],
  replyStaff: ['ticketId', 'body', 'requestId', 'expectedViewerUserId', 'staffRevision', 'membershipRevision'],
  assign: ['ticketId', 'requestId', 'expectedViewerUserId', 'expectedRevision', 'staffRevision', 'membershipRevision',
    'targetUserId', 'targetStaffRevision', 'targetMembershipRevision'],
  listStaffNotices: ['afterId', 'limit'],
  listClaims: ['ticketId', 'afterId', 'limit', 'pendingOnly'],
  requestClaim: ['ticketId', 'requestId', 'expectedViewerUserId', 'expectedRevision', 'staffRevision', 'membershipRevision'],
  claimForSelf: ['ticketId', 'requestId', 'expectedViewerUserId', 'expectedRevision', 'staffRevision', 'membershipRevision'],
  decideClaim: ['ticketId', 'claimId', 'requestId', 'expectedViewerUserId', 'expectedRevision', 'staffRevision', 'membershipRevision',
    'targetUserId', 'decision'],
  resolve: ['ticketId', 'requestId', 'expectedViewerUserId', 'expectedRevision', 'staffRevision', 'membershipRevision'],
  reopen: ['ticketId', 'requestId', 'expectedViewerUserId', 'expectedRevision'],
  staff: ['afterUserId', 'limit'], listAccess: ['afterUserId', 'limit'],
  setAccess: ['targetUserId', 'targetMembershipRevision', 'expectedRevision', 'approved', 'requestId',
    'expectedViewerUserId', 'staffRevision', 'membershipRevision'],
};

export function createGeneralSupportClient(endpoint = '/api/general-support'): SupportClient {
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(endpoint)) throw new Error('An exact same-origin support endpoint is required.');
  return { async request<Result extends Viewer>(operation: Operation, input: object, signal?: AbortSignal): Promise<Result> {
    const deadline = AbortSignal.timeout(15_000);
    const current = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const supplied = input as Record<string, unknown>;
    const projected = Object.fromEntries(fields[operation].filter(key => supplied[key] !== undefined).map(key => [key, supplied[key]]));
    try {
      const response = await fetch(endpoint, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: current,
        headers: { accept: 'application/json', 'content-type': 'application/json',
          // Presentation follows the current next-intl document, never a role/identity input.
          'x-jambo-finance-locale': typeof document !== 'undefined' && document.documentElement.lang.startsWith('sw') ? 'sw' : 'en',
        }, body: JSON.stringify({ operation, input: projected }),
      });
      if (response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
        throw new GeneralSupportRequestError('GENERAL_SUPPORT_UNAVAILABLE', 502);
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = []; let length = 0;
      try {
        while (true) {
          current.throwIfAborted();
          const part = await reader.read(); if (part.done) break;
          length += part.value.byteLength;
          // Fifty bounded plaintext messages may expand sixfold under JSON escaping.
          // Fifty maximum-size messages can expand sixfold under JSON escaping;
          // reserve room for their bounded names, IDs and thread metadata too.
          if (length > 12_582_912) throw new GeneralSupportRequestError('GENERAL_SUPPORT_UNAVAILABLE', 502);
          chunks.push(part.value);
        }
      } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
      const bytes = new Uint8Array(length); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      current.throwIfAborted();
      if (!response.ok) {
        const code = record(value) && typeof value.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value.code)
          ? value.code : 'GENERAL_SUPPORT_UNAVAILABLE';
        throw new GeneralSupportRequestError(code, response.status);
      }
      if (!record(value) || !exact(value, ['data'])) throw new GeneralSupportRequestError('GENERAL_SUPPORT_UNAVAILABLE', 502);
      validateGeneralSupportResult(operation, value.data);
      return value.data as Result;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof GeneralSupportRequestError) throw error;
      throw new GeneralSupportRequestError('GENERAL_SUPPORT_UNAVAILABLE', 503);
    }
  } };
}
