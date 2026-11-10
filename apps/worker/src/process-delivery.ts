import { canonicalOrigin, requireUuid } from '@jambo-finance/mail/config';
import { decryptProofCode, decryptCaseReply } from '@jambo-finance/mail/crypto';
import { deliveryMaximumAttempts, type DeliveryOutcome } from '@jambo-finance/mail/contracts';
import { renderDeliveryEmail } from '@jambo-finance/mail/render';
import type { EmailMessage } from '@jambo-finance/mail/transport';
import type { DeliveryRepository, SafeLog } from './contracts.js';

export class DeliveryAttemptError extends Error {
  constructor() { super('Mail delivery attempt requires retry or review.'); }
}
export type DeliveryProcessorOptions = Readonly<{
  repository: DeliveryRepository;
  deliveryKey: Buffer;
  origin: string;
  send: (message: EmailMessage, signal?: AbortSignal) => Promise<string | undefined>;
  now?: () => Date;
  log?: SafeLog;
}>;

export function createDeliveryProcessor(options: DeliveryProcessorOptions) {
  const origin = canonicalOrigin(options.origin);
  const now = options.now ?? (() => new Date());
  return async (deliveryId: string, signal?: AbortSignal, finalQueueAttempt = false): Promise<DeliveryOutcome> => {
    requireUuid(deliveryId);
    signal?.throwIfAborted();
    const record = await options.repository.claim(deliveryId);
    if (!record) return { deliveryId, state: 'already-terminal' };
    const terminalAttempt = finalQueueAttempt || record.attempts >= deliveryMaximumAttempts;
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
    if (['proof-code', 'case-reply'].includes(record.kind) && (!record.expiresAt || record.expiresAt <= now())) return finishSkip('expired');
    const ineligible = await checkEligibility();
    if (ineligible) return finishSkip(ineligible);
    let message: EmailMessage;
    try {
      const code = record.kind === 'proof-code'
        ? decryptProofCode(record.encryptedPayload ?? '', record, options.deliveryKey) : undefined;
      const rendered = record.kind === 'case-reply'
        ? decryptCaseReply(record.encryptedPayload ?? '', record, options.deliveryKey)
        : await renderDeliveryEmail(record, now(), code);
      message = { to: record.recipientEmail, ...rendered };
    } catch {
      if (!await options.repository.failed(record, 'payload-invalid', true)) throw new DeliveryAttemptError();
      options.log?.({ event: 'mail.outcome', deliveryId, state: 'failed', reason: 'payload-invalid' });
      // The failed metadata is inspectable; throwing also preserves pg-boss failure evidence.
      throw new DeliveryAttemptError();
    }
    // Recheck after rendering, just before external I/O. These bounded reads hold
    // no business locks. Revocation cannot be atomic with third-party acceptance.
    if (signal?.aborted) {
      await options.repository.failed(record, 'interrupted', terminalAttempt);
      throw new DeliveryAttemptError();
    }
    const beforeSend = await checkEligibility();
    if (beforeSend) return finishSkip(beforeSend);
    if (['proof-code', 'case-reply'].includes(record.kind) && (!record.expiresAt || record.expiresAt <= now())) return finishSkip('expired');
    let providerId: string | undefined;
    try {
      const timeout = AbortSignal.timeout(10_000);
      providerId = await options.send(message, signal ? AbortSignal.any([signal, timeout]) : timeout);
      if (!providerId || providerId.length > 512 || Array.from(providerId).some(character => {
        const code = character.charCodeAt(0);
        return code <= 31 || code === 127;
      })) throw new DeliveryAttemptError();
    } catch {
      await options.repository.failed(record, 'transport-failed', terminalAttempt);
      options.log?.({ event: 'mail.attempt-failed', deliveryId, reason: 'transport-failed' });
      // Transport timeout can follow provider acceptance. Retry may duplicate a notice.
      throw new DeliveryAttemptError();
    }
    // Do not turn a receipt-persistence error into a claimed transport failure.
    // The provider may already have accepted this message.
    if (!await options.repository.accepted(record, providerId)) throw new DeliveryAttemptError();
    options.log?.({ event: 'mail.outcome', deliveryId, state: 'accepted' });
    return { deliveryId, state: 'accepted' };
  };
}
