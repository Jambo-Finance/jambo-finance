import type { mailDelivery } from './delivery-schema.js';

type MailDeliveryRow = typeof mailDelivery.$inferSelect;

export type MailLocale = MailDeliveryRow['locale'];
export type SupportNoticeKind = 'received' | 'staff-reply' | 'resolved';
export type DeliveryKind = MailDeliveryRow['kind'];

export const supportQueueAddress = 'support@jambofinance.com';
export const generalSupportQueueAddress = supportQueueAddress;
export const taxFilingCaseReplyAddress = 'taxfilings@jambofinance.com';
export type DeliveryState = MailDeliveryRow['state'];

export type DeliveryRecipient =
  | Readonly<{ userId: string; guestId: null }>
  | Readonly<{ userId: null; guestId: string }>;

export type ProofCodeInput = Readonly<{
  deliveryId: string; challengeId: string; ticketId: string; guestId: string;
  generation: number; recipientEmail: string; locale: MailLocale; origin: string;
  expiresAt: Date; code: string;
}>;
export type SupportNoticeInput = Readonly<{
  deliveryId: string; eventId: string; ticketId: string; recipient: DeliveryRecipient;
  recipientEmail: string; locale: MailLocale; origin: string; kind: SupportNoticeKind;
}>;

export type SupportQueueNoticeInput = Pick<SupportNoticeInput, 'deliveryId' | 'eventId' | 'ticketId' | 'locale' | 'origin'>;
export type CaseSupportQueueNoticeInput = Readonly<{
  taxFilingCaseId: string; messageId: string; locale: MailLocale; origin: string;
}>;

export type StaffNoticeKind = 'claim-requested' | 'claim-approved' | 'claim-declined' | 'claim-superseded' | 'assigned' | 'requester-reply';
export type StaffNoticeScope = 'general-support' | 'tax-filing-case';
export type CaseStaffNoticeKind = 'assigned' | 'client-reply';
export type StaffNoticeDeliveryInput = Readonly<{
  noticeId: string;
  recipientEmail: string | null;
  locale: MailLocale;
  subscriptions: readonly Readonly<{ id: string; locale: MailLocale }>[];
}>;
export type StaffPushTestInput = Readonly<{ subscriptionId: string; requestId: string; locale: MailLocale }>;
/** Case alerts reuse email delivery only; support assignment grants no Push authority. */
export type CaseStaffNoticeDeliveryInput = Pick<StaffNoticeDeliveryInput, 'noticeId' | 'recipientEmail' | 'locale'>;

export type CaseReplyInput = Readonly<{
  deliveryId: string; taxFilingCaseId: string; messageId: string; recipientUserId: string;
  membershipRevision: number; recipientEmail: string; locale: MailLocale; origin: string;
  expiresAt: Date; rendered: Readonly<{ subject: string; html: string; text: string }>;
}>;

/** The owning service supplies its saved current approval and an admitted recipient. */
export type ReviewReadyNoticeInput = Readonly<{
  event: Readonly<{
    eventId: string;
    taxFilingCaseId: string;
    returnVersionId: string;
    reviewRevision: number;
    action: 'approve';
    phase: 'approved';
    actorKind: 'staff';
  }>;
  recipientUserId: string;
  membershipRevision: number;
  recipientEmail: string;
  clientGrantId: string;
  locale: MailLocale;
  origin: string;
}>;

/** The owning Case service supplies the saved request and its current named Client. */
export type ReplacementNeededNoticeInput = Readonly<{
  replacementRequestId: string;
  taxFilingCaseId: string;
  recipientUserId: string;
  membershipRevision: number;
  recipientEmail: string;
  locale: MailLocale;
  origin: string;
}>;

/** The Case service supplies one saved private file request and its current named Client. */
export type DocumentRequestNoticeInput = Readonly<{
  fileRequestId: string;
  taxFilingCaseId: string;
  recipientUserId: string;
  membershipRevision: number;
  recipientEmail: string;
  locale: MailLocale;
  origin: string;
}>;

/** Prepared boundary for Identity's address-free practice request publication.
 * It does not issue signer authority or enable a Mail delivery kind. The caller
 * must admit the exact saved event and reject a missing protected path first. */
export type PracticeSigningRequestNoticeInput = Readonly<{
  id: string;
  deliveryMode: 'capture-only';
  taxFilingCaseId: string;
  taxpayerSubjectId: string;
  signerGrantId: string;
  signerGrantRevision: number;
  identityInputRevision: number;
  identitySubjectRevision: number;
  approvalEventId: string;
  returnVersionId: string;
  reviewRevision: number;
  form8879ArtifactVersionId: string;
  recipientUserId: string;
  membershipRevision: number;
  locale: MailLocale;
  protectedPath: string;
}>;

/** Only Identity's guarded delivery read may supply the current verified
 * address. The origin remains server-owned; this is not a send-ready API. */
export type PracticeSigningRequestDeliveryInput = PracticeSigningRequestNoticeInput & Readonly<{
  recipientEmail: string;
  origin: string;
}>;

/** Current federal acknowledgment and the Client publication grant are domain-owned. */
export type FilingUpdateNoticeInput = Readonly<{
  filingEventId: string;
  taxFilingCaseId: string;
  clientGrantId: string;
  recipientUserId: string;
  membershipRevision: number;
  recipientEmail: string;
  locale: MailLocale;
  origin: string;
}>;

export type DeliveryRecord = Readonly<
  Pick<MailDeliveryRow, 'id' | 'kind' | 'sourceId' | 'ticketId' | 'requesterUserId' | 'requesterGuestId'
    | 'recipientEmail' | 'locale' | 'origin' | 'challengeGeneration' | 'encryptedPayload' | 'expiresAt'
    | 'state' | 'attempts' | 'revision' | 'attemptToken' | 'leaseExpiresAt' | 'replayCount'>
  & Partial<Pick<MailDeliveryRow, 'taxFilingCaseId' | 'caseMessageId' | 'membershipRevision' | 'casePayloadHash'
    | 'caseReturnReviewEventId' | 'caseReturnVersionId' | 'caseReturnReviewRevision' | 'caseReturnClientGrantId' | 'caseReplacementRequestId'>>
  & { supportQueueReply?: boolean }
>;
/** Operational categories only; never provider messages or recipient data. */
export type DeliverySkipReason =
  | 'expired' | 'superseded' | 'consumed' | 'revoked' | 'recipient-unavailable'
  | 'origin-mismatch' | 'source-unavailable';
export type DeliveryFailureCode = 'transport-failed' | 'payload-invalid' | 'attempts-exhausted' | 'eligibility-unavailable' | 'interrupted';
export type DeliveryOutcome = Readonly<{
  deliveryId: string; state: 'accepted' | 'skipped' | 'failed' | 'already-terminal';
  reason?: DeliverySkipReason | DeliveryFailureCode;
}>;

export const deliveryQueueName = 'application-mail';
export const deliveryMaximumAttempts = 6;
export const staffNoticeQueueName = 'application-staff-notice';
export const staffNoticeMaximumAttempts = 3;
export const deliveryReviewReason = 'provider-acceptance-uncertain';
