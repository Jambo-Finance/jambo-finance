'use client';

import { ChevronDown, Menu } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import { Skeleton } from '@/components/feedback/skeleton';
import { Dialog, DialogTrigger, DialogContent, DialogTitle } from '@/components/controls/dialog';
import { NavigationPopover } from '@/components/controls/navigation-popover';
import { Logo } from '@/components/branding/logo';
import { LanguageSelector } from '@/components/navigation/language-selector';
import { ThemeSwitch } from '@/components/theme/theme-switch';
import { isUuid, isUuidV4 } from '@/lib/route-identifiers';
import { Link, usePathname, useRouter } from '@/localization/navigation';
import { notifySessionChange } from '@/features/authentication/session-change';
import { AuthenticationFormSkeleton } from '@/features/authentication/form-skeleton';
import { StaffSessionPanel } from '@/features/staff-session/session-panel';
import { staffSessionLabels } from '@/features/staff-session/labels';
import { useSessionRedirect } from '@/features/authentication/use-session-redirect';
import { authenticationContinuationForLocation, defaultAuthenticationContinuation, withAuthenticationContinuation } from '@/features/authentication/continuation';
import type { AuthenticationMessages } from '@/features/authentication/messages';
import { useWorkspace } from './context';
import { StaffInvitationsSkeleton } from './invitations-skeleton';
import { WorkspaceBackdrop } from './workspace-backdrop';
import { workspacePageTitle, WorkspacePageSkeleton } from './workspace-page-skeleton';
import { useIntakeSubmissionsWorkAccess } from './intake-submissions';
import './workspace.css';
import '@/features/authentication/screens.css';

type DesktopMenu = 'administration' | 'profile';
type SignInFallbackProps = { fullSignInHref: string; messages: AuthenticationMessages };

function SignInFallback({ fullSignInHref, messages, loading = false }: SignInFallbackProps & { loading?: boolean }) {
  const labels = messages.reauthentication;
  return <>
    {loading ? <AuthenticationFormSkeleton showHeading={false} /> : <p role='alert'>{labels.unavailable}</p>}
    <div className='workspace-actions'><Link href={fullSignInHref}>{labels.fullSignIn}</Link></div>
  </>;
}

function deferSignIn<Props>(load: () => Promise<(props: Props) => ReactNode>) {
  return lazy<(props: Props & SignInFallbackProps) => ReactNode>(() => load().then(
    component => ({ default: component }),
    () => ({ default: SignInFallback }),
  ));
}

type WorkspaceSignInProps = Parameters<typeof import('./sign-in').WorkspaceSignIn>[0];
type ReauthenticationDialogProps = Parameters<typeof import('@/features/authentication/reauthentication-dialog').ReauthenticationDialog>[0];
const WorkspaceSignIn = deferSignIn<WorkspaceSignInProps>(() => import('./sign-in').then(module => module.WorkspaceSignIn));
const ReauthenticationDialog = deferSignIn<ReauthenticationDialogProps>(() => import('@/features/authentication/reauthentication-dialog')
  .then(module => module.ReauthenticationDialog));

const preparationPath = '/staff/work/preparation';

export function WorkspaceFrame({ children, navigationLabels, authenticationMessages, preparationEnabled = false }: {
  children: ReactNode; navigationLabels: { home: string; language: string; toNight: string; toDay: string };
  authenticationMessages: AuthenticationMessages;
  preparationEnabled?: boolean;
}) {
  const { controller, labels, locale, state, origin } = useWorkspace();
  const intakeWork = useIntakeSubmissionsWorkAccess();
  const session = useSyncExternalStore(controller.session.subscribe, controller.session.getSnapshot, controller.session.getServerSnapshot);
  const pathname = usePathname(), router = useRouter();
  const searchParams = useSearchParams();
  const selectedSubmission = searchParams?.get('submissionId');
  useLayoutEffect(() => () => controller.clearOriginalDownloadReturn(), [controller, pathname, selectedSubmission]);
  const [drawerEpoch, setDrawerEpoch] = useState<number | null>(null);
  const [desktopMenu, setDesktopMenu] = useState<{ name: DesktopMenu; epoch: number; pathname: string } | null>(null);
  const lastOpenedDesktopMenu = useRef<DesktopMenu | null>(null);
  const drawerOpenedEpoch = useRef<number | null>(null);
  const reopen = useRef<HTMLButtonElement>(null);
  const main = useRef<HTMLElement>(null);
  const accessErrorHeading = useRef<HTMLHeadingElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const chrome = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const focusedContent = useRef(false);
  const [logoutPending, setLogoutPending] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);
  const reauthenticationKey = state.reauthenticationKey;
  const dialog = state.reauthenticationMode === 'dialog' && reauthenticationKey !== null;
  const continuation = authenticationContinuationForLocation(pathname, searchParams);
  const fullSignInHref = withAuthenticationContinuation('/sign-in?notice=session-ended', continuation);
  const currentSession = session.phase === 'ready' || session.phase === 'warning';
  const allowed = currentSession && state.phase === 'active' && !!state.admission && !logoutPending && reauthenticationKey === null;
  const detailId = /^\/staff\/work\/(?:conversations|general-support)\/([^/]+)$/.exec(pathname)?.[1];
  useLayoutEffect(() => {
    const route = '/staff/work/conversations';
    if (pathname === '/staff/administration/members') controller.setEntryTarget({ members: true });
    else if (pathname === '/staff') controller.setEntryTarget({ overview: true });
    else if (pathname === route) controller.setEntryTarget({});
    else if (pathname.startsWith(route + '/')) {
      const id = pathname.slice(route.length + 1);
      controller.setEntryTarget(isUuidV4(id) ? { taxFilingCaseId: id } : undefined, () => {
        const queue = content.current?.querySelector('.conversation-inbox[data-view="thread"] .conversation-inbox-queue');
        return !document.hidden && Boolean(queue?.getClientRects().length);
      });
    } else controller.setEntryTarget(undefined);
  }, [controller, pathname]);
  const detailLayout = detailId !== undefined && isUuid(detailId);
  const detailSlot = allowed && detailLayout;
  const intakeDetail = pathname.startsWith('/staff/work/intake/');
  const supportDesk = pathname === '/staff/work/general-support' || pathname.startsWith('/staff/work/general-support/');
  const returnToMenuQuery = supportDesk
    ? '(max-width: 44rem), (max-width: 64rem) and (orientation: portrait)'
    : '(max-width: 44rem)';
  const drawerQuery = intakeDetail ? '(max-width: 64rem)' : returnToMenuQuery;
  const folio = pathname === '/staff' || pathname === '/staff/work' || pathname === preparationPath
    || pathname === '/staff/work/intake' || pathname.startsWith('/staff/administration/');
  const workSurface = pathname === '/staff' || pathname === '/staff/work' || pathname.startsWith('/staff/work/');
  const drawerOpen = allowed && drawerEpoch === state.epoch;
  const invitationsPage = pathname === '/staff/administration/invitations';
  const accessPending = !allowed && !logoutPending && reauthenticationKey === null
    && (state.phase === 'checking' || state.phase === 'concealed' || state.phase === 'active')
    && (currentSession || session.phase === 'checking' || session.phase === 'concealed');
  const accessError = !logoutPending && reauthenticationKey === null && state.phase === 'unavailable';
  const membershipDenied = state.error === 'WORKSPACE_REQUIRED';
  const shellAccessError = accessError && (session.phase === 'denied' || session.phase === 'unavailable');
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
  useEffect(() => {
    if (!drawerOpen) return;
    const drawerLayout = window.matchMedia(drawerQuery);
    const closeIfDocked = () => { if (!drawerLayout.matches) setDrawerEpoch(null); };
    closeIfDocked();
    drawerLayout.addEventListener('change', closeIfDocked);
    return () => drawerLayout.removeEventListener('change', closeIfDocked);
  }, [drawerOpen, drawerQuery]);
  useSessionRedirect({ controller: controller.session, continuation, disabled: logoutPending || reauthenticationKey !== null,
    onReauthenticate: () => controller.reauthenticate('dialog') });
  const admission = allowed ? state.admission : null;
  const administrationDenied = admission && admission.membership.role !== 'admin' && pathname.startsWith('/staff/administration/');
  useEffect(() => { if (dialog && !state.reauthenticationOpen) reopen.current?.focus(); }, [dialog, state.reauthenticationOpen]);
  useLayoutEffect(() => {
    if (accessPending && session.phase === 'checking' && focusedContent.current && !document.hidden
      && document.activeElement === document.body) main.current?.focus({ preventScroll: true });
  }, [accessPending, session.phase]);
  useLayoutEffect(() => {
    if (accessError && !document.hidden) accessErrorHeading.current?.focus();
  }, [accessError]);
  useLayoutEffect(() => {
    const header = chrome.current;
    const layout = column.current;
    const mainElement = main.current;
    if (!header || !layout || !mainElement) return;
    const viewport = window.visualViewport;
    const size = () => {
      const zoomed = viewport ? viewport.scale !== 1 : false;
      const height = viewport && !zoomed ? viewport.height : window.innerHeight;
      const headerHeight = header.getBoundingClientRect().height;
      const rootRem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      const mainStyle = getComputedStyle(mainElement);
      const padding = Number.parseFloat(mainStyle.paddingBlockStart) + Number.parseFloat(mainStyle.paddingBlockEnd);
      const room = height - headerHeight;
      // Leave room to reach content when the warning or keyboard takes most of the viewport.
      const sticky = !zoomed && room >= 10 * rootRem;
      layout.toggleAttribute('data-workspace-chrome-in-flow', !sticky);
      layout.style.setProperty('--staff-chrome-block-size', sticky ? `${headerHeight}px` : '0px');
      layout.toggleAttribute('data-workspace-detail-bounded', detailLayout && !zoomed && room - padding >= 16 * rootRem);
      if (detailLayout) layout.style.setProperty('--staff-detail-viewport', `${height}px`);
      else layout.style.removeProperty('--staff-detail-viewport');
    };
    size();
    const observer = new ResizeObserver(size);
    observer.observe(header);
    window.addEventListener('resize', size);
    viewport?.addEventListener('resize', size);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', size);
      viewport?.removeEventListener('resize', size);
    };
  }, [detailLayout]);
  useLayoutEffect(() => {
    const slot = content.current;
    const body = slot?.firstElementChild;
    if (!allowed || detailLayout || !slot || !body) return;
    const measure = () => {
      if (body.querySelector('[data-staff-resource-pending]')) return;
      slot.style.setProperty('--staff-content-block-size', `${body.getBoundingClientRect().height}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, [allowed, detailLayout, pathname]);

  async function signOut() {
    setLogoutPending(true); setLogoutFailed(false); controller.clearOriginalDownloadReturn();
    controller.conceal(); controller.session.invalidate();
    try {
      const { createAuthenticationClient } = await import('@/features/authentication/authentication-client');
      const result = await createAuthenticationClient(origin).signOut();
      if (result.error || !result.data || typeof result.data !== 'object'
        || !('success' in result.data) || result.data.success !== true) {
        setLogoutFailed(true); return;
      }
    } catch {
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
    aria-current={pathname === href || href !== '/staff' && pathname.startsWith(href + '/')
      && !(href === '/staff/work' && pathname === preparationPath) ? 'page' : undefined}
    className='workspace-nav-link'>{text}</Link>;
  const hasWork = admission?.capabilities.caseConversations || admission?.capabilities.generalSupport || intakeWork;
  const groups = admission ? [
    ...(admission.membership.role === 'admin' ? [{ name: 'administration' as const, label: labels.nav.administration,
      links: [{ href: '/staff/administration/members', label: labels.nav.staffDirectory },
        { href: '/staff/administration/invitations', label: labels.nav.staffInvitations },
        { href: '/staff/administration/case-email', label: labels.caseEmail.nav },
        { href: '/staff/administration/engineering', label: labels.nav.engineering },
        { href: '/staff/administration/removal-requests', label: labels.removal.title }] }] : []),
  ] : [];
  function sidebarNavigation() {
    return <nav aria-label={labels.title} className='workspace-nav workspace-nav-side'>
      {link('/staff', labels.nav.overview)}
      {hasWork && link('/staff/work', labels.nav.work)}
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
      className='workspace-select' destination={continuation} /><ThemeSwitch className='workspace-theme' labels={navigationLabels} /></div>;
  }
  function account(reserveSpace = false) {
    return <div className='workspace-account'>
      {admission ? <><strong>{admission.viewer.fullName ?? admission.viewer.email}</strong>
        <span>{labels.roles[admission.membership.role]}</span></> : reserveSpace && <>
        <strong className='min-h-lh' aria-hidden='true' /><span className='min-h-lh' aria-hidden='true' />
      </>}
      {preferences()}
      {admission ? <Button variant='secondary' onClick={() => void signOut()}>{labels.common.signOut}</Button>
        : reserveSpace && <Button variant='secondary' disabled className='invisible' aria-hidden='true'>{labels.common.signOut}</Button>}
    </div>;
  }
  return <Dialog open={drawerOpen}
    onOpenChange={open => setDrawerEpoch(open && allowed ? state.epoch : null)}>
    <div className='staff-workspace' data-admitted={allowed} data-access-pending={accessPending || undefined}
      data-staff-support-desk={supportDesk || undefined}
      data-staff-folio={folio || undefined}
      data-staff-intake-detail={intakeDetail || undefined}
      onFocusCapture={event => { focusedContent.current = !!content.current?.contains(event.target); }}>
    <a className='workspace-skip' href='#staff-content'>{labels.common.skipToContent}</a>
    <WorkspaceBackdrop labels={labels.slideshow} active={allowed} showPhotos={!intakeDetail}>{slideshowControls => <>
    <aside className='workspace-sidebar'>{brand()}
      {allowed ? sidebarNavigation() : accessPending && <div className='grid gap-5 py-3' aria-hidden='true'>
        {[0, 1, 2, 3].map(row => <Skeleton key={row} className='h-4 w-28' />)}
      </div>}
      {account(true)}
    </aside>
    <div className='workspace-content-column' ref={column}>
      <div className='workspace-chrome' ref={chrome}>
    <header className='workspace-desktop-header'><div className='workspace-desktop-masthead'>{brand()}
      {allowed && <nav aria-label={labels.title} className='workspace-nav workspace-nav-top'>
        {link('/staff', labels.nav.overview)}
        {hasWork && link('/staff/work', labels.nav.work)}
        {preparationEnabled && link(preparationPath, labels.nav.preparation)}
        {groups.map(group => <NavigationPopover key={group.name} aria-label={group.label} className='workspace-popover' align='start' sideOffset={6}
          open={openDesktopMenu === group.name} onOpenChange={open => changeDesktopMenu(group.name, open)}
          onCloseAutoFocus={event => restoreDesktopFocus(group.name, event)}
          trigger={<button type='button' className='workspace-nav-trigger'><span>{group.label}</span><ChevronDown size={16} aria-hidden='true' /></button>}>
          {group.links.map(item => link(item.href, item.label))}
        </NavigationPopover>)}
        {link('/staff/account', labels.nav.myAccount)}
      </nav>}
      {!allowed && <div className='workspace-nav-top workspace-nav-skeleton' aria-hidden='true'>
        {accessPending && ['w-16', 'w-20', 'w-28', 'w-20'].map((width, index) => <Skeleton key={index} className={`h-4 ${width}`} />)}
      </div>}
      {admission ? <NavigationPopover aria-label={labels.account.title} className='workspace-popover workspace-popover-profile' align='end' sideOffset={6}
        open={openDesktopMenu === 'profile'} onOpenChange={open => changeDesktopMenu('profile', open)}
        onCloseAutoFocus={event => restoreDesktopFocus('profile', event)}
        trigger={<button type='button' className='workspace-profile-trigger'><strong>{admission.viewer.fullName ?? admission.viewer.email}</strong>
          <span className='workspace-profile-role'>{labels.roles[admission.membership.role]}<ChevronDown size={16} aria-hidden='true' /></span></button>}>
        {account()}
      </NavigationPopover> : preferences()}</div>
    </header>
      <header className='workspace-mobile-header'>
        {allowed && <DialogTrigger asChild><Button variant='secondary' aria-label={labels.common.menu}>
          {supportDesk && <Menu className='workspace-desk-menu-icon' size={19} aria-hidden />}
          {labels.common.menu}</Button></DialogTrigger>}
        {!allowed && <div className='relative' aria-hidden='true'>
          <Button variant='secondary' disabled className='invisible'>{labels.common.menu}</Button>
          {accessPending && <Skeleton className='absolute inset-0 rounded-lg' />}
        </div>}
        {brand()}
      </header>
      <div className='workspace-session' data-workspace-access-error={shellAccessError || undefined}>
        {slideshowControls}
        <StaffSessionPanel controller={controller.session} labels={staffSessionLabels[locale]}
          enabled={!logoutPending && reauthenticationKey === null} checkOnWindowFocus={false} onReauthenticate={reauthenticate}
          accessPending={accessPending} />
        {shellAccessError && <div className='staff-session-toolbar' aria-hidden='true'><span className='h-11' /></div>}
      </div>
      </div>
      <main id='staff-content' className='workspace-main' ref={main} tabIndex={-1}>
        <p className='sr-only' role='status'>{accessPending ? labels.common.loading : ''}</p>
        <div key={pathname} ref={content} className='workspace-content'>
        <div className='workspace-content-body' data-workspace-work-surface={workSurface || undefined}
          data-workspace-detail-layout={detailLayout || undefined} data-workspace-detail-slot={detailSlot || undefined}>
        {logoutPending ? <section className='workspace-access'><h1>{labels.common.signOut}</h1>
          {logoutFailed && <><p role='alert'>{labels.account.signOutUnconfirmed}</p>
            <Button onClick={() => void signOut()}>{labels.common.signOut}</Button></>}</section>
          : dialog ? <section className='workspace-access'>
            <h1>{authenticationMessages.reauthentication.title}</h1><p>{authenticationMessages.reauthentication.description}</p>
            {!state.reauthenticationOpen && <div className='workspace-actions'>
              <Button ref={reopen} onClick={() => controller.reopenReauthentication()}>{authenticationMessages.reauthentication.reopen}</Button>
              <Link href={fullSignInHref}>{authenticationMessages.reauthentication.fullSignIn}</Link>
            </div>}
            <Suspense fallback={state.reauthenticationOpen
              ? <SignInFallback fullSignInHref={fullSignInHref} messages={authenticationMessages} loading /> : null}>
              <ReauthenticationDialog key={reauthenticationKey} open={state.reauthenticationOpen} intentKey={reauthenticationKey} origin={origin} locale={locale}
                messages={authenticationMessages} fullSignInHref={fullSignInHref} onClose={() => controller.closeReauthentication()}
                onSuspend={() => controller.session.conceal()}
                onExit={() => controller.closeReauthentication()} onAuthenticated={async status => {
                  const result = await controller.resumeAfterReauthentication(status);
                  if (result === 'account-changed') window.location.assign(`/${locale}${defaultAuthenticationContinuation}`);
                  return result;
                }} />
            </Suspense>
          </section> : reauthenticationKey !== null ? <section className='workspace-access'>
            <Suspense fallback={<SignInFallback fullSignInHref={fullSignInHref} messages={authenticationMessages} loading />}>
              <WorkspaceSignIn key={`${origin}:${locale}`} origin={origin} locale={locale} messages={authenticationMessages}
                reauthenticationKey={reauthenticationKey} fullSignInHref={fullSignInHref} onSessionChange={() => controller.conceal()}
                onComplete={() => controller.completeReauthentication()} />
            </Suspense>
          </section> : allowed ? (administrationDenied ? <section className='workspace-panel'>
            <h1>{workspacePageTitle(pathname, labels)}</h1>
            <p role='alert'>{labels.errors.WORKSPACE_ADMIN_REQUIRED}</p>
          </section> : children) : accessPending ? <div className='workspace-access-skeleton'>
            {invitationsPage ? <StaffInvitationsSkeleton labels={labels} />
              : <WorkspacePageSkeleton pathname={pathname} labels={labels} locale={locale} />}
          </div>
          : accessError ? <section className='workspace-panel'>
            <h1 ref={accessErrorHeading} tabIndex={-1}>{labels.admission.unavailableTitle}</h1>
            <p role='alert'>{membershipDenied ? labels.admission.unavailableBody : labels.notices.loadFailed}</p>
            <div className='workspace-actions'>{membershipDenied
              ? <Button onClick={reauthenticate}>{labels.admission.signIn}</Button>
              : <Button variant='secondary' onClick={() => void controller.refresh()}>{labels.admission.checkAgain}</Button>}</div>
          </section> : <section className='workspace-access'><h1>{labels.title}</h1></section>}
        </div>
        </div>
      </main>
    </div>
    </>}</WorkspaceBackdrop>
    <DialogContent className='workspace-drawer' lang={locale} aria-describedby={undefined}
      onOpenAutoFocus={() => { drawerOpenedEpoch.current = state.epoch; }} onCloseAutoFocus={event => {
      const current = controller.getSnapshot();
      if (current.phase !== 'active' || current.epoch !== drawerOpenedEpoch.current) event.preventDefault();
      else if (!window.matchMedia(returnToMenuQuery).matches) {
        event.preventDefault();
        main.current?.focus({ preventScroll: true });
      }
    }}>
      <DialogTitle className='sr-only'>{labels.common.menu}</DialogTitle>
      <div className='workspace-drawer-header'>{brand()}<Button variant='secondary' onClick={close}>{labels.common.closeMenu}</Button></div>
      {allowed && <>{sidebarNavigation()}{account()}</>}
    </DialogContent>
    </div>
  </Dialog>;
}
