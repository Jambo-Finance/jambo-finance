import { sql } from 'drizzle-orm';
import {
  pgTable, text, uuid, integer, bigint, timestamp,
  uniqueIndex, unique, index, check, foreignKey,
} from 'drizzle-orm/pg-core';
import { user } from './authentication';

const userRef = (name: string) =>
  text(name).references(() => user.id, { onDelete: 'restrict' });
const instant = (name: string) =>
  timestamp(name, { withTimezone: true })
    .notNull().default(sql`clock_timestamp()`);

// Ordinary Staff approval belongs to one retained Workspace membership generation.
// Current Workspace Admin authority is checked separately; there is no duplicate
// general-support founder role or promotion flag in this table.
export const generalSupportStaffAccess = pgTable('general_support_staff_access', {
  userId: userRef('user_id').primaryKey(),
  status: text('status', { enum: ['active', 'suspended'] })
    .notNull().default('suspended'),
  membershipRevision: integer('membership_revision').notNull(),
  revision: integer('revision').notNull().default(1),
  createdAt: instant('created_at'),
  updatedAt: instant('updated_at'),
}, (t) => [
  check('general_support_staff_status_ck', sql`${t.status} IN ('active', 'suspended')`),
  check('general_support_staff_membership_revision_ck', sql`${t.membershipRevision} > 0`),
  check('general_support_staff_revision_ck', sql`${t.revision} > 0`),
  check('general_support_staff_time_ck', sql`isfinite(${t.createdAt}) AND isfinite(${t.updatedAt})`),
]);

export const generalSupportTicket = pgTable('general_support_ticket', {
  id: uuid('id').defaultRandom().primaryKey(),
  requesterUserId: userRef('requester_user_id'),
  requesterGuestId: uuid('requester_guest_id'),
  requesterEmail: text('requester_email').notNull(),
  subject: text('subject').notNull(),
  creationRequestId: uuid('creation_request_id').notNull(),
  status: text('status', { enum: ['open', 'resolved'] }).notNull().default('open'),
  assigneeUserId: text('assignee_user_id'),
  assigneeRole: text('assignee_role', { enum: ['admin', 'staff'] }),
  assigneeStaffRevision: integer('assignee_staff_revision'),
  assigneeMembershipRevision: integer('assignee_membership_revision'),
  revision: integer('revision').notNull().default(1),
  lastMessageNumber: bigint('last_message_number', { mode: 'bigint' })
    .notNull().default(sql`0`),
  createdAt: instant('created_at'),
  updatedAt: instant('updated_at'),
  resolvedByUserId: userRef('resolved_by_user_id'),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
}, (t) => [
  foreignKey({ name: 'general_support_ticket_assignee_fk',
    columns: [t.assigneeUserId], foreignColumns: [user.id],
  }).onDelete('restrict'),
  check('general_support_ticket_requester_ck', sql`
    (${t.requesterUserId} IS NOT NULL AND ${t.requesterGuestId} IS NULL)
    OR (${t.requesterUserId} IS NULL AND ${t.requesterGuestId} IS NOT NULL)
  `),
  // Contact proof is validated by the service; an email string is not authority.
  check('general_support_ticket_email_ck', sql`
    ${t.requesterEmail} ~ '[^[:space:]]'
    AND ${t.requesterEmail} !~ '[[:cntrl:]]'
    AND octet_length(${t.requesterEmail}) <= 320
  `),
  check('general_support_ticket_subject_ck', sql`
    ${t.subject} ~ '[^[:space:]]' AND octet_length(${t.subject}) <= 512
  `),
  check('general_support_ticket_status_ck', sql`${t.status} IN ('open', 'resolved')`),
  check('general_support_ticket_assignee_ck', sql`
    (${t.assigneeUserId} IS NULL AND ${t.assigneeRole} IS NULL AND ${t.assigneeStaffRevision} IS NULL
      AND ${t.assigneeMembershipRevision} IS NULL)
    OR (${t.assigneeUserId} IS NOT NULL AND ${t.assigneeRole} IS NOT NULL
      AND ${t.assigneeRole} IN ('admin','staff') AND ${t.assigneeStaffRevision} IS NOT NULL
      AND ${t.assigneeMembershipRevision} IS NOT NULL
      AND ${t.assigneeStaffRevision} > 0 AND ${t.assigneeMembershipRevision} > 0)
  `),
  check('general_support_ticket_revision_ck', sql`${t.revision} > 0`),
  check('general_support_ticket_message_number_ck', sql`${t.lastMessageNumber} >= 0`),
  check('general_support_ticket_resolution_ck', sql`
    (${t.status} = 'open' AND ${t.resolvedByUserId} IS NULL AND ${t.resolvedAt} IS NULL)
    OR (${t.status} = 'resolved' AND ${t.resolvedByUserId} IS NOT NULL
      AND ${t.resolvedAt} IS NOT NULL)
  `),
  check('general_support_ticket_time_ck', sql`
    isfinite(${t.createdAt}) AND isfinite(${t.updatedAt})
    AND (${t.resolvedAt} IS NULL OR isfinite(${t.resolvedAt}))
  `),
  uniqueIndex('general_support_ticket_user_request_uq')
    .on(t.requesterUserId, t.creationRequestId)
    .where(sql`${t.requesterUserId} IS NOT NULL`),
  uniqueIndex('general_support_ticket_guest_uq').on(t.requesterGuestId)
    .where(sql`${t.requesterGuestId} IS NOT NULL`),
  unique('general_support_ticket_guest_pair_uq').on(t.id, t.requesterGuestId),
  index('general_support_ticket_requester_ix').on(t.requesterUserId, t.createdAt, t.id)
    .where(sql`${t.requesterUserId} IS NOT NULL`),
  index('general_support_ticket_queue_ix').on(t.status, t.updatedAt, t.id),
]);

export const generalSupportMessage = pgTable('general_support_message', {
  id: uuid('id').defaultRandom().primaryKey(),
  ticketId: uuid('ticket_id').notNull()
    .references(() => generalSupportTicket.id, { onDelete: 'restrict' }),
  messageNumber: bigint('message_number', { mode: 'bigint' }).notNull(),
  authorUserId: userRef('author_user_id'),
  authorGuestId: uuid('author_guest_id'),
  authorRole: text('author_role', { enum: ['admin', 'staff', 'requester', 'guest'] }).notNull(),
  requestId: uuid('request_id').notNull(),
  body: text('body').notNull(),
  createdAt: instant('created_at'),
}, (t) => [
  foreignKey({ name: 'general_support_message_guest_fk',
    columns: [t.ticketId, t.authorGuestId],
    foreignColumns: [generalSupportTicket.id, generalSupportTicket.requesterGuestId],
  }).onDelete('restrict'),
  check('general_support_message_author_ck', sql`
    (${t.authorUserId} IS NOT NULL AND ${t.authorGuestId} IS NULL
      AND ${t.authorRole} IN ('admin','staff','requester'))
    OR (${t.authorUserId} IS NULL AND ${t.authorGuestId} IS NOT NULL AND ${t.authorRole} = 'guest')
  `),
  check('general_support_message_number_ck', sql`${t.messageNumber} > 0`),
  check('general_support_message_body_ck', sql`
    ${t.body} ~ '[^[:space:]]' AND octet_length(${t.body}) <= 32768
  `),
  check('general_support_message_time_ck', sql`isfinite(${t.createdAt})`),
  uniqueIndex('general_support_message_number_uq').on(t.ticketId, t.messageNumber),
  unique('general_support_message_ticket_pair_uq').on(t.ticketId, t.id),
  uniqueIndex('general_support_message_user_request_uq')
    .on(t.ticketId, t.authorUserId, t.requestId)
    .where(sql`${t.authorUserId} IS NOT NULL`),
  uniqueIndex('general_support_message_guest_request_uq')
    .on(t.ticketId, t.authorGuestId, t.requestId)
    .where(sql`${t.authorGuestId} IS NOT NULL`),
]);

export type GeneralSupportAction =
  | 'ticket.created' | 'message.created' | 'ticket.assigned'
  | 'ticket.resolved' | 'ticket.reopened' | 'staff.approved' | 'staff.revoked';

// Guest contact proof is recorded truthfully, without a synthetic Auth identity.
export const generalSupportEvent = pgTable('general_support_event', {
  id: uuid('id').defaultRandom().primaryKey(),
  ticketId: uuid('ticket_id')
    .references(() => generalSupportTicket.id, { onDelete: 'restrict' }),
  actorKind: text('actor_kind', { enum: ['user', 'guest'] }).notNull(),
  actorUserId: userRef('actor_user_id'),
  actorSessionId: text('actor_session_id'), // Correlation only; never a session token.
  actorGuestId: uuid('actor_guest_id'),
  actorProofId: uuid('actor_proof_id'), // Correlation only; never the proof secret.
  requestId: uuid('request_id').notNull(),
  action: text('action').$type<GeneralSupportAction>().notNull(),
  previousRevision: integer('previous_revision'),
  revision: integer('revision').notNull(),
  targetStaffUserId: text('target_staff_user_id'),
  targetStaffRevision: integer('target_staff_revision'),
  targetMembershipRevision: integer('target_membership_revision'),
  messageId: uuid('message_id'),
  createdAt: instant('created_at'),
}, (t) => [
  foreignKey({ name: 'general_support_event_target_fk',
    columns: [t.targetStaffUserId], foreignColumns: [user.id],
  }).onDelete('restrict'),
  foreignKey({ name: 'general_support_event_guest_fk',
    columns: [t.ticketId, t.actorGuestId],
    foreignColumns: [generalSupportTicket.id, generalSupportTicket.requesterGuestId],
  }).onDelete('restrict'),
  foreignKey({ name: 'general_support_event_message_fk',
    columns: [t.ticketId, t.messageId],
    foreignColumns: [generalSupportMessage.ticketId, generalSupportMessage.id],
  }).onDelete('restrict'),
  check('general_support_event_actor_kind_ck', sql`${t.actorKind} IN ('user', 'guest')`),
  check('general_support_event_actor_ck', sql`
    (${t.actorKind} = 'user' AND ${t.actorUserId} IS NOT NULL
      AND ${t.actorSessionId} IS NOT NULL AND ${t.actorSessionId} ~ '[^[:space:]]'
      AND ${t.actorGuestId} IS NULL AND ${t.actorProofId} IS NULL)
    OR (${t.actorKind} = 'guest' AND ${t.actorUserId} IS NULL
      AND ${t.actorSessionId} IS NULL AND ${t.actorGuestId} IS NOT NULL
      AND ${t.actorProofId} IS NOT NULL
      AND ${t.action} IN ('ticket.created', 'message.created', 'ticket.reopened'))
  `),
  check('general_support_event_action_ck', sql`${t.action} IN (
    'ticket.created', 'message.created', 'ticket.assigned',
    'ticket.resolved', 'ticket.reopened', 'staff.approved', 'staff.revoked'
  )`),
  check('general_support_event_revision_ck', sql`
    (${t.action} = 'ticket.created' AND ${t.previousRevision} IS NULL AND ${t.revision} = 1)
    OR (${t.action} IN ('message.created', 'ticket.assigned', 'ticket.resolved', 'ticket.reopened')
      AND ${t.previousRevision} IS NOT NULL
      AND ${t.previousRevision} > 0 AND ${t.revision} > 0
      AND ${t.revision}::bigint = ${t.previousRevision}::bigint + 1)
    OR (${t.action} IN ('staff.approved', 'staff.revoked')
      AND ${t.previousRevision} IS NOT NULL AND ${t.previousRevision} >= 0
      AND (${t.action} = 'staff.approved' OR ${t.previousRevision} > 0)
      AND ${t.revision} > 0
      AND ${t.revision}::bigint = ${t.previousRevision}::bigint + 1)
  `),
  check('general_support_event_target_ck', sql`
    (${t.targetStaffUserId} IS NULL AND ${t.targetStaffRevision} IS NULL
      AND ${t.targetMembershipRevision} IS NULL)
    OR (${t.targetStaffUserId} IS NOT NULL AND ${t.targetStaffRevision} IS NOT NULL
      AND ${t.targetMembershipRevision} IS NOT NULL
      AND ${t.targetStaffRevision} > 0 AND ${t.targetMembershipRevision} > 0)
  `),
  check('general_support_event_shape_ck', sql`
    (${t.action} IN ('ticket.created', 'message.created') AND ${t.ticketId} IS NOT NULL
      AND ${t.messageId} IS NOT NULL AND ${t.targetStaffUserId} IS NULL
      AND ${t.targetStaffRevision} IS NULL AND ${t.targetMembershipRevision} IS NULL)
    OR (${t.action} = 'ticket.assigned' AND ${t.ticketId} IS NOT NULL AND ${t.messageId} IS NULL
      AND ${t.targetStaffUserId} IS NOT NULL AND ${t.targetStaffRevision} IS NOT NULL
      AND ${t.targetMembershipRevision} IS NOT NULL)
    OR (${t.action} IN ('ticket.resolved', 'ticket.reopened') AND ${t.ticketId} IS NOT NULL
      AND ${t.messageId} IS NULL AND ${t.targetStaffUserId} IS NULL
      AND ${t.targetStaffRevision} IS NULL AND ${t.targetMembershipRevision} IS NULL)
    OR (${t.action} IN ('staff.approved', 'staff.revoked') AND ${t.ticketId} IS NULL
      AND ${t.actorKind} = 'user' AND ${t.messageId} IS NULL
      AND ${t.targetStaffUserId} IS NOT NULL AND ${t.targetStaffRevision} IS NOT NULL
      AND ${t.targetMembershipRevision} IS NOT NULL AND ${t.targetStaffRevision} = ${t.revision})
  `),
  check('general_support_event_time_ck', sql`isfinite(${t.createdAt})`),
  uniqueIndex('general_support_event_user_request_uq')
    .on(t.ticketId, t.actorUserId, t.requestId)
    .where(sql`${t.actorKind} = 'user'`),
  uniqueIndex('general_support_event_guest_request_uq')
    .on(t.ticketId, t.actorGuestId, t.requestId)
    .where(sql`${t.actorKind} = 'guest'`),
  uniqueIndex('general_support_event_access_request_uq')
    .on(t.actorUserId, t.requestId)
    .where(sql`${t.ticketId} IS NULL AND ${t.actorKind} = 'user'`),
  uniqueIndex('general_support_event_access_revision_uq')
    .on(t.targetStaffUserId, t.revision)
    .where(sql`${t.action} IN ('staff.approved', 'staff.revoked')`),
  index('general_support_event_ticket_time_ix').on(t.ticketId, t.createdAt, t.id),
]);
