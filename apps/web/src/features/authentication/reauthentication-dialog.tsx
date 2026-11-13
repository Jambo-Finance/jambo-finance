'use client';

import { useEffect, useRef, useState } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { Button } from '@/components/controls/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/controls/dialog';
import { Link } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { AuthenticationFlowProvider } from './flow-provider';
import { AuthenticationContent } from './authentication-flow';
import { useAuthenticationFlow } from './flow-context';
import type { AccountSetupStatus } from './contracts';
import type { AuthenticationMessages } from './messages';
import { reauthenticationProof, type ReauthenticationResult } from './reauthentication-state';
import './reauthentication-dialog.css';

function SignInContent({ locale, messages }: { locale: Locale; messages: AuthenticationMessages }) {
  const native = useAuthenticationFlow().native;
  const labels = messages.reauthentication;
  if (native?.status.state === 'authenticated' && !native.reauthenticating && !native.busy && !native.loading) {
    if (native.status.session.factorMethod === 'recovery-code') return <p role='alert'>{labels.recoveryRestricted}</p>;
    if (!native.status.setupComplete) return <p role='alert'>{labels.setupRequired}</p>;
  }
  return <AuthenticationContent locale={locale} messages={messages} presentation='dialog' />;
}

/** A full native sign-in, never in-place TOTP verification or an automatic
 * WebAuthn prompt. The host keeps private children unmounted until re-admitted. */
export function ReauthenticationDialog({ open, intentKey, origin, locale, messages, fullSignInHref, onClose, onExit, onAuthenticated }: {
  open: boolean; intentKey: number; origin: string; locale: Locale; messages: AuthenticationMessages; fullSignInHref: string;
  onClose(): void; onExit(): void;
  onAuthenticated(status: AccountSetupStatus): Promise<ReauthenticationResult>;
}) {
  const labels = messages.reauthentication;
  const [phase, setPhase] = useState<'sign-in' | 'checking' | 'unavailable' | 'forbidden'>('sign-in');
  const mounted = useRef(false), attempt = useRef(0), receipt = useRef<AccountSetupStatus | null>(null);
  // The host keys this component by intentKey. Reopen mounts new native/state
  // instances; Close cancels only the current completion's ability to publish.
  useEffect(() => { mounted.current = open;
    return () => { mounted.current = false; }; }, [open]);
  useEffect(() => {
    if (!open) return;
    const visibility = () => { if (document.visibilityState !== 'visible') onClose(); };
    document.addEventListener('visibilitychange', visibility);
    visibility();
    return () => document.removeEventListener('visibilitychange', visibility);
  }, [open, onClose]);
  async function confirm(status: AccountSetupStatus) {
    if (!mounted.current || !reauthenticationProof(status)) return;
    const current = ++attempt.current; receipt.current = status; setPhase('checking');
    let result: ReauthenticationResult;
    try { result = await onAuthenticated(status); }
    catch { result = 'unavailable'; }
    if (!mounted.current || current !== attempt.current) return;
    if (result === 'forbidden') setPhase('forbidden');
    else if (result !== 'resumed' && result !== 'account-changed' && result !== 'dashboard') setPhase('unavailable');
  }
  return <Dialog open={open} onOpenChange={value => { if (!value) onClose(); }}>
      <DialogContent className='reauthentication-dialog' overlayClassName='reauthentication-overlay' dismissOnInteractOutside
        onCloseAutoFocus={event => event.preventDefault()}>
        <div className='reauthentication-heading'><DialogTitle>{labels.title}</DialogTitle>
          <DialogClose asChild><Button variant='secondary' className='reauthentication-compact-close' aria-label={labels.close}>
            <svg viewBox='0 0 24 24' aria-hidden='true' focusable='false'><path d='m6 6 12 12M18 6 6 18' /></svg>
          </Button></DialogClose>
        </div><DialogDescription>{labels.description}</DialogDescription>
        <div className='reauthentication-body'>{open && (phase === 'checking' ? <p role='status'>{labels.checking}</p>
          : phase === 'unavailable' || phase === 'forbidden' ? <div>
            <p role='alert'>{phase === 'forbidden' ? labels.accessDenied : labels.unavailable}</p>
            {phase === 'unavailable' && <Button onClick={() => { if (receipt.current) void confirm(receipt.current); }}>{labels.retry}</Button>}
          </div> : <AuthenticationFlowProvider key={intentKey} origin={origin} locale={locale} initialScreen='sign-in'
            reauthenticationKey={intentKey} onComplete={status => { void confirm(status); }}>
            <NextIntlClientProvider locale={locale} timeZone='UTC' messages={{ Common: messages.common }}>
              <SignInContent locale={locale} messages={messages} />
            </NextIntlClientProvider>
          </AuthenticationFlowProvider>)}</div>
        <div className='reauthentication-actions'><DialogClose asChild><Button variant='secondary' className='reauthentication-footer-close'>{labels.close}</Button></DialogClose>
          <Link href={fullSignInHref} onClick={onExit}>{labels.fullSignIn}</Link></div>
      </DialogContent>
  </Dialog>;
}
