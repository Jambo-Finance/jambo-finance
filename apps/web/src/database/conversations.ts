import { sql } from 'drizzle-orm';
import { pgTable, text, uuid, bigint, timestamp, uniqueIndex, index, check, foreignKey } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCase } from './tax-filing-cases';

const userRef = (name: string) =>
  text(name).references(() => user.id, { onDelete: 'restrict' });
const instant = (name: string) =>
  timestamp(name, { withTimezone: true })
    .notNull().default(sql`clock_timestamp()`);

export const taxFilingCaseMessage = pgTable('tax_filing_case_message', {
  id: uuid('id').defaultRandom().primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  messageNumber: bigint('message_number', { mode: 'bigint' }).notNull(),
  authorUserId: userRef('author_user_id').notNull(),
  clientRequestId: uuid('client_request_id').notNull(),
  body: text('body').notNull(),
  createdAt: instant('created_at'),
}, (t) => [
  foreignKey({ name: 'tax_filing_case_message_case_fk',
    columns: [t.taxFilingCaseId], foreignColumns: [taxFilingCase.id] }).onDelete('restrict'),
  check('message_number_ck', sql`${t.messageNumber} > 0`),
  check('message_body_ck', sql`
    ${t.body} ~ '[^[:space:]]'
    AND octet_length(${t.body}) <= 32768
  `),
  uniqueIndex('message_tax_filing_case_number_uq').on(t.taxFilingCaseId, t.messageNumber),
  uniqueIndex('message_request_uq')
    .on(t.taxFilingCaseId, t.authorUserId, t.clientRequestId),
  index('message_author_ix').on(t.authorUserId),
]);
