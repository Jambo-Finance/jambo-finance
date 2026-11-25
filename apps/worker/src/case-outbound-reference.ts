import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { Client } from 'pg';
import { PgBoss } from 'pg-boss';
import { requireUuid } from '@jambo-finance/mail/config';
import { taxFilingCaseReplyAddress } from '@jambo-finance/mail/contracts';
import { inspectCaseOutboundMime, normalizeCaseEmailAddress, normalizeCaseMessageId } from '@jambo-finance/case-mailbox/inspection';
import type { CaseDeliveredReference } from '@jambo-finance/case-mailbox/records';
import type { CaseRawMailReceipt } from '@jambo-finance/case-mailbox/raw-custody';
import { createCaseOutboundReferenceRepository, type AcceptedCaseDelivery, type AcceptedCaseProviderDelivery,
  type CaseOutboundReferenceRecord, type CaseProviderReferenceRecord } from './case-outbound-reference-repository.js';
import { createZeptoMailReferenceReader, ZeptoMailReferenceError, type ZeptoMailReferenceSettings } from './zeptomail-reference.js';
import type { CaseMailboxConnection } from '@jambo-finance/case-mailbox/state';
import { mailQueueSchema } from '@jambo-finance/mail/migrations';
import { caseReferenceQueueName, validateCaseReferenceQueue } from './case-reference-jobs.js';
import { requireCaseReferenceDatabaseUrl } from './settings.js';

const maximumRawBytes = 1024 * 1024;
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const scopeId = /^[a-z0-9][a-z0-9-]{0,79}$/;
const profileId = /^[a-z0-9][a-z0-9-]{0,127}$/;
const sha256 = /^[a-f0-9]{64}$/;
type Failure = 'CONFIGURATION' | 'INPUT' | 'SOURCE' | 'NOT_ACCEPTED' | 'MIME' | 'CUSTODY' | 'INDEX' | 'ABORTED';
export class CaseOutboundReferenceError extends Error {
  readonly code: string;
  constructor(reason: Failure) {
    super(`CASE_OUTBOUND_REFERENCE_${reason}`);
    this.name = 'CaseOutboundReferenceError';
    this.code = this.message;
  }
}
function fail(reason: Failure): never { throw new CaseOutboundReferenceError(reason); }
const check = (signal: AbortSignal) => { if (signal.aborted) fail('ABORTED'); };
const bounded = (signal?: AbortSignal) => signal
  ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
async function guarded<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  check(signal);
  let abort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(new CaseOutboundReferenceError('ABORTED'));
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    check(signal);
    const value = await Promise.race([Promise.resolve().then(() => { check(signal); return work(); }), stopped]);
    check(signal);
    return value;
  } finally { if (abort) signal.removeEventListener('abort', abort); }
}
type OriginalSource = Readonly<{
  profileId: string;
  readOriginal(delivery: AcceptedCaseDelivery, signal: AbortSignal): Promise<Readonly<{ bytes: Buffer; sha256: string }>>;
}>;
type Options = Readonly<{
  scope: Readonly<{ mailbox: string; folder: 'INBOX' }>;
  fromAddress: string;
  sourceProfileId: string;
  source: OriginalSource;
  custody: Readonly<{
    preserveRaw(input: Readonly<{ mailbox: string; sha256: string; bytes: Buffer }>, signal?: AbortSignal): Promise<CaseRawMailReceipt>;
    restoreRaw(receipt: CaseRawMailReceipt, signal?: AbortSignal): Promise<Buffer>;
  }>;
  repository: Readonly<{
    readAccepted(deliveryId: string, signal?: AbortSignal): Promise<AcceptedCaseDelivery | null>;
    record(input: CaseOutboundReferenceRecord, signal?: AbortSignal): Promise<CaseOutboundReferenceRecord>;
    lookup(input: Readonly<{ mailbox: string; parent: string }>, signal?: AbortSignal): Promise<readonly CaseOutboundReferenceRecord[]>;
  }>;
}>;

/** An operator-controlled provider export folder, never an upload/request path.
 * The operator obtains each original .eml from Zoho and independently pairs its
 * exact receipt/hash in <delivery UUID>.json. Private ownership/modes prevent an
 * untrusted application user from supplying the source. No credentials, network
 * requests, sending, directory scans or provider-ID-to-RFC conversions occur. */
export function createCaseProviderExportSource(options: Readonly<{ directory: string; profileId: string }>): OriginalSource {
  if (!options || typeof options.directory !== 'string' || !isAbsolute(options.directory)
    || !profileId.test(options.profileId ?? '') || typeof process.getuid !== 'function') fail('CONFIGURATION');
  const directory = options.directory, configuredProfile = options.profileId, owner = process.getuid();
  async function readPrivate(name: string, maximum: number, signal: AbortSignal) {
    check(signal);
    const directoryStat = await lstat(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || directoryStat.uid !== owner
      || (directoryStat.mode & 0o077) !== 0) fail('SOURCE');
    check(signal);
    const handle = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== owner || (stat.mode & 0o077) !== 0
        || stat.size < 1 || stat.size > maximum) fail('SOURCE');
      const bytes = Buffer.alloc(maximum + 1);
      let length = 0;
      while (length < bytes.length) {
        check(signal);
        const part = await handle.read(bytes, length, bytes.length - length, null);
        if (!part.bytesRead) break;
        length += part.bytesRead;
      }
      check(signal);
      if (length !== stat.size || length > maximum) fail('SOURCE');
      return Buffer.from(bytes.subarray(0, length));
    } finally { await handle.close(); }
  }
  return Object.freeze({
    profileId: configuredProfile,
    async readOriginal(delivery: AcceptedCaseDelivery, signal: AbortSignal) {
      try {
        requireUuid(delivery?.deliveryId);
        const identity = delivery.deliveryId.toLowerCase();
        const manifest = JSON.parse((await readPrivate(`${identity}.json`, 2048, signal)).toString('utf8')) as Record<string, unknown>;
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)
          || Object.keys(manifest).length !== 3 || manifest.deliveryId !== delivery.deliveryId
          || manifest.providerMessageId !== delivery.providerMessageId || typeof manifest.sha256 !== 'string'
          || !sha256.test(manifest.sha256)) fail('SOURCE');
        const bytes = await readPrivate(`${identity}.eml`, maximumRawBytes, signal);
        if (hash(bytes) !== manifest.sha256) fail('SOURCE');
        return Object.freeze({ bytes, sha256: manifest.sha256 });
      } catch { fail(signal.aborted ? 'ABORTED' : 'SOURCE'); }
    },
  });
}

/** Independent capture/recovery work, deliberately separate from mail sending.
 * A failure here cannot turn accepted mail into a retry or dispatch another email.
 * Source/custody/repository capabilities are installed only by trusted composition. */
export function createCaseOutboundReferenceCapture(options: Options) {
  const mailbox = options?.scope?.mailbox, sourceProfileId = options?.sourceProfileId;
  const fromAddress = normalizeCaseEmailAddress(options?.fromAddress);
  if (typeof mailbox !== 'string' || !scopeId.test(mailbox) || options.scope.folder !== 'INBOX'
    || !fromAddress || fromAddress !== options.fromAddress || typeof sourceProfileId !== 'string'
    || !profileId.test(sourceProfileId) || options.source?.profileId !== sourceProfileId
    || typeof options.source?.readOriginal !== 'function' || typeof options.custody?.preserveRaw !== 'function'
    || typeof options.custody?.restoreRaw !== 'function' || typeof options.repository?.readAccepted !== 'function'
    || typeof options.repository?.record !== 'function' || typeof options.repository?.lookup !== 'function') fail('CONFIGURATION');
  const source = options.source.readOriginal.bind(options.source);
  const preserve = options.custody.preserveRaw.bind(options.custody), restore = options.custody.restoreRaw.bind(options.custody);
  const repository = options.repository;
  const expected = (delivery: AcceptedCaseDelivery) => ({ deliveryId: delivery.deliveryId,
    fromAddress, recipientEmail: delivery.recipientEmail, replyToAddress: taxFilingCaseReplyAddress });
  const reference = (record: CaseOutboundReferenceRecord): CaseDeliveredReference => Object.freeze({
    kind: 'delivered-rfc', mailbox, messageId: record.messageId, rawSha256: record.rawSha256,
    deliveryId: record.deliveryId, recipientEmail: record.recipientEmail, expiresAt: new Date(record.expiresAt),
  });
  const receipt = (record: CaseOutboundReferenceRecord): CaseRawMailReceipt => Object.freeze({
    storeId: record.rawStoreId, objectKey: record.rawObjectKey, objectVersion: record.rawObjectVersion,
    byteCount: record.rawByteCount, sha256: record.rawSha256,
  });
  function validateDelivery(value: AcceptedCaseDelivery, deliveryId?: string) {
    requireUuid(value?.deliveryId);
    if (deliveryId !== undefined && value.deliveryId !== deliveryId
      || typeof value.providerMessageId !== 'string' || !/^zeptomail:[A-Za-z0-9._:-]{1,502}$/.test(value.providerMessageId)
      || normalizeCaseEmailAddress(value.recipientEmail) !== value.recipientEmail
      || !(value.expiresAt instanceof Date) || !Number.isFinite(value.expiresAt.getTime())) fail('INDEX');
    return Object.freeze({ deliveryId: value.deliveryId, providerMessageId: value.providerMessageId,
      recipientEmail: value.recipientEmail, expiresAt: new Date(value.expiresAt) });
  }
  async function inspect(bytes: Buffer, delivery: AcceptedCaseDelivery, signal: AbortSignal) {
    check(signal);
    const inspected = await guarded(() => inspectCaseOutboundMime(bytes, expected(delivery)), signal);
    check(signal);
    if (!inspected || inspected.rawSha256 !== hash(bytes) || inspected.byteCount !== bytes.length) fail('MIME');
    return inspected;
  }
  return Object.freeze({
    async captureDelivery(deliveryId: string, signal?: AbortSignal): Promise<CaseDeliveredReference> {
      const operation = bounded(signal);
      try {
        requireUuid(deliveryId); check(operation);
        const row = await guarded(() => repository.readAccepted(deliveryId, operation), operation);
        check(operation);
        if (!row) fail('NOT_ACCEPTED');
        const delivery = validateDelivery(row, deliveryId);
        const original = await guarded(() => source(Object.freeze({ ...delivery, expiresAt: new Date(delivery.expiresAt) }), operation), operation);
        check(operation);
        if (!Buffer.isBuffer(original?.bytes) || original.bytes.length < 1 || original.bytes.length > maximumRawBytes
          || typeof original.sha256 !== 'string' || !sha256.test(original.sha256)) fail('SOURCE');
        const bytes = Buffer.from(original.bytes), rawSha256 = original.sha256;
        if (hash(bytes) !== rawSha256) fail('SOURCE');
        const inspected = await inspect(bytes, delivery, operation);
        const pinned = await guarded(() => preserve({ mailbox, sha256: rawSha256, bytes }, operation), operation);
        check(operation);
        const verified = await guarded(() => restore(pinned, operation), operation);
        check(operation);
        if (!Buffer.isBuffer(verified) || verified.length !== bytes.length || hash(verified) !== rawSha256
          || pinned.sha256 !== rawSha256 || pinned.byteCount !== bytes.length) fail('CUSTODY');
        const intended = Object.freeze({ ...delivery, expiresAt: new Date(delivery.expiresAt), mailbox, messageId: inspected.messageId,
          rawSha256, rawStoreId: pinned.storeId, rawObjectKey: pinned.objectKey,
          rawObjectVersion: pinned.objectVersion, rawByteCount: pinned.byteCount, sourceProfileId });
        const originalExpiry = delivery.expiresAt.getTime();
        const saved = await guarded(() => repository.record(intended, operation), operation);
        check(operation);
        validateDelivery(saved, deliveryId);
        if (saved.expiresAt.getTime() !== originalExpiry || Object.keys(intended).some(key => key !== 'expiresAt'
          && intended[key as keyof CaseOutboundReferenceRecord] !== saved[key as keyof CaseOutboundReferenceRecord])) fail('INDEX');
        return reference(saved);
      } catch (error) {
        if (operation.aborted) fail('ABORTED');
        throw error instanceof CaseOutboundReferenceError ? error : new CaseOutboundReferenceError('INDEX');
      }
    },
    async lookup(input: Readonly<{ mailbox: string; parent: string }>, signal?: AbortSignal): Promise<readonly CaseDeliveredReference[]> {
      const operation = bounded(signal), parent = normalizeCaseMessageId(input?.parent);
      if (input?.mailbox !== mailbox || !parent) return [];
      try {
        check(operation);
        const rows = await guarded(() => repository.lookup({ mailbox, parent }, operation), operation);
        check(operation);
        if (!Array.isArray(rows) || rows.length > 2) fail('INDEX');
        const snapshots = rows.map(row => Object.freeze({ ...row, ...validateDelivery(row) }));
        const found: CaseDeliveredReference[] = [];
        for (const row of snapshots) {
          check(operation);
          if (row.mailbox !== mailbox || row.messageId !== parent || row.sourceProfileId !== sourceProfileId
            || !sha256.test(row.rawSha256)) fail('INDEX');
          const bytes = await guarded(() => restore(receipt(row), operation), operation);
          check(operation);
          if (!Buffer.isBuffer(bytes) || bytes.length !== row.rawByteCount || hash(bytes) !== row.rawSha256) fail('CUSTODY');
          const inspected = await inspect(bytes, row, operation);
          if (inspected.messageId !== parent) fail('MIME');
          found.push(reference(row));
        }
        return Object.freeze(found);
      } catch (error) {
        if (operation.aborted) fail('ABORTED');
        throw error instanceof CaseOutboundReferenceError ? error : new CaseOutboundReferenceError('INDEX');
      }
    },
  });
}

export type CaseProviderReferenceRuntimeSettings = ZeptoMailReferenceSettings & Readonly<{
  mailAgentKey: string; fromAddress: string; databaseUrl: string; since: Date;
}>;
type ProviderRepository = Pick<ReturnType<typeof createCaseOutboundReferenceRepository>,
  'readAcceptedProvider' | 'recordProvider' | 'lookupReferences' | 'lookupReferencesInTransaction'>;
type ProviderReader = ReturnType<typeof createZeptoMailReferenceReader>;
type ProviderCaptureOptions = Readonly<{
  scope: Readonly<{ mailbox: string; folder: 'INBOX' }>;
  sourceProfileId: string; fromAddress: string; mailAgentKey: string; since: Date;
  repository: ProviderRepository; reader: Pick<ProviderReader, 'read'>;
}>;
const referenceDates = ['expiresAt', 'acceptedAt', 'createdAt', 'processedAt', 'deliveredAt'] as const;
const referenceStrings = ['evidenceKind', 'mailbox', 'deliveryId', 'providerMessageId', 'recipientEmail',
  'messageId', 'sourceProfileId', 'providerEmailReference', 'mailAgentKey', 'fromAddress'] as const;
const finite = (value: unknown): value is Date => value instanceof Date && Number.isFinite(value.getTime());

/** API metadata is a separate proof kind. It cannot stand in for an original
 * MIME object. No email-sending or delivery-state mutation capability is accepted. */
export function createCaseProviderReferenceCapture(options: ProviderCaptureOptions) {
  const mailbox = options?.scope?.mailbox, sourceProfileId = options?.sourceProfileId;
  const since = finite(options?.since) ? options.since.getTime() : NaN;
  const fromAddress = options?.fromAddress, mailAgentKey = options?.mailAgentKey;
  if (typeof mailbox !== 'string' || !scopeId.test(mailbox) || options.scope.folder !== 'INBOX'
    || !profileId.test(sourceProfileId ?? '') || normalizeCaseEmailAddress(fromAddress) !== fromAddress
    || typeof mailAgentKey !== 'string' || !/^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+){2}$/.test(mailAgentKey)
    || !Number.isFinite(since) || typeof options.reader?.read !== 'function'
    || ['readAcceptedProvider', 'recordProvider', 'lookupReferences', 'lookupReferencesInTransaction']
      .some(name => typeof options.repository?.[name as keyof ProviderRepository] !== 'function')) fail('CONFIGURATION');
  const repository = options.repository, reader = options.reader;
  function deliverySnapshot(value: AcceptedCaseProviderDelivery, id: string) {
    requireUuid(value?.deliveryId);
    if (value.deliveryId !== id || !/^zeptomail:[A-Za-z0-9._:-]{1,502}$/.test(value.providerMessageId)
      || normalizeCaseEmailAddress(value.recipientEmail) !== value.recipientEmail
      || !['expiresAt', 'acceptedAt', 'createdAt', 'databaseNow'].every(name => finite(value[name as keyof AcceptedCaseProviderDelivery]))
      || value.acceptedAt < value.createdAt || value.expiresAt <= value.databaseNow) fail('INDEX');
    return Object.freeze({ deliveryId: id, providerMessageId: value.providerMessageId,
      recipientEmail: value.recipientEmail, expiresAt: new Date(value.expiresAt),
      acceptedAt: new Date(value.acceptedAt), createdAt: new Date(value.createdAt), databaseNow: new Date(value.databaseNow) });
  }
  function reference(value: CaseProviderReferenceRecord, parent?: string): CaseDeliveredReference {
    if (!value || value.evidenceKind !== 'zeptomail-api-rfc' || value.mailbox !== mailbox
      || value.sourceProfileId !== sourceProfileId || value.fromAddress !== fromAddress || value.mailAgentKey !== mailAgentKey
      || normalizeCaseMessageId(value.messageId) !== value.messageId || parent !== undefined && value.messageId !== parent
      || value.providerEmailReference !== value.messageId.slice(1, -1)
      || normalizeCaseEmailAddress(value.recipientEmail) !== value.recipientEmail
      || !/^zeptomail:[A-Za-z0-9._:-]{1,502}$/.test(value.providerMessageId)
      || !referenceDates.every(name => finite(value[name])) || value.acceptedAt.getTime() < since
      || value.expiresAt <= value.acceptedAt || value.acceptedAt < value.createdAt) fail('INDEX');
    requireUuid(value.deliveryId);
    return Object.freeze({ kind: 'zeptomail-api-rfc', mailbox, messageId: value.messageId,
      deliveryId: value.deliveryId, providerMessageId: value.providerMessageId, recipientEmail: value.recipientEmail,
      expiresAt: new Date(value.expiresAt), sourceProfileId, providerEmailReference: value.providerEmailReference,
      mailAgentKey, fromAddress, processedAt: new Date(value.processedAt), deliveredAt: new Date(value.deliveredAt) });
  }
  function references(rows: readonly unknown[], parent: string) {
    if (!Array.isArray(rows) || rows.length > 2) fail('INDEX');
    // A MIME row cannot be silently dropped to create a unique API match. Its
    // original-custody composition remains a separate, existing capability.
    return Object.freeze(rows.map(row => reference(row as CaseProviderReferenceRecord, parent)));
  }
  return Object.freeze({
    async captureDelivery(id: string, signal?: AbortSignal): Promise<CaseDeliveredReference | null> {
      const operation = bounded(signal);
      try {
        requireUuid(id); check(operation);
        const accepted = await guarded(() => repository.readAcceptedProvider(id, operation), operation);
        if (!accepted) return null; // No longer accepted/eligible; never queue another email.
        const delivery = deliverySnapshot(accepted, id);
        if (delivery.acceptedAt.getTime() < since) return null;
        const expected = { expiry: delivery.expiresAt.getTime(), accepted: delivery.acceptedAt.getTime(),
          created: delivery.createdAt.getTime(), provider: delivery.providerMessageId, recipient: delivery.recipientEmail };
        const evidence = await guarded(() => reader.read({ ...delivery,
          expiresAt: new Date(expected.expiry), acceptedAt: new Date(expected.accepted),
          createdAt: new Date(expected.created), databaseNow: new Date(delivery.databaseNow) }, operation), operation);
        if (!evidence || evidence.kind !== 'zeptomail-api-rfc' || evidence.deliveryId !== id
          || evidence.providerMessageId !== expected.provider || evidence.recipientEmail !== expected.recipient
          || !finite(evidence.expiresAt) || evidence.expiresAt.getTime() !== expected.expiry
          || !finite(evidence.acceptedAt) || evidence.acceptedAt.getTime() !== expected.accepted
          || !finite(evidence.createdAt) || evidence.createdAt.getTime() !== expected.created) fail('SOURCE');
        const intended: CaseProviderReferenceRecord = Object.freeze({ evidenceKind: 'zeptomail-api-rfc', mailbox,
          deliveryId: id, providerMessageId: expected.provider, recipientEmail: expected.recipient,
          expiresAt: new Date(expected.expiry), acceptedAt: new Date(expected.accepted), createdAt: new Date(expected.created),
          sourceProfileId, messageId: evidence.messageId, providerEmailReference: evidence.emailReference,
          mailAgentKey: evidence.mailAgentKey, fromAddress: evidence.fromAddress,
          processedAt: new Date(evidence.processedAt), deliveredAt: new Date(evidence.deliveredAt) });
        reference(intended);
        const strings = referenceStrings.map(name => intended[name]), dates = referenceDates.map(name => intended[name].getTime());
        const saved = await guarded(() => repository.recordProvider(intended, operation), operation);
        if (referenceStrings.some((name, index) => saved[name] !== strings[index])
          || referenceDates.some((name, index) => !finite(saved[name]) || saved[name].getTime() !== dates[index])) fail('INDEX');
        return reference(saved);
      } catch (error) {
        if (operation.aborted) fail('ABORTED');
        throw error instanceof CaseOutboundReferenceError || error instanceof ZeptoMailReferenceError
          ? error : new CaseOutboundReferenceError('SOURCE');
      }
    },
    async lookup(input: Readonly<{ mailbox: string; parent: string }>, signal?: AbortSignal) {
      const operation = bounded(signal), parent = normalizeCaseMessageId(input?.parent);
      if (input?.mailbox !== mailbox || !parent) return [];
      const rows = await guarded(() => repository.lookupReferences({ mailbox, parent }, operation), operation);
      return references(rows, parent);
    },
    async lookupInTransaction(input: Readonly<{ mailbox: string; parent: string }>,
      query: CaseMailboxConnection['query'], signal?: AbortSignal) {
      const operation = bounded(signal), parent = normalizeCaseMessageId(input?.parent);
      if (input?.mailbox !== mailbox || !parent) return [];
      const rows = await guarded(() => repository.lookupReferencesInTransaction({ mailbox, parent }, query, operation), operation);
      return references(rows, parent);
    },
  });
}

/** Pure composition until an operation runs. Every capture data connection uses
 * the separate restricted credential and closes inside its repository operation. */
export function createCaseProviderReferenceRuntime(settings: CaseProviderReferenceRuntimeSettings) {
  const databaseUrl = requireCaseReferenceDatabaseUrl(settings.databaseUrl);
  const scope = { mailbox: 'taxfilings', folder: 'INBOX' } as const;
  const sourceProfileId = 'zeptomail-api-reference-v1';
  const since = finite(settings?.since) ? new Date(settings.since) : new Date(NaN);
  const repository = createCaseOutboundReferenceRepository({ scope, sourceProfileId, activationSince: since,
    async openConnection() {
      const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000,
        query_timeout: 10_000, statement_timeout: 10_000, application_name: 'jambo-finance-case-reference' });
      try { await client.connect(); }
      catch { await client.end().catch(() => {}); throw new CaseOutboundReferenceError('INDEX'); }
      return { query: (text, values) => client.query(text, values), close: () => client.end() };
    } });
  const reader = createZeptoMailReferenceReader(settings);
  const capture = createCaseProviderReferenceCapture({ scope, sourceProfileId, fromAddress: settings.fromAddress,
    mailAgentKey: settings.mailAgentKey, since, repository, reader });
  return Object.freeze({ captureDelivery: capture.captureDelivery,
    listMissingAccepted(input: Parameters<typeof repository.listMissingAccepted>[0], signal?: AbortSignal) {
      if (!finite(input?.since) || input.since.getTime() !== since.getTime()) fail('CONFIGURATION');
      return repository.listMissingAccepted(input, signal);
    } });
}

const referenceColumns = {
  mailbox: 'text', delivery_id: 'uuid', provider_message_id: 'text', recipient_email: 'text',
  expires_at: 'timestamp with time zone', internet_message_id: 'text', raw_sha256: 'text',
  raw_store_id: 'text', raw_object_key: 'text', raw_object_version: 'text', raw_byte_count: 'integer',
  source_profile_id: 'text', evidence_kind: 'text', provider_email_reference: 'text',
  provider_mailagent_key: 'text', provider_from_address: 'text', provider_processed_at: 'timestamp with time zone',
  provider_delivered_at: 'timestamp with time zone', delivery_accepted_at: 'timestamp with time zone',
  delivery_created_at: 'timestamp with time zone', captured_at: 'timestamp with time zone',
} as const;
const providerInsertColumns = ['mailbox', 'delivery_id', 'provider_message_id', 'recipient_email', 'expires_at',
  'internet_message_id', 'source_profile_id', 'evidence_kind', 'provider_email_reference', 'provider_mailagent_key',
  'provider_from_address', 'provider_processed_at', 'provider_delivered_at', 'delivery_accepted_at', 'delivery_created_at'];
const acceptedSelectColumns = ['id', 'kind', 'state', 'provider_message_id', 'recipient_email', 'expires_at', 'accepted_at', 'created_at'];
// Source-derived pg_get_constraintdef(...,false) fingerprints from the canonical
// schema/draft parity fixture. A familiar name alone cannot certify CHECK(true).
const referenceCheckDefinitions: Readonly<Record<string, string>> = Object.freeze({
  case_email_reference_evidence_ck: '46cb038504381a37eb32f21383bc418012d860ed78afd44deb9256a7ec99a968',
  case_email_reference_identity_ck: 'd15dd99b69aeda82c1f180a5a5fc4cc31a5f24df1ae02e0adec9ee5af3d69ff6',
  case_email_reference_mime_ck: '4dc48ffb2497ea06a11df65416f03c79c039dd7b8b088e9e3fe6ee8f69f8625f',
  case_email_reference_time_ck: 'e2d05d44732168e57de0db62f43d81a6f8a22a29f411d8b8eacfd8b6ba048e13',
});

/** Deployment preflight only: read the configured schema, narrow data grants
 * and installed native queue. This never creates a queue, sends a message or
 * contacts Zoho. Both connections use READ ONLY transactions and always close. */
export async function checkCaseProviderReferenceReadiness(settings: Readonly<{
  databaseUrl: string; referenceCapture: CaseProviderReferenceRuntimeSettings | null;
}>, suppliedSignal?: AbortSignal, dependencies: Readonly<{
  openConnection?: (databaseUrl: string, signal: AbortSignal) => Promise<CaseMailboxConnection>;
}> = {}): Promise<void> {
  if (!settings.referenceCapture) return;
  requireCaseReferenceDatabaseUrl(settings.referenceCapture.databaseUrl, settings.databaseUrl);
  const operation = bounded(suppliedSignal), connections: CaseMailboxConnection[] = [];
  const openConnection = dependencies.openConnection ?? (async (databaseUrl: string, signal: AbortSignal) => {
    const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000,
      query_timeout: 5_000, statement_timeout: 5_000, application_name: 'jambo-finance-case-reference-readiness' });
    const abort = () => { void client.end().catch(() => {}); };
    signal.addEventListener('abort', abort, { once: true });
    try { check(signal); await client.connect(); check(signal); }
    catch { signal.removeEventListener('abort', abort); await client.end().catch(() => {}); fail('INDEX'); }
    return { query: (text: string, values?: unknown[]) => client.query(text, values),
      async close() { signal.removeEventListener('abort', abort); await client.end(); } };
  });
  async function open(databaseUrl: string) {
    const pending = Promise.resolve().then(() => openConnection(databaseUrl, operation));
    let connection: CaseMailboxConnection;
    try { connection = await guarded(() => pending, operation); }
    catch { void pending.then(value => value.close()).catch(() => {}); throw new CaseOutboundReferenceError('INDEX'); }
    connections.push(connection);
    const query: CaseMailboxConnection['query'] = (text, values) => guarded(() => connection.query(text, values), operation);
    await query('BEGIN READ ONLY');
    await query("SELECT set_config('lock_timeout','2s',true),set_config('statement_timeout','5s',true)");
    return query;
  }
  try {
    const capture = await open(settings.referenceCapture.databaseUrl);
    const columns = await capture(`SELECT attname,atttypid::regtype::text AS type,attnotnull FROM pg_attribute
      WHERE attrelid=to_regclass('public.tax_filing_case_email_reference') AND attnum>0 AND NOT attisdropped`);
    if (columns.rows.length !== Object.keys(referenceColumns).length
      || columns.rows.some(row => referenceColumns[row.attname as keyof typeof referenceColumns] !== row.type)) fail('INDEX');
    const requiredNotNull = ['mailbox', 'delivery_id', 'provider_message_id', 'recipient_email', 'expires_at',
      'internet_message_id', 'source_profile_id', 'evidence_kind', 'captured_at'];
    if (columns.rows.some(row => row.attnotnull !== requiredNotNull.includes(row.attname as string))) fail('INDEX');
    const constraints = await capture(`SELECT conname,contype,convalidated,condeferrable,confdeltype,
      pg_get_constraintdef(oid,false) AS definition,
      confrelid::regclass::text AS target,
      ARRAY(SELECT a.attname::text FROM unnest(conkey) WITH ORDINALITY k(num,ordinal)
        JOIN pg_attribute a ON a.attrelid=conrelid AND a.attnum=k.num ORDER BY k.ordinal) AS columns,
      ARRAY(SELECT a.attname::text FROM unnest(confkey) WITH ORDINALITY k(num,ordinal)
        JOIN pg_attribute a ON a.attrelid=confrelid AND a.attnum=k.num ORDER BY k.ordinal) AS foreign_columns
      FROM pg_constraint
      WHERE conrelid='public.tax_filing_case_email_reference'::regclass AND contype IN ('p','f','c')`);
    const requiredConstraints = ['case_email_reference_pk', 'case_email_reference_delivery_fk', 'case_email_reference_identity_ck',
      'case_email_reference_mime_ck', 'case_email_reference_evidence_ck', 'case_email_reference_time_ck'];
    if (constraints.rows.length !== requiredConstraints.length
      || requiredConstraints.some(name => !constraints.rows.some(row => row.conname === name && row.convalidated === true))) fail('INDEX');
    for (const row of constraints.rows) {
      const expected = row.conname === 'case_email_reference_pk' ? 'p'
        : row.conname === 'case_email_reference_delivery_fk' ? 'f' : 'c';
      if (row.contype !== expected || row.condeferrable !== false) fail('INDEX');
      if (expected === 'c' && (typeof row.definition !== 'string'
        || hash(Buffer.from(row.definition)) !== referenceCheckDefinitions[String(row.conname)])) fail('INDEX');
      if (expected === 'p' && JSON.stringify(row.columns) !== JSON.stringify(['mailbox', 'delivery_id'])) fail('INDEX');
      if (expected === 'f' && (JSON.stringify(row.columns) !== JSON.stringify(['delivery_id'])
        || JSON.stringify(row.foreign_columns) !== JSON.stringify(['id'])
        || !['mail_delivery', 'public.mail_delivery'].includes(String(row.target)) || row.confdeltype !== 'r')) fail('INDEX');
    }
    const rights = await capture(`SELECT current_user AS role_name,
      (SELECT bool_and(has_column_privilege(current_user,'public.mail_delivery',c,'SELECT')) FROM unnest($1::text[]) c) AS accepted_read,
      (SELECT bool_and(has_column_privilege(current_user,'public.tax_filing_case_email_reference',c,'SELECT')) FROM unnest($2::text[]) c) AS reference_read,
      (SELECT bool_and(has_column_privilege(current_user,'public.tax_filing_case_email_reference',c,'INSERT')) FROM unnest($3::text[]) c) AS reference_append,
      has_column_privilege(current_user,'public.mail_delivery','encrypted_payload','SELECT') AS payload_read,
      has_any_column_privilege(current_user,'public.mail_delivery','INSERT,UPDATE,REFERENCES')
        OR has_table_privilege(current_user,'public.mail_delivery','DELETE,TRUNCATE,TRIGGER') AS delivery_write,
      has_any_column_privilege(current_user,'public.tax_filing_case_email_reference','UPDATE,REFERENCES')
        OR has_table_privilege(current_user,'public.tax_filing_case_email_reference','DELETE,TRUNCATE,TRIGGER') AS reference_mutate,
      has_schema_privilege(current_user,'public','CREATE') AS schema_create,
      EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid='public.mail_delivery'::regclass
        AND a.attnum>0 AND NOT a.attisdropped AND NOT a.attname=ANY($1::text[])
        AND has_column_privilege(current_user,a.attrelid,a.attname,'SELECT')) AS extra_delivery_read,
      EXISTS (SELECT 1 FROM unnest(ARRAY['raw_sha256','raw_store_id','raw_object_key','raw_object_version','raw_byte_count','captured_at']) c
        WHERE has_column_privilege(current_user,'public.tax_filing_case_email_reference',c,'INSERT')) AS raw_append,
      EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f')
          AND c.relname NOT IN ('mail_delivery','tax_filing_case_email_reference')
          AND (has_any_column_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
            OR has_table_privilege(current_user,c.oid,'DELETE,TRUNCATE,TRIGGER'))) AS other_public_access,
      (SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls FROM pg_roles WHERE rolname=current_user) AS elevated`,
    [acceptedSelectColumns, Object.keys(referenceColumns).filter(name => name !== 'captured_at'), providerInsertColumns]);
    const row = rights.rows[0];
    if (!row || ['accepted_read', 'reference_read', 'reference_append'].some(name => row[name] !== true)
      || ['payload_read', 'delivery_write', 'reference_mutate', 'schema_create', 'extra_delivery_read',
        'raw_append', 'other_public_access', 'elevated'].some(name => row[name] !== false)
      || row.role_name !== decodeURIComponent(new URL(settings.referenceCapture.databaseUrl).username)) fail('INDEX');
    await capture('ROLLBACK');
    const queue = await open(settings.databaseUrl);
    const queueRole = await queue('SELECT current_user AS role_name');
    if (queueRole.rows.length !== 1 || queueRole.rows[0].role_name === row.role_name) fail('INDEX');
    const version = await queue(`SELECT version FROM ${mailQueueSchema}.version`);
    if (version.rows.length !== 1 || Number(version.rows[0].version) !== 46) fail('INDEX');
    // getQueue is a read-only maintained API; no boss.start/supervise/migrate.
    const boss = new PgBoss({ schema: mailQueueSchema, db: { executeSql: queue }, migrate: false,
      createSchema: false, supervise: false, schedule: false, registerInstance: false });
    validateCaseReferenceQueue(await guarded(() => boss.getQueue(caseReferenceQueueName), operation));
    await queue('ROLLBACK');
  } catch { fail(operation.aborted ? 'ABORTED' : 'INDEX'); }
  finally {
    const closed = await Promise.allSettled(connections.map(connection =>
      guarded(() => connection.close(), AbortSignal.timeout(2_000))));
    if (closed.some(result => result.status === 'rejected')) fail('INDEX');
  }
}
