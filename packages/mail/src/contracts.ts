export type MailLocale = 'en' | 'sw';
export type SupportNoticeKind = 'received' | 'staff-reply' | 'resolved';
export type DeliveryKind = 'proof-code' | SupportNoticeKind;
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

export type DeliveryRecord = Readonly<{
  id: string; kind: DeliveryKind; sourceId: string; ticketId: string;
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
