import { lstat, mkdir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import process from 'node:process';
import type { IntakeS3ReleaseProfile } from '../../configuration/intake-document-deployment.ts';
import { isGuidedDocumentPart, isGuidedDocumentReceipts, isGuidedW2FormNumber } from '../../features/client-account/intake-contracts.ts';
import type { GuidedDocumentReceipt, GuidedDocumentSource } from '../../features/client-account/intake-contracts.ts';
import { createDocumentRecordStorage, practiceDocumentId, validateDocumentSubmission } from './intake-file-records.mjs';
import type { DocumentDerivative } from './document-model.ts';
import type { CustodyLocator, DocumentCustody, IntakeS3ReleaseSdk } from './intake-s3-custody.ts';

export type IntakeMockStorageContext = Readonly<{ taxFilingCaseId: string; userId: string }>;
type IntakeMockOriginalReadContext = IntakeMockStorageContext & Readonly<{
  documentReceipt: GuidedDocumentReceipt;
  custody?: CustodyLocator;
}>;
export type IntakeMockReceiveInput = IntakeMockStorageContext & Readonly<{
  sessionId: string;
  requestId: string;
  kind: 'w2' | 'support';
  owner: 'primary' | 'spouse';
  /** Server-derived only; never accepted from the browser transport. */
  spousePersonBindingHash?: string;
  spouseSelfUpload?: true;
  formNumber: number;
  part: GuidedDocumentReceipt['part'];
  caption: string | null;
  contentType: 'application/pdf' | 'image/jpeg' | 'image/png';
  sizeBytes: number;
  sha256: string;
  fileData: string;
  source?: GuidedDocumentSource;
  replacesVersionId?: string;
}>;
export type IntakeMockUploadReference = Readonly<{ uploadRequestId: string; documentReceipt: GuidedDocumentReceipt;
  spousePersonBindingHash?: string; custody?: CustodyLocator; replacesVersionId?: string }>;
export type IntakeMockStoredUpload = IntakeMockUploadReference & IntakeMockStorageContext & Readonly<{
  originalSessionId: string;
  bytes: Buffer;
  spousePersonBindingHash?: string;
  replacesVersionId?: string;
}>;

const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const requestedFilePrefix = 'case-file-request:';
type UploadScope = 'case-file-request';
function isPrivateRequestedFile(file: { caption: unknown }): boolean {
  if (typeof file.caption !== 'string' || !file.caption.startsWith(requestedFilePrefix)) return false;
  const [slot, tag, ...extra] = file.caption.slice(requestedFilePrefix.length).split(':');
  return extra.length === 0 && identifier.test(slot) && ['business-income', 'business-expenses', 'supporting-document'].includes(tag);
}
export const privateRequestedFileCaption = (slotId: string, tag: string) => `${requestedFilePrefix}${slotId}:${tag}`;
const opaque = (value: unknown): value is string => typeof value === 'string' && value.length > 0
  && value.length <= 256 && !/[^!-~]/.test(value);
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
function fail(statusCode: number, code: string): never { throw Object.assign(new Error(code), { statusCode, code }); }
const knownError = (error: unknown, code: string) => object(error) && error.code === code;
function requestId(value: unknown): string {
  if (typeof value !== 'string' || !identifier.test(value)) fail(400, 'INVALID_MOCK_DOCUMENT_REQUEST');
  return value.toLowerCase();
}
function context(value: IntakeMockStorageContext): IntakeMockStorageContext {
  if (!object(value) || !opaque(value.userId)) fail(400, 'INVALID_MOCK_DOCUMENT_CONTEXT');
  return { taxFilingCaseId: requestId(value.taxFilingCaseId), userId: value.userId };
}
function receiveInput(value: unknown): IntakeMockReceiveInput {
  const required = ['taxFilingCaseId', 'userId', 'sessionId', 'requestId', 'kind', 'owner', 'formNumber', 'part',
    'caption', 'contentType', 'sizeBytes', 'sha256', 'fileData'];
  if (!object(value) || !required.every(key => Object.hasOwn(value, key))
    || Object.keys(value).some(key => !required.includes(key) && !['source', 'spousePersonBindingHash', 'spouseSelfUpload', 'replacesVersionId'].includes(key))
    || value.spouseSelfUpload !== undefined && (value.spouseSelfUpload !== true || value.owner !== 'spouse')
    || value.replacesVersionId !== undefined && (typeof value.replacesVersionId !== 'string' || !identifier.test(value.replacesVersionId))
    || !['primary', 'spouse'].includes(value.owner as string)
    || value.owner === 'primary' && value.spousePersonBindingHash !== undefined
    || value.owner === 'spouse' && (!object(value.source) || !identifier.test(String(value.source.personId))
      || typeof value.spousePersonBindingHash !== 'string' || !/^[0-9a-f]{64}$/.test(value.spousePersonBindingHash))
    || !opaque(value.sessionId) || !isGuidedW2FormNumber(value.formNumber)
    || !isGuidedDocumentPart(value.part)) fail(400, 'INVALID_MOCK_DOCUMENT_REQUEST');
  const binding = context(value as IntakeMockStorageContext);
  return { ...value, ...binding, requestId: requestId(value.requestId) } as IntakeMockReceiveInput;
}
function submission(value: IntakeMockReceiveInput, replacement?: GuidedDocumentReceipt) {
  if (value.replacesVersionId !== undefined && (!replacement || !isGuidedDocumentReceipts([replacement])
    || replacement.versionId !== value.replacesVersionId || replacement.kind !== value.kind
    || replacement.owner !== value.owner || replacement.formNumber !== value.formNumber || replacement.part !== value.part
    || JSON.stringify([replacement.source?.type, replacement.source?.id, replacement.source?.record, replacement.source?.personId])
      !== JSON.stringify([value.source?.type, value.source?.id, value.source?.record, value.source?.personId]))) fail(403, 'MOCK_DOCUMENT_UNAVAILABLE');
  return validateDocumentSubmission({ requestId: value.requestId, caseId: value.taxFilingCaseId,
    userId: value.userId, sessionId: value.sessionId, subject: value.owner, kind: value.kind, caption: value.caption,
    formNumber: value.formNumber, part: value.part, contentType: value.contentType, sizeBytes: value.sizeBytes,
    sha256: value.sha256, fileData: value.fileData, section: null, boxOne: null,
    ...(value.source !== undefined ? { source: value.source } : {}),
    ...(value.spousePersonBindingHash !== undefined ? { spousePersonBindingHash: value.spousePersonBindingHash } : {}),
    ...(value.spouseSelfUpload ? { spouseSelfUpload: true } : {}),
    ...(value.replacesVersionId !== undefined ? { replacesVersionId: value.replacesVersionId } : {}),
    ...(value.kind === 'support' && replacement ? { replacementDocumentId: replacement.receipt.documentId } : {}) }).input;
}
function sameFile(first: ReturnType<typeof submission>, second: ReturnType<typeof submission>): boolean {
  const identity = (row: ReturnType<typeof submission>) => [row.requestId, row.caseId, row.userId,
    row.subject, row.kind, row.caption, row.formNumber, row.part, row.contentType, row.sizeBytes, row.sha256,
    row.fileData, row.section, row.boxOne, row.boxOneSource ?? null, row.source ?? null, row.spousePersonBindingHash ?? null,
    row.replacesVersionId ?? null, row.replacementDocumentId ?? null, row.spouseSelfUpload ?? false];
  return JSON.stringify(identity(first)) === JSON.stringify(identity(second));
}
type StoredRecord = Awaited<ReturnType<Awaited<ReturnType<typeof createDocumentRecordStorage>>['read']>>;
type StoredMetadata = Omit<IntakeMockStoredUpload, 'bytes'>;
function reference(file: Omit<StoredRecord, 'bytes'>): StoredMetadata {
  if (!['primary', 'spouse'].includes(file.subject) || !['w2', 'support'].includes(file.kind) || file.section !== null || file.boxOne !== null
    || file.boxOneSource !== undefined || !isGuidedW2FormNumber(file.formNumber) || !isGuidedDocumentPart(file.part)) {
    fail(503, 'MOCK_DOCUMENT_BINDING_UNAVAILABLE');
  }
  const documentReceipt = { versionId: file.receipt.versionId, receipt: { ...file.receipt }, kind: file.kind,
    owner: file.subject, uploadedBy: file.spouseSelfUpload ? 'spouse' : 'primary', formNumber: file.formNumber, part: file.part, caption: file.caption,
    contentType: file.contentType, ...(file.source ? { source: { ...file.source } } : {}) };
  if (!isGuidedDocumentReceipts([documentReceipt])) fail(503, 'MOCK_DOCUMENT_RECEIPT_UNAVAILABLE');
  return { uploadRequestId: file.requestId, taxFilingCaseId: file.caseId, userId: file.userId,
    originalSessionId: file.sessionId, documentReceipt: documentReceipt as GuidedDocumentReceipt,
    ...('custody' in file && file.custody ? { custody: file.custody as CustodyLocator } : {}),
    ...(file.spousePersonBindingHash !== undefined ? { spousePersonBindingHash: file.spousePersonBindingHash } : {}),
    ...(file.replacesVersionId !== undefined ? { replacesVersionId: file.replacesVersionId } : {}) };
}
const publicDirectory = (directory: string) => directory.split(sep).some(part => ['public', 'assets', 'static'].includes(part));
async function requirePrivateDirectory(directory: string): Promise<void> {
  const state = await lstat(directory);
  if (!state.isDirectory() || state.isSymbolicLink() || state.uid !== process.getuid?.() || (state.mode & 0o077) !== 0) {
    fail(503, 'PRIVATE_MOCK_DOCUMENT_DIRECTORY_REQUIRED');
  }
}

/** Private mock bytes only. Callers must resolve native identity and current case/source
 * permission before calling, and again before recording or returning a receipt. */
export async function createIntakeDocumentStorage(root: string, custody?: DocumentCustody, cloudCaseId?: string) {
  if (typeof root !== 'string' || !isAbsolute(root) || root.includes('\0')) fail(503, 'PRIVATE_MOCK_DOCUMENT_DIRECTORY_REQUIRED');
  const directory = resolve(root);
  if (publicDirectory(directory)) fail(503, 'PRIVATE_MOCK_DOCUMENT_DIRECTORY_REQUIRED');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await requirePrivateDirectory(directory);
  const canonical = await realpath(directory);
  if (publicDirectory(canonical)) fail(503, 'PRIVATE_MOCK_DOCUMENT_DIRECTORY_REQUIRED');
  const store = await createDocumentRecordStorage(canonical, custody, cloudCaseId);
  // Selection controls only new originals. Retained local records and sealed
  // provider locators continue to be read through their existing custody.
  const usesCloudCustody = (caseId: string) => Boolean(custody) && (cloudCaseId === undefined || caseId === cloudCaseId);
  const ready = async () => {
    await requirePrivateDirectory(directory);
    if (await realpath(directory) !== canonical) fail(503, 'PRIVATE_MOCK_DOCUMENT_DIRECTORY_REQUIRED');
    await requirePrivateDirectory(canonical);
  };
  function assertContext(saved: StoredMetadata, expected?: IntakeMockStorageContext) {
    if (!expected) return;
    const allowed = context(expected);
    if (saved.taxFilingCaseId !== allowed.taxFilingCaseId || saved.userId !== allowed.userId) fail(403, 'MOCK_DOCUMENT_UNAVAILABLE');
  }
  async function read(id: string, expected?: IntakeMockStorageContext): Promise<IntakeMockStoredUpload> {
    await ready();
    // Admit the server-owned local case/person binding before reading bytes
    // from the provider; check it again on the returned immutable record.
    if (custody && expected && store.readIntentMetadata) assertContext(reference(await store.readIntentMetadata(requestId(id))), expected);
    const file = await store.read(requestId(id)), saved = reference(file);
    assertContext(saved, expected);
    await ready();
    return { ...saved, bytes: Buffer.from(file.bytes) };
  }
  async function readSealedOriginal(id: string, expected: IntakeMockOriginalReadContext): Promise<IntakeMockStoredUpload> {
    const allowed = context(expected), normalized = requestId(id);
    if (!isGuidedDocumentReceipts([expected.documentReceipt])) fail(400, 'INVALID_MOCK_DOCUMENT_CONTEXT');
    const receipt = structuredClone(expected.documentReceipt), locator = expected.custody && { ...expected.custody };
    const admit = (file: Omit<StoredRecord, 'bytes'>) => {
      const saved = reference(file);
      assertContext(saved, allowed);
      if (saved.uploadRequestId !== normalized || !isDeepStrictEqual(saved.documentReceipt, receipt)
        || !isDeepStrictEqual(saved.custody, locator)) fail(403, 'MOCK_DOCUMENT_UNAVAILABLE');
      return saved;
    };
    await ready();
    const file = await store.readSealedOriginal(normalized, admit);
    try {
      const saved = admit(file);
      await ready();
      return { ...saved, bytes: file.bytes };
    } catch (error) { file.bytes.fill(0); throw error; }
  }
  async function readMetadata(id: string, expected?: IntakeMockStorageContext): Promise<StoredMetadata> {
    await ready();
    const normalized = requestId(id);
    const file = custody && store.readMetadata
      ? await store.readMetadata(normalized) : await store.read(normalized);
    const saved = reference(file);
    assertContext(saved, expected);
    await ready();
    return saved;
  }
  async function readIntent(id: string, expected: IntakeMockStorageContext): Promise<StoredMetadata & { pendingCustody: boolean }> {
    await ready();
    if (!custody || !store.readIntentMetadata) fail(503, 'MOCK_DOCUMENT_CUSTODY_NOT_CONFIGURED');
    const file = await store.readIntentMetadata(requestId(id)), saved = reference(file);
    assertContext(saved, expected);
    await ready();
    return { ...saved, pendingCustody: 'pendingCustody' in file && file.pendingCustody === true };
  }
  const project = ({ uploadRequestId, documentReceipt, spousePersonBindingHash, custody: location, replacesVersionId }: IntakeMockUploadReference): IntakeMockUploadReference => ({
    uploadRequestId, documentReceipt, ...(spousePersonBindingHash !== undefined ? { spousePersonBindingHash } : {}),
    ...(location ? { custody: location, ...(replacesVersionId ? { replacesVersionId } : {}) } : {}) });
  function assertUploadScope(document: { caption: unknown }, scope?: UploadScope) {
    if (isPrivateRequestedFile(document) !== (scope === 'case-file-request')) fail(403, 'MOCK_DOCUMENT_UNAVAILABLE');
  }
  async function receive(value: unknown, replacement?: GuidedDocumentReceipt,
    beforeCreate?: (documentId: string) => Promise<void>, stage = false, scope?: UploadScope): Promise<IntakeMockUploadReference> {
      await ready();
      const input = receiveInput(value);
      assertUploadScope(input, scope);
      const incoming = submission(input, replacement);
      const useCloud = usesCloudCustody(input.taxFilingCaseId);
      if (stage && !useCloud) fail(503, 'MOCK_DOCUMENT_CUSTODY_NOT_CONFIGURED');
      try {
        // S3 custody is staged outside a database transaction. Final native
        // admission only reads its immutable sealed metadata and validates the
        // very same input digest, person, source and slot again.
        if (custody && stage) {
          const intent = await readIntent(input.requestId, input);
          assertUploadScope(intent.documentReceipt, scope);
          if (intent.pendingCustody) throw Object.assign(new Error('Pending private document intent.'), { code: 'ENOENT' });
        }
        const previous = custody && !stage ? await readMetadata(input.requestId, input) : await read(input.requestId, input);
        assertUploadScope(previous.documentReceipt, scope);
        if (previous.documentReceipt.receipt.sha256 !== input.sha256.toLowerCase()
          || previous.documentReceipt.receipt.sizeBytes !== input.sizeBytes) fail(409, 'MOCK_DOCUMENT_REQUEST_REUSED');
        const retained = submission({ ...input, sessionId: previous.originalSessionId,
          kind: previous.documentReceipt.kind, owner: previous.documentReceipt.owner, formNumber: previous.documentReceipt.formNumber,
          part: previous.documentReceipt.part, caption: previous.documentReceipt.caption,
          contentType: previous.documentReceipt.contentType, sizeBytes: previous.documentReceipt.receipt.sizeBytes,
          sha256: previous.documentReceipt.receipt.sha256,
          fileData: 'bytes' in previous ? (previous.bytes as Buffer).toString('base64') : input.fileData,
          source: previous.documentReceipt.source, spousePersonBindingHash: previous.spousePersonBindingHash,
          spouseSelfUpload: previous.documentReceipt.uploadedBy === 'spouse' ? true : undefined,
          replacesVersionId: previous.replacesVersionId }, replacement);
        if (!sameFile(incoming, retained)) fail(409, 'MOCK_DOCUMENT_REQUEST_REUSED');
        return project(previous);
      } catch (error) {
        if (!knownError(error, 'ENOENT')) throw error;
        // A pending cloud intent is not a missing local record. Never replace
        // it or perform provider recovery inside the final Case transaction.
        if (!stage && object(error) && error.pendingCustody === true) fail(503, 'MOCK_DOCUMENT_CUSTODY_NOT_STAGED');
      }
      if (useCloud && !stage) fail(503, 'MOCK_DOCUMENT_CUSTODY_NOT_STAGED');
      // A rejected first write must not leave a private original for GET to recover.
      if (beforeCreate) await beforeCreate(practiceDocumentId(incoming));
      await store.receive(incoming);
      return project(custody ? await readMetadata(input.requestId, input) : await read(input.requestId, input));
  }
  return {
    cloudCustody: Boolean(custody),
    processingStoreId: custody?.storeId,
    usesCloudCustody,
    validateReceive(value: unknown, replacement?: GuidedDocumentReceipt) {
      const input = receiveInput(value);
      assertUploadScope(input);
      return practiceDocumentId(submission(input, replacement));
    },
    receive: (value: unknown, replacement?: GuidedDocumentReceipt, beforeCreate?: (documentId: string) => Promise<void>, scope?: UploadScope) =>
      receive(value, replacement, beforeCreate, false, scope),
    async stageReceive(value: unknown, replacement?: GuidedDocumentReceipt, scope?: UploadScope) {
      if (!custody) fail(503, 'MOCK_DOCUMENT_CUSTODY_NOT_CONFIGURED');
      return receive(value, replacement, undefined, true, scope);
    },
    async stageRetry(id: string, value: IntakeMockStorageContext, scope?: UploadScope) {
      const expected = context(value);
      if (!usesCloudCustody(expected.taxFilingCaseId)) fail(503, 'MOCK_DOCUMENT_CUSTODY_NOT_CONFIGURED');
      const intent = await readIntent(id, expected);
      assertUploadScope(intent.documentReceipt, scope);
      const saved = await read(id, expected);
      try { return project(saved); } finally { saved.bytes.fill(0); }
    },
    read,
    readSealedOriginal,
    async readMetadata(id: string, expected?: IntakeMockStorageContext) {
      const saved = await readMetadata(id, expected);
      assertUploadScope(saved.documentReceipt);
      return saved;
    },
    async readIntent(id: string, expected: IntakeMockStorageContext) {
      const saved = await readIntent(id, expected);
      assertUploadScope(saved.documentReceipt);
      return saved;
    },
    /** Internal derivative access only. The service must admit the exact
     * server-owned page mapping before and after this bounded private read. */
    async readDerivative(id: string, checked?: DocumentDerivative) {
      if (checked && checked.id !== id) fail(503, 'MOCK_DOCUMENT_DERIVATIVE_UNAVAILABLE');
      await ready();
      const derivative = await store.readDerivative(id);
      await ready();
      return derivative.custody ? { receipt: { ...derivative.receipt, custody: derivative.custody as CustodyLocator }, bytes: derivative.bytes }
        : { receipt: derivative.receipt, bytes: derivative.bytes };
    },
    async publishDerivative(attemptId: string, page: number, bytes: Buffer, _signal?: AbortSignal, useCustody = Boolean(custody)): Promise<DocumentDerivative> {
      await ready();
      const derivative: unknown = await store.publishDerivative(attemptId, page, bytes, useCustody);
      await ready();
      if (!object(derivative) || Object.keys(derivative).length !== 5 + (Object.hasOwn(derivative, 'custody') ? 1 : 0)
        || !['id', 'page', 'sha256', 'sizeBytes', 'contentType'].every(key => Object.hasOwn(derivative, key))
        || typeof derivative.id !== 'string' || !/^[0-9a-f]{64}$/.test(derivative.id)
        || typeof derivative.page !== 'number' || !Number.isInteger(derivative.page) || derivative.page !== page
        || typeof derivative.sha256 !== 'string' || derivative.sha256 !== createHash('sha256').update(bytes).digest('hex')
        || typeof derivative.sizeBytes !== 'number' || !Number.isSafeInteger(derivative.sizeBytes)
        || derivative.sizeBytes !== bytes.length || derivative.contentType !== 'image/png') {
        fail(503, 'MOCK_DOCUMENT_DERIVATIVE_UNAVAILABLE');
      }
      if (Boolean(derivative.custody) !== useCustody) fail(503, 'MOCK_DOCUMENT_DERIVATIVE_UNAVAILABLE');
      return { id: derivative.id, page: derivative.page, sha256: derivative.sha256,
        sizeBytes: derivative.sizeBytes, contentType: 'image/png', ...(derivative.custody ? { custody: derivative.custody as CustodyLocator } : {}) };
    },
    async listCase(value: IntakeMockStorageContext, expectedReceipts?: readonly GuidedDocumentReceipt[]): Promise<readonly IntakeMockUploadReference[]> {
      if (expectedReceipts && !isGuidedDocumentReceipts(expectedReceipts)) fail(503, 'MOCK_DOCUMENT_RECEIPT_UNAVAILABLE');
      const allowed = context(value), uploads: IntakeMockUploadReference[] = [];
      await ready();
      for (const id of await store.requestIds()) {
        const stored = await readMetadata(id);
        if (stored.taxFilingCaseId === allowed.taxFilingCaseId && stored.userId === allowed.userId
          && !isPrivateRequestedFile(stored.documentReceipt)) uploads.push(project(stored));
      }
      if (!isGuidedDocumentReceipts(uploads.map(upload => upload.documentReceipt))) fail(503, 'MOCK_DOCUMENT_RECEIPT_UNAVAILABLE');
      await ready();
      return uploads;
    },
    async retry(id: string, value: IntakeMockStorageContext, scope?: UploadScope): Promise<IntakeMockUploadReference> {
      // Current account/case permission replaces the old sign-in as authority;
      // the original session is retained solely as immutable upload provenance.
      const saved = await readMetadata(id, context(value));
      assertUploadScope(saved.documentReceipt, scope);
      return project(saved);
    },
  };
}

/** Explicit ordinary local development selection. A missing or wrong profile
 * is never replaced with the broad ambient developer credentials. */
export async function createConfiguredIntakeDocumentStorage(root: string, environment = process.env) {
  const mode = environment.JAMBO_INTAKE_STORAGE_BACKEND;
  if (mode === undefined || mode === 'local') return createIntakeDocumentStorage(root);
  if (mode !== 's3-development' || environment.NODE_ENV !== 'development'
    || environment.JAMBO_INTAKE_MOCK_ENABLED !== 'true' || environment.JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED !== 'true') {
    fail(503, 'MOCK_DOCUMENT_CUSTODY_NOT_CONFIGURED');
  }
  const selectedCaseId = environment.JAMBO_INTAKE_S3_CASE_ID;
  const mockCaseIds = environment.JAMBO_INTAKE_MOCK_CASE_IDS?.split(',');
  const canonicalCaseId = (id: string) => identifier.test(id) && id === id.toLowerCase();
  if (!selectedCaseId || !canonicalCaseId(selectedCaseId) || !mockCaseIds?.length || mockCaseIds.length > 10
    || mockCaseIds.some(id => !canonicalCaseId(id)) || new Set(mockCaseIds).size !== mockCaseIds.length
    || !mockCaseIds.includes(selectedCaseId)) fail(503, 'MOCK_DOCUMENT_CUSTODY_NOT_CONFIGURED');
  const writerProfile = environment.JAMBO_INTAKE_S3_WRITER_PROFILE, readerProfile = environment.JAMBO_INTAKE_S3_READER_PROFILE;
  if (!writerProfile || !readerProfile || writerProfile === readerProfile
    || !/^jambo-finance-tax-dev-[a-z0-9-]+$/.test(writerProfile) || !/^jambo-finance-tax-dev-[a-z0-9-]+$/.test(readerProfile)) {
    fail(503, 'MOCK_DOCUMENT_CUSTODY_NOT_CONFIGURED');
  }
  const [{ S3Client }, { fromIni }, { createIntakeS3Custody }] = await Promise.all([
    import('@aws-sdk/client-s3'), import('@aws-sdk/credential-provider-ini'), import('./intake-s3-custody.ts'),
  ]);
  const region = 'us-east-2' as const;
  const client = (profile: string) => new S3Client({ region, credentials: fromIni({ profile }), maxAttempts: 2,
    responseChecksumValidation: 'WHEN_REQUIRED' });
  return createIntakeDocumentStorage(root, createIntakeS3Custody({
    region, bucket: environment.JAMBO_INTAKE_S3_BUCKET ?? '', expectedBucketOwner: environment.JAMBO_INTAKE_S3_EXPECTED_OWNER ?? '',
    kmsKeyArn: environment.JAMBO_INTAKE_S3_KMS_KEY_ARN ?? '',
  }, { writer: client(writerProfile), reader: client(readerProfile) }), selectedCaseId);
}

/** The Web and scanner use the same seal and store version with their own
 * separately configured workload roles. Fixtures inject only these SDK ports. */
export async function createReleaseIntakeDocumentStorage(root: string, profile: IntakeS3ReleaseProfile, sdk: IntakeS3ReleaseSdk) {
  const { createReleaseIntakeS3Custody } = await import('./intake-s3-custody.ts');
  return createIntakeDocumentStorage(root, await createReleaseIntakeS3Custody(profile, sdk));
}

export async function createHostedReleaseIntakeDocumentStorage(root: string, profile: IntakeS3ReleaseProfile) {
  return createIntakeDocumentStorage(root, await createHostedReleaseIntakeCustody(profile));
}

// An isolated release check needs the same versioned storage client without
// opening an intake folder, creating a receipt or selecting a client's case.
export async function createHostedReleaseIntakeCustody(profile: IntakeS3ReleaseProfile): Promise<DocumentCustody> {
  if (['AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE',
    'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_WEB_IDENTITY_TOKEN_FILE',
    'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI']
    .some(name => process.env[name] !== undefined)) fail(503, 'MOCK_DOCUMENT_CUSTODY_NOT_CONFIGURED');
  const [{ S3Client }, { STSClient, GetCallerIdentityCommand }, { open, constants }] = await Promise.all([
    import('@aws-sdk/client-s3'), import('@aws-sdk/client-sts'), import('node:fs/promises'),
  ]);
  // Each container sees only its own directory. Reopen after atomic replacement
  // so custody can verify the new session against this service's exact role.
  const credentials: IntakeS3ReleaseSdk['credentials'] = async () => {
    const file = await open('/run/jambo-finance-aws/credentials.json',
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== 0 || stat.gid !== 1000 || (stat.mode & 0o7777) !== 0o440
        || stat.nlink !== 1 || stat.size < 1 || stat.size > 16_384) fail(503, 'MOCK_DOCUMENT_CUSTODY_NOT_CONFIGURED');
      const session = JSON.parse(await file.readFile('utf8'));
      if (session?.Version !== 1 || Object.keys(session).length !== 5
        || ![session.AccessKeyId, session.SecretAccessKey, session.SessionToken].every(
          value => typeof value === 'string' && /^[!-~]+$/.test(value))
        || typeof session.Expiration !== 'string' || !(Date.parse(session.Expiration) > Date.now())) {
        fail(503, 'MOCK_DOCUMENT_CUSTODY_NOT_CONFIGURED');
      }
      return { accessKeyId: session.AccessKeyId, secretAccessKey: session.SecretAccessKey,
        sessionToken: session.SessionToken, expiration: new Date(session.Expiration) };
    } finally { await file.close(); }
  };
  const { createReleaseIntakeS3Custody } = await import('./intake-s3-custody.ts');
  return createReleaseIntakeS3Custody(profile, {
    credentials,
    async identify(region, verified, signal) {
      // AWS adds source labels. Give each client its own copy, including the expiry date.
      const sts = new STSClient({ region, credentials: structuredClone(verified), ignoreConfiguredEndpointUrls: true, maxAttempts: 2 });
      try { return await sts.send(new GetCallerIdentityCommand({}), { abortSignal: signal }); }
      finally { sts.destroy(); }
    },
    createClient: (region, checkedCredentials) => new S3Client({ region, credentials: async () => structuredClone(await checkedCredentials()),
      ignoreConfiguredEndpointUrls: true, maxAttempts: 2, responseChecksumValidation: 'WHEN_REQUIRED' }),
  });
}
