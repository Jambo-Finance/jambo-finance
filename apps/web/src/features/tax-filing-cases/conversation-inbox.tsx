'use client';

import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { Skeleton } from '@/components/feedback/skeleton';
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
  onLoadList: () => Promise<void>;
  onOpen: (id: string) => Promise<void>;
  onSelect: (id: string) => void;
  backNavigation?: (blocked: boolean) => ReactNode;
};

function mutationPending(state: ConversationState) {
  return state.sending || state.replyUncertain || state.picker.submitting || state.picker.uncertain
    || state.revocation.submitting || state.revocation.uncertain || Boolean(state.revocation.target);
}

function CaseQueueSkeleton({ labels, thread }: { labels: ConversationListLabels; thread: boolean }) {
  const Heading = thread ? 'h2' : 'h1';
  return <section className='case-conversation-list' data-presentation='inbox' aria-busy='true'>
    <header className='case-conversation-list-heading'>
      <div><Heading>{labels.title}</Heading><p>{labels.description}</p></div>
      <Skeleton className='h-11 w-40 rounded-lg' />
    </header>
    <p className='sr-only' role='status'>{labels.loading}</p>
    <ul className='case-conversation-list-rows' aria-hidden='true'>
      {[0, 1, 2].map(row => <li key={row}><div className='case-conversation-list-row pointer-events-none'>
        <Skeleton className='h-5 w-24' /><Skeleton className='h-4 w-36' /><Skeleton className='h-4 w-32' />
      </div></li>)}
    </ul>
  </section>;
}

function CaseThreadSkeleton({ labels, backNavigation }: { labels: ConversationLabels; backNavigation?: ReactNode }) {
  return <section className='filing-workspace filing-workspace-embedded' aria-busy='true'>
    <div className='filing-workspace-details support-glass support-glass-reading' aria-hidden='true'>
      <Skeleton className='h-5 w-28' />
      <div className='filing-workspace-details-facts'>
        {[0, 1, 2, 3].map(row => <div key={row}>
          <Skeleton className='h-4 w-20' /><Skeleton className='h-5 w-24' />
        </div>)}
      </div>
    </div>
    <div className='filing-workspace-content support-glass support-glass-reading'>
      <header className='filing-workspace-header'>
        <div className='filing-workspace-toolbar'>
          <div className='filing-workspace-back'>{backNavigation ?? <span className='conversation-inbox-back' aria-hidden='true'>
            <Skeleton className='h-4 w-10' />
          </span>}</div>
          <Skeleton className='ms-auto h-10 w-32 rounded-lg' />
        </div>
        <div className='filing-workspace-title'><h1>{labels.caseReference}</h1><Skeleton className='h-6 w-16 rounded-full' /></div>
        <Skeleton className='h-5 w-36' />
      </header>
      <p className='sr-only' role='status'>{labels.loading}</p>
      <div className='grid gap-3 py-3' aria-hidden='true'>
        {[0, 1, 2].map(row => <div key={row} className='grid gap-2 border-b border-[var(--filing-workspace-line)] pb-3'>
          <Skeleton className='h-4 w-32' /><Skeleton className='h-5 w-3/4' />
        </div>)}
      </div>
    </div>
  </section>;
}

export function CaseConversationInboxSkeleton({ labels, listLabels, thread }: {
  labels: ConversationLabels; listLabels: ConversationListLabels; thread: boolean;
}) {
  return <div className='conversation-inbox' data-view={thread ? 'thread' : 'list'} data-staff-workspace-pending=''>
    <div className='conversation-inbox-panes'>
      <div className={'conversation-inbox-queue' + (thread ? ' support-glass' : '')}><CaseQueueSkeleton labels={listLabels} thread={thread} /></div>
      {thread && <div className='conversation-inbox-detail'><CaseThreadSkeleton labels={labels} /></div>}
    </div>
  </div>;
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
