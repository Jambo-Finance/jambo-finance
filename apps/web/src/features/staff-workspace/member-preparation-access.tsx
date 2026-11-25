'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/controls/button';
import { Skeleton } from '@/components/feedback/skeleton';
import { Timestamp } from '@/components/formatting/timestamp';
import { CaseReference } from '@/features/tax-filing-cases/case-reference';
import { isUuid } from '@/lib/route-identifiers';
import { Link } from '@/localization/navigation';
import type { WorkspaceMember } from '@/server/staff-workspace/contracts';
import { useWorkspaceActionToast } from './action-feedback';
import { useWorkspace } from './context';
import { createWorkspaceClient, WorkspaceRequestError } from './http-client';
import { MutationDialog } from './mutation-dialog';

const client = createWorkspaceClient('/api/staff-workspace/preparation');
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
const id = (value: unknown): value is string => typeof value === 'string' && isUuid(value);
const time = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const name = (value: unknown): value is string | null => value === null || typeof value === 'string';

type MemberAccess = {
  targetUserId: string;
  viewer: { userId: string; sessionId: string };
  generalSupport: boolean;
  preparation: { level: 'junior' | 'senior'; scopeKey: string } | { level: 'senior'; scopeKey: null } | null;
  review: { id: string; reference: string; worksite: string; expiresAt: string; approvedAt: string | null } | null;
  pendingTransfer: { caseId: string; taxYear: number; responsiblePreparerName: string | null;
    approverName: string | null; expiresAt: string } | null;
};

export function readMemberAccess(value: unknown, targetUserId: string, userId: string, sessionId: string): MemberAccess {
  if (!record(value) || value.targetUserId !== targetUserId || !record(value.viewer) || value.viewer.userId !== userId
    || value.viewer.sessionId !== sessionId || typeof value.generalSupport !== 'boolean') {
    throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
  }
  const { preparation, review, pendingTransfer } = value;
  if (preparation !== null && (!record(preparation) || (preparation.level !== 'junior' && preparation.level !== 'senior')
    || (preparation.scopeKey === null ? preparation.level !== 'senior' : typeof preparation.scopeKey !== 'string' || !preparation.scopeKey))
    || review !== null && (!record(review) || !id(review.id) || typeof review.reference !== 'string' || !review.reference
      || typeof review.worksite !== 'string' || !review.worksite || !time(review.expiresAt)
      || review.approvedAt !== null && !time(review.approvedAt) || !record(preparation) || typeof preparation.scopeKey !== 'string'
      || (review.approvedAt === null ? preparation.level !== 'junior' : preparation.level !== 'senior'))
    || pendingTransfer !== null && (!record(pendingTransfer) || !id(pendingTransfer.caseId)
      || !Number.isSafeInteger(pendingTransfer.taxYear) || !time(pendingTransfer.expiresAt)
      || !name(pendingTransfer.responsiblePreparerName) || !name(pendingTransfer.approverName))) {
    throw new WorkspaceRequestError('WORKSPACE_UNAVAILABLE', 502);
  }
  return value as MemberAccess;
}

export function MemberPreparationAccess({ member }: { member: WorkspaceMember }) {
  const { controller, state, labels, locale } = useWorkspace();
  const notify = useWorkspaceActionToast(controller);
  const heading = useRef<HTMLHeadingElement>(null);
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ epoch: number; attempt: number; data: MemberAccess | null } | null>(null);
  const { epoch } = state;
  const userId = state.admission?.viewer.userId, sessionId = state.admission?.viewer.sessionId;
  const targetUserId = member.userId;
  const admitted = state.phase === 'active' && state.admission?.membership.role === 'admin';
  const visible = result?.epoch === epoch && result.attempt === attempt ? result : null;
  const data = visible?.data;
  const copy = labels.members;

  useEffect(() => {
    if (!admitted || !userId || !sessionId) return;
    const stop = new AbortController();
    async function read() {
      if (stop.signal.aborted || !userId || !sessionId) return;
      try {
        const response = await client.request('memberAccess',
          { targetUserId, expectedViewerUserId: userId, expectedViewerSessionId: sessionId }, stop.signal, locale);
        if (current()) setResult({ epoch, attempt, data: readMemberAccess(response, targetUserId, userId, sessionId) });
      } catch (failure) {
        if (!current()) return;
        if (failure instanceof WorkspaceRequestError && failure.status === 401) { void controller.recheckSession(); return; }
        setResult({ epoch, attempt, data: null });
      }
    }
    function current() {
      const snapshot = controller.getSnapshot();
      return !stop.signal.aborted && !document.hidden && snapshot.phase === 'active' && snapshot.epoch === epoch
        && snapshot.admission?.membership.role === 'admin' && snapshot.admission.viewer.userId === userId
        && snapshot.admission.viewer.sessionId === sessionId;
    }
    queueMicrotask(() => { if (current()) void read(); });
    return () => stop.abort();
  }, [admitted, attempt, controller, epoch, locale, sessionId, targetUserId, userId]);

  if (!admitted || !userId || !sessionId) return null;
  function refresh() {
    setOpener(null);
    setAttempt(value => value + 1);
  }
  if (!visible) return <div aria-busy="true" data-staff-member-access="loading">
    <span role="status" className="sr-only">{labels.common.loading}</span><Skeleton className="h-11 w-full" aria-hidden="true" />
  </div>;
  if (!data) return <div className="grid justify-items-start gap-2" data-staff-member-access="error">
    <p role="alert" className="workspace-error">{copy.accessUnavailable}</p>
    <Button variant="secondary" onClick={refresh}>{labels.common.retry}</Button>
  </div>;
  const { preparation, review, pendingTransfer } = data;
  const level = preparation?.level;
  const levelLabel = level === 'senior' ? labels.preparation.seniorPreparerLevel : labels.preparation.juniorPreparerLevel;
  const reviewFacts = review && <dl className="workspace-directory-facts">
    <div><dt>{copy.approvalReference}</dt><dd>{review.reference}</dd></div>
    <div><dt>{copy.workLocation}</dt><dd>{review.worksite}</dd></div>
    {preparation && <div><dt>{copy.scopeCode}</dt><dd>{preparation.scopeKey}</dd></div>}
    <div><dt>{review.approvedAt ? copy.approvedOn : copy.reviewDeadline}</dt>
      <dd><Timestamp value={review.approvedAt ?? review.expiresAt} locale={locale} /></dd></div>
  </dl>;
  return <div data-staff-member-access="ready">
    <dl className="workspace-directory-facts">
      <div><dt>{copy.generalSupport}</dt><dd>{data.generalSupport ? labels.permissions.enabled : labels.permissions.notEnabled}</dd></div>
      <div><dt>{copy.preparationAccess}</dt>
        <dd data-staff-preparation-level={level ?? 'none'}>{level ? levelLabel : labels.permissions.notEnabled}</dd></div>
    </dl>
    {review && <div className="workspace-directory-review">
      <header className="workspace-directory-identity">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 ref={heading} tabIndex={-1}>{copy.preparationReview}</h3>
          <span className="workspace-directory-state">{review.approvedAt ? copy.reviewApproved : labels.common.pending}</span>
        </div>
        {!review.approvedAt && <Button aria-haspopup="dialog" data-staff-review-open=""
          onClick={event => setOpener(event.currentTarget)}>{copy.reviewPreparation}</Button>}
      </header>
      {!review.approvedAt && <p className="workspace-muted">{labels.preparation.juniorPreparerLevel} → {labels.preparation.seniorPreparerLevel}</p>}
      {reviewFacts}
    </div>}
    {pendingTransfer && <section className="workspace-directory-transfer" data-staff-pending-transfer={pendingTransfer.caseId}>
      <h3>{labels.preparation.reassignmentRequest}</h3>
      <p>{copy.transferResponsibility}</p>
      <dl className="workspace-directory-facts">
        <div><dt>{labels.preparation.caseReference}</dt><dd><CaseReference value={pendingTransfer.caseId} /></dd></div>
        <div><dt>{labels.preparation.responsiblePreparer}</dt><dd>{pendingTransfer.responsiblePreparerName || labels.common.nameUnavailable}</dd></div>
        <div><dt>{copy.designatedAdmin}</dt><dd>{pendingTransfer.approverName || labels.common.nameUnavailable}</dd></div>
        <div><dt>{labels.preparation.approvalDeadline}</dt><dd><Timestamp value={pendingTransfer.expiresAt} locale={locale} /></dd></div>
      </dl>
      <Link href="/staff/work/preparation" className="workspace-link">{labels.nav.preparation}</Link>
    </section>}
    {review && !review.approvedAt && opener && <MutationDialog title={copy.reviewPreparation}
      requestClient={client} operation="approveMemberAccess"
      input={() => ({ targetUserId, reviewId: review.id, expectedViewerUserId: userId, expectedViewerSessionId: sessionId })}
      submitLabel={copy.approvePreparation} busyLabel={labels.preparation.saving}
      returnFocus={{ opener, fallbackRef: heading }} onClose={() => setOpener(null)} onRefresh={refresh}
      onSuccess={response => {
        let refreshed: MemberAccess;
        try { refreshed = readMemberAccess(response, targetUserId, userId, sessionId); }
        catch { return false; }
        if (refreshed.review?.id !== review.id || !refreshed.review.approvedAt) return false;
        setResult({ epoch, attempt, data: refreshed });
        setOpener(null);
        notify({ title: copy.preparationApproved, variant: 'success' });
        return true;
      }}>
      <div className="grid gap-2">
        <strong>{member.fullName?.trim() || labels.common.nameUnavailable}</strong>
        <p>{labels.preparation.juniorPreparerLevel} → {labels.preparation.seniorPreparerLevel}</p>
        {reviewFacts}
        {pendingTransfer && <p>{copy.transferResponsibility}</p>}
      </div>
    </MutationDialog>}
  </div>;
}
