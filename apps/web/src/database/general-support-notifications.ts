import { sql } from 'drizzle-orm';
import { check, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { generalSupportTicket } from './general-support';

/** A requester's chosen presentation language survives staff locale changes and
 * delivery-record retention. This setting confers no ticket or account access. */
export const generalSupportNotificationPreference = pgTable('general_support_notification_preference', {
  ticketId: uuid('ticket_id').primaryKey().references(() => generalSupportTicket.id, { onDelete: 'restrict' }),
  locale: text('locale', { enum: ['en', 'sw'] }).notNull(),
}, table => [check('general_support_notification_locale_ck', sql`${table.locale} IN ('en','sw')`)]);
