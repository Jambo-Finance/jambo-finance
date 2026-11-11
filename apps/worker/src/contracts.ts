import type { DeliveryFailureCode, DeliveryOutcome, DeliveryRecord, DeliverySkipReason } from '@jambo-finance/mail/contracts';
import type { EmailMessage } from '@jambo-finance/mail/transport';

export interface DeliveryRepository {
  /** Atomically claim with a committed attempt token. Null is terminal/missing.
   * A live attempt must throw rather than acknowledge another worker's job. */
  claim(deliveryId: string): Promise<DeliveryRecord | null>;
  eligibility(record: DeliveryRecord): Promise<DeliverySkipReason | null>;
  accepted(record: DeliveryRecord, providerMessageId: string): Promise<boolean>;
  skipped(record: DeliveryRecord, reason: DeliverySkipReason): Promise<boolean>;
  failed(record: DeliveryRecord, code: DeliveryFailureCode, terminal: boolean): Promise<boolean>;
}
export type SafeLog = (event: Readonly<{ event: string; deliveryId?: string; state?: DeliveryOutcome['state']; reason?: string }>) => void;
export type MailSender = (message: EmailMessage, signal?: AbortSignal) => Promise<string | undefined>;
