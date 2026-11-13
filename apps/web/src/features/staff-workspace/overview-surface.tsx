import type { ReactNode } from 'react';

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
