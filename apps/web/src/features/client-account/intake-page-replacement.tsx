'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/controls/button';
import { clientReplacementIntakePath } from '../tax-filing-cases/client-routes';
import { useClientAccount, useIntakeFilePicker } from './context';
import { createIntakeReplacementClient, IntakeRequestError } from './intake-client';
import { CheckedDocumentPreview, encodeIntakeUploadFile, intakeFileAccept, validIntakeUploadFile } from './intake-documents';
import { IntakeSavedPackageSummary } from './intake-review';
import type { ClientAccountController } from './controller';
import type { GuidedDocumentReceipt, IntakePageReplacementStatus, IntakeReview } from './intake-contracts';

const client = createIntakeReplacementClient();
type Scope = { taxFilingCaseId: string; replacementRequestId: string };
type SendIntent = Scope & { expectedRevision: number; reviewToken: string; requestId: string; confirmed: true };
type Work = 'read' | 'upload' | 'review' | 'send';
type Failure = 'load' | 'denied' | 'file' | 'upload' | 'review' | 'send';

// The frame may unmount during re-admission. Keep only an unconfirmed Send
// command for the same tab, address and sign-in, and never post it automatically.
const pendingSends = new WeakMap<ClientAccountController, { binding: string; address: string; expires: number; command: SendIntent }>();

function pendingSend(controller: ClientAccountController, binding: string, scope: Scope) {
  const prior = pendingSends.get(controller);
  if (prior && prior.binding === binding && prior.address === window.location.href && Date.now() < prior.expires
    && prior.command.taxFilingCaseId === scope.taxFilingCaseId && prior.command.replacementRequestId === scope.replacementRequestId) {
    return prior.command;
  }
  pendingSends.delete(controller);
  return null;
}

function samePage(file: GuidedDocumentReceipt, request: IntakePageReplacementStatus) {
  return file.kind === 'w2' && file.owner === 'primary' && file.formNumber === request.formNumber
    && file.part === request.part && file.source?.type === 'employer' && file.source.id === request.sourceId
    && file.source.record === 'w2' && !file.source.personId && file.receipt.documentId === request.documentId;
}

function checkedPage(request: IntakePageReplacementStatus | null) {
  const file = request?.replacementFile, safety = request?.safety;
  return request && file && safety?.current === true && safety.status === 'safe' && safety.preview?.pageCount === 1
    && samePage(file, request) && safety.versionId === file.versionId && safety.documentId === file.receipt.documentId
    && safety.sha256 === file.receipt.sha256 && safety.sizeBytes === file.receipt.sizeBytes ? safety : null;
}

function matchesReview(review: IntakeReview, request: IntakePageReplacementStatus) {
  const file = request.replacementFile;
  return Boolean(file && review.viewerUserId === request.viewerUserId && review.taxFilingCaseId === request.taxFilingCaseId
    && review.gates.length && review.gates.every(gate => gate.status === 'ready')
    && review.files.filter(item => samePage(item, request)).length === 1
    && review.files.some(item => samePage(item, request) && item.versionId === file.versionId
      && item.receipt.sha256 === file.receipt.sha256 && item.receipt.sizeBytes === file.receipt.sizeBytes));
}

function admission(controller: ClientAccountController) {
  const account = controller.getSnapshot(), session = controller.session.getSnapshot();
  const profile = account.profile, status = session.status;
  if (typeof document === 'undefined' || document.hidden || account.phase !== 'active' || account.reauthenticationKey !== null
    || account.recoveryFallback || !profile || !status || (session.phase !== 'ready' && session.phase !== 'warning')
    || (status.state !== 'active' && status.state !== 'warning') || status.reason !== null
    || status.signInId !== profile.session.signInId || status.policy !== profile.session.policy) return null;
  return JSON.stringify([profile.viewer.userId, profile.viewer.sessionId, status.signInId, status.policy]);
}

export function IntakePageReplacement({ caseId, requestId }: { caseId: string; requestId: string }) {
  const { controller, state, locale, intakeLabels: copy } = useClientAccount();
  const picker = useIntakeFilePicker();
  const clearPicker = picker?.clear;
  const [request, setRequest] = useState<IntakePageReplacementStatus | null>(null);
  const [review, setReview] = useState<IntakeReview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState<Work | null>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [previewOpener, setPreviewOpener] = useState<HTMLElement | null>(null);
  const [intent, setIntent] = useState<SendIntent | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const pending = useRef<AbortController | null>(null);
  const profile = state.profile;
  const binding = state.phase === 'active' && profile
    ? JSON.stringify([profile.viewer.userId, profile.viewer.sessionId, profile.session.signInId, profile.session.policy]) : null;
  const viewer = profile?.viewer.userId;
  const readId = requestId === 'current' ? undefined : requestId;
  const [pollStarted] = useState(() => Date.now());

  const run = useCallback(async (name: Work, action: (signal: AbortSignal) => Promise<void>,
    onFailure: Failure, quiet = false) => {
    if (!binding || binding !== admission(controller) || pending.current) return;
    const job = new AbortController();
    pending.current = job;
    if (!quiet) {
      setBusy(name);
      setFailure(null);
    }
    try {
      await action(job.signal);
    } catch (error) {
      if (job.signal.aborted || binding !== admission(controller)) return;
      if (error instanceof IntakeRequestError && (error.statusCode === 401 || error.statusCode === 403)) {
        clearPicker?.();
        pendingSends.delete(controller);
        setRequest(null);
        setReview(null);
        setFailure('denied');
      } else if (!quiet) setFailure(onFailure);
    } finally {
      if (pending.current === job) pending.current = null;
      if (!job.signal.aborted && !quiet && binding === admission(controller)) setBusy(null);
    }
  }, [binding, clearPicker, controller]);

  const read = useCallback(async (signal: AbortSignal, exactId = readId) => {
    const next = await client.read({ taxFilingCaseId: caseId, ...(exactId ? { replacementRequestId: exactId } : {}) }, signal);
    signal.throwIfAborted();
    if (!binding || binding !== admission(controller) || next.viewerUserId !== viewer
      || next.taxFilingCaseId !== caseId || exactId && next.replacementRequestId !== exactId) {
      throw new IntakeRequestError('FORBIDDEN', 403);
    }
    if (!exactId) {
      // After discovery keep the exact link, including after the instruction is fulfilled.
      const path = clientReplacementIntakePath(caseId, next.replacementRequestId);
      if (!path) throw new IntakeRequestError('FORBIDDEN', 403);
      const localePrefix = window.location.pathname.split('/')[1] === locale ? '/' + locale : '';
      window.history.replaceState(null, '', localePrefix + path);
    }
    if (next.confirmation) pendingSends.delete(controller);
    setRequest(next);
    return next;
  }, [binding, caseId, controller, locale, readId, viewer]);

  const refresh = useCallback((quiet = false) => run('read', async signal => {
    await read(signal);
  }, 'load', quiet), [read, run]);

  useEffect(() => {
    const conceal = () => { if (document.hidden) pending.current?.abort(); };
    document.addEventListener('visibilitychange', conceal);
    let current = true;
    void Promise.resolve().then(() => { if (current) void refresh(); });
    return () => {
      current = false;
      pending.current?.abort();
      pending.current = null;
      document.removeEventListener('visibilitychange', conceal);
    };
  }, [refresh]);

  const readyFile = checkedPage(request);
  const checking = request?.status === 'received' && (!request.safety || request.safety.status === 'pending' || request.safety.status === 'processing');
  useEffect(() => {
    if (!checking || busy || Date.now() - pollStarted >= 90_000) return;
    const timer = setTimeout(() => { void refresh(true); }, 1500);
    return () => clearTimeout(timer);
  }, [busy, checking, pollStarted, refresh, request]);

  const documentCopy = copy.Documents, reviewCopy = copy.Review;
  const choice = picker?.choice;
  const selected = request?.status === 'requested' && choice?.file && choice.context.caseId === caseId
    && choice.context.replacementRequestId === request.replacementRequestId
    && choice.context.replacesVersionId === request.pageDocumentVersionId
    && choice.context.target.source?.id === request.sourceId && choice.context.target.formNumber === request.formNumber
    && choice.context.target.part === request.part ? choice : undefined;
  const photoOnly = request?.part !== 'whole';
  const scope = request && { taxFilingCaseId: caseId, replacementRequestId: request.replacementRequestId };
  const target = request && { kind: 'w2' as const, owner: 'primary' as const,
    source: { type: 'employer' as const, id: request.sourceId, record: 'w2' as const },
    formNumber: request.formNumber, part: request.part };

  function choose() {
    if (!binding || binding !== admission(controller) || !picker || !scope || !request || !target || request.status !== 'requested' || pending.current) return;
    setFailure(null);
    const query = new URLSearchParams({ caseId, replacementRequestId: scope.replacementRequestId });
    const opened = picker.open({ caseId, replacementRequestId: scope.replacementRequestId,
      apiPath: '/api/account/intake/documents?' + query.toString(), target, caption: '', fromChecklist: 'replacement',
      replacesVersionId: request.pageDocumentVersionId, step: 'confirm', accept: intakeFileAccept(photoOnly), photoOnly });
    if (!opened) setFailure('file');
  }

  function upload() {
    const file = selected?.file;
    if (!scope || !target || !request || !selected || !file || !picker?.isCurrent(selected)) return;
    if (!validIntakeUploadFile(file, photoOnly)) {
      picker.clear(selected.id);
      setFailure('file');
      return;
    }
    void run('upload', async signal => {
      const latest = await read(signal, scope.replacementRequestId);
      if (latest.status !== 'requested') {
        picker.clear(selected.id);
        return;
      }
      if (latest.pageDocumentVersionId !== request.pageDocumentVersionId || latest.documentId !== request.documentId
        || latest.sourceId !== request.sourceId || latest.formNumber !== request.formNumber || latest.part !== request.part) {
        picker.clear(selected.id);
        throw new IntakeRequestError('FORBIDDEN', 403);
      }
      const bytes = await encodeIntakeUploadFile(file);
      signal.throwIfAborted();
      if (binding !== admission(controller) || !picker.isCurrent(selected)) return;
      const result = await client.upload(scope, { ...target, ...bytes, contentType: file.type, caption: null,
        replacesVersionId: request.pageDocumentVersionId, requestId: selected.id }, signal);
      const fileAck = result.receiptAcknowledgement;
      if (fileAck.viewerUserId !== request.viewerUserId || !samePage(fileAck.documentReceipt, request)) {
        throw new Error('The replacement file receipt is unconfirmed.');
      }
      signal.throwIfAborted();
      await read(signal, scope.replacementRequestId);
      picker.clear(selected.id);
    }, 'upload');
  }

  function openReview() {
    if (!binding || !scope || !request || !readyFile) return;
    void run('review', async signal => {
      const next = await client.review(scope, signal);
      signal.throwIfAborted();
      if (binding !== admission(controller) || !matchesReview(next, request)) throw new Error('The replacement review changed.');
      const prior = pendingSend(controller, binding, scope);
      const retry = prior?.reviewToken === next.reviewToken && prior.expectedRevision === next.revision ? prior : null;
      if (!retry) pendingSends.delete(controller);
      setIntent(retry);
      setConfirmed(Boolean(retry));
      setReview(next);
    }, 'review');
  }

  function send() {
    if (!binding || binding !== admission(controller) || !scope || !request || !readyFile || !review || !confirmed
      || !matchesReview(review, request) || pending.current) return;
    const command: SendIntent = intent ?? { ...scope, expectedRevision: review.revision,
      reviewToken: review.reviewToken, requestId: crypto.randomUUID(), confirmed: true };
    pendingSends.set(controller, { binding, address: window.location.href, expires: Date.now() + 5 * 60_000, command });
    setIntent(command);
    void run('send', async signal => {
      const result = await client.send(command, signal);
      signal.throwIfAborted();
      if (binding !== admission(controller) || result.viewerUserId !== request.viewerUserId
        || result.confirmation.requestId !== command.requestId || result.confirmation.reviewToken !== command.reviewToken
        || result.confirmation.revision !== command.expectedRevision) throw new Error('The replacement Send receipt is unconfirmed.');
      pendingSends.delete(controller);
      setRequest({ ...request, status: 'sent', confirmation: result.confirmation });
      setIntent(null);
      setReview(null);
    }, 'send');
  }

  if (!binding) return null;
  const page = !request || request.part === 'whole' ? documentCopy.whole
    : documentCopy.pageNumber.replace('{number}', request.part.slice(5));
  const title = request ? [documentCopy.kinds.w2, documentCopy.formNumber.replace('{number}', String(request.formNumber)), page].join(' · ') : '';
  const errorCopy = failure === 'denied' ? documentCopy.denied : failure === 'file' ? photoOnly ? documentCopy.validation.badPhoto : documentCopy.validation.badFile
    : failure === 'upload' ? documentCopy.uploadUnconfirmed : failure === 'review' ? reviewCopy.errors.load
    : failure === 'send' ? reviewCopy.errors.unconfirmed : failure ? documentCopy.loadError : null;

  return <section ref={setHost} className='grid min-w-0 gap-4' data-intake-page-replacement aria-busy={busy !== null}>
    <h1 ref={heading} tabIndex={-1}>{documentCopy.replacementRequested}</h1>
    {errorCopy && <p role='alert' className='account-status' data-tone='error'>{errorCopy}</p>}
    {!request && !failure && <p role='status' className='account-status'>{documentCopy.loading}</p>}
    {!request && failure === 'load' && <Button type='button' variant='secondary' onClick={() => void refresh()}>{copy.retry}</Button>}
    {request && <>
      <div className='grid min-w-0 gap-1'>
        <h2 className='font-semibold'>{title}</h2>
        <p className='whitespace-pre-wrap wrap-anywhere'>{request.instruction}</p>
      </div>
      {request.confirmation ? <section role='status' className='grid gap-2' data-review-confirmation={request.confirmation.id}>
        <h2 className='font-semibold'>{copy.Submission.confirmationTitle}</h2>
        <p>{reviewCopy.confirmationDate.replace('{date}', new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', {
          dateStyle: 'medium', timeStyle: 'short',
        }).format(new Date(request.confirmation.sentAt)))}</p>
      </section> : request.status === 'requested' ? <div className='grid gap-2'>
        {selected?.file && <p className='wrap-anywhere' role='status'>{selected.file.name}</p>}
        <div className='account-action-row'>
          {selected ? <>
            <Button type='button' disabled={busy !== null} onClick={upload}>
              {busy === 'upload' ? documentCopy.uploadingFile : failure === 'upload' ? documentCopy.retryFile : documentCopy.uploadFile}
            </Button>
            <Button type='button' variant='secondary' disabled={busy !== null} onClick={() => picker?.clear(selected.id)}>{documentCopy.close}</Button>
          </> : <Button type='button' disabled={busy !== null} onClick={choose}>{photoOnly ? documentCopy.choosePhoto : documentCopy.file}</Button>}
        </div>
      </div> : <>
        <p role='status' className='account-status'>{reviewCopy.received} · {
          readyFile ? documentCopy.Safety.safe : request.safety?.status === 'processing' ? documentCopy.Safety.processing
            : checking ? documentCopy.Safety.pending : request.safety?.status === 'blocked'
              ? documentCopy.replacementBlocked : request.safety?.status === 'safe'
                ? documentCopy.replacementPageMismatch : documentCopy.Safety.failed}</p>
        <div className='account-action-row'>
          <Button type='button' variant='secondary' disabled={busy !== null} onClick={() => void refresh()}>{documentCopy.Safety.refresh}</Button>
          {readyFile && <>
            <Button type='button' variant='secondary' disabled={busy !== null}
              onClick={event => setPreviewOpener(event.currentTarget)}>{documentCopy.Safety.preview}</Button>
            {!review && <Button type='button' disabled={busy !== null} onClick={openReview}>{documentCopy.confirmReplacement}</Button>}
          </>}
        </div>
        {review && readyFile && matchesReview(review, request) && <>
          <IntakeSavedPackageSummary review={review} locale={locale} />
          <label className='flex min-h-11 items-center gap-2'>
            <input type='checkbox' checked={confirmed} disabled={busy !== null || intent !== null}
              onChange={event => setConfirmed(event.target.checked)} />{reviewCopy.confirm}
          </label>
          <p className='account-status'>{copy.Submission.confirmHint}</p>
          <div className='account-action-row'>
            <Button type='button' disabled={!confirmed || busy !== null} data-replacement-send
              onClick={send}>{busy === 'send' ? copy.Submission.sending : intent ? reviewCopy.retry : documentCopy.sendReplacement}</Button>
          </div>
        </>}
      </>}
    </>}
    {readyFile && scope && host && previewOpener && <CheckedDocumentPreview caseId={caseId}
      replacementRequestId={scope.replacementRequestId} safety={readyFile} labels={documentCopy} title={title} host={host}
      returnFocus={{ opener: previewOpener, fallbackRef: heading }}
      onClose={() => setPreviewOpener(null)} onDenied={() => { setPreviewOpener(null); void refresh(); }} />}
  </section>;
}
