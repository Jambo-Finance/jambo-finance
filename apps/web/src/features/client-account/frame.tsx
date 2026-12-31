'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { LockKeyhole } from 'lucide-react';
import { NextIntlClientProvider } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { Button } from '@/components/controls/button';
import { Link, usePathname, useRouter } from '@/localization/navigation';
import { AuthenticationFlowProvider } from '../authentication/flow-provider';
import { AuthenticationContent } from '../authentication/authentication-flow';
import { useSessionRedirect } from '../authentication/use-session-redirect';
import { ReauthenticationDialog } from '../authentication/reauthentication-dialog';
import { authenticationContinuationForLocation, defaultAuthenticationContinuation,
  withAuthenticationContinuation, withClientRecovery } from '../authentication/continuation';
import { clearClientRecovery, readAdmittedClientRecovery } from '../authentication/client-session-recovery';
import { ClientDashboardSkeleton } from '../client-dashboard/dashboard';
import { dashboardLabels } from '../client-dashboard/labels';
import { ClientAccountNavigation, ClientStaffWorkspaceLink } from '../client-dashboard/navigation';
import { ClientDashboardSessionLock, dashboardSessionRecovery } from '../client-dashboard/session-lock';
import { CustomerSupportSkeleton } from '../general-support/customer-support-skeleton';
import { ClientSessionLockButton, StaffSessionPanel } from '../staff-session/session-panel';
import { ClientConversationSkeleton } from '../tax-filing-cases/client-conversation-skeleton';
import { clientIntakePath, readClientCasePath, readClientIntakePath, readIntakeReceiptSelection, readReplacementSelection } from '../tax-filing-cases/client-routes';
import { useClientAccount } from './context';
import { AccountOverviewSkeleton, IntakePageLoading } from './page-skeletons';
import './account.css';
import '../client-dashboard/shell.css';
import '../authentication/screens.css';

export function ClientAccountFrame({ children, intakePresentation }: { children: ReactNode; intakePresentation?: 'guided' | 'questions-only' }) {
  const { controller, state, labels, locale, navigationLabels, origin, authenticationMessages, intakeLabels } = useClientAccount();
  const router = useRouter(), pathname = usePathname();
  const parameters = useSearchParams();
  const selection = authenticationContinuationForLocation(pathname, parameters);
  const caseRoute = readClientCasePath(pathname);
  const participantPage = caseRoute?.page === 'intake' && parameters.has('participant');
  const replacementSelection = caseRoute?.page === 'intake' && !participantPage ? readReplacementSelection(parameters) : null;
  const receiptSelection = caseRoute?.page === 'intake' && !participantPage ? readIntakeReceiptSelection(parameters) : null;
  const receiptPage = receiptSelection !== null;
  const requestedFilesPage = selection?.startsWith('/dashboard/tax-filing-cases/') === true && selection.includes('/requested-files/');
  const dedicatedIntakePage = participantPage || replacementSelection !== null || receiptPage || requestedFilesPage;
  const shell = useRef<HTMLDivElement>(null);
  const reopen = useRef<HTMLButtonElement>(null);
  const main = useRef<HTMLElement>(null);
  const sessionToolbar = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const lastPathname = useRef(pathname);
  const [lastDashboardRows, setLastDashboardRows] = useState(0);
  const [lastIntakeWorkspace, setLastIntakeWorkspace] = useState(false);
  const reauthenticationKey = state.reauthenticationKey;
  const intake = useSyncExternalStore(controller.intake.subscribe, controller.intake.getSnapshot, controller.intake.getServerSnapshot);
  const session = useSyncExternalStore(controller.session.subscribe, controller.session.getSnapshot, controller.session.getServerSnapshot);
  const resumeGesture = useRef<{ id: number; element: Element; pointerId?: number; key?: string } | null>(null);
  const resumeGestureCleanup = useRef<{ timer: number; id: number } | undefined>(undefined);
  const recordActivity = useCallback((event: Event) => {
    if (!event.isTrusted) return;
    const target = event.target instanceof Element ? event.target : null;
    const resume = target?.closest('[data-dashboard-draft]');
    const input = event as PointerEvent | KeyboardEvent;
    const modified = input.metaKey || input.ctrlKey || input.altKey || input.shiftKey;
    const pointer = event.type === 'pointerdown' && !modified
      && (event as PointerEvent).button === 0 && (event as PointerEvent).isPrimary !== false;
    const key = event.type === 'keydown' ? (event as KeyboardEvent).key : undefined;
    const activating = pointer || !modified && (key === 'Enter' || key === ' ' && resume?.tagName === 'BUTTON');
    const caseId = activating && resume && !resume.matches(':disabled,[aria-disabled="true"]')
      ? resume.getAttribute('data-dashboard-draft') ?? undefined : undefined;
    const id = controller.recordActivity(Boolean(target?.closest('[data-intake-activity]')), caseId);
    if (id !== null && resume) {
      window.clearTimeout(resumeGestureCleanup.current?.timer);
      resumeGestureCleanup.current = undefined;
      resumeGesture.current = { id, element: resume,
        ...(pointer ? { pointerId: (event as PointerEvent).pointerId } : { key }) };
    }
  }, [controller]);
  useEffect(() => {
    const complete = (event: Event) => {
      const gesture = resumeGesture.current;
      if (!gesture || !event.isTrusted) return;
      const pointerEnd = (event.type === 'pointerup' || event.type === 'pointercancel')
        && gesture.pointerId === (event as PointerEvent).pointerId;
      const keyEnd = event.type === 'keyup' && gesture.key === (event as KeyboardEvent).key;
      const focusEnd = event.type === 'focusout' && event.target === gesture.element;
      const hidden = event.type === 'visibilitychange' && document.visibilityState !== 'visible';
      if (!pointerEnd && !keyEnd && !focusEnd && event.type !== 'click' && !hidden) return;
      resumeGesture.current = null;
      window.clearTimeout(resumeGestureCleanup.current?.timer);
      if (hidden) { controller.cancelDashboardResumeActivity(gesture.id, true); return; }
      // Native click/Space activation finishes in this task. A declined or
      // cancelled gesture releases next task; an actual read already owns it.
      const cleanup = { id: gesture.id, timer: window.setTimeout(() => {
        if (resumeGestureCleanup.current === cleanup) resumeGestureCleanup.current = undefined;
        controller.cancelDashboardResumeActivity(gesture.id);
      }, 0) };
      resumeGestureCleanup.current = cleanup;
    };
    const events = ['pointerup', 'pointercancel', 'keyup', 'click', 'focusout', 'visibilitychange'];
    for (const name of events) document.addEventListener(name, complete, { capture: true });
    return () => {
      for (const name of events) document.removeEventListener(name, complete, { capture: true });
      const cleanup = resumeGestureCleanup.current;
      window.clearTimeout(cleanup?.timer);
      resumeGestureCleanup.current = undefined;
      const gesture = resumeGesture.current;
      resumeGesture.current = null;
      if (gesture) controller.cancelDashboardResumeActivity(gesture.id, true);
      if (cleanup) controller.cancelDashboardResumeActivity(cleanup.id, true);
    };
  }, [controller]);
  const dashboardPage = pathname === '/dashboard';
  const dashboard = dashboardLabels[locale];
  const signingOut = state.phase === 'signing-out' || state.phase === 'logout-unconfirmed' || state.phase === 'signed-out';
  const showSessionToolbar = !signingOut && reauthenticationKey === null;
  const recoveringDashboard = dashboardPage && !signingOut && reauthenticationKey === null && dashboardSessionRecovery(session);
  const active = state.phase === 'active' && state.profile !== null && !signingOut && reauthenticationKey === null
    && (session.phase === 'ready' || session.phase === 'warning');
  const checkingSession = session.phase === 'checking' || session.phase === 'concealed';
  const checkingAccess = !signingOut && reauthenticationKey === null && (state.recoveryFallback || state.phase === 'checking'
    || checkingSession && (state.phase === 'concealed' || state.phase === 'active'));
  const overviewPage = pathname === '/account';
  const intakeRoute = readClientIntakePath(pathname);
  const intakePage = intakeRoute !== null;
  const supportTicketPage = pathname.startsWith('/account/support/');
  const supportPage = pathname === '/account/support' || supportTicketPage;
  const conversationPage = readClientCasePath(pathname)?.page === 'conversation';
  const conversationDetail = conversationPage || supportTicketPage;
  const intakeCaseMismatch = !dedicatedIntakePage && intakeRoute?.caseId != null && (intake.phase === 'selecting'
    || intake.phase === 'editing' && intake.intake?.taxFilingCaseId !== intakeRoute.caseId);
  const loadingIntake = active && intakePage && !dedicatedIntakePage && (intake.phase === 'concealed' || intake.phase === 'summary'
    || intake.phase === 'checking' || intakeCaseMismatch || (intake.phase === 'selecting' && intake.busy));
  const loadingDashboard = dashboardPage && (checkingAccess || active && (intake.phase === 'concealed' || intake.phase === 'checking'));
  const dashboardProfile = active && dashboardPage && !loadingDashboard ? state.profile : null;
  const reserveContentHeight = checkingAccess || loadingIntake || loadingDashboard;
  const guidedIntake = intakePage && !dedicatedIntakePage && (intakePresentation === 'guided' || intakePresentation === 'questions-only'
    || intake.intake?.questionnaireMode === 'questions-only');
  const toolbarInNavigation = (dashboardPage || guidedIntake || supportPage) && showSessionToolbar;
  // Keep structural row counts for skeleton geometry. Concealment removes
  // protected fields and actions from the document during readmission.
  if (dashboardProfile && intake.phase === 'summary' && lastDashboardRows !== intake.drafts.length) {
    setLastDashboardRows(intake.drafts.length);
  }
  const sessionProblem = session.phase === 'unavailable' ? labels.session.unavailable
    : session.phase === 'denied' ? labels.session.deniedBody : null;
  const signInRequired = state.error === 'SESSION_REQUIRED' && !sessionProblem;
  const accessProblem = sessionProblem ?? (state.phase === 'unavailable' && ['ready', 'warning'].includes(session.phase)
    ? signInRequired ? labels.access.signInRequired : labels.access.unavailable : null);
  const showPageHeading = (active || checkingAccess || Boolean(accessProblem)) && (overviewPage || intakePage);
  const dialog = state.reauthenticationMode === 'dialog' && reauthenticationKey !== null;
  const signInPath = '/sign-in?notice=session-ended';
  const selectedIntakeDestination = dedicatedIntakePage ? selection ?? undefined : undefined;
  const fullSignInHref = dedicatedIntakePage ? withAuthenticationContinuation(signInPath, selectedIntakeDestination ?? defaultAuthenticationContinuation)
    : dashboardPage ? withAuthenticationContinuation(signInPath, defaultAuthenticationContinuation)
    : withClientRecovery(signInPath);
  const selectedW2 = selection?.includes('?w2=') ? selection : undefined;
  const localeDestination = dedicatedIntakePage ? selectedIntakeDestination ?? defaultAuthenticationContinuation
    : dashboardPage ? selection ?? undefined : selectedW2;
  const rememberRecovery = useCallback(() => {
    if (!dedicatedIntakePage) controller.rememberRecovery(pathname, selectedW2);
  }, [controller, pathname, dedicatedIntakePage, selectedW2]);
  const newCaseSignInHref = useCallback(() => {
    // A fresh protected link has no earlier viewer to recover. The Case still
    // checks current participation after the new sign-in.
    if (dedicatedIntakePage && !selectedIntakeDestination) return fullSignInHref;
    if (!(conversationPage || selectedW2 || selectedIntakeDestination) || controller.hasPriorAdmission(pathname)) return null;
    return selection ? withAuthenticationContinuation(signInPath, selection) : null;
  }, [controller, conversationPage, fullSignInHref, dedicatedIntakePage, selectedIntakeDestination, selectedW2, selection, pathname, signInPath]);
  const sessionEndedHref = useCallback(() => {
    const destination = newCaseSignInHref();
    if (destination) return destination;
    rememberRecovery();
    return fullSignInHref;
  }, [newCaseSignInHref, rememberRecovery, fullSignInHref]);
  const reauthenticateSession = useCallback(() => {
    const destination = newCaseSignInHref();
    if (destination) router.replace(destination);
    else controller.reauthenticate('dialog');
  }, [controller, newCaseSignInHref, router]);
  useSessionRedirect({ controller: controller.session, disabled: signingOut || reauthenticationKey !== null || recoveringDashboard,
    onReauthenticate: reauthenticateSession, sessionEndedHref, continuation: selection });

  useEffect(() => {
    if (dialog && !state.reauthenticationOpen) reopen.current?.focus();
  }, [dialog, state.reauthenticationOpen]);

  useEffect(() => { if (state.phase === 'signed-out') router.replace('/sign-in'); }, [state.phase, router]);

  useEffect(() => {
    const previous = lastPathname.current;
    lastPathname.current = pathname;
    if (previous !== pathname) {
      const abandoned = readAdmittedClientRecovery(previous);
      if (abandoned) clearClientRecovery(abandoned);
    }
    if (state.recoveryFallback && !participantPage) router.replace(defaultAuthenticationContinuation);
  }, [participantPage, pathname, router, state.recoveryFallback]);

  useLayoutEffect(() => {
    // Requested pages and saved receipts have their own Case admission.
    controller.setRecoveryPathname(dedicatedIntakePage ? defaultAuthenticationContinuation : pathname);
    controller.setIntakeView(dashboardPage ? 'dashboard' : intakePage && !dedicatedIntakePage ? 'intake' : null,
      dedicatedIntakePage ? null : intakeRoute?.caseId);
  }, [controller, dashboardPage, intakePage, intakeRoute?.caseId, pathname, dedicatedIntakePage]);

  useLayoutEffect(() => {
    const frame = shell.current;
    const masthead = frame?.querySelector('.account-masthead');
    if (!frame || !masthead) return;
    const measure = () => frame.style.setProperty('--account-masthead-height', `${masthead.getBoundingClientRect().height}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(masthead);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const frame = shell.current, page = main.current, toolbar = sessionToolbar.current;
    const masthead = frame?.querySelector('.account-masthead');
    if ((!conversationDetail && !intakePage) || !frame || !page || !masthead) return;
    const viewport = window.visualViewport;
    const phone = window.matchMedia('(max-width: 35rem)');
    let fullHeight = viewport?.height ?? window.innerHeight;
    let fullWidth = window.innerWidth;
    let keyboard = false;
    // Browser chrome can resize the viewport without opening a keyboard.
    // Remember the unedited height and keep the layout stable through Send
    // or a toolbar tap while the keyboard is still closing.
    const measure = () => {
      const zoomed = viewport ? viewport.scale !== 1 : false;
      const height = viewport?.height ?? window.innerHeight;
      if (window.innerWidth !== fullWidth) {
        fullWidth = window.innerWidth;
        fullHeight = height;
        keyboard = false;
      }
      const editing = document.activeElement?.matches(conversationPage ? '.client-conversation-composer textarea'
        : '.guided-intake :is(textarea,input:not([type=checkbox],[type=radio],[type=file]))') === true;
      if (!zoomed && !keyboard && !editing) fullHeight = height;
      keyboard = (conversationPage || intakePage) && phone.matches && !zoomed && (keyboard || editing)
        && fullHeight - height >= 80;
      frame.toggleAttribute('data-case-keyboard', conversationPage && keyboard);
      if (keyboard) frame.style.setProperty('--account-viewport-top', `${viewport?.offsetTop ?? 0}px`);
      else frame.style.removeProperty('--account-viewport-top');
      frame.style.setProperty('--account-viewport-height', `${height}px`);
      const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      const pageStyle = getComputedStyle(page);
      const padding = Number.parseFloat(pageStyle.paddingBlockStart) + Number.parseFloat(pageStyle.paddingBlockEnd);
      const toolbarHeight = toolbar?.getClientRects().length && !masthead.contains(toolbar) ? toolbar.getBoundingClientRect().height
        + Number.parseFloat(getComputedStyle(toolbar).marginBlockEnd) : 0;
      const room = height - masthead.getBoundingClientRect().height - toolbarHeight - padding;
      const scene = page.querySelector('.guided-intake-scene');
      const sceneRoom = scene ? Math.max(0,
        height - (scene.getBoundingClientRect().top + window.scrollY) - Number.parseFloat(pageStyle.paddingBlockEnd)) : 0;
      if (scene) frame.style.setProperty('--intake-scene-room', `${sceneRoom}px`);
      frame.toggleAttribute('data-conversation-in-flow', conversationDetail && (zoomed || room < (keyboard ? 18 : 16) * rem));
      const workspace = frame.querySelector('[data-guided-workspace]');
      const heightOf = (selector: string) => workspace?.querySelector(selector)?.getBoundingClientRect().height ?? 0;
      const backHeight = page.querySelector('.account-back-link')?.getBoundingClientRect().height ?? 0;
      const backRoom = pageStyle.display === 'grid' ? Math.max(0, backHeight - toolbarHeight) : backHeight;
      const readingRoom = room - backRoom
        - heightOf('.guided-intake-meta') - heightOf('.intake-review-heading, .guided-intake-card > .guided-intake-heading')
        - heightOf('.intake-review-actions, .guided-intake-actions') - rem;
      const question = frame.querySelector('.guided-intake[data-guided-intake-step]:not([data-guided-workspace])');
      const questionCard = question?.querySelector('.guided-intake-card');
      const blockPadding = (element: Element) => {
        const style = getComputedStyle(element);
        return Number.parseFloat(style.paddingBlockStart) + Number.parseFloat(style.paddingBlockEnd);
      };
      const questionRoom = scene && questionCard ? sceneRoom - blockPadding(scene) - blockPadding(questionCard)
        - (questionCard.querySelector('.guided-intake-heading')?.getBoundingClientRect().height ?? 0)
        - (questionCard.querySelector('form > .account-action-row')?.getBoundingClientRect().height ?? 0) - rem : 0;
      frame.toggleAttribute('data-intake-in-flow', Boolean(workspace || question)
        && (zoomed || keyboard || (workspace ? readingRoom : questionRoom) < 10 * rem));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(masthead);
    observer.observe(frame);
    if (toolbar) observer.observe(toolbar);
    // The step and review controls can mount after account admission. Measure
    // their actual translated content, without creating a second viewport owner.
    const watched = new Set<Element>();
    const observeIntake = () => {
      const question = page.querySelector('.guided-intake[data-guided-intake-step]');
      if (question) setLastIntakeWorkspace(question.hasAttribute('data-guided-workspace'));
      for (const element of watched) if (!element.isConnected) { observer.unobserve(element); watched.delete(element); }
      for (const element of page.querySelectorAll('.guided-intake-meta,.guided-intake-heading,.guided-intake-card > form > .account-action-row,.intake-review-heading,.intake-review-actions,.guided-intake-actions')) {
        if (!watched.has(element)) { watched.add(element); observer.observe(element); }
      }
      measure();
    };
    const contents = new MutationObserver(observeIntake);
    if (intakePage) { observeIntake(); contents.observe(page, { childList: true, subtree: true }); }
    window.addEventListener('resize', measure);
    viewport?.addEventListener('resize', measure);
    if (conversationPage || intakePage) viewport?.addEventListener('scroll', measure);
    return () => {
      observer.disconnect();
      contents.disconnect();
      window.removeEventListener('resize', measure);
      viewport?.removeEventListener('resize', measure);
      viewport?.removeEventListener('scroll', measure);
      frame.removeAttribute('data-case-keyboard');
      frame.removeAttribute('data-conversation-in-flow');
      frame.removeAttribute('data-intake-in-flow');
      frame.style.removeProperty('--account-viewport-height');
      frame.style.removeProperty('--account-viewport-top');
      frame.style.removeProperty('--intake-scene-room');
    };
  }, [conversationDetail, conversationPage, intakePage, showSessionToolbar, toolbarInNavigation]);

  useEffect(() => {
    const protectFocus = () => {
      if (document.visibilityState !== 'visible' && content.current?.contains(document.activeElement)) {
        main.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('visibilitychange', protectFocus, true);
    return () => document.removeEventListener('visibilitychange', protectFocus, true);
  }, []);

  useLayoutEffect(() => {
    const slot = content.current;
    if (!slot || !active || reserveContentHeight || conversationDetail) return;
    const measure = () => {
      if (slot.querySelector('[data-client-resource-pending],[data-account-settings-pending]')) return;
      const box = slot.getBoundingClientRect();
      const surface = dashboardPage ? slot.querySelector('.client-dashboard :is(.dashboard-hero, .dashboard-drafts)') : null;
      const shape = surface?.getBoundingClientRect();
      const meta = dashboardPage ? slot.querySelector('.client-dashboard .dashboard-case-meta')?.getBoundingClientRect() : null;
      slot.style.setProperty('--account-content-height', `${box.height}px`);
      const question = slot.querySelector('.guided-intake[data-guided-intake-step]');
      if (question) {
        for (const [name, selector] of [['scene', '.guided-intake-scene'], ['card', '.guided-intake-card'], ['meta', '.guided-intake-meta']]) {
          const shape = question.querySelector(selector)?.getBoundingClientRect();
          if (shape) slot.style.setProperty(`--intake-${name}-height`, `${shape.height}px`);
        }
      }
      const passkeys = slot.querySelector('.passkey-manager');
      if (passkeys) slot.style.setProperty('--account-passkeys-height', `${passkeys.getBoundingClientRect().height}px`);
      if (shape) {
        slot.style.setProperty('--dashboard-skeleton-start', `${shape.top - box.top}px`);
        slot.style.setProperty('--dashboard-skeleton-surface', `${shape.height}px`);
        slot.style.setProperty('--dashboard-skeleton-meta', meta ? `${meta.height}px` : 'auto');
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [active, conversationDetail, dashboardPage, pathname, reserveContentHeight]);

  useEffect(() => {
    if (!intake.hasUnsavedWork) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [intake.hasUnsavedWork]);

  function confirmLeaving() {
    return !intake.hasUnsavedWork || window.confirm(intakeLabels.leaveWarning);
  }
  function confirmDashboardNavigation() {
    if (intake.pendingOperation) return window.confirm(intakeLabels.saveUnconfirmed);
    if (!confirmLeaving()) return false;
    controller.intake.discardUnsavedAnswers();
    return true;
  }
  function reauthenticate() {
    controller.reauthenticate();
  }
  async function signOut() {
    if (!signingOut && !confirmLeaving()) return;
    await controller.signOut();
  }
  const skeletonPage = dashboardPage ? 'dashboard' : intakePage ? 'intake' : supportTicketPage ? 'support-ticket'
    : supportPage ? 'support' : conversationPage ? 'conversation' : 'overview';
  const sessionPanel = showSessionToolbar ? <div ref={sessionToolbar} className='account-session' hidden={recoveringDashboard}>
    <div hidden={Boolean(sessionProblem)}>
      <StaffSessionPanel controller={controller.session} labels={labels.session} onReauthenticate={reauthenticateSession}
        checkOnWindowFocus={!dashboardPage} onActivity={recordActivity} clientToolbar accessPending={reserveContentHeight}
        lockInConversation={conversationPage}
        lockIcon={toolbarInNavigation ? <LockKeyhole aria-hidden='true' size={17} /> : undefined} />
    </div>
  </div> : null;

  return <div ref={shell} className='client-account' data-dashboard-recovery={recoveringDashboard || undefined}
    data-account-support={supportPage || undefined}
    data-guided-intake={guidedIntake || undefined} data-intake-placeholder={guidedIntake && reserveContentHeight || undefined}
    data-conversation-detail={conversationDetail || undefined} data-case-conversation={conversationPage || undefined}>
    <a className='account-skip' href='#account-content'>{dashboardPage ? dashboard.skipToContent : labels.skipToContent}</a>
    <ClientAccountNavigation locale={locale} labels={dashboard.navigation} preferences={navigationLabels}
      beforeNavigate={confirmLeaving} beforeDashboardNavigate={intakePage ? confirmDashboardNavigation : undefined}
      localeDestination={localeDestination}
      sessionToolbar={toolbarInNavigation ? sessionPanel : undefined} />
    <main ref={main} id='account-content' tabIndex={-1} className='account-main' data-dashboard={dashboardPage || undefined}
      data-dashboard-recovery={recoveringDashboard || undefined}>
      {!toolbarInNavigation && sessionPanel}
      <p role='status' className='sr-only'>{checkingAccess ? labels.access.checking : (loadingIntake || loadingDashboard) ? intakeLabels.loading : ''}</p>
      {showPageHeading && <>
        {intakePage && <Link href='/dashboard' className='account-back-link max-[42rem]:hidden!' onNavigate={event => {
          if (!confirmDashboardNavigation()) event.preventDefault();
        }}>{dashboard.navigation.backToDashboard}</Link>}
        {!replacementSelection && <header className='account-heading'>
          <h1>{receiptPage ? dashboard.caseView.submissionReceipt : participantPage ? intakeLabels.guided.joint.invitation.yourIncome
            : intakePage ? intakeLabels.title : labels.title}</h1>
          {!dedicatedIntakePage && <p>{intakePage ? intakeLabels.description : labels.description}</p>}
        </header>}
      </>}
      {recoveringDashboard ? <ClientDashboardSessionLock session={session} labels={dashboard} sessionLabels={labels.session}
        signInHref={fullSignInHref} signOut={() => void signOut()} retryLock={() => void controller.session.lockNow()}
        retryAccess={() => void controller.session.resume()} />
      : signingOut ? <section className='account-access' aria-busy={state.phase === 'signing-out'}>
        <h1>{dashboardPage ? dashboard.title : labels.title}</h1>
        {state.phase === 'logout-unconfirmed' ? <><p role='alert'>{labels.access.logoutUnconfirmed}</p>
          <Button onClick={() => void signOut()}>{labels.access.retryLogout}</Button></>
          : <p role='status'>{labels.access.signOutPending}</p>}
      </section> : dialog ? <section className='account-access'>
        <h1>{authenticationMessages.reauthentication.title}</h1><p>{authenticationMessages.reauthentication.description}</p>
        {!state.reauthenticationOpen && <div className='account-action-row'>
          <Button ref={reopen} onClick={() => controller.reopenReauthentication()}>{authenticationMessages.reauthentication.reopen}</Button>
          <Link href={fullSignInHref} onClick={rememberRecovery}>{authenticationMessages.reauthentication.fullSignIn}</Link>
        </div>}
      </section> : reauthenticationKey !== null ? <section className='account-sheet account-access account-auth'>
        <AuthenticationFlowProvider key={`${origin}:${locale}`} origin={origin} locale={locale} initialScreen='sign-in'
          reauthenticationKey={reauthenticationKey} verificationReturnPath={`/${locale}/verify-email?onboarding=sign-in`}
          onSessionChange={() => controller.conceal()} onComplete={() => {
            controller.completeReauthentication();
          }}>
          <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{ Common: authenticationMessages.common }}>
            <AuthenticationContent locale={locale} messages={authenticationMessages} />
          </NextIntlClientProvider>
        </AuthenticationFlowProvider>
      </section> : active || checkingAccess ? <div
        key={dedicatedIntakePage ? selectedIntakeDestination ?? `${pathname}:invalid-selection` : intakePage ? clientIntakePath : pathname}
        ref={content} className='account-content'
        aria-busy={reserveContentHeight} data-reserve-height={reserveContentHeight || undefined}
        data-conversation-slot={conversationDetail || undefined}>
        {dashboardProfile && <ClientStaffWorkspaceLink
          key={JSON.stringify([dashboardProfile.viewer.userId, dashboardProfile.viewer.sessionId,
            dashboardProfile.session.signInId, dashboardProfile.session.policy, state.staffAccess])}
          label={dashboard.navigation.staff} viewer={dashboardProfile.viewer} signInId={dashboardProfile.session.signInId}
          policy={dashboardProfile.session.policy} admittedStaff={state.staffAccess} beforeNavigate={confirmLeaving} />}
        {reserveContentHeight && <div className={intakePage && guidedIntake ? 'account-page-loading' : 'account-page-skeleton'}
          data-account-loading={intakePage && guidedIntake ? 'intake' : undefined}
          data-account-skeleton={intakePage && guidedIntake ? undefined : skeletonPage}>
          {dashboardPage ? <ClientDashboardSkeleton title={dashboard.title} description={dashboard.filing.firstBody} draftRows={lastDashboardRows} />
            : intakePage ? <IntakePageLoading guided={guidedIntake}
              workspace={lastIntakeWorkspace} label={intakeLabels.loading} />
            : supportPage ? <CustomerSupportSkeleton locale={locale} ticket={supportTicketPage} />
            : conversationPage ? <ClientConversationSkeleton locale={locale}
              lock={<ClientSessionLockButton label={labels.session.lockNow} disabled reserved />} />
            : <AccountOverviewSkeleton />}
        </div>}
        {/* Keep the admitted Intake component mounted for local create/select
            so its focus intent survives the placeholder. A session check still
            unmounts the private component until current admission succeeds. */}
        {active && !loadingDashboard && !intakeCaseMismatch && (!reserveContentHeight || intakePage) && children}
        {dashboardProfile && <div className='client-dashboard-links'>
          <Link href='/home' prefetch={false}>{dashboard.navigation.home}</Link>
        </div>}
      </div> : <section className='account-access'>
        {!showPageHeading && <h1>{dashboardPage ? dashboard.title : labels.title}</h1>}
        {accessProblem && <>
          <p role='alert'>{accessProblem}</p>
          {signInRequired ? <Button onClick={reauthenticate}>{labels.access.continueSignIn}</Button>
            : <Button variant='secondary' onClick={() => void controller.refresh()}>{labels.access.retry}</Button>}
        </>}
        {state.phase === 'concealed' && session.status?.reason === 'ACCOUNT_SETUP_REQUIRED' &&
          <Button onClick={reauthenticate}>{labels.access.continueSetup}</Button>}
      </section>}
    </main>
    {dialog && <ReauthenticationDialog key={reauthenticationKey} open={state.reauthenticationOpen} intentKey={reauthenticationKey} origin={origin}
      locale={locale} messages={authenticationMessages} fullSignInHref={fullSignInHref}
      onClose={() => controller.closeReauthentication()} onExit={() => { rememberRecovery(); controller.closeReauthentication(); }}
      onSuspend={() => controller.session.conceal()}
      onAuthenticated={async status => {
        const result = await controller.resumeAfterReauthentication(status, dedicatedIntakePage ? undefined : pathname);
        if (result === 'account-changed' || result === 'dashboard') {
          window.location.assign(`/${locale}${defaultAuthenticationContinuation}`);
        }
        return result;
      }} />}
  </div>;
}
