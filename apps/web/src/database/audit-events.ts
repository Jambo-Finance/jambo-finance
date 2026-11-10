import { sql } from 'drizzle-orm';
import { pgTable, text, uuid, integer, bigint, boolean, timestamp, index, check } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCase } from './tax-filing-cases';

const userRef = (name: string) =>
  text(name).references(() => user.id, { onDelete: 'restrict' });
const instant = (name: string) =>
  timestamp(name, { withTimezone: true })
    .notNull().default(sql`clock_timestamp()`);

export type AuditAction =
  | 'staff.bootstrap' | 'staff.approved' | 'staff.suspended'
  | 'staff.reactivated' | 'staff.permissions_changed'
  | 'tax_filing_case.created' | 'client.granted' | 'client.revoked'
  | 'support.granted' | 'support.revoked' | 'message.created'
  | 'intake.created' | 'intake.saved';

export const auditEvent = pgTable('audit_event', {
  id: uuid('id').defaultRandom().primaryKey(),
  actorKind: text('actor_kind', { enum: ['user', 'bootstrap'] }).notNull(),
  actorUserId: userRef('actor_user_id'),
  actorSessionId: text('actor_session_id'), // Correlation only: no session FK/token.
  subjectUserId: userRef('subject_user_id'),
  taxFilingCaseId: uuid('tax_filing_case_id')
    .references(() => taxFilingCase.id, { onDelete: 'restrict' }),
  resourceId: uuid('resource_id'), // Service-validated grant/message correlation.
  action: text('action').$type<AuditAction>().notNull(),
  requestId: uuid('request_id').notNull(),
  previousRevision: integer('previous_revision'),
  revision: integer('revision'),
  staffStatus: text('staff_status', { enum: ['active', 'suspended'] }),
  canHandleSupport: boolean('can_handle_support'),
  canManageSupport: boolean('can_manage_support'),
  grantKind: text('grant_kind', { enum: ['primary', 'escalation'] }),
  messageNumber: bigint('message_number', { mode: 'bigint' }),
  occurredAt: instant('occurred_at'),
}, (t) => [
  check('audit_actor_kind_ck', sql`${t.actorKind} IN ('user', 'bootstrap')`),
  check('audit_action_ck', sql`${t.action} IN (
    'staff.bootstrap', 'staff.approved', 'staff.suspended',
    'staff.reactivated', 'staff.permissions_changed', 'tax_filing_case.created',
    'client.granted', 'client.revoked', 'support.granted',
    'support.revoked', 'message.created', 'intake.created', 'intake.saved'
  )`),
  check('audit_actor_ck', sql`
    (${t.actorKind} = 'user' AND ${t.actorUserId} IS NOT NULL
      AND ${t.actorSessionId} IS NOT NULL AND ${t.action} <> 'staff.bootstrap')
    OR
    (${t.actorKind} = 'bootstrap' AND ${t.actorUserId} IS NULL
      AND ${t.actorSessionId} IS NULL AND ${t.action} = 'staff.bootstrap'
      AND ${t.subjectUserId} IS NOT NULL AND ${t.taxFilingCaseId} IS NULL)
  `),
  check('audit_previous_revision_ck', sql`${t.previousRevision} IS NULL OR ${t.previousRevision} > 0`),
  check('audit_revision_ck', sql`${t.revision} IS NULL OR ${t.revision} > 0`),
  check('audit_staff_status_ck', sql`${t.staffStatus} IS NULL OR ${t.staffStatus} IN ('active', 'suspended')`),
  check('audit_grant_kind_ck', sql`${t.grantKind} IS NULL OR ${t.grantKind} IN ('primary', 'escalation')`),
  check('audit_message_number_ck', sql`${t.messageNumber} IS NULL OR ${t.messageNumber} > 0`),
  index('audit_tax_filing_case_time_ix').on(t.taxFilingCaseId, t.occurredAt, t.id),
  index('audit_subject_time_ix').on(t.subjectUserId, t.occurredAt, t.id),
]);
