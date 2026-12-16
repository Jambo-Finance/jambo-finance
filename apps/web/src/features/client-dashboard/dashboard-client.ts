import { isUuidV4 } from '../../lib/route-identifiers';
import { AccountRequestError, readAccountJson, readAccountProfile } from '../client-account/account-client';
import { isIntakeListResult } from '../client-account/intake-client';
import { readAccountSessionStatus } from '../staff-session/http-client';
import { isClientCaseViewRecord, isFeePaymentStatus, reviewedReturnPath, type FeePaymentStatus,
  type PreparationFeeBinding, type ReturnCorrectionCommand } from './case-view-contract';
import type { DashboardAdmission } from './dashboard-contract';

function invalidResponse(): never {
  throw new AccountRequestError('ACCOUNT_UNAVAILABLE', 502);
}

export function createDashboardClient() {
  return { async read(signal: AbortSignal): Promise<DashboardAdmission> {
    const value = await readAccountJson('/api/account/dashboard', signal, 65_536);
    const keys = ['session', 'profile', 'drafts', 'staffAccess'];
    if (value === null || typeof value !== 'object' || Array.isArray(value)
      || !keys.every(key => Object.hasOwn(value, key))
      || Object.keys(value).some(key => key !== 'caseView' && !keys.includes(key))) return invalidResponse();

    const data = value as Record<string, unknown>;
    const session = readAccountSessionStatus(data.session);
    const { caseView, drafts, staffAccess } = data;
    if (typeof staffAccess !== 'boolean' || staffAccess && session.policy === 'client') return invalidResponse();
    if (session.state !== 'active' && session.state !== 'warning') {
      if (data.profile !== null || drafts !== null || staffAccess || Object.hasOwn(data, 'caseView')) return invalidResponse();
      return { session, profile: null, drafts: null, staffAccess: false };
    }

    const profile = readAccountProfile(data.profile);
    const sessionKeys = Object.keys(session) as (keyof typeof session)[];
    if (sessionKeys.some(key => session[key] !== profile.session[key])) return invalidResponse();
    if (drafts !== null && (!isIntakeListResult(drafts, true) || drafts.viewerUserId !== profile.viewer.userId)) return invalidResponse();
    if (Object.hasOwn(data, 'caseView')) {
      if (!isClientCaseViewRecord(caseView)) return invalidResponse();
      return { session, profile, drafts, staffAccess, caseView };
    }
    return { session, profile, drafts, staffAccess };
  } };
}

export type DashboardClient = ReturnType<typeof createDashboardClient>;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function postReviewedReturn(operation: string, input: object, parent: AbortSignal, maximumBytes = 16_384) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(15_000)]);
  const response = await fetch(reviewedReturnPath, { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ operation, input }), signal });
  if (!response.ok && response.status !== 409) {
    void response.body?.cancel().catch(() => {});
    throw new AccountRequestError('REVIEWED_RETURN_UNAVAILABLE', response.status);
  }
  if (response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new AccountRequestError('REVIEWED_RETURN_UNAVAILABLE', response.status === 409 ? 409 : 502);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '', bytes = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximumBytes) return invalidResponse();
      text += decoder.decode(value, { stream: true });
    }
  } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
  signal.throwIfAborted();
  let value: unknown;
  try { value = JSON.parse(text + decoder.decode()); }
  catch { throw new AccountRequestError('REVIEWED_RETURN_UNAVAILABLE', response.status === 409 ? 409 : 502); }
  return { status: response.status, value };
}

export async function sendReturnCorrection(command: ReturnCorrectionCommand, parent: AbortSignal) {
  const { status, value } = await postReviewedReturn('clientRespond', command, parent);
  if (status === 409) {
    throw new AccountRequestError(object(value) && value.code === 'RETURN_FILING_RELEASED'
      ? 'RETURN_FILING_RELEASED' : 'RETURN_CHANGED', 409);
  }
  const data = object(value) && value.data;
  const receipt = object(data) && data.receipt;
  if (!object(data) || typeof data.matchesCurrent !== 'boolean' || !object(receipt)
    || typeof receipt.eventId !== 'string' || !isUuidV4(receipt.eventId)
    || receipt.action !== command.action || receipt.phase !== 'changes-requested' || receipt.actorKind !== 'client'
    || receipt.actorUserId !== command.expectedViewerUserId || receipt.requestId !== command.requestId
    || receipt.taxFilingCaseId !== command.taxFilingCaseId || receipt.returnVersionId !== command.expectedReturnVersionId
    || receipt.reviewRevision !== command.expectedReviewRevision + 1 || receipt.reason !== command.reason
    || typeof receipt.recordedAt !== 'string' || !Number.isFinite(Date.parse(receipt.recordedAt))) return invalidResponse();
  return { recordedAt: receipt.recordedAt, matchesCurrent: data.matchesCurrent };
}

export type PreparationFeeViewer = PreparationFeeBinding & { expectedViewerUserId: string; expectedViewerSessionId: string };
export type PreparationFeeReceipt = { status: 'settled' | 'refunded' | 'returned'; amountCents: number; currency: 'USD'; occurredAt: string };
export type PreparationFeeDetails = {
  amountCents: number;
  currency: 'USD';
  terms: { id: string; text: string };
  agreement: { acceptedAt: string } | null;
  invoice: { invoiceId: string; status: FeePaymentStatus; canOpenCheckout: boolean; receipt: PreparationFeeReceipt | null } | null;
};

type AcceptPreparationFee = PreparationFeeViewer & {
  requestId: string; termsId: string; amountCents: number; currency: 'USD'; accepted: true;
};

function validDate(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

async function postFee(operation: 'preparationFeeClientRead' | 'preparationFeeClientAccept' | 'preparationFeeClientOpen',
  input: PreparationFeeViewer, signal: AbortSignal) {
  const { status, value } = await postReviewedReturn(operation, input, signal, 32_768);
  if (status === 409) throw new AccountRequestError('RETURN_CHANGED', 409);
  if (!object(value) || !Object.hasOwn(value, 'data')) return invalidResponse();
  return value.data;
}

export async function readPreparationFee(input: PreparationFeeViewer, amountCents: number, signal: AbortSignal): Promise<PreparationFeeDetails | null> {
  const value = await postFee('preparationFeeClientRead', input, signal);
  if (value === null) return null;
  if (!object(value) || value.amountCents !== amountCents || !Number.isSafeInteger(amountCents) || amountCents <= 0 || value.currency !== 'USD'
    || !object(value.terms) || typeof value.terms.id !== 'string' || !isUuidV4(value.terms.id)
    || typeof value.terms.text !== 'string' || !value.terms.text.trim() || !value.terms.text.isWellFormed()) return invalidResponse();
  const { agreement, invoice } = value;
  if (agreement !== null && (!object(agreement) || !validDate(agreement.acceptedAt))) return invalidResponse();
  if (invoice !== null) {
    if (!agreement || !object(invoice) || typeof invoice.invoiceId !== 'string' || !isUuidV4(invoice.invoiceId)
      || !isFeePaymentStatus(invoice.status) || typeof invoice.canOpenCheckout !== 'boolean'
      || invoice.canOpenCheckout && (invoice.status !== 'issued' || invoice.receipt !== null)) return invalidResponse();
    const { receipt } = invoice;
    if (receipt !== null && (!object(receipt) || receipt.status !== invoice.status
      || !['settled', 'refunded', 'returned'].includes(invoice.status)
      || receipt.amountCents !== amountCents || receipt.currency !== 'USD' || !validDate(receipt.occurredAt))) return invalidResponse();
  }
  return value as PreparationFeeDetails;
}

export async function acceptPreparationFee(input: AcceptPreparationFee, signal: AbortSignal): Promise<string> {
  const receipt = await postFee('preparationFeeClientAccept', input, signal);
  if (!object(receipt) || receipt.agreementId !== input.requestId || receipt.returnVersionId !== input.returnVersionId
    || receipt.reviewRevision !== input.reviewRevision || receipt.amountCents !== input.amountCents
    || receipt.currency !== input.currency || !validDate(receipt.acceptedAt)) return invalidResponse();
  return receipt.acceptedAt;
}

export async function openPreparationFeeCheckout(input: PreparationFeeViewer & { invoiceId: string }, signal: AbortSignal): Promise<string> {
  const value = await postFee('preparationFeeClientOpen', input, signal);
  if (!object(value) || typeof value.checkoutUrl !== 'string' || /\p{Cc}/u.test(value.checkoutUrl)) return invalidResponse();
  const url = URL.parse(value.checkoutUrl);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.href.includes('#')
    || value.checkoutUrl.trim() !== value.checkoutUrl || !value.checkoutUrl.startsWith(`${url.origin}/`)) return invalidResponse();
  return url.href;
}
