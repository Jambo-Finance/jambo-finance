import 'server-only';

import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';
import process from 'node:process';
import { isGuidedDocumentReceipts } from '../../features/client-account/intake-contracts';
import type { GuidedDocumentReceipt, GuidedDocumentSource } from '../../features/client-account/intake-contracts';
import { createDocumentRecordStorage, validateDocumentSubmission } from './intake-file-records.mjs';

export type IntakeMockStorageContext = Readonly<{ taxFilingCaseId: string; userId: string }>;
export type IntakeMockReceiveInput = IntakeMockStorageContext & Readonly<{
  sessionId: string;
  requestId: string;
  kind: 'w2' | 'support';
  owner: 'primary' | 'spouse';
  /** Server-derived only; never accepted from the browser transport. */
  spousePersonBindingHash?: string;
  formNumber: 1 | 2;
  part: 'whole' | 'page-1' | 'page-2';
  caption: string | null;
  contentType: 'application/pdf' | 'image/jpeg' | 'image/png';
  sizeBytes: number;
  sha256: string;
  fileData: string;
  source?: GuidedDocumentSource;
}>;
type MockDocumentReceipt = GuidedDocumentReceipt & Readonly<{ formNumber: 1 | 2; part: 'whole' | 'page-1' | 'page-2' }>;
export type IntakeMockUploadReference = Readonly<{ uploadRequestId: string; documentReceipt: MockDocumentReceipt;
  spousePersonBindingHash?: string }>;
export type IntakeMockStoredUpload = IntakeMockUploadReference & IntakeMockStorageContext & Readonly<{
  originalSessionId: string;
  bytes: Buffer;
  spousePersonBindingHash?: string;
}>;

const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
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
    || Object.keys(value).some(key => !required.includes(key) && !['source', 'spousePersonBindingHash'].includes(key))
    || !['primary', 'spouse'].includes(value.owner as string)
    || value.owner === 'primary' && value.spousePersonBindingHash !== undefined
    || value.owner === 'spouse' && (!object(value.source) || !identifier.test(String(value.source.personId))
      || typeof value.spousePersonBindingHash !== 'string' || !/^[0-9a-f]{64}$/.test(value.spousePersonBindingHash))
    || !opaque(value.sessionId) || ![1, 2].includes(value.formNumber as number)
    || !['whole', 'page-1', 'page-2'].includes(value.part as string)) fail(400, 'INVALID_MOCK_DOCUMENT_REQUEST');
  const binding = context(value as IntakeMockStorageContext);
  return { ...value, ...binding, requestId: requestId(value.requestId) } as IntakeMockReceiveInput;
}
function submission(value: IntakeMockReceiveInput) {
  return validateDocumentSubmission({ requestId: value.requestId, caseId: value.taxFilingCaseId,
    userId: value.userId, sessionId: value.sessionId, subject: value.owner, kind: value.kind, caption: value.caption,
    formNumber: value.formNumber, part: value.part, contentType: value.contentType, sizeBytes: value.sizeBytes,
    sha256: value.sha256, fileData: value.fileData, section: null, boxOne: null,
    ...(value.source !== undefined ? { source: value.source } : {}),
    ...(value.spousePersonBindingHash !== undefined ? { spousePersonBindingHash: value.spousePersonBindingHash } : {}) }).input;
}
function sameFile(first: ReturnType<typeof submission>, second: ReturnType<typeof submission>): boolean {
  const identity = (row: ReturnType<typeof submission>) => [row.requestId, row.caseId, row.userId,
    row.subject, row.kind, row.caption, row.formNumber, row.part, row.contentType, row.sizeBytes, row.sha256,
    row.fileData, row.section, row.boxOne, row.boxOneSource ?? null, row.source ?? null, row.spousePersonBindingHash ?? null];
  return JSON.stringify(identity(first)) === JSON.stringify(identity(second));
}
function reference(file: Awaited<ReturnType<Awaited<ReturnType<typeof createDocumentRecordStorage>>['read']>>): IntakeMockStoredUpload {
  if (!['primary', 'spouse'].includes(file.subject) || !['w2', 'support'].includes(file.kind) || file.section !== null || file.boxOne !== null
    || file.boxOneSource !== undefined || ![1, 2].includes(file.formNumber) || !['whole', 'page-1', 'page-2'].includes(file.part)) {
    fail(503, 'MOCK_DOCUMENT_BINDING_UNAVAILABLE');
  }
  const documentReceipt = { versionId: file.receipt.versionId, receipt: { ...file.receipt }, kind: file.kind,
    owner: file.subject, uploadedBy: 'primary', formNumber: file.formNumber, part: file.part, caption: file.caption,
    contentType: file.contentType, ...(file.source ? { source: { ...file.source } } : {}) };
  if (!isGuidedDocumentReceipts([documentReceipt])) fail(503, 'MOCK_DOCUMENT_RECEIPT_UNAVAILABLE');
  return { uploadRequestId: file.requestId, taxFilingCaseId: file.caseId, userId: file.userId,
    originalSessionId: file.sessionId, documentReceipt: documentReceipt as MockDocumentReceipt, bytes: Buffer.from(file.bytes),
    ...(file.spousePersonBindingHash !== undefined ? { spousePersonBindingHash: file.spousePersonBindingHash } : {}) };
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
export async function createIntakeMockStorage(root: string) {
  if (typeof root !== 'string' || !isAbsolute(root) || root.includes('\0')) fail(503, 'PRIVATE_MOCK_DOCUMENT_DIRECTORY_REQUIRED');
  const directory = resolve(root);
  if (publicDirectory(directory)) fail(503, 'PRIVATE_MOCK_DOCUMENT_DIRECTORY_REQUIRED');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await requirePrivateDirectory(directory);
  const canonical = await realpath(directory);
  if (publicDirectory(canonical)) fail(503, 'PRIVATE_MOCK_DOCUMENT_DIRECTORY_REQUIRED');
  const store = await createDocumentRecordStorage(canonical);
  const ready = async () => {
    await requirePrivateDirectory(directory);
    if (await realpath(directory) !== canonical) fail(503, 'PRIVATE_MOCK_DOCUMENT_DIRECTORY_REQUIRED');
    await requirePrivateDirectory(canonical);
  };
  async function read(id: string, expected?: IntakeMockStorageContext): Promise<IntakeMockStoredUpload> {
    await ready();
    const saved = reference(await store.read(requestId(id)));
    if (expected) {
      const allowed = context(expected);
      if (saved.taxFilingCaseId !== allowed.taxFilingCaseId || saved.userId !== allowed.userId) fail(403, 'MOCK_DOCUMENT_UNAVAILABLE');
    }
    await ready();
    return saved;
  }
  const project = ({ uploadRequestId, documentReceipt, spousePersonBindingHash }: IntakeMockUploadReference): IntakeMockUploadReference => ({
    uploadRequestId, documentReceipt, ...(spousePersonBindingHash !== undefined ? { spousePersonBindingHash } : {}) });
  return {
    async receive(value: unknown): Promise<IntakeMockUploadReference> {
      await ready();
      const input = receiveInput(value), incoming = submission(input);
      try {
        const previous = await read(input.requestId, input);
        const retained = submission({ ...input, sessionId: previous.originalSessionId,
          kind: previous.documentReceipt.kind, owner: previous.documentReceipt.owner, formNumber: previous.documentReceipt.formNumber,
          part: previous.documentReceipt.part, caption: previous.documentReceipt.caption,
          contentType: previous.documentReceipt.contentType, sizeBytes: previous.documentReceipt.receipt.sizeBytes,
          sha256: previous.documentReceipt.receipt.sha256, fileData: previous.bytes.toString('base64'),
          source: previous.documentReceipt.source, spousePersonBindingHash: previous.spousePersonBindingHash });
        if (!sameFile(incoming, retained)) fail(409, 'MOCK_DOCUMENT_REQUEST_REUSED');
        return project(previous);
      } catch (error) { if (!knownError(error, 'ENOENT')) throw error; }
      await store.receive(incoming);
      return project(await read(input.requestId, input));
    },
    read,
    async listCase(value: IntakeMockStorageContext): Promise<readonly IntakeMockUploadReference[]> {
      const allowed = context(value), uploads: IntakeMockUploadReference[] = [];
      await ready();
      for (const id of await store.requestIds()) {
        const stored = await read(id);
        if (stored.taxFilingCaseId === allowed.taxFilingCaseId && stored.userId === allowed.userId) uploads.push(project(stored));
      }
      if (!isGuidedDocumentReceipts(uploads.map(upload => upload.documentReceipt))) fail(503, 'MOCK_DOCUMENT_RECEIPT_UNAVAILABLE');
      await ready();
      return uploads;
    },
    async retry(id: string, value: IntakeMockStorageContext): Promise<IntakeMockUploadReference> {
      // Current account/case permission replaces the old sign-in as authority;
      // the original session is retained solely as immutable upload provenance.
      return project(await read(id, context(value)));
    },
  };
}
