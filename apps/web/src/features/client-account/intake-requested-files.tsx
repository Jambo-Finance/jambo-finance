'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/controls/button';
import { dashboardLabels } from '../client-dashboard/labels';
import { clientRequestedFilesPath } from '../tax-filing-cases/client-routes';
import { useClientAccount, useIntakeFilePicker } from './context';
import type { ClientAccountController } from './controller';
import { createIntakeRequestedFilesClient, IntakeRequestError, type IntakeRequestedFiles as RequestedFiles,
  type IntakeRequestedFileSlot as Slot } from './intake-client';
import { CheckedDocumentPreview, encodeIntakeUploadFile, validIntakeUploadFile } from './intake-documents';

const client = createIntakeRequestedFilesClient();
type Receipt = NonNullable<Slot['receipt']>;
type Work = 'read' | 'upload' | 'recover';
type Failure = { work: Work | 'file' | 'denied'; slotId?: string };
type OpenPreview = {
  binding: string;
  requestId: string;
  slotId: string;
  versionId: string;
  previewId: string;
  title: string;
  opener: HTMLButtonElement;
};
const fileFormats = { 'application/pdf': 'PDF', 'image/jpeg': 'JPEG', 'image/png': 'PNG' } as const;

function checkedPreview(slot: Slot) {
  const { receipt, safety } = slot;
  return receipt && safety?.current === true && safety.status === 'safe' && safety.preview !== null
    && safety.versionId === receipt.versionId ? safety : null;
}

function admittedSignIn(controller: ClientAccountController) {
  const account = controller.getSnapshot(), session = controller.session.getSnapshot();
  const { profile } = account;
  const { status } = session;
  if (document.hidden || account.phase !== 'active' || account.reauthenticationKey !== null || account.recoveryFallback
    || !profile || !status || !['ready', 'warning'].includes(session.phase) || !['active', 'warning'].includes(status.state)
    || status.reason !== null || !status.signInId || profile.session.signInId !== status.signInId
    || profile.session.policy !== status.policy) return null;
  return JSON.stringify([profile.viewer.userId, profile.viewer.sessionId, status.signInId, status.policy]);
}

export function IntakeRequestedFiles({ taxFilingCaseId, requestId }: { taxFilingCaseId: string; requestId: string }) {
  const { controller, state, locale, intakeLabels: copy } = useClientAccount();
  const picker = useIntakeFilePicker();
  const clearPicker = picker?.clear;
  const pending = useRef<AbortController | null>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const [view, setView] = useState<{ binding: string; request: RequestedFiles } | null>(null);
  const [busy, setBusy] = useState<{ work: Work; slotId?: string } | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [preview, setPreview] = useState<OpenPreview | null>(null);
  const [previewHost, setPreviewHost] = useState<HTMLElement | null>(null);

  const { profile } = state;
  const viewerUserId = profile?.viewer.userId;
  const binding = state.phase === 'active' && profile
    ? JSON.stringify([viewerUserId, profile.viewer.sessionId, profile.session.signInId, profile.session.policy]) : null;
  const request = binding && view?.binding === binding && view.request.requestId === requestId
    && view.request.taxFilingCaseId === taxFilingCaseId ? view.request : null;
  const path = clientRequestedFilesPath(taxFilingCaseId, requestId);
  const destination = path && `/${locale}${path}`;

  const isAdmitted = useCallback(() => Boolean(binding && destination && window.location.pathname === destination
    && !window.location.search && !window.location.hash && admittedSignIn(controller) === binding), [binding, controller, destination]);

  const run = useCallback(async (work: Work, action: (signal: AbortSignal) => Promise<void>, slotId?: string) => {
    if (!isAdmitted() || pending.current) return;
    const job = new AbortController();
    pending.current = job;
    setBusy({ work, slotId });
    setFailure(null);
    try {
      await action(job.signal);
    } catch (error) {
      if (job.signal.aborted || !isAdmitted()) return;
      if (error instanceof IntakeRequestError && [401, 403, 404].includes(error.statusCode)) {
        clearPicker?.();
        setPreview(null);
        setView(null);
        setFailure({ work: 'denied' });
      } else {
        setFailure({ work, slotId });
      }
    } finally {
      if (pending.current === job) {
        pending.current = null;
        if (isAdmitted()) setBusy(null);
      }
    }
  }, [clearPicker, isAdmitted]);

  const read = useCallback(async (signal: AbortSignal) => {
    const next = await client.read({ taxFilingCaseId, requestId }, signal);
    signal.throwIfAborted();
    if (!binding || !isAdmitted() || next.viewerUserId !== viewerUserId
      || next.taxFilingCaseId !== taxFilingCaseId || next.requestId !== requestId) throw new IntakeRequestError('FORBIDDEN', 403);
    setPreview(open => {
      if (!open || open.binding !== binding || open.requestId !== next.requestId) return null;
      const slot = next.slots.find(item => item.slotId === open.slotId);
      const safety = slot && checkedPreview(slot);
      return safety?.versionId === open.versionId && safety.preview?.id === open.previewId ? open : null;
    });
    setView({ binding, request: next });
    return next;
  }, [binding, isAdmitted, requestId, taxFilingCaseId, viewerUserId]);

  const refresh = useCallback(() => run('read', async signal => { await read(signal); }), [read, run]);
  useEffect(() => {
    let mounted = true;
    function visibilityChange() {
      if (document.hidden) pending.current?.abort();
      else void refresh();
    }
    document.addEventListener('visibilitychange', visibilityChange);
    void Promise.resolve().then(() => { if (mounted) void refresh(); });
    return () => {
      mounted = false;
      pending.current?.abort();
      pending.current = null;
      document.removeEventListener('visibilitychange', visibilityChange);
    };
  }, [refresh]);

  const selected = picker?.choice;
  const selectedSlot = selected?.context.caseId === taxFilingCaseId && selected.context.fileRequest?.requestId === requestId
    ? request?.slots.find(slot => slot.slotId === selected.context.fileRequest?.slotId) : undefined;
  useEffect(() => {
    if (selected && selectedSlot?.receipt) clearPicker?.(selected.id);
  }, [clearPicker, selected, selectedSlot?.receipt]);

  function choose(slot: Slot) {
    if (!picker || !isAdmitted() || !request || slot.receipt || pending.current) return;
    setFailure(null);
    const query = new URLSearchParams({ caseId: taxFilingCaseId, fileRequestId: requestId });
    const opened = picker.open({ caseId: taxFilingCaseId, apiPath: `/api/account/intake/documents?${query}`,
      fileRequest: { requestId, slotId: slot.slotId }, target: { kind: 'support', owner: 'primary', formNumber: 1, part: 'whole' },
      caption: slot.tag, fromChecklist: null, replacesVersionId: null, step: 'confirm', purpose: 'upload',
      accept: slot.allowedContentTypes.join(','), photoOnly: !slot.allowedContentTypes.includes('application/pdf') });
    if (!opened) setFailure({ work: 'file', slotId: slot.slotId });
  }

  function currentSlot(latest: RequestedFiles, selectedSlot: Slot) {
    const active = latest.slots.find(slot => slot.slotId === selectedSlot.slotId);
    if (!active || active.tag !== selectedSlot.tag || active.allowedContentTypes.join(',') !== selectedSlot.allowedContentTypes.join(',')) {
      throw new IntakeRequestError('FORBIDDEN', 403);
    }
    return active;
  }

  function savedReceipt(latest: RequestedFiles, active: Slot, receipt: Receipt) {
    if (!binding || !isAdmitted()) return;
    const receivedFileCount = latest.receivedFileCount + 1;
    setView({ binding, request: { ...latest, receivedFileCount,
      status: receivedFileCount === latest.requestedFileCount ? 'files-received' : 'awaiting-files',
      slots: latest.slots.map(slot => slot.slotId === active.slotId ? { ...slot, receipt } : slot) } });
  }

  function upload(slot: Slot, resend = false) {
    const file = selected?.file;
    if (!request || !picker || !selected || selectedSlot !== slot || !file || !picker.isCurrent(selected)
      || Boolean(selected.uploadStarted) !== resend) return;
    if (!validIntakeUploadFile(file) || !slot.allowedContentTypes.includes(file.type)) {
      picker.clear(selected.id);
      setFailure({ work: 'file', slotId: slot.slotId });
      return;
    }
    void run('upload', async signal => {
      const latest = await read(signal);
      const active = currentSlot(latest, slot);
      if (active.receipt) { picker.clear(selected.id); return; }
      if (!picker.isCurrent(selected)) return;
      const bytes = await encodeIntakeUploadFile(file);
      signal.throwIfAborted();
      if (!isAdmitted() || !picker.isCurrent(selected) || !resend && !picker.claimAutoUpload(selected.id)) return;
      const result = await client.upload({ taxFilingCaseId, requestId }, { slotId: active.slotId, contentType: file.type, ...bytes }, signal);
      signal.throwIfAborted();
      if (!isAdmitted()) return;
      if (result.viewerUserId !== latest.viewerUserId || result.slotId !== active.slotId
        || result.receipt.sizeBytes !== bytes.sizeBytes || result.receipt.sha256 !== bytes.sha256) {
        throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      }
      savedReceipt(latest, active, result.receipt);
      picker.clear(selected.id);
    }, slot.slotId);
  }

  function recover(slot: Slot) {
    const file = selected?.file;
    if (!picker || !selected?.uploadStarted || selectedSlot !== slot || !file || !picker.isCurrent(selected)) return;
    void run('recover', async signal => {
      const latest = await read(signal);
      const active = currentSlot(latest, slot);
      if (active.receipt) { picker.clear(selected.id); return; }
      const { sha256, sizeBytes } = await encodeIntakeUploadFile(file);
      signal.throwIfAborted();
      if (!isAdmitted() || !picker.isCurrent(selected)) return;
      const result = await client.retry({ taxFilingCaseId, requestId }, active.slotId, signal);
      signal.throwIfAborted();
      if (!isAdmitted()) return;
      if (result.viewerUserId !== latest.viewerUserId || result.slotId !== active.slotId
        || result.receipt.sha256 !== sha256 || result.receipt.sizeBytes !== sizeBytes) throw new IntakeRequestError('INTAKE_UNAVAILABLE', 502);
      savedReceipt(latest, active, result.receipt);
      picker.clear(selected.id);
    }, slot.slotId);
  }

  if (!binding) return null;
  const documents = copy.Documents;
  const { fileRequest } = dashboardLabels[locale].caseView;
  const slotTitles: Record<Slot['tag'], string> = {
    'business-income': copy.Review.businessIncome,
    'business-expenses': copy.Review.businessExpenses,
    'supporting-document': copy.Review.support,
  };
  const error = failure?.work === 'denied' ? documents.requestedFiles.unavailable : failure?.work === 'read' ? documents.loadError : undefined;
  const previewSlot = preview?.binding === binding && preview.requestId === request?.requestId
    ? request.slots.find(item => item.slotId === preview.slotId) : undefined;
  const previewSafety = previewSlot && checkedPreview(previewSlot);

  return <section ref={setPreviewHost} className='account-sheet grid min-w-0 gap-4' data-intake-requested-files aria-busy={Boolean(busy)}>
    <header className='grid gap-1'>
      <h1 ref={previewHeading} tabIndex={-1}>{fileRequest.upload}</h1>
      <p className='account-status'>{documents.sampleOnly}</p>
    </header>
    {error && <p role='alert' className='account-status' data-tone='error'>{error}</p>}
    {!request && !failure && <p role='status' className='account-status'>{documents.loading}</p>}
    {request && <>
      <p role='status' className='font-semibold'>{request.status === 'files-received' ? fileRequest.received : fileRequest.awaiting}</p>
      {request.instruction && <p className='wrap-anywhere' data-requested-file-instruction>{request.instruction}</p>}
      {request.status === 'awaiting-files' && <p className='account-status'>{documents.requestedFiles.chooseHelp}</p>}
      <ul className='grid min-w-0 gap-4 divide-y divide-border'>
        {request.slots.map((slot, index) => {
          const selection = selected?.file && selectedSlot === slot && !slot.receipt ? selected : null;
          const error = failure?.slotId === slot.slotId && (failure.work === 'file' ? documents.validation.badFile
            : failure.work === 'upload' || failure.work === 'recover' ? documents.uploadUnconfirmed : undefined);
          const check = slot.safety?.current === true ? slot.safety.status : 'pending';
          const status = check === 'blocked' ? documents.replacementBlocked : documents.Safety[check];
          const heading = `requested-file-${index + 1}`;
          const sameTag = request.slots.filter(file => file.tag === slot.tag);
          const title = slotTitles[slot.tag] + (sameTag.length > 1 ? ` (${sameTag.indexOf(slot) + 1})` : '');
          const safety = checkedPreview(slot);
          return <li key={slot.slotId} aria-labelledby={heading} className='grid min-w-0 gap-2 pt-4 first:pt-0' data-requested-file-slot>
            <h2 id={heading} className='font-semibold'>{title}</h2>
            {slot.receipt ? <>
              <p role='status' className='account-status' data-requested-file-receipt>{copy.Review.received} · {status}</p>
              {safety?.preview && <div className='account-action-row'>
                <Button type='button' variant='secondary' data-requested-file-preview disabled={Boolean(busy)} onClick={event => {
                  if (!isAdmitted() || !safety.preview) return;
                  setPreview({ binding, requestId, slotId: slot.slotId, versionId: safety.versionId,
                    previewId: safety.preview.id, title, opener: event.currentTarget });
                }}>{documents.Safety.preview}</Button>
              </div>}
            </>
              : <>
                <p className='account-status'>{slot.allowedContentTypes.map(type => fileFormats[type]).join(', ')}</p>
                {selection && <p role='status' className='wrap-anywhere'>{selection.file?.name}</p>}
                {error && <p role='alert' className='account-status' data-tone='error'>{error}</p>}
                <div className='account-action-row'>
                  {!selection ? <Button type='button' disabled={Boolean(busy || selected?.uploadStarted)}
                    onClick={() => choose(slot)}>{documents.requestedFiles.choose}</Button> : selection.uploadStarted ? <>
                    <Button type='button' disabled={Boolean(busy)} onClick={() => recover(slot)}>
                      {busy?.slotId === slot.slotId ? busy.work === 'upload' ? documents.uploadingFile : documents.savingReceipt : copy.retry}
                    </Button>
                    {failure?.work === 'recover' && failure.slotId === slot.slotId && <Button type='button' variant='secondary'
                      disabled={Boolean(busy)} onClick={() => upload(slot, true)}>{documents.retryFile}</Button>}
                  </> : <>
                    <Button type='button' disabled={Boolean(busy)} onClick={() => upload(slot)}>
                      {busy?.slotId === slot.slotId ? documents.uploadingFile : documents.upload}
                    </Button>
                    <Button type='button' variant='secondary' disabled={Boolean(busy)} onClick={() => picker?.clear(selection.id)}>{documents.close}</Button>
                  </>}
                </div>
              </>}
          </li>;
        })}
      </ul>
    </>}
    {(request?.receivedFileCount || failure?.work === 'read') ? <div className='account-action-row'>
      {Boolean(request?.receivedFileCount) && <p className='account-status w-full'>{documents.requestedFiles.receiptHelp}</p>}
      <Button type='button' variant='secondary' disabled={Boolean(busy)} onClick={() => void refresh()}>
        {request ? documents.Safety.refresh : copy.retry}
      </Button>
    </div> : null}
    {preview && previewHost && previewSafety?.versionId === preview.versionId && previewSafety.preview?.id === preview.previewId
      && <CheckedDocumentPreview key={preview.previewId} caseId={taxFilingCaseId} fileRequest={{ requestId, slotId: preview.slotId }}
        safety={previewSafety} labels={documents} title={preview.title} host={previewHost}
        returnFocus={{ opener: preview.opener, fallbackRef: previewHeading }}
        onClose={() => setPreview(null)} onDenied={() => { setPreview(null); setView(null); void refresh(); }} />}
  </section>;
}
