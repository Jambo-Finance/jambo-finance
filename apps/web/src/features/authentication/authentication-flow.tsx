'use client';

import { NextIntlClientProvider, useTranslations } from 'next-intl';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import type { Locale } from '@/localization/routing';
import { useAuthenticationFlow, type OnboardingResult } from './flow-context';
import type { AccountSetupStatus } from './contracts';
import type { AuthenticationMessages } from './messages';
import { AuthenticationFlowProvider } from './flow-provider';
import { OnboardingScreenContent } from './screens';
import { AuthenticationFormSkeleton } from './form-skeleton';
import { hasRecoveryCodeSession } from './reauthentication-state';
import { AuthenticatorRecovery } from './authenticator-recovery';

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
  recoveryHelp,
  routedSignIn = false,
  preserveInvitation,
  emailDefault,
}: {
  locale: Locale;
  messages: AuthenticationMessages;
  presentation?: 'page' | 'dialog';
  completeAutomatically?: boolean;
  recoveryHelp?: ReactNode;
  routedSignIn?: boolean;
  preserveInvitation?: boolean;
  emailDefault?: string;
}) {
  const common = useTranslations('Common');
  const native = useAuthenticationFlow().native;
  const [logoutError, setLogoutError] = useState('');
  const [recoverFromPassword, setRecoverFromPassword] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const [admittedHeight, setAdmittedHeight] = useState(0);
  const screen = native?.screen;
  const loading = native?.loading;
  const logoutUnconfirmed = native?.logoutUnconfirmed;
  const unavailable = native?.unavailable;
  const verificationPending = native?.screen === 'email-verification'
    && native.emailVerification === 'verified-pending-status' && native.status.state === 'signed-out';
  const concealed = native?.foregroundPending && native.status.state === 'authenticated' && !native.reauthenticating;
  const restrictedRecovery = !native?.reauthenticating && hasRecoveryCodeSession(native?.status);
  const passwordChallenge = screen === 'challenge' && native?.challengePending === true;
  const recoveryOpen = restrictedRecovery || (passwordChallenge && recoverFromPassword);
  useEffect(() => {
    if (!loading && !concealed && (document.activeElement === document.body || content.current?.contains(document.activeElement))) {
      content.current?.querySelector('h1')?.focus({ preventScroll: true });
    }
  }, [screen, loading, concealed, logoutUnconfirmed, unavailable, recoveryOpen, verificationPending]);
  useLayoutEffect(() => {
    const surface = content.current;
    if (!surface || loading || concealed || unavailable || logoutUnconfirmed) return;
    const observer = new ResizeObserver(() => setAdmittedHeight(surface.getBoundingClientRect().height));
    observer.observe(surface);
    return () => observer.disconnect();
  }, [screen, loading, concealed, unavailable, logoutUnconfirmed, recoveryOpen]);
  if (!native) throw new Error('Native onboarding requires its provider.');
  const signInSupport = routedSignIn ? recoveryHelp : undefined;
  const withSignInSupport = (panel: ReactNode) => signInSupport ? <>{panel}{signInSupport}</> : panel;
  const signOutForSignIn = () => {
    setLogoutError('');
    void native.logout().then(
      (result) => { if (!result.ok) setLogoutError(result.message); },
      () => setLogoutError('native.logoutUnconfirmed'),
    );
  };
  if (native.logoutUnconfirmed)
    return withSignInSupport(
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
            onClick={signOutForSignIn}
          >
            {common('native.retryLogout')}
          </Button>
        </div>
      </div>
    );
  if (recoveryOpen && !native.loading && !native.unavailable) {
    const viewer = restrictedRecovery && native.status.state === 'authenticated'
      ? { userId: native.status.account.id, sessionId: native.status.session.id } : null;
    return <div ref={content} data-restricted-recovery={viewer ? '' : undefined}>
      {native.foregroundPending && <AuthenticationFormSkeleton status={common('native.checkingSetup')} />}
      <NextIntlClientProvider locale={locale} timeZone='UTC'
        messages={{ Common: messages.common, Page: messages.pages['authenticator-setup'] }}>
        <AuthenticatorRecovery key={viewer ? JSON.stringify(viewer) : 'original-password'} locale={locale} recoveryHelp={recoveryHelp}
          concealed={!!native.foregroundPending} busy={native.busy}
          proof={viewer ? { expectedViewer: viewer } : { mode: 'original-password' }}
          onSignIn={completed => {
            setRecoverFromPassword(false);
            if (!viewer) native.navigate('sign-in');
            else if (completed) void native.refresh();
            else signOutForSignIn();
          }} />
      </NextIntlClientProvider>
    </div>;
  }
  if (native.loading || concealed) {
    const fields = native.screen === 'registration' ? 4
      : native.screen === 'challenge' || native.screen === 'email-verification' ? 1 : 2;
    return withSignInSupport(<div style={concealed ? { minBlockSize: admittedHeight } : undefined}>
      <AuthenticationFormSkeleton fields={fields} status={common('native.checkingSetup')}
        showHeading={presentation === 'page' || native.screen !== 'sign-in'} />
    </div>);
  }
  if (native.unavailable && !verificationPending)
    return withSignInSupport(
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
    return withSignInSupport(<AuthenticationFormSkeleton status={common('native.checkingSetup')} />);
  const sessionKey =
    native.status.state === 'authenticated'
      ? `${native.status.account.id}:${native.status.session.id}`
      : 'signed-out';
  // Old-cookie foreground reads must not remount the pending challenge form
  // or erase its entered code/error. Native verification still owns completion.
  const screenKey = native.reauthenticating && native.screen === 'challenge'
    ? 'challenge:reauthentication' : `${native.screen}:${sessionKey}`;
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
        <OnboardingScreenContent key={screenKey} screen={native.screen} presentation={presentation}
          preserveInvitation={preserveInvitation}
          onLostAuthenticator={passwordChallenge ? () => setRecoverFromPassword(true) : undefined}
          recoveryHelp={recoveryHelp} routedSignIn={routedSignIn} emailDefault={emailDefault} />
        {!verificationPending && <div className='authentication-footer'>
          <NativeSessionControls key={screenKey} />
        </div>}
        {native.screen !== 'sign-in' && signInSupport}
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
