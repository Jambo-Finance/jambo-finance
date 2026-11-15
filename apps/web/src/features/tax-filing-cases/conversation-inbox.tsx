'use client';

import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import type { ConversationController } from './conversation-controller';
import type { ConversationLabels, ConversationState } from './conversation-contracts';
import { CaseConversationList } from './conversation-list';
import { CaseConversationWorkspace } from './conversation-workspace';
import type { ConversationListController } from './list-controller';
import type { ConversationListLabels } from './list-contracts';
import { CaseQueueSkeleton, CaseThreadSkeleton } from './conversation-inbox-skeleton';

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
  onLoadList: () => Promise<void>;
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
  selectedId, viewerUserId, admissionEpoch, active, onLoadList, onOpen, onSelect, backNavigation }: ConversationInboxProps) {
  const list = useSyncExternalStore(conversations.subscribe, conversations.getSnapshot, conversations.getSnapshot);
  const detail = useSyncExternalStore(conversation.subscribe, conversation.getSnapshot, conversation.getSnapshot);
  const queue = useRef<HTMLDivElement>(null);
  const admitted = active && Boolean(viewerUserId);
  const hasThread = Boolean(selectedId);
  const mismatchedList = list.phase === 'ready' && list.viewerUserId !== viewerUserId;
  const hasCurrentViewer = admitted && !mismatchedList;

  useEffect(() => {
    if (!hasCurrentViewer || !selectedId) return;
    let canceled = false;
    // The selected case has its own resource check, including for direct links.
    queueMicrotask(() => { if (!canceled) void onOpen(selectedId); });
    return () => { canceled = true; conversation.conceal(); };
  }, [admissionEpoch, conversation, hasCurrentViewer, onOpen, selectedId, viewerUserId]);

  useEffect(() => {
    if (!hasCurrentViewer) return;
    let canceled = false;
    let observer: ResizeObserver | undefined;
    queueMicrotask(() => {
      if (canceled) return;
      if (!hasThread) { void onLoadList(); return; }
      const element = queue.current;
      if (!element) return;
      // Use the queue's layout so its container query owns the breakpoint.
      if (element.getClientRects().length) { void onLoadList(); return; }
      if (typeof ResizeObserver === 'undefined') return;
      observer = new ResizeObserver(() => {
        if (canceled || !element.getClientRects().length) return;
        observer?.disconnect();
        void onLoadList();
      });
      observer.observe(element);
    });
    return () => { canceled = true; observer?.disconnect(); };
  }, [admissionEpoch, hasCurrentViewer, hasThread, onLoadList, viewerUserId]);

  const canShowDetail = hasCurrentViewer && (detail.phase !== 'ready' || detail.viewerUserId === viewerUserId);
  const currentDetail = canShowDetail && detail.taxFilingCaseId === selectedId;
  const blocked = currentDetail && mutationPending(detail);
  const queuePending = hasCurrentViewer && ['idle', 'loading', 'concealed'].includes(list.phase);
  const listPending = queuePending && (!hasThread || list.phase === 'loading');
  const detailPending = hasThread && canShowDetail && (!currentDetail || ['idle', 'loading', 'concealed'].includes(detail.phase));

  return <div className='conversation-inbox' data-view={selectedId ? 'thread' : 'list'}
    data-staff-resource-pending={listPending || detailPending || undefined}>
    <div className='conversation-inbox-panes'>
      <div className={'conversation-inbox-queue' + (hasThread ? ' support-glass' : '')} ref={queue}>
        {queuePending ? <CaseQueueSkeleton labels={listLabels} thread={hasThread} />
          : hasCurrentViewer ? <CaseConversationList controller={conversations} labels={listLabels}
          workflowStates={labels.workflowStates} unknownStatus={labels.unknownStatus}
          presentation='inbox' selectedId={selectedId} headingLevel={selectedId ? 2 : 1} disabled={blocked}
          onSelect={id => {
            const page = conversations.getSnapshot();
            if (admitted && page.phase === 'ready' && page.viewerUserId === viewerUserId
              && !mutationPending(conversation.getSnapshot())) onSelect(id);
          }} />
          : <p role='status'>{labels.concealed}</p>}
      </div>
      <div className='conversation-inbox-detail'>
        {selectedId && (detailPending ? <CaseThreadSkeleton labels={labels} backNavigation={backNavigation?.(blocked)} />
          : currentDetail ? <CaseConversationWorkspace controller={conversation} labels={labels}
          locale={locale} embedded backNavigation={backNavigation?.(blocked)} />
          : <section className='conversation-inbox-closed' aria-busy={canShowDetail}>
            {backNavigation?.(blocked)}<h1>{labels.workspace}</h1>
            <p role='status'>{canShowDetail ? labels.loading : labels.concealed}</p>
          </section>)}
      </div>
    </div>
  </div>;
}
