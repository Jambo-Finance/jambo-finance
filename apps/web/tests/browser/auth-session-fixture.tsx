'use client';

import { useState, type ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { ThemeProvider } from '@/components/theme/theme-provider';
import { ToastProvider, useToast } from '@/components/feedback/toast';
import { Button } from '@/components/controls/button';
import { ClientAccountProvider } from '@/features/client-account/context';
import { ClientAccountFrame } from '@/features/client-account/frame';
import { AuthenticationRouteProvider } from '@/features/authentication/route-content';
import { AuthenticationHeader } from '@/features/authentication/header';
import { AuthenticationSlideshow } from '@/features/authentication/slideshow';
import type { AuthenticationMessages } from '@/features/authentication/messages';
import type { NotificationMessages } from '@/features/notifications/messages';
import { clientAccountLabels, intakeLabels } from '@/features/client-account/labels';
import { accountSettingsLabels } from '@/features/account-settings/labels';
import type { Locale } from '@/localization/routing';
import en from '../../message-catalogs/en.json';
import sw from '../../message-catalogs/sw.json';
import registrationEn from '../../message-catalogs/authentication/registration/en.json';
import registrationSw from '../../message-catalogs/authentication/registration/sw.json';
import sharedEn from '../../message-catalogs/authentication/shared/en.json';
import sharedSw from '../../message-catalogs/authentication/shared/sw.json';
import '@/features/authentication/screens.css';
import '@/features/authentication/layout.css';

const catalog = { en, sw };
const registration = { en: registrationEn, sw: registrationSw };
const shared = { en: sharedEn, sw: sharedSw };

export function AuthSessionRoot({ locale, notifications, children }: {
  locale: Locale; notifications: NotificationMessages; children: ReactNode;
}) {
  return <NextIntlClientProvider locale={locale} messages={null} timeZone='UTC'>
    <ThemeProvider><ToastProvider dismissLabel={notifications.dismissLabel} viewportLabel={notifications.viewportLabel}>
      {children}
    </ToastProvider></ThemeProvider>
  </NextIntlClientProvider>;
}

export function AuthSessionAccount({ locale, origin, messages, children }: {
  locale: Locale; origin: string; messages: AuthenticationMessages; children: ReactNode;
}) {
  const navigation = catalog[locale].LocaleNavigation, theme = catalog[locale].ThemeSwitch;
  return <ClientAccountProvider locale={locale} origin={origin} labels={clientAccountLabels[locale]}
    settingsLabels={accountSettingsLabels[locale]} intakeLabels={intakeLabels[locale]} authenticationMessages={messages}
    navigationLabels={{ home: navigation.home, language: navigation.label, toNight: theme.toNight, toDay: theme.toDay }}>
    <ClientAccountFrame>{children}</ClientAccountFrame>
  </ClientAccountProvider>;
}

export function AuthSessionAuthentication({ locale, origin, notifications, children }: {
  locale: Locale; origin: string; notifications: NotificationMessages; children: ReactNode;
}) {
  const navigation = catalog[locale].LocaleNavigation, theme = catalog[locale].ThemeSwitch;
  const introduction = registration[locale].introduction;
  // Keep the server-only getTranslations adapter outside this client fixture.
  // Chrome uses the saved layout classes and actual header/slideshow/components.
  return <AuthenticationRouteProvider origin={origin} locale={locale} sessionEndedNotice={notifications.sessionEnded}>
    <div className='authentication-layout'>
      <a className='authentication-skip' href='#authentication-content'>{shared[locale].skipToContent}</a>
      <AuthenticationHeader locale={locale} labels={{ home: navigation.home,
        language: navigation.label, toNight: theme.toNight, toDay: theme.toDay }} />
      <main className='authentication-main'>
        <aside className='authentication-introduction'><div className='authentication-welcome'>
          <h2>{introduction.heading}</h2><p>{introduction.description}</p>
        </div></aside>
        <section id='authentication-content' className='authentication-panel' tabIndex={-1} aria-label={shared[locale].Onboarding.contentLabel}>
          {children}
        </section>
      </main>
      <AuthenticationSlideshow labels={shared[locale].Slideshow} />
    </div>
  </AuthenticationRouteProvider>;
}

/** Operator-only fixture actions exercise the actual shared toast primitive. */
export function ToastInteractionFixture({ notifications }: { notifications: NotificationMessages }) {
  const { toast } = useToast();
  const [actions, setActions] = useState(0);
  return <main style={{ padding: '2rem', maxWidth: '48rem' }}>
    <h1>Synthetic notification checks</h1>
    <Button id='fixture-toast-trigger' onClick={() => toast({ id: 'fixture-action', title: notifications.sessionEnded.title,
      description: notifications.sessionEnded.body,
      action: { label: 'Review fixture', onClick: () => setActions(value => value + 1) } })}>Show fixture notification</Button>
    <output id='fixture-toast-actions'>{actions}</output>
  </main>;
}

export default function UnusedRootFixture() { return null; }
