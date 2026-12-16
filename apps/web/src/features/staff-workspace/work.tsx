'use client';

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import { NativeSelect } from '@/components/controls/native-select';
import { Skeleton } from '@/components/feedback/skeleton';
import { Timestamp } from '@/components/formatting/timestamp';
import type { StaffQueue, Ticket, TicketList } from '@/features/general-support/contracts';
import { createGeneralSupportClient, GeneralSupportRequestError } from '@/features/general-support/http-client';
import { generalSupportLabels } from '@/features/general-support/labels';
import { CaseReference } from '@/features/tax-filing-cases/case-reference';
import type { ConversationLabels } from '@/features/tax-filing-cases/conversation-contracts';
import { conversationLabels } from '@/features/tax-filing-cases/conversation-labels';
import { createConversationListHttpClient } from '@/features/tax-filing-cases/list-client';
import type { ConversationListRow } from '@/features/tax-filing-cases/list-contracts';
import { conversationListLabels } from '@/features/tax-filing-cases/list-labels';
import type { StaffIntakeSubmissionSummary } from '@/features/client-account/intake-contracts';
import { Link } from '@/localization/navigation';
import { useWorkspace } from './context';
import { useIntakeWorkQueues } from './intake-submissions';
import { createStaffIntakeSubmissionsClient, createStaffSpousePermissionsClient,
  type SpousePermissionRequest } from './intake-submissions-client';
import { WorkspaceRequestError } from './http-client';

const previewLimit = 3;
const pageSize = 8;
const supportPath = '/staff/work/general-support';
const intakePath = '/staff/work/intake';
const conversationsPath = '/staff/work/conversations';

export function WorkRowsSkeleton({ rows = previewLimit }: { rows?: number } = {}) {
  return <div aria-hidden='true' className='workspace-work-skeleton'>
    {Array.from({ length: rows }, (_, row) => <div key={row} className='workspace-task'><Skeleton className='h-5 w-3/5' /></div>)}
  </div>;
}

function useGeneralSupportQueue(queue: StaffQueue, limit = previewLimit) {
  const { controller, state } = useWorkspace();
  const admission = state.admission;
  const viewer = admission?.viewer;
  const admin = admission?.capabilities.manageGeneralSupport === true;
  const allowed = state.phase === 'active' && state.reauthenticationKey === null && admission?.capabilities.generalSupport
    && (queue !== 'needsApproval' || admin) && (queue !== 'myRequests' || !admin);
  const { epoch } = state;
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ epoch: number; sessionId: string; userId: string; queue: StaffQueue; admin: boolean;
    attempt: number; rows: Ticket[] | null; nextAfterId: string | null }>();
  const userId = viewer?.userId;
  const sessionId = viewer?.sessionId;
  useEffect(() => {
    if (!allowed || !userId || !sessionId) return;
    const abort = new AbortController();
    const current = () => {
      const snapshot = controller.getSnapshot();
      return !abort.signal.aborted && snapshot.phase === 'active' && snapshot.epoch === epoch
        && snapshot.reauthenticationKey === null && snapshot.admission?.capabilities.generalSupport
        && snapshot.admission.capabilities.manageGeneralSupport === admin && snapshot.admission.viewer.userId === userId && snapshot.admission.viewer.sessionId === sessionId;
    };
    const identity = { epoch, sessionId, userId, queue, attempt, admin };
    queueMicrotask(() => {
      if (!current()) return;
      void createGeneralSupportClient().request<TicketList>('listStaff', { queue, limit }, abort.signal)
        .then(value => {
          if (!current()) return;
          if (value.viewerUserId !== userId || value.viewerSessionId !== sessionId
            || value.staff?.role !== (admin ? 'admin' : 'staff')) { controller.denied(); return; }
          setResult({ ...identity, rows: value.tickets, nextAfterId: value.nextAfterId });
        }, error => {
          if (!current()) return;
          if (error instanceof GeneralSupportRequestError && error.statusCode === 401) {
            void controller.recheckSession(); return;
          }
          if (error instanceof GeneralSupportRequestError && error.statusCode === 403) {
            controller.denied(); return;
          }
          setResult({ ...identity, rows: null, nextAfterId: null });
        });
    });
    return () => abort.abort();
  }, [admin, allowed, attempt, controller, epoch, limit, queue, sessionId, userId]);

  const shown = allowed && result?.epoch === epoch && result.userId === userId && result.sessionId === sessionId
    && result.attempt === attempt && result.queue === queue && result.admin === admin ? result : null;
  return { allowed, shown, retry: () => setAttempt(value => value + 1) };
}

export function GeneralSupportQueuePreview({ queue, showLoadingSkeleton = true }: {
  queue: StaffQueue;
  showLoadingSkeleton?: boolean;
}) {
  const { labels, locale } = useWorkspace();
  const support = generalSupportLabels[locale];
  const { allowed, shown, retry } = useGeneralSupportQueue(queue);
  if (!allowed) return null;
  const href = `${supportPath}?queue=${queue}`;
  return <section className='workspace-work-section' aria-busy={!shown}>
    <div className='workspace-work-section-heading'><h3>{support.queue[queue]}</h3>
      <Button asChild variant='secondary'><Link href={href}>{labels.work.viewAll}</Link></Button></div>
    {!shown ? (showLoadingSkeleton ? <WorkRowsSkeleton /> : <p className='sr-only' role='status'>{labels.common.loading}</p>) : shown.rows === null ? <>
      <p role='alert' className='workspace-error'>{support.unavailable}</p>
      <Button variant='secondary' onClick={retry}>{labels.common.retry}</Button>
    </> : shown.rows.length ? <ul className='workspace-work-rows'>
      {shown.rows.map(ticket => <li key={ticket.id} className='workspace-task'>
        <span>{ticket.subject}</span>
        <Button asChild variant='secondary'><Link href={`${supportPath}/${ticket.id}?queue=${queue}`}>
          {queue === 'needsApproval' ? labels.work.reviewClaim : labels.work.openRequest}
        </Link></Button>
      </li>)}
    </ul> : <p className='workspace-muted'>{support.queue.empty}</p>}
  </section>;
}

type WorkType = 'support' | 'case' | 'intake' | 'permission';
type WorkFeed = 'priority' | 'open' | WorkType;
type WorkFilter = 'all' | 'pending' | 'active';
type WorkItem = {
  id: string;
  kind: WorkType;
  pending: boolean;
  type: string;
  title: ReactNode;
  status: string;
  href: string;
  action: string;
  facts?: { label: string; value: ReactNode }[];
};

type WorkRead = (signal: AbortSignal) => Promise<{ items: WorkItem[]; read: WorkRead | null }>;
type WorkBrowsing = {
  key: string; type: WorkType | 'all'; filter: WorkFilter; page: number;
  items: WorkItem[]; feeds: Partial<Record<WorkFeed, WorkRead | null>>; busy: boolean; error: boolean;
};
function initialBrowsing(key: string): WorkBrowsing {
  return { key, type: 'all', filter: 'all', page: 1, items: [], feeds: {}, busy: false, error: false };
}

function nextWorkRead<Row, Cursor>(cursor: Cursor | null | undefined,
  request: (cursor: Cursor, signal: AbortSignal) => Promise<{ rows: readonly Row[]; cursor: Cursor | null }>,
  project: (row: Row) => WorkItem): WorkRead | null {
  if (cursor == null) return null;
  return async signal => {
    const page = await request(cursor, signal);
    if (page.cursor && JSON.stringify(page.cursor) === JSON.stringify(cursor)) {
      throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
    }
    return { items: page.rows.map(project), read: nextWorkRead(page.cursor, request, project) };
  };
}

export function WorkspaceWorkPage() {
  const { controller, locale, state, labels } = useWorkspace();
  const copy = labels.work;
  const support = generalSupportLabels[locale];
  const caseCopy = conversationListLabels[locale];
  const intakeCopy = labels.intakeSubmissions;
  const spouseCopy = labels.intakeSpousePermissions;
  const admission = state.admission;
  const active = state.phase === 'active' && state.reauthenticationKey === null && Boolean(admission);
  const canSeeCases = active && admission?.capabilities.caseConversations === true;
  const priorityQueue = admission?.capabilities.manageGeneralSupport ? 'needsApproval' : 'myRequests';
  const priority = useGeneralSupportQueue(priorityQueue, pageSize);
  const open = useGeneralSupportQueue('active', pageSize);
  const { submissions, permissions } = useIntakeWorkQueues();
  const { conversations } = controller;
  const list = useSyncExternalStore(conversations.subscribe, conversations.getSnapshot, conversations.getSnapshot);
  const [selection, setSelection] = useState<{ id: string; scope: string }>();
  const [inspecting, setInspecting] = useState(false);
  const [workBrowsing, setBrowsing] = useState<WorkBrowsing>();
  const moreRequest = useRef<AbortController | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  const queuePanel = useRef<HTMLElement>(null);
  const browsingKey = JSON.stringify([state.epoch, locale, admission?.viewer.userId, admission?.viewer.sessionId,
    admission?.membership.revision, admission?.membership.role, admission?.capabilities]);
  useEffect(() => { if (canSeeCases) void controller.loadConversations(); }, [canSeeCases, controller, state.epoch]);
  useEffect(() => () => { moreRequest.current?.abort(); moreRequest.current = null; }, [browsingKey]);
  useEffect(() => {
    if (inspecting && back.current?.getClientRects().length) back.current.focus();
  }, [inspecting, selection]);
  if (!active || !admission) return null;

  const readyCases = canSeeCases && list.phase === 'ready' && list.viewerUserId === admission.viewer.userId
    && list.scope === (admission?.capabilities.manageCaseConversations ? 'manager' : 'staff');
  const submissionList = submissions?.allowed && submissions.result?.phase === 'ready'
    && 'submissions' in submissions.result.data ? submissions.result.data.submissions : null;
  const permissionList = permissions?.allowed && permissions.result?.phase === 'ready'
    && 'requests' in permissions.result.data ? permissions.result.data.requests : null;
  const { userId, sessionId } = admission.viewer;
  const { membership, capabilities } = admission;
  const browsing = workBrowsing?.key === browsingKey ? workBrowsing : initialBrowsing(browsingKey);
  const supportItem = (ticket: Ticket, queue: StaffQueue): WorkItem => ({
    id: `support:${ticket.id}`, kind: 'support', type: support.title, title: ticket.subject,
    pending: queue !== 'active', status: queue === 'active' ? support[ticket.status] : support.queue[queue],
    href: `${supportPath}/${ticket.id}?queue=${queue}`, action: queue === 'needsApproval' ? copy.reviewClaim : copy.openRequest,
    facts: [{ label: support.updated, value: <Timestamp value={ticket.updatedAt} locale={locale} /> }],
  });
  const caseLabels: ConversationLabels = conversationLabels[locale];
  const caseItem = (row: ConversationListRow): WorkItem => ({
    id: `case:${row.id}`, kind: 'case', pending: false, type: copy.caseSupport,
    title: <>{caseCopy.taxYear} {row.taxYear} · <CaseReference value={row.id} /></>,
    status: caseLabels.workflowStates[row.workflowState] ?? caseLabels.unknownStatus,
    href: `${conversationsPath}/${encodeURIComponent(row.id)}`, action: caseCopy.open,
  });
  const intakeItem = (row: StaffIntakeSubmissionSummary): WorkItem => ({
    id: `intake:${row.id}`, kind: 'intake', pending: false, type: copy.intakeSubmissions,
    title: <>{caseCopy.taxYear} {row.taxYear} · <CaseReference value={row.taxFilingCaseId} /></>,
    status: `${intakeCopy.revision} ${row.revision}`,
    href: `${intakePath}/${row.taxFilingCaseId}?submissionId=${row.id}`, action: intakeCopy.open,
    facts: [{ label: intakeCopy.sentAt, value: <Timestamp value={row.sentAt} locale={locale} /> }],
  });
  const permissionItem = (request: SpousePermissionRequest): WorkItem => ({
    id: `permission:${request.taxFilingCaseId}`, kind: 'permission', type: spouseCopy.title, title: request.spouseName,
    pending: request.permission === null,
    status: request.permission?.active ? spouseCopy.allowed : request.permission?.decision === 'revoke' ? spouseCopy.revoked : spouseCopy.pending,
    href: `${intakePath}/${request.taxFilingCaseId}/spouse-permission`, action: copy.reviewRequest,
    facts: [{ label: caseCopy.caseReference, value: <CaseReference value={request.taxFilingCaseId} /> },
      { label: intakeCopy.revision, value: request.intakeRevision }],
  });
  const itemsById = new Map<string, WorkItem>();
  const addItem = (item: WorkItem) => {
    const earlier = itemsById.get(item.id);
    if (!earlier || earlier.kind === 'support' && !earlier.pending && item.pending) itemsById.set(item.id, item);
  };
  for (const [queue, rows] of [[priorityQueue, priority.shown?.rows], ['active', open.shown?.rows]] as const) {
    for (const ticket of rows ?? []) addItem(supportItem(ticket, queue));
  }
  if (readyCases) for (const row of list.rows) addItem(caseItem(row));
  for (const row of submissionList ?? []) addItem(intakeItem(row));
  for (const request of permissionList ?? []) addItem(permissionItem(request));
  for (const item of browsing.items) {
    // Cancelling or refreshing a source must conceal its cached rows until it is admitted again.
    if (item.kind === 'support' && (item.pending ? priority.shown?.rows : open.shown?.rows)
      || item.kind === 'case' && readyCases
      || item.kind === 'intake' && submissionList
      || item.kind === 'permission' && permissionList) addItem(item);
  }
  const items = [...itemsById.values()].filter(item => (browsing.type === 'all' || item.kind === browsing.type)
    && (browsing.filter === 'all' || item.pending === (browsing.filter === 'pending')));
  const selected = selection?.scope === browsingKey ? itemsById.get(selection.id) : undefined;
  const pending = (priority.allowed && !priority.shown) || (open.allowed && !open.shown)
    || (canSeeCases && ['idle', 'loading', 'concealed'].includes(list.phase))
    || (submissions?.allowed && !submissions.result) || (permissions?.allowed && !permissions.result);
  const supportFailed = priority.shown?.rows === null || open.shown?.rows === null;
  const intakeErrors = [
    submissions?.allowed && submissions.result?.phase === 'error'
      ? { label: copy.intakeSubmissions, retry: submissions.retry } : null,
    permissions?.allowed && permissions.result?.phase === 'error'
      ? { label: spouseCopy.title, retry: permissions.retry } : null,
  ].filter(error => error !== null);

  const readSupport = (queue: StaffQueue, afterId: string | null | undefined) => nextWorkRead(afterId,
    async (cursor, signal) => {
      const response = await createGeneralSupportClient().request<TicketList>('listStaff',
        { queue, afterId: cursor, limit: pageSize }, signal);
      if (response.viewerUserId !== userId || response.viewerSessionId !== sessionId
        || response.staff?.role !== (admission.capabilities.manageGeneralSupport ? 'admin' : 'staff')) {
        throw new WorkspaceRequestError('FORBIDDEN', 403);
      }
      return { rows: response.tickets, cursor: response.nextAfterId };
    }, ticket => supportItem(ticket, queue));
  const intakeData = submissions?.allowed && submissions.result?.phase === 'ready' ? submissions.result.data : null;
  const spouseData = permissions?.allowed && permissions.result?.phase === 'ready' ? permissions.result.data : null;
  const feeds: { id: WorkFeed; type: WorkType; read: WorkRead | null }[] = [
    { id: 'priority', type: 'support', read: readSupport(priorityQueue, priority.shown?.nextAfterId) },
    { id: 'open', type: 'support', read: readSupport('active', open.shown?.nextAfterId) },
    { id: 'case', type: 'case', read: nextWorkRead(readyCases ? list.nextCursor : null, async (cursor, signal) => {
      const response = await createConversationListHttpClient().list({ scope: list.scope, cursor }, signal);
      if (response.viewerUserId !== userId || response.scope !== list.scope) throw new WorkspaceRequestError('FORBIDDEN', 403);
      return { rows: response.taxFilingCases, cursor: response.nextCursor };
    }, caseItem) },
    { id: 'intake', type: 'intake', read: nextWorkRead(intakeData && 'submissions' in intakeData
      ? intakeData.nextCursor : null, async (cursor, signal) => {
      const response = await createStaffIntakeSubmissionsClient().listPage(signal, locale, cursor, pageSize);
      if (response.viewer.userId !== userId || response.viewer.sessionId !== sessionId) throw new WorkspaceRequestError('FORBIDDEN', 403);
      return { rows: response.submissions, cursor: response.nextCursor };
    }, intakeItem) },
    { id: 'permission', type: 'permission', read: nextWorkRead(spouseData && 'requests' in spouseData
      ? spouseData.nextCursor : null, async (cursor, signal) => {
      const response = await createStaffSpousePermissionsClient().listPage(signal, locale, cursor, pageSize);
      if (response.viewer.userId !== userId || response.viewer.sessionId !== sessionId) throw new WorkspaceRequestError('FORBIDDEN', 403);
      return { rows: response.requests, cursor: response.nextCursor };
    }, permissionItem) },
  ];
  const continuations = feeds.flatMap(({ id, type, read }) => {
    if (browsing.type !== 'all' && browsing.type !== type
      || browsing.filter === 'pending' && id !== 'priority' && id !== 'permission') return [];
    const next = read && (browsing.feeds[id] === undefined ? read : browsing.feeds[id]);
    return next ? [{ id, next }] : [];
  });
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const page = Math.min(pageCount, browsing.page);
  const visibleItems = items.slice((page - 1) * pageSize, page * pageSize);
  const canLoadMore = continuations.length > 0;
  const hasNextPage = page < pageCount;
  const nextPageIsLoaded = hasNextPage && (items.length >= (page + 1) * pageSize || !canLoadMore);

  function changeFilter(filter: Partial<Pick<WorkBrowsing, 'type' | 'filter'>>) {
    setBrowsing({ ...browsing, ...filter, page: 1 });
    setInspecting(false);
  }

  function refreshSource(retry: () => void) {
    moreRequest.current?.abort();
    moreRequest.current = null;
    setBrowsing({ ...browsing, feeds: {}, items: [], busy: false, error: false, page: 1 });
    retry();
  }

  async function loadMore() {
    if (moreRequest.current || !continuations.length || document.hidden) return;
    const abort = new AbortController();
    moreRequest.current = abort;
    setBrowsing({ ...browsing, busy: true, error: false });
    try {
      const results = await Promise.allSettled(continuations.map(async ({ id, next }) => ({ id, ...await next(abort.signal) })));
      const current = controller.getSnapshot();
      if (abort.signal.aborted || document.hidden || current.phase !== 'active' || current.epoch !== state.epoch
        || current.reauthenticationKey !== null || current.admission?.viewer.userId !== userId
        || current.admission.viewer.sessionId !== sessionId
        || current.admission.membership.revision !== membership.revision
        || current.admission.membership.role !== membership.role
        || JSON.stringify(current.admission.capabilities) !== JSON.stringify(capabilities)) return;
      let error = false;
      const knownFeeds = { ...browsing.feeds };
      const moreItems = [...browsing.items];
      for (const result of results) {
        if (result.status === 'fulfilled') {
          knownFeeds[result.value.id] = result.value.read;
          moreItems.push(...result.value.items);
          continue;
        }
        const reason: unknown = result.reason;
        const status = reason instanceof WorkspaceRequestError ? reason.status
          : reason && typeof reason === 'object' && 'statusCode' in reason ? reason.statusCode : undefined;
        if (status === 401) { void controller.recheckSession(); return; }
        if (status === 403) { controller.denied(); return; }
        error = true;
      }
      setBrowsing({ ...browsing, feeds: knownFeeds, items: moreItems,
        page: visibleItems.length === pageSize ? page + 1 : page, busy: false, error });
    } finally {
      if (moreRequest.current === abort) {
        moreRequest.current = null;
        setBrowsing(value => value?.key === browsingKey && value.busy ? { ...value, busy: false } : value);
      }
    }
  }

  const phoneDetail = inspecting && Boolean(selected);
  const range = visibleItems.length ? (canLoadMore || pending ? copy.loadedRange : copy.range)
    .replace('{first}', String((page - 1) * pageSize + 1))
    .replace('{last}', String((page - 1) * pageSize + visibleItems.length))
    .replace('{total}', String(items.length)) : null;

  return <section className='workspace-work' aria-labelledby='staff-work-title'>
    <header className='workspace-work-heading workspace-queue-heading'><h1 id='staff-work-title'>{copy.activeQueue}</h1></header>
    <div className='workspace-work-queues' data-work-inspecting={phoneDetail}>
      <section ref={queuePanel} className='workspace-work-panel workspace-work-list-panel'
        aria-labelledby='staff-work-items' aria-busy={browsing.busy || undefined}>
        <h2 id='staff-work-items'>{copy.items}</h2>
        <div className='workspace-work-filters'>
          <label>{copy.queueFilter}<NativeSelect className='workspace-select' containerClassName='w-full'
            value={browsing.filter} disabled={browsing.busy}
            onChange={event => changeFilter({ filter: event.currentTarget.value as WorkFilter })}>
            <option value='all'>{copy.allWork}</option><option value='pending'>{copy.pendingWork}</option>
            <option value='active'>{copy.activeWork}</option>
          </NativeSelect></label>
          <label>{copy.typeFilter}<NativeSelect className='workspace-select' containerClassName='w-full'
            value={browsing.type} disabled={browsing.busy}
            onChange={event => changeFilter({ type: event.currentTarget.value as WorkBrowsing['type'] })}>
            <option value='all'>{copy.allTypes}</option>
            {open.allowed && <option value='support'>{support.title}</option>}
            {canSeeCases && <option value='case'>{copy.caseSupport}</option>}
            {submissionList && <option value='intake'>{copy.intakeSubmissions}</option>}
            {permissionList && <option value='permission'>{spouseCopy.title}</option>}
          </NativeSelect></label>
        </div>
        <p className='workspace-muted' role='status'>
          {range}{pending || browsing.busy ? ` ${copy.loadingQueues}` : ''}
        </p>
        {visibleItems.length > 0 && <ul className='workspace-work-items'>
          {visibleItems.map(item => <li key={item.id}>
            <button type='button' className='workspace-work-item' data-work-item={item.id} aria-pressed={selected?.id === item.id}
              aria-controls='staff-work-detail' onClick={() => {
                setSelection({ id: item.id, scope: browsingKey });
                setInspecting(true);
              }}>
              <span className='workspace-work-type'>{item.type}</span>
              <strong>{item.title}</strong>
              <span className='workspace-muted'>{item.status}</span>
            </button>
          </li>)}
        </ul>}
        {pending && visibleItems.length < pageSize && <WorkRowsSkeleton rows={pageSize - visibleItems.length} />}
        {!pending && !items.length && !supportFailed && !intakeErrors.length && !(canSeeCases && list.notice)
          && <p className='workspace-muted'>{canSeeCases || open.allowed || submissionList || permissionList
            ? canLoadMore ? copy.moreMayMatch : browsing.type !== 'all' || browsing.filter !== 'all' ? copy.noMatch : copy.empty : copy.noQueues}</p>}
        {(pageCount > 1 || canLoadMore) && <nav className='workspace-work-paginator' aria-label={copy.pages}>
          <Button variant='secondary' disabled={page <= 1 || browsing.busy}
            onClick={() => setBrowsing({ ...browsing, page: page - 1 })}>{copy.previousPage}</Button>
          <label>{copy.pageNumber}<NativeSelect className='workspace-select workspace-work-page-number'
            value={page} disabled={browsing.busy}
            onChange={event => setBrowsing({ ...browsing, page: Number(event.currentTarget.value) })}>
            {Array.from({ length: pageCount }, (_, index) => <option key={index + 1} value={index + 1}>{index + 1}</option>)}
          </NativeSelect></label>
          <Button variant='secondary' disabled={browsing.busy || !nextPageIsLoaded && (pending || !canLoadMore)}
            onClick={() => nextPageIsLoaded ? setBrowsing({ ...browsing, page: page + 1 }) : void loadMore()}>{copy.nextPage}</Button>
        </nav>}
        {browsing.error && <div className='workspace-work-feedback'><p className='workspace-error' role='alert'>{copy.moreFailed}</p>
          <Button variant='secondary' disabled={browsing.busy} onClick={() => void loadMore()}>{labels.common.retry}</Button></div>}
        {supportFailed && <div className='workspace-work-feedback'><p className='workspace-error' role='alert'>{support.unavailable}</p>
          <Button variant='secondary' onClick={() => refreshSource(() => {
            if (priority.shown?.rows === null) priority.retry();
            if (open.shown?.rows === null) open.retry();
          })}>{labels.common.retry}</Button></div>}
        {canSeeCases && list.notice && <p className='workspace-error' role='alert'>{caseCopy.notices[list.notice]}</p>}
        {intakeErrors.map(({ label, retry }) => <div key={label} className='workspace-work-feedback'>
          <div role='alert'><strong>{label}</strong><p className='workspace-error'>{labels.notices.loadFailed}</p></div>
          <Button variant='secondary' onClick={() => refreshSource(retry)}>{labels.common.retry}</Button>
        </div>)}
        {(open.allowed || canSeeCases || submissionList) && <div className='workspace-work-destinations'>
          {open.allowed && <Button asChild variant='secondary'><Link href={`${supportPath}?queue=active`}>{support.title}</Link></Button>}
          {priority.allowed && <Button asChild variant='secondary'><Link href={`${supportPath}?queue=${priorityQueue}`}>{copy.viewClaimRequests}</Link></Button>}
          {canSeeCases && <Button asChild variant='secondary'><Link href={conversationsPath}>{labels.nav.caseConversations}</Link></Button>}
          {submissions && submissionList && <div className='workspace-work-feedback' role='group' aria-label={copy.intakeSubmissions}>
            <Button asChild variant='secondary'><Link href={intakePath}>{intakeCopy.title}</Link></Button>
            <Button variant='secondary' data-staff-intake-refresh onClick={() => refreshSource(submissions.retry)}>{labels.common.refresh}</Button>
          </div>}
        </div>}
        {permissions && permissionList && <div className='workspace-work-feedback' role='group' aria-label={spouseCopy.title}>
          <span>{spouseCopy.title}</span><Button variant='secondary' onClick={() => refreshSource(permissions.retry)}>{labels.common.refresh}</Button>
        </div>}
      </section>
      <section id='staff-work-detail' className='workspace-work-panel workspace-work-detail' aria-labelledby='staff-work-detail-title' aria-live='polite'>
        {phoneDetail && <Button variant='secondary' className='workspace-work-back' ref={back} onClick={() => {
          setInspecting(false);
          requestAnimationFrame(() => queuePanel.current?.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus());
        }}>{copy.backToWork}</Button>}
        <h2 id='staff-work-detail-title'>{copy.details}</h2>
        {selected && <>
          <p className='workspace-work-type'>{selected.type}</p>
          <h3>{selected.title}</h3>
          <dl className='workspace-definition-list'>
            <div><dt>{labels.common.status}</dt><dd>{selected.status}</dd></div>
            {selected.facts?.map(fact => <div key={fact.label}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}
          </dl>
          <Button asChild><Link href={selected.href} prefetch={false}>{selected.action}</Link></Button>
        </>}
        {!selected && <p className='workspace-muted'>{copy.selectWork}</p>}
      </section>
    </div>
  </section>;
}
