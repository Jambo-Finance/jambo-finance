'use client';

// Browser-service acceptance only; this is not the final client portal.
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/controls/button';
import type { Notice, ConversationLabels, ConversationSnapshot } from '@/features/tax-filing-cases/conversation-contracts';
import '@/features/tax-filing-cases/conversation-workspace.css';

type Envelope = { viewerUserId: string; workspace: ConversationSnapshot };
type Command = { taxFilingCaseId: string; membershipRevision: number; clientRequestId: string; body: string };
type Pending = { viewerUserId: string; input: Readonly<Command> };
type State = { phase: 'loading' | 'ready' | 'concealed' | 'error' | 'unavailable'; envelope: Envelope | null;
  draft: string; sending: boolean; uncertain: boolean; notice: Notice | 'invalidText' | null };

class ClientRequestFailure extends Error { constructor(readonly status: number) { super('CLIENT_REQUEST_FAILED'); } }
const hidden = () => document.visibilityState === 'hidden';
async function request(operation: 'read' | 'reply', input: unknown, signal: AbortSignal) {
  const response = await fetch('/api/client-workspace', { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operation, input }), signal });
  if (!response.ok) throw new ClientRequestFailure(response.status);
  return response.json() as Promise<unknown>;
}

export function ClientConversationFixture({ taxFilingCaseId, labels, locale = 'en' }: {
  taxFilingCaseId: string; labels: ConversationLabels; locale?: string;
}) {
  const id = useId();
  const [state, setState] = useState<State>({ phase: 'loading', envelope: null, draft: '', sending: false, uncertain: false, notice: null });
  const epoch = useRef(0), requests = useRef(new Set<AbortController>()), owner = useRef<string | null>(null);
  const pending = useRef<Pending | null>(null), posting = useRef(false);
  const abort = useCallback(() => { for (const controller of requests.current) controller.abort(); requests.current.clear(); }, []);
  const invalidate = useCallback(() => { epoch.current++; abort(); }, [abort]);
  const denied = useCallback((status: number) => {
    epoch.current++; abort(); owner.current = null; pending.current = null; posting.current = false;
    setState({ phase: 'unavailable', envelope: null, draft: '', sending: false, uncertain: false,
      notice: status === 401 ? 'sessionExpired' : 'accessLost' });
  }, [abort]);

  const refresh = useCallback(async (previous?: Envelope) => {
    if (posting.current || hidden()) return;
    const started = ++epoch.current; abort();
    const controller = new AbortController(); requests.current.add(controller);
    setState(value => ({ ...value, phase: 'loading', envelope: null, sending: false }));
    try {
      const result = await request('read', { taxFilingCaseId, limit: 50,
        ...(previous?.workspace.nextAfter ? { after: previous.workspace.nextAfter } : {}) }, controller.signal) as Envelope;
      if (started !== epoch.current || hidden()) return;
      if (typeof result.viewerUserId !== 'string' || result.workspace?.taxFilingCase.id !== taxFilingCaseId
        || result.workspace.access.kind !== 'client' || !Array.isArray(result.workspace.messages)) throw new ClientRequestFailure(500);
      const changedOwner = owner.current !== null && owner.current !== result.viewerUserId;
      const changedPermission = Boolean(pending.current && (pending.current.viewerUserId !== result.viewerUserId
        || pending.current.input.membershipRevision !== result.workspace.permissions.clientReply?.membershipRevision));
      if (changedOwner || changedPermission) pending.current = null;
      owner.current = result.viewerUserId;
      if (previous && previous.viewerUserId === result.viewerUserId
        && previous.workspace.permissions.clientReply?.membershipRevision === result.workspace.permissions.clientReply?.membershipRevision) {
        const messages = new Map([...previous.workspace.messages, ...result.workspace.messages].map(message => [message.id, message]));
        result.workspace.messages = [...messages.values()].sort((a, b) => BigInt(a.number) < BigInt(b.number) ? -1 : BigInt(a.number) > BigInt(b.number) ? 1 : 0);
      }
      setState(value => ({ ...value, phase: 'ready', envelope: result, draft: changedOwner || changedPermission ? '' : value.draft,
        uncertain: Boolean(pending.current), notice: changedOwner || changedPermission ? 'changed' : value.notice }));
    } catch (error) {
      if (started !== epoch.current) return;
      if (error instanceof ClientRequestFailure && [401, 403].includes(error.status)) denied(error.status);
      else setState(value => ({ ...value, phase: 'error', envelope: null, sending: false, notice: 'loadFailed' }));
    } finally { requests.current.delete(controller); }
  }, [abort, denied, taxFilingCaseId]);

  useEffect(() => {
    pending.current = null; owner.current = null; posting.current = false;
    let cancelled = false;
    void Promise.resolve().then(() => { if (!cancelled) void refresh(); });
    const visibility = () => {
      if (document.visibilityState === 'hidden') {
        epoch.current++; abort(); posting.current = false;
        setState({ phase: 'concealed', envelope: null, draft: '', sending: false, uncertain: Boolean(pending.current), notice: null });
      } else void refresh();
    };
    document.addEventListener('visibilitychange', visibility);
    return () => {
      cancelled = true; invalidate(); pending.current = null; owner.current = null; posting.current = false;
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [abort, invalidate, refresh]);

  async function send(retry = false) {
    const envelope = state.envelope;
    if (posting.current || state.phase !== 'ready' || !envelope
      || envelope.workspace.taxFilingCase.id !== taxFilingCaseId || document.visibilityState === 'hidden') return;
    const permission = envelope.workspace.permissions.clientReply;
    if (!permission) return;
    let command = pending.current;
    if (retry) {
      if (!command || command.viewerUserId !== envelope.viewerUserId || command.input.membershipRevision !== permission.membershipRevision) return;
    } else {
      const body = state.draft.replace(/\r\n?/g, '\n').trim();
      if (command || !body || body.includes('\0') || !body.isWellFormed() || new TextEncoder().encode(body).length > 32768) return;
      command = { viewerUserId: envelope.viewerUserId, input: Object.freeze({ taxFilingCaseId,
        membershipRevision: permission.membershipRevision, clientRequestId: crypto.randomUUID(), body }) };
      pending.current = command;
    }
    const started = epoch.current, controller = new AbortController(); requests.current.add(controller); posting.current = true;
    setState(value => ({ ...value, sending: true, uncertain: false, notice: null }));
    try {
      await request('reply', command.input, controller.signal);
      if (started !== epoch.current) return;
      pending.current = null; posting.current = false;
      setState(value => ({ ...value, draft: '', sending: false, uncertain: false, notice: 'sent' }));
      await refresh();
    } catch (error) {
      if (started !== epoch.current) return;
      if (error instanceof ClientRequestFailure && [401, 403].includes(error.status)) { denied(error.status); return; }
      const rejected = error instanceof ClientRequestFailure && [400, 409, 429].includes(error.status);
      if (rejected) pending.current = null;
      setState(value => ({ ...value, sending: false, uncertain: !rejected,
        notice: rejected ? (error.status === 400 ? 'invalidText' : 'changed') : 'sendFailed' }));
    } finally { requests.current.delete(controller); if (started === epoch.current) posting.current = false; }
  }

  const draft = state.draft.replace(/\r\n?/g, '\n').trim();
  const invalid = draft.includes('\0') || !draft.isWellFormed() ? labels.invalidText
    : new TextEncoder().encode(draft).length > 32768 ? labels.replyLimit : null;
  const envelope = state.envelope;
  const workspace = envelope?.workspace.taxFilingCase.id === taxFilingCaseId ? envelope.workspace : null;
  const canReply = Boolean(workspace?.permissions.clientReply);
  const formatter = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short' });
  return <section className='filing-workspace' lang={locale} data-testid='client-workspace' data-phase={state.phase}>
    <div className='filing-workspace-content'>
      <header className='filing-workspace-header'><h1>{labels.workspace}</h1>
        <Button variant='secondary' disabled={state.sending || state.phase === 'loading'} onClick={() => void refresh()}>{labels.refresh}</Button></header>
      {state.notice && <p role={state.notice === 'sent' ? 'status' : 'alert'}>{state.notice === 'invalidText'
        ? labels.invalidText : labels.notices[state.notice]}</p>}
      {state.phase !== 'ready' || !envelope || !workspace ? <p role='status'>{state.phase === 'concealed' ? labels.concealed
        : state.phase === 'loading' ? labels.loading : labels.unavailable}</p> : <>
        <dl className='filing-workspace-metadata'>
          <div><dt>{labels.taxYear}</dt><dd>{workspace.taxFilingCase.taxYear}</dd></div>
          <div><dt>{labels.status}</dt><dd>{labels.workflowStates[workspace.taxFilingCase.workflowState] ?? labels.unknownStatus}</dd></div>
          <div className='filing-workspace-reference'><dt>{labels.caseReference}</dt><dd>{workspace.taxFilingCase.id}</dd></div>
        </dl>
        <section className='filing-workspace-conversation' aria-labelledby={id + '-conversation'}>
          <h2 id={id + '-conversation'}>{labels.conversation}</h2>
          {workspace.messages.length ? <ol className='filing-workspace-messages'>
            {workspace.messages.map(message => <li key={message.id}><article>
              <header className='filing-workspace-message-heading'><strong>{message.authorUserId === envelope.viewerUserId ? labels.you : labels.participant}</strong>
                <time dateTime={message.createdAt}>{formatter.format(new Date(message.createdAt))}</time></header>
              <p className='filing-workspace-message-body'>{message.body}</p>
            </article></li>)}
          </ol> : <p>{labels.noMessages}</p>}
          {workspace.nextAfter && <Button variant='secondary' disabled={state.sending} onClick={() => void refresh(envelope)}>{labels.moreMessages}</Button>}
          <form className='filing-workspace-composer' onSubmit={event => { event.preventDefault(); void send(); }}>
            <label htmlFor={id + '-reply'}>{labels.reply}</label>
            <textarea id={id + '-reply'} data-testid='client-reply-body' rows={4} required value={state.draft}
              placeholder={labels.replyPlaceholder} disabled={!canReply || state.sending || state.uncertain}
              aria-invalid={Boolean(invalid)} aria-describedby={invalid ? id + '-error' : undefined}
              onChange={event => setState(value => ({ ...value, draft: event.target.value }))} />
            {invalid && <p id={id + '-error'} role='alert'>{invalid}</p>}
            {state.uncertain ? <><p>{labels.retryReplyHint}</p><Button data-testid='client-retry-reply'
              disabled={state.sending || !canReply} onClick={() => void send(true)}>{labels.retryReply}</Button></>
              : <Button type='submit' data-testid='client-send-reply' disabled={!canReply || !draft || Boolean(invalid) || state.sending}>
                {state.sending ? labels.sending : labels.send}</Button>}
          </form>
        </section>
      </>}
    </div>
  </section>;
}
