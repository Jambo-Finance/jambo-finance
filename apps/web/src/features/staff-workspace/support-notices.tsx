'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/controls/button';
import { Timestamp } from '@/components/formatting/timestamp';
import type { StaffNotice, StaffNoticePage } from '@/features/general-support/contracts';
import { createGeneralSupportClient, GeneralSupportRequestError } from '@/features/general-support/http-client';
import { CaseReference } from '@/features/tax-filing-cases/case-reference';
import { Link } from '@/localization/navigation';
import type { WorkspaceCaseStaffNotice } from '@/server/staff-workspace/contracts';
import { useWorkspace } from './context';
import { readWorkspaceCaseStaffNotices, WorkspaceRequestError } from './http-client';

type NoticeDomain = 'general' | 'case';
type NoticeList = { notices: (StaffNotice | WorkspaceCaseStaffNotice)[]; nextAfterId: string | null; error: boolean };

export function StaffSupportNotices() {
  return <StaffNotices domain='general' />;
}

export function StaffCaseNotices() {
  return <StaffNotices domain='case' />;
}

function StaffNotices({ domain }: { domain: NoticeDomain }) {
  const { state } = useWorkspace();
  const { epoch, admission } = state;
  const allowed = domain === 'general' ? admission?.capabilities.generalSupport : admission?.capabilities.caseConversations;
  if (state.phase !== 'active' || state.reauthenticationKey !== null || !allowed || !admission) return null;
  const { userId, sessionId } = admission.viewer;
  return <NoticeListSection key={JSON.stringify([domain, epoch, userId, sessionId])} domain={domain}
    epoch={epoch} userId={userId} sessionId={sessionId} />;
}

function NoticeListSection({ domain, epoch, userId, sessionId }: { domain: NoticeDomain; epoch: number; userId: string; sessionId: string }) {
  const { controller, labels, locale } = useWorkspace();
  const [query, setQuery] = useState<{ version: number; afterId?: string }>({ version: 0 });
  const [result, setResult] = useState<(NoticeList & { version: number }) | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    const current = () => {
      const snapshot = controller.getSnapshot();
      const capabilities = snapshot.admission?.capabilities;
      return !abort.signal.aborted && snapshot.epoch === epoch && snapshot.phase === 'active'
        && snapshot.reauthenticationKey === null && (domain === 'general' ? capabilities?.generalSupport : capabilities?.caseConversations)
        && snapshot.admission?.viewer.userId === userId && snapshot.admission.viewer.sessionId === sessionId;
    };
    const { afterId, version } = query;
    async function load() {
      try {
        const input = { limit: 10, ...(afterId ? { afterId } : {}) };
        const page = domain === 'general'
          ? await createGeneralSupportClient().request<StaffNoticePage>('listStaffNotices', input, abort.signal)
          : readWorkspaceCaseStaffNotices(await controller.client.request<unknown>('listCaseStaffNotices', input, abort.signal, locale));
        if (!current()) return;
        if (page.viewerUserId !== userId || page.viewerSessionId !== sessionId) { controller.denied(); return; }
        if (afterId && page.nextAfterId === afterId) throw new Error('The notice cursor did not advance.');
        setResult(previous => ({ version, notices: afterId && previous ? [...previous.notices, ...page.notices] : page.notices,
          nextAfterId: page.nextAfterId, error: false }));
      } catch (error) {
        if (!current()) return;
        const status = error instanceof GeneralSupportRequestError || error instanceof WorkspaceRequestError ? error.statusCode : undefined;
        if (status === 401) { void controller.recheckSession(); return; }
        if (status === 403) {
          if (domain === 'case') void controller.refresh();
          else controller.denied();
          return;
        }
        setResult(previous => ({ version, notices: afterId ? previous?.notices ?? [] : [],
          nextAfterId: afterId ?? null, error: true }));
      }
    }
    queueMicrotask(() => { if (current()) void load(); });
    return () => abort.abort();
  }, [controller, domain, epoch, locale, query, sessionId, userId]);
  const loading = result?.version !== query.version;
  const visible = loading && !query.afterId ? null : result;
  const copy = domain === 'general' ? labels.supportNotices : labels.caseNotices;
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
            pathname: 'ticketId' in notice ? `/staff/work/general-support/${notice.ticketId}` : `/staff/work/conversations/${notice.taxFilingCaseId}`,
            ...('ticketId' in notice && notice.kind === 'claim-requested' ? { query: { queue: 'needsApproval' } } : {}),
          }}>{'ticketId' in notice ? labels.supportNotices[notice.kind] : <span>{labels.caseNotices[notice.kind]} · <span className='whitespace-nowrap'>
            <CaseReference value={notice.taxFilingCaseId} /></span></span>}</Link>
          <span className='workspace-muted'><Timestamp value={notice.createdAt} locale={locale} /></span>
        </li>)}
      </ul> : !visible.error && <p className='workspace-muted'>{copy.empty}</p>}
      {visible.nextAfterId && <Button variant='secondary' disabled={loading} onClick={() => setQuery(value => ({
        version: value.version + 1, afterId: visible.nextAfterId!,
      }))}>{labels.common.loadMore}</Button>}
    </>}
  </section>;
}
