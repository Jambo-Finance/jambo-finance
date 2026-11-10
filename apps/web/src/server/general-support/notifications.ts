import 'server-only';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { enqueueSupportNotice, fromDrizzle } from '@jambo-finance/mail/queue';
import { generalSupportNotificationPreference } from '../../database/general-support-notifications';
import { generalSupportMailOrigin } from './mail-origin';
import type { OperationContext, Ticket } from './contracts';

export type GeneralSupportNotice = Readonly<{
  kind: 'received' | 'staff-reply' | 'resolved'; eventId: string; ticket: Ticket;
  locale?: 'en' | 'sw';
}>;
export type GeneralSupportNotificationWriter = (context: OperationContext, notice: GeneralSupportNotice) => Promise<void>;

/** Presentation only: this cannot supply identity, a recipient or an origin. */
export function supportRequestLocale(headers: Headers): 'en' | 'sw' {
  return headers.get('x-jambo-finance-locale') === 'sw' ? 'sw' : 'en';
}

/** Called after the exact event insert, on its protected caller transaction.
 * Failed enqueue rolls back domain/history too; SES never runs in this process. */
export const enqueueGeneralSupportNotice: GeneralSupportNotificationWriter = async (context, notice) => {
  const origin = generalSupportMailOrigin();
  const ticket = notice.ticket;
  // A staff contribution to their own requester ticket needs no self-notice.
  if (notice.kind === 'staff-reply' && context.actor.kind === 'user'
    && ticket.requesterUserId === context.actor.userId) return;
  if (notice.kind === 'received') {
    await context.transaction.insert(generalSupportNotificationPreference).values({ ticketId: ticket.id, locale: notice.locale ?? 'en' });
  }
  const [preference] = await context.transaction.select({ locale: generalSupportNotificationPreference.locale })
    .from(generalSupportNotificationPreference).where(eq(generalSupportNotificationPreference.ticketId, ticket.id));
  // Retained tickets predating notification rollout have no recorded preference.
  // Their next selected event gets the explicit English fallback, never staff UI locale.
  const locale = preference?.locale ?? 'en';
  await enqueueSupportNotice(fromDrizzle(context.transaction, sql), {
    deliveryId: randomUUID(), eventId: notice.eventId, ticketId: ticket.id, kind: notice.kind,
    recipient: ticket.requesterUserId !== null
      ? { userId: ticket.requesterUserId, guestId: null }
      : { userId: null, guestId: ticket.requesterGuestId! },
    recipientEmail: ticket.requesterEmail, locale, origin,
  });
};
