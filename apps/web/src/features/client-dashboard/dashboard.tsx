'use client';

import Image from 'next/image';
import { useLayoutEffect, useRef, useState, useSyncExternalStore, useTransition } from 'react';
import { Button } from '@/components/controls/button';
import { Link, useRouter } from '@/localization/navigation';
import { useClientAccount } from '../client-account/context';
import { shortCaseReference } from '../tax-filing-cases/case-reference';
import { useDashboardGreeting } from './greeting';
import { dashboardLabels } from './labels';
import './dashboard.css';

const intakeTaxYear = 2026;

export function ClientDashboardSkeleton({ title }: { title: string }) {
  return <div className='client-dashboard dashboard-skeleton'>
    <h1 className='sr-only'>{title}</h1>
    <div className='dashboard-hero' data-scene='welcome' aria-hidden='true'>
      <div className='dashboard-hero-copy'>
        <span className='dashboard-skeleton-fill h-4 w-24 rounded-md' />
        <span className='dashboard-skeleton-fill dashboard-title h-lh w-full max-w-72 rounded-md' />
        <span className='dashboard-skeleton-fill h-4 w-36 rounded-md' />
        <span className='grid w-full max-w-80 gap-2 py-1'>
          <span className='dashboard-skeleton-fill h-3.5 rounded-md' />
          <span className='dashboard-skeleton-fill h-3.5 rounded-md' />
          <span className='dashboard-skeleton-fill h-3.5 w-3/4 rounded-md' />
        </span>
        <span className='dashboard-skeleton-fill mt-1 h-11 w-48 max-w-full rounded-lg' />
      </div>
      <div className='dashboard-art'>
        <span className='dashboard-skeleton-fill absolute inset-x-[13%] inset-y-[14%] rounded-2xl' />
      </div>
    </div>
    <div className='dashboard-case-meta' aria-hidden='true'>
      <span className='grid gap-1.5'>
        <span className='dashboard-skeleton-fill h-3.5 w-14 rounded-md' />
        <span className='dashboard-skeleton-fill h-4 w-10 rounded-md' />
      </span>
      <span className='dashboard-skeleton-fill h-6 w-24 rounded-md' />
      <span className='dashboard-skeleton-fill h-3.5 w-32 rounded-md' />
    </div>
  </div>;
}

export function ClientDashboard() {
  const { controller, locale, state } = useClientAccount();
  const intake = useSyncExternalStore(controller.intake.subscribe,
    controller.intake.getSnapshot, controller.intake.getServerSnapshot);
  const labels = dashboardLabels[locale];
  const { access, drafts: draftLabels, filing } = labels;
  const router = useRouter();
  const [navigating, startNavigation] = useTransition();
  const [openingAction, setOpeningAction] = useState<{ taxFilingCaseId?: string; retry: boolean } | null>(null);
  const period = useDashboardGreeting();
  const heading = useRef<HTMLHeadingElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const currentViewer = state.phase === 'active' && state.profile !== null
    && intake.viewerUserId === state.profile.viewer.userId;
  const ready = currentViewer && intake.phase === 'summary';
  const busy = intake.busy || navigating;
  const retryCreate = intake.saveState === 'unconfirmed' && intake.pendingOperation === 'create';
  const pendingSave = intake.saveState === 'unconfirmed' && intake.pendingOperation === 'save';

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

  async function openIntake(taxFilingCaseId?: string, isRetry = false) {
    if (busy || controller.intake.getSnapshot().busy) return;
    const action = { taxFilingCaseId, retry: isRetry };
    setOpeningAction(action);
    if (await controller.openDashboardIntake(taxFilingCaseId)) {
      startNavigation(() => router.push('/account/intake'));
    } else {
      setOpeningAction(current => current === action ? null : current);
    }
  }

  if (!ready) {
    const unavailable = currentViewer && intake.phase === 'unavailable';
    return <div className='client-dashboard'>
      <section className='dashboard-loading'>
        <h1 ref={heading} className='dashboard-title' tabIndex={-1}>{labels.title}</h1>
        {unavailable ? <>
          <p role='alert'>{access.unavailable}</p>
          <Button variant='secondary' onClick={() => void controller.retryDashboardIntake()}>{access.retry}</Button>
        </> : <p role='status'>{access.loading}</p>}
      </section>
    </div>;
  }

  const greeting = labels.greetings[period ?? 'welcome'];
  const drafts = intake.drafts;
  const draft = drafts.length === 1 ? drafts[0] : undefined;
  const taxYear = drafts[0]?.taxYear ?? intakeTaxYear;
  const count = draft?.answeredCount;
  const returning = draft !== undefined && (count === undefined ? draft.revision > 0 : count > 0);
  const scene = (count ?? 0) > 0 ? 'saved-answers' : 'welcome';
  const art = period ? `/images/client-dashboard/${scene}-${period}.svg` : null;
  const progressLabels = [filing.progress.zero, filing.progress.one, filing.progress.two, filing.progress.three];
  const date = new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });
  const sortedDrafts = drafts.length > 1 ? [...drafts].sort((first, second) =>
    Date.parse(second.updatedAt) - Date.parse(first.updatedAt)) : drafts;
  const pendingSaveCase = pendingSave ? controller.dashboardPendingSaveCaseId() : null;
  const actionDisabled = (id?: string) => busy || retryCreate || pendingSave && id !== pendingSaveCase;
  const openingMessage = (id?: string, isRetry = false) => busy && openingAction?.retry === isRetry
    && openingAction.taxFilingCaseId === id ? access.opening : '';
  const retryOpeningMessage = openingMessage(undefined, true);
  const arrow = <span aria-hidden='true' className='dashboard-arrow'>→</span>;

  return <div className='client-dashboard' ref={surface}>
    {pendingSave && <div className='dashboard-save-notice'>
      <p role='status'>{access.saveUnconfirmed}</p>
      {!pendingSaveCase && <Button asChild variant='secondary'>
        <Link href='/account/intake'>{draftLabels.resume}</Link>
      </Button>}
    </div>}
    {drafts.length > 1 ? <section className='dashboard-drafts'>
      <header className='dashboard-draft-heading'>
        <p className='dashboard-kicker'>{greeting}</p>
        <h1 ref={heading} className='dashboard-title' tabIndex={-1}>{draftLabels.title}</h1>
        <p>{draftLabels.description}</p>
        <p className='dashboard-draft-year'><span>{filing.taxYear}</span> <strong>{taxYear}</strong></p>
      </header>
      <ul className='dashboard-draft-list' role='list'>
        {sortedDrafts.map(item => {
          const id = item.taxFilingCaseId;
          return <li key={id} className='dashboard-draft-row'>
            <div>
              <h2 aria-label={draftLabels.number.replace('{reference}', id)}>
                {draftLabels.number.replace('{reference}', shortCaseReference(id))}
              </h2>
              {item.answeredCount !== undefined && <p className='dashboard-draft-progress'>{progressLabels[item.answeredCount]}</p>}
              <p className='dashboard-caption'>{draftLabels.updated} <time dateTime={item.updatedAt}>{date.format(new Date(item.updatedAt))}</time></p>
            </div>
            <div className='dashboard-action-group'>
              <Button variant='secondary' className='dashboard-action'
                aria-label={draftLabels.resumeNamed.replace('{reference}', id)} data-dashboard-draft={id}
                disabled={actionDisabled(id)} onClick={() => void openIntake(id)}>
                {draftLabels.resume}{arrow}
              </Button>
              <p className='dashboard-action-status' role='status'>{openingMessage(id)}</p>
            </div>
          </li>;
        })}
      </ul>
    </section> : <>
      <section className='dashboard-hero' data-scene={scene} data-returning={returning || undefined}>
        <div className='dashboard-hero-copy'>
          <p className='dashboard-kicker'>{returning ? greeting : filing.title}</p>
          <h1 ref={heading} className='dashboard-title' tabIndex={-1}>{returning ? filing.resumeTitle : greeting}</h1>
          {count !== undefined && <div className='dashboard-progress'>
            <p>{progressLabels[count]}</p>
            <span className='dashboard-answer-marks' aria-hidden='true'>
              {[1, 2, 3].map(position => <span key={position} data-saved={position <= count || undefined} />)}
            </span>
          </div>}
          {!returning && <p className='dashboard-hero-description'>{filing.firstBody}</p>}
          {returning && count === undefined && <p className='dashboard-hero-description'>{filing.resumeBody}</p>}
          <div className='dashboard-action-group'>
            <Button className='dashboard-action' disabled={actionDisabled(draft?.taxFilingCaseId)} data-dashboard-draft={draft?.taxFilingCaseId}
              onClick={() => void openIntake(draft?.taxFilingCaseId)}>
              {pendingSave ? draftLabels.resume : count === 3 ? filing.reviewAnswers : returning ? filing.finish : filing.start}{arrow}
            </Button>
            <p className='dashboard-action-status' role='status'>{openingMessage(draft?.taxFilingCaseId)}</p>
          </div>
        </div>
        <div className='dashboard-art' aria-hidden='true'>
          {art && <Image key={art} src={art} alt='' width={480} height={340} loading='eager' unoptimized />}
        </div>
      </section>
      <div className='dashboard-case-meta'>
        <dl>
          <dt className='dashboard-caption'>{filing.taxYear}</dt>
          <dd><strong>{taxYear}</strong></dd>
        </dl>
        <p className='dashboard-draft-status' data-in-progress={Boolean(draft) || undefined}>
          {draft ? filing.inProgress : filing.notStarted}
        </p>
        {draft && <p className='dashboard-caption'>{draftLabels.updated} <time dateTime={draft.updatedAt}>{date.format(new Date(draft.updatedAt))}</time></p>}
      </div>
    </>}
    <div className='dashboard-feedback'>
      {(!busy && retryCreate || retryOpeningMessage) && <>
        {!busy && <p role='alert'>{access.openUnconfirmed}</p>}
        <div className='dashboard-action-group'>
          <Button ref={retry} variant='secondary' disabled={busy} onClick={() => void openIntake(undefined, true)}>{access.retry}</Button>
          <p className='dashboard-action-status' role='status'>{retryOpeningMessage}</p>
        </div>
      </>}
      {!busy && !retryCreate && intake.error && <p role='alert'>{access.openFailed}</p>}
    </div>
  </div>;
}
