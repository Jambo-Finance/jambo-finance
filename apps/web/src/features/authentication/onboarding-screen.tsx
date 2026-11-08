'use client';

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/controls/button';
import { PasswordField } from '@/components/controls/password-field';
import { TextField } from '@/components/controls/text-field';
import { VerificationCodeField } from '@/components/controls/verification-code-field';
import { Link, useRouter } from '@/localization/navigation';
import { useOnboarding, type OnboardingResult } from './onboarding-context';
import { canOpenOnboardingScreen, onboardingScreens, validateRegistration, type OnboardingScreen, type RegistrationValues } from './onboarding-state';

function useOnboardingAction(fallback = 'requestError') {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const inFlight = useRef(false);
  const lifecycle = useRef(0);
  useEffect(()=>()=>{lifecycle.current++;},[]);
  async function run(work:()=>Promise<OnboardingResult>, onSuccess?:()=>void, successMessage = '') {
    if (inFlight.current) return false;
    const started = lifecycle.current;
    const isCurrent = ()=>lifecycle.current === started;
    inFlight.current = true; setPending(true); setError(''); setNotice('');
    try {
      const result = await work();
      if (!isCurrent()) return false;
      if (!result.ok) { setError(result.message); return false; }
      setNotice(successMessage); onSuccess?.(); return true;
    } catch { if (isCurrent()) setError(fallback); return false; }
    finally { if (isCurrent()) {inFlight.current = false; setPending(false);} }
  }
  return { pending, error, notice, setError, setNotice, run };
}

function Messages({ error, notice }: { error:string; notice:string }) {
  const t = useTranslations('Page');
  return <>
    {error && <p className={error === 'validationError' ? 'sr-only':'authentication-status'} data-tone='error' role='alert'>{t(error)}</p>}
    {notice && <p className='authentication-status' data-tone='success' role='status'>{t(notice)}</p>}
  </>;
}
function Actions({ children }: { children:ReactNode }) { return <div className='authentication-actions'>{children}</div>; }
function FormText(form:HTMLFormElement, name:string) { return String(new FormData(form).get(name) ?? ''); }

function RegistrationForm() {
  const t = useTranslations('Page');
  const common = useTranslations('Common');
  const controller = useOnboarding();
  const action = useOnboardingAction();
  const router = useRouter();
  const [errors, setErrors] = useState<Partial<Record<keyof RegistrationValues,string>>>({});
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = { name:FormText(form,'name'), email:FormText(form,'email'), password:FormText(form,'password'), confirmPassword:FormText(form,'confirmPassword') };
    const nextErrors = validateRegistration(values); setErrors(nextErrors);
    if (Object.keys(nextErrors).length) {
      action.setError('validationError');
      const field = form.elements.namedItem(Object.keys(nextErrors)[0]);
      if (field instanceof HTMLElement) field.focus();
      return;
    }
    await action.run(()=>controller.register(values), ()=>{form.reset();router.push('/verify-email');});
  }
  return <form method='post' className='authentication-form' noValidate onSubmit={submit} aria-busy={action.pending}>
    <div className='authentication-fields'>
    <TextField name='name' label={t('nameLabel')} autoComplete='name' required maxLength={200} disabled={action.pending} error={errors.name && t(errors.name)} />
    <TextField name='email' label={t('emailLabel')} hint={t('emailHint')} type='email' autoComplete='email' autoCapitalize='none' spellCheck={false} required maxLength={254} disabled={action.pending} error={errors.email && t(errors.email)} />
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
    <p className='authentication-footer'>{t('signInPrompt')} <button type='button' className='authentication-secondary-link' disabled title={common('signInNext')}>{t('signInLink')}</button></p>
  </form>;
}

function EmailVerificationPanel() {
  const t = useTranslations('Page');
  const controller = useOnboarding();
  const action = useOnboardingAction('sendError');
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
  const controller = useOnboarding();
  const router = useRouter();
  const action = useOnboardingAction();
  const [manual, setManual] = useState(false);
  const [codeError, setCodeError] = useState('');
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const code = FormText(form,'authenticatorCode').replace(/\s/g,'');
    if (!/^\d{6}$/.test(code)) {
      setCodeError('codeInvalid');
      const input = form.elements.namedItem('authenticatorCode'); if (input instanceof HTMLElement) input.focus();
      return;
    }
    setCodeError('');
    await action.run(()=>controller.verifyAuthenticator(code),()=>{form.reset();router.push('/recovery-codes');});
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
  const controller = useOnboarding();
  const router = useRouter();
  const action = useOnboardingAction();
  const [checkedVersion, setCheckedVersion] = useState<string|null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const codeList = useRef<HTMLUListElement>(null);
  const acknowledged = checkedVersion === controller.progress.recoveryVersion;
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
    <ul ref={codeList} tabIndex={-1} className='authentication-code-list' aria-label={t('codesLabel')}>{controller.recoveryCodes.map((code)=><li key={code}><code className='authentication-code'>{code}</code></li>)}</ul>
    <Actions>
      <Button variant='secondary' disabled={action.pending} onClick={()=>void action.run(copyCodes,undefined,'copied')}>{t('copy')}</Button>
      <Button variant='secondary' disabled={action.pending} onClick={()=>void action.run(downloadCodes,undefined,'downloaded')}>{t('download')}</Button>
    </Actions>
    <Messages error={action.error} notice={action.notice} />
    <form method='post' className='authentication-form' noValidate onSubmit={(event)=>{
      event.preventDefault();
      if (!acknowledged) { action.setError('acknowledgementRequired'); return; }
      const version = controller.progress.recoveryVersion;
      void action.run(()=>controller.acknowledgeRecoveryCodes(version),()=>router.push('/setup-passkey'));
    }}>
      <label className='authentication-checkbox'><input type='checkbox' checked={acknowledged} disabled={action.pending}
        onChange={(event)=>{setCheckedVersion(event.target.checked ? controller.progress.recoveryVersion:null);action.setError('');}} />{t('acknowledge')}</label>
      <Actions><Button type='submit' disabled={action.pending}>{t(action.pending ? 'pending':'continue')}<span aria-hidden='true'>→</span></Button></Actions>
    </form>
    <button type='button' className='authentication-secondary-link' disabled={action.pending} onClick={()=>{action.setError('');action.setNotice('');dialog.current?.showModal();}}>{t('regenerate')}</button>
    <dialog ref={dialog} className='authentication-dialog' aria-labelledby='regenerate-title' aria-describedby='regenerate-description'>
      <h2 id='regenerate-title'>{t('regenerate')}</h2><p id='regenerate-description'>{t('regenerateConfirm')}</p>
      {action.error && <p role='alert' className='authentication-error'>{t(action.error)}</p>}
      <Actions>
        <Button variant='secondary' disabled={action.pending} onClick={()=>dialog.current?.close()}>{common('cancel')}</Button>
        <Button disabled={action.pending} onClick={()=>void action.run(()=>controller.regenerateRecoveryCodes(),()=>{setCheckedVersion(null);dialog.current?.close();codeList.current?.focus({preventScroll:true});},'regenerated')}>{t(action.pending ? 'regenerating':'regenerate')}</Button>
      </Actions>
    </dialog>
  </div>;
}

function PasskeySetupPanel() {
  const t = useTranslations('Page');
  const controller = useOnboarding();
  const action = useOnboardingAction();
  const router = useRouter();
  return <form method='post' className='authentication-form' onSubmit={(event)=>{
    event.preventDefault(); const name=FormText(event.currentTarget,'passkeyName').trim();
    void action.run(()=>controller.addPasskey(name));
  }} aria-busy={action.pending}>
    <p className='authentication-hint'>{t('deviceHint')}</p>
    {controller.progress.passkey === 'added' ? <>
      <p role='status' className='authentication-status' data-tone='success'>{t('added')}</p>
      <Actions><Button asChild><Link href='/setup-complete'>{t('continue')}<span aria-hidden='true'>→</span></Link></Button></Actions>
    </> : <>
      <TextField name='passkeyName' label={t('nameLabel')} hint={t('nameHint')} maxLength={80} autoComplete='off' disabled={action.pending} />
      <Messages error={action.error} notice={action.notice} />
      <Actions><Button type='submit' disabled={action.pending}>{t(action.pending ? 'adding':'add')}<span aria-hidden='true'>→</span></Button></Actions>
      <button type='button' className='authentication-secondary-link' disabled={action.pending} onClick={()=>{controller.skipPasskey();router.push('/setup-complete');}}>{t('skip')}</button>
    </>}
  </form>;
}

function SetupCompletePanel() {
  const t = useTranslations('Page');
  const common = useTranslations('Common');
  const controller = useOnboarding();
  const [finished, setFinished] = useState(false);
  return <div className='authentication-form'>
    <ul className='authentication-completion-list'>{['emailVerified','authenticatorConfirmed','recoveryCodesSaved',controller.progress.passkey === 'added' ? 'passkeyAdded':'passkeySkipped'].map((key)=><li key={key}><span aria-hidden='true'>✓</span>{t(key)}</li>)}</ul>
    <p className='authentication-hint'>{t('readyNotice')}</p>
    <Actions><Button onClick={()=>setFinished(true)} disabled={finished}>{t('continue')}<span aria-hidden='true'>→</span></Button></Actions>
    {finished && <p role='status' className='authentication-status'>{common('previewComplete')}</p>}
    <Link href='/' className='authentication-secondary-link'>{common('backHome')}</Link>
  </div>;
}

const panels = {
  registration:RegistrationForm, 'email-verification':EmailVerificationPanel,
  'authenticator-setup':AuthenticatorSetupPanel, 'recovery-codes':RecoveryCodesPanel,
  'passkey-setup':PasskeySetupPanel, 'setup-complete':SetupCompletePanel,
};

export function OnboardingScreenContent({ screen }: { screen:OnboardingScreen }) {
  const t = useTranslations('Page');
  const common = useTranslations('Common');
  const controller = useOnboarding();
  const Panel = panels[screen];
  return <>
    <p className='authentication-step'>{common('step',{current:onboardingScreens.indexOf(screen)+1,total:onboardingScreens.length})}</p>
    <h1 tabIndex={-1} className='authentication-heading'>{t('heading')}</h1>
    <p className='authentication-description'>{t('description')}</p>
    {canOpenOnboardingScreen(screen,controller.progress) ? <Panel /> : <div className='authentication-form'>
      <p role='status' className='authentication-status'>{common('resetNotice')}</p>
      <Actions><Button asChild><Link href='/register'>{common('start')}</Link></Button></Actions>
    </div>}
  </>;
}
