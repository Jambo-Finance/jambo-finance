'use client';

import { NextIntlClientProvider } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/controls/button';
import { useRouter } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { AuthenticationContent } from './authentication-flow';
import { useAuthenticationFlow } from './flow-context';
import { AuthenticationFlowProvider } from './flow-provider';
import type { AuthenticationMessages } from './messages';
import { reauthenticationProof } from './reauthentication-state';
import { connectSessionChanges } from './session-change';
import { readSpouseInvitation, type SpouseInvitationResult, type SpouseInvitationViewer } from './spouse-invitation-client';

type InvitationLabels = typeof import('../../../message-catalogs/authentication/spouse-invitation/en.json');
type SessionChanges = ReturnType<typeof connectSessionChanges>;
type InvitationReview = SpouseInvitationResult | { state: 'checking' | 'accepting' | 'unconfirmed' };

function InvitationUnavailable({ labels }: { labels: InvitationLabels }) {
  return <p role='alert' className='authentication-status' data-tone='error'>{labels.unavailable}</p>;
}

function ReviewSpouseInvitation({ labels, token, viewer, readRequestVersion, signInAgain }: {
  labels: InvitationLabels;
  token: string;
  viewer: SpouseInvitationViewer;
  readRequestVersion: () => number;
  signInAgain: () => void;
}) {
  const router = useRouter();
  const [review, setReview] = useState<InvitationReview>({ state: 'checking' });
  const activeRequest = useRef<AbortController | null>(null);
  const intent = useRef<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { userId, sessionId } = viewer;

  const submit = useCallback(async (requestId?: string, proceed?: (result: SpouseInvitationResult) => void) => {
    if (activeRequest.current || document.visibilityState !== 'visible') return;
    const current = new AbortController();
    activeRequest.current = current;
    const version = readRequestVersion();
    const live = () => !current.signal.aborted && document.visibilityState === 'visible' && readRequestVersion() === version;
    setReview({ state: requestId === undefined ? 'checking' : 'accepting' });
    try {
      const result = await readSpouseInvitation(token, { userId, sessionId }, current.signal, requestId);
      if (!live()) return;
      setReview(result);
      proceed?.(result);
    } catch {
      if (live()) setReview({ state: 'unconfirmed' });
    } finally {
      if (activeRequest.current === current) activeRequest.current = null;
    }
  }, [readRequestVersion, sessionId, token, userId]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) void submit(); });
    heading.current?.focus({ preventScroll: true });
    return () => {
      active = false;
      activeRequest.current?.abort();
      activeRequest.current = null;
    };
  }, [submit]);

  const accept = () => {
    const requestId = intent.current ??= crypto.randomUUID();
    void submit(requestId, result => {
      if (result.state === 'accepted') router.replace(result.destination);
    });
  };
  return <section className='authentication-form' aria-busy={review.state === 'checking' || review.state === 'accepting'}>
    <h1 ref={heading} tabIndex={-1} className='authentication-heading'>{labels.title}</h1>
    {review.state === 'checking' || review.state === 'accepting'
      ? <p role='status' className='authentication-status'>{labels[review.state]}</p>
      : null}
    {review.state === 'eligible' && <>
      <p>{labels.review}</p>
      <Button type='button' onClick={accept}>{labels.accept}</Button>
    </>}
    {review.state === 'accepted' && <Button type='button' onClick={() => router.replace(review.destination)}>{labels.open}</Button>}
    {review.state === 'unavailable' && <>
      <InvitationUnavailable labels={labels} />
      <Button type='button' variant='secondary' onClick={signInAgain}>{labels.signInAgain}</Button>
    </>}
    {review.state === 'unconfirmed' && <>
      <p role='alert' className='authentication-status' data-tone='error'>{labels.unconfirmed}</p>
      <Button type='button' onClick={() => intent.current ? accept() : void submit()}>{labels.retry}</Button>
    </>}
    {review.state === 'sign-in-required' && <>
      <p role='status'>{labels.signIn}</p>
      <Button type='button' onClick={signInAgain}>{labels.signInAgain}</Button>
    </>}
  </section>;
}

function SpouseInvitationContent({ labels, locale, messages, token, setSessionConnection, signInAgain, readRequestVersion, invalidateRequests }: {
  labels: InvitationLabels;
  locale: Locale;
  messages: AuthenticationMessages;
  token: string;
  setSessionConnection: (connection: SessionChanges | null) => void;
  signInAgain: () => void;
  readRequestVersion: () => number;
  invalidateRequests: () => void;
}) {
  const { native } = useAuthenticationFlow();
  if (!native) throw new Error('Spouse invitation requires native sign-in.');
  const { refresh, status } = native;
  const [checkingPeer, setCheckingPeer] = useState(false);

  useEffect(() => {
    let generation = 0;
    const connection = connectSessionChanges(() => {
      invalidateRequests();
      if (document.visibilityState !== 'visible') return;
      const attempt = ++generation;
      setCheckingPeer(true);
      const settle = () => { if (attempt === generation) setCheckingPeer(false); };
      void refresh().then(settle, settle);
    });
    const conceal = () => { if (document.visibilityState !== 'visible') invalidateRequests(); };
    document.addEventListener('visibilitychange', conceal);
    window.addEventListener('pagehide', invalidateRequests);
    setSessionConnection(connection);
    return () => {
      generation++;
      document.removeEventListener('visibilitychange', conceal);
      window.removeEventListener('pagehide', invalidateRequests);
      setSessionConnection(null);
      connection.close();
    };
  }, [invalidateRequests, refresh, setSessionConnection]);

  const current = reauthenticationProof(status);
  if (checkingPeer) return <p role='status'>{labels.checking}</p>;
  if (current && native.screen === 'setup-complete' && !native.loading && !native.busy
    && !native.foregroundPending && !native.unavailable && !native.logoutUnconfirmed && !native.reauthenticating) {
    return <ReviewSpouseInvitation key={JSON.stringify(current)} token={token} viewer={current} labels={labels}
      readRequestVersion={readRequestVersion} signInAgain={signInAgain} />;
  }
  return <>
    {native.screen === 'sign-in' && !native.loading && !native.logoutUnconfirmed && !native.unavailable && <p>{labels.signIn}</p>}
    <AuthenticationContent locale={locale} messages={messages} completeAutomatically />
  </>;
}

export function SpouseInvitation({ origin, locale, labels, messages, token }: {
  origin: string; locale: Locale; labels: InvitationLabels; messages: AuthenticationMessages; token: string | null;
}) {
  const sessionChanges = useRef<SessionChanges | null>(null);
  const requestVersion = useRef(0);
  const setSessionConnection = useCallback((connection: SessionChanges | null) => { sessionChanges.current = connection; }, []);
  const invalidateRequests = useCallback(() => { requestVersion.current++; }, []);
  const readRequestVersion = useCallback(() => requestVersion.current, []);
  const [reauthenticationKey, setReauthenticationKey] = useState<number>();
  const announce = () => sessionChanges.current?.notify();
  if (!token) return <>
    <h1 className='authentication-heading'>{labels.title}</h1>
    <InvitationUnavailable labels={labels} />
  </>;
  return <AuthenticationFlowProvider origin={origin} locale={locale} initialScreen='sign-in' refreshOncePerReturn
    preferSignInStatusReceipt reauthenticationKey={reauthenticationKey} onSessionChange={invalidateRequests}
    onComplete={announce} onSignOut={announce}>
    <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{ Common: messages.common }}>
      <SpouseInvitationContent token={token} locale={locale} labels={labels} messages={messages} setSessionConnection={setSessionConnection}
        readRequestVersion={readRequestVersion} invalidateRequests={invalidateRequests} signInAgain={() => {
          invalidateRequests();
          setReauthenticationKey(value => (value ?? 0) + 1);
        }} />
    </NextIntlClientProvider>
  </AuthenticationFlowProvider>;
}
