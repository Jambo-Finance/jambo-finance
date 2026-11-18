import type { ReactNode } from 'react';
import { Skeleton } from '@/components/feedback/skeleton';
import type { WorkspaceLabels } from './labels';

export function WorkspaceOverviewSkeleton({ labels }: { labels: WorkspaceLabels }) {
  return <WorkspaceOverviewSurface title={labels.nav.overview} busy
    role={<Skeleton className="inline-block h-3 w-16" />}
    summary={[0, 1, 2].map(item => <div key={item} className="workspace-summary-item">
      <Skeleton className="h-4 w-32" /><Skeleton className="h-9 w-10" />
    </div>)}
    actions={<section className="workspace-ledger"><h2>{labels.overview.nextActions}</h2>
      {[0, 1, 2].map(item => <div key={item} className="workspace-task">
        <Skeleton className="h-4 w-32" /><Skeleton className="h-11 w-24" />
      </div>)}
    </section>}
    account={<section className="workspace-overview-account"><h2>{labels.account.title}</h2>
      <div className="grid gap-4"><Skeleton className="h-5 w-36" /><Skeleton className="h-5 w-24" /></div>
    </section>} />;
}

export function WorkspaceOverviewSurface({ title, role, summary, actions, account, notice, busy }: {
  title: string;
  role: ReactNode;
  summary: ReactNode;
  actions: ReactNode;
  account: ReactNode;
  notice?: ReactNode;
  busy?: boolean;
}) {
  return <section className='workspace-overview' aria-labelledby='staff-overview-title'
    aria-busy={busy || undefined} data-staff-workspace-pending={busy ? '' : undefined}>
    <header className='workspace-overview-heading'>
      <p>{role}</p>
      <h1 id='staff-overview-title'>{title}</h1>
    </header>
    {summary && <div className='workspace-summary-strip' aria-hidden={busy || undefined}>{summary}</div>}
    <div className='workspace-overview-columns'>{actions}{account}</div>
    {notice && <div className='workspace-overview-notice'>{notice}</div>}
  </section>;
}
