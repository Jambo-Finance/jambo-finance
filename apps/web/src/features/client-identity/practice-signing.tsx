'use client';

import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { z } from 'zod';
import { Button } from '@/components/controls/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/controls/dialog';
import { Timestamp } from '@/components/formatting/timestamp';
import { intakeLabels } from '@/features/client-account/labels';
import { isUuidV4 } from '@/lib/route-identifiers';
import { createIdentityJsonRequest, IdentityRequestError } from './http-client';
import { clientIdentityLabels } from './labels';
import { practicePageQuestionLimit, practiceSigningStep, validReadPracticeAuthorization, type PracticeSigningStep, type PracticeVerification,
  type ReadPracticeAuthorization } from './practice-authorization-contracts';

export const fictionalSigningEnabled = process.env.NODE_ENV === 'development'
  && process.env.NEXT_PUBLIC_JAMBO_LOCAL_SIGNING === 'fictional';

const path = '/api/practice-signing';
const role = z.enum(['primary', 'spouse', 'ero']);
const response = z.strictObject({ data: z.strictObject({
  role, bindingHash: z.string().regex(/^[0-9a-f]{64}$/u), canSign: z.boolean(), signed: z.boolean(),
  copyId: z.string().refine(isUuidV4).nullable(),
  actions: z.array(z.strictObject({ role, at: z.iso.datetime() })).max(3),
}) });
type Status = z.infer<typeof response>['data'];
type Original = 'return' | 'form';
type Copy = 'pdf' | 'audit' | Original;
type Operation = 'read' | 'sign' | Copy;
type Preview = {
  kind: Copy; opener: HTMLElement; url?: string; loaded?: boolean;
  page: number; count?: number; text?: string; receipts: string[]; questionSaved?: boolean;
};
type PageQuestion = {
  opener: HTMLElement; body: string; clientRequestId: string;
  pending?: 'send' | 'back'; error?: 'uncertain' | 'unavailable'; retry?: boolean;
};
const pageNumber = z.number().int().min(1).max(20);
const pageResponse = z.strictObject({ data: z.strictObject({
  page: pageNumber, count: pageNumber, text: z.string().trim().min(1).max(65536),
  png: z.string().min(12).max(5592408), receipt: z.string().regex(/^[0-9a-f]{64}$/u),
}) });
const delivery = z.strictObject({ data: z.strictObject({ delivered: z.literal(true) }) });
const fetchPage = createIdentityJsonRequest({}, 6 * 1024 * 1024);

async function readPage(request: object, target: Preview, signal: AbortSignal) {
  const previous = target.receipts.at(-1) ?? null;
  const raw = await fetchPage(path, signal, JSON.stringify({ ...request, page: target.page, previous }));
  const { data } = pageResponse.parse(raw);
  if (data.page !== target.page || data.page > data.count || (target.count && target.count !== data.count)
    || target.receipts.length !== data.page - 1 || !data.png.startsWith('iVBORw0KGgo')) {
    throw new IdentityRequestError('IDENTITY_CHANGED', 409);
  }
  const decoded = atob(data.png);
  if (decoded.length > 4 * 1024 * 1024) throw new Error('Invalid practice page size.');
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
  return { file: new Blob([bytes], { type: 'image/png' }),
    preview: { ...target, count: data.count, text: data.text, receipts: [...target.receipts, data.receipt] } };
}
type Props = {
  entry: ReadPracticeAuthorization;
  locale: 'en' | 'sw';
  onAccessDenied?: () => void;
  isCurrent: () => boolean;
} & ({
  audience: 'client';
  taxYear: number;
  returnRevision: number;
  verificationStep?: PracticeVerification['step'];
  onSigningStepChange?: (status: PracticeSigningStep | null) => void;
  approvedCopyFallback?: ReactNode;
  passed: boolean;
  pending: boolean;
  originals: Record<Original, string>;
  review: Extract<PracticeVerification, { step: 'review' }> | null;
  onDisplayed: (reviewId: string, kind: Original) => void;
  onReviewed: () => Promise<void>;
  children: (originals: ReactNode) => ReactNode;
} | { audience: 'ero' });

function readStatus(value: unknown, staff: boolean) {
  const { data } = response.parse(value);
  const roles = data.actions.map(action => action.role);
  if ((data.role === 'ero') !== staff || new Set(roles).size !== roles.length
    || data.signed !== roles.includes(data.role) || (data.signed && data.canSign)
    || (roles.includes('ero') && roles.indexOf('ero') !== 2)
    || (data.copyId !== null) !== (roles.length === 3)
    || (staff && data.canSign && roles.length !== 2)) throw new IdentityRequestError('FORBIDDEN', 403);
  return data;
}

async function readCopy(body: string, parent: AbortSignal, type: 'application/pdf' | 'image/png') {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(15_000)]);
  const result = await fetch(path, { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { accept: type, 'content-type': 'application/json' }, body, signal });
  if (result.status !== 200 || result.redirected || result.headers.get('content-type')?.split(';')[0] !== type
    || !result.body) {
    void result.body?.cancel().catch(() => {});
    throw new IdentityRequestError('IDENTITY_UNAVAILABLE', result.status);
  }
  const reader = result.body.getReader();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 4 * 1024 * 1024) throw new Error('Practice PDF exceeds the preview limit.');
      parts.push(chunk.value.slice());
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const file = new Blob(parts, { type });
  const signature = type === 'image/png' ? [137, 80, 78, 71, 13, 10, 26, 10] : [37, 80, 68, 70, 45];
  const header = new Uint8Array(await file.slice(0, signature.length).arrayBuffer());
  if (!signature.every((byte, index) => byte === header[index])) throw new Error('Invalid practice file.');
  return file;
}

/** Key by the host's admitted person, session, exact approval and quiz pass.
 * Reading an existing practice signature never starts a second signing attempt. */
export function PracticeSigning(props: Props) {
  const { entry, locale } = props;
  const common = clientIdentityLabels[locale], labels = common.practiceSigning;
  const heading = useId(), note = useId(), pageId = useId();
  const questionId = useId(), audienceId = useId(), ask = common.pageQuestion;
  const headingRef = useRef<HTMLHeadingElement>(null);
  const sizes = intakeLabels[locale].Documents.Safety;
  const staff = props.audience === 'ero';
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState<Operation | null>('read');
  const [error, setError] = useState<'forbidden' | 'unavailable' | 'uncertain' | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [question, setQuestion] = useState<PageQuestion | null>(null);
  const [textMode, setTextMode] = useState(true);
  const pageRegion = useRef<HTMLDivElement>(null);
  const [actualSize, setActualSize] = useState(false);
  const [fileError, setFileError] = useState(false);
  const active = useRef<AbortController | null>(null);
  const url = useRef<string | null>(null);
  const intent = useRef<{ requestId: string; bindingHash: string } | null>(null);
  const canSign = status?.canSign && !status.signed && (props.audience === 'ero' || props.passed);

  const reportStep = useEffectEvent((step: PracticeSigningStep | null) => {
    if (props.audience === 'client') props.onSigningStepChange?.(step);
  });
  const verificationStep = props.audience === 'client' && !props.pending ? props.verificationStep : undefined;
  const admitted = props.audience === 'client' && !props.pending && !error && busy !== 'read' && busy !== 'sign';
  const stillCurrent = useEffectEvent(() => !document.hidden && props.isCurrent());
  useEffect(() => {
    reportStep(admitted && stillCurrent() ? practiceSigningStep(entry, verificationStep, status) : null);
    return () => reportStep(null);
  }, [entry, admitted, verificationStep, status]);

  function releasePage() {
    if (url.current) URL.revokeObjectURL(url.current);
    url.current = null;
  }

  function closePreview() {
    active.current?.abort();
    active.current = null;
    releasePage();
    setBusy(null);
    setQuestion(null);
    setPreview(null);
  }

  async function run(operation: Operation, opener?: HTMLElement, turn?: number | 'displayed' | 'send' | 'back') {
    if (!fictionalSigningEnabled || active.current || document.hidden || !props.isCurrent()
      || !validReadPracticeAuthorization(entry)) return;
    const pending = new AbortController();
    const current = () => !pending.signal.aborted && !document.hidden && props.isCurrent();
    active.current = pending;
    setBusy(operation);
    setError(null);
    try {
      if (operation !== 'read' && operation !== 'sign') {
        if (!status) return;
        const original = operation === 'return' || operation === 'form';
        if (original ? props.audience !== 'client' || props.pending : !status.copyId) return;
        const request = original && props.audience === 'client'
          ? { operation, entry, bindingHash: status.bindingHash, artifactVersionId: props.originals[operation] }
          : { operation, entry, copyId: status.copyId };
        if (turn === 'send' || turn === 'back') {
          if (!original || !question || !preview?.loaded || preview.kind !== operation
            || preview.url !== url.current || !preview.count || (turn === 'send' && !question.body.trim())) return;
          const { page, count, receipts } = preview;
          setQuestion({ ...question, pending: turn, error: undefined });
          const raw = await createIdentityJsonRequest({})(path, pending.signal, JSON.stringify({
            ...request, page, count, receipt: receipts.at(-1), question: turn === 'back' ? null
              : { locale, body: question.body.trim(), clientRequestId: question.clientRequestId },
          }));
          z.strictObject({ data: z.strictObject({ questionSaved: z.literal(turn === 'send') }) }).parse(raw);
          if (current() && preview.url === url.current) {
            setQuestion(null);
            setPreview({ ...preview, questionSaved: turn === 'send' });
          }
          return;
        }
        if (turn === 'displayed') {
          if (!original || props.audience !== 'client' || !props.review || !preview?.url
            || preview.url !== url.current || preview.kind !== operation || preview.page !== preview.count) return;
          const { page, count, receipts } = preview;
          const raw = await createIdentityJsonRequest({})(path, pending.signal,
            JSON.stringify({ ...request, page, count, displayed: receipts.at(-1) }));
          delivery.parse(raw);
          if (current() && preview.url === url.current) props.onDisplayed(props.review.reviewId, operation);
          return;
        }
        // A successful download cannot restore a missing preview.
        if (opener || (!original && preview?.url)) setFileError(false);
        if (opener) {
          const page = turn ?? 1;
          const prior = turn !== undefined && preview?.kind === operation ? preview : null;
          const target = { kind: operation, opener, page, count: prior?.count, receipts: prior?.receipts.slice(0, page - 1) ?? [] };
          releasePage();
          setActualSize(false);
          if (!prior) setTextMode(true);
          setPreview(target);
          const { file, preview: loaded } = original ? await readPage(request, target, pending.signal)
            : { file: await readCopy(JSON.stringify(request), pending.signal, 'image/png'), preview: target };
          if (!current()) return;
          url.current = URL.createObjectURL(file);
          setPreview({ ...loaded, url: url.current });
        } else {
          if (preview?.kind !== operation) return;
          const file = await readCopy(JSON.stringify(request), pending.signal, 'application/pdf');
          if (!current()) return;
          const link = document.createElement('a');
          const download = URL.createObjectURL(file);
          try {
            link.href = download;
            link.download = `practice-8879-${operation}.pdf`;
            document.body.append(link);
            link.click();
          } finally {
            link.remove();
            setTimeout(() => URL.revokeObjectURL(download), 0);
          }
        }
        return;
      }
      if (operation === 'sign') {
        if (!status || !canSign || !accepted) return;
        intent.current ??= { requestId: crypto.randomUUID(), bindingHash: status.bindingHash };
      }
      const payload = operation === 'read' ? { operation, entry } : { operation, entry, ...intent.current, accepted: true };
      const raw = await createIdentityJsonRequest({})(path, pending.signal, JSON.stringify(payload));
      if (!current()) return;
      const next = readStatus(raw, staff);
      if (operation === 'sign' && (!next.signed || next.role !== status?.role
        || next.bindingHash !== intent.current?.bindingHash)) throw new IdentityRequestError('FORBIDDEN', 403);
      if (next.signed || intent.current?.bindingHash !== next.bindingHash) intent.current = null;
      setStatus(next);
      setAccepted(false);
    } catch (cause) {
      if (!current()) return;
      const code = cause instanceof IdentityRequestError ? cause.statusCode : 0;
      if (question && (turn === 'send' || turn === 'back') && ![401, 403, 404, 409].includes(code)) {
        setQuestion({ ...question, pending: undefined, error: turn === 'send' ? 'uncertain' : 'unavailable',
          retry: question.retry || turn === 'send' });
        return;
      }
      const denied = code >= 400 && code < 500;
      if (operation !== 'read' && operation !== 'sign') {
        if (!denied) {
          setFileError(true);
          return;
        }
        closePreview();
      }
      if (denied) intent.current = null;
      setStatus(null);
      setAccepted(false);
      // A server restart expires page receipts. Discard them and allow a fresh
      // guarded read. A changed approval still fails admission on that read.
      const expiredPage = code === 409 && (operation === 'return' || operation === 'form');
      setError(expiredPage ? 'unavailable' : denied ? 'forbidden' : operation === 'sign' ? 'uncertain' : 'unavailable');
      if (code === 401) props.onAccessDenied?.();
    } finally {
      if (active.current === pending) active.current = null;
      if (current()) setBusy(null);
    }
  }

  const refresh = useEffectEvent(() => { void run('read'); });
  useEffect(() => {
    function cancel() {
      active.current?.abort();
      active.current = null;
      releasePage();
    }
    function visibility() {
      if (!document.hidden) return refresh();
      reportStep(null);
      cancel();
      setQuestion(null);
      setPreview(null);
      setAccepted(false);
      setStatus(null);
      setError(null);
      setBusy('read');
    }
    document.addEventListener('visibilitychange', visibility);
    visibility();
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      cancel();
    };
  }, []);

  if (!fictionalSigningEnabled) return null;
  const notice = !status ? null : status.copyId ? labels.completed
    : status.signed ? status.actions.length === 1 ? labels.waitingSpouse : labels.waitingStaff
    : canSign ? staff ? labels.staffReady : labels.clientReady
    : staff ? labels.waitingClients : common.practice.notReady;
  const Heading = staff ? 'h3' : 'h2';
  const titles = { pdf: labels.form, audit: labels.audit, return: common.practice.viewReturn, form: common.practice.viewForm };
  const pageTitle = preview ? titles[preview.kind] : '';
  const originals = props.audience === 'client' && status && <div className='identity-actions'>
    {(['return', 'form'] as const).map(kind => <Button key={kind} variant='secondary' aria-haspopup='dialog'
      className='max-w-full whitespace-normal' disabled={busy !== null || props.pending}
      onClick={event => void run(kind, event.currentTarget)}>{titles[kind]}</Button>)}
  </div>;
  const original = preview?.kind === 'return' || preview?.kind === 'form';
  const review = original && props.audience === 'client' && !status?.signed ? props.review : null;
  const next = preview?.kind === 'return' ? 'form' : 'return';
  const showText = original && textMode;
  const pageLabel = preview?.count ? sizes.page.replace('{page}', String(preview.page)).replace('{count}', String(preview.count)) : '';
  const canTurn = original && !question && !!preview?.loaded && busy === null && !fileError;
  const hasNext = !!preview?.count && preview.page < preview.count;
  function turnPage(step: 1 | -1) {
    if (!preview || !canTurn || (step === 1 ? !hasNext : preview.page === 1)) return;
    void run(preview.kind, preview.opener, preview.page + step);
  }
  const viewer = preview && <Dialog open onOpenChange={open => { if (!open) closePreview(); }}>
    <DialogContent lang={locale} returnFocus={{ opener: preview.opener, fallbackRef: headingRef }}
      onKeyDown={event => {
        if (!canTurn || actualSize || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
          || !window.getSelection()?.isCollapsed || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        turnPage(event.key === 'ArrowRight' ? 1 : -1);
      }}
      className='grid h-dvh w-screen grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] gap-3 bg-background p-3 text-foreground shadow-lg sm:h-[min(66rem,calc(100dvh_-_2rem))] sm:w-[min(52rem,calc(100%_-_2rem))] sm:rounded-xl sm:p-4'>
      <div className='flex items-center justify-between gap-2'>
        <div>
          <DialogTitle className='text-lg font-semibold leading-tight'>{pageTitle}</DialogTitle>
          {original && <p className='text-sm tabular-nums' role='status' aria-atomic='true'>{pageLabel}
            {preview.questionSaved && ' · ' + ask.sent}</p>}
        </div>
        <DialogDescription className='sr-only'>{labels.scope}</DialogDescription>
        <Button variant='secondary' size='icon' aria-label={labels.close} title={labels.close} onClick={closePreview}>
          <X aria-hidden='true' className='size-5' />
        </Button>
      </div>
      <div ref={pageRegion} id={pageId} role='region' aria-label={[pageTitle, pageLabel].filter(Boolean).join(', ')}
        tabIndex={actualSize || original ? 0 : undefined} aria-busy={!preview.loaded && !fileError}
        className={`min-h-0 overflow-auto overscroll-contain rounded-lg border border-border focus-visible:outline-2 focus-visible:outline-ring ${showText
          ? 'bg-background' : actualSize ? 'bg-muted' : 'flex items-center justify-center bg-muted'}`}>
        {preview.text && <div lang='en' className={showText
          ? 'mx-auto max-w-prose whitespace-pre-wrap p-4 text-base leading-relaxed select-text [overflow-wrap:anywhere] sm:p-6' : 'sr-only'}>
          {preview.text.split(/\n+/).map((line, index) => <p key={index} className='mb-3 last:mb-0'>{line}</p>)}
        </div>}
        {/* The URL is a private, short-lived PNG of this exact practice PDF. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {preview.url ? <img src={preview.url} alt={original ? '' : pageTitle} onLoad={() => {
          if (document.hidden || preview.url !== url.current || !props.isCurrent()) return;
          setPreview({ ...preview, loaded: true });
          if (original) {
            pageRegion.current?.scrollTo(0, 0);
            pageRegion.current?.focus({ preventScroll: true });
          }
          if (review && preview.page === preview.count
            && !(preview.kind === 'return' ? review.returnOpened : review.formOpened)) {
            void run(preview.kind, undefined, 'displayed');
          }
        }} onError={() => {
          if (document.hidden || preview.url !== url.current || !props.isCurrent()) return;
          URL.revokeObjectURL(preview.url);
          url.current = null;
          setActualSize(false);
          setPreview({ ...preview, url: undefined, text: undefined, loaded: false });
          setFileError(true);
        }} className={showText ? 'hidden' : actualSize ? 'mx-auto block h-auto w-auto max-w-none' : 'block h-auto w-auto max-h-full max-w-full object-contain'} />
          : !fileError && <p role='status'>{labels.opening}</p>}
      </div>
      <div className={original ? 'grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center'
        : 'flex flex-wrap items-center justify-between gap-2'}>
        {fileError && <p className='col-span-full w-full' role='alert'>{original ? common.practice.pageError : labels.fileError}</p>}
        {original && <Button variant='secondary' aria-controls={pageId} disabled={!preview.loaded}
          onClick={() => { setActualSize(false); setTextMode(value => !value); pageRegion.current?.scrollTo(0, 0); }}>
          {showText ? common.practice.showImage : common.practice.showText}
        </Button>}
        {!showText && <Button variant='secondary' className='max-sm:w-full' aria-controls={pageId} disabled={!preview.url}
          onClick={() => setActualSize(value => !value)}>{actualSize ? sizes.fitPage : sizes.actualSize}</Button>}
        <Button className={original && !showText ? 'col-span-full' : 'max-sm:w-full'} variant={original ? 'secondary' : 'primary'}
          disabled={busy !== null || (!!preview.url && !preview.loaded)}
          onClick={() => void run(preview.kind)}>
          {original ? common.practice.download : preview.kind === 'pdf' ? labels.downloadForm : labels.downloadAudit}
        </Button>
        {original && props.audience === 'client' && !fileError && <Button type='button' variant='secondary'
          className='col-span-full' aria-haspopup='dialog' disabled={!canTurn || props.pending}
          onClick={event => {
            if (document.hidden || !props.isCurrent()) return;
            setPreview({ ...preview, questionSaved: false });
            setQuestion({ opener: event.currentTarget, body: '', clientRequestId: crypto.randomUUID() });
          }}>{ask.ask}</Button>}
        {original && <div className='col-span-full flex min-w-0 items-center gap-2 empty:hidden sm:ms-auto'>
          {preview.page > 1 && <Button variant='secondary' size='icon' aria-controls={pageId} aria-label={sizes.previous}
            title={sizes.previous} disabled={!canTurn} onClick={() => turnPage(-1)}><ChevronLeft aria-hidden='true' /></Button>}
          {fileError ? <Button className='grow' disabled={busy !== null}
            onClick={() => void run(preview.kind, preview.opener, preview.page)}>{common.retry}</Button>
          : hasNext ? <Button className='grow' aria-controls={pageId} disabled={!canTurn} onClick={() => turnPage(1)}>
            {sizes.next}<ChevronRight aria-hidden='true' />
          </Button>
          : review && props.audience === 'client' && preview.count && <Button className='min-w-0 grow'
            disabled={busy !== null || !preview.loaded || props.pending || !(preview.kind === 'return' ? review.returnOpened : review.formOpened)} onClick={() => {
              if (!props.isCurrent() || document.hidden) return;
              if (!review.returnOpened || !review.formOpened) return void run(next, preview.opener);
              closePreview();
              void props.onReviewed();
            }}>{review.returnOpened && review.formOpened ? common.practice.reviewed : titles[next]}</Button>}
        </div>}
      </div>
      {question && original && props.audience === 'client' && <Dialog open onOpenChange={open => {
        if (!open && !question.pending) void run(preview.kind, undefined, 'back');
      }}>
        <DialogContent lang={locale} overlayClassName='z-[72]!' returnFocus={{ opener: question.opener, fallbackRef: pageRegion }}
          className='z-[73]! grid max-h-[calc(100dvh_-_2rem)] w-[min(30rem,calc(100%_-_2rem))] gap-3 overflow-y-auto rounded-xl bg-background p-4 text-foreground shadow-lg'>
          <DialogTitle className='text-lg font-semibold'>{ask.ask}</DialogTitle>
          <DialogDescription>{ask.context.replace('{year}', String(props.taxYear)).replace('{form}', preview.kind === 'return' ? ask.return : ask.form)
            .replace('{version}', String(props.returnRevision)).replace('{page}', String(preview.page))}</DialogDescription>
          <form className='grid min-w-0 gap-3' onSubmit={event => {
            event.preventDefault();
            if (!question.pending) void run(preview.kind, undefined, 'send');
          }}>
            <label htmlFor={questionId}>{ask.question}</label>
            <textarea id={questionId} required autoComplete='off' rows={4} maxLength={practicePageQuestionLimit}
              aria-describedby={audienceId} readOnly={!!question.pending || question.retry} value={question.body}
              onChange={event => setQuestion({ ...question, body: event.currentTarget.value })}
              className='w-full resize-y rounded-md border border-border bg-background p-3 text-base focus-visible:outline-2 focus-visible:outline-ring' />
            <div id={audienceId} className='grid gap-2 text-sm'>
              <p>{ask.scope}</p><p>{ask.audience}</p>
            </div>
            {question.error && <p role='alert'>{ask[question.error]}</p>}
            <div className='flex flex-wrap gap-2'>
              <Button type='submit' disabled={!!question.pending || !question.body.trim()}>
                {question.pending === 'send' ? ask.sending : question.retry ? common.retry : ask.send}
              </Button>
              <Button type='button' variant='secondary' disabled={!!question.pending}
                onClick={() => void run(preview.kind, undefined, 'back')}>
                {question.pending === 'back' ? ask.checking : ask.cancel}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>}
    </DialogContent>
  </Dialog>;
  if (status && props.audience === 'client' && !status.signed && !props.passed) {
    return <>{props.children(originals)}{viewer}</>;
  }
  return <section className={staff ? 'workspace-work-section grid min-w-0 gap-3' : 'client-identity'}
    data-practice-signing aria-labelledby={heading} aria-busy={busy !== null}>
    <Heading ref={headingRef} tabIndex={-1} id={heading}>{labels.title}</Heading>
    <p id={note} className={staff ? 'workspace-muted' : 'identity-note'}>{labels.scope}</p>
    <div role='status' aria-live='polite' aria-atomic='true'>
      {busy ? <p>{busy === 'read' ? labels.loading : busy === 'sign' ? labels.saving : labels.opening}</p>
        : notice && <p>{notice}</p>}
    </div>
    {error && <p role='alert' className={staff ? 'workspace-error' : 'identity-error'}>
      {error === 'forbidden' ? common.practice.forbidden : labels[error]}
    </p>}
    {!status && error && props.audience === 'client' && props.approvedCopyFallback}
    {status && <>
      {status.actions.length > 0 && <dl className='my-3 grid gap-1 text-sm'>
        {status.actions.map(action => <div className='flex flex-wrap justify-between gap-x-3' key={action.role}>
          <dt>{labels[action.role]}</dt><dd><Timestamp value={action.at} locale={locale} /></dd>
        </div>)}
      </dl>}
      {canSign && <form className='mt-3 grid gap-3' onSubmit={event => {
        event.preventDefault();
        void run('sign');
      }}>
        <label className='flex min-h-11 cursor-pointer items-center gap-3'>
          <input className='size-5 shrink-0 accent-primary' type='checkbox' required aria-describedby={note}
            disabled={busy !== null} checked={accepted} onChange={event => setAccepted(event.target.checked)} />
          <span>{staff ? labels.staffConsent : labels.clientConsent}</span>
        </label>
        <Button className='max-w-full justify-self-start' type='submit' disabled={!accepted || busy !== null}>
          {staff ? labels.staffSign : labels.clientSign}
        </Button>
      </form>}
      {status.copyId && <div className='mt-3 flex flex-wrap gap-2'>
        <Button disabled={busy !== null} aria-haspopup='dialog' onClick={event => void run('pdf', event.currentTarget)}>{labels.form}</Button>
        <Button variant='secondary' disabled={busy !== null} aria-haspopup='dialog'
          onClick={event => void run('audit', event.currentTarget)}>{labels.audit}</Button>
      </div>}
      {viewer}
      {originals}
    </>}
    {error !== 'forbidden' && !status?.copyId && <div className='mt-3'>
      <Button variant='secondary' disabled={busy !== null} onClick={() => void run('read')}>{common.refresh}</Button>
    </div>}
  </section>;
}
