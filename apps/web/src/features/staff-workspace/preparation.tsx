'use client';

import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { Button } from '@/components/controls/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle, type DialogFocusReturn } from '@/components/controls/dialog';
import { TextField } from '@/components/controls/text-field';
import { Skeleton } from '@/components/feedback/skeleton';
import { Timestamp } from '@/components/formatting/timestamp';
import { CaseReference } from '@/features/tax-filing-cases/case-reference';
import { conversationListLabels } from '@/features/tax-filing-cases/list-labels';
import { isGuidedW2FormNumber, orderedGuidedW2FormFiles, type GuidedDocumentReceipt,
  type StaffIntakeSubmissionDetail } from '@/features/client-account/intake-contracts';
import { Link } from '@/localization/navigation';
import { useWorkspace } from './context';
import type { WorkspaceLabels } from './labels';
import { usePreparation, type PreparationAction, type PreparationData } from './preparation-client';
import { PreparationTransferDialog } from './preparation-transfer-dialog';
import { PreparationFactsReview, type PreparationFactsReviewProps } from './preparation-facts';
import { createPreparationFactsHttpPort, useOrdinaryPreparationCompleteness, usePreparationFactsAdmission,
  type PreparationFactsSelection, type PreparationFactsPort, type PreparationFactsAdmissionPort } from './preparation-facts-client';

/** An entry selection, never preparation or preview authority. Conflicting
 * versions of the same source require resolution rather than a latest guess. */
export function preparationFactsSources(submission: StaffIntakeSubmissionDetail['submission']) {
  const { review, confirmation } = submission;
  if (review.taxYear !== 2026 || confirmation.taxFilingCaseId !== review.taxFilingCaseId
    || confirmation.revision !== review.revision || confirmation.reviewToken !== review.reviewToken) return [];
  const requirements = review.requirements.filter(requirement => requirement.kind === 'w2' && (requirement.source === undefined
    || (requirement.source.type === 'employer' && requirement.source.record === 'w2'
      && requirement.source.id === requirement.sourceId && requirement.source.personId === undefined)));
  return requirements.flatMap(({ sourceId, versionIds }) => {
    if (requirements.filter(requirement => requirement.sourceId === sourceId).length !== 1) return [];
    const versions = new Set(versionIds);
    const files = review.files.filter(file => versions.has(file.versionId));
    if (versions.size !== versionIds.length || files.length !== versionIds.length
      || new Set(files.map(file => file.versionId)).size !== versionIds.length || files.some(file =>
        file.kind !== 'w2' || file.owner !== 'primary' || !isGuidedW2FormNumber(file.formNumber)
        || file.source?.id !== sourceId || file.source.type !== 'employer' || file.source.record !== 'w2'
        || file.source.personId !== undefined || file.receipt.state !== 'received' || file.versionId !== file.receipt.versionId)) return [];
    const groups = new Map<number, GuidedDocumentReceipt[]>();
    for (const file of files) {
      const group = groups.get(file.formNumber) ?? [];
      group.push(file); groups.set(file.formNumber, group);
    }
    return [...groups].sort(([first], [second]) => first - second).flatMap(([formNumber, group]) => {
      const pages = orderedGuidedW2FormFiles(group);
      if (!pages?.length) return [];
      const [anchor] = pages;
      return [{ caption: anchor.caption, selection: { taxFilingCaseId: review.taxFilingCaseId,
        submissionId: confirmation.id, sourceId, documentVersionId: anchor.versionId, formNumber,
        pageVersionIds: pages.map(file => file.versionId) } satisfies PreparationFactsSelection }];
    });
  });
}

/** The ordinary saved-intake consumer uses the native endpoint. The injected
 * rehearsal port remains available to the separately recorded test fixture. */
export function WorkspacePreparationFacts({ selection }: { selection: PreparationFactsSelection }) {
  const { state } = useWorkspace();
  const userId = state.admission?.viewer.userId, sessionId = state.admission?.viewer.sessionId;
  const port = useMemo(() => userId && sessionId ? createPreparationFactsHttpPort(selection, { userId, sessionId }) : null,
    [selection, sessionId, userId]);
  if (!port || state.phase !== 'active' || state.reauthenticationKey !== null) return null;
  return <PreparationFactsAdmission selection={selection} port={port} />;
}

function StartPreparingConfirmation({ selection, admission, returnFocus, onClose }: {
  selection: PreparationFactsSelection; admission: ReturnType<typeof usePreparationFactsAdmission>;
  returnFocus: DialogFocusReturn; onClose: () => void;
}) {
  const { labels, locale } = useWorkspace();
  const copy = labels.preparationFacts, uncertain = admission.state.feedback === 'uncertain';
  const frozen = admission.state.pending || uncertain;
  async function confirm() {
    const outcome = await admission.start();
    if (outcome === 'admitted' || outcome === 'changed') onClose();
  }
  return <Dialog open onOpenChange={open => { if (!open && !frozen) onClose(); }}>
    <DialogContent className='workspace-dialog overflow-y-auto p-4!' lang={locale} returnFocus={returnFocus}
      data-preparation-admission-confirmation
      onEscapeKeyDown={event => { if (frozen) event.preventDefault(); }}>
      <form className='workspace-form gap-3!' onSubmit={event => { event.preventDefault(); if (!frozen) void confirm(); }}>
        <DialogTitle>{copy.startPreparingTitle}</DialogTitle>
        <DialogDescription>{copy.startPreparingHelp}</DialogDescription>
        <dl className='grid min-w-0 gap-2 text-sm'>
          <div><dt className='workspace-muted'>{labels.preparation.caseReference}</dt><dd><CaseReference value={selection.taxFilingCaseId} /></dd></div>
          <div><dt className='workspace-muted'>{copy.submission}</dt><dd className='break-all'>{selection.submissionId}</dd></div>
          <div><dt className='workspace-muted'>{copy.source}</dt><dd className='break-all'>{selection.sourceId}</dd></div>
          <div><dt className='workspace-muted'>{copy.form}</dt><dd>W-2 · {selection.formNumber ?? 1}</dd></div>
          <div><dt className='workspace-muted'>{copy.sourceVersion}</dt><dd className='break-all'>{selection.documentVersionId}</dd></div>
        </dl>
        {uncertain && <p role='alert'>{copy.preparationAdmissionUncertain}</p>}
        <div className='workspace-actions'>
          {uncertain ? <Button disabled={admission.state.pending} onClick={() => void admission.retryAction()}>{copy.retrySameAction}</Button>
            : <Button type='submit' disabled={admission.state.pending} data-confirm-start-preparing>
              {admission.state.pending ? copy.startPreparingSaving : copy.startPreparing}
            </Button>}
          <Button variant='secondary' disabled={frozen} onClick={onClose}>{copy.cancel}</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}

/** Status reads never start preparation. Only the explicit confirmed command
 * can close Client Intake editing; an unconfirmed result still needs its ACK. */
function PreparationFactsAdmission({ selection, port }: {
  selection: PreparationFactsSelection; port: PreparationFactsPort & PreparationFactsAdmissionPort;
}) {
  const { state: workspace, labels } = useWorkspace();
  const admission = usePreparationFactsAdmission(selection, port), { state } = admission;
  const copy = labels.preparationFacts, title = useRef<HTMLHeadingElement>(null);
  const reviewRegion = useRef<HTMLElement>(null);
  const [opened, setOpened] = useState<{ key: string; opener: HTMLButtonElement } | null>(null);
  const data = state.data, viewer = workspace.admission;
  const key = JSON.stringify([workspace.epoch, viewer?.viewer.userId, viewer?.viewer.sessionId,
    viewer?.membership.revision, viewer?.sessionPolicy.signInId, selection,
    data?.expectedReviewToken, data?.sourceToken]);
  useEffect(() => {
    if (state.feedback === 'admitted' && !document.hidden && workspace.phase === 'active'
      && workspace.reauthenticationKey === null && document.activeElement === document.body) reviewRegion.current?.focus();
  }, [state.feedback, workspace.phase, workspace.reauthenticationKey]);
  if (workspace.phase !== 'active' || workspace.reauthenticationKey !== null) return null;
  if (data?.status === 'admitted' && state.feedback !== 'uncertain' && !state.pending) return <section
    ref={reviewRegion} tabIndex={-1} aria-label={copy.title}>
    {state.feedback === 'admitted' && <p role='status'>{copy.preparationStarted}</p>}
    <PreparationFactsReview selection={selection} port={port} />
  </section>;
  const canAdmit = state.phase === 'ready' && data?.status === 'ready-to-admit' && data.canAdmit;
  const dialogIsCurrent = opened?.key === key && canAdmit;
  return <section className='workspace-work-section grid gap-3' aria-busy={state.phase === 'loading'} data-staff-preparation-admission>
    <h2 ref={title} tabIndex={-1}>{copy.title}</h2>
    {state.phase === 'loading' ? <p role='status'>{copy.preparationReadinessLoading}</p>
      : state.phase === 'denied' ? <p role='alert'>{copy.denied}</p>
      : state.phase === 'error' ? <><p role='alert'>{state.feedback === 'changed' ? copy.preparationAdmissionChanged : copy.preparationReadinessUnavailable}</p>
        <Button variant='secondary' className='justify-self-start' onClick={admission.retry}>{copy.reload}</Button></>
      : <>
        {state.feedback === 'changed' && <p role='alert'>{copy.preparationAdmissionChanged}</p>}
        {state.feedback === 'uncertain' && !dialogIsCurrent && <>
          <p role='alert'>{copy.preparationAdmissionUncertain}</p>
          <Button className='justify-self-start' disabled={state.pending} onClick={() => void admission.retryAction()}>{copy.retrySameAction}</Button>
        </>}
        {canAdmit && <>
          <p>{copy.startPreparingHelp}</p>
          <Button className='justify-self-start' disabled={state.pending || state.feedback === 'uncertain'} data-start-preparing
            aria-haspopup='dialog' onClick={event => setOpened({ key, opener: event.currentTarget })}>{copy.startPreparing}</Button>
        </>}
      </>}
    {opened && dialogIsCurrent && <StartPreparingConfirmation key={opened.key} selection={selection} admission={admission}
      returnFocus={{ opener: opened.opener, fallbackRef: title }} onClose={() => setOpened(null)} />}
  </section>;
}

function OrdinaryCompletenessReview({ selection }: { selection: PreparationFactsSelection }) {
  const { labels, locale } = useWorkspace();
  const { state, confirm, reload, propose, start, retryPricing } = useOrdinaryPreparationCompleteness(selection);
  const copy = labels.preparationFacts;
  const [amount, setAmount] = useState('');
  const decimal = /^([0-9]{1,14})(?:\.([0-9]{1,2}))?$/.exec(amount.trim());
  const amountCents = decimal ? Number(decimal[1]) * 100 + Number((decimal[2] ?? '').padEnd(2, '0')) : 0;
  const pending = 'pending' in state && state.pending === true;
  const pricing = state.phase === 'ready' ? state.pricing : undefined;
  const quote = pricing?.quote;
  const money = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' });
  return <section id='staff-w2-review' className='workspace-work-section staff-intake-action-target grid gap-3'
    tabIndex={-1} aria-labelledby='staff-w2-review-title' aria-busy={state.phase === 'loading' || pending}>
    <h2 id='staff-w2-review-title'>{copy.completenessTitle}</h2>
    {state.phase === 'loading' && <p role='status'>{copy.preparationReadinessLoading}</p>}
    {state.phase === 'denied' && <p role='alert'>{copy.denied}</p>}
    {state.phase === 'error' && <>
      <p role='alert'>{copy.preparationReadinessUnavailable}</p>
      <Button variant='secondary' className='justify-self-start' onClick={reload}>{copy.reload}</Button>
    </>}
    {state.phase === 'pricing-changed' && <>
      <p role='alert'>{copy.feeOfferChanged}</p>
      <Button className='justify-self-start' onClick={reload}>{copy.reload}</Button>
    </>}
    {state.phase === 'started' && <p role='status'>{copy.preparationStarted}</p>}
    {state.phase === 'pricing-retry' && <>
      <p role={pending ? 'status' : 'alert'}>{state.operation === 'startPreparing'
        ? pending ? copy.startPreparingSaving : copy.ordinaryStartUncertain
        : pending ? copy.saving : copy.actionUncertain}</p>
      {!pending && (state.operation === 'startPreparing' ? <div className='workspace-actions'>
        <Button onClick={reload}>{copy.reload}</Button>
        <Button variant='secondary' onClick={() => void retryPricing()}>{copy.retrySameAction}</Button>
      </div> : <Button className='justify-self-start' onClick={() => void retryPricing()}>{copy.retrySameAction}</Button>)}
    </>}
    {state.phase === 'ready' && (state.review.status === 'human-review-complete' ? <>
      <p role='status'>{copy.completenessConfirmed}</p>
      {pricing ? <>
        {quote && <div className='grid min-w-0 gap-1'>
          <p className='font-semibold tabular-nums'>{money.format(quote.reference.amountCents / 100)}</p>
          <p role='status'>{quote.state === 'accepted' ? copy.feeAccepted
            : quote.state === 'approved' ? copy.feeAwaitingClient : copy.feeAwaitingFounder}</p>
        </div>}
        <form className='grid min-w-0 gap-2' onSubmit={event => {
          event.preventDefault();
          if (Number.isSafeInteger(amountCents) && amountCents > 0) void propose(amountCents);
        }}>
          <TextField label={copy.feeAmount} type='text' inputMode='decimal' value={amount}
            hint={copy.feeAmountHelp} onChange={event => setAmount(event.currentTarget.value)} />
          <div className='min-w-0'>
            <p className='font-semibold'>{copy.feeTerms}</p>
            <p className='whitespace-pre-wrap wrap-anywhere text-sm'>{pricing.currentTerms.termsText}</p>
          </div>
          <Button type='submit' className='justify-self-start' disabled={!Number.isSafeInteger(amountCents) || amountCents < 1
            || quote?.reference.amountCents === amountCents}>
            {pricing.directOffer ? copy.sendFeeOffer : copy.proposeFeeOffer}
          </Button>
        </form>
        {pricing.canStart ? <>
          <p className='workspace-muted'>{copy.startPreparingHelp}</p>
          <Button className='justify-self-start' data-start-preparing onClick={() => void start()}>{copy.startPreparing}</Button>
        </> : <p className='workspace-muted'>{copy.preparationFeePending}</p>}
        <Button variant='secondary' className='justify-self-start' onClick={reload}>{copy.reload}</Button>
      </> : <p className='workspace-muted'>{copy.preparationFeePending}</p>}
    </> : <>
      <p>{copy.completenessHelp}</p>
      {state.uncertain && <p role='alert'>{copy.completenessUncertain}</p>}
      <Button className='justify-self-start' disabled={state.pending} onClick={() => void confirm()} data-confirm-completeness>
        {state.pending ? copy.completenessSaving : state.uncertain ? copy.retrySameAction : copy.confirmCompleteness}
      </Button>
    </>)}
  </section>;
}

export function PreparationFactsSources({ submission, employerNumberLabel }: {
  submission: StaffIntakeSubmissionDetail['submission']; employerNumberLabel: string;
}) {
  const { state, labels } = useWorkspace();
  const [chosen, setChosen] = useState<{ scope: string; key: string } | null>(null);
  const copy = labels.preparationFacts;
  const sources = useMemo(() => preparationFactsSources(submission), [submission]);
  const admission = state.admission;
  const scope = JSON.stringify([state.epoch, admission?.viewer.userId, admission?.viewer.sessionId,
    admission?.membership.revision, admission?.sessionPolicy.signInId, submission.confirmation.id, submission.review.reviewToken]);
  if (!sources.length || state.phase !== 'active' || state.reauthenticationKey !== null || !admission) return null;
  if (submission.confirmation.mode === 'ordinary') return sources.length === 1
    ? <OrdinaryCompletenessReview key={scope} selection={sources[0].selection} /> : null;
  const selected = chosen?.scope === scope ? sources.find(source => JSON.stringify(source.selection) === chosen.key) : undefined;
  const selection = selected?.selection;
  const employers = submission.review.answers.guided?.employers ?? [];
  return <section id='staff-w2-review' className='workspace-work-section staff-intake-action-target' tabIndex={-1}
    aria-labelledby='staff-w2-review-title'>
    <h2 id='staff-w2-review-title'>{copy.title}</h2>
    <p className='workspace-muted'>{copy.chooseSource}</p>
    <ul className='mt-3 grid min-w-0 gap-2 sm:grid-cols-2'>
      {sources.map(source => {
        const { sourceId, formNumber, documentVersionId } = source.selection;
        const key = JSON.stringify(source.selection);
        const employerIndex = employers.findIndex(employer => employer.id === sourceId);
        const employerNumber = employerIndex < 0 ? null
          : employerNumberLabel.replace('{number}', String(employerIndex + 1));
        const caption = source.caption?.trim() || employers[employerIndex]?.name?.trim() || employerNumber;
        const form = `W-2 ${formNumber}`;
        return <li key={key} className='min-w-0'>
          <Button variant='secondary' className='w-full justify-start text-start' data-staff-w2-source={documentVersionId}
            aria-pressed={source === selected} onClick={() => setChosen({ scope, key })}>
            <span className='grid min-w-0 gap-1'>
              <span className='wrap-anywhere'>{caption ? `${caption} · ${form}` : form}</span>
              <span className='workspace-muted text-sm'>{copy.sourceVersion}: <CaseReference value={documentVersionId} /></span>
            </span>
          </Button>
        </li>;
      })}
    </ul>
    {selection && <div className='mt-4' data-staff-native-facts={selection.documentVersionId}>
      <WorkspacePreparationFacts key={JSON.stringify([scope, selection])} selection={selection} />
    </div>}
  </section>;
}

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

export function WorkspacePreparationPage({ factsReview }: { factsReview?: PreparationFactsReviewProps } = {}) {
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
  const workHref = activeWork?.intakeSubmissionId
    ? `/staff/work/intake/${activeWork.caseId}?submissionId=${activeWork.intakeSubmissionId}`
    : '/staff/work';
  const workLink = activeWork?.state === 'assigned' && <div className='workspace-preparation-actions'>
    <Button asChild variant='secondary'><Link href={workHref} prefetch={false}>{labels.nav.work}</Link></Button>
  </div>;
  const myWork = data && (myRows.length > 0 || !hasOwnAssignedRow) && <PreparationQueue key='mine' name='mine'
    title={copy.myWork} empty={copy.myWorkEmpty} rows={myRows.map(row => <PreparationCase key={row.id} {...caseProps}
      caseId={row.caseId} taxYear={row.taxYear}
      focusTarget={row === confirmedPickup ? resultRow : undefined} actions={row.state === 'pending' ? [
        { input: { operation: 'withdraw', id: row.id }, label: copy.withdraw },
      ] : []}>
      <RequestDetails row={row} copy={copy} locale={locale} nameUnavailable={labels.common.nameUnavailable}
        pickupConfirmation={row === confirmedPickup ? pickupConfirmation : undefined} />
      {row === activeWork && workLink}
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
        {row.caseId === activeWork?.caseId && row.assignmentId === activeWork.id && workLink}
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
    {factsReview && <PreparationFactsReview {...factsReview} />}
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
