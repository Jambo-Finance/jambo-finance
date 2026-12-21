import 'server-only';

import { createHash } from 'node:crypto';
import { and, eq, is, isNull, SQL, sql } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { taxFilingCase, taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import { taxFilingCaseIntake } from '../../database/tax-filing-case-intake';
import { taxFilingCaseGuidedIntake } from '../../database/tax-filing-case-guided-intake';
import { taxFilingCaseIntakeRuleSelection as selections, taxFilingCaseIntakeRuleVersion as rules } from '../../database/tax-filing-case-intake-versions';
import { guidedIntakeMaximumBytes, isGuidedDocumentReceipts, isGuidedIntakeAnswers,
  isGuidedIntakeReviewFacts, orderedGuidedW2FormFiles, type GuidedDocumentReceipt, type IntakeRecord } from '../../features/client-account/intake-contracts';
import { getJointSpouseBinding, resolveGuidedIntakeReview } from '../../features/client-account/intake-review-model';
import { isUuidV4 } from '../../lib/route-identifiers';
import { accessDenied, canonicalGuidedJson, changed, digest } from './document-model';
import { mockIntakeReview, projectIntakeReviewVersions, readCheckedIntakeReviewFiles,
  registerOrdinaryIntakeReviewAdapter, type GuidedIntakeAdapter } from './intake-guided';
import { assertApprovedIntakeRule, createOrdinaryIntakeVersionSnapshot, projectApprovedIntakeRuleSelection,
  readLatestIntakeRuleSelection } from './intake-versions';
import type { TaxFilingCaseTransaction } from './transactions';

type ApprovedContent = Readonly<{ policyVersion: string; contentSha256: string }>;
type AcceptanceKind = 'engagement' | 'consent';
type TaxpayerRole = 'primary' | 'spouse';
type Rule = Omit<typeof rules.$inferSelect, 'createdAt'>;

export type OrdinaryIntakeReviewPolicy = Readonly<{
  ruleSetVersionId: string;
  ruleSha256: string;
  engagement: ApprovedContent;
  consent: ApprovedContent;
}>;

export type OrdinaryIntakeEvidenceScope = Readonly<{
  taxFilingCaseId: string;
  taxYear: 2026;
  actorUserId: string;
  clientAccessRevision: number;
  intakeRevision: number;
  answersSha256: string;
  spousePersonId: string;
  spouseBindingSha256: string;
  ruleSetVersionId: string;
  ruleSha256: string;
  taxSlayerMappingVersionId: null;
  scopeSha256: string;
}>;

type AcceptanceEvidence = ApprovedContent & Readonly<{
  id: string;
  revision: number;
  kind: AcceptanceKind;
  scopeSha256: string;
  authoritySha256?: string;
  proof: SQL<boolean>;
}>;
type TaxpayerIdentityEvidence = Readonly<{
  taxpayerSubjectId: string;
  taxpayerUserId: string;
  inputRevision: number;
  decisionId: string;
  evidenceVersionId: string;
  role: TaxpayerRole;
  scopeSha256: string;
  authoritySha256?: string;
  proof: SQL<boolean>;
}>;

export type OrdinaryIntakeEvidenceReaders = Readonly<{
  readAcceptance: (transaction: TaxFilingCaseTransaction, scope: OrdinaryIntakeEvidenceScope,
    kind: AcceptanceKind) => Promise<AcceptanceEvidence | null>;
  readTaxpayerIdentity: (transaction: TaxFilingCaseTransaction, scope: OrdinaryIntakeEvidenceScope,
    role: TaxpayerRole) => Promise<TaxpayerIdentityEvidence | null>;
}>;

type ReviewContext = Readonly<{
  transaction: TaxFilingCaseTransaction;
  intake: IntakeRecord;
  actorUserId: string;
  clientAccessRevision: number;
  selectedFiles: readonly GuidedDocumentReceipt[];
  checkedFileProof: SQL<boolean>;
}>;

type Preflight = (context: ReviewContext) => Promise<Readonly<{
  authoritySha256: string; scopeSha256: string; proof: SQL<boolean>; releasedProof: SQL<boolean>; rule: typeof rules.$inferSelect;
}>>;
const preflights = new WeakSet<Preflight>();
export type OrdinaryIntakeReviewAdapter = Readonly<{
  resolve: (input: OrdinaryReviewInput) => ReturnType<typeof resolveOrdinaryIntakeReview>;
}>;

export function createOrdinaryIntakeReviewAdapter(preflight: Preflight, staffHandoff = false): OrdinaryIntakeReviewAdapter {
  if (!preflights.has(preflight)) throw new Error('Invalid ordinary Intake review preflight.');
  return registerOrdinaryIntakeReviewAdapter(Object.freeze({ resolve: input => resolveOrdinaryIntakeReview(preflight, input, staffHandoff) }));
}

const uuid = (value: unknown): value is string => typeof value === 'string' && isUuidV4(value) && value === value.toLowerCase();
const sha256 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const revision = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value)
  && value > 0 && value <= 2147483647;
const text = (value: unknown, max: number): value is string => typeof value === 'string'
  && value.length > 0 && Buffer.byteLength(value, 'utf8') <= max && value === value.trim()
  && value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value);
const rehearsalReference = /^(?:mock|local-rehearsal|guided-local)(?:[.:-]|$)/i;
const policyVersion = (value: unknown) => text(value, 128) && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)
  && !rehearsalReference.test(value);

/** All the mutable catalog facts are included except the storage timestamp. */
export function ordinaryIntakeRuleDigest(rule: Rule): string {
  const { id, key, version, taxYear, questionnaireVersion, checklistVersion, states,
    filingStatuses, definition, reviewStatus, reviewReference } = rule;
  return digest({ id, key, version, taxYear, questionnaireVersion, checklistVersion, states,
    filingStatuses, definition, reviewStatus, reviewReference });
}

function ruleProof(rule: Rule): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${rules} WHERE ${rules.id} = ${rule.id}
    AND ${rules.key} = ${rule.key} AND ${rules.version} = ${rule.version}
    AND ${rules.taxYear} = 2026 AND ${rules.questionnaireVersion} = 3 AND ${rules.reviewStatus} = 'approved'
    AND ${rules.checklistVersion} = ${rule.checklistVersion} AND ${rules.reviewReference} = ${rule.reviewReference}
    AND ${rules.states} = ${canonicalGuidedJson(rule.states)}::jsonb
    AND ${rules.filingStatuses} = ${canonicalGuidedJson(rule.filingStatuses)}::jsonb
    AND ${rules.definition} = ${canonicalGuidedJson(rule.definition)}::jsonb)`;
}

function currentIntakeProof(scope: OrdinaryIntakeEvidenceScope, intake: IntakeRecord,
  state: 'DRAFT' | 'READY_FOR_STAFF' | 'CLIENT_ACTION_REQUIRED' | 'PREP_IN_PROGRESS'): SQL<boolean> {
  const { taxFilingCaseId, actorUserId, clientAccessRevision, intakeRevision } = scope;
  return sql<boolean>`EXISTS (SELECT 1 FROM ${taxFilingCase}
    JOIN ${user} ON ${user.id} = ${taxFilingCase.createdByUserId}
    JOIN ${taxFilingCaseClientAccess} ON ${taxFilingCaseClientAccess.taxFilingCaseId} = ${taxFilingCase.id}
      AND ${taxFilingCaseClientAccess.userId} = ${user.id}
    JOIN ${taxFilingCaseIntake} ON ${taxFilingCaseIntake.taxFilingCaseId} = ${taxFilingCase.id}
    JOIN ${taxFilingCaseGuidedIntake} ON ${taxFilingCaseGuidedIntake.taxFilingCaseId} = ${taxFilingCase.id}
    WHERE ${taxFilingCase.id} = ${taxFilingCaseId} AND ${taxFilingCase.taxYear} = 2026
      AND ${taxFilingCase.serviceCode} = 'individual_return' AND ${taxFilingCase.workflowState} = ${state}
      AND ${user.id} = ${actorUserId} AND ${user.emailVerified} = true
      AND ${taxFilingCaseClientAccess.revision} = ${clientAccessRevision} AND ${taxFilingCaseClientAccess.revokedAt} IS NULL
      AND ${taxFilingCaseIntake.revision} = ${intakeRevision}
      AND ${taxFilingCaseIntake.filingStatus} = 'marriedFilingJointly' AND ${taxFilingCaseIntake.residenceState} = 'TX'
      AND ${taxFilingCaseIntake.dependentCount} IS NOT DISTINCT FROM ${intake.answers.dependentCount}
      AND ${taxFilingCaseGuidedIntake.guidedAnswers} = ${canonicalGuidedJson(intake.answers.guided)}::jsonb
      AND ${taxFilingCaseGuidedIntake.documentReceipts} = ${canonicalGuidedJson(intake.documentReceipts ?? [])}::jsonb)`;
}

async function proofHolds(transaction: TaxFilingCaseTransaction, proof: SQL<boolean>): Promise<boolean> {
  const result = await transaction.execute<{ allowed: boolean }>(sql`SELECT (${proof}) AS allowed`);
  return result.rows[0]?.allowed === true;
}

function acceptance(evidence: AcceptanceEvidence | null, kind: AcceptanceKind, scope: OrdinaryIntakeEvidenceScope,
  expected: ApprovedContent) {
  if (!evidence || !uuid(evidence.id) || !revision(evidence.revision) || evidence.kind !== kind
    || evidence.scopeSha256 !== scope.scopeSha256 || evidence.policyVersion !== expected.policyVersion
    || evidence.contentSha256 !== expected.contentSha256
    || evidence.authoritySha256 !== undefined && !sha256(evidence.authoritySha256) || !is(evidence.proof, SQL)) changed('INTAKE_CHANGED');
  const { id, revision: evidenceRevision, policyVersion, contentSha256, authoritySha256 } = evidence;
  return { facts: { id, revision: evidenceRevision, policyVersion, contentSha256,
    ...(authoritySha256 === undefined ? {} : { authoritySha256 }) }, proof: evidence.proof };
}

function identity(evidence: TaxpayerIdentityEvidence | null, role: TaxpayerRole, scope: OrdinaryIntakeEvidenceScope) {
  if (!evidence || !uuid(evidence.taxpayerSubjectId) || !text(evidence.taxpayerUserId, 256)
    || !revision(evidence.inputRevision) || !uuid(evidence.decisionId) || !uuid(evidence.evidenceVersionId)
    || evidence.role !== role || evidence.scopeSha256 !== scope.scopeSha256
    || evidence.authoritySha256 !== undefined && !sha256(evidence.authoritySha256) || !is(evidence.proof, SQL)) changed('INTAKE_CHANGED');
  const { taxpayerSubjectId, taxpayerUserId, inputRevision, decisionId, evidenceVersionId, authoritySha256 } = evidence;
  return { facts: { taxpayerSubjectId, taxpayerUserId, inputRevision, decisionId, evidenceVersionId,
    ...(authoritySha256 === undefined ? {} : { authoritySha256 }) }, proof: evidence.proof };
}

function selectedPackage(intake: IntakeRecord, selectedFiles: readonly GuidedDocumentReceipt[], employerId: string): string {
  if (!isGuidedDocumentReceipts(selectedFiles)) changed('INTAKE_CHANGED');
  const ordered = orderedGuidedW2FormFiles(selectedFiles);
  if (!ordered) changed('INTAKE_CHANGED');
  const retained = new Map(intake.documentReceipts?.map(file => [file.versionId, file]));
  if (!ordered.every((file, index) => {
    const saved = retained.get(file.versionId);
    return saved && selectedFiles[index].versionId === file.versionId && file.owner === 'primary'
      && file.uploadedBy === 'primary' && file.formNumber === 1 && file.source?.id === employerId
      && canonicalGuidedJson(saved) === canonicalGuidedJson(file);
  })) changed('INTAKE_CHANGED');
  return digest(ordered);
}

/** Exact reference for authorized evidence owners. This computes a binding;
 * the ordinary preflight still checks the rule, both taxpayers and all files. */
export function buildOrdinaryIntakeEvidenceScope(intake: IntakeRecord, actorUserId: string, clientAccessRevision: number,
  ruleSetVersionId: string, ruleSha256: string): OrdinaryIntakeEvidenceScope {
  const spouse = getJointSpouseBinding(intake);
  if (!spouse || !uuid(spouse.spousePersonId)) accessDenied();
  const binding = {
    taxFilingCaseId: intake.taxFilingCaseId, taxYear: intake.taxYear, actorUserId, clientAccessRevision,
    intakeRevision: intake.revision, answersSha256: digest(intake.answers), spousePersonId: spouse.spousePersonId,
    spouseBindingSha256: createHash('sha256').update(spouse.personBindingValue).digest('hex'),
    ruleSetVersionId, ruleSha256, taxSlayerMappingVersionId: null,
  } as const;
  return Object.freeze({ ...binding, scopeSha256: digest(binding) });
}

async function readActiveClientAccess(transaction: TaxFilingCaseTransaction, taxFilingCaseId: string, userId: string) {
  const [access] = await transaction.select({ revision: taxFilingCaseClientAccess.revision }).from(taxFilingCaseClientAccess)
    .where(and(eq(taxFilingCaseClientAccess.taxFilingCaseId, taxFilingCaseId), eq(taxFilingCaseClientAccess.userId, userId),
      isNull(taxFilingCaseClientAccess.revokedAt)));
  return access;
}

async function readApprovedJointEvidence(transaction: TaxFilingCaseTransaction, intake: IntakeRecord,
  scope: OrdinaryIntakeEvidenceScope, { engagement, consent }: Pick<OrdinaryIntakeReviewPolicy, 'engagement' | 'consent'>,
  { readAcceptance, readTaxpayerIdentity }: OrdinaryIntakeEvidenceReaders) {
  const { ruleSetVersionId, ruleSha256, actorUserId } = scope;
  const [rule] = await transaction.select().from(rules).where(eq(rules.id, ruleSetVersionId));
  assertApprovedIntakeRule(rule, intake);
  if (ordinaryIntakeRuleDigest(rule) !== ruleSha256) changed('INTAKE_CHANGED');

  const approvedEngagement = acceptance(await readAcceptance(transaction, scope, 'engagement'), 'engagement', scope, engagement);
  const approvedConsent = acceptance(await readAcceptance(transaction, scope, 'consent'), 'consent', scope, consent);
  const primary = identity(await readTaxpayerIdentity(transaction, scope, 'primary'), 'primary', scope);
  const spouseIdentity = identity(await readTaxpayerIdentity(transaction, scope, 'spouse'), 'spouse', scope);
  if (approvedEngagement.facts.id === approvedConsent.facts.id || primary.facts.taxpayerUserId !== actorUserId
    || spouseIdentity.facts.taxpayerUserId === actorUserId || spouseIdentity.facts.taxpayerSubjectId === primary.facts.taxpayerSubjectId
    || spouseIdentity.facts.decisionId === primary.facts.decisionId
    || spouseIdentity.facts.evidenceVersionId === primary.facts.evidenceVersionId) changed('INTAKE_CHANGED');
  return { rule, approvedEngagement, approvedConsent, primary, spouseIdentity };
}

// Saving No can retain earlier rows in a draft. The Texas rule must also
// exclude those rows from the full answer snapshot that goes to Staff.
function hasNoDependents({ dependentCount, guided }: IntakeRecord['answers']) {
  return dependentCount === 0 && guided?.hasDependents === 'no'
    && !guided.dependents?.length && !guided.householdConfirmation?.people.length;
}

/** Presentation only. The caller holds the draft lock. No file selection,
 * rule adoption, token or Send may result from this check. */
export async function readOrdinaryDraftReviewProof(transaction: TaxFilingCaseTransaction, intake: IntakeRecord,
  userId: string, policy: OrdinaryIntakeReviewPolicy, readers: OrdinaryIntakeEvidenceReaders) {
  if (!getJointSpouseBinding(intake) || intake.answers.residenceState !== 'TX' || intake.taxYear !== 2026
    || !hasNoDependents(intake.answers)) return null;
  const access = await readActiveClientAccess(transaction, intake.taxFilingCaseId, userId);
  if (!access) accessDenied();
  const scope = buildOrdinaryIntakeEvidenceScope(intake, userId, access.revision, policy.ruleSetVersionId, policy.ruleSha256);
  const { rule, approvedEngagement, approvedConsent, primary, spouseIdentity } =
    await readApprovedJointEvidence(transaction, intake, scope, policy, readers);
  const proof = sql<boolean>`(${currentIntakeProof(scope, intake, 'DRAFT')}) AND (${ruleProof(rule)})
    AND (${approvedEngagement.proof}) AND (${approvedConsent.proof}) AND (${primary.proof}) AND (${spouseIdentity.proof})`;
  return await proofHolds(transaction, proof) ? proof : null;
}

/** Server-only. The existing Intake command holds the Case and Intake locks and
 * owns the native session checks. The owning readers return current authority
 * only after checking their exact protected records on this same transaction.
 * Apply the returned predicate again in the command's final session check. */
export function createOrdinaryIntakeReviewPreflight(policy: OrdinaryIntakeReviewPolicy, readers: OrdinaryIntakeEvidenceReaders) {
  const preflight = buildReviewPreflight(policy, readers);
  preflights.add(preflight);
  return preflight;
}

function buildReviewPreflight(policy: OrdinaryIntakeReviewPolicy, readers: OrdinaryIntakeEvidenceReaders,
  replacementProof?: SQL<boolean>): Preflight {
  const { ruleSetVersionId, ruleSha256 } = policy;
  const engagement = Object.freeze({ ...policy.engagement });
  const consent = Object.freeze({ ...policy.consent });
  if (!uuid(ruleSetVersionId) || !sha256(ruleSha256) || ![engagement, consent]
    .every(content => policyVersion(content.policyVersion) && sha256(content.contentSha256))) {
    throw new Error('Invalid ordinary Intake review policy.');
  }
  const { readAcceptance, readTaxpayerIdentity } = readers;

  return async ({ transaction, intake, actorUserId, clientAccessRevision, selectedFiles, checkedFileProof }) => {
    const { answers } = intake;
    if (!uuid(intake.taxFilingCaseId) || intake.taxYear !== 2026 || !revision(intake.revision)
      || !text(actorUserId, 256) || !revision(clientAccessRevision) || !is(checkedFileProof, SQL)
      || answers.filingStatus !== 'marriedFilingJointly' || answers.residenceState !== 'TX'
      || answers.guided?.questionnaireVersion !== 3 || !isGuidedIntakeAnswers(answers.guided)) accessDenied();
    const { guided } = answers;
    const { joint, employers } = guided;
    if (!hasNoDependents(answers) || !employers || employers.length !== 1
      || (employers[0].name !== null && !employers[0].name?.trim()) || guided.wages !== 'yes'
      || guided.business !== 'no' || guided.has1099Forms !== 'no'
      || joint?.agreement !== 'yes' || joint.maritalChange !== 'no' || joint.differentStates !== 'no'
      || joint.uploadChoice !== 'primary'
      || joint.spouseIncome?.wages !== 'no' || joint.spouseIncome.business !== 'no' || joint.spouseIncome.has1099Forms !== 'no') {
      changed('INTAKE_CHANGED');
    }
    const selectedFilesSha256 = selectedPackage(intake, selectedFiles, employers[0].id);
    const scope = buildOrdinaryIntakeEvidenceScope(intake, actorUserId, clientAccessRevision, ruleSetVersionId, ruleSha256);
    const current = replacementProof
      ? sql<boolean>`(${currentIntakeProof(scope, intake, 'CLIENT_ACTION_REQUIRED')}) AND (${replacementProof})`
      : currentIntakeProof(scope, intake, 'DRAFT');
    if (!await proofHolds(transaction, current)) accessDenied();

    const { rule, approvedEngagement, approvedConsent, primary, spouseIdentity } =
      await readApprovedJointEvidence(transaction, intake, scope, { engagement, consent }, { readAcceptance, readTaxpayerIdentity });
    const predicates = [ruleProof(rule), checkedFileProof,
      approvedEngagement.proof, approvedConsent.proof, primary.proof, spouseIdentity.proof];
    const common = sql<boolean>`${sql.join(predicates.map(predicate => sql`(${predicate})`), sql` AND `)}`;
    const proof = sql<boolean>`(${current}) AND (${common})`;
    if (!await proofHolds(transaction, proof)) changed('INTAKE_CHANGED');
    const authoritySha256 = digest({ scopeSha256: scope.scopeSha256, selectedFilesSha256, engagement: approvedEngagement.facts,
      consent: approvedConsent.facts, primary: primary.facts, spouse: spouseIdentity.facts });
    // The request closes on Send. The caller checks the saved response link
    // alongside this final check of the file, both taxpayers and their terms.
    const next = currentIntakeProof(scope, intake, replacementProof ? 'PREP_IN_PROGRESS' : 'READY_FOR_STAFF');
    const releasedProof = sql<boolean>`(${next}) AND (${common})`;
    return Object.freeze({ authoritySha256, scopeSha256: scope.scopeSha256, proof, releasedProof, rule });
  };
}

type OrdinaryReviewInput = {
  transaction: TaxFilingCaseTransaction; intake: IntakeRecord; userId: string; guided?: GuidedIntakeAdapter;
  selectedVersionIds?: readonly string[]; scopeChecked?: true;
  adoptSelection?: (input: { rule: typeof rules.$inferSelect; previous: typeof selections.$inferSelect | undefined;
    proof: SQL<boolean> }) => Promise<typeof selections.$inferSelect>;
};

export type OrdinaryReplacementReviewInput = OrdinaryReviewInput & Readonly<{ replacementProof: SQL<boolean> }>;

/** A correction never registers a draft adapter or publishes a second Staff handoff. */
export function resolveOrdinaryReplacementReview(policy: OrdinaryIntakeReviewPolicy, readers: OrdinaryIntakeEvidenceReaders,
  input: OrdinaryReplacementReviewInput) {
  if (!is(input.replacementProof, SQL) || input.selectedVersionIds?.length !== 1) accessDenied();
  const preflight = buildReviewPreflight(policy, readers, input.replacementProof);
  return resolveOrdinaryIntakeReview(preflight, input, true);
}

/** Existing Review and Send own the native session and Case locks. This resolves
 * the exact native checked selection without invoking the rehearsal checklist. */
async function resolveOrdinaryIntakeReview(preflight: Preflight, input: OrdinaryReviewInput, staffHandoff: boolean) {
  const { transaction, intake, userId, selectedVersionIds, scopeChecked, adoptSelection } = input;
  const documents = mockIntakeReview(input.guided);
  if (!documents || !selectedVersionIds) accessDenied();
  const taxFilingCaseId = intake.taxFilingCaseId;
  if (!scopeChecked) await documents.assertCase({ taxFilingCaseId, userId, transaction });

  const access = await readActiveClientAccess(transaction, taxFilingCaseId, userId);
  if (!access) accessDenied();
  const previous = await readLatestIntakeRuleSelection(transaction, taxFilingCaseId);
  if (previous && (previous.actorUserId !== userId || previous.taxSlayerMappingVersionId !== null)
    || !adoptSelection && previous?.answerRevision !== intake.revision) changed('INTAKE_CHANGED');
  const allFiles = intake.documentReceipts ?? [];
  const { files, proof: checkedFileProof } = await readCheckedIntakeReviewFiles(documents,
    { transaction, intake, userId, ...(scopeChecked ? { scopeChecked } : {}) }, allFiles, selectedVersionIds);
  const { authoritySha256, scopeSha256, proof: authorityProof, releasedProof, rule } = await preflight({ transaction, intake, actorUserId: userId,
    clientAccessRevision: access.revision, selectedFiles: files, checkedFileProof });

  const facts = { ...resolveGuidedIntakeReview({ intake, files, checks: { identityApproved: true, consentAccepted: true,
    currentVersionIds: selectedVersionIds, failedUpload: false,
    fileChecks: Object.fromEntries(selectedVersionIds.map(id => [id, 'safe'])) } }), checklistVersion: 'guided-office-v3' as const };
  if (!isGuidedIntakeReviewFacts(facts, files)) changed('INTAKE_CHANGED');
  if (previous && previous.ruleSetVersionId !== rule.id) changed('INTAKE_CHANGED');
  const expected = canonicalGuidedJson(createOrdinaryIntakeVersionSnapshot(intake, rule));
  const matches = (row: typeof selections.$inferSelect | undefined): row is typeof selections.$inferSelect =>
    !!row && row.taxFilingCaseId === taxFilingCaseId && row.actorUserId === userId && row.answerRevision === intake.revision
    && row.ruleSetVersionId === rule.id && row.taxSlayerMappingVersionId === null && canonicalGuidedJson(row.snapshot) === expected;
  let row = previous;
  if (!matches(row)) {
    if (!adoptSelection || facts.gates.some(gate => gate.status !== 'ready')
      || facts.requirements.some(requirement => requirement.status !== 'complete')) changed('INTAKE_CHANGED');
    row = await adoptSelection({ rule, previous, proof: authorityProof });
    if (!matches(row)) changed('INTAKE_CHANGED');
  }
  const selection = projectApprovedIntakeRuleSelection(row);
  const selectionProof = sql<boolean>`(SELECT ${selections.id} FROM ${selections}
    WHERE ${selections.taxFilingCaseId} = ${taxFilingCaseId} ORDER BY ${selections.sequence} DESC LIMIT 1) = ${row.id}::uuid`;
  const proof = sql<boolean>`(${authorityProof}) AND (${selectionProof})`;
  const review = { taxFilingCaseId, taxYear: intake.taxYear, revision: intake.revision, answers: intake.answers, files,
    draftFilesHash: digest(allFiles), ...facts, versionSelection: projectIntakeReviewVersions(selection) };
  const ordinaryAuthority = { sha256: authoritySha256, clientAccessRevision: access.revision,
    ...(staffHandoff ? { staffHandoff: true as const } : {}) };
  const fingerprint = canonicalGuidedJson({ review, ordinaryAuthority, rules: selection.snapshot.ruleSetVersion, mapping: null });
  if (Buffer.byteLength(fingerprint, 'utf8') > guidedIntakeMaximumBytes - 2_048) changed('INTAKE_CHANGED');
  return { review: { ...review, reviewToken: createHash('sha256').update(fingerprint).digest('hex') }, selection, proof, ordinaryAuthority,
    scopeSha256, releasedProof: sql<boolean>`(${releasedProof}) AND (${selectionProof})` };
}
