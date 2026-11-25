import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, jsonb, pgTable, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { user } from './authentication';
import { taxFilingCaseIntake } from './tax-filing-case-intake';

const reviewStatuses = ['draft', 'approved', 'local-rehearsal'] as const;
const instant = (name: string) => timestamp(name, { withTimezone: true }).notNull().default(sql`clock_timestamp()`);

// Version definitions contain configuration, never customer answers or files.
// Runtime consumers can only read these rows. A simulated review is explicitly
// separate from tax-team approval; neither publishes or activates a version.
export const taxFilingCaseIntakeRuleVersion = pgTable('tax_filing_case_intake_rule_version', {
  id: uuid('id').primaryKey(),
  key: text('key').notNull(),
  version: integer('version').notNull(),
  taxYear: integer('tax_year').notNull(),
  questionnaireVersion: integer('questionnaire_version').notNull(),
  checklistVersion: text('checklist_version').notNull(),
  states: jsonb('states').$type<unknown>().notNull(),
  filingStatuses: jsonb('filing_statuses').$type<unknown>().notNull(),
  definition: jsonb('definition').$type<unknown>().notNull(),
  reviewStatus: text('review_status', { enum: reviewStatuses }).notNull().default('draft'),
  reviewReference: text('review_reference'),
  createdAt: instant('created_at'),
}, t => [
  uniqueIndex('intake_rule_version_key_uq').on(t.key, t.version),
  check('intake_rule_version_key_ck', sql`octet_length(${t.key}) BETWEEN 1 AND 128
    AND ${t.key} ~ '^[a-z0-9][a-z0-9._:-]*$'`),
  check('intake_rule_version_numbers_ck', sql`${t.version} > 0 AND ${t.questionnaireVersion} > 0
    AND ${t.taxYear} BETWEEN 1900 AND 9999`),
  check('intake_rule_version_checklist_ck', sql`octet_length(${t.checklistVersion}) BETWEEN 1 AND 128
    AND ${t.checklistVersion} ~ '[^[:space:]]'`),
  check('intake_rule_version_scope_ck', sql`jsonb_typeof(${t.states}) = 'array'
    AND jsonb_array_length(${t.states}) BETWEEN 1 AND 51
    AND octet_length(${t.states}::text) <= 1024
    AND jsonb_typeof(${t.filingStatuses}) = 'array'
    AND jsonb_array_length(${t.filingStatuses}) BETWEEN 1 AND 5
    AND octet_length(${t.filingStatuses}::text) <= 512`),
  check('intake_rule_version_definition_ck', sql`jsonb_typeof(${t.definition}) = 'object'
    AND octet_length(${t.definition}::text) <= 131072`),
  check('intake_rule_version_review_ck', sql`${t.reviewStatus} IN ('draft', 'approved', 'local-rehearsal')
    AND ((${t.reviewStatus} = 'draft' AND ${t.reviewReference} IS NULL)
      OR (${t.reviewStatus} IN ('approved', 'local-rehearsal') AND ${t.reviewReference} IS NOT NULL
        AND octet_length(${t.reviewReference}) BETWEEN 1 AND 512 AND ${t.reviewReference} ~ '[^[:space:]]'))`),
  check('intake_rule_version_time_ck', sql`isfinite(${t.createdAt})`),
]);

// A mapping can change while its source question meanings stay unchanged.
// The opaque office profile and provider version are configuration identifiers;
// credentials and taxpayer data do not belong in this catalog.
export const taxFilingCaseTaxSlayerMappingVersion = pgTable('tax_filing_case_taxslayer_mapping_version', {
  id: uuid('id').primaryKey(),
  key: text('key').notNull(),
  version: integer('version').notNull(),
  ruleSetVersionId: uuid('rule_set_version_id').notNull(),
  providerProduct: text('provider_product', { enum: ['proweb'] }).notNull(),
  providerVersion: text('provider_version'),
  officeProfile: text('office_profile').notNull(),
  definition: jsonb('definition').$type<unknown>().notNull(),
  reviewStatus: text('review_status', { enum: reviewStatuses }).notNull().default('draft'),
  reviewReference: text('review_reference'),
  createdAt: instant('created_at'),
}, t => [
  foreignKey({ name: 'intake_mapping_version_rule_fk', columns: [t.ruleSetVersionId],
    foreignColumns: [taxFilingCaseIntakeRuleVersion.id] }).onDelete('restrict'),
  uniqueIndex('intake_mapping_version_key_uq').on(t.key, t.version),
  unique('intake_mapping_version_rule_id_uq').on(t.ruleSetVersionId, t.id),
  check('intake_mapping_version_key_ck', sql`octet_length(${t.key}) BETWEEN 1 AND 128
    AND ${t.key} ~ '^[a-z0-9][a-z0-9._:-]*$'`),
  check('intake_mapping_version_number_ck', sql`${t.version} > 0`),
  check('intake_mapping_version_provider_ck', sql`${t.providerProduct} = 'proweb'
    AND (${t.providerVersion} IS NULL OR (octet_length(${t.providerVersion}) BETWEEN 1 AND 128
      AND ${t.providerVersion} ~ '[^[:space:]]'))
    AND octet_length(${t.officeProfile}) BETWEEN 1 AND 128 AND ${t.officeProfile} ~ '[^[:space:]]'`),
  check('intake_mapping_version_definition_ck', sql`jsonb_typeof(${t.definition}) = 'object'
    AND octet_length(${t.definition}::text) <= 131072`),
  check('intake_mapping_version_review_ck', sql`${t.reviewStatus} IN ('draft', 'approved', 'local-rehearsal')
    AND ((${t.reviewStatus} = 'draft' AND ${t.reviewReference} IS NULL)
      OR (${t.reviewStatus} IN ('approved', 'local-rehearsal') AND ${t.reviewReference} IS NOT NULL
        AND octet_length(${t.reviewReference}) BETWEEN 1 AND 512 AND ${t.reviewReference} ~ '[^[:space:]]'))`),
  check('intake_mapping_version_time_ck', sql`isfinite(${t.createdAt})`),
]);

// Runtime writes append a selection, never replace an earlier selection or its
// exact answer/receipt snapshot. Native case/session authorization and the
// existing Intake lock order remain the service's responsibility.
export const taxFilingCaseIntakeRuleSelection = pgTable('tax_filing_case_intake_rule_selection', {
  id: uuid('id').primaryKey(),
  taxFilingCaseId: uuid('tax_filing_case_id').notNull(),
  sequence: integer('sequence').notNull(),
  previousSelectionId: uuid('previous_selection_id'),
  ruleSetVersionId: uuid('rule_set_version_id').notNull(),
  taxSlayerMappingVersionId: uuid('tax_slayer_mapping_version_id'),
  actorUserId: text('actor_user_id').notNull().references(() => user.id, { onDelete: 'restrict' }),
  // Preserve the sign-in reference after the native session row is removed.
  actorSessionId: text('actor_session_id').notNull(),
  requestId: uuid('request_id').notNull(),
  answerRevision: integer('answer_revision').notNull(),
  snapshot: jsonb('snapshot').$type<unknown>().notNull(),
  createdAt: instant('created_at'),
}, t => [
  foreignKey({ name: 'intake_rule_selection_case_fk', columns: [t.taxFilingCaseId],
    foreignColumns: [taxFilingCaseIntake.taxFilingCaseId] }).onDelete('restrict'),
  foreignKey({ name: 'intake_rule_selection_rule_fk', columns: [t.ruleSetVersionId],
    foreignColumns: [taxFilingCaseIntakeRuleVersion.id] }).onDelete('restrict'),
  foreignKey({ name: 'intake_rule_selection_mapping_fk', columns: [t.ruleSetVersionId, t.taxSlayerMappingVersionId],
    foreignColumns: [taxFilingCaseTaxSlayerMappingVersion.ruleSetVersionId, taxFilingCaseTaxSlayerMappingVersion.id] }).onDelete('restrict'),
  foreignKey({ name: 'intake_rule_selection_previous_fk', columns: [t.taxFilingCaseId, t.previousSelectionId],
    foreignColumns: [t.taxFilingCaseId, t.id] }).onDelete('restrict'),
  unique('intake_rule_selection_case_id_uq').on(t.taxFilingCaseId, t.id),
  uniqueIndex('intake_rule_selection_sequence_uq').on(t.taxFilingCaseId, t.sequence),
  uniqueIndex('intake_rule_selection_request_uq').on(t.actorUserId, t.requestId),
  check('intake_rule_selection_revision_ck', sql`${t.answerRevision} > 0 AND ${t.sequence} > 0`),
  check('intake_rule_selection_previous_ck', sql`(${t.sequence} = 1 AND ${t.previousSelectionId} IS NULL)
    OR (${t.sequence} > 1 AND ${t.previousSelectionId} IS NOT NULL AND ${t.previousSelectionId} <> ${t.id})`),
  check('intake_rule_selection_session_ck', sql`octet_length(${t.actorSessionId}) BETWEEN 1 AND 256
    AND ${t.actorSessionId} ~ '[^[:space:]]'`),
  check('intake_rule_selection_snapshot_ck', sql`jsonb_typeof(${t.snapshot}) = 'object'
    AND octet_length(${t.snapshot}::text) <= 524288`),
  check('intake_rule_selection_time_ck', sql`isfinite(${t.createdAt})`),
]);
