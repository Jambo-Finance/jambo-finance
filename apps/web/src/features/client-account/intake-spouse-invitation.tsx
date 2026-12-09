'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/controls/button';
import { useClientAccount } from './context';
import { IntakeRequestError } from './intake-client';
import type { SpouseInvitationIssue, SpouseInvitationIssuedStatus, SpouseIntakeViewer } from './intake-spouse-invitation-contract';

type Scope = { taxFilingCaseId: string };
type Issue = Scope & { spousePersonId: string; expectedRevision: number; recipientEmail: string; requestId: string };
type Revoke = Scope & { invitationId: string; requestId: string };
export type PrimarySpouseInvitationClient = Readonly<{
  status(input: Scope, signal: AbortSignal): Promise<SpouseInvitationIssuedStatus>;
  issue(input: Issue, signal: AbortSignal): Promise<SpouseInvitationIssue>;
  revoke(input: Revoke, signal: AbortSignal): Promise<{ viewer: SpouseIntakeViewer; invitationId: string }>;
}>;
type Command = { operation: 'issue'; input: Issue } | { operation: 'revoke'; input: Revoke };
type Invitation = NonNullable<SpouseInvitationIssuedStatus['invitation']>;

type PrimaryOperation = 'spouse-invitation-status' | 'issue-spouse-invitation' | 'revoke-spouse-invitation';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const invitationId = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const instant = (value: unknown): value is string => typeof value === 'string' && value.length < 40 && Number.isFinite(Date.parse(value));

export function createPrimarySpouseInvitationClient(request: (operation: PrimaryOperation, input: object, signal: AbortSignal) => Promise<unknown>): PrimarySpouseInvitationClient {
  function reply(value: unknown) {
    if (!record(value) || !record(value.viewer) || typeof value.viewer.userId !== 'string' || !value.viewer.userId
      || typeof value.viewer.sessionId !== 'string' || !value.viewer.sessionId) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
    return { value, viewer: { userId: value.viewer.userId, sessionId: value.viewer.sessionId } };
  }
  return {
    async status(input, signal) {
      const { value, viewer } = reply(await request('spouse-invitation-status', input, signal));
      const current = value.invitation;
      if (value.taxFilingCaseId !== input.taxFilingCaseId || current !== null && (!record(current)
        || !invitationId(current.invitationId) || !instant(current.expiresAt)
        || !['pending', 'accepted', 'expired'].includes(String(current.state)))) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      return { viewer, taxFilingCaseId: input.taxFilingCaseId, invitation: current as Invitation | null };
    },
    async issue(input, signal) {
      const { value, viewer } = reply(await request('issue-spouse-invitation', input, signal));
      if (!invitationId(value.invitationId) || !instant(value.expiresAt) || typeof value.replayed !== 'boolean'
        || value.taxFilingCaseId !== input.taxFilingCaseId || value.spousePersonId !== input.spousePersonId || value.requestId !== input.requestId) {
        throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      }
      const receipt = { viewer, taxFilingCaseId: input.taxFilingCaseId, spousePersonId: input.spousePersonId, requestId: input.requestId,
        invitationId: value.invitationId, expiresAt: value.expiresAt };
      if (value.replayed && value.token === undefined) return { ...receipt, replayed: true };
      if (!value.replayed && typeof value.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value.token)) {
        return { ...receipt, replayed: false, token: value.token };
      }
      throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
    },
    async revoke(input, signal) {
      const { value, viewer } = reply(await request('revoke-spouse-invitation', input, signal));
      if (value.invitationId !== input.invitationId || !instant(value.revokedAt)
        || value.taxFilingCaseId !== input.taxFilingCaseId || value.requestId !== input.requestId) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      return { viewer, invitationId: input.invitationId };
    },
  };
}

export function IntakeSpouseInvitation({ taxFilingCaseId, spousePersonId, revision, enabled, client }: Scope & {
  spousePersonId: string; revision: number; enabled: boolean; client: PrimarySpouseInvitationClient;
}) {
  const { controller, state, intakeLabels: labels, locale } = useClientAccount();
  const copy = labels.guided.joint.invitation;
  const currentSpouseId = spousePersonId.toLowerCase();
  const viewer = state.profile?.viewer;
  const signInId = state.profile?.session.signInId;
  const statusId = useId(), emailId = useId(), linkId = useId();
  const linkInput = useRef<HTMLInputElement>(null), emailInput = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const pending = useRef<Command | null>(null);
  const [open, setOpen] = useState(false);
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [email, setEmail] = useState('');
  const [link, setLink] = useState('');
  const [phase, setPhase] = useState<'loading' | 'ready' | 'busy' | 'error' | 'uncertain'>('loading');
  const [copied, setCopied] = useState(false);

  function admitted(resultViewer = viewer) {
    const account = controller.getSnapshot();
    const session = controller.session.getSnapshot();
    const draft = controller.intake.getSnapshot().intake;
    return document.visibilityState === 'visible' && account.phase === 'active'
      && viewer !== undefined && draft?.taxFilingCaseId === taxFilingCaseId
      && draft.answers.guided?.joint?.spouseId.toLowerCase() === currentSpouseId && draft.answers.guided.joint.agreement === 'yes'
      && account.reauthenticationKey === null && !account.recoveryFallback
      && resultViewer?.userId === viewer?.userId && resultViewer?.sessionId === viewer?.sessionId
      && account.profile?.viewer.userId === viewer?.userId && account.profile?.viewer.sessionId === viewer?.sessionId
      && (session.phase === 'ready' || session.phase === 'warning') && session.status?.reason === null
      && session.status.signInId === signInId;
  }

  function readStatus() {
    if (!admitted()) return;
    active.current?.abort();
    const request = new AbortController();
    active.current = request;
    setPhase('loading');
    void client.status({ taxFilingCaseId }, request.signal).then(result => {
      if (request.signal.aborted || !admitted(result.viewer) || result.taxFilingCaseId !== taxFilingCaseId) return;
      setInvitation(result.invitation);
      if (result.invitation?.state !== 'pending') setLink('');
      setPhase(pending.current ? 'uncertain' : 'ready');
    }).catch(() => {
      if (!request.signal.aborted && admitted()) setPhase('error');
    });
  }

  useEffect(() => {
    const closePrivateLink = () => {
      if (document.visibilityState !== 'hidden') return;
      active.current?.abort();
      setLink(''); setCopied(false); setOpen(false); setEmail(''); setInvitation(null); setPhase('loading');
    };
    document.addEventListener('visibilitychange', closePrivateLink);
    return () => { active.current?.abort(); document.removeEventListener('visibilitychange', closePrivateLink); };
  }, []);

  async function write(command: Command) {
    if (!admitted() || writing.current) return;
    writing.current = true;
    active.current?.abort();
    const request = new AbortController();
    active.current = request;
    pending.current = command;
    setPhase('busy'); setCopied(false);
    try {
      if (command.operation === 'issue') {
        const result = await client.issue(command.input, request.signal);
        if (request.signal.aborted || !admitted(result.viewer)) return;
        setInvitation({ invitationId: result.invitationId, expiresAt: result.expiresAt, state: 'pending' });
        setLink(result.replayed ? '' : new URL(`/${locale}/spouse-invitation?token=${result.token}`, window.location.origin).href);
        setEmail('');
      } else {
        const result = await client.revoke(command.input, request.signal);
        if (request.signal.aborted || !admitted(result.viewer) || result.invitationId !== command.input.invitationId) return;
        setInvitation(null); setLink('');
      }
      pending.current = null;
      readStatus();
    } catch (error) {
      if (request.signal.aborted || !admitted()) return;
      if (error instanceof IntakeRequestError && error.statusCode < 500) {
        pending.current = null;
        setLink(''); setPhase('error');
      } else setPhase('uncertain');
    } finally { writing.current = false; }
  }

  async function copyLink() {
    if (!link || !admitted()) return;
    try { await navigator.clipboard.writeText(link); }
    catch { linkInput.current?.select(); return; }
    if (admitted()) setCopied(true);
  }

  return <details className='guided-intake-notes' open={open} onToggle={event => {
    const expanded = event.currentTarget.open;
    if (expanded === open) return;
    setOpen(expanded);
    if (expanded) readStatus();
    else { active.current?.abort(); setLink(''); setCopied(false); }
  }}>
    <summary className='min-h-11 cursor-pointer py-3'>{copy.title}</summary>
    {open && <div className='grid gap-3' aria-busy={phase === 'loading' || phase === 'busy'}>
      <p className='account-status'>{copy.scope}</p>
      {phase === 'loading' && <p role='status'>{labels.Review.loading}</p>}
      {phase === 'error' && <div>
        <p role='alert'>{labels.unavailable}</p>
        <Button type='button' variant='secondary' onClick={readStatus}>{labels.retry}</Button>
      </div>}
      {phase === 'uncertain' && <div>
        <p role='alert'>{copy.unconfirmed}</p>
        <Button type='button' variant='secondary' onClick={() => { if (pending.current) void write(pending.current); }}>{labels.retry}</Button>
      </div>}
      {(phase === 'ready' || phase === 'busy') && (invitation ? <>
        <p id={statusId} role='status'>{copy[invitation.state]}</p>
        {link && invitation.state === 'pending' && <>
          <label htmlFor={linkId}>{copy.link}</label>
          <input ref={linkInput} id={linkId} type='text' value={link} readOnly autoComplete='off' spellCheck={false} />
          <Button type='button' variant='secondary' onClick={() => void copyLink()}>{copied ? copy.copied : copy.copy}</Button>
        </>}
        <Button type='button' variant='secondary' aria-describedby={statusId} disabled={phase === 'busy'}
          onClick={() => void write({ operation: 'revoke', input: { taxFilingCaseId, invitationId: invitation.invitationId,
            requestId: crypto.randomUUID() } })}>{invitation.state === 'accepted' ? copy.remove : copy.revoke}</Button>
      </> : <>
        <label htmlFor={emailId}>{copy.email}</label>
        <input ref={emailInput} id={emailId} type='email' autoComplete='off' maxLength={254} required value={email}
          disabled={!enabled || phase === 'busy'} onChange={event => setEmail(event.target.value)} />
        {!enabled && <p role='status'>{copy.saveFirst}</p>}
        <Button type='button' disabled={!enabled || phase === 'busy' || !email.trim()} onClick={() => {
          if (!emailInput.current?.reportValidity()) return;
          void write({ operation: 'issue', input: { taxFilingCaseId, spousePersonId: currentSpouseId, expectedRevision: revision,
            recipientEmail: email.trim(), requestId: crypto.randomUUID() } });
        }}>{copy.create}</Button>
      </>)}
    </div>}
  </details>;
}
