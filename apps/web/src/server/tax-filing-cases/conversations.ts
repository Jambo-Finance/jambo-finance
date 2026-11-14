import 'server-only';

import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import { auditEvent } from '../../database/audit-events';
import { taxFilingCaseClientAccess, taxFilingCase } from '../../database/tax-filing-cases';
import { taxFilingCaseMessage } from '../../database/tax-filing-case-messages';
import { accessDenied, accountId, boundedText, changed, handlesSupport, inputObject, invalidInput, revision, uuid, withTaxFilingCase } from './transactions';
import type { TaxFilingCaseContext, TaxFilingCaseOperationPolicy } from './transactions';
import { canPickSupportStaff, currentSupportGrant, currentSupportGrantQuery, supportTeamPage } from './support-team';
import { enqueueCaseReplyNotification, readCaseEmailDelivery } from './notifications';
import type { CaseReplyNotificationWriter } from './notifications';
import type { CaseEmailDelivery } from './notification-state';

function messageDto(message: typeof taxFilingCaseMessage.$inferSelect, emailDelivery: CaseEmailDelivery = 'not-requested') {
  return { id: message.id, number: message.messageNumber.toString(), authorUserId: message.authorUserId,
    body: message.body, createdAt: message.createdAt.toISOString(),
    ...(emailDelivery === 'not-requested' ? {} : { emailDelivery }) };
}

export async function replyAsStaff(headers: Headers, value: unknown, policy: TaxFilingCaseOperationPolicy = {},
  notify: CaseReplyNotificationWriter = enqueueCaseReplyNotification) {
  const input = inputObject(value, ['taxFilingCaseId', 'grantId', 'clientRequestId', 'body']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const grantId = uuid(input.grantId);
  const requestId = uuid(input.clientRequestId);
  const body = boundedText(input.body, 32768);

  return withTaxFilingCase(headers, taxFilingCaseId, { ...policy, write: true }, async (context) => {
    if (!await currentSupportGrant(context, grantId)) accessDenied();
    // A revoked retry cannot retrieve its previous message, and a queued reply
    // cannot adopt a newly issued grant just because the person is still staff.
    return appendMessage(context, requestId, body, 'support', notify);
  });
}

export async function replyAsClient(headers: Headers, value: unknown, policy: TaxFilingCaseOperationPolicy = {},
  notify: CaseReplyNotificationWriter = enqueueCaseReplyNotification) {
  const input = inputObject(value, ['taxFilingCaseId', 'membershipRevision', 'clientRequestId', 'body']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const membershipRevision = revision(input.membershipRevision);
  const requestId = uuid(input.clientRequestId);
  const body = boundedText(input.body, 32768);

  return withTaxFilingCase(headers, taxFilingCaseId, { ...policy, write: true }, async (context) => {
    const [membership] = await context.transaction.select({ revision: taxFilingCaseClientAccess.revision })
      .from(taxFilingCaseClientAccess).where(and(eq(taxFilingCaseClientAccess.taxFilingCaseId, taxFilingCaseId),
        eq(taxFilingCaseClientAccess.userId, context.actor.userId),
        eq(taxFilingCaseClientAccess.revision, membershipRevision), isNull(taxFilingCaseClientAccess.revokedAt)));
    if (!membership) accessDenied();
    // Check the exact generation before any retry lookup. Staff powers cannot
    // replace client membership, nor can a regrant adopt an old queued send.
    return appendMessage(context, requestId, body, 'client', notify);
  });
}

async function appendMessage(context: TaxFilingCaseContext, requestId: string, body: string,
  senderKind: 'support' | 'client', notify: CaseReplyNotificationWriter) {
  const taxFilingCaseId = context.taxFilingCase.id;
  const [previous] = await context.transaction.select().from(taxFilingCaseMessage).where(and(
    eq(taxFilingCaseMessage.taxFilingCaseId, taxFilingCaseId), eq(taxFilingCaseMessage.authorUserId, context.actor.userId),
    eq(taxFilingCaseMessage.clientRequestId, requestId),
  ));
  if (previous) {
    if (previous.body !== body) changed('REQUEST_KEY_REUSED');
    const states = await readCaseEmailDelivery(context.transaction, taxFilingCaseId, [previous.id],
      senderKind === 'client' ? context.actor.userId : undefined);
    return messageDto(previous, states.get(previous.id));
  }
  await context.assertSessionAccess();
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
  const emailDelivery = await notify(context, message, senderKind);
  return messageDto(message, senderKind === 'client' ? 'not-requested' : emailDelivery);
}

function messageCursor(after: unknown) {
  if (typeof after !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(after)
    || BigInt(after) > BigInt('9223372036854775807')) invalidInput();
  return BigInt(after);
}

export async function readTaxFilingCaseConversation(headers: Headers, value: unknown, policy: TaxFilingCaseOperationPolicy = {}) {
  const input = inputObject(value, ['taxFilingCaseId', 'after', 'limit']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const after = messageCursor(input.after ?? '0');
  const limit = input.limit ?? 25;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) invalidInput();

  return withTaxFilingCase(headers, taxFilingCaseId, { ...policy, write: false }, async (context) => {
    const staff = context.staff.get(context.actor.userId);
    const manageSupport = handlesSupport(staff) && staff.canManageSupport;
    const grant = await currentSupportGrant(context);
    const [membership] = await context.transaction.select({ revision: taxFilingCaseClientAccess.revision })
      .from(taxFilingCaseClientAccess).where(and(eq(taxFilingCaseClientAccess.taxFilingCaseId, taxFilingCaseId),
        eq(taxFilingCaseClientAccess.userId, context.actor.userId), isNull(taxFilingCaseClientAccess.revokedAt)));
    let access: { kind: 'manager' | 'staff' | 'client'; grantId?: string; membershipRevision?: number };
    if (manageSupport) access = { kind: 'manager' };
    else if (grant) access = { kind: 'staff', grantId: grant.id };
    else if (membership) access = { kind: 'client', membershipRevision: membership.revision };
    else accessDenied();
    const page = await readMessagePage(context, after, limit, access.kind === 'client' ? context.actor.userId : undefined);
    // Reading/management and each reply mode are independent. These are current
    // UI hints, not credentials; every subsequent mutation rechecks its own grant.
    const internal = access.kind !== 'client';
    return { taxFilingCase: context.taxFilingCase, access,
      permissions: { manageSupport, staffReply: grant ? { grantId: grant.id } : null,
        clientReply: membership ? { membershipRevision: membership.revision } : null,
        ...(internal ? { pickSupportStaff: await canPickSupportStaff(context) } : {}) },
      ...(internal ? { supportTeam: await supportTeamPage(context, 25) } : {}), ...page };
  });
}

/** Polling is a read of one admitted Staff thread, with no session activity. */
export async function readStaffCaseMessages(headers: Headers, value: unknown, policy: TaxFilingCaseOperationPolicy) {
  const input = inputObject(value, ['taxFilingCaseId', 'after', 'grantId', 'expectedViewerUserId', 'expectedViewerSessionId']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const after = messageCursor(input.after);
  const grantId = uuid(input.grantId);
  const userId = accountId(input.expectedViewerUserId);
  const sessionId = accountId(input.expectedViewerSessionId);
  const guard = policy.lockStaffReadAccess;
  if (!guard) accessDenied();
  const { lockWorkspaceMembershipForAdmittedDashboard } = await import('../staff-workspace/access');
  return withTaxFilingCase(headers, taxFilingCaseId, { write: false, async lockStaffReadAccess(transaction, binding) {
    if (binding.userId !== userId || binding.sessionId !== sessionId) accessDenied();
    const assertCurrent = await guard(transaction, binding);
    await lockWorkspaceMembershipForAdmittedDashboard(transaction, binding);
    return assertCurrent;
  } }, async context => {
    const grant = currentSupportGrantQuery(context, grantId)?.as('admitted_case_grant');
    if (!grant) accessDenied();
    const limit = 25;
    const page = messagePageQuery(context, after, limit).as('case_message_page');
    const rows = await context.transaction.select().from(grant)
      .leftJoin(page, sql`true`).orderBy(asc(page.messageNumber));
    // An active grant with no new messages has one null page row.
    if (!rows.length) accessDenied();
    const messages = rows.flatMap(({ case_message_page: message }) => message ? [message] : []);
    return { taxFilingCaseId, ...await formatMessagePage(context, messages, limit) };
  });
}

function messagePageQuery(context: TaxFilingCaseContext, after: bigint, limit: number) {
  return context.transaction.select().from(taxFilingCaseMessage).where(and(
    eq(taxFilingCaseMessage.taxFilingCaseId, context.taxFilingCase.id), gt(taxFilingCaseMessage.messageNumber, after),
  )).orderBy(asc(taxFilingCaseMessage.messageNumber)).limit(limit + 1);
}

async function readMessagePage(context: TaxFilingCaseContext, after: bigint, limit: number, recipientUserId?: string) {
  const messages = await messagePageQuery(context, after, limit);
  return formatMessagePage(context, messages, limit, recipientUserId);
}

async function formatMessagePage(context: TaxFilingCaseContext, messages: (typeof taxFilingCaseMessage.$inferSelect)[],
  limit: number, recipientUserId?: string) {
  const visible = messages.slice(0, limit);
  const states = await readCaseEmailDelivery(context.transaction, context.taxFilingCase.id,
    visible.map(message => message.id), recipientUserId);
  const page = visible.map(message => messageDto(message, states.get(message.id)));
  return { messages: page, nextAfter: messages.length > limit ? page[page.length - 1].number : null };
}
