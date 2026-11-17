'use client';

import { useEffect, useId, useRef, type ReactNode, type Ref } from 'react';
import { Button } from '@/components/controls/button';
import { Skeleton } from '@/components/feedback/skeleton';
import { Timestamp } from '@/components/formatting/timestamp';
import { CaseReference } from '@/features/tax-filing-cases/case-reference';
import { conversationListLabels } from '@/features/tax-filing-cases/list-labels';
import { useWorkspace } from './context';
import type { WorkspaceLabels } from './labels';
import { usePreparation, type PreparationAction, type PreparationData } from './preparation-client';

type PreparationLabels = WorkspaceLabels['preparation'];
type RequestRow = PreparationData['mine'][number];
type PreparationSection = 'available' | 'mine' | 'approvals';
type Action = { input: PreparationAction; label: string; primary?: boolean };

function PreparationQueue({ name, title, empty, rows }: {
  name: PreparationSection;
  title: string;
  empty?: string;
  rows: ReactNode[];
}) {
  const headingId = useId();
  return <section className='workspace-work-section' aria-labelledby={headingId} data-preparation-section={name}>
    <div className='workspace-work-section-heading'><h2 id={headingId}>{title}</h2></div>
    {rows.length ? <ul className='workspace-work-rows'>{rows}</ul> : <p className='workspace-muted'>{empty}</p>}
  </section>;
}

function PreparationCase({ caseId, taxYear, caseReferenceLabel, taxYearLabel, children, actions = [], backupAction,
  approvalActionsLabel, backupActionsLabel, focusTarget, busy, perform }: {
  caseId: string;
  taxYear: number;
  caseReferenceLabel: string;
  taxYearLabel: string;
  children?: ReactNode;
  actions?: Action[];
  backupAction?: Action;
  approvalActionsLabel?: string;
  backupActionsLabel?: string;
  focusTarget?: Ref<HTMLLIElement>;
  busy: boolean;
  perform: (input: PreparationAction) => void;
}) {
  const referenceId = useId();
  function actionButton({ input, label, primary }: Action) {
    return <Button key={input.operation} type='button' variant={primary ? 'primary' : 'secondary'}
      aria-describedby={referenceId} disabled={busy} data-preparation-action={input.operation}
      onClick={() => perform(input)}>{label}</Button>;
  }

  return <li className='workspace-task min-w-0' data-preparation-case={caseId} ref={focusTarget}
    tabIndex={focusTarget ? -1 : undefined} aria-labelledby={focusTarget ? referenceId : undefined}>
    <div className='flex min-w-0 flex-wrap items-baseline justify-between gap-x-2'>
      <strong id={referenceId} className='[overflow-wrap:anywhere]'>{caseReferenceLabel} <CaseReference value={caseId} /></strong>
      <span className='workspace-muted'>{taxYearLabel} {taxYear}</span>
    </div>
    {children}
    {(actions.length > 0 || backupAction) && <div className='workspace-preparation-actions'>
      {actions.length > 0 && <div role={approvalActionsLabel ? 'group' : undefined} aria-label={approvalActionsLabel}>
        {actions.map(actionButton)}
      </div>}
      {backupAction && <div role='group' aria-label={backupActionsLabel}>{actionButton(backupAction)}</div>}
    </div>}
  </li>;
}

function RequestDetails({ row, copy, locale, showRequester, pickupConfirmation }: {
  row: RequestRow;
  copy: PreparationLabels;
  locale: string;
  showRequester?: boolean;
  pickupConfirmation?: string;
}) {
  return <div className='space-y-1'>
    <strong>{pickupConfirmation ?? (row.state === 'pending' ? copy.awaitingApproval : copy[row.state])}</strong>
    <dl className='workspace-muted space-y-1'>
      {showRequester && row.requesterName && <div className='flex flex-wrap gap-x-2'>
        <dt>{copy.requestedBy}</dt><dd>{row.requesterName}</dd>
      </div>}
      {showRequester && row.requestedAt && <div className='flex flex-wrap gap-x-2'>
        <dt>{copy.requestedAt}</dt><dd><Timestamp value={row.requestedAt} locale={locale} /></dd>
      </div>}
      {row.state === 'pending' && row.expiresAt && <div className='flex flex-wrap gap-x-2'>
        <dt>{copy.holdExpires}</dt><dd><Timestamp value={row.expiresAt} locale={locale} /></dd>
      </div>}
    </dl>
    {row.flaggedForOperations && <strong className='workspace-preparation-follow-up'>{copy.followUpNeeded}</strong>}
  </div>;
}

function reviewRequests(approvals: RequestRow[], operations: RequestRow[]) {
  const requests = new Map(approvals.map(row => [row.id, { row, canDecide: true, canRouteToBackup: false }]));
  for (const row of operations) {
    requests.set(row.id, { row, canDecide: requests.has(row.id), canRouteToBackup: row.canActivateBackup });
  }
  return [...requests.values()].sort((a, b) => Number(b.row.flaggedForOperations) - Number(a.row.flaggedForOperations));
}

export function WorkspacePreparationPage() {
  const { labels, locale, state: workspace } = useWorkspace();
  const { state, perform, retry } = usePreparation();
  const copy = labels.preparation;
  const admin = workspace.admission?.membership.role === 'admin';
  const loading = state.phase === 'loading';
  const denied = state.phase === 'denied';
  const busy = state.pending !== null;
  const data = state.phase === 'ready' ? state.data : null;
  const activeWork = data?.mine.find(row => row.state === 'pending' || row.state === 'assigned');
  const pickup = typeof state.feedback === 'object' ? state.feedback : null;
  const confirmedPickup = activeWork && pickup?.id === activeWork.id && pickup.caseId === activeWork.caseId ? activeWork : null;
  const pickupConfirmation = confirmedPickup?.state === 'assigned' ? copy.assignedToYou
    : confirmedPickup ? copy.requestSent : undefined;
  const resultRow = useRef<HTMLLIElement>(null);

  useEffect(() => {
    if (confirmedPickup && document.activeElement === document.body) resultRow.current?.focus();
  }, [confirmedPickup]);

  const failure = denied ? copy.denied
    : state.feedback === 'conflict' ? copy.conflict
    : state.feedback === 'unavailable' ? copy.unconfirmed
    : state.phase === 'error' ? copy.unavailable : null;
  const status = loading ? labels.common.loading
    : busy ? copy.saving
    : pickupConfirmation ?? (data && (pickup || state.feedback === 'updated') ? copy.updated : '');
  const caseProps = { caseReferenceLabel: copy.caseReference, taxYearLabel: conversationListLabels[locale].taxYear, busy, perform };
  const myWork = data && <PreparationQueue key='mine' name='mine' title={copy.myWork} empty={copy.myWorkEmpty}
    rows={data.mine.map(row => <PreparationCase key={row.id} {...caseProps} caseId={row.caseId} taxYear={row.taxYear}
      focusTarget={row === confirmedPickup ? resultRow : undefined} actions={row.state === 'pending' ? [
        { input: { operation: 'withdraw', id: row.id }, label: copy.withdraw },
      ] : []}>
      <RequestDetails row={row} copy={copy} locale={locale} pickupConfirmation={row === confirmedPickup ? pickupConfirmation : undefined} />
    </PreparationCase>)} />;
  const available = data && <PreparationQueue key='available' name='available' title={copy.available}
    empty={activeWork ? copy.pickupLimit : copy.availableEmpty} rows={data.available.map(row =>
      <PreparationCase key={row.caseId} {...caseProps} caseId={row.caseId} taxYear={row.taxYear} actions={[
        { input: { operation: 'pickup', caseId: row.caseId }, label: row.level === 'senior' ? copy.pickup : copy.requestPickup, primary: true },
      ]} />)} />;
  const reviews = data && admin ? reviewRequests(data.approvals, data.operations) : [];

  return <section className='workspace-work workspace-preparation' aria-labelledby='staff-preparation-title'>
    <header className='workspace-work-heading'>
      <h1 id='staff-preparation-title' tabIndex={-1}>{copy.title}</h1>
      <p role='status' className={pickupConfirmation || !status ? 'sr-only' : 'workspace-muted'}>{status}</p>
    </header>
    {failure && <section className='workspace-work-section flex flex-wrap items-center justify-between gap-2'>
      <p role='alert' className='workspace-error'>{failure}</p>
      {!denied && <Button type='button' variant='secondary' disabled={busy || loading} onClick={retry}>
        {state.feedback ? labels.common.refresh : labels.common.retry}
      </Button>}
    </section>}
    {loading && <div className='workspace-work-section' aria-busy='true' data-staff-resource-pending=''>
      <div aria-hidden='true' className='workspace-work-skeleton'>
        {[0, 1, 2].map(row => <div key={row} className='workspace-task'><Skeleton className='h-5 w-3/5' /></div>)}
      </div>
    </div>}
    {data && <div className='workspace-work-domain'>
      {reviews.length > 0 && <PreparationQueue name='approvals' title={copy.approvals} rows={reviews.map(({ row, canDecide, canRouteToBackup }) =>
        <PreparationCase key={row.id} {...caseProps} caseId={row.caseId} taxYear={row.taxYear}
          approvalActionsLabel={copy.approvalActionGroup} backupActionsLabel={copy.backupActionGroup}
          actions={row.state === 'pending' && canDecide ? [
            { input: { operation: 'approve', id: row.id }, label: copy.approve, primary: true },
            { input: { operation: 'decline', id: row.id }, label: copy.decline },
          ] : []} backupAction={row.state === 'pending' && canRouteToBackup
            ? { input: { operation: 'activateBackup', id: row.id }, label: copy.activateBackup } : undefined}>
          <RequestDetails row={row} copy={copy} locale={locale} showRequester />
        </PreparationCase>)} />}
      {activeWork ? [myWork, available] : [available, myWork]}
    </div>}
  </section>;
}
