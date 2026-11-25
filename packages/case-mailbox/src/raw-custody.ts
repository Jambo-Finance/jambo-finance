import { createHash } from 'node:crypto';
import {
  GetBucketEncryptionCommand, GetBucketOwnershipControlsCommand, GetBucketVersioningCommand,
  GetObjectCommand, GetPublicAccessBlockCommand, ListObjectVersionsCommand, PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { DescribeKeyCommand, type KMSClient } from '@aws-sdk/client-kms';

export type CaseRawMailReceipt = Readonly<{
  storeId: string; objectKey: string; objectVersion: string; byteCount: number; sha256: string;
}>;
export type CaseRawCustodyConfiguration = Readonly<{
  scope: Readonly<{ mailbox: string; folder: 'INBOX' }>;
  storeId: string;
  bucket: string;
  expectedBucketOwner: string;
  region: string;
  kmsKeyArn: string;
  prefix: string;
}>;
type Dependencies = Readonly<{
  s3: Pick<S3Client, 'send'>;
  kms: Pick<KMSClient, 'send'>;
  // Case supplies its authorized, durable ledger lookup. Conflicting receipts
  // must fail; a cache or a caller-supplied latest version cannot replace it.
  lookupReceipt(input: Readonly<{ mailbox: string; sha256: string }>): Promise<CaseRawMailReceipt | null>;
}>;
type Failure = 'CONFIGURATION' | 'INPUT' | 'POLICY' | 'RECEIPT' | 'HISTORY' | 'INTEGRITY' | 'UNAVAILABLE' | 'ABORTED';
export class CaseRawCustodyError extends Error {
  readonly code: string;
  constructor(reason: Failure) {
    super(`CASE_RAW_CUSTODY_${reason}`);
    this.name = 'CaseRawCustodyError';
    this.code = this.message;
  }
}

const maximumRawBytes = 1024 * 1024;
const opaqueId = /^[a-z0-9][a-z0-9-]{0,79}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const versionPattern = /^[\x21-\x7e]{1,1024}$/;
const custodyFormat = 'jambo-case-mail-v1';
function plainConfiguration(value: unknown, keys: readonly string[]) {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const own = Reflect.ownKeys(value);
  return own.length === keys.length && own.every(key => typeof key === 'string' && keys.includes(key)
    && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'));
}
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const validVersion = (value: unknown): value is string => typeof value === 'string'
  && value !== 'null' && versionPattern.test(value);
function fail(reason: Failure): never { throw new CaseRawCustodyError(reason); }
const boundedSignal = (signal?: AbortSignal) => signal
  ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
function checkAbort(signal: AbortSignal) { if (signal.aborted) fail('ABORTED'); }
function safeError(error: unknown, signal: AbortSignal) {
  return error instanceof CaseRawCustodyError ? error
    : new CaseRawCustodyError(signal.aborted ? 'ABORTED' : 'UNAVAILABLE');
}
function fulfilled<T>(result: PromiseSettledResult<T>): T {
  if (result.status !== 'fulfilled') fail('UNAVAILABLE');
  return result.value;
}
async function discard(body: unknown) {
  if (!body || typeof body !== 'object') return;
  const stream = body as { destroy?: () => void; cancel?: () => Promise<void> };
  try {
    if (typeof stream.destroy === 'function') stream.destroy();
    else if (typeof stream.cancel === 'function') await stream.cancel();
  } catch { /* Preserve the custody failure; never expose provider details. */ }
}

/** Private raw MIME custody only. It changes no bucket/key policy, ACL, hold or
 * retention setting and offers no deletion, public URL or document promotion. */
export function createCaseRawCustody(configuration: CaseRawCustodyConfiguration, dependencies: Dependencies) {
  if (!plainConfiguration(configuration, ['scope', 'storeId', 'bucket', 'expectedBucketOwner', 'region', 'kmsKeyArn', 'prefix'])
    || !plainConfiguration(configuration.scope, ['mailbox', 'folder'])) fail('CONFIGURATION');
  const arn = typeof configuration?.kmsKeyArn === 'string'
    ? /^arn:aws:kms:([a-z0-9-]+):(\d{12}):key\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.exec(configuration.kmsKeyArn) : null;
  if (typeof configuration.scope.mailbox !== 'string' || !opaqueId.test(configuration.scope.mailbox) || configuration.scope.folder !== 'INBOX'
    || typeof configuration.storeId !== 'string' || !opaqueId.test(configuration.storeId)
    || typeof configuration.bucket !== 'string' || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(configuration.bucket)
    || typeof configuration.expectedBucketOwner !== 'string' || !/^\d{12}$/.test(configuration.expectedBucketOwner)
    || typeof configuration.region !== 'string' || !/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(configuration.region)
    || !arn || arn[1] !== configuration.region || arn[2] !== configuration.expectedBucketOwner
    || typeof configuration.prefix !== 'string' || !/^[a-z0-9][a-z0-9/_-]{0,77}$/.test(configuration.prefix)
    || configuration.prefix.endsWith('/') || configuration.prefix.includes('//')
    || typeof dependencies?.s3?.send !== 'function' || typeof dependencies.kms?.send !== 'function'
    || typeof dependencies.lookupReceipt !== 'function') fail('CONFIGURATION');

  const config = Object.freeze({ scope: Object.freeze({ mailbox: configuration.scope.mailbox, folder: configuration.scope.folder }),
    storeId: configuration.storeId, bucket: configuration.bucket, expectedBucketOwner: configuration.expectedBucketOwner,
    region: configuration.region, kmsKeyArn: configuration.kmsKeyArn, prefix: configuration.prefix });
  const sendS3: S3Client['send'] = dependencies.s3.send.bind(dependencies.s3);
  const sendKms: KMSClient['send'] = dependencies.kms.send.bind(dependencies.kms);
  const lookupReceipt = dependencies.lookupReceipt.bind(dependencies);
  const owner = { Bucket: config.bucket, ExpectedBucketOwner: config.expectedBucketOwner };
  const keyFor = (sha256: string) => `${config.prefix}/${config.scope.mailbox}/${sha256}`;
  let readiness: Promise<true> | undefined;

  function receipt(input: CaseRawMailReceipt, expectedHash?: string, expectedBytes?: number): CaseRawMailReceipt {
    if (!plainConfiguration(input, ['storeId', 'objectKey', 'objectVersion', 'byteCount', 'sha256'])
      || input.storeId !== config.storeId || typeof input.sha256 !== 'string' || !sha256Pattern.test(input.sha256)
      || input.objectKey !== keyFor(input.sha256) || !validVersion(input.objectVersion)
      || !Number.isSafeInteger(input.byteCount) || input.byteCount < 1 || input.byteCount > maximumRawBytes
      || expectedHash !== undefined && input.sha256 !== expectedHash
      || expectedBytes !== undefined && input.byteCount !== expectedBytes) fail('RECEIPT');
    return Object.freeze({ storeId: input.storeId, objectKey: input.objectKey,
      objectVersion: input.objectVersion, byteCount: input.byteCount, sha256: input.sha256 });
  }
  async function validateStore(signal: AbortSignal): Promise<true> {
    checkAbort(signal);
    const results = await Promise.allSettled([
      sendS3(new GetBucketVersioningCommand(owner), { abortSignal: signal }),
      sendS3(new GetPublicAccessBlockCommand(owner), { abortSignal: signal }),
      sendS3(new GetBucketOwnershipControlsCommand(owner), { abortSignal: signal }),
      sendS3(new GetBucketEncryptionCommand(owner), { abortSignal: signal }),
      sendKms(new DescribeKeyCommand({ KeyId: config.kmsKeyArn }), { abortSignal: signal }),
    ] as const);
    checkAbort(signal);
    const versioning = fulfilled(results[0]), access = fulfilled(results[1]).PublicAccessBlockConfiguration;
    const ownership = fulfilled(results[2]).OwnershipControls?.Rules;
    const encryption = fulfilled(results[3]).ServerSideEncryptionConfiguration?.Rules;
    const key = fulfilled(results[4]).KeyMetadata;
    if (versioning.Status !== 'Enabled' || !access || access.BlockPublicAcls !== true || access.IgnorePublicAcls !== true
      || access.BlockPublicPolicy !== true || access.RestrictPublicBuckets !== true
      || ownership?.length !== 1 || ownership[0].ObjectOwnership !== 'BucketOwnerEnforced'
      || encryption?.length !== 1 || encryption[0].ApplyServerSideEncryptionByDefault?.SSEAlgorithm !== 'aws:kms'
      || encryption[0].ApplyServerSideEncryptionByDefault?.KMSMasterKeyID !== config.kmsKeyArn
      || !key || key.Arn !== config.kmsKeyArn || key.AWSAccountId !== config.expectedBucketOwner
      || key.KeyManager !== 'CUSTOMER' || key.KeyState !== 'Enabled' || key.Enabled !== true
      || key.KeySpec !== 'SYMMETRIC_DEFAULT' || key.KeyUsage !== 'ENCRYPT_DECRYPT' || key.MultiRegion !== false) fail('POLICY');
    return true;
  }
  async function ready(signal?: AbortSignal): Promise<true> {
    const bounded = boundedSignal(signal);
    checkAbort(bounded);
    readiness ??= validateStore(bounded).catch(error => {
      readiness = undefined;
      throw safeError(error, bounded);
    });
    const result = await readiness;
    checkAbort(bounded);
    return result;
  }
  async function readExact(pinned: CaseRawMailReceipt, signal: AbortSignal) {
    const output = await sendS3(new GetObjectCommand({ ...owner, Key: pinned.objectKey,
      VersionId: pinned.objectVersion, ChecksumMode: 'ENABLED' }), { abortSignal: signal });
    const body = output.Body;
    try {
      checkAbort(signal);
      if (output.VersionId !== pinned.objectVersion || output.ServerSideEncryption !== 'aws:kms'
        || output.SSEKMSKeyId !== config.kmsKeyArn || output.ContentLength !== pinned.byteCount
        || output.ContentType !== 'message/rfc822' || output.ContentEncoding !== undefined
        || output.Metadata?.['custody-format'] !== custodyFormat || output.Metadata?.sha256 !== pinned.sha256
        || output.Metadata?.['byte-count'] !== String(pinned.byteCount)
        || output.ChecksumSHA256 !== Buffer.from(pinned.sha256, 'hex').toString('base64')
        || output.ChecksumType !== undefined && output.ChecksumType !== 'FULL_OBJECT'
        || !body || typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] !== 'function') fail('INTEGRITY');
      const bytes = Buffer.alloc(pinned.byteCount);
      let count = 0;
      for await (const chunk of body as AsyncIterable<Uint8Array>) {
        checkAbort(signal);
        if (!(chunk instanceof Uint8Array) || chunk.byteLength > bytes.length - count) fail('INTEGRITY');
        bytes.set(chunk, count); count += chunk.byteLength;
      }
      checkAbort(signal);
      if (count !== bytes.length || digest(bytes) !== pinned.sha256) fail('INTEGRITY');
      return bytes;
    } finally { await discard(body); }
  }
  async function restoreRaw(input: CaseRawMailReceipt, signal?: AbortSignal) {
    const pinned = receipt(input), bounded = boundedSignal(signal);
    try {
      checkAbort(bounded);
      await ready(bounded);
      return await readExact(pinned, bounded);
    } catch (error) { throw safeError(error, bounded); }
  }
  async function discover(sha256: string, byteCount: number, signal: AbortSignal) {
    const objectKey = keyFor(sha256);
    const history = await sendS3(new ListObjectVersionsCommand({ ...owner, Prefix: objectKey, MaxKeys: 2 }),
      { abortSignal: signal });
    checkAbort(signal);
    if (history.IsTruncated !== false || (history.DeleteMarkers?.length ?? 0) !== 0
      || (history.Versions?.length ?? 0) > 1 || history.CommonPrefixes?.length) fail('HISTORY');
    const version = history.Versions?.[0];
    if (!version) return null;
    // Prefix matches are not exact-key proof. Never adopt a neighboring object.
    if (version.Key !== objectKey || !validVersion(version.VersionId) || version.Size !== byteCount) fail('HISTORY');
    return receipt({ storeId: config.storeId, objectKey, objectVersion: version.VersionId, byteCount, sha256 });
  }
  async function preserveRaw(input: Readonly<{ mailbox: string; sha256: string; bytes: Buffer }>, signal?: AbortSignal) {
    if (!input || input.mailbox !== config.scope.mailbox || !sha256Pattern.test(input.sha256 ?? '')
      || !Buffer.isBuffer(input.bytes) || input.bytes.length < 1 || input.bytes.length > maximumRawBytes) fail('INPUT');
    const bytes = Buffer.from(input.bytes), sha256 = input.sha256, bounded = boundedSignal(signal);
    if (digest(bytes) !== sha256) fail('INPUT');
    try {
      checkAbort(bounded);
      await ready(bounded);
      const known = await lookupReceipt(Object.freeze({ mailbox: config.scope.mailbox, sha256 }));
      checkAbort(bounded);
      let pinned = known === null ? null : receipt(known, sha256, bytes.length);
      pinned ??= await discover(sha256, bytes.length, bounded);
      if (!pinned) {
        let writtenVersion: string | undefined;
        try {
          const written = await sendS3(new PutObjectCommand({ ...owner, Key: keyFor(sha256), Body: bytes,
            ContentLength: bytes.length, ContentType: 'message/rfc822', IfNoneMatch: '*',
            ChecksumAlgorithm: 'SHA256', ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64'),
            ServerSideEncryption: 'aws:kms', SSEKMSKeyId: config.kmsKeyArn,
            Metadata: { 'custody-format': custodyFormat, sha256, 'byte-count': String(bytes.length) },
          }), { abortSignal: bounded });
          checkAbort(bounded);
          if (written.VersionId === 'null') fail('POLICY');
          if (validVersion(written.VersionId)) writtenVersion = written.VersionId;
        } catch (error) {
          checkAbort(bounded);
          if (error instanceof CaseRawCustodyError) throw error;
          const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
          if (status !== undefined && status !== 409 && status !== 412 && status < 500) fail('UNAVAILABLE');
          // Conditional conflicts and uncertain acceptance use bounded history
          // recovery, never an unconditional overwrite or a new guessed version.
        }
        pinned = writtenVersion
          ? receipt({ storeId: config.storeId, objectKey: keyFor(sha256), objectVersion: writtenVersion,
            byteCount: bytes.length, sha256 })
          : await discover(sha256, bytes.length, bounded);
        if (!pinned) fail('UNAVAILABLE');
      }
      await readExact(pinned, bounded);
      return pinned;
    } catch (error) { throw safeError(error, bounded); }
  }
  return Object.freeze({ ready, preserveRaw, restoreRaw });
}
