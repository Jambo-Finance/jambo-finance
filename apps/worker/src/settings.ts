import { canonicalOrigin } from '@jambo-finance/mail/config';
import { readDeliveryKey } from '@jambo-finance/mail/crypto';
import { readSesSettings } from '@jambo-finance/mail/transport';

export function readWorkerSettings(environment: NodeJS.ProcessEnv) {
  const databaseUrl = environment.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error('DATABASE_URL is required for the mail worker.');
  const pollSeconds = Number(environment.MAIL_POLL_SECONDS);
  if (!Number.isInteger(pollSeconds) || pollSeconds < 1 || pollSeconds > 300) throw new Error('MAIL_POLL_SECONDS must explicitly select an interval from 1 to 300 seconds.');
  return { databaseUrl, pollSeconds, origin: canonicalOrigin(environment.PUBLIC_APP_ORIGIN ?? ''),
    deliveryKey: readDeliveryKey(environment.MAIL_DELIVERY_KEY), ses: readSesSettings(environment) };
}
