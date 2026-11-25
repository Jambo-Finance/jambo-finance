import { sql } from 'drizzle-orm';
import { bigint, boolean, check, index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { taxFilingCaseMessage } from './tax-filing-case-messages';

// Private importer provenance. A linked message has a verified mail
// participant as author. This record attests to the service write.
export const taxFilingCaseEmailImport = pgTable('tax_filing_case_email_import', {
  id: uuid('id').defaultRandom().primaryKey(),
  mailbox: text('mailbox').notNull(),
  folder: text('folder').notNull(),
  uidValidity: bigint('uid_validity', { mode: 'number' }).notNull(),
  uid: bigint('uid', { mode: 'number' }).notNull(),
  rawSha256: text('raw_sha256').notNull(),
  rawByteCount: integer('raw_byte_count').notNull(),
  rawStoreId: text('raw_store_id').notNull(),
  rawObjectKey: text('raw_object_key').notNull(),
  rawObjectVersion: text('raw_object_version').notNull(),
  internetMessageId: text('internet_message_id'),
  inReplyTo: text('in_reply_to'),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  processedAt: timestamp('processed_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  outcome: text('outcome', { enum: ['imported', 'duplicate', 'review'] }).notNull(),
  reviewReason: text('review_reason'),
  outboundDeliveryId: uuid('outbound_delivery_id'),
  caseMessageId: uuid('case_message_id').references(() => taxFilingCaseMessage.id, { onDelete: 'restrict' }),
}, table => [
  check('case_email_source_ck', sql`${table.uidValidity} BETWEEN 1 AND 4294967295
    AND ${table.uid} BETWEEN 1 AND 4294967295 AND ${table.rawSha256} ~ '^[a-f0-9]{64}$'`),
  check('case_email_raw_custody_ck', sql`${table.rawByteCount} BETWEEN 1 AND 1048576
    AND ${table.rawStoreId} ~ '^[a-z0-9][a-z0-9-]{0,79}$'
    AND ${table.rawObjectKey} ~ '^[A-Za-z0-9/_-]{1,240}$' AND ${table.rawObjectVersion} <> 'null'
    AND char_length(${table.rawObjectVersion}) BETWEEN 1 AND 1024`),
  check('case_email_outcome_ck', sql`
    (${table.outcome} = 'imported' AND ${table.caseMessageId} IS NOT NULL
      AND ${table.outboundDeliveryId} IS NOT NULL AND ${table.reviewReason} IS NULL)
    OR
    (${table.outcome} IN ('review', 'duplicate') AND ${table.caseMessageId} IS NULL
      AND ${table.outboundDeliveryId} IS NULL
      AND ((${table.outcome} = 'review') = (${table.reviewReason} IS NOT NULL)))`),
  uniqueIndex('case_email_source_bytes_uq').on(table.mailbox, table.folder, table.uidValidity, table.uid, table.rawSha256),
  uniqueIndex('case_email_message_uq').on(table.caseMessageId),
  index('case_email_raw_ix').on(table.mailbox, table.rawSha256),
  index('case_email_internet_message_ix').on(table.mailbox, table.internetMessageId),
]);

// A temporary source disposition, never an acknowledgeable import receipt.
// Immutable capture/custody and policy pins survive restarts. Runtime updates
// are limited to attempts, next-attempt and explicit resolution bookkeeping.
export const taxFilingCaseEmailPendingReference = pgTable('tax_filing_case_email_pending_reference', {
  id: uuid('id').defaultRandom().primaryKey(),
  mailbox: text('mailbox').notNull(),
  folder: text('folder').notNull(),
  uidValidity: bigint('uid_validity', { mode: 'number' }).notNull(),
  uid: bigint('uid', { mode: 'number' }).notNull(),
  rawSha256: text('raw_sha256').notNull(),
  rawByteCount: integer('raw_byte_count').notNull(),
  rawStoreId: text('raw_store_id').notNull(),
  rawObjectKey: text('raw_object_key').notNull(),
  rawObjectVersion: text('raw_object_version').notNull(),
  internetMessageId: text('internet_message_id').notNull(),
  inReplyTo: text('in_reply_to').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  firstObservedAt: timestamp('first_observed_at', { withTimezone: true }).notNull(),
  deadlineAt: timestamp('deadline_at', { withTimezone: true }).notNull(),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
  attempts: integer('attempts').notNull(),
  maxAttempts: integer('max_attempts').notNull(),
  maxWaitMs: integer('max_wait_ms').notNull(),
  retryDelayMs: integer('retry_delay_ms').notNull(),
  resolvedReceiptId: uuid('resolved_receipt_id').references(() => taxFilingCaseEmailImport.id, { onDelete: 'restrict' }),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  resolutionKind: text('resolution_kind', { enum: ['terminal', 'uid-conflict'] }),
}, table => [
  check('case_email_pending_source_ck', sql`${table.mailbox} ~ '^[a-z0-9][a-z0-9-]{0,79}$'
    AND ${table.folder} = 'INBOX' AND ${table.uidValidity} BETWEEN 1 AND 4294967295
    AND ${table.uid} BETWEEN 1 AND 4294967295 AND ${table.rawSha256} ~ '^[a-f0-9]{64}$'`),
  check('case_email_pending_raw_ck', sql`${table.rawByteCount} BETWEEN 1 AND 1048576
    AND ${table.rawStoreId} ~ '^[a-z0-9][a-z0-9-]{0,79}$'
    AND ${table.rawObjectKey} ~ '^[A-Za-z0-9/_-]{1,240}$' AND ${table.rawObjectVersion} <> 'null'
    AND ${table.rawObjectVersion} ~ '^[!-~]+$' AND char_length(${table.rawObjectVersion}) BETWEEN 1 AND 1024`),
  check('case_email_pending_parent_ck', sql`${table.internetMessageId} ~ '^<[^[:space:]<>]+@[^[:space:]<>]+>$'
    AND char_length(${table.internetMessageId}) <= 254 AND ${table.inReplyTo} ~ '^<[^[:space:]<>]+@[^[:space:]<>]+>$'
    AND char_length(${table.inReplyTo}) <= 254`),
  check('case_email_pending_budget_ck', sql`${table.maxWaitMs} > 0 AND ${table.retryDelayMs} > 0
    AND ${table.retryDelayMs} <= ${table.maxWaitMs} AND ${table.maxAttempts} > 0
    AND ${table.attempts} BETWEEN 1 AND ${table.maxAttempts}`),
  check('case_email_pending_time_ck', sql`isfinite(${table.receivedAt}) AND isfinite(${table.firstObservedAt})
    AND isfinite(${table.deadlineAt}) AND isfinite(${table.nextAttemptAt})
    AND ${table.deadlineAt} = ${table.firstObservedAt} + ${table.maxWaitMs} * interval '1 millisecond'
    AND ${table.nextAttemptAt} BETWEEN ${table.firstObservedAt} AND ${table.deadlineAt}`),
  check('case_email_pending_resolution_ck', sql`
    (${table.resolvedReceiptId} IS NULL AND ${table.resolvedAt} IS NULL AND ${table.resolutionKind} IS NULL)
    OR (${table.resolvedReceiptId} IS NOT NULL AND ${table.resolvedAt} IS NOT NULL
      AND isfinite(${table.resolvedAt}) AND ${table.resolvedAt} >= ${table.firstObservedAt}
      AND ${table.resolutionKind} IS NOT NULL AND ${table.resolutionKind} IN ('terminal','uid-conflict'))`),
  uniqueIndex('case_email_pending_source_uq').on(table.mailbox, table.folder, table.uidValidity, table.uid),
  uniqueIndex('case_email_pending_resolution_uq').on(table.resolvedReceiptId),
  index('case_email_pending_raw_ix').on(table.mailbox, table.rawSha256),
  index('case_email_pending_message_ix').on(table.mailbox, table.internetMessageId),
]);

// Operator-initialized source boundary. Runtime readers never create a scope,
// enable it, or silently reset its epoch or committed UID.
export const taxFilingCaseEmailMailbox = pgTable('tax_filing_case_email_mailbox', {
  mailbox: text('mailbox').notNull(),
  folder: text('folder').notNull(),
  uidValidity: bigint('uid_validity', { mode: 'number' }).notNull(),
  lastUid: bigint('last_uid', { mode: 'number' }).notNull(),
  fencingGeneration: bigint('fencing_generation', { mode: 'number' }).notNull().default(0),
  leaseOwner: uuid('lease_owner'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  enabled: boolean('enabled').notNull().default(false),
  parkedReason: text('parked_reason', { enum: ['epoch-changed', 'oversize'] }),
  observedUidValidity: bigint('observed_uid_validity', { mode: 'number' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, table => [
  primaryKey({ name: 'case_email_mailbox_pk', columns: [table.mailbox, table.folder] }),
  check('case_email_mailbox_source_ck', sql`${table.mailbox} ~ '^[a-z0-9][a-z0-9-]{0,79}$'
    AND ${table.folder} = 'INBOX' AND ${table.uidValidity} BETWEEN 1 AND 4294967295
    AND ${table.lastUid} BETWEEN 0 AND 4294967295
    AND ${table.fencingGeneration} BETWEEN 0 AND 9007199254740991`),
  check('case_email_mailbox_lease_ck', sql`
    (${table.leaseOwner} IS NULL AND ${table.leaseExpiresAt} IS NULL)
    OR (${table.leaseOwner} IS NOT NULL AND ${table.leaseExpiresAt} IS NOT NULL
      AND isfinite(${table.leaseExpiresAt}) AND ${table.fencingGeneration} > 0)`),
  check('case_email_mailbox_park_ck', sql`
    (${table.parkedReason} IS NULL AND ${table.observedUidValidity} IS NULL)
    OR (${table.parkedReason} IS NOT NULL AND ${table.leaseOwner} IS NULL AND ${table.leaseExpiresAt} IS NULL
      AND ((${table.parkedReason} = 'epoch-changed' AND ${table.observedUidValidity} IS NOT NULL
        AND ${table.observedUidValidity} BETWEEN 1 AND 4294967295 AND ${table.observedUidValidity} <> ${table.uidValidity})
      OR (${table.parkedReason} = 'oversize' AND ${table.observedUidValidity} IS NULL)))`),
  check('case_email_mailbox_time_ck', sql`isfinite(${table.updatedAt})`),
]);
