'use client';

import { useEffect, useId, useRef, useSyncExternalStore } from 'react';
import { Button } from '@/components/controls/button';
import type { ConversationController } from './conversation-controller';
import type { ConversationLabels } from './conversation-contracts';
import { SupportTeam } from './support-team';
import { SupportStaffPicker } from './support-staff-picker';
import './conversation-workspace.css';

type CaseConversationWorkspaceProps = {
  controller: ConversationController;
  labels: ConversationLabels;
  locale?: string;
};

export function CaseConversationWorkspace({ controller, labels, locale = 'en' }: CaseConversationWorkspaceProps) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const id = useId();
  const pickerTrigger = useRef<HTMLButtonElement>(null);
  const previousPicker = useRef({ open: false, taxFilingCaseId: null as string | null });

  useEffect(() => {
    if (previousPicker.current.open && !state.picker.open && state.phase === 'ready'
      && previousPicker.current.taxFilingCaseId === state.taxFilingCaseId) pickerTrigger.current?.focus();
    previousPicker.current = { open: state.picker.open, taxFilingCaseId: state.taxFilingCaseId };
  }, [state.picker.open, state.phase, state.taxFilingCaseId]);

  useEffect(() => {
    function onVisibilityChange() {
      const phase = controller.getSnapshot().phase;
      if (document.visibilityState === 'hidden' && (phase === 'ready' || phase === 'loading')) controller.conceal();
      else if (document.visibilityState !== 'hidden' && phase === 'concealed') void controller.refresh();
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    onVisibilityChange();
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [controller]);

  useEffect(() => {
    if (document.visibilityState === 'hidden' && (state.phase === 'ready' || state.phase === 'loading')) controller.conceal();
  }, [controller, state.phase, state.taxFilingCaseId]);

  const refresh = () => { void controller.refresh(); };
  if (state.phase !== 'ready' || !state.workspace) {
    const loading = state.phase === 'idle' || state.phase === 'loading';
    const concealed = state.phase === 'concealed';
    const unavailable = state.phase === 'unavailable';
    const message = loading ? labels.loading : concealed ? labels.concealed
      : unavailable ? labels.unavailable : labels.notices[state.notice ?? 'loadFailed'];
    return (
      <section className='filing-workspace' lang={locale} data-phase={state.phase} data-testid='workspace'>
        <div className='filing-workspace-closed'>
          <h1>{labels.workspace}</h1>
          <p role={unavailable || state.phase === 'error' ? 'alert' : 'status'}>{message}</p>
          {unavailable && state.notice && <p>{labels.notices[state.notice]}</p>}
          {!loading && state.taxFilingCaseId && (
            <Button variant='secondary' onClick={refresh} data-testid='refresh-workspace'>
              {concealed || (state.notice === 'assignmentSavedRefreshFailed' || state.notice === 'revocationSavedRefreshFailed') ? labels.refresh : labels.retry}
            </Button>
          )}
        </div>
      </section>
    );
  }

  const workspace = state.workspace;
  const team = workspace.supportTeam;
  const canReply = Boolean(workspace.permissions.staffReply);
  const canonicalDraft = state.draft.replace(/\r\n?/g, '\n').trim();
  const frozenReply = state.sending || state.replyUncertain;
  const draftError = canonicalDraft.includes('\u0000') || !canonicalDraft.isWellFormed() ? labels.invalidText
    : new TextEncoder().encode(canonicalDraft).length > 32768 ? labels.replyLimit : null;
  const validDraft = Boolean(canonicalDraft) && !draftError;
  const formatter = new Intl.DateTimeFormat(locale, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    timeZone: 'UTC', timeZoneName: 'short',
  });
  const positiveNotice = state.notice === 'sent' || state.notice === 'assigned' || state.notice === 'revoked';
  const author = (userId: string) => {
    if (userId === state.viewerUserId) return labels.you;
    const member = team?.members.find((person) => person.userId === userId);
    return member ? member.fullName ?? labels.missingName : labels.participant;
  };

  return (
    <section className='filing-workspace' lang={locale} data-phase='ready' data-testid='workspace'>
      <div className='filing-workspace-content' data-testid='workspace-content'>
        <header className='filing-workspace-header'>
          <div>
            <h1>{labels.workspace}</h1>
            <dl className='filing-workspace-metadata'>
              <div><dt>{labels.taxYear}</dt><dd>{workspace.taxFilingCase.taxYear}</dd></div>
              <div><dt>{labels.status}</dt><dd>{labels.workflowStates[workspace.taxFilingCase.workflowState] ?? labels.unknownStatus}</dd></div>
              <div className='filing-workspace-reference'><dt>{labels.caseReference}</dt><dd>{workspace.taxFilingCase.id}</dd></div>
            </dl>
          </div>
          <Button variant='secondary' onClick={refresh} data-testid='refresh-workspace'>{labels.refresh}</Button>
        </header>

        {state.notice && (
          <div className={'filing-workspace-notice' + (positiveNotice ? '' : ' filing-workspace-error')}
            role={positiveNotice ? 'status' : 'alert'} data-testid='workspace-status'>
            <p>{labels.notices[state.notice]}</p>
            {(state.notice === 'assignmentSavedRefreshFailed' || state.notice === 'revocationSavedRefreshFailed')
              && <Button variant='secondary' onClick={refresh}>{labels.refresh}</Button>}
          </div>
        )}

        <div className='filing-workspace-body'>
          {team && (
            <aside className='filing-workspace-support' aria-label={labels.team}>
              {workspace.permissions.pickSupportStaff && (
                <div className='filing-workspace-assignment'>
                  <Button ref={pickerTrigger} variant='secondary' aria-expanded={state.picker.open}
                    aria-controls={id + '-picker'} disabled={state.picker.open || state.sending || state.loadingMessages || state.replyUncertain || Boolean(state.revocation.target)}
                    onClick={() => void controller.openPicker()} data-testid='open-picker'>
                    {labels.chooseStaff}
                  </Button>
                  <SupportStaffPicker id={id + '-picker'} controller={controller} picker={state.picker} team={team}
                    labels={labels} blocked={state.sending || state.loadingMessages || state.replyUncertain || Boolean(state.revocation.target)} onClose={() => {
                      controller.closePicker();
                    }} />
                </div>
              )}
              <SupportTeam id={id + '-team'} page={team} labels={labels} loading={state.loadingTeam}
                onLoadMore={() => void controller.loadMoreTeam()}
                removal={workspace.permissions.pickSupportStaff ? { state: state.revocation,
                  blocked: state.sending || state.replyUncertain || state.loadingMessages || state.picker.open,
                  onChoose: controller.chooseRevocation, onReason: controller.setRevocationReason, onCancel: controller.cancelRevocation,
                  onConfirm: () => void controller.revokeSupportAssignment(), onRetry: () => void controller.retryRevocation() } : undefined} />
            </aside>
          )}

          <section className='filing-workspace-conversation' aria-labelledby={id + '-conversation'} data-testid='conversation'>
            <h2 id={id + '-conversation'}>{labels.conversation}</h2>
            {workspace.messages.length ? (
              <div className='filing-workspace-message-scroll' tabIndex={0} role='region'
                aria-labelledby={id + '-conversation'} data-scroll-region='conversation'>
                <ol className='filing-workspace-messages'>
                {workspace.messages.map((message) => (
                  <li key={message.id}>
                    <article>
                      <header className='filing-workspace-message-heading'>
                        <strong>{author(message.authorUserId)}</strong>
                        <time dateTime={message.createdAt}>{formatter.format(new Date(message.createdAt))}</time>
                      </header>
                      <p className='filing-workspace-message-body'>{message.body}</p>
                    </article>
                  </li>
                ))}
                </ol>
              </div>
            ) : <p className='filing-workspace-empty'>{labels.noMessages}</p>}
            {workspace.nextAfter && (
              <Button variant='secondary' disabled={state.loadingMessages || state.sending || state.picker.submitting || Boolean(state.revocation.target)}
                onClick={() => void controller.loadMoreMessages()} data-testid='load-more-messages'>
                {state.loadingMessages ? labels.loading : labels.moreMessages}
              </Button>
            )}

            <form className='filing-workspace-composer' data-testid='reply-composer' onSubmit={(event) => {
              event.preventDefault();
              if (canReply && validDraft && !frozenReply && !state.loadingMessages && !state.picker.submitting && !state.revocation.target && !state.picker.uncertain) void controller.sendReply();
            }}>
              <label htmlFor={id + '-reply'}>{labels.reply}</label>
              <textarea id={id + '-reply'} value={state.draft} rows={4} placeholder={labels.replyPlaceholder}
                disabled={!canReply || frozenReply || Boolean(state.revocation.target) || state.picker.uncertain} required aria-invalid={Boolean(draftError)}
                aria-describedby={draftError ? id + '-reply-error' : undefined}
                onChange={(event) => controller.setDraft(event.target.value)} data-testid='reply-body' />
              {draftError && <p id={id + '-reply-error'} className='filing-workspace-field-error' role='alert'>{draftError}</p>}
              {!canReply && <p className='filing-workspace-muted'>{labels.replyNotAllowed}</p>}
              {state.replyUncertain ? (
                <div className='filing-workspace-notice' role='status'>
                  <p>{labels.retryReplyHint}</p>
                  <Button disabled={state.sending || state.loadingMessages || state.picker.submitting || state.picker.uncertain || Boolean(state.revocation.target)}
                    onClick={() => void controller.retryReply()} data-testid='retry-reply'>{labels.retryReply}</Button>
                </div>
              ) : (
                <div className='filing-workspace-actions'>
                  <Button type='submit' disabled={!canReply || !validDraft || state.sending || state.loadingMessages || state.picker.submitting || state.picker.uncertain || Boolean(state.revocation.target)} data-testid='send-reply'>
                    {state.sending ? labels.sending : labels.send}
                  </Button>
                </div>
              )}
            </form>
          </section>
        </div>
      </div>
    </section>
  );
}
