import 'server-only';

import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import { auditEvent } from '../../database/audit';
import { filingRequestClientAccess, filingRequestSupportGrant, filingRequest } from '../../database/filing-requests';
import { filingRequestMessage } from '../../database/conversations';
import { accessDenied, boundedText, changed, handlesSupport, inputObject, invalidInput, revision, uuid, withFilingRequest } from './context';
import type { FilingRequestContext } from './context';

async function currentGrant(context: FilingRequestContext, grantId?: string) {
  const staff = context.staff.get(context.actor.userId);
  if (!handlesSupport(staff)) return undefined;
  const [grant] = await context.transaction.select({ id: filingRequestSupportGrant.id }).from(filingRequestSupportGrant).where(and(
    eq(filingRequestSupportGrant.filingRequestId, context.filing.id), eq(filingRequestSupportGrant.staffUserId, context.actor.userId),
    eq(filingRequestSupportGrant.staffRevision, staff.revision), isNull(filingRequestSupportGrant.revokedAt),
    grantId ? eq(filingRequestSupportGrant.id, grantId) : undefined,
  ));
  return grant;
}

function messageDto(message: typeof filingRequestMessage.$inferSelect) {
  return { id: message.id, number: message.messageNumber.toString(), authorUserId: message.authorUserId,
    body: message.body, createdAt: message.createdAt.toISOString() };
}

export async function replyAsStaff(headers: Headers, value: unknown) {
  const input = inputObject(value, ['filingRequestId', 'grantId', 'clientRequestId', 'body']);
  const filingRequestId = uuid(input.filingRequestId);
  const grantId = uuid(input.grantId);
  const requestId = uuid(input.clientRequestId);
  const body = boundedText(input.body, 32768);

  return withFilingRequest(headers, filingRequestId, { write: true }, async (context) => {
    if (!await currentGrant(context, grantId)) accessDenied();
    // A revoked retry cannot retrieve its previous message, and a queued reply
    // cannot adopt a newly issued grant just because the person is still staff.
    return appendMessage(context, requestId, body);
  });
}

export async function replyAsClient(headers: Headers, value: unknown) {
  const input = inputObject(value, ['filingRequestId', 'membershipRevision', 'clientRequestId', 'body']);
  const filingRequestId = uuid(input.filingRequestId);
  const membershipRevision = revision(input.membershipRevision);
  const requestId = uuid(input.clientRequestId);
  const body = boundedText(input.body, 32768);

  return withFilingRequest(headers, filingRequestId, { write: true }, async (context) => {
    const [membership] = await context.transaction.select({ revision: filingRequestClientAccess.revision })
      .from(filingRequestClientAccess).where(and(eq(filingRequestClientAccess.filingRequestId, filingRequestId),
        eq(filingRequestClientAccess.userId, context.actor.userId),
        eq(filingRequestClientAccess.revision, membershipRevision), isNull(filingRequestClientAccess.revokedAt)));
    if (!membership) accessDenied();
    // Check the exact generation before any retry lookup. Staff powers cannot
    // replace client membership, nor can a regrant adopt an old queued send.
    return appendMessage(context, requestId, body);
  });
}

async function appendMessage(context: FilingRequestContext, requestId: string, body: string) {
  const filingRequestId = context.filing.id;
  const [previous] = await context.transaction.select().from(filingRequestMessage).where(and(
    eq(filingRequestMessage.filingRequestId, filingRequestId), eq(filingRequestMessage.authorUserId, context.actor.userId),
    eq(filingRequestMessage.clientRequestId, requestId),
  ));
  if (previous) {
    if (previous.body !== body) changed('REQUEST_KEY_REUSED');
    return messageDto(previous);
  }
  await context.assertLive();
  const [counter] = await context.transaction.update(filingRequest).set({
    lastMessageNumber: sql`${filingRequest.lastMessageNumber} + 1`, updatedAt: sql`clock_timestamp()`,
  }).where(eq(filingRequest.id, filingRequestId)).returning({ number: filingRequest.lastMessageNumber });
  const [message] = await context.transaction.insert(filingRequestMessage).values({
    filingRequestId, messageNumber: counter.number, authorUserId: context.actor.userId,
    clientRequestId: requestId, body,
  }).returning();
  await context.transaction.insert(auditEvent).values({
    actorKind: 'user', actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId,
    filingRequestId, resourceId: message.id, action: 'message.created', requestId, messageNumber: counter.number,
  });
  return messageDto(message);
}

export async function readFilingWorkspace(headers: Headers, value: unknown) {
  const input = inputObject(value, ['filingRequestId', 'after', 'limit']);
  const filingRequestId = uuid(input.filingRequestId);
  const after = input.after ?? '0';
  if (typeof after !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(after)
    || BigInt(after) > BigInt('9223372036854775807')) invalidInput();
  const limit = input.limit ?? 25;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) invalidInput();

  return withFilingRequest(headers, filingRequestId, { write: false }, async (context) => {
    const staff = context.staff.get(context.actor.userId);
    const manageSupport = handlesSupport(staff) && staff.canManageSupport;
    const grant = await currentGrant(context);
    const [membership] = await context.transaction.select({ revision: filingRequestClientAccess.revision })
      .from(filingRequestClientAccess).where(and(eq(filingRequestClientAccess.filingRequestId, filingRequestId),
        eq(filingRequestClientAccess.userId, context.actor.userId), isNull(filingRequestClientAccess.revokedAt)));
    let access: { kind: 'manager' | 'staff' | 'client'; grantId?: string; membershipRevision?: number };
    if (manageSupport) access = { kind: 'manager' };
    else if (grant) access = { kind: 'staff', grantId: grant.id };
    else if (membership) access = { kind: 'client', membershipRevision: membership.revision };
    else accessDenied();
    const messages = await context.transaction.select().from(filingRequestMessage).where(and(
      eq(filingRequestMessage.filingRequestId, filingRequestId), gt(filingRequestMessage.messageNumber, BigInt(after)),
    )).orderBy(asc(filingRequestMessage.messageNumber)).limit(limit + 1);
    const page = messages.slice(0, limit).map(messageDto);
    // Reading/management and each reply mode are independent. These are current
    // UI hints, not credentials; every subsequent mutation rechecks its own grant.
    return { filingRequest: context.filing, access,
      permissions: { manageSupport, staffReply: grant ? { grantId: grant.id } : null,
        clientReply: membership ? { membershipRevision: membership.revision } : null }, messages: page,
      nextAfter: messages.length > limit ? page[page.length - 1].number : null };
  });
}
