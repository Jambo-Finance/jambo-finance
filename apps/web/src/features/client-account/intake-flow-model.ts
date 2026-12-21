import { z } from 'zod';
import { guidedQuestionnaireVersion, householdConfirmationTopics } from './intake-contracts';
import type { GuidedBusiness, GuidedDependent, GuidedIncomeAnswers, IntakeAnswers } from './intake-contracts';
import { residenceStates } from './residence-states';

type BusinessStep = 'business-activity' | 'business-payment' | 'business-1099'
  | 'business-income-records' | 'business-expenses' | 'business-expense-records' | 'business-vehicle-use';
type DependentStep = 'dependent-name' | 'dependent-relationship' | 'dependent-birth-date' | 'dependent-months'
  | 'dependent-student' | 'dependent-disability' | 'dependent-self-support' | 'dependent-filer-support'
  | 'dependent-joint-return' | 'dependent-other-claimant';
type Form1099Step = 'form-1099-type' | 'form-1099-payer' | 'form-1099-business' | 'form-1099-purpose';
export type BaseStep = 'filing' | 'dependents' | 'dependent-count' | 'household-confirmation' | 'qualifying-person' | 'home-costs'
  | 'residence' | 'wages' | 'employer-count' | 'employer-name' | 'business' | 'business-count' | 'business-name'
  | 'business-activity' | 'business-payment' | 'business-1099'
  | 'business-income-records' | 'business-expenses' | 'business-expense-records' | 'business-vehicle-use' | 'documents' | DependentStep
  | 'forms-1099' | 'forms-1099-count' | Form1099Step | 'review';
export type PrimaryStep = BaseStep | `employer-name:${number}` | `business-name:${number}` | `${BusinessStep}:${number}`
  | `${DependentStep}:${number}` | `${Form1099Step}:${number}`;
export type JointStep = 'joint-spouse-name' | 'joint-agreement' | 'joint-marital-change'
  | 'joint-different-states' | 'joint-spouse-state' | 'joint-upload-choice';
export type Step = PrimaryStep | JointStep | `spouse-${PrimaryStep}`;
export type IntakePresentationGroup = Readonly<{ key: string; step: Step; steps: readonly Step[] }>;

export function orderDependentDetails<T extends string>(steps: readonly T[]): T[] {
  const ordered = [...steps];
  const birthDate = ordered.findIndex(step => step.startsWith('dependent-birth-date:'));
  const relationship = ordered.findIndex(step => step.startsWith('dependent-relationship:'));
  if (birthDate > relationship && relationship >= 0) {
    const [dateStep] = ordered.splice(birthDate, 1);
    ordered.splice(relationship, 0, dateStep);
  }
  return ordered;
}

/** Presentation only: raw steps, applicability and saved answers remain unchanged. */
export function intakePresentationGroups(steps: readonly Step[], grouped: boolean, earlyDocuments = false): readonly IntakePresentationGroup[] {
  const groups = new Map<string, { key: string; step: Step; steps: Step[] }>();
  for (const step of steps) {
    const spouse = step.startsWith('spouse-') ? 'spouse-' : '';
    const raw = spouse ? step.slice(7) : step;
    const [base, index = '0'] = raw.split(':');
    const key = !grouped ? step
      : raw === 'filing' || raw === 'residence' ? 'filing'
        : raw === 'dependents' || raw === 'dependent-count'
          || earlyDocuments && (step === 'qualifying-person' || step === 'home-costs') ? 'dependents'
          : base.startsWith('dependent-') ? `dependent:${index}`
            : base.startsWith('business-') && base !== 'business-count' ? `${spouse}business:${index}`
              : base.startsWith('form-1099-') ? `${spouse}form-1099:${index}` : step;
    const group = groups.get(key);
    if (group) group.steps.push(step);
    else groups.set(key, { key, step, steps: [step] });
  }
  const ordered = [...groups.values()];
  if (grouped) for (const group of ordered) {
    if (group.key.startsWith('dependent:')) group.steps = orderDependentDetails(group.steps);
  }
  if (!grouped || !earlyDocuments) return ordered;
  const incomeOverview = (step: Step) => ['wages', 'employer-count', 'business', 'business-count', 'forms-1099', 'forms-1099-count']
    .includes(step.replace(/^spouse-/, '').split(':')[0]);
  const incomeDetails = (group: IntakePresentationGroup) => group.steps.some(step => {
    const base = step.replace(/^spouse-/, '').split(':')[0];
    return base === 'employer-name' || base.startsWith('business-') && base !== 'business-count'
      || base.startsWith('form-1099-');
  });
  const household = ordered.filter(group => !incomeDetails(group) && !group.steps.some(incomeOverview)
    && group.step !== 'documents' && group.step !== 'review');
  return [...household, { key: 'income-overview', step: 'wages', steps: steps.filter(incomeOverview) },
    ...ordered.filter(group => group.step === 'documents'), ...ordered.filter(incomeDetails),
    ...ordered.filter(group => group.step === 'review')];
}

export const jointFiling = z.enum(['single', 'headOfHousehold', 'marriedFilingJointly']);
export const jointUploadChoice = z.enum(['primary', 'spouse', 'unsure']);
export function isJointIntake(answers: IntakeAnswers): boolean {
  return guidedQuestionnaireVersion(answers.guided) === 3 && answers.filingStatus === 'marriedFilingJointly';
}
export function getGuidedIncome(answers: IntakeAnswers, person: 'primary' | 'spouse'): GuidedIncomeAnswers {
  return person === 'primary' ? answers.guided ?? {} : answers.guided?.joint?.spouseIncome ?? {};
}
export function getGuidedPersonAnswers(answers: IntakeAnswers, person: 'primary' | 'spouse'): IntakeAnswers {
  return person === 'primary' ? answers : { ...answers, guided: { ...getGuidedIncome(answers, 'spouse'), questionnaireVersion: 3 } };
}
const businessStep = (step: BusinessStep, index: number): Step => index === 0 ? step : `${step}:${index}`;

export const filing = z.enum(['single', 'headOfHousehold']);
export const choice = z.enum(['yes', 'no', 'unsure']);
export const person = z.enum(['child', 'parent', 'other', 'none', 'unsure']);
export const count = z.number().int().min(1).max(99);
export const sourceCount = z.number().int().min(1).max(20);
const businessActivity = z.string().trim().min(1).max(120);
export const businessPayment = z.enum(['cash', 'card-app', 'check-bank', 'mixed', 'unsure']);
export const form1099Type = z.enum(['1099-nec', '1099-misc', '1099-k', '1099-int', '1099-div', '1099-r', '1099-g', 'ssa-1099', 'other', 'unsure']);
export const form1099Purpose = z.enum(['business', 'personal-sales', 'gifts-reimbursements', 'mixed', 'unsure']);
export const relationship = z.enum(['child', 'stepchild', 'foster-child', 'sibling', 'grandchild', 'parent', 'other-relative', 'other', 'unsure']);
const birthDate = z.union([z.literal('unsure'), z.iso.date().refine(value => value >= '0001-01-01' && value <= '2026-12-31')]);
const monthsAtHome = z.union([z.literal('unsure'), z.number().int().min(0).max(12)]);
const childRelationships = new Set(['child', 'stepchild', 'foster-child', 'sibling', 'grandchild']);
const stateCodes = new Set<string>(residenceStates.map(([code]) => code));

function dependentAge(row: GuidedDependent, taxYear: number) {
  if (!row.birthDate || row.birthDate === 'unsure') return null;
  // Choose follow-up questions only; the tax team determines eligibility.
  return taxYear - Number(row.birthDate.slice(0, 4)) + (row.birthDate.endsWith('-01-01') ? 1 : 0);
}

export function dependentChoice(answers: IntakeAnswers) {
  return answers.guided?.hasDependents
    ?? (answers.dependentCount === null ? undefined : answers.dependentCount === 0 ? 'no' : 'yes');
}

export function namedHouseholdPeople(answers: IntakeAnswers): readonly GuidedDependent[] {
  const people = answers.guided?.dependents?.slice(0, answers.dependentCount ?? 0) ?? [];
  return dependentChoice(answers) === 'yes' && people.length === answers.dependentCount
    && people.every(person => person.name.trim()) ? people : [];
}

export type GuidedSupplementalQuestion = Readonly<{
  id: string;
  sourceId: string;
  answer: GuidedBusiness['vehicleUse'];
  answered: boolean;
}>;

/** Stable source-bound facts shared by the versioned question and review. */
export function getGuidedSupplementalQuestions(answers: IntakeAnswers): readonly GuidedSupplementalQuestion[] {
  const guided = answers.guided;
  if (guidedQuestionnaireVersion(guided) < 2) return [];
  const businessQuestions = (income: GuidedIncomeAnswers, prefix = '') => income.business !== 'yes' ? [] : (income.businesses ?? []).map(business => ({
    id: `${prefix}business:${business.id}:vehicle-use`, sourceId: business.id, answer: business.vehicleUse,
    answered: choice.safeParse(business.vehicleUse).success,
  }));
  return [...businessQuestions(guided ?? {}), ...(isJointIntake(answers) && guided?.joint?.agreement === 'yes'
    ? businessQuestions(getGuidedIncome(answers, 'spouse'), `spouse:${guided.joint.spouseId}:`) : [])];
}


export function intakeSteps(answers: IntakeAnswers, taxYear = 2026, namedHouseholdConfirmation = false): Step[] {
  const steps: Step[] = ['filing'];
  if (isJointIntake(answers)) {
    steps.push('joint-spouse-name', 'joint-agreement', 'joint-marital-change', 'joint-different-states');
    if (answers.guided?.joint?.differentStates === 'yes') steps.push('joint-spouse-state');
    if (answers.guided?.joint?.agreement === 'yes') steps.push('joint-upload-choice');
  }
  steps.push('dependents');
  if (dependentChoice(answers) === 'yes') {
    steps.push('dependent-count');
    for (const [index, row] of (answers.guided?.dependents?.slice(0, answers.dependentCount ?? 0) ?? []).entries()) {
      const age = dependentAge(row, taxYear);
      const child = childRelationships.has(row.relationship ?? '');
      const unknownRelationship = !row.relationship || row.relationship === 'unsure';
      const add = (...names: DependentStep[]) => steps.push(...names.map(name => `${name}:${index}` as Step));
      add('dependent-name', 'dependent-relationship', 'dependent-birth-date', 'dependent-months');
      if ((child || unknownRelationship) && (age === null || age >= 19 && age <= 23)) add('dependent-student');
      add('dependent-disability', 'dependent-self-support');
      if (!child || age === null || age >= 19) add('dependent-filer-support');
      if (!namedHouseholdConfirmation) add('dependent-joint-return', 'dependent-other-claimant');
    }
    if (namedHouseholdConfirmation && namedHouseholdPeople(answers).length) steps.push('household-confirmation');
  }
  if (answers.filingStatus === 'headOfHousehold') {
    steps.push('qualifying-person');
    const person = answers.guided?.qualifyingPerson;
    if (person === 'child' || person === 'parent' || person === 'other') steps.push('home-costs');
  }
  steps.push('residence', ...incomeSteps(answers));
  if (isJointIntake(answers) && answers.guided?.joint?.agreement === 'yes') {
    steps.push(...incomeSteps(getGuidedPersonAnswers(answers, 'spouse')).map(step => `spouse-${step}` as Step));
  }
  return [...steps, 'documents', 'review'];
}

function incomeSteps(answers: IntakeAnswers): Step[] {
  const steps: Step[] = ['wages'];
  if (answers.guided?.wages === 'yes') {
    steps.push('employer-count');
    for (const index of answers.guided.employers?.keys() ?? []) steps.push(`employer-name:${index}`);
  }
  steps.push('business');
  if (answers.guided?.business === 'yes') {
    steps.push('business-count');
    for (const [index, row] of answers.guided.businesses?.entries() ?? []) {
      steps.push(`business-name:${index}`, ...(['business-activity', 'business-payment', 'business-1099',
        'business-income-records', 'business-expenses'] as const).map(step => businessStep(step, index)));
      if (row.hasExpenses === 'yes') steps.push(businessStep('business-expense-records', index));
      if (guidedQuestionnaireVersion(answers.guided) >= 2) steps.push(businessStep('business-vehicle-use', index));
    }
  }
  steps.push('forms-1099');
  if (answers.guided?.has1099Forms === 'yes') {
    steps.push('forms-1099-count');
    for (const [index, row] of answers.guided.forms1099?.entries() ?? []) {
      steps.push(`form-1099-type:${index}`, `form-1099-payer:${index}`);
      if (answers.guided.business === 'yes' && answers.guided.businesses?.length) steps.push(`form-1099-business:${index}`);
      if (row.type === '1099-k' || row.staffReadPrintedDetailsVersionId && (!row.type || row.type === 'unsure')) {
        steps.push(`form-1099-purpose:${index}`);
      }
    }
  }
  return steps;
}

export function answered(step: Step, answers: IntakeAnswers): boolean {
  if (step.startsWith('spouse-')) return answered(step.slice(7) as PrimaryStep, getGuidedPersonAnswers(answers, 'spouse'));
  const joint = answers.guided?.joint;
  switch (step) {
    case 'joint-spouse-name': return businessActivity.safeParse(joint?.spouseName).success;
    case 'joint-agreement': return choice.safeParse(joint?.agreement).success;
    case 'joint-marital-change': return choice.safeParse(joint?.maritalChange).success;
    case 'joint-different-states': return choice.safeParse(joint?.differentStates).success;
    case 'joint-spouse-state': return joint?.spouseResidenceState === 'unsure' || stateCodes.has(joint?.spouseResidenceState ?? '');
    case 'joint-upload-choice': return jointUploadChoice.safeParse(joint?.uploadChoice).success;
  }
  const [base, indexText] = step.split(':');
  const index = Number(indexText ?? 0);
  const business = answers.guided?.businesses?.[index];
  const dependent = answers.guided?.dependents?.[index];
  const form1099 = answers.guided?.forms1099?.[index];
  switch (base as BaseStep) {
    case 'filing': return (guidedQuestionnaireVersion(answers.guided) === 3 ? jointFiling : filing).safeParse(answers.filingStatus).success;
    case 'dependents': return choice.safeParse(dependentChoice(answers)).success;
    case 'dependent-count': return count.safeParse(answers.dependentCount).success
      && answers.guided?.dependents?.length === answers.dependentCount;
    case 'household-confirmation': {
      const people = namedHouseholdPeople(answers);
      const confirmation = answers.guided?.householdConfirmation;
      return people.length > 0 && confirmation?.taxYear === 2026 && people.every(person => {
        const row = confirmation.people.find(item => item.personId === person.id);
        return householdConfirmationTopics.every(topic => row?.[topic] !== undefined);
      });
    }
    case 'dependent-name': return businessActivity.safeParse(dependent?.name).success;
    case 'dependent-relationship': return relationship.safeParse(dependent?.relationship).success;
    case 'dependent-birth-date': return birthDate.safeParse(dependent?.birthDate).success;
    case 'dependent-months': return monthsAtHome.safeParse(dependent?.monthsAtHome).success;
    case 'dependent-student': return choice.safeParse(dependent?.fullTimeStudent).success;
    case 'dependent-disability': return choice.safeParse(dependent?.disabled).success;
    case 'dependent-self-support': return choice.safeParse(dependent?.selfSupport).success;
    case 'dependent-filer-support': return choice.safeParse(dependent?.filerSupport).success;
    case 'dependent-joint-return': return choice.safeParse(dependent?.jointReturn).success;
    case 'dependent-other-claimant': return choice.safeParse(dependent?.otherClaimant).success;
    case 'qualifying-person': return person.safeParse(answers.guided?.qualifyingPerson).success;
    case 'home-costs': return choice.safeParse(answers.guided?.homeCosts).success;
    case 'residence': return answers.residenceState !== null && stateCodes.has(answers.residenceState);
    case 'wages': return choice.safeParse(answers.guided?.wages).success;
    case 'employer-count': return sourceCount.safeParse(answers.guided?.employers?.length).success;
    case 'employer-name': {
      const name = answers.guided?.employers?.[index]?.name;
      return name === null || businessActivity.safeParse(name).success;
    }
    case 'business': return choice.safeParse(answers.guided?.business).success;
    case 'business-count': return sourceCount.safeParse(answers.guided?.businesses?.length).success;
    case 'business-name': return businessActivity.safeParse(business?.name).success;
    case 'business-activity': return businessActivity.safeParse(business?.activity).success;
    case 'business-payment': return businessPayment.safeParse(business?.payment).success;
    case 'business-1099': return choice.safeParse(business?.has1099).success;
    case 'business-income-records': return choice.safeParse(business?.incomeRecords).success;
    case 'business-expenses': return choice.safeParse(business?.hasExpenses).success;
    case 'business-expense-records': return choice.safeParse(business?.expenseRecords).success;
    case 'business-vehicle-use': return choice.safeParse(business?.vehicleUse).success;
    case 'forms-1099': return choice.safeParse(answers.guided?.has1099Forms).success;
    case 'forms-1099-count': return sourceCount.safeParse(answers.guided?.forms1099?.length).success;
    case 'form-1099-type': return Boolean(form1099?.staffReadPrintedDetailsVersionId) || form1099Type.safeParse(form1099?.type).success;
    case 'form-1099-payer': return Boolean(form1099?.staffReadPrintedDetailsVersionId)
      || form1099?.payer === null || businessActivity.safeParse(form1099?.payer).success;
    case 'form-1099-business': return form1099?.businessId === null || form1099?.businessId === 'unsure'
      || answers.guided?.business === 'yes' && !!answers.guided.businesses?.some(business => business.id === form1099?.businessId);
    case 'form-1099-purpose': return form1099Purpose.safeParse(form1099?.purpose).success;
    case 'documents':
    case 'review': return false;
  }
}

export function nextIntakeStep(step: Step, answers: IntakeAnswers, taxYear: number, collectsW2: boolean): Step | undefined {
  const steps = intakeSteps(answers, taxYear);
  const remaining = steps.slice(steps.indexOf(step) + 1);
  if (collectsW2 && (step === 'wages' || step === 'spouse-wages')) {
    const income = getGuidedIncome(answers, step === 'wages' ? 'primary' : 'spouse');
    if (income.wages === 'yes' && income.employers?.length === 1 && income.employers[0].name === null) {
      return remaining.find(candidate => !answered(candidate, answers));
    }
  }
  return remaining[0];
}
