import { sql } from 'drizzle-orm';
import { pgTable, text, uuid, bigint, timestamp, uniqueIndex, index, check } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { filingRequest } from './filing-requests';

const userRef = (name: string) =>
  text(name).references(() => user.id, { onDelete: 'restrict' });
const instant = (name: string) =>
  timestamp(name, { withTimezone: true })
    .notNull().default(sql`clock_timestamp()`);

export const filingRequestMessage = pgTable('filing_request_message', {
  id: uuid('id').defaultRandom().primaryKey(),
  filingRequestId: uuid('filing_request_id').notNull()
    .references(() => filingRequest.id, { onDelete: 'restrict' }),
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
  uniqueIndex('message_filing_request_number_uq').on(t.filingRequestId, t.messageNumber),
  uniqueIndex('message_request_uq')
    .on(t.filingRequestId, t.authorUserId, t.clientRequestId),
  index('message_author_ix').on(t.authorUserId),
]);
