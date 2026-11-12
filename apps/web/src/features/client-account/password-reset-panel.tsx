'use client';

import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/controls/button';
import type { Locale } from '@/localization/routing';
import { createPasswordResetClient } from '../authentication/authentication-client';
import { passwordResetFailure, passwordResetRoutes } from '../authentication/password-reset-state';
import type { ClientAccountLabels } from './labels';

type RequestState = 'editing' | 'pending' | 'requested' | 'rateLimited' | 'requestError' | 'requestUnconfirmed';

export function PasswordResetPanel({ email, origin, locale, disclosureLabel, labels }: {
  email: string;
  origin: string;
  locale: Locale;
  disclosureLabel: string;
  labels: ClientAccountLabels['passwordReset'];
}) {
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const inFlight = useRef<symbol | null>(null);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<RequestState>('editing');
  const [retryAt, setRetryAt] = useState(0);
  const client = useMemo(() => createPasswordResetClient(origin), [origin]);

  useEffect(() => () => { inFlight.current = null; }, []);
  useEffect(() => {
    if (!retryAt) return;
    const timeout = setTimeout(() => setRetryAt(0), Math.max(0, retryAt - Date.now()));
    return () => clearTimeout(timeout);
  }, [retryAt]);
  useEffect(() => {
    if (open && state === 'requested') closeButton.current?.focus();
  }, [open, state]);

  function close() {
    setOpen(false);
    if (state === 'requested') setState('editing');
    trigger.current?.focus();
  }

  async function requestReset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!open || inFlight.current || state === 'requested' || retryAt > Date.now()) return;
    const attempt = Symbol();
    inFlight.current = attempt;
    setState('pending');
    try {
      const redirectTo = `${origin}/${locale}${passwordResetRoutes['reset-password']}`;
      const result = await client.requestPasswordReset({ email, redirectTo }, locale);
      if (inFlight.current !== attempt) return;
      if (!result.error) {
        setState('requested');
        return;
      }
      const failure = passwordResetFailure(result, 'request');
      if (failure === 'rateLimited' && result.retryAfterSeconds && result.retryAfterSeconds > 0) {
        setRetryAt(Date.now() + Math.min(result.retryAfterSeconds, 86_400) * 1_000);
      }
      setState(failure === 'rateLimited' || failure === 'requestError' ? failure : 'requestUnconfirmed');
    } catch {
      if (inFlight.current === attempt) setState('requestUnconfirmed');
    } finally {
      if (inFlight.current === attempt) inFlight.current = null;
    }
  }

  const pending = state === 'pending';
  const requested = state === 'requested';
  return <>
    <Button ref={trigger} type='button' variant='secondary' aria-expanded={open} aria-controls={panelId}
      onClick={() => open ? close() : setOpen(true)}>{disclosureLabel}</Button>
    <div id={panelId} className='account-security-task' hidden={!open}>
      {open && <form className='grid gap-3' aria-busy={pending} onSubmit={requestReset}>
        <dl>
          <dt className='text-sm text-muted-foreground'>{labels.emailLabel}</dt>
          <dd className='wrap-anywhere'><bdi>{email}</bdi></dd>
        </dl>
        {requested ? <p role='status'>{labels.requested}</p> : <p>{labels.description}</p>}
        {(state === 'rateLimited' || state === 'requestError' || state === 'requestUnconfirmed')
          && <p role='alert'>{labels[state]}</p>}
        <div className='account-settings-actions'>
          {!requested && <Button type='submit' disabled={pending || Boolean(retryAt)}>
            {pending ? labels.pending : labels.submit}
          </Button>}
          <Button ref={closeButton} type='button' variant='secondary' onClick={close}>
            {pending || requested ? labels.close : labels.cancel}
          </Button>
        </div>
      </form>}
    </div>
  </>;
}
