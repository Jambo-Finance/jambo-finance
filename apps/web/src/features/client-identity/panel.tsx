'use client';

import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import { Link } from '@/localization/navigation';
import { reviewedReturnPath } from '../client-dashboard/case-view-contract';
import { dashboardLabels } from '../client-dashboard/labels';
import type { IdentityClient } from './contracts';
import { createIdentityController, createPracticeAuthorizationController } from './controller';
import { createIdentityClient, createPracticeAuthorizationClient } from './http-client';
import { clientIdentityLabels } from './labels';
import { PracticeFilingForm } from './practice-filing-form';
import { fictionalSigningEnabled, PracticeSigning } from './practice-signing';
import type { PracticeAuthorizationBinding, PracticeAuthorizationClient, PracticeAuthorizationExpected, PracticeSigningStep } from './practice-authorization-contracts';
import './identity.css';

/** Host mounts only inside current account access and keys by its native session. */
export function ClientIdentityPanel({ viewerUserId, taxFilingCaseId, locale, onAccessDenied, onBeforeNavigate, client }: {
  viewerUserId: string;
  taxFilingCaseId: string;
  locale: 'en' | 'sw';
  onAccessDenied?: () => void;
  onBeforeNavigate?: () => boolean;
  client?: IdentityClient;
}) {
  const [controller] = useState(() => createIdentityController(client ?? createIdentityClient()));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const labels = clientIdentityLabels[locale];
  const headingId = useId();
  useEffect(() => {
    controller.setOnAccessDenied(onAccessDenied);
    return () => controller.setOnAccessDenied(undefined);
  }, [controller, onAccessDenied]);
  useEffect(() => {
    void controller.open(viewerUserId, taxFilingCaseId);
    // Strict Mode may remount this retained controller; cleanup conceals only.
    return () => controller.conceal();
  }, [controller, viewerUserId, taxFilingCaseId]);
  // Render-time binding prevents a changed prop from showing the old private
  // result for even one render before the effect aborts and reloads it.
  const status = state.phase === 'ready' && state.status?.viewerUserId === viewerUserId
    && state.status.taxFilingCaseId === taxFilingCaseId ? state.status : null;
  const busy = state.phase === 'checking' || state.phase === 'concealed' || state.phase === 'ready' && !status;
  const message = status ? labels.states[status.state] : null;
  const submittedAt = status?.submission?.submittedAt;
  return <section className='client-identity' aria-labelledby={headingId} aria-busy={busy}>
    <h2 id={headingId}>{labels.title}</h2><p>{labels.description}</p><p className='identity-note'>{labels.emailNote}</p>
    <div role='status' aria-live='polite' aria-atomic='true' className='identity-status'>
      {busy ? <p>{labels.loading}</p> : message && <><h3>{message.title}</h3><p>{message.description}</p></>}
    </div>
    {state.phase === 'unavailable' && <p role='alert' className='identity-error'>{labels.unavailable}</p>}
    {status && <>
      <dl className='identity-facts'><div><dt>{labels.taxYear}</dt><dd>{status.taxYear}</dd></div>
        {submittedAt && <div><dt>{labels.submittedOn}</dt><dd><time dateTime={submittedAt}>
          {new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
            year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short',
          }).format(new Date(submittedAt))}
        </time></dd></div>}
      </dl>
      {status.state === 'corrections-requested' && status.submission?.correctionReason && <div className='identity-corrections'>
        <h3>{labels.correctionReason}</h3><p>{status.submission.correctionReason}</p>
      </div>}
      {/* No collection adapter exists. Even collectionEnabled=true must not
          manufacture a form/file picker or an operator artifact-ID field. */}
      <p>{labels.collectionUnavailable}</p><p>{labels.taxDocumentsUnavailable}</p><p className='identity-note'>{labels.scopeNote}</p>
    </>}
    <div className='identity-actions'>
      <Button variant='secondary' disabled={busy} onClick={() => void controller.refresh()}>{state.phase === 'unavailable' ? labels.retry : labels.refresh}</Button>
      <Button asChild variant='secondary'><Link href='/account/support' onClick={event => {
        if (!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey
          && !event.shiftKey && !event.altKey && onBeforeNavigate?.() === false) event.preventDefault();
      }}>{labels.getHelp}</Link></Button>
    </div>
  </section>;
}

function practiceCopyHref({ taxFilingCaseId, returnVersionId, reviewRevision }: PracticeAuthorizationExpected, artifactVersionId: string) {
  return `${reviewedReturnPath}?${new URLSearchParams({ taxFilingCaseId, returnVersionId,
    reviewRevision: String(reviewRevision), artifactVersionId, practice: '1' })}`;
}

/** The Account host owns admission and concealment. This separate practice
 * action consumes only a current approved-return binding and explicit grant. */
export function ClientPracticeAuthorizationPanel({ viewerUserId, viewerSessionId, binding, locale, approvedReturnCopyLabel, approvedCopyFallback,
  onAccessDenied, onSigningStepChange, client }: {
  viewerUserId: string;
  viewerSessionId: string;
  binding: PracticeAuthorizationBinding;
  locale: 'en' | 'sw';
  approvedReturnCopyLabel?: string;
  approvedCopyFallback?: ReactNode;
  onSigningStepChange?: (status: PracticeSigningStep | null) => void;
  onAccessDenied?: () => void;
  client?: PracticeAuthorizationClient;
}) {
  const [controller] = useState(() => createPracticeAuthorizationController(client ?? createPracticeAuthorizationClient()));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const { taxFilingCaseId, returnVersionId, reviewRevision } = binding;
  const common = clientIdentityLabels[locale], labels = common.practice;
  const headingId = useId(), noteId = useId(), confirmationId = useId();
  useEffect(() => {
    controller.setOnAccessDenied(onAccessDenied);
    return () => controller.setOnAccessDenied(undefined);
  }, [controller, onAccessDenied]);
  useEffect(() => {
    const input = { taxFilingCaseId, returnVersionId, reviewRevision,
      expectedViewer: { userId: viewerUserId, sessionId: viewerSessionId } };
    const visibility = () => {
      if (document.visibilityState === 'hidden') controller.conceal();
      else void controller.open(input);
    };
    document.addEventListener('visibilitychange', visibility);
    visibility();
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      controller.conceal();
    };
  }, [controller, viewerUserId, viewerSessionId, taxFilingCaseId, returnVersionId, reviewRevision]);
  const admitted = state.binding;
  const bound = admitted?.expectedViewer.userId === viewerUserId && admitted.expectedViewer.sessionId === viewerSessionId
    && admitted.taxFilingCaseId === binding.taxFilingCaseId && admitted.returnVersionId === binding.returnVersionId
    && admitted.reviewRevision === binding.reviewRevision;
  const status = bound ? state.status : null;
  const busy = !bound || state.phase === 'concealed' || state.phase === 'checking' || state.phase === 'saving';
  const expected = status?.expected, receipt = status?.currentReceipt ?? status?.latestReceipt;
  const changed = state.error === 'PRACTICE_AUTHORIZATION_CHANGED' || state.error === 'IDENTITY_CHANGED'
    || state.error === 'REQUEST_KEY_REUSED';
  const quiz = status?.verification;
  const filing = quiz?.step === 'details' ? quiz : null;
  const review = quiz?.step === 'review' ? quiz : null;
  const bothOpened = review?.returnOpened && review.formOpened;
  const question = useRef<HTMLHeadingElement>(null);
  const attempt = quiz?.step === 'question' ? quiz.attemptId : null;
  useEffect(() => {
    if (fictionalSigningEnabled && attempt && !document.hidden) question.current?.focus();
  }, [attempt]);
  const copyLabel = approvedReturnCopyLabel ?? (quiz ? dashboardLabels[locale].caseView.openCopy : null);
  // Some browsers download the attachment without leaving the page. Refresh
  // once in that case. The server alone decides whether delivery succeeded.
  function afterDownload() {
    if (!review || bothOpened) return;
    window.setTimeout(() => {
      const current = controller.getSnapshot();
      if (current.phase === 'ready' && current.status?.verification === review
        && document.visibilityState === 'visible') void controller.refresh();
    }, 1200);
  }
  const canConfirm = !fictionalSigningEnabled && (!quiz || quiz.step === 'passed');
  function practiceNotice() {
    if (state.phase === 'uncertain') return labels.uncertain;
    if (!status) return null;
    if (status.state === 'practice-recorded') return labels.recorded;
    if (quiz?.step === 'locked') return labels.quizLocked;
    if (quiz?.step === 'blocked') return labels.quizBlocked;
    if (quiz?.step === 'passed') return labels.quizPassed;
    if (quiz?.step === 'question' && quiz.failures) return quiz.failures === 2 ? labels.quizLast : labels.quizRetry;
    if (status.state === 'return-changed') return expected ? labels.changedReady : labels.changed;
    if (status.state === 'return-not-ready') return labels.notReady;
    return quiz ? null : labels.ready;
  }
  const notice = practiceNotice();
  const date = receipt ? new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short',
  }).format(new Date(receipt.confirmedAt)) : null;
  const originalLinks = !fictionalSigningEnabled && !filing && copyLabel && state.phase === 'ready' && expected &&
    <div className='identity-actions'>
      <Button asChild variant='secondary'>
        <a onClick={afterDownload}
          href={practiceCopyHref(expected, expected.returnCopy.artifactVersionId)}>{copyLabel}</a>
      </Button>
      <Button asChild variant='secondary'>
        <a onClick={afterDownload}
          href={practiceCopyHref(expected, expected.form8879.artifactVersionId)}>{labels.form8879}</a>
      </Button>
    </div>;
  const panel = (originals: ReactNode) => <section className='client-identity' data-practice-authorization aria-labelledby={headingId} aria-busy={busy}>
    <h2 id={headingId}>{filing ? common.filingDetails.title : labels.title}</h2>
    {review && expected?.identityInputRevision === 1 && <p role='status'>{common.filingDetails.saved}</p>}
    {!filing && <p role='status'>{review && !bothOpened
      ? review.returnOpened ? labels.reviewForm : review.formOpened ? labels.reviewReturn : labels.reviewBoth
      : labels.description}</p>}
    <p id={noteId} className='identity-note'>{labels.scopeNote}</p>
    <div role='status' aria-live='polite' aria-atomic='true' className='identity-status'>
      {busy ? <p>{state.phase === 'saving' ? labels.saving : labels.loading}</p> : notice && <p>{notice}</p>}
    </div>
    {bound && state.phase === 'unavailable' && <p role='alert' className='identity-error'>
      {changed ? labels.changed : state.error === 'FORBIDDEN' ? labels.forbidden : labels.unavailable}
    </p>}
    {filing && expected && <PracticeFilingForm key={JSON.stringify([viewerUserId, viewerSessionId, expected.signerGrantId,
      expected.approvalEventId, expected.form8879.artifactVersionId])} locale={locale} sample={filing.sample} idPdf={filing.idPdf}
      pending={busy} onSave={details => void controller.saveDetails(details)} />}
    {status && !filing && <dl className='identity-facts'>
      {expected && <>
        <div><dt>{common.taxYear}</dt><dd>{expected.taxYear}</dd></div>
        <div><dt>{labels.returnVersion}</dt><dd>{expected.returnRevision}</dd></div>
        <div><dt>{labels.reviewVersion}</dt><dd>{expected.reviewRevision}</dd></div>
        <div><dt>{labels.form}</dt><dd>{labels.form8879}</dd></div>
      </>}
      {receipt && date && <div><dt>{status.currentReceipt ? labels.savedOn : labels.priorOn}</dt>
        <dd><time dateTime={receipt.confirmedAt}>{date}</time></dd>
      </div>}
    </dl>}
    {originals}
    {bothOpened && <div className='identity-actions'>
      <Button type='button' disabled={busy || state.phase !== 'ready'} onClick={() => void controller.acknowledgeReview()}>
        {labels.reviewed}
      </Button>
    </div>}
    {quiz?.step === 'question' && <div className='identity-practice-form' role='group' aria-labelledby={confirmationId}>
      <h3 id={confirmationId} ref={question} tabIndex={-1}>{labels.question}</h3>
      <p>{labels.quizHint.replace('{city}', quiz.city)}</p>
      <div className='identity-actions'>
        {(['Austin', 'Dallas'] as const).map(city => <Button key={city} type='button' variant='secondary'
          disabled={busy || state.phase !== 'ready'} onClick={() => void controller.answerQuiz(city)}>{city}</Button>)}
      </div>
    </div>}
    {status && expected && !status.currentReceipt && canConfirm && <form className='identity-practice-form' onSubmit={event => {
      event.preventDefault();
      if (!busy && state.phase === 'ready') void controller.confirm();
    }}>
      <label className='identity-practice-confirmation' htmlFor={confirmationId}>
        <input id={confirmationId} type='checkbox' checked={state.confirmed} disabled={busy || state.phase !== 'ready'}
          aria-describedby={noteId} onChange={event => controller.setConfirmed(event.target.checked)} />
        <span>{labels.checkbox}</span>
      </label>
      <div className='identity-actions'>
        {state.phase === 'uncertain'
          ? <Button type='button' onClick={() => void controller.retry()}>{labels.retry}</Button>
          : <Button type='submit' disabled={busy || state.phase !== 'ready' || !state.confirmed}>
            {state.phase === 'saving' ? labels.saving : labels.save}
          </Button>}
      </div>
    </form>}
    {!filing && <div className='identity-actions'>
      <Button variant='secondary' disabled={busy} onClick={() => void controller.refresh()}>{common.refresh}</Button>
    </div>}
  </section>;
  if (!fictionalSigningEnabled || !admitted || !expected || filing) {
    return panel(fictionalSigningEnabled && bound && !busy && !expected ? approvedCopyFallback : originalLinks);
  }
  // A new browser session must rediscover an existing Part II action before
  // asking for a quiz. Unsigned spouses still complete the original review.
  const passed = quiz?.step === 'passed';
  return <PracticeSigning key={JSON.stringify([admitted, expected.signerGrantId, expected.signerGrantRevision,
    expected.approvalEventId, expected.returnCopy.artifactVersionId, expected.form8879.artifactVersionId, passed])}
    audience='client' entry={admitted} locale={locale} passed={passed}
    verificationStep={quiz?.step} onSigningStepChange={onSigningStepChange}
    taxYear={expected.taxYear} returnRevision={expected.returnRevision}
    approvedCopyFallback={approvedCopyFallback}
    originals={{ return: expected.returnCopy.artifactVersionId, form: expected.form8879.artifactVersionId }}
    review={review} onDisplayed={controller.previewDisplayed} onReviewed={controller.acknowledgeReview}
    pending={state.phase !== 'ready'}
    isCurrent={() => controller.getSnapshot().binding === admitted} onAccessDenied={onAccessDenied}>
    {panel}
  </PracticeSigning>;
}
