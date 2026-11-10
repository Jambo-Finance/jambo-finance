import { sql } from 'drizzle-orm';
import {
  pgTable, text, uuid, integer, timestamp, primaryKey, index, check, foreignKey,
} from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCase } from './tax-filing-cases';

const instant = (name: string) =>
  timestamp(name, { withTimezone: true })
    .notNull().default(sql`clock_timestamp()`);
const filingStatus = (name: string) => text(name, { enum: [
  'single', 'marriedFilingJointly', 'marriedFilingSeparately',
  'headOfHousehold', 'qualifyingSurvivingSpouse',
] });

// These are draft answers, independent of case workflow, eligibility or identity review.
// An authorized existing case without this row has logical intake revision zero.
export const taxFilingCaseIntake = pgTable('tax_filing_case_intake', {
  taxFilingCaseId: uuid('tax_filing_case_id').primaryKey(),
  filingStatus: filingStatus('filing_status'),
  residenceState: text('residence_state'),
  dependentCount: integer('dependent_count'),
  revision: integer('revision').notNull().default(1),
  createdAt: instant('created_at'),
  updatedAt: instant('updated_at'),
}, (t) => [
  foreignKey({ name: 'tax_filing_case_intake_case_fk',
    columns: [t.taxFilingCaseId], foreignColumns: [taxFilingCase.id],
  }).onDelete('restrict'),
  check('tax_filing_case_intake_status_ck', sql`
    ${t.filingStatus} IS NULL OR ${t.filingStatus} IN (
      'single', 'marriedFilingJointly', 'marriedFilingSeparately',
      'headOfHousehold', 'qualifyingSurvivingSpouse'
    )
  `),
  check('tax_filing_case_intake_state_ck', sql`
    ${t.residenceState} IS NULL OR ${t.residenceState} IN (
      'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA',
      'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
      'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
      'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC',
      'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC'
    )
  `),
  check('tax_filing_case_intake_dependents_ck', sql`
    ${t.dependentCount} IS NULL OR ${t.dependentCount} BETWEEN 0 AND 99
  `),
  check('tax_filing_case_intake_revision_ck', sql`${t.revision} > 0`),
  check('tax_filing_case_intake_time_ck', sql`
    isfinite(${t.createdAt}) AND isfinite(${t.updatedAt})
      AND ${t.updatedAt} >= ${t.createdAt}
  `),
]);

// Insert-only command results let an exact retry return the original revision,
// answers and update time even after another successful save. Services validate
// the payload hash and current case/session access before returning this snapshot.
export const taxFilingCaseIntakeCommand = pgTable('tax_filing_case_intake_command', {
  actorUserId: text('actor_user_id').notNull()
    .references(() => user.id, { onDelete: 'restrict' }),
  requestId: uuid('request_id').notNull(),
  operation: text('operation', { enum: ['create-or-resume', 'save'] }).notNull(),
  payloadHash: text('payload_hash').notNull(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  resultRevision: integer('result_revision').notNull(),
  resultFilingStatus: filingStatus('result_filing_status'),
  resultResidenceState: text('result_residence_state'),
  resultDependentCount: integer('result_dependent_count'),
  resultUpdatedAt: timestamp('result_updated_at', { withTimezone: true }).notNull(),
  createdAt: instant('created_at'),
}, (t) => [
  primaryKey({ name: 'tax_filing_case_intake_command_pk', columns: [t.actorUserId, t.requestId] }),
  foreignKey({ name: 'tax_filing_case_intake_command_case_fk',
    columns: [t.taxFilingCaseId], foreignColumns: [taxFilingCase.id],
  }).onDelete('restrict'),
  check('tax_filing_case_intake_command_operation_ck', sql`
    ${t.operation} IN ('create-or-resume', 'save')
  `),
  check('tax_filing_case_intake_command_hash_ck', sql`${t.payloadHash} ~ '^[0-9a-f]{64}$'`),
  check('tax_filing_case_intake_command_revision_ck', sql`
    ${t.resultRevision} >= 0 AND (${t.operation} <> 'save' OR ${t.resultRevision} > 0)
      AND (${t.resultRevision} <> 0 OR (${t.resultFilingStatus} IS NULL
        AND ${t.resultResidenceState} IS NULL AND ${t.resultDependentCount} IS NULL))
  `),
  check('tax_filing_case_intake_command_status_ck', sql`
    ${t.resultFilingStatus} IS NULL OR ${t.resultFilingStatus} IN (
      'single', 'marriedFilingJointly', 'marriedFilingSeparately',
      'headOfHousehold', 'qualifyingSurvivingSpouse'
    )
  `),
  check('tax_filing_case_intake_command_state_ck', sql`
    ${t.resultResidenceState} IS NULL OR ${t.resultResidenceState} IN (
      'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA',
      'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
      'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
      'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC',
      'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC'
    )
  `),
  check('tax_filing_case_intake_command_dependents_ck', sql`
    ${t.resultDependentCount} IS NULL OR ${t.resultDependentCount} BETWEEN 0 AND 99
  `),
  check('tax_filing_case_intake_command_time_ck', sql`
    isfinite(${t.resultUpdatedAt}) AND isfinite(${t.createdAt})
  `),
  index('tax_filing_case_intake_command_case_ix').on(t.taxFilingCaseId, t.createdAt, t.requestId),
]);
