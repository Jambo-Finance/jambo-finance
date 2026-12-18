import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { GetObjectCommand, ListObjectVersionsCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { IntakeS3ReleaseProfile } from '../../configuration/intake-document-deployment.ts';

type CustodyContentType = 'application/pdf' | 'image/jpeg' | 'image/png';
export type CustodyIdentity = Readonly<{
  kind: 'original' | 'derivative'; id: string; sha256: string; sizeBytes: number; contentType: CustodyContentType;
}>;
export type CustodyProvider = 's3-development' | 's3-intake';
export type CustodyLocator = Readonly<{
  provider: CustodyProvider; storeId: string; key: string; versionId: string;
  sha256: string; sizeBytes: number; contentType: CustodyContentType;
}>;
export type DocumentCustody = Readonly<{
  provider: CustodyProvider;
  storeId: string;
  validateLocator(identity: CustodyIdentity, locator: CustodyLocator): void;
  put(identity: CustodyIdentity, bytes: Buffer): Promise<CustodyLocator>;
  recover(identity: CustodyIdentity): Promise<CustodyLocator | null>;
  read(identity: CustodyIdentity, locator: CustodyLocator): Promise<Buffer>;
}>;
export type IntakeS3CustodyConfiguration = Readonly<{
  bucket: string; expectedBucketOwner: string; region: 'us-east-2'; kmsKeyArn: string;
}>;
type Dependencies = Readonly<{ writer: Pick<S3Client, 'send'>; reader: Pick<S3Client, 'send'> }>;
type WorkloadCredentials = Readonly<{ accessKeyId: string; secretAccessKey: string; sessionToken: string; expiration: Date }>;
export type IntakeS3ReleaseSdk = Readonly<{
  credentials: () => Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string; expiration?: Date }>;
  identify: (region: IntakeS3ReleaseProfile['region'], credentials: WorkloadCredentials, signal: AbortSignal) => Promise<{
    Account?: string; Arn?: string; UserId?: string;
  }>;
  createClient: (region: IntakeS3ReleaseProfile['region'], credentials: () => Promise<WorkloadCredentials>) => Pick<S3Client, 'send'>;
}>;
type Failure = 'CONFIGURATION' | 'INPUT' | 'LOCATOR' | 'HISTORY' | 'INTEGRITY'
  | 'DENIED' | 'NOT_FOUND' | 'CONFLICT' | 'UNAVAILABLE' | 'ABORTED';

export class IntakeS3CustodyError extends Error {
  readonly code: string;
  constructor(readonly reason: Failure) {
    super(`INTAKE_S3_CUSTODY_${reason}`);
    this.name = 'IntakeS3CustodyError';
    this.code = this.message;
  }
}

const development = { provider: 's3-development', prefix: 'synthetic/quarantine/', format: 'jambo-intake-s3-development-v1' } as const;
const release = { provider: 's3-intake', prefix: 'intake/quarantine/', format: 'jambo-intake-s3-v1' } as const;
const originalLimit = 256 * 1024, derivativeLimit = 4 * 1024 * 1024;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;
const versionPattern = /^[\x21-\x7e]{1,1024}$/;
const signatures = {
  'application/pdf': Buffer.from('%PDF-'),
  'image/jpeg': Buffer.from([0xff, 0xd8, 0xff]),
  'image/png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
};

function fail(reason: Failure): never { throw new IntakeS3CustodyError(reason); }
function exactRecord(value: unknown, keys: readonly string[]) {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const own = Reflect.ownKeys(value);
  return own.length === keys.length && own.every(key => typeof key === 'string' && keys.includes(key)
    && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'));
}
const digest = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const providerChecksum = (sha256: string) => Buffer.from(sha256, 'hex').toString('base64');
const validVersion = (value: unknown): value is string => typeof value === 'string'
  && value !== 'null' && versionPattern.test(value);
const deadline = () => AbortSignal.timeout(30_000);
function checkAbort(signal: AbortSignal) { if (signal.aborted) fail('ABORTED'); }

function configSnapshot(value: IntakeS3CustodyConfiguration): IntakeS3CustodyConfiguration {
  if (!exactRecord(value, ['bucket', 'expectedBucketOwner', 'region', 'kmsKeyArn'])) fail('CONFIGURATION');
  const arn = typeof value.kmsKeyArn === 'string'
    ? /^arn:aws:kms:us-east-2:(\d{12}):key\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.exec(value.kmsKeyArn) : null;
  if (value.region !== 'us-east-2' || typeof value.bucket !== 'string'
    || !/^jambo-finance-tax-dev-[a-z0-9][a-z0-9-]{0,39}$/.test(value.bucket) || value.bucket.endsWith('-')
    || typeof value.expectedBucketOwner !== 'string' || !/^\d{12}$/.test(value.expectedBucketOwner)
    || !arn || arn[1] !== value.expectedBucketOwner) fail('CONFIGURATION');
  return Object.freeze({ bucket: value.bucket, expectedBucketOwner: value.expectedBucketOwner,
    region: value.region, kmsKeyArn: value.kmsKeyArn });
}

/** A locator is valid only for this exact development bucket, owner and key. */
export function intakeS3StoreId(configuration: IntakeS3CustodyConfiguration): string {
  return storeIdFor(configSnapshot(configuration), development);
}

function storeIdFor(config: IntakeS3CustodyConfiguration, namespace: typeof development | typeof release) {
  return `${namespace.provider}-${digest(JSON.stringify([config.region, config.bucket, config.expectedBucketOwner, config.kmsKeyArn,
    namespace.prefix]))}`;
}
function identitySnapshot(value: CustodyIdentity): CustodyIdentity {
  if (!exactRecord(value, ['kind', 'id', 'sha256', 'sizeBytes', 'contentType'])
    || (value.kind !== 'original' && value.kind !== 'derivative') || typeof value.id !== 'string'
    || !(value.kind === 'original' ? uuid.test(value.id) : sha256Pattern.test(value.id))
    || typeof value.sha256 !== 'string' || !sha256Pattern.test(value.sha256)
    || typeof value.contentType !== 'string' || !Object.hasOwn(signatures, value.contentType)
    || value.kind === 'derivative' && value.contentType !== 'image/png'
    || !Number.isSafeInteger(value.sizeBytes) || value.sizeBytes < signatures[value.contentType].length
    || value.sizeBytes > (value.kind === 'original' ? originalLimit : derivativeLimit)) fail('INPUT');
  return Object.freeze({ kind: value.kind, id: value.id, sha256: value.sha256,
    sizeBytes: value.sizeBytes, contentType: value.contentType });
}

function matchingBytes(identity: CustodyIdentity, bytes: Buffer): boolean {
  const signature = signatures[identity.contentType];
  return bytes.length === identity.sizeBytes && bytes.subarray(0, signature.length).equals(signature)
    && digest(bytes) === identity.sha256;
}

function serviceStatus(error: unknown): number | undefined {
  const code = (error as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata?.httpStatusCode;
  return typeof code === 'number' && Number.isInteger(code) ? code : undefined;
}
function safeError(error: unknown, signal: AbortSignal): IntakeS3CustodyError {
  if (error instanceof IntakeS3CustodyError) return error;
  const status = serviceStatus(error), name = (error as { name?: unknown } | null)?.name;
  if (signal.aborted || name === 'AbortError') return new IntakeS3CustodyError('ABORTED');
  if (status === 401 || status === 403 || name === 'AccessDenied' || name === 'AccessDeniedException'
    || name === 'KMS.AccessDeniedException') return new IntakeS3CustodyError('DENIED');
  if (status === 404 || name === 'NoSuchVersion' || name === 'NoSuchKey' || name === 'NoSuchBucket') {
    return new IntakeS3CustodyError('NOT_FOUND');
  }
  if (status === 409 || status === 412 || name === 'ConditionalRequestConflict' || name === 'PreconditionFailed') {
    return new IntakeS3CustodyError('CONFLICT');
  }
  return new IntakeS3CustodyError('UNAVAILABLE');
}

function discard(body: unknown) {
  if (!body || typeof body !== 'object') return;
  const stream = body as { destroy?: () => void; cancel?: () => Promise<void> };
  try {
    if (typeof stream.destroy === 'function') stream.destroy();
    else if (typeof stream.cancel === 'function') void Promise.resolve(stream.cancel()).catch(() => undefined);
  } catch { /* Never replace a custody result with a provider cleanup error. */ }
}

/** Bound an iterator wait even when the response body stalls after the HTTP
 * headers have arrived. The caller always destroys or cancels the stream. */
function nextChunk(iterator: AsyncIterator<unknown>, signal: AbortSignal): Promise<IteratorResult<unknown>> {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => { cleanup(); reject(new IntakeS3CustodyError('ABORTED')); };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) { abort(); return; }
    void Promise.resolve().then(() => iterator.next()).then(value => {
      cleanup(); resolve(value);
    }, error => { cleanup(); reject(error); });
  });
}

/** Development custody proves exact immutable bytes only. The caller owns
 * synthetic-case admission, authorized preview, malware checks and the final
 * durable receipt. No client, credentials, fallback store or public URL are
 * created here. */
export function createIntakeS3Custody(configuration: IntakeS3CustodyConfiguration, dependencies: Dependencies): DocumentCustody {
  return createS3Custody(configSnapshot(configuration), development, dependencies);
}

/** Verify the exact temporary credentials before the SDK can sign a custody
 * request. Identity refresh follows credential rotation, not a role-name cache. */
export async function createReleaseIntakeS3Custody(input: IntakeS3ReleaseProfile, sdk: IntakeS3ReleaseSdk): Promise<DocumentCustody> {
  const { readIntakeS3ReleaseProfile } = await import('../../configuration/intake-document-deployment.ts');
  const profile = readIntakeS3ReleaseProfile(input);
  if (!profile || typeof sdk?.credentials !== 'function' || typeof sdk?.identify !== 'function'
    || typeof sdk?.createClient !== 'function') fail('CONFIGURATION');
  const { expectedBucketOwner, workloadRoleArn, workloadRoleId, region } = profile;
  const roleName = workloadRoleArn.slice(workloadRoleArn.lastIndexOf('/') + 1);
  const arnPrefix = `arn:aws:sts::${expectedBucketOwner}:assumed-role/${roleName}/`;
  let known: { fingerprint: string; task: Promise<void> } | undefined;
  async function credentials(): Promise<WorkloadCredentials> {
    try {
      const { accessKeyId, secretAccessKey, sessionToken, expiration } = await sdk.credentials();
      if (!accessKeyId || !secretAccessKey || !sessionToken || !(expiration instanceof Date)
        || !Number.isFinite(expiration.getTime()) || expiration.getTime() <= Date.now()) fail('DENIED');
      const exact = Object.freeze({ accessKeyId, secretAccessKey, sessionToken, expiration: new Date(expiration.getTime()) });
      const fingerprint = digest(JSON.stringify([accessKeyId, secretAccessKey, sessionToken, exact.expiration.getTime()]));
      if (known?.fingerprint !== fingerprint) {
        const signal = AbortSignal.timeout(5_000);
        const task = (async () => {
          const identity = await sdk.identify(region, exact, signal);
          checkAbort(signal);
          const session = identity.Arn?.startsWith(arnPrefix) ? identity.Arn.slice(arnPrefix.length) : '';
          if (identity.Account !== expectedBucketOwner || !/^[a-zA-Z0-9_+=,.@-]{2,64}$/.test(session)
            || identity.UserId !== `${workloadRoleId}:${session}`) fail('DENIED');
        })();
        known = { fingerprint, task };
        void task.catch(() => { if (known?.task === task) known = undefined; });
      }
      await known.task;
      if (exact.expiration.getTime() <= Date.now()) fail('DENIED');
      return exact;
    } catch (error) {
      if (error instanceof IntakeS3CustodyError) throw error;
      return fail('UNAVAILABLE');
    }
  }
  await credentials();
  const client = sdk.createClient(region, credentials);
  return createS3Custody(profile, release, { reader: client, writer: client });
}

function createS3Custody(config: IntakeS3CustodyConfiguration, namespace: typeof development | typeof release,
  dependencies: Dependencies): DocumentCustody {
  const { provider, prefix, format: custodyFormat } = namespace;
  const storeId = storeIdFor(config, namespace);
  if (typeof dependencies?.writer?.send !== 'function' || typeof dependencies?.reader?.send !== 'function') fail('CONFIGURATION');
  const sendWrite: S3Client['send'] = dependencies.writer.send.bind(dependencies.writer);
  const sendRead: S3Client['send'] = dependencies.reader.send.bind(dependencies.reader);
  const owner = { Bucket: config.bucket, ExpectedBucketOwner: config.expectedBucketOwner };
  const keyFor = (identity: CustodyIdentity) => `${prefix}${identity.kind}/${identity.id}`;

  function pinnedLocator(identity: CustodyIdentity, locator: CustodyLocator): CustodyLocator {
    if (!exactRecord(locator, ['provider', 'storeId', 'key', 'versionId', 'sha256', 'sizeBytes', 'contentType'])
      || locator.provider !== provider || locator.storeId !== storeId || locator.key !== keyFor(identity)
      || !validVersion(locator.versionId) || locator.sha256 !== identity.sha256 || locator.sizeBytes !== identity.sizeBytes
      || locator.contentType !== identity.contentType) fail('LOCATOR');
    return Object.freeze({ provider, storeId, key: locator.key, versionId: locator.versionId,
      sha256: locator.sha256, sizeBytes: locator.sizeBytes, contentType: locator.contentType });
  }
  function makeLocator(identity: CustodyIdentity, versionId: string): CustodyLocator {
    return pinnedLocator(identity, { provider, storeId, key: keyFor(identity), versionId,
      sha256: identity.sha256, sizeBytes: identity.sizeBytes, contentType: identity.contentType });
  }
  function validateLocator(identity: CustodyIdentity, locator: CustodyLocator): void {
    pinnedLocator(identitySnapshot(identity), locator);
  }

  async function readExact(identity: CustodyIdentity, locator: CustodyLocator, signal: AbortSignal): Promise<Buffer> {
    const pinned = pinnedLocator(identity, locator);
    checkAbort(signal);
    // The reader client is composed with responseChecksumValidation:
    // 'WHEN_REQUIRED'. Independent local hashing is mandatory; a GET checksum
    // header is optional and never requires broader KMS permissions.
    const output = await sendRead(new GetObjectCommand({ ...owner, Key: pinned.key, VersionId: pinned.versionId }), { abortSignal: signal });
    const body = output.Body;
    let bytes: Buffer | undefined, complete = false;
    let iterator: AsyncIterator<unknown> | undefined;
    try {
      checkAbort(signal);
      if (output.VersionId !== pinned.versionId || output.DeleteMarker === true || output.ContentRange !== undefined
        || output.ServerSideEncryption !== 'aws:kms' || output.SSEKMSKeyId !== config.kmsKeyArn || output.BucketKeyEnabled !== true
        || output.ContentLength !== pinned.sizeBytes || output.ContentType !== pinned.contentType || output.ContentEncoding !== undefined
        || output.Metadata?.['custody-format'] !== custodyFormat || output.Metadata?.['custody-kind'] !== identity.kind
        || output.Metadata?.['custody-id'] !== identity.id || output.Metadata?.sha256 !== identity.sha256
        || output.Metadata?.['byte-count'] !== String(identity.sizeBytes) || (output.MissingMeta ?? 0) !== 0
        || output.ChecksumSHA256 !== undefined && output.ChecksumSHA256 !== providerChecksum(identity.sha256)
        || output.ChecksumType !== undefined && output.ChecksumType !== 'FULL_OBJECT'
        || !body || typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] !== 'function') fail('INTEGRITY');
      iterator = (body as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      bytes = Buffer.alloc(pinned.sizeBytes);
      let count = 0;
      for (;;) {
        const next = await nextChunk(iterator, signal);
        checkAbort(signal);
        if (next.done) break;
        const chunk = next.value;
        if (!(chunk instanceof Uint8Array) || chunk.byteLength > bytes.length - count) fail('INTEGRITY');
        bytes.set(chunk, count); count += chunk.byteLength;
      }
      if (count !== bytes.length || !matchingBytes(identity, bytes)) fail('INTEGRITY');
      complete = true;
      return bytes;
    } finally {
      if (!complete && iterator?.return) {
        try { void Promise.resolve(iterator.return()).catch(() => undefined); } catch { /* Discard below. */ }
      }
      discard(body);
      if (!complete) bytes?.fill(0);
    }
  }

  async function discover(identity: CustodyIdentity, signal: AbortSignal): Promise<CustodyLocator | null> {
    const key = keyFor(identity);
    checkAbort(signal);
    const history = await sendRead(new ListObjectVersionsCommand({ ...owner, Prefix: key, MaxKeys: 2 }), { abortSignal: signal });
    checkAbort(signal);
    if (history.IsTruncated !== false || history.CommonPrefixes?.length || (history.DeleteMarkers?.length ?? 0) !== 0
      || (history.Versions?.length ?? 0) > 1 || history.Name !== undefined && history.Name !== config.bucket
      || history.Prefix !== undefined && history.Prefix !== key) fail('HISTORY');
    const version = history.Versions?.[0];
    if (!version) return null;
    // A prefix match is not an exact key match. Never use latest or choose a
    // version from an ambiguous or incomplete history.
    if (version.Key !== key || !validVersion(version.VersionId) || version.Size !== identity.sizeBytes) fail('HISTORY');
    return makeLocator(identity, version.VersionId);
  }

  async function verify(identity: CustodyIdentity, locator: CustodyLocator, signal: AbortSignal, expectedBytes?: Buffer) {
    const restored = await readExact(identity, locator, signal);
    try { if (expectedBytes && !restored.equals(expectedBytes)) fail('INTEGRITY'); }
    finally { restored.fill(0); }
  }

  async function recover(input: CustodyIdentity): Promise<CustodyLocator | null> {
    const identity = identitySnapshot(input), signal = deadline();
    try {
      const locator = await discover(identity, signal);
      if (locator) await verify(identity, locator, signal);
      checkAbort(signal);
      return locator;
    } catch (error) { throw safeError(error, signal); }
  }

  async function put(input: CustodyIdentity, supplied: Buffer): Promise<CustodyLocator> {
    const identity = identitySnapshot(input), signal = deadline();
    if (!Buffer.isBuffer(supplied) || supplied.length !== identity.sizeBytes) fail('INPUT');
    const bytes = Buffer.from(supplied);
    try {
      if (!matchingBytes(identity, bytes)) fail('INPUT');
      // A newly reserved immutable app version has one opaque, never reused
      // key. A successful conditional write gives the exact S3 VersionId;
      // verify that version directly without any listing permission.
      let locator: CustodyLocator | null = null, written;
      try {
        checkAbort(signal);
        written = await sendWrite(new PutObjectCommand({ ...owner, Key: keyFor(identity), Body: bytes,
          ContentLength: identity.sizeBytes, ContentType: identity.contentType, IfNoneMatch: '*',
          ChecksumAlgorithm: 'SHA256', ChecksumSHA256: providerChecksum(identity.sha256),
          ServerSideEncryption: 'aws:kms', SSEKMSKeyId: config.kmsKeyArn, BucketKeyEnabled: true,
          Metadata: { 'custody-format': custodyFormat, 'custody-kind': identity.kind, 'custody-id': identity.id,
            sha256: identity.sha256, 'byte-count': String(identity.sizeBytes) },
        }), { abortSignal: signal });
      } catch (error) {
        const failure = safeError(error, signal), status = serviceStatus(error);
        // An uncertain response or conditional conflict can recover only
        // one fully verified version; do not retry writes unconditionally.
        if (failure.reason !== 'CONFLICT' && !(failure.reason === 'UNAVAILABLE'
          && (status === undefined || status >= 500))) throw failure;
        locator = await discover(identity, signal);
        if (!locator) throw failure;
      }
      if (written) {
        checkAbort(signal);
        if (!validVersion(written.VersionId) || written.ServerSideEncryption !== 'aws:kms'
          || written.SSEKMSKeyId !== config.kmsKeyArn || written.BucketKeyEnabled !== true
          || written.ChecksumSHA256 !== providerChecksum(identity.sha256)
          || written.ChecksumType !== undefined && written.ChecksumType !== 'FULL_OBJECT') fail('INTEGRITY');
        locator = makeLocator(identity, written.VersionId);
      }
      if (!locator) fail('UNAVAILABLE');
      await verify(identity, locator, signal, bytes);
      checkAbort(signal);
      return locator;
    } catch (error) { throw safeError(error, signal); }
    finally { bytes.fill(0); }
  }

  async function read(input: CustodyIdentity, saved: CustodyLocator): Promise<Buffer> {
    const identity = identitySnapshot(input), locator = pinnedLocator(identity, saved), signal = deadline();
    try { return await readExact(identity, locator, signal); }
    catch (error) { throw safeError(error, signal); }
  }
  return Object.freeze({ provider, storeId, validateLocator, put, recover, read });
}
