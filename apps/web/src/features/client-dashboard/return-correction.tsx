'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/controls/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/controls/dialog';
import { AccountRequestError } from '../client-account/account-client';
import type { AccountProfile } from '../authentication/account-contract';
import type { ReturnCorrectionBinding, ReturnCorrectionCommand } from './case-view-contract';
import { sendReturnCorrection } from './dashboard-client';
import type { DashboardLabels } from './labels';

export function ReturnCorrectionAction({ binding, viewer, labels, isCurrent, refresh, onAccessDenied }: {
  binding: ReturnCorrectionBinding;
  viewer: AccountProfile['viewer'];
  labels: DashboardLabels['caseView'];
  isCurrent: () => boolean;
  refresh: (recordedAt?: string) => void;
  onAccessDenied?: () => void;
}) {
  const [dialog, setDialog] = useState<{ opener: HTMLElement; container: HTMLElement } | null>(null);
  const [reason, setReason] = useState('');
  const [feedback, setFeedback] = useState<'sending' | 'uncertain' | 'invalid' | null>(null);
  const pending = useRef<AbortController | null>(null);
  const intent = useRef<ReturnCorrectionCommand | null>(null);
  const fallbackRef = useRef<HTMLElement | null>(null);
  const reasonId = useId();
  const copy = labels.correction;
  const trimmed = reason.trim();
  const invalid = !trimmed.isWellFormed() || trimmed.includes('\0') || new TextEncoder().encode(trimmed).length > 1024;

  useEffect(() => () => { pending.current?.abort(); }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!isCurrent() || pending.current || !trimmed || invalid) return;
    const command = intent.current ?? Object.freeze({ action: 'request-changes' as const,
      taxFilingCaseId: binding.taxFilingCaseId, expectedCaseRevision: binding.caseRevision,
      expectedReturnVersionId: binding.returnVersionId, expectedReviewRevision: binding.reviewRevision,
      expectedViewerUserId: viewer.userId, expectedViewerSessionId: viewer.sessionId, requestId: crypto.randomUUID(), reason: trimmed });
    intent.current = command;
    const request = new AbortController();
    pending.current = request;
    setFeedback('sending');
    try {
      const receipt = await sendReturnCorrection(command, request.signal);
      if (request.signal.aborted || !isCurrent()) return;
      intent.current = null;
      // A historical receipt confirms a save, but the fresh read alone decides what to display.
      refresh(receipt.matchesCurrent ? receipt.recordedAt : undefined);
    } catch (error) {
      if (request.signal.aborted || !isCurrent()) return;
      const status = error instanceof AccountRequestError ? error.statusCode : undefined;
      if (status === 401 || status === 403) {
        intent.current = null;
        setDialog(null);
        onAccessDenied?.();
      } else if (status === 409) {
        intent.current = null;
        refresh();
      } else if (status === 400) {
        intent.current = null;
        setFeedback('invalid');
      } else setFeedback('uncertain');
    } finally { if (pending.current === request) pending.current = null; }
  }

  return <>
    <Button type='button' variant='secondary' aria-haspopup='dialog' onClick={event => {
      const opener = event.currentTarget;
      const container = opener.closest<HTMLElement>('.account-content');
      if (!container || !isCurrent()) return;
      fallbackRef.current = container.querySelector('#dashboard-results-heading');
      if (!intent.current) { setReason(''); setFeedback(null); }
      setDialog({ opener, container });
    }}>{labels.actions.change}</Button>
    {dialog && <Dialog open onOpenChange={open => { if (!open && !pending.current) setDialog(null); }}>
      <DialogContent className='dashboard-correction-dialog' container={dialog.container}
        aria-describedby={undefined} returnFocus={{ opener: dialog.opener, fallbackRef }}
        onCloseAutoFocus={event => { if (!isCurrent()) event.preventDefault(); }}
        onEscapeKeyDown={event => { if (pending.current) event.preventDefault(); }}>
        <form className='grid gap-4' onSubmit={submit}>
          <DialogTitle className='text-xl font-semibold'>{labels.actions.change}</DialogTitle>
          <div className='grid gap-2'>
            <label htmlFor={reasonId}>{copy.reason}</label>
            <textarea id={reasonId} required rows={3} maxLength={1024} value={reason}
              readOnly={feedback === 'sending' || feedback === 'uncertain'}
              aria-invalid={invalid || feedback === 'invalid'}
              aria-describedby={invalid || feedback === 'invalid' ? `${reasonId}-invalid` : undefined}
              className='w-full resize-y rounded-lg border border-input bg-background px-3 py-2 text-base'
              onChange={event => { setReason(event.target.value); setFeedback(null); }} />
            {(invalid || feedback === 'invalid') && <p id={`${reasonId}-invalid`} role='alert'>{copy.invalid}</p>}
          </div>
          {feedback === 'sending' && <p role='status'>{copy.sending}</p>}
          {feedback === 'uncertain' && <p role='alert'>{copy.uncertain}</p>}
          <div className='flex flex-wrap gap-3'>
            <Button type='submit' disabled={!trimmed || invalid || feedback === 'sending'}>
              {feedback === 'uncertain' ? labels.actions.retry : copy.submit}
            </Button>
            <Button type='button' variant='secondary' disabled={feedback === 'sending'}
              onClick={() => { if (!pending.current) setDialog(null); }}>
              {copy.cancel}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>}
  </>;
}
