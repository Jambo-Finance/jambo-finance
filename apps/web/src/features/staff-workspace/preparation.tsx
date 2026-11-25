'use client';

import { useEffect, useId, useRef, useState, type ReactNode, type Ref } from 'react';
import { Button } from '@/components/controls/button';
import { Skeleton } from '@/components/feedback/skeleton';
import { Timestamp } from '@/components/formatting/timestamp';
import { CaseReference } from '@/features/tax-filing-cases/case-reference';
import { conversationListLabels } from '@/features/tax-filing-cases/list-labels';
import { useWorkspace } from './context';
import type { WorkspaceLabels } from './labels';
import { usePreparation, type PreparationAction, type PreparationData } from './preparation-client';
import { PreparationTransferDialog } from './preparation-transfer-dialog';

type PreparationLabels = WorkspaceLabels['preparation'];
type RequestRow = PreparationData['mine'][number];
type AssignedRow = PreparationData['assigned'][number];
type PreparationSection = 'available' | 'mine' | 'approvals' | 'assigned';
type TransferMode = 'takeOver' | 'reassign';
type Action = { label: string; primary?: boolean } & ({ input: PreparationAction }
  | { operation: TransferMode; open: (opener: HTMLButtonElement) => void });
type Transfer = {
  row: AssignedRow;
  mode: TransferMode;
  opener: HTMLButtonElement;
  epoch: number;
  userId: string;
  sessionId: string;
  membershipRevision: number;
  signInId: string | null;
  loadCandidates: ReturnType<typeof usePreparation>['loadCandidates'];
};

function PreparationQueue({ name, title, empty, rows }: {
  name: PreparationSection;
  title: string;
  empty?: string;
  rows: ReactNode[];
}) {
  const headingId = useId();
  const assigned = name === 'assigned';
  return <section className={assigned ? 'workspace-work-section col-span-full' : 'workspace-work-section'}
    aria-labelledby={headingId} data-preparation-section={name}>
    <div className='workspace-work-section-heading'><h2 id={headingId}>{title}</h2></div>
    {rows.length ? <ul className={assigned ? 'workspace-work-rows grid-cols-1!' : 'workspace-work-rows'}>{rows}</ul>
      : <p className='workspace-muted'>{empty}</p>}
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
  function actionButton(action: Action) {
    const operation = 'input' in action ? action.input.operation : action.operation;
    return <Button key={operation} type='button' variant={action.primary ? 'primary' : 'secondary'}
      aria-describedby={referenceId} aria-haspopup={'open' in action ? 'dialog' : undefined}
      disabled={busy} data-preparation-action={operation} onClick={event => {
        if ('open' in action) action.open(event.currentTarget);
        else perform(action.input);
      }}>{action.label}</Button>;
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

function RequestDetails({ row, copy, locale, showRequester, pickupConfirmation, nameUnavailable }: {
  row: RequestRow;
  copy: PreparationLabels;
  locale: string;
  showRequester?: boolean;
  pickupConfirmation?: string;
  nameUnavailable: string;
}) {
  const reassignment = row.sourceAssignmentId !== null;
  const status = row.state === 'pending' ? copy.awaitingApproval
    : reassignment && row.state === 'expired' ? copy.reassignmentExpired : copy[row.state];
  return <div className='space-y-1'>
    {reassignment && <strong>{copy.reassignmentRequest}</strong>}
    <div><strong>{pickupConfirmation ?? status}</strong></div>
    <dl className='workspace-muted space-y-1'>
      {showRequester && (row.requesterName || reassignment) && <div className='flex flex-wrap gap-x-2'>
        <dt>{reassignment ? copy.proposedPreparer : copy.requestedBy}</dt>
        <dd className='[overflow-wrap:anywhere]'>{row.requesterName?.trim() || nameUnavailable}</dd>
      </div>}
      {showRequester && row.requestedAt && <div className='flex flex-wrap gap-x-2'>
        <dt>{copy.requestedAt}</dt><dd><Timestamp value={row.requestedAt} locale={locale} /></dd>
      </div>}
      {row.state === 'pending' && row.expiresAt && <div className='flex flex-wrap gap-x-2'>
        <dt>{reassignment ? copy.approvalDeadline : copy.holdExpires}</dt><dd><Timestamp value={row.expiresAt} locale={locale} /></dd>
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
  const { controller, labels, locale, state: workspace } = useWorkspace();
  const { state, perform, retry, loadCandidates } = usePreparation();
  const copy = labels.preparation;
  const admin = workspace.admission?.membership.role === 'admin';
  const loading = state.phase === 'loading';
  const denied = state.phase === 'denied';
  const busy = state.pending !== null;
  const data = state.phase === 'ready' ? state.data : null;
  const activeWork = data?.mine.find(row => row.state === 'pending' || row.state === 'assigned');
  const assigned = admin && data ? data.assigned : [];
  const assignedCaseIds = new Set(assigned.map(row => row.caseId));
  const myRows = data?.mine.filter(row => row.state !== 'assigned' || !assignedCaseIds.has(row.caseId)) ?? [];
  const hasOwnAssignedRow = activeWork?.state === 'assigned' && assignedCaseIds.has(activeWork.caseId);
  const pickup = typeof state.feedback === 'object' ? state.feedback : null;
  const confirmedPickup = activeWork && pickup?.id === activeWork.id && pickup.caseId === activeWork.caseId ? activeWork : null;
  const pickupConfirmation = confirmedPickup?.state === 'assigned' ? copy.assignedToYou
    : confirmedPickup ? copy.requestSent : undefined;
  const heading = useRef<HTMLHeadingElement>(null);
  const resultRow = useRef<HTMLLIElement>(null);
  const [assignmentFocus, setAssignmentFocus] = useState<{ caseId: string; epoch: number } | null>(null);
  const restoredAssignmentFocus = useRef(assignmentFocus);
  const [transfer, setTransfer] = useState<Transfer | null>(null);

  useEffect(() => {
    if (!data) return;
    if (confirmedPickup && document.activeElement === document.body) resultRow.current?.focus();
    if (assignmentFocus?.epoch === workspace.epoch && restoredAssignmentFocus.current !== assignmentFocus && !document.hidden) {
      const focused = document.activeElement;
      if (focused === document.body || focused === heading.current || !focused?.isConnected) {
        (resultRow.current ?? heading.current)?.focus();
      }
      restoredAssignmentFocus.current = assignmentFocus;
    }
  }, [assignmentFocus, confirmedPickup, data, workspace.epoch]);

  function openTransfer(row: AssignedRow, mode: TransferMode, opener: HTMLButtonElement) {
    const admission = workspace.admission;
    if (!admin || !data || busy || !admission) return;
    const selection = { row, mode, opener, epoch: workspace.epoch, userId: admission.viewer.userId, sessionId: admission.viewer.sessionId,
      membershipRevision: admission.membership.revision, signInId: admission.sessionPolicy.signInId, loadCandidates };
    if (transferIsCurrent(selection)) setTransfer(selection);
  }

  function transferIsCurrent(selection: Transfer) {
    const snapshot = controller.getSnapshot();
    const admission = snapshot.admission;
    const session = controller.session.getSnapshot().phase;
    return !document.hidden && (session === 'ready' || session === 'warning')
      && snapshot.phase === 'active' && snapshot.reauthenticationKey === null && snapshot.epoch === selection.epoch
      && admission?.membership.role === 'admin' && admission.membership.revision === selection.membershipRevision
      && admission.sessionPolicy.signInId === selection.signInId
      && admission.viewer.userId === selection.userId && admission.viewer.sessionId === selection.sessionId;
  }

  function settleTransfer(selection: Transfer) {
    setAssignmentFocus({ caseId: selection.row.caseId, epoch: selection.epoch });
    setTransfer(null);
  }

  async function performAssignedCaseAction(caseId: string, action: PreparationAction) {
    const outcome = await perform(action);
    if (outcome === 'updated' || outcome === 'conflict') setAssignmentFocus({ caseId, epoch: workspace.epoch });
  }

  const failure = denied ? copy.denied
    : state.feedback === 'conflict' ? copy.conflict
    : state.feedback === 'unavailable' ? copy.unconfirmed
    : state.phase === 'error' ? copy.unavailable : null;
  const feedback = state.feedback;
  const acknowledgedAction = feedback === 'joined' ? copy.joinedPreparation
    : feedback === 'takenOver' ? copy.preparationTakenOver
    : feedback === 'reassigned' ? copy.preparationReassigned
    : feedback === 'reassignmentPending' ? copy.reassignmentPending
    : pickup || feedback === 'updated' ? copy.updated : '';
  const status = loading ? labels.common.loading : busy ? copy.saving : pickupConfirmation ?? (data ? acknowledgedAction : '');
  const caseProps = { caseReferenceLabel: copy.caseReference, taxYearLabel: conversationListLabels[locale].taxYear, busy, perform };
  const myWork = data && (myRows.length > 0 || !hasOwnAssignedRow) && <PreparationQueue key='mine' name='mine'
    title={copy.myWork} empty={copy.myWorkEmpty} rows={myRows.map(row => <PreparationCase key={row.id} {...caseProps}
      caseId={row.caseId} taxYear={row.taxYear}
      focusTarget={row === confirmedPickup ? resultRow : undefined} actions={row.state === 'pending' ? [
        { input: { operation: 'withdraw', id: row.id }, label: copy.withdraw },
      ] : []}>
      <RequestDetails row={row} copy={copy} locale={locale} nameUnavailable={labels.common.nameUnavailable}
        pickupConfirmation={row === confirmedPickup ? pickupConfirmation : undefined} />
    </PreparationCase>)} />;
  const assignments = data && admin && <PreparationQueue key='assigned' name='assigned' title={copy.assignedCases}
    empty={copy.assignedCasesEmpty} rows={assigned.map(row => {
      const actions: Action[] = [];
      if (row.canJoin) actions.push({ input: { operation: 'join', assignmentId: row.assignmentId }, label: copy.joinPreparation });
      if (row.canTakeOver) actions.push({ operation: 'takeOver', label: copy.takeOverPreparation,
        open: opener => openTransfer(row, 'takeOver', opener) });
      if (row.canReassign) actions.push({ operation: 'reassign', label: copy.reassignPreparation,
        open: opener => openTransfer(row, 'reassign', opener) });
      const justPickedUp = row.caseId === confirmedPickup?.caseId && confirmedPickup.state === 'assigned';
      const focus = justPickedUp || (!confirmedPickup && row.caseId === assignmentFocus?.caseId && workspace.epoch === assignmentFocus.epoch);
      return <PreparationCase key={row.caseId} {...caseProps} caseId={row.caseId} taxYear={row.taxYear} actions={actions}
        perform={action => void performAssignedCaseAction(row.caseId, action)} focusTarget={focus ? resultRow : undefined}>
        <dl className='space-y-1'>
          <div className='flex flex-wrap gap-x-2'>
            <dt>{copy.responsiblePreparer}</dt><dd className='[overflow-wrap:anywhere]'>{row.responsiblePreparer.fullName.trim() || labels.common.nameUnavailable}</dd>
          </div>
          {row.contributors.map(person => <div key={person.userId} className='flex flex-wrap gap-x-2'>
            <dt>{copy.preparationContributor}</dt><dd className='[overflow-wrap:anywhere]'>{person.fullName.trim() || labels.common.nameUnavailable}</dd>
          </div>)}
        </dl>
        {row.pendingTransfer && <div className='space-y-1'>
          <strong>{copy.reassignmentPending}</strong>
          <dl className='workspace-muted space-y-1'>
            <div className='flex flex-wrap gap-x-2'>
              <dt>{copy.proposedPreparer}</dt>
              <dd className='[overflow-wrap:anywhere]'>{row.pendingTransfer.fullName.trim() || labels.common.nameUnavailable}</dd>
            </div>
            <div className='flex flex-wrap gap-x-2'>
              <dt>{copy.approvalDeadline}</dt><dd><Timestamp value={row.pendingTransfer.expiresAt} locale={locale} /></dd>
            </div>
          </dl>
        </div>}
        {justPickedUp && <strong>{copy.assignedToYou}</strong>}
      </PreparationCase>;
    })} />;
  const available = data && <PreparationQueue key='available' name='available' title={copy.available}
    empty={activeWork ? copy.pickupLimit : copy.availableEmpty} rows={data.available.map(row =>
      <PreparationCase key={row.caseId} {...caseProps} caseId={row.caseId} taxYear={row.taxYear} actions={[
        { input: { operation: 'pickup', caseId: row.caseId }, label: row.level === 'senior' ? copy.pickup : copy.requestPickup, primary: true },
      ]} />)} />;
  const reviews = data && admin ? reviewRequests(data.approvals, data.operations) : [];

  return <section className='workspace-work workspace-preparation' aria-labelledby='staff-preparation-title'>
    <header className='workspace-work-heading'>
      <h1 id='staff-preparation-title' tabIndex={-1} ref={heading}>{copy.title}</h1>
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
          <RequestDetails row={row} copy={copy} locale={locale} nameUnavailable={labels.common.nameUnavailable} showRequester />
        </PreparationCase>)} />}
      {activeWork ? [myWork, assignments, available] : [available, myWork, assignments]}
    </div>}
    {transfer && admin && transfer.epoch === workspace.epoch
      && transfer.membershipRevision === workspace.admission?.membership.revision
      && transfer.signInId === workspace.admission.sessionPolicy.signInId
      && transfer.userId === workspace.admission.viewer.userId && transfer.sessionId === workspace.admission.viewer.sessionId
      && <PreparationTransferDialog
      mode={transfer.mode} row={transfer.row} labels={labels} locale={locale}
      returnFocus={{ opener: transfer.opener, fallbackRef: heading }} loadCandidates={transfer.loadCandidates}
      perform={perform} isCurrent={() => transferIsCurrent(transfer)} onClose={() => setTransfer(null)}
      focusRestored={() => Boolean(resultRow.current && document.activeElement === resultRow.current)}
      onSettled={() => settleTransfer(transfer)} onRefresh={() => {
        retry();
        settleTransfer(transfer);
      }} />}
  </section>;
}
