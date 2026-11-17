import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCase } from './tax-filing-cases';

const workerLevels = ['junior', 'senior'] as const;
const pickupStates = ['pending', 'assigned', 'declined', 'withdrawn', 'expired', 'ineligible'] as const;
const actionOperations = ['pickup', 'approve', 'decline', 'withdraw', 'activateBackup', 'join', 'takeOver', 'reassign'] as const;
const userRef = (name: string) => text(name).references(() => user.id, { onDelete: 'restrict' });
const timestampWithZone = (name: string) => timestamp(name, { withTimezone: true });
const instant = (name: string) => timestampWithZone(name).notNull().default(sql`clock_timestamp()`);

// Preparation approval is scoped to a current Workspace membership and is
// independent of support grants.
export const preparationWorker = pgTable('tax_filing_preparation_worker', {
  userId: userRef('user_id').primaryKey(),
  membershipRevision: integer('membership_revision').notNull(),
  scopeKey: text('scope_key').notNull(),
  level: text('level', { enum: workerLevels }).notNull(),
  revokedAt: timestampWithZone('revoked_at'),
}, t => [
  check('preparation_worker_revision_ck', sql`${t.membershipRevision} > 0`),
  check('preparation_worker_scope_ck', sql`octet_length(${t.scopeKey}) <= 128 AND ${t.scopeKey} ~ '[^[:space:]]'`),
  check('preparation_worker_level_ck', sql`${t.level} IN ('junior', 'senior')`),
  check('preparation_worker_revoked_at_ck', sql`${t.revokedAt} IS NULL OR isfinite(${t.revokedAt})`),
]);

export const preparationCase = pgTable('tax_filing_preparation_case', {
  caseId: uuid('case_id').primaryKey().references(() => taxFilingCase.id, { onDelete: 'restrict' }),
  scopeKey: text('scope_key').notNull(),
  consentCurrent: boolean('consent_current').notNull().default(false),
  readinessCurrent: boolean('readiness_current').notNull().default(false),
  primaryApproverId: userRef('primary_approver_id').notNull(),
  backupApproverId: userRef('backup_approver_id').notNull(),
  operationsUserId: userRef('operations_user_id').notNull(),
}, t => [
  check('preparation_case_scope_ck', sql`octet_length(${t.scopeKey}) <= 128 AND ${t.scopeKey} ~ '[^[:space:]]'`),
  check('preparation_case_distinct_approvers_ck', sql`${t.primaryApproverId} <> ${t.backupApproverId}`),
  index('preparation_case_available_ix').on(t.scopeKey, t.caseId)
    .where(sql`${t.consentCurrent} AND ${t.readinessCurrent}`),
  index('preparation_case_operations_ix').on(t.operationsUserId, t.caseId),
]);

export const preparationPickup = pgTable('tax_filing_preparation_pickup', {
  id: uuid('id').primaryKey(),
  caseId: uuid('case_id').notNull(),
  workerId: userRef('worker_id').notNull(),
  workerRevision: integer('worker_revision').notNull(),
  state: text('state', { enum: pickupStates }).notNull(),
  approverId: userRef('approver_id'),
  requestedAt: instant('requested_at'),
  expiresAt: timestampWithZone('expires_at'),
  decidedAt: timestampWithZone('decided_at'),
  endedAt: timestampWithZone('ended_at'),
}, t => [
  foreignKey({ name: 'preparation_pickup_case_fk', columns: [t.caseId],
    foreignColumns: [preparationCase.caseId] }).onDelete('restrict'),
  check('preparation_pickup_revision_ck', sql`${t.workerRevision} > 0`),
  check('preparation_pickup_state_ck', sql`
    ${t.state} IN ('pending', 'assigned', 'declined', 'withdrawn', 'expired', 'ineligible')
    AND (${t.state} = 'pending') = (${t.decidedAt} IS NULL)
    AND (
      ${t.approverId} IS NOT NULL AND ${t.expiresAt} IS NOT NULL
      OR ${t.state} = 'assigned' AND ${t.approverId} IS NULL AND ${t.expiresAt} IS NULL
    )
  `),
  check('preparation_pickup_time_ck', sql`
    isfinite(${t.requestedAt})
    AND (${t.expiresAt} IS NULL OR (isfinite(${t.expiresAt}) AND ${t.expiresAt} > ${t.requestedAt}))
    AND (${t.decidedAt} IS NULL OR (isfinite(${t.decidedAt}) AND ${t.decidedAt} >= ${t.requestedAt}))
    AND (${t.endedAt} IS NULL OR (${t.state} = 'assigned' AND isfinite(${t.endedAt}) AND ${t.endedAt} >= ${t.decidedAt}))
  `),
  // Close the hold or assignment before another request takes the slot.
  uniqueIndex('preparation_pickup_active_case_uq').on(t.caseId)
    .where(sql`${t.state} IN ('pending', 'assigned') AND ${t.endedAt} IS NULL`),
  uniqueIndex('preparation_pickup_active_worker_uq').on(t.workerId)
    .where(sql`${t.state} IN ('pending', 'assigned') AND ${t.endedAt} IS NULL`),
  index('preparation_pickup_approvals_ix').on(t.approverId, t.requestedAt, t.id)
    .where(sql`${t.state} = 'pending'`),
  index('preparation_pickup_worker_history_ix').on(t.workerId, t.requestedAt.desc(), t.id.desc()),
]);

export const preparationContributor = pgTable('tax_filing_preparation_contributor', {
  caseId: uuid('case_id').notNull(),
  userId: userRef('user_id').notNull(),
  membershipRevision: integer('membership_revision').notNull(),
  joinedAt: instant('joined_at'),
}, t => [
  primaryKey({ name: 'preparation_contributor_case_user_pk', columns: [t.caseId, t.userId] }),
  foreignKey({ name: 'preparation_contributor_case_fk', columns: [t.caseId],
    foreignColumns: [preparationCase.caseId] }).onDelete('restrict'),
  check('preparation_contributor_revision_ck', sql`${t.membershipRevision} > 0`),
  check('preparation_contributor_time_ck', sql`isfinite(${t.joinedAt})`),
]);

// Record a successful command and its retry key in the same transaction as
// the change. Native sessions can be deleted independently.
export const preparationAction = pgTable('tax_filing_preparation_action', {
  actorUserId: userRef('actor_user_id').notNull(),
  actorSessionId: text('actor_session_id').notNull(),
  requestId: uuid('request_id').notNull(),
  operation: text('operation', { enum: actionOperations }).notNull(),
  inputId: uuid('input_id').notNull(),
  pickupId: uuid('pickup_id').notNull(),
  targetUserId: userRef('target_user_id'),
  occurredAt: instant('occurred_at'),
}, t => [
  primaryKey({ name: 'preparation_action_request_pk', columns: [t.actorUserId, t.requestId] }),
  foreignKey({ name: 'preparation_action_pickup_fk', columns: [t.pickupId],
    foreignColumns: [preparationPickup.id] }).onDelete('restrict'),
  check('preparation_action_operation_ck', sql`
    ${t.operation} IN ('pickup', 'approve', 'decline', 'withdraw', 'activateBackup', 'join', 'takeOver', 'reassign')
    AND CASE WHEN ${t.operation} IN ('takeOver', 'reassign')
      THEN ${t.targetUserId} IS NOT NULL AND ${t.inputId} <> ${t.pickupId}
      ELSE ${t.targetUserId} IS NULL AND (${t.operation} = 'pickup' OR ${t.inputId} = ${t.pickupId})
    END
  `),
  check('preparation_action_session_ck', sql`${t.actorSessionId} ~ '[^[:space:]]'`),
  check('preparation_action_time_ck', sql`isfinite(${t.occurredAt})`),
  index('preparation_action_pickup_ix').on(t.pickupId, t.occurredAt, t.requestId),
]);
