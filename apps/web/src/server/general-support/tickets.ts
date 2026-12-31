import 'server-only';

import { and, asc, desc, eq, getTableColumns, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { user } from '../../database/authentication';
import { generalSupportClaimRequest } from '../../database/general-support-claims';
import { workspaceMembership } from '../../database/staff-workspace';
import { generalSupportEvent, generalSupportMessage, generalSupportStaffAccess, generalSupportTicket } from '../../database/general-support';
import type { GeneralSupportAction } from '../../database/general-support';
import type { Actor, GuestTicketProofProvider, OperationContext, SupportTransaction, Ticket, TicketContext } from './contracts';
import { generalSupportAuthority } from './capabilities';
import { enqueueGeneralSupportNotice, supportRequestLocale, type GeneralSupportNotificationWriter } from './notifications';
import { enqueueNewTicketMailboxNotice, enqueueUnassignedRequesterReplyMailboxNotice, listGeneralSupportStaffNotices, recordAssignedRequesterReply,
  recordClaimOutcome, recordClaimRequested, recordStaffAssignment, staffNoticesEnabled } from './staff-notices';
import { requireRequester, requireStaff, withAccount, withAccountTicket, withGuest, withRequesterTicket, withStaffTicketRead } from './transactions';
import { accessDenied, accountId, boundedText, changed, inputObject, invalidInput, messagePage, pageInput, revision, ticketCreationFields, uuid } from './validation';

type Message = typeof generalSupportMessage.$inferSelect;
type Event = typeof generalSupportEvent.$inferSelect;
type ContributionRole = Message['authorRole'];

// Display data must fit the browser DTO contract even when an older retained
// Auth name exceeds it. Missing/oversized names remain explicit; never truncate
// a person's identity or substitute their private email as a label.
function displayName(value: string): string | null {
  const name = value.trim();
  return name && name.length <= 4096 ? name : null;
}

async function names(transaction: SupportTransaction, ids: (string | null)[]) {
  const unique = [...new Set(ids.filter((id): id is string => id !== null))];
  const rows = unique.length ? await transaction.select({ id: user.id, name: user.name }).from(user)
    .where(inArray(user.id, unique)) : [];
  return new Map(rows.map(row => [row.id, displayName(row.name)]));
}
async function ticketDtos(transaction: SupportTransaction, tickets: Ticket[]) {
  const people = await names(transaction, tickets.flatMap(ticket => [ticket.requesterUserId, ticket.assigneeUserId]));
  return tickets.map(ticket => ticketDto(ticket, people.get(ticket.requesterUserId ?? '') ?? null, people.get(ticket.assigneeUserId ?? '') ?? null));
}
// Only the server can mark a guest request at creation. Use the same rule for
// both ticket views and the recovery service, regardless of the subject text.
export function isAuthenticatorRequest(ticket: Ticket) {
  return Boolean(ticket.requesterGuestId && !ticket.requesterUserId && ticket.creationRequestId[14] === '8');
}
function ticketDto(ticket: Ticket, requesterName: string | null, assigneeName: string | null) {
  return { id: ticket.id, subject: ticket.subject, status: ticket.status, revision: ticket.revision,
    ...(isAuthenticatorRequest(ticket) ? { issue: 'lostAuthenticator' as const } : {}),
    requester: { userId: ticket.requesterUserId, fullName: requesterName,
      role: ticket.requesterUserId ? 'requester' as const : 'guest' as const },
    assignee: ticket.assigneeUserId === null ? null : { userId: ticket.assigneeUserId,
      fullName: assigneeName, role: ticket.assigneeRole!,
      staffRevision: ticket.assigneeStaffRevision!, membershipRevision: ticket.assigneeMembershipRevision! },
    createdAt: ticket.createdAt.toISOString(), updatedAt: ticket.updatedAt.toISOString(), resolvedAt: ticket.resolvedAt?.toISOString() ?? null };
}
async function messageDtos(transaction: SupportTransaction, messages: Message[]) {
  const people = await names(transaction, messages.map(message => message.authorUserId));
  return messages.map(message => messageDto(message, people.get(message.authorUserId ?? '') ?? null));
}
function messageDto(message: Pick<Message, 'id' | 'messageNumber' | 'body' | 'authorUserId' | 'authorRole' | 'createdAt'>,
  fullName: string | null) {
  return { id: message.id, number: message.messageNumber.toString(), body: message.body,
    author: { userId: message.authorUserId, fullName, role: message.authorRole }, createdAt: message.createdAt.toISOString() };
}
function actorFields(actor: Actor) {
  return actor.kind === 'user' ? { actorKind: 'user' as const, actorUserId: actor.userId, actorSessionId: actor.sessionId }
    : { actorKind: 'guest' as const, actorGuestId: actor.guestId, actorProofId: actor.proofId };
}
function eventActor(actor: Actor) {
  return actor.kind === 'user' ? eq(generalSupportEvent.actorUserId, actor.userId) : eq(generalSupportEvent.actorGuestId, actor.guestId);
}
async function previousEvent(context: TicketContext, requestId: string, action: GeneralSupportAction) {
  const [event] = await context.transaction.select().from(generalSupportEvent).where(and(
    eq(generalSupportEvent.ticketId, context.ticket.id), eventActor(context.actor), eq(generalSupportEvent.requestId, requestId)));
  if (event && event.action !== action) changed('REQUEST_KEY_REUSED');
  return event;
}
function requireExpectedRevision(ticket: Ticket, expected: number) {
  if (ticket.revision !== expected || ticket.revision === 2147483647) changed();
}
function actionReceipt(event: Pick<Event, 'id' | 'ticketId' | 'revision' | 'action' | 'createdAt'>) {
  if (!event.ticketId) changed();
  return { ticketId: event.ticketId, eventId: event.id, revision: event.revision, action: event.action, occurredAt: event.createdAt.toISOString() };
}
async function saveEvent(context: TicketContext, requestId: string, action: GeneralSupportAction,
  values: { revision: number; messageId?: string; targetStaffUserId?: string; targetStaffRevision?: number; targetMembershipRevision?: number },
) {
  const [event] = await context.transaction.insert(generalSupportEvent).values({ ticketId: context.ticket.id,
    ...actorFields(context.actor), requestId, action, previousRevision: action === 'ticket.created' ? null : context.ticket.revision, ...values }).returning();
  return event;
}
async function creationReceipt(context: TicketContext, subject: string, body: string, requestId: string) {
  const event = await previousEvent(context, requestId, 'ticket.created');
  if (!event || context.ticket.creationRequestId !== requestId || context.ticket.subject !== subject || !event.messageId) changed('REQUEST_KEY_REUSED');
  const [message] = await context.transaction.select().from(generalSupportMessage)
    .where(and(eq(generalSupportMessage.ticketId, context.ticket.id), eq(generalSupportMessage.id, event.messageId)));
  if (!message || message.body !== body) changed('REQUEST_KEY_REUSED');
  return { ...actionReceipt(event), message: (await messageDtos(context.transaction, [message]))[0] };
}
async function insertTicket(context: OperationContext, fields: { id?: string; requesterUserId?: string; requesterGuestId?: string },
  subject: string, body: string, requestId: string, notify: GeneralSupportNotificationWriter, locale: 'en' | 'sw',
) {
  await context.assertAccess();
  const [ticket] = await context.transaction.insert(generalSupportTicket).values({ ...fields,
    requesterEmail: context.email, subject, creationRequestId: requestId, lastMessageNumber: BigInt(1) }).returning();
  const [message] = await context.transaction.insert(generalSupportMessage).values({ ticketId: ticket.id, messageNumber: BigInt(1),
    requestId, body, authorRole: context.actor.kind === 'user' ? 'requester' : 'guest',
    ...(context.actor.kind === 'user' ? { authorUserId: context.actor.userId } : { authorGuestId: context.actor.guestId }) }).returning();
  const event = await saveEvent({ ...context, ticket }, requestId, 'ticket.created', { revision: 1, messageId: message.id });
  await notify(context, { kind: 'received', eventId: event.id, ticket, locale });
  await enqueueNewTicketMailboxNotice(context, ticket.id, event.id, locale);
  return { ...actionReceipt(event), message: (await messageDtos(context.transaction, [message]))[0] };
}
type ReplyMessage = Pick<Message, 'id' | 'messageNumber' | 'body' | 'authorUserId' | 'authorRole' | 'createdAt'>;
async function replyMessageDto(context: TicketContext & { requesterName?: string }, message: ReplyMessage) {
  if (context.requesterName !== undefined && context.actor.kind === 'user' && message.authorUserId === context.actor.userId) {
    return messageDto(message, displayName(context.requesterName));
  }
  const people = await names(context.transaction, [message.authorUserId]);
  return messageDto(message, people.get(message.authorUserId ?? '') ?? null);
}
export async function appendReply(context: TicketContext & { requesterName?: string }, body: string, requestId: string,
  authorRole: ContributionRole, notify?: GeneralSupportNotificationWriter) {
  const previous = await previousEvent(context, requestId, 'message.created');
  if (previous) {
    const [message] = await context.transaction.select().from(generalSupportMessage)
      .where(and(eq(generalSupportMessage.ticketId, context.ticket.id), eq(generalSupportMessage.id, previous.messageId!)));
    if (!message || message.body !== body || message.authorRole !== authorRole) changed('REQUEST_KEY_REUSED');
    return { ...actionReceipt(previous), message: await replyMessageDto(context, message) };
  }
  requireExpectedRevision(context.ticket, context.ticket.revision);
  if (context.ticket.lastMessageNumber === BigInt('9223372036854775807')) changed();
  await context.assertAccess();
  const actor = actorFields(context.actor), { transaction } = context;
  // The caller holds the ticket row. Each write consumes the previous write's
  // RETURNING rows so message numbering and audit provenance stay atomic.
  const { rows: [saved] } = await transaction.execute<{
    event_id: string; message_id: string; event_at: string; message_at: string; updated_at: string;
    revision: number; message_number: string;
  }>(sql`
    WITH updated AS (
      UPDATE ${generalSupportTicket} SET last_message_number = last_message_number + 1,
        revision = revision + 1, updated_at = clock_timestamp()
      WHERE id = ${context.ticket.id} AND revision = ${context.ticket.revision}
      RETURNING id, last_message_number, revision, updated_at
    ), inserted AS (
      INSERT INTO ${generalSupportMessage} (ticket_id, message_number, author_user_id, author_guest_id, author_role, request_id, body)
      SELECT id, last_message_number, ${actor.actorUserId ?? null}, ${actor.actorGuestId ?? null}, ${authorRole}, ${requestId}, ${body}
      FROM updated RETURNING id, created_at
    ), audited AS (
      INSERT INTO ${generalSupportEvent} (ticket_id, actor_kind, actor_user_id, actor_session_id, actor_guest_id,
        actor_proof_id, request_id, action, previous_revision, revision, message_id)
      SELECT updated.id, ${actor.actorKind}, ${actor.actorUserId ?? null}, ${actor.actorSessionId ?? null}, ${actor.actorGuestId ?? null},
        ${actor.actorProofId ?? null}, ${requestId}, 'message.created', updated.revision - 1, updated.revision, inserted.id
      FROM updated CROSS JOIN inserted RETURNING id, created_at
    )
    SELECT audited.id AS event_id, audited.created_at::text AS event_at,
      inserted.id AS message_id, inserted.created_at::text AS message_at,
      updated.updated_at::text, updated.revision, updated.last_message_number::text AS message_number
    FROM updated CROSS JOIN inserted CROSS JOIN audited
  `);
  if (!saved) changed();
  const messageNumber = BigInt(saved.message_number);
  const ticket: Ticket = { ...context.ticket, lastMessageNumber: messageNumber, revision: saved.revision, updatedAt: new Date(saved.updated_at) };
  const message: ReplyMessage = { id: saved.message_id, messageNumber, body, authorUserId: actor.actorUserId ?? null,
    authorRole, createdAt: new Date(saved.message_at) };
  const event = { id: saved.event_id, ticketId: ticket.id, revision: ticket.revision,
    action: 'message.created' as const, createdAt: new Date(saved.event_at) };
  if (notify) await notify(context, { kind: 'staff-reply', eventId: event.id, ticket });
  if (authorRole === 'requester' || authorRole === 'guest') {
    if (ticket.assigneeUserId === null) await enqueueUnassignedRequesterReplyMailboxNotice(context, event.id);
    else await recordAssignedRequesterReply(context, event.id);
  }
  return { ...actionReceipt(event), message: await replyMessageDto(context, message) };
}
type ConversationContext = Pick<TicketContext, 'transaction' | 'ticket'>;
async function conversation(context: ConversationContext, after: bigint, limit: number, permissions: {
  requester: boolean; staffRevision: number | null; membershipRevision: number | null; assign: boolean; resolve: boolean;
}) {
  const rows = await context.transaction.select().from(generalSupportMessage).where(and(eq(generalSupportMessage.ticketId, context.ticket.id),
    gt(generalSupportMessage.messageNumber, after))).orderBy(asc(generalSupportMessage.messageNumber)).limit(limit + 1);
  const messages = await messageDtos(context.transaction, rows.slice(0, limit));
  return { ticket: (await ticketDtos(context.transaction, [context.ticket]))[0], permissions, messages,
    nextAfter: rows.length > limit ? messages.at(-1)!.number : null };
}

async function ticketMessagePage(transaction: SupportTransaction, ticketId: string, after: bigint, limit: number) {
  const requester = alias(user, 'ticket_requester');
  const assignee = alias(user, 'ticket_assignee');
  const author = alias(user, 'message_author');
  // One committed snapshot covers the ticket, message boundary and display names.
  const page = transaction.select({ id: generalSupportMessage.id, messageNumber: generalSupportMessage.messageNumber,
    authorUserId: generalSupportMessage.authorUserId, authorRole: generalSupportMessage.authorRole,
    body: generalSupportMessage.body, createdAt: generalSupportMessage.createdAt }).from(generalSupportMessage)
    .where(and(eq(generalSupportMessage.ticketId, generalSupportTicket.id), gt(generalSupportMessage.messageNumber, after),
      lte(generalSupportMessage.messageNumber, generalSupportTicket.lastMessageNumber)))
    .orderBy(asc(generalSupportMessage.messageNumber)).limit(limit + 1).as('ticket_message_page');
  const rows = await transaction.select({ ticket: getTableColumns(generalSupportTicket),
    requesterName: requester.name, assigneeName: assignee.name, authorName: author.name,
    message: { id: page.id, messageNumber: page.messageNumber, authorUserId: page.authorUserId, authorRole: page.authorRole,
      body: page.body, createdAt: page.createdAt },
  }).from(generalSupportTicket).leftJoin(requester, eq(requester.id, generalSupportTicket.requesterUserId))
    .leftJoin(assignee, eq(assignee.id, generalSupportTicket.assigneeUserId)).leftJoinLateral(page, sql`true`)
    .leftJoin(author, eq(author.id, page.authorUserId)).where(eq(generalSupportTicket.id, ticketId)).orderBy(asc(page.messageNumber));
  const first = rows[0];
  if (!first) accessDenied();
  const messages = rows.slice(0, limit).flatMap(row => row.message ? [messageDto(row.message, displayName(row.authorName ?? ''))] : []);
  return { ticket: ticketDto(first.ticket, displayName(first.requesterName ?? ''), displayName(first.assigneeName ?? '')),
    messages, nextAfter: rows.length > limit ? messages.at(-1)!.number : null, ticketSnapshot: first.ticket };
}
/** The caller holds the ticket and has checked current guest access on this transaction. */
export function readGuestTicketPage(context: ConversationContext, page: ReturnType<typeof messagePage>) {
  return conversation(context, page.after, page.limit,
    { requester: true, staffRevision: null, membershipRevision: null, assign: false, resolve: false });
}
function viewer(input: Record<string, unknown>) { return accountId(input.expectedViewerUserId); }
function staffVersion(input: Record<string, unknown>) {
  return { staffRevision: revision(input.staffRevision), membershipRevision: revision(input.membershipRevision) };
}
function requesterInput(value: unknown, guest = false) {
  const input = inputObject(value, ['ticketId', 'requestId', 'body', ...(guest ? [] : ['expectedViewerUserId'])]);
  return { ticketId: uuid(input.ticketId), requestId: uuid(input.requestId), body: boundedText(input.body, 32768),
    expectedViewerUserId: guest ? undefined : viewer(input) };
}
function transitionInput(value: unknown, staff: boolean, guest = false) {
  const input = inputObject(value, ['ticketId', 'requestId', 'expectedRevision', ...(guest ? [] : ['expectedViewerUserId']),
    ...(staff ? ['staffRevision', 'membershipRevision'] : [])]);
  return { ticketId: uuid(input.ticketId), requestId: uuid(input.requestId), expectedRevision: revision(input.expectedRevision),
    expectedViewerUserId: guest ? undefined : viewer(input), ...(staff ? staffVersion(input) : {}) };
}
async function transition(context: TicketContext, requestId: string, expectedRevision: number, action: 'ticket.resolved' | 'ticket.reopened', notify?: GeneralSupportNotificationWriter) {
  const previous = await previousEvent(context, requestId, action);
  if (previous) { if (previous.previousRevision !== expectedRevision) changed('REQUEST_KEY_REUSED'); return actionReceipt(previous); }
  requireExpectedRevision(context.ticket, expectedRevision);
  if (context.ticket.status !== (action === 'ticket.resolved' ? 'open' : 'resolved')) changed();
  await context.assertAccess();
  await context.transaction.update(generalSupportTicket).set({ status: action === 'ticket.resolved' ? 'resolved' : 'open',
    resolvedByUserId: action === 'ticket.resolved' && context.actor.kind === 'user' ? context.actor.userId : null,
    resolvedAt: action === 'ticket.resolved' ? sql`clock_timestamp()` : null, revision: expectedRevision + 1,
    updatedAt: sql`clock_timestamp()` }).where(eq(generalSupportTicket.id, context.ticket.id));
  const event = await saveEvent(context, requestId, action, { revision: expectedRevision + 1 });
  if (action === 'ticket.resolved') {
    await closePendingClaims(context);
    await notify?.(context, { kind: 'resolved', eventId: event.id, ticket: context.ticket });
  }
  return actionReceipt(event);
}
type Claim = typeof generalSupportClaimRequest.$inferSelect;
const claim = generalSupportClaimRequest;

function claimReceipt(row: Claim) {
  return { claimId: row.id, ticketId: row.ticketId, state: row.state };
}

function claimRequestReceipt(claimId: string, ticketId: string) {
  return { claimId, ticketId, initialState: 'pending' as const };
}

async function findClaimDecision(context: TicketContext, actorUserId: string, requestId: string) {
  const [row] = await context.transaction.select({ id: claim.id }).from(claim).where(and(
    eq(claim.ticketId, context.ticket.id), eq(claim.decidedByUserId, actorUserId), eq(claim.decisionRequestId, requestId),
  ));
  return row;
}

async function closePendingClaims(context: TicketContext, assignedUserId?: string) {
  const close = context.transaction.update(claim).set({ state: 'superseded', decidedAt: sql`clock_timestamp()` })
    .where(and(eq(claim.ticketId, context.ticket.id), eq(claim.state, 'pending')));
  if (!staffNoticesEnabled()) { await close; return; }
  const superseded = await close.returning();
  for (const row of superseded) {
    if (row.requesterUserId !== assignedUserId) await recordClaimOutcome(context, { ...row, state: 'superseded' });
  }
}

async function assignCurrentTicket(context: TicketContext, targetUserId: string,
  target: { role: 'admin' | 'staff'; revision: number; membershipRevision: number }, requestId: string,
) {
  const next = context.ticket.revision + 1;
  await context.assertAccess();
  await context.transaction.update(generalSupportTicket).set({
    assigneeUserId: targetUserId, assigneeRole: target.role, assigneeStaffRevision: target.revision,
    assigneeMembershipRevision: target.membershipRevision, revision: next, updatedAt: sql`clock_timestamp()`,
  }).where(eq(generalSupportTicket.id, context.ticket.id));
  return saveEvent(context, requestId, 'ticket.assigned', {
    revision: next, targetStaffUserId: targetUserId, targetStaffRevision: target.revision,
    targetMembershipRevision: target.membershipRevision,
  });
}

function staffPage(value: unknown) {
  const input = inputObject(value, ['afterUserId', 'limit']), limit = input.limit ?? 25;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) invalidInput();
  return { after: input.afterUserId === undefined ? undefined : accountId(input.afterUserId), limit };
}

/** All public account results are bound to the actual native viewer inside their
 * transaction. Guest consumers use the separate ticket-proof API contract. */
export function createGeneralSupportServices(options: { guestProof?: GuestTicketProofProvider; notifications?: GeneralSupportNotificationWriter } = {}) {
  const guestProof = options.guestProof;
  const notify = options.notifications ?? enqueueGeneralSupportNotice;
  return {
    listStaffNotices: listGeneralSupportStaffNotices,
    async createTicket(headers: Headers, value: unknown) {
      const input = inputObject(value, ['subject', 'body', 'requestId', 'expectedViewerUserId', 'category']);
      const locale = supportRequestLocale(headers), { subject, body } = ticketCreationFields(input, locale), requestId = uuid(input.requestId);
      return withAccount(headers, { creation: true, expectedViewerUserId: viewer(input) }, async context => {
        const [ticket] = await context.transaction.select().from(generalSupportTicket).where(and(
          eq(generalSupportTicket.requesterUserId, context.actor.userId), eq(generalSupportTicket.creationRequestId, requestId))).for('update');
        return ticket ? creationReceipt({ ...context, ticket }, subject, body, requestId)
          : insertTicket(context, { requesterUserId: context.actor.userId }, subject, body, requestId, notify, locale);
      });
    },
    async createGuestTicket(headers: Headers, value: unknown, issue?: 'lostAuthenticator') {
      const input = inputObject(value, ['subject', 'body', 'requestId', 'category']);
      const locale = supportRequestLocale(headers), { subject, body, category } = ticketCreationFields(input, locale, issue === 'lostAuthenticator'), clientId = uuid(input.requestId);
      if (issue === 'lostAuthenticator' && category !== null && category !== 'lostAuthenticator') invalidInput();
      // Mark only the server-validated recovery issue. Normal ticket requests
      // are always UUIDv4, including older tickets with an identical subject.
      const requestId = issue === 'lostAuthenticator' ? clientId.slice(0, 14) + '8' + clientId.slice(15) : clientId;
      return withGuest(headers, guestProof, undefined, { write: true, creation: true }, context => context.ticket
        ? creationReceipt({ ...context, ticket: context.ticket }, subject, body, requestId)
        : insertTicket(context, { id: context.ticketId, requesterGuestId: context.guestId }, subject, body, requestId, notify, locale));
    },
    async listOwnTickets(headers: Headers, value: unknown) {
      const input = pageInput(value);
      return withAccount(headers, {}, async context => {
        const scope = eq(generalSupportTicket.requesterUserId, context.actor.userId);
        if (input.afterId && !(await context.transaction.select({ id: generalSupportTicket.id }).from(generalSupportTicket)
          .where(and(scope, eq(generalSupportTicket.id, input.afterId))))[0]) accessDenied();
        const rows = await context.transaction.select().from(generalSupportTicket).where(and(scope,
          input.afterId ? sql`(${generalSupportTicket.createdAt},${generalSupportTicket.id}) >
            (SELECT created_at,id FROM general_support_ticket WHERE id=${input.afterId})` : undefined))
          .orderBy(asc(generalSupportTicket.createdAt), asc(generalSupportTicket.id)).limit(input.limit + 1);
        const tickets = await ticketDtos(context.transaction, rows.slice(0, input.limit));
        return { tickets, nextAfterId: rows.length > input.limit ? tickets.at(-1)!.id : null };
      });
    },
    async listStaffTickets(headers: Headers, value: unknown) {
      const filters = inputObject(value, ['afterId', 'limit', 'queue']);
      const input = pageInput({ afterId: filters.afterId, limit: filters.limit });
      const queue = filters.queue ?? 'all';
      if (queue !== 'all' && queue !== 'active' && queue !== 'available' && queue !== 'myWork' && queue !== 'myRequests' && queue !== 'needsApproval') invalidInput();
      return withStaffTicketRead(headers, async context => {
        const staff = context.authority;
        if ((queue === 'needsApproval' && staff.role !== 'admin') || (queue === 'myRequests' && staff.role !== 'staff')) accessDenied();
        await context.assertAccess();
        // A ticket can leave a queue between pages. Its ID remains a valid
        // cursor in the admitted General Support collection.
        if (input.afterId && !(await context.transaction.select({ id: generalSupportTicket.id }).from(generalSupportTicket)
          .where(eq(generalSupportTicket.id, input.afterId)))[0]) accessDenied();
        const available = and(eq(generalSupportTicket.status, 'open'), isNull(generalSupportTicket.assigneeUserId));
        const pending = and(eq(claim.ticketId, generalSupportTicket.id), eq(claim.state, 'pending'));
        const scope = {
          all: undefined,
          active: eq(generalSupportTicket.status, 'open'),
          available,
          myWork: and(eq(generalSupportTicket.status, 'open'), eq(generalSupportTicket.assigneeUserId, context.binding.userId),
            eq(generalSupportTicket.assigneeStaffRevision, staff.revision), eq(generalSupportTicket.assigneeMembershipRevision, staff.membershipRevision)),
          myRequests: and(available, sql`EXISTS (SELECT 1 FROM ${claim} WHERE ${pending}
            AND ${claim.requesterUserId} = ${context.binding.userId} AND ${claim.staffRevision} = ${staff.revision}
            AND ${claim.membershipRevision} = ${staff.membershipRevision})`),
          needsApproval: and(available, sql`EXISTS (SELECT 1 FROM ${claim}
            JOIN ${generalSupportStaffAccess} ON ${generalSupportStaffAccess.userId} = ${claim.requesterUserId}
            JOIN ${workspaceMembership} ON ${workspaceMembership.userId} = ${claim.requesterUserId}
            WHERE ${pending} AND ${generalSupportStaffAccess.status} = 'active'
              AND ${generalSupportStaffAccess.revision} = ${claim.staffRevision}
              AND ${generalSupportStaffAccess.membershipRevision} = ${claim.membershipRevision}
              AND ${workspaceMembership.revision} = ${claim.membershipRevision}
              AND ${workspaceMembership.state} = 'active' AND ${workspaceMembership.role} = 'staff')`),
        }[queue];
        const rows = await context.transaction.select().from(generalSupportTicket).where(and(scope, input.afterId
          ? sql`(${generalSupportTicket.createdAt},${generalSupportTicket.id}) >
            (SELECT created_at,id FROM general_support_ticket WHERE id=${input.afterId})` : undefined))
          .orderBy(asc(generalSupportTicket.createdAt), asc(generalSupportTicket.id)).limit(input.limit + 1);
        const tickets = await ticketDtos(context.transaction, rows.slice(0, input.limit));
        return { staff, tickets, nextAfterId: rows.length > input.limit ? tickets.at(-1)!.id : null };
      });
    },
    async listAssignableStaff(headers: Headers, value: unknown) {
      const input = staffPage(value);
      return withAccount(headers, { mode: 'admin' }, async context => {
        const candidates = await context.transaction.select({ membership: workspaceMembership, approval: generalSupportStaffAccess, fullName: user.name })
          .from(workspaceMembership).innerJoin(user, eq(user.id, workspaceMembership.userId))
          .leftJoin(generalSupportStaffAccess, eq(generalSupportStaffAccess.userId, workspaceMembership.userId))
          .where(and(eq(workspaceMembership.state, 'active'), input.after ? gt(workspaceMembership.userId, input.after) : undefined,
            or(eq(workspaceMembership.role, 'admin'), and(eq(generalSupportStaffAccess.status, 'active'),
              eq(generalSupportStaffAccess.membershipRevision, workspaceMembership.revision)))))
          .orderBy(asc(workspaceMembership.userId)).limit(input.limit + 1);
        const staff = [];
        for (const row of candidates.slice(0, input.limit)) {
          const authority = await generalSupportAuthority(context.transaction, row.membership, row.approval ?? undefined);
          if (authority) staff.push({ userId: row.membership.userId, fullName: displayName(row.fullName),
            role: authority.role, staffRevision: authority.revision, membershipRevision: authority.membershipRevision });
        }
        return { staff, nextAfterUserId: candidates.length > input.limit ? candidates[input.limit - 1].membership.userId : null };
      });
    },
    async readTicket(headers: Headers, value: unknown) {
      const input = inputObject(value, ['ticketId', 'after', 'limit']), ticketId = uuid(input.ticketId), page = messagePage(input);
      return withRequesterTicket(headers, ticketId, { write: false }, async context => {
        const { ticket, messages, nextAfter } = await ticketMessagePage(context.transaction, ticketId, page.after, page.limit);
        return { ticket, messages, nextAfter,
          permissions: { requester: true, staffRevision: null, membershipRevision: null, assign: false, resolve: false } };
      });
    },
    async readStaffTicket(headers: Headers, value: unknown) {
      const input = inputObject(value, ['ticketId', 'after', 'limit']), ticketId = uuid(input.ticketId), page = messagePage(input);
      return withStaffTicketRead(headers, async context => {
        const staff = context.authority;
        const permissions = (ticket: Ticket) => ({ requester: false, staffRevision: staff.revision,
          membershipRevision: staff.membershipRevision, assign: staff.role === 'admin', resolve: staff.role === 'admin'
            || (ticket.assigneeUserId === context.binding.userId && ticket.assigneeStaffRevision === staff.revision
              && ticket.assigneeMembershipRevision === staff.membershipRevision) });
        if (input.after === undefined) {
          const [ticket] = await context.transaction.select({ id: generalSupportTicket.id }).from(generalSupportTicket)
            .where(eq(generalSupportTicket.id, ticketId)).for('share');
          if (!ticket) accessDenied();
        }
        await context.assertAccess();
        const { ticketSnapshot, ...result } = await ticketMessagePage(context.transaction, ticketId, page.after, page.limit);
        return { ...result, permissions: permissions(ticketSnapshot) };
      });
    },
    async readGuestTicket(headers: Headers, value: unknown) {
      const input = inputObject(value, ['ticketId', 'after', 'limit']), ticketId = uuid(input.ticketId), page = messagePage(input);
      return withGuest(headers, guestProof, ticketId, { write: false }, context =>
        readGuestTicketPage({ transaction: context.transaction, ticket: context.ticket! }, page));
    },
    async replyAsRequester(headers: Headers, value: unknown) {
      const input = requesterInput(value);
      return withRequesterTicket(headers, input.ticketId, { write: true, expectedViewerUserId: input.expectedViewerUserId }, context =>
        appendReply(context, input.body, input.requestId, 'requester'));
    },
    async replyAsGuest(headers: Headers, value: unknown) {
      const input = requesterInput(value, true);
      return withGuest(headers, guestProof, input.ticketId, { write: true }, context =>
        appendReply({ ...context, ticket: context.ticket! }, input.body, input.requestId, 'guest'));
    },
    async replyAsStaff(headers: Headers, value: unknown) {
      const input = inputObject(value, ['ticketId', 'requestId', 'body', 'staffRevision', 'membershipRevision', 'expectedViewerUserId']);
      const ticketId = uuid(input.ticketId), requestId = uuid(input.requestId), body = boundedText(input.body, 32768), version = staffVersion(input);
      return withAccountTicket(headers, ticketId, { write: true, mode: 'staff', expectedViewerUserId: viewer(input) }, async context => {
        const staff = requireStaff(context, version.staffRevision, version.membershipRevision);
        return appendReply(context, body, requestId, staff.role, notify);
      });
    },
    async listTicketClaims(headers: Headers, value: unknown) {
      const input = inputObject(value, ['ticketId', 'afterId', 'limit', 'pendingOnly']);
      const ticketId = uuid(input.ticketId), { afterId, limit } = pageInput({ afterId: input.afterId, limit: input.limit });
      if (input.pendingOnly !== undefined && typeof input.pendingOnly !== 'boolean') invalidInput();
      return withStaffTicketRead(headers, async context => {
        const { authority, binding, transaction } = context;
        const [ticket] = await transaction.select({ status: generalSupportTicket.status, assigneeUserId: generalSupportTicket.assigneeUserId })
          .from(generalSupportTicket).where(eq(generalSupportTicket.id, ticketId)).for('share');
        if (!ticket) accessDenied();
        await context.assertAccess();
        const scope = and(eq(claim.ticketId, ticketId), authority.role === 'admin' ? undefined : and(
            eq(claim.requesterUserId, binding.userId), eq(claim.staffRevision, authority.revision),
            eq(claim.membershipRevision, authority.membershipRevision),
          ));
        if (afterId && !(await transaction.select({ id: claim.id }).from(claim)
          .where(and(scope, eq(claim.id, afterId))))[0]) accessDenied();
        const rows = await transaction.select().from(claim)
          .where(and(scope, input.pendingOnly === true ? eq(claim.state, 'pending') : undefined,
            afterId ? sql`(${claim.createdAt},${claim.id}) <
              (SELECT created_at,id FROM general_support_claim_request WHERE id=${afterId})` : undefined))
          .orderBy(desc(claim.createdAt), desc(claim.id)).limit(limit + 1);
        const page = rows.slice(0, limit);
        const people = authority.role === 'admin' ? await names(transaction, page.map(row => row.requesterUserId)) : null;
        const pendingUsers = people ? page.filter(row => row.state === 'pending').map(row => row.requesterUserId) : [];
        const eligible = pendingUsers.length ? await transaction.select({ userId: generalSupportStaffAccess.userId,
          staffRevision: generalSupportStaffAccess.revision, membershipRevision: workspaceMembership.revision })
          .from(generalSupportStaffAccess).innerJoin(workspaceMembership, and(
            eq(workspaceMembership.userId, generalSupportStaffAccess.userId), eq(workspaceMembership.state, 'active'),
            eq(workspaceMembership.role, 'staff'), eq(workspaceMembership.revision, generalSupportStaffAccess.membershipRevision),
          )).where(and(inArray(generalSupportStaffAccess.userId, pendingUsers), eq(generalSupportStaffAccess.status, 'active'))) : [];
        const grants = new Map(eligible.map(grant => [grant.userId, grant]));
        return { claims: page.map(row => {
          const grant = grants.get(row.requesterUserId);
          return { ...claimReceipt(row), requestedAt: row.createdAt.toISOString(),
            ...(people ? { requester: { userId: row.requesterUserId, fullName: people.get(row.requesterUserId) ?? null },
              eligibleToApprove: row.state === 'pending' && ticket.status === 'open' && ticket.assigneeUserId === null
                && grant?.staffRevision === row.staffRevision && grant.membershipRevision === row.membershipRevision,
            } : {}),
          };
        }), nextAfterId: rows.length > limit ? page.at(-1)!.id : null };
      });
    },
    async requestClaim(headers: Headers, value: unknown) {
      const { ticketId, requestId, expectedRevision, expectedViewerUserId, staffRevision, membershipRevision } = transitionInput(value, true);
      return withAccountTicket(headers, ticketId, { write: true, mode: 'staff', expectedViewerUserId }, async context => {
        const staff = requireStaff(context, staffRevision, membershipRevision);
        if (staff.role !== 'staff') accessDenied();
        const own = and(eq(claim.ticketId, ticketId), eq(claim.requesterUserId, context.actor.userId));
        const [previous] = await context.transaction.select().from(claim).where(and(own, eq(claim.requestId, requestId)));
        if (previous) {
          if (previous.staffRevision !== staff.revision || previous.membershipRevision !== staff.membershipRevision) accessDenied();
          if (previous.requestedTicketRevision !== expectedRevision) changed('REQUEST_KEY_REUSED');
          return claimRequestReceipt(previous.id, ticketId);
        }
        requireExpectedRevision(context.ticket, expectedRevision);
        if (context.ticket.status !== 'open' || context.ticket.assigneeUserId !== null) changed();
        const [pending] = await context.transaction.select().from(claim).where(and(own, eq(claim.state, 'pending')));
        if (pending) {
          if (pending.staffRevision === staff.revision && pending.membershipRevision === staff.membershipRevision) changed();
          await context.transaction.update(claim).set({ state: 'superseded', decidedAt: sql`clock_timestamp()` })
            .where(eq(claim.id, pending.id));
        }
        // Drizzle's generated INSERT names every column, including decision
        // columns. Name the request columns explicitly to keep the grant narrow.
        const inserted = await context.transaction.execute<{ id: string }>(sql`
          INSERT INTO general_support_claim_request(ticket_id, requester_user_id, staff_revision, membership_revision,
            requested_ticket_revision, request_id, request_session_id)
          VALUES(${ticketId}, ${context.actor.userId}, ${staff.revision}, ${staff.membershipRevision}, ${expectedRevision},
            ${requestId}, ${context.actor.sessionId})
          RETURNING id`);
        await recordClaimRequested(context, inserted.rows[0].id);
        return claimRequestReceipt(inserted.rows[0].id, ticketId);
      });
    },
    async claimForSelf(headers: Headers, value: unknown) {
      const { ticketId, requestId, expectedRevision, expectedViewerUserId, staffRevision, membershipRevision } = transitionInput(value, true);
      return withAccountTicket(headers, ticketId, { write: true, mode: 'admin', expectedViewerUserId }, async context => {
        const staff = requireStaff(context, staffRevision, membershipRevision);
        if (await findClaimDecision(context, context.actor.userId, requestId)) changed('REQUEST_KEY_REUSED');
        const previous = await previousEvent(context, requestId, 'ticket.assigned');
        if (previous) {
          if (previous.targetStaffUserId !== context.actor.userId || previous.previousRevision !== expectedRevision
            || previous.targetStaffRevision !== staff.revision || previous.targetMembershipRevision !== staff.membershipRevision) changed('REQUEST_KEY_REUSED');
          return actionReceipt(previous);
        }
        requireExpectedRevision(context.ticket, expectedRevision);
        if (context.ticket.status !== 'open' || context.ticket.assigneeUserId !== null) changed();
        const event = await assignCurrentTicket(context, context.actor.userId, staff, requestId);
        await closePendingClaims(context);
        return actionReceipt(event);
      });
    },
    async decideClaim(headers: Headers, value: unknown) {
      const input = inputObject(value, ['ticketId', 'claimId', 'requestId', 'expectedRevision', 'expectedViewerUserId',
        'staffRevision', 'membershipRevision', 'targetUserId', 'decision']);
      const ticketId = uuid(input.ticketId), claimId = uuid(input.claimId), requestId = uuid(input.requestId);
      const expectedRevision = revision(input.expectedRevision), targetUserId = accountId(input.targetUserId);
      const version = staffVersion(input), decision = input.decision;
      if (decision !== 'approved' && decision !== 'declined') invalidInput();
      return withAccountTicket(headers, ticketId, {
        write: true, mode: 'admin', expectedViewerUserId: viewer(input), targetStaffUserId: targetUserId,
      }, async context => {
        requireStaff(context, version.staffRevision, version.membershipRevision);
        const [row] = await context.transaction.select().from(claim)
          .where(and(eq(claim.ticketId, ticketId), eq(claim.id, claimId), eq(claim.requesterUserId, targetUserId)));
        if (!row) accessDenied();
        const previous = await findClaimDecision(context, context.actor.userId, requestId);
        if (previous) {
          if (previous.id !== claimId || row.state !== decision || row.decisionTicketRevision !== expectedRevision) changed('REQUEST_KEY_REUSED');
          return claimReceipt(row);
        }
        const [interveningEvent] = await context.transaction.select({ id: generalSupportEvent.id }).from(generalSupportEvent)
          .where(and(eq(generalSupportEvent.ticketId, ticketId), eventActor(context.actor), eq(generalSupportEvent.requestId, requestId)));
        if (interveningEvent) changed('REQUEST_KEY_REUSED');
        requireExpectedRevision(context.ticket, expectedRevision);
        if (row.state !== 'pending' || context.ticket.status !== 'open' || context.ticket.assigneeUserId !== null) changed();
        if (decision === 'approved') {
          const target = context.authorities.get(targetUserId);
          if (!target || target.role !== 'staff' || target.revision !== row.staffRevision
            || target.membershipRevision !== row.membershipRevision) changed();
          await assignCurrentTicket(context, targetUserId, target, requestId);
        }
        const [decided] = await context.transaction.update(claim).set({
          state: decision, decidedByUserId: context.actor.userId, decisionSessionId: context.actor.sessionId,
          decisionRequestId: requestId, decisionTicketRevision: expectedRevision, decidedAt: sql`clock_timestamp()`,
        }).where(eq(claim.id, claimId)).returning();
        await recordClaimOutcome(context, { ...decided, state: decision });
        if (decision === 'approved') await closePendingClaims(context);
        return claimReceipt(decided);
      });
    },
    async assignTicket(headers: Headers, value: unknown) {
      const input = inputObject(value, ['ticketId', 'requestId', 'expectedRevision', 'staffRevision', 'membershipRevision',
        'targetUserId', 'targetStaffRevision', 'targetMembershipRevision', 'expectedViewerUserId']);
      const ticketId = uuid(input.ticketId), requestId = uuid(input.requestId), expectedRevision = revision(input.expectedRevision), version = staffVersion(input);
      const targetUserId = accountId(input.targetUserId), targetStaffRevision = revision(input.targetStaffRevision), targetMembershipRevision = revision(input.targetMembershipRevision);
      return withAccountTicket(headers, ticketId, { write: true, mode: 'admin', targetStaffUserId: targetUserId, expectedViewerUserId: viewer(input) }, async context => {
        requireStaff(context, version.staffRevision, version.membershipRevision);
        const target = context.authorities.get(targetUserId);
        if (!target || target.revision !== targetStaffRevision || target.membershipRevision !== targetMembershipRevision) accessDenied();
        if (await findClaimDecision(context, context.actor.userId, requestId)) changed('REQUEST_KEY_REUSED');
        const previous = await previousEvent(context, requestId, 'ticket.assigned');
        if (previous) {
          if (previous.previousRevision !== expectedRevision || previous.targetStaffUserId !== targetUserId
            || previous.targetStaffRevision !== targetStaffRevision || previous.targetMembershipRevision !== targetMembershipRevision) changed('REQUEST_KEY_REUSED');
          return actionReceipt(previous);
        }
        requireExpectedRevision(context.ticket, expectedRevision);
        const event = await assignCurrentTicket(context, targetUserId, target, requestId);
        await closePendingClaims(context, targetUserId);
        await recordStaffAssignment(context, event.id, { ...target, userId: targetUserId });
        return actionReceipt(event);
      });
    },
    async resolveTicket(headers: Headers, value: unknown) {
      const input = transitionInput(value, true);
      return withAccountTicket(headers, input.ticketId, { write: true, mode: 'staff', expectedViewerUserId: input.expectedViewerUserId }, async context => {
        const staff = requireStaff(context, input.staffRevision, input.membershipRevision);
        if (staff.role !== 'admin' && (context.ticket.assigneeUserId !== context.actor.userId
          || context.ticket.assigneeStaffRevision !== staff.revision || context.ticket.assigneeMembershipRevision !== staff.membershipRevision)) accessDenied();
        return transition(context, input.requestId, input.expectedRevision, 'ticket.resolved', notify);
      });
    },
    async reopenTicket(headers: Headers, value: unknown) {
      const input = transitionInput(value, false);
      return withAccountTicket(headers, input.ticketId, { write: true, expectedViewerUserId: input.expectedViewerUserId }, async context => {
        requireRequester(context); return transition(context, input.requestId, input.expectedRevision, 'ticket.reopened');
      });
    },
    async reopenGuestTicket(headers: Headers, value: unknown) {
      const input = transitionInput(value, false, true);
      return withGuest(headers, guestProof, input.ticketId, { write: true }, context =>
        transition({ ...context, ticket: context.ticket! }, input.requestId, input.expectedRevision, 'ticket.reopened'));
    },
    async listAccess(headers: Headers, value: unknown) {
      const input = staffPage(value);
      return withAccount(headers, { mode: 'admin' }, async context => {
        const staff = requireStaff(context);
        const rows = await context.transaction.select({ userId: workspaceMembership.userId, fullName: user.name,
          membershipRevision: workspaceMembership.revision, approval: generalSupportStaffAccess }).from(workspaceMembership)
          .innerJoin(user, eq(user.id, workspaceMembership.userId))
          .leftJoin(generalSupportStaffAccess, eq(generalSupportStaffAccess.userId, workspaceMembership.userId))
          .where(and(eq(workspaceMembership.state, 'active'), eq(workspaceMembership.role, 'staff'),
            input.after ? gt(workspaceMembership.userId, input.after) : undefined)).orderBy(asc(workspaceMembership.userId)).limit(input.limit + 1);
        const members = rows.slice(0, input.limit).map(row => ({ userId: row.userId, fullName: displayName(row.fullName),
          role: 'staff' as const, membershipRevision: row.membershipRevision, accessRevision: row.approval?.revision ?? 0,
          approved: row.approval?.status === 'active' && row.approval.membershipRevision === row.membershipRevision }));
        return { staff, members, nextAfterUserId: rows.length > input.limit ? members.at(-1)!.userId : null };
      });
    },
    async setAccess(headers: Headers, value: unknown) {
      const input = inputObject(value, ['targetUserId', 'targetMembershipRevision', 'expectedRevision', 'approved',
        'requestId', 'expectedViewerUserId', 'staffRevision', 'membershipRevision']);
      const targetUserId = accountId(input.targetUserId), targetMembershipRevision = revision(input.targetMembershipRevision);
      const requestId = uuid(input.requestId), version = staffVersion(input);
      if (typeof input.approved !== 'boolean' || typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision)
        || input.expectedRevision < 0 || input.expectedRevision >= 2147483647) invalidInput();
      const approved = input.approved, expectedRevision = input.expectedRevision, action = approved ? 'staff.approved' as const : 'staff.revoked' as const;
      return withAccount(headers, { mode: 'admin', writeEligibility: true, targetStaffUserId: targetUserId, expectedViewerUserId: viewer(input) }, async context => {
        requireStaff(context, version.staffRevision, version.membershipRevision);
        const membership = context.memberships.get(targetUserId);
        if (!membership || membership.state !== 'active' || membership.role !== 'staff' || membership.revision !== targetMembershipRevision) accessDenied();
        const [previous] = await context.transaction.select().from(generalSupportEvent).where(and(isNull(generalSupportEvent.ticketId),
          eq(generalSupportEvent.actorUserId, context.actor.userId), eq(generalSupportEvent.requestId, requestId)));
        const receipt = (event: Event) => ({ targetUserId, approved, revision: event.revision, membershipRevision: targetMembershipRevision,
          eventId: event.id, action, occurredAt: event.createdAt.toISOString() });
        if (previous) {
          if (previous.action !== action || previous.targetStaffUserId !== targetUserId || previous.previousRevision !== expectedRevision
            || previous.targetMembershipRevision !== targetMembershipRevision) changed('REQUEST_KEY_REUSED');
          return receipt(previous);
        }
        const current = context.staff.get(targetUserId);
        if ((current?.revision ?? 0) !== expectedRevision || (!approved && !current)) changed();
        await context.assertAccess();
        const next = expectedRevision + 1;
        // Deliberately name only the columns granted to the normal web role.
        await context.transaction.execute(sql`INSERT INTO general_support_staff_access(user_id,status,membership_revision,revision)
          VALUES(${targetUserId},${approved ? 'active' : 'suspended'},${targetMembershipRevision},${next})
          ON CONFLICT(user_id) DO UPDATE SET status=EXCLUDED.status,membership_revision=EXCLUDED.membership_revision,
            revision=EXCLUDED.revision,updated_at=clock_timestamp()`);
        const [event] = await context.transaction.insert(generalSupportEvent).values({ ...actorFields(context.actor), requestId, action,
          previousRevision: expectedRevision, revision: next, targetStaffUserId: targetUserId,
          targetStaffRevision: next, targetMembershipRevision }).returning();
        return receipt(event);
      });
    },
  };
}

export type GeneralSupportServices = ReturnType<typeof createGeneralSupportServices>;
