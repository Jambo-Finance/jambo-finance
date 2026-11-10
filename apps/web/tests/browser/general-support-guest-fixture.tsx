'use client';

import type { ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { ThemeProvider } from '@/components/theme/theme-provider';
import type { Locale } from '@/localization/routing';
import { GeneralSupportSignInEntry } from '@/features/general-support/sign-in-entry';

/** Actual guest source is rendered; only HTTP boundaries are synthetic. */
export function GuestSupportFixtureLayout({ children, locale }: { children: ReactNode; locale: Locale }) {
  return <NextIntlClientProvider locale={locale} messages={null} timeZone='UTC'>
    <ThemeProvider>{children}</ThemeProvider>
  </NextIntlClientProvider>;
}

/** Presentational entry only. No native Auth form, provider or ceremony is rendered. */
export function GuestSupportSignInEntryFixture({ locale }: { locale: Locale }) {
  return <div className='authentication-layout'><main className='guest-entry-fixture' data-guest-entry-only>
    <GeneralSupportSignInEntry locale={locale} />
  </main></div>;
}

export default function GuestSupportFixtureMarker() { return <main data-guest-fixture='route-marker' />; }
