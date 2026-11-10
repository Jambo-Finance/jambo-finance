import { sql } from 'drizzle-orm';
import { pgTable, uuid, text, integer, boolean, timestamp, index, uniqueIndex, check } from 'drizzle-orm/pg-core';

const instant = (name: string) => timestamp(name, { withTimezone: true }).notNull().default(sql`clock_timestamp()`);

/** A browser-bound reservation exists before the ticket. ticket_id therefore
 * deliberately has no FK to a possibly absent ticket; the provider validates
 * scope and the ticket service establishes the exact guest pair on creation. */
export const generalSupportGuestAccess = pgTable('general_support_guest_access', {
  id: uuid('id').defaultRandom().primaryKey(),
  viewerId: uuid('viewer_id').notNull().defaultRandom(),
  ticketId: uuid('ticket_id').notNull(), guestId: uuid('guest_id').notNull(),
  email: text('email').notNull(), browserDigest: text('browser_digest').notNull(),
  existingTicket: boolean('existing_ticket').notNull().default(false),
  state: text('state', { enum: ['pending', 'verified', 'closed'] }).notNull().default('pending'),
  revision: integer('revision').notNull().default(1),
  challengeGeneration: integer('challenge_generation').notNull().default(1),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  createdAt: instant('created_at'), updatedAt: instant('updated_at'),
}, t => [
  uniqueIndex('general_support_guest_viewer_uq').on(t.viewerId),
  uniqueIndex('general_support_guest_browser_uq').on(t.browserDigest).where(sql`${t.state} <> 'closed'`),
  index('general_support_guest_contact_ix').on(t.ticketId, t.guestId, t.email),
  check('general_support_guest_digest_ck', sql`${t.browserDigest} ~ '^[a-f0-9]{64}$'`),
  check('general_support_guest_state_ck', sql`${t.state} IN ('pending','verified','closed')`),
  check('general_support_guest_revision_ck', sql`${t.revision} > 0 AND ${t.challengeGeneration} > 0`),
  check('general_support_guest_email_ck', sql`octet_length(${t.email}) BETWEEN 3 AND 254 AND ${t.email} !~ '[[:cntrl:]]'`),
  check('general_support_guest_proof_ck', sql`
    (${t.state} = 'pending' AND ${t.verifiedAt} IS NULL AND ${t.expiresAt} IS NULL)
    OR (${t.state} = 'verified' AND ${t.verifiedAt} IS NOT NULL AND ${t.expiresAt} IS NOT NULL AND ${t.expiresAt} > ${t.verifiedAt})
    OR (${t.state} = 'closed' AND ((${t.verifiedAt} IS NULL AND ${t.expiresAt} IS NULL)
      OR (${t.verifiedAt} IS NOT NULL AND ${t.expiresAt} IS NOT NULL AND ${t.expiresAt} > ${t.verifiedAt})))`),
  check('general_support_guest_closed_ck', sql`(${t.state} = 'closed') = (${t.closedAt} IS NOT NULL)`),
  check('general_support_guest_time_ck', sql`isfinite(${t.createdAt}) AND isfinite(${t.updatedAt})
    AND ${t.updatedAt} >= ${t.createdAt}
    AND (${t.verifiedAt} IS NULL OR (isfinite(${t.verifiedAt}) AND ${t.verifiedAt} >= ${t.createdAt}))
    AND (${t.expiresAt} IS NULL OR (isfinite(${t.expiresAt}) AND ${t.expiresAt} <= ${t.verifiedAt} + interval '30 minutes'))
    AND (${t.closedAt} IS NULL OR (isfinite(${t.closedAt}) AND ${t.closedAt} >= ${t.createdAt}
      AND (${t.verifiedAt} IS NULL OR ${t.closedAt} >= ${t.verifiedAt})))`),
]);

export const generalSupportGuestChallenge = pgTable('general_support_guest_challenge', {
  id: uuid('id').defaultRandom().primaryKey(),
  accessId: uuid('access_id').notNull().references(() => generalSupportGuestAccess.id, { onDelete: 'restrict' }),
  generation: integer('generation').notNull(), recipientEmail: text('recipient_email').notNull(),
  codeDigest: text('code_digest').notNull(), eligible: boolean('eligible').notNull(),
  requestId: uuid('request_id').notNull(), attempts: integer('attempts').notNull().default(0),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }), supersededAt: timestamp('superseded_at', { withTimezone: true }),
  verifiedRequestId: uuid('verified_request_id'), verifiedRequestDigest: text('verified_request_digest'),
  lastAttemptRequestId: uuid('last_attempt_request_id'), lastAttemptDigest: text('last_attempt_digest'),
  createdAt: instant('created_at'),
}, t => [
  uniqueIndex('general_support_guest_challenge_request_uq').on(t.accessId, t.requestId),
  uniqueIndex('general_support_guest_challenge_generation_uq').on(t.accessId, t.generation),
  check('general_support_guest_attempts_ck', sql`${t.attempts} BETWEEN 0 AND 5 AND ${t.generation} > 0`),
  check('general_support_guest_code_digest_ck', sql`${t.codeDigest} ~ '^[a-f0-9]{64}$'`),
  check('general_support_guest_redemption_ck', sql`
    (${t.consumedAt} IS NULL AND ${t.verifiedRequestId} IS NULL AND ${t.verifiedRequestDigest} IS NULL)
    OR (${t.consumedAt} IS NOT NULL AND ${t.verifiedRequestId} IS NOT NULL
      AND ${t.verifiedRequestDigest} IS NOT NULL AND ${t.verifiedRequestDigest} ~ '^[a-f0-9]{64}$')`),
  check('general_support_guest_attempt_key_ck', sql`
    (${t.lastAttemptRequestId} IS NULL AND ${t.lastAttemptDigest} IS NULL)
    OR (${t.lastAttemptRequestId} IS NOT NULL AND ${t.lastAttemptDigest} IS NOT NULL
      AND ${t.lastAttemptDigest} ~ '^[a-f0-9]{64}$')`),
  check('general_support_guest_challenge_time_ck', sql`isfinite(${t.createdAt}) AND isfinite(${t.expiresAt})
    AND ${t.expiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.createdAt} + interval '10 minutes'
    AND (${t.consumedAt} IS NULL OR (isfinite(${t.consumedAt}) AND ${t.consumedAt} >= ${t.createdAt}))
    AND (${t.supersededAt} IS NULL OR (isfinite(${t.supersededAt}) AND ${t.supersededAt} >= ${t.createdAt}))`),
]);

/** HMAC-derived email/client/global keys; never raw recipient or IP data. */
export const generalSupportGuestBudget = pgTable('general_support_guest_budget', {
  key: text('key').primaryKey(), windowStartedAt: instant('window_started_at'),
  count: integer('count').notNull().default(0),
}, t => [check('general_support_guest_budget_ck', sql`${t.key} ~ '^[a-f0-9]{64}$' AND ${t.count} >= 0
  AND isfinite(${t.windowStartedAt})`)]);
