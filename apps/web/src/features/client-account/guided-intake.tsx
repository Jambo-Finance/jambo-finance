'use client';

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import { IntakeChapterArtwork } from './intake-chapter-artwork';
import { IntakeProgress } from './page-skeletons';
import { IntakeDisclosure, IntakeDisclosureAction, IntakeDisclosureGroup } from './intake-disclosures';
import { useClientAccount } from './context';
import type { GuidedBusiness, GuidedDependent, GuidedForm1099, GuidedIntakeAnswers, GuidedJointAnswers, IntakeAnswers } from './intake-contracts';
import type { IntakeSnapshot } from './intake-controller';
import { residenceStates } from './residence-states';
import { guidedQuestionnaireVersion, intakeFilingStatuses, isPristineQuestionsIntake } from './intake-contracts';
import { answered, businessPayment, choice, count, dependentChoice, filing, form1099Purpose, form1099Type, getGuidedIncome,
  intakeSteps, jointFiling, jointUploadChoice, person, relationship, sourceCount, type BaseStep, type JointStep, type Step } from './intake-flow-model';
import { IntakeQuestionsDocuments, IntakeQuestionsReview, IntakeReviewStep } from './intake-review';
import type { IntakeReviewClient } from './intake-client';

function ChoiceField<T extends string>({ name, value, options, labels, onChange }: {
  name: string;
  value: T | undefined;
  options: readonly T[];
  labels: Readonly<Record<T, string>>;
  onChange: (value: T) => void;
}) {
  return <div className='guided-intake-choices'>
    {options.map(option => <label key={option}>
      <input type='radio' name={name} value={option} checked={value === option} onChange={() => onChange(option)} />
      {labels[option]}
    </label>)}
  </div>;
}

export function GuidedIntake({ state, documents, reviewClient, practiceChecks, questionnaireMode }: {
  state: IntakeSnapshot & { answers: IntakeAnswers; intake: NonNullable<IntakeSnapshot['intake']> };
  documents?: ReactNode;
  questionnaireMode?: 'questions-only';
  reviewClient?: IntakeReviewClient;
  practiceChecks?: { complete(signal: AbortSignal): Promise<void> };
}) {
  const { controller, intakeLabels: labels, locale } = useClientAccount();
  const copy = labels.guided;
  const questionsOnly = questionnaireMode === 'questions-only';
  const { answers, intake } = state;
  const pristine = questionsOnly && isPristineQuestionsIntake(intake);
  const initialFilingChoice = questionsOnly && (pristine || !intake.answers.guided);
  const [selectedStep, setSelectedStep] = useState<Step | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [countEditStep, setCountEditStep] = useState<Step | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const current = controller.intake;
  const steps = intakeSteps(answers, intake.taxYear);
  const step = selectedStep && steps.includes(selectedStep)
    ? selectedStep : steps.find(item => !answered(item, intake.answers)) ?? 'documents';
  const errorStep = step.startsWith('spouse-') ? step.slice(7) : step;
  const index = steps.indexOf(step);
  const countEdited = countEditStep === step;
  const uncertain = state.saveState === 'unconfirmed';
  const conflict = state.saveState === 'conflict';
  const blocked = state.busy || uncertain || conflict;
  const error = invalid ? errorStep === 'dependent-count' ? copy.dependentCountRange
    : errorStep.startsWith('dependent-birth-date:') ? copy.dependentDateRequired
    : errorStep.startsWith('dependent-months:') ? copy.dependentMonthsRequired
    : errorStep === 'employer-count' || errorStep === 'business-count' || errorStep === 'forms-1099-count' ? copy.countRange : copy.answerRequired
    : conflict ? labels.conflict : uncertain ? labels.saveUnconfirmed
    : state.error === 'INVALID_REQUEST' ? labels.invalidAnswers : state.error ? labels.unavailable : null;
  const section = step === 'review' ? 'review' : step === 'filing' ? 'filing' : step === 'residence' || step === 'wages'
    || step.startsWith('employer') || step.startsWith('business') || step.startsWith('form') || step.startsWith('spouse-') ? 'income'
    : step === 'documents' ? 'documents' : 'household';

  useEffect(() => heading.current?.focus({ preventScroll: true }), [step]);

  function move(next: Step) {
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

  function edit(patch: Partial<IntakeAnswers>) {
    setInvalid(false);
    if (spouseStep && patch.guided && rootGuided.joint) {
      const spouseIncome = { ...patch.guided };
      delete spouseIncome.questionnaireVersion;
      current.edit({ guided: { ...rootGuided, joint: { ...rootGuided.joint, spouseIncome } } });
      return;
    }
    current.edit(patch);
  }

  function prepareCount(form: HTMLFormElement): boolean {
    if (baseStep === 'dependent-count' || baseStep === 'employer-count' || baseStep === 'business-count' || baseStep === 'forms-1099-count') {
      const input = form.elements.namedItem(baseStep === 'dependent-count' ? 'dependentCount' : 'sourceCount') as HTMLInputElement | null;
      const parsed = (baseStep === 'dependent-count' ? count : sourceCount).safeParse(input?.valueAsNumber);
      if (!parsed.success) {
        setInvalid(true);
        input?.focus();
        return false;
      }
      const next = { ...guided };
      if (baseStep === 'dependent-count') {
        next.dependents = Array.from({ length: parsed.data }, (_, index) =>
          guided.dependents?.[index] ?? { id: crypto.randomUUID(), name: '' });
      } else if (baseStep === 'forms-1099-count') {
        next.forms1099 = Array.from({ length: parsed.data }, (_, index) =>
          guided.forms1099?.[index] ?? { id: crypto.randomUUID() });
      } else if (baseStep === 'employer-count') {
        next.employers = Array.from({ length: parsed.data }, (_, index) =>
          guided.employers?.[index] ?? { id: crypto.randomUUID(), name: '' });
      } else {
        next.businesses = Array.from({ length: parsed.data }, (_, index) => guided.businesses?.[index]
          ?? (index === 0 ? { id: crypto.randomUUID(), name: '', activity: guided.businessActivity,
            payment: guided.businessPayment, has1099: guided.business1099, incomeRecords: guided.businessIncomeRecords,
            hasExpenses: guided.businessExpenses, expenseRecords: guided.businessExpenseRecords }
            : { id: crypto.randomUUID(), name: '' }));
      }
      edit({ guided: next, ...(baseStep === 'dependent-count' ? { dependentCount: parsed.data } : {}) });
    }
    return true;
  }

  async function continueStep(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (conflict || state.busy) return;
    if (!uncertain && !prepareCount(event.currentTarget)) return;
    const latestAnswers = current.getSnapshot().answers ?? answers;
    const basicFilingChoice = step === 'filing' && initialFilingChoice
      && latestAnswers.filingStatus !== null && intakeFilingStatuses.includes(latestAnswers.filingStatus);
    if (!basicFilingChoice && !answered(step, latestAnswers)) {
      setInvalid(true);
      event.currentTarget.querySelector<HTMLElement>('fieldset :is(input,select)')?.focus();
      return;
    }
    if (uncertain) await current.retrySave();
    else if (current.getSnapshot().dirty) await current.save();

    const saved = current.getSnapshot();
    if (saved.phase !== 'editing' || saved.viewerUserId !== state.viewerUserId
      || saved.intake?.taxFilingCaseId !== intake.taxFilingCaseId || saved.dirty || saved.busy
      || saved.saveState !== 'saved' && saved.saveState !== 'idle') return;
    if (questionsOnly && saved.intake.questionnaireMode !== 'questions-only') return;
    const applicable = intakeSteps(saved.intake.answers, saved.intake.taxYear);
    const next = applicable[applicable.indexOf(step) + 1];
    if (next) move(next);
  }

  async function saveDraft(form: HTMLFormElement | null) {
    if (state.busy || conflict || !form) return;
    if (!uncertain && !prepareCount(form)) return;
    setSelectedStep(step);
    if (uncertain) await current.retrySave();
    else if (current.getSnapshot().dirty) await current.save();
    const saved = current.getSnapshot();
    if (!saved.dirty && !saved.busy && ['saved', 'idle'].includes(saved.saveState)) setCountEditStep(null);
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
  const currentDependent = guided.dependents?.[sourceIndex];
  const currentForm1099 = guided.forms1099?.[sourceIndex];
  const joint = rootGuided.joint;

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
        autoComplete='off' aria-labelledby='guided-intake-question' value={joint?.spouseName ?? ''}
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
      field = <div className='account-intake-field'><select id='intake-spouse-state' aria-labelledby='guided-intake-question'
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
      field = <ChoiceField name='dependents' value={dependentChoice(answers)} options={choice.options}
        labels={copy.choices} onChange={value => edit({ guided: { ...guided, hasDependents: value },
          dependentCount: value === 'no' ? 0 : value === 'yes'
            ? guided.dependents?.length ?? (answers.dependentCount || null) : null })} />;
      break;
    case 'dependent-count':
      field = <div className='account-intake-field'>
        <input key={baseStep} id='intake-dependents' name='dependentCount' type='number' min={1} max={99} step={1} inputMode='numeric'
          aria-labelledby='guided-intake-question' defaultValue={answers.dependentCount ?? ''}
          onChange={() => { setInvalid(false); if (questionsOnly) setCountEditStep(step); }} />
      </div>;
      break;
    case 'dependent-name':
      field = <div className='account-intake-field'>
        <input id='intake-dependent-name' type='text' maxLength={120} autoComplete='off'
          aria-labelledby='guided-intake-question' value={currentDependent?.name ?? ''}
          onChange={event => editDependent({ name: event.target.value })} />
      </div>;
      break;
    case 'dependent-relationship':
      field = <div className='account-intake-field'>
        <select id='intake-dependent-relationship' aria-labelledby='guided-intake-question' value={currentDependent?.relationship ?? ''}
          onChange={event => editDependent({ relationship: event.target.value as GuidedDependent['relationship'] || undefined })}>
          <option value=''>{copy.choose}</option>
          {relationship.options.map(option => <option key={option} value={option}>{copy.dependentRelationships[option]}</option>)}
        </select>
      </div>;
      break;
    case 'dependent-birth-date': {
      const unsure = currentDependent?.birthDate === 'unsure';
      field = <div className='account-intake-field'>
        <input id='intake-dependent-birth-date' type='date' min='0001-01-01' max={`${intake.taxYear}-12-31`}
          aria-labelledby='guided-intake-question' value={unsure ? '' : currentDependent?.birthDate ?? ''} disabled={unsure}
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
          aria-labelledby='guided-intake-question' value={unsure ? '' : currentDependent?.monthsAtHome ?? ''} disabled={unsure}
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
        <select id='intake-residence-state' aria-labelledby='guided-intake-question' value={answers.residenceState ?? ''}
          onChange={event => edit({ residenceState: event.target.value || null })}>
          <option value=''>{copy.choose}</option>
          {residenceStates.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
        </select>
      </div>;
      break;
    case 'wages':
      field = <ChoiceField name='wages' value={guided.wages} options={choice.options}
        labels={copy.choices} onChange={value => {
          const next = { ...guided, wages: value };
          if (value !== 'yes' && !spouseStep) delete next.employers;
          edit({ guided: next });
        }} />;
      break;
    case 'employer-count':
    case 'business-count':
    case 'forms-1099-count': {
      const employers = baseStep === 'employer-count';
      const forms1099 = baseStep === 'forms-1099-count';
      field = <div className='account-intake-field'>
        <input key={baseStep} name='sourceCount' id={forms1099 ? 'intake-1099-count' : employers ? 'intake-employer-count' : 'intake-business-count'} type='number' min={1} max={20}
          step={1} inputMode='numeric' aria-labelledby='guided-intake-question'
          defaultValue={(forms1099 ? guided.forms1099 : employers ? guided.employers : guided.businesses)?.length ?? ''}
          onChange={() => { setInvalid(false); if (questionsOnly) setCountEditStep(step); }} />
      </div>;
      break;
    }
    case 'employer-name':
    case 'business-name': {
      const employer = baseStep === 'employer-name';
      field = <div className='account-intake-field'>
        <input id={employer ? 'intake-employer-name' : 'intake-business-name'} type='text' maxLength={120}
          aria-labelledby='guided-intake-question' value={(employer ? guided.employers?.[sourceIndex] : currentBusiness)?.name ?? ''}
          onChange={event => {
            if (employer) edit({ guided: { ...guided, employers: guided.employers?.map((row, index) =>
              index === sourceIndex ? { ...row, name: event.target.value } : row) } });
            else editBusiness({ name: event.target.value });
          }} />
      </div>;
      break;
    }
    case 'business':
      field = <ChoiceField name='business' value={guided.business} options={choice.options}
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
          aria-labelledby='guided-intake-question' value={currentBusiness?.activity ?? ''}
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
      field = <ChoiceField name='forms1099' value={guided.has1099Forms} options={choice.options}
        labels={copy.choices} onChange={value => edit({ guided: { ...guided, has1099Forms: value } })} />;
      break;
    case 'form-1099-type':
      field = <div className='account-intake-field'>
        <select id='intake-1099-type' aria-labelledby='guided-intake-question' value={currentForm1099?.type ?? ''}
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
          aria-labelledby='guided-intake-question' value={currentForm1099?.payer ?? ''}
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
        <select id='intake-1099-business' aria-labelledby='guided-intake-question'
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
        <select id='intake-1099-purpose' aria-labelledby='guided-intake-question' value={currentForm1099?.purpose ?? ''}
          onChange={event => editForm1099({ purpose: event.target.value as GuidedForm1099['purpose'] || undefined })}>
          <option value=''>{copy.choose}</option>
          {form1099Purpose.options.map(option => <option key={option} value={option}>{copy.form1099Purposes[option]}</option>)}
        </select>
      </div>;
      break;
  }

  const title = (questionsOnly && step === 'documents' ? labels.Questions.documentsTitle
    : questionsOnly && step === 'review' ? reviewClient ? labels.Submission.reviewTitle : labels.Questions.reviewTitle
      : step === 'home-costs' && guided.qualifyingPerson === 'parent' ? copy.parentHome
        : spouseStep && baseStep in copy.spouseQuestions ? copy.spouseQuestions[baseStep as keyof typeof copy.spouseQuestions]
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
  const workspace = step === 'documents' || step === 'review';
  const questionHeading = <header className='guided-intake-heading'>
    <ol className='guided-intake-sections' aria-label={copy.sectionsLabel}>
      {Object.entries(copy.sections).map(([key, label]) => <li key={key} aria-current={key === section ? 'step' : undefined}>{label}</li>)}
    </ol>
    <h2 id='guided-intake-question' ref={heading} tabIndex={-1}>{title}</h2>
    {spouseStep && <p className='account-status'>{copy.joint.spouseIncome}{joint?.spouseName ? ` · ${joint.spouseName}` : ''}</p>}
    {sourceLabel && <p className='account-status'>{sourceLabel}</p>}
  </header>;
  return <IntakeDisclosureGroup as='section' className='guided-intake' data-guided-intake-step={step} data-guided-workspace={workspace || undefined} data-questionnaire-mode={questionnaireMode} aria-busy={state.busy}>
    <div className='guided-intake-meta flex flex-wrap items-center justify-between gap-2'>
      <div className='guided-intake-case-meta'>
        <span>{questionsOnly ? labels.Questions.case : copy.practice} · {labels.fields.taxYear} {intake.taxYear}</span>
        <span data-guided-save-status role='status'>
          {state.saveState === 'saving' ? labels.saving
            : !pristine && !state.dirty && (state.saveState === 'saved' || state.saveState === 'idle' && intake.revision > 0) ? labels.saved : ''}
        </span>
      </div>
      {questionsOnly && !workspace && !pristine && <Button type='button' variant='secondary' data-guided-summary
        aria-label={labels.Questions.reviewContinue}
        disabled={blocked || state.dirty || countEdited} onClick={() => move('review')}>
        <span className='guided-intake-summary-full'>{labels.Questions.reviewContinue}</span>
        <span className='guided-intake-summary-short'>{copy.sections.review}</span>
      </Button>}
      {questionsOnly && (guidedQuestionnaireVersion(intake.answers.guided) === 1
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
      <IntakeChapterArtwork section={section} />
      <div className='guided-intake-card'>
        <span className='guided-intake-glass support-glass support-glass-reading' aria-hidden='true' />
        {state.busy && !workspace && <div data-intake-progress className='absolute inset-0 z-10 grid place-items-center rounded-[inherit] bg-background/90'>
          <IntakeProgress label={labels.saving} />
        </div>}
        {step !== 'review' && questionHeading}
        {step === 'review' && questionsOnly && !reviewClient ? <IntakeQuestionsReview intake={intake} locale={locale}
          collectionAvailable={Boolean(documents)}
          heading={questionHeading} disabled={blocked || state.dirty} onEdit={move} onDocuments={() => move('documents')} />
          : step === 'review' && reviewClient ? <IntakeReviewStep client={reviewClient} intake={intake}
          submissionMode={questionsOnly}
          heading={questionHeading}
          viewerUserId={state.viewerUserId!} locale={locale} onEdit={() => move('filing')}
          onDocuments={() => move('documents')} practiceChecks={practiceChecks} /> : step === 'documents' ? <>
          <div className='guided-intake-content' data-intake-scroll role='region' aria-labelledby='guided-intake-question'>
          {(intake.answers.filingStatus === 'marriedFilingJointly' || intake.answers.filingStatus === 'headOfHousehold' || dependentChoice(answers) !== 'no'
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
          <Button type='button' variant='secondary' data-guided-edit onClick={() => move('filing')}>{copy.edit}</Button>
          {documents ?? (questionsOnly ? <IntakeQuestionsDocuments intake={intake} locale={locale} /> : null)}
          </div>
          {(questionsOnly || reviewClient) && <footer className='guided-intake-actions'>
            <Button type='button' variant='secondary' disabled={blocked} onClick={() => move(steps[index - 1])}>{copy.back}</Button>
            <Button type='button' data-guided-review disabled={state.busy || conflict || state.dirty
              || uncertain && state.pendingOperation !== 'upgrade'}
              onClick={() => move('review')}>{questionsOnly && !reviewClient ? labels.Questions.reviewContinue : copy.reviewContinue}</Button>
            {state.error && <p className='account-status basis-full' role='alert' data-tone='error'>{error}</p>}
          </footer>}
        </> : <form data-intake-activity onSubmit={continueStep} noValidate>
          {step === 'business' && <p className='account-status'>{copy.businessHint}</p>}
          {baseStep === 'business-income-records' && <p className='account-status'>{copy.incomeRecordsHint}</p>}
          {baseStep === 'business-expense-records' && <p className='account-status'>{copy.expenseRecordsHint}</p>}
          {dependentHint && <p id='guided-dependent-hint' className='account-status'>{dependentHint}</p>}
          {form1099Hint && <p id='guided-1099-hint' className='account-status'>{form1099Hint}</p>}
          {baseStep === 'joint-upload-choice' && <p className='account-status'>{copy.joint.permissionHint}</p>}
          {baseStep === 'joint-upload-choice' && joint?.uploadChoice === 'spouse'
            && <p className='account-status'>{copy.joint.selfUploadPending}</p>}
          <fieldset disabled={blocked} aria-labelledby='guided-intake-question'
            aria-describedby={[dependentHint && 'guided-dependent-hint', form1099Hint && 'guided-1099-hint', error && 'guided-intake-error'].filter(Boolean).join(' ') || undefined}>
            {field}
          </fieldset>
          {error && <p id='guided-intake-error' className='account-status' data-tone='error' role='alert'>{error}</p>}
          <div className='account-action-row'>
            {index > 0 && <Button variant='secondary' disabled={blocked} onClick={() => move(steps[index - 1])}>{copy.back}</Button>}
            {questionsOnly && !conflict && <Button type='button' variant='secondary' data-guided-save
              disabled={state.busy || !uncertain && !state.dirty && !countEdited}
              onClick={event => void saveDraft(event.currentTarget.form)}>{uncertain ? labels.retry : labels.save}</Button>}
            {conflict ? <Button onClick={() => {
              if (window.confirm(labels.leaveWarning)) void current.reload();
            }}>{labels.reload}</Button> : <Button type='submit' data-guided-continue disabled={state.busy}>
              {uncertain ? labels.retry : copy.continue}
            </Button>}
          </div>
        </form>}
      </div>
    </div>
  </IntakeDisclosureGroup>;
}
