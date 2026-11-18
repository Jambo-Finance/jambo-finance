import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCase, taxFilingCaseSupportGrant } from './tax-filing-cases';
import { taxFilingCaseMessage } from './tax-filing-case-messages';

/** Retained alert intent, bound to the exact conversation grant that earned it.
 * Preparation assignments and General Support tickets confer no access here. */
export const taxFilingCaseStaffNotice = pgTable('tax_filing_case_staff_notice', {
  id: uuid('id').defaultRandom().primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull().references(() => taxFilingCase.id, { onDelete: 'restrict' }),
  grantId: uuid('grant_id').notNull().references(() => taxFilingCaseSupportGrant.id, { onDelete: 'restrict' }),
  messageId: uuid('message_id').references(() => taxFilingCaseMessage.id, { onDelete: 'restrict' }),
  kind: text('kind', { enum: ['assigned', 'client-reply'] }).notNull(),
  sourceId: uuid('source_id').notNull(),
  recipientUserId: text('recipient_user_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
  recipientRole: text('recipient_role', { enum: ['admin', 'staff'] }).notNull(),
  staffRevision: integer('staff_revision').notNull(),
  membershipRevision: integer('membership_revision').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, table => [
  uniqueIndex('tax_filing_case_staff_notice_source_uq').on(table.kind, table.sourceId, table.recipientUserId),
  index('tax_filing_case_staff_notice_recipient_ix').on(table.recipientUserId, table.recipientRole,
    table.staffRevision, table.membershipRevision, table.createdAt.desc(), table.id.desc()),
  check('tax_filing_case_staff_notice_source_ck', sql`
    (${table.kind} = 'assigned' AND ${table.sourceId} = ${table.grantId} AND ${table.messageId} IS NULL)
    OR (${table.kind} = 'client-reply' AND ${table.sourceId} = ${table.messageId} AND ${table.messageId} IS NOT NULL)`),
  check('tax_filing_case_staff_notice_authority_ck', sql`
    ${table.recipientRole} IN ('admin','staff') AND ${table.staffRevision} > 0 AND ${table.membershipRevision} > 0`),
  check('tax_filing_case_staff_notice_time_ck', sql`isfinite(${table.createdAt})`),
]);
