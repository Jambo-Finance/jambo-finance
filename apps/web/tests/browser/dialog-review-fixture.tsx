'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { ThemeProvider } from '@/components/theme/theme-provider';
import { Button } from '@/components/controls/button';
import { ThemeSwitch } from '@/components/theme/theme-switch';
import { AuthenticationHeader } from '@/features/authentication/header';
import { AuthenticationSlideshow } from '@/features/authentication/slideshow';
import { AuthenticationFlowContext, type AuthenticationFlowController } from '@/features/authentication/flow-context';
import { AuthenticationFlowProvider } from '@/features/authentication/flow-provider';
import { AuthenticationContent } from '@/features/authentication/authentication-flow';
import { PasswordResetContent } from '@/features/authentication/password-reset';
import { OnboardingScreenContent } from '@/features/authentication/screens';
import { ReauthenticationDialog } from '@/features/authentication/reauthentication-dialog';
import type { AuthenticationMessages } from '@/features/authentication/messages';
import type { Locale } from '@/localization/routing';
import en from '../../message-catalogs/en.json';
import sw from '../../message-catalogs/sw.json';
import recoveryEn from '../../message-catalogs/authentication/recovery-codes/en.json';
import recoverySw from '../../message-catalogs/authentication/recovery-codes/sw.json';
import sharedEn from '../../message-catalogs/authentication/shared/en.json';
import sharedSw from '../../message-catalogs/authentication/shared/sw.json';
import registrationEn from '../../message-catalogs/authentication/registration/en.json';
import registrationSw from '../../message-catalogs/authentication/registration/sw.json';
import forgotPasswordEn from '../../message-catalogs/authentication/forgot-password/en.json';
import forgotPasswordSw from '../../message-catalogs/authentication/forgot-password/sw.json';
import resetPasswordEn from '../../message-catalogs/authentication/reset-password/en.json';
import resetPasswordSw from '../../message-catalogs/authentication/reset-password/sw.json';
import '@/features/authentication/screens.css';
import '@/features/authentication/layout.css';

/** Mirror only the server layout's composition; actual forms/controls are imported. */
function AuthenticationPageShell({ locale, introduction, children }: {
  locale: Locale; introduction: { heading: string; description: string }; children: ReactNode;
}) {
  const shared = { en: sharedEn, sw: sharedSw }[locale];
  const catalog = { en, sw }[locale];
  return <div className='authentication-layout'>
    <a className='authentication-skip' href='#authentication-content'>{shared.skipToContent}</a>
    <AuthenticationHeader locale={locale} labels={{ home: catalog.LocaleNavigation.home,
      language: catalog.LocaleNavigation.label, toNight: catalog.ThemeSwitch.toNight, toDay: catalog.ThemeSwitch.toDay }} />
    <main className='authentication-main'>
      <aside className='authentication-introduction'><div className='authentication-welcome'>
        <h2>{introduction.heading}</h2><p>{introduction.description}</p>
      </div></aside>
      <section id='authentication-content' className='authentication-panel' tabIndex={-1} aria-label={shared.Onboarding.contentLabel}>
        {children}
      </section>
    </main>
    <AuthenticationSlideshow labels={shared.Slideshow} />
  </div>;
}

function AuthenticationPageFixture({ locale, origin, messages, view }: {
  locale: Locale; origin: string; messages: AuthenticationMessages; view: 'sign-in' | 'registration';
}) {
  // The actual route introduction also falls back to registration for sign-in.
  const introduction = { en: registrationEn, sw: registrationSw }[locale].introduction;
  return <AuthenticationFlowProvider key={view} origin={origin} locale={locale} initialScreen={view}>
    <AuthenticationPageShell locale={locale} introduction={introduction}>
      <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{ Common: messages.common }}>
        <AuthenticationContent locale={locale} messages={messages} />
      </NextIntlClientProvider>
    </AuthenticationPageShell>
  </AuthenticationFlowProvider>;
}

function PasswordResetPageFixture({ locale, origin, view }: {
  locale: Locale; origin: string; view: 'forgot-password' | 'reset-password';
}) {
  const shared = { en: sharedEn, sw: sharedSw }[locale];
  const page = (view === 'forgot-password'
    ? { en: forgotPasswordEn, sw: forgotPasswordSw } : { en: resetPasswordEn, sw: resetPasswordSw })[locale];
  return <AuthenticationPageShell locale={locale} introduction={page.introduction}>
    <PasswordResetContent page={view} origin={origin} locale={locale}
      token={view === 'reset-password' ? 'fixture-password-reset-token' : null}
      messages={{ page, common: shared.Onboarding }} />
  </AuthenticationPageShell>;
}

function RecoveryFixture({ locale }: { locale: Locale }) {
  const [version, setVersion] = useState(1);
  const [acknowledgedVersion, setAcknowledgedVersion] = useState<string | null>(null);
  const recoveryVersion = '00000000-0000-4000-8000-' + String(version).padStart(12, '0');
  const unavailable = async () => ({ ok: false as const, message: 'requestError' });
  const controller: AuthenticationFlowController = {
    testData: true,
    progress: { email: 'fixture@example.invalid', registered: true, emailVerified: true, authenticatorVerified: true,
      recoveryVersion, acknowledgedVersion, passkey: 'not-chosen' },
    enrollment: { qr: null, manualKey: '' }, resendAvailableAt: 0,
    recoveryCodes: Array.from({ length: 10 }, (_, index) => `DEMO-${version}-${index + 1}`),
    register: unavailable, checkEmail: unavailable, resendEmail: unavailable, verifyAuthenticator: unavailable,
    addPasskey: unavailable, skipPasskey() {},
    async regenerateRecoveryCodes(password) {
      await new Promise(resolve => setTimeout(resolve, 2_000));
      if (password !== 'fixture-recovery-password') return { ok: false, message: 'native.passwordInvalid' };
      setVersion(value => value + 1); setAcknowledgedVersion(null); return { ok: true };
    },
    async acknowledgeRecoveryCodes(value) { setAcknowledgedVersion(value); return { ok: true }; },
    native: {
      screen: 'recovery-codes',
      status: { state: 'authenticated', account: { id: 'fixture-user', email: 'fixture@example.invalid', emailVerified: true },
        session: { id: 'fixture-session', factorMethod: 'totp' }, authenticator: 'verified',
        recoveryCodesVersion: recoveryVersion, recoveryCodesAcknowledgedVersion: acknowledgedVersion,
        hasPasskey: false, setupComplete: acknowledgedVersion === recoveryVersion },
      loading: false, unavailable: false, busy: false, logoutUnconfirmed: false, reauthenticating: false,
      emailVerification: 'verified', hasEnrollment: false,
      navigate() {}, async finish() { return { ok: true }; }, initializeAuthenticator: unavailable, signIn: unavailable,
      verifyEmailCode: unavailable, verifyChallenge: unavailable, signInWithPasskey: unavailable,
      refresh: unavailable, logout: unavailable,
    },
  };
  const copy = { en: recoveryEn, sw: recoverySw }[locale];
  const shared = { en: sharedEn, sw: sharedSw }[locale];
  return <AuthenticationFlowContext value={controller}>
    <AuthenticationPageShell locale={locale} introduction={copy.introduction}>
      <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{ Page: copy, Common: shared.Onboarding }}>
        <OnboardingScreenContent screen='recovery-codes' />
      </NextIntlClientProvider>
    </AuthenticationPageShell>
  </AuthenticationFlowContext>;
}

export default function DialogReviewFixture({ locale, origin, messages, view }: {
  locale: Locale; origin: string; messages: AuthenticationMessages; view: string;
}) {
  const [open, setOpen] = useState(false);
  const [intent, setIntent] = useState(0);
  const [suspends, setSuspends] = useState(0), [switches, setSwitches] = useState(0);
  const [acceptedSessionId, setAcceptedSessionId] = useState<string | null>(null);
  const [result, setResult] = useState(''), [nativeStats, setNativeStats] = useState<Record<string, unknown> | null>(null);
  const restoreVisibility = useRef<(() => void) | null>(null);
  const catalog = { en, sw }[locale];
  async function readStats() {
    try {
      const response = await fetch('/api/auth/fixture-app-switch-status', { cache: 'no-store', redirect: 'error' });
      if (!response.ok) return null;
      const value = await response.json() as Record<string, unknown>;
      setNativeStats(value); return value;
    } catch { return null; }
  }
  useEffect(() => {
    if (view !== 'reauth' || !open) return;
    const keydown = (event: KeyboardEvent) => {
      if (!event.altKey || !event.shiftKey || event.code !== 'KeyH' || restoreVisibility.current) return;
      event.preventDefault(); event.stopPropagation();
      const descriptors = ['visibilityState', 'hidden'].map(name => [name, Object.getOwnPropertyDescriptor(document, name)] as const);
      let visibility: DocumentVisibilityState = 'hidden';
      let timer: number | undefined;
      const restore = () => {
        window.clearTimeout(timer);
        timer = undefined;
        for (const [name, descriptor] of descriptors) {
          if (descriptor) Object.defineProperty(document, name, descriptor);
          else Reflect.deleteProperty(document, name);
        }
        restoreVisibility.current = null;
      };
      try {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => visibility === 'hidden' });
      } catch { restore(); setResult('Synthetic visibility override unavailable.'); return; }
      restoreVisibility.current = restore; setSwitches(value => value + 1);
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      timer = window.setTimeout(() => {
        visibility = 'visible';
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        restore(); void readStats();
      }, 800);
    };
    window.addEventListener('keydown', keydown, true);
    return () => { window.removeEventListener('keydown', keydown, true); restoreVisibility.current?.(); };
  }, [open, view]);
  return <NextIntlClientProvider locale={locale} timeZone='UTC' messages={null}><ThemeProvider>
    {view === 'recovery' ? <RecoveryFixture locale={locale} />
      : view === 'sign-in' || view === 'registration' ? <AuthenticationPageFixture locale={locale} origin={origin} messages={messages} view={view} />
      : view === 'forgot-password' || view === 'reset-password' ? <PasswordResetPageFixture locale={locale} origin={origin} view={view} />
      : <main><p>Synthetic dialog review. No account or authentication changes occur.</p>
        <p>Operator-only app-switch check: use fixture-app-switch@example.invalid and fictional password
          {' '}fixture-app-switch-password. At the authenticator step press Alt+Shift+H inside the dialog;
          this simulates hidden/pagehide then visible/pageshow after800ms. Enter fictional code123456 afterward.
          This is synthetic lifecycle evidence, not physical tablet/Brave proof.</p>
        <ThemeSwitch labels={catalog.ThemeSwitch} />
        <Button onClick={() => { setResult(''); setIntent(value => value + 1); setOpen(true); void readStats(); }}>Open reauthentication fixture</Button>
        <p tabIndex={-1} id='fixture-concealed'>{open ? 'Private fixture content remains unmounted.' : 'Fixture dialog closed.'}</p>
        <p role='status' id='fixture-reauth-result'>{result}</p>
        <output id='fixture-app-switch-stats'>{JSON.stringify({ suspends, syntheticSwitches: switches, native: nativeStats })}</output>
        <ReauthenticationDialog key={intent} open={open} intentKey={intent} origin={origin} locale={locale} messages={messages}
          fullSignInHref='/sign-in' onClose={() => setOpen(false)} onExit={() => setOpen(false)}
          onSuspend={() => setSuspends(value => value + 1)}
          onAuthenticated={async status => {
            const native = await readStats();
            if (status.state !== 'authenticated' || !status.setupComplete || !status.account.emailVerified
              || status.account.id !== 'fixture-app-switch-user' || status.account.email !== 'fixture-app-switch@example.invalid'
              || status.session.factorMethod !== 'totp' || status.session.id === acceptedSessionId || native?.authenticated !== true
              || native.sessionId !== status.session.id || typeof native.verifiedSessions !== 'number' || native.verifiedSessions < 1) return 'unavailable';
            setAcceptedSessionId(status.session.id);
            setResult('Synthetic reauthentication proof accepted; resumed.'); setOpen(false); return 'resumed';
          }} />
      </main>}
  </ThemeProvider></NextIntlClientProvider>;
}
