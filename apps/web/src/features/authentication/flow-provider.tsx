'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import type { Locale } from '@/localization/routing';
import { AuthenticationFlowContext, type AuthenticationFlowController } from './flow-context';
import { createAuthenticationClient, type AuthenticationRequestResult } from './authentication-client';
import type { AccountSetupStatus } from './contracts';
import { createAuthenticationFlowStore, manualAuthenticatorKey, authenticationServerSnapshot } from './flow-store';

async function readResponse(response: Response): Promise<unknown> {
  // A proxy error must not pass HTML or an unbounded diagnostics body into UI.
  const contentType = response.headers.get('content-type')?.split(';', 1)[0];
  if (contentType !== 'application/json' || !response.body) throw new Error('Unconfirmed setup response.');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 16_384) { await reader.cancel(); throw new Error('Unconfirmed setup response.'); }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
}

export function AuthenticationFlowProvider({ origin, locale, children, initialScreen, verificationReturnPath = '/', reauthenticationKey, completeExistingSession = false, refreshOncePerReturn = false, onComplete, onSignOut, onSessionChange }: {
  origin: string;
  locale: Locale;
  children: ReactNode;
  initialScreen?: 'registration' | 'sign-in' | 'email-verification' | 'challenge';
  verificationReturnPath?: string;
  reauthenticationKey?: string | number;
  completeExistingSession?: boolean;
  refreshOncePerReturn?: boolean;
  onComplete?: (status: AccountSetupStatus) => void;
  onSignOut?: () => void;
  onSessionChange?: (status: AccountSetupStatus | null) => void;
}) {
  const callbacks = useRef({ onComplete, onSignOut, onSessionChange });
  const publishedStatus = useRef<string | undefined>(undefined);
  const mounted = useRef(false);
  const completedSession = useRef<string | null>(null);
  const [completeOnEntry] = useState(completeExistingSession);
  useEffect(() => { callbacks.current = { onComplete, onSignOut, onSessionChange }; }, [onComplete, onSignOut, onSessionChange]);
  const [store] = useState(() => {
    const client = createAuthenticationClient(origin);
    return createAuthenticationFlowStore({
      client,
      initialScreen,
      callbackURL: verificationReturnPath === '/' ? `${origin}/?onboarding=sign-in` : `${origin}${verificationReturnPath}`,
      async readStatus() {
        const response = await fetch(`${origin}/api/onboarding/status`, {
          credentials: 'include', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error('Setup status is unavailable.');
        return readResponse(response);
      },
      async acknowledge(recoveryCodesVersion): Promise<AuthenticationRequestResult> {
        try {
          const response = await fetch(`${origin}/api/onboarding/acknowledge-recovery-codes`, {
            method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recoveryCodesVersion }),
            signal: AbortSignal.timeout(15_000),
          });
          const result = await readResponse(response);
          if (!response.ok) return { error: { status: response.status,
            code: result && typeof result === 'object' && 'code' in result && typeof result.code === 'string' ? result.code : 'UNAVAILABLE' } };
          return { data: result };
        } catch { return { error: { code: 'REQUEST_UNCONFIRMED' } }; }
      },
    });
  });
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, () => authenticationServerSnapshot);

  function publish(status: AccountSetupStatus | null) {
    if (!mounted.current) return;
    const signature = JSON.stringify(status);
    if (publishedStatus.current === signature) return;
    publishedStatus.current = signature;
    callbacks.current.onSessionChange?.(status);
  }
  function publishCurrent() {
    const current = store.getSnapshot();
    publish(current.loading || current.unavailable || current.busy || current.logoutUnconfirmed || current.reauthenticating ? null : current.status);
  }
  async function invalidating<Result>(work: () => Promise<Result>): Promise<Result> {
    // The host conceals the previous account's content before cookie/factor work.
    publish(null);
    try { return await work(); } finally { publishCurrent(); }
  }

  const completeCurrentSession = useCallback(() => {
    const current = store.getSnapshot();
    if (!mounted.current || current.loading || current.busy || current.unavailable
      || current.logoutUnconfirmed || current.reauthenticating
      || current.status.state !== 'authenticated' || !current.status.setupComplete
      || !callbacks.current.onComplete || completedSession.current === current.status.session.id) return;
    completedSession.current = current.status.session.id;
    callbacks.current.onComplete(current.status);
  }, [store]);

  async function signInAndContinue(work: () => Promise<Awaited<ReturnType<typeof store.signIn>>>) {
    const result = await invalidating(work);
    // A password-only challenge and unfinished onboarding cannot complete here.
    // The store already reread the server after native sign-in/factor success.
    if (result.ok) completeCurrentSession();
    return result;
  }

  useEffect(() => {
    if (!mounted.current) return;
    const current = store.getSnapshot();
    const status = current.loading || current.unavailable || current.busy || current.logoutUnconfirmed || current.reauthenticating ? null : current.status;
    const signature = JSON.stringify(status);
    if (publishedStatus.current !== signature) {
      publishedStatus.current = signature;
      callbacks.current.onSessionChange?.(status);
    }
  }, [store, snapshot]);

  useEffect(() => {
    let active = true;
    mounted.current = true;
    publishedStatus.current = undefined;
    callbacks.current.onSessionChange?.(null);
    const returnParameters = new URL(window.location.href).searchParams;
    if (returnParameters.get('onboarding') === 'sign-in' && !returnParameters.has('error')) store.navigate('sign-in');
    const refreshOnEntry = async () => {
      // A development effect replay can clean up before a request is sent.
      if (refreshOncePerReturn) await Promise.resolve();
      if (!active) return;
      const result = await store.refresh();
      if (active && result.ok && completeOnEntry) completeCurrentSession();
    };
    void refreshOnEntry();

    let needsForegroundRefresh = refreshOncePerReturn
      && (document.visibilityState !== 'visible' || !document.hasFocus());
    const markDeparture = () => { needsForegroundRefresh = true; };
    const restore = () => {
      if (document.visibilityState !== 'visible' || (refreshOncePerReturn && !needsForegroundRefresh)) return;
      // Visibility and focus can both report the same return, in either order.
      needsForegroundRefresh = false;
      void store.refresh();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') restore();
      else markDeparture();
    };
    if (refreshOncePerReturn) window.addEventListener('blur', markDeparture);
    window.addEventListener('focus', restore);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      active = false;
      mounted.current = false;
      store.invalidate();
      if (refreshOncePerReturn) window.removeEventListener('blur', markDeparture);
      window.removeEventListener('focus', restore);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [store, completeOnEntry, completeCurrentSession, refreshOncePerReturn]);

  useEffect(() => {
    if (reauthenticationKey !== undefined) {
      store.startReauthentication();
      if (mounted.current && publishedStatus.current !== 'null') {
        publishedStatus.current = 'null';
        callbacks.current.onSessionChange?.(null);
      }
    }
    // The caller changes this intent key only for an explicit reauthentication
    // request. Locale/callback renders must not restart an in-progress sign-in.
  }, [reauthenticationKey, store]);

  // The routed host can finish a terminal setup state without a summary page.
  // Recovery acknowledgement still selects the optional passkey screen first.
  useEffect(() => {
    if (completeOnEntry && snapshot.screen === 'setup-complete') completeCurrentSession();
  }, [completeOnEntry, completeCurrentSession, snapshot]);

  const controller: AuthenticationFlowController = {
    progress: store.progress(),
    enrollment: {
      qr: snapshot.totpURI ? <QRCodeSVG value={snapshot.totpURI} size={232} marginSize={4} level='M' /> : null,
      manualKey: snapshot.totpURI ? manualAuthenticatorKey(snapshot.totpURI) : '',
    },
    recoveryCodes: snapshot.batch?.codes ?? [],
    resendAvailableAt: snapshot.resendAvailableAt,
    register: values => invalidating(() => store.register(values, locale)),
    async checkEmail() { store.navigate('sign-in'); return { ok: true }; },
    resendEmail: () => store.resendEmail(locale),
    verifyAuthenticator: code => invalidating(() => store.verifyAuthenticator(code)),
    regenerateRecoveryCodes: password => invalidating(() => store.regenerateRecoveryCodes(password)),
    acknowledgeRecoveryCodes: version => invalidating(() => store.acknowledgeRecoveryCodes(version)),
    addPasskey: name => invalidating(() => store.addPasskey(name)),
    skipPasskey() { store.navigate('setup-complete'); },
    native: {
      screen: snapshot.screen, status: snapshot.status, loading: snapshot.loading,
      unavailable: snapshot.unavailable, busy: snapshot.busy,
      logoutUnconfirmed: snapshot.logoutUnconfirmed, hasEnrollment: Boolean(snapshot.totpURI),
      reauthenticating: snapshot.reauthenticating,
      emailVerification: snapshot.emailVerification,
      navigate: store.navigate,
      initializeAuthenticator: password => invalidating(() => store.initializeAuthenticator(password)),
      signIn: (email, password) => signInAndContinue(() => store.signIn(email, password)),
      verifyEmailCode: code => invalidating(() => store.verifyEmailCode(code, locale)),
      verifyChallenge: (code, method) => signInAndContinue(() => store.verifyChallenge(code, method)),
      signInWithPasskey: () => signInAndContinue(() => store.signInWithPasskey()),
      refresh: store.refresh,
      async logout() {
        const result = await invalidating(() => store.logout());
        if (result.ok && mounted.current) callbacks.current.onSignOut?.();
        return result;
      },
      async finish() {
        const result = await invalidating(() => store.refresh());
        if (result.ok) completeCurrentSession();
        return result;
      },
    },
  };
  return <AuthenticationFlowContext value={controller}>{children}</AuthenticationFlowContext>;
}
