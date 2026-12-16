import { createECDH } from 'node:crypto';
import { canonicalOrigin, staffPushKey } from '@jambo-finance/mail/config';
import { readDeliveryKey } from '@jambo-finance/mail/crypto';
import { readZeptoMailSettings } from '@jambo-finance/mail/transport';
import { requireMailWakeSocketPath } from '@jambo-finance/mail/wake';
import { readCaseLarkImapPassword } from '@jambo-finance/case-mailbox/lark';
import { readZeptoMailReferenceSettings } from './zeptomail-reference.js';

export type CaseReferenceCaptureSettings = Readonly<{
  databaseUrl: string; since: Date; fromAddress: string;
  clientId: string; clientSecret: string; refreshToken: string; mailAgentKey: string;
}>;

/** One pure parser for runtime, direct capture construction and readiness. */
export function requireCaseReferenceDatabaseUrl(value: string, outboundDatabaseUrl?: string): string {
  try {
    if (typeof value !== 'string' || value !== value.trim()) throw new Error();
    const candidate = new URL(value);
    const username = decodeURIComponent(candidate.username);
    if (!['postgres:', 'postgresql:'].includes(candidate.protocol) || !username || !candidate.hostname
      || !candidate.pathname || candidate.pathname === '/' || candidate.hash) throw new Error();
    const queryKeys = new Set<string>();
    for (const [name, setting] of candidate.searchParams) {
      if (queryKeys.has(name) || name === 'sslmode' && setting !== 'verify-full'
        || name === 'channel_binding' && !['require', 'prefer'].includes(setting)
        || !['sslmode', 'channel_binding'].includes(name)) throw new Error();
      queryKeys.add(name);
    }
    if (candidate.searchParams.get('sslmode') !== 'verify-full') throw new Error();
    if (outboundDatabaseUrl !== undefined) {
      const outbound = new URL(outboundDatabaseUrl), outboundUsername = decodeURIComponent(outbound.username);
      if (!outboundUsername || username === outboundUsername || candidate.hostname !== outbound.hostname
        || (candidate.port || '5432') !== (outbound.port || '5432') || candidate.pathname !== outbound.pathname) throw new Error();
    }
    return value;
  } catch { throw new Error('Invalid Case reference capture database configuration.'); }
}

function caseReferenceCaptureSettings(environment: NodeJS.ProcessEnv,
  outboundDatabaseUrl: string, fromAddress: string): CaseReferenceCaptureSettings | null {
  const reader = readZeptoMailReferenceSettings(environment);
  const requested = environment.CASE_EMAIL_REFERENCE_CAPTURE_ENABLED;
  if (requested !== undefined && requested !== 'true' && requested !== 'false') {
    throw new Error('Invalid Case reference capture configuration.');
  }
  let since: Date | undefined;
  const sinceValue = environment.CASE_EMAIL_REFERENCE_CAPTURE_SINCE;
  if (sinceValue !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(sinceValue)) {
      throw new Error('Invalid Case reference capture configuration.');
    }
    since = new Date(sinceValue);
    if (!Number.isFinite(since.getTime()) || since.toISOString().replace('.000Z', 'Z') !== sinceValue.replace('.000Z', 'Z')) {
      throw new Error('Invalid Case reference capture configuration.');
    }
  }
  const databaseUrl = environment.CASE_EMAIL_REFERENCE_DATABASE_URL;
  if (databaseUrl !== undefined) requireCaseReferenceDatabaseUrl(databaseUrl, outboundDatabaseUrl);
  if (requested !== 'true') return null;
  if (!reader?.mailAgentKey || !databaseUrl || !since) throw new Error('Incomplete Case reference capture configuration.');
  return Object.freeze({ ...reader, mailAgentKey: reader.mailAgentKey, databaseUrl, since, fromAddress });
}

function integerSetting(value: string | undefined, name: string, maximum: number, fallback?: number) {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!value || !/^[1-9]\d*$/.test(value) || Number(value) > maximum) {
    throw new Error(`${name} must select an integer from 1 to ${maximum}.`);
  }
  return Number(value);
}

function parseWorkerSettings(environment: NodeJS.ProcessEnv, documentProcessingOnly: boolean) {
  const databaseUrl = environment.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error('DATABASE_URL is required for the mail worker.');
  // Preparation only: validate an optional credential, but do not return it,
  // create a mailbox client or enable polling/import from ordinary startup.
  if (!documentProcessingOnly) readCaseLarkImapPassword(environment);
  const pollSeconds = integerSetting(environment.MAIL_POLL_SECONDS, 'MAIL_POLL_SECONDS', 300);
  const concurrency = integerSetting(environment.MAIL_WORKER_CONCURRENCY, 'MAIL_WORKER_CONCURRENCY', 32, 1);
  if (documentProcessingOnly) {
    if (environment.CASE_NOTICE_READER_SOCKET_PATH !== undefined) throw new Error('Document-only processing cannot use a Case notice reader.');
    const documentSocket = environment.JAMBO_DOCUMENT_WAKE_SOCKET_PATH;
    if (documentSocket !== undefined && environment.MAIL_WAKE_SOCKET_PATH !== undefined) {
      throw new Error('The document worker requires its own wake socket.');
    }
    const documentChecks = environment.JAMBO_LOCAL_DOCUMENT_CHECK_CONCURRENCY;
    if (documentChecks !== undefined && documentChecks !== '1'
      && (documentChecks !== '2' || environment.NODE_ENV !== 'development')) {
      throw new Error('Two document checks require an explicit development document-only worker.');
    }
    return { databaseUrl, pollSeconds, concurrency,
      ...(documentChecks === '2' ? { parallelDocumentChecks: true as const } : {}),
      ...(documentSocket !== undefined ? { recoverMissedDocumentWake: true as const } : {}),
      socketPath: requireMailWakeSocketPath(documentSocket ?? environment.MAIL_WAKE_SOCKET_PATH ?? ''),
      origin: canonicalOrigin(environment.PUBLIC_APP_ORIGIN ?? ''), documentProcessingOnly: true as const };
  }
  const sendStartsPerSecond = integerSetting(environment.MAIL_SEND_STARTS_PER_SECOND, 'MAIL_SEND_STARTS_PER_SECOND', 100, 1);
  const socketPath = requireMailWakeSocketPath(environment.MAIL_WAKE_SOCKET_PATH ?? '');
  const caseNoticeReaderSocketPath = environment.CASE_NOTICE_READER_SOCKET_PATH === undefined
    ? undefined : requireMailWakeSocketPath(environment.CASE_NOTICE_READER_SOCKET_PATH);
  if (caseNoticeReaderSocketPath === socketPath) throw new Error('Case notice reads require a separate private socket.');
  const origin = canonicalOrigin(environment.PUBLIC_APP_ORIGIN ?? '');
  const zeptoMail = readZeptoMailSettings(environment);
  const referenceCapture = caseReferenceCaptureSettings(environment, databaseUrl, zeptoMail.fromAddress);
  const staffNotices = environment.STAFF_NOTICE_DELIVERY_ENABLED === 'true';
  const pushRequested = staffNotices && environment.STAFF_WEB_PUSH_ENABLED === 'true';
  const push = pushRequested ? readStaffPushSettings(environment) : null;
  return { databaseUrl, pollSeconds, concurrency, sendStartsPerSecond, socketPath, origin, zeptoMail,
    ...(caseNoticeReaderSocketPath === undefined ? {} : { caseNoticeReaderSocketPath }),
    staffNotices, push, referenceCapture, invalidPushConfiguration: pushRequested && push === null,
    deliveryKey: readDeliveryKey(environment.MAIL_DELIVERY_KEY) };
}

export type WorkerSettings = ReturnType<typeof parseWorkerSettings>;
export type DocumentWorkerSettings = Extract<WorkerSettings, { documentProcessingOnly: true }>;
export type MailWorkerSettings = Exclude<WorkerSettings, DocumentWorkerSettings>;

export function readWorkerSettings(environment: NodeJS.ProcessEnv,
  options: Readonly<{ documentProcessingOnly: true }>): DocumentWorkerSettings;
export function readWorkerSettings(environment: NodeJS.ProcessEnv,
  options?: Readonly<{ documentProcessingOnly?: false }>): MailWorkerSettings;
export function readWorkerSettings(environment: NodeJS.ProcessEnv,
  options: Readonly<{ documentProcessingOnly?: boolean }> = {}): WorkerSettings {
  if (options.documentProcessingOnly !== undefined && typeof options.documentProcessingOnly !== 'boolean') {
    throw new Error('Invalid document worker mode.');
  }
  return parseWorkerSettings(environment, options.documentProcessingOnly === true);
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
