import { sql } from 'drizzle-orm';
import { bigint, check, jsonb, pgTable, pgView, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

// The primary key is the only conflict arbiter for the insert-only receiver.
export const mailFeedbackReceipt = pgTable('mail_feedback_receipt', {
  agentKey: text('agent_key').notNull(),
  webhookRequestId: text('webhook_request_id').notNull(),
  payloadSha256: text('payload_sha256').notNull(),
  events: jsonb('events').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  primaryKey({ name: 'mail_feedback_receipt_pkey', columns: [table.agentKey, table.webhookRequestId, table.payloadSha256] }),
  check('mail_feedback_agent_ck', sql`${table.agentKey} ~ '^[A-Za-z0-9._:-]+$' AND char_length(${table.agentKey}) <= 512`),
  check('mail_feedback_webhook_ck', sql`${table.webhookRequestId} ~ '^[A-Za-z0-9._:-]+$' AND char_length(${table.webhookRequestId}) <= 512`),
  check('mail_feedback_hash_ck', sql`${table.payloadSha256} ~ '^[a-f0-9]{64}$'`),
  check('mail_feedback_events_ck', sql`jsonb_typeof(${table.events}) = 'array'
    AND jsonb_array_length(${table.events}) BETWEEN 1 AND 4096
    AND octet_length(${table.events}::text) <= 2097152`),
]);

export const mailFeedbackReview = pgView('mail_feedback_review', {
  agentKey: text('agent_key').notNull(),
  webhookRequestId: text('webhook_request_id').notNull(),
  reviewState: text('review_state', { enum: ['payload-conflict', 'complaint-review', 'bounce-review'] }).notNull(),
  variantCount: bigint('variant_count', { mode: 'bigint' }).notNull(),
  firstReceivedAt: timestamp('first_received_at', { withTimezone: true }).notNull(),
}).as(sql`
  SELECT agent_key, webhook_request_id,
         CASE WHEN count(*) > 1 THEN 'payload-conflict'
              WHEN bool_or(events @> '[{"kind":"complaint-review"}]'::jsonb) THEN 'complaint-review'
              ELSE 'bounce-review'
         END AS review_state,
         count(*) AS variant_count,
         min(received_at) AS first_received_at
  FROM public.mail_feedback_receipt
  GROUP BY agent_key, webhook_request_id
`);
