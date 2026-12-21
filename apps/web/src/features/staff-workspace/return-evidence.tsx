'use client';

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type Ref } from 'react';
import { z } from 'zod';
import { Button } from '@/components/controls/button';
import { NativeSelect } from '@/components/controls/native-select';
import { Timestamp } from '@/components/formatting/timestamp';
import { residenceStates } from '@/features/client-account/residence-states';
import { useWorkspace } from './context';
import { createWorkspaceClient, WorkspaceRequestError } from './http-client';
import type { WorkspaceLabels } from './labels';

type Locale = 'en' | 'sw';
type Copy = WorkspaceLabels['returnEvidence'];
type Approval = Readonly<{ taxFilingCaseId: string; returnVersionId: string; reviewRevision: number;
  expectedViewerUserId: string; expectedViewerSessionId: string }>;
type FilingEntrySelection = Pick<Approval, 'taxFilingCaseId' | 'expectedViewerUserId' | 'expectedViewerSessionId'>
  & Readonly<{ submissionId: string }>;
type FilingSelection = Approval & Readonly<{ jurisdiction: string }>;

const uuid = z.uuid();
const approvalRevision = z.number().int().positive();
const evidenceRevision = z.number().int().nonnegative();
const jurisdictionCode = z.string().regex(/^(federal|[A-Z]{2})$/);
const lane = z.enum(['office', 'rehearsal']);
const action = z.enum(['confirm-check', 'record-transmission', 'record-acknowledgment']);
const outcome = z.enum(['NOT_TRANSMITTED', 'TRANSMISSION_UNCONFIRMED', 'SUBMITTED', 'ACCEPTED', 'REJECTED_RETRYABLE', 'REJECTED_FINAL']);
const viewer = z.strictObject({ userId: z.string().min(1).max(256), sessionId: z.string().min(1).max(256) });
const approvalBinding = { returnVersionId: uuid, reviewRevision: approvalRevision };
const filingEntry = z.strictObject({ ...approvalBinding, viewer, taxFilingCaseId: uuid, submissionId: uuid,
  jurisdictions: z.array(jurisdictionCode).min(1).max(60) });
const offer = z.strictObject({ ...approvalBinding, action, outcome: outcome.nullable(), evidenceId: uuid,
  expectedGrantId: uuid, attemptId: uuid.nullable(), previousAttemptId: uuid.nullable() });
const filingReceipt = z.strictObject({ ...approvalBinding, action, outcome: outcome.nullable(), evidenceId: uuid,
  taxFilingCaseId: uuid, jurisdiction: jurisdictionCode, lane, revision: approvalRevision, requestId: uuid,
  eventId: uuid, packageEvidenceId: uuid, attemptId: uuid.nullable(), attemptNumber: approvalRevision.nullable(),
  previousAttemptId: uuid.nullable(), recordedAt: z.iso.datetime() });
const filingResponse = z.strictObject({ ...approvalBinding, viewer, taxFilingCaseId: uuid, jurisdiction: jurisdictionCode, lane,
  revision: evidenceRevision, grants: z.array(z.strictObject({ id: uuid, scope: z.enum(['check', 'release', 'reconcile']) })).max(3),
  history: z.array(filingReceipt).max(50), offers: z.array(offer).max(50) });
const feeResponse = z.strictObject({ ...approvalBinding, viewer, taxFilingCaseId: uuid, lane,
  invoice: z.strictObject({ amountCents: z.number().int().nonnegative(), currency: z.literal('USD'),
    status: z.enum(['issued', 'pending', 'settled', 'failed', 'cancelled', 'refunded', 'returned']), issuedAt: z.iso.datetime() }).nullable() });
const feeAction = z.enum(['record-invoice', 'record-settlement']);
const feeMoney = { amountCents: z.number().int().positive(), currency: z.literal('USD') };
const feeBinding = { ...approvalBinding, viewer, taxFilingCaseId: uuid, lane: z.literal('office') };
const feeOffer = z.strictObject({ action: feeAction, evidenceId: uuid, expectedGrantId: uuid, ...feeMoney });
const feeOffersResponse = z.strictObject({ ...feeBinding, offers: z.array(feeOffer).max(1) });
const feeReceipt = z.strictObject({ ...feeBinding, requestId: uuid, action: feeAction, evidenceId: uuid, ...feeMoney });
type Filing = z.output<typeof filingResponse>;
type Fee = z.output<typeof feeResponse>;
type Offer = z.output<typeof offer>;
type FeeOffer = z.output<typeof feeOffer>;
type FeeOffers = z.output<typeof feeOffersResponse>;
type FiledEvidence = z.output<typeof filingReceipt>;
type Target = { kind: 'filing'; jurisdiction: string } | { kind: 'fee' };
type FeeResult = { kind: 'fee'; data: Fee; offers?: FeeOffers };
type Result = { kind: 'filing'; data: Filing } | FeeResult;
type Pending = Readonly<{ filing: Filing; offer: Offer; requestId: string }>;
type FeePending = Readonly<{ feeOffers: FeeOffers; offer: FeeOffer; requestId: string }>;
type PendingWrite = Pending | FeePending;

const scopes = {
  'confirm-check': ['check', 'release'], 'record-transmission': ['release'], 'record-acknowledgment': ['reconcile'],
} as const;
const stateNames = new Map<string, string>(residenceStates);

function unavailable(): never { throw new WorkspaceRequestError('REVIEWED_RETURN_UNAVAILABLE', 502); }

function matchesApproval(data: Pick<Filing, 'taxFilingCaseId' | 'returnVersionId' | 'reviewRevision'>, approval: Approval) {
  return data.taxFilingCaseId === approval.taxFilingCaseId && data.returnVersionId === approval.returnVersionId
    && data.reviewRevision === approval.reviewRevision;
}

function matchesViewer(data: Pick<Filing, 'viewer'>, approval: Pick<Approval, 'expectedViewerUserId' | 'expectedViewerSessionId'>) {
  return data.viewer.userId === approval.expectedViewerUserId && data.viewer.sessionId === approval.expectedViewerSessionId;
}

function sameLedger(row: FiledEvidence, filing: Filing) {
  return row.taxFilingCaseId === filing.taxFilingCaseId && row.jurisdiction === filing.jurisdiction && row.lane === filing.lane;
}

function admittedOffer(item: Offer, filing: Filing) {
  if (!filing.grants.some(grant => grant.id === item.expectedGrantId && scopes[item.action].some(scope => scope === grant.scope))) return false;
  const currentApproval = item.returnVersionId === filing.returnVersionId && item.reviewRevision === filing.reviewRevision;
  if (!currentApproval && (!item.attemptId || item.reviewRevision >= filing.reviewRevision)) return false;
  if (item.action === 'record-acknowledgment') {
    return item.attemptId !== null && item.previousAttemptId === null
      && (item.outcome === 'ACCEPTED' || item.outcome === 'REJECTED_RETRYABLE' || item.outcome === 'REJECTED_FINAL');
  }
  if (item.action === 'confirm-check') return item.outcome === null && item.attemptId === null && item.previousAttemptId === null;
  return (!item.attemptId || item.previousAttemptId === null && item.outcome !== 'TRANSMISSION_UNCONFIRMED')
    && (item.outcome === 'NOT_TRANSMITTED' || item.outcome === 'TRANSMISSION_UNCONFIRMED' || item.outcome === 'SUBMITTED');
}

function feeOfferMatchesView(fee: Fee, offers: FeeOffers) {
  if (fee.lane !== offers.lane || fee.taxFilingCaseId !== offers.taxFilingCaseId
    || fee.returnVersionId !== offers.returnVersionId || fee.reviewRevision !== offers.reviewRevision
    || fee.viewer.userId !== offers.viewer.userId || fee.viewer.sessionId !== offers.viewer.sessionId) return false;
  const item = offers.offers[0];
  if (!item) return true;
  if (item.action === 'record-invoice') return fee.invoice === null;
  return fee.invoice?.status === 'issued' && fee.invoice.amountCents === item.amountCents && fee.invoice.currency === item.currency;
}

export function createStaffReturnEvidenceClient() {
  const client = createWorkspaceClient('/api/tax-filing-cases/reviewed-return');
  return {
    async readFilingEntry(selection: FilingEntrySelection, signal: AbortSignal, locale: Locale) {
      const parsed = filingEntry.safeParse(await client.request<unknown>('manualFilingStaffEntry', selection, signal, locale));
      if (!parsed.success) return unavailable();
      const entry = parsed.data;
      if (!matchesViewer(entry, selection) || entry.taxFilingCaseId !== selection.taxFilingCaseId || entry.submissionId !== selection.submissionId
        || new Set(entry.jurisdictions).size !== entry.jurisdictions.length) return unavailable();
      return entry;
    },
    async readFiling(selection: FilingSelection, signal: AbortSignal, locale: Locale) {
      const parsed = filingResponse.safeParse(await client.request<unknown>('manualFilingStaffRead', selection, signal, locale));
      if (!parsed.success) return unavailable();
      const filing = parsed.data;
      if (!matchesApproval(filing, selection) || !matchesViewer(filing, selection) || filing.jurisdiction !== selection.jurisdiction
        || filing.history.some(row => !sameLedger(row, filing) || row.revision > filing.revision)
        || filing.offers.some(item => !admittedOffer(item, filing))) return unavailable();
      return filing;
    },
    async readFee(approval: Approval, signal: AbortSignal, locale: Locale) {
      const parsed = feeResponse.safeParse(await client.request<unknown>('preparationFeeStaffRead', approval, signal, locale));
      if (!parsed.success || !matchesApproval(parsed.data, approval) || !matchesViewer(parsed.data, approval)) return unavailable();
      return parsed.data;
    },
    async readFeeOffers(approval: Approval, signal: AbortSignal, locale: Locale) {
      const parsed = feeOffersResponse.safeParse(await client.request<unknown>('preparationFeeStaffOffers', approval, signal, locale));
      if (!parsed.success || !matchesApproval(parsed.data, approval) || !matchesViewer(parsed.data, approval)) return unavailable();
      return parsed.data;
    },
    async recordFee(approval: Approval, pending: FeePending, signal: AbortSignal, locale: Locale) {
      const { feeOffers, offer: selected, requestId } = pending;
      if (!feeOffersResponse.safeParse(feeOffers).success || !matchesApproval(feeOffers, approval) || !matchesViewer(feeOffers, approval)
        || !feeOffers.offers.includes(selected) || !uuid.safeParse(requestId).success) return unavailable();
      const { action, evidenceId, expectedGrantId } = selected;
      const parsed = feeReceipt.safeParse(await client.request<unknown>('preparationFeeStaffWrite', {
        ...approval, requestId, action, evidenceId, expectedGrantId,
      }, signal, locale));
      if (!parsed.success || !matchesApproval(parsed.data, approval) || !matchesViewer(parsed.data, approval)
        || parsed.data.requestId !== requestId || parsed.data.action !== action || parsed.data.evidenceId !== evidenceId
        || parsed.data.amountCents !== selected.amountCents || parsed.data.currency !== selected.currency) return unavailable();
      return parsed.data;
    },
    async record(approval: Approval, pending: Pending, signal: AbortSignal, locale: Locale) {
      const { filing, offer: selected, requestId } = pending;
      if (!matchesApproval(filing, approval) || !matchesViewer(filing, approval) || !filing.offers.includes(selected)
        || !admittedOffer(selected, filing)) return unavailable();
      const { taxFilingCaseId, expectedViewerUserId, expectedViewerSessionId } = approval;
      const { action, evidenceId, expectedGrantId, attemptId, previousAttemptId } = selected;
      const request = { taxFilingCaseId, expectedViewerUserId, expectedViewerSessionId, jurisdiction: filing.jurisdiction,
        expectedRevision: filing.revision, requestId, action, evidenceId, expectedGrantId, attemptId, previousAttemptId };
      const parsed = filingReceipt.safeParse(await client.request<unknown>('manualFilingStaffWrite', request, signal, locale));
      if (!parsed.success) return unavailable();
      const receipt = parsed.data;
      if (!sameLedger(receipt, filing) || receipt.requestId !== requestId || receipt.revision !== filing.revision + 1
        || receipt.action !== action || receipt.evidenceId !== evidenceId || receipt.outcome !== selected.outcome
        || receipt.returnVersionId !== selected.returnVersionId || receipt.reviewRevision !== selected.reviewRevision
        || (attemptId ? receipt.attemptId !== attemptId : receipt.previousAttemptId !== previousAttemptId
          || (action === 'confirm-check' ? receipt.attemptId !== null : receipt.attemptId === null))) return unavailable();
      return receipt;
    },
  };
}

const client = createStaffReturnEvidenceClient();

type FilingEntryContent = (panel: ReactNode, filingAdmitted: boolean) => ReactNode;

export function WorkspaceManualFilingEntry({ caseId, submissionId, children = panel => panel }: {
  caseId: string; submissionId: string; children?: FilingEntryContent;
}) {
  const { controller, state, locale } = useWorkspace();
  const admission = state.admission;
  if (!admission?.sessionPolicy.signInId) return children(null, false);
  const { viewer: { userId, sessionId }, membership: { revision }, sessionPolicy: { signInId } } = admission;
  const { epoch } = state;
  const isCurrent = () => {
    const current = controller.getSnapshot();
    return current.phase === 'active' && current.reauthenticationKey === null && current.epoch === epoch
      && current.admission?.viewer.userId === userId && current.admission.viewer.sessionId === sessionId
      && current.admission.membership.revision === revision && current.admission.sessionPolicy.signInId === signInId;
  };
  return isCurrent() ? <ManualFilingDisclosure key={JSON.stringify([caseId, submissionId, userId, sessionId, revision, signInId, epoch, locale])}
    selection={{ taxFilingCaseId: caseId, submissionId, expectedViewerUserId: userId, expectedViewerSessionId: sessionId }}
    isCurrent={isCurrent}>{children}</ManualFilingDisclosure> : children(null, false);
}

function ManualFilingDisclosure({ selection, isCurrent, children }: {
  selection: FilingEntrySelection; isCurrent: () => boolean; children: FilingEntryContent;
}) {
  const { controller, labels, locale } = useWorkspace();
  const copy = labels.returnEvidence;
  const [entry, setEntry] = useState<z.output<typeof filingEntry> | null>(null);
  const [status, setStatus] = useState<'loading' | 'denied' | 'changed' | 'unavailable' | null>(null);
  const active = useRef<AbortController | null>(null);
  const section = useRef<HTMLDivElement>(null);
  const jurisdictionControl = useRef<HTMLSelectElement>(null);

  useEffect(() => {
    function conceal() {
      if (!document.hidden) return;
      active.current?.abort();
      active.current = null;
      setEntry(null);
      setStatus(null);
    }
    document.addEventListener('visibilitychange', conceal);
    return () => { active.current?.abort(); document.removeEventListener('visibilitychange', conceal); };
  }, []);

  useEffect(() => {
    if (entry && document.activeElement === section.current) jurisdictionControl.current?.focus();
  }, [entry]);

  async function open() {
    if (active.current || document.hidden || !isCurrent()) return;
    const abort = new AbortController();
    active.current = abort;
    const admitted = () => !abort.signal.aborted && !document.hidden && isCurrent();
    section.current?.focus();
    setStatus('loading');
    try {
      const opened = await client.readFilingEntry(selection, abort.signal, locale);
      if (admitted()) { setEntry(opened); setStatus(null); }
    } catch (error) {
      if (!admitted()) return;
      if (error instanceof WorkspaceRequestError && error.status === 401) {
        setStatus('denied');
        void controller.recheckSession();
      } else if (error instanceof WorkspaceRequestError && (error.status === 403 || error.status === 404)) setStatus('denied');
      else setStatus(error instanceof WorkspaceRequestError && error.status === 409 ? 'changed' : 'unavailable');
    } finally { if (active.current === abort) active.current = null; }
  }

  if (status === 'denied') return children(null, false);
  const panel = <div ref={section} tabIndex={-1} className='grid gap-2' aria-busy={status === 'loading'}>
    {entry ? <StaffReturnEvidence approval={{ taxFilingCaseId: selection.taxFilingCaseId,
      expectedViewerUserId: selection.expectedViewerUserId, expectedViewerSessionId: selection.expectedViewerSessionId,
      returnVersionId: entry.returnVersionId, reviewRevision: entry.reviewRevision }} jurisdictions={entry.jurisdictions} feeAvailable={false}
      isCurrent={isCurrent} jurisdictionRef={jurisdictionControl}
      onApprovalChanged={() => { setEntry(null); setStatus('changed'); }} /> : <>
      <div><Button type='button' variant='secondary' disabled={status === 'loading'} onClick={() => void open()}>{copy.filing}</Button></div>
      {status && <p role={status === 'loading' ? 'status' : 'alert'}>
        {status === 'loading' ? labels.common.loading : copy.feedback[status]}</p>}
    </>}
  </div>;
  return children(panel, entry !== null);
}

export function StaffReturnEvidence({ approval, jurisdictions, feeAvailable, isCurrent, jurisdictionRef, onApprovalChanged }: {
  approval: Approval; jurisdictions: readonly string[]; feeAvailable: boolean; isCurrent: () => boolean;
  jurisdictionRef?: Ref<HTMLSelectElement>; onApprovalChanged?: () => void;
}) {
  const { labels, locale, controller } = useWorkspace();
  const copy = labels.returnEvidence;
  const id = useId();
  const [jurisdiction, setJurisdiction] = useState(jurisdictions[0] ?? '');
  const [result, setResult] = useState<Result | null>(null);
  const [excluded, setExcluded] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<'loading' | 'saving' | 'saved' | 'uncertain' | 'changed' | 'unavailable' | null>(null);
  const active = useRef<AbortController | null>(null);
  const queued = useRef<PendingWrite | null>(null);
  const filingAllowed = jurisdictions.includes(jurisdiction) && !excluded.includes(jurisdiction);
  const feeAllowed = feeAvailable && !excluded.includes('fee');
  const busy = feedback === 'loading' || feedback === 'saving';
  const uncertain = feedback === 'uncertain';

  useEffect(() => {
    function conceal() {
      if (!document.hidden) return;
      active.current?.abort();
      active.current = null;
      setResult(null);
      setFeedback(queued.current ? 'uncertain' : null);
    }
    document.addEventListener('visibilitychange', conceal);
    return () => { active.current?.abort(); document.removeEventListener('visibilitychange', conceal); };
  }, []);

  function admitted() { return !document.hidden && isCurrent(); }

  function handleFailure(target: Target, error: unknown, writing: boolean) {
    setResult(null);
    if (error instanceof WorkspaceRequestError && (error.status === 403 || error.status === 404)) {
      queued.current = null;
      setExcluded(previous => [...previous, target.kind === 'fee' ? 'fee' : target.jurisdiction]);
      setFeedback(null);
    } else if (error instanceof WorkspaceRequestError && error.status === 401) {
      queued.current = null;
      setFeedback(null);
      void controller.recheckSession();
    } else if (error instanceof WorkspaceRequestError && (error.status === 400 || error.status === 409)) {
      queued.current = null;
      setFeedback('changed');
      if (error.status === 409) onApprovalChanged?.();
    } else setFeedback(writing ? 'uncertain' : 'unavailable');
  }

  async function loadFee(signal: AbortSignal): Promise<FeeResult> {
    const data = await client.readFee(approval, signal, locale);
    if (data.lane !== 'office') return { kind: 'fee', data };
    signal.throwIfAborted();
    if (!admitted()) return unavailable();
    const offers = await client.readFeeOffers(approval, signal, locale);
    if (!feeOfferMatchesView(data, offers)) return unavailable();
    return { kind: 'fee', data, offers };
  }

  async function read(target: Target) {
    if (active.current || queued.current || !admitted()) return;
    const run = new AbortController();
    active.current = run;
    setResult(null);
    setFeedback('loading');
    try {
      const loaded = target.kind === 'fee'
        ? await loadFee(run.signal)
        : { kind: 'filing' as const, data: await client.readFiling({ ...approval, jurisdiction: target.jurisdiction }, run.signal, locale) };
      if (!run.signal.aborted && admitted()) { setResult(loaded); setFeedback(null); }
    } catch (error) {
      if (!run.signal.aborted && admitted()) handleFailure(target, error, false);
    } finally { if (active.current === run) active.current = null; }
  }

  async function record(pending: PendingWrite) {
    if (active.current || !admitted() || queued.current && queued.current !== pending) return;
    queued.current = pending;
    const run = new AbortController();
    active.current = run;
    setFeedback('saving');
    const target: Target = 'filing' in pending ? { kind: 'filing', jurisdiction: pending.filing.jurisdiction } : { kind: 'fee' };
    try {
      let fresh: Result;
      if ('filing' in pending) {
        const receipt = await client.record(approval, pending, run.signal, locale);
        if (run.signal.aborted || !admitted()) return;
        const updated = await client.readFiling({ ...approval, jurisdiction: pending.filing.jurisdiction }, run.signal, locale);
        if (run.signal.aborted || !admitted()) return;
        if (updated.lane !== receipt.lane || !updated.history.some(row => row.eventId === receipt.eventId
          && row.revision === receipt.revision && row.requestId === receipt.requestId && row.evidenceId === receipt.evidenceId
          && row.returnVersionId === receipt.returnVersionId && row.reviewRevision === receipt.reviewRevision
          && row.action === receipt.action && row.outcome === receipt.outcome && row.attemptId === receipt.attemptId
          && row.attemptNumber === receipt.attemptNumber && row.previousAttemptId === receipt.previousAttemptId
          && row.packageEvidenceId === receipt.packageEvidenceId && row.recordedAt === receipt.recordedAt)) unavailable();
        fresh = { kind: 'filing', data: updated };
      } else {
        const receipt = await client.recordFee(approval, pending, run.signal, locale);
        if (run.signal.aborted || !admitted()) return;
        fresh = await loadFee(run.signal);
        if (run.signal.aborted || !admitted()) return;
        const { invoice } = fresh.data;
        if (fresh.data.lane !== receipt.lane || !invoice || invoice.amountCents !== receipt.amountCents
          || invoice.currency !== receipt.currency || receipt.action === 'record-settlement'
            && !['settled', 'refunded', 'returned'].includes(invoice.status)) unavailable();
      }
      if (run.signal.aborted || !admitted()) return;
      queued.current = null;
      setResult(fresh);
      setFeedback('saved');
    } catch (error) {
      if (!run.signal.aborted && admitted()) handleFailure(target, error, true);
    } finally { if (active.current === run) active.current = null; }
  }

  const filingAvailable = jurisdictions.some(code => !excluded.includes(code));
  if (!filingAvailable && !feeAllowed) return null;
  const combined = jurisdictions.length > 0 && feeAvailable;
  return <section className='grid gap-3' aria-labelledby={combined ? id : undefined}
    aria-label={combined ? undefined : feeAvailable ? copy.fee : copy.filing} aria-busy={busy}>
    {combined && <h3 id={id} className='font-semibold'>{copy.title}</h3>}
    <div className='flex flex-wrap items-end gap-2'>
      {filingAvailable && <div className='workspace-field'>
        <label htmlFor={`${id}-jurisdiction`}>{copy.jurisdiction}</label>
        <NativeSelect ref={jurisdictionRef} id={`${id}-jurisdiction`} value={jurisdiction} disabled={busy || uncertain} onChange={event => {
          setJurisdiction(event.currentTarget.value);
          setResult(null);
          setFeedback(null);
        }}>
          {jurisdictions.map(code => <option key={code} value={code} disabled={excluded.includes(code)}>
            {code === 'federal' ? labels.preparedReturn.federal : stateNames.get(code) ?? code}
          </option>)}
        </NativeSelect>
      </div>}
      {filingAvailable && filingAllowed && <Button type='button' variant='secondary' disabled={busy || uncertain}
        onClick={() => void read({ kind: 'filing', jurisdiction })}>{copy.filing}</Button>}
      {feeAllowed && <Button type='button' variant='secondary' disabled={busy || uncertain}
        onClick={() => void read({ kind: 'fee' })}>{copy.fee}</Button>}
    </div>
    {feedback && <p role={feedback === 'changed' || feedback === 'unavailable' || uncertain ? 'alert' : 'status'}>
      {feedback === 'loading' ? labels.common.loading : copy.feedback[feedback]}</p>}
    {uncertain && <div><Button type='button' variant='secondary' onClick={() => { if (queued.current) void record(queued.current); }}>
      {labels.preparedReturn.retry}</Button></div>}
    {result && <StaffReturnEvidenceView key={result.kind === 'fee' ? 'fee' : `${result.data.jurisdiction}:${result.data.revision}`}
      result={result} locale={locale} copy={copy} disabled={busy || uncertain}
      onRecord={selected => { if (result.kind === 'filing') void record({ filing: result.data, offer: selected, requestId: crypto.randomUUID() }); }}
      onRecordFee={selected => {
        if (result.kind === 'fee' && result.offers) void record({ feeOffers: result.offers, offer: selected, requestId: crypto.randomUUID() });
      }} />}
  </section>;
}

export function StaffReturnEvidenceView({ result, locale, copy, disabled, onRecord, onRecordFee }: {
  result: Result; locale: Locale; copy: Copy; disabled: boolean; onRecord: (offer: Offer) => void;
  onRecordFee?: (offer: FeeOffer) => void;
}) {
  const id = useId();
  const [selection, setSelection] = useState('');
  const rehearsal = result.data.lane === 'rehearsal';
  const filingOutcomes = rehearsal ? copy.practiceOutcomes : copy.filingOutcomes;
  const offeredFee = result.kind === 'fee' && result.offers && feeOfferMatchesView(result.data, result.offers)
    && onRecordFee ? result.offers.offers[0] : undefined;
  function formatFee(amountCents: number) {
    return new Intl.NumberFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', { style: 'currency', currency: 'USD' }).format(amountCents / 100);
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || result.kind !== 'filing' || selection === '') return;
    const selected = result.data.offers[Number(selection)];
    if (selected) onRecord(selected);
  }
  return <div className='grid min-w-0 gap-2' data-staff-return-evidence-view={result.kind}>
    {rehearsal && <p className='text-sm font-semibold'>{copy.practice}</p>}
    {result.kind === 'fee' ? <>
      {result.data.invoice ? <div className='grid gap-1'>
        <p>{(rehearsal ? copy.practiceInvoiceStatuses : copy.invoiceStatuses)[result.data.invoice.status]}</p>
        <p>{formatFee(result.data.invoice.amountCents)}</p>
        <Timestamp value={result.data.invoice.issuedAt} locale={locale} />
      </div> : offeredFee ? <p>{formatFee(offeredFee.amountCents)}</p> : <p>{copy.noInvoice}</p>}
      {offeredFee && onRecordFee ? <>
        {offeredFee.action === 'record-settlement' && <p className='text-sm'>{copy.feeSettlementCleared}</p>}
        <div><Button type='button' data-staff-fee-action={offeredFee.action} disabled={disabled} onClick={() => onRecordFee(offeredFee)}>
          {copy.feeActions[offeredFee.action]}</Button></div>
      </> : result.offers && <p>{copy.noFeeAction}</p>}
    </> : <>
      {result.data.history.length > 0 && <ol className='grid gap-2'>
        {result.data.history.map(row => <li key={row.eventId} className='border-b border-[var(--workspace-divider)] pb-2'>
          <p>{row.outcome ? filingOutcomes[row.outcome] : copy.checkRecorded}{' · '}
            {copy.approval.replace('{revision}', String(row.reviewRevision))}
            {row.attemptNumber && ` · ${copy.attempt.replace('{number}', String(row.attemptNumber))}`}</p>
          <Timestamp className='workspace-muted text-sm' value={row.recordedAt} locale={locale} />
        </li>)}
      </ol>}
      {result.data.offers.length === 0 ? <p>{copy.noAction}</p> : <form className='workspace-form' onSubmit={submit}>
        <fieldset className='grid gap-2' disabled={disabled}>
          <label htmlFor={id}>{copy.chooseEvidence}</label>
          <NativeSelect id={id} required value={selection} onChange={event => setSelection(event.currentTarget.value)}>
            <option value=''>{copy.choose}</option>
            {result.data.offers.map((item, index) => <option key={`${item.action}:${item.evidenceId}:${item.expectedGrantId}`} value={String(index)}>
              {copy.actions[item.action]}{' · '}{copy.approval.replace('{revision}', String(item.reviewRevision))}
              {item.outcome && ` · ${filingOutcomes[item.outcome]}`}
            </option>)}
          </NativeSelect>
          <div><Button type='submit' disabled={selection === ''}>{copy.record}</Button></div>
        </fieldset>
      </form>}
    </>}
  </div>;
}
