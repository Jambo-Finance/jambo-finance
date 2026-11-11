'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import { Dialog, DialogTrigger, DialogContent, DialogTitle } from '@/components/controls/dialog';
import { Logo } from '@/components/branding/logo';
import { LanguageSelector } from '@/components/navigation/language-selector';
import { ThemeSwitch } from '@/components/theme/theme-switch';
import { Link, usePathname, useRouter } from '@/localization/navigation';
import { createAuthenticationClient } from '@/features/authentication/authentication-client';
import { notifySessionChange } from '@/features/authentication/session-change';
import { StaffSessionPanel } from '@/features/staff-session/session-panel';
import { staffSessionLabels } from '@/features/staff-session/labels';
import { AuthenticationFlowProvider } from '@/features/authentication/flow-provider';
import { AuthenticationContent } from '@/features/authentication/authentication-flow';
import { useSessionRedirect } from '@/features/authentication/use-session-redirect';
import { ReauthenticationDialog } from '@/features/authentication/reauthentication-dialog';
import { authenticationContinuationForPathname, withAuthenticationContinuation } from '@/features/authentication/continuation';
import type { AuthenticationMessages } from '@/features/authentication/messages';
import { generalSupportLabels } from '@/features/general-support/labels';
import { NextIntlClientProvider } from 'next-intl';
import { useWorkspace } from './context';
import './workspace.css';
import '@/features/authentication/screens.css';

export function WorkspaceFrame({ children, navigationLabels, authenticationMessages }: {
  children: ReactNode; navigationLabels: { home: string; language: string; toNight: string; toDay: string };
  authenticationMessages: AuthenticationMessages;
}) {
  const { controller, labels, locale, state, origin } = useWorkspace();
  const pathname = usePathname(), router = useRouter();
  const [drawerEpoch, setDrawerEpoch] = useState<number | null>(null);
  const drawerOpenedEpoch = useRef<number | null>(null);
  const reopen = useRef<HTMLButtonElement>(null);
  const [logoutPending, setLogoutPending] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);
  const reauthenticationKey = state.reauthenticationKey;
  const dialog = state.reauthenticationMode === 'dialog' && reauthenticationKey !== null;
  const fullSignInHref = withAuthenticationContinuation('/sign-in?notice=session-ended', authenticationContinuationForPathname(pathname));
  const allowed = state.phase === 'active' && !!state.admission && !logoutPending && reauthenticationKey === null;
  useSessionRedirect({ controller: controller.session, disabled: logoutPending || reauthenticationKey !== null,
    onReauthenticate: () => controller.reauthenticate('dialog') });
  const admission = allowed ? state.admission : null;
  useEffect(() => { if (dialog && !state.reauthenticationOpen) reopen.current?.focus(); }, [dialog, state.reauthenticationOpen]);

  async function signOut() {
    setLogoutPending(true); setLogoutFailed(false); controller.conceal(); controller.session.invalidate();
    const result = await createAuthenticationClient(origin).signOut();
    if (result.error || !result.data || typeof result.data !== 'object'
      || !('success' in result.data) || result.data.success !== true) {
      setLogoutFailed(true); return;
    }
    notifySessionChange();
    router.replace('/sign-in');
  }
  const close = () => setDrawerEpoch(null);
  const reauthenticate = () => controller.reauthenticate();
  const link = (href: string, text: string) => <Link key={href} href={href} onClick={close}
    aria-current={pathname === href || href !== '/staff' && pathname.startsWith(href + '/') ? 'page' : undefined}
    className='workspace-nav-link'>{text}</Link>;
  const groups = admission ? [
    ...(admission.capabilities.caseConversations || admission.capabilities.generalSupport ? [{ label: labels.nav.work,
      links: [
        ...(admission.capabilities.caseConversations ? [{ href: '/staff/work/conversations', label: labels.nav.caseConversations }] : []),
        ...(admission.capabilities.generalSupport ? [{ href: '/staff/work/general-support', label: generalSupportLabels[locale].nav.staff }] : []),
      ] }] : []),
    ...(admission.membership.role === 'admin' ? [{ label: labels.nav.administration,
      links: [{ href: '/staff/administration/members', label: labels.nav.staffDirectory },
        { href: '/staff/administration/invitations', label: labels.nav.staffInvitations },
        { href: '/staff/administration/removal-requests', label: labels.removal.title }] }] : []),
  ] : [];
  function navigation(mode: 'top' | 'side') {
    return <nav aria-label={labels.title} className={'workspace-nav workspace-nav-' + mode}>
      {link('/staff', labels.nav.overview)}
      {groups.map(group => <details key={group.label} open={mode === 'side'} className='workspace-nav-group'>
        <summary>{group.label}<span aria-hidden='true'>⌄</span></summary>
        <div>{group.links.map(item => link(item.href, item.label))}</div>
      </details>)}
      {link('/staff/account', labels.nav.myAccount)}
    </nav>;
  }
  function brand() {
    return <div className='workspace-brand'><Logo locale={locale} homeLabel={navigationLabels.home} />
      <p>{labels.title}</p></div>;
  }
  function preferences() {
    return <div className='workspace-preferences'><LanguageSelector currentLocale={locale} label={navigationLabels.language}
      className='workspace-select' /><ThemeSwitch className='workspace-theme' labels={navigationLabels} /></div>;
  }
  function account() {
    return <div className='workspace-account'>
      {admission && <><strong>{admission.viewer.fullName ?? admission.viewer.email}</strong>
        <span>{labels.roles[admission.membership.role]}</span></>}
      {preferences()}
      {admission && <Button variant='secondary' onClick={() => void signOut()}>{labels.common.signOut}</Button>}
    </div>;
  }
  return <Dialog open={allowed && drawerEpoch === state.epoch}
    onOpenChange={open => setDrawerEpoch(open && allowed ? state.epoch : null)}>
    <div className='staff-workspace' data-admitted={allowed}>
    <a className='workspace-skip' href='#staff-content'>{labels.common.skipToContent}</a>
    <header className='workspace-desktop-header'><div className='workspace-desktop-masthead'>{brand()}
      {admission ? <details className='workspace-profile'><summary><strong>{admission.viewer.fullName ?? admission.viewer.email}</strong>
        <span>{labels.roles[admission.membership.role]} ⌄</span></summary><div>{account()}</div></details> : preferences()}</div>
      {allowed && navigation('top')}
    </header>
    {allowed && <aside className='workspace-sidebar'>{brand()}{navigation('side')}{account()}</aside>}
    <div className='workspace-content-column'>
      <header className='workspace-mobile-header'>
        {allowed && <DialogTrigger asChild><Button variant='secondary' aria-label={labels.common.menu}>
          {labels.common.menu}</Button></DialogTrigger>}
        {brand()}
      </header>
      <div className='workspace-session'><StaffSessionPanel controller={controller.session} labels={staffSessionLabels[locale]}
        enabled={!logoutPending && reauthenticationKey === null} onReauthenticate={reauthenticate} /></div>
      <main id='staff-content' className='workspace-main'>
        {logoutPending ? <section className='workspace-access'><h1>{labels.common.signOut}</h1>
          {logoutFailed && <><p role='alert'>{labels.account.signOutUnconfirmed}</p>
            <Button onClick={() => void signOut()}>{labels.common.signOut}</Button></>}</section>
          : dialog ? <section className='workspace-access'>
            <h1>{authenticationMessages.reauthentication.title}</h1><p>{authenticationMessages.reauthentication.description}</p>
            {!state.reauthenticationOpen && <div className='workspace-actions'>
              <Button ref={reopen} onClick={() => controller.reopenReauthentication()}>{authenticationMessages.reauthentication.reopen}</Button>
              <Link href={fullSignInHref}>{authenticationMessages.reauthentication.fullSignIn}</Link>
            </div>}
          </section> : reauthenticationKey !== null ? <section className='workspace-access'>
            <AuthenticationFlowProvider key={`${origin}:${locale}`} origin={origin} locale={locale} initialScreen='sign-in' reauthenticationKey={reauthenticationKey}
              verificationReturnPath={`/${locale}/verify-email?onboarding=sign-in`}
              onSessionChange={() => controller.conceal()} onComplete={() => controller.completeReauthentication()}>
              <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{ Common: authenticationMessages.common }}>
                <AuthenticationContent locale={locale} messages={authenticationMessages} />
              </NextIntlClientProvider>
            </AuthenticationFlowProvider>
          </section> : allowed ? children : <section className='workspace-access' aria-busy={state.phase === 'checking'}>
            <h1>{labels.title}</h1>{state.phase !== 'concealed' && <p role='status'>{state.phase === 'checking'
              ? labels.common.loading : state.error === 'WORKSPACE_REQUIRED' ? labels.admission.unavailableBody : labels.notices.loadFailed}</p>}
            {state.phase === 'unavailable' && <div className='workspace-actions'><Button variant='secondary' onClick={() => void controller.refresh()}>{labels.admission.checkAgain}</Button>
              <Button onClick={reauthenticate}>{labels.admission.signIn}</Button></div>}
          </section>}
      </main>
    </div>
    <DialogContent className='workspace-drawer' lang={locale} aria-describedby={undefined}
      onOpenAutoFocus={() => { drawerOpenedEpoch.current = state.epoch; }} onCloseAutoFocus={event => {
      if (controller.getSnapshot().phase !== 'active' || controller.getSnapshot().epoch !== drawerOpenedEpoch.current) event.preventDefault();
    }}>
      <DialogTitle className='sr-only'>{labels.common.menu}</DialogTitle>
      <div className='workspace-drawer-header'>{brand()}<Button variant='secondary' onClick={close}>{labels.common.closeMenu}</Button></div>
      {allowed && <>{navigation('side')}{account()}</>}
    </DialogContent>
    {dialog && <ReauthenticationDialog key={reauthenticationKey} open={state.reauthenticationOpen} intentKey={reauthenticationKey} origin={origin} locale={locale}
      messages={authenticationMessages} fullSignInHref={fullSignInHref} onClose={() => controller.closeReauthentication()}
      onExit={() => controller.closeReauthentication()} onAuthenticated={async status => {
        const result = await controller.resumeAfterReauthentication(status);
        if (result === 'account-changed') window.location.assign(`/${locale}/account`);
        return result;
      }} />}
    </div>
  </Dialog>;
}
