import { canonicalEmail, canonicalOrigin, requireLocale, requireUuid } from '@jambo-finance/mail/config';
import { decryptProofCode, decryptCaseReply } from '@jambo-finance/mail/crypto';
import { deliveryMaximumAttempts, deliveryReviewReason, generalSupportQueueAddress, supportQueueAddress, taxFilingCaseReplyAddress,
  type DeliveryOutcome, type DeliveryRecord, type DocumentRequestNoticeInput, type FilingUpdateNoticeInput,
  type MailLocale, type ReplacementNeededNoticeInput } from '@jambo-finance/mail/contracts';
import { replacementNeededSourceId, reviewReadySourceId } from '@jambo-finance/mail/queue';
import { renderCasePostSendNotice, renderCaseSupportQueueNotice, renderDeliveryEmail, renderGeneralSupportQueueNotice } from '@jambo-finance/mail/render';
import { ZeptoMailAcknowledgmentError, type EmailMessage } from '@jambo-finance/mail/transport';
import type { DeliveryRepository, MailSender, SafeLog } from './contracts.js';
import type { SendPacer } from './rate-limit.js';

export class DeliveryAttemptError extends Error {
  constructor() { super('Mail delivery attempt requires retry or review.'); }
}
const acknowledgmentFailureReasons: ReadonlySet<string> = new Set<ZeptoMailAcknowledgmentError['reason']>([
  'http-request', 'http-status', 'unreadable-acknowledgment', 'invalid-acknowledgment',
]);

export type ReviewReadyDeliverySource = Readonly<{
  deliveryId: string; attemptToken: string;
  eventId: string; taxFilingCaseId: string; returnVersionId: string; reviewRevision: number;
  clientGrantId: string; recipientUserId: string; membershipRevision: number; recipientEmail: string;
  origin: string; locale: MailLocale;
}>;

export type ReplacementNeededDeliverySource = ReplacementNeededNoticeInput & Readonly<{
  deliveryId: string;
  attemptToken: string;
}>;

export type FilingUpdateDeliverySource = FilingUpdateNoticeInput & Readonly<{
  deliveryId: string;
  attemptToken: string;
}>;

export type DocumentRequestDeliverySource = DocumentRequestNoticeInput & Readonly<{
  deliveryId: string;
  attemptToken: string;
}>;

const documentRequestUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function isDocumentRequestUuid(value: string): boolean {
  return value.length === 36 && documentRequestUuid.test(value);
}

function reviewReadyBinding(record: DeliveryRecord): ReviewReadyDeliverySource | null {
  const { id: deliveryId, attemptToken, caseReturnReviewEventId: eventId, taxFilingCaseId, caseReturnVersionId: returnVersionId,
    caseReturnReviewRevision: reviewRevision, caseReturnClientGrantId: clientGrantId,
    requesterUserId: recipientUserId, membershipRevision, recipientEmail, origin, locale } = record;
  if (!attemptToken || !eventId || !taxFilingCaseId || !returnVersionId || !clientGrantId || !recipientUserId
    || !reviewRevision || !Number.isSafeInteger(reviewRevision) || reviewRevision < 1
    || !membershipRevision || !Number.isSafeInteger(membershipRevision) || membershipRevision < 1
    || record.ticketId !== null || record.caseMessageId !== null || record.requesterGuestId !== null) return null;
  try {
    requireUuid(taxFilingCaseId);
    requireUuid(returnVersionId);
    requireUuid(clientGrantId);
    requireUuid(attemptToken);
    if (reviewReadySourceId(eventId, recipientUserId) !== record.sourceId
      || canonicalEmail(recipientEmail) !== recipientEmail) return null;
  } catch { return null; }
  return Object.freeze({ deliveryId, attemptToken, eventId, taxFilingCaseId, returnVersionId, reviewRevision, clientGrantId,
    recipientUserId, membershipRevision, recipientEmail, origin, locale });
}

function replacementNeededBinding(record: DeliveryRecord): ReplacementNeededDeliverySource | null {
  const { id: deliveryId, attemptToken, caseReplacementRequestId: replacementRequestId, taxFilingCaseId,
    requesterUserId: recipientUserId, membershipRevision, recipientEmail, origin, locale } = record;
  if (!attemptToken || !replacementRequestId || !taxFilingCaseId || !recipientUserId
    || !membershipRevision || !Number.isSafeInteger(membershipRevision) || membershipRevision < 1
    || record.ticketId !== null || record.caseMessageId !== null || record.requesterGuestId !== null) return null;
  try {
    requireUuid(taxFilingCaseId);
    requireUuid(attemptToken);
    requireLocale(locale);
    if (replacementNeededSourceId(replacementRequestId, recipientUserId) !== record.sourceId
      || canonicalEmail(recipientEmail) !== recipientEmail) return null;
  } catch { return null; }
  return Object.freeze({ deliveryId, attemptToken, replacementRequestId, taxFilingCaseId,
    recipientUserId, membershipRevision, recipientEmail, origin, locale });
}

function filingUpdateBinding(record: DeliveryRecord): FilingUpdateDeliverySource | null {
  const { id: deliveryId, attemptToken, sourceId: filingEventId, taxFilingCaseId,
    caseReturnClientGrantId: clientGrantId, requesterUserId: recipientUserId,
    membershipRevision, recipientEmail, origin, locale } = record;
  if (!attemptToken || !filingEventId || !taxFilingCaseId || !clientGrantId || !recipientUserId
    || !membershipRevision || !Number.isSafeInteger(membershipRevision) || membershipRevision < 1
    || record.ticketId !== null || record.caseMessageId !== null || record.requesterGuestId !== null) return null;
  try {
    requireUuid(filingEventId);
    requireUuid(taxFilingCaseId);
    requireUuid(clientGrantId);
    requireUuid(attemptToken);
    requireLocale(locale);
    if (canonicalEmail(recipientEmail) !== recipientEmail) return null;
  } catch { return null; }
  return Object.freeze({ deliveryId, attemptToken, filingEventId, taxFilingCaseId, clientGrantId,
    recipientUserId, membershipRevision, recipientEmail, origin, locale });
}

function documentRequestBinding(record: DeliveryRecord): DocumentRequestDeliverySource | null {
  const { id: deliveryId, attemptToken, sourceId: fileRequestId, taxFilingCaseId,
    requesterUserId: recipientUserId, membershipRevision, recipientEmail, origin, locale } = record;
  if (!attemptToken || !fileRequestId || !taxFilingCaseId || !recipientUserId
    || !membershipRevision || !Number.isSafeInteger(membershipRevision) || membershipRevision < 1
    || record.ticketId !== null || record.caseMessageId !== null || record.requesterGuestId !== null
    || deliveryId !== deliveryId.toLowerCase() || !isDocumentRequestUuid(fileRequestId)
    || !isDocumentRequestUuid(taxFilingCaseId) || !isDocumentRequestUuid(attemptToken)) return null;
  try {
    requireLocale(locale);
    if (canonicalEmail(recipientEmail) !== recipientEmail) return null;
  } catch { return null; }
  return Object.freeze({ deliveryId, attemptToken, fileRequestId, taxFilingCaseId,
    recipientUserId, membershipRevision, recipientEmail, origin, locale });
}

export type DeliveryProcessorOptions = Readonly<{
  repository: DeliveryRepository;
  deliveryKey: Buffer;
  origin: string;
  send: MailSender;
  /** Return a protected URL only for the current attempt, approval, grant and verified recipient. */
  readReviewReadyLink?: (source: ReviewReadyDeliverySource, signal?: AbortSignal) => Promise<string | null>;
  /** Return the exact Intake link only for the live attempt, open request and current verified recipient. */
  readReplacementNeededLink?: (source: ReplacementNeededDeliverySource, signal?: AbortSignal) => Promise<string | null>;
  /** Return the protected case link only for the live attempt and current accepted filing event. */
  readFilingUpdateLink?: (source: FilingUpdateDeliverySource, signal?: AbortSignal) => Promise<string | null>;
  /** Return the exact requested-files link only for the live attempt and current named recipient. */
  readDocumentRequestLink?: (source: DocumentRequestDeliverySource, signal?: AbortSignal) => Promise<string | null>;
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
    // A claim for another document notice cannot authorize sending or changing that row.
    if (record.kind === 'document-request' && record.id !== deliveryId) throw new DeliveryAttemptError();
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
    const reviewReady = record.kind === 'review-ready' ? reviewReadyBinding(record) : null;
    const replacement = record.kind === 'replacement-needed' ? replacementNeededBinding(record) : null;
    const filingUpdate = record.kind === 'filing-update' ? filingUpdateBinding(record) : null;
    const documentRequest = record.kind === 'document-request' ? documentRequestBinding(record) : null;
    const protectedNotice = record.kind === 'review-ready' || record.kind === 'replacement-needed'
      || record.kind === 'filing-update' || record.kind === 'document-request';
    let protectedLink: string | undefined;
    const checkEligibility = async () => {
      try {
        if (!protectedNotice) return await options.repository.eligibility(record);
        let link: string | null;
        if (reviewReady) {
          if (!options.readReviewReadyLink) throw new Error('Current return review lookup unavailable.');
          link = await options.readReviewReadyLink(reviewReady, signal);
        } else if (replacement) {
          if (!options.readReplacementNeededLink) throw new Error('Current replacement request lookup unavailable.');
          link = await options.readReplacementNeededLink(replacement, signal);
        } else if (filingUpdate) {
          if (!options.readFilingUpdateLink) throw new Error('Current filing acknowledgment lookup unavailable.');
          link = await options.readFilingUpdateLink(filingUpdate, signal);
        } else if (documentRequest) {
          if (!options.readDocumentRequestLink) throw new Error('Current document request lookup unavailable.');
          link = await options.readDocumentRequestLink(documentRequest, signal);
        } else return 'source-unavailable';
        if (link === null) return 'source-unavailable';
        if (protectedLink !== undefined && protectedLink !== link) return 'superseded';
        protectedLink = link;
        return null;
      }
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
    // Reject a malformed saved destination before asking the provider to send.
    // The current recipient check still owns access and verified-contact admission.
    try {
      if (canonicalEmail(record.recipientEmail) !== record.recipientEmail
        || !/^[^@,;<>]+@[^@,;<>]+\.[^@,;<>]+$/u.test(record.recipientEmail)) return finishSkip('recipient-unavailable');
    } catch { return finishSkip('recipient-unavailable'); }
    const ineligible = await checkEligibility();
    if (ineligible) return finishSkip(ineligible);
    let message: EmailMessage;
    try {
      const isGeneralSupportNotice = record.kind === 'received' || record.kind === 'staff-reply' || record.kind === 'resolved';
      const isQueueNotice = record.kind === 'support-queue' || record.kind === 'case-support-queue';
      let rendered;
      if (record.kind === 'support-queue') {
        rendered = await renderGeneralSupportQueueNotice({ locale: record.locale, origin, sentAt: now(), ticketId: record.ticketId ?? '', requesterReply: record.supportQueueReply === true });
      } else if (record.kind === 'case-support-queue') {
        rendered = await renderCaseSupportQueueNotice({ locale: record.locale, origin, sentAt: now(), taxFilingCaseId: record.taxFilingCaseId ?? '' });
      } else if (record.kind === 'case-reply') {
        rendered = decryptCaseReply(record.encryptedPayload ?? '', record, options.deliveryKey);
      } else if (record.kind === 'review-ready') {
        if (!reviewReady || !protectedLink) throw new Error('Current review-ready link required.');
        rendered = await renderCasePostSendNotice({ kind: 'review-ready', locale: reviewReady.locale,
          taxFilingCaseId: reviewReady.taxFilingCaseId, origin, actionUrl: protectedLink, sentAt: now() });
      } else if (record.kind === 'replacement-needed') {
        if (!replacement || !protectedLink) throw new Error('Current replacement request link required.');
        rendered = await renderCasePostSendNotice({ kind: 'replacement-needed', locale: replacement.locale,
          taxFilingCaseId: replacement.taxFilingCaseId, replacementRequestId: replacement.replacementRequestId,
          origin, actionUrl: protectedLink, sentAt: now() });
      } else if (record.kind === 'filing-update') {
        if (!filingUpdate || !protectedLink) throw new Error('Current filing update link required.');
        rendered = await renderCasePostSendNotice({ kind: 'filing-update', locale: filingUpdate.locale,
          taxFilingCaseId: filingUpdate.taxFilingCaseId, origin, actionUrl: protectedLink, sentAt: now() });
      } else if (record.kind === 'document-request') {
        if (!documentRequest || !protectedLink) throw new Error('Current document request link required.');
        rendered = await renderCasePostSendNotice({ kind: 'document-request', locale: documentRequest.locale,
          taxFilingCaseId: documentRequest.taxFilingCaseId, fileRequestId: documentRequest.fileRequestId,
          origin, actionUrl: protectedLink, sentAt: now() });
      } else {
        const code = record.kind === 'proof-code'
          ? decryptProofCode(record.encryptedPayload ?? '', record, options.deliveryKey) : undefined;
        rendered = await renderDeliveryEmail(record, now(), code);
      }
      message = {
        to: record.recipientEmail,
        ...rendered,
        clientReference: record.id,
        omitReplyTo: record.kind === 'proof-code' || protectedNotice || isQueueNotice,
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
      if (!(record.leaseExpiresAt instanceof Date && record.leaseExpiresAt > now())) return interrupt();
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
