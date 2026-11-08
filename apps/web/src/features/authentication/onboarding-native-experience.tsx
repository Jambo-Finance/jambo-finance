'use client';

import { NextIntlClientProvider, useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/controls/button';
import type { Locale } from '@/localization/routing';
import { useOnboarding, type OnboardingResult } from './onboarding-context';
import type { OnboardingStatus } from './onboarding-native-contract';
import type { NativeOnboardingMessages } from './onboarding-native-messages';
import { NativeOnboardingProvider } from './onboarding-native-provider';
import { OnboardingScreenContent } from './onboarding-screen';

export type NativeOnboardingExperienceProps = {
  locale: Locale;
  origin: string;
  messages: NativeOnboardingMessages;
  reauthenticationKey?: string | number;
  onComplete?: (status: OnboardingStatus) => void;
  onSignOut?: () => void;
  onSessionChange?: (status: OnboardingStatus | null) => void;
};

function NativeSessionControls() {
  const common = useTranslations('Common');
  const native = useOnboarding().native;
  const [error, setError] = useState('');
  if (!native) return null;
  async function run(operation: () => Promise<OnboardingResult>) {
    setError('');
    try {
      const result = await operation();
      if (!result.ok) setError(result.message);
    } catch { setError('native.requestError'); }
  }
  return <div className='authentication-form' aria-busy={native.busy}>
    {error && <p role='alert' className='authentication-status' data-tone='error'>{common(error)}</p>}
    <div className='authentication-actions'>
      <Button variant='secondary' disabled={native.busy || native.loading} onClick={()=>void run(()=>native.refresh())}>{common('native.refreshSetup')}</Button>
      {native.status.state === 'authenticated' && <Button variant='secondary' disabled={native.busy || native.loading}
        onClick={()=>void run(()=>native.logout())}>{common('native.signOut')}</Button>}
    </div>
  </div>;
}

export function NativeOnboardingContent({ locale, messages }: { locale: Locale; messages: NativeOnboardingMessages }) {
  const common = useTranslations('Common');
  const native = useOnboarding().native;
  const [logoutError, setLogoutError] = useState('');
  const content = useRef<HTMLDivElement>(null);
  const screen = native?.screen;
  const loading = native?.loading;
  const logoutUnconfirmed = native?.logoutUnconfirmed;
  const unavailable = native?.unavailable;
  useEffect(()=>{
    if (!loading) content.current?.querySelector('h1')?.focus();
  },[screen, loading, logoutUnconfirmed, unavailable]);
  if (!native) throw new Error('Native onboarding requires its provider.');
  if (native.logoutUnconfirmed) return <div ref={content} className='authentication-form' aria-busy={native.busy}>
    <h1 tabIndex={-1} className='authentication-heading'>{common('native.logoutPendingHeading')}</h1>
    <p role='alert' className='authentication-status' data-tone='error'>{common(logoutError || 'native.logoutUnconfirmed')}</p>
    <div className='authentication-actions'><Button disabled={native.busy} onClick={()=>{
      setLogoutError('');
      void native.logout().then((result)=>{if (!result.ok) setLogoutError(result.message);},()=>setLogoutError('native.logoutUnconfirmed'));
    }}>{common('native.retryLogout')}</Button></div>
  </div>;
  if (native.loading) return <p role='status' className='authentication-status'>{common('native.checkingSetup')}</p>;
  if (native.unavailable) return <div ref={content} className='authentication-form'>
    <h1 tabIndex={-1} className='authentication-heading'>{common('native.refreshSetup')}</h1>
    <p role='alert' className='authentication-status' data-tone='error'>{common('native.unavailable')}</p>
    <NativeSessionControls />
  </div>;
  const sessionKey = native.status.state === 'authenticated'
    ? `${native.status.account.id}:${native.status.session.id}` : 'signed-out';
  const screenKey = `${native.screen}:${sessionKey}`;
  return <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{ Page: messages.pages[native.screen], Common: messages.common }}>
    <div ref={content} aria-busy={native.busy}>
      <OnboardingScreenContent key={screenKey} screen={native.screen} />
      <div className='authentication-footer'><NativeSessionControls key={screenKey} /></div>
    </div>
  </NextIntlClientProvider>;
}

// This component owns the panels, not an application route. An isolated host can
// mount it inside the selected Auth frame while public Auth routes stay closed.
export function NativeOnboardingExperience({ locale, origin, messages, reauthenticationKey, onComplete, onSignOut, onSessionChange }: NativeOnboardingExperienceProps) {
  return <NativeOnboardingProvider key={origin} origin={origin} locale={locale}
    reauthenticationKey={reauthenticationKey} onComplete={onComplete} onSignOut={onSignOut} onSessionChange={onSessionChange}>
    <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{ Common: messages.common }}>
      <NativeOnboardingContent locale={locale} messages={messages} />
    </NextIntlClientProvider>
  </NativeOnboardingProvider>;
}
