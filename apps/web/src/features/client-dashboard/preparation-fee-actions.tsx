'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/controls/button';
import type { Locale } from '@/localization/routing';
import { AccountRequestError } from '../client-account/account-client';
import type { FeePaymentStatus } from './case-view-contract';
import { acceptPreparationFee, openPreparationFeeCheckout, readPreparationFee, type PreparationFeeDetails,
  type PreparationFeeViewer } from './dashboard-client';
import type { DashboardLabels } from './labels';

const returnKey = 'jambo:fee-checkout-return';
type Work = 'read' | 'accept' | 'checkout';
type Feedback = 'unavailable' | 'changed' | 'uncertain' | 'checkoutUnavailable';

export function PreparationFeeActions({ viewer, amountCents, formattedAmount, initialStatus, locale, labels,
  isCurrent, refresh, onAccessDenied }: {
  viewer: PreparationFeeViewer;
  amountCents: number;
  formattedAmount: string;
  initialStatus?: FeePaymentStatus;
  locale: Locale;
  labels: DashboardLabels['caseView'];
  isCurrent: () => boolean;
  refresh: () => void;
  onAccessDenied?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<PreparationFeeDetails | null>();
  const [working, setWorking] = useState<Work | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const pending = useRef<AbortController | null>(null);
  const intent = useRef<Parameters<typeof acceptPreparationFee>[0] | null>(null);
  const copy = labels.customer.feeTerms;
  const approvalKey = `${viewer.returnVersionId}:${viewer.reviewRevision}`;
  const status = details === undefined ? initialStatus : details?.invoice?.status;

  useEffect(() => () => { pending.current?.abort(); }, []);

  const run = useCallback(async (action: Work, operation: (signal: AbortSignal, current: () => boolean) => Promise<void>) => {
    if (pending.current || !isCurrent()) return;
    const request = new AbortController();
    pending.current = request;
    const current = () => !request.signal.aborted && isCurrent();
    setWorking(action);
    setFeedback(null);
    try { await operation(request.signal, current); }
    catch (error) {
      if (!current()) return;
      const statusCode = error instanceof AccountRequestError ? error.statusCode : undefined;
      if (statusCode === 401 || statusCode === 403 || statusCode === 409) {
        intent.current = null;
        setDetails(null);
        setFeedback('changed');
        if (statusCode === 409) refresh();
        else onAccessDenied?.();
      } else setFeedback(action === 'accept' ? 'uncertain' : action === 'checkout' ? 'checkoutUnavailable' : 'unavailable');
    } finally {
      if (pending.current === request) pending.current = null;
      if (current()) setWorking(null);
    }
  }, [isCurrent, onAccessDenied, refresh]);

  const load = useCallback(() => run('read', async (signal, current) => {
    const result = await readPreparationFee(viewer, amountCents, signal);
    if (!current()) return;
    if (result && intent.current && (result.agreement || intent.current.termsId !== result.terms.id)) intent.current = null;
    setDetails(result);
    if (!result) setFeedback('unavailable');
  }), [amountCents, run, viewer]);

  useEffect(() => {
    if (open || !isCurrent()) return;
    let active = true;
    queueMicrotask(() => {
      if (!active || !isCurrent()) return;
      try {
        if (sessionStorage.getItem(returnKey) !== approvalKey) return;
        sessionStorage.removeItem(returnKey);
      } catch { return; }
      setOpen(true);
      void load();
    });
    return () => { active = false; };
  }, [approvalKey, isCurrent, load, open]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!details || details.agreement || feedback === 'changed') return;
    await run('accept', async (signal, current) => {
      const command = intent.current ?? Object.freeze({ ...viewer, requestId: crypto.randomUUID(), termsId: details.terms.id,
        amountCents, currency: 'USD' as const, accepted: true as const });
      intent.current = command;
      const acceptedAt = await acceptPreparationFee(command, signal);
      if (!current()) return;
      intent.current = null;
      setDetails({ ...details, agreement: { acceptedAt }, invoice: null });
      try {
        const result = await readPreparationFee(viewer, amountCents, signal);
        if (!current()) return;
        setDetails(result);
        if (!result) setFeedback('unavailable');
      } catch (error) {
        if (error instanceof AccountRequestError && [401, 403, 409].includes(error.statusCode)) throw error;
        if (current()) setFeedback('unavailable');
      }
    });
  }

  function checkout() {
    const invoice = details?.invoice;
    if (!invoice?.canOpenCheckout) return;
    return run('checkout', async (signal, current) => {
      const url = await openPreparationFeeCheckout({ ...viewer, invoiceId: invoice.invoiceId }, signal);
      if (!current()) return;
      try { sessionStorage.setItem(returnKey, approvalKey); } catch { /* The payer can reopen the fee panel. */ }
      const link = document.createElement('a');
      link.href = url;
      link.rel = 'noreferrer';
      link.referrerPolicy = 'no-referrer';
      link.click();
    });
  }

  const receipt = details?.invoice?.receipt;
  return <>
    {status && <p className='dashboard-caption' data-fee-status={status}>{labels.customer.feeStatus[status]}</p>}
    <details className='min-w-0' open={open} onToggle={event => {
      const expanded = event.currentTarget.open;
      setOpen(expanded);
      if (expanded && !details && !feedback) void load();
    }}>
      <summary className='min-h-11 cursor-pointer content-center font-medium'>{copy.review}</summary>
      <div className='grid gap-3 pb-2'>
        {working && <p className='dashboard-caption' role='status'>{copy[working === 'read' ? 'loading' : working === 'accept' ? 'saving' : 'opening']}</p>}
        {feedback && <p role='alert'>{copy[feedback]}</p>}
        {feedback === 'unavailable' && <div><Button type='button' variant='secondary' onClick={() => void load()} disabled={Boolean(working)}>
          {labels.actions.retry}
        </Button></div>}
        {details && <>
          <p className='whitespace-pre-wrap wrap-break-word'>{details.terms.text}</p>
          {details.agreement && !status && <p className='dashboard-caption' role='status'>{copy.accepted}</p>}
          {!details.agreement && <form className='grid justify-items-start gap-2' onSubmit={submit}>
            <Button type='submit' disabled={Boolean(working) || feedback === 'changed'}>
              {feedback === 'uncertain' ? labels.actions.retry : copy.accept}
            </Button>
          </form>}
          {details.invoice?.canOpenCheckout && <div><Button type='button' variant='secondary' onClick={checkout} disabled={Boolean(working)}>
            {copy.checkout}
          </Button></div>}
          {details.agreement && !details.invoice?.canOpenCheckout && <div><Button type='button' variant='secondary'
            onClick={() => void load()} disabled={Boolean(working)}>
            {copy.checkStatus}
          </Button></div>}
          {receipt && <details>
            <summary className='min-h-11 cursor-pointer content-center font-medium'>{copy.receipt}</summary>
            <p className='dashboard-caption'>{labels.customer.feeStatus[receipt.status]} · {formattedAmount} · <time dateTime={receipt.occurredAt}>
              {new Intl.DateTimeFormat(locale === 'sw' ? 'sw-TZ' : 'en-US', { dateStyle: 'long' }).format(new Date(receipt.occurredAt))}
            </time></p>
          </details>}
        </>}
      </div>
    </details>
  </>;
}
