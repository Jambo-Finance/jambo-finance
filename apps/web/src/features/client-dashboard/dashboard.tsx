'use client';

import dynamic from 'next/dynamic';
import { useSearchParams } from 'next/navigation';
import { useLayoutEffect, useRef, useState, useSyncExternalStore, useTransition } from 'react';
import { Button } from '@/components/controls/button';
import { Link, useRouter } from '@/localization/navigation';
import { useClientAccount } from '../client-account/context';
import { WindowArtwork } from '../client-account/intake-chapter-artwork';
import type { AccountProfile } from '../authentication/account-contract';
import type { PracticeAuthorizationBinding, PracticeSigningStep } from '../client-identity/practice-authorization-contracts';
import { shortCaseReference } from '../tax-filing-cases/case-reference';
import { ClientConversationLink } from '../tax-filing-cases/client-conversation-link';
import { clientCaseIntakePath, clientIntakePath, readClientPracticeReturnSelection } from '../tax-filing-cases/client-routes';
import { useDashboardGreeting } from './greeting';
import { dashboardLabels } from './labels';
import { ClientCaseView, ClientCaseViewSkeleton, PracticeSigningProgress } from './case-view';
import { signingStepForApproval } from './case-view-contract';
import './dashboard.css';

const intakeTaxYear = 2026;
const draftDates: Partial<Record<keyof typeof dashboardLabels, Intl.DateTimeFormat>> = {};
const PracticeAuthorizationPanel = dynamic(() => import('../client-identity/panel').then(module => module.ClientPracticeAuthorizationPanel));
type DraftAction = 'primary' | 'summary' | 'retry';

function formatDraftDate(locale: keyof typeof dashboardLabels, value: string) {
  const formatter = draftDates[locale] ??= new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });
  return formatter.format(new Date(value));
}

export function ClientDashboardSkeleton({ title, description, draftRows = 0 }: { title: string; description: string; draftRows?: number }) {
  const list = draftRows > 1;
  return <div className='client-dashboard dashboard-skeleton' data-dashboard-skeleton={list ? 'drafts' : 'hero'} aria-busy='true'>
    <h1 className='sr-only'>{title}</h1>
    {list ? <div className='dashboard-drafts dashboard-window' aria-hidden='true'>
      <div className='dashboard-window-scene'>
        <span className='dashboard-skeleton-fill h-8 w-40 max-w-full rounded-md' />
      </div>
      <div className='dashboard-window-panel support-glass support-glass-reading'>
        <div className='dashboard-draft-heading'>
          <div className='dashboard-title dashboard-skeleton-line w-full'>
            <span className='dashboard-skeleton-fill h-3/4 w-full max-w-56 rounded-md' />
          </div>
          <p className='grid w-full gap-2 py-1'>
            <span className='dashboard-skeleton-fill h-3.5 w-full rounded-md' />
            <span className='dashboard-skeleton-fill h-3.5 w-3/4 rounded-md' />
          </p>
          <p className='dashboard-draft-year'><span className='dashboard-skeleton-fill h-4 w-20 rounded-md' /></p>
        </div>
        <ul className='dashboard-draft-list'>
          {Array.from({ length: draftRows }, (_, row) => <li className='dashboard-draft-row' key={row}>
            <div className='w-full'>
              <div className='dashboard-skeleton-line dashboard-skeleton-row-title'>
                <span className='dashboard-skeleton-fill h-4 w-32 max-w-full rounded-md' />
              </div>
              <p className='dashboard-draft-progress dashboard-skeleton-line'><span className='dashboard-skeleton-fill h-3.5 w-28 max-w-full rounded-md' /></p>
              <p className='dashboard-caption dashboard-skeleton-line'><span className='dashboard-skeleton-fill h-3.5 w-40 max-w-full rounded-md' /></p>
            </div>
            <div className='dashboard-draft-actions w-full'>
              <span className='dashboard-skeleton-fill h-11 w-32 max-w-full rounded-lg' />
              <span className='dashboard-skeleton-fill h-11 w-44 max-w-full rounded-lg' />
            </div>
          </li>)}
        </ul>
      </div>
    </div> : <>
      <div className='dashboard-hero dashboard-window' data-scene='welcome' aria-hidden='true'>
        <div className='dashboard-hero-copy'>
          <span className='dashboard-skeleton-fill h-4 w-32 max-w-full rounded-md' />
          <span className='dashboard-skeleton-fill dashboard-title h-lh w-full max-w-72 rounded-md' />
          {draftRows === 1 && <div className='dashboard-progress'>
            <p className='dashboard-skeleton-line'><span className='dashboard-skeleton-fill h-3.5 w-36 rounded-md' /></p>
            <span className='dashboard-answer-marks'>{[1, 2, 3].map(position => <span key={position} />)}</span>
          </div>}
          {draftRows === 0 && <p className='dashboard-hero-description dashboard-skeleton-description'>
            <span className='invisible'>{description}</span>
          </p>}
          <div className='dashboard-hero-actions w-full'>
            <span className='dashboard-skeleton-fill h-11 w-48 max-w-full rounded-lg' />
            {draftRows === 1 && <span className='dashboard-skeleton-fill h-11 w-44 max-w-full rounded-lg' />}
          </div>
        </div>
        <div className='dashboard-window-scene' />
      </div>
      <div className='dashboard-case-meta' aria-hidden='true'>
        <dl>
          <dt className='dashboard-caption dashboard-skeleton-line'><span className='dashboard-skeleton-fill h-3.5 w-14 rounded-md' /></dt>
          <dd><strong className='dashboard-skeleton-line'><span className='dashboard-skeleton-fill h-4 w-10 rounded-md' /></strong></dd>
        </dl>
        <span className='dashboard-skeleton-fill h-6 w-24 rounded-md' />
        {draftRows === 1 && <span className='dashboard-skeleton-fill h-3.5 w-32 rounded-md' />}
      </div>
    </>}
  </div>;
}

function PracticeReturnPanel({ viewer, binding, locale, onAccessDenied }: {
  viewer: AccountProfile['viewer'];
  binding: PracticeAuthorizationBinding;
  locale: keyof typeof dashboardLabels;
  onAccessDenied: () => void;
}) {
  const labels = dashboardLabels[locale].caseView;
  const [step, setStep] = useState<PracticeSigningStep['step'] | null>(null);
  return <>
    <PracticeSigningProgress step={step} labels={labels} />
    <PracticeAuthorizationPanel viewerUserId={viewer.userId} viewerSessionId={viewer.sessionId}
      binding={binding} locale={locale} approvedReturnCopyLabel={labels.openCopy} onAccessDenied={onAccessDenied}
      onSigningStepChange={status => setStep(signingStepForApproval(binding, status))} />
  </>;
}

function PracticeReturnLanding({ selection }: { selection: NonNullable<ReturnType<typeof readClientPracticeReturnSelection>> }) {
  const { controller, locale, state } = useClientAccount();
  const labels = dashboardLabels[locale];
  const viewer = state.phase === 'active' ? state.profile?.viewer : undefined;
  return <div className='client-dashboard' data-practice-return-landing>
    <h1 className='sr-only'>{labels.title}</h1>
    {!selection.valid ? <p role='alert'>{labels.caseView.copyUnavailable}</p>
      : viewer ? <PracticeReturnPanel
        key={JSON.stringify([viewer.userId, viewer.sessionId, selection.selection])}
        viewer={viewer} binding={selection.selection} locale={locale}
        onAccessDenied={controller.refreshAccess} />
        : <ClientCaseViewSkeleton title={labels.title} />}
  </div>;
}

export function ClientDashboard() {
  const selection = readClientPracticeReturnSelection(useSearchParams());
  return selection ? <PracticeReturnLanding selection={selection} /> : <ClientDashboardOverview />;
}

function ClientDashboardOverview() {
  const { controller, locale, state } = useClientAccount();
  const intake = useSyncExternalStore(controller.intake.subscribe,
    controller.intake.getSnapshot, controller.intake.getServerSnapshot);
  const labels = dashboardLabels[locale];
  const { access, drafts: draftLabels, filing } = labels;
  const router = useRouter();
  const [navigating, startNavigation] = useTransition();
  const [openingAction, setOpeningAction] = useState<{ taxFilingCaseId?: string; source: DraftAction } | null>(null);
  const period = useDashboardGreeting();
  const greeting = labels.greetings[period ?? 'welcome'];
  const heading = useRef<HTMLHeadingElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const correctionFocus = useRef<{ userId: string; sessionId: string; signInId: string | null;
    serverNow: string | null; recordedAt: string } | null>(null);
  const currentViewer = state.phase === 'active' && state.profile !== null
    && intake.viewerUserId === state.profile.viewer.userId;
  const ready = currentViewer && intake.phase === 'summary';
  const busy = intake.busy || navigating;
  const retryCreate = intake.saveState === 'unconfirmed' && intake.pendingOperation === 'create';
  const pendingSave = intake.saveState === 'unconfirmed' && (intake.pendingOperation === 'save' || intake.pendingOperation === 'upgrade');
  const { caseView, profile } = state;
  const currentCase = state.phase === 'active' && profile && caseView
    && caseView.viewer.userId === profile.viewer.userId && caseView.viewer.sessionId === profile.viewer.sessionId
    && caseView.session.signInId === profile.session.signInId && caseView.session.serverNow === profile.session.serverNow;
  const hasDrafts = ready && intake.drafts.length > 0;

  useLayoutEffect(() => {
    const prior = correctionFocus.current;
    if (!prior || !currentCase || !caseView || caseView.session.serverNow === prior.serverNow) return;
    correctionFocus.current = null;
    const { viewer, session, record } = caseView;
    if (document.visibilityState === 'visible' && viewer.userId === prior.userId
      && viewer.sessionId === prior.sessionId && session.signInId === prior.signInId
      && record.returnReview.state === 'changed' && record.returnReview.requestedChangeAt === prior.recordedAt) {
      document.getElementById('dashboard-correction-confirmation')?.focus();
    }
  }, [caseView, currentCase]);

  useLayoutEffect(() => {
    if (!ready || busy) return;
    if (retryCreate) {
      retry.current?.focus();
      return;
    }
    const returnedCase = controller.takeDashboardIntakeReturn();
    if (!returnedCase) return;
    const action = surface.current?.querySelector<HTMLButtonElement>(
      `button[data-dashboard-draft="${CSS.escape(returnedCase)}"]`,
    );
    (action ?? heading.current)?.focus();
  }, [busy, controller, ready, retryCreate]);

  async function openIntake(taxFilingCaseId?: string, source: DraftAction = 'primary') {
    if (busy || controller.intake.getSnapshot().busy) {
      if (taxFilingCaseId) controller.cancelDashboardResumeActivity(taxFilingCaseId);
      return;
    }
    const action = { taxFilingCaseId, source };
    setOpeningAction(action);
    let routeStarted = false;
    const admittedCaseId = await controller.openDashboardIntake(taxFilingCaseId, caseId => {
      routeStarted = true;
      startNavigation(() => router.push(clientCaseIntakePath(caseId)));
    });
    if (admittedCaseId && !routeStarted) {
      startNavigation(() => router.push(clientCaseIntakePath(admittedCaseId)));
    } else if (!admittedCaseId && !routeStarted) {
      setOpeningAction(current => current === action ? null : current);
    }
  }

  if (caseView && !currentCase) return <ClientCaseViewSkeleton title={labels.title} />;
  const casePanel = caseView && currentCase ? <ClientCaseView record={caseView.record} viewer={caseView.viewer} locale={locale}
    greeting={greeting}
    onAccessDenied={controller.refreshAccess}
    correction={{
      admissionKey: caseView.session.serverNow ?? undefined,
      isCurrent: () => document.visibilityState === 'visible' && controller.getSnapshot().caseView === caseView,
      refresh: recordedAt => {
        if (document.visibilityState !== 'visible' || controller.getSnapshot().caseView !== caseView) return;
        correctionFocus.current = recordedAt ? { ...caseView.viewer, ...caseView.session, recordedAt } : null;
        void controller.refresh();
      },
    }}
    labels={labels.caseView} onRetry={() => void controller.refresh()} embedded={hasDrafts} /> : null;
  if (casePanel && !hasDrafts) return casePanel;

  if (!ready) {
    const unavailable = currentViewer && intake.phase === 'unavailable';
    if (!unavailable) return <ClientDashboardSkeleton title={labels.title} description={filing.firstBody} />;
    return <div className='client-dashboard'>
      <section className='dashboard-loading'>
        <h1 ref={heading} className='dashboard-title' tabIndex={-1}>{labels.title}</h1>
        <p role='alert'>{access.unavailable}</p>
        <Button variant='secondary' onClick={() => void controller.retryDashboardIntake()}>{access.retry}</Button>
      </section>
    </div>;
  }

  const drafts = intake.drafts;
  const draft = drafts.length === 1 ? drafts[0] : undefined;
  const taxYear = drafts[0]?.taxYear ?? intakeTaxYear;
  const count = draft?.questionnaireMode === 'questions-only' ? undefined : draft?.answeredCount;
  const returning = draft !== undefined && (count === undefined ? draft.revision > 0 : count > 0);
  const heroTitle = casePanel
    ? (returning ? filing.resumeTitle : filing.title)
    : (returning ? draftLabels.resume : greeting);
  const scene = (count ?? 0) > 0 ? 'saved-answers' : 'welcome';
  const progressLabels = [filing.progress.zero, filing.progress.one, filing.progress.two, filing.progress.three];
  const sortedDrafts = drafts.length > 1 ? [...drafts].sort((first, second) =>
    Date.parse(second.updatedAt) - Date.parse(first.updatedAt)) : drafts;
  const pendingSaveCase = pendingSave ? controller.dashboardPendingSaveCaseId() : null;
  const actionDisabled = (id?: string) => busy || retryCreate || pendingSave && id !== pendingSaveCase;
  const openingMessage = (id?: string, source: DraftAction = 'primary') => busy && openingAction?.source === source
    && openingAction.taxFilingCaseId === id ? access.opening : '';
  const retryOpeningMessage = openingMessage(undefined, 'retry');
  const arrow = <span aria-hidden='true' className='dashboard-arrow'>→</span>;
  const summaryOpening = draft ? openingMessage(draft.taxFilingCaseId, 'summary') : '';
  const caseSummary = <>
    <dl>
      <dt className='dashboard-caption'>{filing.taxYear}</dt>
      <dd><strong>{taxYear}</strong></dd>
    </dl>
    <p className='dashboard-draft-status' data-in-progress={Boolean(draft) || undefined}>
      {summaryOpening || (draft ? filing.inProgress : filing.notStarted)}
    </p>
    {draft && <p className='dashboard-caption dashboard-case-meta-updated'>
      <span>{draftLabels.updated} <time dateTime={draft.updatedAt}>{formatDraftDate(locale, draft.updatedAt)}</time></span>
      {arrow}
    </p>}
  </>;
  const filingSummary = draft ? <>
    <Link className='dashboard-case-meta' href={clientCaseIntakePath(draft.taxFilingCaseId)} prefetch={false}
      data-dashboard-draft={draft.taxFilingCaseId}
      aria-disabled={actionDisabled(draft.taxFilingCaseId) || undefined}
      onNavigate={event => {
        event.preventDefault();
        if (!actionDisabled(draft.taxFilingCaseId)) void openIntake(draft.taxFilingCaseId, 'summary');
        else controller.cancelDashboardResumeActivity(draft.taxFilingCaseId);
      }}>
      <span className='sr-only'>{draftLabels.resume}</span>
      {caseSummary}
    </Link>
    <p className='sr-only' role='status'>{summaryOpening}</p>
  </> : <div className='dashboard-case-meta'>{caseSummary}</div>;

  return <div className='client-dashboard' ref={surface}>
    {casePanel}
    {pendingSave && <div className='dashboard-save-notice'>
      <p role='status'>{access.saveUnconfirmed}</p>
      {!pendingSaveCase && <Button asChild variant='secondary'>
        <Link href={clientIntakePath}>{draftLabels.resume}</Link>
      </Button>}
    </div>}
    {drafts.length > 1 ? <section className={casePanel ? 'dashboard-drafts' : 'dashboard-drafts dashboard-window'}>
      {!casePanel && <div className='dashboard-window-scene'>
        <p className='dashboard-window-greeting'>{greeting}</p>
        <WindowArtwork section='income' compact />
      </div>}
      <div className='dashboard-window-panel support-glass support-glass-reading'>
        <header className='dashboard-draft-heading'>
          <h1 ref={heading} className='dashboard-title' tabIndex={-1}>{draftLabels.title}</h1>
          <p>{draftLabels.description}</p>
          <p className='dashboard-draft-year'><span>{filing.taxYear}</span> <strong>{taxYear}</strong></p>
        </header>
        <ul className='dashboard-draft-list' role='list'>
          {sortedDrafts.map(item => {
            const id = item.taxFilingCaseId;
            const draftHeadingId = `dashboard-draft-${id}`;
            return <li key={id} className='dashboard-draft-row'>
              <div>
                <h2 id={draftHeadingId} aria-label={draftLabels.number.replace('{reference}', id)}>
                  {draftLabels.number.replace('{reference}', shortCaseReference(id))}
                </h2>
                {item.questionnaireMode !== 'questions-only' && item.answeredCount !== undefined
                  && <p className='dashboard-draft-progress'>{progressLabels[item.answeredCount]}</p>}
                <p className='dashboard-caption'>{draftLabels.updated} <time dateTime={item.updatedAt}>{formatDraftDate(locale, item.updatedAt)}</time></p>
              </div>
              <div className='dashboard-draft-actions'>
                <div className='dashboard-action-group'>
                  <Button variant='secondary' className='dashboard-action'
                    aria-label={draftLabels.resumeNamed.replace('{reference}', id)} data-dashboard-draft={id}
                    disabled={actionDisabled(id)} onClick={() => void openIntake(id)}>
                    {draftLabels.resume}{arrow}
                  </Button>
                  <p className='dashboard-action-status' role='status'>{openingMessage(id)}</p>
                </div>
                <ClientConversationLink taxFilingCaseId={id} locale={locale} descriptionId={draftHeadingId} />
              </div>
            </li>;
          })}
        </ul>
      </div>
    </section> : <>
      <section className={casePanel ? 'dashboard-hero' : 'dashboard-hero dashboard-window'} data-scene={scene} data-returning={returning || undefined}>
        <div className={casePanel ? 'dashboard-hero-copy dashboard-window-panel support-glass support-glass-reading' : 'dashboard-hero-copy'}>
          {!casePanel && <p className='dashboard-kicker'>{returning ? greeting : filing.title}</p>}
          <h1 ref={heading} className='dashboard-title' tabIndex={-1}>{heroTitle}</h1>
          {count !== undefined && <div className='dashboard-progress'>
            <p>{progressLabels[count]}</p>
            <span className='dashboard-answer-marks' aria-hidden='true'>
              {[1, 2, 3].map(position => <span key={position} data-saved={position <= count || undefined} />)}
            </span>
          </div>}
          {count === undefined && <p className='dashboard-hero-description'>{draft ? filing.resumeBody : filing.firstBody}</p>}
          {casePanel && count === 0 && <p className='dashboard-hero-description'>{filing.firstBody}</p>}
          <div className='dashboard-hero-actions'>
            <div className='dashboard-action-group'>
              <Button className='dashboard-action' disabled={actionDisabled(draft?.taxFilingCaseId)} data-dashboard-draft={draft?.taxFilingCaseId}
                onClick={() => void openIntake(draft?.taxFilingCaseId)}>
                {pendingSave ? draftLabels.resume : count === 3 ? filing.reviewAnswers : returning ? filing.finish : filing.start}{arrow}
              </Button>
              <p className='dashboard-action-status' role='status'>{openingMessage(draft?.taxFilingCaseId)}</p>
            </div>
            {draft && <ClientConversationLink taxFilingCaseId={draft.taxFilingCaseId} locale={locale} />}
          </div>
          {casePanel && filingSummary}
        </div>
        {!casePanel && <div className='dashboard-window-scene'>
          <WindowArtwork section={returning ? 'income' : 'filing'} compact />
        </div>}
      </section>
      {!casePanel && filingSummary}
    </>}
    <div className='dashboard-feedback'>
      {(!busy && retryCreate || retryOpeningMessage) && <>
        {!busy && <p role='alert'>{access.openUnconfirmed}</p>}
        <div className='dashboard-action-group'>
          <Button ref={retry} variant='secondary' disabled={busy} onClick={() => void openIntake(undefined, 'retry')}>{access.retry}</Button>
          <p className='dashboard-action-status' role='status'>{retryOpeningMessage}</p>
        </div>
      </>}
      {!busy && !retryCreate && intake.error && <p role='alert'>{access.openFailed}</p>}
    </div>
  </div>;
}
