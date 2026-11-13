'use client';

import { useEffect, useSyncExternalStore, type ReactNode } from 'react';
import type { ConversationController } from './conversation-controller';
import type { ConversationLabels, ConversationState } from './conversation-contracts';
import { CaseConversationList } from './conversation-list';
import { CaseConversationWorkspace } from './conversation-workspace';
import type { ConversationListController } from './list-controller';
import type { ConversationListLabels } from './list-contracts';
import './conversation-inbox.css';

type ConversationInboxProps = {
  conversations: ConversationListController;
  conversation: ConversationController;
  labels: ConversationLabels;
  listLabels: ConversationListLabels;
  locale: string;
  selectedId?: string;
  viewerUserId: string | null;
  admissionEpoch: number;
  active: boolean;
  onOpen: (id: string) => Promise<void>;
  onSelect: (id: string) => void;
  backNavigation?: (blocked: boolean) => ReactNode;
};

function mutationPending(state: ConversationState) {
  return state.sending || state.replyUncertain || state.picker.submitting || state.picker.uncertain
    || state.revocation.submitting || state.revocation.uncertain || Boolean(state.revocation.target);
}

/** Composes existing stores; the server still authorizes every read and write. */
export function CaseConversationInbox({ conversations, conversation, labels, listLabels, locale,
  selectedId, viewerUserId, admissionEpoch, active, onOpen, onSelect, backNavigation }: ConversationInboxProps) {
  const list = useSyncExternalStore(conversations.subscribe, conversations.getSnapshot, conversations.getSnapshot);
  const detail = useSyncExternalStore(conversation.subscribe, conversation.getSnapshot, conversation.getSnapshot);
  const currentList = active && list.phase === 'ready' && Boolean(viewerUserId) && list.viewerUserId === viewerUserId;

  useEffect(() => {
    // List loads synchronously conceal detail. Re-read the selected route only
    // after a successful current-viewer page; an off-page case is not a denial.
    if (selectedId && currentList) void onOpen(selectedId);
    return () => conversation.conceal();
  }, [admissionEpoch, conversation, currentList, list, onOpen, selectedId, viewerUserId]);

  const blocked = mutationPending(detail);
  const currentDetail = currentList && detail.taxFilingCaseId === selectedId
    && (detail.phase !== 'ready' || detail.viewerUserId === viewerUserId);
  const closedMessage = !active || list.phase === 'concealed' ? labels.concealed
    : list.notice ? listLabels.notices[list.notice] : labels.loading;

  return <div className='conversation-inbox' data-view={selectedId ? 'thread' : 'list'}>
    <div className='conversation-inbox-panes'>
      <div className={'conversation-inbox-queue' + (selectedId ? ' support-glass' : '')}>
        {active && (list.phase !== 'ready' || currentList) ? <CaseConversationList controller={conversations} labels={listLabels}
          workflowStates={labels.workflowStates} unknownStatus={labels.unknownStatus}
          presentation='inbox' selectedId={selectedId} headingLevel={selectedId ? 2 : 1} disabled={blocked}
          onSelect={id => {
            const page = conversations.getSnapshot();
            if (active && page.phase === 'ready' && page.viewerUserId === viewerUserId
              && !mutationPending(conversation.getSnapshot())) onSelect(id);
          }} />
          : <p role='status'>{labels.concealed}</p>}
      </div>
      <div className='conversation-inbox-detail'>
        {selectedId && (currentDetail ? <CaseConversationWorkspace controller={conversation} labels={labels}
          locale={locale} embedded backNavigation={backNavigation?.(blocked)} />
          : <section className='conversation-inbox-closed' aria-busy={list.phase === 'loading'}>
            {backNavigation?.(blocked)}<h1>{labels.workspace}</h1>
            <p role={list.notice ? 'alert' : 'status'}>{closedMessage}</p>
          </section>)}
      </div>
    </div>
  </div>;
}
