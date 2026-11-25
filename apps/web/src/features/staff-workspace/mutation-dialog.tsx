'use client';

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/controls/button';
import { Dialog, DialogContent, DialogTitle, type DialogFocusReturn } from '@/components/controls/dialog';
import { useWorkspace, workspaceError } from './context';
import { WorkspaceRequestError, type WorkspaceClient } from './http-client';

export function MutationDialog({ title, operation, input, submitLabel, busyLabel, children, destructive = false, requestClient,
  returnFocus, onSuccess, onClose, onRefresh }: {
  title: string; operation: string; input: () => object; submitLabel: string; busyLabel: string;
  requestClient?: WorkspaceClient;
  children: ReactNode; destructive?: boolean; returnFocus: DialogFocusReturn; onSuccess: (result: unknown) => boolean;
  onClose: () => void; onRefresh: () => void;
}) {
  const { controller, state, locale, labels } = useWorkspace();
  const activeRequest = useRef<AbortController | null>(null);
  const body = useRef<object | null>(null);
  const [phase, setPhase] = useState<'idle' | 'pending' | 'uncertain'>('idle');
  const [error, setError] = useState<string | null>(null);
  const epoch = state.epoch, frozen = phase !== 'idle';
  const viewer = state.admission?.viewer;

  useEffect(() => {
    return () => { activeRequest.current?.abort(); };
  }, []);

  async function submit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (activeRequest.current || phase === 'pending' || state.phase !== 'active' || state.admission?.membership.role !== 'admin') return;
    // Retain this exact body through an uncertain result. A retry is the same action.
    body.current ??= { ...input(), requestId: crypto.randomUUID() };
    const abort = new AbortController();
    activeRequest.current = abort;
    setPhase('pending'); setError(null);
    const current = () => {
      const snapshot = controller.getSnapshot();
      return !abort.signal.aborted && !document.hidden && snapshot.phase === 'active' && snapshot.epoch === epoch
        && snapshot.admission?.membership.role === 'admin'
        && snapshot.admission.viewer.userId === viewer?.userId && snapshot.admission.viewer.sessionId === viewer?.sessionId;
    };
    let result: unknown;
    try {
      result = await (requestClient ?? controller.client).request(operation, body.current, abort.signal, locale);
    } catch (failure) {
      if (!current()) return;
      if (failure instanceof WorkspaceRequestError && failure.status === 401) { void controller.recheckSession(); return; }
      if (failure instanceof WorkspaceRequestError && failure.status === 403) { controller.denied(); return; }
      if (!(failure instanceof WorkspaceRequestError) || failure.status >= 500) setPhase('uncertain');
      else { body.current = null; setPhase('idle'); setError(workspaceError(labels, failure)); }
      return;
    } finally { if (activeRequest.current === abort) activeRequest.current = null; }
    if (current() && !onSuccess(result)) setPhase('uncertain');
  }

  return <Dialog open onOpenChange={open => { if (!open && !frozen) onClose(); }}>
    <DialogContent className="workspace-dialog overflow-y-auto" lang={locale} aria-describedby={undefined} returnFocus={returnFocus}
      onCloseAutoFocus={event => {
        const snapshot = controller.getSnapshot();
        if (snapshot.phase !== 'active' || snapshot.epoch !== epoch) event.preventDefault();
      }}>
    <form onSubmit={submit} className="workspace-form">
      <DialogTitle>{title}</DialogTitle>
      <fieldset disabled={frozen}>{children}</fieldset>
      {error && <p role="alert">{error}</p>}
      {phase === 'uncertain' ? <>
        <p role="alert">{labels.notices.mutationUnconfirmed}</p>
        <div className="workspace-actions">
          <Button type="button" onClick={() => void submit()}>{labels.common.retry}</Button>
          <Button type="button" variant="secondary" onClick={onRefresh}>{labels.common.refresh}</Button>
        </div>
      </> : <div className="workspace-actions">
        <Button type="submit" disabled={phase === 'pending'} variant={destructive ? 'secondary' : 'primary'} className={destructive ? 'workspace-danger' : undefined}>
          {phase === 'pending' ? busyLabel : submitLabel}
        </Button>
        <Button type="button" variant="secondary" disabled={phase === 'pending'} onClick={onClose}>{labels.common.cancel}</Button>
      </div>}
    </form>
    </DialogContent>
  </Dialog>;
}
