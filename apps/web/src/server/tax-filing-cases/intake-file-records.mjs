// Shared private Node file-record primitives. The application wrapper owns admission;
// the practice fixture reuses these exact bytes, receipts and backup contracts.
import { Buffer } from 'node:buffer';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';

const maximumBytes = 256 * 1024;
const maximumBase64Length = Math.ceil(maximumBytes / 3) * 4;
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
    || !['primary', 'spouse'].includes(subject) || formNumber !== 1
    || spouse && (!isUuid(source.personId) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(source.personId))
    || !(source.type === 'employer' && kind === 'w2' && source.record === 'w2'
      || source.type === 'business' && kind === 'support' && ['income', 'expenses'].includes(source.record)
      || source.type === 'form1099' && kind === 'support' && source.record === '1099')) {
    throw errorWithStatus(400, 'Invalid practice document source.');
  }
  return { type: source.type, id: source.id, record: source.record, ...(spouse ? { personId: source.personId } : {}) };
}

export function validateDocumentSubmission(input) {
  const { requestId, caseId, userId, sessionId, fileData, sizeBytes, sha256, contentType, section, boxOne,
    boxOneSource, subject, kind, caption, formNumber, part, source, spousePersonBindingHash } = input ?? {};
  const signature = fileSignatures.get(contentType);
  if (!isOpaqueId(userId) || !isOpaqueId(sessionId)
    || typeof fileData !== 'string' || fileData.length > maximumBase64Length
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
  if (grouped && (!joint || ![1, 2].includes(formNumber) || !['whole', 'page-1', 'page-2'].includes(part)
    || (formNumber === 2 && (subject !== 'primary' || kind !== 'w2'))
    || (part !== 'whole' && (kind !== 'w2' || contentType === 'application/pdf')))) {
    throw errorWithStatus(400, 'Invalid practice form or file part.');
  }
  const bytes = Buffer.from(fileData, 'base64');
  const documentSource = validateDocumentSource(source, kind, subject, formNumber);
  if (spousePersonBindingHash !== undefined && (subject !== 'spouse' || !documentSource?.personId
    || typeof spousePersonBindingHash !== 'string' || !/^[0-9a-f]{64}$/.test(spousePersonBindingHash))) {
    throw errorWithStatus(400, 'Invalid private spouse document binding.');
  }
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== sizeBytes || bytes.toString('base64') !== fileData
    || digest !== sha256.toLowerCase() || !bytes.subarray(0, signature.length).equals(signature)) {
    throw errorWithStatus(400, 'Invalid practice W-2 bytes.');
  }
  return {
    input: { requestId: normalizedUuid(requestId), caseId: normalizedUuid(caseId), userId, sessionId,
      fileData, sizeBytes, sha256: digest, contentType, section, boxOne,
      ...(boxOneSource !== undefined ? { boxOneSource } : {}), ...(joint ? { subject, kind, caption } : {}),
      ...(grouped ? { formNumber, part } : {}), ...(documentSource ? { source: documentSource } : {}),
      ...(spousePersonBindingHash !== undefined ? { spousePersonBindingHash } : {}) },
    bytes,
  };
}

function jointRecordChecksum(input, receipt) {
  const binding = { ...input };
  delete binding.fileData;
  return createHash('sha256').update(JSON.stringify({ binding, receipt })).digest('hex');
}

function practiceDocumentId({ caseId, subject, kind, requestId, formNumber = 1, part = 'whole', source, spousePersonBindingHash }) {
  if (!kind) return caseId;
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
    ...(source ? { source: { ...source } } : {}), ...(spousePersonBindingHash !== undefined ? { spousePersonBindingHash } : {}) };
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

function requireBackupKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new TypeError('Expected a 32-byte fixture backup key.');
}

/** Local fixture only. A published record owns the exact bytes and the receipt together. */
export async function createDocumentRecordStorage(root) {
  const primary = join(root, 'primary');
  const backup = join(root, 'backup');
  await mkdir(primary, { recursive: true, mode: 0o700 });
  await privateDirectory(primary);
  const recordPath = requestId => join(primary, `${requestId}.json`);

  async function readRecord(requestId) {
    const normalized = normalizedUuid(requestId);
    await privateDirectory(primary);
    const record = validateRecord(JSON.parse((await readPrivateFile(recordPath(normalized))).toString('utf8')));
    if (record.input.requestId !== normalized) throw new Error('Practice W-2 receipt is filed under the wrong request.');
    return record;
  }

  return {
    async receive(submission) {
      await privateDirectory(primary);
      const { input } = validateDocumentSubmission(submission);
      const receipt = { documentId: practiceDocumentId(input), versionId: randomUUID(), sizeBytes: input.sizeBytes,
        sha256: input.sha256, state: 'received' };
      const bindingChecksum = input.kind ? jointRecordChecksum(input, receipt) : undefined;
      try {
        await publishPrivateFile(primary, JSON.stringify({ input, receipt, bindingChecksum }), temporary => link(temporary, recordPath(input.requestId)));
        return receipt;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const saved = await readRecord(input.requestId);
        if (JSON.stringify(saved.input) !== JSON.stringify(input)) {
          throw errorWithStatus(409, 'This practice W-2 request already belongs to a different submission.');
        }
        return saved.receipt;
      }
    },
    async read(requestId) { return readShape(await readRecord(requestId)); },
    async count() {
      const entries = await readdir(primary, { withFileTypes: true });
      return entries.filter(entry => entry.isFile() && entry.name.endsWith('.json') && isUuid(entry.name.slice(0, -5))).length;
    },
    async requestIds() {
      await privateDirectory(primary);
      const entries = await readdir(primary, { withFileTypes: true });
      const records = entries.filter(entry => entry.name.endsWith('.json') && isUuid(entry.name.slice(0, -5)));
      if (records.some(entry => !entry.isFile() || entry.isSymbolicLink())) throw new Error('Invalid private document record entry.');
      return records.map(entry => entry.name.slice(0, -5)).sort();
    },
    async backUp(requestIds, key) {
      requireBackupKey(key);
      const records = await Promise.all(requestIds.map(async requestId => {
        const { input, receipt, bindingChecksum } = await readRecord(requestId);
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
