'use client';

import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, FileText, House, MessageSquare, Pencil, RefreshCw, Wallet } from 'lucide-react';
import { Button } from '@/components/controls/button';
import { IntakeRequestError, type IntakeReviewClient } from './intake-client';
import { orderSubmittedFiles } from './intake-contracts';
import type {
  GuidedDocumentReceipt, GuidedDocumentSource, IntakeDocumentSnapshot, IntakeRecord, IntakeReview,
  IntakeReviewConfirmation, IntakeReviewRequirement, IntakeReviewSendInput,
} from './intake-contracts';
import { answered, getGuidedPersonAnswers, intakeSteps, orderDependentDetails, type Step } from './intake-flow-model';
import { getGuidedDocumentRequirements, getIntakeReviewFileChoices, getStaffReadPrinted1099Choices,
  matchesStaffReadPrinted1099File } from './intake-review-model';
import { IntakeDisclosure, IntakeDisclosureAction, IntakeDisclosureGroup } from './intake-disclosures';
import { intakeLabels } from './labels';
import { residenceStates } from './residence-states';
import './intake-summary.css';

function documentPartLabel(part: GuidedDocumentReceipt['part'], locale: 'en' | 'sw'): string {
  const labels = intakeLabels[locale];
  return part === 'whole' ? labels.Review.fileParts.whole : labels.Documents.pageNumber.replace('{number}', part.slice(5));
}

function reviewFilePartLabel(file: GuidedDocumentReceipt, siblings: readonly GuidedDocumentReceipt[], locale: 'en' | 'sw') {
  if (file.kind !== 'w2') return documentPartLabel(file.part, locale);
  const documents = intakeLabels[locale].Documents;
  const multiple = siblings.some(other => other.versionId !== file.versionId && other.kind === 'w2'
    && other.owner === file.owner && other.source?.id === file.source?.id && other.formNumber === file.formNumber && other.part !== file.part);
  if (file.part !== 'whole' || !multiple) return documentPartLabel(file.part, locale);
  return file.contentType === 'application/pdf' ? documents.firstFile : documents.pageNumber.replace('{number}', '1');
}

type SavedAnswerPresentation = {
  requirementTitle: (requirement: Pick<IntakeReviewRequirement, 'source' | 'sourceId' | 'kind'>) => string;
  fileTitle: (file: GuidedDocumentReceipt) => string;
  personName: (id?: string) => string | null | undefined;
  answerSubject: (step: string) => string | null | undefined;
  answerValue: (step: string) => string;
  answerEvidence: (step: string) => { label: string; replacesMissing: boolean } | null;
  answerSteps: Step[]; householdSteps: SavedAnswerStep[]; incomeSteps: Step[];
  householdSummary: string; incomeSummary: string;
  renderAnswerGroup: (steps: readonly SavedAnswerStep[], presentation?: 'summary' | 'document',
    fieldLabels?: SavedAnswerFieldLabels, renderDependentGroup?: (index: number, answers: ReactNode) => ReactNode) => ReactNode;
};
type SavedAnswerFieldLabels = Readonly<{
  fields: Partial<Record<keyof typeof intakeLabels.en.guided.questions, string>>;
  parentHome?: string;
}>;
type SavedAnswerStep = Step | `dependent-custody-release:${number}`;

function savedAnswerPresentation(intake: Pick<IntakeRecord, 'answers' | 'taxYear'>, locale: 'en' | 'sw',
  selectedReview?: IntakeReview, personId?: string): SavedAnswerPresentation {
  const labels = intakeLabels[locale];
  const copy = labels.Review;
  const guidedCopy = labels.guided;
  const answers = intake.answers;
  const guided = answers.guided;
  const spouse = guided?.joint ? savedAnswerPresentation({ ...intake, answers: getGuidedPersonAnswers(answers, 'spouse') },
    locale, selectedReview, guided.joint.spouseId) : null;
  const choice = (value: string | undefined | null) => value && value in guidedCopy.choices
    ? guidedCopy.choices[value as keyof typeof guidedCopy.choices] : copy.notAnswered;
  const formTitle = (id: string) => {
    const index = guided?.forms1099?.findIndex(row => row.id === id) ?? -1;
    const form = guided?.forms1099?.[index];
    const type = form?.type ? guidedCopy.form1099Types[form.type] : copy.form1099;
    if (!form) return type;
    const number = guidedCopy.form1099Number.replace('{number}', String(index + 1));
    const job = businessTitle(guided?.businesses?.findIndex(business => business.id === form.businessId) ?? -1);
    const sender = form.payer?.trim() ? labels.Documents.formSender.replace('{name}', form.payer.trim()) : null;
    return [number, type, job, sender].filter(Boolean).join(' · ');
  };
  function employerTitle(index: number) {
    const employer = guided?.employers?.[index];
    return employer ? employer.name || guidedCopy.employerNumber.replace('{number}', String(index + 1)) : null;
  }
  function businessTitle(index: number) {
    const business = guided?.businesses?.[index];
    return business ? business.name.trim() || guidedCopy.businessNumber.replace('{number}', String(index + 1)) : null;
  }
  const selectedDefinitions = selectedReview ? getGuidedDocumentRequirements(selectedReview.answers) : [];
  const selectedPrintedChoices = selectedReview ? getStaffReadPrinted1099Choices(selectedReview.answers) : [];
  // Only the selected, server-projected package supplies display evidence.
  // Editable draft answers alone do not identify a current received version.
  function selectedSourceFiles(source: GuidedDocumentSource, kind: IntakeReviewRequirement['kind']) {
    if (!selectedReview) return [];
    const definition = selectedDefinitions.find(item => item.kind === kind
      && item.source.type === source.type && item.source.id === source.id && item.source.record === source.record
      && item.source.personId === source.personId);
    const requirement = definition && selectedReview.requirements.find(item => item.id === definition.id
      && item.kind === definition.kind && item.sourceId === definition.sourceId);
    if (!requirement) return [];
    return selectedReview.files.filter(file => requirement.versionIds.includes(file.versionId)
      && file.receipt.versionId === file.versionId && file.receipt.state === 'received'
      && file.kind === 'support' && file.owner === (source.personId ? 'spouse' : 'primary')
      && file.formNumber === 1 && file.part === 'whole'
      && file.source?.type === source.type && file.source.id === source.id
      && file.source.record === source.record && file.source.personId === source.personId);
  }
  function answerEvidence(step: string): { label: string; replacesMissing: boolean } | null {
    if (step.startsWith('spouse-')) return spouse?.answerEvidence(step.slice(7)) ?? null;
    if (!selectedReview) return null;
    const [base, index = '0'] = step.split(':'), row = Number(index);
    const business = guided?.businesses?.[row], form = guided?.forms1099?.[row];
    if (business && (base === 'business-income-records' || base === 'business-expense-records')) {
      const expenses = base === 'business-expense-records';
      const source = { type: 'business', id: business.id, record: expenses ? 'expenses' : 'income', ...(personId ? { personId } : {}) } as const;
      if (selectedSourceFiles(source, expenses ? 'business-expenses' : 'business-income').length > 0) {
        return { label: copy.received, replacesMissing: (expenses ? business.expenseRecords : business.incomeRecords) === undefined };
      }
    }
    if (form && (base === 'form-1099-type' || base === 'form-1099-payer')) {
      const choice = selectedPrintedChoices.find(item => item.active
        && item.source.id === form.id && item.source.personId === personId);
      const prefix = personId ? `spouse:${personId}:` : '';
      const verified = selectedReview.questions.some(question => question.id === `${prefix}staff-read-1099-details:${form.id}`
        && question.code === 'staff-read-1099-details' && question.sourceId === form.id);
      if (choice && verified && selectedSourceFiles(choice.source, 'form1099').some(file => matchesStaffReadPrinted1099File(choice, file))) {
        return { label: copy.questionCodes['staff-read-1099-details'],
          replacesMissing: (base === 'form-1099-type' ? form.type : form.payer) === undefined };
      }
    }
    return null;
  }
  function sourceTitle(source: GuidedDocumentSource | undefined, kind: IntakeReviewRequirement['kind'] | 'support') {
    if (source?.personId && source.personId === guided?.joint?.spouseId && spouse) {
      const title = spouse.requirementTitle({ source: { ...source, personId: undefined }, sourceId: source.id,
        kind: kind === 'support' ? source.record === 'expenses' ? 'business-expenses' : source.record === 'income'
          ? 'business-income' : source.record === '1099' ? 'form1099' : 'w2' : kind });
      return `${guided.joint.spouseName || guidedCopy.joint.spouseIncome} · ${title}`;
    }
    if (source?.type === 'employer') {
      const name = employerTitle(guided?.employers?.findIndex(row => row.id === source.id) ?? -1);
      return name ? `W-2 · ${name}` : copy.w2;
    }
    if (source?.type === 'form1099') return formTitle(source.id);
    if (source?.type === 'business') {
      const name = businessTitle(guided?.businesses?.findIndex(row => row.id === source.id) ?? -1);
      const record = source.record === 'expenses' ? copy.businessExpenses : copy.businessIncome;
      return name ? `${name} · ${record}` : record;
    }
    return kind === 'w2' ? copy.w2 : kind === 'form1099' ? copy.form1099
      : kind === 'business-income' ? copy.businessIncome : kind === 'business-expenses' ? copy.businessExpenses : copy.support;
  }
  const requirementTitle = (requirement: Pick<IntakeReviewRequirement, 'source' | 'sourceId' | 'kind'>) => sourceTitle(requirement.source ?? {
    type: requirement.kind === 'w2' ? 'employer' : requirement.kind === 'form1099' ? 'form1099' : 'business',
    id: requirement.sourceId,
    record: requirement.kind === 'w2' ? 'w2' : requirement.kind === 'form1099' ? '1099'
      : requirement.kind === 'business-expenses' ? 'expenses' : 'income',
  }, requirement.kind);
  const fileTitle = (file: GuidedDocumentReceipt) => file.source ? sourceTitle(file.source, file.kind)
    : file.caption?.trim() || sourceTitle(undefined, file.kind);
  const personName = (id?: string) => !id ? null : guided?.dependents?.find(row => row.id === id)?.name
    || businessTitle(guided?.businesses?.findIndex(row => row.id === id) ?? -1)
    || (guided?.forms1099?.some(row => row.id === id) ? formTitle(id) : null)
    || (guided?.joint?.spouseId === id ? guided.joint.spouseName : spouse?.personName(id));

  function answerValue(step: string): string {
    if (step.startsWith('spouse-')) return spouse?.answerValue(step.slice(7)) ?? copy.notAnswered;
    const [base, rowText] = step.split(':');
    const row = Number(rowText ?? 0);
    const dependent = guided?.dependents?.[row];
    const business = guided?.businesses?.[row];
    const form = guided?.forms1099?.[row];
    switch (base) {
      case 'joint-spouse-name': return guided?.joint?.spouseName || copy.notAnswered;
      case 'joint-agreement': return choice(guided?.joint?.agreement);
      case 'joint-marital-change': return choice(guided?.joint?.maritalChange);
      case 'joint-different-states': return choice(guided?.joint?.differentStates);
      case 'joint-spouse-state': return guided?.joint?.spouseResidenceState === 'unsure' ? guidedCopy.choices.unsure
        : residenceStates.find(([code]) => code === guided?.joint?.spouseResidenceState)?.[1] ?? copy.notAnswered;
      case 'joint-upload-choice': return guided?.joint?.uploadChoice ? guidedCopy.joint.uploadChoices[guided.joint.uploadChoice] : copy.notAnswered;
      case 'filing': return answers.filingStatus ? labels.filingStatuses[answers.filingStatus] : copy.notAnswered;
      case 'dependents': return choice(guided?.hasDependents
        ?? (answers.dependentCount === null ? undefined : answers.dependentCount > 0 ? 'yes' : 'no'));
      case 'dependent-count': return String(answers.dependentCount ?? copy.notAnswered);
      case 'dependent-name': return dependent?.name || copy.notAnswered;
      case 'dependent-relationship': return dependent?.relationship ? guidedCopy.dependentRelationships[dependent.relationship] : copy.notAnswered;
      case 'dependent-birth-date': return !dependent?.birthDate ? copy.notAnswered : dependent.birthDate === 'unsure'
        ? guidedCopy.choices.unsure : new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', { dateStyle: 'medium', timeZone: 'UTC' })
          .format(new Date(`${dependent.birthDate}T00:00:00Z`));
      case 'dependent-months': return dependent?.monthsAtHome === 'unsure' ? guidedCopy.choices.unsure
        : String(dependent?.monthsAtHome ?? copy.notAnswered);
      case 'dependent-student': return choice(dependent?.fullTimeStudent);
      case 'dependent-disability': return choice(dependent?.disabled);
      case 'dependent-self-support': return choice(dependent?.selfSupport);
      case 'dependent-filer-support': return choice(dependent?.filerSupport);
      case 'dependent-joint-return': return choice(dependent?.jointReturn);
      case 'dependent-other-claimant': return choice(dependent?.otherClaimant);
      case 'dependent-custody-release': return choice(dependent?.custodyOrRelease);
      case 'qualifying-person': return guided?.qualifyingPerson ? guidedCopy.people[guided.qualifyingPerson] : copy.notAnswered;
      case 'home-costs': return choice(guided?.homeCosts);
      case 'residence': return residenceStates.find(([code]) => code === answers.residenceState)?.[1] ?? copy.notAnswered;
      case 'wages': return choice(guided?.wages);
      case 'employer-count': return String(guided?.employers?.length ?? copy.notAnswered);
      case 'employer-name': {
        const name = guided?.employers?.[row]?.name;
        return name === null ? guidedCopy.onW2 : name || copy.notAnswered;
      }
      case 'business': return choice(guided?.business);
      case 'business-count': return String(guided?.businesses?.length ?? copy.notAnswered);
      case 'business-name': return business?.name || copy.notAnswered;
      case 'business-activity': return business?.activity || copy.notAnswered;
      case 'business-payment': return business?.payment ? guidedCopy.businessPayments[business.payment] : copy.notAnswered;
      case 'business-1099': return choice(business?.has1099);
      case 'business-income-records': return choice(business?.incomeRecords);
      case 'business-expenses': return choice(business?.hasExpenses);
      case 'business-expense-records': return choice(business?.expenseRecords);
      case 'business-vehicle-use': return choice(business?.vehicleUse);
      case 'forms-1099': return choice(guided?.has1099Forms);
      case 'forms-1099-count': return String(guided?.forms1099?.length ?? copy.notAnswered);
      case 'form-1099-type': return form?.type ? guidedCopy.form1099Types[form.type] : copy.notAnswered;
      case 'form-1099-payer': return form?.payer === null ? guidedCopy.choices.unsure : form?.payer || copy.notAnswered;
      case 'form-1099-business': return form?.businessId === null ? guidedCopy.form1099NotBusiness
        : form?.businessId === 'unsure' ? guidedCopy.choices.unsure
          : businessTitle(guided?.businesses?.findIndex(row => row.id === form?.businessId) ?? -1) ?? copy.notAnswered;
      case 'form-1099-purpose': return form?.purpose ? guidedCopy.form1099Purposes[form.purpose] : copy.notAnswered;
      default: return copy.notAnswered;
    }
  }

  function answerSubject(step: string) {
    if (step.startsWith('spouse-')) return spouse?.answerSubject(step.slice(7)) ?? null;
    const [base, rowText] = step.split(':');
    if (rowText === undefined && (!base.startsWith('business-') || base === 'business-count')) return null;
    const row = Number(rowText);
    return base.startsWith('dependent-') ? guided?.dependents?.[row]?.name
      : base.startsWith('business-') ? businessTitle(row)
        : base.startsWith('form-1099-') ? formTitle(guided?.forms1099?.[row]?.id ?? '')
          : employerTitle(row);
  }

  const answerSteps = intakeSteps(answers, intake.taxYear).filter(step => step !== 'documents' && step !== 'review');
  const householdSteps = answerSteps.filter(step => ['filing', 'dependents', 'dependent-count', 'qualifying-person', 'home-costs', 'residence']
    .includes(step) || step.startsWith('dependent-') || step.startsWith('joint-')).flatMap<SavedAnswerStep>(step => {
    if (!step.startsWith('dependent-other-claimant:')) return [step];
    const index = Number(step.split(':')[1]);
    return guided?.dependents?.[index]?.custodyOrRelease === undefined ? [step] : [step, `dependent-custody-release:${index}`];
  });
  const incomeSteps = answerSteps.filter(step => !householdSteps.includes(step));
  const householdSummary = [answers.filingStatus && labels.filingStatuses[answers.filingStatus],
    residenceStates.find(([code]) => code === answers.residenceState)?.[1],
    answers.dependentCount !== null ? copy.dependentCount.replace('{count}', String(answers.dependentCount))
      : guided?.hasDependents === 'unsure' ? guidedCopy.choices.unsure : null].filter(Boolean).join(' · ');
  const incomeSummary = [
    guided?.wages === 'yes' && copy.employerCount.replace('{count}', String(guided.employers?.length ?? 0)),
    guided?.business === 'yes' && copy.businessCount.replace('{count}', String(guided.businesses?.length ?? 0)),
    guided?.has1099Forms === 'yes' && copy.formCount.replace('{count}', String(guided.forms1099?.length ?? 0)),
    guided?.joint?.agreement === 'yes' && spouse && `${guidedCopy.joint.spouseIncome}: ${spouse.incomeSummary}`,
    [guided?.wages, guided?.business, guided?.has1099Forms].includes('unsure') && guidedCopy.choices.unsure,
  ].filter(Boolean).join(' · ') || copy.noneListed;

  function renderAnswerGroup(steps: readonly SavedAnswerStep[], presentation: 'summary' | 'document' = 'summary',
    fieldLabels?: SavedAnswerFieldLabels, renderDependentGroup?: (index: number, answers: ReactNode) => ReactNode) {
    const groups = new Map<string, { title: string | null; steps: SavedAnswerStep[] }>();
    for (const step of steps) {
      const spouseStep = step.startsWith('spouse-');
      const [base, rowText] = (spouseStep && fieldLabels ? step.slice(7) : step).split(':');
      const row = Number(rowText ?? 0);
      const subject = base.startsWith('spouse-') ? 'spouse'
        : base.startsWith('dependent-') && rowText !== undefined ? `dependent:${row}`
        : base.startsWith('employer-') && rowText !== undefined ? `employer:${row}`
          : base.startsWith('business-') && base !== 'business-count' ? `business:${row}`
            : base.startsWith('form-1099-') ? `form1099:${row}` : 'general';
      const title = (subject === 'spouse' ? `${guidedCopy.joint.spouseIncome}${guided?.joint?.spouseName ? ` · ${guided.joint.spouseName}` : ''}`
        : !spouseStep && subject.startsWith('business:') ? businessTitle(row) : answerSubject(step)) ?? null;
      const groupId = spouseStep && fieldLabels ? `spouse:${subject}` : subject;
      const person = guided?.joint?.spouseName || guidedCopy.joint.spouseIncome;
      const groupTitle = spouseStep && fieldLabels ? [person, title].filter(Boolean).join(' · ') : title;
      const group = groups.get(groupId) ?? { title: groupTitle, steps: [] as SavedAnswerStep[] };
      group.steps.push(step);
      groups.set(groupId, group);
    }
    const list = (steps: readonly SavedAnswerStep[]) => <dl className='intake-review-answers'>
      {steps.map(step => {
        const spouseStep = step.startsWith('spouse-');
        const base = (spouseStep ? step.slice(7) : step).split(':')[0] as keyof typeof guidedCopy.questions;
        const question = step.startsWith('dependent-custody-release:') ? guidedCopy.householdConfirmation.custodyRelease
          : base === 'home-costs' && guided?.qualifyingPerson === 'parent'
          ? fieldLabels?.parentHome ?? guidedCopy.parentHome
          : fieldLabels?.fields[base] ?? (spouseStep && base in guidedCopy.spouseQuestions
            ? guidedCopy.spouseQuestions[base as keyof typeof guidedCopy.spouseQuestions] : guidedCopy.questions[base]);
        const evidence = answerEvidence(step);
        return <div key={step}>
          <dt>{question.replace('{year}', String(intake.taxYear))}</dt>
          <dd>{evidence?.replacesMissing ? evidence.label : answerValue(step)}
            {evidence && !evidence.replacesMissing && <span className='block text-sm text-muted-foreground'>{evidence.label}</span>}
          </dd>
        </div>;
      })}
    </dl>;
    if (presentation === 'document') return <div className='intake-document-groups'>
      {Array.from(groups, ([id, group]) => renderDependentGroup && id.startsWith('dependent:')
        ? <Fragment key={id}>{renderDependentGroup(Number(id.slice('dependent:'.length)), list(orderDependentDetails(group.steps)))}</Fragment>
        : group.title
          ? <section key={id} data-review-answer-group={id}><h3>{group.title}</h3>{list(group.steps)}</section>
          : <div key={id}>{list(group.steps)}</div>)}
    </div>;
    return <IntakeDisclosureGroup className='intake-review-answer-groups'>{Array.from(groups, ([id, group]) => group.title
      ? <IntakeDisclosure key={id} className='intake-review-person' data-review-answer-group={id}>
        <summary><span>{group.title}</span><IntakeDisclosureAction locale={locale} /></summary>
        {list(group.steps)}
      </IntakeDisclosure> : <div key={id}>{list(group.steps)}</div>)}</IntakeDisclosureGroup>;
  }

  return { requirementTitle, fileTitle, personName, answerSubject, answerValue, answerEvidence, answerSteps, householdSteps,
    incomeSteps, householdSummary, incomeSummary, renderAnswerGroup };
}

export function IntakeQuestionsDocuments({ intake, locale, collectionAvailable = false }: {
  intake: IntakeRecord; locale: 'en' | 'sw'; collectionAvailable?: boolean;
}) {
  const copy = intakeLabels[locale].Questions;
  const review = intakeLabels[locale].Review;
  const { requirementTitle, fileTitle } = savedAnswerPresentation(intake, locale);
  const requirements = getGuidedDocumentRequirements(intake.answers);
  return <section data-questionnaire-documents className='grid gap-3'>
    <h3 className='font-semibold'>{copy.requestedDocuments}</h3>
    {!collectionAvailable && <p className='account-status'>{copy.collectionUnavailable}</p>}
    {requirements.length > 0 ? <ul className='grid min-w-0 gap-2'>
      {requirements.map(requirement => <li key={requirement.id} data-questionnaire-document={requirement.id}
        className='wrap-anywhere'>{requirementTitle(requirement)}</li>)}
    </ul> : <p className='account-status'>{copy.noRequestedDocuments}</p>}
    {Boolean(intake.documentReceipts?.length) && <p className='account-status' data-questionnaire-retained-documents>
      {copy.retainedReferences}
    </p>}
    {collectionAvailable && Boolean(intake.documentReceipts?.length) && <IntakeDisclosure className='intake-review-card' data-review-section='files'>
      <summary><FileText aria-hidden='true' size={20} /><span><strong>{review.files}</strong>
        <small>{(intake.documentReceipts!.length === 1 ? review.oneFile : review.fileCount)
          .replace('{count}', String(intake.documentReceipts!.length))}</small></span><IntakeDisclosureAction locale={locale} /></summary>
      <ul className='intake-review-detail grid min-w-0 gap-2'>{intake.documentReceipts!.map(file => <li key={file.versionId}
        data-review-file-version={file.versionId} className='grid gap-1 wrap-anywhere'>
        <strong>{fileTitle(file)}</strong><span className='text-sm text-muted-foreground'>
          {documentPartLabel(file.part, locale)} · {review.received}</span>
      </li>)}</ul>
    </IntakeDisclosure>}
  </section>;
}

/** A summary of the acknowledged draft, without rehearsal approvals or a submission operation. */
export function IntakeQuestionsReview({ intake, locale, heading, disabled = false, collectionAvailable = false, onEdit, onDocuments }: {
  intake: IntakeRecord;
  locale: 'en' | 'sw';
  heading?: ReactNode;
  disabled?: boolean;
  collectionAvailable?: boolean;
  onEdit: (step: Step, returnToReview?: boolean) => void;
  onDocuments: () => void;
}) {
  const labels = intakeLabels[locale];
  const copy = labels.Questions;
  const review = labels.Review;
  const { answerSteps, answerSubject, answerValue, householdSteps, incomeSteps,
    householdSummary, incomeSummary, renderAnswerGroup } = savedAnswerPresentation(intake, locale);
  const missing = intakeSteps(intake.answers, intake.taxYear, intake.householdConfirmationEnabled === true)
    .filter(step => step !== 'documents' && step !== 'review' && !answered(step, intake.answers));
  const unsure = answerSteps.filter(step => answerValue(step) === labels.guided.choices.unsure);
  const question = (step: Step) => {
    if (step === 'household-confirmation') return labels.guided.householdConfirmation.heading.replace('{year}', String(intake.taxYear));
    const spouseStep = step.startsWith('spouse-');
    const base = (spouseStep ? step.slice(7) : step).split(':')[0] as keyof typeof labels.guided.questions;
    return (base === 'home-costs' && intake.answers.guided?.qualifyingPerson === 'parent'
      ? labels.guided.parentHome : spouseStep && base in labels.guided.spouseQuestions
        ? labels.guided.spouseQuestions[base as keyof typeof labels.guided.spouseQuestions] : labels.guided.questions[base])
      .replace('{year}', String(intake.taxYear));
  };
  return <IntakeDisclosureGroup as='section' data-intake-review data-questionnaire-review className='intake-review' aria-busy={false}>
    <div className='intake-review-heading'>{heading}</div>
    <div className='guided-intake-content' data-intake-scroll role='region' aria-labelledby='guided-intake-question'>
      <p className='account-status'>{copy.reviewNotice}</p>
      {missing.length > 0 && <section className='intake-review-attention' data-questionnaire-missing>
        <h3 className='font-semibold'>{copy.missingAnswers}</h3>
        <ul className='grid min-w-0 gap-2'>{missing.map(step => <li key={step}>
          <Button variant='secondary' disabled={disabled} data-questionnaire-answer={step} onClick={() => onEdit(step)}>
            {answerSubject(step) && <span>{answerSubject(step)} · </span>}{question(step)}
          </Button>
        </li>)}</ul>
      </section>}
      <div className='intake-review-layout'>
        <div className='intake-review-overview'>
          <IntakeDisclosure className='intake-review-card' data-review-section='household'>
            <summary><House aria-hidden='true' size={20} /><span><strong>{review.household}</strong>
              <small>{householdSummary}</small></span><IntakeDisclosureAction locale={locale} /></summary>
            <div className='intake-review-detail'>{renderAnswerGroup(householdSteps)}</div>
          </IntakeDisclosure>
          <IntakeDisclosure className='intake-review-card' data-review-section='income'>
            <summary><Wallet aria-hidden='true' size={20} /><span><strong>{review.income}</strong>
              <small>{incomeSummary}</small></span><IntakeDisclosureAction locale={locale} /></summary>
            <div className='intake-review-detail'>{renderAnswerGroup(incomeSteps)}</div>
          </IntakeDisclosure>
          {unsure.length > 0 && <IntakeDisclosure className='intake-review-card' data-review-section='questions'>
            <summary><MessageSquare aria-hidden='true' size={20} /><span><strong>{review.questions}</strong></span>
              <IntakeDisclosureAction locale={locale} /></summary>
            <div className='intake-review-detail'>
              <p className='account-status'>{copy.unsureNotice}</p>
              <ul className='grid min-w-0 gap-2'>{unsure.map(step => <li key={step} data-questionnaire-unsure={step}>
                {answerSubject(step) && <strong>{answerSubject(step)} · </strong>}{question(step)}
              </li>)}</ul>
            </div>
          </IntakeDisclosure>}
        </div>
        <IntakeQuestionsDocuments intake={intake} locale={locale} collectionAvailable={collectionAvailable} />
      </div>
    </div>
    <footer className='intake-review-actions'>
      <div className='account-action-row'>
        <Button variant='secondary' data-review-documents disabled={disabled} onClick={onDocuments}>
          <FileText aria-hidden='true' size={16} />{review.documentsShort}
        </Button>
        <Button data-questionnaire-edit disabled={disabled} onClick={() => onEdit(missing[0] ?? 'filing', missing.length > 0)}>
          <Pencil aria-hidden='true' size={16} />{missing.length ? copy.continueMissing : review.edit}
        </Button>
      </div>
    </footer>
  </IntakeDisclosureGroup>;
}

/** A saved draft can show its answers before a checked package exists.
 * File evidence and review questions come only from the protected Review. */
export function IntakeSavedPackageSummary({ review: source, locale, showClientHint = true,
  presentation = 'summary', sectionIdPrefix = 'intake-document', fieldLabels, separateJointIncome = false, renderFileAction, fileChecks,
  fileSectionTitle, additionalFileRows, fileStatus, renderDependentGroup }: {
  review: IntakeReview | IntakeRecord; locale: 'en' | 'sw'; showClientHint?: boolean;
  presentation?: 'summary' | 'document'; sectionIdPrefix?: string; fieldLabels?: SavedAnswerFieldLabels;
  separateJointIncome?: boolean;
  renderFileAction?: (file: GuidedDocumentReceipt, title: string) => ReactNode;
  fileChecks?: ReactNode;
  fileSectionTitle?: string;
  additionalFileRows?: readonly ReactNode[];
  fileStatus?: (file: GuidedDocumentReceipt) => string | undefined;
  renderDependentGroup?: (index: number, answers: ReactNode) => ReactNode;
}) {
  const { Review: copy, Documents: documents } = intakeLabels[locale];
  const review = 'reviewToken' in source ? source : undefined;
  const separatePeople = presentation === 'document' && separateJointIncome;
  const { fileTitle, personName, householdSteps, incomeSteps, householdSummary, incomeSummary,
    renderAnswerGroup } = savedAnswerPresentation(source, locale, review);
  const fileCount = (review?.files.length ?? 0) + (additionalFileRows?.length ?? 0);
  const filesSummary = (fileCount === 1 ? copy.oneFile : copy.fileCount).replace('{count}', String(fileCount));
  const questionCount = review?.questions.length ?? 0;
  const teamSummary = (questionCount === 1 ? copy.oneQuestion : copy.questionCount).replace('{count}', String(questionCount));
  function section(id: string, title: string, summary: string, icon: ReactNode, children: ReactNode) {
    if (presentation === 'document') return <section className='intake-document-section' data-review-section={id}
      id={`${sectionIdPrefix}-${id}`} aria-labelledby={`${sectionIdPrefix}-${id}-title`} tabIndex={-1}>
      <h2 id={`${sectionIdPrefix}-${id}-title`}>{title}</h2>{children}
    </section>;
    return <IntakeDisclosure className='intake-review-card' data-review-section={id}>
      <summary>{icon}<span><strong>{title}</strong><small>{summary}</small></span><IntakeDisclosureAction locale={locale} /></summary>
      <div className='intake-review-detail'>{children}</div>
    </IntakeDisclosure>;
  }
  return (
      <div className={presentation === 'document' ? 'intake-document-sections' : 'intake-review-overview'}>
      {section('household', copy.household, householdSummary || copy.notAnswered, <House aria-hidden='true' size={20} />,
        renderAnswerGroup(householdSteps, presentation, fieldLabels, renderDependentGroup))}
      {separatePeople ? (['primary', 'spouse'] as const).map(person => {
        const steps = incomeSteps.filter(step => step.startsWith('spouse-') === (person === 'spouse'));
        return <Fragment key={person}>{section(`${person}-income`, documents.people[person], '', null,
          steps.length > 0 ? renderAnswerGroup(steps, presentation, fieldLabels) : <p className='account-status'>{copy.notAnswered}</p>
        )}</Fragment>;
      }) : section('income', copy.income, incomeSummary, <Wallet aria-hidden='true' size={20} />,
        renderAnswerGroup(incomeSteps, presentation, fieldLabels))}
      {review && section('files', fileSectionTitle ?? copy.files, filesSummary, <FileText aria-hidden='true' size={20} />, <>
        {fileChecks}
        {fileCount === 0 ? <p className='account-status'>{copy.noFiles}</p> : <ul className='grid min-w-0 gap-2'>
          {review.files.map(file => <li key={file.versionId} data-review-file-version={file.versionId}
            data-version-id={file.versionId} className='grid min-w-0 gap-1 wrap-anywhere'>
            <strong>{fileTitle(file)}</strong>
            {separatePeople && <span className='text-sm text-muted-foreground'>
              {documents.people[file.owner]} · {documents.uploadedBy} {documents.people[file.uploadedBy]}
            </span>}
            <span className='text-sm text-muted-foreground'>{review.draftFilesHash && file.kind === 'w2' && <>{intakeLabels[locale].Documents.formNumber.replace('{number}', String(file.formNumber))} · </>}
              {review.draftFilesHash ? reviewFilePartLabel(file, review.files, locale) : documentPartLabel(file.part, locale)} · {fileStatus?.(file) ?? copy.received}
              {file.contentType === 'application/pdf' ? ' · PDF' : ` · ${copy.photo}`}</span>
            {renderFileAction?.(file, fileTitle(file))}
          </li>)}
          {additionalFileRows}
        </ul>}
      </>)}
      {review && questionCount > 0 && section('questions', copy.questions, teamSummary, <MessageSquare aria-hidden='true' size={20} />, <>
        {showClientHint && <p className='account-status'>{copy.questionsHint}</p>}
        <ul className='grid min-w-0 gap-2'>
          {review.questions.map(question => <li key={question.id} data-review-question={question.id} className='wrap-anywhere'>
            {personName(question.sourceId) && <strong>{personName(question.sourceId)} · </strong>}
            {copy.questionCodes[question.code as keyof typeof copy.questionCodes] ?? copy.questionFallback}
          </li>)}
        </ul>
        </>)}
      </div>
  );
}

export type IntakeReviewStepProps = {
  client: IntakeReviewClient;
  intake: IntakeRecord;
  viewerUserId: string;
  locale: 'en' | 'sw';
  onEdit: () => void;
  onDocuments: () => void;
  heading?: ReactNode;
  submissionMode?: boolean;
  documentSnapshot?: IntakeDocumentSnapshot | null;
  practiceChecks?: { complete(signal: AbortSignal): Promise<void> };
};

type ReviewError = 'load' | 'changed' | 'unconfirmed' | 'rejected' | 'practice' | 'selection';

function answerFingerprint(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      return Object.fromEntries(Object.entries(entry).sort(([first], [second]) => first.localeCompare(second)));
    }
    return entry;
  }) ?? '';
}

function matchesConfirmation(confirmation: IntakeReviewConfirmation, intent: IntakeReviewSendInput, mode: IntakeReviewConfirmation['mode']) {
  return confirmation.taxFilingCaseId === intent.taxFilingCaseId && confirmation.revision === intent.expectedRevision
    && confirmation.reviewToken === intent.reviewToken && confirmation.requestId === intent.requestId
    && confirmation.mode === mode && (confirmation.caseStatus === 'DRAFT'
      || mode === 'ordinary' && confirmation.caseStatus === 'READY_FOR_STAFF');
}

function reviewReadyForSend(review: IntakeReview) {
  return review.gates.length === 5 && review.gates.every(gate => gate.status === 'ready')
    && review.requirements.every(requirement => requirement.status === 'complete');
}

/** Every case, viewer and saved answer snapshot gets its own cancellable review. */
export function IntakeReviewStep(props: IntakeReviewStepProps) {
  const identity = JSON.stringify([props.viewerUserId, props.intake.taxFilingCaseId, props.intake.revision,
    props.intake.ordinaryReviewEnabled === true, answerFingerprint(props.intake.answers)]);
  return <IntakeReviewContent key={identity} {...props} />;
}

function IntakeReviewContent({ client, intake, viewerUserId, locale, onEdit, onDocuments, heading, submissionMode = false, documentSnapshot, practiceChecks }: IntakeReviewStepProps) {
  const labels = intakeLabels[locale];
  const copy = labels.Review;
  const sendCopy = submissionMode ? labels.Submission : copy;
  const caseId = intake.taxFilingCaseId;
  const revision = intake.revision;
  const ordinary = intake.ordinaryReviewEnabled === true;
  const mode = ordinary ? 'ordinary' : 'local-rehearsal';
  const ordinaryDraft = ordinary ? intake : null;
  const answersKey = answerFingerprint(intake.answers);
  const [review, setReview] = useState<IntakeReview | null>(null);
  const [reviewCurrent, setReviewCurrent] = useState(false);
  const [waitingForSelection, setWaitingForSelection] = useState(false);
  const [busy, setBusy] = useState<'read' | 'progress' | 'send' | 'practice' | null>('read');
  const [error, setError] = useState<ReviewError | null>(null);
  const [acknowledgedToken, setAcknowledgedToken] = useState<string | null>(null);
  const [choosing, setChoosing] = useState<readonly string[] | null>(null);
  const selectedVersions = useRef<readonly string[] | undefined>(undefined);
  const [intent, setIntent] = useState<IntakeReviewSendInput | null>(null);
  const retainedIntent = useRef<IntakeReviewSendInput | null>(null);
  const request = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const progressRequest = useRef<AbortController | null>(null);
  const progressStopped = useRef(false);
  const progressDeadline = useRef(0);

  const rememberIntent = useCallback((next: IntakeReviewSendInput | null) => {
    retainedIntent.current = next;
    setIntent(next);
  }, []);

  const refresh = useCallback(async (completeChecks?: (signal: AbortSignal) => Promise<void>, forChooser = false, progress = false) => {
    if (request.current) return;
    if (progress && (progressStopped.current || document.visibilityState !== 'visible'
      || Date.now() >= progressDeadline.current)) return;
    if (!progress) {
      progressStopped.current = false;
      // A stopped worker must not create indefinite background reads. The
      // existing manual Refresh starts another bounded observation period.
      progressDeadline.current = Date.now() + 180_000;
    }
    const controller = new AbortController();
    const epoch = ++generation.current;
    request.current = controller;
    if (progress) progressRequest.current = controller;
    setBusy(completeChecks ? 'practice' : progress ? 'progress' : 'read');
    setReviewCurrent(false);
    setError(null);
    try {
      if (completeChecks) await completeChecks(controller.signal);
      controller.signal.throwIfAborted();
      let selectedVersionIds = forChooser ? undefined : selectedVersions.current;
      if (ordinaryDraft) {
        const selection = await client.readFileSelection?.(ordinaryDraft, controller.signal);
        controller.signal.throwIfAborted();
        if (generation.current !== epoch || request.current !== controller) return;
        if (!selection || selection === 'checking') {
          setWaitingForSelection(selection === 'checking');
          setReview(null);
          setAcknowledgedToken(null);
          if (selection !== 'checking') setError('selection');
          return;
        }
        selectedVersionIds = selection;
      }
      const next = await client.read({ taxFilingCaseId: caseId, ...(selectedVersionIds && { selectedVersionIds }) }, controller.signal);
      controller.signal.throwIfAborted();
      if (generation.current !== epoch || request.current !== controller) return;
      if (progress && (progressStopped.current || document.visibilityState !== 'visible')) return;
      setWaitingForSelection(false);
      if (next.viewerUserId !== viewerUserId || next.taxFilingCaseId !== caseId || next.revision !== revision
        || (next.checklistVersion === 'guided-office-v3') !== ordinary
        || answerFingerprint(next.answers) !== answersKey || Boolean(next.draftFilesHash) !== Boolean(selectedVersionIds)
        || selectedVersionIds && (next.files.length !== selectedVersionIds.length
          || next.files.some((file, index) => file.versionId !== selectedVersionIds[index]))) {
        setReview(null);
        setAcknowledgedToken(null);
        if (next.viewerUserId === viewerUserId && next.taxFilingCaseId === caseId) rememberIntent(null);
        setError('changed');
        return;
      }
      const pending = retainedIntent.current;
      if (pending && (next.confirmation && matchesConfirmation(next.confirmation, pending, mode)
        || pending.reviewToken !== next.reviewToken)) rememberIntent(null);
      setReview(next);
      setReviewCurrent(true);
      // Keep the checkbox only for the same ready package in this admission.
      const readyToken = reviewReadyForSend(next) ? next.reviewToken : null;
      setAcknowledgedToken(previous => previous === readyToken ? previous : null);
      if (retainedIntent.current) setError('unconfirmed');
    } catch (cause) {
      if (!controller.signal.aborted && generation.current === epoch) {
        // Keep only the last admitted display through a transport failure.
        // Explicit denial or invalid data still removes the previous snapshot.
        if (cause instanceof IntakeRequestError && cause.statusCode < 500) setReview(null);
        setWaitingForSelection(false);
        setAcknowledgedToken(null);
        setError(completeChecks ? 'practice' : !forChooser && selectedVersions.current && cause instanceof IntakeRequestError
          && cause.statusCode === 409 ? 'selection' : 'load');
      }
    } finally {
      if (progressRequest.current === controller) progressRequest.current = null;
      if (generation.current === epoch && request.current === controller) {
        request.current = null;
        setBusy(null);
      }
    }
  }, [answersKey, caseId, client, mode, ordinary, ordinaryDraft, rememberIntent, revision, viewerUserId]);

  const cancelPending = useCallback(() => {
    // These refs own the current request, including sends started after the effect.
    generation.current++;
    const currentRequest = request.current;
    request.current = null;
    currentRequest?.abort();
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => { if (active) void refresh(); });
    return () => {
      active = false;
      cancelPending();
    };
  }, [cancelPending, refresh]);

  useEffect(() => {
    const stopHiddenProgress = () => {
      if (document.visibilityState === 'visible') return;
      // The owning Account frame conceals and readmits private content. This
      // component never resumes polling merely because a tab becomes visible.
      progressStopped.current = true;
      setAcknowledgedToken(null);
      progressRequest.current?.abort();
    };
    document.addEventListener('visibilitychange', stopHiddenProgress);
    return () => document.removeEventListener('visibilitychange', stopHiddenProgress);
  }, []);

  const ready = Boolean(choosing === null && reviewCurrent && review && reviewReadyForSend(review));
  const confirmed = acknowledgedToken !== null && acknowledgedToken === review?.reviewToken;
  const currentConfirmation = review?.confirmation?.reviewToken === review?.reviewToken
    && review?.confirmation?.revision === review?.revision ? review?.confirmation : null;
  const waitingForChecks = waitingForSelection || Boolean(reviewCurrent && review?.files.length
    && review.gates.some(gate => gate.id === 'file-safety' && gate.status === 'pending'));
  useEffect(() => {
    if (!waitingForChecks || busy !== null || error !== null || intent !== null || choosing !== null
      || currentConfirmation || progressStopped.current
      || document.visibilityState !== 'visible') return;
    const remaining = progressDeadline.current - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => { void refresh(undefined, false, true); }, Math.min(1500, remaining));
    return () => clearTimeout(timer);
  }, [busy, choosing, currentConfirmation, error, intent, refresh, waitingForChecks]);
  const retryMatches = Boolean(review && intent && intent.taxFilingCaseId === caseId
    && intent.expectedRevision === revision && intent.reviewToken === review.reviewToken);

  async function send(retry = false) {
    if (request.current || document.visibilityState !== 'visible' || !review || !ready || currentConfirmation) return;
    const nextIntent = retry ? retainedIntent.current : !intent && confirmed ? Object.freeze({
      taxFilingCaseId: caseId, expectedRevision: review.revision, reviewToken: review.reviewToken,
      requestId: crypto.randomUUID(), confirmed: true as const,
      ...(review.draftFilesHash && { selectedVersionIds: Object.freeze(review.files.map(file => file.versionId)) }),
    }) : null;
    if (!nextIntent || nextIntent.taxFilingCaseId !== caseId || nextIntent.expectedRevision !== revision
      || nextIntent.reviewToken !== review.reviewToken) return;
    const controller = new AbortController();
    const epoch = ++generation.current;
    request.current = controller;
    rememberIntent(nextIntent);
    setBusy('send');
    setError(null);
    try {
      const result = await client.send(nextIntent, controller.signal);
      controller.signal.throwIfAborted();
      if (generation.current !== epoch || request.current !== controller) return;
      if (result.viewerUserId !== viewerUserId || !matchesConfirmation(result.confirmation, nextIntent, mode)) {
        throw new Error('The review confirmation does not match this request.');
      }
      setReview({ ...review, confirmation: result.confirmation });
      rememberIntent(null);
      setAcknowledgedToken(null);
    } catch (cause) {
      if (!controller.signal.aborted && generation.current === epoch) {
        if (cause instanceof IntakeRequestError && cause.statusCode < 500) {
          rememberIntent(null);
          setAcknowledgedToken(null);
          setReviewCurrent(false);
          setError('rejected');
        } else setError('unconfirmed');
      }
    } finally {
      if (generation.current === epoch && request.current === controller) {
        request.current = null;
        setBusy(null);
      }
    }
  }

  const answers = review?.answers ?? intake.answers;
  const { requirementTitle, fileTitle } = savedAnswerPresentation({ ...intake, answers }, locale);
  const choices = choosing !== null && reviewCurrent && review && !review.draftFilesHash
    ? getIntakeReviewFileChoices(review, documentSnapshot) : [];
  const chosenIds = new Set(choosing);
  const includedChoices = choices.filter(choice => choice.files.every(file => chosenIds.has(file.versionId)));
  const includedIds = new Set(includedChoices.flatMap(choice => choice.files.map(file => file.versionId)));
  const selectedFiles = review && includedIds.size > 0 ? orderSubmittedFiles(review.files.filter(file => includedIds.has(file.versionId))) : null;
  const canApply = selectedFiles !== null && review?.requirements.every(requirement =>
    includedChoices.some(choice => choice.requirementId === requirement.id));
  function openChooser() {
    if (request.current || retainedIntent.current) return;
    setAcknowledgedToken(null);
    setChoosing(selectedVersions.current ?? []);
    if (!reviewCurrent || !review || selectedVersions.current) void refresh(undefined, true);
  }
  function applyFileSelection(ids: readonly string[] | undefined) {
    if (request.current || retainedIntent.current) return;
    setAcknowledgedToken(null);
    selectedVersions.current = ids;
    setChoosing(null);
    setReview(null);
    void refresh();
  }
  const missing = review?.requirements.filter(requirement => requirement.status === 'missing') ?? [];
  const receivedRequirements = review?.requirements.filter(requirement => requirement.status !== 'missing') ?? [];
  const requirementStatus = { ...copy.requirementStatus, blocked: copy.gateStatus.blocked };
  const pendingGates = review?.gates.filter(gate => gate.status !== 'ready') ?? [];
  const fileSafetyBlocked = pendingGates.some(gate => gate.id === 'file-safety' && gate.status === 'blocked');
  const requiredFileBlocked = receivedRequirements.some(requirement => requirement.status === 'blocked');
  const pendingHelpGates = pendingGates.filter(gate => gate.status === 'pending'
    && !(gate.id === 'documents' && fileSafetyBlocked));
  const completedGates = review?.gates.filter(gate => gate.status === 'ready') ?? [];
  const confirmationDate = review?.confirmation && new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
    dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(review.confirmation.sentAt));
  function gateHelp(gate: IntakeReview['gates'][number]) {
    if (gate.id === 'file-safety' && gate.status === 'blocked') return copy.filesNeedAttention;
    if (gate.id !== 'documents') return copy.gateHelp[gate.id];
    if (gate.status === 'blocked' && missing.length === 0
      && review?.questions.some(question => question.code === 'joint-agreement')) {
      return copy.questionCodes['joint-agreement'];
    }
    if (missing.length > 0 || review?.questions.some(question => question.code === 'missing-answers')) {
      return copy.gateHelp.documents;
    }
    return gate.status === 'pending' ? copy.waitingFileChecks : copy.gateHelp.documents;
  }


  // Leaving Review cancels its read. A status poll must not take focus away
  // from a person navigating the draft or lock the navigation buttons.
  const foregroundBusy = busy !== null && busy !== 'progress';
  const navigationLocked = intent !== null || busy === 'send' || busy === 'practice';
  // The admitted draft is available even before the first status response
  // or when a file needs replacing. Never substitute it for a Send token.
  const summary = review ?? (ordinary && (!error || error === 'selection') ? intake : null);
  return <IntakeDisclosureGroup as='section' data-intake-review data-review-current={reviewCurrent} className='intake-review' aria-busy={foregroundBusy}>
    <div className='intake-review-heading'>
    {heading}
    <div className='intake-review-toolbar'>
      <Button data-review-edit variant='secondary' disabled={navigationLocked} onClick={onEdit}>
        <Pencil aria-hidden='true' size={16} />{copy.edit}
      </Button>
      <Button data-review-refresh variant='secondary' size='icon' aria-label={copy.refresh} title={copy.refresh}
        aria-disabled={busy !== null} onClick={() => { if (busy === null) void refresh(undefined, choosing !== null); }}><RefreshCw aria-hidden='true' size={17} /></Button>
    </div>
    </div>
    <div className='guided-intake-content' data-intake-scroll role='region' aria-labelledby='guided-intake-question'>
    {!ordinary && <p className='account-status'>{sendCopy.practiceNotice}</p>}
    {ordinary && waitingForSelection && <p className='account-status' role='status'>{copy.waitingFileChecks}</p>}
    {ordinary && reviewCurrent && review?.draftFilesHash && <p className='account-status' role='status'>{labels.Submission.selectedFilesNotice}</p>}
    {!ordinary && submissionMode && choosing === null && (review?.checklistVersion === 'guided-local-v3' && review.files.length > 0 || error === 'selection') && <div className='grid gap-2'>
      {reviewCurrent && review?.draftFilesHash && <p role='status'>{labels.Submission.selectedFilesNotice}</p>}
      <Button type='button' variant='secondary' data-review-choose-files disabled={busy !== null || intent !== null}
        onClick={openChooser}>{labels.Submission.chooseFiles}</Button>
    </div>}
    {choosing !== null && <fieldset className='grid min-w-0 gap-2' disabled={busy !== null || intent !== null}>
      <legend className='font-semibold'>{labels.Submission.chooseFiles}</legend>
      <p className='account-status'>{labels.Submission.chooseFilesHint}</p>
      {choices.map(choice => {
        const first = choice.files[0];
        return <label className='flex min-h-11 items-start gap-2 py-2' key={first.versionId}>
          <input type='checkbox' data-review-file-choice={first.versionId}
            checked={includedIds.has(first.versionId)} onChange={event => {
              const checked = event.target.checked;
              setChoosing(previous => {
                const ids = new Set(previous);
                for (const file of choice.files) {
                  if (checked) ids.add(file.versionId);
                  else ids.delete(file.versionId);
                }
                return [...ids];
              });
            }} />
          <span className='grid gap-1 wrap-anywhere'>
            <strong>{fileTitle(first)}{first.kind === 'w2' && <> · {labels.Documents.formNumber.replace('{number}', String(first.formNumber))}</>}</strong>
            <span>{choice.files.map(file => reviewFilePartLabel(file, choice.files, locale)).join(' · ')}</span>
          </span>
        </label>;
      })}
      <div className='account-action-row'>
        <Button type='button' data-review-apply-files disabled={!reviewCurrent || !canApply} onClick={() => {
          if (selectedFiles && canApply) applyFileSelection(selectedFiles.map(file => file.versionId));
        }}>{labels.Submission.reviewSelection}</Button>
        <Button type='button' variant='secondary' data-review-all-files onClick={() => applyFileSelection(undefined)}>{labels.Submission.reviewAll}</Button>
      </div>
    </fieldset>}
    {!summary && <div className='intake-review-placeholder' aria-hidden='true'>
      {[0, 1, 2, 3].map(row => <div key={row} className='intake-review-placeholder-row' />)}
    </div>}
    {summary && choosing === null && <>
      {missing.length > 0 && <section aria-labelledby='intake-review-missing-files'>
        <h3 id='intake-review-missing-files'>{copy.filesStillNeeded}</h3>
        <ul className='intake-review-missing' aria-labelledby='intake-review-missing-files'>
          {missing.map(requirement => <li key={requirement.id} data-review-missing={requirement.id}
            data-review-requirement={requirement.id} data-review-status={requirement.status}>
            <strong>{requirementTitle(requirement)}</strong><span>{copy.requirementStatus.missing}</span>
          </li>)}
        </ul>
      </section>}
      <div className='intake-review-layout'>
      {review && <div className='intake-review-send-panel'>
      {(missing.length > 0 || pendingGates.length > 0) && <section className='intake-review-attention' aria-labelledby='intake-review-before-send'>
        <h3 id='intake-review-before-send'>{copy.beforeSend}</h3>
        <ul className='intake-review-checks'>
          {pendingGates.map(gate => {
            const status = gate.id === 'documents' && gate.status === 'pending' && requiredFileBlocked
              ? 'blocked' : gate.status;
            return <li key={gate.id} data-review-gate={gate.id} data-review-status={status}>
              <strong>{copy.gates[gate.id]}</strong> · {copy.gateStatus[status]}
              {gate.status === 'blocked' && <p className='account-status'>{gateHelp(gate)}</p>}
            </li>;
          })}
        </ul>
        {pendingHelpGates.length > 0 && <IntakeDisclosure className='intake-review-help'>
          <summary><span>{copy.checksHelp}</span><IntakeDisclosureAction locale={locale} /></summary>
          <ul className='intake-review-checks'>{pendingHelpGates.map(gate => <li key={gate.id}>
            <strong>{copy.gates[gate.id]}</strong><p className='account-status'>{gateHelp(gate)}</p>
          </li>)}</ul>
        </IntakeDisclosure>}
      </section>}
      {completedGates.length > 0 && <IntakeDisclosure className='intake-review-completed'>
        <summary><Check aria-hidden='true' size={16} /><span>{copy.completedChecks.replace('{count}', String(completedGates.length))}</span>
          <IntakeDisclosureAction locale={locale} /></summary>
        <ul className='intake-review-checks'>{completedGates.map(gate => <li key={gate.id}
          data-review-gate={gate.id} data-review-status={gate.status}>{copy.gates[gate.id]} · {copy.gateStatus.ready}</li>)}</ul>
      </IntakeDisclosure>}
      </div>}
      <IntakeSavedPackageSummary review={summary} locale={locale} fileChecks={receivedRequirements.length > 0
        && (reviewCurrent || error === null) && <section className='intake-review-attention' aria-labelledby='intake-review-file-checks'>
          <h3 id='intake-review-file-checks'>{copy.gates['file-safety']}</h3>
          <ul className='intake-review-checks divide-y divide-border' aria-labelledby='intake-review-file-checks' aria-live='polite' aria-relevant='text'>
            {receivedRequirements.map(requirement => <li key={requirement.id} data-review-requirement={requirement.id}
              data-review-status={requirement.status} className='flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-1.5'>
              <strong className='min-w-0 wrap-anywhere'>{requirementTitle(requirement)}</strong>
              <span className='text-muted-foreground'>{requirementStatus[requirement.status]}</span>
            </li>)}
          </ul>
        </section>} />
      </div>
      {review?.confirmation && <section data-review-confirmation={review.confirmation.id} className='grid gap-2' role='status'>
        <h3 className='font-semibold'>{currentConfirmation ? sendCopy.confirmationTitle : sendCopy.previousConfirmation}</h3>
        <p>{copy.confirmationDate.replace('{date}', confirmationDate || '')}</p>
        {review.confirmation.mode === 'local-rehearsal' && <p className='account-status'>{sendCopy.confirmationNotice}</p>}
        {!currentConfirmation && <p className='account-status'>{copy.changedSinceConfirmation}</p>}
      </section>}
    </>}
    {!ordinary && practiceChecks && <IntakeDisclosure className='grid gap-2'>
      <summary className='cursor-pointer font-semibold'><span>{copy.practiceOptions}</span><IntakeDisclosureAction locale={locale} /></summary>
      <p className='account-status'>{copy.practiceHint}</p>
      <Button data-review-practice-checks variant='secondary' disabled={busy !== null || intent !== null}
        onClick={() => void refresh(signal => practiceChecks.complete(signal))}>{busy === 'practice' ? copy.checking : copy.completeChecks}</Button>
    </IntakeDisclosure>}
    </div>
    <footer className='intake-review-actions'>
        <div className='intake-review-confirmation-input'>
        <label className='flex min-h-11 items-center gap-2' htmlFor='intake-review-confirm'>
          <input id='intake-review-confirm' data-review-confirm type='checkbox' checked={choosing === null && (confirmed || Boolean(currentConfirmation))}
            disabled={busy !== null || !ready || intent !== null || Boolean(currentConfirmation)}
            aria-describedby='intake-review-confirm-hint'
            onChange={event => setAcknowledgedToken(event.target.checked && ready && !request.current
              && document.visibilityState === 'visible' ? review?.reviewToken ?? null : null)} />
          {copy.confirm}
        </label>
        </div>
        <div className='account-action-row'>
        <Button data-review-documents variant='secondary' disabled={navigationLocked} onClick={onDocuments}>
          <FileText aria-hidden='true' size={16} />{copy.documents}
        </Button>
        {intent ? <Button data-review-retry disabled={busy !== null || !ready || !retryMatches} onClick={() => void send(true)}>
          {busy === 'send' ? sendCopy.sending : copy.retry}
        </Button> : <Button data-review-send disabled={busy !== null || !ready || !confirmed || Boolean(currentConfirmation)} onClick={() => void send()}>
          {busy === 'send' ? sendCopy.sending : review?.confirmation ? copy.sendChanges : sendCopy.send}
        </Button>}
        </div>
        <div className='intake-review-feedback' aria-live='polite'>
          {error ? <p role='alert' className='account-status' data-tone='error'>
            {ordinary && error === 'selection' ? copy.filesNeedAttention : copy.errors[error]}</p>
            : <p id='intake-review-confirm-hint' className='account-status'>{busy === 'read' ? copy.loading : sendCopy.confirmHint}</p>}
          {error && <span id='intake-review-confirm-hint' className='sr-only'>{sendCopy.confirmHint}</span>}
        </div>
    </footer>
  </IntakeDisclosureGroup>;
}
