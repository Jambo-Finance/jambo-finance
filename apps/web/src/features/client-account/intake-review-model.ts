import type {
  GuidedDocumentReceipt, GuidedDocumentSource, IntakeAnswers, IntakeRecord, IntakeReview,
  IntakeReviewGate, IntakeReviewQuestion, IntakeReviewRequirement,
} from './intake-contracts';
import { guidedQuestionnaireVersion } from './intake-contracts';
import { answered, getGuidedIncome, getGuidedPersonAnswers, getGuidedSupplementalQuestions, intakeSteps, isJointIntake } from './intake-flow-model';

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
  fileChecks: Readonly<Record<string, 'pending' | 'simulated-safe' | 'blocked'>>;
  failedUpload: boolean;
  spouseUploadAllowed?: boolean;
  /** Trusted retained-history exclusions for a replaced participant binding. */
  inactiveVersionIds?: readonly string[];
}>;

export const intakeReviewQuestionCodes = ['household', 'dependents', 'business', 'forms1099', 'uncertain-answer', 'missing-answers', 'joint-filing', 'joint-agreement', 'joint-marital-change', 'joint-different-states', 'spouse-upload'] as const;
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

/** An interrupted upload blocks review only while its document is still requested. */
export function hasActiveGuidedUploadFailure(answers: IntakeAnswers,
  failedUpload: null | { source?: GuidedDocumentSource }): boolean {
  if (failedUpload === null) return false;
  if (!failedUpload.source) return true;
  const failedSource = sourceKey(failedUpload.source);
  return getGuidedDocumentRequirements(answers).some(requirement => sourceKey(requirement.source) === failedSource);
}

function reviewQuestions(answers: IntakeAnswers, incomeOnly = false, prefix = ''): IntakeReviewQuestion[] {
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
      'selfSupport', 'filerSupport', 'jointReturn', 'otherClaimant'] as const) {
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
      questions.push(...reviewQuestions(getGuidedPersonAnswers(answers, 'spouse'), true, `spouse:${joint.spouseId}:`));
    }
  }
  return questions;
}

function requirementFiles(requirement: GuidedDocumentRequirementDefinition, files: readonly GuidedDocumentReceipt[]) {
  return files.filter(file => file.owner === (requirement.source.personId ? 'spouse' : 'primary') && file.formNumber === 1
    && file.kind === (requirement.kind === 'w2' ? 'w2' : 'support')
    && file.receipt.state === 'received' && file.receipt.versionId === file.versionId
    && file.source?.type === requirement.source.type && file.source.id === requirement.source.id
    && file.source.record === requirement.source.record && file.source.personId === requirement.source.personId);
}

export function resolveGuidedIntakeReview({ intake, files, checks }: {
  intake: Pick<IntakeRecord, 'answers'>;
  files: readonly GuidedDocumentReceipt[];
  checks: GuidedIntakeReviewChecks;
}): Pick<IntakeReview, 'checklistVersion' | 'requirements' | 'questions' | 'gates'> {
  const version = guidedQuestionnaireVersion(intake.answers.guided);
  const active = version === 3 ? files.filter(file => !checks.inactiveVersionIds?.includes(file.versionId)) : files;
  const currentFiles = version === 3 ? [...new Map(active.map(file => [
    `${file.source ? sourceKey(file.source) : file.versionId}:${file.part}`, file,
  ])).values()] : active;
  const definitions = getGuidedDocumentRequirements(intake.answers);
  const spouseDocuments = definitions.some(item => item.source.personId !== undefined);
  const requirements = definitions.map((definition): IntakeReviewRequirement => {
    const received = requirementFiles(definition, currentFiles);
    const complete = definition.kind === 'w2'
      ? received.some(file => file.part === 'whole')
        || ['page-1', 'page-2'].every(part => received.some(file => file.part === part))
      : received.length > 0;
    const states = received.map(file => checks.fileChecks[file.versionId]);
    const status = !complete ? 'missing' : states.every(state => state === 'simulated-safe') ? 'complete'
      : states.some(state => state !== undefined) ? 'checking' : 'received';
    return { id: definition.id, kind: definition.kind, sourceId: definition.sourceId,
      status, versionIds: received.map(file => file.versionId),
      ...(definition.source.personId ? { source: definition.source } : {}) };
  });
  const fileStates = currentFiles.map(file => checks.fileChecks[file.versionId]);
  const safety: IntakeReviewGate['status'] = fileStates.includes('blocked') ? 'blocked'
    : fileStates.every(state => state === 'simulated-safe') ? 'ready' : 'pending';
  const supplementalQuestions = getGuidedSupplementalQuestions(intake.answers);
  const missingAnswers = intakeSteps(intake.answers).some(step => !['documents', 'review'].includes(step)
    && !answered(step, intake.answers)) || supplementalQuestions.some(question => !question.answered);
  const documents: IntakeReviewGate['status'] = missingAnswers || requirements.some(item => item.status === 'missing') ? 'blocked'
    : requirements.every(item => item.status === 'complete') ? 'ready' : 'pending';
  return {
    checklistVersion: version === 3 ? 'guided-local-v3' : version === 2 ? 'guided-local-v2' : 'guided-local-v1',
    requirements,
    questions: [...reviewQuestions(intake.answers), ...supplementalQuestions.filter(question => question.answer === 'unsure')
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
