'use client';

import dynamic from 'next/dynamic';
import { useState, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import { Link } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import type { DashboardLabels } from './labels';
import type { AccountProfile } from '../authentication/account-contract';
import type { PracticeAuthorizationBinding } from '../client-identity/practice-authorization-contracts';
import { clientIdentityLabels } from '../client-identity/labels';
import { clientRequestedFilesPath } from '../tax-filing-cases/client-routes';
import { isRequestedPageHref, isReviewedReturnCopyHref, isSubmissionReceiptHref, officialFilingReferences,
  type ClientCaseAction, type ClientCaseViewRecord, type ClientReturnResult } from './case-view-contract';
import { ReturnCorrectionAction } from './return-correction';
import { PreparationFeeActions } from './preparation-fee-actions';
import './case-view.css';

const PracticeAuthorizationPanel = dynamic(() => import('../client-identity/panel').then(module => module.ClientPracticeAuthorizationPanel));

function knownCents(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0;
}

/** Navigation stays on this app. The owning service supplies every allowed action. */
function localAction(href: string): boolean {
  return /^\/(?:dashboard|api\/tax-filing-cases)(?:\/[a-z0-9_-]+)*\/?$/iu.test(href)
    || /^#[a-z][a-z0-9-]*$/u.test(href);
}

function currency(cents: number, locale: Locale): string {
  return new Intl.NumberFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
    style: 'currency', currency: 'USD', minimumFractionDigits: 2,
  }).format(cents / 100);
}

function displayDate(value: string, locale: Locale, timeZone: 'UTC' | 'local' = 'UTC'): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? null : new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
    dateStyle: 'long', timeZone: timeZone === 'local' ? undefined : timeZone,
  }).format(date);
}

function resultKnown(result: ClientReturnResult): boolean {
  return knownCents(result.amountCents) && result.outcome !== 'unknown'
    && (result.outcome === 'even' ? result.amountCents === 0 : result.amountCents > 0);
}

function CaseAction({ action, labels, primary = false, replacement = false }: {
  action: ClientCaseAction;
  labels: DashboardLabels['caseView'];
  primary?: boolean;
  replacement?: boolean;
}) {
  return <Button asChild variant={primary ? 'primary' : 'secondary'}>
    <Link href={action.href} prefetch={false}>{replacement ? labels.openReplacement : labels.actions[action.kind]}</Link>
  </Button>;
}

function PracticeAuthorizationEntry({ viewer, binding, locale, label, onAccessDenied, approvedCopyFallback }: {
  viewer: AccountProfile['viewer'];
  binding: PracticeAuthorizationBinding;
  locale: Locale;
  label: string;
  approvedCopyFallback?: ReactNode;
  onAccessDenied?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return <details className='dashboard-practice-authorization' onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{label}</summary>
    {open && <PracticeAuthorizationPanel viewerUserId={viewer.userId} viewerSessionId={viewer.sessionId}
      binding={binding} locale={locale} onAccessDenied={onAccessDenied} approvedCopyFallback={approvedCopyFallback} />}
  </details>;
}

export function ClientCaseView({ record, viewer, locale, labels, onRetry, onAccessDenied, correction, embedded = false }: {
  record: ClientCaseViewRecord;
  viewer?: AccountProfile['viewer'];
  onAccessDenied?: () => void;
  locale: Locale;
  labels: DashboardLabels['caseView'];
  onRetry?: () => void;
  correction?: { isCurrent: () => boolean; refresh: (recordedAt?: string) => void; admissionKey?: string };
  embedded?: boolean;
}) {
  const Title = embedded ? 'h2' : 'h1';
  const Subheading = embedded ? 'h3' : 'h2';
  const review = record.returnReview;
  const submission = record.savedSubmission;
  const sentDate = submission ? displayDate(submission.sentAt, locale) : null;
  const acknowledged = submission?.matchesCurrentPackage === true && sentDate !== null;
  const screenState = review.state === 'sent' && !acknowledged ? 'unavailable' : review.state;
  const approved = review.state === 'ready' ? review : null;
  const customer = record.filingMode === 'customer';
  const checkout = customer && viewer && correction ? approved?.preparationFeeCheckout : undefined;
  const practice = approved?.practiceAuthorization;
  const practiceNextSteps = approved?.practiceNextSteps === true;
  const figuresComplete = approved !== null && approved.results.length > 0
    && approved.results.some(result => result.jurisdiction === 'federal')
    && approved.results.every(resultKnown);
  const previewFee = practiceNextSteps && figuresComplete && knownCents(approved.agreedPreparationFeeCents)
    && approved.agreedPreparationFeeCents > 0 && approved.results.some(result => result.outcome !== 'even');
  const actions = record.actions.filter(action => (screenState === 'replacement' && action.kind === 'correct'
    ? isRequestedPageHref(action.href) : localAction(action.href))
    && (['documents', 'conversation', 'correct', 'decline', 'followUp'].includes(action.kind) || approved !== null)
    && (action.kind !== 'sign' || figuresComplete));
  const requestedAction = actions.find(action => action.kind === record.nextAction);
  const copyHref = approved?.protectedCopyHref;
  // Only the isolated signing rehearsal has a single review entry for
  // both originals. Ordinary return downloads remain available as before.
  const copy = process.env.NODE_ENV === 'development' && process.env.NEXT_PUBLIC_JAMBO_LOCAL_SIGNING === 'fictional'
    && viewer && practice && copyHref && isReviewedReturnCopyHref(copyHref) ? new URLSearchParams(copyHref.split('?')[1]) : null;
  const inlineReview = copy && practice && copy.get('taxFilingCaseId') === practice.taxFilingCaseId
    && copy.get('returnVersionId') === practice.returnVersionId && copy.get('reviewRevision') === String(practice.reviewRevision);
  const ordinaryCopy = copyHref && isReviewedReturnCopyHref(copyHref) ? <Button asChild variant='secondary'>
    <a href={copyHref}>{labels.openCopy}</a>
  </Button> : <p className='dashboard-caption'>{labels.copyUnavailable}</p>;
  const next = ['documents', 'review', 'sign', 'correct'].includes(record.nextAction) && !requestedAction ? 'wait' : record.nextAction;
  const primary = next === record.nextAction ? requestedAction : undefined;
  const date = approved ? displayDate(approved.approvedOn, locale, 'local') : null;
  const requestedChangeAt = review.state === 'changed' && review.requestedChangeAt
    ? displayDate(review.requestedChangeAt, locale) : null;
  const fileRequest = record.privateFileRequest;
  const fileRequestHref = fileRequest ? clientRequestedFilesPath(fileRequest.taxFilingCaseId, fileRequest.requestId) : null;
  const filesNeeded = fileRequestHref !== null && fileRequest?.status === 'awaiting-files';
  const fileRequestAction = fileRequestHref && <Button asChild variant={filesNeeded ? 'primary' : 'secondary'}>
    <Link href={fileRequestHref} prefetch={false}>{filesNeeded ? labels.fileRequest.upload : labels.fileRequest.view}</Link>
  </Button>;

  return <section className={embedded ? 'client-dashboard dashboard-case-view mb-6' : 'client-dashboard dashboard-case-view'} data-return-state={screenState}>
    <header className='dashboard-case-heading'>
      <p className='dashboard-kicker'>{labels.title.replace('{year}', String(record.taxYear))}</p>
      <Title className='dashboard-title'>{labels.state[screenState].title}</Title>
      {requestedChangeAt ? <p className='dashboard-hero-description' id='dashboard-correction-confirmation' role='status' tabIndex={-1}>
        {labels.correction.saved.replace('{date}', requestedChangeAt)}
      </p> : <p className='dashboard-hero-description'>{labels.state[screenState].body}</p>}
    </header>

    <div className='dashboard-case-layout'>
      <aside className='dashboard-case-next' aria-labelledby='dashboard-next-heading'>
        <Subheading id='dashboard-next-heading'>{labels.nextTitle}</Subheading>
        {filesNeeded ? <p className='dashboard-case-next-title'>{labels.fileRequest.awaiting}</p>
          : screenState !== 'unavailable' && screenState !== 'replacement' && <>
          <p className='dashboard-case-next-title'>{labels.action[next]}</p>
          <p>{approved && (next === 'review' || next === 'followUp') && actions.some(action => action.kind === 'conversation')
            ? labels.correction.followUp : labels.actionBody[next]}</p>
        </>}
        <div className='dashboard-case-actions'>
          {filesNeeded && fileRequestAction}
          {primary && <CaseAction action={primary} labels={labels} primary={!filesNeeded} replacement={screenState === 'replacement'} />}
          {screenState === 'unavailable' && onRetry && <Button onClick={onRetry}>{labels.actions.retry}</Button>}
          {actions.filter(action => action !== primary && ['documents', 'conversation', 'correct', 'decline', 'followUp'].includes(action.kind)).map(action =>
            <CaseAction key={action.kind} action={action} labels={labels} />)}
        </div>
        {!filesNeeded && fileRequestAction && <div className='grid justify-items-start gap-2 border-t border-border pt-3'>
          <p className='dashboard-caption'>{labels.fileRequest.received}</p>
          {fileRequestAction}
        </div>}
      </aside>

      <div className='dashboard-case-main'>
        {submission && sentDate && <section className='dashboard-filing-updates dashboard-submission-receipt' aria-labelledby='dashboard-receipt-heading'>
          <Subheading id='dashboard-receipt-heading'>
            {submission.matchesCurrentPackage === true ? labels.submissionReceipt : labels.previousReceipt}
          </Subheading>
          <dl className='dashboard-filing-list'><div>
            <dt>{labels.sentOn}</dt>
            <dd><time dateTime={submission.sentAt}>{sentDate}</time></dd>
          </div></dl>
          {submission.receiptHref && isSubmissionReceiptHref(submission.receiptHref) && <div>
            <Button asChild variant='secondary'>
              <Link href={submission.receiptHref} prefetch={false}>{labels.openReceipt}</Link>
            </Button>
          </div>}
        </section>}
        {screenState === 'documents' && record.receivedFileCount !== undefined
          && Number.isSafeInteger(record.receivedFileCount) && record.receivedFileCount >= 0
          && <section className='dashboard-filing-updates'>
            <dl className='dashboard-filing-list'><div>
              <dt>{labels.filesReceived}</dt><dd>{record.receivedFileCount}</dd>
            </div></dl>
            <p className='dashboard-caption'>{labels.documentsBody}</p>
          </section>}
        {approved && <section className='dashboard-return-summary' aria-labelledby='dashboard-results-heading'>
          <header className='dashboard-return-heading'>
            <Subheading id='dashboard-results-heading' tabIndex={-1}>{labels.resultsTitle}</Subheading>
            {date && <p className='dashboard-caption'>
              <time dateTime={approved.approvedOn}>{labels.approvedOn.replace('{date}', date)}</time>
            </p>}
          </header>
          {practiceNextSteps && <p className='dashboard-caption'>{labels.sample}</p>}
          <dl className='dashboard-return-results'>
            {approved.results.map((result, index) => {
              const known = resultKnown(result);
              const nextStep = practiceNextSteps && known && result.outcome !== 'even'
                ? labels.practiceNextSteps[result.outcome === 'refund' ? 'refund'
                  : result.jurisdiction === 'federal' ? 'federalDue' : 'stateDue'] : null;
              return <div className='dashboard-result' key={index}>
                <dt>{result.jurisdiction === 'federal' ? labels.federal : result.stateName}</dt>
                <dd>
                  <span className='dashboard-result-amount'>
                    {known ? currency(result.amountCents!, locale) : labels.unknown}
                  </span>
                  {known && <span className='dashboard-caption'>{labels[result.outcome]}</span>}
                  {nextStep && <span className='dashboard-result-next-step'>{nextStep}</span>}
                </dd>
              </div>;
            })}
          </dl>
          <div className='dashboard-preparation-fee'>
            <dl><dt>{checkout ? labels.customer.feeTerms.fee : labels.preparationFee}</dt><dd>
              {knownCents(approved.agreedPreparationFeeCents)
                ? currency(approved.agreedPreparationFeeCents, locale) : customer ? labels.customer.noAgreedFee : labels.unknown}
            </dd></dl>
            {checkout && viewer && correction && knownCents(approved.agreedPreparationFeeCents) ? <PreparationFeeActions
              key={JSON.stringify([correction.admissionKey, viewer.userId, viewer.sessionId, checkout])}
              viewer={{ ...checkout, expectedViewerUserId: viewer.userId, expectedViewerSessionId: viewer.sessionId }}
              amountCents={approved.agreedPreparationFeeCents} formattedAmount={currency(approved.agreedPreparationFeeCents, locale)}
              initialStatus={approved.feePaymentStatus} locale={locale} labels={labels}
              isCurrent={correction.isCurrent} refresh={correction.refresh} onAccessDenied={onAccessDenied} />
              : customer ? knownCents(approved.agreedPreparationFeeCents) && approved.agreedPreparationFeeCents > 0 && <p className='dashboard-caption'
              data-fee-status={approved.feePaymentStatus}>
              {approved.feePaymentStatus ? labels.customer.feeStatus[approved.feePaymentStatus] : labels.customer.feeStatusUnavailable}
            </p> : (!practiceNextSteps || knownCents(approved.agreedPreparationFeeCents))
              && <p className='dashboard-caption'>{labels.feesBody}</p>}
            {previewFee && <div className='dashboard-fee-preview'>
              <p>{labels.practiceNextSteps.feePreview}</p>
              <p className='dashboard-caption'>{labels.practiceNextSteps.feePreviewBody}</p>
            </div>}
          </div>
          <div className='dashboard-copy-actions'>
            {!inlineReview && ordinaryCopy}
            {correction && viewer && approved.correctionRequest && <ReturnCorrectionAction
              key={JSON.stringify([correction.admissionKey, viewer.userId, viewer.sessionId, approved.correctionRequest])}
              binding={approved.correctionRequest} viewer={viewer} labels={labels} {...correction} onAccessDenied={onAccessDenied} />}
            {actions.filter(action => action !== primary && ['review', 'sign'].includes(action.kind))
              .map(action => <CaseAction key={action.kind} action={action} labels={labels} />)}
          </div>
        </section>}

        {viewer && practice && <PracticeAuthorizationEntry
          key={JSON.stringify([viewer.userId, viewer.sessionId, practice.taxFilingCaseId, practice.returnVersionId, practice.reviewRevision])}
          viewer={viewer} binding={practice} locale={locale}
          label={inlineReview ? clientIdentityLabels[locale].practice.reviewSigning : labels.practiceAuthorization}
          approvedCopyFallback={inlineReview ? ordinaryCopy : undefined}
          onAccessDenied={onAccessDenied} />}

        {screenState !== 'replacement' && <section className='dashboard-filing-updates' aria-labelledby='dashboard-filing-heading'>
          <Subheading id='dashboard-filing-heading' tabIndex={-1}>
            {record.filingMode === 'practice' ? labels.practiceFilingTitle : labels.filingTitle}
          </Subheading>
          {record.filingUpdates.length ? <dl className='dashboard-filing-list'>
            {record.filingUpdates.map((update, index) => <div key={index}>
              <dt>{update.jurisdiction === 'federal' ? labels.federal : update.stateName}</dt>
              <dd data-filing-status={update.status} className={update.officialReference ? 'text-end' : undefined}>
                {labels.statuses[update.status]}
                {update.needsCorrection && <span className='dashboard-filing-correction'>{labels.correctionNeeded}</span>}
                {update.officialReference && <div>
                  <a href={officialFilingReferences[update.officialReference]} referrerPolicy='no-referrer'
                    className='inline-grid min-h-11 content-center text-primary underline underline-offset-4'>
                    {labels.customer.official[update.officialReference]}
                  </a>
                </div>}
              </dd>
            </div>)}
          </dl> : <p className='dashboard-caption'>{customer ? labels.customer.noFilingUpdates : labels.noFilingUpdates}</p>}
        </section>}
      </div>
    </div>
  </section>;
}

export function ClientCaseViewSkeleton({ title, resultRows = 2 }: { title: string; resultRows?: number }) {
  return <section className='client-dashboard dashboard-case-view' aria-busy='true'>
    <h1 className='sr-only'>{title}</h1>
    <div className='dashboard-case-heading' aria-hidden='true'>
      <span className='dashboard-skeleton-fill h-4 w-32 rounded-md' />
      <span className='dashboard-skeleton-fill h-12 w-full max-w-96 rounded-md' />
      <span className='dashboard-skeleton-fill h-5 w-full max-w-80 rounded-md' />
    </div>
    <div className='dashboard-case-layout' aria-hidden='true'>
      <div className='dashboard-case-next'>
        <span className='dashboard-skeleton-fill h-5 w-32 rounded-md' />
        <span className='dashboard-skeleton-fill h-5 w-full rounded-md' />
        <span className='dashboard-skeleton-fill h-11 w-full rounded-lg' />
      </div>
      <div className='dashboard-case-main'>
        <div className='dashboard-filing-updates'>
          <span className='dashboard-skeleton-fill h-6 w-40 rounded-md' />
          <span className='dashboard-skeleton-fill h-5 w-full max-w-64 rounded-md' />
          <span className='dashboard-skeleton-fill h-11 w-44 rounded-lg' />
        </div>
        <div className='dashboard-return-summary'>
          <span className='dashboard-skeleton-fill h-6 w-48 rounded-md' />
          <div className='dashboard-return-results'>{Array.from({ length: resultRows }, (_, row) =>
            <div key={row} className='dashboard-result grid gap-3'>
              <span className='dashboard-skeleton-fill h-5 w-28 rounded-md' />
              <span className='dashboard-skeleton-fill h-9 w-36 rounded-md' />
            </div>)}</div>
          <span className='dashboard-skeleton-fill h-16 w-full rounded-md' />
          <span className='dashboard-skeleton-fill h-11 w-56 max-w-full rounded-lg' />
        </div>
      </div>
    </div>
  </section>;
}
