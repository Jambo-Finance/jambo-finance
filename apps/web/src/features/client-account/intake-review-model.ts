import type {
  GuidedDocumentReceipt, GuidedDocumentSource, IntakeAnswers, IntakeDocumentSnapshot, IntakeRecord, IntakeReview,
  IntakeReviewGate, IntakeReviewQuestion, IntakeReviewRequirement,
} from './intake-contracts';
import { guidedQuestionnaireVersion, orderedGuidedW2FormFiles } from './intake-contracts';
import { answered, getGuidedIncome, getGuidedPersonAnswers, getGuidedSupplementalQuestions, intakeSteps, isJointIntake, type Step } from './intake-flow-model';

export type GuidedDocumentRequirementDefinition = Readonly<{
  id: string;
  kind: IntakeReviewRequirement['kind'];
  sourceId: string;
  source: GuidedDocumentSource;
}>;

/** Trusted local-adapter facts; answers and received-file receipts cannot grant these checks. */
export type GuidedIntakeReviewChecks = Readonly<{
  identityApproved: boolean;
  consentAccepted: boolean;
  fileChecks: Readonly<Record<string, 'pending' | 'safe' | 'simulated-safe' | 'blocked'>>;
  failedUpload: boolean;
  spouseUploadAllowed?: boolean;
  /** Trusted retained-history exclusions for a replaced participant binding. */
  inactiveVersionIds?: readonly string[];
  /** The real document ledger identifies exact current versions. A missing
   * pointer leaves the receipt pending until its storage binding is recovered. */
  currentVersionIds?: readonly string[];
}>;

export const intakeReviewQuestionCodes = ['household', 'dependents', 'business', 'forms1099', 'uncertain-answer', 'missing-answers',
  'staff-read-1099-details', 'staff-read-1099-details-changed', 'joint-filing', 'joint-agreement', 'joint-marital-change', 'joint-different-states', 'spouse-upload'] as const;
export type IntakeReviewQuestionCode = (typeof intakeReviewQuestionCodes)[number];

/** Retained history can outlive an active question or document request. */
export function isGuidedDocumentRequested(intake: IntakeRecord, file: GuidedDocumentReceipt): boolean {
  const source = file.source;
  if (!source) return file.kind === 'support';
  return getGuidedDocumentRequirements(intake.answers).some(requirement => requirement.source.type === source.type
    && requirement.source.id === source.id && requirement.source.record === source.record
    && requirement.source.personId === source.personId);
}

function sourceKey(source: GuidedDocumentSource) {
  return `${source.personId ? `spouse:${source.personId}:` : ''}${source.type}:${source.id}:${source.record}`;
}

/** Binding facts only; authorization is owned by the native permission service. */
export function getJointSpouseBinding(intake: Pick<IntakeRecord, 'taxFilingCaseId' | 'answers'>): {
  spousePersonId: string; personBindingValue: string;
} | null {
  const joint = intake.answers.guided?.joint;
  if (!isJointIntake(intake.answers) || !joint?.spouseId || !joint.spouseName?.trim()) return null;
  return { spousePersonId: joint.spouseId,
    personBindingValue: JSON.stringify([intake.taxFilingCaseId, 3, joint.spouseId, joint.spouseName.trim()]) };
}

/** Active requests only. Retained history creates no new document request. */
export function getGuidedDocumentRequirements(answers: IntakeAnswers): readonly GuidedDocumentRequirementDefinition[] {
  const requirements: GuidedDocumentRequirementDefinition[] = [];
  const addIncome = (person: 'primary' | 'spouse') => {
    const guided = getGuidedIncome(answers, person), personId = person === 'spouse' ? answers.guided?.joint?.spouseId : undefined;
    const add = (kind: GuidedDocumentRequirementDefinition['kind'], source: GuidedDocumentSource) => {
      const represented = personId ? { ...source, personId } : source;
      requirements.push({ id: sourceKey(represented), kind, sourceId: source.id, source: represented });
    };
    if (guided.wages === 'yes') for (const employer of guided.employers ?? []) add('w2', { type: 'employer', id: employer.id, record: 'w2' });
    if (guided.business === 'yes') for (const business of guided.businesses ?? []) {
      add('business-income', { type: 'business', id: business.id, record: 'income' });
      if (business.hasExpenses === 'yes') add('business-expenses', { type: 'business', id: business.id, record: 'expenses' });
    }
    if (guided.has1099Forms === 'yes') for (const form of guided.forms1099 ?? []) add('form1099', { type: 'form1099', id: form.id, record: '1099' });
  };
  addIncome('primary');
  if (isJointIntake(answers) && answers.guided?.joint?.agreement === 'yes' && answers.guided.joint.spouseId) addIncome('spouse');
  return requirements;
}

/** A saved choice retains its exact file version even when the source is hidden
 * or the file is replaced. Only an active, independently verified choice can
 * satisfy a printed-details question. */
export type StaffReadPrinted1099Choice = Readonly<{
  source: GuidedDocumentSource; versionId: string; active: boolean; missingPaymentPurpose: boolean;
}>;

export function getStaffReadPrinted1099Choices(answers: IntakeAnswers): readonly StaffReadPrinted1099Choice[] {
  const active = new Set(getGuidedDocumentRequirements(answers).filter(row => row.kind === 'form1099').map(row => row.id));
  const choices: StaffReadPrinted1099Choice[] = [];
  const add = (person: 'primary' | 'spouse', personId?: string) => {
    for (const form of getGuidedIncome(answers, person).forms1099 ?? []) {
      if (form.staffReadPrintedDetailsVersionId === undefined) continue;
      const source = { type: 'form1099', id: form.id, record: '1099', ...(personId ? { personId } : {}) } as const;
      choices.push({ source, versionId: form.staffReadPrintedDetailsVersionId, active: active.has(sourceKey(source)),
        missingPaymentPurpose: (form.type === undefined || form.type === 'unsure' || form.type === '1099-k') && form.purpose === undefined });
    }
  };
  add('primary');
  if (answers.guided?.joint?.spouseId) add('spouse', answers.guided.joint.spouseId);
  return choices;
}

export function matchesStaffReadPrinted1099File(choice: StaffReadPrinted1099Choice, file: GuidedDocumentReceipt): boolean {
  return choice.active && file.versionId === choice.versionId && file.receipt.versionId === choice.versionId
    && file.receipt.state === 'received' && file.kind === 'support' && file.formNumber === 1 && file.part === 'whole'
    && file.owner === (choice.source.personId ? 'spouse' : 'primary')
    && file.source?.type === 'form1099' && file.source.record === '1099' && file.source.id === choice.source.id
    && file.source.personId === choice.source.personId;
}

/** An interrupted upload blocks review only while its document is still requested. */
export function hasActiveGuidedUploadFailure(answers: IntakeAnswers,
  failedUpload: null | { source?: GuidedDocumentSource }): boolean {
  if (failedUpload === null) return false;
  if (!failedUpload.source) return true;
  const failedSource = sourceKey(failedUpload.source);
  return getGuidedDocumentRequirements(answers).some(requirement => sourceKey(requirement.source) === failedSource);
}

function reviewQuestions(answers: IntakeAnswers, verifiedChoices: ReadonlySet<string>, incomeOnly = false, prefix = ''): IntakeReviewQuestion[] {
  const guided = answers.guided;
  const questions: IntakeReviewQuestion[] = [];
  const add = (id: string, code: IntakeReviewQuestionCode, sourceId?: string) => {
    questions.push({ id: prefix + id, code, ...(sourceId ? { sourceId } : {}) });
  };
  const uncertain = (id: string, answer: unknown, sourceId?: string) => {
    if (answer === 'unsure' || answer === null) add(`uncertain:${id}`, 'uncertain-answer', sourceId);
  };
  if (!incomeOnly && answers.filingStatus === 'headOfHousehold') {
    add('household', 'household');
    uncertain('qualifying-person', guided?.qualifyingPerson);
    if (['child', 'parent', 'other'].includes(guided?.qualifyingPerson ?? '')) uncertain('home-costs', guided?.homeCosts);
  }
  const hasDependents = guided?.hasDependents ?? (answers.dependentCount === null ? undefined : answers.dependentCount > 0 ? 'yes' : 'no');
  if (!incomeOnly && hasDependents === 'unsure') add('dependents', 'dependents');
  if (!incomeOnly && hasDependents === 'yes') for (const dependent of guided?.dependents?.slice(0, answers.dependentCount ?? undefined) ?? []) {
    add(`dependents:${dependent.id}`, 'dependents', dependent.id);
    for (const field of ['relationship', 'birthDate', 'monthsAtHome', 'fullTimeStudent', 'disabled',
      'selfSupport', 'filerSupport', 'jointReturn', 'otherClaimant', 'custodyOrRelease'] as const) {
      uncertain(`dependent:${dependent.id}:${field}`, dependent[field], dependent.id);
    }
  }
  uncertain('wages', guided?.wages);
  if (guided?.business === 'unsure') add('business', 'business');
  if (guided?.business === 'yes') for (const business of guided.businesses ?? []) {
    add(`business:${business.id}`, 'business', business.id);
    for (const field of ['payment', 'has1099', 'incomeRecords', 'hasExpenses', 'expenseRecords'] as const) {
      uncertain(`business:${business.id}:${field}`, business[field], business.id);
    }
  }
  if (guided?.has1099Forms === 'unsure') add('forms1099', 'forms1099');
  if (guided?.has1099Forms === 'yes') for (const form of guided.forms1099 ?? []) {
    add(`forms1099:${form.id}`, 'forms1099', form.id);
    if (form.staffReadPrintedDetailsVersionId !== undefined) {
      const code = verifiedChoices.has(`${prefix}form1099:${form.id}:1099`)
        ? 'staff-read-1099-details' : 'staff-read-1099-details-changed';
      add(`${code}:${form.id}`, code, form.id);
    }
    for (const field of ['type', 'purpose'] as const) uncertain(`form1099:${form.id}:${field}`, form[field], form.id);
    if (form.payer === null) uncertain(`form1099:${form.id}:payer`, null, form.id);
    // A null business association is an explicit non-business answer, not an unknown answer.
    if (form.businessId === 'unsure') uncertain(`form1099:${form.id}:businessId`, 'unsure', form.id);
  }
  if (!incomeOnly && isJointIntake(answers)) {
    const joint = guided?.joint;
    add('joint-filing', 'joint-filing', joint?.spouseId);
    if (joint?.agreement !== 'yes') add('joint-agreement', 'joint-agreement', joint?.spouseId);
    if (joint?.maritalChange !== 'no') add('joint-marital-change', 'joint-marital-change', joint?.spouseId);
    if (joint?.differentStates !== 'no') add('joint-different-states', 'joint-different-states', joint?.spouseId);
    if (joint?.spouseResidenceState === 'unsure') uncertain('spouse-state', 'unsure', joint.spouseId);
    if (joint?.agreement === 'yes') {
      if (joint.uploadChoice !== 'primary') add('spouse-upload', 'spouse-upload', joint.spouseId);
      questions.push(...reviewQuestions(getGuidedPersonAnswers(answers, 'spouse'), verifiedChoices, true, `spouse:${joint.spouseId}:`));
    }
  }
  return questions;
}

function requirementFiles(requirement: GuidedDocumentRequirementDefinition, files: readonly GuidedDocumentReceipt[]) {
  return files.filter(file => file.owner === (requirement.source.personId ? 'spouse' : 'primary') && (requirement.kind === 'w2' || file.formNumber === 1)
    && file.kind === (requirement.kind === 'w2' ? 'w2' : 'support')
    && file.receipt.state === 'received' && file.receipt.versionId === file.versionId
    && file.source?.type === requirement.source.type && file.source.id === requirement.source.id
    && file.source.record === requirement.source.record && file.source.personId === requirement.source.personId);
}

export function businessRecordSourceForStep(step: Step, answers: IntakeAnswers) {
  if (guidedQuestionnaireVersion(answers.guided) !== 3 || answers.guided?.business !== 'yes') return;
  const [field, index = '0'] = step.split(':');
  const record = field === 'business-income-records' ? 'income' : field === 'business-expense-records' ? 'expenses' : undefined;
  if (!record) return;
  const business = answers.guided.businesses?.[Number(index)];
  if (!business || record === 'expenses' && business.hasExpenses !== 'yes') return;
  return { type: 'business', id: business.id, record } as const;
}

export function receivedBusinessRecordForStep(step: Step, answers: IntakeAnswers, files: readonly GuidedDocumentReceipt[],
  currentVersions: ReadonlySet<string> | undefined): 'income' | 'expenses' | undefined {
  if (!currentVersions?.size) return;
  const source = businessRecordSourceForStep(step, answers);
  if (!source) return;
  const requirement = { id: sourceKey(source), kind: source.record === 'income' ? 'business-income' : 'business-expenses',
    sourceId: source.id, source } satisfies GuidedDocumentRequirementDefinition;
  if (requirementFiles(requirement, files).some(file => file.part === 'whole' && currentVersions.has(file.versionId))) return source.record;
}

/** Build whole-form choices from the server's current requirement versions.
 * The full receipt history remains in the draft, including superseded pages. */
export function getIntakeReviewFileChoices(review: IntakeReview, snapshot?: IntakeDocumentSnapshot | null) {
  const choices: { requirementId?: string; files: readonly GuidedDocumentReceipt[] }[] = [];
  const definitions = getGuidedDocumentRequirements(review.answers);
  for (const requirement of review.requirements) {
    const definition = definitions.find(item => item.id === requirement.id);
    if (!definition) continue;
    const current = requirementFiles(definition, review.files).filter(file => requirement.versionIds.includes(file.versionId));
    if (definition.kind !== 'w2') {
      for (const file of current) choices.push({ requirementId: requirement.id, files: [file] });
      continue;
    }
    for (const number of new Set(current.map(file => file.formNumber))) {
      const files = orderedGuidedW2FormFiles(current.filter(file => file.formNumber === number));
      if (files) choices.push({ requirementId: requirement.id, files });
    }
  }
  if (snapshot?.taxFilingCaseId === review.taxFilingCaseId && snapshot.viewerUserId === review.viewerUserId
    && snapshot.revision === review.revision) {
    for (const file of review.files) {
      if (file.kind === 'support' && !file.source && snapshot.safety?.some(row => row.current === true
        && row.status === 'safe' && row.preview && row.versionId === file.versionId && row.documentId === file.receipt.documentId
        && row.sha256 === file.receipt.sha256 && row.sizeBytes === file.receipt.sizeBytes)) choices.push({ files: [file] });
    }
  }
  return choices;
}

export function resolveGuidedIntakeReview({ intake, files, checks }: {
  intake: Pick<IntakeRecord, 'answers'>;
  files: readonly GuidedDocumentReceipt[];
  checks: GuidedIntakeReviewChecks;
}): Pick<IntakeReview, 'checklistVersion' | 'requirements' | 'questions' | 'gates'> {
  const version = guidedQuestionnaireVersion(intake.answers.guided);
  const active = version === 3 ? files.filter(file => !checks.inactiveVersionIds?.includes(file.versionId)) : files;
  const ledger = checks.currentVersionIds && new Set(checks.currentVersionIds);
  const fileState = (file: GuidedDocumentReceipt) => ledger && !ledger.has(file.versionId) ? 'pending' : checks.fileChecks[file.versionId];
  const currentFiles = version === 3 && !ledger ? [...new Map(active.map(file => [
    `${file.source ? sourceKey(file.source) : file.versionId}:${file.formNumber}:${file.part}`, file,
  ])).values()] : active;
  const definitions = getGuidedDocumentRequirements(intake.answers);
  const printedChoices = getStaffReadPrinted1099Choices(intake.answers).filter(choice => choice.active);
  // Keep the choice distinct from file checks. Pending evidence can identify
  // the current version but cannot make Review ready; an absent ledger, old
  // version, wrong source or omitted selected file never satisfies the choice.
  const verifiedChoices = new Set(printedChoices.filter(choice => ledger?.has(choice.versionId)
    && currentFiles.some(file => matchesStaffReadPrinted1099File(choice, file))).map(choice => sourceKey(choice.source)));
  function verifiedPrintedStep(step: string) {
    const spouse = step.startsWith('spouse-');
    const [base, index] = (spouse ? step.slice(7) : step).split(':');
    if (base !== 'form-1099-type' && base !== 'form-1099-payer') return false;
    const form = getGuidedIncome(intake.answers, spouse ? 'spouse' : 'primary').forms1099?.[Number(index ?? 0)];
    const prefix = spouse ? `spouse:${intake.answers.guided?.joint?.spouseId}:` : '';
    return !!form && verifiedChoices.has(`${prefix}form1099:${form.id}:1099`);
  }
  const spouseDocuments = definitions.some(item => item.source.personId !== undefined);
  const requirements = definitions.map((definition): IntakeReviewRequirement => {
    const received = requirementFiles(definition, currentFiles);
    const formNumbers = new Set(received.map(file => file.formNumber));
    const complete = received.length > 0 && (definition.kind !== 'w2' || [...formNumbers].every(number =>
      orderedGuidedW2FormFiles(received.filter(file => file.formNumber === number)) !== null));
    const states = received.map(fileState);
    const status = !complete ? 'missing' : states.includes('blocked') ? 'blocked'
      : states.every(state => state === 'safe' || state === 'simulated-safe') ? 'complete'
      : states.some(state => state !== undefined) ? 'checking' : 'received';
    return { id: definition.id, kind: definition.kind, sourceId: definition.sourceId,
      status, versionIds: received.map(file => file.versionId),
      ...(definition.source.personId ? { source: definition.source } : {}) };
  });
  const fileStates = currentFiles.map(fileState);
  const safety: IntakeReviewGate['status'] = fileStates.includes('blocked') ? 'blocked'
    : fileStates.every(state => state === 'safe' || state === 'simulated-safe') ? 'ready' : 'pending';
  const supplementalQuestions = getGuidedSupplementalQuestions(intake.answers);
  const missingAnswers = intakeSteps(intake.answers).some(step => !['documents', 'review'].includes(step)
    && !answered(step, intake.answers) && !verifiedPrintedStep(step)
    && !receivedBusinessRecordForStep(step, intake.answers, currentFiles, ledger))
    || supplementalQuestions.some(question => !question.answered)
    || printedChoices.some(choice => !verifiedChoices.has(sourceKey(choice.source)) || choice.missingPaymentPurpose);
  const jointAgreementPending = isJointIntake(intake.answers) && intake.answers.guided?.joint?.agreement !== 'yes';
  const documents: IntakeReviewGate['status'] = missingAnswers || jointAgreementPending || requirements.some(item => item.status === 'missing') ? 'blocked'
    : requirements.every(item => item.status === 'complete') ? 'ready' : 'pending';
  return {
    checklistVersion: version === 3 ? 'guided-local-v3' : version === 2 ? 'guided-local-v2' : 'guided-local-v1',
    requirements,
    questions: [...reviewQuestions(intake.answers, verifiedChoices), ...supplementalQuestions.filter(question => question.answer === 'unsure')
      .map(question => ({ id: `uncertain:${question.id}`, code: 'uncertain-answer', sourceId: question.sourceId })),
    ...(missingAnswers ? [{ id: 'missing-answers', code: 'missing-answers' }] : [])],
    gates: [
      { id: 'identity', status: checks.identityApproved === true ? 'ready' : 'pending' },
      { id: 'consent', status: checks.consentAccepted === true && (!spouseDocuments || checks.spouseUploadAllowed === true) ? 'ready' : 'pending' },
      { id: 'file-safety', status: safety },
      { id: 'failed-upload', status: checks.failedUpload === false ? 'ready' : 'blocked' },
      { id: 'documents', status: documents },
    ],
  };
}
