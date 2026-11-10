import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { taxFilingCaseClientAccess } from './tax-filing-cases';

/** Presentation preference for one admitted participant, never an access grant. */
export const taxFilingCaseNotificationPreference = pgTable('tax_filing_case_notification_preference', {
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  userId: text('user_id').notNull(),
  membershipRevision: integer('membership_revision').notNull(),
  locale: text('locale', { enum: ['en', 'sw'] }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, table => [
  primaryKey({ name: 'tax_filing_case_notification_preference_pk', columns: [table.taxFilingCaseId, table.userId] }),
  foreignKey({ name: 'tax_filing_case_notification_preference_client_fk', columns: [table.taxFilingCaseId, table.userId],
    foreignColumns: [taxFilingCaseClientAccess.taxFilingCaseId, taxFilingCaseClientAccess.userId] }).onDelete('restrict'),
  check('tax_filing_case_notification_locale_ck', sql`${table.locale} IN ('en','sw')`),
  check('tax_filing_case_notification_revision_ck', sql`${table.membershipRevision} > 0`),
  check('tax_filing_case_notification_time_ck', sql`isfinite(${table.updatedAt})`),
]);
