import type { ReactNode } from 'react';
import { Skeleton } from '@/components/feedback/skeleton';
import type { ConversationLabels } from './conversation-contracts';
import type { ConversationListLabels } from './list-contracts';
import './conversation-list.css';
import './conversation-workspace.css';
import './conversation-inbox.css';

export function CaseQueueSkeleton({ labels, thread }: { labels: ConversationListLabels; thread: boolean }) {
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

export function CaseThreadSkeleton({ labels, backNavigation }: { labels: ConversationLabels; backNavigation?: ReactNode }) {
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
