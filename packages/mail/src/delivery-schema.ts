import { sql } from 'drizzle-orm';
import {
  pgTable,
  uuid,
  text,
  integer,
  timestamp,
  check,
  uniqueIndex,
  index,
} from 'drizzle-orm/pg-core';

/** Portable correlations, not imported web authority. Producers and workers
 * independently recheck the current source, requester and verified contact. */
export const mailDelivery = pgTable(
  'mail_delivery',
  {
    id: uuid('id').primaryKey(),
    kind: text('kind', {
      enum: ['proof-code', 'received', 'staff-reply', 'resolved', 'support-queue', 'case-reply', 'case-support-queue', 'review-ready', 'replacement-needed', 'filing-update', 'document-request'],
    }).notNull(),
    sourceId: uuid('source_id').notNull(),
    ticketId: uuid('ticket_id'),
    taxFilingCaseId: uuid('tax_filing_case_id'),
    caseMessageId: uuid('case_message_id'),
    caseReplacementRequestId: uuid('case_replacement_request_id'),
    caseReturnReviewEventId: uuid('case_return_review_event_id'),
    caseReturnVersionId: uuid('case_return_version_id'),
    caseReturnReviewRevision: integer('case_return_review_revision'),
    caseReturnClientGrantId: uuid('case_return_client_grant_id'),
    membershipRevision: integer('membership_revision'),
    casePayloadHash: text('case_payload_hash'),
    requesterUserId: text('requester_user_id'),
    requesterGuestId: uuid('requester_guest_id'),
    recipientEmail: text('recipient_email').notNull(),
    locale: text('locale', { enum: ['en', 'sw'] }).notNull(),
    origin: text('origin').notNull(),
    challengeGeneration: integer('challenge_generation'),
    encryptedPayload: text('encrypted_payload'),
    payloadPurgedAt: timestamp('payload_purged_at', { withTimezone: true }),
    payloadPurgeReason: text('payload_purge_reason', {
      enum: ['accepted', 'skipped', 'expired', 'consumed'],
    }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    state: text('state', {
      enum: ['pending', 'sending', 'accepted', 'skipped', 'failed'],
    })
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    revision: integer('revision').notNull().default(1),
    attemptToken: uuid('attempt_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    providerMessageId: text('provider_message_id'),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    skippedAt: timestamp('skipped_at', { withTimezone: true }),
    failedAt: timestamp('failed_at', { withTimezone: true }),
    lastFailureCode: text('last_failure_code'),
    skipReason: text('skip_reason'),
    replayCount: integer('replay_count').notNull().default(0),
    replayReviewId: uuid('replay_review_id'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    uniqueIndex('mail_delivery_source_uq').on(t.kind, t.sourceId),
    uniqueIndex('mail_delivery_case_recipient_uq')
      .on(t.caseMessageId, t.requesterUserId)
      .where(sql`${t.kind} = 'case-reply'`),
    index('mail_delivery_review_ix').on(t.state, t.updatedAt, t.id),
    index('mail_delivery_case_expiry_ix')
      .on(t.expiresAt, t.id)
      .where(
        sql`${t.kind} = 'case-reply' AND ${t.encryptedPayload} IS NOT NULL`,
      ),
    check(
      'mail_delivery_kind_ck',
      sql`${t.kind} IN ('proof-code','received','staff-reply','resolved','support-queue','case-reply','case-support-queue','review-ready','replacement-needed','filing-update','document-request')`,
    ),
    check(
      'mail_delivery_domain_ck',
      sql`
    (${t.kind} = 'case-reply' AND ${t.ticketId} IS NULL AND ${t.taxFilingCaseId} IS NOT NULL
      AND ${t.caseMessageId} IS NOT NULL AND ${t.membershipRevision} IS NOT NULL AND ${t.membershipRevision} > 0
      AND ${t.requesterUserId} IS NOT NULL AND ${t.requesterGuestId} IS NULL
      AND ${t.casePayloadHash} IS NOT NULL AND ${t.casePayloadHash} ~ '^[0-9a-f]{64}$')
    OR (${t.kind} = 'case-support-queue' AND ${t.ticketId} IS NULL AND ${t.taxFilingCaseId} IS NOT NULL
      AND ${t.sourceId} = ${t.taxFilingCaseId} AND ${t.caseMessageId} IS NOT NULL
      AND ${t.membershipRevision} IS NULL AND ${t.casePayloadHash} IS NULL)
    OR (${t.kind} IN ('review-ready','replacement-needed','filing-update','document-request') AND ${t.ticketId} IS NULL AND ${t.taxFilingCaseId} IS NOT NULL
      AND ${t.caseMessageId} IS NULL AND ${t.membershipRevision} IS NOT NULL AND ${t.membershipRevision} > 0
      AND ${t.requesterUserId} IS NOT NULL AND ${t.requesterGuestId} IS NULL AND ${t.casePayloadHash} IS NULL)
    OR (${t.kind} NOT IN ('case-reply','case-support-queue','review-ready','replacement-needed','filing-update','document-request') AND ${t.ticketId} IS NOT NULL AND ${t.taxFilingCaseId} IS NULL
      AND ${t.caseMessageId} IS NULL AND ${t.membershipRevision} IS NULL AND ${t.casePayloadHash} IS NULL)`,
    ),
    check(
      'mail_delivery_replacement_request_ck',
      sql`(${t.kind} = 'replacement-needed' AND ${t.caseReplacementRequestId} IS NOT NULL)
      OR (${t.kind} <> 'replacement-needed' AND ${t.caseReplacementRequestId} IS NULL)`,
    ),
    check(
      'mail_delivery_return_review_ck',
      sql`(${t.kind} = 'review-ready' AND ${t.caseReturnReviewEventId} IS NOT NULL
        AND ${t.caseReturnVersionId} IS NOT NULL AND ${t.caseReturnReviewRevision} IS NOT NULL
        AND ${t.caseReturnReviewRevision} > 0 AND ${t.caseReturnClientGrantId} IS NOT NULL)
      OR (${t.kind} = 'filing-update' AND ${t.caseReturnReviewEventId} IS NULL
        AND ${t.caseReturnVersionId} IS NULL AND ${t.caseReturnReviewRevision} IS NULL
        AND ${t.caseReturnClientGrantId} IS NOT NULL)
      OR (${t.kind} NOT IN ('review-ready','filing-update') AND ${t.caseReturnReviewEventId} IS NULL
        AND ${t.caseReturnVersionId} IS NULL AND ${t.caseReturnReviewRevision} IS NULL
        AND ${t.caseReturnClientGrantId} IS NULL)`,
    ),
    check(
      'mail_delivery_recipient_ck',
      sql`(${t.kind} IN ('support-queue','case-support-queue') AND ${t.requesterUserId} IS NULL AND ${t.requesterGuestId} IS NULL
      AND ${t.recipientEmail} = 'support@jambofinance.com')
    OR (${t.kind} NOT IN ('support-queue','case-support-queue') AND ((${t.requesterUserId} IS NOT NULL AND ${t.requesterGuestId} IS NULL)
      OR (${t.requesterUserId} IS NULL AND ${t.requesterGuestId} IS NOT NULL)))`,
    ),
    check(
      'mail_delivery_email_ck',
      sql`${t.recipientEmail} ~ '[^[:space:]]' AND ${t.recipientEmail} !~ '[[:cntrl:]]'
    AND octet_length(${t.recipientEmail}) <= 320`,
    ),
    check('mail_delivery_locale_ck', sql`${t.locale} IN ('en','sw')`),
    check(
      'mail_delivery_origin_ck',
      sql`${t.origin} ~ '[^[:space:]]' AND ${t.origin} !~ '[[:cntrl:]]' AND octet_length(${t.origin}) <= 2048`,
    ),
    check(
      'mail_delivery_payload_ck',
      sql`(${t.kind} = 'proof-code' AND ${t.requesterGuestId} IS NOT NULL
    AND ${t.challengeGeneration} IS NOT NULL AND ${t.challengeGeneration} > 0 AND ${t.expiresAt} IS NOT NULL
    AND (${t.encryptedPayload} IS NOT NULL OR ${t.payloadPurgedAt} IS NOT NULL))
    OR (${t.kind} = 'case-reply' AND ${t.challengeGeneration} IS NULL AND ${t.expiresAt} IS NOT NULL
      AND ${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.createdAt} + interval '7 days'
      AND (${t.encryptedPayload} IS NOT NULL OR ${t.payloadPurgedAt} IS NOT NULL))
    OR (${t.kind} NOT IN ('proof-code','case-reply') AND ${t.challengeGeneration} IS NULL AND ${t.expiresAt} IS NULL AND ${t.encryptedPayload} IS NULL)`,
    ),
    check(
      'mail_delivery_ciphertext_ck',
      sql`${t.encryptedPayload} IS NULL
    OR (${t.kind} = 'case-reply' AND octet_length(${t.encryptedPayload}) <= 786432)
    OR (${t.kind} != 'case-reply' AND octet_length(${t.encryptedPayload}) <= 256)`,
    ),
    check(
      'mail_delivery_purge_ck',
      sql`
    (${t.kind} NOT IN ('proof-code','case-reply') AND ${t.payloadPurgedAt} IS NULL AND ${t.payloadPurgeReason} IS NULL)
    OR (${t.kind} IN ('proof-code','case-reply') AND ${t.encryptedPayload} IS NOT NULL AND ${t.payloadPurgedAt} IS NULL
      AND ${t.payloadPurgeReason} IS NULL AND ${t.state} NOT IN ('accepted','skipped'))
    OR (${t.kind} IN ('proof-code','case-reply') AND ${t.encryptedPayload} IS NULL AND ${t.payloadPurgedAt} IS NOT NULL
      AND ${t.payloadPurgeReason} IS NOT NULL AND (
        (${t.payloadPurgeReason} = 'accepted' AND ${t.state} = 'accepted')
        OR (${t.payloadPurgeReason} = 'skipped' AND ${t.state} = 'skipped')
        OR (${t.payloadPurgeReason} = 'expired' AND ${t.expiresAt} <= ${t.payloadPurgedAt})
        OR (${t.kind} = 'proof-code' AND ${t.payloadPurgeReason} = 'consumed')))`,
    ),
    check(
      'mail_delivery_state_ck',
      sql`${t.state} IN ('pending','sending','accepted','skipped','failed')`,
    ),
    check(
      'mail_delivery_attempts_ck',
      sql`${t.attempts} >= 0 AND ${t.revision} > 0 AND ${t.replayCount} >= 0`,
    ),
    check(
      'mail_delivery_lease_ck',
      sql`(${t.state} = 'sending' AND ${t.attemptToken} IS NOT NULL AND ${t.leaseExpiresAt} IS NOT NULL)
    OR (${t.state} != 'sending' AND ${t.attemptToken} IS NULL AND ${t.leaseExpiresAt} IS NULL)`,
    ),
    check(
      'mail_delivery_outcome_ck',
      sql`
    (${t.state} IN ('pending','sending') AND ${t.acceptedAt} IS NULL AND ${t.skippedAt} IS NULL AND ${t.failedAt} IS NULL)
    OR (${t.state} = 'accepted' AND ${t.acceptedAt} IS NOT NULL AND ${t.skippedAt} IS NULL AND ${t.failedAt} IS NULL AND ${t.providerMessageId} IS NOT NULL)
    OR (${t.state} = 'skipped' AND ${t.acceptedAt} IS NULL AND ${t.skippedAt} IS NOT NULL AND ${t.failedAt} IS NULL AND ${t.skipReason} IS NOT NULL)
    OR (${t.state} = 'failed' AND ${t.acceptedAt} IS NULL AND ${t.skippedAt} IS NULL AND ${t.failedAt} IS NOT NULL AND ${t.lastFailureCode} IS NOT NULL)`,
    ),
    check(
      'mail_delivery_failure_ck',
      sql`${t.lastFailureCode} IS NULL OR ${t.lastFailureCode} IN ('transport-failed','payload-invalid','attempts-exhausted','eligibility-unavailable','interrupted')`,
    ),
    check(
      'mail_delivery_skip_ck',
      sql`${t.skipReason} IS NULL OR ${t.skipReason} IN ('expired','superseded','consumed','revoked','recipient-unavailable','origin-mismatch','source-unavailable')`,
    ),
    check(
      'mail_delivery_time_ck',
      sql`isfinite(${t.createdAt}) AND isfinite(${t.updatedAt})
    AND (${t.expiresAt} IS NULL OR isfinite(${t.expiresAt}))
    AND (${t.payloadPurgedAt} IS NULL OR (isfinite(${t.payloadPurgedAt}) AND ${t.payloadPurgedAt} >= ${t.createdAt}))
    AND (${t.leaseExpiresAt} IS NULL OR isfinite(${t.leaseExpiresAt}))
    AND (${t.lastAttemptAt} IS NULL OR isfinite(${t.lastAttemptAt}))
    AND (${t.acceptedAt} IS NULL OR isfinite(${t.acceptedAt}))
    AND (${t.skippedAt} IS NULL OR isfinite(${t.skippedAt}))
    AND (${t.failedAt} IS NULL OR isfinite(${t.failedAt}))`,
    ),
  ],
);

// Portable delivery metadata. Domain and subscription rows remain Web-owned.
export const staffNoticeDelivery = pgTable('staff_notice_delivery', {
  id: uuid('id').primaryKey(),
  noticeId: uuid('notice_id'),
  noticeScope: text('notice_scope', { enum: ['general-support', 'tax-filing-case'] }).notNull().default('general-support'),
  testRequestId: uuid('test_request_id'),
  channel: text('channel', { enum: ['email', 'push'] }).notNull(),
  subscriptionId: uuid('subscription_id'),
  recipientEmail: text('recipient_email'),
  locale: text('locale', { enum: ['en', 'sw'] }).notNull(),
  state: text('state', { enum: ['pending', 'sending', 'accepted', 'skipped', 'failed'] }).notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  attemptToken: uuid('attempt_token'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  reason: text('reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (t) => [
  index('staff_notice_delivery_test_recent_ix').on(t.subscriptionId, t.createdAt).where(sql`${t.testRequestId} IS NOT NULL`),
  check('staff_notice_delivery_source_ck', sql`(${t.noticeId} IS NOT NULL AND ${t.testRequestId} IS NULL)
    OR (${t.noticeId} IS NULL AND ${t.testRequestId} IS NOT NULL AND ${t.channel} = 'push')`),
  check('staff_notice_delivery_scope_ck', sql`${t.noticeScope} IN ('general-support','tax-filing-case')
    AND (${t.noticeScope} <> 'tax-filing-case' OR (${t.noticeId} IS NOT NULL AND ${t.channel} = 'email'))`),
  check('staff_notice_delivery_channel_ck', sql`(${t.channel} = 'email' AND ${t.subscriptionId} IS NULL
    AND ${t.recipientEmail} IS NOT NULL AND ${t.recipientEmail} ~ '[^[:space:]]'
    AND ${t.recipientEmail} !~ '[[:cntrl:]]' AND octet_length(${t.recipientEmail}) <= 320)
    OR (${t.channel} = 'push' AND ${t.subscriptionId} IS NOT NULL AND ${t.recipientEmail} IS NULL)`),
  check('staff_notice_delivery_locale_ck', sql`${t.locale} IN ('en','sw')`),
  check('staff_notice_delivery_attempts_ck', sql`${t.attempts} BETWEEN 0 AND 3`),
  check('staff_notice_delivery_state_ck', sql`(${t.state} = 'sending' AND ${t.attemptToken} IS NOT NULL
    AND ${t.leaseExpiresAt} IS NOT NULL AND ${t.completedAt} IS NULL AND ${t.reason} IS NULL)
    OR (${t.state} = 'pending' AND ${t.attemptToken} IS NULL AND ${t.leaseExpiresAt} IS NULL AND ${t.completedAt} IS NULL AND ${t.reason} IS NULL)
    OR (${t.state} IN ('accepted','skipped','failed') AND ${t.attemptToken} IS NULL AND ${t.leaseExpiresAt} IS NULL
      AND ${t.completedAt} IS NOT NULL AND ((${t.state} = 'accepted' AND ${t.reason} IS NULL)
        OR (${t.state} <> 'accepted' AND ${t.reason} IS NOT NULL)))`),
]);
