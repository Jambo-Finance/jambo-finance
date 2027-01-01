'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { NextIntlClientProvider, useTranslations, type AbstractIntlMessages } from 'next-intl';
import { Button } from '@/components/controls/button';
import { PasswordField } from '@/components/controls/password-field';
import { TextField } from '@/components/controls/text-field';
import { Link } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { createPasswordResetClient } from './authentication-client';
import { passwordResetFailure, validPasswordResetEmail, validateResetPassword,
  type PasswordResetFailure, type PasswordResetPage, type PasswordResetValidation } from './password-reset-state';

type PasswordResetContentProps = {
  page: PasswordResetPage;
  origin: string;
  locale: Locale;
  token?: string | null;
  messages: { page: AbstractIntlMessages; common: AbstractIntlMessages };
};

function PasswordResetForm({ page, origin, locale, token = null }: Omit<PasswordResetContentProps, 'messages'>) {
  const t = useTranslations('Page');
  const common = useTranslations('Common');
  const client = useMemo(() => createPasswordResetClient(origin), [origin]);
  const [state, setState] = useState<'editing' | 'requested' | 'complete' | 'invalid' | 'uncertain'>(
    page === 'reset-password' && !token ? 'invalid' : 'editing',
  );
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<PasswordResetFailure | ''>('');
  const [emailInvalid, setEmailInvalid] = useState(false);
  const [passwordErrors, setPasswordErrors] = useState<PasswordResetValidation>({});
  const [retryAt, setRetryAt] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const inFlight = useRef(false);
  const lifecycle = useRef(0);
  useEffect(() => () => { lifecycle.current++; }, []);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [state]);
  useEffect(() => {
    if (!retryAt) return;
    const timer = setTimeout(() => setRetryAt(0), Math.max(0, retryAt - Date.now()));
    return () => clearTimeout(timer);
  }, [retryAt]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || retryAt) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const email = String(data.get('email') ?? '').trim();
    const password = String(data.get('newPassword') ?? '');
    const confirmation = String(data.get('confirmPassword') ?? '');
    setFailure('');
    if (page === 'forgot-password') {
      const invalid = !validPasswordResetEmail(email);
      setEmailInvalid(invalid);
      if (invalid) { (form.elements.namedItem('email') as HTMLElement | null)?.focus(); return; }
    } else {
      const errors = validateResetPassword(password, confirmation);
      setPasswordErrors(errors);
      if (Object.keys(errors).length) {
        (form.elements.namedItem(errors.password ? 'newPassword' : 'confirmPassword') as HTMLElement | null)?.focus();
        return;
      }
      if (!token) { setState('invalid'); return; }
    }

    const started = lifecycle.current;
    const current = () => lifecycle.current === started;
    inFlight.current = true;
    setPending(true);
    try {
      const result = page === 'forgot-password'
        ? await client.requestPasswordReset({ email, redirectTo: `${origin}/${locale}/reset-password` }, locale)
        : await client.resetPassword({ newPassword: password, token: token! }, locale);
      if (!current()) return;
      if (!result.error) {
        form.reset();
        setState(page === 'forgot-password' ? 'requested' : 'complete');
        return;
      }
      const message = passwordResetFailure(result, page === 'forgot-password' ? 'request' : 'reset');
      setFailure(message);
      if (message === 'rateLimited') {
        const seconds = result.retryAfterSeconds;
        // Display throttling is a convenience; only the server grants another attempt.
        if (seconds !== undefined && seconds > 0) setRetryAt(Date.now() + Math.min(seconds, 86_400) * 1_000);
      } else if (message === 'invalidLink') {
        form.reset(); setState('invalid');
      } else if (message === 'resetUnconfirmed') {
        form.reset(); setState('uncertain');
      } else if (message === 'passwordTooShort' || message === 'passwordTooLong') {
        setPasswordErrors({ password: message });
        (form.elements.namedItem('newPassword') as HTMLElement | null)?.focus();
      }
    } catch {
      if (current()) {
        setFailure(page === 'forgot-password' ? 'requestUnconfirmed' : 'resetUnconfirmed');
        if (page === 'reset-password') { form.reset(); setState('uncertain'); }
      }
    } finally {
      if (current()) { inFlight.current = false; setPending(false); }
    }
  }

  const headingKey = state === 'requested' ? 'receiptHeading' : state === 'complete' ? 'completedHeading'
    : state === 'invalid' ? 'invalidHeading' : 'heading';
  const signIn = <Link href='/sign-in'>{t('backSignIn')}</Link>;
  const lostAuthenticator = page === 'forgot-password' && <details className='authentication-reset-help'>
    <summary>{t('lostAuthenticator')}</summary>
    <p>{t('resetFirst')}</p>
  </details>;
  return <>
    <h1 ref={heading} tabIndex={-1} className='authentication-heading'>{t(headingKey)}</h1>
    {state === 'requested' ? <div className='authentication-form authentication-sign-in-help'>
      <p role='status' className='authentication-description'>{t('receipt')}</p>
      {lostAuthenticator}
      <div className='authentication-actions'><Button asChild>{signIn}</Button>
        <Button type='button' variant='secondary' onClick={() => { setState('editing'); setFailure(''); }}>{t('requestAnother')}</Button></div>
    </div> : state === 'complete' ? <div className='authentication-form authentication-sign-in-help'>
      <p role='status' className='authentication-description'>{t('completed')}</p>
      <div className='authentication-actions'><Button asChild>{signIn}</Button></div>
      <section className='authentication-reset-help' aria-labelledby='reset-review-heading'>
        <h2 id='reset-review-heading'>{t('lostAuthenticator')}</h2>
        <p>{t('review')}</p>
        <Link href='/support' prefetch={false} replace className='authentication-secondary-link'>
          {t('openSupport')}
        </Link>
      </section>
    </div> : state === 'invalid' || state === 'uncertain' ? <div className='authentication-form'>
      <p role='alert' className='authentication-status' data-tone='error'>{t(state === 'invalid' ? 'invalidLink' : 'resetUnconfirmed')}</p>
      <div className='authentication-actions'><Button asChild><Link href='/forgot-password'>{t('requestAnother')}</Link></Button>
        <Button asChild variant='secondary'>{signIn}</Button></div>
    </div> : <>
      <p className='authentication-description'>{t('description')}</p>
      <form method='post' noValidate className='authentication-form' onSubmit={submit} aria-busy={pending}>
        {page === 'forgot-password'
          ? <TextField name='email' type='email' label={t('emailLabel')} hint={t('emailHint')}
              error={emailInvalid ? t('emailInvalid') : undefined} autoComplete='email' autoCapitalize='none'
              spellCheck={false} maxLength={254} required disabled={pending} />
          : <div className='authentication-fields'>
              <PasswordField name='newPassword' label={t('passwordLabel')} hint={t('passwordHint')}
                showPasswordLabel={common('native.showPassword')} hidePasswordLabel={common('native.hidePassword')}
                showPasswordText={common('native.show')} hidePasswordText={common('native.hide')}
                error={passwordErrors.password ? t(passwordErrors.password) : undefined}
                autoComplete='new-password' maxLength={128} required disabled={pending} />
              <PasswordField name='confirmPassword' label={t('confirmationLabel')}
                showPasswordLabel={common('native.showPassword')} hidePasswordLabel={common('native.hidePassword')}
                showPasswordText={common('native.show')} hidePasswordText={common('native.hide')}
                error={passwordErrors.confirmation ? t(passwordErrors.confirmation) : undefined}
                autoComplete='new-password' maxLength={128} required disabled={pending} />
            </div>}
        {failure && !['passwordTooShort', 'passwordTooLong'].includes(failure)
          && <p role='alert' className='authentication-status' data-tone='error'>{t(failure)}</p>}
        <div className='authentication-actions'><Button type='submit' disabled={pending || Boolean(retryAt)}>{t(pending ? 'pending' : 'submit')}</Button></div>
        {lostAuthenticator}
        <div className='authentication-actions'><Link href='/sign-in' className='authentication-secondary-link'>{t('backSignIn')}</Link></div>
      </form>
    </>}
  </>;
}

export function PasswordResetContent({ messages, ...props }: PasswordResetContentProps) {
  // A new link, origin or language discards the old form and late request results.
  // The token stays in this transient page boundary; no account-setup store is used.
  const identity = JSON.stringify([props.origin, props.locale, props.page, props.token ?? null]);
  return <NextIntlClientProvider locale={props.locale} timeZone='UTC' messages={{ Page: messages.page, Common: messages.common }}>
    <PasswordResetForm key={identity} {...props} />
  </NextIntlClientProvider>;
}
