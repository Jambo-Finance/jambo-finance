'use client';

import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { ClipboardList, FileText, LoaderCircle, Send, UserRound, UsersRound } from 'lucide-react';
import { Button } from '@/components/controls/button';
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/components/controls/dialog';
import type { ConversationController } from './conversation-controller';
import type { ConversationLabels, ConversationState, SupportTeamPage } from './conversation-contracts';
import { CaseReference } from './case-reference';
import { SupportTeam } from './support-team';
import { SupportStaffPicker } from './support-staff-picker';
import { MessageEmailDelivery } from './message-email-delivery';
import { clientConversationLabels } from './client-conversation-labels';
import './conversation-workspace.css';

type CaseConversationWorkspaceProps = {
  controller: ConversationController;
  labels: ConversationLabels;
  locale?: string;
  embedded?: boolean;
  backNavigation?: ReactNode;
};

export function CaseConversationWorkspace({ controller, labels, locale = 'en', embedded = false, backNavigation }: CaseConversationWorkspaceProps) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const id = useId();
  const teamTrigger = useRef<HTMLButtonElement>(null);
  const replyHeading = useRef<HTMLHeadingElement>(null);
  const retryReply = useRef<HTMLButtonElement>(null);
  const previousReply = useRef({ sending: false, caseId: null as string | null, viewerId: null as string | null });
  const previousNotice = useRef(state.notice);

  useEffect(() => {
    const previous = previousReply.current;
    if (state.phase === 'ready' && previous.sending && !state.sending
      && previous.caseId === state.taxFilingCaseId && previous.viewerId === state.viewerUserId) {
      (state.replyUncertain ? retryReply.current : replyHeading.current)?.focus();
    }
    if (state.phase === 'ready' && previousNotice.current !== state.notice
      && (state.notice === 'assigned' || state.notice === 'revoked')) teamTrigger.current?.focus();
    previousNotice.current = state.notice;
    previousReply.current = { sending: state.sending, caseId: state.taxFilingCaseId, viewerId: state.viewerUserId };
  }, [state.sending, state.replyUncertain, state.phase, state.taxFilingCaseId, state.viewerUserId, state.notice]);

  useEffect(() => {
    function onVisibilityChange() {
      const phase = controller.getSnapshot().phase;
      if (document.visibilityState === 'hidden' && (phase === 'ready' || phase === 'loading')) controller.conceal();
      // The embedded inbox restores only after its current list/admission read.
      // A second mount-time refresh would race that parent-owned restoration.
      else if (!embedded && document.visibilityState !== 'hidden' && phase === 'concealed') void controller.refresh();
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    onVisibilityChange();
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [controller, embedded]);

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
      <section className={'filing-workspace' + (embedded ? ' filing-workspace-embedded' : '')} lang={locale} data-phase={state.phase} data-testid='workspace'>
        <div className='filing-workspace-closed'>
          {backNavigation && <div className='filing-workspace-back'>{backNavigation}</div>}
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
  const primary = team?.members.find(member => member.supportRole === 'primary');
  const status = labels.workflowStates[workspace.taxFilingCase.workflowState] ?? labels.unknownStatus;
  const detailsLabel = clientConversationLabels[locale === 'sw' ? 'sw' : 'en'].details;
  const facts = embedded && <CaseConversationFacts record={workspace.taxFilingCase} labels={labels} status={status}
    primary={primary ? primary.fullName ?? labels.missingName : undefined} />;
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
  const moreMessages = workspace.nextAfter && (
    <Button variant='secondary' disabled={state.loadingMessages || state.sending || state.picker.submitting || Boolean(state.revocation.target)}
      onClick={() => void controller.loadMoreMessages()} data-testid='load-more-messages'>
      {state.loadingMessages ? labels.loading : labels.moreMessages}
    </Button>
  );
  const author = (userId: string) => {
    if (userId === state.viewerUserId) return labels.you;
    const member = team?.members.find((person) => person.userId === userId);
    return member ? member.fullName ?? labels.missingName : labels.participant;
  };

  return (
    <section className={'filing-workspace' + (embedded ? ' filing-workspace-embedded' : '')} lang={locale} data-phase='ready' data-testid='workspace'>
      {embedded && <aside className='filing-workspace-details support-glass support-glass-reading' aria-label={detailsLabel}>
        <h2>{detailsLabel}</h2>
        {facts}
      </aside>}
      <div className={'filing-workspace-content' + (embedded ? ' support-glass support-glass-reading' : '')} data-testid='workspace-content'>
        <header className='filing-workspace-header'>
          <div className='filing-workspace-toolbar'>
            {backNavigation && <div className='filing-workspace-back'>{backNavigation}</div>}
            {embedded && <div className='filing-workspace-title'>
              <CaseConversationDetails key={state.viewerUserId + ':' + workspace.taxFilingCase.id}
                reference={workspace.taxFilingCase.id} label={detailsLabel} closeLabel={labels.close}
                conversationLabel={labels.conversation} status={status}>{facts}</CaseConversationDetails>
              <span className='filing-workspace-status'>{status}</span>
            </div>}
            {team && <SupportTeamPanel key={state.viewerUserId + ':' + workspace.taxFilingCase.id}
              id={id + '-support'} controller={controller} state={state} team={team} labels={labels} locale={locale}
              trigger={teamTrigger} embedded={embedded} />}
          </div>
          {!embedded && <div className='filing-workspace-title'>
            <h1>{labels.caseReference}</h1>
            <span className='filing-workspace-status'>{status}</span>
          </div>}
          {!embedded && <dl className='filing-workspace-metadata'>
            <div><dt>{labels.taxYear}</dt><dd>{workspace.taxFilingCase.taxYear}</dd></div>
            <div className='filing-workspace-reference'><dt className='filing-case-visually-hidden'>{labels.caseReference}</dt><dd><CaseReference value={workspace.taxFilingCase.id} /></dd></div>
          </dl>}
          {!embedded && primary && <p className='filing-workspace-primary'>
            <span>{labels.primary}: </span><strong>{primary.fullName ?? labels.missingName}</strong>
          </p>}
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
          <section className='filing-workspace-conversation' data-testid='conversation'>
            <h2 className='filing-case-visually-hidden' id={id + '-conversation'}>{labels.conversation}</h2>
            {workspace.messages.length ? (
              <div className='filing-workspace-message-scroll' role='region' tabIndex={0}
                aria-labelledby={id + '-conversation'} data-scroll-region='conversation'>
                <ol className='filing-workspace-messages'>
                {workspace.messages.map((message) => (
                  <li key={message.id} data-own={message.authorUserId === state.viewerUserId}>
                    <article>
                      <header className='filing-workspace-message-heading'>
                        <strong>{author(message.authorUserId)}</strong>
                        <time dateTime={message.createdAt}>{formatter.format(new Date(message.createdAt))}</time>
                      </header>
                      <p className='filing-workspace-message-body'>{message.body}</p>
                      <MessageEmailDelivery value={'emailDelivery' in message ? message.emailDelivery : undefined}
                        labels={clientConversationLabels[locale === 'sw' ? 'sw' : 'en'].emailDelivery} />
                    </article>
                  </li>
                ))}
                </ol>
                {embedded && moreMessages}
              </div>
            ) : <p className='filing-workspace-empty'>{labels.noMessages}</p>}
            {(!embedded || !workspace.messages.length) && moreMessages}

            <form className='filing-workspace-composer' data-testid='reply-composer' onSubmit={(event) => {
              event.preventDefault();
              if (canReply && validDraft && !frozenReply && !state.loadingMessages && !state.picker.submitting && !state.revocation.target && !state.picker.uncertain) void controller.sendReply();
            }}>
              <h2 ref={replyHeading} tabIndex={-1}>{labels.reply}</h2>
              <label className='filing-case-visually-hidden' htmlFor={id + '-reply'}>{labels.reply}</label>
              <textarea id={id + '-reply'} value={state.draft} rows={embedded ? 2 : 4} placeholder={labels.replyPlaceholder}
                disabled={!canReply || frozenReply || Boolean(state.revocation.target) || state.picker.uncertain} required aria-invalid={Boolean(draftError)}
                aria-describedby={draftError ? id + '-reply-error' : undefined}
                onChange={(event) => controller.setDraft(event.target.value)} data-testid='reply-body' />
              {draftError && <p id={id + '-reply-error'} className='filing-workspace-field-error' role='alert'>{draftError}</p>}
              {!canReply && <p className='filing-workspace-muted'>{labels.replyNotAllowed}</p>}
              {state.replyUncertain ? (
                <div className='filing-workspace-notice' role='status'>
                  <p>{labels.retryReplyHint}</p>
                  <Button ref={retryReply} disabled={state.sending || state.loadingMessages || state.picker.submitting || state.picker.uncertain || Boolean(state.revocation.target)}
                    onClick={() => void controller.retryReply()} data-testid='retry-reply'>{labels.retryReply}</Button>
                </div>
              ) : (
                <div className='filing-workspace-actions'>
                  <Button type='submit' disabled={!canReply || !validDraft || state.sending || state.loadingMessages || state.picker.submitting || state.picker.uncertain || Boolean(state.revocation.target)} data-testid='send-reply'>
                    <span className='filing-workspace-send-label'>{state.sending ? labels.sending : labels.send}</span>
                    {embedded && <span className='filing-workspace-phone-icon' aria-hidden='true'>
                      {state.sending ? <LoaderCircle className='motion-safe:animate-spin' /> : <Send />}
                    </span>}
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

function CaseConversationFacts({ record, labels, status, primary }: {
  record: NonNullable<ConversationState['workspace']>['taxFilingCase'];
  labels: ConversationLabels; status: string; primary: string | undefined;
}) {
  return <dl className='filing-workspace-details-facts'>
    <div><dt>{labels.caseReference}</dt><dd><CaseReference value={record.id} /></dd></div>
    <div><dt>{labels.status}</dt><dd>{status}</dd></div>
    <div><dt>{labels.taxYear}</dt><dd>{record.taxYear}</dd></div>
    <div><dt>{labels.primary}</dt><dd>{primary ?? labels.noSupport}</dd></div>
  </dl>;
}

function CaseConversationDetails({ reference, label, closeLabel, conversationLabel, status, children }: {
  reference: string; label: string; closeLabel: string; conversationLabel: string; status: string; children: ReactNode;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [container, setContainer] = useState<HTMLElement | null>(null);

  return <Dialog open={container !== null} onOpenChange={open => {
    setContainer(open ? trigger.current?.closest<HTMLElement>('.filing-workspace-embedded') ?? null : null);
  }}>
    <h1><DialogTrigger ref={trigger} className='filing-workspace-details-trigger'>
      <span className='filing-workspace-phone-title'>{conversationLabel}</span>
      <span className='filing-case-visually-hidden'>{label}: </span>
      <span className='filing-workspace-detail-reference'>
        <FileText className='filing-workspace-phone-icon' aria-hidden='true' size={12} />
        <CaseReference value={reference} />
        <span className='filing-workspace-phone-status' aria-hidden='true'>· {status}</span>
      </span>
      <span className='filing-workspace-details-chevron' aria-hidden='true' />
    </DialogTrigger></h1>
    {container && <DialogContent container={container} className='filing-workspace filing-workspace-details-dialog support-glass support-glass-reading'
      overlayClassName='filing-workspace-details-overlay' aria-describedby={undefined}>
      <header><DialogTitle>{label}</DialogTitle><DialogClose asChild><Button variant='secondary'>{closeLabel}</Button></DialogClose></header>
      {children}
    </DialogContent>}
  </Dialog>;
}

function SupportTeamPanel({ id, controller, state, team, labels, locale, trigger, embedded }: {
  id: string; controller: ConversationController; state: ConversationState; team: SupportTeamPage;
  labels: ConversationLabels; locale: string; trigger: RefObject<HTMLButtonElement | null>;
  embedded: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [assignmentOpener, setAssignmentOpener] = useState<HTMLButtonElement | null>(null);
  const pickerTrigger = useRef<HTMLButtonElement>(null);
  const previousPicker = useRef(false);
  const mutationLocked = state.picker.submitting || state.picker.uncertain || state.revocation.submitting || state.revocation.uncertain;
  const replyLocked = state.sending || state.replyUncertain;
  const canAssign = state.workspace!.permissions.pickSupportStaff;
  const assignmentBlocked = state.picker.open || mutationLocked || replyLocked || state.loadingMessages || Boolean(state.revocation.target);
  const caseRecord = state.workspace!.taxFilingCase;

  useEffect(() => {
    if (previousPicker.current && !state.picker.open && state.phase === 'ready') pickerTrigger.current?.focus();
    previousPicker.current = state.picker.open;
  }, [state.picker.open, state.phase]);

  function close() {
    if (mutationLocked) return;
    controller.closePicker();
    controller.cancelRevocation();
    setOpen(false);
  }

  return <Dialog open={open} onOpenChange={next => {
    if (next) { setAssignmentOpener(null); setOpen(true); }
    else close();
  }}>
    <div className='filing-workspace-team-actions'>
      <DialogTrigger asChild>
        <Button ref={trigger} variant='secondary' aria-label={labels.viewSupportTeam} aria-controls={open ? id : undefined} data-testid='open-support-team'>
          <span className='filing-workspace-team-action-label'>{labels.viewSupportTeam}</span>
          {embedded && <span className='filing-workspace-phone-action' aria-hidden='true'><UsersRound />{labels.phoneActions.team}</span>}
        </Button>
      </DialogTrigger>
      {canAssign && <Button aria-label={labels.assignSupportStaff} aria-haspopup='dialog' aria-expanded={open && assignmentOpener !== null}
        aria-controls={open && assignmentOpener ? id : undefined} disabled={assignmentBlocked}
        onClick={event => {
          setAssignmentOpener(event.currentTarget);
          setOpen(true);
          void controller.openPicker();
        }} data-testid='assign-support-staff'>
          <span className='filing-workspace-team-action-label'>{labels.assignSupportStaff}</span>
          {embedded && <span className='filing-workspace-phone-action' aria-hidden='true'>
            <span className='filing-workspace-assign-icon'><ClipboardList /><UserRound className='filing-workspace-assign-person' /></span>
            {labels.phoneActions.assign}
          </span>}
        </Button>}
    </div>
    <DialogContent id={id} lang={locale} className='filing-workspace filing-workspace-dialog'
      overlayClassName='filing-workspace-dialog-overlay' aria-labelledby={id + '-title'} aria-describedby={undefined}
      returnFocus={assignmentOpener ? { opener: assignmentOpener, fallbackRef: trigger } : undefined}
      onEscapeKeyDown={event => { if (mutationLocked) event.preventDefault(); }}>
      <div className='filing-workspace-dialog-shell'>
        <header className='filing-workspace-dialog-header'>
          <DialogTitle id={id + '-title'}>{labels.team}</DialogTitle>
          <Button variant='secondary' disabled={mutationLocked} onClick={close}>{labels.close}</Button>
        </header>
        <div className='filing-workspace-dialog-body'>
          {canAssign && <div className='filing-workspace-assignment'>
            <Button ref={pickerTrigger} variant='secondary' aria-expanded={state.picker.open}
              aria-controls={state.picker.open ? id + '-picker' : undefined} disabled={assignmentBlocked}
              onClick={() => void controller.openPicker()} data-testid='open-picker'>{labels.assignSupportStaff}</Button>
            <SupportStaffPicker id={id + '-picker'} controller={controller} picker={state.picker} team={team} labels={labels}
              blocked={replyLocked || state.loadingMessages || Boolean(state.revocation.target)} onClose={controller.closePicker} />
          </div>}
          <SupportTeam id={id + '-members'} page={team} labels={labels} loading={state.loadingTeam} hideHeading
            onLoadMore={() => void controller.loadMoreTeam()}
            removal={canAssign ? { state: state.revocation,
              blocked: replyLocked || state.loadingMessages || state.picker.open,
              onChoose: controller.chooseRevocation, onReason: controller.setRevocationReason, onCancel: controller.cancelRevocation,
              onConfirm: () => void controller.revokeSupportAssignment(), onRetry: () => void controller.retryRevocation() } : undefined} />
          <dl className='filing-workspace-dialog-facts'>
            <div><dt>{labels.caseReference}</dt><dd>{caseRecord.id}</dd></div>
            <div><dt>{labels.taxYear}</dt><dd>{caseRecord.taxYear}</dd></div>
            <div><dt>{labels.status}</dt><dd>{labels.workflowStates[caseRecord.workflowState] ?? labels.unknownStatus}</dd></div>
          </dl>
        </div>
        <footer className='filing-workspace-dialog-footer'>
          <Button variant='secondary' disabled={replyLocked || mutationLocked || state.picker.open || Boolean(state.revocation.target)}
            onClick={() => { close(); void controller.refresh(); }} data-testid='refresh-workspace'>{labels.refresh}</Button>
          <Button variant='secondary' disabled={mutationLocked} onClick={close}>{labels.close}</Button>
        </footer>
      </div>
    </DialogContent>
  </Dialog>;
}
