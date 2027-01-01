'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Button } from '@/components/controls/button';
import { PasswordField } from '@/components/controls/password-field';
import { VerificationCodeField } from '@/components/controls/verification-code-field';
import { Timestamp } from '@/components/formatting/timestamp';
import { Link } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { readAuthenticationResponse } from '../authentication/authentication-response';
import { readReplacementAttempt } from '../authentication/authenticator-replacement-client';
import type { AuthenticatorReplacementAttempt } from '../authentication/authenticator-replacement-contract';
import { manualAuthenticatorKey } from '../authentication/flow-store';
import type { Binding, Ticket } from './contracts';
import type { GuestBinding, GuestTicket } from './guest-contracts';
import { guestSupportLabels, type GuestSupportLabels } from './guest-labels';
import en from '../../../message-catalogs/general-support/recovery/en.json';
import sw from '../../../message-catalogs/general-support/recovery/sw.json';
import './recovery-panel.css';

const words = { en, sw } satisfies Record<Locale, typeof en>;

export function SupportRecoverySignInHelp({ labels, stage }: {
  labels: GuestSupportLabels['selfService']; stage: 'contact' | 'message' | 'ticket';
}) {
  return <div className='guest-support-help' data-support-self-service=''>
    {stage !== 'ticket' && <>
      <p className='font-semibold'>{labels.forgot}</p>
      <Link href='/forgot-password' target='_blank' rel='noopener noreferrer' className='support-back'>{labels.resetFirst}</Link>
      <p>{stage === 'contact' ? labels.help : labels.review}</p>
      {stage === 'message' && process.env.NODE_ENV === 'development' && <p>{labels.founderReview}</p>}
      <p className='support-secondary'>{labels.scope}</p>
    </>}
    <Link href='/get-help-signing-in' target='_blank' rel='noopener noreferrer' prefetch={false}
      className='support-back inline-block'>{labels.findMethod}</Link>
    <details className='guest-support-edit'>
      <summary>{labels.intro}</summary>
      <ul className='list-disc space-y-2 ps-5'>
        <li>{labels.passkey}</li>
        <li>{labels.authenticator}</li>
        <li>{labels.savedCode}</li>
        <li>{labels.originalPassword}</li>
      </ul>
      <Link href='/sign-in' className='support-back inline-block'>{labels.signIn}</Link>
    </details>
  </div>;
}
type Action = 'approve' | 'begin' | 'confirm' | 'status' | 'request-review';
type Notice = 'incorrectPassword' | 'incorrectCode' | 'stepUp' | 'changed' | 'expired' | 'error' | 'pending' | 'sent';
type Progress = 'ready' | 'approved' | 'completed' | 'request-review';
type Props<T, B> = { ticket: T; binding: B; locale: Locale; disabled: boolean };

function useRecovery() {
  const [phase, setPhase] = useState<Progress>('ready');
  const [attempt, setAttempt] = useState<AuthenticatorReplacementAttempt>();
  const [notice, setNotice] = useState<Notice>();
  const [busy, setBusy] = useState(false);
  const flight = useRef<AbortController | null>(null);
  const clear = () => {
    flight.current?.abort();
    flight.current = null;
    setAttempt(undefined);
    setNotice(undefined);
    setPhase('ready');
    setBusy(false);
  };
  useEffect(() => {
    const hide = () => { if (document.hidden) clear(); };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', clear);
    return () => {
      flight.current?.abort();
      flight.current = null;
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', clear);
    };
  }, []);
  useEffect(() => {
    if (!attempt) return;
    const timer = window.setTimeout(() => {
      clear();
      setNotice('expired');
    }, Math.max(0, Date.parse(attempt.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [attempt]);
  async function send(action: Action, data: object) {
    if (process.env.NODE_ENV !== 'development' || flight.current || document.hidden) return;
    const current = new AbortController();
    flight.current = current;
    setBusy(true);
    setNotice(undefined);
    try {
      const response = await fetch('/api/general-support/account-recovery', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([current.signal, AbortSignal.timeout(20_000)]),
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...data }),
      });
      const result = await readAuthenticationResponse(response);
      if (flight.current !== current || document.hidden) return;
      if (!result || typeof result !== 'object') throw new Error();
      if (!response.ok || !('state' in result)) {
        const code = 'code' in result ? result.code : null;
        setAttempt(undefined);
        setPhase('ready');
        setNotice(code === 'STEP_UP_REQUIRED' ? 'stepUp' : response.status === 409 ? 'changed' : 'error');
      } else if (result.state === 'setup' && action === 'begin') {
        setAttempt(readReplacementAttempt(result));
      } else if (result.state === 'request-review' && action === 'status') {
        setPhase('request-review');
      } else if (result.state === 'waiting' && action === 'request-review') {
        setPhase('ready');
        setNotice('sent');
      } else if (result.state === 'approved' && (action === 'approve' || action === 'status')) {
        setPhase('approved');
      } else if (result.state === 'completed') {
        setAttempt(undefined);
        setPhase('completed');
      } else if (result.state === 'incorrect' && (action === 'begin' || action === 'confirm')) {
        setNotice(action === 'begin' ? 'incorrectPassword' : 'incorrectCode');
      } else {
        setAttempt(undefined);
        setPhase('ready');
        setNotice(result.state === 'expired' ? 'expired' : result.state === 'waiting' ? 'pending' : 'error');
      }
    } catch {
      if (flight.current === current) {
        setNotice('error');
        setAttempt(undefined);
        setPhase('ready');
      }
    } finally {
      if (flight.current === current) {
        flight.current = null;
        setBusy(false);
      }
    }
  }
  return { busy, phase, notice, send, attempt };
}

function isRecoveryReviewEligible(ticket: Ticket | GuestTicket) {
  return ticket.status === 'open' && ticket.requester.role === 'guest' && ticket.issue === 'lostAuthenticator';
}

export function isPracticeRecoveryEligible(ticket: Ticket | GuestTicket) {
  return process.env.NODE_ENV === 'development' && isRecoveryReviewEligible(ticket);
}

type GuestProps = Props<GuestTicket, GuestBinding> & { onRefresh?: () => void };
export function GuestRecoveryPanel(props: GuestProps) {
  if (!isPracticeRecoveryEligible(props.ticket)) return null;
  return <GuestSteps key={JSON.stringify([props.binding, props.ticket.revision])} {...props} />;
}

function GuestSteps({ ticket, binding, locale, disabled, onRefresh }: GuestProps) {
  const { busy, phase, notice, send, attempt } = useRecovery();
  const inputs = { expectedBinding: binding, revision: ticket.revision, locale };
  const labels = words[locale];
  const blocked = disabled || busy;
  return <section className='support-recovery' aria-label={labels.title} aria-busy={busy}>
    <h3>{labels.title}</h3>
    {!attempt && phase !== 'completed' &&
      <p><Link href='/forgot-password' target='_blank' rel='noopener noreferrer'>{labels.forgot}</Link> {labels.reset}</p>}
    {phase === 'completed' ? <>
      <p role='status'>{labels.completed}</p>
      <Link href='/sign-in'>{labels.login}</Link>
    </> : phase === 'request-review' ? <>
      <p>{labels.resume}</p>
      <Button type='button' disabled={blocked} onClick={() => void send('request-review', inputs)}>{labels.reviewAgain}</Button>
    </> : attempt ? <>
      <p>{labels.scan}</p>
      <div className='support-recovery-pair'>
        <QRCodeSVG role='img' aria-label={labels.qr} value={attempt.totpURI} size={184} marginSize={4} level='M' />
        <div>
          <details><summary>{labels.manual}</summary><code>{manualAuthenticatorKey(attempt.totpURI)}</code></details>
          <p>{labels.expires} <Timestamp value={attempt.expiresAt} locale={locale} /></p>
        </div>
      </div>
      <form onSubmit={event => {
        event.preventDefault();
        if (blocked) return;
        const code = new FormData(event.currentTarget).get('code');
        event.currentTarget.reset();
        void send('confirm', { ...inputs, attemptId: attempt.attemptId, code });
      }}>
        <VerificationCodeField name='code' label={labels.code} disabled={blocked} required />
        <p>{labels.effect}</p>
        <Button type='submit' disabled={blocked}>{labels.confirm}</Button>
      </form>
    </> : phase === 'approved' ? <form onSubmit={event => {
      event.preventDefault();
      if (blocked) return;
      const password = new FormData(event.currentTarget).get('password');
      event.currentTarget.reset();
      void send('begin', { ...inputs, password });
    }}>
      <p role='status'>{labels.ready}</p>
      <PasswordField name='password' autoComplete='current-password' required disabled={blocked}
        label={labels.password} showPasswordLabel={labels.show} hidePasswordLabel={labels.hide} />
      <Button type='submit' disabled={blocked}>{labels.begin}</Button>
    </form> : <>
      <p>{labels.waiting}</p>
      {(!onRefresh || (notice !== 'changed' && notice !== 'sent'))
        && <Button type='button' disabled={blocked} onClick={() => void send('status', inputs)}>{labels.check}</Button>}
    </>}
    {busy && <p role='status'>{labels.processing}</p>}
    {notice && <p role='alert'>{labels[notice]}</p>}
    {onRefresh && (notice === 'changed' || notice === 'sent' || notice === 'error') &&
      <Button type='button' variant='secondary' disabled={blocked} onClick={onRefresh}>{labels.refresh}</Button>}
    {(phase === 'ready' || phase === 'request-review') &&
      <SupportRecoverySignInHelp labels={guestSupportLabels[locale].selfService} stage='ticket' />}
  </section>;
}

type StaffProps = Props<Ticket, Binding> & {
  draftReply?: (body: string) => boolean;
  replyStarted?: boolean;
};
export function FounderRecoveryPanel({ fallback = null, ...props }: StaffProps & { fallback?: ReactNode }) {
  const { binding, ticket } = props;
  if (!isRecoveryReviewEligible(ticket) || !binding.manageAccess || binding.mode !== 'staff'
      || ticket.assignee?.role !== 'admin' || ticket.assignee.userId !== binding.userId) return fallback;
  return <FounderDecision key={JSON.stringify([binding, ticket.id, ticket.revision])} {...props} />;
}

function FounderDecision({ ticket, binding, locale, disabled, draftReply, replyStarted }: StaffProps) {
  const evidence = useRef<HTMLDetailsElement>(null);
  const [draftBlocked, setDraftBlocked] = useState(false);
  const { busy, phase, notice, send } = useRecovery();
  const [attested, setAttested] = useState(false);
  const labels = words[locale];
  const practice = isPracticeRecoveryEligible(ticket);
  return <section className='support-recovery support-founder-review'
    aria-label={practice ? labels.founder : labels.reviewTitle} aria-busy={busy}>
    {practice && <p className='support-recovery-context'>{labels.practice}</p>}
    <div data-support-next-action=''>
      {!practice || phase === 'ready' ? <>
        <h3>{practice ? labels.verifySeparately : labels.reviewTitle}</h3>
        <p>{practice ? labels.noContact : labels.reviewGuidance}</p>
        <div className='support-recovery-options'>
          <Button asChild>
            <Link href='/staff/work/general-support' aria-disabled={disabled || busy || undefined}
              onClick={event => { if (disabled || busy) event.preventDefault(); }}>{labels.keepOpen}</Link>
          </Button>
          {draftReply && <div className='support-recovery-draft'>
            <Button type='button' variant='secondary' data-support-draft-reply=''
              disabled={disabled || busy || replyStarted} onClick={() => {
                if (busy || disabled || replyStarted) return;
                setAttested(false);
                if (evidence.current) evidence.current.open = false;
                setDraftBlocked(!draftReply(labels.safetyReply));
              }}>{labels.draftReply}</Button>
            {replyStarted ? <p className='support-secondary'>{labels.draftExists}</p>
              : draftBlocked && <p role='alert'>{labels.changed}</p>}
          </div>}
        </div>
        <details>
          <summary>{labels.trustedContact}</summary>
          <p>{labels.contactExample}</p>
        </details>
        {practice && <details ref={evidence} className='support-recovery-evidence' onToggle={event => {
          if (!event.currentTarget.open) setAttested(false);
        }}>
          <summary>{labels.haveEvidence}</summary>
          <form onSubmit={event => {
            event.preventDefault();
            if (disabled || busy || !attested || !ticket.assignee) return;
            setAttested(false);
            void send('approve', { ticketId: ticket.id, revision: ticket.revision, locale, verifiedIndependently: true,
              expectedViewerUserId: binding.userId, expectedViewerSessionId: binding.sessionId,
              expectedStaffRevision: ticket.assignee.staffRevision, expectedMembershipRevision: ticket.assignee.membershipRevision });
          }}>
            <p>{labels.explain}</p>
            <p>{labels.window}</p>
            <label className='support-check'><input type='checkbox' checked={attested} required
              disabled={busy || disabled} onChange={event => setAttested(event.target.checked)} />
              <span>{labels.attest}</span></label>
            <Button type='submit' disabled={disabled || busy || !attested}>{labels.approve}</Button>
          </form>
        </details>}
      </> : <p role='status'>{phase === 'completed' ? labels.reviewed : labels.approved}</p>}
      {busy && <p role='status'>{labels.processing}</p>}
      {notice && <p role='alert'>{labels[notice]}</p>}
    </div>
  </section>;
}
