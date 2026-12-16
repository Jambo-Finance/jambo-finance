import type { ReactNode } from 'react';
import { Skeleton } from '@/components/feedback/skeleton';
import type { WorkspaceLabels } from './labels';

export function WorkspaceOverviewSkeleton({ labels }: { labels: WorkspaceLabels }) {
  return <WorkspaceOverviewSurface title={labels.nav.overview} busy
    summary={[0, 1, 2].map(item => <div key={item} className="workspace-summary-item">
      <Skeleton className="h-4 w-24 max-w-full" /><Skeleton className="h-8 w-10" />
    </div>)}
    actions={<section className="workspace-ledger workspace-overview-primary"><header className="workspace-overview-actions">
      <h2>{labels.overview.nextActions}</h2>
      <Skeleton className="h-11 w-32 max-w-full" />
    </header>
      {[0, 1, 2].map(item => <div key={item} className="workspace-task">
        <Skeleton className="h-4 w-32" /><Skeleton className="h-11 w-24" />
      </div>)}
    </section>}
    updates={<aside className="workspace-overview-updates" aria-hidden="true">
      <h2>{labels.overview.updates}</h2>
      {[0, 1].map(item => <section key={item} className="workspace-work-section">
        <Skeleton className="h-5 w-36 max-w-full" />
        <div className="workspace-notice"><Skeleton className="h-4 w-40 max-w-full" /><Skeleton className="h-11 w-24" /></div>
      </section>)}
    </aside>}
    account={<section className="workspace-overview-account"><h2>{labels.account.title}</h2>
      <div className="grid gap-4"><Skeleton className="h-5 w-36" /><Skeleton className="h-5 w-24" /></div>
    </section>} />;
}

export function WorkspaceOverviewSurface({ title, summary, actions, updates, account, notice, busy }: {
  title: string;
  summary: ReactNode;
  actions: ReactNode;
  updates?: ReactNode;
  account: ReactNode;
  notice?: ReactNode;
  busy?: boolean;
}) {
  return <section className='workspace-overview' aria-labelledby='staff-overview-title'
    aria-busy={busy || undefined} data-staff-workspace-pending={busy ? '' : undefined}>
    <header className='workspace-overview-heading'>
      <h1 id='staff-overview-title'>{title}</h1>
      {summary && <div className='workspace-summary-strip' aria-hidden={busy || undefined}>{summary}</div>}
    </header>
    {notice && <div className='workspace-overview-notice'>{notice}</div>}
    <div className='workspace-overview-columns' data-has-updates={Boolean(updates) || undefined}>{actions}{updates}</div>
    <div className='workspace-overview-secondary'>{account}</div>
  </section>;
}
