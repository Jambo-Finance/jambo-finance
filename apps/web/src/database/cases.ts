import { sql } from 'drizzle-orm';
import {
  pgTable, text, uuid, integer, bigint, timestamp,
  primaryKey, uniqueIndex, index, check,
} from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { staffAccess } from './staff';

const userRef = (name: string) =>
  text(name).references(() => user.id, { onDelete: 'restrict' });
const instant = (name: string) =>
  timestamp(name, { withTimezone: true })
    .notNull().default(sql`clock_timestamp()`);

export const filingCase = pgTable('filing_case', {
  id: uuid('id').defaultRandom().primaryKey(),
  taxYear: integer('tax_year').notNull(),
  serviceCode: text('service_code').notNull().default('individual_return'),
  workflowState: text('workflow_state').notNull().default('DRAFT'),
  createdByUserId: userRef('created_by_user_id').notNull(),
  creationRequestId: uuid('creation_request_id').notNull(),
  revision: integer('revision').notNull().default(1),
  lastMessageNumber: bigint('last_message_number', { mode: 'bigint' })
    .notNull().default(sql`0`),
  createdAt: instant('created_at'),
  updatedAt: instant('updated_at'),
}, (t) => [
  check('case_tax_year_ck', sql`${t.taxYear} BETWEEN 1900 AND 9999`),
  check('case_service_ck', sql`${t.serviceCode} = 'individual_return'`),
  check('case_state_ck', sql`${t.workflowState} IN (
    'DRAFT', 'COLLECTING_DOCUMENTS', 'READY_FOR_STAFF', 'STAFF_REVIEW',
    'CLIENT_ACTION_REQUIRED', 'READY_FOR_MANUAL_PREP', 'PREP_IN_PROGRESS',
    'QA_REVIEW', 'AWAITING_SIGNATURE', 'READY_FOR_ERO_RELEASE',
    'FILING_MONITORING', 'COMPLETED', 'CANCELLED', 'OUT_OF_SCOPE'
  )`),
  check('case_revision_ck', sql`${t.revision} > 0`),
  check('case_message_number_ck', sql`${t.lastMessageNumber} >= 0`),
  uniqueIndex('case_creation_request_uq')
    .on(t.createdByUserId, t.creationRequestId),
  index('case_creator_year_ix').on(t.createdByUserId, t.taxYear),
  index('case_queue_ix').on(t.workflowState, t.createdAt, t.id),
]);

export const caseClientAccess = pgTable('case_client_access', {
  caseId: uuid('case_id').notNull()
    .references(() => filingCase.id, { onDelete: 'restrict' }),
  userId: userRef('user_id').notNull(),
  revision: integer('revision').notNull().default(1),
  grantedByUserId: userRef('granted_by_user_id').notNull(),
  grantedAt: instant('granted_at'),
  revokedByUserId: userRef('revoked_by_user_id'),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revocationReason: text('revocation_reason'),
}, (t) => [
  primaryKey({ name: 'case_client_pk', columns: [t.caseId, t.userId] }),
  check('case_client_revision_ck', sql`${t.revision} > 0`),
  check('case_client_revocation_ck', sql`
    (${t.revokedAt} IS NULL AND ${t.revokedByUserId} IS NULL
      AND ${t.revocationReason} IS NULL)
    OR
    (${t.revokedAt} IS NOT NULL AND ${t.revokedByUserId} IS NOT NULL
      AND ${t.revocationReason} IS NOT NULL
      AND ${t.revokedAt} >= ${t.grantedAt}
      AND ${t.revocationReason} ~ '[^[:space:]]'
      AND octet_length(${t.revocationReason}) <= 1024)
  `),
  index('case_client_inbox_ix').on(t.userId, t.caseId)
    .where(sql`${t.revokedAt} IS NULL`),
]);

export const caseSupportGrant = pgTable('case_support_grant', {
  id: uuid('id').defaultRandom().primaryKey(),
  caseId: uuid('case_id').notNull()
    .references(() => filingCase.id, { onDelete: 'restrict' }),
  staffUserId: text('staff_user_id').notNull()
    .references(() => staffAccess.userId, { onDelete: 'restrict' }),
  staffRevision: integer('staff_revision').notNull(),
  kind: text('kind', { enum: ['primary', 'escalation'] }).notNull(),
  grantedByUserId: userRef('granted_by_user_id').notNull(),
  grantedAt: instant('granted_at'),
  grantReason: text('grant_reason').notNull(),
  revokedByUserId: userRef('revoked_by_user_id'),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revocationReason: text('revocation_reason'),
}, (t) => [
  check('support_kind_ck', sql`${t.kind} IN ('primary', 'escalation')`),
  check('support_staff_revision_ck', sql`${t.staffRevision} > 0`),
  check('support_grant_reason_ck', sql`
    ${t.grantReason} ~ '[^[:space:]]'
    AND octet_length(${t.grantReason}) <= 1024
  `),
  check('support_revocation_ck', sql`
    (${t.revokedAt} IS NULL AND ${t.revokedByUserId} IS NULL
      AND ${t.revocationReason} IS NULL)
    OR
    (${t.revokedAt} IS NOT NULL AND ${t.revokedByUserId} IS NOT NULL
      AND ${t.revocationReason} IS NOT NULL
      AND ${t.revokedAt} >= ${t.grantedAt}
      AND ${t.revocationReason} ~ '[^[:space:]]'
      AND octet_length(${t.revocationReason}) <= 1024)
  `),
  uniqueIndex('support_unrevoked_user_uq').on(t.caseId, t.staffUserId)
    .where(sql`${t.revokedAt} IS NULL`),
  uniqueIndex('support_unrevoked_primary_uq').on(t.caseId)
    .where(sql`${t.revokedAt} IS NULL AND ${t.kind} = 'primary'`),
  index('support_staff_inbox_ix').on(t.staffUserId, t.caseId)
    .where(sql`${t.revokedAt} IS NULL`),
]);
