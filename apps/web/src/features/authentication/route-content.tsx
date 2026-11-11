'use client';

import { NextIntlClientProvider, useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';
import { usePathname, useRouter } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { useAuthenticationFlow } from './flow-context';
import { AuthenticationContent } from './authentication-flow';
import type { AuthenticationMessages } from './messages';
import { AuthenticationFlowProvider } from './flow-provider';
import { authenticationRoutes, authenticationScreenForPathname } from './routes';
import { isPasswordResetPathname } from './password-reset-state';
import { authenticatorReplacementPath } from './authenticator-replacement-contract';
import { defaultAuthenticationContinuation, hasSessionEndNotice, readAuthenticationContinuation, withAuthenticationContinuation } from './continuation';
import { notifySessionChange } from './session-change';
import { useToast } from '@/components/feedback/toast';
import { GeneralSupportSignInEntry } from '@/features/general-support/sign-in-entry';

/** The route layout owns this provider so page transitions retain current codes. */
export function AuthenticationRouteProvider({ origin, locale, children, sessionEndedNotice }: {
  origin: string;
  locale: Locale;
  children: ReactNode;
  sessionEndedNotice: { title: string; body: string };
}) {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { toast } = useToast();
  const continuation = readAuthenticationContinuation(searchParams);
  const sessionEnded = pathname === '/sign-in' && hasSessionEndNotice(searchParams);

  useEffect(() => {
    if (!sessionEnded) return;
    toast({ id: 'session-ended', title: sessionEndedNotice.title, description: sessionEndedNotice.body });
    // Consume the notice once; keep only a validated destination, never tokens
    // or arbitrary query values from an earlier page.
    router.replace(withAuthenticationContinuation('/sign-in', continuation), { scroll: false });
  }, [sessionEnded, sessionEndedNotice.title, sessionEndedNotice.body, toast, router, continuation]);
  // Password reset and authenticator replacement own their transient forms
  // and destination independently of onboarding navigation.
  if (isPasswordResetPathname(pathname) || pathname === authenticatorReplacementPath) return children;
  const requestedScreen = authenticationScreenForPathname(pathname);
  const initialScreen = requestedScreen === 'registration' || requestedScreen === 'email-verification'
    || requestedScreen === 'challenge' ? requestedScreen : 'sign-in';

  return <AuthenticationFlowProvider origin={origin} locale={locale} initialScreen={initialScreen}
    completeExistingSession
    refreshOncePerReturn
    reauthenticationKey={sessionEnded ? 'session-ended' : undefined}
    verificationReturnPath={withAuthenticationContinuation(`/${locale}/verify-email?onboarding=sign-in`, continuation)}
    onComplete={() => {
      notifySessionChange();
      router.push(continuation ?? defaultAuthenticationContinuation);
    }}>
    {children}
  </AuthenticationFlowProvider>;
}

function AuthenticationRouteNavigation() {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const continuation = readAuthenticationContinuation(searchParams);
  const native = useAuthenticationFlow().native;
  const screen = native?.screen;
  const waiting = !native || native.loading || native.busy || native.unavailable || native.logoutUnconfirmed;

  useEffect(() => {
    if (waiting || !screen || screen === 'setup-complete') return;
    const destination = authenticationRoutes[screen];
    if (pathname !== destination) {
      router.replace(withAuthenticationContinuation(destination, continuation), { scroll: false });
    }
  }, [pathname, router, screen, waiting, continuation]);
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
  const pathname = usePathname();
  return <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{
    Common: messages.common, VerificationReturn: messages.pages['email-verification'],
  }}>
    <AuthenticationRouteNavigation />
    <VerificationReturnNotice error={verificationReturnError} />
    <AuthenticationContent locale={locale} messages={messages} completeAutomatically />
    {pathname === '/sign-in' && <GeneralSupportSignInEntry locale={locale} />}
  </NextIntlClientProvider>;
}
