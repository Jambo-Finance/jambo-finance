import 'server-only';

import { randomUUID } from 'node:crypto';
import { APIError } from 'better-auth/api';
import { and, desc, eq, gt, gte } from 'drizzle-orm';
import {
  taxFilingCaseIntakeRuleSelection, taxFilingCaseIntakeRuleVersion, taxFilingCaseTaxSlayerMappingVersion,
} from '../../database/tax-filing-case-intake-versions';
import {
  guidedQuestionnaireVersion, isGuidedDocumentReceipts, isGuidedIntakeAnswers,
  type IntakeAnswers, type IntakeRecord,
} from '../../features/client-account/intake-contracts';
import { canonicalGuidedJson, createLocalGuidedIntakeAdapter, type LocalGuidedIntakeOptions } from './intake-guided';
import type { TaxFilingCaseTransaction } from './transactions';

type RuleRow = typeof taxFilingCaseIntakeRuleVersion.$inferSelect;
type MappingRow = typeof taxFilingCaseTaxSlayerMappingVersion.$inferSelect;
type SelectionRow = typeof taxFilingCaseIntakeRuleSelection.$inferSelect;
const localAdapters = new WeakSet<object>();
export type LocalIntakeVersionsAdapter = Readonly<{
  mode: 'local-rehearsal'; guided: ReturnType<typeof createLocalGuidedIntakeAdapter>;
}>;

/** Reuses the existing exact origin, owned socket, disabled-notice and development guard. */
export function createLocalIntakeVersionsAdapter(options: LocalGuidedIntakeOptions): LocalIntakeVersionsAdapter {
  const adapter = Object.freeze({ mode: 'local-rehearsal' as const, guided: createLocalGuidedIntakeAdapter(options) });
  localAdapters.add(adapter);
  return adapter;
}
export function isLocalIntakeVersionsAdapter(value: unknown): value is LocalIntakeVersionsAdapter {
  return value !== null && typeof value === 'object' && localAdapters.has(value);
}
function changed(): never { throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' }); }
function unavailable(): never { throw new APIError('SERVICE_UNAVAILABLE', { code: 'INTAKE_UNAVAILABLE' }); }
const stateCodes = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' '));
const supportedStatuses = new Set(['single', 'headOfHousehold']);
const questionIds = [
  'filingStatus', 'residenceState', 'dependentCount', 'guided.hasDependents',
  ...['name', 'relationship', 'birthDate', 'monthsAtHome', 'fullTimeStudent', 'disabled', 'selfSupport',
    'filerSupport', 'jointReturn', 'otherClaimant'].map(field => `guided.dependents[].${field}`),
  'guided.qualifyingPerson', 'guided.homeCosts', 'guided.wages', 'guided.employers[].name', 'guided.business',
  ...['name', 'activity', 'payment', 'has1099', 'incomeRecords', 'hasExpenses', 'expenseRecords']
    .map(field => `guided.businesses[].${field}`),
  'guided.businessActivity', 'guided.businessPayment', 'guided.business1099', 'guided.businessIncomeRecords',
  'guided.businessExpenses', 'guided.businessExpenseRecords', 'guided.has1099Forms',
  ...['type', 'payer', 'businessId', 'purpose'].map(field => `guided.forms1099[].${field}`),
];
export type IntakeRuleDefinition = Readonly<{
  schemaVersion: 1;
  questionIds: readonly string[];
  documentRules: readonly Readonly<{ id: string; requirement: 'required'; alternativeRuleIds: readonly string[] }>[];
  reviewRules: readonly Readonly<{ id: string; unresolved: 'block-submission' | 'staff-review' }>[];
}>;
export type TaxSlayerIntakeMappingDefinition = Readonly<{
  schemaVersion: 1; fields: readonly Readonly<{ questionId: string; targetFieldId: string }>[];
}>;

/** A declarative manifest of the existing planner, not an executable tax-rules language. */
export function createLocalIntakeRuleDefinition(version: 1 | 2 | 3): IntakeRuleDefinition {
  if (version === 3) {
    const previous = createLocalIntakeRuleDefinition(2);
    const incomeIds = previous.questionIds.filter(id => ['guided.wages', 'guided.employers', 'guided.business', 'guided.has1099Forms', 'guided.forms1099']
      .some(prefix => id.startsWith(prefix)));
    return { ...previous, questionIds: [...previous.questionIds,
      ...['spouseId', 'spouseName', 'agreement', 'maritalChange', 'differentStates', 'spouseResidenceState', 'uploadChoice']
        .map(field => `guided.joint.${field}`),
      ...incomeIds.map(id => id.replace('guided.', 'guided.joint.spouseIncome.'))],
      reviewRules: [...previous.reviewRules, ...['joint-filing', 'joint-agreement', 'joint-marital-change', 'joint-different-states', 'spouse-upload']
        .map(id => ({ id, unresolved: 'staff-review' as const }))] };
  }
  if (version !== 1 && version !== 2) changed();
  return {
    schemaVersion: 1,
    questionIds: [...questionIds, ...(version === 2 ? ['guided.businesses[].vehicleUse'] : [])],
    documentRules: ['w2', 'business-income', 'business-expenses', 'form1099']
      .map(id => ({ id, requirement: 'required', alternativeRuleIds: [] })),
    reviewRules: [
      ...['household', 'dependents', 'business', 'forms1099', 'uncertain-answer']
        .map(id => ({ id, unresolved: 'staff-review' as const })),
      ...['missing-answers', 'identity', 'consent', 'file-safety', 'failed-upload', 'documents']
        .map(id => ({ id, unresolved: 'block-submission' as const })),
    ],
  };
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => object(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const shortText = (value: unknown): value is string => typeof value === 'string' && value.length > 0
  && value.length <= 160 && !/\p{Cc}/u.test(value);
const uniqueText = (value: unknown, allowed: ReadonlySet<string>): value is string[] => Array.isArray(value)
  && value.length > 0 && value.length <= allowed.size && value.every(item => typeof item === 'string' && allowed.has(item))
  && new Set(value).size === value.length;

export function assertLocalIntakeRule(row: RuleRow | undefined, intake: IntakeRecord): asserts row is RuleRow {
  if (!row || row.taxYear !== 2026 || row.reviewStatus !== 'local-rehearsal'
    || !shortText(row.reviewReference) || !row.reviewReference.startsWith('mock:')
    || ![1, 2, 3].includes(row.questionnaireVersion) || !Number.isSafeInteger(row.version) || row.version < 1
    || !uniqueText(row.states, stateCodes) || !uniqueText(row.filingStatuses, row.questionnaireVersion === 3 ? new Set([...supportedStatuses, 'marriedFilingJointly']) : supportedStatuses)
    || !intake.answers.residenceState || !row.states.includes(intake.answers.residenceState)
    || !intake.answers.filingStatus || !row.filingStatuses.includes(intake.answers.filingStatus)
    || row.checklistVersion !== `guided-local-v${row.questionnaireVersion}`
    || canonicalGuidedJson(row.definition) !== canonicalGuidedJson(createLocalIntakeRuleDefinition(row.questionnaireVersion as 1 | 2 | 3))) changed();
}

export function assertLocalTaxSlayerMapping(row: MappingRow | undefined, rule: RuleRow): asserts row is MappingRow {
  const definition = row?.definition;
  if (!row || row.ruleSetVersionId !== rule.id || row.reviewStatus !== 'local-rehearsal'
    || !shortText(row.reviewReference) || !row.reviewReference.startsWith('mock:')
    || row.providerProduct !== 'proweb' || row.providerVersion !== null || !shortText(row.officeProfile)
    || !row.officeProfile.startsWith('mock:') || !Number.isSafeInteger(row.version) || row.version < 1
    || !exact(definition, ['schemaVersion', 'fields']) || definition.schemaVersion !== 1
    || !Array.isArray(definition.fields) || definition.fields.length < 1 || definition.fields.length > 80) changed();
  const fields = definition.fields;
  const allowed = new Set(createLocalIntakeRuleDefinition(rule.questionnaireVersion as 1 | 2 | 3).questionIds);
  for (const field of fields) {
    if (!exact(field, ['questionId', 'targetFieldId']) || typeof field.questionId !== 'string'
      || !allowed.has(field.questionId) || typeof field.targetFieldId !== 'string'
      || !/^mock\.[a-z][a-z0-9_.-]{0,100}$/.test(field.targetFieldId)) changed();
  }
  if (new Set(fields.map(field => (field as Record<string, unknown>).questionId)).size !== fields.length
    || new Set(fields.map(field => (field as Record<string, unknown>).targetFieldId)).size !== fields.length) changed();
}

export function selectLatestIntakeRuleSelection(transaction: TaxFilingCaseTransaction, taxFilingCaseId: string) {
  return transaction.select().from(taxFilingCaseIntakeRuleSelection)
    .where(eq(taxFilingCaseIntakeRuleSelection.taxFilingCaseId, taxFilingCaseId))
    .orderBy(desc(taxFilingCaseIntakeRuleSelection.sequence)).limit(1);
}
export async function readLatestIntakeRuleSelection(transaction: TaxFilingCaseTransaction, taxFilingCaseId: string) {
  const [row] = await selectLatestIntakeRuleSelection(transaction, taxFilingCaseId);
  return row;
}
export async function readSelectedIntakeRule(transaction: TaxFilingCaseTransaction, id: string) {
  const [row] = await transaction.select().from(taxFilingCaseIntakeRuleVersion).where(eq(taxFilingCaseIntakeRuleVersion.id, id));
  return row;
}
export async function readSelectedTaxSlayerMapping(transaction: TaxFilingCaseTransaction, id: string) {
  const [row] = await transaction.select().from(taxFilingCaseTaxSlayerMappingVersion)
    .where(eq(taxFilingCaseTaxSlayerMappingVersion.id, id));
  return row;
}

function freezeRule(row: RuleRow) {
  const { id, key, version, taxYear, questionnaireVersion, checklistVersion, states, filingStatuses,
    definition, reviewStatus, reviewReference } = row;
  return { id, key, version, taxYear, questionnaireVersion, checklistVersion, states, filingStatuses,
    definition, reviewStatus, reviewReference };
}
function freezeMapping(row: MappingRow) {
  const { id, key, version, ruleSetVersionId, providerProduct, providerVersion, officeProfile, definition, reviewStatus, reviewReference } = row;
  return { id, key, version, ruleSetVersionId, providerProduct, providerVersion, officeProfile, definition, reviewStatus, reviewReference };
}
export function createIntakeVersionSnapshot(intake: IntakeRecord, rule: RuleRow, mapping: MappingRow | null) {
  return JSON.parse(canonicalGuidedJson({ intake, ruleSetVersion: freezeRule(rule),
    taxSlayerMappingVersion: mapping ? freezeMapping(mapping) : null })) as IntakeVersionSnapshot;
}

export function assertApprovedIntakeRule(row: RuleRow | undefined, intake: IntakeRecord): asserts row is RuleRow {
  if (!row || row.taxYear !== 2026 || row.reviewStatus !== 'approved' || row.questionnaireVersion !== 3
    || !Number.isSafeInteger(row.version) || row.version < 1 || !shortText(row.key) || !shortText(row.reviewReference)
    || [row.key, row.reviewReference].some(value => /^(?:mock|local-rehearsal|guided-local)(?:[.:-]|$)/i.test(value))
    || row.checklistVersion !== 'guided-office-v3' || canonicalGuidedJson(row.states) !== '["TX"]'
    || canonicalGuidedJson(row.filingStatuses) !== '["marriedFilingJointly"]'
    || intake.answers.residenceState !== 'TX' || intake.answers.filingStatus !== 'marriedFilingJointly'
    || guidedQuestionnaireVersion(intake.answers.guided) !== 3
    || canonicalGuidedJson(row.definition) !== canonicalGuidedJson(createLocalIntakeRuleDefinition(3))) changed();
}

export function createOrdinaryIntakeVersionSnapshot(intake: IntakeRecord, rule: RuleRow) {
  assertApprovedIntakeRule(rule, intake);
  const { taxFilingCaseId, taxYear, revision, updatedAt, answers, documentReceipts = [] } = intake;
  return createIntakeVersionSnapshot({ taxFilingCaseId, taxYear, revision, updatedAt, answers, documentReceipts }, rule, null);
}

/** Called under the owning intake/case locks; the caller records its existing
 * native command and audit in this same transaction. */
export async function saveIntakeRuleSelection(transaction: TaxFilingCaseTransaction, input: {
  intake: IntakeRecord; rule: RuleRow; mapping: MappingRow | null; previous: SelectionRow | undefined;
  actorUserId: string; actorSessionId: string; requestId: string;
}) {
  const { intake, rule, mapping, previous } = input;
  assertLocalIntakeRule(rule, intake);
  if (mapping) assertLocalTaxSlayerMapping(mapping, rule);
  if (previous && previous.taxFilingCaseId !== intake.taxFilingCaseId) changed();
  const [selected] = await transaction.insert(taxFilingCaseIntakeRuleSelection).values({
    id: randomUUID(), taxFilingCaseId: intake.taxFilingCaseId, sequence: (previous?.sequence ?? 0) + 1,
    previousSelectionId: previous?.id ?? null, ruleSetVersionId: rule.id, taxSlayerMappingVersionId: mapping?.id ?? null,
    actorUserId: input.actorUserId, actorSessionId: input.actorSessionId, requestId: input.requestId,
    answerRevision: intake.revision, snapshot: createIntakeVersionSnapshot(intake, rule, mapping),
  }).returning();
  return selected;
}

/** Called only by the ordinary Review command after its checked-file and
 * release proof. It holds the owning Case and Intake write locks. */
export async function adoptApprovedIntakeRuleSelection(transaction: TaxFilingCaseTransaction, input: {
  intake: IntakeRecord; rule: RuleRow; previous: SelectionRow | undefined;
  actorUserId: string; actorSessionId: string; requestId: string;
}) {
  const { intake, rule, previous, actorUserId, actorSessionId, requestId } = input;
  const snapshot = createOrdinaryIntakeVersionSnapshot(intake, rule);
  if (previous) {
    if (previous.taxFilingCaseId !== intake.taxFilingCaseId || previous.actorUserId !== actorUserId
      || previous.answerRevision > intake.revision || previous.sequence >= 2_147_483_647
      || previous.ruleSetVersionId !== rule.id || previous.taxSlayerMappingVersionId !== null) changed();
    const adopted = projectApprovedIntakeRuleSelection(previous);
    if (canonicalGuidedJson(adopted.snapshot.ruleSetVersion) !== canonicalGuidedJson(snapshot.ruleSetVersion)) changed();
  }
  const [adopted] = await transaction.insert(taxFilingCaseIntakeRuleSelection).values({
    id: randomUUID(), taxFilingCaseId: intake.taxFilingCaseId, sequence: (previous?.sequence ?? 0) + 1,
    previousSelectionId: previous?.id ?? null, ruleSetVersionId: rule.id, taxSlayerMappingVersionId: null,
    actorUserId, actorSessionId, requestId, answerRevision: intake.revision, snapshot,
  }).returning();
  return adopted;
}
export type IntakeVersionSnapshot = Readonly<{
  intake: IntakeRecord;
  ruleSetVersion: ReturnType<typeof freezeRule>;
  taxSlayerMappingVersion: ReturnType<typeof freezeMapping> | null;
}>;
type RuleSelection<Mode extends 'local-rehearsal' | 'ordinary'> = Readonly<{
  id: string; taxFilingCaseId: string; sequence: number; previousSelectionId: string | null;
  ruleSetVersionId: string; taxSlayerMappingVersionId: string | null; answerRevision: number;
  snapshot: IntakeVersionSnapshot; createdAt: string; mode: Mode;
}>;
export type IntakeRuleSelection = RuleSelection<'local-rehearsal'>;
export type ApprovedIntakeRuleSelection = RuleSelection<'ordinary'>;
export type IntakeVersionsResult = Readonly<{ viewerUserId: string; intake: IntakeRecord; selection: IntakeRuleSelection | null }>;

function projectRuleSelection<Mode extends 'local-rehearsal' | 'ordinary'>(row: SelectionRow, mode: Mode): RuleSelection<Mode> {
  const snapshot = JSON.parse(canonicalGuidedJson(row.snapshot)) as IntakeVersionSnapshot;
  const intake = snapshot?.intake;
  const intakeKeys = ['taxFilingCaseId', 'taxYear', 'revision', 'updatedAt', 'answers', 'documentReceipts'];
  if (object(intake) && Object.hasOwn(intake, 'questionnaireMode')) intakeKeys.push('questionnaireMode');
  if (!exact(snapshot, ['intake', 'ruleSetVersion', 'taxSlayerMappingVersion']) || !object(intake)
    || !exact(intake, intakeKeys) || intake.questionnaireMode !== undefined && intake.questionnaireMode !== 'questions-only'
    || intake.taxFilingCaseId !== row.taxFilingCaseId || intake.taxYear !== 2026 || intake.revision !== row.answerRevision
    || typeof intake.updatedAt !== 'string' || !Number.isFinite(Date.parse(intake.updatedAt))
    || !exact(intake.answers, ['filingStatus', 'residenceState', 'dependentCount', 'guided'])
    || intake.answers.dependentCount !== null && (typeof intake.answers.dependentCount !== 'number'
      || !Number.isInteger(intake.answers.dependentCount) || intake.answers.dependentCount < 0 || intake.answers.dependentCount > 99)
    || !isGuidedIntakeAnswers(intake.answers.guided)
    || !isGuidedDocumentReceipts(intake.documentReceipts) || !object(snapshot.ruleSetVersion)
    || snapshot.ruleSetVersion.id !== row.ruleSetVersionId
    || (snapshot.taxSlayerMappingVersion?.id ?? null) !== row.taxSlayerMappingVersionId
    || guidedQuestionnaireVersion(intake.answers.guided) !== snapshot.ruleSetVersion.questionnaireVersion
    || !(row.createdAt instanceof Date) || !Number.isFinite(row.createdAt.getTime())) unavailable();
  const rule = snapshot.ruleSetVersion;
  const mapping = snapshot.taxSlayerMappingVersion;
  if (!exact(rule, ['id', 'key', 'version', 'taxYear', 'questionnaireVersion', 'checklistVersion', 'states',
    'filingStatuses', 'definition', 'reviewStatus', 'reviewReference'])
    || mapping !== null && !exact(mapping, ['id', 'key', 'version', 'ruleSetVersionId', 'providerProduct',
      'providerVersion', 'officeProfile', 'definition', 'reviewStatus', 'reviewReference'])) unavailable();
  try {
    // Frozen policy is validated on its own; reading history never replaces it
    // with a later catalog definition or a differently approved mapping.
    const frozenRule = { ...rule, createdAt: row.createdAt } as RuleRow;
    if (mode === 'ordinary') {
      if (mapping !== null || row.taxSlayerMappingVersionId !== null || intake.questionnaireMode !== undefined) unavailable();
      assertApprovedIntakeRule(frozenRule, intake);
    } else {
      assertLocalIntakeRule(frozenRule, intake);
      if (mapping) assertLocalTaxSlayerMapping({ ...mapping, createdAt: row.createdAt } as MappingRow, frozenRule);
    }
  } catch { unavailable(); }
  return { id: row.id, taxFilingCaseId: row.taxFilingCaseId, sequence: row.sequence, previousSelectionId: row.previousSelectionId,
    ruleSetVersionId: row.ruleSetVersionId, taxSlayerMappingVersionId: row.taxSlayerMappingVersionId,
    answerRevision: row.answerRevision, snapshot, createdAt: row.createdAt.toISOString(), mode };
}

export function projectIntakeRuleSelection(row: SelectionRow): IntakeRuleSelection {
  return projectRuleSelection(row, 'local-rehearsal');
}

export function projectApprovedIntakeRuleSelection(row: SelectionRow): ApprovedIntakeRuleSelection {
  return projectRuleSelection(row, 'ordinary');
}

/** The caller holds the current case/intake write locks. A compatible opening
 * appends a selection; it never changes an earlier rule or mapping snapshot. */
export async function readCompatibleIntakeRuleSelection(transaction: TaxFilingCaseTransaction,
  intake: IntakeRecord, previous: SelectionRow): Promise<{ rule: RuleRow; mapping: MappingRow | null } | undefined> {
  const selected = projectIntakeRuleSelection(previous);
  assertSelectedIntakeAnswers(selected, intake);
  const oldRule = selected.snapshot.ruleSetVersion;
  if (oldRule.questionnaireVersion >= 3) return;
  const [rule] = await transaction.select().from(taxFilingCaseIntakeRuleVersion).where(and(
    eq(taxFilingCaseIntakeRuleVersion.key, oldRule.key),
    eq(taxFilingCaseIntakeRuleVersion.taxYear, intake.taxYear),
    gt(taxFilingCaseIntakeRuleVersion.version, oldRule.version),
    eq(taxFilingCaseIntakeRuleVersion.questionnaireVersion, 3),
    eq(taxFilingCaseIntakeRuleVersion.reviewStatus, 'local-rehearsal'),
  )).orderBy(desc(taxFilingCaseIntakeRuleVersion.version)).limit(1);
  // Catalogue availability cannot authorize a different filing scope or planner.
  // Invalid or incompatible new configuration leaves the old selection in use.
  try { assertLocalIntakeRule(rule, intake); } catch { return; }
  const oldDefinition = oldRule.definition as IntakeRuleDefinition;
  const nextDefinition = rule.definition as IntakeRuleDefinition;
  if (!oldDefinition.questionIds.every(id => nextDefinition.questionIds.includes(id))
    || canonicalGuidedJson(oldDefinition.documentRules) !== canonicalGuidedJson(nextDefinition.documentRules)
    || !oldDefinition.reviewRules.every(oldReview => nextDefinition.reviewRules.some(nextReview =>
      nextReview.id === oldReview.id && canonicalGuidedJson(nextReview) === canonicalGuidedJson(oldReview)))) return;

  const oldMapping = selected.snapshot.taxSlayerMappingVersion;
  if (!oldMapping) return { rule, mapping: null };
  const [mapping] = await transaction.select().from(taxFilingCaseTaxSlayerMappingVersion).where(and(
    eq(taxFilingCaseTaxSlayerMappingVersion.key, oldMapping.key),
    eq(taxFilingCaseTaxSlayerMappingVersion.ruleSetVersionId, rule.id),
    gte(taxFilingCaseTaxSlayerMappingVersion.version, oldMapping.version),
    eq(taxFilingCaseTaxSlayerMappingVersion.reviewStatus, 'local-rehearsal'),
  )).orderBy(desc(taxFilingCaseTaxSlayerMappingVersion.version)).limit(1);
  try { assertLocalTaxSlayerMapping(mapping, rule); } catch { return; }
  if (mapping.officeProfile !== oldMapping.officeProfile || mapping.providerProduct !== oldMapping.providerProduct
    || mapping.providerVersion !== oldMapping.providerVersion
    || canonicalGuidedJson(mapping.definition) !== canonicalGuidedJson(oldMapping.definition)) return;
  return { rule, mapping };
}

/** Called only by the explicit local policy after the ordinary case/intake locks. */
export async function assertPinnedIntakeAnswers(transaction: TaxFilingCaseTransaction, intake: IntakeRecord, nextAnswers: IntakeAnswers) {
  const selected = await readLatestIntakeRuleSelection(transaction, intake.taxFilingCaseId);
  if (!selected) return;
  assertSelectedIntakeAnswers(projectIntakeRuleSelection(selected), intake, nextAnswers);
}

export function assertSelectedIntakeAnswers(selection: IntakeRuleSelection, intake: IntakeRecord,
  nextAnswers: IntakeAnswers = intake.answers) {
  if (selection.taxFilingCaseId !== intake.taxFilingCaseId) changed();
  const frozen = selection.snapshot.ruleSetVersion;
  // Existing selected behavior remains authoritative even if a catalog is later extended.
  const effective = { ...nextAnswers, guided: nextAnswers.guided ?? intake.answers.guided };
  if (guidedQuestionnaireVersion(effective.guided) !== frozen.questionnaireVersion
    || !effective.filingStatus || !(frozen.filingStatuses as string[]).includes(effective.filingStatus)
    || !effective.residenceState || !(frozen.states as string[]).includes(effective.residenceState)) changed();
}
