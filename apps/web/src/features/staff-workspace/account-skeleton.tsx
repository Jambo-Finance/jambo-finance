import type { ReactNode } from 'react';
import { Skeleton } from '@/components/feedback/skeleton';
import { AccountSettingsSkeleton } from '@/features/account-settings/skeleton';
import type { WorkspaceLabels } from './labels';

export function WorkspaceAccountSurface({ labels, role, busy, children }: {
  labels: WorkspaceLabels; role?: string; busy?: boolean; children?: ReactNode;
}) {
  return <><header className='workspace-heading'><div><h1>{labels.account.title}</h1></div></header>
    <section className='workspace-panel' aria-busy={busy || undefined}>
      <dl className='workspace-definition-list'><div><dt>{labels.common.role}</dt>
        <dd>{busy ? <Skeleton className='h-5 w-24' /> : role}</dd></div></dl>
      {children}
    </section></>;
}

export function WorkspaceAccountSettingsSkeleton() {
  return <div aria-busy='true' data-staff-resource-pending=''>
    <AccountSettingsSkeleton />
    <div className='workspace-actions'><Skeleton className='h-11 w-32 rounded-lg' /></div>
  </div>;
}

export function WorkspaceAccountSkeleton({ labels }: { labels: WorkspaceLabels }) {
  return <WorkspaceAccountSurface labels={labels} busy><WorkspaceAccountSettingsSkeleton /></WorkspaceAccountSurface>;
}
