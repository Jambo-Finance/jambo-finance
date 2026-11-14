'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { Button } from '@/components/controls/button';
import { Link, usePathname, useRouter } from '@/localization/navigation';
import { AuthenticationFlowProvider } from '../authentication/flow-provider';
import { AuthenticationContent } from '../authentication/authentication-flow';
import { useSessionRedirect } from '../authentication/use-session-redirect';
import { ReauthenticationDialog } from '../authentication/reauthentication-dialog';
import { authenticationContinuationForPathname, defaultAuthenticationContinuation, sessionRecoveryContinuation, withAuthenticationContinuation, withClientRecovery } from '../authentication/continuation';
import { clearClientRecovery, readAdmittedClientRecovery } from '../authentication/client-session-recovery';
import { ClientDashboardSkeleton } from '../client-dashboard/dashboard';
import { dashboardLabels } from '../client-dashboard/labels';
import { ClientAccountNavigation, ClientStaffWorkspaceLink } from '../client-dashboard/navigation';
import { ClientDashboardSessionLock, dashboardSessionRecovery } from '../client-dashboard/session-lock';
import { CustomerSupportSkeleton } from '../general-support/customer-support-skeleton';
import { ClientSessionLockButton, StaffSessionPanel } from '../staff-session/session-panel';
import { ClientConversationSkeleton } from '../tax-filing-cases/client-conversation-skeleton';
import { clientIntakePath, readClientCasePath, readClientIntakePath } from '../tax-filing-cases/client-routes';
import { useClientAccount } from './context';
import { AccountOverviewSkeleton, IntakePageSkeleton } from './page-skeletons';
import './account.css';
import '../client-dashboard/shell.css';
import '../authentication/screens.css';

export function ClientAccountFrame({ children }: { children: ReactNode }) {
  const { controller, state, labels, locale, navigationLabels, origin, authenticationMessages, intakeLabels } = useClientAccount();
  const router = useRouter(), pathname = usePathname();
  const shell = useRef<HTMLDivElement>(null);
  const reopen = useRef<HTMLButtonElement>(null);
  const main = useRef<HTMLElement>(null);
  const sessionToolbar = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const lastPathname = useRef(pathname);
  const [lastDashboardRows, setLastDashboardRows] = useState(0);
  const [lastIntakeRows, setLastIntakeRows] = useState<number | null>(null);
  const reauthenticationKey = state.reauthenticationKey;
  const intake = useSyncExternalStore(controller.intake.subscribe, controller.intake.getSnapshot, controller.intake.getServerSnapshot);
  const session = useSyncExternalStore(controller.session.subscribe, controller.session.getSnapshot, controller.session.getServerSnapshot);
  const recordActivity = useCallback((event: Event) => {
    controller.recordActivity(event.target instanceof Element && Boolean(event.target.closest('[data-intake-activity]')));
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
  const intakeCaseMismatch = intakeRoute?.caseId != null && (intake.phase === 'selecting'
    || intake.phase === 'editing' && intake.intake?.taxFilingCaseId !== intakeRoute.caseId);
  const loadingIntake = active && intakePage && (intake.phase === 'concealed' || intake.phase === 'summary'
    || intake.phase === 'checking' || intakeCaseMismatch || (intake.phase === 'selecting' && intake.busy));
  const loadingDashboard = dashboardPage && (checkingAccess || active && (intake.phase === 'concealed' || intake.phase === 'checking'));
  const dashboardProfile = active && dashboardPage && !loadingDashboard ? state.profile : null;
  const reserveContentHeight = checkingAccess || loadingIntake || loadingDashboard;
  // Keep structural row counts for skeleton geometry. Concealment removes
  // protected fields and actions from the document during readmission.
  if (dashboardProfile && intake.phase === 'summary' && lastDashboardRows !== intake.drafts.length) {
    setLastDashboardRows(intake.drafts.length);
  }
  if (active && intakePage && (intake.phase === 'editing' || intake.phase === 'selecting' && !intake.busy)) {
    const rows = intake.phase === 'selecting' ? intake.drafts.length : null;
    if (rows !== lastIntakeRows) setLastIntakeRows(rows);
  }
  const sessionProblem = session.phase === 'unavailable' ? labels.session.unavailable
    : session.phase === 'denied' ? labels.session.deniedBody : null;
  const signInRequired = state.error === 'SESSION_REQUIRED' && !sessionProblem;
  const accessProblem = sessionProblem ?? (state.phase === 'unavailable' && ['ready', 'warning'].includes(session.phase)
    ? signInRequired ? labels.access.signInRequired : labels.access.unavailable : null);
  const showPageHeading = (active || checkingAccess || Boolean(accessProblem)) && (overviewPage || intakePage);
  const dialog = state.reauthenticationMode === 'dialog' && reauthenticationKey !== null;
  const signInPath = '/sign-in?notice=session-ended';
  const continuation = authenticationContinuationForPathname(pathname);
  const fullSignInHref = intakePage || conversationPage ? withClientRecovery(signInPath)
    : withAuthenticationContinuation(signInPath, continuation ? sessionRecoveryContinuation(continuation) : null);
  const rememberRecovery = useCallback(() => controller.rememberRecovery(pathname), [controller, pathname]);
  const newCaseSignInHref = useCallback(() => {
    // A fresh protected link has no earlier viewer to recover. The Case still
    // checks current participation after the new sign-in.
    if (!conversationPage || controller.hasPriorAdmission(pathname)) return null;
    const destination = authenticationContinuationForPathname(pathname);
    return destination ? withAuthenticationContinuation(signInPath, destination) : null;
  }, [controller, conversationPage, pathname, signInPath]);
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
    onReauthenticate: reauthenticateSession, sessionEndedHref });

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
    if (state.recoveryFallback) router.replace(defaultAuthenticationContinuation);
  }, [pathname, router, state.recoveryFallback]);

  useLayoutEffect(() => {
    controller.setRecoveryPathname(pathname);
    controller.setIntakeView(dashboardPage ? 'dashboard' : intakePage ? 'intake' : null, intakeRoute?.caseId);
  }, [controller, dashboardPage, intakePage, intakeRoute?.caseId, pathname]);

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
    if (!conversationDetail || !frame || !page || !masthead) return;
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
      const editing = conversationPage && document.activeElement?.matches('.client-conversation-composer textarea') === true;
      if (!zoomed && !keyboard && !editing) fullHeight = height;
      keyboard = conversationPage && phone.matches && !zoomed && (keyboard || editing)
        && fullHeight - height >= 80;
      frame.toggleAttribute('data-case-keyboard', keyboard);
      if (keyboard) frame.style.setProperty('--account-viewport-top', `${viewport?.offsetTop ?? 0}px`);
      else frame.style.removeProperty('--account-viewport-top');
      frame.style.setProperty('--account-viewport-height', `${height}px`);
      const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      const pageStyle = getComputedStyle(page);
      const padding = Number.parseFloat(pageStyle.paddingBlockStart) + Number.parseFloat(pageStyle.paddingBlockEnd);
      const toolbarHeight = toolbar?.getClientRects().length ? toolbar.getBoundingClientRect().height
        + Number.parseFloat(getComputedStyle(toolbar).marginBlockEnd) : 0;
      const room = height - masthead.getBoundingClientRect().height - toolbarHeight - padding;
      frame.toggleAttribute('data-conversation-in-flow', zoomed || room < (keyboard ? 18 : 16) * rem);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(masthead);
    if (toolbar) observer.observe(toolbar);
    window.addEventListener('resize', measure);
    viewport?.addEventListener('resize', measure);
    if (conversationPage) viewport?.addEventListener('scroll', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
      viewport?.removeEventListener('resize', measure);
      viewport?.removeEventListener('scroll', measure);
      frame.removeAttribute('data-case-keyboard');
      frame.removeAttribute('data-conversation-in-flow');
      frame.style.removeProperty('--account-viewport-height');
      frame.style.removeProperty('--account-viewport-top');
    };
  }, [conversationDetail, conversationPage, showSessionToolbar]);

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
  function reauthenticate() {
    controller.reauthenticate();
  }
  async function signOut() {
    if (!signingOut && !confirmLeaving()) return;
    await controller.signOut();
  }
  const skeletonPage = dashboardPage ? 'dashboard' : intakePage ? 'intake' : supportTicketPage ? 'support-ticket'
    : supportPage ? 'support' : conversationPage ? 'conversation' : 'overview';

  return <div ref={shell} className='client-account' data-dashboard-recovery={recoveringDashboard || undefined}
    data-conversation-detail={conversationDetail || undefined} data-case-conversation={conversationPage || undefined}>
    <a className='account-skip' href='#account-content'>{dashboardPage ? dashboard.skipToContent : labels.skipToContent}</a>
    <ClientAccountNavigation locale={locale} labels={dashboard.navigation} preferences={navigationLabels}
      beforeNavigate={confirmLeaving} />
    <main ref={main} id='account-content' tabIndex={-1} className='account-main' data-dashboard={dashboardPage || undefined}
      data-dashboard-recovery={recoveringDashboard || undefined}>
      {showSessionToolbar && <div ref={sessionToolbar} className='account-session' hidden={recoveringDashboard}>
        <div hidden={Boolean(sessionProblem)}>
          <StaffSessionPanel controller={controller.session} labels={labels.session} onReauthenticate={reauthenticateSession}
            checkOnWindowFocus={!dashboardPage} onActivity={recordActivity} clientToolbar accessPending={reserveContentHeight}
            lockInConversation={conversationPage} />
        </div>
      </div>}
      <p role='status' className='sr-only'>{checkingAccess ? labels.access.checking : (loadingIntake || loadingDashboard) ? intakeLabels.loading : ''}</p>
      {showPageHeading && <>
        {intakePage && <Link href='/dashboard' className='account-back-link' onNavigate={event => {
          if (intake.pendingOperation) {
            if (!window.confirm(intakeLabels.saveUnconfirmed)) event.preventDefault();
          } else if (!confirmLeaving()) event.preventDefault();
          else controller.intake.discardUnsavedAnswers();
        }}>{dashboard.navigation.backToDashboard}</Link>}
        <header className='account-heading'>
          <h1>{intakePage ? intakeLabels.title : labels.title}</h1>
          <p>{intakePage ? intakeLabels.description : labels.description}</p>
        </header>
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
      </section> : active || checkingAccess ? <div key={intakePage ? clientIntakePath : pathname} ref={content} className='account-content'
        aria-busy={reserveContentHeight} data-reserve-height={reserveContentHeight || undefined}
        data-conversation-slot={conversationDetail || undefined}>
        {dashboardProfile && <ClientStaffWorkspaceLink
          key={JSON.stringify([dashboardProfile.viewer.userId, dashboardProfile.viewer.sessionId,
            dashboardProfile.session.signInId, dashboardProfile.session.policy, state.staffAccess])}
          label={dashboard.navigation.staff} viewer={dashboardProfile.viewer} signInId={dashboardProfile.session.signInId}
          policy={dashboardProfile.session.policy} admittedStaff={state.staffAccess} beforeNavigate={confirmLeaving} />}
        {reserveContentHeight && <div className='account-page-skeleton' data-account-skeleton={skeletonPage}>
          {dashboardPage ? <ClientDashboardSkeleton title={dashboard.title} description={dashboard.filing.firstBody} draftRows={lastDashboardRows} />
            : intakePage ? <IntakePageSkeleton draftRows={lastIntakeRows} />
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
        const result = await controller.resumeAfterReauthentication(status, pathname);
        if (result === 'account-changed' || result === 'dashboard') {
          window.location.assign(`/${locale}${defaultAuthenticationContinuation}`);
        }
        return result;
      }} />}
  </div>;
}
