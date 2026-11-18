'use client';

import { ChevronDown } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import { CaseConversationInboxSkeleton } from '@/features/tax-filing-cases/conversation-inbox-skeleton';
import { conversationLabels } from '@/features/tax-filing-cases/conversation-labels';
import { conversationListLabels } from '@/features/tax-filing-cases/list-labels';
import { isUuidV4 } from '@/lib/route-identifiers';
import { Dialog, DialogTrigger, DialogContent, DialogTitle } from '@/components/controls/dialog';
import { NavigationPopover } from '@/components/controls/navigation-popover';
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
import { WorkspaceBackdrop } from './workspace-backdrop';
import { WorkspaceOverviewSkeleton } from './overview-surface';
import './workspace.css';
import '@/features/authentication/screens.css';

type DesktopMenu = 'work' | 'administration' | 'profile';

const preparationPath = '/staff/work/preparation';

export function WorkspaceFrame({ children, navigationLabels, authenticationMessages, preparationEnabled = false }: {
  children: ReactNode; navigationLabels: { home: string; language: string; toNight: string; toDay: string };
  authenticationMessages: AuthenticationMessages;
  preparationEnabled?: boolean;
}) {
  const { controller, labels, locale, state, origin } = useWorkspace();
  const pathname = usePathname(), router = useRouter();
  const content = useRef<HTMLElement>(null);
  const caseRoute = '/staff/work/conversations';
  const candidateId = pathname.startsWith(caseRoute + '/') ? pathname.slice(caseRoute.length + 1) : undefined;
  const caseId = candidateId && isUuidV4(candidateId) ? candidateId : undefined;
  useLayoutEffect(() => {
    if (pathname === '/staff') controller.setEntryTarget({ overview: true });
    else if (pathname === '/staff/administration/members') controller.setEntryTarget({ members: true });
    else if (pathname === caseRoute) controller.setEntryTarget({});
    else if (caseId) controller.setEntryTarget({ taxFilingCaseId: caseId }, () => {
      const queue = content.current?.querySelector('.conversation-inbox[data-view="thread"] .conversation-inbox-queue');
      return !document.hidden && Boolean(queue?.getClientRects().length);
    });
    else controller.setEntryTarget(undefined);
  }, [controller, pathname, caseId]);
  const [drawerEpoch, setDrawerEpoch] = useState<number | null>(null);
  const [desktopMenu, setDesktopMenu] = useState<{ name: DesktopMenu; epoch: number; pathname: string } | null>(null);
  const lastOpenedDesktopMenu = useRef<DesktopMenu | null>(null);
  const drawerOpenedEpoch = useRef<number | null>(null);
  const reopen = useRef<HTMLButtonElement>(null);
  const [logoutPending, setLogoutPending] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);
  const reauthenticationKey = state.reauthenticationKey;
  const dialog = state.reauthenticationMode === 'dialog' && reauthenticationKey !== null;
  const fullSignInHref = withAuthenticationContinuation('/sign-in?notice=session-ended', authenticationContinuationForPathname(pathname));
  const allowed = state.phase === 'active' && !!state.admission && !logoutPending && reauthenticationKey === null;
  const openDesktopMenu = allowed && desktopMenu && desktopMenu.epoch === state.epoch && desktopMenu.pathname === pathname
    ? desktopMenu.name : null;
  if (desktopMenu && !openDesktopMenu) setDesktopMenu(null);
  useEffect(() => {
    if (!openDesktopMenu) return;
    const sidebar = window.matchMedia('(max-width: 64rem)');
    const closeOnSidebar = () => { if (sidebar.matches) setDesktopMenu(null); };
    closeOnSidebar();
    sidebar.addEventListener('change', closeOnSidebar);
    return () => sidebar.removeEventListener('change', closeOnSidebar);
  }, [openDesktopMenu]);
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
  function changeDesktopMenu(name: DesktopMenu, open: boolean) {
    if (open) {
      lastOpenedDesktopMenu.current = name;
      setDesktopMenu({ name, epoch: state.epoch, pathname });
    } else setDesktopMenu(current => current?.name === name ? null : current);
  }
  function restoreDesktopFocus(name: DesktopMenu, event: Event) {
    // The previous panel's delayed focus return can close its newly opened sibling.
    const current = controller.getSnapshot();
    if (lastOpenedDesktopMenu.current !== name || current.phase !== 'active' || current.epoch !== state.epoch) {
      event.preventDefault();
    }
  }
  const link = (href: string, text: string) => <Link key={href} href={href} onClick={close}
    aria-current={pathname === href || href !== '/staff' && pathname.startsWith(href + '/') ? 'page' : undefined}
    className='workspace-nav-link'>{text}</Link>;
  const groups = admission ? [
    ...(admission.capabilities.caseConversations || admission.capabilities.generalSupport ? [{ name: 'work' as const, label: labels.nav.work,
      links: [
        ...(admission.capabilities.caseConversations ? [{ href: '/staff/work/conversations', label: labels.nav.caseConversations }] : []),
        ...(admission.capabilities.generalSupport ? [{ href: '/staff/work/general-support', label: generalSupportLabels[locale].nav.staff }] : []),
      ] }] : []),
    ...(admission.membership.role === 'admin' ? [{ name: 'administration' as const, label: labels.nav.administration,
      links: [{ href: '/staff/administration/members', label: labels.nav.staffDirectory },
        { href: '/staff/administration/invitations', label: labels.nav.staffInvitations },
        { href: '/staff/administration/removal-requests', label: labels.removal.title }] }] : []),
  ] : [];
  function sidebarNavigation() {
    return <nav aria-label={labels.title} className='workspace-nav workspace-nav-side'>
      {link('/staff', labels.nav.overview)}
      {preparationEnabled && link(preparationPath, labels.nav.preparation)}
      {groups.map(group => <details key={group.name} open className='workspace-nav-group'>
        <summary>{group.label}<ChevronDown size={16} aria-hidden='true' /></summary>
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
    <WorkspaceBackdrop labels={labels.slideshow} active={allowed}>{slideshowControls => <>
    <header className='workspace-desktop-header'><div className='workspace-desktop-masthead'>{brand()}
      {allowed && <nav aria-label={labels.title} className='workspace-nav workspace-nav-top'>
        {link('/staff', labels.nav.overview)}
        {preparationEnabled && link(preparationPath, labels.nav.preparation)}
        {groups.map(group => <NavigationPopover key={group.name} aria-label={group.label} className='workspace-popover' align='start' sideOffset={6}
          open={openDesktopMenu === group.name} onOpenChange={open => changeDesktopMenu(group.name, open)}
          onCloseAutoFocus={event => restoreDesktopFocus(group.name, event)}
          trigger={<button type='button' className='workspace-nav-trigger'><span>{group.label}</span><ChevronDown size={16} aria-hidden='true' /></button>}>
          {group.links.map(item => link(item.href, item.label))}
        </NavigationPopover>)}
        {link('/staff/account', labels.nav.myAccount)}
      </nav>}
      {admission ? <NavigationPopover aria-label={labels.account.title} className='workspace-popover workspace-popover-profile' align='end' sideOffset={6}
        open={openDesktopMenu === 'profile'} onOpenChange={open => changeDesktopMenu('profile', open)}
        onCloseAutoFocus={event => restoreDesktopFocus('profile', event)}
        trigger={<button type='button' className='workspace-profile-trigger'><strong>{admission.viewer.fullName ?? admission.viewer.email}</strong>
          <span className='workspace-profile-role'>{labels.roles[admission.membership.role]}<ChevronDown size={16} aria-hidden='true' /></span></button>}>
        {account()}
      </NavigationPopover> : preferences()}</div>
    </header>
    {allowed && <aside className='workspace-sidebar'>{brand()}{sidebarNavigation()}{account()}</aside>}
    <div className='workspace-content-column'>
      <header className='workspace-mobile-header'>
        {allowed && <DialogTrigger asChild><Button variant='secondary' aria-label={labels.common.menu}>
          {labels.common.menu}</Button></DialogTrigger>}
        {brand()}
      </header>
      <div className='workspace-session'>
        {slideshowControls}
        <StaffSessionPanel controller={controller.session} labels={staffSessionLabels[locale]}
          enabled={!logoutPending && reauthenticationKey === null} onReauthenticate={reauthenticate} />
      </div>
      <main id='staff-content' className='workspace-main' ref={content}>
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
          </section> : allowed ? children
          : pathname === '/staff' && (state.phase === 'checking' || state.phase === 'concealed')
            ? <WorkspaceOverviewSkeleton labels={labels} />
          : (pathname === caseRoute || caseId) && (state.phase === 'checking' || state.phase === 'concealed')
            ? <CaseConversationInboxSkeleton labels={conversationLabels[locale]} listLabels={conversationListLabels[locale]} thread={caseId !== undefined} />
            : <section className='workspace-access' aria-busy={state.phase === 'checking'}>
            <h1>{labels.title}</h1>{state.phase !== 'concealed' && <p role='status'>{state.phase === 'checking'
              ? labels.common.loading : state.error === 'WORKSPACE_REQUIRED' ? labels.admission.unavailableBody : labels.notices.loadFailed}</p>}
            {state.phase === 'unavailable' && <div className='workspace-actions'><Button variant='secondary' onClick={() => void controller.refresh()}>{labels.admission.checkAgain}</Button>
              <Button onClick={reauthenticate}>{labels.admission.signIn}</Button></div>}
          </section>}
      </main>
    </div>
    </>}</WorkspaceBackdrop>
    <DialogContent className='workspace-drawer' lang={locale} aria-describedby={undefined}
      onOpenAutoFocus={() => { drawerOpenedEpoch.current = state.epoch; }} onCloseAutoFocus={event => {
      if (controller.getSnapshot().phase !== 'active' || controller.getSnapshot().epoch !== drawerOpenedEpoch.current) event.preventDefault();
    }}>
      <DialogTitle className='sr-only'>{labels.common.menu}</DialogTitle>
      <div className='workspace-drawer-header'>{brand()}<Button variant='secondary' onClick={close}>{labels.common.closeMenu}</Button></div>
      {allowed && <>{sidebarNavigation()}{account()}</>}
    </DialogContent>
    {dialog && <ReauthenticationDialog key={reauthenticationKey} open={state.reauthenticationOpen} intentKey={reauthenticationKey} origin={origin} locale={locale}
      messages={authenticationMessages} fullSignInHref={fullSignInHref} onClose={() => controller.closeReauthentication()}
      onExit={() => controller.closeReauthentication()} onSuspend={() => controller.session.conceal()} onAuthenticated={async status => {
        const result = await controller.resumeAfterReauthentication(status);
        if (result === 'account-changed') window.location.assign(`/${locale}/account`);
        return result;
      }} />}
    </div>
  </Dialog>;
}
