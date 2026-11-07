import 'server-only';

import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import { auditEvent } from '../../database/audit';
import { caseClientAccess, caseSupportGrant, filingCase } from '../../database/cases';
import { caseMessage } from '../../database/conversations';
import { accessDenied, boundedText, changed, handlesSupport, inputObject, invalidInput, revision, uuid, withCase } from './context';
import type { CaseContext } from './context';

async function currentGrant(context: CaseContext, grantId?: string) {
  const staff = context.staff.get(context.actor.userId);
  if (!handlesSupport(staff)) return undefined;
  const [grant] = await context.transaction.select({ id: caseSupportGrant.id }).from(caseSupportGrant).where(and(
    eq(caseSupportGrant.caseId, context.filing.id), eq(caseSupportGrant.staffUserId, context.actor.userId),
    eq(caseSupportGrant.staffRevision, staff.revision), isNull(caseSupportGrant.revokedAt),
    grantId ? eq(caseSupportGrant.id, grantId) : undefined,
  ));
  return grant;
}

function messageDto(message: typeof caseMessage.$inferSelect) {
  return { id: message.id, number: message.messageNumber.toString(), authorUserId: message.authorUserId,
    body: message.body, createdAt: message.createdAt.toISOString() };
}

export async function replyToCase(headers: Headers, value: unknown) {
  const input = inputObject(value, ['caseId', 'grantId', 'clientRequestId', 'body']);
  const caseId = uuid(input.caseId);
  const grantId = uuid(input.grantId);
  const requestId = uuid(input.clientRequestId);
  const body = boundedText(input.body, 32768);

  return withCase(headers, caseId, { write: true }, async (context) => {
    if (!await currentGrant(context, grantId)) accessDenied();
    // A revoked retry cannot retrieve its previous message, and a queued reply
    // cannot adopt a newly issued grant just because the person is still staff.
    return appendMessage(context, requestId, body);
  });
}

export async function replyAsClient(headers: Headers, value: unknown) {
  const input = inputObject(value, ['caseId', 'membershipRevision', 'clientRequestId', 'body']);
  const caseId = uuid(input.caseId);
  const membershipRevision = revision(input.membershipRevision);
  const requestId = uuid(input.clientRequestId);
  const body = boundedText(input.body, 32768);

  return withCase(headers, caseId, { write: true }, async (context) => {
    const [membership] = await context.transaction.select({ revision: caseClientAccess.revision })
      .from(caseClientAccess).where(and(eq(caseClientAccess.caseId, caseId),
        eq(caseClientAccess.userId, context.actor.userId),
        eq(caseClientAccess.revision, membershipRevision), isNull(caseClientAccess.revokedAt)));
    if (!membership) accessDenied();
    // Check the exact generation before any retry lookup. Staff powers cannot
    // replace client membership, nor can a regrant adopt an old queued send.
    return appendMessage(context, requestId, body);
  });
}

async function appendMessage(context: CaseContext, requestId: string, body: string) {
  const caseId = context.filing.id;
  const [previous] = await context.transaction.select().from(caseMessage).where(and(
    eq(caseMessage.caseId, caseId), eq(caseMessage.authorUserId, context.actor.userId),
    eq(caseMessage.clientRequestId, requestId),
  ));
  if (previous) {
    if (previous.body !== body) changed('REQUEST_KEY_REUSED');
    return messageDto(previous);
  }
  await context.assertLive();
  const [counter] = await context.transaction.update(filingCase).set({
    lastMessageNumber: sql`${filingCase.lastMessageNumber} + 1`, updatedAt: sql`clock_timestamp()`,
  }).where(eq(filingCase.id, caseId)).returning({ number: filingCase.lastMessageNumber });
  const [message] = await context.transaction.insert(caseMessage).values({
    caseId, messageNumber: counter.number, authorUserId: context.actor.userId,
    clientRequestId: requestId, body,
  }).returning();
  await context.transaction.insert(auditEvent).values({
    actorKind: 'user', actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId,
    caseId, resourceId: message.id, action: 'message.created', requestId, messageNumber: counter.number,
  });
  return messageDto(message);
}

export async function readCaseConversation(headers: Headers, value: unknown) {
  const input = inputObject(value, ['caseId', 'after', 'limit']);
  const caseId = uuid(input.caseId);
  const after = input.after ?? '0';
  if (typeof after !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(after)
    || BigInt(after) > BigInt('9223372036854775807')) invalidInput();
  const limit = input.limit ?? 25;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) invalidInput();

  return withCase(headers, caseId, { write: false }, async (context) => {
    const staff = context.staff.get(context.actor.userId);
    let access: { kind: 'manager' | 'staff' | 'client'; grantId?: string; membershipRevision?: number };
    if (handlesSupport(staff) && staff.canManageSupport) access = { kind: 'manager' };
    else {
      const grant = await currentGrant(context);
      if (grant) access = { kind: 'staff', grantId: grant.id };
      else {
        // Suspension of staff powers does not revoke independently granted
        // own-client membership. That is a separate policy boundary.
        const [membership] = await context.transaction.select({ revision: caseClientAccess.revision })
          .from(caseClientAccess).where(and(eq(caseClientAccess.caseId, caseId),
            eq(caseClientAccess.userId, context.actor.userId), isNull(caseClientAccess.revokedAt)));
        if (!membership) accessDenied();
        access = { kind: 'client', membershipRevision: membership.revision };
      }
    }
    const messages = await context.transaction.select().from(caseMessage).where(and(
      eq(caseMessage.caseId, caseId), gt(caseMessage.messageNumber, BigInt(after)),
    )).orderBy(asc(caseMessage.messageNumber)).limit(limit + 1);
    const page = messages.slice(0, limit).map(messageDto);
    return { case: context.filing, access, messages: page,
      nextAfter: messages.length > limit ? page[page.length - 1].number : null };
  });
}
