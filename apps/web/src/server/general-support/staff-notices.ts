import 'server-only';

import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { canonicalEmail } from '@jambo-finance/mail/config';
import { enqueueGeneralSupportStaffNotice, enqueueSupportQueueNotice, fromDrizzle } from '@jambo-finance/mail/queue';
import { session, user } from '../../database/authentication';
import { generalSupportClaimRequest as claim } from '../../database/general-support-claims';
import { generalSupportStaffNotice as notice } from '../../database/general-support-staff-notices';
import { generalSupportEvent as event, generalSupportMessage as message, generalSupportStaffAccess as approval,
  generalSupportTicket as ticket } from '../../database/general-support';
import { staffPushSubscription } from '../../database/staff-push-subscriptions';
import { workspaceMembership as membership } from '../../database/staff-workspace';
import { hasRetainedFounderEvidence } from '../staff-session/founder-evidence';
import type { OperationContext, StaffAuthority, SupportTransaction, TicketContext } from './contracts';
import { generalSupportMailOrigin } from './mail-origin';
import { readStaffPushPublicKey } from './staff-push-config';
import { requireStaff, withAccount } from './transactions';
import { accessDenied, pageInput } from './validation';

type Recipient = StaffAuthority & { userId: string };
type NoticeInput = Pick<typeof notice.$inferInsert, 'ticketId' | 'kind' | 'sourceId' | 'claimId'>;
type Claim = typeof claim.$inferSelect;

export function staffNoticesEnabled() {
  return process.env.GENERAL_SUPPORT_STAFF_NOTICES_ENABLED === 'true';
}

export async function enqueueNewTicketMailboxNotice(context: OperationContext, ticketId: string,
  eventId: string, locale: 'en' | 'sw',
) {
  if (process.env.GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED !== 'true') return;
  await enqueueSupportQueueNotice(fromDrizzle(context.transaction, sql), {
    deliveryId: randomUUID(), ticketId, eventId, locale, origin: generalSupportMailOrigin(),
  });
}

function verifiedAddress(value: string | null): string | null {
  try { return value === null ? null : canonicalEmail(value); } catch { return null; }
}

/** Queue rows and the visible notice commit with the ticket change. The worker
 * rechecks each recipient, including tickets that change while delivery waits. */
async function recordNotices(transaction: SupportTransaction, input: NoticeInput, recipients: Recipient[]) {
  if (recipients.length === 0) return;
  const inserted = await transaction.insert(notice).values(recipients.map(recipient => ({
    ...input, recipientUserId: recipient.userId, recipientRole: recipient.role,
    staffRevision: recipient.revision, membershipRevision: recipient.membershipRevision,
  }))).onConflictDoNothing({ target: [notice.kind, notice.sourceId, notice.recipientUserId] }).returning({
    id: notice.id, userId: notice.recipientUserId, membershipRevision: notice.membershipRevision,
  });
  if (!inserted.length || process.env.STAFF_NOTICE_DELIVERY_ENABLED !== 'true') return;

  const ids = inserted.map(row => row.userId);
  const contacts = await transaction.select({ id: user.id, email: user.email, role: membership.role,
    membershipRevision: membership.revision, approvalRevision: approval.revision,
  }).from(user).innerJoin(membership, eq(membership.userId, user.id)).leftJoin(approval, and(eq(approval.userId, user.id),
    eq(approval.status, 'active'), eq(approval.membershipRevision, membership.revision)))
    .where(and(inArray(user.id, ids), eq(user.emailVerified, true), eq(membership.state, 'active')));
  const byId = new Map(contacts.map(contact => [contact.id, contact]));
  const authorityById = new Map(recipients.map(recipient => [recipient.userId, recipient]));
  const subscriptions = readStaffPushPublicKey() ? await transaction.select({ id: staffPushSubscription.id,
    userId: staffPushSubscription.userId, membershipRevision: staffPushSubscription.membershipRevision,
    locale: staffPushSubscription.locale,
  }).from(staffPushSubscription).innerJoin(session, and(eq(session.id, staffPushSubscription.sessionId),
    eq(session.userId, staffPushSubscription.userId), gt(session.expiresAt, sql`clock_timestamp()`)))
    .where(or(...inserted.map(row => and(eq(staffPushSubscription.userId, row.userId),
      eq(staffPushSubscription.membershipRevision, row.membershipRevision)))))
    .orderBy(desc(staffPushSubscription.createdAt), desc(staffPushSubscription.id)) : [];
  const db = fromDrizzle(transaction, sql);
  for (const row of inserted) {
    const contact = byId.get(row.userId), recipient = authorityById.get(row.userId)!;
    if (!contact || contact.role !== recipient.role || contact.membershipRevision !== recipient.membershipRevision
      || (contact.role === 'staff' && contact.approvalRevision !== recipient.revision)) continue;
    const recipientEmail = verifiedAddress(contact.email);
    const devices = subscriptions.filter(device => device.userId === row.userId && device.membershipRevision === row.membershipRevision)
      .slice(0, 8).map(({ id, locale }) => ({ id, locale }));
    if (recipientEmail || devices.length) await enqueueGeneralSupportStaffNotice(db, {
      noticeId: row.id, recipientEmail, locale: 'en', subscriptions: devices,
    });
  }
}

export async function recordClaimRequested(context: TicketContext, claimId: string) {
  if (!staffNoticesEnabled()) return;
  const admins = await context.transaction.select({ userId: membership.userId, revision: membership.revision })
    .from(membership).innerJoin(user, eq(user.id, membership.userId))
    .where(and(eq(membership.role, 'admin'), eq(membership.state, 'active'), eq(user.emailVerified, true)));
  const recipients: Recipient[] = [];
  for (const admin of admins) {
    if (await hasRetainedFounderEvidence(context.transaction, admin.userId)) {
      recipients.push({ ...admin, role: 'admin', membershipRevision: admin.revision });
    }
  }
  await recordNotices(context.transaction, { ticketId: context.ticket.id, kind: 'claim-requested', claimId, sourceId: claimId }, recipients);
}

export function recordClaimOutcome(context: TicketContext, row: Claim & { state: 'approved' | 'declined' | 'superseded' }) {
  if (!staffNoticesEnabled()) return;
  return recordNotices(context.transaction, { ticketId: context.ticket.id, kind: `claim-${row.state}`,
    claimId: row.id, sourceId: row.id }, [{ userId: row.requesterUserId, role: 'staff',
    revision: row.staffRevision, membershipRevision: row.membershipRevision }]);
}

export function recordStaffAssignment(context: TicketContext, sourceId: string, recipient: Recipient) {
  if (!staffNoticesEnabled() || context.ticket.status !== 'open'
    || (context.actor.kind === 'user' && context.actor.userId === recipient.userId)) return;
  return recordNotices(context.transaction, { ticketId: context.ticket.id, kind: 'assigned', sourceId }, [recipient]);
}

export function recordAssignedRequesterReply(context: TicketContext, sourceId: string) {
  const { assigneeUserId, assigneeRole, assigneeStaffRevision, assigneeMembershipRevision, status } = context.ticket;
  if (!staffNoticesEnabled() || status !== 'open' || !assigneeUserId || !assigneeRole || !assigneeStaffRevision
    || !assigneeMembershipRevision || (context.actor.kind === 'user' && context.actor.userId === assigneeUserId)) return;
  return recordNotices(context.transaction, { ticketId: context.ticket.id, kind: 'requester-reply', sourceId }, [{
    userId: assigneeUserId, role: assigneeRole, revision: assigneeStaffRevision, membershipRevision: assigneeMembershipRevision,
  }]);
}

export function listGeneralSupportStaffNotices(headers: Headers, value: unknown) {
  const { afterId, limit } = pageInput(value);
  return withAccount(headers, { mode: 'staff' }, async context => {
    if (!staffNoticesEnabled()) return { notices: [], nextAfterId: null };
    const staff = requireStaff(context);
    const viewerScope = and(eq(notice.recipientUserId, context.actor.userId), eq(notice.recipientRole, staff.role),
      eq(notice.staffRevision, staff.revision), eq(notice.membershipRevision, staff.membershipRevision));
    if (afterId && !(await context.transaction.select({ id: notice.id }).from(notice)
      .where(and(viewerScope, eq(notice.id, afterId))))[0]) accessDenied();

    const current = sql`(
      (${notice.kind} IN ('claim-approved','claim-declined','claim-superseded') AND EXISTS (
        SELECT 1 FROM ${claim} WHERE ${claim.id} = ${notice.claimId} AND ${claim.ticketId} = ${ticket.id}
          AND ${claim.requesterUserId} = ${notice.recipientUserId} AND ${claim.staffRevision} = ${notice.staffRevision}
          AND ${claim.membershipRevision} = ${notice.membershipRevision} AND ${claim.state} = substring(${notice.kind} FROM 7)))
      OR (${notice.kind} = 'claim-requested' AND ${ticket.status} = 'open' AND ${ticket.assigneeUserId} IS NULL
        AND EXISTS (SELECT 1 FROM ${claim} JOIN ${approval} ON ${approval.userId} = ${claim.requesterUserId}
          JOIN ${membership} ON ${membership.userId} = ${claim.requesterUserId}
          WHERE ${claim.id} = ${notice.claimId} AND ${claim.ticketId} = ${ticket.id} AND ${claim.state} = 'pending'
          AND ${approval.status} = 'active' AND ${approval.revision} = ${claim.staffRevision}
          AND ${approval.membershipRevision} = ${claim.membershipRevision} AND ${membership.state} = 'active'
          AND ${membership.role} = 'staff' AND ${membership.revision} = ${claim.membershipRevision}))
      OR (${notice.kind} IN ('assigned','requester-reply') AND ${ticket.status} = 'open'
        AND ${ticket.assigneeUserId} = ${notice.recipientUserId} AND ${ticket.assigneeRole} = ${notice.recipientRole}
        AND ${ticket.assigneeStaffRevision} = ${notice.staffRevision} AND ${ticket.assigneeMembershipRevision} = ${notice.membershipRevision}
        AND EXISTS (SELECT 1 FROM ${event} WHERE ${event.id} = ${notice.sourceId} AND ${event.ticketId} = ${ticket.id}
          AND ((${notice.kind} = 'assigned' AND ${event.action} = 'ticket.assigned'
            AND ${event.targetStaffUserId} = ${notice.recipientUserId} AND ${event.targetStaffRevision} = ${notice.staffRevision}
            AND ${event.targetMembershipRevision} = ${notice.membershipRevision})
          OR (${notice.kind} = 'requester-reply' AND ${event.action} = 'message.created'
            AND ${ticket.requesterUserId} IS DISTINCT FROM ${notice.recipientUserId}
            AND EXISTS (SELECT 1 FROM ${message} WHERE ${message.id} = ${event.messageId} AND ${message.ticketId} = ${ticket.id}
              AND ${message.authorRole} IN ('requester','guest'))))
          AND NOT EXISTS (SELECT 1 FROM ${event} later_event WHERE later_event.ticket_id = ${ticket.id}
            AND later_event.action IN ('ticket.assigned','ticket.resolved') AND later_event.revision > ${event.revision})))
    )`;
    const rows = await context.transaction.select({ id: notice.id, ticketId: notice.ticketId, claimId: notice.claimId,
      kind: notice.kind, createdAt: notice.createdAt }).from(notice).innerJoin(ticket, eq(ticket.id, notice.ticketId))
      .where(and(viewerScope, current, afterId ? sql`(${notice.createdAt},${notice.id}) <
        (SELECT created_at,id FROM ${notice} WHERE id=${afterId})` : undefined))
      .orderBy(desc(notice.createdAt), desc(notice.id)).limit(limit + 1);
    const notices = rows.slice(0, limit).map(row => ({ ...row, createdAt: row.createdAt.toISOString() }));
    return { notices, nextAfterId: rows.length > limit ? notices.at(-1)!.id : null };
  });
}
