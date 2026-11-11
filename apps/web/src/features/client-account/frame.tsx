'use client';

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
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
import { ClientAccountNavigation, ClientDashboardLinks } from '../client-dashboard/navigation';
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
  const dashboardPage = pathname === '/dashboard';
  const intakePage = pathname === '/account/intake';
  const dashboard = dashboardLabels[locale];
  const signingOut = state.phase === 'signing-out' || state.phase === 'logout-unconfirmed' || state.phase === 'signed-out';
  const recoveringDashboard = dashboardPage && !signingOut && reauthenticationKey === null && dashboardSessionRecovery(session);
  const active = state.phase === 'active' && state.profile !== null && !signingOut && reauthenticationKey === null
    && (!dashboardPage || session.phase === 'ready' || session.phase === 'warning');
  const checkingSession = session.phase === 'checking' || session.phase === 'concealed';
  const checkingAccess = !signingOut && reauthenticationKey === null && (state.phase === 'checking'
    || checkingSession && (state.phase === 'concealed' || state.phase === 'active'));
  const loadingDashboard = dashboardPage && (checkingAccess || active && (intake.phase === 'concealed' || intake.phase === 'checking'));
  const showAccessProgress = !recoveringDashboard && loadingDashboard && ['checking', 'concealed', 'ready'].includes(session.phase);
  const accessProgressLabel = dashboard.access[active ? 'loading' : 'checking'];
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
    if (!slot || !active || loadingDashboard) return;
    // Keep the scroll range during a recheck using only the slot's size.
    // The protected children are removed from the DOM until readmission.
    const measure = () => slot.style.setProperty('--account-content-height', `${slot.getBoundingClientRect().height}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [active, pathname, loadingDashboard]);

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
        <div hidden={showAccessProgress}>
          <StaffSessionPanel controller={controller.session} labels={labels.session} onReauthenticate={reauthenticate}
            checkOnWindowFocus={!dashboardPage} />
        </div>
        {showAccessProgress && <div className='staff-session-toolbar account-access-check'>
          <AccountAccessStatus label={accessProgressLabel} />
        </div>}
      </div>}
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
      </section> : dashboardPage && (active || loadingDashboard) ? <div ref={content} className='account-content'
        aria-busy={loadingDashboard} data-reserve-height={loadingDashboard || undefined}>
        {loadingDashboard ? <ClientDashboardSkeleton title={dashboard.title} /> : children}
        {active && !loadingDashboard && state.profile && <ClientDashboardLinks
          key={JSON.stringify([state.profile.viewer.userId, state.profile.viewer.sessionId, state.profile.session.signInId, state.profile.session.policy])}
          labels={dashboard.navigation} viewer={state.profile.viewer} signInId={state.profile.session.signInId}
          policy={state.profile.session.policy} admittedStaff={state.staffAccess} />}
      </div> : active ? children : <section className='account-access' aria-busy={state.phase === 'checking'}>
        <h1>{dashboardPage ? dashboard.title : labels.title}</h1>
        {state.phase === 'checking' && <p role='status'>{dashboardPage ? dashboard.access.checking : labels.access.checking}</p>}
        {state.phase === 'unavailable' && <>
          <p role='alert'>{state.error === 'SESSION_REQUIRED' ? labels.access.signInRequired : labels.access.unavailable}</p>
          <div className='account-action-row'><Button variant='secondary' onClick={() => void controller.refresh()}>{labels.access.retry}</Button>
            <Button onClick={reauthenticate}>{labels.access.continueSignIn}</Button></div>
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
