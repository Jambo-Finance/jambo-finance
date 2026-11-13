'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { Button } from '@/components/controls/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/controls/dialog';
import { Link } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { AuthenticationFlowProvider } from './flow-provider';
import { AuthenticationContent } from './authentication-flow';
import { AuthenticationFormSkeleton } from './form-skeleton';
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
export function ReauthenticationDialog({ open, intentKey, origin, locale, messages, fullSignInHref, onClose, onExit, onSuspend, onAuthenticated }: {
  open: boolean; intentKey: number; origin: string; locale: Locale; messages: AuthenticationMessages; fullSignInHref: string;
  onClose(): void; onExit(): void;
  onSuspend(): void;
  onAuthenticated(status: AccountSetupStatus): Promise<ReauthenticationResult>;
}) {
  const labels = messages.reauthentication;
  const [phase, setPhase] = useState<'sign-in' | 'checking' | 'unavailable' | 'forbidden'>('sign-in');
  const mounted = useRef(false), attempt = useRef(0), receipt = useRef<AccountSetupStatus | null>(null);
  const foreground = useRef(true);
  const [concealed, setConcealed] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const [pendingHeight, setPendingHeight] = useState<number>();
  // The host keys this component by intentKey. Reopen mounts new native/state
  // instances; Close cancels only the current completion's ability to publish.
  useEffect(() => { mounted.current = open;
    return () => { mounted.current = false; }; }, [open]);
  const confirm = useCallback(async (status: AccountSetupStatus) => {
    if (!mounted.current || !reauthenticationProof(status)) return;
    receipt.current = status;
    if (!foreground.current || document.visibilityState !== 'visible') return;
    const current = ++attempt.current;
    setPendingHeight(body.current?.getBoundingClientRect().height);
    setPhase('checking');
    let result: ReauthenticationResult;
    try { result = await onAuthenticated(status); }
    catch { result = 'unavailable'; }
    if (!mounted.current || current !== attempt.current || !foreground.current || document.visibilityState !== 'visible') return;
    if (result === 'forbidden') setPhase('forbidden');
    else if (result !== 'resumed' && result !== 'account-changed' && result !== 'dashboard') setPhase('unavailable');
  }, [onAuthenticated]);
  useEffect(() => {
    if (!open) return;
    const suspend = () => {
      if (!foreground.current) return;
      foreground.current = false; attempt.current++; setConcealed(true);
      onSuspend(); // Abort resource admission without discarding the native challenge.
    };
    const restore = () => {
      if (document.visibilityState !== 'visible') { suspend(); return; }
      if (foreground.current) return;
      foreground.current = true; setConcealed(false);
      // A native sign-in may have finished while hidden. Recheck access with its
      // receipt on return; do not repeat credentials or reveal from stale work.
      if (receipt.current) void confirm(receipt.current);
    };
    document.addEventListener('visibilitychange', restore);
    window.addEventListener('pagehide', suspend);
    window.addEventListener('pageshow', restore);
    if (document.visibilityState !== 'visible') suspend();
    return () => {
      document.removeEventListener('visibilitychange', restore);
      window.removeEventListener('pagehide', suspend);
      window.removeEventListener('pageshow', restore);
    };
  }, [open, confirm, onSuspend]);
  return <Dialog open={open} onOpenChange={value => { if (!value) onClose(); }}>
      <DialogContent className='reauthentication-dialog' overlayClassName='reauthentication-overlay' dismissOnInteractOutside
        style={{ visibility: concealed ? 'hidden' : undefined }} inert={concealed} aria-hidden={concealed || undefined}
        onCloseAutoFocus={event => event.preventDefault()}>
        <div className='reauthentication-heading'><DialogTitle>{labels.title}</DialogTitle>
          <DialogClose asChild><Button variant='secondary' className='reauthentication-compact-close' aria-label={labels.close}>
            <svg viewBox='0 0 24 24' aria-hidden='true' focusable='false'><path d='m6 6 12 12M18 6 6 18' /></svg>
          </Button></DialogClose>
        </div><DialogDescription>{labels.description}</DialogDescription>
        <div role='status' className='sr-only'>{phase === 'checking' ? labels.checking : ''}</div>
        <div ref={body} className='reauthentication-body' aria-busy={phase === 'checking'}
          style={phase === 'checking' ? { blockSize: pendingHeight } : undefined}>
          {open && (phase === 'checking' ? <AuthenticationFormSkeleton showHeading={false} fields={1} />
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
