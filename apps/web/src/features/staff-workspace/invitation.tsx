'use client';

import { useCallback, useEffect, useRef, useState, useTransition } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { Button } from '@/components/controls/button';
import { Skeleton } from '@/components/feedback/skeleton';
import { Link, useRouter } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { AuthenticationFlowProvider } from '@/features/authentication/flow-provider';
import { AuthenticationContent } from '@/features/authentication/authentication-flow';
import type { AuthenticationMessages } from '@/features/authentication/messages';
import type { AccountSetupStatus } from '@/features/authentication/contracts';
import { useAuthenticationFlow } from '@/features/authentication/flow-context';
import { hasRecoveryCodeSession } from '@/features/authentication/reauthentication-state';
import { connectSessionChanges } from '@/features/authentication/session-change';
import type { InvitationStatus } from '@/server/staff-workspace/contracts';
import { createWorkspaceClient, WorkspaceRequestError } from './http-client';
import type { WorkspaceLabels } from './labels';

type Viewer = InvitationStatus['viewer'];
type InvitationView = InvitationStatus['state'] | 'check-failed';
type InvitationProps = {
  locale: Locale; origin: string; labels: WorkspaceLabels; messages: AuthenticationMessages;
  initialScreen?: 'sign-in' | 'registration';
  emailDefault?: string;
  verificationError?: 'expiredLink' | 'invalidLink';
};
const invitationStates = ['different-account', 'setup-required', 'sign-in-required', 'eligible', 'accepted', 'unavailable'];

function sameViewer(actual: Viewer | undefined, expected: Viewer) {
  return actual?.userId === expected.userId && actual.sessionId === expected.sessionId;
}

function InvitationNotice({ labels }: { labels: WorkspaceLabels }) {
  return <><p role='alert' className='authentication-status' data-tone='error'>{labels.errors.INVITATION_INVALID}</p>
    <p>{labels.acceptance.expiredHint}</p></>;
}

function InvitationEntryRetry({ labels }: { labels: WorkspaceLabels }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return <>
    <p role='alert' className='authentication-status' data-tone='error'>{labels.acceptance.checkFailed}</p>
    <Button type='button' disabled={pending} onClick={() => startTransition(() => router.refresh())}>{labels.common.retry}</Button>
  </>;
}

function InvitationScreen({ locale, labels, messages, initialScreen, emailDefault, verificationError, visible, view, pending, uncertain, setupFinished, accept, check, reauthenticate }:
  Omit<InvitationProps, 'origin'> & {
    visible: boolean; view?: InvitationView; pending: boolean; uncertain: boolean; setupFinished: boolean;
    accept(): void; check(): void; reauthenticate(): void;
  }) {
  const { native } = useAuthenticationFlow();
  if (!native) throw new Error('Staff invitation requires native onboarding.');
  const heading = useRef<HTMLHeadingElement>(null);
  const { refresh } = native;
  useEffect(() => {
    const channel = connectSessionChanges(() => {
      if (document.visibilityState === 'visible') { check(); void refresh(); }
    });
    return () => channel.close();
  }, [check, refresh]);
  const text = labels.acceptance;
  const restrictedRecovery = hasRecoveryCodeSession(native.status);
  const nativeSetup = native.status.state === 'authenticated' && !native.status.setupComplete;
  // Recovery acknowledgement can update setup facts before the native form moves to passkeys.
  const completingSetup = native.screen === 'recovery-codes' || native.screen === 'passkey-setup' && !setupFinished;
  const useNative = native.unavailable || native.logoutUnconfirmed || native.reauthenticating || native.status.state === 'signed-out' || restrictedRecovery
    || (view === undefined || view === 'setup-required' || view === 'eligible') && (nativeSetup || completingSetup);
  useEffect(() => {
    if (!useNative && view && visible) heading.current?.focus();
  }, [useNative, view, visible]);
  if (useNative) {
    const signedOut = visible && !native.loading && !native.unavailable && !native.logoutUnconfirmed && native.status.state === 'signed-out';
    const notice = verificationError && native.screen === 'email-verification' ? messages.pages['email-verification'][verificationError] : null;
    return <>
      {signedOut && native.screen === 'sign-in' && <p>{text.signIn}</p>}
      {signedOut && native.screen === 'registration' && <p>{text.recipientEmail}</p>}
      {view === 'setup-required' && visible && !restrictedRecovery && <p>{text.completeSetup}</p>}
      {typeof notice === 'string' && <p role='alert' className='authentication-status' data-tone='error'>{notice}</p>}
      <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{ Common: messages.common }}>
        <AuthenticationContent locale={locale} messages={messages} emailDefault={emailDefault} />
      </NextIntlClientProvider>
    </>;
  }
  return <section className='authentication-form' aria-busy={pending || !view}>
    <h1 ref={heading} tabIndex={-1} className='authentication-heading'>{text.title}</h1>
    {!visible || !view ? <>
      <Skeleton className='h-6 w-4/5' />
      <Skeleton className='h-11 w-40 rounded-lg' />
    </>
      : view === 'eligible' ? <>
        <p>{text.eligible}</p>
        {pending && <p role='status' className='authentication-status'>{text.accepting}</p>}
        {uncertain && !pending && <p role='alert' className='authentication-status' data-tone='error'>{text.acceptUnconfirmed}</p>}
        <Button type='button' aria-disabled={pending} onClick={accept}>{uncertain && !pending ? labels.common.retry : text.accept}</Button>
      </> : view === 'accepted' ? <>
        <p role='status' className='authentication-status' data-tone='success'>{text.accepted}</p>
        <Button asChild><Link href='/staff' replace>{text.openWorkspace}</Link></Button>
      </> : view === 'different-account' ? <>
        <p>{text.differentAccount}</p>
        <Button type='button' disabled={native.busy} onClick={async () => {
          if ((await native.logout()).ok && initialScreen === 'registration') native.navigate('registration');
        }}>{text.switchAccount}</Button>
      </> : view === 'sign-in-required' ? <>
        <p role='status' className='authentication-status'>{text.signInRequired}</p>
        <Button type='button' onClick={reauthenticate}>{labels.admission.signIn}</Button>
      </> : view === 'check-failed' || view === 'setup-required' ? <>
        <p role='alert' className='authentication-status' data-tone='error'>{view === 'check-failed' ? text.checkFailed : text.completeSetup}</p>
        <Button type='button' onClick={() => { check(); void refresh(); }}>{labels.common.retry}</Button>
      </> : <InvitationNotice labels={labels} />}
  </section>;
}

function InvitationFlow({ token, ...props }: InvitationProps & { token: string }) {
  const { origin, locale } = props;
  const router = useRouter();
  const [client] = useState(() => createWorkspaceClient());
  const [scope, setScope] = useState<{ status: AccountSetupStatus | null; epoch: number }>({ status: null, epoch: 0 });
  const [visible, setVisible] = useState(true);
  const [review, setReview] = useState<{ epoch: number; view: InvitationView }>();
  const [submission, setSubmission] = useState<{ epoch: number; userId: string; pending: boolean }>();
  const [finishedSetup, setFinishedSetup] = useState<Viewer>();
  const [reauthenticationKey, setReauthenticationKey] = useState<number>();
  const intent = useRef<{ userId: string; requestId: string } | undefined>(undefined);
  const request = useRef<AbortController | null>(null);
  const generation = useRef(0);

  const cancel = useCallback(() => {
    request.current?.abort(); request.current = null;
    return ++generation.current;
  }, []);
  const check = useCallback(() => {
    const epoch = cancel();
    setScope(current => ({ ...current, epoch }));
  }, [cancel]);
  const sessionChanged = useCallback((status: AccountSetupStatus | null) => {
    if (status?.state === 'authenticated' && intent.current?.userId !== status.account.id) {
      intent.current = undefined;
      setSubmission(undefined);
    }
    setScope({ status, epoch: cancel() });
  }, [cancel]);
  useEffect(() => {
    function visibilityChanged() {
      setVisible(document.visibilityState === 'visible');
      check();
    }
    document.addEventListener('visibilitychange', visibilityChanged);
    if (document.visibilityState !== 'visible') visibilityChanged();
    return () => {
      document.removeEventListener('visibilitychange', visibilityChanged);
      cancel();
    };
  }, [cancel, check]);

  const userId = scope.status?.state === 'authenticated' ? scope.status.account.id : undefined;
  const sessionId = scope.status?.state === 'authenticated' ? scope.status.session.id : undefined;
  const restrictedRecovery = hasRecoveryCodeSession(scope.status ?? undefined);
  const { epoch } = scope;
  useEffect(() => {
    if (!visible || restrictedRecovery || !userId || !sessionId || generation.current !== epoch) return;
    const abort = new AbortController();
    const live = () => !abort.signal.aborted && generation.current === epoch && document.visibilityState === 'visible';
    // Strict Mode's discarded effect must not dispatch an extra eligibility read.
    queueMicrotask(async () => {
      if (!live()) return;
      request.current = abort;
      try {
        const status = await client.request<InvitationStatus>('invitationStatus', { token }, abort.signal, locale);
        if (!live()) return;
        const view = !sameViewer(status?.viewer, { userId, sessionId }) ? 'sign-in-required'
          : invitationStates.includes(status.state) ? status.state : 'check-failed';
        setReview({ epoch, view });
      } catch (error) {
        if (live()) setReview({ epoch, view: error instanceof WorkspaceRequestError && error.status === 401 ? 'sign-in-required' : 'check-failed' });
      } finally { if (request.current === abort) request.current = null; }
    });
    return () => abort.abort();
  }, [client, epoch, locale, restrictedRecovery, sessionId, token, userId, visible]);

  const view = visible && review?.epoch === epoch ? review.view : undefined;
  const submittedByViewer = submission && submission.userId === userId ? submission : undefined;
  const pending = submittedByViewer?.epoch === epoch && submittedByViewer.pending === true;
  async function accept() {
    if (view !== 'eligible' || restrictedRecovery || !userId || !sessionId || request.current || generation.current !== epoch
      || document.visibilityState !== 'visible') return;
    if (!intent.current) intent.current = { userId, requestId: crypto.randomUUID() };
    const viewer = { userId, sessionId };
    const abort = request.current = new AbortController();
    const live = () => !abort.signal.aborted && generation.current === epoch && document.visibilityState === 'visible';
    setSubmission({ epoch, userId, pending: true });
    try {
      const result = await client.request<Viewer & { role: string; state: string }>('acceptInvitation',
        { token, requestId: intent.current.requestId, viewer }, abort.signal, locale);
      if (!live()) return;
      if (!sameViewer(result, viewer) || result.state !== 'active' || result.role !== 'staff') {
        throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
      }
      setSubmission(undefined);
      setReview({ epoch, view: 'accepted' });
      router.replace('/staff');
    } catch (error) {
      if (!live()) return;
      if (error instanceof WorkspaceRequestError) {
        if (error.status === 401) {
          setReview({ epoch, view: 'sign-in-required' });
          return;
        }
        if ([400, 403, 409].includes(error.status)) {
          check();
          return;
        }
      }
      setSubmission({ epoch, userId, pending: false });
    } finally { if (request.current === abort) request.current = null; }
  }

  return <AuthenticationFlowProvider origin={origin} locale={locale} initialScreen={props.initialScreen ?? 'sign-in'} reauthenticationKey={reauthenticationKey}
    verificationReturnPath={`/${locale}/staff-invitation?token=${token}&onboarding=sign-in`} onSessionChange={sessionChanged} refreshOncePerReturn
    onComplete={status => {
      // Finish leaves the optional passkey screen. It never accepts an invitation.
      if (status.state === 'authenticated') setFinishedSetup({ userId: status.account.id, sessionId: status.session.id });
    }}>
    <InvitationScreen {...props} visible={visible} view={view} pending={pending} uncertain={Boolean(submittedByViewer)}
      setupFinished={Boolean(userId && sessionId && sameViewer(finishedSetup, { userId, sessionId }))}
      accept={() => void accept()} check={check} reauthenticate={() => {
        sessionChanged(null);
        setReauthenticationKey(value => (value ?? 0) + 1);
      }} />
  </AuthenticationFlowProvider>;
}

/** Native Auth owns sign-in and setup. Only this page's explicit button submits acceptance. */
export function StaffInvitation({ token, entryCheckFailed = false, ...props }:
  InvitationProps & { token: string | null; entryCheckFailed?: boolean }) {
  if (!token) return <section className='authentication-form'>
    <h1 className='authentication-heading'>{props.labels.acceptance.title}</h1>
    {entryCheckFailed ? <InvitationEntryRetry labels={props.labels} /> : <InvitationNotice labels={props.labels} />}
  </section>;
  return <InvitationFlow token={token} {...props} />;
}
