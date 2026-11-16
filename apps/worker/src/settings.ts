import { createECDH } from 'node:crypto';
import { canonicalOrigin, staffPushKey } from '@jambo-finance/mail/config';
import { readDeliveryKey } from '@jambo-finance/mail/crypto';
import { readZeptoMailSettings } from '@jambo-finance/mail/transport';
import { requireMailWakeSocketPath } from '@jambo-finance/mail/wake';

function integerSetting(value: string | undefined, name: string, maximum: number, fallback?: number) {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!value || !/^[1-9]\d*$/.test(value) || Number(value) > maximum) {
    throw new Error(`${name} must select an integer from 1 to ${maximum}.`);
  }
  return Number(value);
}

export function readWorkerSettings(environment: NodeJS.ProcessEnv) {
  const databaseUrl = environment.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error('DATABASE_URL is required for the mail worker.');
  const pollSeconds = integerSetting(environment.MAIL_POLL_SECONDS, 'MAIL_POLL_SECONDS', 300);
  const concurrency = integerSetting(environment.MAIL_WORKER_CONCURRENCY, 'MAIL_WORKER_CONCURRENCY', 32, 1);
  const sendStartsPerSecond = integerSetting(environment.MAIL_SEND_STARTS_PER_SECOND, 'MAIL_SEND_STARTS_PER_SECOND', 100, 1);
  const socketPath = requireMailWakeSocketPath(environment.MAIL_WAKE_SOCKET_PATH ?? '');
  const origin = canonicalOrigin(environment.PUBLIC_APP_ORIGIN ?? '');
  const zeptoMail = readZeptoMailSettings(environment);
  const staffNotices = environment.STAFF_NOTICE_DELIVERY_ENABLED === 'true';
  const pushRequested = staffNotices && environment.STAFF_WEB_PUSH_ENABLED === 'true';
  const push = pushRequested ? readStaffPushSettings(environment) : null;
  return { databaseUrl, pollSeconds, concurrency, sendStartsPerSecond, socketPath, origin, zeptoMail,
    staffNotices, push, invalidPushConfiguration: pushRequested && push === null,
    deliveryKey: readDeliveryKey(environment.MAIL_DELIVERY_KEY) };
}

function readStaffPushSettings(environment: NodeJS.ProcessEnv) {
  const publicKey = staffPushKey(environment.STAFF_WEB_PUSH_PUBLIC_KEY, 65);
  const privateKey = staffPushKey(environment.STAFF_WEB_PUSH_PRIVATE_KEY, 32);
  const subject = environment.STAFF_WEB_PUSH_SUBJECT;
  if (!publicKey || !privateKey || !subject
    || !/^mailto:[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/.test(subject)) return null;
  const key = createECDH('prime256v1');
  const privateBytes = Buffer.from(privateKey, 'base64url');
  try {
    key.setPrivateKey(privateBytes);
    if (key.getPublicKey('base64url') !== publicKey) return null;
  } catch { return null; }
  finally { privateBytes.fill(0); }
  return { publicKey, privateKey, subject };
}
