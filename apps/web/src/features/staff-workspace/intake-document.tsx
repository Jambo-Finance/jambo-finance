'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { ChevronDown, Eye, PanelLeft } from 'lucide-react';
import { Button } from '@/components/controls/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/controls/dialog';
import { NativeSelect } from '@/components/controls/native-select';
import { TextField } from '@/components/controls/text-field';
import { Timestamp } from '@/components/formatting/timestamp';
import { IntakeSavedPackageSummary } from '@/features/client-account/intake-review';
import { dependentChoice, isJointIntake } from '@/features/client-account/intake-flow-model';
import { intakeLabels } from '@/features/client-account/labels';
import type { GuidedDocumentReceipt, StaffIntakeSubmissionDetail } from '@/features/client-account/intake-contracts';
import { CaseReference } from '@/features/tax-filing-cases/case-reference';
import { conversationListLabels } from '@/features/tax-filing-cases/list-labels';
import { useWorkspace, workspaceError } from './context';
import type { WorkspaceController } from './controller';
import { WorkspaceRequestError } from './http-client';
import type { WorkspaceLabels } from './labels';
import { AttachmentCheckedSourcePages, CheckedSourcePages } from './preparation-facts';
import { createOriginalDocumentExportHttpPort, createSubmitted1099PreviewHttpPort, createSubmittedAttachmentsHttpPort,
  isFileRequestInstruction, submittedAttachmentTags, type OriginalDocumentExportOptions, type Submitted1099Preview,
  type SubmittedAttachment, type StaffNoticeIssue } from './preparation-facts-client';
import './intake-document.css';

type DocumentSelection = Readonly<{ taxFilingCaseId: string; submissionId: string; sourceId: string; documentVersionId: string }>;
type PreviewRead = { phase: 'loading' | 'denied' | 'changed' | 'error' } | { phase: 'ready'; data: Submitted1099Preview };
type AttachmentPort = ReturnType<typeof createSubmittedAttachmentsHttpPort>;
type AttachmentTag = typeof submittedAttachmentTags[number];

function submittedFileScope(controller: WorkspaceController, epoch: number, userId: string, sessionId: string) {
  const state = controller.getSnapshot();
  const sessionPhase = controller.session.getSnapshot().phase;
  return !document.hidden && (sessionPhase === 'ready' || sessionPhase === 'warning')
    && state.phase === 'active' && state.epoch === epoch && state.reauthenticationKey === null
    && state.admission?.viewer.userId === userId && state.admission.viewer.sessionId === sessionId;
}

function SubmittedPreviewDialog({ versionId, title, opener, onClose, children }: {
  versionId: string; title: string; opener: HTMLButtonElement; onClose: () => void; children: ReactNode;
}) {
  const { labels, locale } = useWorkspace();
  const copy = intakeLabels[locale].Documents.Safety;
  const fallback = useRef<HTMLHeadingElement>(null);
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className='workspace-dialog flex w-[min(72rem,calc(100%_-_1rem))]! max-h-[calc(100dvh_-_1rem)]! flex-col overflow-y-auto p-3!'
      lang={locale} returnFocus={{ opener, fallbackRef: fallback }} data-staff-submitted-preview={versionId}>
      <div className='flex shrink-0 flex-wrap items-center justify-between gap-2 border-b pb-2'>
        <DialogTitle tabIndex={-1} ref={fallback}>{copy.preview}</DialogTitle>
        <Button variant='secondary' onClick={onClose}>{labels.preparationFacts.close}</Button>
      </div>
      <div className='min-h-24 overflow-y-auto p-2'>
        <DialogDescription className='workspace-muted mb-2 break-words text-sm'>{title}</DialogDescription>
        {children}
      </div>
    </DialogContent>
  </Dialog>;
}

function Submitted1099Reader({ selection, file, title, opener, onClose, viewer, epoch }: {
  selection: DocumentSelection; file: GuidedDocumentReceipt; title: string; opener: HTMLButtonElement; onClose: () => void;
  viewer: { userId: string; sessionId: string }; epoch: number;
}) {
  const { controller, labels, locale } = useWorkspace();
  const { userId, sessionId } = viewer;
  const copy = intakeLabels[locale].Documents.Safety;
  const [port] = useState(() => createSubmitted1099PreviewHttpPort(selection, viewer, file));
  const [result, setResult] = useState<PreviewRead>({ phase: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const visible = useCallback(() => submittedFileScope(controller, epoch, userId, sessionId), [controller, epoch, sessionId, userId]);
  const handleAccessChange = useCallback((error: unknown) => {
    if (!(error instanceof WorkspaceRequestError) || ![401, 403, 409].includes(error.status)) return false;
    setResult({ phase: error.status === 409 ? 'changed' : 'denied' });
    if (error.status === 401) void controller.recheckSession();
    return true;
  }, [controller]);
  useEffect(() => {
    const abort = new AbortController();
    const conceal = () => {
      if (document.hidden) { abort.abort(); onClose(); }
    };
    document.addEventListener('visibilitychange', conceal);
    queueMicrotask(() => {
      if (abort.signal.aborted || !visible()) return;
      void port.read(abort.signal, locale).then(data => {
        if (!abort.signal.aborted && visible()) setResult({ phase: 'ready', data });
      }, error => {
        if (!abort.signal.aborted && visible() && !handleAccessChange(error)) setResult({ phase: 'error' });
      });
    });
    return () => {
      abort.abort();
      document.removeEventListener('visibilitychange', conceal);
    };
  }, [attempt, handleAccessChange, locale, onClose, port, visible]);
  const data = result.phase === 'ready' ? result.data : null;
  const pages = data ? Array.from({ length: data.safety.preview.pageCount }, (_, index) => ({
    documentVersionId: data.documentVersionId, previewId: data.safety.preview.id, page: index + 1,
  })) : [];
  return <SubmittedPreviewDialog versionId={selection.documentVersionId} title={title} opener={opener} onClose={onClose}>
      {data ? <CheckedSourcePages key={data.authorityToken} documentVersionId={data.documentVersionId} title={title}
        pages={pages} unavailable={labels.errors.WORKSPACE_UNAVAILABLE} preview={async (page, signal) => {
          if (!visible()) return;
          try {
            const image = await port.preview(data, page, signal, locale);
            if (visible()) return image;
          } catch (error) {
            if (!signal.aborted && visible()) handleAccessChange(error);
            throw error;
          }
        }} /> : result.phase === 'loading' ? <p role='status'>{copy.previewLoading}</p>
        : <div className='grid gap-2'>
          <p role='alert'>{result.phase === 'denied' ? labels.preparationFacts.denied
            : result.phase === 'changed' ? labels.errors.WORKSPACE_CHANGED : labels.errors.WORKSPACE_UNAVAILABLE}</p>
          {result.phase === 'error' && <Button variant='secondary' className='justify-self-start' onClick={() => {
            setResult({ phase: 'loading' }); setAttempt(value => value + 1);
          }}>{labels.common.retry}</Button>}
        </div>}
  </SubmittedPreviewDialog>;
}

function Submitted1099Action({ selection, file, title }: {
  selection: DocumentSelection; file: GuidedDocumentReceipt; title: string;
}) {
  const { locale, state } = useWorkspace();
  const viewer = state.admission?.viewer;
  const binding = JSON.stringify([state.epoch, viewer?.userId, viewer?.sessionId, selection]);
  const [opened, setOpened] = useState<{ binding: string; opener: HTMLButtonElement } | null>(null);
  const close = useCallback(() => setOpened(null), []);
  if (state.phase !== 'active' || state.reauthenticationKey !== null || !viewer) return null;
  const label = intakeLabels[locale].Documents.Safety.preview;
  return <>
    <Button variant='secondary' className='justify-self-start' aria-haspopup='dialog' aria-label={`${label} · ${title}`}
      data-staff-submitted-preview-open={selection.documentVersionId}
      onClick={event => setOpened({ binding, opener: event.currentTarget })}><Eye aria-hidden='true' />{label}</Button>
    {opened?.binding === binding && <Submitted1099Reader key={binding} selection={selection} file={file} title={title}
      opener={opened.opener} onClose={close} viewer={viewer} epoch={state.epoch} />}
  </>;
}

function AttachmentPreviewAction({ file, title, port }: { file: SubmittedAttachment; title: string; port: AttachmentPort }) {
  const { state, controller, locale, labels } = useWorkspace();
  const viewer = state.admission?.viewer;
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null);
  const [accessChange, setAccessChange] = useState<number | null>(null);
  const source = file.safety.preview;
  if (!file.canPreview || !source || !viewer || state.phase !== 'active' || state.reauthenticationKey !== null) return null;
  const visible = () => submittedFileScope(controller, state.epoch, viewer.userId, viewer.sessionId);
  const label = intakeLabels[locale].Documents.Safety.preview;
  const close = () => { setOpener(null); setAccessChange(null); };
  return <>
    <Button variant='secondary' className='justify-self-start' aria-haspopup='dialog' aria-label={`${label} · ${title}`}
      data-staff-submitted-preview-open={file.versionId} onClick={event => { if (visible()) setOpener(event.currentTarget); }}>
      <Eye aria-hidden='true' />{label}
    </Button>
    {opener && <SubmittedPreviewDialog versionId={file.versionId} title={title} opener={opener} onClose={close}>
      {accessChange === null ? <AttachmentCheckedSourcePages file={file} port={port} onAccessChanged={setAccessChange}
        documentVersionId={file.versionId} title={title}
        pages={Array.from({ length: source.pageCount }, (_, index) => ({
          documentVersionId: file.versionId, previewId: source.id, page: index + 1,
        }))} unavailable={labels.errors.WORKSPACE_UNAVAILABLE} preview={async (page, signal) => {
          if (!visible()) return;
          try {
            const image = await port.preview(file, page, signal, locale);
            if (visible()) return image;
          } catch (error) {
            if (!signal.aborted && visible() && error instanceof WorkspaceRequestError && [401, 403, 409].includes(error.status)) {
              setAccessChange(error.status);
              if (error.status === 401) void controller.recheckSession();
            }
            throw error;
          }
        }} /> : <p role='alert'>{accessChange === 409 ? labels.errors.WORKSPACE_CHANGED : labels.preparationFacts.denied}</p>}
    </SubmittedPreviewDialog>}
  </>;
}

function RequestFilesDialog({ port, titles, opener, fallbackRef, onSaved, onClose, onRefresh }: {
  port: AttachmentPort; titles: Record<AttachmentTag, string>; opener: HTMLButtonElement;
  fallbackRef: RefObject<HTMLElement | null>;
  onSaved: (request: Awaited<ReturnType<AttachmentPort['requestFiles']>>) => void; onClose: () => void; onRefresh: () => void;
}) {
  const { state, controller, labels, locale } = useWorkspace();
  const viewer = state.admission?.viewer;
  const copy = labels.intakeSubmissions.attachmentRequest, formId = useId();
  const nextFieldId = useRef(1);
  const [slots, setSlots] = useState<{ id: number; tag: AttachmentTag | '' }[]>([{ id: 0, tag: '' }]);
  const [instructionText, setInstructionText] = useState('');
  const [phase, setPhase] = useState<'ready' | 'saving' | 'uncertain'>('ready');
  const [error, setError] = useState<string | null>(null);
  const command = useRef<{ requestId: string; tags: readonly AttachmentTag[]; instruction?: string } | null>(null);
  const running = useRef<AbortController | null>(null);
  const tags = slots.map(slot => slot.tag).filter(tag => tag !== '');
  const instruction = instructionText.trim() || undefined;
  const validInstruction = instruction === undefined || isFileRequestInstruction(instruction);
  const canSubmit = tags.length === slots.length && validInstruction;
  const visible = () => viewer && submittedFileScope(controller, state.epoch, viewer.userId, viewer.sessionId);
  useEffect(() => () => running.current?.abort(), []);

  async function save(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (!canSubmit || !visible() || running.current) return;
    command.current ??= { requestId: crypto.randomUUID(), tags, instruction };
    const saved = command.current;
    const abort = new AbortController();
    running.current = abort;
    setPhase('saving');
    setError(null);
    try {
      const receipt = await port.requestFiles(saved.requestId, saved.tags, abort.signal, locale, saved.instruction);
      if (!abort.signal.aborted && visible()) onSaved(receipt);
    } catch (failure) {
      if (abort.signal.aborted || !visible()) return;
      if (failure instanceof WorkspaceRequestError && failure.status === 401) void controller.recheckSession();
      else if (failure instanceof WorkspaceRequestError && [403, 404, 409].includes(failure.status)) onRefresh();
      else if (failure instanceof WorkspaceRequestError && failure.status < 500) {
        command.current = null;
        setError(workspaceError(labels, failure));
        setPhase('ready');
      } else setPhase('uncertain');
    } finally { running.current = null; }
  }

  return <Dialog open onOpenChange={open => { if (!open && phase === 'ready') onClose(); }}>
    <DialogContent className='workspace-dialog overflow-y-auto' lang={locale} returnFocus={{ opener, fallbackRef }}
      onEscapeKeyDown={event => { if (phase !== 'ready') event.preventDefault(); }}>
      <form className='workspace-form' aria-busy={phase === 'saving'} onSubmit={save} data-staff-file-request-form>
        <DialogTitle>{copy.open}</DialogTitle>
        <DialogDescription>{copy.description}</DialogDescription>
        <fieldset className='grid gap-3' disabled={phase !== 'ready'}>
          {slots.map(({ id, tag }, index) => {
            const fieldId = `${formId}-${id}`;
            const number = String(index + 1);
            return <div key={id} className='workspace-field'>
              <label htmlFor={fieldId}>{copy.file.replace('{number}', number)}</label>
              <div className='flex flex-wrap items-center gap-2'>
                <NativeSelect id={fieldId} required value={tag} containerClassName='min-w-0 grow' onChange={event => {
                  const value = event.currentTarget.value;
                  const selected = submittedAttachmentTags.find(option => option === value) ?? '';
                  setSlots(current => current.map(slot => slot.id === id ? { ...slot, tag: selected } : slot));
                }}>
                  <option value=''>{copy.choose}</option>
                  {submittedAttachmentTags.map(value => <option key={value} value={value}>{titles[value]}</option>)}
                </NativeSelect>
                {slots.length > 1 && <Button type='button' variant='secondary'
                  onClick={() => setSlots(current => current.filter(slot => slot.id !== id))}>{copy.remove.replace('{number}', number)}</Button>}
              </div>
            </div>;
          })}
          {slots.length < 4 && <Button type='button' variant='secondary' className='justify-self-start' onClick={() => {
            const id = nextFieldId.current++;
            setSlots(current => [...current, { id, tag: '' }]);
          }}>{copy.add}</Button>}
          <TextField label={copy.instruction} hint={copy.instructionHint}
            error={validInstruction ? undefined : copy.instructionInvalid} value={instructionText}
            data-staff-file-request-input onChange={event => setInstructionText(event.currentTarget.value)} />
        </fieldset>
        {tags.length > 0 && <section className='grid min-w-0 gap-2 rounded-lg border border-[var(--workspace-divider)] p-3'
          aria-labelledby={`${formId}-preview`} data-staff-file-request-preview>
          <h3 id={`${formId}-preview`} className='font-semibold'>{copy.preview}</h3>
          {instruction && validInstruction && <p className='wrap-anywhere'>{instruction}</p>}
          <ul className='grid gap-1'>
            {slots.map(({ id, tag }, index) => {
              if (!tag) return null;
              const number = tags.filter(item => item === tag).length > 1
                ? ` (${slots.slice(0, index + 1).filter(slot => slot.tag === tag).length})` : '';
              return <li key={id} className='grid gap-1'>
                <strong>{titles[tag]}{number}</strong><span className='workspace-muted text-sm'>{copy.formats}</span>
              </li>;
            })}
          </ul>
        </section>}
        {error && <p role='alert'>{error}</p>}
        {phase === 'uncertain' && <p role='alert'>{labels.notices.mutationUnconfirmed}</p>}
        <div className='workspace-actions'>
          {phase === 'uncertain' ? <>
            <Button type='button' onClick={() => void save()}>{labels.preparationFacts.retrySameAction}</Button>
            <Button type='button' variant='secondary' onClick={onRefresh}>{labels.common.refresh}</Button>
          </> : <>
            <Button type='submit' disabled={phase === 'saving' || !canSubmit}>{phase === 'saving' ? copy.saving : copy.save}</Button>
            <Button type='button' variant='secondary' disabled={phase === 'saving'} onClick={onClose}>{labels.common.cancel}</Button>
          </>}
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}

type OriginalExportPort = ReturnType<typeof createOriginalDocumentExportHttpPort>;

function originalExportScope(state: ReturnType<WorkspaceController['getSnapshot']>) {
  const admission = state.admission;
  if (state.phase !== 'active' || state.reauthenticationKey !== null || admission?.membership.role !== 'admin'
    || !admission.sessionPolicy.signInId) return null;
  return JSON.stringify([state.epoch, admission.viewer.userId, admission.viewer.sessionId,
    admission.membership.revision, admission.sessionPolicy.signInId]);
}

function originalExportIsCurrent(controller: WorkspaceController, scope: string) {
  const phase = controller.session.getSnapshot().phase;
  return !document.hidden && (phase === 'ready' || phase === 'warning')
    && originalExportScope(controller.getSnapshot()) === scope;
}

function OriginalExportDialog({ file, title, purposes, port, scope, opener, fallbackRef, onVerify, onClose }: {
  file: GuidedDocumentReceipt; title: string; purposes: readonly string[]; port: OriginalExportPort; scope: string;
  opener: HTMLButtonElement; fallbackRef: RefObject<HTMLElement | null>; onVerify: () => void;
  onClose: (permissionChanged?: boolean) => void;
}) {
  const { controller, labels, locale } = useWorkspace();
  const copy = labels.originalExport;
  const fieldId = useId();
  const [purpose, setPurpose] = useState(purposes.length === 1 ? purposes[0] : '');
  const [reason, setReason] = useState('');
  const [phase, setPhase] = useState<'ready' | 'pending' | 'verify' | 'denied' | 'uncertain' | 'started'>('ready');
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const explanation = reason.replace(/\r\n?/g, '\n').trim();
  const canDownload = phase === 'ready' && purposes.includes(purpose) && explanation.length > 0
    && explanation.isWellFormed() && !explanation.includes('\u0000') && new TextEncoder().encode(explanation).length <= 1024;

  async function download() {
    if (!canDownload || pending.current || !originalExportIsCurrent(controller, scope)) return;
    const request = new AbortController();
    pending.current = request;
    setPhase('pending');
    const current = () => !request.signal.aborted && originalExportIsCurrent(controller, scope);
    try {
      const { blob, fileName } = await port.download(file, purpose, explanation, request.signal, locale);
      if (!current()) return;
      const link = document.createElement('a');
      const url = URL.createObjectURL(blob);
      try {
        link.href = url;
        link.download = fileName;
        document.body.append(link);
        link.click();
      } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 0);
      }
      setReason('');
      setPhase('started');
    } catch (error) {
      if (!current()) return;
      setReason('');
      if (error instanceof WorkspaceRequestError && error.code === 'STEP_UP_REQUIRED') setPhase('verify');
      else if (error instanceof WorkspaceRequestError && [401, 403, 404, 409].includes(error.status)) {
        if (error.status === 401) void controller.recheckSession();
        setPhase('denied');
      } else setPhase('uncertain');
    } finally {
      pending.current = null;
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && phase !== 'pending') onClose(phase === 'denied'); }}>
    <DialogContent className='workspace-dialog overflow-y-auto p-4!' lang={locale} returnFocus={{ opener, fallbackRef }}
      onEscapeKeyDown={event => { if (phase === 'pending') event.preventDefault(); }}>
      <form className='workspace-form gap-3!' aria-busy={phase === 'pending'}
        onSubmit={event => { event.preventDefault(); void download(); }}>
        <DialogTitle>{copy.download}</DialogTitle>
        <DialogDescription className='workspace-muted break-words'>{title}</DialogDescription>
        {phase === 'ready' || phase === 'pending' ? <>
          <p className='workspace-muted text-sm'>{copy.notice}</p>
          <dl className='grid gap-1 text-sm'>
            <dt className='workspace-muted'>{labels.preparationFacts.sourceVersion}</dt>
            <dd><CaseReference value={file.versionId} /></dd>
            {purposes.length === 1 && <><dt className='workspace-muted'>{copy.purpose}</dt><dd className='break-words'>{purposes[0]}</dd></>}
          </dl>
          {purposes.length > 1 && <div className='workspace-field'>
            <label htmlFor={`${fieldId}-purpose`}>{copy.purpose}</label>
            <NativeSelect id={`${fieldId}-purpose`} required disabled={phase === 'pending'} value={purpose}
              containerClassName='w-full' onChange={event => setPurpose(event.currentTarget.value)}>
              <option value=''>{copy.choosePurpose}</option>
              {purposes.map(value => <option key={value} value={value}>{value}</option>)}
            </NativeSelect>
          </div>}
          <div className='workspace-field'>
            <label htmlFor={`${fieldId}-reason`}>{copy.reason}</label>
            <textarea id={`${fieldId}-reason`} aria-describedby={`${fieldId}-hint`} required rows={3}
              maxLength={1024} disabled={phase === 'pending'} value={reason} onChange={event => setReason(event.currentTarget.value)} />
            <p id={`${fieldId}-hint`} className='workspace-muted text-sm'>{copy.reasonHelp}</p>
          </div>
        </> : phase === 'started' ? <p role='status'>{copy.started}</p>
          : <p role='alert'>{phase === 'verify' ? copy.verificationRequired : phase === 'denied' ? copy.failed : copy.unconfirmed}</p>}
        <div className='workspace-actions'>
          {(phase === 'ready' || phase === 'pending') && <Button type='submit' disabled={!canDownload} data-staff-original-export-confirm>
            {phase === 'pending' ? copy.pending : copy.download}
          </Button>}
          {phase === 'verify' && <Button type='button' onClick={onVerify}>{copy.signInAgain}</Button>}
          <Button type='button' variant='secondary' disabled={phase === 'pending'} onClick={() => onClose(phase === 'denied')}>
            {phase === 'ready' || phase === 'pending' || phase === 'verify' ? labels.common.cancel : labels.preparationFacts.close}
          </Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}

/** Reads the exact saved package and opens admitted checked copies in place. */
export function StaffIntakeDocument({ submission, locale, labels }: {
  submission: StaffIntakeSubmissionDetail['submission']; locale: 'en' | 'sw'; labels: WorkspaceLabels;
}) {
  const id = useId(), { confirmation, review } = submission;
  const copy = labels.intakeSubmissions;
  const { Review: summary, Documents: documents } = intakeLabels[locale];
  const joint = isJointIntake(review.answers);
  const dependents = dependentChoice(review.answers) === 'yes'
    ? review.answers.guided?.dependents?.slice(0, review.answers.dependentCount ?? 0) ?? [] : [];
  const dependentLabel = (index: number) => {
    const label = intakeLabels[locale].guided.dependentNumber.replace('{number}', String(index + 1));
    const name = dependents[index]?.name.trim();
    return name ? `${label} · ${name}` : label;
  };
  const versions = review.versionSelection;
  const { state, controller } = useWorkspace();
  const documentRef = useRef<HTMLElement | null>(null);
  const contentsRef = useRef<HTMLDetailsElement>(null);
  // Start with the document in view on smaller screens. Keep manual changes
  // until the reader actually crosses the two-column breakpoint.
  useLayoutEffect(() => {
    const contents = contentsRef.current;
    if (!contents) return;
    const wide = window.matchMedia('(width > 64rem)');
    const fit = () => { contents.open = wide.matches; };
    fit();
    wide.addEventListener('change', fit);
    return () => wide.removeEventListener('change', fit);
  }, []);
  const scope = originalExportScope(state);
  const { userId, sessionId } = state.admission?.viewer ?? {};
  const caseId = confirmation.taxFilingCaseId;
  const epoch = state.epoch;
  const attachmentKey = state.phase === 'active' && state.reauthenticationKey === null && userId && sessionId
    && caseId === review.taxFilingCaseId
    ? JSON.stringify([epoch, userId, sessionId, state.admission?.membership.revision,
      state.admission?.sessionPolicy.signInId, caseId, confirmation.id, locale, review.draftFilesHash]) : null;
  const [attachmentRead, setAttachmentRead] = useState<{
    key: string; port: AttachmentPort; data: Awaited<ReturnType<AttachmentPort['read']>>;
  } | null>(null);
  const [noticeRead, setNoticeRead] = useState<{ key: string; issues: readonly StaffNoticeIssue[] } | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [attachmentAttempt, setAttachmentAttempt] = useState(0);
  const [requestTarget, setRequestTarget] = useState<{ key: string; opener: HTMLButtonElement } | null>(null);
  useEffect(() => {
    if (!attachmentKey || !userId || !sessionId) return;
    const lifetime = new AbortController();
    const port = createSubmittedAttachmentsHttpPort({ taxFilingCaseId: caseId, submissionId: confirmation.id },
      { userId, sessionId }, review.files);
    const visible = () => submittedFileScope(controller, epoch, userId, sessionId);
    const conceal = () => {
      if (!document.hidden) return;
      lifetime.abort();
      setAttachmentRead(null);
      setNoticeRead(null);
      setAttachmentError(null);
      setRequestTarget(null);
    };
    document.addEventListener('visibilitychange', conceal);
    queueMicrotask(() => {
      if (lifetime.signal.aborted || !visible()) return;
      setAttachmentError(null);
      setNoticeRead(null);
      if (review.draftFilesHash) void port.read(lifetime.signal, locale).then(data => {
        if (!lifetime.signal.aborted && visible()) setAttachmentRead({ key: attachmentKey, port, data });
      }, error => {
        if (lifetime.signal.aborted || !visible()) return;
        if (error instanceof WorkspaceRequestError && error.status === 401) void controller.recheckSession();
        else if (!(error instanceof WorkspaceRequestError && [403, 404].includes(error.status))) setAttachmentError(attachmentKey);
      });
      void port.readNoticeIssues(lifetime.signal, locale).then(issues => {
        if (!lifetime.signal.aborted && visible()) setNoticeRead({ key: attachmentKey, issues });
      }, error => {
        if (lifetime.signal.aborted || !visible()) return;
        setNoticeRead(null);
        if (error instanceof WorkspaceRequestError && error.status === 401) void controller.recheckSession();
      });
    });
    return () => { lifetime.abort(); document.removeEventListener('visibilitychange', conceal); };
  }, [attachmentAttempt, attachmentKey, caseId, confirmation.id, controller, epoch, locale, review.draftFilesHash, review.files, sessionId, userId]);
  const currentAttachments = attachmentRead?.key === attachmentKey ? attachmentRead : null;
  const noticeIssues = noticeRead?.key === attachmentKey ? noticeRead.issues : [];
  const attachmentByVersion = new Map(currentAttachments?.data.attachments.map(file => [file.versionId, file]));
  const request = currentAttachments?.data.request;
  const additionalFiles = currentAttachments?.data.attachments.filter(file => !review.files.some(saved => saved.versionId === file.versionId));
  const attachmentTitle = { 'business-income': summary.businessIncome, 'business-expenses': summary.businessExpenses,
    'supporting-document': summary.support };
  function refreshAttachments() {
    setRequestTarget(null);
    setAttachmentRead(null);
    setNoticeRead(null);
    setAttachmentAttempt(attempt => attempt + 1);
  }
  const exportKey = scope && caseId === review.taxFilingCaseId && review.files.length
    ? JSON.stringify([scope, caseId, confirmation.id, locale]) : null;
  const [exportAccess, setExportAccess] = useState<{ key: string; options: OriginalDocumentExportOptions; port: OriginalExportPort } | null>(null);
  const [exportTarget, setExportTarget] = useState<{ key: string; versionId: string; opener: HTMLButtonElement } | null>(null);
  useEffect(() => {
    if (!exportKey || !scope || !userId || !sessionId) return;
    const boundScope = scope;
    const boundKey = exportKey;
    const lifetime = new AbortController();
    const port = createOriginalDocumentExportHttpPort(caseId, { userId, sessionId });
    let request: AbortController | undefined;
    function read() {
      if (lifetime.signal.aborted || !originalExportIsCurrent(controller, boundScope)) return;
      const currentRequest = new AbortController();
      request?.abort();
      request = currentRequest;
      const current = () => !lifetime.signal.aborted && !currentRequest.signal.aborted && originalExportIsCurrent(controller, boundScope);
      void port.read(currentRequest.signal, locale).then(options => {
        if (current()) setExportAccess({ key: boundKey, options, port });
      }, error => {
        if (current() && error instanceof WorkspaceRequestError && error.status === 401) void controller.recheckSession();
      });
    }
    const visibilityChanged = () => {
      if (document.hidden) {
        request?.abort();
        setExportAccess(null);
        setExportTarget(null);
      } else read();
    };
    document.addEventListener('visibilitychange', visibilityChanged);
    queueMicrotask(read);
    return () => {
      lifetime.abort();
      request?.abort();
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [caseId, controller, exportKey, locale, scope, sessionId, userId]);
  const exportFiles = exportAccess?.key === exportKey ? exportAccess.options.files : undefined;
  useEffect(() => {
    if (!scope || !exportKey || !exportFiles) return;
    const lifetime = new AbortController();
    queueMicrotask(() => {
      if (lifetime.signal.aborted || !originalExportIsCurrent(controller, scope)) return;
      const versionId = controller.takeOriginalDownloadReturn(caseId, confirmation.id);
      if (!versionId || !exportFiles.some(file => file.versionId === versionId && file.purposes.length)) return;
      const opener = documentRef.current?.querySelector<HTMLButtonElement>(
        `[data-staff-original-export-open="${CSS.escape(versionId)}"]`);
      if (opener) setExportTarget({ key: exportKey, versionId, opener });
    });
    return () => lifetime.abort();
  }, [caseId, confirmation.id, controller, exportFiles, exportKey, scope]);
  const sections = [
    { id: 'household', label: summary.household },
    ...dependents.map((_dependent, index) => ({ id: `dependent-${index}`, label: dependentLabel(index) })),
    ...(joint ? [
      { id: 'primary-income', label: documents.people.primary },
      { id: 'spouse-income', label: documents.people.spouse },
    ] : [{ id: 'income', label: summary.income }]),
    { id: 'files', label: copy.attachments },
    ...(review.questions.length ? [{ id: 'questions', label: summary.questions }] : []),
    ...(versions ? [{ id: 'versions', label: copy.versions }] : []),
  ];
  return <div className='staff-intake-reader'>
    <nav className='staff-intake-document-index' aria-label={copy.contents}>
      <details ref={contentsRef}>
        <summary title={copy.contents}>
          <PanelLeft size={18} aria-hidden='true' /><span>{copy.contents}</span><ChevronDown size={16} aria-hidden='true' />
        </summary>
        <ol>{sections.map(section => <li key={section.id}>
          <a href={`#${id}-${section.id}`} onClick={event => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            if (contentsRef.current && window.matchMedia('(width <= 64rem)').matches) contentsRef.current.open = false;
          }}>{section.label}</a>
        </li>)}</ol>
      </details>
    </nav>
    <article ref={documentRef} tabIndex={-1} className='staff-intake-document' aria-label={copy.detailTitle} data-staff-intake-snapshot>
      <header className='staff-intake-document-header' data-staff-intake-confirmation={confirmation.id}>
        <div className='staff-intake-document-identity'>
          <p className='staff-intake-document-year'>{conversationListLabels[locale].taxYear} {review.taxYear}</p>
          <CaseReference value={review.taxFilingCaseId} />
        </div>
        <dl className='staff-intake-document-meta'>
          <div><dt>{copy.sentAt}</dt><dd><Timestamp value={confirmation.sentAt} locale={locale} /></dd></div>
          <div><dt>{copy.revision}</dt><dd>{review.revision}</dd></div>
        </dl>
        <p className='staff-intake-document-note'>{copy.savedCopy}</p>
        {noticeIssues.length > 0 && <ul aria-label={copy.noticeIssues.label}
          className='grid gap-1 border-s border-[var(--workspace-divider)] ps-3 text-sm' data-staff-case-notice-issues>
          {noticeIssues.map(issue => <li key={issue.kind} data-staff-case-notice={issue.kind}>
            <strong>{copy.noticeIssues[issue.kind]}</strong>{' · '}{copy.noticeIssues[issue.status]}
          </li>)}
        </ul>}
      </header>
      <IntakeSavedPackageSummary review={review} locale={locale} showClientHint={false}
        presentation='document' sectionIdPrefix={id} fieldLabels={labels.preparationWorksheet} separateJointIncome={joint}
        renderDependentGroup={(index, answers) => <section className='staff-intake-dependent'
          data-review-answer-group={`dependent:${index}`} id={`${id}-dependent-${index}`}
          aria-labelledby={`${id}-dependent-${index}-title`} tabIndex={-1}>
          <header className='staff-intake-dependent-heading'>
            <h3 id={`${id}-dependent-${index}-title`}>{dependentLabel(index)}</h3>
            <p>{labels.preparationWorksheet.dependentReported}</p>
          </header>
          {answers}
          <dl className='intake-review-answers staff-intake-dependent-identifier'>
            <div><dt>{labels.preparationWorksheet.dependentIdentifier}</dt>
              <dd data-staff-dependent-number='unavailable'>{labels.preparationWorksheet.dependentIdentifierUnavailable}</dd></div>
          </dl>
        </section>}
        fileSectionTitle={copy.attachments} fileStatus={file => {
          const safety = attachmentByVersion.get(file.versionId)?.safety;
          return safety && copy.attachmentStatus[safety.status];
        }} fileChecks={request ? <div className='grid gap-1' data-staff-attachment-request={request.status}>
          <p className='font-semibold'>{copy.attachmentRequest.saved}</p>
          {request.instruction && <p className='wrap-anywhere' data-staff-file-request-instruction>{request.instruction}</p>}
          <p className='workspace-muted text-sm'>
            <strong>{copy.attachmentRequest[request.status]}</strong>{' · '}
            {copy.attachmentRequest.progress.replace('{received}', String(request.receivedFileCount))
              .replace('{requested}', String(request.requestedFileCount))}
          </p>
        </div> : currentAttachments?.data.canRequestFiles ? <p>
          <Button type='button' variant='secondary' aria-haspopup='dialog' data-staff-request-files
            onClick={event => setRequestTarget({ key: currentAttachments.key, opener: event.currentTarget })}>
            {copy.attachmentRequest.open}
          </Button>
        </p> : attachmentKey && attachmentError === attachmentKey ? <div className='flex flex-wrap items-center gap-2'>
          <p role='status' className='workspace-muted text-sm'>{labels.errors.WORKSPACE_UNAVAILABLE}</p>
          <Button variant='secondary' onClick={refreshAttachments}>{labels.common.retry}</Button>
        </div> : undefined}
        additionalFileRows={currentAttachments && additionalFiles ? additionalFiles.flatMap(file => {
          if (file.tag === 'w2') return [];
          const title = attachmentTitle[file.tag];
          return <li key={file.versionId} data-review-file-version={file.versionId} className='grid min-w-0 gap-1 wrap-anywhere'>
            <strong>{title}</strong><span className='text-sm text-muted-foreground'>{copy.attachmentStatus[file.safety.status]}</span>
            <AttachmentPreviewAction key={currentAttachments.key} file={file} port={currentAttachments.port} title={title} />
          </li>;
        }) : undefined}
        renderFileAction={(file, title) => {
          const source = file.source;
          const checkedPreview = review.draftFilesHash && file.kind === 'support' && file.owner === 'primary' && file.uploadedBy === 'primary'
            && file.formNumber === 1 && file.part === 'whole' && source?.type === 'form1099'
            && source.record === '1099' && source.personId === undefined;
          const attachment = attachmentByVersion.get(file.versionId);
          const originalExport = exportFiles?.find(option => option.versionId === file.versionId);
          return <>
            {checkedPreview && <Submitted1099Action selection={{ taxFilingCaseId: caseId, submissionId: confirmation.id,
              sourceId: source.id, documentVersionId: file.versionId }} file={file} title={title} />}
            {attachment && currentAttachments && <AttachmentPreviewAction key={currentAttachments.key}
              file={attachment} port={currentAttachments.port} title={title} />}
            {scope && exportKey && originalExport?.purposes.length ? <Button variant='secondary' className='justify-self-start'
              aria-haspopup='dialog' aria-label={`${labels.originalExport.download} · ${title}`}
              data-staff-original-export-open={file.versionId}
              onClick={event => {
                if (originalExportIsCurrent(controller, scope)) {
                  setExportTarget({ key: exportKey, versionId: file.versionId, opener: event.currentTarget });
                }
              }}>
              {labels.originalExport.download}
            </Button> : null}
            {scope && exportAccess && exportTarget?.key === exportKey && exportTarget.versionId === file.versionId
              && originalExport?.purposes.length ? <OriginalExportDialog
                key={JSON.stringify([exportKey, file.versionId, originalExport.purposes])}
                file={file} title={title} opener={exportTarget.opener} fallbackRef={documentRef}
                scope={scope} purposes={originalExport.purposes} port={exportAccess.port}
                onVerify={() => {
                  if (originalExportIsCurrent(controller, scope)) {
                    controller.reauthenticate('dialog', { caseId, submissionId: confirmation.id, versionId: file.versionId });
                  }
                }}
                onClose={permissionChanged => {
                  setExportTarget(null);
                  if (permissionChanged) setExportAccess(null);
                }} /> : null}
          </>;
        }} />
      {currentAttachments?.data.canRequestFiles && requestTarget?.key === currentAttachments.key && <RequestFilesDialog
        key={currentAttachments.key} port={currentAttachments.port} titles={attachmentTitle}
        opener={requestTarget.opener} fallbackRef={documentRef} onClose={() => setRequestTarget(null)}
        onRefresh={refreshAttachments} onSaved={savedRequest => {
          setRequestTarget(null);
          setAttachmentRead({ ...currentAttachments, data: { ...currentAttachments.data, canRequestFiles: false, request: savedRequest } });
        }} />}
      {versions && <section className='intake-document-section staff-intake-document-versions'
        id={`${id}-versions`} aria-labelledby={`${id}-versions-title`} tabIndex={-1} data-staff-intake-versions>
        <h2 id={`${id}-versions-title`}>{copy.versions}</h2>
        <dl className='staff-intake-document-meta'>
          <div><dt>{copy.rulesVersion}</dt><dd>{versions.ruleVersion}</dd></div>
          <div><dt>{copy.mappingVersion}</dt><dd>{versions.mappingVersion ?? copy.noMapping}</dd></div>
        </dl>
      </section>}
    </article>
  </div>;
}
