'use client';

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { Skeleton } from '@/components/feedback/skeleton';
import { Button } from '@/components/controls/button';
import { NativeSelect } from '@/components/controls/native-select';
import { TextField } from '@/components/controls/text-field';
import { Timestamp } from '@/components/formatting/timestamp';
import { MessageField } from './message-field';
import { Link, useRouter } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { clearClientRecovery, readAdmittedClientRecovery } from '../authentication/client-session-recovery';
import { useWorkspace } from '../staff-workspace/context';
import { useClientAccount } from '../client-account/context';
import { connectGeneralSupportBoundary, type SupportParent } from './boundary';
import type { AccessMember, Binding, Message, StaffIdentity, StaffQueue, Ticket } from './contracts';
import { createGeneralSupportController, type GeneralSupportController, type SupportSnapshot } from './controller';
import { CustomerSupportHeading, CustomerSupportHistorySkeleton, CustomerSupportLayout,
  GeneralSupportBodySkeleton } from './customer-support-skeleton';
import { clearSupportHistory, rememberSupportHistory, restoreSupportHistory } from './history-position';
import { createGeneralSupportClient } from './http-client';
import { generalSupportLabels, type GeneralSupportLabels } from './labels';

function currentSession(phase: string) { return phase === 'ready' || phase === 'warning'; }
function sameBinding(a: Binding | null, b: Binding | null) {
  return !!a && !!b && a.userId === b.userId && a.sessionId === b.sessionId && a.generation === b.generation
    && a.mode === b.mode && a.manageAccess === b.manageAccess;
}
type Perform = (target: 'composer' | 'heading', action: () => Promise<unknown>, confirmed?: boolean) => Promise<void>;
function staffQueueHref(queue: StaffQueue, ticketId?: string) {
  const path = '/staff/work/general-support' + (ticketId ? `/${ticketId}` : '');
  return queue === 'all' ? path : `${path}?queue=${queue}`;
}

type SupportPageParent = SupportParent & { historyOwner: object; signInId(): string | null };

function historyScope(parent: SupportPageParent, state: SupportSnapshot, locale: Locale, ticketId?: string) {
  const { binding, view } = state;
  const signInId = parent.signInId();
  if (!ticketId || state.phase !== 'ready' || !view || view.ticket.id !== ticketId || !binding || !signInId
    || !sameBinding(parent.binding(), binding)) return null;
  return JSON.stringify([locale, ticketId, binding.mode, binding.userId, binding.sessionId, signInId,
    binding.manageAccess, view.permissions.staffRevision, view.permissions.membershipRevision]);
}

export function StaffGeneralSupportPage({ ticketId, queue = 'all' }: { ticketId?: string; queue?: StaffQueue }) {
  const { controller, locale, state: workspaceState } = useWorkspace();
  const parent = useMemo<SupportPageParent>(() => ({
    historyOwner: controller,
    signInId: () => controller.getSnapshot().admission?.sessionPolicy.signInId ?? null,
    binding() {
      const state = controller.getSnapshot(), session = controller.session.getSnapshot();
      const admission = state.admission;
      if (state.phase !== 'active' || state.reauthenticationKey !== null || !admission
        || !currentSession(session.phase) || !admission.capabilities.generalSupport) return null;
      return { userId: admission.viewer.userId, sessionId: admission.viewer.sessionId,
        generation: `${state.epoch}:${admission.membership.revision}:${admission.sessionPolicy.signInId}`,
        mode: 'staff', manageAccess: admission.capabilities.manageGeneralSupport };
    },
    subscribe(listener) { const a = controller.subscribe(listener), b = controller.session.subscribe(listener); return () => { a(); b(); }; },
    conceal: controller.conceal, resume: controller.refresh, deny: controller.denied,
  }), [controller]);
  if (workspaceState.phase === 'active' && !workspaceState.admission?.capabilities.generalSupport) {
    return <section className='general-support'><h1>{generalSupportLabels[locale].title}</h1>
      <p role='alert'>{generalSupportLabels[locale].accessLost}</p>
      <Button variant='secondary' onClick={() => void controller.refresh()}>{generalSupportLabels[locale].refresh}</Button>
    </section>;
  }
  return <SupportPage parent={parent} locale={locale} mode='staff' ticketId={ticketId} queue={queue} />;
}

export function CustomerGeneralSupportPage({ ticketId }: { ticketId?: string }) {
  const { controller, locale } = useClientAccount();
  const parent = useMemo<SupportPageParent>(() => ({
    historyOwner: controller,
    signInId: () => controller.getSnapshot().profile?.session.signInId ?? null,
    binding() {
      const state = controller.getSnapshot(), session = controller.session.getSnapshot();
      if (state.phase !== 'active' || state.reauthenticationKey !== null || !state.profile || !currentSession(session.phase)) return null;
      return { userId: state.profile.viewer.userId, sessionId: state.profile.viewer.sessionId,
        generation: `${state.profile.session.signInId}:${state.profile.session.revision}`,
        mode: 'requester', manageAccess: false };
    },
    subscribe(listener) { const a = controller.subscribe(listener), b = controller.session.subscribe(listener); return () => { a(); b(); }; },
    conceal: controller.conceal, resume: controller.refresh, deny: controller.deny,
  }), [controller]);
  if (ticketId) return <SupportPage parent={parent} locale={locale} mode='requester' ticketId={ticketId} />;
  return <CustomerSupportLayout locale={locale}>
    <SupportPage parent={parent} locale={locale} mode='requester' />
  </CustomerSupportLayout>;
}

function SupportPage({ parent, locale, mode, ticketId, queue }: {
  parent: SupportPageParent; locale: Locale; mode: Binding['mode']; ticketId?: string; queue?: StaffQueue;
}) {
  const router = useRouter();
  const privateContent = useRef<HTMLDivElement>(null);
  const history = useRef<HTMLElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const focusIntent = useRef<{ binding: Binding; target: 'composer' | 'heading'; boundary: number } | null>(null);
  const focusBoundary = useRef(0);
  const [focusRevision, setFocusRevision] = useState(0);
  const [controller] = useState(() => createGeneralSupportController(createGeneralSupportClient(), {
    onViewerChanged: parent.deny,
    onSessionEnded() { parent.conceal(); void parent.resume(); },
    onRequesterRead(binding, id, result) {
      const pathname = id ? `/account/support/${id}` : '/account/support';
      if (document.hidden || window.location.pathname !== `/${locale}${pathname}` || !sameBinding(parent.binding(), binding)) return;
      const intent = readAdmittedClientRecovery(pathname, binding.userId);
      if (!intent) return;
      clearClientRecovery(intent);
      if (result === 'denied') router.replace('/dashboard');
    },
  }));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  useLayoutEffect(() => controller.subscribe(() => {
    const current = controller.getSnapshot();
    if (current.phase !== 'ready' && privateContent.current) privateContent.current.hidden = true;
    if (current.phase === 'unavailable') clearSupportHistory(parent.historyOwner);
    if (current.phase === 'concealed' || current.phase === 'unavailable') {
      focusBoundary.current++; focusIntent.current = null;
    }
  }), [controller, parent]);
  useLayoutEffect(() => {
    if (!ticketId) clearSupportHistory(parent.historyOwner);
    function rememberBeforeConcealment() {
      const region = history.current;
      if (!document.hidden || !region || privateContent.current?.hidden !== false) return;
      const scope = historyScope(parent, controller.getSnapshot(), locale, ticketId);
      if (scope) rememberSupportHistory(parent.historyOwner, scope, region);
    }
    document.addEventListener('visibilitychange', rememberBeforeConcealment, true);
    return () => document.removeEventListener('visibilitychange', rememberBeforeConcealment, true);
  }, [controller, parent, locale, ticketId]);
  useEffect(() => connectGeneralSupportBoundary(parent, controller, ticketId, document, queue), [parent, controller, ticketId, queue]);
  useLayoutEffect(() => {
    if (privateContent.current) privateContent.current.hidden = !(state.phase === 'ready'
      && !document.hidden && sameBinding(parent.binding(), state.binding));
  }, [parent, state.phase, state.binding]);
  useLayoutEffect(() => {
    const region = history.current;
    if (!region || document.hidden || privateContent.current?.hidden !== false || controller.getSnapshot() !== state
      || state.busy || state.loadingMore || state.uncertain || state.refreshRequired) return;
    const scope = historyScope(parent, state, locale, ticketId);
    if (!scope) return;
    // Refill a previously visited page through the normal authorized cursor.
    if (restoreSupportHistory(parent.historyOwner, scope, region, state.notice ? null : state.view?.nextAfter ?? null) === 'more') {
      void controller.moreMessages();
    }
  }, [controller, parent, state, locale, ticketId]);
  useLayoutEffect(() => {
    const intent = focusIntent.current;
    if (!intent) return;
    focusIntent.current = null;
    const current = controller.getSnapshot();
    if (intent.boundary !== focusBoundary.current || current.phase !== 'ready' || current.busy || current.loadingMore
      || document.hidden || !sameBinding(current.binding, intent.binding) || !sameBinding(parent.binding(), intent.binding)
      || !privateContent.current || privateContent.current.hidden) return;
    const target = intent.target === 'composer'
      ? privateContent.current.querySelector<HTMLElement>('[data-support-focus="composer"]')
      : privateContent.current.querySelector<HTMLElement>('[data-support-focus="heading"]');
    target?.focus();
  }, [controller, parent, focusRevision, state.phase, state.binding]);
  useLayoutEffect(() => {
    const current = controller.getSnapshot();
    if (current.phase === 'ready' && current.uncertain && !current.busy && !document.hidden
      && sameBinding(current.binding, state.binding) && sameBinding(parent.binding(), state.binding)) retryButton.current?.focus();
  }, [controller, parent, state.binding, state.uncertain, state.busy]);
  const base = mode === 'staff' ? '/staff/work/general-support' : '/account/support';
  const perform: Perform = async (target, action, confirmed = true) => {
    const before = controller.getSnapshot(), bound = before.binding, boundary = focusBoundary.current;
    const result = await action();
    const current = controller.getSnapshot();
    if (!bound || boundary !== focusBoundary.current || !privateContent.current || document.hidden
      || current.phase !== 'ready' || current.busy || current.loadingMore || current.uncertain || current.refreshRequired
      || !sameBinding(current.binding, bound) || !sameBinding(parent.binding(), bound)
      || (confirmed && current.notice !== 'saved')
      || (!confirmed && current.notice !== null && current.notice !== 'saved')) return;
    if (typeof result === 'string') {
      if (bound.mode === 'requester' && current.binding === bound && !current.ticketId && !privateContent.current.hidden) {
        router.push(`${base}/${result}`);
      }
      return;
    }
    focusIntent.current = { binding: bound, target, boundary };
    setFocusRevision(value => value + 1);
  };
  const labels = generalSupportLabels[locale];
  const requester = mode === 'requester';
  const loadingPage = ['idle', 'loading', 'concealed'].includes(state.phase);
  const loadingHistory = requester && state.history === 'loading';
  const ready = state.phase === 'ready' && sameBinding(parent.binding(), state.binding);
  const busy = state.busy || state.loadingMore || state.uncertain || state.refreshRequired || state.notice === 'changed';
  useEffect(() => {
    if (mode !== 'staff' || !ticketId || state.ticketId !== ticketId || busy
      || (state.phase !== 'loading' && state.phase !== 'ready') || !sameBinding(parent.binding(), state.binding)) return;
    const wide = window.matchMedia('(min-width: 68rem)');
    const load = () => {
      const current = controller.getSnapshot();
      if (wide.matches && !document.hidden && current.ticketId === ticketId
        && sameBinding(parent.binding(), current.binding)) void controller.showQueue();
    };
    wide.addEventListener('change', load);
    load();
    return () => wide.removeEventListener('change', load);
  }, [controller, parent, mode, ticketId, state.ticketId, state.phase, busy, state.binding]);
  return <section className='general-support' data-general-support-mode={mode}
    data-client-resource-pending={requester && (loadingPage || loadingHistory) || undefined}
    data-staff-resource-pending={!requester && loadingPage || undefined}
    aria-busy={loadingPage || state.busy || state.loadingMore}>
    {!(requester && ticketId && ready && state.view) && (requester ? <CustomerSupportHeading locale={locale} ticket={!!ticketId} />
      : <header className={ticketId ? 'support-heading support-staff-heading' : 'support-heading'}><h1>{labels.title}</h1>
      {ticketId && <div className='support-staff-heading-actions'>
        <Link className='support-back' href={staffQueueHref(state.queue)}>{labels.back}</Link>
        {ready ? <Button variant='secondary' disabled={state.busy || state.uncertain}
          onClick={() => void perform('heading', () => controller.refresh(), false)}>{labels.refresh}</Button>
          : loadingPage && <Skeleton className='h-11 w-20 rounded-lg' />}
      </div>}
    </header>)}
    <span className='sr-only' role='status'>{loadingPage ? labels.loading : ''}</span>
    {loadingPage && <div className='support-body-pending' aria-busy='true'>
      <GeneralSupportBodySkeleton locale={locale} ticket={!!ticketId} mode={mode} />
    </div>}
    {state.loadingMore && <p role='status'>{labels.loading}</p>}
    {state.notice && state.notice !== 'saved' && <p role='alert' className='support-notice'>{labels[state.notice]}</p>}
    {state.notice === 'saved' && <p role='status'>{labels.saved}</p>}
    {state.uncertain && <div className='support-notice' role='alert'><p>{labels.uncertain}</p>
      <div className='support-actions'><Button ref={retryButton} disabled={state.busy}
        onClick={() => void perform('composer', () => controller.retry())}>{labels.retry}</Button>
        <Button variant='secondary' disabled={state.busy} onClick={() => void perform('heading', () => controller.refresh(), false)}>{labels.discard}</Button></div>
    </div>}
    <div ref={privateContent} hidden={!ready} className={!requester ? 'support-case-desk' : undefined}
      data-support-view={!requester ? ticketId ? 'ticket' : 'inbox' : undefined}>
      {ready && <>
        {!ticketId && <div className='support-toolbar'>
          <Button variant='secondary' disabled={state.busy || state.uncertain || state.history === 'loading'}
            onClick={() => void perform('heading', () => controller.refresh(), false)}>{labels.refresh}</Button>
          {state.binding?.manageAccess && !ticketId && <Button variant='secondary' disabled={busy}
            onClick={() => state.accessOpen ? controller.closeAccess() : void controller.loadAccess()}>
            {state.accessOpen ? labels.closeAccess : labels.manageAccess}</Button>}
        </div>}
        {state.accessOpen && <AccessPanel state={state} controller={controller} labels={labels} disabled={busy} perform={perform} />}
        {!requester && <StaffQueuePanel state={state} controller={controller} labels={labels}
          locale={locale} disabled={busy} detail={!!ticketId} />}
        {state.view ? <TicketDetail state={state} controller={controller} labels={labels} locale={locale}
          disabled={busy} perform={perform} history={history}
          onRefresh={() => void perform('heading', () => controller.refresh(), false)} /> : !requester ?
          <section className='support-selection support-glass support-glass-reading' aria-label={labels.requestDetails}>
            <p>{labels.select}</p>
          </section> : <>
          <CreateRequest state={state} controller={controller} labels={labels} disabled={busy}
            onCreate={() => void perform('composer', () => controller.create())} />
          <section className='support-list-section' aria-labelledby='general-support-list-title' aria-busy={loadingHistory}>
            <h2 id='general-support-list-title' tabIndex={-1} data-support-focus='heading'>{labels.history}</h2>
            {loadingHistory && <CustomerSupportHistorySkeleton />}
            {state.history === 'unavailable' && !state.busy && !state.uncertain && state.notice !== 'saved'
              && <p role='alert'>{labels.unavailable}</p>}
            {state.history === 'ready' && (!state.tickets.length
              ? <p className='support-empty'>{labels.empty}</p>
              : <ul className='support-list'>
                {state.tickets.map(ticket => <li key={ticket.id}>
                  <Link href={`${base}/${ticket.id}`} className='support-ticket-link'>
                    <strong>{ticket.subject}</strong><span className='support-status' data-status={ticket.status}>{labels[ticket.status]}</span>
                    <span className='support-secondary'>{labels.updated}: <Timestamp value={ticket.updatedAt} locale={locale} /></span>
                  </Link>
                </li>)}
              </ul>)}
            {state.nextAfterId && <Button variant='secondary' disabled={busy} onClick={() => void controller.moreTickets()}>{labels.loadMore}</Button>}
          </section>
        </>}
      </>}
    </div>
    {state.phase === 'error' && <Button variant='secondary' onClick={() => void perform('heading', () => controller.refresh(), false)}>{labels.refresh}</Button>}
    {state.phase === 'unavailable' && <Button variant='secondary' onClick={() => void parent.resume()}>{labels.refresh}</Button>}
  </section>;
}

function StaffQueuePanel({ state, controller, labels, locale, disabled, detail }: {
  state: SupportSnapshot; controller: GeneralSupportController; labels: GeneralSupportLabels; locale: Locale;
  disabled: boolean; detail: boolean;
}) {
  const admin = state.binding?.manageAccess;
  const filters: StaffQueue[] = ['all', 'active', 'available', admin ? 'needsApproval' : 'myRequests', 'myWork'];
  return <section className='support-list-section support-case-queue support-glass support-glass-reading' data-detail={detail || undefined}
    aria-labelledby='general-support-queue-title' aria-busy={state.queueStatus === 'loading'}>
    <h2 id='general-support-queue-title' tabIndex={-1} data-support-focus={detail ? undefined : 'heading'}>{labels.inbox}</h2>
    <div className='support-queue-filters' role='group' aria-label={labels.queue.filter}>
      {filters.map(queue => <Button key={queue} variant={state.queue === queue ? 'primary' : 'secondary'}
        aria-pressed={state.queue === queue} disabled={disabled}
        onClick={() => void controller.changeQueue(queue)}>{labels.queue[queue]}</Button>)}
    </div>
    {state.queueStatus === 'loading' && <p role='status'>{labels.loading}</p>}
    {state.queueStatus === 'unavailable' && <p role='alert'>{labels.unavailable}</p>}
    {state.queueStatus === 'ready' && !state.tickets.length && <p className='support-empty'>{labels.queue.empty}</p>}
    {!!state.tickets.length && <ul className='support-list'>
      {state.tickets.map(ticket => <li key={ticket.id}><StaffQueueLink ticket={ticket} labels={labels}
        locale={locale} queue={state.queue} current={state.ticketId === ticket.id} disabled={disabled} /></li>)}
    </ul>}
    {state.nextAfterId && state.queueStatus === 'ready' && <Button variant='secondary' disabled={disabled}
      onClick={() => void controller.moreTickets()}>{labels.loadMore}</Button>}
    {state.queueStatus === 'unavailable' && <Button variant='secondary' disabled={disabled}
      onClick={() => void controller.changeQueue(state.queue)}>{labels.refresh}</Button>}
  </section>;
}

function StaffQueueLink({ ticket, labels, locale, current, queue, disabled }: {
  ticket: Ticket; labels: GeneralSupportLabels; locale: Locale; current: boolean; queue: StaffQueue; disabled: boolean;
}) {
  return <Link href={staffQueueHref(queue, ticket.id)} className='support-ticket-link'
    aria-current={current ? 'page' : undefined} aria-disabled={disabled || undefined}
    onClick={event => { if (disabled) event.preventDefault(); }}>
    <strong>{ticket.subject}</strong>
    <span className='support-ticket-requester'>
      <span className='support-status' data-status={ticket.status}>{labels[ticket.status]}</span>
      <span><span className='sr-only'>{labels.requester} </span>{ticket.requester.fullName ?? labels.nameUnavailable}</span>
    </span>
    <span className='support-secondary support-ticket-assignment'>
      <span><span className='sr-only'>{labels.assignedTo} </span><StaffName person={ticket.assignee} labels={labels} /></span>
      <Timestamp value={ticket.updatedAt} locale={locale} />
    </span>
  </Link>;
}

function StaffName({ person, labels }: { person: StaffIdentity | null; labels: GeneralSupportLabels }) {
  // This is retained assignment responsibility, not proof of current staff authority.
  return person ? <>{person.fullName ?? labels.nameUnavailable}</> : <>{labels.unassigned}</>;
}
function MessageAuthor({ message, viewer, labels }: { message: Message; viewer: string; labels: GeneralSupportLabels }) {
  const author = message.author;
  const role = author.role === 'admin' ? labels.admin : author.role === 'staff' ? labels.staff : labels.requester;
  return <><strong>{author.fullName ?? labels.nameUnavailable}</strong><span>{role}{author.userId === viewer ? ` · ${labels.you}` : ''}</span></>;
}
function CreateRequest({ state, controller, labels, disabled, onCreate }: {
  state: SupportSnapshot; controller: GeneralSupportController; labels: GeneralSupportLabels; disabled: boolean; onCreate(): void;
}) {
  return <section className='support-compose'><h2>{labels.newRequest}</h2>
    <form name='general-support-create' onSubmit={event => {
      event.preventDefault(); onCreate();
    }}>
      <TextField name='subject' label={labels.subject} required maxLength={512} disabled={disabled} autoComplete='off'
        value={state.subject} onChange={event => controller.edit({ subject: event.target.value })} />
      <MessageField label={labels.message} value={state.body} disabled={disabled} onChange={body => controller.edit({ body })} />
      <p className='support-secondary'>{labels.privacy}</p><p className='support-secondary'>{labels.replyHere}</p>
      <Button type='submit' disabled={disabled}>{state.busy ? labels.saving : labels.sendRequest}</Button>
    </form>
  </section>;
}
function TicketDetail({ state, controller, labels, locale, disabled, perform, history, onRefresh }: {
  state: SupportSnapshot; controller: GeneralSupportController; labels: GeneralSupportLabels; locale: Locale; disabled: boolean; perform: Perform;
  history: RefObject<HTMLElement | null>;
  onRefresh(): void;
}) {
  const view = state.view!;
  const assignmentId = useId();
  const requester = state.binding?.mode === 'requester';
  const admin = state.binding?.mode === 'staff' && state.binding.manageAccess && view.permissions.assign;
  const hasGaps = view.messages.some((message, index) => index > 0
    && BigInt(message.number) > BigInt(view.messages[index - 1].number) + BigInt(1));
  return <article className={requester ? 'support-detail' : 'support-detail support-glass support-glass-reading'}>
    {requester ? <header className='support-ticket-heading support-requester-heading'>
      <div className='support-requester-actions'>
        <Link className='support-back' href='/account/support'>{labels.back}</Link>
        <Button variant='secondary' disabled={state.busy || state.uncertain || state.history === 'loading'}
          onClick={onRefresh}>{labels.refresh}</Button>
      </div>
      <h1 tabIndex={-1} data-support-focus='heading'>{view.ticket.subject}</h1>
      <div className='support-requester-details'>
        <span className='support-status' data-status={view.ticket.status}>{labels[view.ticket.status]}</span>
        <details>
          <summary>{labels.requestDetails}</summary>
          <dl className='support-facts'>
            <div><dt>{labels.created}</dt><dd><Timestamp value={view.ticket.createdAt} locale={locale} /></dd></div>
            <div><dt>{labels.updated}</dt><dd><Timestamp value={view.ticket.updatedAt} locale={locale} /></dd></div>
          </dl>
        </details>
      </div>
    </header> : <header className='support-ticket-heading'><h2 tabIndex={-1} data-support-focus='heading'>{view.ticket.subject}</h2>
      <span className='support-status' data-status={view.ticket.status}>{labels[view.ticket.status]}</span>
      <dl className='support-facts'><div className='support-ticket-timestamp'><dt>{labels.created}</dt><dd><Timestamp value={view.ticket.createdAt} locale={locale} /></dd></div>
        <div className='support-ticket-timestamp'><dt>{labels.updated}</dt><dd><Timestamp value={view.ticket.updatedAt} locale={locale} /></dd></div>
        {state.binding?.mode === 'staff' && <><div><dt>{labels.requester}</dt><dd>{view.ticket.requester.fullName ?? labels.nameUnavailable}</dd></div>
          <div><dt>{labels.assignedTo}</dt><dd><StaffName person={view.ticket.assignee} labels={labels} /></dd></div></>}
      </dl>
    </header>}
    <div className='support-detail-grid'>
      {!requester && <TicketActions state={state} controller={controller} labels={labels} locale={locale}
        disabled={disabled} perform={perform} assignmentId={assignmentId} admin={admin} />}
      <div className='support-conversation'>
      <section ref={history} className='support-history' tabIndex={0} aria-label={labels.message}>
        <ol className='support-messages'>{view.messages.flatMap((message, index) => {
          const previous = view.messages[index - 1];
          const gap = previous && BigInt(message.number) > BigInt(previous.number) + BigInt(1);
          return [gap && <li key={`gap-${previous.number}-${message.number}`} className='support-message-gap'>
            <Button variant='secondary' disabled={disabled || !view.nextAfter} onClick={() => void controller.moreMessages()}>{labels.earlierMessages}</Button>
          </li>, <li key={message.id} className='support-message' data-support-message-number={message.number}>
            <header><MessageAuthor message={message} viewer={state.binding!.userId} labels={labels} />
              <Timestamp value={message.createdAt} locale={locale} /></header><p className='support-message-body'>{message.body}</p>
          </li>];
        })}</ol>
        {view.nextAfter && !hasGaps && <Button variant='secondary' disabled={disabled} onClick={() => void controller.moreMessages()}>{labels.earlierMessages}</Button>}
      </section>
      {view.ticket.status === 'resolved' && <p className='support-secondary'>{labels.resolvedHint}</p>}
      <form name='general-support-reply' className='support-compose' onSubmit={event => { event.preventDefault(); void perform('composer', () => controller.reply()); }}>
        <MessageField label={labels.reply} value={state.body} disabled={disabled} rows={requester ? 5 : 2} data-support-focus='composer' onChange={body => controller.edit({ body })} />
        <p className='support-secondary'>{labels.privacy}</p>
        <Button type='submit' disabled={disabled}>{state.busy ? labels.saving : labels.sendReply}</Button>
      </form>
    </div>
      {requester && view.permissions.requester && view.ticket.status === 'resolved'
        && <aside className='support-ticket-actions' aria-label={labels.actions}>
          <Button disabled={disabled} onClick={() => void perform('heading', () => controller.reopen())}>{labels.reopen}</Button>
        </aside>}
    </div>
  </article>;
}
function TicketActions({ state, controller, labels, locale, disabled, perform, assignmentId, admin }: {
  state: SupportSnapshot; controller: GeneralSupportController; labels: GeneralSupportLabels; locale: Locale;
  disabled: boolean; perform: Perform; assignmentId: string; admin: boolean;
}) {
  const view = state.view!;
  return <aside className='support-ticket-actions' aria-label={labels.actions}>
    <ClaimPanel state={state} controller={controller} labels={labels} locale={locale}
      disabled={disabled} perform={perform} admin={admin} />
    {view.permissions.resolve && view.ticket.status === 'open'
      && <Button disabled={disabled} onClick={() => void perform('heading', () => controller.resolve())}>{labels.resolve}</Button>}
    {admin && <section className='support-assignment'>
      {!state.staffOpen ? <Button variant='secondary' disabled={disabled} onClick={() => void controller.loadStaff()}>{labels.assign}</Button> : <>
        {state.staff.length ? <form name='general-support-assignment' onSubmit={event => { event.preventDefault(); void perform('heading', () => controller.assign()); }}>
          <label className='support-field' htmlFor={assignmentId}>{labels.assignTo}<NativeSelect id={assignmentId} name='targetUserId' containerClassName='w-full'
            required disabled={disabled} value={state.selectedStaff} onChange={event => controller.edit({ selectedStaff: event.target.value })}>
            <option value=''>{labels.assignTo}</option>{state.staff.map(person => <option key={person.userId} value={person.userId}>
              {person.fullName ?? labels.nameUnavailable} · {labels[person.role]}</option>)}
          </NativeSelect></label><Button type='submit' disabled={disabled}>{labels.assign}</Button>
        </form> : <p>{labels.noStaff}</p>}
        {state.nextStaff && <Button variant='secondary' disabled={disabled} onClick={() => void controller.loadStaff(true)}>{labels.loadMore}</Button>}
      </>}
    </section>}
  </aside>;
}

function ClaimPanel({ state, controller, labels, locale, disabled, perform, admin }: {
  state: SupportSnapshot; controller: GeneralSupportController; labels: GeneralSupportLabels; locale: Locale;
  disabled: boolean; perform: Perform; admin: boolean;
}) {
  const ticket = state.view!.ticket;
  const available = ticket.status === 'open' && ticket.assignee === null;
  const claims = state.claims?.claims ?? [];
  if (admin && !available) return null;
  if (!admin && !available && !claims.length && state.claimStatus !== 'loading') return null;
  return <section className='support-claims' aria-label={labels.claim.title}>
    {admin && <Button disabled={disabled} onClick={() => void perform('heading', () => controller.claimForSelf())}>{labels.claim.self}</Button>}
    {state.claimStatus === 'loading' && <p role='status'>{labels.loading}</p>}
    {state.claimStatus === 'unavailable' && <>
      <p role='alert'>{labels.claim.unavailable}</p>
      <Button variant='secondary' disabled={disabled} onClick={() => void controller.loadClaims()}>{labels.refresh}</Button>
    </>}
    {state.claimStatus === 'ready' && (admin ? <>
      {claims.length > 0 && <details className='support-claim-review'>
        <summary>{labels.claim.title}</summary>
        <ul className='support-claim-list'>{claims.map(claim => claim.requester && <li key={claim.claimId}>
        <strong>{claim.requester.fullName ?? labels.nameUnavailable}</strong>
        <Timestamp value={claim.requestedAt} locale={locale} />
        {!claim.eligibleToApprove && <p className='support-secondary'>{labels.claim.noLongerEligible}</p>}
        <div className='support-claim-actions'>
          <Button disabled={disabled || !claim.eligibleToApprove}
            onClick={() => void perform('heading', () => controller.decideClaim(claim, 'approved'))}>{labels.claim.approve}</Button>
          <Button variant='secondary' disabled={disabled}
            onClick={() => void perform('heading', () => controller.decideClaim(claim, 'declined'))}>{labels.claim.decline}</Button>
        </div>
        </li>)}</ul>
        {state.claims?.nextAfterId && <Button variant='secondary' disabled={disabled}
          onClick={() => void controller.loadClaims(true)}>{labels.loadMore}</Button>}
      </details>}
      {!claims.length && <p className='support-secondary'>{labels.claim.empty}</p>}
    </> : <>
      {claims[0] && <p role='status'><strong>{labels.claim[claims[0].state]}</strong></p>}
      {available && !claims.some(claim => claim.state === 'pending') && <Button disabled={disabled}
        onClick={() => void perform('heading', () => controller.requestClaim())}>{labels.claim.request}</Button>}
    </>)}
  </section>;
}

function AccessPanel({ state, controller, labels, disabled, perform }: {
  state: SupportSnapshot; controller: GeneralSupportController; labels: GeneralSupportLabels; disabled: boolean; perform: Perform;
}) {
  return <section className='support-access'><h2 tabIndex={-1} data-support-focus='heading'>{labels.accessTitle}</h2><p>{labels.accessIntro}</p>
    {state.access && !state.access.members.length && <p>{labels.noStaff}</p>}
    {state.access && <ul className='support-access-list'>{state.access.members.map(member => <AccessRow
      key={`${member.userId}:${member.accessRevision}:${member.approved}`} member={member} labels={labels} disabled={disabled}
      submit={() => void perform('heading', () => controller.setAccess(member), false)} />)}</ul>}
    {state.access?.nextAfterUserId && <Button variant='secondary' disabled={disabled} onClick={() => void controller.loadAccess(true)}>{labels.loadMore}</Button>}
  </section>;
}
function AccessRow({ member, labels, disabled, submit }: {
  member: AccessMember; labels: GeneralSupportLabels; disabled: boolean; submit(): void;
}) {
  const confirmId = useId();
  return <li><div><strong>{member.fullName ?? labels.nameUnavailable}</strong><span>{labels.staff} · {member.approved ? labels.active : labels.suspended}</span></div>
    <form name='general-support-access' onSubmit={event => { event.preventDefault(); submit(); }}>
      <label className='support-check' htmlFor={confirmId}><input id={confirmId} name='confirm' type='checkbox' required disabled={disabled} />{labels.confirmAccess}</label>
      <Button type='submit' variant='secondary' disabled={disabled}>{member.approved ? labels.revokeAccess : labels.grantAccess}</Button>
    </form>
  </li>;
}
