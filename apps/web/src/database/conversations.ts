import { sql } from 'drizzle-orm';
import { pgTable, text, uuid, bigint, timestamp, uniqueIndex, index, check } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { filingCase } from './cases';

const userRef = (name: string) =>
  text(name).references(() => user.id, { onDelete: 'restrict' });
const instant = (name: string) =>
  timestamp(name, { withTimezone: true })
    .notNull().default(sql`clock_timestamp()`);

export const caseMessage = pgTable('case_message', {
  id: uuid('id').defaultRandom().primaryKey(),
  caseId: uuid('case_id').notNull()
    .references(() => filingCase.id, { onDelete: 'restrict' }),
  messageNumber: bigint('message_number', { mode: 'bigint' }).notNull(),
  authorUserId: userRef('author_user_id').notNull(),
  clientRequestId: uuid('client_request_id').notNull(),
  body: text('body').notNull(),
  createdAt: instant('created_at'),
}, (t) => [
  check('message_number_ck', sql`${t.messageNumber} > 0`),
  check('message_body_ck', sql`
    ${t.body} ~ '[^[:space:]]'
    AND octet_length(${t.body}) <= 32768
  `),
  uniqueIndex('message_case_number_uq').on(t.caseId, t.messageNumber),
  uniqueIndex('message_request_uq')
    .on(t.caseId, t.authorUserId, t.clientRequestId),
  index('message_author_ix').on(t.authorUserId),
]);
