'use client';

import { NextIntlClientProvider, useTranslations } from 'next-intl';
import { useEffect, type ReactNode } from 'react';
import { usePathname, useRouter } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { useOnboarding } from './onboarding-context';
import { NativeOnboardingContent } from './onboarding-native-experience';
import type { NativeOnboardingMessages } from './onboarding-native-messages';
import { NativeOnboardingProvider } from './onboarding-native-provider';
import { nativeOnboardingRoutes, nativeOnboardingScreenForPathname } from './onboarding-native-routes';

/** The route layout owns this provider so page transitions retain current codes. */
export function NativeOnboardingRouteProvider({ origin, locale, children }: {
  origin: string;
  locale: Locale;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const requestedScreen = nativeOnboardingScreenForPathname(pathname);
  const initialScreen = requestedScreen === 'registration' || requestedScreen === 'email-verification'
    || requestedScreen === 'challenge' ? requestedScreen : 'sign-in';

  return <NativeOnboardingProvider origin={origin} locale={locale} initialScreen={initialScreen}
    verificationReturnPath={`/${locale}/verify-email?onboarding=sign-in`}
    onComplete={() => router.push('/')}>
    {children}
  </NativeOnboardingProvider>;
}

function NativeOnboardingRouteNavigation() {
  const pathname = usePathname();
  const router = useRouter();
  const native = useOnboarding().native;
  const screen = native?.screen;
  const waiting = !native || native.loading || native.busy || native.unavailable || native.logoutUnconfirmed;

  useEffect(() => {
    if (waiting || !screen) return;
    const destination = nativeOnboardingRoutes[screen];
    if (pathname !== destination) router.replace(destination, { scroll: false });
  }, [pathname, router, screen, waiting]);
  return null;
}

function VerificationReturnNotice({ error }: { error?: 'expiredLink' | 'invalidLink' }) {
  const translate = useTranslations('VerificationReturn');
  const native = useOnboarding().native;
  if (!error || native?.screen !== 'email-verification') return null;
  return <p role='alert' className='authentication-status' data-tone='error'>{translate(error)}</p>;
}

/** Native state selects the form; the address selects localized page metadata. */
export function NativeOnboardingRouteContent({ locale, messages, verificationReturnError }: {
  locale: Locale;
  messages: NativeOnboardingMessages;
  verificationReturnError?: 'expiredLink' | 'invalidLink';
}) {
  return <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{
    Common: messages.common, VerificationReturn: messages.pages['email-verification'],
  }}>
    <NativeOnboardingRouteNavigation />
    <VerificationReturnNotice error={verificationReturnError} />
    <NativeOnboardingContent locale={locale} messages={messages} />
  </NextIntlClientProvider>;
}
