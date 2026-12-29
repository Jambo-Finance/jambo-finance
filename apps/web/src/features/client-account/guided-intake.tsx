'use client';

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ChevronDown, Check } from 'lucide-react';
import { Button } from '@/components/controls/button';
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/components/controls/dialog';
import { NativeSelect } from '@/components/controls/native-select';
import { IntakeChapterArtwork } from './intake-chapter-artwork';
import { IntakeProgress } from './page-skeletons';
import { IntakeDisclosure, IntakeDisclosureAction, IntakeDisclosureGroup } from './intake-disclosures';
import { useClientAccount } from './context';
import type { GuidedBusiness, GuidedDependent, GuidedForm1099, GuidedIntakeAnswers, GuidedJointAnswers, GuidedDocumentSource, HouseholdConfirmationInput, HouseholdConfirmationTopic, IntakeAnswers } from './intake-contracts';
import type { IntakeController, IntakeSnapshot } from './intake-controller';
import { residenceStates } from './residence-states';
import { orderedGuidedW2FormFiles, guidedQuestionnaireVersion, householdConfirmationTopics, intakeFilingStatuses, isPristineQuestionsIntake } from './intake-contracts';
import { answered, businessPayment, choice, count, dependentChoice, filing, form1099Purpose, form1099Type, getGuidedIncome,
  intakeSteps, intakePresentationGroups, jointFiling, jointUploadChoice, namedHouseholdPeople,
  nextIntakeStep, person, relationship, sourceCount, type BaseStep, type IntakePresentationGroup, type JointStep, type Step } from './intake-flow-model';
import { IntakeQuestionsDocuments, IntakeQuestionsReview, IntakeReviewStep } from './intake-review';
import type { IntakeReviewClient } from './intake-client';
import type { IntakeQuestionUpload } from './controller';
import { businessRecordSourceForStep, getGuidedDocumentRequirements, receivedBusinessRecordForStep } from './intake-review-model';
import type { IntakeLabels } from './labels';

function ChoiceField<T extends string>({ name, value, options, labels, onChange }: {
  name: string;
  value: T | undefined;
  options: readonly T[];
  labels: Readonly<Record<T, string>>;
  onChange: (value: T) => void;
}) {
  const yesNoUnsure = options.length === 3 && options[0] === 'yes' && options[1] === 'no' && options[2] === 'unsure';
  return <div className='guided-intake-choices' data-guided-short-choices={yesNoUnsure || undefined}>
    {options.map(option => <label key={option}>
      <input type='radio' name={name} value={option} checked={value === option} onChange={() => onChange(option)} />
      {labels[option]}
    </label>)}
  </div>;
}

type HouseholdException = { personId: string; topic: HouseholdConfirmationTopic; answer: 'yes' | 'no' | 'unsure' };
type HouseholdDecision = { mode: 'no' | 'yes' | 'unsure'; issues: readonly HouseholdException[] };

function HouseholdConfirmationFields({ people, taxYear, value, savedIssues, needsRenewal, copy, onChange }: {
  people: readonly GuidedDependent[];
  taxYear: number;
  value: HouseholdDecision | null;
  savedIssues: readonly HouseholdException[];
  needsRenewal: boolean;
  copy: IntakeLabels['guided'];
  onChange: (decision: HouseholdDecision) => void;
}) {
  const text = copy.householdConfirmation;
  const confirmationPanel = useRef<HTMLDivElement>(null);
  const pendingIssue = useRef<string | null>(null);
  const showsIssues = value && value.mode !== 'no';
  const shortNames: Record<HouseholdConfirmationTopic, string> = {
    otherClaimant: text.otherClaimant, custodyOrRelease: text.custodyRelease, jointReturn: text.jointFiling,
  };
  const questions: Record<HouseholdConfirmationTopic, string> = {
    otherClaimant: copy.questions['dependent-other-claimant'], custodyOrRelease: text.custodyQuestion,
    jointReturn: copy.questions['dependent-joint-return'].replace('{year}', String(taxYear)),
  };
  const displayName = (person: GuidedDependent) => people.some(other => other.id !== person.id && other.name === person.name)
    ? `${person.name} (${copy.dependentNumber.replace('{number}', String(people.indexOf(person) + 1))})` : person.name;
  const optionId = (personId: string, topic: HouseholdConfirmationTopic) => `${personId}:${topic}`;
  const issues = value?.issues ?? savedIssues;
  useEffect(() => {
    if (!pendingIssue.current) return;
    const control = [...(confirmationPanel.current?.querySelectorAll<HTMLInputElement>('input:checked') ?? [])]
      .find(input => input.name === pendingIssue.current);
    pendingIssue.current = null;
    control?.focus({ preventScroll: true });
    control?.closest('label')?.scrollIntoView({ block: 'nearest' });
  }, [issues]);
  return <div ref={confirmationPanel} className='grid min-w-0 gap-3' data-household-confirmation>
    <ul className='flex list-disc flex-wrap gap-x-5 gap-y-1 ps-5' aria-label={copy.sections.household}>
      {people.map(person => <li className='wrap-anywhere' key={person.id}>{displayName(person)}</li>)}
    </ul>
    <ul className='grid list-disc gap-1 ps-5 text-sm'>
      {[text.claim, text.custody, text.jointReturn].map(item => <li key={item}>{item}</li>)}
    </ul>
    {new Date().getFullYear() <= taxYear && <p className='account-status'>{text.provisional}</p>}
    {needsRenewal && <p className='account-status'>{text.reviewAgain}</p>}
    <ChoiceField name='householdConfirmation' value={value?.mode} options={['no', 'yes', 'unsure']}
      labels={{ yes: text.applies, no: text.none, unsure: copy.choices.unsure }}
      onChange={mode => onChange({ mode, issues })} />
    {showsIssues && <div className='grid min-w-0 gap-3'>
      <p className='account-status'>{text.remaining}</p>
      <NativeSelect aria-label={text.chooseIssue} data-household-choose-issue value='' className='min-h-11 w-full'
        onChange={event => {
          const selected = event.currentTarget.value;
          for (const person of people) for (const topic of householdConfirmationTopics) {
            if (optionId(person.id, topic) === selected) {
              pendingIssue.current = selected;
              onChange({ ...value, issues: [...issues, { personId: person.id, topic, answer: value.mode }] });
              return;
            }
          }
        }}>
        <option value='' disabled>{text.chooseIssue}</option>
        {people.map(person => <optgroup key={person.id} label={displayName(person)}>
          {householdConfirmationTopics.filter(topic => !issues.some(item => item.personId === person.id && item.topic === topic))
            .map(topic => <option key={topic} value={optionId(person.id, topic)}>{shortNames[topic]}</option>)}
        </optgroup>)}
      </NativeSelect>
      {issues.map(issue => {
        const person = people.find(person => person.id === issue.personId);
        if (!person) return null;
        const id = optionId(issue.personId, issue.topic);
        return <fieldset key={id} className='guided-intake-group-field' data-household-topic={issue.topic}>
          <legend><span className='block wrap-anywhere'>{displayName(person)}</span>{questions[issue.topic]}</legend>
          <ChoiceField name={id} value={issue.answer} options={choice.options} labels={copy.choices}
            onChange={answer => onChange({ ...value, issues: issues.map(item => item === issue ? { ...item, answer } : item) })} />
        </fieldset>;
      })}
    </div>}
  </div>;
}

export function GuidedIntake({ state, documents, initialDocuments, reviewClient, practiceChecks, questionnaireMode, renderQuestionDocuments, businessRecordVersions, spouseEditor }: {
  state: IntakeSnapshot & { answers: IntakeAnswers; intake: NonNullable<IntakeSnapshot['intake']> };
  documents?: ReactNode;
  initialDocuments?: boolean;
  questionnaireMode?: 'questions-only';
  renderQuestionDocuments?: (upload: IntakeQuestionUpload, close: () => void) => ReactNode;
  businessRecordVersions?: ReadonlySet<string>;
  reviewClient?: IntakeReviewClient;
  spouseEditor?: IntakeController;
  practiceChecks?: { complete(signal: AbortSignal): Promise<void> };
}) {
  const { controller, intakeLabels: labels, locale } = useClientAccount();
  const copy = labels.guided;
  const questionsOnly = questionnaireMode === 'questions-only';
  const earlyDocuments = questionsOnly && Boolean(documents) && Boolean(renderQuestionDocuments);
  const { answers, intake } = state;
  const pristine = questionsOnly && isPristineQuestionsIntake(intake);
  const initialFilingChoice = questionsOnly && (pristine || !intake.answers.guided);
  const [questionUpload, setQuestionUpload] = useState(() => earlyDocuments ? controller.intakeQuestionUpload(intake.taxFilingCaseId) : null);
  const [selectedStep, setSelectedStep] = useState<Step | null>(() => questionUpload?.step ?? (initialDocuments ? 'documents' : null));
  const [householdEdit, setHouseholdEdit] = useState<{
    taxFilingCaseId: string; revision: number; value: HouseholdDecision;
  } | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [invalidField, setInvalidField] = useState<Step | null>(null);
  const [countEditStep, setCountEditStep] = useState<Step | null>(null);
  const countRowsBeforeEdit = useRef<GuidedIntakeAnswers | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [stepPickerOpen, setStepPickerOpen] = useState(false);
  const [stepPickerHost, setStepPickerHost] = useState<HTMLDivElement | null>(null);
  const pickerSelected = useRef(false);
  const [returnAfterEdit, setReturnAfterEdit] = useState<Step | null>(null);
  const current = spouseEditor ?? controller.intake;
  const sourceAlive = useRef(false);
  const sourceSaving = useRef(false);
  const pendingSource = useRef<(IntakeQuestionUpload & { viewerUserId: string; taxFilingCaseId: string }) | null>(null);
  const [openingSource, setOpeningSource] = useState(false);
  const [sourcePending, setSourcePending] = useState(false);
  useEffect(() => { sourceAlive.current = true; return () => { sourceAlive.current = false; pendingSource.current = null; }; }, []);
  const hasHouseholdConfirmation = questionsOnly && !spouseEditor && intake.householdConfirmationEnabled === true;
  const spouseDocumentsOnly = Boolean(spouseEditor && documents);
  const questionSteps = (currentAnswers: IntakeAnswers, year: number) => {
    const steps = intakeSteps(currentAnswers, year, hasHouseholdConfirmation);
    if (spouseDocumentsOnly) return steps.filter(step => step === 'documents');
    return spouseEditor ? steps.filter(step => step.startsWith('spouse-')) : steps;
  };
  const rawSteps = questionSteps(answers, intake.taxYear);
  const groups = intakePresentationGroups(rawSteps, questionsOnly, earlyDocuments);
  const rawStep = selectedStep && rawSteps.includes(selectedStep)
    ? selectedStep : groups.find(item => earlyDocuments && item.step === 'documents' ? missingDocumentSources(intake).length > 0
      : item.steps.some(fieldStep => !questionAnswered(fieldStep, intake.answers)))?.step ?? (spouseEditor ? rawSteps[0] : 'documents');
  const group = groups.find(item => item.steps.includes(rawStep))!;
  const step = group.step;
  const dependentDetails = group.key.startsWith('dependent:')
    ? group.steps.filter(field => /^dependent-(name|relationship|birth-date):/.test(field)) : [];
  const visibleQuestionSteps = dependentDetails.some(field => !answered(field, answers))
    ? dependentDetails : group.steps;
  const householdPeople = step === 'household-confirmation' ? namedHouseholdPeople(intake.answers) : [];
  const householdStamps = new Map(intake.answers.guided?.householdConfirmation?.people.map(person => [person.personId, person]));
  const savedHouseholdIssues = householdPeople.flatMap(person => householdConfirmationTopics.flatMap(topic => {
    const previous = householdStamps.get(person.id)?.[topic]?.answer ?? person[topic];
    return previous === 'yes' || previous === 'unsure' ? [{ personId: person.id, topic, answer: previous }] : [];
  }));
  const completeHousehold = householdPeople.length > 0 && answered('household-confirmation', intake.answers);
  const householdDecision: HouseholdDecision | null = householdEdit?.taxFilingCaseId === intake.taxFilingCaseId
    && householdEdit.revision === intake.revision ? householdEdit.value : completeHousehold ? {
      mode: savedHouseholdIssues.some(issue => issue.answer === 'yes') ? 'yes' : savedHouseholdIssues.length ? 'unsure' : 'no',
      issues: savedHouseholdIssues,
    } : null;
  const activeQuestionUpload = questionUpload?.step === step
    && getGuidedDocumentRequirements(intake.answers).some(item => sameSource(item.source, questionUpload.source)) ? questionUpload : null;
  const steps = groups.map(item => item.step);
  const errorStep = (invalidField ?? step).replace(/^spouse-/, '');
  const index = steps.indexOf(step);
  const countEdited = countEditStep !== null && group.steps.includes(countEditStep);
  const uncertain = state.saveState === 'unconfirmed';
  const conflict = state.saveState === 'conflict';
  const navigating = state.busy && !state.backgroundSaving;
  const blocked = navigating || uncertain || conflict || openingSource;
  const error = invalid ? errorStep === 'household-confirmation' && householdDecision?.mode !== 'no' && householdDecision
    ? copy.householdConfirmation.chooseIssue
    : earlyDocuments && errorStep === 'dependents' ? copy.dependentCountWithZeroRange
    : errorStep === 'dependent-count' ? copy.dependentCountRange
    : errorStep.startsWith('dependent-birth-date:') ? copy.dependentDateRequired
    : errorStep.startsWith('dependent-months:') ? copy.dependentMonthsRequired
    : errorStep === 'employer-count' || errorStep === 'business-count' || errorStep === 'forms-1099-count' ? earlyDocuments ? copy.addSourceRequired : copy.countRange : questionsOnly ? copy.answerRequiredFor.replace('{question}', questionLabel(invalidField ?? step)) : copy.answerRequired
    : conflict ? labels.conflict : uncertain ? labels.saveUnconfirmed
    : state.error === 'INVALID_REQUEST' ? labels.invalidAnswers : state.error ? labels.unavailable : null;
  const section = step === 'review' ? 'review' : earlyDocuments && (step === 'documents' || group.key === 'income-overview') ? 'income'
    : earlyDocuments && (group.key.includes('business:') || group.key.includes('form-1099:') || step.includes('employer-name')) ? 'followups'
      : step === 'filing' ? 'filing' : step === 'residence' || step === 'wages'
        || step.startsWith('employer') || step.startsWith('business') || step.startsWith('form') || step.startsWith('spouse-') ? 'income'
          : step === 'documents' ? 'documents' : 'household';

  useEffect(() => {
    const element = heading.current;
    if (!element) return;
    const reading = element.closest('.guided-intake-card')?.querySelector<HTMLElement>('[data-intake-scroll]');
    if (reading) reading.scrollTop = 0;
    if (element.getBoundingClientRect().top < 0) element.scrollIntoView({ block: 'start' });
    element.focus({ preventScroll: true });
  }, [step]);
  useEffect(() => {
    if (questionUpload && !activeQuestionUpload) controller.clearIntakeDocumentReturn(intake.taxFilingCaseId);
  }, [activeQuestionUpload, controller, intake.taxFilingCaseId, questionUpload]);

  function closeQuestionUpload() {
    const openerId = activeQuestionUpload?.openerId;
    const questionHeading = document.getElementById('guided-intake-question');
    controller.clearIntakeDocumentReturn(intake.taxFilingCaseId);
    setQuestionUpload(null);
    window.requestAnimationFrame(() => {
      if (!questionHeading?.isConnected || document.visibilityState !== 'visible') return;
      const opener = openerId ? document.getElementById(openerId) : null;
      if (opener && !opener.matches(':disabled')) opener.focus({ preventScroll: true });
      else questionHeading.focus({ preventScroll: true });
    });
  }

  function move(next: Step) {
    setReturnAfterEdit(null);
    const destination = groups.find(item => item.steps.includes(next));
    next = destination?.step ?? next;
    if (step === 'documents' && next !== 'documents') controller.clearIntakeDocumentReturn(intake.taxFilingCaseId);
    setInvalidField(null);
    countRowsBeforeEdit.current = null;
    if (next === 'review' && reviewClient?.upgradeConfiguredVersions) {
      const caseId = intake.taxFilingCaseId, actor = state.viewerUserId;
      void current.upgradeConfiguredVersions(reviewClient.upgradeConfiguredVersions).then(accepted => {
        const saved = current.getSnapshot();
        if (!accepted || saved.phase !== 'editing' || saved.viewerUserId !== actor
          || saved.intake?.taxFilingCaseId !== caseId || saved.busy || saved.dirty) return;
        setInvalid(false); setSelectedStep('review'); setCountEditStep(null);
      });
      return;
    }
    setInvalid(false);
    setSelectedStep(next);
    setCountEditStep(null);
  }

  function editFromReview(next: Step, returnToReview = true) {
    move(next);
    if (returnToReview) setReturnAfterEdit('review');
  }

  function editAnswers(patch: Partial<IntakeAnswers>, fieldStep: Step = step) {
    setSelectedStep(step);
    setInvalid(false);
    if (fieldStep.startsWith('spouse-') && patch.guided && rootGuided.joint) {
      const spouseIncome = { ...patch.guided };
      delete spouseIncome.questionnaireVersion;
      current.edit({ guided: { ...rootGuided, joint: { ...rootGuided.joint, spouseIncome } } });
      return;
    }
    current.edit(patch);
  }

  function prepareCount(form: HTMLFormElement, showError = true, fieldStep: Step = step): boolean {
    const baseStep = fieldStep.replace(/^spouse-/, '').split(':')[0];
    const unifiedDependentCount = earlyDocuments && baseStep === 'dependents';
    const dependentCountField = unifiedDependentCount || baseStep === 'dependent-count';
    if (dependentCountField || baseStep === 'employer-count' || baseStep === 'business-count' || baseStep === 'forms-1099-count') {
      const input = form.elements.namedItem(dependentCountField ? 'dependentCount' : 'sourceCount') as HTMLInputElement | null;
      if (unifiedDependentCount && input?.value === '' && dependentChoice(answers) === 'unsure' && !input.validity.badInput) {
        setCountEditStep(null);
        return true;
      }
      const numeric = input?.valueAsNumber;
      const parsed = unifiedDependentCount && numeric === 0 ? { success: true as const, data: 0 }
        : (dependentCountField ? count : sourceCount).safeParse(numeric);
      if (!parsed.success) {
        setCountEditStep(fieldStep);
        setInvalidField(showError ? fieldStep : null);
        setInvalid(showError);
        if (showError) input?.focus();
        return false;
      }
      const original = countRowsBeforeEdit.current ??= guided;
      setCountEditStep(null);
      const next = { ...guided };
      if (dependentCountField) {
        if (parsed.data > 0) next.dependents = Array.from({ length: parsed.data }, (_, index) =>
          guided.dependents?.[index] ?? original.dependents?.[index] ?? { id: crypto.randomUUID(), name: '' });
        else if (unifiedDependentCount) delete next.dependents;
        if (unifiedDependentCount) next.hasDependents = parsed.data === 0 ? 'no' : 'yes';
        if (earlyDocuments && parsed.data !== answers.dependentCount) delete next.homeCosts;
      } else if (baseStep === 'forms-1099-count') {
        next.forms1099 = Array.from({ length: parsed.data }, (_, index) =>
          guided.forms1099?.[index] ?? original.forms1099?.[index] ?? { id: crypto.randomUUID() });
      } else if (baseStep === 'employer-count') {
        next.employers = Array.from({ length: parsed.data }, (_, index) =>
          guided.employers?.[index] ?? original.employers?.[index] ?? { id: crypto.randomUUID(), name: '' });
      } else {
        next.businesses = Array.from({ length: parsed.data }, (_, index) => guided.businesses?.[index] ?? original.businesses?.[index]
          ?? (index === 0 ? { id: crypto.randomUUID(), name: '', activity: guided.businessActivity,
            payment: guided.businessPayment, has1099: guided.business1099, incomeRecords: guided.businessIncomeRecords,
            hasExpenses: guided.businessExpenses, expenseRecords: guided.businessExpenseRecords }
            : { id: crypto.randomUUID(), name: '' }));
      }
      editAnswers({ guided: next, ...(dependentCountField ? { dependentCount: parsed.data } : {}) }, fieldStep);
    }
    return true;
  }

  async function continueStep(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (conflict || navigating || openingSource || activeQuestionUpload) return;
    if (earlyDocuments && pendingSource.current) { await saveAndOpenSource(); return; }
    if (!uncertain) {
      for (const fieldStep of group.steps) {
        if (earlyDocuments && ['dependent-count', 'employer-count', 'business-count', 'forms-1099-count'].includes(fieldStep.replace(/^spouse-/, ''))) continue;
        if (!prepareCount(event.currentTarget, true, fieldStep)) return;
      }
    }
    let confirmation: HouseholdConfirmationInput | undefined;
    if (!uncertain && step === 'household-confirmation') {
      if (!householdDecision || householdDecision.mode !== 'no' && !householdDecision.issues.some(issue => issue.answer !== 'no')) {
        setInvalidField(step); setInvalid(true);
        focusQuestion(event.currentTarget, step);
        return;
      }
      const submitted = householdPeople.flatMap(person => {
        const saved = householdStamps.get(person.id);
        const changes: Partial<Record<HouseholdConfirmationTopic, HouseholdException['answer']>> = {};
        for (const topic of householdConfirmationTopics) {
          const issue = householdDecision.issues.find(item => item.personId === person.id && item.topic === topic);
          const answer = householdDecision.mode === 'no' ? 'no' : issue?.answer ?? 'no';
          if (answer !== saved?.[topic]?.answer) changes[topic] = answer;
        }
        return Object.keys(changes).length ? [{ personId: person.id, ...changes }] : [];
      });
      if (submitted.length) confirmation = { scopePersonIds: householdPeople.map(person => person.id), answers: submitted };
    }
    const latestAnswers = current.getSnapshot().answers ?? answers;
    const basicFilingChoice = step === 'filing' && initialFilingChoice
      && latestAnswers.filingStatus !== null && intakeFilingStatuses.includes(latestAnswers.filingStatus);
    const basicFallback = basicFilingChoice && !jointFiling.safeParse(latestAnswers.filingStatus).success;
    const missing = group.steps.find(item => !(item === 'household-confirmation' && confirmation) && !questionAnswered(item, latestAnswers));
    if (!uncertain && !(questionsOnly ? basicFallback : basicFilingChoice) && missing) {
      setInvalidField(missing); setInvalid(true);
      focusQuestion(event.currentTarget, missing);
      return;
    }
    if (uncertain) await current.retrySave();
    else if (confirmation) await current.confirmHousehold(intake.taxFilingCaseId, intake.revision, confirmation);
    else await current.save();

    const saved = current.getSnapshot();
    if (saved.phase !== 'editing' || saved.viewerUserId !== state.viewerUserId
      || saved.intake?.taxFilingCaseId !== intake.taxFilingCaseId || saved.dirty || saved.busy
      || saved.saveState !== 'saved' && saved.saveState !== 'idle') return;
    if (questionsOnly && saved.intake.questionnaireMode !== 'questions-only') return;
    // An uncertain autosave can contain a valid partial draft. Replay first;
    // keep its incomplete question open for editing when the receipt returns.
    const acknowledged = saved.intake;
    const savedGroups = intakePresentationGroups(questionSteps(acknowledged.answers, acknowledged.taxYear), questionsOnly, earlyDocuments);
    const savedIndex = savedGroups.findIndex(item => item.steps.includes(step));
    const savedGroup = savedGroups[savedIndex];
    if (!(questionsOnly ? basicFallback : basicFilingChoice)
      && savedGroup?.steps.some(item => !questionAnswered(item, acknowledged.answers))) return;
    const rawNext = nextIntakeStep(step, acknowledged.answers, acknowledged.taxYear, canUseW2Name);
    const nameOnW2Shortcut = questionsOnly && !earlyDocuments && canUseW2Name && (step === 'wages' || step === 'spouse-wages');
    const nextGroup = savedGroups.slice(savedIndex + 1).find(item => !earlyDocuments
      || !/^(spouse-)?(business|form-1099):/.test(item.key)
      || !item.steps.every(field => questionAnswered(field, acknowledged.answers)));
    const next = questionsOnly ? nameOnW2Shortcut && rawNext
      ? savedGroups.find(item => item.steps.includes(rawNext))?.step : nextGroup?.step : rawNext;
    const returnIndex = savedGroups.findIndex(item => item.step === returnAfterEdit);
    if (!nameOnW2Shortcut && returnIndex > savedIndex) {
      const unfinished = savedGroups.slice(savedIndex + 1, returnIndex).find(item => item.step === 'documents'
        ? !earlyDocuments || missingDocumentSources(acknowledged).length > 0
        : item.steps.some(field => !questionAnswered(field, acknowledged.answers)));
      move(unfinished?.step ?? savedGroups[returnIndex].step);
      if (unfinished) setReturnAfterEdit(returnAfterEdit);
      return;
    }
    if (next) move(next);
  }

  async function previousStep(form: HTMLFormElement | null) {
    if (blocked || !form) return;
    if (countEdited && countEditStep && !prepareCount(form, true, countEditStep)) return;
    await current.save();
    const saved = current.getSnapshot();
    if (saved.phase === 'editing' && saved.viewerUserId === state.viewerUserId
      && saved.intake?.taxFilingCaseId === intake.taxFilingCaseId && !saved.dirty && !saved.busy) move(steps[index - 1]);
  }

  async function upgradeQuestions() {
    if (state.busy || conflict || !uncertain && (state.dirty || countEdited)
      || !reviewClient?.upgradeConfiguredVersions && guidedQuestionnaireVersion(intake.answers.guided) !== 1) return;
    if (reviewClient?.upgradeConfiguredVersions) {
      if (await current.upgradeConfiguredVersions(reviewClient.upgradeConfiguredVersions)) {
        setInvalid(false); setSelectedStep(null);
      }
      return;
    }
    if (uncertain) await current.retrySave();
    else {
      setSelectedStep(step);
      current.edit({ guided: { ...intake.answers.guided, questionnaireVersion: 2 } });
      await current.save();
    }
    const saved = current.getSnapshot();
    if (saved.phase === 'editing' && saved.viewerUserId === state.viewerUserId
      && saved.intake?.taxFilingCaseId === intake.taxFilingCaseId && !saved.dirty && !saved.busy
      && saved.intake.answers.guided?.questionnaireVersion === 2) {
      setInvalid(false);
      setSelectedStep(null);
    }
  }

  const rootGuided: GuidedIntakeAnswers = answers.guided ?? {};
  const spouseStep = step.startsWith('spouse-');
  const guided: GuidedIntakeAnswers = spouseStep ? { ...getGuidedIncome(answers, 'spouse'), questionnaireVersion: 3 } : rootGuided;
  const [baseText, sourceText] = (spouseStep ? step.slice(7) : step).split(':');
  const baseStep = baseText as BaseStep | JointStep;
  const sourceIndex = Number(sourceText ?? 0);
  const currentBusiness = guided.businesses?.[sourceIndex];
  const canUseW2Name = questionsOnly && Boolean(documents);
  const currentDependent = guided.dependents?.[sourceIndex];
  const currentForm1099 = guided.forms1099?.[sourceIndex];
  const joint = rootGuided.joint;

  function renderQuestionField(fieldStep: Step): ReactNode {
    if (fieldStep === 'household-confirmation') return <HouseholdConfirmationFields people={householdPeople} taxYear={intake.taxYear}
      value={householdDecision} savedIssues={savedHouseholdIssues}
      needsRenewal={!completeHousehold && intake.answers.guided?.householdConfirmation !== undefined}
      copy={copy} onChange={value => {
        setSelectedStep(step); setInvalid(false);
        setHouseholdEdit({ taxFilingCaseId: intake.taxFilingCaseId, revision: intake.revision, value });
      }} />;
    const edit = (patch: Partial<IntakeAnswers>) => editAnswers(patch, fieldStep);
    const spouseStep = fieldStep.startsWith('spouse-');
    const guided: GuidedIntakeAnswers = spouseStep ? { ...getGuidedIncome(answers, 'spouse'), questionnaireVersion: 3 } : rootGuided;
    const [baseText, sourceText] = (spouseStep ? fieldStep.slice(7) : fieldStep).split(':');
    const baseStep = baseText as BaseStep | JointStep;
    const sourceIndex = Number(sourceText ?? 0);
    const currentBusiness = guided.businesses?.[sourceIndex];
    const currentEmployer = guided.employers?.[sourceIndex];
    const currentDependent = guided.dependents?.[sourceIndex];
    const currentForm1099 = guided.forms1099?.[sourceIndex];
  function editJoint(patch: Partial<GuidedJointAnswers>) {
    edit({ guided: { ...rootGuided, joint: { spouseId: joint?.spouseId ?? crypto.randomUUID(), ...joint, ...patch } } });
  }

  function editForm1099(patch: Partial<GuidedForm1099>) {
    const forms1099 = guided.forms1099?.map((row, index) => {
      if (index !== sourceIndex) return row;
      const next = { ...row, ...patch };
      for (const key of Object.keys(next) as (keyof GuidedForm1099)[]) if (next[key] === undefined) delete next[key];
      return next;
    });
    edit({ guided: { ...guided, forms1099 } });
  }

  function editDependent(patch: Partial<GuidedDependent>) {
    const dependents = guided.dependents?.map((row, index) => {
      if (index !== sourceIndex) return row;
      const next = { ...row, ...patch };
      for (const key of Object.keys(next) as (keyof GuidedDependent)[]) if (next[key] === undefined) delete next[key];
      return next;
    });
    edit({ guided: { ...guided, dependents } });
  }

  function editBusiness(patch: Partial<GuidedBusiness>) {
    const businesses = guided.businesses?.map((row, index) => index === sourceIndex ? { ...row, ...patch } : row);
    const first = businesses?.[0];
    const next = { ...guided, businesses };
    if (first) Object.assign(next, { businessActivity: first.activity, businessPayment: first.payment,
      business1099: first.has1099, businessIncomeRecords: first.incomeRecords,
      businessExpenses: first.hasExpenses, businessExpenseRecords: first.expenseRecords });
    // Omitted draft fields remain absent in the same strict transport shape.
    for (const key of Object.keys(next) as (keyof GuidedIntakeAnswers)[]) if (next[key] === undefined) delete next[key];
    edit({ guided: next });
  }

  let field: ReactNode;
  switch (baseStep) {
    case 'joint-spouse-name':
      field = <div className='account-intake-field'><input id='intake-spouse-name' type='text' maxLength={120}
        autoComplete='off' aria-labelledby={questionsOnly ? questionLabelId(fieldStep) : 'guided-intake-question'} value={joint?.spouseName ?? ''}
        onChange={event => editJoint({ spouseName: event.target.value })} /></div>;
      break;
    case 'joint-agreement':
    case 'joint-marital-change':
    case 'joint-different-states': {
      const key = baseStep === 'joint-agreement' ? 'agreement' : baseStep === 'joint-marital-change' ? 'maritalChange' : 'differentStates';
      field = <ChoiceField name={baseStep} value={joint?.[key]} options={choice.options} labels={copy.choices}
        onChange={value => editJoint({ [key]: value })} />;
      break;
    }
    case 'joint-spouse-state':
      field = <div className='account-intake-field'><select id='intake-spouse-state' aria-labelledby={questionsOnly ? questionLabelId(fieldStep) : 'guided-intake-question'}
        value={joint?.spouseResidenceState ?? ''} onChange={event => editJoint({ spouseResidenceState: event.target.value || undefined })}>
        <option value=''>{copy.choose}</option><option value='unsure'>{copy.choices.unsure}</option>
        {residenceStates.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
      </select></div>;
      break;
    case 'joint-upload-choice':
      field = <ChoiceField name='jointUploadChoice' value={joint?.uploadChoice} options={jointUploadChoice.options}
        labels={copy.joint.uploadChoices} onChange={value => editJoint({ uploadChoice: value })} />;
      break;
    case 'filing':
      field = <ChoiceField name='filingStatus' value={answers.filingStatus ?? undefined}
        options={initialFilingChoice ? intakeFilingStatuses : guidedQuestionnaireVersion(rootGuided) === 3 ? jointFiling.options : filing.options} labels={labels.filingStatuses}
        onChange={value => {
          if (value !== 'single' && value !== 'headOfHousehold') {
            edit({ filingStatus: value });
            return;
          }
          const next = { ...guided };
          edit({ filingStatus: value, guided: next });
        }} />;
      break;
    case 'dependents':
      field = earlyDocuments ? <div className='account-intake-field'>
        <input id='intake-dependents' name='dependentCount' type='number' min={0} max={99} step={1} inputMode='numeric'
          aria-labelledby={questionLabelId(fieldStep)}
          defaultValue={dependentChoice(answers) === 'unsure' ? '' : dependentChoice(answers) === 'no' ? 0 : answers.dependentCount ?? ''}
          onChange={event => { if (event.currentTarget.form) prepareCount(event.currentTarget.form, false, fieldStep); }} />
        <Button type='button' variant='secondary' data-guided-dependent-uncertain aria-pressed={dependentChoice(answers) === 'unsure'}
          onClick={event => {
            const input = event.currentTarget.form?.elements.namedItem('dependentCount');
            if (input instanceof HTMLInputElement) input.value = '';
            setCountEditStep(null);
            const next = { ...guided, hasDependents: 'unsure' as const };
            if (dependentChoice(answers) !== 'unsure') delete next.homeCosts;
            edit({ guided: next, dependentCount: null });
          }}>{copy.choices.unsure}</Button>
      </div> : <ChoiceField name='dependents' value={dependentChoice(answers)} options={choice.options}
        labels={copy.choices} onChange={value => {
          const next = { ...guided, hasDependents: value };
          if (questionsOnly && value === 'no') delete next.dependents;
          edit({ guided: next, dependentCount: value === 'no' ? 0 : value === 'yes'
            ? guided.dependents?.length ?? (answers.dependentCount || null) : null });
        }} />;
      break;
    case 'dependent-count':
      field = <div className='account-intake-field'>
        {questionsOnly && <Button type='button' variant='secondary' aria-label={copy.decreaseDependents}
          disabled={blocked || (answers.dependentCount ?? 1) <= 1} onClick={event => {
            const input = event.currentTarget.form?.elements.namedItem('dependentCount') as HTMLInputElement | null;
            if (input && event.currentTarget.form) { input.value = String(Math.max(1, (input.valueAsNumber || 1) - 1));
              prepareCount(event.currentTarget.form, false, fieldStep); }
          }}>−</Button>}
        <input key={baseStep} id='intake-dependents' name='dependentCount' type='number' min={1} max={99} step={1} inputMode='numeric'
          aria-labelledby={questionsOnly ? questionLabelId(fieldStep) : 'guided-intake-question'} defaultValue={answers.dependentCount ?? ''}
          onChange={event => { if (event.currentTarget.form) prepareCount(event.currentTarget.form, false, fieldStep); }} />
        {questionsOnly && <Button type='button' variant='secondary' aria-label={copy.increaseDependents}
          disabled={blocked || (answers.dependentCount ?? 0) >= 99} onClick={event => {
            const input = event.currentTarget.form?.elements.namedItem('dependentCount') as HTMLInputElement | null;
            if (input && event.currentTarget.form) { input.value = String(Math.min(99, (input.valueAsNumber || 0) + 1));
              prepareCount(event.currentTarget.form, false, fieldStep); }
          }}>+</Button>}
      </div>;
      break;
    case 'dependent-name':
      field = <div className='account-intake-field'>
        <input id='intake-dependent-name' type='text' maxLength={120} autoComplete='off'
          aria-labelledby={questionsOnly ? questionLabelId(fieldStep) : 'guided-intake-question'} value={currentDependent?.name ?? ''}
          onChange={event => editDependent({ name: event.target.value })} />
      </div>;
      break;
    case 'dependent-relationship':
      field = <div className='account-intake-field'>
        <select id='intake-dependent-relationship' aria-labelledby={questionsOnly ? questionLabelId(fieldStep) : 'guided-intake-question'} value={currentDependent?.relationship ?? ''}
          onChange={event => editDependent({ relationship: event.target.value as GuidedDependent['relationship'] || undefined })}>
          <option value=''>{copy.choose}</option>
          {relationship.options.map(option => <option key={option} value={option}>{copy.dependentRelationships[option]}</option>)}
        </select>
      </div>;
      break;
    case 'dependent-birth-date': {
      const unsure = currentDependent?.birthDate === 'unsure';
      field = <div className='account-intake-field' data-dependent-date>
        <input id='intake-dependent-birth-date' type='date' min='0001-01-01' max={`${intake.taxYear}-12-31`}
          aria-labelledby={questionsOnly ? questionLabelId(fieldStep) : 'guided-intake-question'} value={unsure ? '' : currentDependent?.birthDate ?? ''} disabled={unsure}
          onChange={event => editDependent({ birthDate: event.target.value || undefined })} />
        <label className='guided-intake-unknown' htmlFor='intake-dependent-birth-date-unsure'>
          <input id='intake-dependent-birth-date-unsure' type='checkbox' checked={unsure}
            onChange={event => editDependent({ birthDate: event.target.checked ? 'unsure' : undefined })} /> {copy.choices.unsure}
        </label>
      </div>;
      break;
    }
    case 'dependent-months': {
      const unsure = currentDependent?.monthsAtHome === 'unsure';
      field = <div className='account-intake-field'>
        <input id='intake-dependent-months' type='number' min={0} max={12} step={1} inputMode='numeric'
          aria-labelledby={questionsOnly ? questionLabelId(fieldStep) : 'guided-intake-question'} value={unsure ? '' : currentDependent?.monthsAtHome ?? ''} disabled={unsure}
          onChange={event => editDependent({ monthsAtHome: Number.isFinite(event.target.valueAsNumber) ? event.target.valueAsNumber : undefined })} />
        <label className='guided-intake-unknown' htmlFor='intake-dependent-months-unsure'>
          <input id='intake-dependent-months-unsure' type='checkbox' checked={unsure}
            onChange={event => editDependent({ monthsAtHome: event.target.checked ? 'unsure' : undefined })} /> {copy.choices.unsure}
        </label>
      </div>;
      break;
    }
    case 'dependent-student':
      field = <ChoiceField name='dependentStudent' value={currentDependent?.fullTimeStudent} options={choice.options}
        labels={copy.choices} onChange={value => editDependent({ fullTimeStudent: value })} />;
      break;
    case 'dependent-disability':
      field = <ChoiceField name='dependentDisability' value={currentDependent?.disabled} options={choice.options}
        labels={copy.choices} onChange={value => editDependent({ disabled: value })} />;
      break;
    case 'dependent-self-support':
      field = <ChoiceField name='dependentSelfSupport' value={currentDependent?.selfSupport} options={choice.options}
        labels={copy.choices} onChange={value => editDependent({ selfSupport: value })} />;
      break;
    case 'dependent-filer-support':
      field = <ChoiceField name='dependentFilerSupport' value={currentDependent?.filerSupport} options={choice.options}
        labels={copy.choices} onChange={value => editDependent({ filerSupport: value })} />;
      break;
    case 'dependent-joint-return':
      field = <ChoiceField name='dependentJointReturn' value={currentDependent?.jointReturn} options={choice.options}
        labels={copy.choices} onChange={value => editDependent({ jointReturn: value })} />;
      break;
    case 'dependent-other-claimant':
      field = <ChoiceField name='dependentOtherClaimant' value={currentDependent?.otherClaimant} options={choice.options}
        labels={copy.choices} onChange={value => editDependent({ otherClaimant: value })} />;
      break;
    case 'qualifying-person':
      field = <ChoiceField name='qualifyingPerson' value={guided.qualifyingPerson} options={person.options}
        labels={copy.people} onChange={value => {
          const next = { ...guided, qualifyingPerson: value };
          if (value !== guided.qualifyingPerson) delete next.homeCosts;
          edit({ guided: next });
        }} />;
      break;
    case 'home-costs':
      field = <ChoiceField name='homeCosts' value={guided.homeCosts} options={choice.options}
        labels={copy.choices} onChange={value => edit({ guided: { ...guided, homeCosts: value } })} />;
      break;
    case 'residence':
      field = <div className='account-intake-field'>
        <select id='intake-residence-state' aria-labelledby={questionsOnly ? questionLabelId(fieldStep) : 'guided-intake-question'} value={answers.residenceState ?? ''}
          onChange={event => edit({ residenceState: event.target.value || null })}>
          <option value=''>{copy.choose}</option>
          {residenceStates.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
        </select>
      </div>;
      break;
    case 'wages': {
      const employer = guided.employers?.[0];
      const offerOneW2 = canUseW2Name && (guided.employers?.length ?? 0) <= 1 && !employer?.name;
      const usesOneW2 = offerOneW2 && guided.wages === 'yes' && employer?.name === null;
      field = <ChoiceField name={earlyDocuments && spouseStep ? 'spouse-wages' : 'wages'} value={usesOneW2 ? 'one-w2' : guided.wages}
        options={offerOneW2 ? ['one-w2', ...choice.options] : choice.options}
        labels={{ ...copy.choices, 'one-w2': copy.oneEmployerW2, yes: offerOneW2 ? copy.enterEmployers : copy.choices.yes }}
        onChange={value => {
          if (value === 'one-w2') {
            edit({ guided: { ...guided, wages: 'yes', employers: [{ id: employer?.id ?? crypto.randomUUID(), name: null }] } });
            return;
          }
          const next = { ...guided, wages: value };
          if (usesOneW2 && value === 'yes' && employer) next.employers = [{ ...employer, name: '' }];
          if (value !== 'yes' && !spouseStep) delete next.employers;
          edit({ guided: next });
        }} />;
      break;
    }
    case 'employer-count':
    case 'business-count':
    case 'forms-1099-count': {
      const employers = baseStep === 'employer-count';
      const forms1099 = baseStep === 'forms-1099-count';
      field = <div className='account-intake-field'>
        <input key={baseStep} name='sourceCount' id={forms1099 ? 'intake-1099-count' : employers ? 'intake-employer-count' : 'intake-business-count'} type='number' min={1} max={20}
          step={1} inputMode='numeric' aria-labelledby={questionsOnly ? questionLabelId(fieldStep) : 'guided-intake-question'}
          defaultValue={(forms1099 ? guided.forms1099 : employers ? guided.employers : guided.businesses)?.length ?? ''}
          onChange={event => { if (event.currentTarget.form) prepareCount(event.currentTarget.form, false, fieldStep); }} />
      </div>;
      break;
    }
    case 'employer-name':
    case 'business-name': {
      const employer = baseStep === 'employer-name';
      const nameOnW2 = employer && currentEmployer?.name === null;
      const savedName = nameOnW2 ? getGuidedIncome(intake.answers, spouseStep ? 'spouse' : 'primary')
        .employers?.find(row => row.id === currentEmployer.id)?.name : undefined;
      field = <div className='account-intake-field'>
        <input id={employer ? 'intake-employer-name' : 'intake-business-name'} type='text' maxLength={120}
          aria-labelledby={questionsOnly ? questionLabelId(fieldStep) : 'guided-intake-question'} disabled={nameOnW2}
          value={(employer ? currentEmployer : currentBusiness)?.name ?? ''}
          onChange={event => {
            if (employer) edit({ guided: { ...guided, employers: guided.employers?.map((row, index) =>
              index === sourceIndex ? { ...row, name: event.target.value } : row) } });
            else editBusiness({ name: event.target.value });
          }} />
        {employer && (canUseW2Name || nameOnW2) && <label className='guided-intake-unknown'>
          <input type='checkbox' checked={nameOnW2} onChange={event =>
            edit({ guided: { ...guided, employers: guided.employers?.map((row, index) =>
              index === sourceIndex ? { ...row, name: event.target.checked ? null : savedName ?? '' } : row) } })} />
          {copy.useNameOnW2}
        </label>}
      </div>;
      break;
    }
    case 'business':
      field = <ChoiceField name={earlyDocuments && spouseStep ? 'spouse-business' : 'business'} value={guided.business} options={choice.options}
        labels={copy.choices} onChange={value => {
          const next = { ...guided, business: value };
          if (value !== 'yes' && !spouseStep) {
            delete next.businesses;
            delete next.businessActivity;
            delete next.businessPayment;
            delete next.business1099;
            delete next.businessIncomeRecords;
            delete next.businessExpenses;
            delete next.businessExpenseRecords;
          }
          edit({ guided: next });
        }} />;
      break;
    case 'business-activity':
      field = <div className='account-intake-field'>
        <input id='intake-business-activity' type='text' maxLength={120}
          aria-labelledby={questionsOnly ? questionLabelId(fieldStep) : 'guided-intake-question'} value={currentBusiness?.activity ?? ''}
          onChange={event => editBusiness({ activity: event.target.value || undefined })} />
      </div>;
      break;
    case 'business-payment':
      field = <ChoiceField name='businessPayment' value={currentBusiness?.payment} options={businessPayment.options}
        labels={copy.businessPayments} onChange={value => editBusiness({ payment: value })} />;
      break;
    case 'business-1099':
      field = <ChoiceField name='business1099' value={currentBusiness?.has1099} options={choice.options}
        labels={copy.choices} onChange={value => editBusiness({ has1099: value })} />;
      break;
    case 'business-income-records':
      field = <ChoiceField name='businessIncomeRecords' value={currentBusiness?.incomeRecords} options={choice.options}
        labels={copy.choices} onChange={value => editBusiness({ incomeRecords: value })} />;
      break;
    case 'business-expenses':
      field = <ChoiceField name='businessExpenses' value={currentBusiness?.hasExpenses} options={choice.options}
        labels={copy.choices} onChange={value => editBusiness({
          hasExpenses: value, ...(value !== 'yes' ? { expenseRecords: undefined } : {}),
        })} />;
      break;
    case 'business-expense-records':
      field = <ChoiceField name='businessExpenseRecords' value={currentBusiness?.expenseRecords} options={choice.options}
        labels={copy.choices} onChange={value => editBusiness({ expenseRecords: value })} />;
      break;
    case 'business-vehicle-use':
      field = <ChoiceField name='businessVehicleUse' value={currentBusiness?.vehicleUse} options={choice.options}
        labels={copy.choices} onChange={value => editBusiness({ vehicleUse: value })} />;
      break;
    case 'forms-1099':
      field = <ChoiceField name={earlyDocuments && spouseStep ? 'spouse-forms1099' : 'forms1099'} value={guided.has1099Forms} options={choice.options}
        labels={copy.choices} onChange={value => edit({ guided: { ...guided, has1099Forms: value } })} />;
      break;
    case 'form-1099-type':
      field = <div className='account-intake-field'>
        <select id='intake-1099-type' aria-labelledby={questionsOnly ? questionLabelId(fieldStep) : 'guided-intake-question'} value={currentForm1099?.type ?? ''}
          onChange={event => editForm1099({ type: event.target.value as GuidedForm1099['type'] || undefined })}>
          <option value=''>{copy.choose}</option>
          {form1099Type.options.map(option => <option key={option} value={option}>{copy.form1099Types[option]}</option>)}
        </select>
      </div>;
      break;
    case 'form-1099-payer': {
      const unsure = currentForm1099?.payer === null;
      field = <div className='account-intake-field'>
        <input id='intake-1099-payer' type='text' maxLength={120} autoComplete='off' disabled={unsure}
          aria-labelledby={questionsOnly ? questionLabelId(fieldStep) : 'guided-intake-question'} value={currentForm1099?.payer ?? ''}
          onChange={event => editForm1099({ payer: event.target.value || undefined })} />
        <label className='guided-intake-unknown' htmlFor='intake-1099-payer-unsure'>
          <input id='intake-1099-payer-unsure' type='checkbox' checked={unsure}
            onChange={event => editForm1099({ payer: event.target.checked ? null : undefined })} /> {copy.choices.unsure}
        </label>
      </div>;
      break;
    }
    case 'form-1099-business':
      field = <div className='account-intake-field'>
        <select id='intake-1099-business' aria-labelledby={questionsOnly ? questionLabelId(fieldStep) : 'guided-intake-question'}
          value={currentForm1099?.businessId === null ? 'not-business' : currentForm1099?.businessId ?? ''}
          onChange={event => editForm1099({ businessId: event.target.value === 'not-business' ? null : event.target.value || undefined })}>
          <option value=''>{copy.choose}</option>
          {guided.businesses?.map(business => <option key={business.id} value={business.id}>{business.name}</option>)}
          <option value='not-business'>{copy.form1099NotBusiness}</option>
          <option value='unsure'>{copy.choices.unsure}</option>
        </select>
      </div>;
      break;
    case 'form-1099-purpose':
      field = <div className='account-intake-field'>
        <select id='intake-1099-purpose' aria-labelledby={questionsOnly ? questionLabelId(fieldStep) : 'guided-intake-question'} value={currentForm1099?.purpose ?? ''}
          onChange={event => editForm1099({ purpose: event.target.value as GuidedForm1099['purpose'] || undefined })}>
          <option value=''>{copy.choose}</option>
          {form1099Purpose.options.map(option => <option key={option} value={option}>{copy.form1099Purposes[option]}</option>)}
        </select>
      </div>;
      break;
  }

    return field;
  }

  function sameSource(first: GuidedDocumentSource | undefined, second: GuidedDocumentSource) {
    return first?.type === second.type && first.id === second.id && first.record === second.record && first.personId === second.personId;
  }
  function missingDocumentSources(record: typeof intake) {
    const snapshot = state.documents?.taxFilingCaseId === record.taxFilingCaseId && state.documents.revision === record.revision
      && state.documents.viewerUserId === state.viewerUserId ? state.documents : null;
    const files = (snapshot?.items ?? record.documentReceipts ?? []).filter(file => file.receipt.state === 'received'
      && file.versionId === file.receipt.versionId && !snapshot?.safety?.some(safety => safety.versionId === file.versionId && !safety.current));
    return getGuidedDocumentRequirements(record.answers).filter(requirement => {
      const matching = files.filter(file => sameSource(file.source, requirement.source));
      if (requirement.kind !== 'w2') return matching.length === 0;
      return ![...new Set(matching.map(file => file.formNumber))].some(number =>
        orderedGuidedW2FormFiles(matching.filter(file => file.formNumber === number)) !== null);
    });
  }
  async function saveAndOpenSource() {
    const intent = pendingSource.current;
    const before = current.getSnapshot();
    if (!earlyDocuments || !intent || sourceSaving.current || !sourceAlive.current || before.phase !== 'editing'
      || before.viewerUserId !== intent.viewerUserId || before.intake?.taxFilingCaseId !== intent.taxFilingCaseId) return;
    sourceSaving.current = true;
    setOpeningSource(true);
    try {
      if (current.getSnapshot().saveState === 'unconfirmed') await current.retrySave();
      else await current.save();
      const snapshot = current.getSnapshot(), acknowledged = snapshot.intake;
      if (!sourceAlive.current || pendingSource.current !== intent || snapshot.phase !== 'editing' || snapshot.busy || snapshot.dirty
        || !['saved', 'idle'].includes(snapshot.saveState) || snapshot.viewerUserId !== intent.viewerUserId
        || !acknowledged || acknowledged.taxFilingCaseId !== intent.taxFilingCaseId
        || !getGuidedDocumentRequirements(acknowledged.answers).some(requirement => sameSource(requirement.source, intent.source))) return;
      const { source, step, openerId } = intent;
      if (!controller.rememberIntakeDocumentReturn(intent.taxFilingCaseId, step, { source, openerId })) return;
      pendingSource.current = null;
      setSourcePending(false);
      setSelectedStep(step);
      setQuestionUpload({ source, step, openerId });
    } finally { sourceSaving.current = false; if (sourceAlive.current) setOpeningSource(false); }
  }
  async function addDocumentSource(kind: GuidedDocumentSource['type'], openerId: string, personId?: string) {
    const snapshot = current.getSnapshot(), record = snapshot.intake;
    if (!earlyDocuments || pendingSource.current || openingSource || snapshot.busy || snapshot.saveState === 'unconfirmed'
      || snapshot.saveState === 'conflict' || snapshot.phase !== 'editing' || snapshot.viewerUserId !== state.viewerUserId
      || !record || record.taxFilingCaseId !== intake.taxFilingCaseId || !snapshot.answers || !state.viewerUserId) return;
    const all = snapshot.answers.guided ?? {}, spouse = Boolean(personId);
    if (spouse && (!all.joint || all.joint.spouseId !== personId || all.joint.agreement !== 'yes')) return;
    const income = spouse ? getGuidedIncome(snapshot.answers, 'spouse') : all;
    const rows = kind === 'employer' ? income.employers ?? [] : kind === 'business' ? income.businesses ?? [] : income.forms1099 ?? [];
    const reuse = kind === 'employer' && rows.length === 1 && income.employers?.[0].name === null
      && !(record.documentReceipts ?? []).some(file => sameSource(file.source,
        { type: 'employer', id: rows[0].id, record: 'w2', ...(personId ? { personId } : {}) }));
    if (!reuse && !sourceCount.safeParse(rows.length + 1).success) return;
    const id = reuse ? rows[0].id : crypto.randomUUID();
    const next = { ...income };
    if (kind === 'employer') { next.wages = 'yes'; next.employers = reuse ? income.employers : [...income.employers ?? [], { id, name: null }]; }
    else if (kind === 'business') {
      next.business = 'yes';
      next.businesses = [...income.businesses ?? [], { id, name: '', ...(rows.length === 0 ? {
        activity: income.businessActivity, payment: income.businessPayment, has1099: income.business1099,
        incomeRecords: income.businessIncomeRecords, hasExpenses: income.businessExpenses, expenseRecords: income.businessExpenseRecords,
      } : {}) }];
    } else { next.has1099Forms = 'yes'; next.forms1099 = [...income.forms1099 ?? [], { id }]; }
    const source: GuidedDocumentSource = { type: kind, id, record: kind === 'employer' ? 'w2' : kind === 'business' ? 'income' : '1099',
      ...(personId ? { personId } : {}) };
    pendingSource.current = { source, viewerUserId: state.viewerUserId, taxFilingCaseId: record.taxFilingCaseId, step, openerId };
    setSourcePending(true);
    current.edit({ guided: spouse ? { ...all, joint: { ...all.joint!, spouseIncome: next } } : { ...all, ...next } });
    await saveAndOpenSource();
  }
  async function openDocumentSource(source: GuidedDocumentSource, openerId: string) {
    const snapshot = current.getSnapshot();
    if (!earlyDocuments || blocked || pendingSource.current || !state.viewerUserId || snapshot.busy
      || snapshot.phase !== 'editing' || snapshot.viewerUserId !== state.viewerUserId
      || snapshot.intake?.taxFilingCaseId !== intake.taxFilingCaseId) return;
    pendingSource.current = { source, viewerUserId: state.viewerUserId, taxFilingCaseId: intake.taxFilingCaseId, step, openerId };
    setSourcePending(true);
    await saveAndOpenSource();
  }
  function renderSourceActions(fieldStep: Step) {
    if (!earlyDocuments) return null;
    const record = businessRecordSourceForStep(fieldStep, answers);
    if (record) return receivedRecord(fieldStep, answers) ? null
      : <Button id={`${questionLabelId(fieldStep)}-upload`} type='button' variant='secondary' disabled={blocked || state.busy || sourcePending}
        data-guided-open-record={record.id} data-record={record.record}
        aria-haspopup='dialog' onClick={event => void openDocumentSource(record, event.currentTarget.id)}>
        {record.record === 'income' ? labels.Documents.uploadIncomeRecords : labels.Documents.uploadExpenseRecords}
      </Button>;
    const raw = fieldStep.replace(/^spouse-/, '');
    const kind = raw === 'wages' ? 'employer' : raw === 'business' ? 'business' : raw === 'forms-1099' ? 'form1099' : null;
    if (!kind) return null;
    const spouse = fieldStep.startsWith('spouse-'), personId = spouse ? rootGuided.joint?.spouseId : undefined;
    if (spouse && !personId) return null;
    const income = spouse ? getGuidedIncome(answers, 'spouse') : rootGuided;
    const rows = kind === 'employer' ? income.employers ?? [] : kind === 'business' ? income.businesses ?? [] : income.forms1099 ?? [];
    const requested = getGuidedDocumentRequirements(answers).filter(requirement => requirement.source.type === kind && requirement.source.personId === personId
      && (kind !== 'business' || requirement.source.record === 'income'));
    const countStep = `${spouse ? 'spouse-' : ''}${kind === 'employer' ? 'employer-count' : kind === 'business' ? 'business-count' : 'forms-1099-count'}`;
    const label = kind === 'employer' ? spouse ? labels.Documents.addSpouseW2 : labels.Documents.addYourW2
      : kind === 'business' ? labels.Documents.addBusinessRecords : labels.Documents.addForm1099;
    return <div className='guided-intake-source-actions'>
      {requested.map((requirement, index) => {
        const id = `${questionLabelId(fieldStep)}-${requirement.source.id}-upload`;
        const hasReceipt = kind === 'employer' && intake.documentReceipts?.some(file =>
          file.kind === 'w2' && file.owner === (spouse ? 'spouse' : 'primary') && sameSource(file.source, requirement.source));
        const name = rows.find(row => row.id === requirement.source.id);
        const ordinal = (kind === 'employer' ? copy.employerNumber : kind === 'business' ? copy.businessNumber : copy.form1099Number)
          .replace('{number}', String(index + 1));
        return <span key={requirement.id} className='inline-flex flex-wrap items-center gap-2'>
          <Button type='button' variant='secondary' disabled={blocked || state.busy || sourcePending}
            data-guided-open-source={requirement.source.id} data-guided-person-id={personId} id={id}
            aria-haspopup={kind !== 'business' ? 'dialog' : undefined} aria-describedby={hasReceipt ? id + '-receipt' : undefined}
            onClick={event => {
              if (kind !== 'business') { void openDocumentSource(requirement.source, event.currentTarget.id); return; }
              const saved = getGuidedDocumentRequirements(intake.answers).some(item => sameSource(item.source, requirement.source));
              const businessIndex = income.businesses?.findIndex(row => row.id === requirement.source.id) ?? -1;
              if (saved && businessIndex >= 0) move(`${spouse ? 'spouse-' : ''}business-name:${businessIndex}`);
            }}>
            {(kind === 'business' && name && 'name' in name && name.name?.trim()) || ordinal}
          </Button>
          {hasReceipt && <span id={id + '-receipt'} className='text-sm text-muted-foreground' role='status'>{labels.Review.received}</span>}
        </span>;
      })}
      <Button type='button' variant='secondary' disabled={blocked || state.busy || sourcePending || rows.length >= 20} data-guided-add-source={kind}
        id={`${questionLabelId(fieldStep)}-add`} aria-haspopup='dialog'
        data-guided-person-id={personId} aria-describedby={invalid && invalidField === countStep ? 'guided-intake-error' : undefined}
        onClick={event => void addDocumentSource(kind, event.currentTarget.id, personId)}>{label}</Button>
    </div>;
  }
  async function continueDocuments() {
    if (!earlyDocuments) { move('review'); return; }
    if (openingSource || state.busy || conflict) return;
    if (uncertain) await current.retrySave(); else await current.save();
    const snapshot = current.getSnapshot(), acknowledged = snapshot.intake;
    if (snapshot.phase !== 'editing' || snapshot.viewerUserId !== state.viewerUserId || snapshot.busy || snapshot.dirty
      || !acknowledged || acknowledged.taxFilingCaseId !== intake.taxFilingCaseId || !['saved', 'idle'].includes(snapshot.saveState)) return;
    const ordered = intakePresentationGroups(questionSteps(acknowledged.answers, acknowledged.taxYear), true, true);
    const returnStep = documentReturnStep(ordered);
    if (returnStep) { move(returnStep); return; }
    const documentIndex = ordered.findIndex(item => item.step === 'documents');
    const earlier = ordered.slice(0, documentIndex).find(item => item.steps.some(raw => !questionAnswered(raw, acknowledged.answers)));
    if (earlier) { move(earlier.step); return; }
    const following = ordered.slice(documentIndex + 1);
    move(following.find(item => item.step === 'review' || item.steps.some(raw => !questionAnswered(raw, acknowledged.answers)))?.step ?? 'review');
  }
  function documentReturnStep(ordered = groups) {
    const previous = controller.intakeDocumentReturn(intake.taxFilingCaseId);
    return previous ? ordered.find(group => group.step !== 'documents' && group.step !== 'review' && group.steps.includes(previous))?.step : undefined;
  }
  function receivedRecord(fieldStep: Step, proposed: IntakeAnswers) {
    const latest = current.getSnapshot().intake;
    return earlyDocuments && latest?.taxFilingCaseId === intake.taxFilingCaseId
      ? receivedBusinessRecordForStep(fieldStep, proposed, latest.documentReceipts ?? [], businessRecordVersions) : undefined;
  }
  function questionAnswered(fieldStep: Step, proposed: IntakeAnswers) {
    return answered(fieldStep, proposed) || Boolean(receivedRecord(fieldStep, proposed));
  }
  function questionLabelId(fieldStep: Step) { return `guided-question-${fieldStep.replaceAll(':', '-')}`; }
  function fileProvidesPrintedDetails(fieldStep: Step) {
    if (!earlyDocuments) return false;
    const spouse = fieldStep.startsWith('spouse-');
    const [base, index] = (spouse ? fieldStep.slice(7) : fieldStep).split(':');
    return (base === 'form-1099-type' || base === 'form-1099-payer')
      && Boolean(getGuidedIncome(intake.answers, spouse ? 'spouse' : 'primary')
        .forms1099?.[Number(index ?? 0)]?.staffReadPrintedDetailsVersionId);
  }
  function questionLabel(fieldStep: Step) {
    const spouse = fieldStep.startsWith('spouse-');
    const base = (spouse ? fieldStep.slice(7) : fieldStep).split(':')[0] as BaseStep | JointStep;
    if (base === 'household-confirmation') return copy.householdConfirmation.prompt;
    const income: GuidedIntakeAnswers = spouse ? { ...getGuidedIncome(answers, 'spouse'), questionnaireVersion: 3 } : answers.guided ?? {};
    if (earlyDocuments && base === 'dependents') return copy.questions['dependent-count'];
    if (questionsOnly && base === 'dependent-count' && group.steps.includes('dependents')) return copy.dependentCountInline;
    return (base === 'home-costs' && income.qualifyingPerson === 'parent' ? copy.parentHome
      : spouse && !spouseEditor && base in copy.spouseQuestions ? copy.spouseQuestions[base as keyof typeof copy.spouseQuestions]
        : copy.questions[base]).replace('{year}', String(intake.taxYear));
  }
  function focusQuestion(form: HTMLFormElement, fieldStep: Step) {
    const base = fieldStep.replace(/^spouse-/, '');
    if (earlyDocuments && ['employer-count', 'business-count', 'forms-1099-count'].includes(base)) {
      const kind = base === 'employer-count' ? 'employer' : base === 'business-count' ? 'business' : 'form1099';
      const person = fieldStep.startsWith('spouse-') ? rootGuided.joint?.spouseId : undefined;
      const button = [...form.querySelectorAll<HTMLElement>(`[data-guided-add-source="${kind}"]`)]
        .find(item => item.dataset.guidedPersonId === person);
      button?.focus(); button?.scrollIntoView({ block: 'nearest' }); return;
    }
    const visibleStep = earlyDocuments && fieldStep === 'dependent-count' ? 'dependents' : fieldStep;
    const container = form.querySelector<HTMLElement>(`[data-guided-question="${visibleStep}"]`) ?? form;
    const issue = container.querySelector<HTMLElement>('[data-household-choose-issue]');
    const control = issue ?? container.querySelector<HTMLElement>('input:not(:disabled),select:not(:disabled),textarea:not(:disabled)');
    control?.focus();
    control?.scrollIntoView({ block: 'nearest' });
  }
  function fieldHint(fieldStep: Step) {
    const base = fieldStep.replace(/^spouse-/, '').split(':')[0];
    if (earlyDocuments) {
      if (base === 'dependent-disability' || base === 'form-1099-purpose') return null;
      // The two support questions ask who paid, but use the same definition.
      if (base === 'dependent-filer-support' && group.steps.some(item => item.startsWith('dependent-self-support:'))) {
        return null;
      }
    }
    return base === 'dependent-months' ? copy.dependentMonthsHint
      : base === 'dependent-student' ? copy.dependentStudentHint
        : base === 'dependent-disability' ? copy.dependentDisabilityHint
          : base === 'dependent-self-support' || base === 'dependent-filer-support' ? copy.dependentSupportHint
            : base === 'business' && earlyDocuments && !fieldStep.startsWith('spouse-') ? copy.businessHint
            : base === 'forms-1099' ? copy.forms1099Hint : base === 'form-1099-type' ? copy.form1099TypeHint
              : base === 'form-1099-payer' ? copy.form1099PayerHint : base === 'form-1099-purpose' ? copy.form1099PurposeHint
                : base === 'business-income-records' ? copy.incomeRecordsHint
                  : base === 'business-expense-records' ? copy.expenseRecordsHint : null;
  }

  const activeDependents = dependentChoice(answers) === 'yes' ? rootGuided.dependents?.slice(0, answers.dependentCount ?? 0) : undefined;
  const namedHousehold = earlyDocuments && group.steps.includes('qualifying-person') && dependentChoice(intake.answers) === 'yes'
    ? intake.answers.guided?.dependents?.slice(0, intake.answers.dependentCount ?? 0).filter(row =>
      row.name.trim() && activeDependents?.some(person => person.id === row.id)) ?? [] : [];
  const title = (baseStep === 'household-confirmation' ? copy.householdConfirmation.heading
    : earlyDocuments && group.key === 'dependents' ? copy.sections.household
    : earlyDocuments && group.key === 'filing' ? copy.sections.filing
    : earlyDocuments && group.key === 'income-overview' ? copy.sections.income
    : questionsOnly && group.key.startsWith('dependent:') ? copy.dependentNumber.replace('{number}', String(sourceIndex + 1))
    : questionsOnly && /^(spouse-)?business:/.test(group.key)
      ? (earlyDocuments ? currentBusiness?.name.trim() : null) || copy.businessNumber.replace('{number}', String(sourceIndex + 1))
      : questionsOnly && /^(spouse-)?form-1099:/.test(group.key) ? copy.form1099Number.replace('{number}', String(sourceIndex + 1))
        : questionsOnly && step === 'documents' ? labels.Questions.documentsTitle
    : questionsOnly && step === 'review' ? reviewClient ? labels.Submission.reviewTitle : labels.Questions.reviewTitle
      : step === 'home-costs' && guided.qualifyingPerson === 'parent' ? copy.parentHome
        : spouseStep && !spouseEditor && baseStep in copy.spouseQuestions ? copy.spouseQuestions[baseStep as keyof typeof copy.spouseQuestions]
          : copy.questions[baseStep])
    .replace('{year}', String(intake.taxYear));
  const sourceLabel = baseStep === 'form-1099-type' ? copy.form1099Number.replace('{number}', String(sourceIndex + 1))
    : baseStep.startsWith('form-1099-') && currentForm1099
      ? currentForm1099.payer === undefined ? copy.form1099Number.replace('{number}', String(sourceIndex + 1))
        : `${currentForm1099.type ? copy.form1099Types[currentForm1099.type] : '1099'} · ${currentForm1099.payer ?? copy.choices.unsure}`
    : baseStep === 'dependent-name' ? copy.dependentNumber.replace('{number}', String(sourceIndex + 1))
    : baseStep !== 'dependent-count' && baseStep.startsWith('dependent-') && currentDependent ? currentDependent.name
    : baseStep === 'employer-name' ? copy.employerNumber.replace('{number}', String(sourceIndex + 1))
    : baseStep === 'business-name' ? copy.businessNumber.replace('{number}', String(sourceIndex + 1))
      : baseStep !== 'business-count' && baseStep.startsWith('business-') && currentBusiness ? currentBusiness.name : null;
  const dependentHint = baseStep === 'dependent-months' ? copy.dependentMonthsHint
    : baseStep === 'dependent-student' ? copy.dependentStudentHint
    : baseStep === 'dependent-disability' ? copy.dependentDisabilityHint
    : baseStep === 'dependent-self-support' || baseStep === 'dependent-filer-support' ? copy.dependentSupportHint : null;
  const form1099Hint = baseStep === 'forms-1099' ? copy.forms1099Hint
    : baseStep === 'form-1099-type' ? copy.form1099TypeHint
    : baseStep === 'form-1099-payer' ? copy.form1099PayerHint
    : baseStep === 'form-1099-purpose' ? copy.form1099PurposeHint : null;
  const formMatch = earlyDocuments && group.steps.some(fieldStep => fieldStep.replace(/^spouse-/, '').startsWith('form-1099-business:'))
    ? currentForm1099 : undefined;
  const formFiles = formMatch ? intake.documentReceipts?.filter(file => file.kind === 'support' && file.part === 'whole'
    && file.owner === (spouseStep ? 'spouse' : 'primary') && sameSource(file.source, {
      type: 'form1099', id: formMatch.id, record: '1099', ...(spouseStep && joint?.spouseId ? { personId: joint.spouseId } : {}),
    })) ?? [] : [];
  const currentFormFiles = formFiles.filter(file => state.documents?.safety?.some(status => status.current
    && status.versionId === file.versionId && status.documentId === file.receipt.documentId && status.sha256 === file.receipt.sha256
    && status.sizeBytes === file.receipt.sizeBytes));
  const currentFormFile = currentFormFiles.length === 1 ? currentFormFiles[0] : formFiles.length === 1 ? formFiles[0] : undefined;
  const workspace = step === 'documents' || step === 'review';
  const openingPhotoMotion = step === 'filing' && !spouseEditor && !state.dirty
    && (pristine || !questionsOnly && intake.revision === 0 && intake.answers.filingStatus === null
      && intake.answers.residenceState === null && intake.answers.dependentCount === null && !intake.answers.guided);
  const localHouseholdEdit = step === 'household-confirmation'
    && householdEdit?.taxFilingCaseId === intake.taxFilingCaseId && householdEdit.revision === intake.revision;
  const pickerBlocked = blocked || state.busy || state.dirty || countEdited || localHouseholdEdit || sourcePending || Boolean(activeQuestionUpload);
  function stepPickerLabel(item: IntakePresentationGroup) {
    const spouse = item.step.startsWith('spouse-');
    const [base, rawIndex] = item.step.replace(/^spouse-/, '').split(':');
    const rowIndex = Number(rawIndex ?? 0);
    const income = getGuidedIncome(intake.answers, spouse ? 'spouse' : 'primary');
    const named = (label: string, name?: string | null) => name?.trim() ? `${label} · ${name}` : label;
    const numbered = (label: string) => label.replace('{number}', String(rowIndex + 1));
    const forPerson = (label: string) => spouse && !spouseEditor ? `${copy.joint.spouseIncome} · ${label}` : label;
    if (item.step === 'household-confirmation') return copy.householdConfirmation.heading.replace('{year}', String(intake.taxYear));
    if (item.key === 'filing') return copy.sections.filing;
    if (item.key === 'dependents') return copy.sections.household;
    if (item.key === 'income-overview') return copy.sections.income;
    if (questionsOnly && item.key.startsWith('dependent:')) return named(numbered(copy.dependentNumber), intake.answers.guided?.dependents?.[rowIndex]?.name);
    if (questionsOnly && /^(spouse-)?business:/.test(item.key)) return forPerson(named(numbered(copy.businessNumber), income.businesses?.[rowIndex]?.name));
    if (questionsOnly && /^(spouse-)?form-1099:/.test(item.key)) return forPerson(numbered(copy.form1099Number));
    if (base === 'employer-name') return forPerson(named(numbered(copy.employerNumber), income.employers?.[rowIndex]?.name));
    return questionLabel(item.step);
  }
  function completedPickerStep(item: IntakePresentationGroup, position: number) {
    return position < index && item.step !== 'documents' && item.step !== 'review'
      && item.steps.every(field => questionAnswered(field, intake.answers));
  }
  const questionHeading = <header className='guided-intake-heading'>
    <div className='guided-intake-progress'>
      {!spouseEditor && <ol className='guided-intake-sections' aria-label={copy.sectionsLabel}>
      {(earlyDocuments ? [['filing', copy.sections.filing], ['household', copy.sections.household], ['income', copy.sections.income],
        ['followups', copy.sections.followups], ['review', copy.sections.review]] : Object.entries(copy.sections).filter(([key]) => key !== 'followups')).map(([key, label]) => <li key={key} aria-current={key === section ? 'step' : undefined}>{label}</li>)}
      </ol>}
      {!spouseDocumentsOnly && <Dialog open={stepPickerOpen} onOpenChange={setStepPickerOpen}>
        <DialogTrigger asChild><Button type='button' variant='secondary' data-guided-step-picker-trigger disabled={pickerBlocked}>
          {copy.steps} <ChevronDown size={16} aria-hidden='true' />
        </Button></DialogTrigger>
        {stepPickerHost && <DialogContent container={stepPickerHost} data-guided-step-picker aria-describedby={undefined}
          onCloseAutoFocus={event => {
            if (!pickerSelected.current) return;
            pickerSelected.current = false;
            event.preventDefault();
            heading.current?.focus({ preventScroll: true });
          }}>
          <div className='flex items-center justify-between gap-3'>
            <DialogTitle className='text-lg font-semibold'>{copy.sectionsLabel}</DialogTitle>
            <DialogClose asChild><Button type='button' variant='secondary' data-guided-step-picker-close>{labels.Documents.close}</Button></DialogClose>
          </div>
          <ol className='guided-intake-picker-list'>
            {groups.map((item, position) => {
              const complete = completedPickerStep(item, position);
              return <li key={item.key}>
                <Button type='button' variant='secondary' data-guided-step-picker-item={item.step}
                  aria-current={position === index ? 'step' : undefined} disabled={pickerBlocked || !complete}
                  onClick={() => {
                    if (pickerBlocked || !complete) return;
                    pickerSelected.current = true;
                    setStepPickerOpen(false);
                    move(item.step);
                    setReturnAfterEdit(step);
                  }}>
                  <span>{stepPickerLabel(item)}</span>{complete && <Check size={18} aria-hidden='true' />}
                </Button>
              </li>;
            })}
          </ol>
        </DialogContent>}
      </Dialog>}
    </div>
    <h2 id='guided-intake-question' ref={heading} tabIndex={-1}>{title}</h2>
    {spouseStep && !spouseEditor && <p className='account-status'>{copy.joint.spouseIncome}{joint?.spouseName ? ` · ${joint.spouseName}` : ''}</p>}
    {sourceLabel && sourceLabel !== title && !(earlyDocuments && group.key.includes('business:'))
      && <p className='account-status'>{sourceLabel}</p>}
    {formFiles.length > 0 && <p className='account-status wrap-anywhere' data-guided-form-receipt>
      {labels.Review.received}{currentFormFile?.caption ? ` · ${currentFormFile.caption}` : ''}</p>}
  </header>;
  return <IntakeDisclosureGroup as='section' className='guided-intake' data-guided-grouped={questionsOnly || undefined} data-guided-intake-step={step} data-guided-workspace={workspace || undefined} data-questionnaire-mode={questionnaireMode} aria-busy={state.busy}>
    <div className='guided-intake-meta flex flex-wrap items-center justify-between gap-2'>
      <div className='contents' ref={setStepPickerHost} />
      <div className='guided-intake-case-meta'>
        <span>{questionsOnly ? labels.Questions.case : copy.practice} · {labels.fields.taxYear} {intake.taxYear}</span>
        <span data-guided-save-status role='status'>
          {state.saveState === 'saving' ? labels.saving
            : state.dirty || countEdited ? labels.unsaved
            : !pristine && (state.saveState === 'saved' || state.saveState === 'idle' && intake.revision > 0) ? labels.saved : ''}
        </span>
      </div>
      {questionsOnly && !spouseEditor && !workspace && !pristine && <Button type='button' variant='secondary' data-guided-summary
        aria-label={labels.Questions.reviewContinue}
        disabled={blocked || state.dirty || countEdited || localHouseholdEdit} onClick={() => move('review')}>
        <span className='guided-intake-summary-full'>{labels.Questions.reviewContinue}</span>
        <span className='guided-intake-summary-short'>{copy.sections.review}</span>
      </Button>}
      {questionsOnly && !initialFilingChoice && Boolean(intake.answers.filingStatus && intake.answers.residenceState)
        && (guidedQuestionnaireVersion(intake.answers.guided) === 1
        || reviewClient?.upgradeConfiguredVersions && intake.answers.filingStatus === 'marriedFilingJointly'
          && guidedQuestionnaireVersion(intake.answers.guided) < 3) && <IntakeDisclosure className='basis-full guided-intake-notes' data-guided-upgrade>
        <summary><span>{labels.Questions.updateAvailable}</span><IntakeDisclosureAction locale={locale} /></summary>
        <p className='account-status'>{labels.Questions.updateHint}</p>
        <Button type='button' variant='secondary' data-guided-upgrade-action
          disabled={state.busy || conflict || !uncertain && (state.dirty || countEdited)}
          onClick={() => void upgradeQuestions()}>{uncertain ? labels.retry : labels.Questions.updateAction}</Button>
        {state.error && <p className='account-status' data-tone='error' role='alert'>{error}</p>}
      </IntakeDisclosure>}
    </div>
    <div className='guided-intake-scene' data-documents={step === 'documents' || step === 'review' || undefined}>
      <IntakeChapterArtwork section={section === 'followups' ? 'income' : section} openingAutoPlay={openingPhotoMotion} />
      <div className='guided-intake-card'>
        <span className='guided-intake-glass support-glass support-glass-reading' aria-hidden='true' />
        {navigating && !workspace && <div data-intake-progress className='absolute inset-0 z-10 grid place-items-center rounded-[inherit] bg-background/90'>
          <IntakeProgress label={labels.saving} />
        </div>}
        {step !== 'review' && questionHeading}
        {step === 'review' && questionsOnly && !reviewClient ? <IntakeQuestionsReview intake={intake} locale={locale}
          collectionAvailable={Boolean(documents)}
          heading={questionHeading} disabled={blocked || state.dirty} onEdit={editFromReview} onDocuments={() => move('documents')} />
          : step === 'review' && reviewClient ? <IntakeReviewStep client={reviewClient} intake={intake}
          submissionMode={questionsOnly} documentSnapshot={state.documents}
          heading={questionHeading}
          viewerUserId={state.viewerUserId!} locale={locale} onEdit={() => move('filing')}
          onDocuments={() => move('documents')} practiceChecks={practiceChecks} /> : step === 'documents' ? <>
          <div className='guided-intake-content' data-intake-scroll role='region' aria-labelledby='guided-intake-question'>
          {!spouseEditor && (intake.answers.filingStatus === 'marriedFilingJointly' || intake.answers.filingStatus === 'headOfHousehold' || dependentChoice(answers) !== 'no'
            || guided.business === 'unsure' || guided.has1099Forms && guided.has1099Forms !== 'no') && <IntakeDisclosure className='guided-intake-notes' data-guided-review-notes>
          <summary><span>{labels.Review.questions}</span><IntakeDisclosureAction locale={locale} /></summary>
          {intake.answers.filingStatus === 'marriedFilingJointly' && <p className='account-status'>{copy.joint.reviewNotice}</p>}
          {intake.answers.filingStatus === 'headOfHousehold' && <p className='account-status'>{copy.statusReview}</p>}
          {dependentChoice(answers) !== 'no' && (guided.hasDependents === 'unsure' || guided.dependents?.length)
            ? <p className='account-status' data-guided-dependent-review='tax-team-review'>
              {guided.hasDependents === 'unsure' ? copy.dependentsUnsure : copy.dependentReview}
            </p> : null}
          {guided.business === 'unsure' && <p className='account-status' data-guided-business-review='tax-team-review'>{copy.businessUnsure}</p>}
          {guided.has1099Forms && guided.has1099Forms !== 'no'
            && <p className='account-status' data-guided-1099-review='tax-team-review'>
              {guided.has1099Forms === 'unsure' ? copy.forms1099Unsure : copy.forms1099Review}
            </p>}
          </IntakeDisclosure>}
          {!spouseEditor && <Button type='button' variant='secondary' data-guided-edit onClick={() => move('filing')}>{copy.edit}</Button>}
          {documents ?? (questionsOnly ? <IntakeQuestionsDocuments intake={intake} locale={locale} /> : null)}
          </div>
          {!spouseEditor && (questionsOnly || reviewClient) && <footer className='guided-intake-actions'>
            <Button type='button' variant='secondary' disabled={blocked} onClick={() => move(documentReturnStep() ?? steps[index - 1])}>{copy.back}</Button>
            <Button type='button' data-guided-review disabled={state.busy || conflict || state.dirty
              || uncertain && state.pendingOperation !== 'upgrade'}
              onClick={() => void continueDocuments()}>{earlyDocuments ? copy.continue : questionsOnly && !reviewClient ? labels.Questions.reviewContinue : copy.reviewContinue}</Button>
            {state.error && <p className='account-status basis-full' role='alert' data-tone='error'>{error}</p>}
          </footer>}
        </> : <form data-intake-activity onSubmit={continueStep} noValidate>
          <div className='guided-intake-question-body' data-intake-scroll role='region' aria-labelledby='guided-intake-question'>
          {baseStep === 'wages' && canUseW2Name && <details className='guided-intake-notes'>
            <summary className='min-h-11 cursor-pointer py-3'>{labels.Documents.w2HelpToggle}</summary>
            <p>{labels.Documents.w2Help}</p>
          </details>}
          {step === 'business' && <p className='account-status'>{copy.businessHint}</p>}
          {baseStep === 'business-income-records' && <p className='account-status'>{copy.incomeRecordsHint}</p>}
          {baseStep === 'business-expense-records' && <p className='account-status'>{copy.expenseRecordsHint}</p>}
          {!questionsOnly && dependentHint && <p id='guided-dependent-hint' className='account-status'>{dependentHint}</p>}
          {!questionsOnly && form1099Hint && <p id='guided-1099-hint' className='account-status'>{form1099Hint}</p>}
          {baseStep === 'joint-upload-choice' && <p className='account-status'>{copy.joint.permissionHint}</p>}
          {baseStep === 'joint-upload-choice' && joint?.uploadChoice === 'spouse'
            && <p className='account-status'>{copy.joint.selfUploadPending}</p>}
          <fieldset disabled={blocked} aria-labelledby='guided-intake-question'
            aria-describedby={[!questionsOnly && dependentHint && 'guided-dependent-hint', !questionsOnly && form1099Hint && 'guided-1099-hint', error && (!questionsOnly || !invalid) && 'guided-intake-error'].filter(Boolean).join(' ') || undefined}>
            {questionsOnly && group.steps.some(fileProvidesPrintedDetails) && <Button type='button' variant='secondary'
              onClick={() => move('documents')}>{labels.Questions.documentsTitle}</Button>}
            {questionsOnly ? visibleQuestionSteps.filter(fieldStep => !fileProvidesPrintedDetails(fieldStep)
              && (!earlyDocuments || !['dependent-count', 'employer-count', 'business-count', 'forms-1099-count'].includes(fieldStep.replace(/^spouse-/, '')))).map(fieldStep => {
              const received = receivedRecord(fieldStep, answers);
              if (received) return <p key={fieldStep} id={`${questionLabelId(fieldStep)}-upload`} tabIndex={-1}
                className='account-status' data-guided-record-received={fieldStep}>
                {received === 'income' ? labels.Review.businessIncome : labels.Review.businessExpenses} · {labels.Review.received}
              </p>;
              const hint = fieldHint(fieldStep);
              const supportHint = earlyDocuments && fieldStep.startsWith('dependent-filer-support:')
                && group.steps.find(item => item.startsWith('dependent-self-support:'));
              return <fieldset key={fieldStep} className='guided-intake-group-field'
                data-guided-question={fieldStep} aria-labelledby={questionLabelId(fieldStep)}
                aria-invalid={invalid && invalidField === fieldStep || undefined}
                aria-describedby={[hint && `${questionLabelId(fieldStep)}-hint`,
                  supportHint && `${questionLabelId(supportHint)}-hint`,
                  invalid && invalidField === fieldStep && 'guided-intake-error'].filter(Boolean).join(' ') || undefined}>
                <legend id={questionLabelId(fieldStep)}>{questionLabel(fieldStep)}</legend>
                {fieldStep === 'qualifying-person' && namedHousehold.length > 0 && <ul aria-label={copy.sections.household}
                  className='flex list-disc flex-wrap gap-x-4 gap-y-1 ps-5'>
                  {namedHousehold.map(row => <li key={row.id}>{row.name}</li>)}
                </ul>}
                {hint && <p id={`${questionLabelId(fieldStep)}-hint`} className='account-status'>{hint}</p>}
                {renderQuestionField(fieldStep)}
                {renderSourceActions(fieldStep)}
                {invalid && invalidField === fieldStep && error && <p id='guided-intake-error' className='account-status' data-tone='error' role='alert'>{error}</p>}
              </fieldset>;
            }) : renderQuestionField(step)}
          </fieldset>
          {error && (!questionsOnly || !invalid || earlyDocuments && Boolean(invalidField?.includes('count')) && invalidField !== 'dependent-count') && <p id='guided-intake-error' className='account-status' data-tone='error' role='alert'>{error}</p>}
          </div>
          <div className='account-action-row'>
            {index > 0 && <Button variant='secondary' disabled={blocked}
              onClick={event => void previousStep(event.currentTarget.form)}>{copy.back}</Button>}
            {state.saveState === 'error' && state.dirty && <Button type='button' variant='secondary'
              onClick={() => void current.save()}>{labels.retry}</Button>}
            {conflict ? <Button onClick={() => {
              if (window.confirm(labels.leaveWarning)) void current.reload();
            }}>{labels.reload}</Button> : <Button type='submit' data-guided-continue disabled={navigating}>
              {uncertain || sourcePending ? labels.retry : returnAfterEdit === 'review' ? copy.saveReview
                : returnAfterEdit ? copy.saveReturn : spouseEditor && index === steps.length - 1 ? labels.save : copy.continue}
            </Button>}
          </div>
        </form>}
        {activeQuestionUpload && renderQuestionDocuments?.(activeQuestionUpload, closeQuestionUpload)}
      </div>
    </div>
  </IntakeDisclosureGroup>;
}
