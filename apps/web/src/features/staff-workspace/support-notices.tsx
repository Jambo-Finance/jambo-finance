'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/controls/button';
import { Timestamp } from '@/components/formatting/timestamp';
import type { StaffNotice, StaffNoticePage } from '@/features/general-support/contracts';
import { createGeneralSupportClient, GeneralSupportRequestError } from '@/features/general-support/http-client';
import { Link } from '@/localization/navigation';
import { useWorkspace } from './context';

type NoticeList = { notices: StaffNotice[]; nextAfterId: string | null; error: boolean };

export function StaffSupportNotices() {
  const { state } = useWorkspace();
  const { epoch, admission } = state;
  if (state.phase !== 'active' || state.reauthenticationKey !== null || !admission?.capabilities.generalSupport) return null;
  const { userId, sessionId } = admission.viewer;
  return <NoticeListSection key={JSON.stringify([epoch, userId, sessionId])} epoch={epoch} userId={userId} sessionId={sessionId} />;
}

function NoticeListSection({ epoch, userId, sessionId }: { epoch: number; userId: string; sessionId: string }) {
  const { controller, labels, locale } = useWorkspace();
  const [query, setQuery] = useState<{ version: number; afterId?: string }>({ version: 0 });
  const [result, setResult] = useState<(NoticeList & { version: number }) | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    const current = () => {
      const snapshot = controller.getSnapshot();
      return !abort.signal.aborted && snapshot.epoch === epoch && snapshot.phase === 'active'
        && snapshot.reauthenticationKey === null && snapshot.admission?.capabilities.generalSupport
        && snapshot.admission.viewer.userId === userId && snapshot.admission.viewer.sessionId === sessionId;
    };
    const { afterId, version } = query;
    async function load() {
      try {
        const page = await createGeneralSupportClient().request<StaffNoticePage>('listStaffNotices',
          { limit: 10, ...(afterId ? { afterId } : {}) }, abort.signal);
        if (!current()) return;
        if (page.viewerUserId !== userId || page.viewerSessionId !== sessionId) { controller.denied(); return; }
        if (afterId && page.nextAfterId === afterId) throw new Error('Support update cursor did not advance.');
        setResult(previous => ({ version, notices: afterId && previous ? [...previous.notices, ...page.notices] : page.notices,
          nextAfterId: page.nextAfterId, error: false }));
      } catch (error) {
        if (!current()) return;
        if (error instanceof GeneralSupportRequestError && error.statusCode === 401) { void controller.recheckSession(); return; }
        if (error instanceof GeneralSupportRequestError && error.statusCode === 403) { controller.denied(); return; }
        setResult(previous => ({ version, notices: afterId ? previous?.notices ?? [] : [],
          nextAfterId: afterId ?? null, error: true }));
      }
    }
    queueMicrotask(() => { if (current()) void load(); });
    return () => abort.abort();
  }, [controller, epoch, query, sessionId, userId]);
  const loading = result?.version !== query.version;
  const visible = loading && !query.afterId ? null : result;
  const copy = labels.supportNotices;
  return <section className='workspace-work-section' aria-busy={loading}>
    <div className='workspace-work-section-heading'>
      <h3>{copy.title}</h3>
      <Button variant='secondary' disabled={loading} onClick={() => setQuery(value => ({ version: value.version + 1 }))}>{labels.common.refresh}</Button>
    </div>
    {!visible ? <p className='sr-only' role='status'>{labels.common.loading}</p> : <>
      {visible.error && <p role='alert' className='workspace-error'>{copy.unavailable}</p>}
      {visible.notices.length > 0 ? <ul className='workspace-work-rows'>
        {visible.notices.map(notice => <li key={notice.id} className='workspace-task'>
          <Link className='workspace-link' href={{
            pathname: `/staff/work/general-support/${notice.ticketId}`,
            ...(notice.kind === 'claim-requested' ? { query: { queue: 'needsApproval' } } : {}),
          }}>{copy[notice.kind]}</Link>
          <span className='workspace-muted'><Timestamp value={notice.createdAt} locale={locale} /></span>
        </li>)}
      </ul> : !visible.error && <p className='workspace-muted'>{copy.empty}</p>}
      {visible.nextAfterId && <Button variant='secondary' disabled={loading} onClick={() => setQuery(value => ({
        version: value.version + 1, afterId: visible.nextAfterId!,
      }))}>{labels.common.loadMore}</Button>}
    </>}
  </section>;
}
