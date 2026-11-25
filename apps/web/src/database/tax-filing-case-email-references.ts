import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { mailDelivery } from '@jambo-finance/mail/delivery-schema';

// Additive, unregistered draft. Capture never changes the accepted delivery.
// Separate records for one Internet Message-ID preserve an ambiguous parent.
export const taxFilingCaseEmailReference = pgTable('tax_filing_case_email_reference', {
  mailbox: text('mailbox').notNull(),
  deliveryId: uuid('delivery_id').notNull(),
  providerMessageId: text('provider_message_id').notNull(),
  recipientEmail: text('recipient_email').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  internetMessageId: text('internet_message_id').notNull(),
  rawSha256: text('raw_sha256'),
  rawStoreId: text('raw_store_id'),
  rawObjectKey: text('raw_object_key'),
  rawObjectVersion: text('raw_object_version'),
  rawByteCount: integer('raw_byte_count'),
  sourceProfileId: text('source_profile_id').notNull(),
  evidenceKind: text('evidence_kind').notNull().default('delivered-rfc'),
  providerEmailReference: text('provider_email_reference'),
  providerMailagentKey: text('provider_mailagent_key'),
  providerFromAddress: text('provider_from_address'),
  providerProcessedAt: timestamp('provider_processed_at', { withTimezone: true }),
  providerDeliveredAt: timestamp('provider_delivered_at', { withTimezone: true }),
  deliveryAcceptedAt: timestamp('delivery_accepted_at', { withTimezone: true }),
  deliveryCreatedAt: timestamp('delivery_created_at', { withTimezone: true }),
  capturedAt: timestamp('captured_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, table => [
  primaryKey({ name: 'case_email_reference_pk', columns: [table.mailbox, table.deliveryId] }),
  foreignKey({ name: 'case_email_reference_delivery_fk', columns: [table.deliveryId],
    foreignColumns: [mailDelivery.id] }).onDelete('restrict'),
  check('case_email_reference_identity_ck', sql`${table.mailbox} ~ '^[a-z0-9][a-z0-9-]{0,79}$'
    AND ${table.deliveryId}::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    AND ${table.providerMessageId} ~ '^zeptomail:[A-Za-z0-9._:-]+$' AND char_length(${table.providerMessageId}) <= 512
    AND ${table.recipientEmail} = lower(${table.recipientEmail}) AND char_length(${table.recipientEmail}) <= 320
    AND ${table.recipientEmail} ~ '^[^@[:space:]<>,]+@[^@[:space:]<>,]+$' AND position(chr(59) in ${table.recipientEmail}) = 0
    AND ${table.sourceProfileId} ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'`),
  check('case_email_reference_mime_ck', sql`${table.internetMessageId} ~ '^<[^[:space:]<>]+@[^[:space:]<>]+>$'
    AND char_length(${table.internetMessageId}) <= 254`),
  check('case_email_reference_evidence_ck', sql`(
    ${table.evidenceKind} = 'delivered-rfc'
    AND ${table.rawSha256} IS NOT NULL AND ${table.rawStoreId} IS NOT NULL
    AND ${table.rawObjectKey} IS NOT NULL AND ${table.rawObjectVersion} IS NOT NULL AND ${table.rawByteCount} IS NOT NULL
    AND ${table.rawSha256} ~ '^[a-f0-9]{64}$' AND ${table.rawByteCount} BETWEEN 1 AND 1048576
    AND ${table.rawStoreId} ~ '^[a-z0-9][a-z0-9-]{0,79}$'
    AND ${table.rawObjectKey} ~ '^[A-Za-z0-9][A-Za-z0-9/_-]{0,239}$'
    AND ${table.rawObjectKey} NOT LIKE '%//%' AND right(${table.rawObjectKey},1) <> '/'
    AND ${table.rawObjectVersion} <> 'null' AND ${table.rawObjectVersion} ~ '^[!-~]+$' AND char_length(${table.rawObjectVersion}) <= 1024
    AND ${table.providerEmailReference} IS NULL AND ${table.providerMailagentKey} IS NULL
    AND ${table.providerFromAddress} IS NULL AND ${table.providerProcessedAt} IS NULL AND ${table.providerDeliveredAt} IS NULL
    AND ${table.deliveryAcceptedAt} IS NULL AND ${table.deliveryCreatedAt} IS NULL
  ) OR (
    ${table.evidenceKind} = 'zeptomail-api-rfc'
    AND ${table.rawSha256} IS NULL AND ${table.rawStoreId} IS NULL
    AND ${table.rawObjectKey} IS NULL AND ${table.rawObjectVersion} IS NULL AND ${table.rawByteCount} IS NULL
    AND ${table.providerEmailReference} IS NOT NULL AND ${table.providerMailagentKey} IS NOT NULL
    AND ${table.providerFromAddress} IS NOT NULL AND ${table.providerProcessedAt} IS NOT NULL AND ${table.providerDeliveredAt} IS NOT NULL
    AND ${table.deliveryAcceptedAt} IS NOT NULL AND ${table.deliveryCreatedAt} IS NOT NULL
    AND ('<' || ${table.providerEmailReference} || '>') = ${table.internetMessageId}
    AND ${table.providerMailagentKey} ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$'
    AND ${table.providerFromAddress} = lower(${table.providerFromAddress}) AND char_length(${table.providerFromAddress}) <= 320
    AND ${table.providerFromAddress} ~ '^[^@[:space:]<>,]+@[^@[:space:]<>,]+$' AND position(chr(59) in ${table.providerFromAddress}) = 0
    AND isfinite(${table.providerProcessedAt}) AND isfinite(${table.providerDeliveredAt})
    AND isfinite(${table.deliveryAcceptedAt}) AND isfinite(${table.deliveryCreatedAt})
    AND ${table.providerProcessedAt} >= ${table.deliveryCreatedAt} - interval '5 minutes'
    AND ${table.providerProcessedAt} <= ${table.deliveryAcceptedAt} + interval '5 minutes'
    AND ${table.providerDeliveredAt} >= ${table.providerProcessedAt} - interval '5 minutes'
    AND ${table.deliveryAcceptedAt} >= ${table.deliveryCreatedAt} AND ${table.expiresAt} > ${table.deliveryAcceptedAt}
  )`),
  check('case_email_reference_time_ck', sql`isfinite(${table.expiresAt}) AND isfinite(${table.capturedAt})`),
  index('case_email_reference_parent_ix').on(table.mailbox, table.internetMessageId),
  index('case_email_reference_raw_ix').on(table.mailbox, table.rawSha256),
]);
