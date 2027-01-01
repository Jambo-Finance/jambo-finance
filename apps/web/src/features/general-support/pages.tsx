'use client';

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { AppWindow, ArrowLeft, ArrowRight, ChevronRight, CircleHelp, Info, KeyRound, ListFilter, LockKeyhole, Mail, MessageCircle, MessagesSquare, PenLine, ReceiptText, RefreshCw, Send, UserRound } from 'lucide-react';
import { Skeleton } from '@/components/feedback/skeleton';
import { Button } from '@/components/controls/button';
import { NativeSelect } from '@/components/controls/native-select';
import { TextField } from '@/components/controls/text-field';
import { Timestamp } from '@/components/formatting/timestamp';
import { MessageField } from './message-field';
import { SupportTopics, TicketNextAction, type SupportTopic } from './ticket-next-action';
import './guest-support.css';
import { generalSupportCategories, supportCategoryRequiresDetails } from '../../lib/general-support-topics';
import { guestSupportLabels, type GuestSupportLabels } from './guest-labels';
import { FounderRecoveryPanel } from './recovery-panel';
import recoveryEn from '../../../message-catalogs/general-support/recovery/en.json';
import recoverySw from '../../../message-catalogs/general-support/recovery/sw.json';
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
  return <CustomerSupportLayout>
    <SupportPage parent={parent} locale={locale} mode='requester' />
  </CustomerSupportLayout>;
}

function SupportPage({ parent, locale, mode, ticketId, queue }: {
  parent: SupportPageParent; locale: Locale; mode: Binding['mode']; ticketId?: string; queue?: StaffQueue;
}) {
  const router = useRouter();
  const privateContent = useRef<HTMLDivElement>(null);
  const history = useRef<HTMLElement>(null);
  const openedHistory = useRef<HTMLElement | null>(null);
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
    // Start an answered request at the reply. A saved reading position takes precedence.
    if (openedHistory.current !== region) {
      openedHistory.current = region;
      const role = state.view?.messages.at(-1)?.author.role;
      if (state.binding?.mode === 'requester' && !state.view?.nextAfter && (role === 'staff' || role === 'admin')) {
        const reply = region.querySelector('[data-support-message-number]:last-child');
        if (reply) region.scrollTop += reply.getBoundingClientRect().top - region.getBoundingClientRect().top;
      }
    }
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
    {!(requester && ready && (!ticketId || state.view)) && (requester ? <CustomerSupportHeading locale={locale} ticket={!!ticketId} />
      : <header className={ticketId ? 'support-heading support-staff-heading' : 'support-heading'}><h1>{labels.title}</h1>
      {ticketId && <div className='support-staff-heading-actions'>
        <Link className='support-back' href={staffQueueHref(state.queue)}><ArrowLeft aria-hidden size={18} />{labels.back}</Link>
        {ready ? <Button variant='secondary' className='support-desk-refresh' title={labels.refresh}
          disabled={state.busy || state.uncertain} onClick={() => void perform('heading', () => controller.refresh(), false)}>
          <RefreshCw aria-hidden size={17} /><span>{labels.refresh}</span>
        </Button> : loadingPage && <Skeleton className='size-11 rounded-lg' />}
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
    <div ref={privateContent} hidden={!ready} className={requester ? 'support-guided-customer' : 'support-case-desk'}
      data-support-view={!requester ? ticketId ? 'ticket' : 'inbox' : undefined}>
      {ready && <>
        {!requester && !ticketId && <div className='support-toolbar'>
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
          disabled={busy} perform={perform} history={history} currentBinding={parent.binding}
          onRefresh={() => void perform('heading', () => controller.refresh(), false)} /> : !requester ?
          <section className='support-selection support-glass support-glass-reading' aria-label={labels.requestDetails}>
            <p>{labels.select}</p>
          </section> : <>
          <CreateRequest state={state} controller={controller} labels={labels} topicLabels={guestSupportLabels[locale]} disabled={busy}
            onCreate={() => void perform('composer', () => controller.create())} />
          <section className='support-list-section' aria-labelledby='general-support-list-title' aria-busy={loadingHistory}>
            <div className='flex flex-wrap items-center justify-between gap-3'>
              <h2 id='general-support-list-title' tabIndex={-1} data-support-focus='heading'>{labels.history}</h2>
              <Button variant='secondary' disabled={state.busy || state.uncertain || loadingHistory}
                onClick={() => void perform('heading', () => controller.refresh(), false)}>{labels.refresh}</Button>
            </div>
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
  const choices = <div className='support-queue-filters' role='group' aria-label={labels.queue.filter}>
      {filters.map(queue => <Button key={queue} variant={state.queue === queue ? 'primary' : 'secondary'}
        aria-pressed={state.queue === queue} disabled={disabled}
        onClick={() => void controller.changeQueue(queue)}>{labels.queue[queue]}</Button>)}
    </div>;
  return <section className='support-list-section support-case-queue' data-detail={detail || undefined}
    aria-labelledby='general-support-queue-title' aria-busy={state.queueStatus === 'loading'}>
    <h2 id='general-support-queue-title' tabIndex={-1} data-support-focus={detail ? undefined : 'heading'}>{labels.inbox}</h2>
    {detail ? <details className='support-filter-menu' data-all={state.queue === 'all' || undefined}>
      <summary title={labels.queue.filter}><ListFilter size={18} aria-hidden /><span>{labels.queue[state.queue]}</span></summary>
      {choices}
    </details> : choices}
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

function staffTicketTitle(ticket: Ticket, locale: Locale) {
  // Compact the standard prompt only. A custom subject remains the primary title.
  if (ticket.issue === 'lostAuthenticator' && (ticket.subject === guestSupportLabels.en.lostAuthenticator
      || ticket.subject === guestSupportLabels.sw.lostAuthenticator)) {
    return locale === 'sw' ? recoverySw.founder : recoveryEn.founder;
  }
  return ticket.subject;
}

function staffRequester(ticket: Ticket, locale: Locale, labels: GeneralSupportLabels) {
  return ticket.requester.fullName ?? (ticket.requester.role === 'guest' ? guestSupportLabels[locale].guest : labels.nameUnavailable);
}

// Preset subjects select artwork only. The stored issue and permissions still govern actions.
function TicketIcon({ ticket, size }: { ticket: Ticket; size: number }) {
  const Icon = ticket.issue === 'lostAuthenticator' || ticket.category === 'lostAuthenticator' ? KeyRound
    : ticket.category === 'lostEmail' || ticket.category === 'missingCode' ? Mail
    : ticket.subject === guestSupportLabels.en.fees || ticket.subject === guestSupportLabels.sw.fees ? ReceiptText
    : ticket.subject === guestSupportLabels.en.website || ticket.subject === guestSupportLabels.sw.website ? AppWindow
    : CircleHelp;
  return <Icon aria-hidden size={size} />;
}

function RequestReference({ ticket, locale }: { ticket: Ticket; locale: Locale }) {
  return <div className='support-request-reference'>
    <dt>{guestSupportLabels[locale].reference}</dt>
    <dd><code>{ticket.id}</code></dd>
  </div>;
}

function StaffQueueLink({ ticket, labels, locale, current, queue, disabled }: {
  ticket: Ticket; labels: GeneralSupportLabels; locale: Locale; current: boolean; queue: StaffQueue; disabled: boolean;
}) {
  return <Link href={staffQueueHref(queue, ticket.id)} className='support-ticket-link'
    aria-current={current ? 'page' : undefined} aria-disabled={disabled || undefined}
    onClick={event => { if (disabled) event.preventDefault(); }}>
    <TicketIcon ticket={ticket} size={19} />
    <span className='support-ticket-summary'>
      <strong>{staffTicketTitle(ticket, locale)}</strong>
      <span className='support-ticket-requester'>
        <span><span className='sr-only'>{labels.requester} </span>{staffRequester(ticket, locale, labels)}</span>
        <span aria-hidden> · </span><span>{labels[ticket.status]}</span>
      </span>
      <span className='support-secondary support-ticket-assignment'>
        <span><span className='sr-only'>{labels.assignedTo} </span><StaffName person={ticket.assignee} labels={labels} /></span>
        <Timestamp value={ticket.updatedAt} locale={locale} />
      </span>
    </span>
    <ChevronRight aria-hidden size={17} />
  </Link>;
}

function StaffName({ person, labels }: { person: StaffIdentity | null; labels: GeneralSupportLabels }) {
  // This is retained assignment responsibility, not proof of current staff authority.
  return person ? <>{person.fullName ?? labels.nameUnavailable}</> : <>{labels.unassigned}</>;
}
function MessageAuthor({ message, viewer, labels }: { message: Message; viewer: string; labels: GeneralSupportLabels }) {
  const author = message.author;
  if (author.role === 'requester' && author.userId === viewer) return <strong>{labels.you}</strong>;
  const role = author.role === 'admin' ? labels.admin : author.role === 'staff' ? labels.staff : labels.requester;
  return <><strong>{author.fullName ?? labels.nameUnavailable}</strong><span>{role}{author.userId === viewer ? ` · ${labels.you}` : ''}</span></>;
}
function CreateRequest({ state, controller, labels, topicLabels, disabled, onCreate }: {
  state: SupportSnapshot; controller: GeneralSupportController; labels: GeneralSupportLabels;
  topicLabels: GuestSupportLabels; disabled: boolean; onCreate(): void;
}) {
  const [topic, setTopic] = useState<SupportTopic | ''>(state.category === 'generalQuestion' ? 'new' : state.category ? 'signIn' : '');
  const [step, setStep] = useState<'topic' | 'issue' | 'message'>(state.category ? 'message' : 'topic');
  const form = useRef<HTMLFormElement>(null);
  const changed = useRef(false);
  const needsDetails = supportCategoryRequiresDetails(state.category);
  const guide = labels.guided;
  function show(next: typeof step) {
    changed.current = true;
    setStep(next);
  }
  useLayoutEffect(() => {
    if (!changed.current) return;
    changed.current = false;
    form.current?.querySelector<HTMLElement>('input:checked, fieldset:not(:has(:checked)) input, input[name=subject], textarea')?.focus();
  }, [step]);
  function choose(value: SupportTopic) {
    if (value === topic) return;
    setTopic(value);
    const subject = value === 'website' || value === 'fees' ? topicLabels[value] : '';
    const body = value === 'website' ? topicLabels.websiteMessage : value === 'fees' ? topicLabels.feesMessage : '';
    // Never replace a customer's edits when switching suggestions.
    controller.edit({
      category: value === 'signIn' ? null : 'generalQuestion',
      ...(!state.subject || state.subject === topicLabels.fees || state.subject === topicLabels.website ? { subject } : {}),
      ...(!state.body || state.body === topicLabels.feesMessage || state.body === topicLabels.websiteMessage ? { body } : {}),
    });
  }
  return <div className='general-support guided-shell' data-guided-picker={step === 'topic' || undefined}>
    <header className='guided-intro'>
      <span className='guided-eyebrow'><MessagesSquare size={19} aria-hidden='true' />{guide.profile}</span>
      <h1>{topicLabels.welcome}</h1><p>{guide.intro}</p>
      <a href='#general-support-list-title' className='guided-existing'>{labels.history}<ArrowRight size={18} aria-hidden='true' /></a>
    </header>
    <div className='guided-workspace'>
      <div className='guided-panel'>
        <form className='guided-picker' name='general-support-create' ref={form}
          onSubmit={event => {
            event.preventDefault();
            if (disabled) return;
            if (step === 'message') onCreate();
            else show(step === 'topic' && topic === 'signIn' ? 'issue' : 'message');
          }}>
          {step === 'topic' ? <fieldset className='min-w-0'>
            <legend>{topicLabels.chooseTopic}</legend>
            <SupportTopics labels={topicLabels} account={guide} value={topic} onChange={choose} disabled={disabled} />
          </fieldset> : <>
            <Button variant='secondary' className='justify-self-start' disabled={disabled}
              onClick={() => show(step === 'message' && topic === 'signIn' ? 'issue' : 'topic')}>{topicLabels.changeIssue}</Button>
            {step === 'issue' ? <fieldset className='grid min-w-0 gap-2'>
              <legend>{labels.chooseTopic}</legend>
              {generalSupportCategories.filter(category => category !== 'generalQuestion').map(category =>
                <label className='support-check min-h-11 items-start rounded-lg border border-border p-3' key={category}>
                  <input type='radio' name='supportCategory' value={category} required disabled={disabled}
                    checked={state.category === category} onChange={() => controller.edit({ category })} />
                  <span><strong className='block'>{topicLabels[category]}</strong>
                    <span className='block font-normal'>{topicLabels.topicDescriptions[category]}</span></span>
                </label>)}
            </fieldset> : <>
              <h2>{state.category && state.category !== 'generalQuestion' ? topicLabels[state.category] : labels.newRequest}</h2>
              {(needsDetails || !!state.subject) && <TextField name='subject' label={labels.subject} required={needsDetails}
                maxLength={512} disabled={disabled} autoComplete='off' value={state.subject}
                onChange={event => controller.edit({ subject: event.target.value })} />}
              {!needsDetails && <p>{topicLabels.presetHint}</p>}
              <MessageField label={needsDetails ? labels.message : topicLabels.detailsOptional} required={needsDetails}
                value={state.body} disabled={disabled} onChange={body => controller.edit({ body })} />
              <p className='support-secondary'>{labels.replyHere}</p>
            </>}
          </>}
          <Button type='submit' className='guided-continue' disabled={disabled || (step === 'topic' ? !topic : !state.category)}>
            {step === 'message' ? state.busy ? labels.saving : labels.sendRequest : topicLabels.continue}
            <ArrowRight size={19} aria-hidden='true' />
          </Button>
          <p className='guided-privacy'><LockKeyhole size={16} aria-hidden='true' />{labels.privacy}</p>
        </form>
      </div>
    </div>
  </div>;
}
function TicketDetail({ state, controller, labels, locale, disabled, perform, history, currentBinding, onRefresh }: {
  state: SupportSnapshot; controller: GeneralSupportController; labels: GeneralSupportLabels; locale: Locale; disabled: boolean; perform: Perform;
  history: RefObject<HTMLElement | null>;
  currentBinding(): Binding | null;
  onRefresh(): void;
}) {
  const view = state.view!;
  const assignmentId = useId();
  const replyId = useId();
  const requester = state.binding?.mode === 'requester';
  const admin = state.binding?.mode === 'staff' && state.binding.manageAccess && view.permissions.assign;
  const hasGaps = view.messages.some((message, index) => index > 0
    && BigInt(message.number) > BigInt(view.messages[index - 1].number) + BigInt(1));
  const topic = view.ticket.issue ?? view.ticket.category;
  const topicName = topic ? guestSupportLabels[locale][topic] : labels.nextAction.unclassified;
  const resolved = view.ticket.status === 'resolved';
  const assignee = view.ticket.assignee;
  const reviewOnly = topic === 'lostEmail' || topic === 'lostAuthenticator';
  function draftReply(body: string) {
    const field = document.getElementById(replyId);
    if (document.hidden || !admin || disabled || resolved || state.body || state.phase !== 'ready'
      || state.ticketId !== view.ticket.id || controller.getSnapshot() !== state || !sameBinding(currentBinding(), state.binding)
      || !(field instanceof HTMLTextAreaElement) || field.form?.name !== 'general-support-reply'
      || field.readOnly || field.matches(':disabled') || field.value || field.closest('[hidden], [inert]')) return false;
    controller.edit({ body });
    if (controller.getSnapshot().body !== body) return false;
    field.focus();
    return true;
  }
  const lastRole = !state.uncertain && !hasGaps && !view.nextAfter ? view.messages.at(-1)?.author.role : undefined;
  const receivedReply = lastRole === 'staff' || lastRole === 'admin';
  const activity = resolved || reviewOnly || !lastRole ? labels.nextAction.title
    : receivedReply ? labels.nextAction.replied : labels.nextAction.waitingTitle;
  const answered = !!assignee && !resolved && !reviewOnly && receivedReply && (!topic || topic === 'generalQuestion');
  const subject = staffTicketTitle(view.ticket, locale);
  const pickup = !resolved && !assignee && (!topic || topic === 'generalQuestion');
  // Only the read-only disclosure belongs beside the requester and status.
  const inlineDetails = pickup && !admin && !view.permissions.resolve;
  const actionsInHeading = admin && assignee && view.ticket.issue === 'lostAuthenticator' && !resolved;
  const actions = <TicketActions state={state} controller={controller} labels={labels} locale={locale}
        disabled={disabled} perform={perform} assignmentId={assignmentId} admin={admin} pickupTopic={pickup ? topicName : undefined} />;
  const nextStep = <TicketNextAction subject={subject} labels={labels.nextAction} title={pickup ? labels.unassigned : answered ? activity : undefined}
    topic={answered || pickup ? undefined : topicName}
    responsible={resolved || answered ? labels.nextAction.requester : assignee ? assignee.fullName ?? labels.nameUnavailable : labels.nextAction.admin}
    detail={resolved ? labels.nextAction.staffResolved : topic === 'lostAuthenticator'
      ? (locale === 'sw' ? recoverySw : recoveryEn).reviewGuidance : reviewOnly ? labels.nextAction.reviewOnly
        : assignee ? labels.nextAction.staff : labels.nextAction.unassigned}>
    {pickup && <ClaimPanel state={state} controller={controller} labels={labels} locale={locale}
      disabled={disabled} perform={perform} admin={admin} />}
    {!resolved && (assignee || reviewOnly) &&
      <Button asChild><a className='support-desk-reply' href={`#${replyId}`}>{labels.reply}<MessageCircle aria-hidden size={18} /></a></Button>}
  </TicketNextAction>;
  return <article className='support-detail'>
    {requester ? <>
    <nav className='support-request-nav' aria-label={labels.history}>
      <Link href='/account/support#general-support-list-title'>{labels.history}<ChevronRight size={18} aria-hidden /></Link>
      <span aria-current='page'><TicketIcon ticket={view.ticket} size={18} /><span>{view.ticket.subject}<small>{labels[view.ticket.status]}</small></span><ChevronRight size={18} aria-hidden /></span>
      <Link href='/account/support'><PenLine aria-hidden size={18} />{labels.newRequest}<ChevronRight size={18} aria-hidden /></Link>
    </nav>
    <div className='support-request-summary'>
      <header className='support-ticket-heading support-requester-heading'>
        <div className='support-requester-actions'>
          <Link className='support-back inline-flex items-center gap-2' href='/account/support#general-support-list-title'>
            <ArrowLeft size={17} aria-hidden />{labels.history}
          </Link>
          <span className='support-status' data-status={view.ticket.status}>{labels[view.ticket.status]}</span>
          <Button variant='secondary' disabled={state.busy || state.uncertain || state.history === 'loading'}
            className='support-refresh-ticket' title={labels.refresh} onClick={onRefresh}>
            <RefreshCw aria-hidden size={17} /><span>{labels.refresh}</span>
          </Button>
        </div>
        <h1 tabIndex={-1} data-support-focus='heading'>{view.ticket.subject}</h1>
        <div className='support-request-meta'>
          {assignee && <span><UserRound size={17} aria-hidden />
            <span className='flex flex-wrap gap-x-1.5'>{labels.assignedTo} <strong>{assignee.fullName ?? labels.nameUnavailable}</strong></span>
          </span>}
          <details className='support-requester-details'>
            <summary title={labels.requestDetails}><CircleHelp size={19} aria-hidden /><span>{labels.requestDetails}</span></summary>
            <dl className='support-facts'>
              <RequestReference ticket={view.ticket} locale={locale} />
              <div><dt>{labels.nextAction.topic}</dt><dd>{topicName}</dd></div>
              {!assignee && <div><dt>{labels.assignedTo}</dt><dd>{labels.nextAction.team}</dd></div>}
              <div><dt>{labels.created}</dt><dd><Timestamp value={view.ticket.createdAt} locale={locale} /></dd></div>
              <div><dt>{labels.updated}</dt><dd><Timestamp value={view.ticket.updatedAt} locale={locale} /></dd></div>
            </dl>
          </details>
        </div>
      </header>
      <section className='support-customer-next' data-compact-status={!!lastRole && !resolved && !reviewOnly || undefined} data-support-next-action='' aria-label={labels.nextAction.title}>
        <h2>{activity}</h2>
        <p>{resolved ? labels.nextAction.resolved : reviewOnly ? labels.nextAction.reviewOnly
          : receivedReply ? labels.nextAction.repliedHint : labels.nextAction.waiting}</p>
        {resolved && view.permissions.requester ?
          <Button disabled={disabled} onClick={() => void perform('heading', () => controller.reopen())}>{labels.reopen}</Button> :
          !resolved && <Button asChild><a href={`#${replyId}`}>{labels.reply}<MessageCircle size={17} aria-hidden /></a></Button>}
      </section>
    </div>
    </> : <div className='support-work'>
      <header className='support-ticket-heading'>
        <div className='support-work-meta'>
          <span><TicketIcon ticket={view.ticket} size={17} /><span className='sr-only'>{labels.requester} </span>
            {staffRequester(view.ticket, locale, labels)}</span>
          <span className='support-status' data-status={view.ticket.status}>{labels[view.ticket.status]}</span>
          {inlineDetails && actions}
        </div>
        <h2 tabIndex={-1} data-support-focus='heading'>{subject}</h2>
        {!pickup && <div className='support-assignment-row'>
          <dl className='support-facts'>
            <div><dt>{labels.assignedTo}</dt>
              <dd>{assignee && assignee.userId === state.binding?.userId ? labels.you : <StaffName person={assignee} labels={labels} />}</dd>
            </div>
          </dl>
          {actionsInHeading && actions}
        </div>}
      </header>
      {admin && state.binding ? <FounderRecoveryPanel binding={state.binding} ticket={view.ticket} locale={locale}
        disabled={disabled} fallback={nextStep} draftReply={draftReply} replyStarted={!!state.body} /> : nextStep}
      {!actionsInHeading && !inlineDetails && actions}
    </div>}
    <div className='support-detail-grid !grid-cols-1'>
      <div className='support-conversation'>
      <div className='support-conversation-heading'>
        <h2>{labels.conversation}</h2>
        {!view.nextAfter && !hasGaps && <span><MessageCircle aria-hidden size={16} />{view.messages.length}</span>}
      </div>
      <section ref={history} className='support-history' tabIndex={0} aria-label={labels.message}>
        <ol className='support-messages'>{view.messages.flatMap((message, index) => {
          const initials = (requester && message.author.userId === state.binding?.userId ? labels.you : message.author.fullName)?.trim().split(/\s+/).slice(0, 2)
            .map(part => Array.from(part)[0]).join('').toUpperCase();
          const previous = view.messages[index - 1];
          const gap = previous && BigInt(message.number) > BigInt(previous.number) + BigInt(1);
          return [gap && <li key={`gap-${previous.number}-${message.number}`} className='support-message-gap'>
            <Button variant='secondary' disabled={disabled || !view.nextAfter} onClick={() => void controller.moreMessages()}>{labels.earlierMessages}</Button>
          </li>, <li key={message.id} className='support-message' data-support-message-number={message.number}>
            <span aria-hidden className='support-message-avatar'
              data-team={message.author.role === 'admin' || message.author.role === 'staff' || undefined}>
              {initials || <UserRound size={18} />}
            </span>
            <header><MessageAuthor message={message} viewer={state.binding!.userId} labels={labels} />
              <Timestamp value={message.createdAt} locale={locale} /></header><p className='support-message-body'>{message.body}</p>
          </li>];
        })}</ol>
        {view.nextAfter && !hasGaps && <Button variant='secondary' disabled={disabled} onClick={() => void controller.moreMessages()}>{labels.earlierMessages}</Button>}
      </section>
      {!requester && resolved && <p className='support-secondary'>{labels.resolvedHint}</p>}
      <form name='general-support-reply' className='support-compose' onSubmit={event => { event.preventDefault();
        if (!state.body.trim()) {
          document.getElementById(replyId)?.focus();
          return;
        }
        void perform('composer', () => controller.reply()); }}>
        <MessageField id={replyId} label={labels.reply} placeholder={labels.replyPlaceholder} value={state.body} disabled={disabled} rows={requester ? 5 : 2} data-support-focus='composer' onChange={body => controller.edit({ body })} />
        <p className='support-secondary'>{requester ? labels.privacy : guestSupportLabels[locale].privacyHint}</p>
        <Button type='submit' disabled={disabled} aria-disabled={!state.body.trim() || undefined}>{state.busy ? labels.saving : labels.sendReply}
          <Send aria-hidden size={17} /></Button>
      </form>
    </div>
    </div>
  </article>;
}
function TicketActions({ state, controller, labels, locale, disabled, perform, assignmentId, admin, pickupTopic }: {
  state: SupportSnapshot; controller: GeneralSupportController; labels: GeneralSupportLabels; locale: Locale;
  disabled: boolean; perform: Perform; assignmentId: string; admin: boolean; pickupTopic?: string;
}) {
  const view = state.view!;
  return <aside className='support-ticket-actions' aria-label={labels.actions}>
    {!pickupTopic && <ClaimPanel state={state} controller={controller} labels={labels} locale={locale}
      disabled={disabled} perform={perform} admin={admin} />}
    <details className='support-work-dates'>
      <summary>{admin || view.permissions.resolve && view.ticket.status === 'open' ? labels.actions
        : <><Info aria-hidden size={18} /><span>{labels.requestDetails}</span></>}</summary>
      <div className='grid min-w-0 gap-3'>
        {view.permissions.resolve && view.ticket.status === 'open'
          && <Button variant='secondary' disabled={disabled} onClick={() => void perform('heading', () => controller.resolve())}>{labels.resolve}</Button>}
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
        <dl className='support-facts'>
          <RequestReference ticket={view.ticket} locale={locale} />
          {pickupTopic && pickupTopic !== view.ticket.subject &&
            <div><dt>{labels.nextAction.topic}</dt><dd>{pickupTopic}</dd></div>}
          {staffTicketTitle(view.ticket, locale) !== view.ticket.subject &&
            <div><dt>{labels.subject}</dt><dd>{view.ticket.subject}</dd></div>}
          {view.ticket.assignee && view.ticket.assignee.userId === state.binding?.userId &&
            <div><dt>{labels.assignedTo}</dt><dd><StaffName person={view.ticket.assignee} labels={labels} /></dd></div>}
          <div><dt>{labels.created}</dt><dd><Timestamp value={view.ticket.createdAt} locale={locale} /></dd></div>
          <div><dt>{labels.updated}</dt><dd><Timestamp value={view.ticket.updatedAt} locale={locale} /></dd></div>
        </dl>
      </div>
    </details>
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
