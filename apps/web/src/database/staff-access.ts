import { sql } from 'drizzle-orm';
import { pgTable, text, integer, boolean, timestamp, check } from 'drizzle-orm/pg-core';
import { user } from './authentication';

// Eligibility is independent of tax filing case grants and document access.
const userRef = (name: string) =>
  text(name).references(() => user.id, { onDelete: 'restrict' });
const instant = (name: string) =>
  timestamp(name, { withTimezone: true })
    .notNull().default(sql`clock_timestamp()`);

export const staffAccess = pgTable('staff_access', {
  userId: userRef('user_id').primaryKey(),
  status: text('status', { enum: ['active', 'suspended'] })
    .notNull().default('suspended'),
  canHandleSupport: boolean('can_handle_support').notNull().default(false),
  canManageSupport: boolean('can_manage_support').notNull().default(false),
  revision: integer('revision').notNull().default(1),
  createdAt: instant('created_at'),
  updatedAt: instant('updated_at'),
}, (t) => [
  check('staff_status_ck', sql`${t.status} IN ('active', 'suspended')`),
  check('staff_revision_ck', sql`${t.revision} > 0`),
  check('staff_manager_handler_ck',
    sql`NOT ${t.canManageSupport} OR ${t.canHandleSupport}`),
]);
