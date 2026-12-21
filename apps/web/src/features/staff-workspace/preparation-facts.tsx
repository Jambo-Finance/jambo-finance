'use client';

import { useEffect, useEffectEvent, useId, useRef, useState, type FormEvent } from 'react';
import { ChevronLeft, ChevronRight, Maximize, Minimize } from 'lucide-react';
import { Button } from '@/components/controls/button';
import { NativeSelect } from '@/components/controls/native-select';
import { Dialog, DialogContent, DialogDescription, DialogTitle, type DialogFocusReturn } from '@/components/controls/dialog';
import { Skeleton } from '@/components/feedback/skeleton';
import { Timestamp } from '@/components/formatting/timestamp';
import type { GuidedDocumentReceipt } from '@/features/client-account/intake-contracts';
import { intakeLabels } from '@/features/client-account/labels';
import { CaseReference } from '@/features/tax-filing-cases/case-reference';
import { useWorkspace } from './context';
import type { WorkspaceController } from './controller';
import { WorkspaceRequestError } from './http-client';
import type { WorkspaceLabels } from './labels';
import { isPreparationReviewApprovable, preparationPreviewPages, usePreparationFacts, type PreparationFacts, type PreparationFactsPort, type PreparationFactsSelection,
  type PreparationFactObservation, type PreparationFactReadings, type SubmittedAttachment,
  type createSubmittedAttachmentsHttpPort } from './preparation-facts-client';

type Copy = WorkspaceLabels['preparationFacts'];
type Field = keyof PreparationFactReadings;
type ReviewAction = 'check' | 'correct' | 'approve';
type OpenScope = { token: string; authority: string; epoch: number };
const fields = ['box1', 'box2', 'box10'] as const;
const observationStates = ['unknown', 'amount', 'printed-zero', 'blank', 'unreadable'] as const;
const observationKeys = { unknown: 'unknown', amount: 'amount', 'printed-zero': 'printedZero', blank: 'blank', unreadable: 'unreadable' } as const;
const unknownReadings: PreparationFactReadings = { box1: { state: 'unknown' }, box2: { state: 'unknown' }, box10: { state: 'unknown' } };

function Observation({ value, copy, locale }: { value: PreparationFactObservation | null; copy: Copy; locale: string }) {
  return <span>{value?.state === 'amount'
    ? new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' }).format(Number(value.value))
    : value ? copy.observations[observationKeys[value.state]] : copy.notProvided}</span>;
}

function currentReadings(data: PreparationFacts): PreparationFactReadings | null {
  const evidence = data.review?.current ? data.review.observations : null;
  return evidence ? evidence.corrected ?? evidence.checked : null;
}

type PageReplacement = {
  replacementTarget: (page: number) => GuidedDocumentReceipt | boolean | undefined;
  requestPageReplacement: (page: number, reason: string) => Promise<void>;
};

function PageReplacementForm({ page, formNumber, copy, request }: {
  page: number; formNumber: number; copy: Copy; request: PageReplacement['requestPageReplacement'];
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const reasonField = useRef<HTMLTextAreaElement>(null);
  const activated = useRef(false);
  useEffect(() => {
    if (!activated.current) return;
    if (open) reasonField.current?.focus();
    else trigger.current?.focus();
  }, [open]);
  const label = copy.replacementTarget.replace('{form}', String(formNumber)).replace('{page}', String(page));
  if (!open) return <Button ref={trigger} variant='secondary' className='justify-self-start'
    onClick={() => { activated.current = true; setOpen(true); }}
    aria-label={`${copy.requestReplacement} · ${label}`} data-staff-replace-page>{copy.requestReplacement}</Button>;
  return <form className='workspace-form gap-3! rounded-lg border border-[var(--workspace-divider)] p-3'
    aria-labelledby={`${id}-page`} onSubmit={event => { event.preventDefault(); void request(page, reason); }}>
    <h4 id={`${id}-page`} className='font-semibold'>{label}</h4>
    <div className='workspace-field'>
      <label htmlFor={`${id}-reason`}>{copy.replacementReason}</label>
      <textarea id={`${id}-reason`} ref={reasonField} required maxLength={1024} value={reason}
        onChange={event => setReason(event.currentTarget.value)} />
    </div>
    <div className='workspace-actions'>
      <Button type='submit' disabled={!reason.trim() || new TextEncoder().encode(reason.trim()).length > 1024}>{copy.sendReplacementRequest}</Button>
      <Button type='button' variant='secondary' onClick={() => { setOpen(false); setReason(''); }}>{copy.cancel}</Button>
    </div>
  </form>;
}

type CheckedSourcePagesProps = {
  documentVersionId: string; pages: ReturnType<typeof preparationPreviewPages>;
  preview: ReturnType<typeof usePreparationFacts>['preview']; title: string; unavailable: string;
  formReplacement?: { formNumber: number; pageNumbers: readonly number[] };
  onRequestPageReplacement?: PageReplacement['requestPageReplacement'];
};

export function CheckedSourcePages({ documentVersionId, pages, preview, title, unavailable, formReplacement, onRequestPageReplacement }: CheckedSourcePagesProps) {
  const { labels, locale } = useWorkspace();
  const copy = labels.preparationFacts, sizeLabels = intakeLabels[locale].Documents.Safety;
  const regionId = useId();
  const [page, setPage] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const [actualSize, setActualSize] = useState(false);
  const [image, setImage] = useState<{ key: string; url: string | null } | null>(null);
  const current = pages[page - 1];
  const key = JSON.stringify([current, page, attempt]);
  const imageUrl = image?.key === key ? image.url : undefined;
  const requestPreview = useEffectEvent(preview);
  const canLoad = Boolean(current);
  useEffect(() => {
    if (!canLoad) return;
    const abort = new AbortController();
    let url: string | undefined;
    queueMicrotask(() => {
      if (abort.signal.aborted) return;
      void requestPreview(page, abort.signal).then(blob => {
        if (abort.signal.aborted) return;
        if (blob?.type === 'image/png') url = URL.createObjectURL(blob);
        setImage({ key, url: url ?? null });
      }, () => { if (!abort.signal.aborted) setImage({ key, url: null }); });
    });
    return () => { abort.abort(); if (url) URL.revokeObjectURL(url); };
  }, [canLoad, key, page]);
  if (!current) return <p role='status' className='workspace-muted'>{unavailable}</p>;
  const pageLabel = sizeLabels.page.replace('{page}', String(page)).replace('{count}', String(pages.length));
  const sizeLabel = actualSize ? sizeLabels.fitPage : sizeLabels.actualSize;
  function turnPage(next: number) {
    setImage(null);
    setActualSize(false);
    setPage(next);
  }
  return <div className='grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2' data-preparation-preview={documentVersionId}
    data-preparation-page-version={current.documentVersionId}>
    <div className='flex flex-wrap items-center justify-between gap-1'>
      <span aria-live='polite' aria-atomic='true' className='text-sm'>{pageLabel}</span>
      <div className='flex flex-wrap gap-1'>
        {pages.length > 1 && <>
          <Button variant='secondary' size='icon' disabled={page === 1} aria-label={copy.previousPage} title={copy.previousPage}
            aria-controls={regionId} onClick={() => turnPage(page - 1)}><ChevronLeft aria-hidden='true' /></Button>
          <Button variant='secondary' size='icon' disabled={page === pages.length} aria-label={copy.nextPage} title={copy.nextPage}
            aria-controls={regionId} onClick={() => turnPage(page + 1)}><ChevronRight aria-hidden='true' /></Button>
        </>}
        <Button variant='secondary' size='icon' disabled={!imageUrl} aria-label={sizeLabel} title={sizeLabel}
          aria-controls={regionId} onClick={() => setActualSize(value => !value)}>
          {actualSize ? <Minimize aria-hidden='true' /> : <Maximize aria-hidden='true' />}
        </Button>
      </div>
    </div>
    <div id={regionId} className='min-w-0' role='region' aria-label={`${title} · ${pageLabel}`} aria-busy={imageUrl === undefined}>
      {imageUrl ? <div className='min-w-0 overflow-auto rounded-lg border border-[var(--workspace-divider)] bg-white p-1 focus-visible:outline-2 focus-visible:outline-ring'
        tabIndex={actualSize ? 0 : undefined}>
        {/* Only the checked PNG reaches the browser. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={imageUrl} alt={`${title} · ${pageLabel}`} className={actualSize
          ? 'mx-auto block h-auto w-auto max-w-none' : 'mx-auto block h-auto w-auto max-w-full'} decoding='async'
          onError={() => setImage(previous => previous?.key === key ? { key, url: null } : previous)} />
      </div> : imageUrl === null ? <div className='grid gap-2'>
        <p role='alert'>{unavailable}</p>
        <Button className='justify-self-start' variant='secondary' onClick={() => setAttempt(value => value + 1)}>{labels.common.retry}</Button>
      </div> : <><p className='sr-only' role='status'>{sizeLabels.previewLoading}</p><Skeleton className='h-56 w-full' /></>}
    </div>
    {imageUrl && formReplacement?.pageNumbers.includes(page) && onRequestPageReplacement && <PageReplacementForm key={key} page={page}
      formNumber={formReplacement.formNumber} copy={copy} request={onRequestPageReplacement} />}
  </div>;
}

type AttachmentCheckedSourcePagesProps = Omit<CheckedSourcePagesProps, 'formReplacement' | 'onRequestPageReplacement'> & {
  file: SubmittedAttachment;
  port: ReturnType<typeof createSubmittedAttachmentsHttpPort>;
  onAccessChanged?: (status: number) => void;
};
type ReplacementCommand = Readonly<{ requestId: string; instruction: string }>;
type OrdinaryReplacementPhase = 'ready' | 'sending' | 'uncertain' | 'requested' | 'changed' | 'denied';
type RetainedReplacement = Readonly<{ phase: 'uncertain'; command: ReplacementCommand } | { phase: 'requested' }>;
const retainedAttachmentReplacements = new WeakMap<WorkspaceController, { scope: string; byOffer: Map<string, RetainedReplacement> }>();

function attachmentViewerScope(snapshot: ReturnType<WorkspaceController['getSnapshot']>) {
  const admission = snapshot.admission;
  return snapshot.phase === 'active' && snapshot.reauthenticationKey === null && admission
    ? JSON.stringify([admission.viewer.userId, admission.viewer.sessionId, admission.membership.revision, admission.sessionPolicy.signInId]) : null;
}

/** An ordinary replacement is offered only for the exact checked page the server admitted. */
export function AttachmentCheckedSourcePages(props: AttachmentCheckedSourcePagesProps) {
  const { state, controller } = useWorkspace();
  const scope = attachmentViewerScope(state);
  const session = controller.session.getSnapshot().phase;
  const { file, documentVersionId, pages } = props;
  if (!scope || session !== 'ready' && session !== 'warning') return null;
  const offer = file.replacement;
  const canReplace = file.canPreview && file.tag === 'w2' && offer?.documentVersionId === documentVersionId
    && file.versionId === documentVersionId && offer.formNumber === 1 && offer.part === 'whole' && offer.page === 1
    && file.safety.status === 'safe' && file.safety.current === true && file.safety.preview?.pageCount === 1
    && pages.length === 1 && pages[0].documentVersionId === documentVersionId && pages[0].page === 1
    && pages[0].previewId === file.safety.preview.id;
  const offerKey = canReplace && offer ? JSON.stringify([offer.taxFilingCaseId, offer.submissionId, offer.sourceId,
    offer.documentVersionId, offer.expectedSourceToken, offer.formNumber, offer.part, offer.page]) : null;
  const key = JSON.stringify([scope, state.epoch, documentVersionId, pages, offerKey]);
  return <BoundAttachmentCheckedSourcePages key={key} {...props} scope={scope} epoch={state.epoch} offerKey={offerKey} />;
}

function BoundAttachmentCheckedSourcePages({ file, port, onAccessChanged, scope, epoch, offerKey, ...viewer }: AttachmentCheckedSourcePagesProps & {
  scope: string; epoch: number; offerKey: string | null;
}) {
  const { controller, labels, locale } = useWorkspace();
  const copy = labels.preparationFacts;
  const readRetained = () => {
    const saved = retainedAttachmentReplacements.get(controller);
    return offerKey && saved?.scope === scope ? saved.byOffer.get(offerKey) : undefined;
  };
  const [phase, setPhase] = useState<OrdinaryReplacementPhase>(() => readRetained()?.phase ?? 'ready');
  const [concealed, setConcealed] = useState(false);
  const sending = useRef<AbortController | null>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  const visible = () => {
    const current = controller.getSnapshot(), session = controller.session.getSnapshot().phase;
    return !document.hidden && (session === 'ready' || session === 'warning') && current.epoch === epoch
      && attachmentViewerScope(current) === scope;
  };
  useEffect(() => {
    if (retainedAttachmentReplacements.get(controller)?.scope !== scope) retainedAttachmentReplacements.delete(controller);
    const lifetime = new AbortController();
    const conceal = () => {
      if (!document.hidden) return;
      sending.current?.abort();
      sending.current = null;
      setConcealed(true);
    };
    document.addEventListener('visibilitychange', conceal);
    queueMicrotask(() => {
      if (lifetime.signal.aborted) return;
      const saved = retainedAttachmentReplacements.get(controller);
      const retained = offerKey && saved?.scope === scope ? saved.byOffer.get(offerKey) : undefined;
      setPhase(retained?.phase ?? 'ready');
      setConcealed(document.hidden);
    });
    return () => {
      lifetime.abort();
      sending.current?.abort();
      sending.current = null;
      document.removeEventListener('visibilitychange', conceal);
    };
  }, [controller, epoch, offerKey, port, scope]);
  useEffect(() => {
    if (phase !== 'ready' && !document.hidden && document.activeElement === document.body) statusRef.current?.focus();
  }, [phase]);

  async function send(command: ReplacementCommand, retry: boolean) {
    if (!offerKey || !file.replacement || concealed || sending.current || !visible()) return;
    let saved = retainedAttachmentReplacements.get(controller);
    if (saved?.scope !== scope) {
      saved = { scope, byOffer: new Map() };
      retainedAttachmentReplacements.set(controller, saved);
    }
    const previous = saved.byOffer.get(offerKey);
    // A second view may have completed or retained this command already.
    if (previous?.phase === 'requested' || previous?.phase === 'uncertain' && (!retry || previous.command !== command)) {
      setPhase(previous.phase);
      return;
    }
    saved.byOffer.set(offerKey, { phase: 'uncertain', command });
    const abort = new AbortController();
    sending.current = abort;
    setPhase('sending');
    try {
      await port.requestReplacement(file, command.requestId, command.instruction, abort.signal, locale);
      const retained = saved.byOffer.get(offerKey);
      if (retainedAttachmentReplacements.get(controller) === saved && retained?.phase === 'uncertain'
        && retained.command === command) {
        // The port checked the exact receipt. Keep only the completed marker
        // even if this view closed before it could render the acknowledgment.
        saved.byOffer.set(offerKey, { phase: 'requested' });
      }
      if (!abort.signal.aborted && visible()) setPhase('requested');
    } catch (error) {
      if (abort.signal.aborted || !visible()) return;
      if (error instanceof WorkspaceRequestError && error.status >= 400 && error.status < 500 && error.status !== 429) {
        saved.byOffer.delete(offerKey);
        const denied = [401, 403, 404].includes(error.status);
        setPhase(denied ? 'denied' : 'changed');
        if (error.status === 401) void controller.recheckSession();
        if (denied || error.status === 409) onAccessChanged?.(error.status === 404 ? 403 : error.status);
      } else setPhase('uncertain');
    } finally {
      if (sending.current === abort) sending.current = null;
    }
  }

  async function requestPageReplacement(page: number, reason: string) {
    const instruction = reason.trim();
    if (!offerKey || phase !== 'ready' || page !== file.replacement?.page || !instruction
      || new TextEncoder().encode(instruction).length > 1024) return;
    await send({ requestId: crypto.randomUUID(), instruction }, false);
  }
  if (concealed) return null;
  const pageLabel = file.replacement && copy.replacementTarget.replace('{form}', String(file.replacement.formNumber))
    .replace('{page}', String(file.replacement.page));
  return <>
    {offerKey && phase !== 'ready' && <div ref={statusRef} tabIndex={-1} className='space-y-2' aria-live='polite'
      data-staff-ordinary-replacement-status={phase}>
      {phase === 'requested' && <p role='status' className='font-semibold' data-staff-page-replacement-receipt>
        {copy.replacementRequested} <span>{pageLabel}</span>
      </p>}
      {phase === 'sending' && <p role='status'>{copy.saving}</p>}
      {phase === 'uncertain' && <><p role='alert'>{copy.replacementUnconfirmed}</p>
        <Button variant='secondary' onClick={() => {
          const retained = readRetained();
          if (retained?.phase === 'uncertain') void send(retained.command, true);
          else if (retained?.phase === 'requested') setPhase('requested');
        }}>{copy.retrySameAction}</Button></>}
      {phase === 'changed' && <p role='alert'>{copy.replacementUnavailable}</p>}
      {phase === 'denied' && <p role='alert'>{copy.denied}</p>}
    </div>}
    {phase !== 'changed' && phase !== 'denied' && <CheckedSourcePages {...viewer}
      formReplacement={offerKey && phase === 'ready' && file.replacement
        ? { formNumber: file.replacement.formNumber, pageNumbers: [file.replacement.page] } : undefined}
      onRequestPageReplacement={requestPageReplacement} />}
  </>;
}

function SourcePreview({ data, pages, preview, copy, replacement }: {
  data: PreparationFacts; pages: ReturnType<typeof preparationPreviewPages>;
  preview: ReturnType<typeof usePreparationFacts>['preview']; copy: Copy; replacement?: PageReplacement;
}) {
  return <CheckedSourcePages documentVersionId={data.source.binding.document.versionId} pages={pages} preview={preview}
    title={copy.sourcePreview} unavailable={copy.previewUnavailable}
    formReplacement={replacement ? { formNumber: data.source.binding.formNumber,
      pageNumbers: pages.flatMap((_, index) => replacement.replacementTarget(index + 1) ? [index + 1] : []) } : undefined}
    onRequestPageReplacement={replacement?.requestPageReplacement} />;
}

function ObservationField({ field, value, onChange, copy }: {
  field: Field; value: PreparationFactObservation; onChange: (value: PreparationFactObservation) => void; copy: Copy;
}) {
  const id = useId();
  return <fieldset className='min-w-0 space-y-2 rounded-lg border border-[var(--workspace-divider)] p-3' data-fact-field={field}>
    <legend className='px-1 font-semibold'>{copy.fields[field]}</legend>
    <div className='workspace-field'>
      <label className='sr-only' htmlFor={id}>{copy.sourceReading}</label>
      <NativeSelect id={id} containerClassName='w-full' value={value.state} onChange={event => {
        const state = event.target.value as PreparationFactObservation['state'];
        onChange(state === 'amount' ? { state, value: '' } : { state });
      }}>{observationStates.map(state => <option key={state} value={state}>{copy.observations[observationKeys[state]]}</option>)}</NativeSelect>
    </div>
    {value.state === 'amount' && <div className='workspace-field'>
      <label htmlFor={`${id}-amount`}>{copy.amount}</label>
      <input id={`${id}-amount`} type='text' inputMode='decimal' autoComplete='off' required maxLength={13}
        pattern='(0|[1-9][0-9]{0,9})(\.[0-9]{1,2})?' value={value.value}
        aria-describedby={`${id}-help`} onChange={event => {
          event.target.setCustomValidity('');
          onChange({ state: 'amount', value: event.target.value });
        }} onInvalid={event => event.currentTarget.setCustomValidity(copy.amountInvalid)} />
      <p id={`${id}-help`} className='workspace-muted text-sm'>{copy.amountHelp}</p>
    </div>}
  </fieldset>;
}

function ReviewDialog({ action, data, review, copy, returnFocus, onClose }: {
  action: ReviewAction; data: PreparationFacts; review: ReturnType<typeof usePreparationFacts>; copy: Copy;
  returnFocus: DialogFocusReturn; onClose: () => void;
}) {
  const { locale } = useWorkspace();
  const id = useId();
  const [readings, setReadings] = useState<PreparationFactReadings>(currentReadings(data) ?? unknownReadings);
  const [reason, setReason] = useState('');
  const [sourceVisible, setSourceVisible] = useState(false);
  const pages = preparationPreviewPages(data);
  const pending = review.state.pending !== null, uncertain = review.state.feedback === 'uncertain', frozen = pending || uncertain;
  const box10 = currentReadings(data)?.box10.state;
  const approvalHelp = box10 === 'amount' || box10 === 'printed-zero' ? copy.approveBox10Help : copy.approveHelp;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (frozen) return;
    const invalid = fields.find(field => readings[field].state === 'amount'
      && (!/^(0|[1-9][0-9]{0,9})(\.[0-9]{1,2})?$/.test(readings[field].value) || Number(readings[field].value) === 0));
    if (action !== 'approve' && invalid) {
      const input = event.currentTarget.querySelector<HTMLInputElement>(`[data-fact-field=${invalid}] input`);
      input?.setCustomValidity(copy.amountInvalid); input?.reportValidity(); return;
    }
    const canonicalReadings = Object.fromEntries(fields.map(field => {
      const observation = readings[field];
      if (observation.state !== 'amount') return [field, observation];
      const [whole, fraction = ''] = observation.value.split('.');
      return [field, { state: 'amount', value: `${whole}.${fraction.padEnd(2, '0')}` }];
    })) as PreparationFactReadings;
    const outcome = await review.perform(action === 'approve' ? { action } : action === 'correct'
      ? { action, readings: canonicalReadings, reason: reason.trim() } : { action, readings: canonicalReadings });
    if (outcome === 'updated' || outcome === 'conflict') onClose();
  }
  const reviewFields = <fieldset disabled={frozen} className={action === 'approve' ? 'gap-3!' : 'workspace-fact-edit-fields gap-3!'}>
    {action === 'approve' ? <dl className='grid gap-2'>{fields.map(field => <div key={field} className='flex flex-wrap justify-between gap-2 border-b border-[var(--workspace-divider)] pb-2'>
      <dt>{copy.fields[field]}</dt><dd className='font-semibold'><Observation value={currentReadings(data)?.[field] ?? null} copy={copy} locale={locale} /></dd>
    </div>)}</dl> : fields.map(field => <ObservationField key={field} field={field} value={readings[field]} copy={copy}
      onChange={value => setReadings(previous => ({ ...previous, [field]: value }))} />)}
    {action === 'correct' && <div className='workspace-field'>
      <label htmlFor={id}>{copy.correctionReason}</label>
      <textarea id={id} required maxLength={1024} value={reason} onChange={event => setReason(event.target.value)} />
    </div>}
  </fieldset>;
  return <Dialog open onOpenChange={open => { if (!open && !frozen) onClose(); }}>
    <DialogContent className={action === 'approve' ? 'workspace-dialog overflow-y-auto p-4!'
      : 'workspace-dialog workspace-fact-edit-dialog overflow-y-auto p-3!'} lang={locale} returnFocus={returnFocus}
      onEscapeKeyDown={event => { if (frozen) event.preventDefault(); }}>
      <form className='workspace-form gap-3!' onSubmit={submit} data-fact-review-dialog={action}>
        <DialogTitle>{action === 'approve' ? copy.approveConfirmation : copy[action]}</DialogTitle>
        <DialogDescription>{action === 'approve' ? approvalHelp : action === 'correct' ? copy.correctionHelp : copy.checkHelp}</DialogDescription>
        {action === 'approve' ? reviewFields : <div className='workspace-fact-edit-layout'>
          <section className='workspace-fact-edit-source' aria-label={copy.sourcePreview}>
            <div className='workspace-fact-edit-source-heading'>
              <h3>{copy.sourcePreview}</h3>
              <Button variant='secondary' disabled={!pages.length} aria-expanded={sourceVisible}
                aria-controls={`${id}-source`} onClick={() => setSourceVisible(value => !value)}>
                {sourceVisible ? copy.close : copy.viewSource}
              </Button>
            </div>
            <div id={`${id}-source`}>
              {sourceVisible && <SourcePreview key={data.source.token} data={data} pages={pages} preview={review.preview} copy={copy} />}
              {!pages.length && <p className='workspace-muted'>{copy.previewUnavailable}</p>}
            </div>
          </section>
          {reviewFields}
        </div>}
        {uncertain && <p role='alert'>{copy.actionUncertain}</p>}
        <div className='workspace-actions'>
          {uncertain ? <Button onClick={() => void review.retryAction()}>{copy.retrySameAction}</Button>
            : <Button type='submit' disabled={pending || action === 'correct' && !reason.trim()}>
              {pending ? copy.saving : action === 'check' ? copy.saveChecking : action === 'correct' ? copy.saveCorrection : copy.approve}
            </Button>}
          <Button variant='secondary' disabled={frozen} onClick={onClose}>{copy.cancel}</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}

export type PreparationFactsReviewProps = { selection: PreparationFactsSelection; port: PreparationFactsPort };

/** Explicit synthetic consumer. Ordinary preparation routes provide no port. */
export function PreparationFactsReview({ selection, port }: PreparationFactsReviewProps) {
  const { labels, locale, state: workspace } = useWorkspace();
  const copy = labels.preparationFacts;
  const review = usePreparationFacts(selection, port), data = review.state.data;
  const title = useRef<HTMLHeadingElement>(null), headingId = useId();
  const inlinePreviewId = useId();
  const [opened, setOpened] = useState<(OpenScope & { action: ReviewAction; revision: number; opener: HTMLButtonElement }) | null>(null);
  const [previewOpen, setPreviewOpen] = useState<(OpenScope & { opener: HTMLButtonElement }) | null>(null);
  const [inlinePreview, setInlinePreview] = useState<OpenScope | null>(null);
  if (workspace.phase !== 'active' || workspace.reauthenticationKey !== null) return null;
  if (!data) return <section className='workspace-work-section' aria-labelledby={headingId} aria-busy={review.state.phase === 'loading'}>
    <h2 id={headingId}>{copy.title}</h2>
    {review.state.phase === 'loading' ? <><p role='status'>{copy.loading}</p><Skeleton className='mt-3 h-24 w-full' /></>
      : <><p role='alert'>{review.state.phase === 'denied' ? copy.denied : copy.readUnavailable}</p>
        {review.state.phase !== 'denied' && <Button variant='secondary' onClick={review.retry}>{copy.reload}</Button>}</>}
  </section>;
  const binding = data.source.binding, document = binding.document, values = currentReadings(data);
  const pages = preparationPreviewPages(data), accepted = pages.length > 0, current = Boolean(data.review?.current);
  const incompleteSafety = binding.pages ? binding.pages.find(({ safety }) => safety?.status !== 'safe'
    || safety.current !== true || !safety.preview)?.safety : data.safety;
  const safety = accepted ? 'safe' : incompleteSafety?.status === 'safe' ? 'pending' : incompleteSafety?.status ?? 'pending';
  const busy = review.state.pending !== null || review.state.feedback === 'uncertain' || Boolean(review.replacement);
  const replacementControls = !busy && port.requestReplacement ? review : undefined;
  const resolved = isPreparationReviewApprovable(data, workspace.admission?.membership.role === 'admin');
  const openScope: OpenScope = { token: data.source.token, authority: data.authorityToken, epoch: workspace.epoch };
  const scopeIsCurrent = (scope: OpenScope | null) => scope && scope.token === openScope.token
    && scope.authority === openScope.authority && scope.epoch === openScope.epoch;
  const previewIsOpen = previewOpen && scopeIsCurrent(previewOpen) && accepted;
  const actions = { check: Boolean(accepted) && data.capabilities.canCheck, correct: Boolean(accepted) && current && data.capabilities.canCorrect,
    approve: Boolean(resolved) && Boolean(accepted) && data.capabilities.canApprove };
  const dialogIsCurrent = opened && scopeIsCurrent(opened) && opened.revision === data.revision && actions[opened.action];
  const status = data.review?.approved ? copy.approved : !current ? copy.reviewPending
    : data.review?.action === 'correct' ? copy.corrected : copy.checked;
  const replacement = review.replacement;
  const replacementLabel = replacement && copy.replacementTarget.replace('{form}', String(binding.formNumber)).replace('{page}', String(replacement.page));
  const replacementResult = replacement && <div className='space-y-2' aria-live='polite'>
    {replacement.phase === 'requested' && <p role='status' className='font-semibold' data-staff-page-replacement-receipt>
      {copy.replacementRequested} <span>{replacementLabel}</span>
    </p>}
    {replacement.phase === 'sending' && <p role='status'>{copy.saving}</p>}
    {replacement.phase === 'uncertain' && <><p role='alert'>{copy.replacementUnconfirmed}</p>
      <Button variant='secondary' onClick={() => void review.retryReplacement()}>{copy.retrySameAction}</Button></>}
    {replacement.phase === 'changed' && <><p role='alert'>{copy.replacementUnavailable}</p>
      <Button variant='secondary' onClick={review.retry}>{copy.reload}</Button></>}
  </div>;
  return <section className='workspace-work-section min-w-0' aria-labelledby={headingId} data-preparation-facts={binding.document.versionId}>
    <header className='flex flex-wrap items-start justify-between gap-3 border-b border-[var(--workspace-divider)] pb-3'>
      <div className='space-y-1'><h2 id={headingId} ref={title} tabIndex={-1}>{copy.title}</h2><p className='workspace-muted text-sm'>{copy.rehearsal}</p></div>
      <strong role='status'>{status}</strong>
    </header>
    <dl className='mt-3 grid min-w-0 grid-cols-2 gap-3 text-sm sm:grid-cols-4'>
      <div><dt className='workspace-muted'>{labels.preparation.caseReference}</dt><dd><CaseReference value={binding.taxFilingCaseId} /></dd></div>
      <div><dt className='workspace-muted'>{copy.taxYear}</dt><dd>{binding.taxYear}</dd></div>
      <div><dt className='workspace-muted'>{copy.person}</dt><dd>{copy.primaryPerson}</dd></div>
      <div><dt className='workspace-muted'>{copy.form}</dt><dd>W-2 · {binding.formNumber}</dd></div>
    </dl>
    <details className='mt-2 min-w-0 text-sm'>
      <summary className='min-h-11 cursor-pointer content-center workspace-muted'>{copy.source}</summary>
      <dl className='grid min-w-0 gap-2 sm:grid-cols-2'>
        <div className='min-w-0'><dt className='workspace-muted'>{copy.submission}</dt><dd className='break-all'>{binding.submissionId}</dd></div>
        <div className='min-w-0'><dt className='workspace-muted'>{copy.source}</dt><dd className='break-all'>{binding.sourceId}</dd></div>
        <div className='col-span-full min-w-0'><dt className='workspace-muted'>{copy.sourceVersion}</dt><dd className='break-all'>{document.versionId}</dd></div>
      </dl>
    </details>
    {data.review && !current && <p role='alert' className='mt-3'>{copy.sourceChanged}</p>}
    {!previewIsOpen && replacementResult}
    {review.state.feedback === 'conflict' && <p role='alert' className='mt-3'>{copy.sourceChanged}</p>}
    {review.state.feedback === 'uncertain' && !dialogIsCurrent && <div className='mt-3 space-y-2'>
      <p role='alert'>{copy.actionUncertain}</p><Button disabled={review.state.pending !== null} onClick={() => void review.retryAction()}>{copy.retrySameAction}</Button>
    </div>}
    <div className='mt-4 grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]'>
      <section className='min-w-0 space-y-3 rounded-lg border border-[var(--workspace-divider)] p-3' aria-label={copy.sourcePreview}>
        <div className='flex flex-wrap items-center justify-between gap-2'><h3 className='font-semibold'>{copy.sourcePreview}</h3><span role='status'>{copy.safety[safety]}</span></div>
        {document.caption && <p className='workspace-muted wrap-anywhere text-sm'>{document.caption}</p>}
        <div className='hidden lg:block'>
          <Button variant='secondary' disabled={!accepted} aria-expanded={Boolean(scopeIsCurrent(inlinePreview))}
            aria-controls={inlinePreviewId} onClick={() => setInlinePreview(scopeIsCurrent(inlinePreview) ? null : openScope)}>
            {scopeIsCurrent(inlinePreview) ? copy.close : copy.viewSource}
          </Button>
          <div id={inlinePreviewId}>
            {scopeIsCurrent(inlinePreview) && <SourcePreview key={data.source.token} data={data} pages={pages} preview={review.preview} copy={copy}
              replacement={replacementControls} />}
          </div>
        </div>
        <Button className='lg:hidden' variant='secondary' disabled={!accepted} aria-haspopup='dialog'
          onClick={event => setPreviewOpen({ ...openScope, opener: event.currentTarget })}>{copy.viewSource}</Button>
        {!accepted && <p className='workspace-muted'>{copy.previewUnavailable}</p>}
      </section>
      <section className='min-w-0 space-y-3' aria-label={copy.currentValues}>
        <p className='workspace-muted text-sm'>{copy.extractionUnavailable}</p>
        <p className='workspace-muted text-sm'>{copy.optionalBox1}</p>
        {fields.map(field => <section key={field} className='rounded-lg border border-[var(--workspace-divider)] p-3' data-fact-comparison={field}>
          <h3 className='font-semibold'>{copy.fields[field]}</h3>
          <dl className='mt-2 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2 text-sm'>
            <dt className='workspace-muted'>{copy.clientSupplied}</dt><dd><Observation value={field === 'box1' ? binding.proposals.clientSupplied.box1 : null} copy={copy} locale={locale} /></dd>
            <dt className='workspace-muted'>{copy.checkedValues}</dt><dd><Observation value={current ? data.review?.observations?.checked[field] ?? null : null} copy={copy} locale={locale} /></dd>
            <dt className='workspace-muted'>{copy.correctedValues}</dt><dd><Observation value={current ? data.review?.observations?.corrected?.[field] ?? null : null} copy={copy} locale={locale} /></dd>
            <dt className='font-semibold'>{copy.currentValues}</dt><dd className='font-semibold'><Observation value={values?.[field] ?? null} copy={copy} locale={locale} /></dd>
          </dl>
        </section>)}
        {current && data.review?.correctionReason && <p className='break-words text-sm'><strong>{copy.correctionReason}: </strong>{data.review.correctionReason}</p>}
        {data.review && <p className='workspace-muted text-sm'>{copy.reviewRevision} {data.review.revision} · <Timestamp value={data.review.occurredAt} locale={locale} /></p>}
        <div className='workspace-actions'>{(['check', 'correct', 'approve'] as const).map(action => <Button key={action} variant={action === 'approve' ? 'primary' : 'secondary'}
          disabled={busy || !actions[action]} aria-haspopup='dialog' data-fact-action={action}
          onClick={event => setOpened({ ...openScope, action, revision: data.revision, opener: event.currentTarget })}>{copy[action]}</Button>)}</div>
        {!actions.approve && <p className='workspace-muted text-sm'>{copy.approveBlocked}</p>}
        {!Object.values(actions).some(Boolean) && <p>{copy.readOnly}</p>}
      </section>
    </div>
    {opened && dialogIsCurrent
      && <ReviewDialog key={JSON.stringify([opened.token, opened.authority, opened.epoch, opened.revision, opened.action])} action={opened.action} data={data} review={review} copy={copy}
        returnFocus={{ opener: opened.opener, fallbackRef: title }} onClose={() => setOpened(null)} />}
    {previewOpen && scopeIsCurrent(previewOpen) && accepted && <Dialog open onOpenChange={open => { if (!open) setPreviewOpen(null); }}>
      <DialogContent className='workspace-dialog w-[min(56rem,calc(100%_-_1rem))]! max-h-[calc(100dvh_-_1rem)]! overflow-y-auto p-3!'
        lang={locale} returnFocus={{ opener: previewOpen.opener, fallbackRef: title }}>
        <div className='mb-3 flex items-center justify-between gap-2'><DialogTitle>{copy.sourcePreview}</DialogTitle>
          <Button variant='secondary' onClick={() => setPreviewOpen(null)}>{copy.close}</Button></div>
        <DialogDescription className='sr-only'>{copy.rehearsal}</DialogDescription>
        {replacementResult}
        <SourcePreview key={data.source.token} data={data} pages={pages} preview={review.preview} copy={copy}
          replacement={replacementControls} />
      </DialogContent>
    </Dialog>}
  </section>;
}
