'use client';

import type { ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import type { Locale } from '@/localization/routing';
import { ThemeProvider } from '@/components/theme/theme-provider';
import { ClientAccountProvider } from '@/features/client-account/context';
import { ClientAccountFrame } from '@/features/client-account/frame';
import type { AuthenticationMessages } from '@/features/authentication/messages';
import { clientAccountLabels, intakeLabels } from '@/features/client-account/labels';
import { accountSettingsLabels } from '@/features/account-settings/labels';
import en from '../../message-catalogs/en.json';
import sw from '../../message-catalogs/sw.json';

const messages = { en, sw };

/** Real product composition; the runner substitutes only its HTTP responses. */
export function ClientAccountFixtureLayout({ children, locale, origin, authenticationMessages }: {
  children: ReactNode;
  locale: Locale;
  origin: string;
  authenticationMessages: AuthenticationMessages;
}) {
  const navigation = messages[locale].LocaleNavigation;
  const theme = messages[locale].ThemeSwitch;
  return <NextIntlClientProvider locale={locale} messages={null} timeZone='UTC'>
    <ThemeProvider>
      <ClientAccountProvider locale={locale} origin={origin} labels={clientAccountLabels[locale]}
        settingsLabels={accountSettingsLabels[locale]} intakeLabels={intakeLabels[locale]}
        authenticationMessages={authenticationMessages} navigationLabels={{ home: navigation.home,
          language: navigation.label, toNight: theme.toNight, toDay: theme.toDay }}>
        <ClientAccountFrame>{children}</ClientAccountFrame>
      </ClientAccountProvider>
    </ThemeProvider>
  </NextIntlClientProvider>;
}

/** A route marker only: no native sign-in/reset ceremony is simulated here. */
export function SyntheticDestination({ destination }: { destination: string }) {
  return <main data-fixture-destination={destination}><code>{destination}</code></main>;
}

export { ClientAccountHome as default } from '@/features/client-account/home';
