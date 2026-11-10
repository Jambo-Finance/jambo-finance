'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/controls/button';
import { TextField } from '@/components/controls/text-field';
import { createAuthenticationClient } from './authentication-client';
import type { AuthenticationMessage } from './contracts';
import { enrollAccountPasskey, type PasskeyEnrollmentOutcome, type PasskeyEnrollmentViewer } from './passkey-enrollment-state';
import { usePasskeyAvailability } from './use-passkey-availability';

export type PasskeyEnrollmentLabels = Readonly<{
  nameLabel: string;
  nameHint: string;
  add: string;
  adding: string;
  added: string;
  checking: string;
  unsupported: string;
  noPlatform: string;
  addOtherDevice: string;
  reauthenticate: string;
}>;

export type PasskeyEnrollmentProps = {
  origin: string;
  expectedViewer: PasskeyEnrollmentViewer;
  labels: PasskeyEnrollmentLabels;
  messages: Partial<Record<AuthenticationMessage, string>> & {
    'native.requestError': string;
    'native.requestUnconfirmed': string;
  };
  /** Reload own-account facts; true requires the same user/session and a passkey. */
  onEnrolled(): Promise<boolean>;
  onReauthenticate(): void;
};

type EnrollmentDisplay = { viewer: string; outcome: PasskeyEnrollmentOutcome | { state: 'pending' } };

/**
 * Host must key by userId/sessionId and conceal/unmount with its account boundary.
 * onEnrolled must use a fresh own-account response, not captured profile state.
 * The native server guard owns enrollment permission and recent-factor policy.
 */
export function PasskeyEnrollment({ origin, expectedViewer, labels, messages, onEnrolled, onReauthenticate }: PasskeyEnrollmentProps) {
  const availability = usePasskeyAvailability();
  const [display, setDisplay] = useState<EnrollmentDisplay | null>(null);
  const inFlight = useRef(false);
  const lifecycle = useRef(0);
  const viewer = JSON.stringify([origin, expectedViewer.userId, expectedViewer.sessionId]);
  useEffect(()=>()=>{ lifecycle.current++; inFlight.current = false; },[viewer]);
  const outcome = display?.viewer === viewer ? display.outcome : undefined;
  const pending = outcome?.state === 'pending';
  const unsupported = availability === 'unsupported';
  const reauthenticate = outcome?.state === 'reauthenticate';
  const message = outcome && 'message' in outcome ? messages[outcome.message] ?? messages['native.requestUnconfirmed'] : undefined;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || unsupported || availability === 'checking' || reauthenticate) return;
    const form = event.currentTarget;
    const name = String(new FormData(form).get('passkeyName') ?? '').trim();
    const started = lifecycle.current;
    const isCurrent = ()=>lifecycle.current === started;
    inFlight.current = true;
    setDisplay({ viewer, outcome: { state: 'pending' } });
    let result: PasskeyEnrollmentOutcome;
    try {
      result = await enrollAccountPasskey({ client: createAuthenticationClient(origin), name, expectedViewer, isCurrent, onEnrolled });
    } catch {
      result = { state: 'error', message: 'native.requestUnconfirmed' };
    }
    if (!isCurrent()) return;
    inFlight.current = false;
    if (result.state === 'discarded') return;
    setDisplay({ viewer, outcome: result });
    if (result.state === 'added') form.reset();
  }

  return <form method='post' className='grid min-w-0 gap-4' aria-busy={pending} onSubmit={(event)=>void submit(event)}>
    {availability === 'checking' && <p className='text-sm leading-6 text-muted-foreground' role='status'>{labels.checking}</p>}
    {unsupported && <p className='text-sm leading-6 text-muted-foreground' role='status'>{labels.unsupported}</p>}
    {availability === 'no-platform' && <p className='text-sm leading-6 text-muted-foreground' role='status'>{labels.noPlatform}</p>}
    {!unsupported && <TextField name='passkeyName' label={labels.nameLabel} hint={labels.nameHint} maxLength={80} autoComplete='off' disabled={pending || reauthenticate} />}
    {outcome?.state === 'added' && <p className='text-sm leading-6' role='status'>{labels.added}</p>}
    {message && <p className={outcome?.state === 'error' ? 'text-sm leading-6 text-destructive' : 'text-sm leading-6 text-muted-foreground'} role={outcome?.state === 'error' ? 'alert' : 'status'}>{message}</p>}
    {reauthenticate ? <Button type='button' onClick={onReauthenticate}>{labels.reauthenticate}</Button>
      : !unsupported && <Button type='submit' disabled={pending || availability === 'checking'}>{pending ? labels.adding : availability === 'no-platform' ? labels.addOtherDevice : labels.add}</Button>}
  </form>;
}
