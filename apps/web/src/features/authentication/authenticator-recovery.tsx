'use client';

import { useTranslations } from 'next-intl';
import { QRCodeSVG } from 'qrcode.react';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import { PasswordField } from '@/components/controls/password-field';
import { VerificationCodeField } from '@/components/controls/verification-code-field';
import { Link } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { recoverAuthenticator, type RecoveryAction, type RecoveryProof } from './authenticator-replacement-client';
import { manualAuthenticatorKey } from './flow-store';
import { SavedSignInMethodsLink } from './screens';
import { notifySessionChange } from './session-change';

type Step = { state: 'start' | 'expired' | 'denied' | 'unconfirmed' | 'completed' }
  | { state: 'sent'; challengeId: string; expiresAt: string }
  | { state: 'setup'; challengeId: string; attemptId: string; expiresAt: string; totpURI?: string };
type Issue = 'emailRequired' | 'passwordRequired' | 'incorrect' | 'invalidCode' | 'limited' | 'sendUncertain' | 'beginUncertain';

export function AuthenticatorRecovery({ locale, proof, concealed, busy, onSignIn, recoveryHelp }: {
  locale: Locale; proof: RecoveryProof; concealed: boolean; busy: boolean; onSignIn(completed: boolean): void;
  recoveryHelp?: ReactNode;
}) {
  const t = useTranslations('Common.recovery');
  const common = useTranslations('Common.native');
  const setup = useTranslations('Page');
  const [step, setStep] = useState<Step>({ state: 'start' });
  const [pending, setPending] = useState<RecoveryAction['action'] | null>(null);
  const [issue, setIssue] = useState<Issue>();
  const [manual, setManual] = useState(false);
  const [copyNotice, setCopyNotice] = useState<'keyCopied' | 'copyError'>();
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(Date.now);
  const form = useRef<HTMLFormElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const request = useRef<AbortController | null>(null);
  const visibility = useRef(0);
  const disabled = busy || !!pending;
  const remaining = Math.max(0, Math.ceil((resendAt - now) / 1000));
  const expiresAt = 'expiresAt' in step ? Date.parse(step.expiresAt) : null;
  const terminal = ['completed', 'unconfirmed', 'denied', 'expired'].includes(step.state);

  useLayoutEffect(() => {
    // Switching to the email or authenticator app must keep the challenge,
    // but remove the setup secret and form values before the page can reappear.
    function conceal() {
      visibility.current++;
      form.current?.reset();
      setManual(false);
      setCopyNotice(undefined);
      setStep(current => current.state === 'setup' ? { ...current, totpURI: undefined } : current);
    }
    const onVisibility = () => { if (document.visibilityState !== 'visible') conceal(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', conceal);
    return () => {
      request.current?.abort();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', conceal);
    };
  }, []);

  useEffect(() => {
    if (terminal || resendAt <= Date.now()) return;
    const timer = window.setInterval(() => {
      const time = Date.now();
      setNow(time);
      if (time >= resendAt) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendAt, terminal]);

  useEffect(() => {
    if (!expiresAt || pending) return;
    const timer = window.setTimeout(() => {
      if (!request.current) { setIssue(undefined); setStep({ state: 'expired' }); }
    }, Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt, pending]);

  useEffect(() => { if (!concealed) heading.current?.focus({ preventScroll: true }); }, [step.state, concealed]);
  useEffect(() => {
    if (!pending && issue && !concealed) form.current?.querySelector<HTMLInputElement>('[aria-invalid=true]')?.focus();
  }, [pending, issue, concealed]);

  async function run(command: RecoveryAction) {
    if (request.current || disabled || concealed || document.visibilityState !== 'visible') return;
    if (command.action === 'send' && Date.now() < resendAt) return;
    if (expiresAt && expiresAt <= Date.now()) { setIssue(undefined); setStep({ state: 'expired' }); return; }
    const current = new AbortController();
    request.current = current;
    const visibleAtStart = visibility.current;
    setPending(command.action);
    setIssue(undefined);
    const result = await recoverAuthenticator(locale, proof, command, current.signal).catch(() => ({ state: 'uncertain' } as const));
    if (current.signal.aborted) return;
    request.current = null;
    setPending(null);
    setNow(Date.now());
    switch (result.state) {
      case 'sent':
        form.current?.reset();
        setResendAt(Date.parse(result.resendAt));
        setStep({ state: 'sent', challengeId: result.challengeId, expiresAt: result.expiresAt });
        break;
      case 'setup':
        if (command.action !== 'begin') return;
        setManual(false);
        setCopyNotice(undefined);
        setStep({ ...result, challengeId: command.challengeId,
          totpURI: visibility.current === visibleAtStart && document.visibilityState === 'visible' ? result.totpURI : undefined });
        break;
      case 'completed':
        setStep({ state: 'completed' });
        notifySessionChange();
        break;
      case 'expired': case 'denied': setStep({ state: result.state }); break;
      case 'incorrect': setIssue(command.action === 'confirm' ? 'invalidCode' : 'incorrect'); break;
      case 'limited': case 'uncertain':
        if (command.action === 'send') setResendAt(Date.now() + 60_000);
        if (result.state === 'limited') setIssue('limited');
        else if (command.action === 'confirm') setStep({ state: 'unconfirmed' });
        else setIssue(command.action === 'send' ? 'sendUncertain' : 'beginUncertain');
        break;
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || request.current) return;
    if (step.state === 'start') { void run({ action: 'send' }); return; }
    const values = new FormData(event.currentTarget);
    if (step.state === 'sent') {
      const emailCode = String(values.get('emailCode') ?? '').trim();
      const password = String(values.get('currentPassword') ?? '');
      if (!/^\d{6}$/.test(emailCode)) { setIssue('emailRequired'); return; }
      if (!password) { setIssue('passwordRequired'); return; }
      void run({ action: 'begin', challengeId: step.challengeId, emailCode, password });
    } else if (step.state === 'setup') {
      const code = String(values.get('authenticatorCode') ?? '').trim();
      if (!/^\d{6}$/.test(code)) { setIssue('invalidCode'); return; }
      void run({ action: 'confirm', challengeId: step.challengeId, attemptId: step.attemptId, code });
    }
  }

  if (concealed) return null;
  // A refusal does not disclose the account's password history. Explain the
  // rule only for this method, never for a saved recovery code.
  const original = 'mode' in proof;
  const lost = original && step.state === 'start';
  const denied = original && step.state === 'denied';
  const title = denied ? 'supportNeeded' : lost ? 'lost' : step.state;
  const returnToSignIn = terminal && !denied;
  const support = <Link href='/support' locale={locale} prefetch={false}
    className={lost ? 'authentication-secondary-link' : undefined}>{t('openSupport')}</Link>;
  const cooldown = remaining ? t('resendIn', { seconds: remaining }) : null;
  const submitLabel = step.state === 'start' ? 'send' : step.state === 'sent' ? 'begin' : 'confirm';
  const codeError = issue === 'incorrect' || issue === 'emailRequired' ? t(issue) : undefined;
  const canRequestAgain = step.state === 'sent' || (step.state === 'setup' && !step.totpURI);
  return <><div className='authentication-form' data-authenticator-recovery={step.state} aria-busy={disabled}>
    <header>
      <h1 ref={heading} tabIndex={-1} className='authentication-heading'>{t(title)}</h1>
      <p className='authentication-hint'>{t(step.state === 'setup' && !step.totpURI ? 'resume' : `${title}Hint`)}</p>
    </header>
    {!terminal && <form ref={form} key={step.state} className='authentication-form' method='post' onSubmit={submit} noValidate>
      {step.state === 'sent' && <>
        <VerificationCodeField name='emailCode' label={t('emailLabel')} error={codeError} disabled={disabled} required />
        <PasswordField name='currentPassword' label={common('currentPasswordLabel')} autoComplete='current-password' maxLength={128}
          showPasswordLabel={common('showPassword')} hidePasswordLabel={common('hidePassword')}
          showPasswordText={common('show')} hidePasswordText={common('hide')} disabled={disabled} required
          error={issue === 'passwordRequired' ? common('passwordRequired') : undefined} />
      </>}
      {step.state === 'setup' && <>
        {step.totpURI && <>
          {manual ? <div className='authentication-field'>
            <span className='authentication-label'>{setup('setupKeyLabel')}</span>
            <code className='authentication-setup-key'>{manualAuthenticatorKey(step.totpURI)}</code>
            <Button type='button' variant='secondary' disabled={disabled} onClick={async () => {
              const before = visibility.current;
              try {
                if (!step.totpURI) return;
                await navigator.clipboard.writeText(manualAuthenticatorKey(step.totpURI));
                if (before === visibility.current) setCopyNotice('keyCopied');
              } catch { if (before === visibility.current) setCopyNotice('copyError'); }
            }}>{setup('copyKey')}</Button>
            {copyNotice && <p className='authentication-hint' role='status'>{setup(copyNotice)}</p>}
          </div> : <div className='authentication-qr' role='img' aria-label={setup('qrLabel')}>
            <QRCodeSVG value={step.totpURI} size={232} marginSize={4} level='M' />
          </div>}
          <button type='button' className='authentication-secondary-link' disabled={disabled} aria-pressed={manual}
            onClick={() => { setManual(!manual); setCopyNotice(undefined); }}>{setup(manual ? 'showQr' : 'showManual')}</button>
        </>}
        <VerificationCodeField name='authenticatorCode' label={t('appLabel')} required disabled={disabled}
          error={issue === 'invalidCode' ? setup('codeInvalid') : undefined} />
      </>}
      {issue && ['limited','sendUncertain','beginUncertain'].includes(issue) &&
        <p className='authentication-status' data-tone='error' role='alert'>{t(issue)}</p>}
      <div className='authentication-actions'>
        <Button type='submit' disabled={disabled || (step.state === 'start' && !!remaining)}>
          {pending === submitLabel ? t(`${submitLabel}Pending`) : step.state === 'start' && cooldown ? cooldown : t(submitLabel)}
        </Button>
      </div>
      {canRequestAgain && <button className='authentication-secondary-link' type='button' disabled={disabled || !!remaining}
        onClick={() => void run({ action: 'send' })}>{pending === 'send' ? t('sendPending') : cooldown ?? t('resend')}</button>}
    </form>}
    {denied && <p className='authentication-hint'>{t('supportSteps')}</p>}
    <div className='authentication-actions'>
      {denied && <Button asChild>{support}</Button>}
      <Button type='button' variant={returnToSignIn ? 'primary' : 'secondary'} disabled={disabled}
        onClick={() => onSignIn(step.state === 'completed')}>{common(returnToSignIn ? 'continueToSignIn' : 'signInAnotherWay')}</Button>
    </div>
    {denied && <SavedSignInMethodsLink />}
    {lost && <p className='authentication-hint'>{t('resetHint')}{' '}{support}</p>}
  </div>{!denied && !lost && recoveryHelp}</>;
}
