'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/controls/button';
import { Dialog, DialogContent, DialogTitle, DialogDescription, type DialogFocusReturn } from '@/components/controls/dialog';
import type { WorkspaceMember } from '@/server/staff-workspace/contracts';
import { useWorkspace, workspaceError } from './context';
import { WorkspaceRequestError } from './http-client';
import type { StaffPasswordResetInput, StaffPasswordResetReceipt } from './password-reset-contract';

function matchesReceipt(value: unknown, input: StaffPasswordResetInput): value is StaffPasswordResetReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'deliveryState,requestId,targetUserId,viewer') return false;
  const receipt = value as Record<string, unknown>;
  if (!receipt.viewer || typeof receipt.viewer !== 'object' || Array.isArray(receipt.viewer)
    || Object.keys(receipt.viewer).sort().join(',') !== 'sessionId,userId') return false;
  const viewer = receipt.viewer as Record<string, unknown>;
  return viewer.userId === input.viewer.userId && viewer.sessionId === input.viewer.sessionId
    && receipt.requestId === input.requestId && receipt.targetUserId === input.targetUserId
    && ['submitted', 'failed', 'replayed'].includes(receipt.deliveryState as string);
}

export function PasswordResetDialog({ member, returnFocus, onReceipt, onClose, onRefresh }: {
  member: WorkspaceMember; returnFocus: DialogFocusReturn; onReceipt: (receipt: StaffPasswordResetReceipt) => void;
  onClose: () => void; onRefresh: () => void;
}) {
  const { controller, state, locale, labels } = useWorkspace();
  const cancel = useRef<HTMLButtonElement>(null);
  const [binding] = useState(() => ({ epoch: state.epoch, viewer: state.admission?.viewer }));
  const request = useRef<AbortController | null>(null);
  const body = useRef<StaffPasswordResetInput | null>(null);
  const [phase, setPhase] = useState<'confirm' | 'pending' | 'uncertain' | 'limited' | 'rejected'>('confirm');
  const [error, setError] = useState<string | null>(null);
  const viewer = binding.viewer;
  const admitted = state.phase === 'active' && state.admission?.membership.role === 'admin'
    && state.epoch === binding.epoch && state.admission.viewer.userId === viewer?.userId
    && state.admission.viewer.sessionId === viewer?.sessionId;
  const pending = phase === 'pending';

  useEffect(() => {
    return () => { request.current?.abort(); };
  }, [admitted]);

  async function submit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (request.current || pending || !admitted || !viewer || member.role !== 'staff'
      || member.state !== 'active' || !member.emailVerified || member.userId === viewer.userId) return;
    // An explicit retry keeps the same intent; it never silently requests a new link.
    body.current ??= { viewer: { userId: viewer.userId, sessionId: viewer.sessionId },
      targetUserId: member.userId, expectedRevision: member.revision, expectedEmail: member.email,
      requestId: crypto.randomUUID() };
    const input = body.current, abort = new AbortController();
    request.current = abort;
    setPhase('pending'); setError(null);
    const current = () => {
      const snapshot = controller.getSnapshot();
      return !abort.signal.aborted && snapshot.phase === 'active' && snapshot.admission?.membership.role === 'admin'
        && snapshot.epoch === binding.epoch && snapshot.admission.viewer.userId === input.viewer.userId
        && snapshot.admission.viewer.sessionId === input.viewer.sessionId;
    };
    try {
      const receipt = await controller.client.request<unknown>('requestStaffPasswordReset', input, abort.signal, locale);
      if (!current()) return;
      if (!matchesReceipt(receipt, input)) { setPhase('uncertain'); return; }
      onReceipt(receipt);
    } catch (failure) {
      if (!current()) return;
      if (failure instanceof WorkspaceRequestError && failure.status === 401) {
        setPhase('rejected'); setError(labels.notices.signInAgain);
        void controller.recheckSession(); return;
      }
      if (failure instanceof WorkspaceRequestError && failure.status === 403) { controller.denied(); return; }
      if (failure instanceof WorkspaceRequestError && failure.status === 429) {
        setPhase('limited'); setError(labels.passwordReset.rateLimited); return;
      }
      if (failure instanceof WorkspaceRequestError && failure.status < 500) {
        setPhase('rejected');
        setError(workspaceError(labels, failure));
        return;
      }
      setPhase('uncertain');
    } finally { if (request.current === abort) request.current = null; }
  }

  if (!admitted) return null;
  return <Dialog open onOpenChange={open => { if (!open && !pending) onClose(); }}>
    <DialogContent className="workspace-dialog overflow-y-auto" lang={locale} returnFocus={returnFocus} onOpenAutoFocus={event => {
      event.preventDefault(); cancel.current?.focus();
    }} onCloseAutoFocus={event => {
      const snapshot = controller.getSnapshot();
      if (snapshot.phase !== 'active' || snapshot.epoch !== binding.epoch
        || snapshot.admission?.viewer.userId !== viewer?.userId
        || snapshot.admission.viewer.sessionId !== viewer?.sessionId) event.preventDefault();
    }}>
    <form onSubmit={submit} className="workspace-form" aria-busy={pending}>
      <DialogTitle>{labels.passwordReset.action}</DialogTitle>
      <DialogDescription>{labels.passwordReset.description}</DialogDescription>
      <dl className="workspace-definition-list">
        <div><dt>{labels.common.fullName}</dt><dd>{member.fullName ?? labels.common.nameUnavailable}</dd></div>
        <div><dt>{labels.common.emailAddress}</dt><dd>{member.email}</dd></div>
      </dl>
      {phase === 'uncertain' && <p role="alert">{labels.passwordReset.uncertain}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="workspace-actions">
        {(phase === 'confirm' || pending) && <Button type="submit" disabled={pending}>
          {pending ? labels.passwordReset.sending : labels.passwordReset.confirm}
        </Button>}
        {(phase === 'uncertain' || phase === 'limited') && <Button type="button" onClick={() => void submit()}>
          {labels.passwordReset.retryRequest}
        </Button>}
        {phase !== 'confirm' && !pending && <Button type="button" variant="secondary" onClick={onRefresh}>
          {labels.passwordReset.refreshDirectory}
        </Button>}
        <Button ref={cancel} type="button" variant="secondary" disabled={pending} onClick={onClose}>
          {phase === 'confirm' ? labels.common.cancel : labels.common.close}
        </Button>
      </div>
    </form>
    </DialogContent>
  </Dialog>;
}
