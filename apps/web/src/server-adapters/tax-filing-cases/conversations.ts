import 'server-only';

import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import { auditEvent } from '../../database/audit';
import { taxFilingCaseClientAccess, taxFilingCaseSupportGrant, taxFilingCase } from '../../database/tax-filing-cases';
import { taxFilingCaseMessage } from '../../database/conversations';
import { accessDenied, boundedText, changed, handlesSupport, inputObject, invalidInput, revision, uuid, withTaxFilingCase } from './context';
import type { TaxFilingCaseContext } from './context';

async function currentGrant(context: TaxFilingCaseContext, grantId?: string) {
  const staff = context.staff.get(context.actor.userId);
  if (!handlesSupport(staff)) return undefined;
  const [grant] = await context.transaction.select({ id: taxFilingCaseSupportGrant.id }).from(taxFilingCaseSupportGrant).where(and(
    eq(taxFilingCaseSupportGrant.taxFilingCaseId, context.taxFilingCase.id), eq(taxFilingCaseSupportGrant.staffUserId, context.actor.userId),
    eq(taxFilingCaseSupportGrant.staffRevision, staff.revision), isNull(taxFilingCaseSupportGrant.revokedAt),
    grantId ? eq(taxFilingCaseSupportGrant.id, grantId) : undefined,
  ));
  return grant;
}

function messageDto(message: typeof taxFilingCaseMessage.$inferSelect) {
  return { id: message.id, number: message.messageNumber.toString(), authorUserId: message.authorUserId,
    body: message.body, createdAt: message.createdAt.toISOString() };
}

export async function replyAsStaff(headers: Headers, value: unknown) {
  const input = inputObject(value, ['taxFilingCaseId', 'grantId', 'clientRequestId', 'body']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const grantId = uuid(input.grantId);
  const requestId = uuid(input.clientRequestId);
  const body = boundedText(input.body, 32768);

  return withTaxFilingCase(headers, taxFilingCaseId, { write: true }, async (context) => {
    if (!await currentGrant(context, grantId)) accessDenied();
    // A revoked retry cannot retrieve its previous message, and a queued reply
    // cannot adopt a newly issued grant just because the person is still staff.
    return appendMessage(context, requestId, body);
  });
}

export async function replyAsClient(headers: Headers, value: unknown) {
  const input = inputObject(value, ['taxFilingCaseId', 'membershipRevision', 'clientRequestId', 'body']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const membershipRevision = revision(input.membershipRevision);
  const requestId = uuid(input.clientRequestId);
  const body = boundedText(input.body, 32768);

  return withTaxFilingCase(headers, taxFilingCaseId, { write: true }, async (context) => {
    const [membership] = await context.transaction.select({ revision: taxFilingCaseClientAccess.revision })
      .from(taxFilingCaseClientAccess).where(and(eq(taxFilingCaseClientAccess.taxFilingCaseId, taxFilingCaseId),
        eq(taxFilingCaseClientAccess.userId, context.actor.userId),
        eq(taxFilingCaseClientAccess.revision, membershipRevision), isNull(taxFilingCaseClientAccess.revokedAt)));
    if (!membership) accessDenied();
    // Check the exact generation before any retry lookup. Staff powers cannot
    // replace client membership, nor can a regrant adopt an old queued send.
    return appendMessage(context, requestId, body);
  });
}

async function appendMessage(context: TaxFilingCaseContext, requestId: string, body: string) {
  const taxFilingCaseId = context.taxFilingCase.id;
  const [previous] = await context.transaction.select().from(taxFilingCaseMessage).where(and(
    eq(taxFilingCaseMessage.taxFilingCaseId, taxFilingCaseId), eq(taxFilingCaseMessage.authorUserId, context.actor.userId),
    eq(taxFilingCaseMessage.clientRequestId, requestId),
  ));
  if (previous) {
    if (previous.body !== body) changed('REQUEST_KEY_REUSED');
    return messageDto(previous);
  }
  await context.assertLive();
  const [counter] = await context.transaction.update(taxFilingCase).set({
    lastMessageNumber: sql`${taxFilingCase.lastMessageNumber} + 1`, updatedAt: sql`clock_timestamp()`,
  }).where(eq(taxFilingCase.id, taxFilingCaseId)).returning({ number: taxFilingCase.lastMessageNumber });
  const [message] = await context.transaction.insert(taxFilingCaseMessage).values({
    taxFilingCaseId, messageNumber: counter.number, authorUserId: context.actor.userId,
    clientRequestId: requestId, body,
  }).returning();
  await context.transaction.insert(auditEvent).values({
    actorKind: 'user', actorUserId: context.actor.userId, actorSessionId: context.actor.sessionId,
    taxFilingCaseId, resourceId: message.id, action: 'message.created', requestId, messageNumber: counter.number,
  });
  return messageDto(message);
}

export async function readTaxFilingCaseWorkspace(headers: Headers, value: unknown) {
  const input = inputObject(value, ['taxFilingCaseId', 'after', 'limit']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const after = input.after ?? '0';
  if (typeof after !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(after)
    || BigInt(after) > BigInt('9223372036854775807')) invalidInput();
  const limit = input.limit ?? 25;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) invalidInput();

  return withTaxFilingCase(headers, taxFilingCaseId, { write: false }, async (context) => {
    const staff = context.staff.get(context.actor.userId);
    const manageSupport = handlesSupport(staff) && staff.canManageSupport;
    const grant = await currentGrant(context);
    const [membership] = await context.transaction.select({ revision: taxFilingCaseClientAccess.revision })
      .from(taxFilingCaseClientAccess).where(and(eq(taxFilingCaseClientAccess.taxFilingCaseId, taxFilingCaseId),
        eq(taxFilingCaseClientAccess.userId, context.actor.userId), isNull(taxFilingCaseClientAccess.revokedAt)));
    let access: { kind: 'manager' | 'staff' | 'client'; grantId?: string; membershipRevision?: number };
    if (manageSupport) access = { kind: 'manager' };
    else if (grant) access = { kind: 'staff', grantId: grant.id };
    else if (membership) access = { kind: 'client', membershipRevision: membership.revision };
    else accessDenied();
    const messages = await context.transaction.select().from(taxFilingCaseMessage).where(and(
      eq(taxFilingCaseMessage.taxFilingCaseId, taxFilingCaseId), gt(taxFilingCaseMessage.messageNumber, BigInt(after)),
    )).orderBy(asc(taxFilingCaseMessage.messageNumber)).limit(limit + 1);
    const page = messages.slice(0, limit).map(messageDto);
    // Reading/management and each reply mode are independent. These are current
    // UI hints, not credentials; every subsequent mutation rechecks its own grant.
    return { taxFilingCase: context.taxFilingCase, access,
      permissions: { manageSupport, staffReply: grant ? { grantId: grant.id } : null,
        clientReply: membership ? { membershipRevision: membership.revision } : null }, messages: page,
      nextAfter: messages.length > limit ? page[page.length - 1].number : null };
  });
}
