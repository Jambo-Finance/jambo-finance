'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/controls/button';
import { Skeleton } from '@/components/feedback/skeleton';
import type { StaffQueue, Ticket, TicketList } from '@/features/general-support/contracts';
import { createGeneralSupportClient, GeneralSupportRequestError } from '@/features/general-support/http-client';
import { generalSupportLabels } from '@/features/general-support/labels';
import { Link } from '@/localization/navigation';
import { useWorkspace } from './context';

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
