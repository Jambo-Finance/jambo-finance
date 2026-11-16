import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { generalSupportTicket } from './general-support';

export const generalSupportClaimRequest = pgTable('general_support_claim_request', {
  id: uuid('id').defaultRandom().primaryKey(),
  ticketId: uuid('ticket_id').notNull(),
  requesterUserId: text('requester_user_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
  staffRevision: integer('staff_revision').notNull(),
  membershipRevision: integer('membership_revision').notNull(),
  requestedTicketRevision: integer('requested_ticket_revision').notNull(),
  requestId: uuid('request_id').notNull(),
  requestSessionId: text('request_session_id').notNull(),
  state: text('state', { enum: ['pending', 'approved', 'declined', 'superseded'] }).notNull().default('pending'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  decidedByUserId: text('decided_by_user_id').references(() => user.id, { onDelete: 'restrict' }),
  decisionSessionId: text('decision_session_id'),
  decisionRequestId: uuid('decision_request_id'),
  decisionTicketRevision: integer('decision_ticket_revision'),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
}, t => [
  foreignKey({ name: 'general_support_claim_request_ticket_fk', columns: [t.ticketId],
    foreignColumns: [generalSupportTicket.id] }).onDelete('restrict'),
  uniqueIndex('general_support_claim_request_retry_uq').on(t.ticketId, t.requesterUserId, t.requestId),
  uniqueIndex('general_support_claim_request_pending_uq').on(t.ticketId, t.requesterUserId)
    .where(sql`${t.state} = 'pending'`),
  uniqueIndex('general_support_claim_request_decision_uq').on(t.ticketId, t.decidedByUserId, t.decisionRequestId)
    .where(sql`${t.decisionRequestId} IS NOT NULL`),
  index('general_support_claim_request_ticket_ix').on(t.ticketId, t.state, t.id),
  check('general_support_claim_request_revision_ck', sql`
    ${t.staffRevision} > 0 AND ${t.membershipRevision} > 0 AND ${t.requestedTicketRevision} > 0
    AND (${t.decisionTicketRevision} IS NULL OR ${t.decisionTicketRevision} > 0)`),
  check('general_support_claim_request_state_ck', sql`
    (${t.state} = 'pending' AND ${t.decidedAt} IS NULL
      OR ${t.state} IN ('approved','declined','superseded') AND ${t.decidedAt} IS NOT NULL)
    AND (
      ${t.state} IN ('approved','declined') AND ${t.decidedByUserId} IS NOT NULL
        AND ${t.decisionSessionId} IS NOT NULL AND ${t.decisionRequestId} IS NOT NULL
        AND ${t.decisionTicketRevision} IS NOT NULL
      OR ${t.state} IN ('pending','superseded') AND ${t.decidedByUserId} IS NULL
        AND ${t.decisionSessionId} IS NULL AND ${t.decisionRequestId} IS NULL
        AND ${t.decisionTicketRevision} IS NULL
    )`),
]);
