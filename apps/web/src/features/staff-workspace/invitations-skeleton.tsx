import type { ReactNode } from 'react';
import { Skeleton } from '@/components/feedback/skeleton';
import type { WorkspaceLabels } from './labels';

export function StaffInvitationTable({ labels, pending = false, children }: {
  labels: WorkspaceLabels;
  pending?: boolean;
  children: ReactNode;
}) {
  return <div className="workspace-table-wrap" aria-hidden={pending || undefined}
    data-staff-invitations-pending={pending ? 'records' : undefined}>
    <table className="workspace-table">
      <thead><tr><th scope="col">{labels.common.emailAddress}</th><th scope="col">{labels.common.status}</th>
        <th scope="col">{labels.permissions.caseConversations}</th><th scope="col">{labels.invitations.expiresAt}</th>
        <th scope="col">{labels.common.actions}</th></tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>;
}

export function StaffInvitationRowsSkeleton({ labels }: { labels: WorkspaceLabels }) {
  return <StaffInvitationTable labels={labels} pending>
    {[0, 1].map(row => <tr key={row}>
      <th scope="row"><Skeleton className="h-4 w-36" /></th>
      <td data-label={labels.common.status}><Skeleton className="h-4 w-16" /></td>
      <td data-label={labels.permissions.caseConversations}><Skeleton className="h-4 w-20" /></td>
      <td data-label={labels.invitations.expiresAt}><Skeleton className="h-4 w-24" /></td>
      <td data-label={labels.common.actions}><div className="workspace-actions">
        <Skeleton className="h-11 w-20" /><Skeleton className="h-11 w-20" />
      </div></td>
    </tr>)}
  </StaffInvitationTable>;
}

export function StaffInvitationsSkeleton({ labels }: { labels: WorkspaceLabels }) {
  return <section className="workspace-panel" aria-busy="true" data-staff-invitations-pending="access">
    <h1>{labels.invitations.title}</h1>
    <div className="workspace-actions"><Skeleton className="h-11 w-28" /></div>
    <StaffInvitationRowsSkeleton labels={labels} />
    <div className="workspace-actions"><Skeleton className="h-11 w-24" /></div>
  </section>;
}
