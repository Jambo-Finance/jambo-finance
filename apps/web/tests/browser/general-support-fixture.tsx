'use client';

import type { ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import type { Locale } from '@/localization/routing';
import { ThemeProvider } from '@/components/theme/theme-provider';
import type { AuthenticationMessages } from '@/features/authentication/messages';
import { WorkspaceProvider } from '@/features/staff-workspace/context';
import { WorkspaceFrame } from '@/features/staff-workspace/frame';
import { workspaceLabels } from '@/features/staff-workspace/labels';
import { ClientAccountProvider } from '@/features/client-account/context';
import { ClientAccountFrame } from '@/features/client-account/frame';
import { clientAccountLabels, intakeLabels } from '@/features/client-account/labels';
import { accountSettingsLabels } from '@/features/account-settings/labels';
import en from '../../message-catalogs/en.json';
import sw from '../../message-catalogs/sw.json';

const messages = { en, sw };

/** Real shared frames/providers; only the runner's synthetic HTTP DTOs differ. */
export function GeneralSupportFixtureLayout({ children, locale, origin, authenticationMessages, surface }: {
  children: ReactNode; locale: Locale; origin: string;
  authenticationMessages: AuthenticationMessages; surface: 'staff' | 'account';
}) {
  const navigation = messages[locale].LocaleNavigation;
  const theme = messages[locale].ThemeSwitch;
  const navigationLabels = { home: navigation.home, language: navigation.label,
    toNight: theme.toNight, toDay: theme.toDay };
  return <NextIntlClientProvider locale={locale} messages={null} timeZone='UTC'>
    <ThemeProvider>
      {surface === 'account' ? <ClientAccountProvider locale={locale} origin={origin} labels={clientAccountLabels[locale]}
        settingsLabels={accountSettingsLabels[locale]} intakeLabels={intakeLabels[locale]}
        authenticationMessages={authenticationMessages} navigationLabels={navigationLabels}>
        <ClientAccountFrame>{children}</ClientAccountFrame>
      </ClientAccountProvider> : <WorkspaceProvider locale={locale} labels={workspaceLabels[locale]} origin={origin}>
        <WorkspaceFrame authenticationMessages={authenticationMessages} navigationLabels={navigationLabels}>{children}</WorkspaceFrame>
      </WorkspaceProvider>}
    </ThemeProvider>
  </NextIntlClientProvider>;
}

/** A fixed destination marker, never a simulated native sign-in ceremony. */
export function GeneralSupportFixtureDestination() { return <main data-fixture-destination='sign-in' />; }

export { CustomerGeneralSupportPage as default } from '@/features/general-support/pages';
