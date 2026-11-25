'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import { Button } from '@/components/controls/button';
import { Skeleton } from '@/components/feedback/skeleton';
import type { StaffQueue, Ticket, TicketList } from '@/features/general-support/contracts';
import { createGeneralSupportClient, GeneralSupportRequestError } from '@/features/general-support/http-client';
import { generalSupportLabels } from '@/features/general-support/labels';
import { CaseReference } from '@/features/tax-filing-cases/case-reference';
import type { ConversationLabels } from '@/features/tax-filing-cases/conversation-contracts';
import { conversationLabels } from '@/features/tax-filing-cases/conversation-labels';
import { conversationListLabels } from '@/features/tax-filing-cases/list-labels';
import { Link } from '@/localization/navigation';
import { useWorkspace } from './context';
import { IntakeSpousePermissionsWorkPreview, IntakeSubmissionsWorkPreview } from './intake-submissions';

const previewLimit = 3;
const supportPath = '/staff/work/general-support';

export function WorkRowsSkeleton() {
  return <div aria-hidden='true' className='workspace-work-skeleton'>
    {[0, 1, 2].map(row => <div key={row} className='workspace-task'><Skeleton className='h-5 w-3/5' /></div>)}
  </div>;
}

export function GeneralSupportQueuePreview({ queue, showLoadingSkeleton = true }: {
  queue: StaffQueue;
  showLoadingSkeleton?: boolean;
}) {
  const { controller, state, labels, locale } = useWorkspace();
  const support = generalSupportLabels[locale];
  const admission = state.admission;
  const viewer = admission?.viewer;
  const admin = admission?.capabilities.manageGeneralSupport === true;
  const allowed = state.phase === 'active' && state.reauthenticationKey === null && admission?.capabilities.generalSupport
    && (queue !== 'needsApproval' || admin) && (queue !== 'myRequests' || !admin);
  const { epoch } = state;
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ epoch: number; sessionId: string; userId: string; queue: StaffQueue;
    attempt: number; rows: Ticket[] | null }>();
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
    const identity = { epoch, sessionId, userId, queue, attempt };
    queueMicrotask(() => {
      if (!current()) return;
      void createGeneralSupportClient().request<TicketList>('listStaff', { queue, limit: previewLimit }, abort.signal)
        .then(value => {
          if (!current()) return;
          if (value.viewerUserId !== userId || value.viewerSessionId !== sessionId
            || value.staff?.role !== (admin ? 'admin' : 'staff')) { controller.denied(); return; }
          setResult({ ...identity, rows: value.tickets });
        }, error => {
          if (!current()) return;
          if (error instanceof GeneralSupportRequestError && error.statusCode === 401) {
            void controller.recheckSession(); return;
          }
          if (error instanceof GeneralSupportRequestError && error.statusCode === 403) {
            controller.denied(); return;
          }
          setResult({ ...identity, rows: null });
        });
    });
    return () => abort.abort();
  }, [admin, allowed, attempt, controller, epoch, queue, sessionId, userId]);

  if (!allowed) return null;
  const shown = result?.epoch === epoch && result.userId === userId && result.sessionId === sessionId
    && result.attempt === attempt && result.queue === queue ? result : null;
  const href = `${supportPath}?queue=${queue}`;
  return <section className='workspace-work-section' aria-busy={!shown}>
    <div className='workspace-work-section-heading'><h3>{support.queue[queue]}</h3>
      <Link className='workspace-link' href={href}>{labels.work.viewAll}</Link></div>
    {!shown ? (showLoadingSkeleton ? <WorkRowsSkeleton /> : <p className='sr-only' role='status'>{labels.common.loading}</p>) : shown.rows === null ? <>
      <p role='alert' className='workspace-error'>{support.unavailable}</p>
      <Button variant='secondary' onClick={() => setAttempt(value => value + 1)}>{labels.common.retry}</Button>
    </> : shown.rows.length ? <ul className='workspace-work-rows'>
      {shown.rows.map(ticket => <li key={ticket.id} className='workspace-task'>
        <Link className='workspace-link' href={`${supportPath}/${ticket.id}?queue=${queue}`}>{ticket.subject}</Link>
      </li>)}
    </ul> : <p className='workspace-muted'>{support.queue.empty}</p>}
  </section>;
}

function CaseConversationsPreview() {
  const { controller, locale, state, labels } = useWorkspace();
  const { conversations } = controller;
  const list = useSyncExternalStore(conversations.subscribe, conversations.getSnapshot, conversations.getSnapshot);
  const admission = state.admission;
  const allowed = state.phase === 'active' && state.reauthenticationKey === null && admission?.capabilities.caseConversations;
  useEffect(() => { if (allowed) void controller.loadConversations(); }, [allowed, controller, state.epoch]);
  if (!allowed) return null;
  const caseLabels: ConversationLabels = conversationLabels[locale];
  const listLabels = conversationListLabels[locale];
  const ready = list.phase === 'ready' && list.viewerUserId === admission?.viewer.userId
    && list.scope === (admission?.capabilities.manageCaseConversations ? 'manager' : 'staff');
  const loading = list.phase === 'loading' || list.phase === 'idle' || list.phase === 'concealed';
  return <section className='workspace-work-section' aria-busy={loading}>
    <div className='workspace-work-section-heading'><h2>{labels.nav.caseConversations}</h2>
      <Link className='workspace-link' href='/staff/work/conversations'>{labels.overview.viewConversations}</Link></div>
    {loading ? <WorkRowsSkeleton /> : list.notice ? <p role='alert' className='workspace-error'>{listLabels.notices[list.notice]}</p>
      : ready && (list.rows.length ? <ul className='workspace-work-rows'>{list.rows.slice(0, previewLimit).map(row =>
        <li key={row.id} className='workspace-task'>
          <Link className='workspace-link' href={`/staff/work/conversations/${encodeURIComponent(row.id)}`}>
            {listLabels.taxYear} {row.taxYear} · <CaseReference value={row.id} />
          </Link><span className='workspace-muted'>{caseLabels.workflowStates[row.workflowState] ?? caseLabels.unknownStatus}</span>
        </li>)}</ul> : <p className='workspace-muted'>{listLabels.empty}</p>)}
  </section>;
}

export function WorkspaceWorkPage() {
  const { state, labels, locale } = useWorkspace();
  const capabilities = state.admission?.capabilities;
  return <section className='workspace-work' aria-labelledby='staff-work-title'>
    <header className='workspace-work-heading'><h1 id='staff-work-title'>{labels.work.activeQueue}</h1></header>
    {capabilities?.generalSupport && <section className='workspace-work-domain'>
      <h2>{generalSupportLabels[locale].title}</h2>
      <GeneralSupportQueuePreview queue={capabilities.manageGeneralSupport ? 'needsApproval' : 'myRequests'} />
      <GeneralSupportQueuePreview queue='active' />
    </section>}
    {capabilities?.caseConversations && <CaseConversationsPreview />}
    <IntakeSubmissionsWorkPreview noOtherQueues={!capabilities?.caseConversations && !capabilities?.generalSupport} />
    <IntakeSpousePermissionsWorkPreview />
  </section>;
}
