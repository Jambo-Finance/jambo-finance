import { Skeleton } from '@/components/feedback/skeleton';
import type { WorkspaceLabels } from './labels';

export function StaffInvitationRowsSkeleton() {
  return <div className="grid gap-2" aria-hidden="true" data-staff-invitations-pending="records">
    {[0, 1, 2].map(row => <Skeleton key={row} className="h-11 w-full" />)}
  </div>;
}

export function StaffInvitationsSkeleton({ labels }: { labels: WorkspaceLabels }) {
  return <section className="workspace-administration" aria-busy="true" data-staff-invitations-pending="access">
    <header className="workspace-panel workspace-administration-heading">
      <h1>{labels.invitations.title}</h1><Skeleton className="h-11 w-28" />
    </header>
    <div className="workspace-directory" data-selected={false}>
      <section className="workspace-panel"><StaffInvitationRowsSkeleton /></section>
      <section className="workspace-panel workspace-directory-detail" aria-hidden="true">
        <Skeleton className="mb-3 h-5 w-3/5" /><Skeleton className="h-16 w-full" />
      </section>
    </div>
  </section>;
}
