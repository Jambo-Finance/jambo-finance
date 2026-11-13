import type { DeliveryFailureCode, DeliveryOutcome, DeliveryRecord, DeliverySkipReason } from '@jambo-finance/mail/contracts';
import type { EmailMessage } from '@jambo-finance/mail/transport';

export interface DeliveryRepository {
  /** Claim a delivery, identify a review hold, or return null for other terminal rows.
   * A live attempt must throw rather than acknowledge another worker's job. */
  claim(deliveryId: string): Promise<DeliveryRecord | 'review-required' | null>;
  eligibility(record: DeliveryRecord): Promise<DeliverySkipReason | null>;
  accepted(record: DeliveryRecord, providerMessageId: string): Promise<boolean>;
  skipped(record: DeliveryRecord, reason: DeliverySkipReason): Promise<boolean>;
  failed(record: DeliveryRecord, code: DeliveryFailureCode, terminal: boolean): Promise<boolean>;
}
export type SafeLog = (event: Readonly<{
  event: string; deliveryId?: string; state?: DeliveryOutcome['state']; reason?: string; httpStatus?: number;
}>) => void;
export type MailSender = (message: EmailMessage, signal?: AbortSignal) => Promise<string | undefined>;
