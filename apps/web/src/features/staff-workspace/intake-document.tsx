'use client';

import { useId } from 'react';
import { Timestamp } from '@/components/formatting/timestamp';
import { IntakeSavedPackageSummary } from '@/features/client-account/intake-review';
import { intakeLabels } from '@/features/client-account/labels';
import type { StaffIntakeSubmissionDetail } from '@/features/client-account/intake-contracts';
import { CaseReference } from '@/features/tax-filing-cases/case-reference';
import { conversationListLabels } from '@/features/tax-filing-cases/list-labels';
import type { WorkspaceLabels } from './labels';
import './intake-document.css';

/** A reading surface for the exact submitted package; no new data or actions. */
export function StaffIntakeDocument({ submission, locale, labels }: {
  submission: StaffIntakeSubmissionDetail['submission']; locale: 'en' | 'sw'; labels: WorkspaceLabels;
}) {
  const id = useId(), { confirmation, review } = submission;
  const copy = labels.intakeSubmissions, summary = intakeLabels[locale].Review;
  const versions = review.versionSelection;
  const sections = [
    { id: 'household', label: summary.household }, { id: 'income', label: summary.income },
    { id: 'files', label: summary.files },
    ...(review.questions.length ? [{ id: 'questions', label: summary.questions }] : []),
    ...(versions ? [{ id: 'versions', label: copy.versions }] : []),
  ];
  return <div className='staff-intake-reader'>
    <nav className='workspace-panel staff-intake-document-index' aria-label={copy.contents}>
      <h2>{copy.contents}</h2><ol>{sections.map(section => <li key={section.id}>
        <a href={`#${id}-${section.id}`}>{section.label}</a>
      </li>)}</ol>
    </nav>
    <article className='staff-intake-document' aria-label={copy.detailTitle} data-staff-intake-snapshot>
      <header className='staff-intake-document-header' data-staff-intake-confirmation={confirmation.id}>
        <p className='staff-intake-document-year'>{conversationListLabels[locale].taxYear} {review.taxYear}</p>
        <CaseReference value={review.taxFilingCaseId} />
        <dl className='staff-intake-document-meta'>
          <div><dt>{copy.sentAt}</dt><dd><Timestamp value={confirmation.sentAt} locale={locale} /></dd></div>
          <div><dt>{copy.revision}</dt><dd>{review.revision}</dd></div>
        </dl>
        <p className='staff-intake-document-note'>{copy.savedCopy}</p>
      </header>
      <IntakeSavedPackageSummary review={review} locale={locale} showClientHint={false}
        presentation='document' sectionIdPrefix={id} />
      {versions && <section className='intake-document-section staff-intake-document-versions'
        id={`${id}-versions`} aria-labelledby={`${id}-versions-title`} tabIndex={-1} data-staff-intake-versions>
        <h2 id={`${id}-versions-title`}>{copy.versions}</h2>
        <dl className='staff-intake-document-meta'>
          <div><dt>{copy.rulesVersion}</dt><dd>{versions.ruleVersion}</dd></div>
          <div><dt>{copy.mappingVersion}</dt><dd>{versions.mappingVersion ?? copy.noMapping}</dd></div>
        </dl>
      </section>}
    </article>
  </div>;
}
