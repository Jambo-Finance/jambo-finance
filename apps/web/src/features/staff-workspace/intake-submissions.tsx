'use client';

import { ArrowLeft, MessageSquare } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import { Skeleton } from '@/components/feedback/skeleton';
import { Timestamp } from '@/components/formatting/timestamp';
import type { StaffIntakeSubmissionDetail, StaffIntakeSubmissionSummary } from '@/features/client-account/intake-contracts';
import { intakeLabels } from '@/features/client-account/labels';
import { CaseReference } from '@/features/tax-filing-cases/case-reference';
import { conversationListLabels } from '@/features/tax-filing-cases/list-labels';
import { Link, usePathname } from '@/localization/navigation';
import { useWorkspace } from './context';
import { createStaffIntakeSubmissionsClient, createStaffSpousePermissionsClient,
  type StaffIntakeSubmissionPage, type StaffSpousePermissionDetail,
  type StaffSpousePermissionPage } from './intake-submissions-client';
import { WorkspaceRequestError } from './http-client';
import { MutationDialog } from './mutation-dialog';
import { StaffIntakeDocument } from './intake-document';
import { WorkspacePreparedReturnEntry } from './prepared-return';
import { WorkspacePracticeFilingEntry } from './practice-filing';
import { WorkspaceManualFilingEntry } from './return-evidence';
import { PreparationFactsSources, preparationFactsSources } from './preparation';

const SubmissionModes = createContext({ rehearsal: false, ordinary: false });
const client = createStaffIntakeSubmissionsClient();
const permissionClient = createStaffSpousePermissionsClient();
const queuePath = '/staff/work/intake';
type Resource = StaffIntakeSubmissionPage | StaffIntakeSubmissionDetail
  | StaffSpousePermissionPage | StaffSpousePermissionDetail;
type Result = { key: string; phase: 'ready'; data: Resource } | { key: string; phase: 'error' | 'denied'; data: null };
type IntakeSubmissionResource = { enabled: boolean; allowed: boolean; result: Result | null; retry: () => void };
const SubmissionList = createContext<IntakeSubmissionResource | null>(null);
const SpousePermissionList = createContext<IntakeSubmissionResource | null>(null);

/** Configuration shows the module; each server request still authorizes the exact viewer and case. */
export function StaffIntakeSubmissionsProvider({ rehearsalEnabled, ordinaryEnabled, children }: {
  rehearsalEnabled: boolean; ordinaryEnabled: boolean; children: ReactNode;
}) {
  return <SubmissionModes value={{ rehearsal: rehearsalEnabled, ordinary: ordinaryEnabled }}>
    <StaffIntakeSubmissionListProvider>{children}</StaffIntakeSubmissionListProvider>
  </SubmissionModes>;
}

function StaffIntakeSubmissionListProvider({ children }: { children: ReactNode }) {
  const resource = useIntakeSubmissionResource();
  const permissions = useIntakeSubmissionResource(undefined, undefined, true, true);
  const pathname = usePathname();
  const previousPathname = useRef(pathname);
  const refresh = resource.retry;
  const refreshPermissions = permissions.retry;
  useEffect(() => {
    if (previousPathname.current === pathname) return;
    previousPathname.current = pathname;
    if (pathname === '/staff/work' || pathname === queuePath) {
      refresh(); refreshPermissions();
    }
  }, [pathname, refresh, refreshPermissions]);
  return <SubmissionList value={resource}><SpousePermissionList value={permissions}>{children}</SpousePermissionList></SubmissionList>;
}

/** A configured module or an empty list cannot expose tax-work navigation. */
export function useIntakeSubmissionsWorkAccess() {
  const { submissions: resource, permissions } = useIntakeWorkQueues();
  return Boolean(resource?.allowed && resource.result?.phase === 'ready'
    && 'submissions' in resource.result.data && resource.result.data.submissions.length > 0
    || permissions?.allowed && permissions.result?.phase === 'ready'
      && 'requests' in permissions.result.data && permissions.result.data.requests.length > 0);
}

export function useIntakeWorkQueues() {
  return { submissions: useContext(SubmissionList), permissions: useContext(SpousePermissionList) };
}

function useIntakeSubmissions(taxFilingCaseId?: string, submissionId?: string) {
  const list = useContext(SubmissionList);
  const detail = useIntakeSubmissionResource(taxFilingCaseId, submissionId, Boolean(taxFilingCaseId));
  return taxFilingCaseId ? detail : list ?? detail;
}

function useIntakeSubmissionResource(taxFilingCaseId?: string, submissionId?: string, requestEnabled = true, permission = false): IntakeSubmissionResource {
  const modes = useContext(SubmissionModes);
  const enabled = modes.rehearsal || !permission && modes.ordinary;
  const { controller, state, locale } = useWorkspace();
  const nativeViewer = state.admission?.viewer;
  const userId = nativeViewer?.userId, sessionId = nativeViewer?.sessionId, epoch = state.epoch;
  const allowed = enabled && requestEnabled && (!permission || state.admission?.membership.role === 'admin')
    && state.phase === 'active' && state.reauthenticationKey === null && Boolean(userId && sessionId);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<Result>();
  const key = JSON.stringify([epoch, userId, sessionId, taxFilingCaseId, submissionId, attempt, permission]);

  useEffect(() => {
    if (!allowed || !userId || !sessionId) return;
    const abort = new AbortController();
    const current = () => {
      const next = controller.getSnapshot();
      return !abort.signal.aborted && !document.hidden && next.phase === 'active' && next.epoch === epoch
        && (!permission || next.admission?.membership.role === 'admin')
        && next.reauthenticationKey === null && next.admission?.viewer.userId === userId
        && next.admission.viewer.sessionId === sessionId;
    };
    queueMicrotask(() => {
      if (!current()) return;
      const request = Promise.resolve().then<Resource>(() => {
        if (!current()) throw new DOMException('Request cancelled.', 'AbortError');
        return permission ? taxFilingCaseId ? permissionClient.read({ taxFilingCaseId }, abort.signal, locale)
          : permissionClient.listPage(abort.signal, locale) : taxFilingCaseId
          ? client.read({ taxFilingCaseId, ...(submissionId ? { submissionId } : {}) }, abort.signal, locale)
          : client.listPage(abort.signal, locale);
      });
      void request.then(data => {
        if (!current()) return;
        if (data.viewer.userId !== userId || data.viewer.sessionId !== sessionId) { controller.denied(); return; }
        setResult({ key, phase: 'ready', data });
      }, error => {
        if (!current()) return;
        if (error instanceof WorkspaceRequestError && error.status === 401) {
          setResult({ key, phase: 'denied', data: null });
          void controller.recheckSession();
        } else setResult({ key, phase: error instanceof WorkspaceRequestError && error.status === 403 ? 'denied' : 'error', data: null });
      });
    });
    return () => abort.abort();
  }, [allowed, controller, epoch, key, locale, permission, sessionId, submissionId, taxFilingCaseId, userId]);

  const retry = useCallback(() => setAttempt(value => value + 1), []);
  return { enabled, allowed, result: allowed && result?.key === key ? result : null, retry };
}

export function IntakeSubmissionPending({ detail = false }: { detail?: boolean }) {
  if (detail) return <div className='staff-intake-reader' aria-hidden='true' data-staff-resource-pending>
    <div className='workspace-panel grid gap-3'><Skeleton className='h-5 w-24' /><Skeleton className='h-11 w-full' /></div>
    <div className='staff-intake-document staff-intake-document-pending'>
      <Skeleton className='h-7 w-40' />
      {[0, 1, 2].map(row => <div key={row}><Skeleton className='h-5 w-2/3' /><Skeleton className='h-6 w-1/2' />
        <Skeleton className='h-5 w-3/4' /><Skeleton className='h-6 w-1/3' /></div>)}
    </div>
  </div>;
  return <div className='workspace-work-skeleton workspace-intake-card-list' aria-hidden='true' data-staff-resource-pending>
    {Array.from({ length: 3 }, (_, row) => <div key={row} className='workspace-task workspace-intake-card-skeleton'>
      <Skeleton className={row % 2 ? 'h-5 w-2/3' : 'h-5 w-1/2'} />
      <Skeleton className='h-4 w-3/5' /><Skeleton className='h-8 w-full' /><Skeleton className='h-4 w-1/3' />
    </div>)}
  </div>;
}

function SubmissionRows({ rows }: { rows: readonly StaffIntakeSubmissionSummary[] }) {
  const { labels, locale } = useWorkspace();
  const copy = labels.intakeSubmissions;
  const caseLabels = conversationListLabels[locale];
  return <ul className='workspace-work-rows workspace-intake-card-list' data-staff-intake-list>
    {rows.map(row => <li key={row.id} className='workspace-task min-w-0' data-intake-submission={row.id}>
      <Link className='workspace-link workspace-intake-card-link' href={`${queuePath}/${row.taxFilingCaseId}?submissionId=${row.id}`}>
        <strong className='workspace-intake-card-title'>{caseLabels.taxYear} {row.taxYear}</strong>
        <span className='workspace-intake-card-reference'><CaseReference value={row.taxFilingCaseId} /></span>
        <dl className='workspace-intake-card-meta'>
          <div><dt>{copy.sentAt}</dt><dd><Timestamp value={row.sentAt} locale={locale} /></dd></div>
          <div><dt>{copy.revision}</dt><dd>{row.revision}</dd></div>
        </dl>
        <span className='workspace-intake-card-action'>{copy.open}</span>
      </Link>
    </li>)}
  </ul>;
}

export function WorkspaceIntakeSubmissionsPage({ caseId, submissionId, preparedReturnEnabled = false, practiceFilingEnabled = false,
  manualFilingEnabled = false }: {
  caseId?: string; submissionId?: string; preparedReturnEnabled?: boolean; practiceFilingEnabled?: boolean; manualFilingEnabled?: boolean;
}) {
  const { labels, locale, state } = useWorkspace();
  const { enabled, allowed, result, retry } = useIntakeSubmissions(caseId, submissionId);
  const { ordinary } = useContext(SubmissionModes);
  const copy = labels.intakeSubmissions;
  const detail = result?.phase === 'ready' && 'submission' in result.data ? result.data.submission : null;
  const review = detail?.review;
  const exactSubmission = detail && caseId === detail.confirmation.taxFilingCaseId
    && submissionId === detail.confirmation.id;
  const showW2Review = detail && preparationFactsSources(detail).length > 0;
  const showPreparedReturn = preparedReturnEnabled && exactSubmission;
  const showPracticeFiling = practiceFilingEnabled && exactSubmission;
  if (!allowed && enabled) return null;

  const renderSubmission = (filingPanel: ReactNode = null, filingAdmitted = false) => {
    const filingOnly = filingAdmitted && result?.phase === 'denied';
    return <section className='workspace-work staff-intake-submission' aria-labelledby='staff-intake-title'
      aria-busy={enabled && !result} data-staff-intake-submissions>
      <header className='workspace-work-heading grid gap-2'>
        {caseId ? <div className='workspace-intake-detail-heading'>
          <div className='workspace-intake-detail-title'>
            <Link className='workspace-link workspace-intake-icon-link' href={queuePath} aria-label={copy.back} title={copy.back}>
              <ArrowLeft size={18} aria-hidden='true' />
            </Link>
            <h1 id='staff-intake-title'>{filingOnly ? labels.returnEvidence.filingHeading : copy.detailTitle}</h1>
            {review && state.admission?.capabilities.caseConversations && <Link className='workspace-link workspace-intake-icon-link'
              href={`/staff/work/conversations/${review.taxFilingCaseId}`} prefetch={false}
              aria-label={conversationListLabels[locale].open} title={conversationListLabels[locale].open}>
              <MessageSquare size={18} aria-hidden='true' />
            </Link>}
          </div>
          {(showW2Review || showPreparedReturn || showPracticeFiling) && <div className='workspace-intake-detail-links'>
            {showW2Review && <a className='workspace-link' href='#staff-w2-review'>{labels.preparationFacts.title}</a>}
            {showPreparedReturn && <a className='workspace-link' href='#staff-prepared-return'>{labels.preparedReturn.title}</a>}
            {showPracticeFiling && <a className='workspace-link' href='#staff-practice-filing'>{labels.practiceFiling.title}</a>}
          </div>}
        </div> : <div className='workspace-intake-queue-heading'>
          <h1 id='staff-intake-title'>{copy.title}</h1>
          {enabled && allowed && <Button variant='secondary' data-staff-intake-refresh
            disabled={!result || result.phase !== 'ready'} onClick={retry}>{labels.common.refresh}</Button>}
        </div>}
        {(!ordinary || detail?.confirmation.mode === 'local-rehearsal') && <p className='workspace-muted'>{copy.notice}</p>}
      </header>
      {filingPanel && <div id='staff-manual-filing' className='staff-intake-action-target workspace-work-section'>{filingPanel}</div>}
      {!enabled ? <p className='workspace-muted'>{copy.disabled}</p> : !result ? <>
        <p role='status' className='sr-only'>{copy.loading}</p><IntakeSubmissionPending detail={Boolean(caseId)} />
      </> : filingOnly ? null : result.phase !== 'ready' ? <section className='workspace-work-section grid min-h-96 content-start gap-3'>
        <p className='workspace-error' role='alert'>{result.phase === 'denied' ? copy.denied : copy.unavailable}</p>
        {result.phase === 'error' && <Button variant='secondary' className='justify-self-start' onClick={retry}>{labels.common.retry}</Button>}
      </section> : detail && review ? <>
        <StaffIntakeDocument submission={detail} locale={locale} labels={labels} />
        <PreparationFactsSources submission={detail} employerNumberLabel={intakeLabels[locale].guided.employerNumber} />
        {showPreparedReturn && <div id='staff-prepared-return' className='staff-intake-action-target' tabIndex={-1}>
          <WorkspacePreparedReturnEntry caseId={detail.confirmation.taxFilingCaseId} submissionId={detail.confirmation.id}
            showFilingEvidence={!manualFilingEnabled} />
        </div>}
        {showPracticeFiling && <div id='staff-practice-filing' className='staff-intake-action-target' tabIndex={-1}>
          <WorkspacePracticeFilingEntry caseId={detail.confirmation.taxFilingCaseId} submissionId={detail.confirmation.id} />
        </div>}
      </>
        : 'submissions' in result.data ? result.data.submissions.length ? <SubmissionRows rows={result.data.submissions} />
        : <p className='workspace-muted'>{copy.empty}</p> : null}
    </section>;
  };

  return manualFilingEnabled && caseId && submissionId
    ? <WorkspaceManualFilingEntry caseId={caseId} submissionId={submissionId}>{renderSubmission}</WorkspaceManualFilingEntry>
    : renderSubmission();
}

export function WorkspaceSpousePermissionPage({ caseId }: { caseId: string }) {
  const { controller, state, labels, locale } = useWorkspace();
  const resource = useIntakeSubmissionResource(caseId, undefined, true, true);
  const list = useContext(SpousePermissionList);
  const heading = useRef<HTMLHeadingElement>(null);
  const [action, setAction] = useState<{ decision: 'grant' | 'revoke'; opener: HTMLButtonElement; epoch: number } | null>(null);
  const [reason, setReason] = useState('');
  const copy = labels.intakeSpousePermissions;
  const data = resource.result?.phase === 'ready' && 'request' in resource.result.data ? resource.result.data : null;
  const request = data?.request;
  if (!resource.enabled) return <p className='workspace-muted'>{labels.intakeSubmissions.disabled}</p>;
  if (state.admission?.membership.role !== 'admin') return <p className='workspace-error' role='alert'>{labels.intakeSubmissions.denied}</p>;
  if (!resource.allowed) return null;
  const refresh = () => { setAction(null); resource.retry(); list?.retry(); };
  const begin = (decision: 'grant' | 'revoke', opener: HTMLButtonElement) => {
    setReason(''); setAction({ decision, opener, epoch: state.epoch });
  };
  return <section className='workspace-work' aria-labelledby='spouse-permission-title' aria-busy={!resource.result}
    data-staff-spouse-permission>
    <header className='workspace-work-heading grid gap-2'>
      <Link href='/staff/work' className='workspace-link min-h-11 content-center'>{labels.nav.work}</Link>
      <h1 id='spouse-permission-title' ref={heading} tabIndex={-1}>{copy.title}</h1>
      <p className='workspace-muted'>{copy.notice}</p>
    </header>
    {!resource.result ? <><p className='sr-only' role='status'>{labels.common.loading}</p><IntakeSubmissionPending detail /></>
      : resource.result.phase !== 'ready' ? <section className='workspace-work-section grid min-h-96 content-start gap-3'>
        <p className='workspace-error' role='alert'>{resource.result.phase === 'denied' ? labels.intakeSubmissions.denied : labels.intakeSubmissions.unavailable}</p>
        {resource.result.phase === 'error' && <Button variant='secondary' onClick={resource.retry}>{labels.common.retry}</Button>}
      </section> : request ? <section className='workspace-work-section grid gap-3' data-spouse-permission-request={request.spousePersonId}>
        <strong>{request.spouseName} · <CaseReference value={request.taxFilingCaseId} /></strong>
        <p>{request.permission?.active ? copy.allowed : request.permission?.decision === 'revoke' ? copy.revoked : copy.pending}</p>
        {request.permission && <dl className='grid gap-2'>
          <div><dt className='workspace-muted'>{copy.reason}</dt><dd>{request.permission.reason}</dd></div>
          <div><dt className='workspace-muted'>{copy.recordedAt}</dt>
            <dd><Timestamp value={request.permission.createdAt} locale={locale} /></dd></div>
        </dl>}
        <div className='workspace-actions'>
          <Button data-spouse-permission-action={request.permission?.active ? 'revoke' : 'grant'}
            variant={request.permission?.active ? 'secondary' : 'primary'}
            onClick={event => begin(request.permission?.active ? 'revoke' : 'grant', event.currentTarget)}>
            {request.permission?.active ? copy.revoke : copy.grant}
          </Button>
          <Button variant='secondary' onClick={resource.retry}>{labels.common.refresh}</Button>
        </div>
      </section> : null}
    {request && action && action.epoch === state.epoch && <MutationDialog
      title={action.decision === 'grant' ? copy.grant : copy.revoke}
      operation='record' requestClient={permissionClient} destructive={action.decision === 'revoke'}
      submitLabel={copy.confirm} busyLabel={labels.common.loading}
      returnFocus={{ opener: action.opener, fallbackRef: heading }} onClose={() => setAction(null)} onRefresh={refresh}
      input={() => ({ taxFilingCaseId: request.taxFilingCaseId, spousePersonId: request.spousePersonId,
        personBindingHash: request.personBindingHash, expectedIntakeRevision: request.intakeRevision,
        expectedPermissionId: request.permission?.id ?? null, decision: action.decision, reason: reason.trim() })}
      onSuccess={value => {
        const acknowledged = value as StaffSpousePermissionDetail;
        if (acknowledged.viewer.userId !== state.admission?.viewer.userId
          || acknowledged.viewer.sessionId !== state.admission.viewer.sessionId) { controller.denied(); return false; }
        if (acknowledged.request.taxFilingCaseId !== request.taxFilingCaseId
          || acknowledged.request.spousePersonId !== request.spousePersonId
          || acknowledged.request.permission?.decision !== action.decision) return false;
        refresh(); return true;
      }}>
      <p>{copy.notice}</p><p><strong>{request.spouseName}</strong></p>
      <label className='workspace-field grid gap-2' htmlFor='spouse-permission-reason'>{copy.reason}
        <input id='spouse-permission-reason' type='text' name='reason' required maxLength={512} value={reason}
          aria-describedby='spouse-permission-reason-hint'
          onChange={event => {
            setReason(event.target.value);
            const next = event.target.value.trim();
            event.target.setCustomValidity(new TextEncoder().encode(next).byteLength > 512 || /\p{Cc}/u.test(next) ? copy.reasonLimit : '');
          }} />
      </label><p id='spouse-permission-reason-hint' className='workspace-muted'>{copy.reasonHint}</p>
    </MutationDialog>}
  </section>;
}
