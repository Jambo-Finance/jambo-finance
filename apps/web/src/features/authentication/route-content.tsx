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
import { defaultAuthenticationContinuation, hasClientRecovery, hasSessionEndNotice, readAuthenticationContinuation,
  withAuthenticationContinuation, withClientRecovery } from './continuation';
import { completeClientRecovery } from './client-session-recovery';
import { hasRecoveryCodeSession, reauthenticationProof } from './reauthentication-state';
import { notifySessionChange } from './session-change';
import { signInHelpPath } from './sign-in-help-route';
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
  const recovering = hasClientRecovery(searchParams);
  const sessionEnded = pathname === '/sign-in' && hasSessionEndNotice(searchParams);

  useEffect(() => {
    if (!sessionEnded) return;
    toast({ id: 'session-ended', title: sessionEndedNotice.title, description: sessionEndedNotice.body });
    // Consume the notice once; keep only a validated destination, never tokens
    // or arbitrary query values from an earlier page.
    router.replace(recovering ? withClientRecovery('/sign-in') : withAuthenticationContinuation('/sign-in', continuation), { scroll: false });
  }, [sessionEnded, sessionEndedNotice.title, sessionEndedNotice.body, toast, router, continuation, recovering]);
  // Standalone Auth pages use the shell without onboarding reads or navigation.
  if (pathname === signInHelpPath || isPasswordResetPathname(pathname) || pathname === authenticatorReplacementPath) return children;
  const requestedScreen = authenticationScreenForPathname(pathname);
  const initialScreen = requestedScreen === 'registration' || requestedScreen === 'email-verification'
    || requestedScreen === 'challenge' ? requestedScreen : 'sign-in';

  const verificationPath = `/${locale}/verify-email?onboarding=sign-in`;
  return <AuthenticationFlowProvider origin={origin} locale={locale} initialScreen={initialScreen}
    completeExistingSession
    refreshOncePerReturn
    preferSignInStatusReceipt
    reauthenticationKey={sessionEnded || recovering ? 'session-ended' : undefined}
    verificationReturnPath={recovering ? withClientRecovery(verificationPath) : withAuthenticationContinuation(verificationPath, continuation)}
    onSignOut={notifySessionChange}
    onComplete={status => {
      notifySessionChange();
      if (hasRecoveryCodeSession(status)) return;
      router.push(recovering ? completeClientRecovery(reauthenticationProof(status)?.userId)
        : continuation ?? defaultAuthenticationContinuation);
    }}>
    {children}
  </AuthenticationFlowProvider>;
}

function AuthenticationRouteNavigation() {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const continuation = readAuthenticationContinuation(searchParams);
  const recovering = hasClientRecovery(searchParams);
  const native = useAuthenticationFlow().native;
  const screen = hasRecoveryCodeSession(native?.status) ? 'sign-in' : native?.screen;
  const waiting = !native || native.loading || native.foregroundPending || native.busy || native.unavailable || native.logoutUnconfirmed;

  useEffect(() => {
    if (waiting || !screen || screen === 'setup-complete') return;
    const destination = authenticationRoutes[screen];
    if (pathname !== destination) {
      router.replace(recovering ? withClientRecovery(destination) : withAuthenticationContinuation(destination, continuation), { scroll: false });
    }
  }, [pathname, router, screen, waiting, continuation, recovering]);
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
  const continuation = readAuthenticationContinuation(useSearchParams());
  const screen = authenticationScreenForPathname(pathname);
  const setup = screen === 'authenticator-setup' || screen === 'recovery-codes'
    || screen === 'passkey-setup' || screen === 'setup-complete';
  const supportEntry = <GeneralSupportSignInEntry locale={locale} />;
  const content = <AuthenticationContent locale={locale} messages={messages} completeAutomatically
    preserveInvitation={pathname === '/sign-in' && continuation?.endsWith('?participant=spouse')}
    recoveryHelp={supportEntry} routedSignIn={pathname === '/sign-in'} />;
  return <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{
    Common: messages.common, VerificationReturn: messages.pages['email-verification'],
  }}>
    <AuthenticationRouteNavigation />
    <VerificationReturnNotice error={verificationReturnError} />
    {setup ? <div data-authentication-setup=''>{content}</div> : content}
  </NextIntlClientProvider>;
}
