'use client';

import { useEffect, useEffectEvent, useId, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/controls/button';
import { NativeSelect } from '@/components/controls/native-select';
import { Dialog, DialogContent, DialogDescription, DialogTitle, type DialogFocusReturn } from '@/components/controls/dialog';
import { CaseReference } from '@/features/tax-filing-cases/case-reference';
import type { WorkspaceLabels } from './labels';
import type { PreparationAction, PreparationCandidate, PreparationData } from './preparation-client';

type TransferMode = 'takeOver' | 'reassign';
type TransferAction = Extract<PreparationAction, { assignmentId: string }>;
type TransferResult = 'updated' | 'conflict' | 'unavailable' | undefined;

export function PreparationTransferDialog({ mode, row, labels, locale, returnFocus, loadCandidates, perform, isCurrent,
  focusRestored, onClose, onSettled, onRefresh }: {
  mode: TransferMode;
  row: PreparationData['assigned'][number];
  labels: WorkspaceLabels;
  locale: string;
  returnFocus: DialogFocusReturn;
  loadCandidates: (assignmentId: string, signal: AbortSignal) => Promise<PreparationCandidate[] | 'conflict' | undefined>;
  perform: (input: TransferAction) => Promise<TransferResult>;
  isCurrent: () => boolean;
  focusRestored: () => boolean;
  onClose: () => void;
  onSettled: () => void;
  onRefresh: () => void;
}) {
  const copy = labels.preparation;
  const reassign = mode === 'reassign';
  const selectId = useId();
  const select = useRef<HTMLSelectElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const receiveFocus = useRef(true);
  const inFlight = useRef(false);
  const [candidates, setCandidates] = useState<PreparationCandidate[] | null>(null);
  const [candidateFailure, setCandidateFailure] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [targetUserId, setTargetUserId] = useState('');
  const [phase, setPhase] = useState<'idle' | 'saving' | 'uncertain'>('idle');
  const savedAction = useRef<TransferAction | null>(null);
  const receiveCandidates = useEffectEvent((result: PreparationCandidate[] | 'conflict' | undefined) => {
    if (!isCurrent()) return;
    if (result === 'conflict') onSettled();
    else if (result) setCandidates(result);
  });

  useEffect(() => {
    if (!reassign) return;
    const abort = new AbortController();
    queueMicrotask(() => {
      if (abort.signal.aborted) return;
      void loadCandidates(row.assignmentId, abort.signal).then(result => {
        if (!abort.signal.aborted) receiveCandidates(result);
      }, () => {
        if (!abort.signal.aborted) setCandidateFailure(true);
      });
    });
    return () => abort.abort();
  }, [attempt, loadCandidates, reassign, row.assignmentId]);

  useEffect(() => {
    if (reassign && receiveFocus.current && candidates?.length && isCurrent()) {
      receiveFocus.current = false;
      if (document.activeElement === cancel.current) select.current?.focus();
    }
  }, [candidates, isCurrent, reassign]);

  function retryCandidates() {
    setCandidateFailure(false);
    setAttempt(previous => previous + 1);
  }

  async function submit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (inFlight.current || !isCurrent() || (reassign && !targetUserId)) return;
    const action = savedAction.current ??= reassign
      ? { operation: 'reassign', assignmentId: row.assignmentId, targetUserId }
      : { operation: 'takeOver', assignmentId: row.assignmentId };
    inFlight.current = true;
    setPhase('saving');
    try {
      const outcome = await perform(action);
      if (!isCurrent()) return;
      if (outcome === 'updated' || outcome === 'conflict') onSettled();
      else if (outcome === 'unavailable') setPhase('uncertain');
      else onClose();
    } catch {
      if (isCurrent()) setPhase('uncertain');
    } finally {
      inFlight.current = false;
    }
  }

  const frozen = phase !== 'idle';
  const title = reassign ? copy.reassignPreparation : copy.takeOverPreparation;
  const juniorSelected = candidates?.some(candidate => candidate.userId === targetUserId && candidate.level === 'junior');
  const submitLabel = juniorSelected ? copy.requestReassignment : title;
  const description = reassign
    ? juniorSelected ? copy.juniorReassignmentDescription : copy.reassignDescription
    : copy.takeOverDescription;
  const nameCounts = new Map<string, number>();
  const referenceCounts = new Map<string, number>();
  const options = candidates?.map(({ userId, fullName, level }) => {
    const name = fullName.trim() || labels.common.nameUnavailable;
    const suffix = Array.from(userId).slice(-10).join('');
    const reference = JSON.stringify([name, suffix]);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    referenceCounts.set(reference, (referenceCounts.get(reference) ?? 0) + 1);
    return { userId, name, suffix, reference, level };
  });

  return <Dialog open onOpenChange={open => { if (!open && !frozen) onClose(); }}>
    <DialogContent className='workspace-dialog overflow-y-auto' lang={locale} returnFocus={returnFocus}
      data-preparation-transfer={mode}
      onOpenAutoFocus={event => {
        event.preventDefault();
        cancel.current?.focus();
      }} onCloseAutoFocus={event => {
        if (!isCurrent() || focusRestored()) event.preventDefault();
      }} onEscapeKeyDown={event => {
        if (frozen) event.preventDefault();
      }}>
      <form className='workspace-form' onSubmit={submit}>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
        <dl className='workspace-definition-list'>
          <div><dt>{copy.caseReference}</dt><dd><CaseReference value={row.caseId} /></dd></div>
          <div><dt>{copy.responsiblePreparer}</dt><dd>{row.responsiblePreparer.fullName.trim() || labels.common.nameUnavailable}</dd></div>
        </dl>
        {reassign && <div className='workspace-field'>
          <label htmlFor={selectId}>{copy.preparer}</label>
          <NativeSelect id={selectId} className='workspace-select' containerClassName='w-full' ref={select} value={targetUserId} required data-preparation-transfer-target=''
            disabled={frozen || !candidates?.length} onChange={event => setTargetUserId(event.target.value)}>
            <option value='' disabled>{copy.choosePreparer}</option>
            {options?.map(({ userId, name, suffix, reference, level }) => {
              const identifier = suffix === userId || referenceCounts.get(reference) !== 1 ? userId : `…${suffix}`;
              return <option key={userId} value={userId}>{name}{nameCounts.get(name) !== 1 ? ` · ${identifier}` : ''}
                {` · ${level === 'junior' ? copy.juniorPreparerLevel : copy.seniorPreparerLevel}`}</option>;
            })}
          </NativeSelect>
          {candidateFailure ? <>
            <p role='alert'>{copy.preparersUnavailable}</p>
            <Button variant='secondary' onClick={retryCandidates}>{labels.common.retry}</Button>
          </> : candidates === null ? <p role='status'>{labels.common.loading}</p>
            : candidates.length === 0 ? <p className='workspace-muted'>{copy.noEligiblePreparers}</p> : null}
        </div>}
        {phase === 'uncertain' ? <>
          <p role='alert'>{copy.unconfirmed}</p>
          <div className='workspace-actions'>
            <Button onClick={() => void submit()}>{labels.common.retry}</Button>
            <Button variant='secondary' onClick={onRefresh}>{labels.common.refresh}</Button>
          </div>
        </> : <div className='workspace-actions'>
          <Button type='submit' data-preparation-transfer-confirm='' disabled={frozen || (reassign && (!candidates?.length || !targetUserId))}>
            {phase === 'saving' ? copy.saving : submitLabel}
          </Button>
          <Button ref={cancel} variant='secondary' disabled={frozen} onClick={onClose}>{labels.common.cancel}</Button>
        </div>}
      </form>
    </DialogContent>
  </Dialog>;
}
