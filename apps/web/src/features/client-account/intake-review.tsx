'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, FileText, House, MessageSquare, Pencil, RefreshCw, Wallet } from 'lucide-react';
import { Button } from '@/components/controls/button';
import { IntakeRequestError, type IntakeReviewClient } from './intake-client';
import type {
  GuidedDocumentReceipt, GuidedDocumentSource, IntakeRecord, IntakeReview,
  IntakeReviewConfirmation, IntakeReviewRequirement, IntakeReviewSendInput,
} from './intake-contracts';
import { answered, getGuidedPersonAnswers, intakeSteps, type Step } from './intake-flow-model';
import { getGuidedDocumentRequirements } from './intake-review-model';
import { IntakeDisclosure, IntakeDisclosureAction, IntakeDisclosureGroup } from './intake-disclosures';
import { intakeLabels } from './labels';
import { residenceStates } from './residence-states';
import './intake-summary.css';

type SavedAnswerPresentation = {
  requirementTitle: (requirement: Pick<IntakeReviewRequirement, 'source' | 'sourceId' | 'kind'>) => string;
  fileTitle: (file: GuidedDocumentReceipt) => string;
  personName: (id?: string) => string | null | undefined;
  answerSubject: (step: string) => string | null | undefined;
  answerValue: (step: string) => string;
  answerSteps: Step[]; householdSteps: Step[]; incomeSteps: Step[];
  householdSummary: string; incomeSummary: string;
  renderAnswerGroup: (steps: readonly Step[], presentation?: 'summary' | 'document') => ReactNode;
};
function savedAnswerPresentation(intake: Pick<IntakeRecord, 'answers' | 'taxYear'>, locale: 'en' | 'sw'): SavedAnswerPresentation {
  const labels = intakeLabels[locale];
  const copy = labels.Review;
  const guidedCopy = labels.guided;
  const answers = intake.answers;
  const guided = answers.guided;
  const spouse = guided?.joint ? savedAnswerPresentation({ ...intake, answers: getGuidedPersonAnswers(answers, 'spouse') }, locale) : null;
  const choice = (value: string | undefined | null) => value && value in guidedCopy.choices
    ? guidedCopy.choices[value as keyof typeof guidedCopy.choices] : copy.notAnswered;
  const formTitle = (id: string) => {
    const form = guided?.forms1099?.find(row => row.id === id);
    const type = form?.type ? guidedCopy.form1099Types[form.type] : copy.form1099;
    return form?.payer?.trim() ? `${type} · ${form.payer}` : type;
  };
  function sourceTitle(source: GuidedDocumentSource | undefined, kind: IntakeReviewRequirement['kind'] | 'support') {
    if (source?.personId && source.personId === guided?.joint?.spouseId && spouse) {
      const title = spouse.requirementTitle({ source: { ...source, personId: undefined }, sourceId: source.id,
        kind: kind === 'support' ? source.record === 'expenses' ? 'business-expenses' : source.record === 'income'
          ? 'business-income' : source.record === '1099' ? 'form1099' : 'w2' : kind });
      return `${guided.joint.spouseName || guidedCopy.joint.spouseIncome} · ${title}`;
    }
    if (source?.type === 'employer') {
      const name = guided?.employers?.find(row => row.id === source.id)?.name;
      return name ? `W-2 · ${name}` : copy.w2;
    }
    if (source?.type === 'form1099') return formTitle(source.id);
    if (source?.type === 'business') {
      const name = guided?.businesses?.find(row => row.id === source.id)?.name;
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
    || guided?.businesses?.find(row => row.id === id)?.name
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
      case 'qualifying-person': return guided?.qualifyingPerson ? guidedCopy.people[guided.qualifyingPerson] : copy.notAnswered;
      case 'home-costs': return choice(guided?.homeCosts);
      case 'residence': return residenceStates.find(([code]) => code === answers.residenceState)?.[1] ?? copy.notAnswered;
      case 'wages': return choice(guided?.wages);
      case 'employer-count': return String(guided?.employers?.length ?? copy.notAnswered);
      case 'employer-name': return guided?.employers?.[row]?.name || copy.notAnswered;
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
          : guided?.businesses?.find(row => row.id === form?.businessId)?.name ?? copy.notAnswered;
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
      : base.startsWith('business-') ? guided?.businesses?.[row]?.name
        : base.startsWith('form-1099-') ? formTitle(guided?.forms1099?.[row]?.id ?? '')
          : guided?.employers?.[row]?.name;
  }

  const answerSteps = intakeSteps(answers, intake.taxYear).filter(step => step !== 'documents' && step !== 'review');
  const householdSteps = answerSteps.filter(step => ['filing', 'dependents', 'dependent-count', 'qualifying-person', 'home-costs', 'residence']
    .includes(step) || step.startsWith('dependent-') || step.startsWith('joint-'));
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

  function renderAnswerGroup(steps: readonly Step[], presentation: 'summary' | 'document' = 'summary') {
    const groups = new Map<string, { title: string | null; steps: Step[] }>();
    for (const step of steps) {
      const [base, rowText] = step.split(':');
      const row = Number(rowText ?? 0);
      const subject = base.startsWith('spouse-') ? 'spouse'
        : base.startsWith('dependent-') && rowText !== undefined ? `dependent:${row}`
        : base.startsWith('employer-') && rowText !== undefined ? `employer:${row}`
          : base.startsWith('business-') && base !== 'business-count' ? `business:${row}`
            : base.startsWith('form-1099-') ? `form1099:${row}` : 'general';
      const title = (subject === 'spouse' ? `${guidedCopy.joint.spouseIncome}${guided?.joint?.spouseName ? ` · ${guided.joint.spouseName}` : ''}`
        : subject.startsWith('business:') ? guided?.businesses?.[row]?.name : answerSubject(step)) ?? null;
      const group = groups.get(subject) ?? { title, steps: [] as Step[] };
      group.steps.push(step);
      groups.set(subject, group);
    }
    const list = (steps: readonly Step[]) => <dl className='intake-review-answers'>
      {steps.map(step => {
        const spouseStep = step.startsWith('spouse-');
        const base = (spouseStep ? step.slice(7) : step).split(':')[0] as keyof typeof guidedCopy.questions;
        const question = base === 'home-costs' && guided?.qualifyingPerson === 'parent'
          ? guidedCopy.parentHome : spouseStep && base in guidedCopy.spouseQuestions
            ? guidedCopy.spouseQuestions[base as keyof typeof guidedCopy.spouseQuestions] : guidedCopy.questions[base];
        return <div key={step}>
          <dt>{question.replace('{year}', String(intake.taxYear))}</dt>
          <dd>{answerValue(step)}</dd>
        </div>;
      })}
    </dl>;
    if (presentation === 'document') return <div className='intake-document-groups'>
      {Array.from(groups, ([id, group]) => group.title
        ? <section key={id} data-review-answer-group={id}><h3>{group.title}</h3>{list(group.steps)}</section>
        : <div key={id}>{list(group.steps)}</div>)}
    </div>;
    return <IntakeDisclosureGroup className='intake-review-answer-groups'>{Array.from(groups, ([id, group]) => group.title
      ? <IntakeDisclosure key={id} className='intake-review-person' data-review-answer-group={id}>
        <summary><span>{group.title}</span><IntakeDisclosureAction locale={locale} /></summary>
        {list(group.steps)}
      </IntakeDisclosure> : <div key={id}>{list(group.steps)}</div>)}</IntakeDisclosureGroup>;
  }

  return { requirementTitle, fileTitle, personName, answerSubject, answerValue, answerSteps, householdSteps,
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
          {review.fileParts[file.part]} · {review.received}</span>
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
  onEdit: (step: Step) => void;
  onDocuments: () => void;
}) {
  const labels = intakeLabels[locale];
  const copy = labels.Questions;
  const review = labels.Review;
  const { answerSteps, answerSubject, answerValue, householdSteps, incomeSteps,
    householdSummary, incomeSummary, renderAnswerGroup } = savedAnswerPresentation(intake, locale);
  const missing = answerSteps.filter(step => !answered(step, intake.answers));
  const unsure = answerSteps.filter(step => answerValue(step) === labels.guided.choices.unsure);
  const question = (step: Step) => {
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
        <Button data-questionnaire-edit disabled={disabled} onClick={() => onEdit(missing[0] ?? 'filing')}>
          <Pencil aria-hidden='true' size={16} />{missing.length ? copy.continueMissing : review.edit}
        </Button>
      </div>
    </footer>
  </IntakeDisclosureGroup>;
}

/** The same saved answers and receipt titles are read-only in Staff Workspace. */
export function IntakeSavedPackageSummary({ review, locale, showClientHint = true,
  presentation = 'summary', sectionIdPrefix = 'intake-document' }: {
  review: IntakeReview; locale: 'en' | 'sw'; showClientHint?: boolean;
  presentation?: 'summary' | 'document'; sectionIdPrefix?: string;
}) {
  const copy = intakeLabels[locale].Review;
  const { fileTitle, personName, householdSteps, incomeSteps, householdSummary, incomeSummary,
    renderAnswerGroup } = savedAnswerPresentation(review, locale);
  const filesSummary = (review.files.length === 1 ? copy.oneFile : copy.fileCount).replace('{count}', String(review.files.length));
  const teamSummary = (review.questions.length === 1 ? copy.oneQuestion : copy.questionCount).replace('{count}', String(review.questions.length));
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
        renderAnswerGroup(householdSteps, presentation))}
      {section('income', copy.income, incomeSummary, <Wallet aria-hidden='true' size={20} />,
        renderAnswerGroup(incomeSteps, presentation))}
      {section('files', copy.files, filesSummary, <FileText aria-hidden='true' size={20} />,
        review.files.length === 0 ? <p className='account-status'>{copy.noFiles}</p> : <ul className='grid min-w-0 gap-2'>
          {review.files.map(file => <li key={file.versionId} data-review-file-version={file.versionId}
            data-version-id={file.versionId} className='grid min-w-0 gap-1 wrap-anywhere'>
            <strong>{fileTitle(file)}</strong>
            <span className='text-sm text-muted-foreground'>{copy.fileParts[file.part]} · {copy.received}
              {file.contentType === 'application/pdf' ? ' · PDF' : ` · ${copy.photo}`}</span>
          </li>)}
        </ul>)}
      {review.questions.length > 0 && section('questions', copy.questions, teamSummary, <MessageSquare aria-hidden='true' size={20} />, <>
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
  practiceChecks?: { complete(signal: AbortSignal): Promise<void> };
};

type ReviewError = 'load' | 'changed' | 'unconfirmed' | 'rejected' | 'practice';

function answerFingerprint(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      return Object.fromEntries(Object.entries(entry).sort(([first], [second]) => first.localeCompare(second)));
    }
    return entry;
  }) ?? '';
}

function matchesConfirmation(confirmation: IntakeReviewConfirmation, intent: IntakeReviewSendInput) {
  return confirmation.taxFilingCaseId === intent.taxFilingCaseId && confirmation.revision === intent.expectedRevision
    && confirmation.reviewToken === intent.reviewToken && confirmation.requestId === intent.requestId
    && confirmation.mode === 'local-rehearsal' && confirmation.caseStatus === 'DRAFT';
}

/** Every case, viewer and saved answer snapshot gets its own cancellable review. */
export function IntakeReviewStep(props: IntakeReviewStepProps) {
  const identity = JSON.stringify([props.viewerUserId, props.intake.taxFilingCaseId, props.intake.revision,
    answerFingerprint(props.intake.answers)]);
  return <IntakeReviewContent key={identity} {...props} />;
}

function IntakeReviewContent({ client, intake, viewerUserId, locale, onEdit, onDocuments, heading, submissionMode = false, practiceChecks }: IntakeReviewStepProps) {
  const labels = intakeLabels[locale];
  const copy = labels.Review;
  const sendCopy = submissionMode ? labels.Submission : copy;
  const caseId = intake.taxFilingCaseId;
  const revision = intake.revision;
  const answersKey = answerFingerprint(intake.answers);
  const [review, setReview] = useState<IntakeReview | null>(null);
  const [reviewCurrent, setReviewCurrent] = useState(false);
  const [busy, setBusy] = useState<'read' | 'send' | 'practice' | null>('read');
  const [error, setError] = useState<ReviewError | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [intent, setIntent] = useState<IntakeReviewSendInput | null>(null);
  const retainedIntent = useRef<IntakeReviewSendInput | null>(null);
  const request = useRef<AbortController | null>(null);
  const generation = useRef(0);

  const rememberIntent = useCallback((next: IntakeReviewSendInput | null) => {
    retainedIntent.current = next;
    setIntent(next);
  }, []);

  const refresh = useCallback(async (completeChecks?: (signal: AbortSignal) => Promise<void>) => {
    if (request.current) return;
    const controller = new AbortController();
    const epoch = ++generation.current;
    request.current = controller;
    setBusy(completeChecks ? 'practice' : 'read');
    setReviewCurrent(false);
    setError(null);
    setConfirmed(false);
    try {
      if (completeChecks) await completeChecks(controller.signal);
      controller.signal.throwIfAborted();
      const next = await client.read({ taxFilingCaseId: caseId }, controller.signal);
      controller.signal.throwIfAborted();
      if (generation.current !== epoch || request.current !== controller) return;
      if (next.viewerUserId !== viewerUserId || next.taxFilingCaseId !== caseId || next.revision !== revision
        || answerFingerprint(next.answers) !== answersKey) {
        setReview(null);
        setConfirmed(false);
        if (next.viewerUserId === viewerUserId && next.taxFilingCaseId === caseId) rememberIntent(null);
        setError('changed');
        return;
      }
      const pending = retainedIntent.current;
      if (pending && (next.confirmation && matchesConfirmation(next.confirmation, pending)
        || pending.reviewToken !== next.reviewToken)) rememberIntent(null);
      setReview(next);
      setReviewCurrent(true);
      setConfirmed(false);
      if (retainedIntent.current) setError('unconfirmed');
    } catch (cause) {
      if (!controller.signal.aborted && generation.current === epoch) {
        // Keep only the last admitted display through a transport failure.
        // Explicit denial or invalid data still removes the previous snapshot.
        if (cause instanceof IntakeRequestError && cause.statusCode < 500) setReview(null);
        setError(completeChecks ? 'practice' : 'load');
      }
    } finally {
      if (generation.current === epoch && request.current === controller) {
        request.current = null;
        setBusy(null);
      }
    }
  }, [answersKey, caseId, client, rememberIntent, revision, viewerUserId]);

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

  const ready = Boolean(reviewCurrent && review && review.gates.length === 5 && review.gates.every(gate => gate.status === 'ready')
    && review.requirements.every(requirement => requirement.status === 'complete'));
  const currentConfirmation = review?.confirmation?.reviewToken === review?.reviewToken
    && review?.confirmation?.revision === review?.revision ? review?.confirmation : null;
  const retryMatches = Boolean(review && intent && intent.taxFilingCaseId === caseId
    && intent.expectedRevision === revision && intent.reviewToken === review.reviewToken);

  async function send(retry = false) {
    if (request.current || !review || !ready || currentConfirmation) return;
    const nextIntent = retry ? retainedIntent.current : !intent && confirmed ? Object.freeze({
      taxFilingCaseId: caseId, expectedRevision: review.revision, reviewToken: review.reviewToken,
      requestId: crypto.randomUUID(), confirmed: true as const,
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
      if (result.viewerUserId !== viewerUserId || !matchesConfirmation(result.confirmation, nextIntent)) {
        throw new Error('The review confirmation does not match this request.');
      }
      setReview({ ...review, confirmation: result.confirmation });
      rememberIntent(null);
      setConfirmed(false);
    } catch (cause) {
      if (!controller.signal.aborted && generation.current === epoch) {
        if (cause instanceof IntakeRequestError && cause.statusCode < 500) {
          rememberIntent(null);
          setConfirmed(false);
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
  const { requirementTitle } = savedAnswerPresentation({ ...intake, answers }, locale);
  const missing = review?.requirements.filter(requirement => requirement.status === 'missing') ?? [];
  const pendingGates = review?.gates.filter(gate => gate.status !== 'ready') ?? [];
  const completedGates = review?.gates.filter(gate => gate.status === 'ready') ?? [];
  const confirmationDate = review?.confirmation && new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
    dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(review.confirmation.sentAt));
  const gateHelp = (gate: IntakeReview['gates'][number]) => gate.id === 'documents' && missing.length === 0
    && !review?.questions.some(question => question.code === 'missing-answers') ? copy.waitingFileChecks : copy.gateHelp[gate.id];


  return <IntakeDisclosureGroup as='section' data-intake-review data-review-current={reviewCurrent} className='intake-review' aria-busy={busy !== null}>
    <div className='intake-review-heading'>
    {heading}
    <div className='intake-review-toolbar'>
      <Button data-review-edit variant='secondary' disabled={busy !== null || intent !== null} onClick={onEdit}>
        <Pencil aria-hidden='true' size={16} />{copy.edit}
      </Button>
      <Button data-review-refresh variant='secondary' size='icon' aria-label={copy.refresh} title={copy.refresh}
        aria-disabled={busy !== null} onClick={() => { if (busy === null) void refresh(); }}><RefreshCw aria-hidden='true' size={17} /></Button>
    </div>
    </div>
    <div className='guided-intake-content' data-intake-scroll role='region' aria-labelledby='guided-intake-question'>
    <p className='account-status'>{sendCopy.practiceNotice}</p>
    {!review && <div className='intake-review-placeholder' aria-hidden='true'>
      {[0, 1, 2, 3].map(row => <div key={row} className='intake-review-placeholder-row' />)}
    </div>}
    {review && <>
      {missing.length > 0 && <ul className='intake-review-missing' aria-label={copy.beforeSend}>
        {missing.map(requirement => <li key={requirement.id} data-review-missing={requirement.id}
          data-review-requirement={requirement.id} data-review-status={requirement.status}>
          <strong>{requirementTitle(requirement)}</strong><span>{copy.requirementStatus.missing}</span>
        </li>)}
      </ul>}
      <div className='intake-review-layout'>
      <IntakeSavedPackageSummary review={review} locale={locale} />
      <div className='intake-review-send-panel'>
      {(missing.length > 0 || pendingGates.length > 0) && <section className='intake-review-attention' aria-labelledby='intake-review-before-send'>
        <h3 id='intake-review-before-send'>{copy.beforeSend}</h3>
        <ul className='intake-review-checks'>
          {pendingGates.map(gate => <li key={gate.id} data-review-gate={gate.id} data-review-status={gate.status}>
            <strong>{copy.gates[gate.id]}</strong> · {copy.gateStatus[gate.status]}
            {gate.status === 'blocked' && <p className='account-status'>{gateHelp(gate)}</p>}
          </li>)}
        </ul>
        {pendingGates.some(gate => gate.status === 'pending') && <IntakeDisclosure className='intake-review-help'>
          <summary><span>{copy.checksHelp}</span><IntakeDisclosureAction locale={locale} /></summary>
          <ul className='intake-review-checks'>{pendingGates.filter(gate => gate.status === 'pending').map(gate => <li key={gate.id}>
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
      </div>
      </div>
      {review.confirmation && <section data-review-confirmation={review.confirmation.id} className='grid gap-2' role='status'>
        <h3 className='font-semibold'>{currentConfirmation ? sendCopy.confirmationTitle : sendCopy.previousConfirmation}</h3>
        <p>{copy.confirmationDate.replace('{date}', confirmationDate || '')}</p>
        <p className='account-status'>{sendCopy.confirmationNotice}</p>
        {!currentConfirmation && <p className='account-status'>{copy.changedSinceConfirmation}</p>}
      </section>}
    </>}
    {practiceChecks && <IntakeDisclosure className='grid gap-2'>
      <summary className='cursor-pointer font-semibold'><span>{copy.practiceOptions}</span><IntakeDisclosureAction locale={locale} /></summary>
      <p className='account-status'>{copy.practiceHint}</p>
      <Button data-review-practice-checks variant='secondary' disabled={busy !== null || intent !== null}
        onClick={() => void refresh(signal => practiceChecks.complete(signal))}>{busy === 'practice' ? copy.checking : copy.completeChecks}</Button>
    </IntakeDisclosure>}
    </div>
    <footer className='intake-review-actions'>
        <div className='intake-review-confirmation-input'>
        <label className='flex min-h-11 items-center gap-2' htmlFor='intake-review-confirm'>
          <input id='intake-review-confirm' data-review-confirm type='checkbox' checked={confirmed || Boolean(currentConfirmation)}
            disabled={busy !== null || !ready || intent !== null || Boolean(currentConfirmation)}
            aria-describedby='intake-review-confirm-hint' onChange={event => setConfirmed(event.target.checked)} />
          {copy.confirm}
        </label>
        </div>
        <div className='account-action-row'>
        <Button data-review-documents variant='secondary' aria-label={copy.documents} disabled={busy !== null || intent !== null} onClick={onDocuments}>
          <FileText aria-hidden='true' size={16} />{copy.documentsShort}
        </Button>
        {intent ? <Button data-review-retry disabled={busy !== null || !ready || !retryMatches} onClick={() => void send(true)}>
          {busy === 'send' ? sendCopy.sending : copy.retry}
        </Button> : <Button data-review-send disabled={busy !== null || !ready || !confirmed || Boolean(currentConfirmation)} onClick={() => void send()}>
          {busy === 'send' ? sendCopy.sending : review?.confirmation ? copy.sendChanges : sendCopy.send}
        </Button>}
        </div>
        <div className='intake-review-feedback' aria-live='polite'>
          {error ? <p role='alert' className='account-status' data-tone='error'>{copy.errors[error]}</p>
            : <p id='intake-review-confirm-hint' className='account-status'>{busy === 'read' ? copy.loading : sendCopy.confirmHint}</p>}
          {error && <span id='intake-review-confirm-hint' className='sr-only'>{sendCopy.confirmHint}</span>}
        </div>
    </footer>
  </IntakeDisclosureGroup>;
}
