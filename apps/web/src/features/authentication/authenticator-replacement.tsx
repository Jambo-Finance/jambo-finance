'use client';

import { NextIntlClientProvider, useTranslations, type AbstractIntlMessages } from 'next-intl';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Button } from '@/components/controls/button';
import { PasswordField } from '@/components/controls/password-field';
import { VerificationCodeField } from '@/components/controls/verification-code-field';
import { Link, useRouter } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { readReplacementAttempt, readReplacementSession, requireReplacementSuccess, sendReplacementAction } from './authenticator-replacement-client';
import type { AuthenticatorReplacementAttempt, AuthenticatorReplacementViewer } from './authenticator-replacement-contract';
import type { AccountSetupStatus } from './contracts';
import { defaultAuthenticationContinuation } from './continuation';
import { useAuthenticationFlow } from './flow-context';
import { AuthenticationFlowProvider } from './flow-provider';
import { AuthenticationFormSkeleton } from './form-skeleton';
import { manualAuthenticatorKey } from './flow-store';
import type { AuthenticationMessages } from './messages';
import { reauthenticationProof } from './reauthentication-state';
import { OnboardingScreenContent } from './screens';
import { connectSessionChanges } from './session-change';

type ReplacementStage = Omit<AuthenticatorReplacementAttempt, 'totpURI'> & { totpURI?: string };
type ReplacementPhase =
  | { step: 'staged'; attempt: ReplacementStage }
  | { step: 'checking' | 'ready' | 'needs-proof' | 'sign-in' | 'recovery-sign-in' | 'expired' | 'cancelled' | 'completed' | 'unconfirmed' | 'unavailable' };
type ReplacementOperation = 'start' | 'confirm' | 'cancel';
type ReplacementIssue = 'passwordRequired' | 'codeRequired' | 'invalidPassword' | 'invalidCode'
  | 'rateLimited' | 'unavailable' | 'accountChanged';

type ReplacementProps = { origin: string; locale: Locale; messages: AuthenticationMessages };

export function AuthenticatorReplacement({ page, ...props }: ReplacementProps & { page: AbstractIntlMessages }) {
  return <NextIntlClientProvider locale={props.locale} timeZone='UTC' messages={{ Page: page, Common: props.messages.common }}>
    <ReplacementForm {...props} />
  </NextIntlClientProvider>;
}

function ReplacementSignIn({ locale, messages, forReplacement }: Pick<ReplacementProps, 'locale' | 'messages'> & {
  forReplacement: boolean;
}) {
  const translate = useTranslations('Page');
  const native = useAuthenticationFlow().native;
  const content = useRef<HTMLDivElement>(null);
  const screen = native?.screen;
  const loading = native?.loading;
  useEffect(() => {
    if (!loading) content.current?.querySelector('h1')?.focus();
  }, [loading, screen]);
  if (!native || native.loading) return <AuthenticationFormSkeleton fields={screen === 'challenge' ? 1 : 2} />;
  if (native.unavailable) return <div className='authentication-form'>
    <p role='alert' className='authentication-status' data-tone='error'>{translate('unavailable')}</p>
    <div className='authentication-actions'><Button disabled={native.busy}
      onClick={() => void native.refresh()}>{translate('retry')}</Button></div>
  </div>;
  if (screen !== 'sign-in' && screen !== 'challenge') {
    if (native.status.state !== 'authenticated' || native.status.setupComplete) {
      return <AuthenticationFormSkeleton />;
    }
    return <div ref={content} className='authentication-form'>
      <h1 tabIndex={-1} className='authentication-heading'>{translate('freshSignInHeading')}</h1>
      <p className='authentication-description'>{messages.reauthentication.setupRequired}</p>
      <div className='authentication-actions'><Button asChild><Link href='/sign-in'>{translate('signIn')}</Link></Button></div>
    </div>;
  }
  const page = messages.pages[screen];
  const description = forReplacement ? translate(screen === 'challenge' ? 'proofChallengeDescription' : 'proofSignInDescription') : page.description;
  return <NextIntlClientProvider locale={locale} timeZone='UTC'
    messages={{ Page: { ...page, description }, Common: messages.common }}>
    <div ref={content} aria-busy={native.busy}>
      <OnboardingScreenContent screen={screen} allowRecoveryCode={!forReplacement} />
    </div>
  </NextIntlClientProvider>;
}

function ReplacementForm({ origin, locale, messages }: ReplacementProps) {
  const router = useRouter();
  const translate = useTranslations('Page');
  const common = useTranslations('Common');
  const [phase, setPhase] = useState<ReplacementPhase>({ step: 'checking' });
  const [observedStatus, setObservedStatus] = useState<AccountSetupStatus>();
  const [pending, setPending] = useState<ReplacementOperation | null>(null);
  const [issue, setIssue] = useState<ReplacementIssue | null>(null);
  const [manual, setManual] = useState(false);
  const [copyNotice, setCopyNotice] = useState<'keyCopied' | 'copyError' | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const passwordForm = useRef<HTMLFormElement>(null);
  const codeForm = useRef<HTMLFormElement>(null);
  const secretPanel = useRef<HTMLDivElement>(null);
  const operation = useRef<ReplacementOperation | null>(null);
  const viewer = useRef<AuthenticatorReplacementViewer | null>(null);
  const revision = useRef(0);
  const visibilityRevision = useRef(0);
  const finished = useRef(false);
  const notifyOtherTabs = useRef<(() => void) | null>(null);
  const advanceRevision = useCallback(() => ++revision.current, []);

  const showSession = useCallback((status: AccountSetupStatus) => {
    setObservedStatus(status);
    const currentViewer = reauthenticationProof(status);
    const differentAccount = currentViewer && viewer.current && currentViewer.userId !== viewer.current.userId;
    if (currentViewer) viewer.current = currentViewer;
    setIssue(differentAccount ? 'accountChanged' : null);
    setPhase({ step: currentViewer ? 'ready' : 'needs-proof' });
  }, []);

  const checkSession = useCallback(async () => {
    const checkRevision = advanceRevision();
    setIssue(null);
    setPhase({ step: 'checking' });
    try {
      const status = await readReplacementSession(origin);
      if (checkRevision === revision.current) showSession(status);
    } catch {
      if (checkRevision === revision.current) setPhase({ step: 'unavailable' });
    }
  }, [advanceRevision, origin, showSession]);

  const concealSetup = useCallback(() => {
    visibilityRevision.current++;
    if (secretPanel.current) secretPanel.current.hidden = true;
    passwordForm.current?.reset();
    codeForm.current?.reset();
    setManual(false);
    setCopyNotice(null);
    setPhase(current => {
      if (current.step !== 'staged' || !current.attempt.totpURI) return current;
      const { attemptId, expiresAt } = current.attempt;
      return { step: 'staged', attempt: { attemptId, expiresAt } };
    });
  }, []);

  useEffect(() => {
    // Development effect replay can clean up before any request is sent.
    let active = true;
    void Promise.resolve().then(() => { if (active) void checkSession(); });
    const channel = connectSessionChanges(() => {
      if (finished.current) return;
      concealSetup();
      // Keep the outstanding confirmation's outcome. The server checks the
      // attempt binding and session, and other tabs still receive the result.
      if (operation.current !== 'confirm') void checkSession();
    });
    notifyOtherTabs.current = channel.notify;
    return () => { active = false; advanceRevision(); notifyOtherTabs.current = null; channel.close(); };
  }, [advanceRevision, checkSession, concealSetup]);

  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === 'hidden') concealSetup(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', concealSetup);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', concealSetup);
    };
  }, [concealSetup]);

  useEffect(() => {
    if (phase.step !== 'staged' || pending) return;
    const expiresAt = Date.parse(phase.attempt.expiresAt);
    const timer = window.setTimeout(() => {
      if (operation.current) return;
      setIssue(null);
      setPhase({ step: 'expired' });
    }, Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [phase, pending]);

  useEffect(() => {
    if (phase.step !== 'checking') heading.current?.focus();
  }, [phase.step]);

  function reauthenticated(status: AccountSetupStatus) {
    if (phase.step === 'recovery-sign-in') {
      notifyOtherTabs.current?.();
      router.replace(defaultAuthenticationContinuation);
      return;
    }
    const proof = reauthenticationProof(status);
    if (proof) {
      showSession(status);
      notifyOtherTabs.current?.();
      return;
    }
    setPhase({ step: 'needs-proof' });
  }

  function handleRejection(action: ReplacementOperation, code: string) {
    switch (code) {
      case 'RATE_LIMITED': setIssue('rateLimited'); return;
      case 'INVALID_PASSWORD': setIssue('invalidPassword'); return;
      case 'AUTHENTICATOR_REPLACEMENT_CODE_INVALID': setIssue('invalidCode'); return;
      case 'SESSION_CHANGED': void checkSession(); return;
      case 'UNAUTHORIZED':
      case 'FRESH_SIGN_IN_REQUIRED': setPhase({ step: 'needs-proof' }); return;
      case 'AUTHENTICATOR_REPLACEMENT_CHANGED': setPhase({ step: 'expired' }); return;
      default:
        if (action === 'confirm') {
          finished.current = true;
          setPhase({ step: 'unconfirmed' });
        } else {
          setIssue('unavailable');
        }
    }
  }

  async function runAction<Action extends ReplacementOperation>(
    action: Action, payload: Parameters<typeof sendReplacementAction<Action>>[2],
  ) {
    if (operation.current) return;
    operation.current = action;
    setPending(action);
    setIssue(null);
    const requestRevision = revision.current;
    const requestVisibility = visibilityRevision.current;
    try {
      const result = await sendReplacementAction(origin, action, payload);
      if (requestRevision !== revision.current) return;
      if (!result.ok) { handleRejection(action, result.code); return; }
      if (action === 'start') {
        const { attemptId, expiresAt, totpURI } = readReplacementAttempt(result.result);
        setManual(false);
        setCopyNotice(null);
        const showSecret = requestVisibility === visibilityRevision.current && document.visibilityState === 'visible';
        setPhase({ step: 'staged', attempt: { attemptId, expiresAt, totpURI: showSecret ? totpURI : undefined } });
      } else {
        requireReplacementSuccess(result.result);
        if (action === 'confirm') {
          finished.current = true;
          setPhase({ step: 'completed' });
          notifyOtherTabs.current?.();
        } else setPhase({ step: 'cancelled' });
      }
    } catch {
      if (requestRevision === revision.current) handleRejection(action, 'UNAVAILABLE');
    } finally {
      operation.current = null;
      setPending(null);
    }
  }

  function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (operation.current || !viewer.current) return;
    const password = new FormData(event.currentTarget).get('password');
    event.currentTarget.reset();
    if (typeof password !== 'string' || !password) { setIssue('passwordRequired'); return; }
    void runAction('start', { password, expectedViewer: viewer.current });
  }

  function confirm(event: FormEvent<HTMLFormElement>, attemptId: string) {
    event.preventDefault();
    if (operation.current) return;
    const code = new FormData(event.currentTarget).get('code');
    event.currentTarget.reset();
    if (typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) { setIssue('codeRequired'); return; }
    void runAction('confirm', { attemptId, code });
  }

  const issueNotice = issue && <p role='alert' className='authentication-status' data-tone='error'>{translate(issue)}</p>;
  const busy = pending !== null;
  if (phase.step === 'checking') return <AuthenticationFormSkeleton fields={1} />;

  if (phase.step === 'ready') return <div className='authentication-form'>
    <div><h1 ref={heading} tabIndex={-1} className='authentication-heading'>{translate('heading')}</h1>
      <p className='authentication-description'>{translate('description')}</p></div>
    <form ref={passwordForm} method='post' noValidate className='authentication-form' aria-busy={busy} onSubmit={start}>
      <PasswordField name='password' label={translate('passwordLabel')} autoComplete='current-password' required
        disabled={busy} showPasswordLabel={common('native.showPassword')} hidePasswordLabel={common('native.hidePassword')}
        showPasswordText={common('native.show')} hidePasswordText={common('native.hide')} />
      {issueNotice}
      <div className='authentication-actions'><Button type='submit' disabled={busy}>{translate(busy ? 'starting' : 'start')}</Button></div>
    </form>
  </div>;

  if (phase.step === 'staged') {
    const { attemptId, totpURI } = phase.attempt;
    return <div className='authentication-form'>
      <h1 ref={heading} tabIndex={-1} className='authentication-heading'>{translate('stageHeading')}</h1>
      {totpURI ? <div ref={secretPanel}>
        <p className='authentication-description'>{translate('scanInstruction')}</p>
        {manual ? <div className='authentication-field'>
          <p className='authentication-label'>{translate('setupKeyLabel')}</p>
          <code className='authentication-setup-key'>{manualAuthenticatorKey(totpURI)}</code>
          <button type='button' className='authentication-secondary-link' disabled={busy} onClick={async () => {
            const visibleRevision = visibilityRevision.current;
            let notice: 'keyCopied' | 'copyError' = 'keyCopied';
            try { await navigator.clipboard.writeText(manualAuthenticatorKey(totpURI)); }
            catch { notice = 'copyError'; }
            if (visibleRevision === visibilityRevision.current) setCopyNotice(notice);
          }}>{translate('copyKey')}</button>
          {copyNotice && <p role='status' className='authentication-status'>{translate(copyNotice)}</p>}
        </div> : <figure className='authentication-qr-figure'>
          <div className='authentication-qr' role='img' aria-label={translate('qrLabel')}>
            <QRCodeSVG value={totpURI} size={184} marginSize={4} level='M' />
          </div>
        </figure>}
        <button type='button' className='authentication-secondary-link' disabled={busy} onClick={() => { setManual(!manual); setCopyNotice(null); }}>
          {translate(manual ? 'showQr' : 'showManual')}
        </button>
      </div> : <p role='status' className='authentication-status'>{translate('concealed')}</p>}
      <form ref={codeForm} method='post' noValidate className='authentication-form' aria-busy={busy} onSubmit={event => confirm(event, attemptId)}>
        <VerificationCodeField name='code' label={translate('codeLabel')} hint={translate('codeHint')} required disabled={busy} />
        {issueNotice}
        <div className='authentication-actions'>
          <Button type='submit' disabled={busy}>{translate(pending === 'confirm' ? 'confirming' : 'confirm')}</Button>
          <Button variant='secondary' disabled={busy} onClick={() => void runAction('cancel', { attemptId })}>
            {translate(pending === 'cancel' ? 'cancelling' : 'cancel')}
          </Button>
        </div>
      </form>
    </div>;
  }

  if (phase.step === 'sign-in' || phase.step === 'recovery-sign-in') return <AuthenticationFlowProvider origin={origin} locale={locale}
    initialScreen='sign-in' reauthenticationKey={phase.step} reauthenticationBaseline={observedStatus}
    refreshOncePerReturn refreshOnForeground={false} completeWithRecoveryCode={phase.step === 'recovery-sign-in'} onComplete={reauthenticated}>
    <ReplacementSignIn locale={locale} messages={messages} forReplacement={phase.step === 'sign-in'} />
  </AuthenticationFlowProvider>;

  if (phase.step === 'needs-proof') return <div className='authentication-form'>
    <div><h1 ref={heading} tabIndex={-1} className='authentication-heading'>{translate('freshSignInHeading')}</h1>
      <p className='authentication-description'>{translate('freshSignIn')}</p></div>
    <div className='authentication-actions'>
      <Button disabled={busy} onClick={() => setPhase({ step: 'sign-in' })}>{translate('signIn')}</Button>
    </div>
  </div>;

  const result = {
    expired: { title: 'expiredHeading', text: 'expired', action: 'restart' },
    cancelled: { title: 'cancelledHeading', text: 'cancelled', action: 'restart' },
    completed: { title: 'completedHeading', text: 'completed', action: 'signIn' },
    unconfirmed: { title: 'unconfirmedHeading', text: 'unconfirmed', action: 'signIn' },
    unavailable: { title: 'heading', text: 'unavailable', action: 'retry' },
  } as const;
  const { title, text, action } = result[phase.step];
  return <div className='authentication-form'>
    <div><h1 ref={heading} tabIndex={-1} className='authentication-heading'>{translate(title)}</h1>
      <p className='authentication-description'>{translate(text)}</p></div>
    <div className='authentication-actions'>
      {phase.step === 'unconfirmed' ? <Button onClick={() => setPhase({ step: 'recovery-sign-in' })}>{translate('signIn')}</Button>
        : action === 'signIn' ? <Button asChild><Link href='/sign-in'>{translate(action)}</Link></Button>
        : <Button disabled={busy} onClick={() => void checkSession()}>{translate(action)}</Button>}
    </div>
  </div>;
}
