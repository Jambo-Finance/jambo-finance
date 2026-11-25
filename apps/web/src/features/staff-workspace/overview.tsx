'use client';

import { useEffect, useState } from 'react';
import { Link } from '@/localization/navigation';
import { Button } from '@/components/controls/button';
import { generalSupportLabels } from '@/features/general-support/labels';
import type { WorkspaceSummary } from '@/server/staff-workspace/contracts';
import { WorkspaceRequestError } from './http-client';
import { useWorkspace, workspaceError } from './context';
import { GeneralSupportQueuePreview } from './work';
import { StaffCaseNotices, StaffSupportNotices } from './support-notices';
import { WorkspaceOverviewSurface } from './overview-surface';

export function WorkspaceOverviewPage() {
  const { controller, state, labels, locale } = useWorkspace();
  const [result, setResult] = useState<{ epoch: number; counts: WorkspaceSummary | null; error: unknown } | null>(null);
  const admin = state.admission?.membership.role === 'admin';
  const hasCaseWork = state.admission?.capabilities.caseConversations;
  const hasGeneralSupport = state.admission?.capabilities.generalSupport;
  const showSummary = admin || hasCaseWork;
  const viewerUserId = state.admission?.viewer.userId;
  const sessionId = state.admission?.viewer.sessionId;
  const epoch = state.epoch;
  const bundled = showSummary ? controller.readEntryOverviewSummary() : undefined;
  useEffect(() => {
    if (bundled || !showSummary || !viewerUserId || !sessionId) return;
    const abort = new AbortController();
    function isCurrent() {
      const current = controller.getSnapshot();
      return !abort.signal.aborted && current.phase === 'active' && current.epoch === epoch
        && current.admission?.viewer.userId === viewerUserId && current.admission?.viewer.sessionId === sessionId;
    }
    queueMicrotask(() => {
      if (!isCurrent() || controller.readEntryOverviewSummary()) return;
      void controller.client.request<WorkspaceSummary>('summary', {}, abort.signal).then(value => {
        if (!isCurrent()) return;
        if (value?.viewer?.userId !== viewerUserId || value.viewer.sessionId !== sessionId) { controller.denied(); return; }
        setResult({ epoch, counts: value, error: null });
      }, failure => {
        if (!isCurrent()) return;
        if (failure instanceof WorkspaceRequestError && failure.status === 401) {
          void controller.recheckSession();
          return;
        }
        if (failure instanceof WorkspaceRequestError && failure.status === 403) controller.denied();
        else setResult({ epoch, counts: null, error: failure });
      });
    });
    return () => abort.abort();
  }, [bundled, controller, epoch, sessionId, showSummary, viewerUserId]);
  const counts = bundled ?? (result?.epoch === epoch ? result.counts : null);
  const error = !bundled && result?.epoch === epoch ? result.error : null;
  return <WorkspaceOverviewSurface title={labels.nav.overview} role={state.admission && labels.roles[state.admission.membership.role]}
    summary={showSummary && <>
      {hasCaseWork && <Link href='/staff/work/conversations' className='workspace-summary-item'>
        <span>{labels.overview.conversationsShown}</span><strong>{counts?.conversationsShown ?? '—'}</strong></Link>}
      {admin && <><Link href='/staff/administration/members' className='workspace-summary-item'>
        <span>{labels.overview.activeMembers}</span><strong>{counts?.activeMembers ?? '—'}</strong></Link>
        <Link href='/staff/administration/invitations' className='workspace-summary-item'>
          <span>{labels.overview.pendingInvitations}</span><strong>{counts?.pendingInvitations ?? '—'}</strong></Link></>}
    </>}
    actions={<section className='workspace-ledger'><h2>{labels.overview.nextActions}</h2>
      {hasGeneralSupport && <StaffSupportNotices />}
      {hasCaseWork && <StaffCaseNotices />}
      {(hasGeneralSupport || hasCaseWork) && <div className='workspace-task'>
        <strong>{labels.work.activeQueue}</strong>
        <Link href='/staff/work' className='workspace-link'>{labels.work.viewQueue}</Link>
      </div>}
      {hasGeneralSupport && <GeneralSupportQueuePreview
        queue={state.admission?.capabilities.manageGeneralSupport ? 'needsApproval' : 'myWork'} showLoadingSkeleton={false} />}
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
