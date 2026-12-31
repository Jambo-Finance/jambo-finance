import 'server-only';

import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, or, sql } from 'drizzle-orm';
import { canonicalEmail } from '@jambo-finance/mail/config';
import { generalSupportQueueAddress, type MailLocale, type StaffNoticeDeliveryInput } from '@jambo-finance/mail/contracts';
import { armMailWorker, enqueueGeneralSupportStaffNotice, enqueueSupportQueueNotice, fromDrizzle } from '@jambo-finance/mail/queue';
import { session, user } from '../../database/authentication';
import { generalSupportClaimRequest as claim } from '../../database/general-support-claims';
import { generalSupportStaffNotice as notice } from '../../database/general-support-staff-notices';
import { generalSupportEvent as event, generalSupportMessage as message, generalSupportStaffAccess as approval,
  generalSupportTicket as ticket } from '../../database/general-support';
import { staffPushSubscription } from '../../database/staff-push-subscriptions';
import { workspaceMembership as membership } from '../../database/staff-workspace';
import { hasRetainedFounderEvidence } from '../staff-session/founder-evidence';
import type { OperationContext, StaffAuthority, SupportTransaction, TicketContext } from './contracts';
import { generalSupportMailOrigin, guestSupportWakeEnvironment } from './mail-origin';
import { readStaffPushPublicKey } from './staff-push-config';
import { withStaffTicketRead } from './transactions';
import { accessDenied, pageInput } from './validation';

type Recipient = StaffAuthority & { userId: string };
type NoticeInput = Pick<typeof notice.$inferInsert, 'ticketId' | 'kind' | 'sourceId' | 'claimId'>;
type Claim = typeof claim.$inferSelect;

async function armGeneralSupportMail(db: ReturnType<typeof fromDrizzle>) {
  const environment = guestSupportWakeEnvironment(process.env);
  if (environment !== process.env) await armMailWorker(db, environment);
}

export function staffNoticesEnabled() {
  return process.env.GENERAL_SUPPORT_STAFF_NOTICES_ENABLED === 'true';
}

export async function enqueueNewTicketMailboxNotice(context: OperationContext, ticketId: string,
  eventId: string, locale: 'en' | 'sw',
) {
  if (process.env.GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED !== 'true') return;
  const db = fromDrizzle(context.transaction, sql);
  await armGeneralSupportMail(db);
  await enqueueSupportQueueNotice(db, {
    deliveryId: randomUUID(), ticketId, eventId, locale, origin: generalSupportMailOrigin(),
  });
}

/** A requester reply has its own saved event. Only the existing approved
 * monitored mailbox may receive this alert when no person owns the ticket. */
export async function enqueueUnassignedRequesterReplyMailboxNotice(context: TicketContext, eventId: string) {
  if (process.env.GENERAL_SUPPORT_QUEUE_NOTICE_ENABLED !== 'true' || context.ticket.assigneeUserId !== null) return;
  if (verifiedAddress(context.ticket.requesterEmail) === generalSupportQueueAddress) return;
  const origin = generalSupportMailOrigin();
  const { rows: [preference] } = await context.transaction.execute<{ locale: MailLocale }>(sql`
    SELECT locale FROM general_support_notification_preference WHERE ticket_id=${context.ticket.id}`);
  const db = fromDrizzle(context.transaction, sql);
  await armGeneralSupportMail(db);
  await enqueueSupportQueueNotice(db, { deliveryId: randomUUID(), eventId, ticketId: context.ticket.id,
    locale: preference?.locale ?? 'en', origin });
}

function verifiedAddress(value: string | null): string | null {
  try { return value === null ? null : canonicalEmail(value); } catch { return null; }
}

/** Queue rows and the visible notice commit with the ticket change. The worker
 * rechecks each recipient, including tickets that change while delivery waits. */
async function recordNotices(transaction: SupportTransaction, input: NoticeInput, recipients: Recipient[], requesterEmail?: string) {
  if (recipients.length === 0) return;
  const insert = transaction.insert(notice).values(recipients.map(recipient => ({
    ...input, recipientUserId: recipient.userId, recipientRole: recipient.role,
    staffRevision: recipient.revision, membershipRevision: recipient.membershipRevision,
  }))).onConflictDoNothing({ target: [notice.kind, notice.sourceId, notice.recipientUserId] });
  if (process.env.STAFF_NOTICE_DELIVERY_ENABLED !== 'true') {
    await insert;
    return;
  }

  // Only newly inserted notice IDs can produce delivery intents. Contact and
  // subscription eligibility use the same statement snapshot.
  const inserted = transaction.$with('inserted_staff_notice').as(insert.returning({ id: notice.id,
    userId: notice.recipientUserId, role: notice.recipientRole, revision: notice.staffRevision,
    membershipRevision: notice.membershipRevision }));
  const push = readStaffPushPublicKey();
  const subscriptions = transaction.select({ id: staffPushSubscription.id, locale: staffPushSubscription.locale })
    .from(staffPushSubscription).innerJoin(session, and(eq(session.id, staffPushSubscription.sessionId),
    eq(session.userId, staffPushSubscription.userId), gt(session.expiresAt, sql`clock_timestamp()`)))
    .where(and(eq(staffPushSubscription.userId, inserted.userId),
      eq(staffPushSubscription.membershipRevision, inserted.membershipRevision)))
    .orderBy(desc(staffPushSubscription.createdAt), desc(staffPushSubscription.id)).limit(8).as('eligible_subscription');
  const query = transaction.with(inserted).select({ noticeId: inserted.id, email: user.email,
    subscriptionId: push ? subscriptions.id : sql<string | null>`null`,
    subscriptionLocale: push ? subscriptions.locale : sql<MailLocale | null>`null`,
  }).from(inserted).innerJoin(user, and(eq(user.id, inserted.userId), eq(user.emailVerified, true)))
    .innerJoin(membership, and(eq(membership.userId, inserted.userId), eq(membership.state, 'active'),
      eq(membership.role, inserted.role), eq(membership.revision, inserted.membershipRevision)))
    .leftJoin(approval, and(eq(approval.userId, inserted.userId), eq(approval.status, 'active'),
      eq(approval.membershipRevision, inserted.membershipRevision), eq(approval.revision, inserted.revision)))
    .where(or(eq(inserted.role, 'admin'), eq(approval.userId, inserted.userId)));
  const rows = await (push ? query.leftJoinLateral(subscriptions, sql`true`) : query);
  const deliveries = new Map<string, StaffNoticeDeliveryInput['subscriptions'][number][]>();
  const addresses = new Map<string, string | null>();
  for (const row of rows) {
    const address = verifiedAddress(row.email);
    if (requesterEmail && address === verifiedAddress(requesterEmail)) continue;
    addresses.set(row.noticeId, address);
    const devices = deliveries.get(row.noticeId) ?? [];
    if (row.subscriptionId && row.subscriptionLocale) devices.push({ id: row.subscriptionId, locale: row.subscriptionLocale });
    deliveries.set(row.noticeId, devices);
  }
  const db = fromDrizzle(transaction, sql);
  for (const [noticeId, subscriptions] of deliveries) {
    const recipientEmail = addresses.get(noticeId) ?? null;
    if (recipientEmail !== null || subscriptions.length) await armGeneralSupportMail(db);
    await enqueueGeneralSupportStaffNotice(db, { noticeId, recipientEmail, locale: 'en', subscriptions });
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
  const { assigneeUserId, assigneeRole, assigneeStaffRevision, assigneeMembershipRevision } = context.ticket;
  if (!staffNoticesEnabled() || !assigneeUserId || !assigneeRole || !assigneeStaffRevision
    || !assigneeMembershipRevision || (context.actor.kind === 'user' && context.actor.userId === assigneeUserId)) return;
  return recordNotices(context.transaction, { ticketId: context.ticket.id, kind: 'requester-reply', sourceId }, [{
    userId: assigneeUserId, role: assigneeRole, revision: assigneeStaffRevision, membershipRevision: assigneeMembershipRevision,
  }], context.ticket.requesterEmail);
}

export function listGeneralSupportStaffNotices(headers: Headers, value: unknown) {
  const { afterId, limit } = pageInput(value);
  return withStaffTicketRead(headers, async context => {
    if (!staffNoticesEnabled()) return { notices: [], nextAfterId: null };
    await context.assertAccess();
    const staff = context.authority;
    const viewerScope = and(eq(notice.recipientUserId, context.binding.userId), eq(notice.recipientRole, staff.role),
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
      OR (${notice.kind} IN ('assigned','requester-reply')
        AND (${notice.kind} = 'requester-reply' OR ${ticket.status} = 'open')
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
