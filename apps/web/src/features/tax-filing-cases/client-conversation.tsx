'use client';

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { Button } from '@/components/controls/button';
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/components/controls/dialog';
import { useRouter } from '@/localization/navigation';
import type { Locale } from '@/localization/routing';
import { clearClientRecovery, readAdmittedClientRecovery } from '../authentication/client-session-recovery';
import { useClientAccount } from '../client-account/context';
import { ClientSessionLockButton } from '../staff-session/session-panel';
import { connectClientConversationBoundary, type ClientConversationParent } from './client-conversation-boundary';
import { createClientConversationClient } from './client-conversation-client';
import { createClientConversationController, sameClientConversationBinding, type ClientConversationController } from './client-conversation-controller';
import type { ClientConversationState } from './client-conversation-contracts';
import { clientConversationLabels, type ClientConversationLabels } from './client-conversation-labels';
import { ClientConversationBack, ClientConversationBodySkeleton } from './client-conversation-skeleton';
import { conversationLabels } from './conversation-labels';
import { CaseReference } from './case-reference';
import { MessageEmailDelivery } from './message-email-delivery';
import { clientCaseConversationPath, readClientCasePath } from './client-routes';

export function ClientConversationPage({ taxFilingCaseId }: { taxFilingCaseId: string }) {
  const { controller: account, locale, labels: accountLabels } = useClientAccount();
  const session = useSyncExternalStore(account.session.subscribe, account.session.getSnapshot, account.session.getServerSnapshot);
  const router = useRouter();
  const parent = useMemo<ClientConversationParent>(() => ({
    binding() {
      const state = account.getSnapshot(), session = account.session.getSnapshot();
      if (state.phase !== 'active' || state.reauthenticationKey !== null || !state.profile
        || !['ready', 'warning'].includes(session.phase)) return null;
      return { userId: state.profile.viewer.userId, sessionId: state.profile.viewer.sessionId,
        generation: `${state.profile.session.signInId}:${state.profile.session.revision}` };
    },
    subscribe(listener) { const a = account.subscribe(listener), b = account.session.subscribe(listener); return () => { a(); b(); }; },
    conceal: account.conceal, resume: account.refresh, deny: account.deny,
  }), [account]);
  const [port] = useState(() => createClientConversationClient('/api/tax-filing-cases/conversation', locale));
  useLayoutEffect(() => { port.setLocale(locale); }, [port, locale]);
  const [controller] = useState(() => createClientConversationController(port, {
    onViewerChanged: parent.deny,
    onSessionEnded() { parent.conceal(); void parent.resume(); },
    onResourceRead(binding, caseId, result) {
      const pathname = clientCaseConversationPath(caseId);
      const prefix = `/${locale}`;
      const location = window.location.pathname;
      const route = location.startsWith(prefix + '/') ? readClientCasePath(location.slice(prefix.length)) : null;
      if (document.hidden || route?.page !== 'conversation' || route.caseId !== caseId.toLowerCase()
        || !sameClientConversationBinding(parent.binding(), binding)) return;
      const intent = readAdmittedClientRecovery(pathname, binding.userId);
      if (!intent) return;
      clearClientRecovery(intent);
      if (result === 'denied') router.replace('/dashboard');
    },
  }));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getServerSnapshot);
  const content = useRef<HTMLDivElement>(null), composer = useRef<HTMLTextAreaElement>(null);
  const focusEpoch = useRef(0);

  useLayoutEffect(() => {
    function protect() {
      const current = controller.getSnapshot();
      const visible = current.phase === 'ready' && !document.hidden && sameClientConversationBinding(parent.binding(), current.binding);
      if (!visible) { focusEpoch.current++; if (content.current) content.current.hidden = true; }
    }
    const a = parent.subscribe(protect), b = controller.subscribe(protect);
    protect(); return () => { a(); b(); };
  }, [parent, controller]);
  useEffect(() => connectClientConversationBoundary(parent, controller, taxFilingCaseId, document), [parent, controller, taxFilingCaseId]);
  const visible = state.phase === 'ready' && sameClientConversationBinding(parent.binding(), state.binding);
  useLayoutEffect(() => {
    if (content.current) content.current.hidden = !visible || document.hidden;
  }, [visible, state, parent]);
  async function send() {
    const binding = state.binding, epoch = focusEpoch.current;
    await controller.send();
    const current = controller.getSnapshot();
    if (epoch === focusEpoch.current && current.phase === 'ready' && current.notice === 'replySaved'
      && !current.sending && !current.uncertain && !document.hidden
      && sameClientConversationBinding(binding, current.binding) && sameClientConversationBinding(parent.binding(), current.binding)
      && content.current && !content.current.hidden) composer.current?.focus();
  }
  function retry() {
    const binding = parent.binding();
    if (binding && !document.hidden) void controller.open(taxFilingCaseId, binding, true);
    else void parent.resume();
  }
  return <ClientConversationView state={state} locale={locale} labels={clientConversationLabels[locale]}
    lock={<ClientSessionLockButton label={accountLabels.session.lockNow}
      disabled={session.phase === 'warning' && session.busy} onLock={account.session.lockNow} />}
    controller={controller} visible={visible} contentRef={content} composerRef={composer} onSend={send} onRetry={retry} />;
}

export function ClientConversationView({ state, locale, labels, controller, visible,
  contentRef, composerRef, lock, onSend, onRetry }: {
  state: ClientConversationState; locale: Locale; labels: ClientConversationLabels;
  controller: Pick<ClientConversationController, 'setDraft' | 'refresh' | 'more' | 'checkConversation'>;
  visible: boolean; contentRef?: React.Ref<HTMLDivElement>; composerRef?: React.Ref<HTMLTextAreaElement>;
  lock?: ReactNode;
  onSend(): Promise<unknown>; onRetry(): void;
}) {
  const replyId = useId(), headingId = useId(), hintId = useId();
  const [detailsContainer, setDetailsContainer] = useState<HTMLDivElement | null>(null);
  const workspace = state.workspace, busy = state.sending || state.loadingMore;
  const loading = state.phase === 'idle' || state.phase === 'loading' || state.phase === 'concealed';
  const frozen = busy || state.uncertain || state.notice === 'changed';
  const date = (value: string) => new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC',
  }).format(new Date(value));
  const caseLabels = conversationLabels[locale];
  const workflowStates: Record<string, string> = caseLabels.workflowStates;
  const workflow = workspace ? workflowStates[workspace.taxFilingCase.workflowState] ?? labels.unknownStatus : '';
  const showConversation = visible && workspace;
  const canRefresh = Boolean(showConversation) && !busy && !state.uncertain;
  return <section className='client-conversation' data-client-resource-pending={loading || undefined} aria-busy={busy}>
    <div className='client-conversation-actions'>
      <ClientConversationBack locale={locale} blocked={state.sending || state.uncertain} />
      {lock}
      <Button variant='secondary' size='icon' aria-label={labels.refresh} aria-disabled={!canRefresh || undefined}
        onClick={() => { if (canRefresh) void controller.refresh(); }}><RefreshCw aria-hidden='true' /></Button>
    </div>
    {!showConversation && <h1 className='sr-only'>{labels.title}</h1>}
    <span className='sr-only' role='status'>{loading ? labels.loading : ''}</span>
    {loading && <div className='client-conversation-pending' aria-busy='true'>
      <ClientConversationBodySkeleton labels={labels} />
    </div>}
    {state.notice && <p className='client-conversation-notice' role={state.notice === 'replySaved' ? 'status' : 'alert'}>{labels[state.notice]}</p>}
    {(state.phase === 'error' || state.phase === 'unavailable') && <Button variant='secondary' onClick={onRetry}>{labels.retry}</Button>}
    <div ref={contentRef} hidden={!visible} className='client-conversation-private'>
      {showConversation && <>
        <section className='client-conversation-thread support-glass support-glass-reading' aria-labelledby={headingId}>
          <header className='client-conversation-header'>
            <Dialog key={`${state.binding?.userId}:${state.binding?.sessionId}:${workspace.taxFilingCase.id}`}>
              <h1><DialogTrigger type='button' className='client-conversation-title' aria-label={`${labels.title}. ${labels.details}`}>
                {labels.title}<ChevronDown aria-hidden='true' size={18} />
              </DialogTrigger></h1>
              {detailsContainer && <DialogContent container={detailsContainer}
                className='client-conversation-dialog support-glass support-glass-reading' aria-describedby={undefined}>
                <DialogTitle>{labels.details}</DialogTitle>
                <dl>
                  <div><dt>{labels.caseReference}</dt><dd><CaseReference value={workspace.taxFilingCase.id} /></dd></div>
                  <div><dt>{labels.taxYear}</dt><dd>{workspace.taxFilingCase.taxYear}</dd></div>
                  <div><dt>{labels.status}</dt><dd>{workflow}</dd></div>
                </dl>
                <DialogClose asChild><Button variant='secondary'>{caseLabels.close}</Button></DialogClose>
              </DialogContent>}
            </Dialog>
            <div className='client-conversation-meta'>
              <span><span className='sr-only'>{labels.caseReference} </span><CaseReference value={workspace.taxFilingCase.id} /></span>
              <span className='client-conversation-status'><span className='sr-only'>{labels.status} </span>{workflow}</span>
            </div>
          </header>
          <h2 id={headingId}>{labels.messages}</h2>
          <div className='client-conversation-history' role='region' aria-labelledby={headingId}
            tabIndex={workspace.messages.length ? 0 : undefined}>
            {!workspace.messages.length && <p className='client-conversation-empty'>{labels.empty}</p>}
            <ol className='client-conversation-messages'>
              {workspace.messages.map(message => <li key={message.id} className='client-conversation-message'
                data-own={message.authorUserId === state.binding?.userId}>
                <article>
                  <header><div><strong>{message.authorName ?? labels.nameUnavailable}</strong>
                    {message.authorUserId === state.binding?.userId && <span>{labels.you}</span>}</div>
                    <time dateTime={message.createdAt}>{date(message.createdAt)} UTC</time></header>
                  <p>{message.body}</p>
                  <MessageEmailDelivery value={message.emailDelivery} labels={labels.emailDelivery} />
                </article>
              </li>)}
            </ol>
          </div>
          {state.loadingMore && <p role='status'>{labels.loadingMore}</p>}
          {workspace.nextAfter && <Button variant='secondary' disabled={busy || state.notice === 'changed'} onClick={() => void controller.more()}>{labels.more}</Button>}
          <form className='client-conversation-composer' onSubmit={event => { event.preventDefault(); void onSend(); }}>
            <label htmlFor={replyId}>{labels.replyLabel}</label>
            <p id={hintId} className='client-conversation-hint'>{labels.replyHint}</p>
            <textarea ref={composerRef} id={replyId} value={state.draft} disabled={frozen} maxLength={32768}
              aria-describedby={hintId} onChange={event => controller.setDraft(event.target.value)} />
            {!state.uncertain && <Button type='submit' disabled={frozen || !state.draft.trim()}>{state.sending ? labels.sending : labels.send}</Button>}
          </form>
          {state.uncertain && <div className='client-conversation-uncertain' role='alert'>
            <p>{labels.uncertainHint}</p>
            <div><Button disabled={busy} onClick={() => void onSend()}>{state.sending ? labels.sending : labels.retryReply}</Button>
              <Button variant='secondary' disabled={busy} onClick={() => void controller.checkConversation()}>{labels.checkConversation}</Button></div>
          </div>}
        </section>
        {/* Keep portaled details inside the content hidden synchronously on concealment. */}
        <div ref={setDetailsContainer} />
      </>}
    </div>
  </section>;
}
