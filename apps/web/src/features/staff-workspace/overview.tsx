'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import { Link } from '@/localization/navigation';
import { Button } from '@/components/controls/button';
import { generalSupportLabels } from '@/features/general-support/labels';
import type { WorkspaceOverview } from '@/server/staff-workspace/contracts';
import { WorkspaceRequestError } from './http-client';
import { useWorkspace, workspaceError } from './context';
import { WorkspaceOverviewSurface } from './overview-surface';

export function WorkspaceOverviewPage() {
  const { controller, state, labels, locale } = useWorkspace();
  const list = useSyncExternalStore(controller.conversations.subscribe, controller.conversations.getSnapshot, controller.conversations.getSnapshot);
  const [counts, setCounts] = useState<WorkspaceOverview | null>(null);
  const [error, setError] = useState<unknown>(null);
  const admin = state.admission?.membership.role === 'admin';
  const epoch = state.epoch;
  useEffect(() => {
    if (!admin) return;
    const abort = new AbortController();
    void controller.client.request<WorkspaceOverview>('overview', {}, abort.signal).then(value => {
      if (!abort.signal.aborted && controller.getSnapshot().epoch === epoch) setCounts(value);
    }, failure => {
      if (abort.signal.aborted || controller.getSnapshot().epoch !== epoch) return;
      if (failure instanceof WorkspaceRequestError && [401, 403].includes(failure.status)) controller.denied();
      else setError(failure);
    });
    return () => abort.abort();
  }, [admin, controller, epoch]);
  const hasCaseWork = state.admission?.capabilities.caseConversations;
  useEffect(() => {
    if (hasCaseWork) void controller.loadConversations();
  }, [controller, epoch, hasCaseWork]);
  const hasGeneralSupport = state.admission?.capabilities.generalSupport;
  return <WorkspaceOverviewSurface title={labels.nav.overview} role={state.admission && labels.roles[state.admission.membership.role]}
    summary={(admin || hasCaseWork) && <>
      {hasCaseWork && <Link href='/staff/work/conversations' className='workspace-summary-item'>
        <span>{labels.overview.conversationsShown}</span><strong>{list.phase === 'ready' ? list.rows.length : '—'}</strong></Link>}
      {admin && <><Link href='/staff/administration/members' className='workspace-summary-item'>
        <span>{labels.overview.activeMembers}</span><strong>{counts?.activeMembers ?? '—'}</strong></Link>
        <Link href='/staff/administration/invitations' className='workspace-summary-item'>
          <span>{labels.overview.pendingInvitations}</span><strong>{counts?.pendingInvitations ?? '—'}</strong></Link></>}
    </>}
    actions={<section className='workspace-ledger'><h2>{labels.overview.nextActions}</h2>
      {hasCaseWork && <div className='workspace-task'><strong>{labels.nav.caseConversations}</strong><Link href='/staff/work/conversations' className='workspace-link'>{labels.overview.viewConversations}</Link></div>}
      {hasGeneralSupport && <div className='workspace-task'><strong>{generalSupportLabels[locale].nav.staff}</strong>
        <Link href='/staff/work/general-support' className='workspace-link'>{labels.common.view}</Link></div>}
      {admin && <><div className='workspace-task'><strong>{labels.nav.staffInvitations}</strong><Link href='/staff/administration/invitations' className='workspace-link'>{labels.overview.viewInvitations}</Link></div>
        <div className='workspace-task'><strong>{labels.removal.title}</strong><Link href='/staff/administration/removal-requests' className='workspace-link'>{labels.common.view}</Link></div></>}
      {!hasCaseWork && !hasGeneralSupport && !admin && <p className='workspace-muted'>{labels.overview.noPendingActions}</p>}
    </section>}
    account={<section className='workspace-overview-account'><h2>{labels.account.title}</h2><dl className='workspace-definition-list'>
        <div><dt>{labels.common.fullName}</dt><dd>{state.admission?.viewer.fullName ?? '—'}</dd></div>
        <div><dt>{labels.common.role}</dt><dd>{state.admission && labels.roles[state.admission.membership.role]}</dd></div>
      </dl><Link className='workspace-link' href='/staff/account'>{labels.common.view}</Link></section>}
    notice={error !== null && <>
      <p role='alert' className='workspace-error'>{workspaceError(labels, error)}</p>
      <div className='workspace-actions'><Button variant='secondary' onClick={() => void controller.refresh()}>{labels.common.refresh}</Button></div>
    </>} />;
}
