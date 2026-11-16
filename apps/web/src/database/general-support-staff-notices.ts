import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { generalSupportClaimRequest } from './general-support-claims';
import { generalSupportTicket } from './general-support';

export const generalSupportStaffNoticeKinds = [
  'claim-requested', 'claim-approved', 'claim-declined', 'claim-superseded', 'assigned', 'requester-reply',
] as const;

export const generalSupportStaffNotice = pgTable('general_support_staff_notice', {
  id: uuid('id').defaultRandom().primaryKey(),
  ticketId: uuid('ticket_id').notNull(),
  claimId: uuid('claim_id'),
  kind: text('kind', { enum: generalSupportStaffNoticeKinds }).notNull(),
  sourceId: uuid('source_id').notNull(),
  recipientUserId: text('recipient_user_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
  recipientRole: text('recipient_role', { enum: ['admin', 'staff'] }).notNull(),
  staffRevision: integer('staff_revision').notNull(),
  membershipRevision: integer('membership_revision').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, t => [
  foreignKey({ name: 'general_support_staff_notice_ticket_fk', columns: [t.ticketId],
    foreignColumns: [generalSupportTicket.id] }).onDelete('restrict'),
  foreignKey({ name: 'general_support_staff_notice_claim_fk', columns: [t.claimId],
    foreignColumns: [generalSupportClaimRequest.id] }).onDelete('restrict'),
  uniqueIndex('general_support_staff_notice_source_uq').on(t.kind, t.sourceId, t.recipientUserId),
  index('general_support_staff_notice_recipient_ix')
    .on(t.recipientUserId, t.recipientRole, t.staffRevision, t.membershipRevision, t.createdAt.desc(), t.id.desc()),
  check('general_support_staff_notice_shape_ck', sql`
    (${t.kind} IN ('claim-requested','claim-approved','claim-declined','claim-superseded')
      AND ${t.claimId} IS NOT NULL AND ${t.claimId} = ${t.sourceId})
    OR (${t.kind} IN ('assigned','requester-reply') AND ${t.claimId} IS NULL)`),
  check('general_support_staff_notice_authority_ck', sql`
    ${t.recipientRole} IN ('admin','staff') AND ${t.staffRevision} > 0 AND ${t.membershipRevision} > 0
    AND (${t.recipientRole} <> 'admin' OR ${t.staffRevision} = ${t.membershipRevision})
    AND (${t.kind} <> 'claim-requested' OR ${t.recipientRole} = 'admin')
    AND (${t.kind} NOT IN ('claim-approved','claim-declined','claim-superseded') OR ${t.recipientRole} = 'staff')`),
  check('general_support_staff_notice_time_ck', sql`isfinite(${t.createdAt})`),
]);
