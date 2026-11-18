export type MailLocale = 'en' | 'sw';
export type SupportNoticeKind = 'received' | 'staff-reply' | 'resolved';
export type DeliveryKind = 'proof-code' | SupportNoticeKind | 'support-queue' | 'case-reply' | 'case-support-queue';

export const supportQueueAddress = 'support@jambofinance.com';
export const generalSupportQueueAddress = supportQueueAddress;
export type DeliveryState = 'pending' | 'sending' | 'accepted' | 'skipped' | 'failed';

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
export type CaseSupportQueueNoticeInput = Readonly<{
  taxFilingCaseId: string; messageId: string; locale: MailLocale; origin: string;
}>;

export type CaseReplyInput = Readonly<{
  deliveryId: string; taxFilingCaseId: string; messageId: string; recipientUserId: string;
  membershipRevision: number; recipientEmail: string; locale: MailLocale; origin: string;
  expiresAt: Date; rendered: Readonly<{ subject: string; html: string; text: string }>;
}>;

export type DeliveryRecord = Readonly<{
  id: string; kind: DeliveryKind; sourceId: string; ticketId: string | null;
  taxFilingCaseId?: string | null; caseMessageId?: string | null; membershipRevision?: number | null; casePayloadHash?: string | null;
  requesterUserId: string | null; requesterGuestId: string | null;
  recipientEmail: string; locale: MailLocale; origin: string;
  challengeGeneration: number | null; encryptedPayload: string | null;
  expiresAt: Date | null; state: DeliveryState; attempts: number; revision: number;
  attemptToken: string | null; leaseExpiresAt: Date | null; replayCount: number;
}>;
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
