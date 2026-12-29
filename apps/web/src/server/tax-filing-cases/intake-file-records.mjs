// Shared private Node file-record primitives. The application wrapper owns admission;
// the practice fixture reuses these exact bytes, receipts and backup contracts.
import { Buffer } from 'node:buffer';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { isGuidedDocumentPart, isGuidedW2FormNumber } from '../../features/client-account/intake-contracts.ts';

const maximumBytes = 256 * 1024;
const maximumBase64Length = Math.ceil(maximumBytes / 3) * 4;
const maximumDerivativeBytes = 4 * 1024 * 1024;
const maximumDerivativeBase64Length = Math.ceil(maximumDerivativeBytes / 3) * 4;
const maximumDerivativeRecordBytes = maximumDerivativeBase64Length + 1024;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const invalidOpaqueCharacter = /[^!-~]/;
const sections = new Set([null, 'identity', 'wages', 'other', 'stateLocal']);
const jointSubjects = new Set(['primary', 'spouse']);
const fileSignatures = new Map([
  ['application/pdf', Buffer.from('%PDF-')],
  ['image/jpeg', Buffer.from([0xff, 0xd8, 0xff])],
  ['image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
]);
const backupName = 'practice-w2-backup.enc';
const backupContext = Buffer.from('jambo-finance-practice-w2-backup-v1');
const ivLength = 12;
const tagLength = 16;

function errorWithStatus(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function isUuid(value) {
  return typeof value === 'string' && value.length === 36 && uuid.test(value);
}

function normalizedUuid(value) {
  if (!isUuid(value)) {
    throw errorWithStatus(400, 'Invalid practice W-2 identifier.');
  }
  return value.toLowerCase();
}

function isOpaqueId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !invalidOpaqueCharacter.test(value);
}

export function validateDocumentSource(source, kind, subject, formNumber) {
  if (source === undefined) return undefined;
  const spouse = subject === 'spouse';
  const keys = spouse ? ['type', 'id', 'record', 'personId'] : ['type', 'id', 'record'];
  if (!source || typeof source !== 'object' || Array.isArray(source)
    || Object.keys(source).length !== keys.length || !keys.every(key => Object.hasOwn(source, key))
    || !isUuid(source.id) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(source.id)
    || !['primary', 'spouse'].includes(subject) || (kind === 'w2' ? !isGuidedW2FormNumber(formNumber) : formNumber !== 1)
    || spouse && (!isUuid(source.personId) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(source.personId))
    || !(source.type === 'employer' && kind === 'w2' && source.record === 'w2'
      || source.type === 'business' && kind === 'support' && ['income', 'expenses'].includes(source.record)
      || source.type === 'form1099' && kind === 'support' && source.record === '1099')) {
    throw errorWithStatus(400, 'Invalid practice document source.');
  }
  return { type: source.type, id: source.id, record: source.record, ...(spouse ? { personId: source.personId } : {}) };
}

// The metadata-only branch is private and is used only to validate sealed
// custody intents. Actual submissions and byte reads still use the full check.
function validateSubmission(input, metadataOnly = false) {
  const { requestId, caseId, userId, sessionId, fileData, sizeBytes, sha256, contentType, section, boxOne,
    boxOneSource, subject, kind, caption, formNumber, part, source, spousePersonBindingHash, spouseSelfUpload, replacesVersionId, replacementDocumentId } = input ?? {};
  const signature = fileSignatures.get(contentType);
  if (!isOpaqueId(userId) || !isOpaqueId(sessionId)
    || (metadataOnly ? fileData !== undefined : typeof fileData !== 'string' || fileData.length > maximumBase64Length)
    || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > maximumBytes
    || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)
    || !signature || !sections.has(section)
    || (boxOne !== null && (section !== 'wages' || typeof boxOne !== 'string' || boxOne.length > 64))
    || (boxOneSource !== undefined && (section !== 'wages' || boxOne !== null || (kind !== undefined && kind !== 'w2')
      || !['blank', 'unreadable'].includes(boxOneSource)))) {
    throw errorWithStatus(400, 'Invalid practice W-2 submission.');
  }
  const joint = subject !== undefined || kind !== undefined || caption !== undefined;
  if (joint && (!jointSubjects.has(subject) || !['w2', 'support'].includes(kind)
    || (kind === 'w2' ? caption !== null
      : typeof caption !== 'string' || !caption.trim() || caption.length > 160 || /\p{Cc}/u.test(caption)))) {
    throw errorWithStatus(400, 'Invalid practice joint document details.');
  }
  const grouped = formNumber !== undefined || part !== undefined;
  if (grouped && (!joint || !isGuidedW2FormNumber(formNumber) || !isGuidedDocumentPart(part)
    || (formNumber !== 1 && (kind !== 'w2' || !source && (subject !== 'primary' || formNumber !== 2)))
    || (part !== 'whole' && (kind !== 'w2' || contentType === 'application/pdf')))) {
    throw errorWithStatus(400, 'Invalid practice form or file part.');
  }
  const bytes = metadataOnly ? null : Buffer.from(fileData, 'base64');
  if (replacesVersionId !== undefined && (!kind || !isUuid(replacesVersionId))) {
    throw errorWithStatus(400, 'Invalid replacement document version.');
  }
  if (replacementDocumentId !== undefined && (kind !== 'support' || replacesVersionId === undefined
    || typeof replacementDocumentId !== 'string' || !/^[0-9a-f]{64}$/.test(replacementDocumentId))) {
    throw errorWithStatus(400, 'Invalid private replacement document binding.');
  }
  const documentSource = validateDocumentSource(source, kind, subject, formNumber);
  if (spouseSelfUpload !== undefined && (spouseSelfUpload !== true || !spousePersonBindingHash)) {
    throw errorWithStatus(400, 'Invalid private spouse upload.');
  }
  if (spousePersonBindingHash !== undefined && (subject !== 'spouse' || !documentSource?.personId
    || typeof spousePersonBindingHash !== 'string' || !/^[0-9a-f]{64}$/.test(spousePersonBindingHash))) {
    throw errorWithStatus(400, 'Invalid private spouse document binding.');
  }
  const digest = metadataOnly ? sha256.toLowerCase() : createHash('sha256').update(bytes).digest('hex');
  if (!metadataOnly && (bytes.length !== sizeBytes || bytes.toString('base64') !== fileData
    || digest !== sha256.toLowerCase() || !bytes.subarray(0, signature.length).equals(signature))) {
    throw errorWithStatus(400, 'Invalid practice W-2 bytes.');
  }
  return {
    input: { requestId: normalizedUuid(requestId), caseId: normalizedUuid(caseId), userId, sessionId,
      fileData, sizeBytes, sha256: digest, contentType, section, boxOne,
      ...(boxOneSource !== undefined ? { boxOneSource } : {}), ...(joint ? { subject, kind, caption } : {}),
      ...(grouped ? { formNumber, part } : {}), ...(documentSource ? { source: documentSource } : {}),
      ...(spousePersonBindingHash !== undefined ? { spousePersonBindingHash } : {}),
      ...(spouseSelfUpload ? { spouseSelfUpload: true } : {}),
      ...(replacesVersionId !== undefined ? { replacesVersionId: normalizedUuid(replacesVersionId) } : {}),
      ...(replacementDocumentId !== undefined ? { replacementDocumentId } : {}) },
    bytes,
  };
}

export function validateDocumentSubmission(input) {
  const validated = validateSubmission(input);
  return { input: validated.input, bytes: /** @type {Buffer} */ (validated.bytes) };
}

function jointRecordChecksum(input, receipt) {
  const binding = { ...input };
  delete binding.fileData;
  return createHash('sha256').update(JSON.stringify({ binding, receipt })).digest('hex');
}

/** @param {ReturnType<typeof validateDocumentSubmission>['input']} input */
export function practiceDocumentId(input) {
  const { caseId, subject, kind, requestId, formNumber = 1, part = 'whole', source, spousePersonBindingHash, replacementDocumentId } = input;
  if (!kind) return caseId;
  if (kind === 'support' && replacementDocumentId !== undefined) return replacementDocumentId;
  // Each form part has a stable document ID. Supporting uploads each have their own ID.
  const slot = [caseId, kind, subject];
  if (source) slot.push(source.type, source.id, source.record);
  if (source?.personId) slot.push(source.personId, spousePersonBindingHash ?? null);
  if (kind === 'support') slot.push(requestId);
  else if (formNumber !== 1 || part !== 'whole') slot.push(formNumber, part);
  return createHash('sha256').update(JSON.stringify(slot)).digest('hex');
}

function validateRecord(record) {
  const { input, bytes } = validateDocumentSubmission(record?.input);
  const receipt = record.receipt;
  if (receipt?.documentId !== practiceDocumentId(input) || normalizedUuid(receipt.versionId) === input.requestId
    || receipt.sizeBytes !== input.sizeBytes || receipt.sha256 !== input.sha256 || receipt.state !== 'received') {
    throw new Error('Invalid stored practice W-2 receipt.');
  }
  const bindingChecksum = record.bindingChecksum;
  if ((input.kind ? jointRecordChecksum(input, receipt) : undefined) !== bindingChecksum) {
    throw new Error('Invalid stored practice joint document binding.');
  }
  return { input, receipt, bytes, bindingChecksum };
}

function readShape({ input, receipt, bytes }) {
  const { requestId, caseId, userId, sessionId, contentType, section, boxOne, boxOneSource, subject, kind, caption, formNumber, part, source, spousePersonBindingHash } = input;
  return { receipt, requestId, caseId, userId, sessionId, contentType, section, boxOne, bytes,
    ...(boxOneSource !== undefined ? { boxOneSource } : {}),
    ...(kind ? { subject, kind, caption } : {}), ...(formNumber !== undefined ? { formNumber, part } : {}),
    ...(source ? { source: { ...source } } : {}), ...(spousePersonBindingHash !== undefined ? { spousePersonBindingHash } : {}),
    ...(input.spouseSelfUpload ? { spouseSelfUpload: true } : {}),
    ...(input.replacesVersionId !== undefined ? { replacesVersionId: input.replacesVersionId } : {}),
    ...(input.replacementDocumentId !== undefined ? { replacementDocumentId: input.replacementDocumentId } : {}) };
}

async function publishPrivateFile(directory, data, publish) {
  const temporary = join(directory, `.w2-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, data, { flag: 'wx', mode: 0o600, flush: true });
    return await publish(temporary);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function privateDirectory(directory) {
  const state = await lstat(directory);
  if (!state.isDirectory() || state.isSymbolicLink() || state.uid !== process.getuid?.() || (state.mode & 0o077) !== 0) {
    throw new Error('The private document directory is unavailable.');
  }
}

async function readPrivateFile(filename, maximum = 512 * 1024) {
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const state = await handle.stat();
    if (!state.isFile() || state.uid !== process.getuid?.() || (state.mode & 0o077) !== 0 || state.size > maximum) {
      throw new Error('The private document record is unavailable.');
    }
    const bytes = await handle.readFile();
    if (bytes.length > maximum) throw new Error('The private document record exceeds its limit.');
    return bytes;
  } finally { await handle.close(); }
}

// These primitives prove byte integrity only. The processor/service owns content
// validation, malware evidence and current authorization before byte release.
function derivativeRecord(attemptId, page, value) {
  const normalizedAttemptId = normalizedUuid(attemptId);
  if (!Number.isInteger(page) || page < 1 || page > 20 || !Buffer.isBuffer(value)
    || value.length < 8 || value.length > maximumDerivativeBytes
    || !value.subarray(0, 8).equals(fileSignatures.get('image/png'))) {
    throw errorWithStatus(400, 'Invalid private derivative bytes.');
  }
  const bytes = Buffer.from(value);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const id = createHash('sha256').update(JSON.stringify([normalizedAttemptId, page, sha256])).digest('hex');
  const receipt = { id, page, sha256, sizeBytes: bytes.length, contentType: 'image/png' };
  return { attemptId: normalizedAttemptId, page, receipt, fileData: bytes.toString('base64') };
}

function validateDerivativeRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)
    || Object.keys(record).sort().join(',') !== 'attemptId,fileData,page,receipt'
    || typeof record.fileData !== 'string' || record.fileData.length > maximumDerivativeBase64Length
    || !record.receipt || typeof record.receipt !== 'object' || Array.isArray(record.receipt)
    || Object.keys(record.receipt).sort().join(',') !== 'contentType,id,page,sha256,sizeBytes') {
    throw new Error('Invalid private derivative record.');
  }
  const bytes = Buffer.from(record.fileData, 'base64');
  const canonical = derivativeRecord(record.attemptId, record.page, bytes);
  const receipt = record.receipt;
  if (canonical.attemptId !== record.attemptId || canonical.fileData !== record.fileData
    || canonical.receipt.id !== receipt.id || canonical.receipt.page !== receipt.page
    || canonical.receipt.sha256 !== receipt.sha256 || canonical.receipt.sizeBytes !== receipt.sizeBytes
    || receipt.contentType !== 'image/png') {
    throw new Error('Invalid private derivative integrity.');
  }
  return { record: canonical, bytes };
}

function requireBackupKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new TypeError('Expected a 32-byte fixture backup key.');
}

/** @typedef {import('./intake-s3-custody.ts').DocumentCustody} DocumentCustody */
/** @typedef {import('./intake-s3-custody.ts').CustodyIdentity} CustodyIdentity */
/** @typedef {import('./intake-s3-custody.ts').CustodyLocator} CustodyLocator */
const developmentCustodyProvider = 's3-development';
const hashJson = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hexDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function hasExactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function inputBinding(input) {
  const binding = { ...input };
  delete binding.fileData;
  return binding;
}

function sealIntent(provider, kind, data) {
  const payload = { storage: provider, schema: 1, kind, ...data };
  return { ...payload, intentSha256: hashJson(payload) };
}

function originalIntent(provider, input, receipt) {
  return sealIntent(provider, 'original', { input: inputBinding(input), receipt,
    ...(input.kind ? { bindingChecksum: jointRecordChecksum(input, receipt) } : {}) });
}

function derivativeIntent(provider, record) {
  return sealIntent(provider, 'derivative', { attemptId: record.attemptId, page: record.page, receipt: record.receipt });
}

function validateIntent(provider, record, kind, id) {
  const invalid = () => { throw new Error('Invalid private S3 document intent.'); };
  if (!hasExactKeys(record, ['storage', 'schema', 'kind', 'receipt', 'intentSha256',
    ...(kind === 'original' ? ['input', ...(record?.input?.kind ? ['bindingChecksum'] : [])] : ['attemptId', 'page'])])
    || record.storage !== provider || record.schema !== 1 || record.kind !== kind || !hexDigest(record.intentSha256)) invalid();
  const { intentSha256, ...payload } = record;
  if (hashJson(payload) !== intentSha256) invalid();
  const receipt = record.receipt;
  if (kind === 'original') {
    if (!record.input || typeof record.input !== 'object' || Array.isArray(record.input) || Object.hasOwn(record.input, 'fileData')) invalid();
    const input = inputBinding(validateSubmission(record.input, true).input);
    if (JSON.stringify(input) !== JSON.stringify(record.input) || input.requestId !== id
      || !hasExactKeys(receipt, ['documentId', 'versionId', 'sizeBytes', 'sha256', 'state'])
      || receipt.documentId !== practiceDocumentId(input) || normalizedUuid(receipt.versionId) !== receipt.versionId
      || receipt.versionId === input.requestId || receipt.sizeBytes !== input.sizeBytes || receipt.sha256 !== input.sha256
      || receipt.state !== 'received'
      || (input.kind ? jointRecordChecksum(input, receipt) : undefined) !== record.bindingChecksum) invalid();
  } else if (!hasExactKeys(receipt, ['id', 'page', 'sizeBytes', 'sha256', 'contentType'])
    || normalizedUuid(record.attemptId) !== record.attemptId || !Number.isInteger(record.page) || record.page < 1 || record.page > 20
    || receipt.id !== id || !hexDigest(receipt.id) || receipt.page !== record.page || !hexDigest(receipt.sha256)
    || receipt.id !== hashJson([record.attemptId, record.page, receipt.sha256])
    || !Number.isSafeInteger(receipt.sizeBytes) || receipt.sizeBytes < 8 || receipt.sizeBytes > maximumDerivativeBytes
    || receipt.contentType !== 'image/png') invalid();
  return record;
}

/** @returns {CustodyIdentity} */
function intentIdentity(intent) {
  const { receipt } = intent;
  return { kind: intent.kind, id: intent.kind === 'original' ? receipt.versionId : receipt.id,
    sha256: receipt.sha256, sizeBytes: receipt.sizeBytes,
    contentType: intent.kind === 'original' ? intent.input.contentType : receipt.contentType };
}

function sealedLocator(intent, locator) {
  const payload = { storage: intent.storage, schema: 1, intentSha256: intent.intentSha256, custody: locator };
  return { ...payload, locatorSha256: hashJson(payload) };
}

/** @returns {CustodyLocator} */
function checkedLocator(custody, intent, locator) {
  custody.validateLocator(intentIdentity(intent), locator);
  if (locator.provider !== intent.storage) throw new Error('Invalid private S3 document locator provider.');
  return { provider: locator.provider, storeId: locator.storeId, key: locator.key, versionId: locator.versionId,
    sha256: locator.sha256, sizeBytes: locator.sizeBytes, contentType: locator.contentType };
}

/** @returns {CustodyLocator} */
function validateLocatorRecord(custody, intent, record) {
  if (!hasExactKeys(record, ['storage', 'schema', 'intentSha256', 'custody', 'locatorSha256'])
    || record.storage !== intent.storage || record.schema !== 1 || record.intentSha256 !== intent.intentSha256
    || !hexDigest(record.locatorSha256)) throw new Error('Invalid private S3 document locator.');
  const { locatorSha256, ...payload } = record;
  if (hashJson(payload) !== locatorSha256) throw new Error('Invalid private S3 document locator integrity.');
  return checkedLocator(custody, intent, record.custody);
}

function validateIntentBytes(intent, value) {
  const identity = intentIdentity(intent);
  if (!Buffer.isBuffer(value) || value.length !== identity.sizeBytes) {
    throw new Error('Private S3 document bytes do not match the sealed intent.');
  }
  const bytes = Buffer.from(value);
  if (createHash('sha256').update(bytes).digest('hex') !== identity.sha256) {
    throw new Error('Private S3 document bytes do not match the sealed intent.');
  }
  if (intent.kind === 'original') {
    return validateRecord({ input: { ...intent.input, fileData: bytes.toString('base64') },
      receipt: intent.receipt, bindingChecksum: intent.bindingChecksum });
  }
  const canonical = derivativeRecord(intent.attemptId, intent.page, bytes);
  if (JSON.stringify(canonical.receipt) !== JSON.stringify(intent.receipt)) {
    throw new Error('Private S3 derivative bytes do not match the sealed intent.');
  }
  return { record: canonical, bytes };
}

// If the provider loses or refuses an already recorded version, that is not
// the same thing as a wholly unreceived pending intent. Do not let a caller's
// normal ENOENT retry path turn a broken acknowledged pointer into a new put.
async function custodyCall(call) {
  try { return await call(); }
  catch (error) {
    if (error?.code === 'ENOENT') throw new Error('Private S3 document custody is unavailable.', { cause: error });
    throw error;
  }
}

function pendingCustodyIntent() {
  return Object.assign(new Error('Private S3 document intent has no acknowledged version.'), { code: 'ENOENT', pendingCustody: true });
}

async function syncPrivateDirectory(directory) {
  const handle = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try { await handle.sync(); } finally { await handle.close(); }
}

/** The local fixture retains its original combined record and backup format.
 * An explicitly configured development custody stores only sealed metadata
 * locally and publishes bytes using the exact remote version contract.
 * @param {string} root
 * @param {DocumentCustody} [custody]
 * @param {string} [cloudCaseId] Exact selected Case for new originals. Omitted only by explicit private fixture injection.
 */
export async function createDocumentRecordStorage(root, custody, cloudCaseId) {
  if (custody !== undefined && (!custody || !['validateLocator', 'put', 'recover', 'read'].every(name => typeof custody[name] === 'function'))) {
    throw new TypeError('Invalid private development custody.');
  }
  if (cloudCaseId !== undefined && (!custody || typeof cloudCaseId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(cloudCaseId))) {
    throw new TypeError('Invalid private development custody Case.');
  }
  const provider = custody?.provider ?? developmentCustodyProvider;
  const releaseOnly = provider === 's3-intake';
  const usesCloudCustody = caseId => Boolean(custody) && (cloudCaseId === undefined || caseId === cloudCaseId);
  const primary = join(root, 'primary');
  const backup = join(root, 'backup');
  await mkdir(primary, { recursive: true, mode: 0o700 });
  await privateDirectory(primary);
  const recordPath = requestId => join(primary, `${requestId}.json`);
  const canonicalRoot = await realpath(root);
  const derivatives = join(canonicalRoot, 'derivatives');
  async function derivativeDirectory() {
    await privateDirectory(root);
    if (await realpath(root) !== canonicalRoot) throw new Error('The private derivative root changed.');
    await privateDirectory(canonicalRoot);
    await mkdir(derivatives, { recursive: true, mode: 0o700 });
    await privateDirectory(derivatives);
    if (await realpath(derivatives) !== derivatives) throw new Error('The private derivative directory changed.');
  }
  async function custodyDirectory(directory) {
    await privateDirectory(root);
    if (await realpath(root) !== canonicalRoot) throw new Error('The private custody root changed.');
    await privateDirectory(canonicalRoot);
    await privateDirectory(directory);
    if (await realpath(directory) !== join(canonicalRoot, directory === primary ? 'primary' : 'derivatives')) {
      throw new Error('The private custody directory changed.');
    }
  }

  async function publishCustodyMetadata(directory, filename, metadata) {
    await custodyDirectory(directory);
    try { await publishPrivateFile(directory, JSON.stringify(metadata), temporary => link(temporary, filename)); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    // Flush both the immutable entry and its directory chain before the
    // provider is contacted; a concurrent winner may not have synced yet.
    await custodyDirectory(directory);
    await syncPrivateDirectory(directory);
    await syncPrivateDirectory(canonicalRoot);
  }

  async function loadLocator(directory, id, intent) {
    await custodyDirectory(directory);
    let record;
    try { record = await readPrivateFile(join(directory, `${id}.custody.json`)); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const locator = validateLocatorRecord(custody, intent, JSON.parse(record.toString('utf8')));
    await custodyDirectory(directory);
    return locator;
  }

  async function readCustody(intent, directory, id, metadataOnly, incomingBytes) {
    if (!custody) throw new Error('The private S3 document custody is not configured.');
    const identity = intentIdentity(intent);
    let locator = await loadLocator(directory, id, intent);
    if (metadataOnly) {
      // The Case can read its admitted local metadata while holding the
      // database fence. Only an explicit byte read/retry recovers pending
      // provider work, outside that fence.
      if (!locator) throw pendingCustodyIntent();
      return { locator };
    }
    const pending = !locator;
    let verifiedInput;
    if (!locator) {
      // A previous selection may have reserved an original before provider
      // completion. Only the currently selected Case may complete that intent;
      // an existing sealed locator remains readable without current selection.
      if (intent.kind === 'original' && !usesCloudCustody(intent.input.caseId)) {
        throw new Error('Private S3 document intent is outside the selected development Case.');
      }
      // The sealed application receipt always precedes any provider write.
      // A provider denial or ambiguous versions must throw, not act absent.
      if (incomingBytes !== undefined) {
        // put proves the returned exact version against these very bytes,
        // including the conditional-write/lost-response recovery. Do not
        // independently list and fetch that same object a second time.
        locator = checkedLocator(custody, intent, await custodyCall(() => custody.put(identity, incomingBytes)));
        verifiedInput = incomingBytes;
      } else {
        const recovered = await custodyCall(() => custody.recover(identity));
        if (recovered === null) throw pendingCustodyIntent();
        locator = checkedLocator(custody, intent, recovered);
      }
    }
    const bytes = verifiedInput ?? await custodyCall(() => custody.read(identity, locator));
    const received = validateIntentBytes(intent, bytes);
    if (incomingBytes !== undefined && !received.bytes.equals(incomingBytes)) {
      throw errorWithStatus(409, 'Private S3 document identifier has conflicting bytes.');
    }
    await custodyDirectory(directory);
    if (pending) {
      // Revalidate the winning locator after the exclusive link. No fallback
      // to a newest object version and no replacement of an established pin.
      await publishCustodyMetadata(directory, join(directory, `${id}.custody.json`), sealedLocator(intent, locator));
      const established = await loadLocator(directory, id, intent);
      if (!established || JSON.stringify(established) !== JSON.stringify(locator)) {
        throw new Error('Private S3 document custody has competing version locators.');
      }
      locator = established;
    }
    return { locator, received };
  }

  async function readDerivativeRecord(id, incoming) {
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) {
      throw errorWithStatus(400, 'Invalid private derivative identifier.');
    }
    await derivativeDirectory();
    const raw = JSON.parse((await readPrivateFile(
      join(derivatives, `${id}.json`), maximumDerivativeRecordBytes)).toString('utf8'));
    if (raw && Object.hasOwn(raw, 'storage')) {
      const intent = validateIntent(provider, raw, 'derivative', id);
      if (incoming && (!incoming.useCustody || JSON.stringify(intent) !== JSON.stringify(derivativeIntent(provider, incoming.record)))) {
        throw errorWithStatus(409, 'Private derivative identifier has a conflicting storage binding.');
      }
      const { locator, received } = await readCustody(intent, derivatives, id, false,
        incoming ? Buffer.from(incoming.record.fileData, 'base64') : undefined);
      await derivativeDirectory();
      return { receipt: { ...received.record.receipt }, bytes: received.bytes, custody: locator };
    }
    if (releaseOnly) throw new Error('The sealed private derivative is unavailable.');
    const { record, bytes } = validateDerivativeRecord(raw);
    if (incoming?.useCustody) throw errorWithStatus(409, 'Private derivative identifier already belongs to local storage.');
    if (record.receipt.id !== id) throw new Error('Private derivative is filed under the wrong identifier.');
    await derivativeDirectory();
    return { receipt: { ...record.receipt }, bytes };
  }

  async function loadOriginalRecord(requestId) {
    const normalized = normalizedUuid(requestId);
    await privateDirectory(primary);
    const raw = JSON.parse((await readPrivateFile(recordPath(normalized))).toString('utf8'));
    return { normalized, raw };
  }

  function validateLocalOriginal(raw, normalized) {
    if (releaseOnly) throw new Error('The sealed private original is unavailable.');
    const record = validateRecord(raw);
    if (record.input.requestId !== normalized) throw new Error('Practice W-2 receipt is filed under the wrong request.');
    return record;
  }

  async function readRecord(requestId, options = {}) {
    const { normalized, raw } = await loadOriginalRecord(requestId);
    if (raw && Object.hasOwn(raw, 'storage')) {
      if (options.localOnly) throw new Error('The local fixture backup cannot copy S3 document bytes.');
      const intent = validateIntent(provider, raw, 'original', normalized);
      if (options.incoming && JSON.stringify(intent.input) !== JSON.stringify(inputBinding(options.incoming.input))) {
        throw errorWithStatus(409, 'This practice W-2 request already belongs to a different submission.');
      }
      const metadata = { input: intent.input, receipt: intent.receipt, bindingChecksum: intent.bindingChecksum };
      try {
        const { locator, received } = await readCustody(intent, primary, normalized, options.metadataOnly === true, options.incoming?.bytes);
        return { ...(received ?? metadata), custody: locator };
      } catch (error) {
        if (!custody || options.metadataOnly !== true || options.includePendingIntent !== true || error?.pendingCustody !== true) throw error;
        return { ...metadata, pendingCustody: /** @type {const} */ (true) };
      }
    }
    return validateLocalOriginal(raw, normalized);
  }

  function metadataShape(record) {
    const { bytes, ...metadata } = readShape(record);
    void bytes;
    return record.custody ? { ...metadata, custody: record.custody } : metadata;
  }

  /** Admit the sealed original before any provider read. This path has no
   * recovery or publication step and cannot repair a missing locator.
   * @param {string} requestId
   * @param {(record: ReturnType<typeof metadataShape>) => void} admit
   */
  async function readSealedOriginal(requestId, admit) {
    await custodyDirectory(primary);
    const { normalized, raw } = await loadOriginalRecord(requestId);
    if (raw && Object.hasOwn(raw, 'storage')) {
      if (!custody) throw new Error('The private S3 document custody is not configured.');
      const intent = validateIntent(provider, raw, 'original', normalized);
      const locator = await loadLocator(primary, normalized, intent);
      if (!locator) throw pendingCustodyIntent();
      await admit(globalThis.structuredClone(metadataShape({ input: intent.input, receipt: intent.receipt, custody: locator })));
      const bytes = await custodyCall(() => custody.read(intentIdentity(intent), locator));
      try {
        const record = validateIntentBytes(intent, bytes);
        await custodyDirectory(primary);
        return { ...readShape(record), custody: locator };
      } finally { if (Buffer.isBuffer(bytes)) bytes.fill(0); }
    }
    const record = validateLocalOriginal(raw, normalized);
    try {
      await admit(globalThis.structuredClone(metadataShape(record)));
      await custodyDirectory(primary);
      return readShape(record);
    } catch (error) { record.bytes.fill(0); throw error; }
  }

  async function requestIds() {
    await privateDirectory(primary);
    const entries = await readdir(primary, { withFileTypes: true });
    const records = entries.filter(entry => entry.name.endsWith('.json') && isUuid(entry.name.slice(0, -5)));
    if (records.some(entry => !entry.isFile() || entry.isSymbolicLink())) throw new Error('Invalid private document record entry.');
    const ids = records.map(entry => entry.name.slice(0, -5)).sort();
    if (!custody) return ids;
    const received = [];
    for (const id of ids) {
      try { await readRecord(id, { metadataOnly: true }); received.push(id); }
      catch (error) { if (error?.pendingCustody !== true) throw error; }
    }
    return received;
  }

  return {
    async publishDerivative(attemptId, page, bytes, useCustody = Boolean(custody)) {
      // Snapshot and validate before the first wait; callers cannot mutate the
      // output Buffer while it is being published.
      const record = derivativeRecord(attemptId, page, bytes);
      await derivativeDirectory();
      if (typeof useCustody !== 'boolean' || useCustody && !custody || releaseOnly && !useCustody) {
        throw new Error('The private S3 derivative custody is not configured.');
      }
      if (useCustody) {
        await publishCustodyMetadata(derivatives, join(derivatives, `${record.receipt.id}.json`), derivativeIntent(provider, record));
      } else try {
        await publishPrivateFile(derivatives, JSON.stringify(record), temporary =>
          link(temporary, join(derivatives, `${record.receipt.id}.json`)));
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      const saved = await readDerivativeRecord(record.receipt.id, { record, useCustody });
      if (JSON.stringify(saved.receipt) !== JSON.stringify(record.receipt)
        || !saved.bytes.equals(Buffer.from(record.fileData, 'base64'))) {
        throw errorWithStatus(409, 'Private derivative identifier has conflicting bytes.');
      }
      return saved.custody ? { ...saved.receipt, custody: saved.custody } : saved.receipt;
    },
    async readDerivative(id) { return readDerivativeRecord(id); },
    async receive(submission) {
      await privateDirectory(primary);
      const validated = validateDocumentSubmission(submission);
      const { input } = validated;
      const receipt = { documentId: practiceDocumentId(input), versionId: randomUUID(), sizeBytes: input.sizeBytes,
        sha256: input.sha256, state: 'received' };
      const bindingChecksum = input.kind ? jointRecordChecksum(input, receipt) : undefined;
      if (usesCloudCustody(input.caseId)) {
        await publishCustodyMetadata(primary, recordPath(input.requestId), originalIntent(provider, input, receipt));
        const saved = await readRecord(input.requestId, { incoming: validated });
        if (JSON.stringify(saved.input) !== JSON.stringify(input)) {
          throw errorWithStatus(409, 'This practice W-2 request already belongs to a different submission.');
        }
        return saved.receipt;
      }
      if (releaseOnly) throw new Error('The Case is outside the selected private custody.');
      try {
        await publishPrivateFile(primary, JSON.stringify({ input, receipt, bindingChecksum }), temporary => link(temporary, recordPath(input.requestId)));
        return receipt;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // A concurrent or previously selected cloud intent may already own
        // this request ID. Read only sealed metadata here: no provider recovery
        // is permitted from the local final-write path.
        const saved = await readRecord(input.requestId, { metadataOnly: true, incoming: validated });
        if (JSON.stringify(saved.input) !== JSON.stringify(saved.custody ? inputBinding(input) : input)) {
          throw errorWithStatus(409, 'This practice W-2 request already belongs to a different submission.');
        }
        return saved.receipt;
      }
    },
    async read(requestId) {
      const record = await readRecord(requestId);
      const value = readShape(record);
      return record.custody ? { ...value, custody: record.custody } : value;
    },
    readSealedOriginal,
    ...(custody ? {
      async readMetadata(requestId) { return metadataShape(await readRecord(requestId, { metadataOnly: true })); },
      // Only the private retry staging caller may inspect a pending intent.
      // Its reserved receipt is not yet an acknowledged receipt, and this
      // read must not contact the provider or enter the listing path.
      async readIntentMetadata(requestId) {
        const record = await readRecord(requestId, { metadataOnly: true, includePendingIntent: true });
        const metadata = metadataShape(record);
        return record.pendingCustody === true ? { ...metadata, pendingCustody: /** @type {const} */ (true) } : metadata;
      },
    } : {}),
    async count() {
      if (custody) return (await requestIds()).length;
      const entries = await readdir(primary, { withFileTypes: true });
      return entries.filter(entry => entry.isFile() && entry.name.endsWith('.json') && isUuid(entry.name.slice(0, -5))).length;
    },
    requestIds,
    async backUp(requestIds, key) {
      requireBackupKey(key);
      const records = await Promise.all(requestIds.map(async requestId => {
        const { input, receipt, bindingChecksum } = await readRecord(requestId, { localOnly: true });
        return { input, receipt, bindingChecksum };
      }));
      const iv = randomBytes(ivLength);
      const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: tagLength });
      cipher.setAAD(backupContext);
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(records), 'utf8'), cipher.final()]);
      const encoded = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
      await mkdir(backup, { recursive: true, mode: 0o700 });
      await privateDirectory(backup);
      await publishPrivateFile(backup, encoded, temporary => rename(temporary, join(backup, backupName)));
    },
  };
}

export async function restoreDocumentRecordBackup(root, key) {
  requireBackupKey(key);
  await privateDirectory(join(root, 'backup'));
  const encoded = await readPrivateFile(join(root, 'backup', backupName), Number.MAX_SAFE_INTEGER);
  if (encoded.length <= ivLength + tagLength) throw new Error('Incomplete practice W-2 backup.');
  const decipher = createDecipheriv('aes-256-gcm', key, encoded.subarray(0, ivLength), { authTagLength: tagLength });
  decipher.setAAD(backupContext);
  decipher.setAuthTag(encoded.subarray(ivLength, ivLength + tagLength));
  const plaintext = Buffer.concat([decipher.update(encoded.subarray(ivLength + tagLength)), decipher.final()]);
  return JSON.parse(plaintext.toString('utf8')).map(record => readShape(validateRecord(record)));
}
