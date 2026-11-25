import { canonicalOrigin, requireUuid } from '@jambo-finance/mail/config';
import { decryptProofCode, decryptCaseReply } from '@jambo-finance/mail/crypto';
import { deliveryMaximumAttempts, deliveryReviewReason, generalSupportQueueAddress, supportQueueAddress, taxFilingCaseReplyAddress, type DeliveryOutcome } from '@jambo-finance/mail/contracts';
import { renderCaseSupportQueueNotice, renderDeliveryEmail, renderGeneralSupportQueueNotice } from '@jambo-finance/mail/render';
import { ZeptoMailAcknowledgmentError, type EmailMessage } from '@jambo-finance/mail/transport';
import type { DeliveryRepository, MailSender, SafeLog } from './contracts.js';
import type { SendPacer } from './rate-limit.js';

export class DeliveryAttemptError extends Error {
  constructor() { super('Mail delivery attempt requires retry or review.'); }
}
const acknowledgmentFailureReasons: ReadonlySet<string> = new Set<ZeptoMailAcknowledgmentError['reason']>([
  'http-request', 'http-status', 'unreadable-acknowledgment', 'invalid-acknowledgment',
]);

export type DeliveryProcessorOptions = Readonly<{
  repository: DeliveryRepository;
  deliveryKey: Buffer;
  origin: string;
  send: MailSender;
  pace?: SendPacer;
  now?: () => Date;
  log?: SafeLog;
}>;

export function createDeliveryProcessor(options: DeliveryProcessorOptions) {
  const origin = canonicalOrigin(options.origin);
  const now = options.now ?? (() => new Date());
  return async (deliveryId: string, signal?: AbortSignal, finalQueueAttempt = false): Promise<DeliveryOutcome> => {
    requireUuid(deliveryId);
    signal?.throwIfAborted();
    const reviewOutcome = (): DeliveryOutcome => {
      options.log?.({ event: 'mail.outcome', deliveryId, state: 'failed', reason: deliveryReviewReason });
      return { deliveryId, state: 'failed', reason: 'transport-failed' };
    };
    const record = await options.repository.claim(deliveryId);
    if (record === 'review-required') return reviewOutcome();
    if (!record) return { deliveryId, state: 'already-terminal' };
    const holdForReview = async (reason: ZeptoMailAcknowledgmentError['reason'] | 'unconfirmed-acknowledgment'
      | 'receipt-write-error' | 'receipt-write-no-match', httpStatus?: number): Promise<DeliveryOutcome> => {
      try {
        options.log?.({ event: 'mail.attempt-failed', deliveryId, reason,
          ...(httpStatus !== undefined && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599
            ? { httpStatus } : {}) });
      } catch { /* A diagnostic failure must not prevent the hold write. */ }
      // A failed hold write leaves the sending lease for claim recovery.
      if (!await options.repository.failed(record, 'transport-failed', true)) throw new DeliveryAttemptError();
      return reviewOutcome();
    };
    const terminalAttempt = finalQueueAttempt || record.attempts >= deliveryMaximumAttempts;
    const expired = () => ['proof-code', 'case-reply'].includes(record.kind) && (!record.expiresAt || record.expiresAt <= now());
    const checkEligibility = async () => {
      try { return await options.repository.eligibility(record); }
      catch {
        await options.repository.failed(record, 'eligibility-unavailable', terminalAttempt);
        options.log?.({ event: 'mail.attempt-failed', deliveryId, reason: 'eligibility-unavailable' });
        throw new DeliveryAttemptError();
      }
    };
    const finishSkip = async (reason: Parameters<DeliveryRepository['skipped']>[1]): Promise<DeliveryOutcome> => {
      if (!await options.repository.skipped(record, reason)) throw new DeliveryAttemptError();
      const result = { deliveryId, state: 'skipped' as const, reason };
      options.log?.({ event: 'mail.outcome', ...result });
      return result;
    };
    if (record.origin !== origin) return finishSkip('origin-mismatch');
    if (expired()) return finishSkip('expired');
    const ineligible = await checkEligibility();
    if (ineligible) return finishSkip(ineligible);
    let message: EmailMessage;
    try {
      const isGeneralSupportNotice = record.kind === 'received' || record.kind === 'staff-reply' || record.kind === 'resolved';
      const isQueueNotice = record.kind === 'support-queue' || record.kind === 'case-support-queue';
      let rendered;
      if (record.kind === 'support-queue') {
        rendered = await renderGeneralSupportQueueNotice({ locale: record.locale, origin, sentAt: now(), ticketId: record.ticketId ?? '' });
      } else if (record.kind === 'case-support-queue') {
        rendered = await renderCaseSupportQueueNotice({ locale: record.locale, origin, sentAt: now(), taxFilingCaseId: record.taxFilingCaseId ?? '' });
      } else if (record.kind === 'case-reply') {
        rendered = decryptCaseReply(record.encryptedPayload ?? '', record, options.deliveryKey);
      } else {
        const code = record.kind === 'proof-code'
          ? decryptProofCode(record.encryptedPayload ?? '', record, options.deliveryKey) : undefined;
        rendered = await renderDeliveryEmail(record, now(), code);
      }
      message = {
        to: record.recipientEmail,
        ...rendered,
        clientReference: record.id,
        omitReplyTo: record.kind === 'proof-code' || isQueueNotice,
        ...(isQueueNotice ? { fromAddress: supportQueueAddress } : {}),
        ...(isGeneralSupportNotice ? { replyToAddress: generalSupportQueueAddress } : {}),
        ...(record.kind === 'case-reply' ? { replyToAddress: taxFilingCaseReplyAddress, caseDeliveryId: record.id } : {}),
      };
    } catch {
      if (!await options.repository.failed(record, 'payload-invalid', true)) throw new DeliveryAttemptError();
      options.log?.({ event: 'mail.outcome', deliveryId, state: 'failed', reason: 'payload-invalid' });
      // The failed metadata is inspectable; throwing also preserves pg-boss failure evidence.
      throw new DeliveryAttemptError();
    }
    const interrupt = async () => {
      await options.repository.failed(record, 'interrupted', terminalAttempt);
      throw new DeliveryAttemptError();
    };
    let enteredSendTurn = false;
    const submit = async (markStarted?: () => void): Promise<DeliveryOutcome> => {
      enteredSendTurn = true;
      if (signal?.aborted) return interrupt();
      // Recheck after rendering and any pacing wait. These reads hold no business
      // locks. Revocation and third-party acceptance cannot be atomic.
      const beforeSend = await checkEligibility();
      if (beforeSend) return finishSkip(beforeSend);
      if (expired()) return finishSkip('expired');
      if (signal?.aborted) return interrupt();
      let providerId: string | undefined;
      try {
        const timeout = AbortSignal.timeout(10_000);
        markStarted?.();
        providerId = await options.send(message, signal ? AbortSignal.any([signal, timeout]) : timeout);
      } catch (error) {
        return error instanceof ZeptoMailAcknowledgmentError && acknowledgmentFailureReasons.has(error.reason)
          ? holdForReview(error.reason, error.httpStatus)
          : holdForReview('unconfirmed-acknowledgment');
      }
      if (typeof providerId !== 'string' || !providerId || providerId.length > 512 || Array.from(providerId).some(character => {
        const code = character.charCodeAt(0);
        return code <= 31 || code === 127;
      })) return holdForReview('invalid-acknowledgment');
      let accepted: boolean;
      try {
        accepted = await options.repository.accepted(record, providerId);
      } catch {
        // The attempt-token guard preserves a receipt if its write committed.
        return holdForReview('receipt-write-error');
      }
      if (!accepted) return holdForReview('receipt-write-no-match');
      options.log?.({ event: 'mail.outcome', deliveryId, state: 'accepted' });
      return { deliveryId, state: 'accepted' };
    };
    try {
      return await (options.pace ? options.pace(submit, signal) : submit());
    } catch (error) {
      if (!enteredSendTurn && signal?.aborted) return interrupt();
      throw error;
    }
  };
}
