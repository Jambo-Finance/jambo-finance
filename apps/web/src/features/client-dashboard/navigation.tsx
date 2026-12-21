'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { Logo } from '@/components/branding/logo';
import { Button } from '@/components/controls/button';
import { LanguageSelector } from '@/components/navigation/language-selector';
import { ThemeSwitch } from '@/components/theme/theme-switch';
import { Link, usePathname } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import type { AccountProfile } from '../authentication/account-contract';
import { createWorkspaceClient } from '../staff-workspace/http-client';
import { readClientCasePath, readClientIntakePath } from '../tax-filing-cases/client-routes';
import type { DashboardLabels } from './labels';
import './navigation.css';

export function ClientAccountNavigation({ locale, labels, preferences, beforeNavigate, beforeDashboardNavigate,
  localeDestination, sessionToolbar }: {
  locale: Locale;
  labels: DashboardLabels['navigation'];
  preferences: { home: string; language: string; toNight: string; toDay: string };
  beforeNavigate: () => boolean;
  beforeDashboardNavigate?: () => boolean;
  localeDestination?: string;
  sessionToolbar?: ReactNode;
}) {
  const pathname = usePathname();
  const filing = readClientIntakePath(pathname) !== null || readClientCasePath(pathname) !== null;
  const help = pathname === '/account/support' || pathname.startsWith('/account/support/');
  const section = filing ? '/dashboard' : help ? '/account/support' : pathname.startsWith('/account/') ? '/account' : pathname;
  const links = [
    { href: '/dashboard', label: labels.dashboard },
    { href: '/account', label: labels.account },
    { href: '/account/support', label: labels.help },
    { href: '/about', label: labels.about, secondary: true },
    { href: '/blog', label: labels.blog, secondary: true },
  ];
  const navigation = <nav className='client-account-navigation' aria-label={labels.label}>
    {links.map(({ href, label, secondary }) => <Link key={href} href={href} prefetch={false}
      data-client-navigation-secondary={secondary || undefined}
      aria-current={pathname === href ? 'page' : section === href ? 'location' : undefined}
      onNavigate={event => {
        const confirm = href === '/dashboard' ? beforeDashboardNavigate ?? beforeNavigate : beforeNavigate;
        if (pathname !== href && !confirm()) event.preventDefault();
      }}>
      {label}
    </Link>)}
  </nav>;

  return <header className='account-masthead'>
    <div className='account-masthead-inner client-account-masthead-inner'>
      <Logo locale={locale} homeLabel={preferences.home} />
      {sessionToolbar ? <div className='client-account-navigation-row' data-dashboard-tools=''>
        {navigation}
        <div data-dashboard-photo-control='' />
        <div className='client-account-navigation-session' data-intake-session-in-navigation={filing || undefined}>{sessionToolbar}</div>
      </div> : navigation}
      <div className='account-preferences'>
        <LanguageSelector currentLocale={locale} label={preferences.language} className='account-locale-select'
          beforeChange={beforeNavigate} destination={localeDestination} />
        <ThemeSwitch labels={preferences} className='account-theme-button' />
      </div>
    </div>
  </header>;
}

export function ClientStaffWorkspaceLink({ label, viewer, signInId, policy, admittedStaff, beforeNavigate }: {
  label: string;
  viewer: AccountProfile['viewer'];
  signInId: AccountProfile['session']['signInId'];
  policy: AccountProfile['session']['policy'];
  admittedStaff: boolean | null;
  beforeNavigate: () => boolean;
}) {
  const { userId, sessionId } = viewer;
  const [staffAdmission, setStaffAdmission] = useState(false);
  useEffect(() => {
    // Timing narrows when to ask; only the current Staff service admission
    // can show this affordance. The Staff route rechecks its own access.
    if (admittedStaff !== null || policy === 'client' || !signInId) return;
    const request = new AbortController();
    void createWorkspaceClient().admission(request.signal).then(admission => {
      if (!request.signal.aborted && admission.viewer.userId === userId
        && admission.viewer.sessionId === sessionId && admission.sessionPolicy.signInId === signInId) {
        setStaffAdmission(true);
      }
    }).catch(() => {
      // Staff access is independent of the client's own Dashboard.
    });
    return () => request.abort();
  }, [admittedStaff, userId, sessionId, signInId, policy]);

  if (!(admittedStaff ?? staffAdmission)) return null;

  return <Button asChild variant='secondary' className='mb-3 max-w-full'>
    <Link href='/staff' prefetch={false} onNavigate={event => { if (!beforeNavigate()) event.preventDefault(); }}>
      {label}
    </Link>
  </Button>;
}
