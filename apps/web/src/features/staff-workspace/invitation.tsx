'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { Button } from '@/components/controls/button';
import { Link, useRouter } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { AuthenticationFlowProvider } from '@/features/authentication/flow-provider';
import { AuthenticationContent } from '@/features/authentication/authentication-flow';
import type { AuthenticationMessages } from '@/features/authentication/messages';
import type { AccountSetupStatus } from '@/features/authentication/contracts';
import { useAuthenticationFlow } from '@/features/authentication/flow-context';
import { createWorkspaceClient, WorkspaceRequestError } from './http-client';
import type { WorkspaceLabels } from './labels';

function VerificationNotice({ error, messages }: { error?: 'expiredLink' | 'invalidLink'; messages: AuthenticationMessages }) {
  const native = useAuthenticationFlow().native;
  const text = error ? messages.pages['email-verification'][error] : null;
  return native?.screen === 'email-verification' && typeof text === 'string'
    ? <p role='alert' className='authentication-status' data-tone='error'>{text}</p> : null;
}

/** Same native forms and security setup; the invitation is never an Auth role. */
export function StaffInvitation({ token, locale, origin, labels, messages, verificationError }: {
  token: string | null; locale: Locale; origin: string; labels: WorkspaceLabels; messages: AuthenticationMessages;
  verificationError?: 'expiredLink' | 'invalidLink';
}) {
  const router = useRouter();
  const [state, setState] = useState<{ busy: boolean; error: string | null; accepted: boolean; reauthenticate?: boolean }>({ busy: false, error: null, accepted: false });
  const [reauthenticationKey, setReauthenticationKey] = useState<number | undefined>(undefined);
  const current = useRef<{ userId: string; sessionId: string } | null>(null);
  const intent = useRef<{ userId: string; requestId: string } | null>(null);
  const request = useRef<AbortController | null>(null), generation = useRef(0);
  const client = useMemo(() => createWorkspaceClient(), []);
  const content = useMemo(() => ({ ...messages, pages: { ...messages.pages,
    'setup-complete': { ...messages.pages['setup-complete'], continue: labels.acceptance.accept },
  } }), [messages, labels.acceptance.accept]);
  const sessionChanged = useCallback((status: AccountSetupStatus | null) => {
    const next = status?.state === 'authenticated' && status.setupComplete
      ? { userId: status.account.id, sessionId: status.session.id } : null;
    if (!next || !current.current || current.current.userId !== next.userId || current.current.sessionId !== next.sessionId) {
      generation.current++; request.current?.abort(); request.current = null;
      setState({ busy: false, error: null, accepted: false });
    }
    if (next && intent.current?.userId !== next.userId) intent.current = null;
    current.current = next;
  }, []);
  useEffect(() => () => { generation.current++; request.current?.abort(); }, []);

  async function accept(status: AccountSetupStatus) {
    if (!token || request.current || status.state !== 'authenticated' || !status.setupComplete) return;
    // onComplete supplies the provider's freshly re-read native status. Its
    // React status notification may follow this callback in the same batch.
    const viewer = { userId: status.account.id, sessionId: status.session.id };
    current.current = viewer;
    if (!intent.current || intent.current.userId !== viewer.userId) intent.current = { userId: viewer.userId, requestId: crypto.randomUUID() };
    const input = { token, requestId: intent.current.requestId };
    const abort = request.current = new AbortController(), epoch = ++generation.current;
    const live = () => !abort.signal.aborted && generation.current === epoch;
    setState({ busy: true, error: null, accepted: false });
    try {
      const result = await client.request<{ userId: string; state: string; role: string }>('acceptInvitation', input, abort.signal, locale);
      if (!live()) return;
      if (result.userId !== viewer.userId || result.state !== 'active' || result.role !== 'staff') throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
      setState({ busy: false, error: null, accepted: true });
      // A fixed application destination; the bearer token leaves the address bar.
      router.replace('/staff');
    } catch (error) {
      if (!live()) return;
      const code = error instanceof WorkspaceRequestError ? error.code : 'WORKSPACE_UNAVAILABLE';
      const reauthenticate = error instanceof WorkspaceRequestError && [401, 403].includes(error.status);
      setState({ busy: false, accepted: false, reauthenticate,
        error: reauthenticate ? labels.acceptance.signInRequired
          : labels.errors[code as keyof typeof labels.errors] ?? labels.notices.mutationUnconfirmed });
    } finally { if (request.current === abort) request.current = null; }
  }
  if (!token) return <><h1 className='authentication-heading'>{labels.acceptance.title}</h1>
    <p role='alert' className='authentication-status'>{labels.errors.INVITATION_INVALID}</p><p>{labels.acceptance.expiredHint}</p></>;
  if (state.accepted) return <><h1 className='authentication-heading'>{labels.acceptance.accepted}</h1>
    <Button asChild><Link href='/staff' replace>{labels.acceptance.openWorkspace}</Link></Button></>;
  return <AuthenticationFlowProvider origin={origin} locale={locale} initialScreen='sign-in' reauthenticationKey={reauthenticationKey}
    verificationReturnPath={`/${locale}/staff-invitation?token=${token}&onboarding=sign-in`} onSessionChange={sessionChanged} onComplete={status => void accept(status)}>
    <VerificationNotice error={verificationError} messages={messages} />
    {state.error && <p role='alert' className='authentication-status' data-tone='error'>{state.error}</p>}
    {state.reauthenticate && <Button onClick={() => setReauthenticationKey(value => (value ?? 0) + 1)}>{labels.admission.signIn}</Button>}
    {state.busy && <p role='status'>{labels.acceptance.accepting}</p>}
    <fieldset className='workspace-auth-fields' disabled={state.busy} aria-busy={state.busy}>
      <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{ Common: messages.common }}>
        <AuthenticationContent locale={locale} messages={content} />
      </NextIntlClientProvider>
    </fieldset>
    {state.error && <Link href='/staff' className='workspace-link'>{labels.acceptance.openWorkspace}</Link>}
  </AuthenticationFlowProvider>;
}
