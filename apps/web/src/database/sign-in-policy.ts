import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';

// One durable policy record belongs to one verified sign-in group. Native
// session replacement inherits this record; replacing a cookie is not activity.
export const signInPolicy = pgTable('sign_in_policy', {
  signInId: uuid('sign_in_id').primaryKey(),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  signedInAt: timestamp('signed_in_at', { withTimezone: true }).notNull(),
  absoluteExpiresAt: timestamp('absolute_expires_at', { withTimezone: true }).notNull(),
  lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).notNull(),
  lockedAt: timestamp('locked_at', { withTimezone: true }),
  revision: uuid('revision').notNull(),
}, (table) => [
  index('sign_in_policy_user_idx').on(table.userId),
  check('sign_in_policy_time_check', sql`
    isfinite(${table.signedInAt}) AND isfinite(${table.absoluteExpiresAt})
    AND isfinite(${table.lastActivityAt})
    AND ${table.absoluteExpiresAt} > ${table.signedInAt}
    AND ${table.absoluteExpiresAt} <= ${table.signedInAt} + interval '8 hours'
    AND ${table.lastActivityAt} >= ${table.signedInAt}
    AND ${table.lastActivityAt} < ${table.absoluteExpiresAt}
    AND (${table.lockedAt} IS NULL OR (
      isfinite(${table.lockedAt}) AND ${table.lockedAt} >= ${table.signedInAt}
      AND ${table.lockedAt} < ${table.absoluteExpiresAt}
    ))
  `),
]);
