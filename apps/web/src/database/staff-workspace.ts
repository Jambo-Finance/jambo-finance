import { sql } from 'drizzle-orm';
import { pgTable, text, uuid, boolean, integer, timestamp, index, uniqueIndex, check } from 'drizzle-orm/pg-core';
import { user } from './authentication';

const userRef = (name: string) => text(name).references(() => user.id, { onDelete: 'restrict' });
const instant = (name: string) => timestamp(name, { withTimezone: true }).notNull().default(sql`clock_timestamp()`);

export const workspaceMembership = pgTable('staff_workspace_membership', {
  userId: userRef('user_id').primaryKey(),
  role: text('role', { enum: ['admin', 'staff'] }).notNull().default('staff'),
  state: text('state', { enum: ['active', 'revoked'] }).notNull(),
  revision: integer('revision').notNull().default(1),
  createdAt: instant('created_at'),
  updatedAt: instant('updated_at'),
}, t => [
  check('workspace_membership_role_ck', sql`${t.role} IN ('admin','staff')`),
  check('workspace_membership_state_ck', sql`${t.state} IN ('active','revoked')`),
  check('workspace_membership_revision_ck', sql`${t.revision} > 0`),
  index('workspace_membership_list_ix').on(t.role, t.state, t.userId),
]);

export const workspaceInvitation = pgTable('staff_workspace_invitation', {
  id: uuid('id').defaultRandom().primaryKey(),
  email: text('email').notNull(),
  tokenHash: text('token_hash').notNull(),
  state: text('state', { enum: ['pending', 'accepted', 'cancelled'] }).notNull().default('pending'),
  canHandleCaseConversations: boolean('can_handle_case_conversations').notNull().default(false),
  invitedByUserId: userRef('invited_by_user_id').notNull(),
  acceptedByUserId: userRef('accepted_by_user_id'),
  revision: integer('revision').notNull().default(1),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: instant('created_at'),
  updatedAt: instant('updated_at'),
}, t => [
  check('workspace_invitation_state_ck', sql`${t.state} IN ('pending','accepted','cancelled')`),
  check('workspace_invitation_email_ck', sql`${t.email} = lower(${t.email}) AND octet_length(${t.email}) BETWEEN 3 AND 254`),
  check('workspace_invitation_hash_ck', sql`${t.tokenHash} ~ '^[a-f0-9]{64}$'`),
  check('workspace_invitation_revision_ck', sql`${t.revision} > 0`),
  check('workspace_invitation_acceptance_ck', sql`(${t.state} = 'accepted') = (${t.acceptedByUserId} IS NOT NULL)`),
  uniqueIndex('workspace_invitation_hash_uq').on(t.tokenHash),
  uniqueIndex('workspace_invitation_pending_email_uq').on(t.email).where(sql`${t.state} = 'pending'`),
  index('workspace_invitation_list_ix').on(t.createdAt, t.id),
]);

export const workspaceAdminRemoval = pgTable('staff_workspace_admin_removal', {
  id: uuid('id').defaultRandom().primaryKey(),
  requestedByUserId: userRef('requested_by_user_id').notNull(),
  targetUserId: userRef('target_user_id').notNull(),
  targetMembershipRevision: integer('target_membership_revision').notNull(),
  reason: text('reason').notNull(),
  state: text('state', { enum: ['pending', 'accepted', 'rejected'] }).notNull().default('pending'),
  revision: integer('revision').notNull().default(1),
  respondedAt: timestamp('responded_at', { withTimezone: true }),
  createdAt: instant('created_at'),
}, t => [
  check('workspace_removal_actors_ck', sql`${t.requestedByUserId} <> ${t.targetUserId}`),
  check('workspace_removal_state_ck', sql`${t.state} IN ('pending','accepted','rejected')`),
  check('workspace_removal_revision_ck', sql`${t.revision} > 0 AND ${t.targetMembershipRevision} > 0`),
  check('workspace_removal_reason_ck', sql`octet_length(${t.reason}) BETWEEN 1 AND 1024 AND ${t.reason} ~ '[^[:space:]]'`),
  check('workspace_removal_response_ck', sql`(${t.state} = 'pending') = (${t.respondedAt} IS NULL)`),
  uniqueIndex('workspace_removal_pending_pair_uq').on(t.requestedByUserId, t.targetUserId).where(sql`${t.state} = 'pending'`),
]);

export const workspaceEvent = pgTable('staff_workspace_event', {
  id: uuid('id').defaultRandom().primaryKey(),
  actorKind: text('actor_kind', { enum: ['user', 'operator'] }).notNull().default('user'),
  actorUserId: userRef('actor_user_id'),
  actorSessionId: text('actor_session_id'),
  operatorRole: text('operator_role'),
  targetUserId: userRef('target_user_id'),
  action: text('action').notNull(),
  requestId: uuid('request_id').notNull(),
  payloadHash: text('payload_hash').notNull(),
  resourceId: text('resource_id').notNull(),
  revision: integer('revision').notNull(),
  reason: text('reason'),
  occurredAt: instant('occurred_at'),
}, t => [
  check('workspace_event_hash_ck', sql`${t.payloadHash} ~ '^[a-f0-9]{64}$'`),
  check('workspace_event_revision_ck', sql`${t.revision} > 0`),
  check('workspace_event_reason_ck', sql`${t.reason} IS NULL OR (octet_length(${t.reason}) BETWEEN 1 AND 1024 AND ${t.reason} ~ '[^[:space:]]')`),
  check('workspace_event_actor_ck', sql`(${t.actorKind} = 'user' AND ${t.actorUserId} IS NOT NULL AND ${t.actorSessionId} IS NOT NULL AND ${t.operatorRole} IS NULL AND ${t.action} <> 'workspace.bootstrapped') OR (${t.actorKind} = 'operator' AND ${t.actorUserId} IS NULL AND ${t.actorSessionId} IS NULL AND ${t.operatorRole} IS NOT NULL AND octet_length(${t.operatorRole}) BETWEEN 1 AND 63 AND ${t.action} = 'workspace.bootstrapped' AND ${t.targetUserId} IS NOT NULL)`),
  check('workspace_event_action_ck', sql`${t.action} IN ('workspace.bootstrapped','invitation.created','invitation.resent','invitation.cancelled','invitation.accepted','staff.revoked','admin.removal_requested','admin.removal_accepted','admin.removal_rejected','staff.password_reset_requested')`),
  uniqueIndex('workspace_event_request_uq').on(t.actorUserId, t.requestId),
  uniqueIndex('workspace_event_bootstrap_target_uq').on(t.targetUserId).where(sql`${t.action} = 'workspace.bootstrapped'`),
  index('workspace_event_target_ix').on(t.targetUserId, t.occurredAt, t.id),
]);
