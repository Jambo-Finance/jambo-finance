'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { Button } from '@/components/controls/button';
import { Link, usePathname, useRouter } from '@/localization/navigation';
import { AuthenticationFlowProvider } from '../authentication/flow-provider';
import { AuthenticationContent } from '../authentication/authentication-flow';
import { useSessionRedirect } from '../authentication/use-session-redirect';
import { ReauthenticationDialog } from '../authentication/reauthentication-dialog';
import { authenticationContinuationForPathname, withAuthenticationContinuation } from '../authentication/continuation';
import { ClientDashboardSkeleton } from '../client-dashboard/dashboard';
import { dashboardLabels } from '../client-dashboard/labels';
import { ClientAccountNavigation, ClientStaffWorkspaceLink } from '../client-dashboard/navigation';
import { ClientDashboardSessionLock, dashboardSessionRecovery } from '../client-dashboard/session-lock';
import { StaffSessionPanel } from '../staff-session/session-panel';
import { useClientAccount } from './context';
import './account.css';
import '../client-dashboard/shell.css';
import '../authentication/screens.css';

function AccountAccessStatus({ label }: { label: string }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timeout = window.setTimeout(() => setVisible(true), 600);
    return () => window.clearTimeout(timeout);
  }, []);
  return <p role='status'>{visible ? label : ''}</p>;
}

export function ClientAccountFrame({ children }: { children: ReactNode }) {
  const { controller, state, labels, locale, navigationLabels, origin, authenticationMessages, intakeLabels } = useClientAccount();
  const router = useRouter(), pathname = usePathname();
  const reopen = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const reauthenticationKey = state.reauthenticationKey;
  const intake = useSyncExternalStore(controller.intake.subscribe, controller.intake.getSnapshot, controller.intake.getServerSnapshot);
  const session = useSyncExternalStore(controller.session.subscribe, controller.session.getSnapshot, controller.session.getServerSnapshot);
  const recordActivity = useCallback((event: Event) => {
    controller.recordActivity(event.target instanceof Element && Boolean(event.target.closest('[data-intake-activity]')));
  }, [controller]);
  const dashboardPage = pathname === '/dashboard';
  const dashboard = dashboardLabels[locale];
  const signingOut = state.phase === 'signing-out' || state.phase === 'logout-unconfirmed' || state.phase === 'signed-out';
  const recoveringDashboard = dashboardPage && !signingOut && reauthenticationKey === null && dashboardSessionRecovery(session);
  const active = state.phase === 'active' && state.profile !== null && !signingOut && reauthenticationKey === null
    && (!dashboardPage || session.phase === 'ready' || session.phase === 'warning');
  const checkingSession = session.phase === 'checking' || session.phase === 'concealed';
  const checkingAccess = !signingOut && reauthenticationKey === null && (state.phase === 'checking'
    || checkingSession && (state.phase === 'concealed' || dashboardPage && state.phase === 'active'));
  const overviewPage = pathname === '/account';
  const intakePage = pathname === '/account/intake';
  const showPageHeading = (active || checkingAccess) && (overviewPage || intakePage);
  const loadingIntake = active && intakePage && (intake.phase === 'concealed' || intake.phase === 'summary'
    || intake.phase === 'checking' || (intake.phase === 'selecting' && intake.busy));
  const loadingDashboard = dashboardPage && (checkingAccess || active && (intake.phase === 'concealed' || intake.phase === 'checking'));
  const dashboardProfile = active && dashboardPage && !loadingDashboard ? state.profile : null;
  const reserveContentHeight = checkingAccess || loadingIntake || loadingDashboard;
  const showAccessProgress = !recoveringDashboard && reserveContentHeight && ['checking', 'concealed', 'ready'].includes(session.phase);
  const accessProgressLabel = loadingDashboard ? dashboard.access[active ? 'loading' : 'checking']
    : loadingIntake ? intakeLabels.loading : labels.access.loading;
  const sessionProblem = session.phase === 'unavailable' ? labels.session.unavailable
    : session.phase === 'denied' ? labels.session.deniedBody : null;
  const signInRequired = state.error === 'SESSION_REQUIRED' && !sessionProblem;
  const accessProblem = sessionProblem ?? (state.phase === 'unavailable' && ['ready', 'warning'].includes(session.phase)
    ? signInRequired ? labels.access.signInRequired : labels.access.unavailable : null);
  const dialog = state.reauthenticationMode === 'dialog' && reauthenticationKey !== null;
  const fullSignInHref = withAuthenticationContinuation('/sign-in?notice=session-ended', authenticationContinuationForPathname(pathname));
  useSessionRedirect({ controller: controller.session, disabled: signingOut || reauthenticationKey !== null || recoveringDashboard,
    onReauthenticate: () => controller.reauthenticate('dialog') });

  useEffect(() => {
    if (dialog && !state.reauthenticationOpen) reopen.current?.focus();
  }, [dialog, state.reauthenticationOpen]);

  useEffect(() => { if (state.phase === 'signed-out') router.replace('/sign-in'); }, [state.phase, router]);

  useLayoutEffect(() => {
    controller.setIntakeView(dashboardPage ? 'dashboard' : intakePage ? 'intake' : null);
  }, [controller, dashboardPage, intakePage]);

  useLayoutEffect(() => {
    const slot = content.current;
    if (!slot || !active || reserveContentHeight) return;
    // Keep the scroll range during a recheck using only the slot's size.
    // The protected children are removed from the DOM until readmission.
    const measure = () => slot.style.setProperty('--account-content-height', `${slot.getBoundingClientRect().height}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [active, pathname, reserveContentHeight]);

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

  return <div className='client-account' data-dashboard-recovery={recoveringDashboard || undefined}>
    <a className='account-skip' href='#account-content'>{dashboardPage ? dashboard.skipToContent : labels.skipToContent}</a>
    <ClientAccountNavigation locale={locale} labels={dashboard.navigation} preferences={navigationLabels}
      beforeNavigate={confirmLeaving} />
    <main id='account-content' tabIndex={-1} className='account-main' data-dashboard={dashboardPage || undefined}
      data-dashboard-recovery={recoveringDashboard || undefined}>
      {!signingOut && reauthenticationKey === null && <div className='account-session' data-checking={showAccessProgress || undefined} hidden={recoveringDashboard}>
        <div hidden={showAccessProgress || Boolean(sessionProblem)}>
          <StaffSessionPanel controller={controller.session} labels={labels.session} onReauthenticate={reauthenticate}
            checkOnWindowFocus={!dashboardPage} onActivity={recordActivity} />
        </div>
        {showAccessProgress && <div className='staff-session-toolbar account-access-check'>
          <AccountAccessStatus label={accessProgressLabel} />
        </div>}
      </div>}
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
          <Link href={fullSignInHref}>{authenticationMessages.reauthentication.fullSignIn}</Link>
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
      </section> : active || checkingAccess ? <div key={pathname} ref={content} className='account-content'
        aria-busy={reserveContentHeight} data-reserve-height={reserveContentHeight || undefined}>
        {dashboardProfile && <ClientStaffWorkspaceLink
          key={JSON.stringify([dashboardProfile.viewer.userId, dashboardProfile.viewer.sessionId,
            dashboardProfile.session.signInId, dashboardProfile.session.policy, state.staffAccess])}
          label={dashboard.navigation.staff} viewer={dashboardProfile.viewer} signInId={dashboardProfile.session.signInId}
          policy={dashboardProfile.session.policy} admittedStaff={state.staffAccess} beforeNavigate={confirmLeaving} />}
        {loadingDashboard ? <ClientDashboardSkeleton title={dashboard.title} /> : active && children}
        {dashboardProfile && <div className='client-dashboard-links'>
          <Link href='/home' prefetch={false}>{dashboard.navigation.home}</Link>
        </div>}
        {checkingAccess && showPageHeading && <div className='account-sheet account-access-placeholder' aria-hidden='true'>
          <span /><span />
        </div>}
      </div> : <section className='account-access'>
        <h1>{dashboardPage ? dashboard.title : labels.title}</h1>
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
      onClose={() => controller.closeReauthentication()} onExit={() => controller.closeReauthentication()}
      onAuthenticated={async status => {
        const result = await controller.resumeAfterReauthentication(status);
        if (result === 'account-changed') window.location.assign(`/${locale}/account`);
        return result;
      }} />}
  </div>;
}
