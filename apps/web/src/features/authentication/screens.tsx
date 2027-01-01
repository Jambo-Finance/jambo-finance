'use client';

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/controls/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/controls/dialog';
import { PasswordField } from '@/components/controls/password-field';
import { TextField } from '@/components/controls/text-field';
import { VerificationCodeField } from '@/components/controls/verification-code-field';
import { Link, useRouter } from '@/localization/navigation';
import { useAuthenticationFlow, type OnboardingResult } from './flow-context';
import type { AuthenticationScreen } from './contracts';
import type { PasskeyAvailability } from './passkey-capability';
import { usePasskeyAvailability } from './use-passkey-availability';
import { signInHelpPath } from './sign-in-help-route';
import { canOpenAccountSetupScreen, isValidSignupEmail, onboardingRoutes, onboardingScreens, validateRegistration, type AccountSetupScreen, type RegistrationValues } from './setup-state';

function useOnboardingNavigation() {
  const controller = useAuthenticationFlow();
  const router = useRouter();
  return (screen: AuthenticationScreen) => {
    if (controller.native) controller.native.navigate(screen);
    else if (screen in onboardingRoutes) router.push(onboardingRoutes[screen as AccountSetupScreen]);
  };
}

function CurrentPasswordField({ name = 'currentPassword', disabled = false, signIn = false }: {
  name?: string; disabled?: boolean; signIn?: boolean;
}) {
  const common = useTranslations('Common');
  return <PasswordField name={name} label={common(signIn ? 'native.passwordLabel' : 'native.currentPasswordLabel')}
    showPasswordLabel={common('native.showPassword')} hidePasswordLabel={common('native.hidePassword')}
    showPasswordText={common('native.show')} hidePasswordText={common('native.hide')}
    autoComplete='current-password' required disabled={disabled} />;
}

function MessageText({ message }: { message: string }) {
  const page = useTranslations('Page');
  const common = useTranslations('Common');
  return message.startsWith('native.') ? common(message) : page(message);
}

function useOnboardingAction(fallback = 'requestError') {
  const native = useAuthenticationFlow().native;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const inFlight = useRef(false);
  const lifecycle = useRef(0);
  useEffect(()=>()=>{lifecycle.current++;},[]);
  async function run(work:()=>Promise<OnboardingResult>, onSuccess?:()=>void, successMessage = '') {
    if (inFlight.current || native?.busy) return false;
    const started = lifecycle.current;
    const isCurrent = ()=>lifecycle.current === started;
    inFlight.current = true; setPending(true); setError(''); setNotice('');
    try {
      const result = await work();
      if (!isCurrent()) return false;
      if (!result.ok) {
        // A declined/timed-out ceremony or unavailable authenticator is an
        // expected choice, not an account failure. Keep server uncertainty red.
        if (['native.passkeyCancelled', 'native.passkeyUnavailable'].includes(result.message)) setNotice(result.message);
        else setError(result.message);
        return false;
      }
      setNotice(successMessage); onSuccess?.(); return true;
    } catch { if (isCurrent()) setError(fallback); return false; }
    finally { if (isCurrent()) {inFlight.current = false; setPending(false);} }
  }
  return { pending: pending || Boolean(native?.busy), error, notice, setError, setNotice, run };
}

function Messages({ error, notice }: { error:string; notice:string }) {
  return <>
    {error && <p className={error === 'validationError' ? 'sr-only':'authentication-status'} data-tone='error' role='alert'><MessageText message={error} /></p>}
    {notice && <p className='authentication-status' data-tone={notice.startsWith('native.passkey') ? 'info' : 'success'} role='status'><MessageText message={notice} /></p>}
  </>;
}
function Actions({ children }: { children:ReactNode }) { return <div className='authentication-actions'>{children}</div>; }
function readFormText(form:HTMLFormElement, name:string) { return String(new FormData(form).get(name) ?? ''); }

function PasskeyAvailabilityNotice({ availability }: { availability:PasskeyAvailability | 'checking' }) {
  const common = useTranslations('Common');
  const message = availability === 'unsupported' ? 'native.passkeyUnsupported'
    : availability === 'no-platform' ? 'native.passkeyPlatformUnavailable'
    : availability === 'checking' ? 'native.passkeyChecking' : undefined;
  return message ? <p className='authentication-status' data-tone='info' role='status'>{common(message)}</p> : null;
}

function RegistrationForm({ emailDefault }: { emailDefault?: string }) {
  const t = useTranslations('Page');
  const common = useTranslations('Common');
  const controller = useAuthenticationFlow();
  const action = useOnboardingAction();
  const navigate = useOnboardingNavigation();
  const [errors, setErrors] = useState<Partial<Record<keyof RegistrationValues,string>>>({});
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = { name:readFormText(form,'name'), email:readFormText(form,'email'), password:readFormText(form,'password'), confirmPassword:readFormText(form,'confirmPassword') };
    const nextErrors = validateRegistration(values); setErrors(nextErrors);
    if (Object.keys(nextErrors).length) {
      action.setError('validationError');
      const field = form.elements.namedItem(Object.keys(nextErrors)[0]);
      if (field instanceof HTMLElement) field.focus();
      return;
    }
    await action.run(()=>controller.register(values), ()=>{form.reset();navigate('email-verification');});
  }
  const signInPrompt = <>{t('signInPrompt')} <button type='button' className='authentication-secondary-link'
    disabled={!controller.native} title={controller.native ? undefined : common('signInNext')}
    onClick={()=>navigate('sign-in')}>{t('signInLink')}</button></>;
  return <form method='post' className='authentication-form' noValidate onSubmit={submit} aria-busy={action.pending}>
    <p className='authentication-footer authentication-registration-sign-in-before-fields'>{signInPrompt}</p>
    <div className='authentication-fields'>
    <TextField name='name' label={t('nameLabel')} autoComplete='name' required maxLength={200} disabled={action.pending} error={errors.name && t(errors.name)} />
    <TextField name='email' label={t('emailLabel')} hint={t('emailHint')} type='email' defaultValue={emailDefault} autoComplete='email' autoCapitalize='none' spellCheck={false} required maxLength={254} disabled={action.pending} error={errors.email && t(errors.email)} />
    <PasswordField name='password' label={t('passwordLabel')} hint={t('passwordHint')}
      showPasswordLabel={t('showPassword')} hidePasswordLabel={t('hidePassword')}
      showPasswordText={t('showPasswordText')} hidePasswordText={t('hidePasswordText')}
      autoComplete='new-password' required minLength={8} maxLength={128} disabled={action.pending} error={errors.password && t(errors.password)} />
    <PasswordField name='confirmPassword' label={t('confirmPasswordLabel')}
      showPasswordLabel={t('showConfirmationPassword')} hidePasswordLabel={t('hideConfirmationPassword')}
      showPasswordText={t('showPasswordText')} hidePasswordText={t('hidePasswordText')}
      autoComplete='new-password' required maxLength={128} disabled={action.pending} error={errors.confirmPassword && t(errors.confirmPassword)} />
    </div>
    <Messages error={action.error} notice={action.notice} />
    <Actions><Button type='submit' disabled={action.pending}>{t(action.pending ? 'pending' : 'submit')}<span aria-hidden='true'>→</span></Button></Actions>
    <p className='authentication-footer authentication-registration-sign-in-after-fields'>{signInPrompt}</p>
  </form>;
}

function EmailVerificationPanel() {
  const t = useTranslations('Page');
  const common = useTranslations('Common');
  const controller = useAuthenticationFlow();
  const navigate = useOnboardingNavigation();
  const action = useOnboardingAction('sendError');
  const { native, progress: { email: knownEmail } } = controller;
  const verificationStatusId = useId();
  const [sendingCode, setSendingCode] = useState(false);
  const [now, setNow] = useState(()=>Date.now());
  const remaining = Math.max(0, Math.ceil((controller.resendAvailableAt-now)/1000));
  useEffect(()=>{
    if (!controller.resendAvailableAt) return;
    const timer = setInterval(()=>{
      const time = Date.now(); setNow(time);
      if (time >= controller.resendAvailableAt) clearInterval(timer);
    },500);
    return ()=>clearInterval(timer);
  },[controller.resendAvailableAt]);
  function readVerificationEmail(form: HTMLFormElement) {
    const email = knownEmail || readFormText(form, 'email').trim();
    if (isValidSignupEmail(email)) return email;
    action.setError('emailInvalid');
    const field = form.elements.namedItem('email');
    if (field instanceof HTMLInputElement) field.focus();
    return undefined;
  }
  if (native?.emailVerification === 'verified-pending-status') {
    const pending = native.busy || action.pending;
    return <div className='authentication-form' data-email-verification-recovery='' aria-busy={pending}>
      <p className='authentication-hint'>{common('native.verificationAddress', { email: knownEmail })}</p>
      <p id={verificationStatusId} className='authentication-status' role='status'>
        {t(pending ? 'checkingSignInStatus' : 'verificationRecoveryHint')}
      </p>
      <Actions><Button disabled={pending} aria-describedby={verificationStatusId}
        onClick={() => void action.run(() => native.refresh())}>
        {t(pending ? 'checkingSignInAction' : 'continueToSignIn')}
      </Button></Actions>
    </div>;
  }
  if (native) return <form method='post' className='authentication-form' noValidate aria-busy={action.pending} onSubmit={(event)=>{
    event.preventDefault();
    const form = event.currentTarget;
    const email = readVerificationEmail(form);
    if (!email) return;
    const code = readFormText(form,'emailVerificationCode').trim();
    if (!/^\d{6}$/.test(code)) {
      action.setError('native.emailCodeInvalid');
      const input = form.elements.namedItem('emailVerificationCode'); if (input instanceof HTMLElement) input.focus();
      return;
    }
    void action.run(()=>native.verifyEmailCode(code, email),()=>form.reset());
  }}>
    {knownEmail ? <p className='authentication-hint'>{common('native.verificationAddress',{email:knownEmail})}</p>
      : <TextField name='email' type='email' label={t('emailLabel')} hint={t('emailHint')}
        autoComplete='email' autoCapitalize='none' spellCheck={false} required maxLength={254}
        disabled={action.pending} error={action.error === 'emailInvalid' ? t('emailInvalid') : undefined} />}
    {['requested','sent'].includes(native.emailVerification) && <p className='authentication-status' data-tone='info' role='status'>{t(native.emailVerification === 'requested' ? 'codeRequested' : 'codeSent')}</p>}
    {native.emailVerification === 'unconfirmed' && <p className='authentication-status' data-tone='info' role='status'>{t('codeUnconfirmed')}</p>}
    {native.emailVerification === 'delivery-unavailable' && !action.pending && action.error !== 'native.emailCodeDeliveryUnavailable'
      && <Messages error='native.emailCodeDeliveryUnavailable' notice='' />}
    <VerificationCodeField name='emailVerificationCode' label={t('codeLabel')} hint={t('codeHint')}
      required disabled={action.pending}
      error={['native.emailCodeInvalid','native.emailCodeExpired'].includes(action.error) ? common(action.error) : undefined} />
    <Messages error={action.error === 'emailInvalid' && !knownEmail ? '' : action.error} notice={action.notice} />
    <Actions><Button type='submit' disabled={action.pending}>{t(action.pending && !sendingCode ? 'verifyingCode' : 'verifyCode')}</Button></Actions>
    <Actions><Button type='button' variant='secondary' disabled={action.pending || remaining>0}
      onClick={event => {
        const form = event.currentTarget.form;
        if (!form) return;
        const email = readVerificationEmail(form);
        if (!email) return;
        setSendingCode(true);
        void action.run(() => controller.resendEmail(email)).finally(() => {
          setNow(Date.now());
          setSendingCode(false);
        });
      }}>
      {sendingCode && action.pending ? t('requestingCode') : remaining>0 ? t('cooldown',{seconds:remaining}) : t(native.emailVerification === 'not-requested' ? 'sendCode' : 'resend')}
    </Button></Actions>
    <button type='button' className='authentication-secondary-link' disabled={action.pending} onClick={()=>navigate('sign-in')}>{t('continueToSignIn')}</button>
    {knownEmail && <button type='button' className='authentication-secondary-link' disabled={action.pending} onClick={()=>navigate('registration')}>{t('changeEmail')}</button>}
  </form>;
  return <div className='authentication-form' aria-busy={action.pending}>
    <p className='authentication-hint'>{t('sentTo',{email:controller.progress.email})}</p>
    <Messages error={action.error} notice={action.notice} />
    {controller.progress.emailVerified ? <>
      <p className='authentication-status' data-tone='success' role='status'>{t('verified')}</p>
      <Actions><Button asChild><Link href='/setup-authenticator'>{t('continue')}<span aria-hidden='true'>→</span></Link></Button></Actions>
    </> : <>
      <Actions><Button disabled={action.pending} onClick={()=>void action.run(()=>controller.checkEmail())}>{t(action.pending ? 'checking':'checkStatus')}</Button></Actions>
      <Actions><Button variant='secondary' disabled={action.pending || remaining>0} onClick={()=>void action.run(()=>controller.resendEmail(),()=>setNow(Date.now()),'resent')}>
        {remaining>0 ? t('cooldown',{seconds:remaining}) : t('resend')}
      </Button></Actions>
      <Link className='authentication-secondary-link' href='/register'>{t('changeEmail')}</Link>
    </>}
  </div>;
}

function AuthenticatorSetupPanel() {
  const t = useTranslations('Page');
  const common = useTranslations('Common');
  const controller = useAuthenticationFlow();
  const navigate = useOnboardingNavigation();
  const action = useOnboardingAction();
  const [manual, setManual] = useState(false);
  const [codeError, setCodeError] = useState('');
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const code = readFormText(form,'authenticatorCode').replace(/\s/g,'');
    if (!/^\d{6}$/.test(code)) {
      setCodeError('codeInvalid');
      const input = form.elements.namedItem('authenticatorCode'); if (input instanceof HTMLElement) input.focus();
      return;
    }
    setCodeError('');
    await action.run(()=>controller.verifyAuthenticator(code),()=>{form.reset();navigate('recovery-codes');});
  }
  if (controller.native && !controller.native.hasEnrollment) {
    const native = controller.native;
    const pendingSetup = native.status.state === 'authenticated' && native.status.authenticator === 'pending';
    return <div className='authentication-form'>
      <p className='authentication-hint'>{common(pendingSetup ? 'native.pendingSetupHint' : 'native.initializeSetupHint')}</p>
      <form method='post' className='authentication-form' noValidate aria-busy={action.pending} onSubmit={(event)=>{
        event.preventDefault();
        const form = event.currentTarget;
        const password = readFormText(form,'currentPassword');
        if (!password) { action.setError('native.passwordRequired'); return; }
        void action.run(()=>native.initializeAuthenticator(password),()=>form.reset());
      }}>
        <CurrentPasswordField disabled={action.pending || native.busy} />
        <Messages error={action.error} notice={action.notice} />
        <Actions><Button type='submit' disabled={action.pending || native.busy}>
          {common(action.pending ? 'native.preparingSetup' : pendingSetup ? 'native.restoreSetup' : 'native.initializeSetup')}
        </Button></Actions>
      </form>
      {pendingSetup && <form method='post' className='authentication-form' noValidate onSubmit={submit} aria-busy={action.pending}>
        <p className='authentication-hint'>{common('native.alreadyScannedHint')}</p>
        <VerificationCodeField name='authenticatorCode' label={t('codeLabel')} hint={t('codeHint')}
          required disabled={action.pending || native.busy} error={codeError ? t(codeError) : undefined} />
        <Actions><Button type='submit' disabled={action.pending || native.busy}>{t(action.pending ? 'verifying' : 'verify')}</Button></Actions>
      </form>}
    </div>;
  }
  return <form method='post' className='authentication-form' noValidate onSubmit={submit} aria-busy={action.pending}>
    <p className='authentication-hint'>{t('scanInstruction')}</p>
    {manual ? <div className='authentication-field'><span className='authentication-label'>{t('setupKeyLabel')}</span>
      <code className='authentication-setup-key'>{controller.enrollment.manualKey}</code>
      <Button variant='secondary' disabled={action.pending} onClick={()=>void action.run(async()=>{
        try { await navigator.clipboard.writeText(controller.enrollment.manualKey); return {ok:true}; }
        catch { return {ok:false,message:'copyError'}; }
      },undefined,'keyCopied')}>{t('copyKey')}</Button>
    </div> : <figure className='authentication-qr-figure'>
      <div className='authentication-qr' role='img' aria-label={t('qrLabel')}>{controller.enrollment.qr}</div>
      {controller.testData && <figcaption className='authentication-hint'>{common('sampleQr')}</figcaption>}
    </figure>}
    <button type='button' className='authentication-secondary-link' aria-pressed={manual} onClick={()=>setManual(!manual)}>{t(manual ? 'showQr':'showManual')}</button>
    <VerificationCodeField name='authenticatorCode' label={t('codeLabel')} hint={t('codeHint')} required disabled={action.pending} error={codeError ? t(codeError):undefined} />
    <Messages error={action.error} notice={action.notice} />
    <Actions><Button type='submit' disabled={action.pending}>{t(action.pending ? 'verifying':'verify')}<span aria-hidden='true'>→</span></Button></Actions>
  </form>;
}

function RecoveryCodesPanel() {
  const t = useTranslations('Page');
  const common = useTranslations('Common');
  const controller = useAuthenticationFlow();
  const navigate = useOnboardingNavigation();
  const action = useOnboardingAction();
  const [checkedVersion, setCheckedVersion] = useState<string|null>(null);
  const [regenerationOpen, setRegenerationOpen] = useState(false);
  const focusCodes = useRef(false);
  const codeList = useRef<HTMLUListElement>(null);
  const acknowledged = checkedVersion === controller.progress.recoveryVersion;
  const hasCodes = controller.recoveryCodes.length > 0;
  async function copyCodes():Promise<OnboardingResult> {
    try { await navigator.clipboard.writeText(controller.recoveryCodes.join('\n')); return {ok:true}; }
    catch { return {ok:false,message:'copyError'}; }
  }
  async function downloadCodes():Promise<OnboardingResult> {
    let url:string|undefined;
    try {
      const header = controller.testData ? common('previewDescription')+'\n\n' : '';
      url = URL.createObjectURL(new Blob([header+t('heading')+'\n\n'+controller.recoveryCodes.join('\n')+'\n'],{type:'text/plain;charset=utf-8'}));
      const anchor = document.createElement('a'); anchor.href=url;
      anchor.download=controller.testData ? 'jambo-recovery-codes-preview.txt':'jambo-recovery-codes.txt';
      document.body.append(anchor); anchor.click(); anchor.remove(); return {ok:true};
    } catch { return {ok:false,message:'downloadError'}; }
    finally { if (url) { const attachmentUrl=url; setTimeout(()=>URL.revokeObjectURL(attachmentUrl),0); } }
  }
  return <div className='authentication-form' aria-busy={action.pending}>
    <p className='authentication-hint'>{t('storageHint')}</p>
    {controller.native && !hasCodes && <p role='status' className='authentication-status'>{common('native.codesUnavailable')}</p>}
    {hasCodes && <ul ref={codeList} tabIndex={-1} className='authentication-code-list' aria-label={t('codesLabel')}>{controller.recoveryCodes.map((code)=><li key={code}><code className='authentication-code'>{code}</code></li>)}</ul>}
    <Actions>
      <Button variant='secondary' disabled={action.pending || !hasCodes} onClick={()=>void action.run(copyCodes,undefined,'copied')}>{t('copy')}</Button>
      <Button variant='secondary' disabled={action.pending || !hasCodes} onClick={()=>void action.run(downloadCodes,undefined,'downloaded')}>{t('download')}</Button>
    </Actions>
    <Messages error={action.error} notice={action.notice} />
    <form method='post' className='authentication-form' noValidate onSubmit={(event)=>{
      event.preventDefault();
      if (!hasCodes || !acknowledged) { action.setError('acknowledgementRequired'); return; }
      const version = controller.progress.recoveryVersion;
      void action.run(()=>controller.acknowledgeRecoveryCodes(version),()=>navigate('passkey-setup'));
    }}>
      <label className='authentication-checkbox'><input type='checkbox' checked={acknowledged && hasCodes} disabled={action.pending || !hasCodes}
        onChange={(event)=>{setCheckedVersion(event.target.checked ? controller.progress.recoveryVersion:null);action.setError('');}} />{t('acknowledge')}</label>
      <Actions><Button type='submit' disabled={action.pending || !hasCodes}>{t(action.pending ? 'pending':'continue')}<span aria-hidden='true'>→</span></Button></Actions>
    </form>
    <Dialog open={regenerationOpen} onOpenChange={open => { if (open || !action.pending) setRegenerationOpen(open); }}>
      <DialogTrigger asChild><button type='button' className='authentication-secondary-link' disabled={action.pending}
        onClick={()=>{focusCodes.current=false;action.setError('');action.setNotice('');}}>{t('regenerate')}</button></DialogTrigger>
      <DialogContent className='authentication-dialog' overlayClassName='authentication-dialog-overlay'
        onCloseAutoFocus={event=>{
          if (!focusCodes.current) return;
          event.preventDefault();focusCodes.current=false;codeList.current?.focus({preventScroll:true});
        }}>
      <form method='post' className='authentication-form' noValidate onSubmit={(event)=>{
        event.preventDefault();
        const form = event.currentTarget;
        const password = controller.native ? readFormText(form,'currentPassword') : undefined;
        if (controller.native && !password) { action.setError('native.passwordRequired'); return; }
        void action.run(()=>controller.regenerateRecoveryCodes(password),()=>{
          form.reset();setCheckedVersion(null);focusCodes.current=true;setRegenerationOpen(false);codeList.current?.focus({preventScroll:true});
        },'regenerated');
      }}>
      <DialogTitle>{t('regenerate')}</DialogTitle><DialogDescription>{t('regenerateConfirm')}</DialogDescription>
      {controller.native && <CurrentPasswordField disabled={action.pending || controller.native.busy} />}
      {action.error && <p role='alert' className='authentication-error'><MessageText message={action.error} /></p>}
      <Actions>
        <DialogClose asChild><Button variant='secondary' disabled={action.pending}>{common('cancel')}</Button></DialogClose>
        <Button type='submit' disabled={action.pending}>{t(action.pending ? 'regenerating':'regenerate')}</Button>
      </Actions>
      </form>
      </DialogContent>
    </Dialog>
  </div>;
}

function PasskeySetupPanel() {
  const t = useTranslations('Page');
  const controller = useAuthenticationFlow();
  const action = useOnboardingAction();
  const navigate = useOnboardingNavigation();
  const availability = usePasskeyAvailability();
  const unavailable = availability === 'unsupported';
  const prioritizeContinue = unavailable || availability === 'no-platform';
  const skip = ()=>{
    if (controller.native) void action.run(()=>controller.native!.finish());
    else {controller.skipPasskey();navigate('setup-complete');}
  };
  return <form method='post' className='authentication-form' onSubmit={(event)=>{
    event.preventDefault();
    if (unavailable || availability === 'checking') return;
    const name=readFormText(event.currentTarget,'passkeyName').trim();
    void action.run(()=>controller.addPasskey(name));
  }} aria-busy={action.pending}>
    <p className='authentication-hint'>{t('deviceHint')}</p>
    {controller.progress.passkey === 'added' ? <>
      <p role='status' className='authentication-status' data-tone='success'>{t('added')}</p>
      <Messages error={action.error} notice={action.notice} />
      <Actions>{controller.native ? <Button type='button' disabled={action.pending} onClick={()=>void action.run(()=>controller.native!.finish())}>{t('continue')}<span aria-hidden='true'>→</span></Button>
        : <Button asChild><Link href='/setup-complete'>{t('continue')}<span aria-hidden='true'>→</span></Link></Button>}</Actions>
    </> : <>
      <PasskeyAvailabilityNotice availability={availability} />
      {!unavailable && <TextField name='passkeyName' label={t('nameLabel')} hint={t('nameHint')} maxLength={80} autoComplete='off' disabled={action.pending} />}
      <Messages error={action.error} notice={action.notice} />
      <div className='authentication-passkey-actions'>
        {prioritizeContinue && <Actions><Button type='button' disabled={action.pending} onClick={skip}>{t('skip')}<span aria-hidden='true'>→</span></Button></Actions>}
        {!unavailable && <Actions><Button type='submit' variant={prioritizeContinue ? 'secondary' : 'primary'} disabled={action.pending || availability === 'checking'}>
          {t(action.pending ? 'adding' : availability === 'no-platform' ? 'addOtherDevice' : 'add')}<span aria-hidden='true'>→</span>
        </Button></Actions>}
        {!prioritizeContinue && <Actions><Button type='button' variant='secondary' disabled={action.pending} onClick={skip}>{t('skip')}</Button></Actions>}
      </div>
    </>}
  </form>;
}

function SetupCompletionPanel() {
  const t = useTranslations('Page');
  const common = useTranslations('Common');
  const controller = useAuthenticationFlow();
  const [finished, setFinished] = useState(false);
  const action = useOnboardingAction('native.requestError');
  // Embedded hosts such as Staff invitations retain their explicit acceptance
  // action. Routed onboarding finishes automatically and never renders this.
  if (controller.native) return <div className='authentication-form' aria-busy={action.pending}>
    <Messages error={action.error} notice={action.notice} />
    <Actions><Button type='button' disabled={action.pending}
      onClick={()=>void action.run(()=>controller.native!.finish())}>{t('continue')}<span aria-hidden='true'>→</span></Button></Actions>
  </div>;
  return <div className='authentication-form'>
    <ul className='authentication-completion-list'>{['emailVerified','authenticatorConfirmed','recoveryCodesSaved',controller.progress.passkey === 'added' ? 'passkeyAdded':'passkeySkipped'].map((key)=><li key={key}><span aria-hidden='true'>✓</span>{t(key)}</li>)}</ul>
    <p className='authentication-hint'>{t('readyNotice')}</p>
    <Actions><Button onClick={()=>setFinished(true)} disabled={finished}>{t('continue')}<span aria-hidden='true'>→</span></Button></Actions>
    {finished && <p role='status' className='authentication-status'>{common('previewComplete')}</p>}
    <Link href='/' className='authentication-secondary-link'>{common('backHome')}</Link>
  </div>;
}

function SignInPanel({ preferPasskey = false, routedSignIn = false, preserveInvitation, emailDefault }: {
  preferPasskey?: boolean; routedSignIn?: boolean; preserveInvitation?: boolean; emailDefault?: string;
} = {}) {
  const t = useTranslations('Page');
  const controller = useAuthenticationFlow();
  const native = controller.native;
  const action = useOnboardingAction('native.requestError');
  const common = useTranslations('Common');
  const availability = usePasskeyAvailability();
  const [passkeyAttemptFailed, setPasskeyAttemptFailed] = useState(false);
  if (!native) return null;
  const prioritizePasskey = preferPasskey && availability !== 'unsupported';
  const preferNearbyDevice = availability === 'no-platform' || passkeyAttemptFailed;
  const passkeyDisabled = action.pending || native.busy || availability === 'checking';
  const passkeyAction = <>
    {availability !== 'no-platform' && <PasskeyAvailabilityNotice availability={availability} />}
    {availability !== 'unsupported' && <Actions>
      <Button variant={prioritizePasskey ? 'primary' : 'secondary'} disabled={passkeyDisabled}
        data-sign-in-method={passkeyAttemptFailed ? 'nearby-passkey' : 'passkey'}
        onClick={()=>void action.run(async () => {
          const result = await native.signInWithPasskey(preferNearbyDevice ? { preferNearbyDevice: true } : undefined);
          if (!result.ok) setPasskeyAttemptFailed(true);
          return result;
        })}>
        {t(passkeyAttemptFailed ? 'passkeyFromNearbyDevice' : 'passkey')}
      </Button>
    </Actions>}
  </>;
  const accountLinks = <>
    <Link href='/forgot-password' className='authentication-secondary-link'
      target={preserveInvitation ? '_blank' : undefined} rel={preserveInvitation ? 'noopener noreferrer' : undefined}>
      {t(preserveInvitation ? 'forgotPasswordNewTab' : 'forgotPassword')}
    </Link>
    <button type='button' className='authentication-secondary-link' disabled={action.pending || native.busy || native.reauthenticating}
      onClick={()=>native.navigate('registration')}>{t('createAccount')}</button>
  </>;
  return <div className='authentication-form'>
    {native.emailVerification === 'verified' && <p className='authentication-status' data-tone='success' role='status'>{common('native.emailVerified')}</p>}
    {preferPasskey && <><Messages error={action.error} notice={action.notice} />{passkeyAction}</>}
    <form method='post' className='authentication-form' noValidate aria-busy={action.pending} onSubmit={(event)=>{
      event.preventDefault();
      const form = event.currentTarget;
      const email = readFormText(form,'email').trim();
      const password = readFormText(form,'currentPassword');
      if (!email || !password) { action.setError('native.invalidCredentials'); return; }
      void action.run(()=>native.signIn(email,password),()=>form.reset());
    }}>
      <TextField name='email' label={t('emailLabel')} type='email' defaultValue={controller.progress.email || emailDefault}
        autoComplete='email' autoCapitalize='none' spellCheck={false} required maxLength={254}
        disabled={action.pending || native.busy} />
      <CurrentPasswordField signIn disabled={action.pending || native.busy} />
      {!preferPasskey && <Messages error={action.error} notice={action.notice} />}
      <Actions><Button type='submit' variant={prioritizePasskey ? 'secondary' : 'primary'}
        disabled={action.pending || native.busy}>{t(action.pending ? 'pending' : 'submit')}</Button></Actions>
    </form>
    {!preferPasskey && passkeyAction}
    {routedSignIn ? <div className='authentication-sign-in-links'>
      {accountLinks}
      <Link href={signInHelpPath} prefetch={false} className='authentication-secondary-link'>{t('getHelpSigningIn')}</Link>
    </div> : accountLinks}
  </div>;
}

export function SavedSignInMethodsLink() {
  const t = useTranslations('Common.recovery');
  return <Link href={signInHelpPath} prefetch={false} className='authentication-secondary-link'
    target='_blank' rel='noopener noreferrer' referrerPolicy='no-referrer'>{t('findSavedMethods')}</Link>;
}

function SignInChallengePanel({ allowRecoveryCode = true, recoveryHelp, onLostAuthenticator }: {
  allowRecoveryCode?: boolean;
  recoveryHelp?: ReactNode;
  onLostAuthenticator?: () => void;
}) {
  const t = useTranslations('Page');
  const common = useTranslations('Common');
  const controller = useAuthenticationFlow();
  const native = controller.native;
  const action = useOnboardingAction('native.requestError');
  const [method, setMethod] = useState<'totp' | 'recovery-code'>('totp');
  const recoveryGuidanceId = useId();
  const retryGuidanceId = useId();
  const restartButton = useRef<HTMLButtonElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const [now, setNow] = useState(Date.now);
  const showRecoveryGuidance = method === 'recovery-code';
  const challengeEnded = native?.challengePending === false;
  const retryAvailableAt = native?.challengeRetryAvailableAt ?? 0;
  const retrySeconds = Math.max(0, Math.ceil((retryAvailableAt - now) / 1000));
  const coolingDown = !challengeEnded && retrySeconds > 0;
  useEffect(() => {
    if (challengeEnded || retryAvailableAt <= Date.now()) return;
    const firstTick = window.setTimeout(() => setNow(Date.now()), 0);
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= retryAvailableAt) window.clearInterval(timer);
    }, 1000);
    return () => { window.clearTimeout(firstTick); window.clearInterval(timer); };
  }, [retryAvailableAt, challengeEnded]);
  useEffect(() => {
    if (action.pending || native?.busy) return;
    if (challengeEnded) restartButton.current?.focus({ preventScroll: true });
    else if (action.error === 'native.codeInvalid') codeInput.current?.focus({ preventScroll: true });
  }, [challengeEnded, action.error, action.pending, native?.busy]);
  if (!native) return null;
  if (challengeEnded) return <div className='authentication-form'>
    <Messages error={action.error || 'native.signInAttemptUnavailable'} notice='' />
    <Actions><Button ref={restartButton} type='button' disabled={action.pending || native.busy} onClick={() => native.navigate('sign-in')}>
      {t('restartSignIn')}
    </Button></Actions>
  </div>;
  const authenticatorAccountEmail = controller.progress.email.trim();
  const authenticatorCodeHint = authenticatorAccountEmail
    ? t('codeHintWithEmail', { email: authenticatorAccountEmail })
    : t('codeHint');
  const codeError = action.error === 'native.codeInvalid' ? common(action.error) : undefined;
  const formError = codeError || (retryAvailableAt > 0 && action.error === 'native.rateLimited') ? '' : action.error;
  return <form method='post' className='authentication-form' noValidate aria-busy={action.pending} onSubmit={(event)=>{
    event.preventDefault();
    if (coolingDown || action.pending || native.busy) return;
    const form = event.currentTarget;
    const code = readFormText(form,'signInCode').trim();
    if (!code || (method === 'totp' && !/^\d{6}$/.test(code))) { action.setError('native.codeInvalid'); return; }
    void action.run(()=>native.verifyChallenge(code,method),()=>form.reset());
  }}>
    {showRecoveryGuidance && <p id={recoveryGuidanceId} className='authentication-hint' data-recovery-code-guidance=''>
      {t('restrictedRecoveryHint')}
    </p>}
    {method === 'totp'
      ? <VerificationCodeField ref={codeInput} key='totp' name='signInCode' label={t('codeLabel')} hint={authenticatorCodeHint}
          aria-describedby={coolingDown ? retryGuidanceId : undefined} error={codeError}
          required disabled={action.pending || native.busy || coolingDown} />
      : <TextField ref={codeInput} key='recovery-code' name='signInCode' label={t('recoveryLabel')} hint={t('recoveryHint')}
          autoComplete='off' autoCapitalize='none' spellCheck={false} maxLength={128}
          aria-describedby={[showRecoveryGuidance ? recoveryGuidanceId : undefined, coolingDown ? retryGuidanceId : undefined].filter(Boolean).join(' ') || undefined}
          error={codeError} required disabled={action.pending || native.busy || coolingDown} />}
    <>
      {coolingDown && <p id={retryGuidanceId} className='authentication-status' data-tone='info' role='status'>{t('retryHint')}</p>}
      <Messages error={formError} notice={action.notice} />
    </>
    <Actions><Button type='submit' disabled={action.pending || native.busy || coolingDown}>
      {coolingDown ? t('retryCountdown', { seconds: retrySeconds }) : t(action.pending ? 'pending' : showRecoveryGuidance ? 'verifyRecoveryCode' : 'submit')}
    </Button></Actions>
    {allowRecoveryCode && <button type='button' className='authentication-secondary-link' disabled={action.pending || native.busy || coolingDown}
      onClick={()=>{setMethod(method === 'totp' ? 'recovery-code' : 'totp');action.setError('');}}>
      {t(method === 'totp' ? 'useRecovery' : 'useAuthenticator')}
    </button>}
    {allowRecoveryCode && onLostAuthenticator && authenticatorAccountEmail && <button type='button'
      className='authentication-secondary-link' disabled={action.pending || native.busy || coolingDown}
      onClick={onLostAuthenticator}>{t('lostBoth')}</button>}
    <div className='authentication-sign-in-links'>
      <button type='button' className='authentication-secondary-link' disabled={action.pending || native.busy}
        onClick={()=>native.navigate('sign-in')}>{t('backToSignIn')}</button>
      {allowRecoveryCode && <SavedSignInMethodsLink />}
    </div>
    {showRecoveryGuidance && recoveryHelp}
  </form>;
}

const panels = {
  registration:RegistrationForm, 'email-verification':EmailVerificationPanel,
  'authenticator-setup':AuthenticatorSetupPanel, 'recovery-codes':RecoveryCodesPanel,
  'passkey-setup':PasskeySetupPanel, 'setup-complete':SetupCompletionPanel,
  'sign-in':SignInPanel, challenge:SignInChallengePanel,
};

export function OnboardingScreenContent({ screen, presentation = 'page', allowRecoveryCode = true, recoveryHelp, routedSignIn, preserveInvitation, emailDefault, onLostAuthenticator }: {
  screen: AuthenticationScreen;
  presentation?: 'page' | 'dialog';
  allowRecoveryCode?: boolean;
  recoveryHelp?: ReactNode;
  routedSignIn?: boolean;
  preserveInvitation?: boolean;
  emailDefault?: string;
  onLostAuthenticator?: () => void;
}) {
  const t = useTranslations('Page');
  const common = useTranslations('Common');
  const controller = useAuthenticationFlow();
  const Panel = panels[screen];
  const native = controller.native;
  const compactSignIn = presentation === 'dialog' && screen === 'sign-in';
  const verificationPending = screen === 'email-verification' && native?.emailVerification === 'verified-pending-status';
  const nativeAccount = native?.status.state === 'authenticated' ? native.status : undefined;
  const nativeScreenAllowed = ['registration','email-verification','sign-in','challenge'].includes(screen)
    || (nativeAccount?.account.emailVerified === true && (
      screen === 'authenticator-setup'
      || (screen === 'recovery-codes' && nativeAccount.authenticator === 'verified')
      || (screen === 'passkey-setup' && nativeAccount.authenticator === 'verified'
        && Boolean(nativeAccount.recoveryCodesVersion)
        && nativeAccount.recoveryCodesVersion === nativeAccount.recoveryCodesAcknowledgedVersion)
      || (screen === 'setup-complete' && nativeAccount.setupComplete)
    ));
  const screenAllowed = native ? nativeScreenAllowed
    : screen in onboardingRoutes && canOpenAccountSetupScreen(screen as AccountSetupScreen,controller.progress);
  const setupScreens: readonly AccountSetupScreen[] = native
    ? onboardingScreens.filter(value => value !== 'setup-complete') : onboardingScreens;
  return <>
    {setupScreens.includes(screen as AccountSetupScreen) && <p className='authentication-step'>{common('step',{current:setupScreens.indexOf(screen as AccountSetupScreen)+1,total:setupScreens.length})}</p>}
    <h1 tabIndex={-1} className={compactSignIn ? 'sr-only' : 'authentication-heading'}>{t(verificationPending ? 'verifiedHeading' : 'heading')}</h1>
    {!compactSignIn && !verificationPending && <p className='authentication-description'>{t('description')}</p>}
    {screenAllowed ? screen === 'sign-in' ? <SignInPanel preferPasskey={compactSignIn} routedSignIn={!compactSignIn && routedSignIn}
      preserveInvitation={preserveInvitation} emailDefault={emailDefault} /> : screen === 'challenge'
      ? <SignInChallengePanel allowRecoveryCode={allowRecoveryCode} recoveryHelp={recoveryHelp} onLostAuthenticator={onLostAuthenticator} />
      : screen === 'registration' ? <RegistrationForm emailDefault={emailDefault} /> : <Panel /> : <div className='authentication-form'>
      <p role='status' className='authentication-status'>{common(native ? 'native.signInRequired' : 'resetNotice')}</p>
      <Actions>{native ? <Button onClick={()=>native.navigate('sign-in')}>{common('native.continueToSignIn')}</Button>
        : <Button asChild><Link href='/register'>{common('start')}</Link></Button>}</Actions>
    </div>}
  </>;
}
