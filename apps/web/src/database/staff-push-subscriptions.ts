import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';

export const staffPushSubscription = pgTable('staff_push_subscription', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  sessionId: text('session_id').notNull(),
  membershipRevision: integer('membership_revision').notNull(),
  endpoint: text('endpoint').notNull().unique(),
  p256dh: text('p256dh').notNull(),
  auth: text('auth').notNull(),
  locale: text('locale', { enum: ['en', 'sw'] }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, t => [
  index('staff_push_subscription_user_ix').on(t.userId, t.membershipRevision),
  check('staff_push_subscription_shape_ck', sql`
    ${t.membershipRevision} > 0 AND ${t.locale} IN ('en','sw')
    AND length(${t.sessionId}) BETWEEN 1 AND 256
    AND length(${t.endpoint}) BETWEEN 1 AND 2048
    AND ${t.p256dh} ~ '^[A-Za-z0-9_-]{87}$'
    AND ${t.auth} ~ '^[A-Za-z0-9_-]{22}$'
    AND isfinite(${t.createdAt})`),
]);
