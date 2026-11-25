'use client';

import { NextIntlClientProvider } from 'next-intl';
import { AuthenticationContent } from '@/features/authentication/authentication-flow';
import { AuthenticationFlowProvider } from '@/features/authentication/flow-provider';
import type { AuthenticationMessages } from '@/features/authentication/messages';
import type { Locale } from '@/localization/routing';

export function WorkspaceSignIn({ origin, locale, messages, reauthenticationKey, onSessionChange, onComplete }: {
  origin: string; locale: Locale; messages: AuthenticationMessages; reauthenticationKey: number;
  onSessionChange: () => void; onComplete: () => void;
}) {
  return <AuthenticationFlowProvider origin={origin} locale={locale} initialScreen='sign-in' reauthenticationKey={reauthenticationKey}
    verificationReturnPath={`/${locale}/verify-email?onboarding=sign-in`} onSessionChange={onSessionChange} onComplete={onComplete}>
    <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{ Common: messages.common }}>
      <AuthenticationContent locale={locale} messages={messages} />
    </NextIntlClientProvider>
  </AuthenticationFlowProvider>;
}
