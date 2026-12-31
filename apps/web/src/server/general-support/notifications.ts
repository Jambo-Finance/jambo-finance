import 'server-only';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { armMailWorker, enqueueSupportNotice, fromDrizzle } from '@jambo-finance/mail/queue';
import { generalSupportNotificationPreference } from '../../database/general-support-notifications';
import { generalSupportMailOrigin, guestSupportWakeEnvironment } from './mail-origin';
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

/** The selected ngrok deployment must use the shared HTTPS relay before the
 * queue's normal wake. The transaction marker coalesces the two calls. */
async function armGeneralSupportMail(db: ReturnType<typeof fromDrizzle>) {
  const environment = guestSupportWakeEnvironment(process.env);
  if (environment !== process.env) await armMailWorker(db, environment);
}

/** Called after the exact event insert, on its protected caller transaction.
 * Failed enqueue rolls back domain/history too. The worker sends the notice. */
export const enqueueGeneralSupportNotice: GeneralSupportNotificationWriter = async (context, notice) => {
  const ticket = notice.ticket;
  // A staff contribution to their own requester ticket needs no self-notice.
  if (notice.kind === 'staff-reply' && context.actor.kind === 'user'
    && (ticket.requesterUserId === context.actor.userId
      || (context.email && ticket.requesterEmail.toLowerCase() === context.email.toLowerCase()))) return;
  const origin = generalSupportMailOrigin();
  if (notice.kind === 'received') {
    await context.transaction.insert(generalSupportNotificationPreference).values({ ticketId: ticket.id, locale: notice.locale ?? 'en' });
  }
  const [preference] = await context.transaction.select({ locale: generalSupportNotificationPreference.locale })
    .from(generalSupportNotificationPreference).where(eq(generalSupportNotificationPreference.ticketId, ticket.id));
  // Retained tickets predating notification rollout have no recorded preference.
  // Their next selected event gets the explicit English fallback, never staff UI locale.
  const locale = preference?.locale ?? 'en';
  const db = fromDrizzle(context.transaction, sql);
  await armGeneralSupportMail(db);
  await enqueueSupportNotice(db, {
    deliveryId: randomUUID(), eventId: notice.eventId, ticketId: ticket.id, kind: notice.kind,
    recipient: ticket.requesterUserId !== null
      ? { userId: ticket.requesterUserId, guestId: null }
      : { userId: null, guestId: ticket.requesterGuestId! },
    recipientEmail: ticket.requesterEmail, locale, origin,
  });
};
