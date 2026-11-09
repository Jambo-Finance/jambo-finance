'use client';

import { NextIntlClientProvider, useTranslations } from 'next-intl';
import { useEffect, type ReactNode } from 'react';
import { usePathname, useRouter } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { useAuthenticationFlow } from './flow-context';
import { AuthenticationContent } from './authentication-flow';
import type { AuthenticationMessages } from './messages';
import { AuthenticationFlowProvider } from './flow-provider';
import { authenticationRoutes, authenticationScreenForPathname } from './routes';
import { isPasswordResetPathname } from './password-reset-state';

/** The route layout owns this provider so page transitions retain current codes. */
export function AuthenticationRouteProvider({ origin, locale, children }: {
  origin: string;
  locale: Locale;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  // Reset pages use their own form state. Account-setup refresh/navigation must
  // not replace an external reset-link return or retain its transient inputs.
  if (isPasswordResetPathname(pathname)) return children;
  const requestedScreen = authenticationScreenForPathname(pathname);
  const initialScreen = requestedScreen === 'registration' || requestedScreen === 'email-verification'
    || requestedScreen === 'challenge' ? requestedScreen : 'sign-in';

  return <AuthenticationFlowProvider origin={origin} locale={locale} initialScreen={initialScreen}
    verificationReturnPath={`/${locale}/verify-email?onboarding=sign-in`}
    onComplete={() => router.push('/')}>
    {children}
  </AuthenticationFlowProvider>;
}

function AuthenticationRouteNavigation() {
  const pathname = usePathname();
  const router = useRouter();
  const native = useAuthenticationFlow().native;
  const screen = native?.screen;
  const waiting = !native || native.loading || native.busy || native.unavailable || native.logoutUnconfirmed;

  useEffect(() => {
    if (waiting || !screen) return;
    const destination = authenticationRoutes[screen];
    if (pathname !== destination) router.replace(destination, { scroll: false });
  }, [pathname, router, screen, waiting]);
  return null;
}

function VerificationReturnNotice({ error }: { error?: 'expiredLink' | 'invalidLink' }) {
  const translate = useTranslations('VerificationReturn');
  const native = useAuthenticationFlow().native;
  if (!error || native?.screen !== 'email-verification') return null;
  return <p role='alert' className='authentication-status' data-tone='error'>{translate(error)}</p>;
}

/** Native state selects the form; the address selects localized page metadata. */
export function AuthenticationRouteContent({ locale, messages, verificationReturnError }: {
  locale: Locale;
  messages: AuthenticationMessages;
  verificationReturnError?: 'expiredLink' | 'invalidLink';
}) {
  return <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{
    Common: messages.common, VerificationReturn: messages.pages['email-verification'],
  }}>
    <AuthenticationRouteNavigation />
    <VerificationReturnNotice error={verificationReturnError} />
    <AuthenticationContent locale={locale} messages={messages} />
  </NextIntlClientProvider>;
}
