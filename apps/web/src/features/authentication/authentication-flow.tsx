'use client';

import { NextIntlClientProvider, useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/controls/button';
import type { Locale } from '@/localization/routing';
import { useAuthenticationFlow, type OnboardingResult } from './flow-context';
import type { AccountSetupStatus } from './contracts';
import type { AuthenticationMessages } from './messages';
import { AuthenticationFlowProvider } from './flow-provider';
import { OnboardingScreenContent } from './screens';

export type AuthenticationFlowProps = {
  locale: Locale;
  origin: string;
  messages: AuthenticationMessages;
  reauthenticationKey?: string | number;
  onComplete?: (status: AccountSetupStatus) => void;
  onSignOut?: () => void;
  onSessionChange?: (status: AccountSetupStatus | null) => void;
};

function NativeSessionControls() {
  const common = useTranslations('Common');
  const native = useAuthenticationFlow().native;
  const [error, setError] = useState('');
  if (!native || (!native.unavailable && native.status.state !== 'authenticated')) return null;
  async function run(operation: () => Promise<OnboardingResult>) {
    setError('');
    try {
      const result = await operation();
      if (!result.ok) setError(result.message);
    } catch {
      setError('native.requestError');
    }
  }
  return (
    <div className='authentication-form' aria-busy={native.busy}>
      {error && (
        <p role='alert' className='authentication-status' data-tone='error'>
          {common(error)}
        </p>
      )}
      <div className='authentication-actions'>
        {native.unavailable && <Button
          variant='secondary'
          disabled={native.busy || native.loading}
          onClick={() => void run(() => native.refresh())}
        >
          {common('native.refreshSetup')}
        </Button>}
        {native.status.state === 'authenticated' && (
          <Button
            variant='secondary'
            disabled={native.busy || native.loading}
            onClick={() => void run(() => native.logout())}
          >
            {common('native.signOut')}
          </Button>
        )}
      </div>
    </div>
  );
}

export function AuthenticationContent({
  locale,
  messages,
  presentation = 'page',
  completeAutomatically = false,
}: {
  locale: Locale;
  messages: AuthenticationMessages;
  presentation?: 'page' | 'dialog';
  completeAutomatically?: boolean;
}) {
  const common = useTranslations('Common');
  const native = useAuthenticationFlow().native;
  const [logoutError, setLogoutError] = useState('');
  const content = useRef<HTMLDivElement>(null);
  const screen = native?.screen;
  const loading = native?.loading;
  const logoutUnconfirmed = native?.logoutUnconfirmed;
  const unavailable = native?.unavailable;
  useEffect(() => {
    if (!loading) content.current?.querySelector('h1')?.focus();
  }, [screen, loading, logoutUnconfirmed, unavailable]);
  if (!native) throw new Error('Native onboarding requires its provider.');
  if (native.logoutUnconfirmed)
    return (
      <div
        ref={content}
        className='authentication-form'
        aria-busy={native.busy}
      >
        <h1 tabIndex={-1} className='authentication-heading'>
          {common('native.logoutPendingHeading')}
        </h1>
        <p role='alert' className='authentication-status' data-tone='error'>
          {common(logoutError || 'native.logoutUnconfirmed')}
        </p>
        <div className='authentication-actions'>
          <Button
            disabled={native.busy}
            onClick={() => {
              setLogoutError('');
              void native.logout().then(
                (result) => {
                  if (!result.ok) setLogoutError(result.message);
                },
                () => setLogoutError('native.logoutUnconfirmed'),
              );
            }}
          >
            {common('native.retryLogout')}
          </Button>
        </div>
      </div>
    );
  if (native.loading)
    return (
      <p role='status' className='authentication-status'>
        {common('native.checkingSetup')}
      </p>
    );
  if (native.unavailable)
    return (
      <div ref={content} className='authentication-form'>
        <h1 tabIndex={-1} className='authentication-heading'>
          {common('native.refreshSetup')}
        </h1>
        <p role='alert' className='authentication-status' data-tone='error'>
          {common('native.unavailable')}
        </p>
        <NativeSessionControls />
      </div>
    );
  if (native.screen === 'setup-complete' && completeAutomatically)
    return <p role='status' className='authentication-status'>{common('native.checkingSetup')}</p>;
  const sessionKey =
    native.status.state === 'authenticated'
      ? `${native.status.account.id}:${native.status.session.id}`
      : 'signed-out';
  const screenKey = `${native.screen}:${sessionKey}`;
  return (
    <NextIntlClientProvider
      locale={locale}
      timeZone='UTC'
      messages={{
        Page: messages.pages[native.screen],
        Common: messages.common,
      }}
    >
      <div ref={content} aria-busy={native.busy}>
        <OnboardingScreenContent key={screenKey} screen={native.screen} presentation={presentation} />
        <div className='authentication-footer'>
          <NativeSessionControls key={screenKey} />
        </div>
      </div>
    </NextIntlClientProvider>
  );
}

// This component owns the panels, not an application route. An isolated host
// can mount the same flow while providing its own guarded test transport.
export function AuthenticationFlow({
  locale,
  origin,
  messages,
  reauthenticationKey,
  onComplete,
  onSignOut,
  onSessionChange,
}: AuthenticationFlowProps) {
  return (
    <AuthenticationFlowProvider
      key={origin}
      origin={origin}
      locale={locale}
      reauthenticationKey={reauthenticationKey}
      onComplete={onComplete}
      onSignOut={onSignOut}
      onSessionChange={onSessionChange}
    >
      <NextIntlClientProvider
        locale={locale}
        timeZone='UTC'
        messages={{ Common: messages.common }}
      >
        <AuthenticationContent locale={locale} messages={messages} />
      </NextIntlClientProvider>
    </AuthenticationFlowProvider>
  );
}
