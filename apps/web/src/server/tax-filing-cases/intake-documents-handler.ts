import 'server-only';

import { createHash } from 'node:crypto';
import { APIError, isAPIError } from 'better-auth/api';
import { sql, type SQL } from 'drizzle-orm';
import { getLocalAuthenticationOrigin, validateResourceRequest } from '../../configuration/authentication-access';
import { isUuidV4 } from '../../lib/route-identifiers';
import { resolveCurrentSession } from '../authentication/current-session';
import { privateJson } from '../authentication/session-policy-handler';
import type { IntakeCaseDocumentRuntime, JointReplacementRuntime } from './intake-document-runtime';
import { admittedHostedSpouseReceipt, getIntakeMockRuntime, hostedSpouseW2 } from './intake-mock-runtime';
import { getGuidedDocumentRequirements, isGuidedDocumentRequested } from '../../features/client-account/intake-review-model';
import { assertCurrentUploadSource, recordDevelopmentSpouseUpload, recordOwnIntakeUpload, withOwnIntakeRead, recordOwnIntakeReplacement, withOwnIntakeReplacementUpload, withOwnIntakeReplacementPreview } from './intake';
import { canonicalGuidedJson, projectIntakeDocumentState } from './intake-guided';
import { hasMockSpouseUploadPermission, mockSpousePersonBinding, readMockSpouseUploadAuthority, readOwnMockSpousePermission } from './intake-spouse-permissions';
import { readRequestBody } from './request';
import type { GuidedDocumentReceipt, IntakeDocumentSafety, IntakeRecord } from '../../features/client-account/intake-contracts';
import type { DocumentDerivative } from './document-model';
import type { IntakeMockUploadReference } from './intake-document-storage';
import type { GetOrdinaryRequestedFileStorage, OrdinaryPrivateFileRequestPolicy } from './private-file-requests';

const fail = (code: string, status: number) => privateJson({ code }, status);
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
type PracticeDocumentRuntime = (caseId: string) => ReturnType<typeof getIntakeMockRuntime>;
type HostedSpouseRuntime = (caseId: string, invitationId: string) => Promise<IntakeCaseDocumentRuntime | undefined>;
type OwnDraftDocumentRuntime = (headers: Headers, caseId: string, signal: AbortSignal) => Promise<
  { runtime: IntakeCaseDocumentRuntime; developmentSocket?: string } | null | undefined>;
type DocumentWake = (reason: 'saved' | 'pending', source?: 'joint-replacement' | 'development', documentWakeSocketPath?: string) => void;
type OrdinaryFileRequest = (origin: string, caseId: string) => Promise<Readonly<{
  policy: OrdinaryPrivateFileRequestPolicy;
  getStorage: GetOrdinaryRequestedFileStorage;
}> | undefined>;
type JointReplacement = (origin: string, caseId: string, signal: AbortSignal) => Promise<JointReplacementRuntime | undefined>;

function checkedPng(bytes: Buffer) {
  return new Response(new Uint8Array(bytes), { headers: { 'Content-Type': 'image/png',
    'Content-Length': String(bytes.length), 'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'none'; sandbox", Vary: 'Cookie, Origin, Sec-Fetch-Site' } });
}

type CheckedPreviewSelection = Readonly<{ derivative: DocumentDerivative; selection: string; authority: string }>;

async function readCheckedPreview(signal: AbortSignal, select: () => Promise<CheckedPreviewSelection>,
  storage: Pick<IntakeCaseDocumentRuntime['storage'], 'readDerivative'>): Promise<Response> {
  const before = await select();
  signal.throwIfAborted();
  const initialDescriptor = canonicalGuidedJson(before.derivative);
  // Neither admission transaction holds a lock during the private byte read.
  const loaded = await storage.readDerivative(before.derivative.id, before.derivative);
  try {
    signal.throwIfAborted();
    const after = await select();
    signal.throwIfAborted();
    if (before.authority !== after.authority) return fail('FORBIDDEN', 403);
    const descriptor = canonicalGuidedJson(after.derivative);
    if (before.selection !== after.selection || initialDescriptor !== descriptor) {
      return fail('INTAKE_CHANGED', 409);
    }
    if (canonicalGuidedJson(loaded.receipt) !== descriptor || loaded.bytes.length !== after.derivative.sizeBytes
      || createHash('sha256').update(loaded.bytes).digest('hex') !== after.derivative.sha256) return fail('FORBIDDEN', 403);
    return checkedPng(loaded.bytes);
  } finally { loaded.bytes.fill(0); }
}

function unfinishedUpload(file: { uploadRequestId: string; documentReceipt: GuidedDocumentReceipt }) {
  const { kind, owner, formNumber, part, contentType, source } = file.documentReceipt;
  return { requestId: file.uploadRequestId, kind, owner, formNumber, part, contentType, ...(source ? { source } : {}) };
}

/** Normal Auth and case ownership apply to every request. A preview reads only
 * an exact authorized inactive derivative; original downloads are not exposed. */
export function createIntakeDocumentsHandler({ getRuntime = () => getIntakeMockRuntime(), forOwnDraft,
  forOrdinaryFileRequest, wakeAfterUpload, jointReplacement, resolveJointReplacement, getHostedSpouseRuntime }: Readonly<{
  jointReplacement?: JointReplacementRuntime;
  resolveJointReplacement?: JointReplacement;
  getRuntime?: PracticeDocumentRuntime;
  getHostedSpouseRuntime?: HostedSpouseRuntime;
  forOwnDraft?: OwnDraftDocumentRuntime;
  forOrdinaryFileRequest?: OrdinaryFileRequest;
  wakeAfterUpload?: DocumentWake;
}> = {}) {
  return (request: Request) => handleIntakeDocumentsRequest(request, getRuntime, forOwnDraft, forOrdinaryFileRequest, wakeAfterUpload,
    jointReplacement, resolveJointReplacement, getHostedSpouseRuntime);
}

/** Default composition preserves the existing receipt-only rehearsal. */
export const handleIntakeDocuments = createIntakeDocumentsHandler();

async function handlePrivateCaseFileRequest(admitted: Request, taxFilingCaseId: string, requestId: string,
  custody: Parameters<typeof import('./private-file-requests').uploadPrivateCaseFile>[4],
  ordinary?: OrdinaryPrivateFileRequestPolicy, wakeAfterUpload?: DocumentWake) {
  const { readPrivateCaseFilePreview, readPrivateCaseFileRequest, uploadPrivateCaseFile } = await import('./private-file-requests');
  const headers = new Headers(admitted.headers);
  if (admitted.method === 'GET') {
    const data = await readPrivateCaseFileRequest(headers, taxFilingCaseId, requestId, ordinary);
    admitted.signal.throwIfAborted();
    return privateJson(data);
  }
  if (headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
    || (headers.get('content-encoding') ?? 'identity') !== 'identity') return fail('INVALID_REQUEST', 415);
  const length = headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > 360_000)) return fail('INVALID_REQUEST', 413);
  const body = await readRequestBody(admitted, 360_000).catch(() => null);
  if (!object(body) || typeof body.slotId !== 'string' || !isUuidV4(body.slotId)) return fail('INVALID_REQUEST', 400);
  let upload: Parameters<typeof uploadPrivateCaseFile>[6];
  const keys = Object.keys(body).sort().join(',');
  if (body.operation === 'preview-requested-file') {
    if (keys !== 'operation,page,previewId,slotId,versionId' || typeof body.versionId !== 'string' || !isUuidV4(body.versionId)
      || typeof body.previewId !== 'string' || !isUuidV4(body.previewId)
      || typeof body.page !== 'number' || !Number.isInteger(body.page) || body.page < 1 || body.page > 20) return fail('INVALID_REQUEST', 400);
    const bytes = await readPrivateCaseFilePreview(headers, taxFilingCaseId, requestId, {
      slotId: body.slotId, versionId: body.versionId, previewId: body.previewId, page: body.page,
    }, custody, admitted.signal, ordinary);
    try {
      admitted.signal.throwIfAborted();
      return checkedPng(bytes);
    } finally { bytes.fill(0); }
  }
  if (body.operation === 'upload-requested-file' && keys === 'contentType,fileData,operation,sha256,sizeBytes,slotId'
    && (body.contentType === 'application/pdf' || body.contentType === 'image/jpeg' || body.contentType === 'image/png')
    && typeof body.sizeBytes === 'number' && typeof body.sha256 === 'string' && typeof body.fileData === 'string') {
    upload = { contentType: body.contentType, sizeBytes: body.sizeBytes, sha256: body.sha256, fileData: body.fileData };
  } else if (body.operation !== 'retry-requested-file' || keys !== 'operation,slotId') return fail('INVALID_REQUEST', 400);
  try {
    const data = await uploadPrivateCaseFile(headers, taxFilingCaseId, requestId, body.slotId, custody, admitted.signal, upload, ordinary);
    if (ordinary) wakeAfterUpload?.('saved');
    admitted.signal.throwIfAborted();
    return privateJson(data);
  } catch (error) {
    if (object(error) && error.statusCode === 400) return fail('INVALID_REQUEST', 400);
    if (object(error) && error.statusCode === 403) return fail('FORBIDDEN', 403);
    if (object(error) && error.statusCode === 409) return fail('CASE_FILE_REQUEST_CHANGED', 409);
    throw error;
  }
}

/** A separate explicit request URL preserves every ordinary draft-only
 * operation. The owning service admits the exact page before any custody I/O. */
async function handleRequestedDocument(admitted: Request, runtime: IntakeCaseDocumentRuntime,
  taxFilingCaseId: string, replacementRequestId: string, jointReplacement?: JointReplacementRuntime,
  wakeAfterUpload?: DocumentWake): Promise<Response> {
  if (admitted.method !== 'POST') return fail('INVALID_REQUEST', 405);
  const documentSafety = runtime.documentSafety;
  if (!documentSafety) return fail('FORBIDDEN', 403);
  const headers = new Headers(admitted.headers), policy = { guided: runtime.guided, jointReplacement };
  const binding = await resolveCurrentSession(headers);
  if (admitted.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
    || (admitted.headers.get('content-encoding') ?? 'identity') !== 'identity') return fail('INVALID_REQUEST', 415);
  const length = admitted.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > 360_000)) return fail('INVALID_REQUEST', 413);
  const input = await readRequestBody(admitted, 360_000);
  if (!object(input) || input.replacementRequestId !== replacementRequestId) return fail('INVALID_REQUEST', 400);
  const scope = { taxFilingCaseId, replacementRequestId };
  if (input.operation === 'preview-replacement') {
    if (Object.keys(input).sort().join(',') !== 'operation,page,previewId,replacementRequestId,versionId'
      || typeof input.versionId !== 'string' || !isUuidV4(input.versionId)
      || typeof input.previewId !== 'string' || !isUuidV4(input.previewId)
      || typeof input.page !== 'number' || !Number.isInteger(input.page) || input.page < 1 || input.page > 20) {
      return fail('INVALID_REQUEST', 400);
    }
    const select = () => withOwnIntakeReplacementPreview(headers, { ...scope, versionId: input.versionId, previewId: input.previewId },
      policy, async ({ transaction, userId, file, safety }) => {
        admitted.signal.throwIfAborted();
        if (userId !== binding.userId) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        await documentSafety.assertDocumentSubject(transaction, { taxFilingCaseId, userId, document: file, spousePersonBindingHash: null });
        const derivative = await documentSafety.readDocumentDerivative(transaction, taxFilingCaseId, file, safety, input.page as number);
        return { derivative, authority: userId, selection: canonicalGuidedJson({ replacementRequestId, file, safety }) };
      });
    return await readCheckedPreview(admitted.signal, select, runtime.storage);
  }
  if (typeof input.requestId !== 'string' || !isUuidV4(input.requestId)) return fail('INVALID_REQUEST', 400);
  const requestId = input.requestId;
  let upload: Record<string, unknown> | undefined;
  if (input.operation === 'retry-replacement') {
    if (Object.keys(input).sort().join(',') !== 'operation,replacementRequestId,requestId') return fail('INVALID_REQUEST', 400);
  } else if (input.operation === 'upload-replacement') {
    const keys = ['operation', 'replacementRequestId', 'requestId', 'kind', 'owner', 'caption', 'formNumber', 'part',
      'contentType', 'sizeBytes', 'sha256', 'fileData', 'source', 'replacesVersionId'];
    if (Object.keys(input).length !== keys.length || keys.some(key => !Object.hasOwn(input, key))
      || typeof input.replacesVersionId !== 'string' || !isUuidV4(input.replacesVersionId)) return fail('INVALID_REQUEST', 400);
    upload = Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'operation' && key !== 'replacementRequestId'));
  } else return fail('INVALID_REQUEST', 400);
  const uploadScope = { ...scope, uploadRequestId: requestId };
  const exactSlot = (file: { kind?: unknown; owner?: unknown; formNumber?: unknown; part?: unknown; source?: unknown },
    request: { formNumber: number; part: string }, predecessor: GuidedDocumentReceipt) =>
    file.kind === 'w2' && file.owner === 'primary' && file.formNumber === request.formNumber && file.part === request.part
      && object(file.source) && canonicalGuidedJson(file.source) === canonicalGuidedJson(predecessor.source);
  const storageError = (error: unknown): never => {
    if (isAPIError(error) && error.statusCode === 409) throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' });
    if (isAPIError(error)) throw error;
    if (object(error) && [400,403,409].includes(error.statusCode as number)) {
      throw new APIError(error.statusCode === 400 ? 'BAD_REQUEST' : error.statusCode === 403 ? 'FORBIDDEN' : 'CONFLICT',
        { code: error.statusCode === 400 ? 'INVALID_REQUEST' : error.statusCode === 403 ? 'FORBIDDEN' : 'INTAKE_CHANGED' });
    }
    throw error;
  };
  let stagedReceipt: IntakeMockUploadReference | undefined;
  if (runtime.storage.usesCloudCustody(taxFilingCaseId)) {
    // The owning request service admits the current assignment, Client,
    // predecessor and exact command before this local-metadata-only preflight.
    // Neither this transaction nor the final write holds locks across S3 I/O.
    const staged = await withOwnIntakeReplacementUpload(headers, uploadScope, policy,
      async ({ transaction, userId, sessionId, request, predecessor, replacement }) => {
        try {
          admitted.signal.throwIfAborted();
          if (userId !== binding.userId) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
          const native = { taxFilingCaseId, userId };
          const previous = await runtime.storage.readIntent(requestId, native).catch(error => {
            if (object(error) && error.code === 'ENOENT') return null;
            throw error;
          });
          if (previous && (!exactSlot(previous.documentReceipt, request, predecessor)
            || previous.documentReceipt.receipt.documentId !== request.documentId
            || previous.replacesVersionId !== request.predecessorVersionId)) {
            throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
          }
          if (replacement && (!previous || previous.pendingCustody
            || canonicalGuidedJson(previous.documentReceipt) !== canonicalGuidedJson(replacement))) {
            throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' });
          }
          const retained = await documentSafety.readReplacementDocument(transaction, { ...native, versionId: request.predecessorVersionId });
          if (canonicalGuidedJson(retained) !== canonicalGuidedJson(predecessor)) {
            throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
          }
          if (upload) {
            if (!exactSlot(upload, request, predecessor) || upload.replacesVersionId !== request.predecessorVersionId) {
              throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
            }
            const candidate = { ...upload, ...native, sessionId: previous?.originalSessionId ?? sessionId };
            const documentId = runtime.storage.validateReceive(candidate, retained);
            if (documentId !== request.documentId) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
            if (previous && (previous.documentReceipt.receipt.sha256 !== String(upload.sha256).toLowerCase()
              || previous.documentReceipt.receipt.sizeBytes !== upload.sizeBytes || previous.documentReceipt.contentType !== upload.contentType
              || previous.documentReceipt.caption !== upload.caption)) throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' });
            if (!replacement) await documentSafety.assertDocumentWriteSlot(transaction, taxFilingCaseId, documentId, request.predecessorVersionId);
            return { native, candidate, retained };
          }
          if (!previous) throw new APIError('SERVICE_UNAVAILABLE', { code: 'INTAKE_UNAVAILABLE' });
          if (!replacement) await documentSafety.assertDocumentWriteSlot(transaction, taxFilingCaseId,
            previous.documentReceipt.receipt.documentId, request.predecessorVersionId);
          return { native, candidate: null, retained };
        } catch (error) { return storageError(error); }
      });
    admitted.signal.throwIfAborted();
    try {
      stagedReceipt = staged.candidate ? await runtime.storage.stageReceive(staged.candidate, staged.retained)
        : await runtime.storage.stageRetry(requestId, staged.native);
    } catch (error) { return storageError(error); }
    admitted.signal.throwIfAborted();
  }
  const assertStaged = (completed: IntakeMockUploadReference) => {
    if (runtime.storage.usesCloudCustody(taxFilingCaseId) && (!stagedReceipt || canonicalGuidedJson(completed) !== canonicalGuidedJson(stagedReceipt))) {
      throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' });
    }
  };
  const acknowledgement = await recordOwnIntakeReplacement(headers, uploadScope, policy,
    async ({ transaction, userId, sessionId, request, predecessor }) => {
      admitted.signal.throwIfAborted();
      if (userId !== binding.userId) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
      const native = { taxFilingCaseId, userId };
      try {
        if (upload) {
          if (!exactSlot(upload, request, predecessor) || upload.replacesVersionId !== request.predecessorVersionId) {
            throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
          }
          const retained = await documentSafety.readReplacementDocument(transaction, { ...native, versionId: request.predecessorVersionId });
          if (canonicalGuidedJson(retained) !== canonicalGuidedJson(predecessor)) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
          admitted.signal.throwIfAborted();
          const completed = await runtime.storage.receive({ ...upload, ...native, sessionId }, retained, async documentId => {
            if (documentId !== request.documentId) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
            await documentSafety.assertDocumentWriteSlot(transaction, taxFilingCaseId, documentId, request.predecessorVersionId);
          });
          if (!exactSlot(completed.documentReceipt, request, predecessor) || completed.documentReceipt.receipt.documentId !== request.documentId) {
            throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
          }
          assertStaged(completed);
        } else {
          const previous = await runtime.storage.readMetadata(requestId, native);
          if (!exactSlot(previous.documentReceipt, request, predecessor) || previous.documentReceipt.receipt.documentId !== request.documentId
            || previous.replacesVersionId !== request.predecessorVersionId) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
          admitted.signal.throwIfAborted();
          assertStaged(await runtime.storage.retry(requestId, native));
        }
        // The owning verified resolver registers this exact immutable receipt
        // and enqueues the normal processing job on the same Case transaction.
        admitted.signal.throwIfAborted();
      } catch (error) { storageError(error); }
    });
  if (jointReplacement) wakeAfterUpload?.('saved', 'joint-replacement', jointReplacement.documentWakeSocketPath);
  admitted.signal.throwIfAborted();
  return privateJson({ replacementRequestId, receipt: acknowledgement.documentReceipt.receipt, receiptAcknowledgement: acknowledgement });
}

async function readDocumentInput(admitted: Request) {
  if (admitted.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
    || (admitted.headers.get('content-encoding') ?? 'identity') !== 'identity') return fail('INVALID_REQUEST', 415);
  const length = admitted.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > 360_000)) return fail('INVALID_REQUEST', 413);
  const input = await readRequestBody(admitted, 360_000);
  if (!object(input)) return fail('INVALID_REQUEST', 400);
  return input;
}

function validPreview(input: Record<string, unknown>) {
  if (Object.keys(input).sort().join(',') !== 'operation,page,previewId,versionId'
    || typeof input.versionId !== 'string' || !isUuidV4(input.versionId)
    || typeof input.previewId !== 'string' || !isUuidV4(input.previewId)
    || typeof input.page !== 'number' || !Number.isInteger(input.page) || input.page < 1 || input.page > 20) {
    return false;
  }
  return true;
}

function validatedUpload(input: Record<string, unknown>, documentSafety: boolean) {
  if (typeof input.requestId !== 'string' || !isUuidV4(input.requestId)) return fail('INVALID_REQUEST', 400);
  let upload: Record<string, unknown> | undefined;
  if (input.operation === 'retry-upload') {
    if (Object.keys(input).sort().join(',') !== 'operation,requestId') return fail('INVALID_REQUEST', 400);
  } else if (input.operation === 'upload') {
    const keys = ['operation','requestId','kind','owner','caption','formNumber','part','contentType','sizeBytes','sha256','fileData'];
    if (Object.hasOwn(input, 'source')) keys.push('source');
    if (Object.hasOwn(input, 'replacesVersionId')) {
      if (!documentSafety) return fail('INVALID_REQUEST', 400);
      keys.push('replacesVersionId');
    }
    if (Object.keys(input).length !== keys.length || keys.some(key => !Object.hasOwn(input, key))
      || !['primary', 'spouse'].includes(input.owner as string)) return fail('INVALID_REQUEST', 400);
    upload = Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'operation'));
  } else return fail('INVALID_REQUEST', 400);
  const requestId = input.requestId;
  return { requestId, upload };
}

// Reading status is passive. An explicit recovery request is limited to a
// pending version on the admitted file list, even while the helper runs.
async function requestDraftCheck(runtime: IntakeCaseDocumentRuntime, input: Record<string, unknown>,
  snapshot: { items: readonly GuidedDocumentReceipt[]; safety?: readonly IntakeDocumentSafety[] }) {
  const { versionId } = input;
  if (Object.keys(input).length !== 2 || typeof versionId !== 'string' || !isUuidV4(versionId)) return fail('INVALID_REQUEST', 400);
  if (!runtime.developmentDraft || !runtime.notifyDraftUpload) return fail('FORBIDDEN', 403);
  if (runtime.developmentDraft.hostedSpouseStoreId
    && snapshot.items.some(file => file.versionId === versionId && file.uploadedBy === 'spouse')) return fail('FORBIDDEN', 403);
  const file = snapshot.safety?.find(row => row.versionId === versionId);
  if (!file?.current) return fail('FORBIDDEN', 403);
  if (file.status !== 'pending') return fail('INTAKE_CHANGED', 409);
  if (!await runtime.notifyDraftUpload(versionId, true)) return fail('INTAKE_UNAVAILABLE', 503);
  return privateJson({ requested: true }, 202);
}

/** The selected spouse uses their own invitation, session and file namespace.
 * This entry point neither requires nor grants access to the primary's draft. */
async function handleDevelopmentSpouseDocuments(admitted: Request, runtime: IntakeCaseDocumentRuntime,
  taxFilingCaseId: string, invitationId: string, hosted = false, wakeAfterUpload?: DocumentWake) {
  const target = runtime.developmentDraft, service = runtime.documentSafety;
  const storage = runtime.storage;
  if (!target || target.taxFilingCaseId !== taxFilingCaseId || !service || storage.cloudCustody !== hosted
    || hosted && (runtime.hostedSpouseOnly !== true || !storage.usesCloudCustody(taxFilingCaseId)
      || !storage.processingStoreId?.startsWith('s3-intake-') || storage.processingStoreId !== target.hostedSpouseStoreId)) {
    return fail('FORBIDDEN', 403);
  }
  const { withDevelopmentSpouseDocuments } = await import('./intake-spouse-invitations');
  const headers = new Headers(admitted.headers);
  const hostedRead = !hosted && Boolean(target.hostedSpouseStoreId);
  const own = (file: GuidedDocumentReceipt, personId?: string) => file.owner === 'spouse' && file.uploadedBy === 'spouse'
    && Boolean(personId) && file.source?.personId === personId;
  const matchingStore = (file: IntakeMockUploadReference) => !file.replacesVersionId
    && file.custody?.provider === 's3-intake' && file.custody.storeId === storage.processingStoreId;
  const snapshot = () => withDevelopmentSpouseDocuments(headers, target, invitationId, false,
    async ({ transaction, viewer, intake, personBindingHash }) => {
      admitted.signal.throwIfAborted();
      const personId = intake.answers.guided?.joint?.spouseId;
      const items = (intake.documentReceipts ?? []).filter(file => own(file, personId));
      if (hosted && (items.length > 1 || items.some(file => !hostedSpouseW2(intake, file)))) {
        throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' });
      }
      const stored = (await runtime.storage.listCase({ taxFilingCaseId, userId: viewer.userId }, items))
        .filter(row => own(row.documentReceipt, personId) && row.spousePersonBindingHash === personBindingHash
          && (!hosted || matchingStore(row) && hostedSpouseW2(intake, row.documentReceipt)));
      if (hostedRead && items.some(file => !stored.some(row => row.documentReceipt.versionId === file.versionId))) {
        stored.push(await admittedHostedSpouseReceipt(transaction, target, intake, { id: invitationId, personBindingHash }));
      }
      const indexed = new Map(stored.map(row => [row.documentReceipt.versionId, row]));
      for (const document of items) {
        const row = indexed.get(document.versionId);
        if (!row || canonicalGuidedJson(row.documentReceipt) !== canonicalGuidedJson(document)) {
          throw new APIError('SERVICE_UNAVAILABLE', { code: 'INTAKE_UNAVAILABLE' });
        }
        indexed.delete(document.versionId);
      }
      const pending = hosted && items.length ? undefined : [...indexed.values()].find(row => isGuidedDocumentRequested(intake, row.documentReceipt));
      const safety = await service.readDocumentSafety(transaction, taxFilingCaseId, items, target);
      admitted.signal.throwIfAborted();
      return { actor: 'spouse', onBehalfAllowed: false, items, safety,
        failedUpload: pending ? unfinishedUpload(pending) : null, receiptAcknowledgements: [] };
    });
  if (admitted.method === 'GET') return privateJson(await snapshot());
  const input = await readDocumentInput(admitted);
  if (input instanceof Response) return input;
  if (input.operation === 'request-file-check') return await requestDraftCheck(runtime, input, await snapshot());
  if (input.operation === 'preview') {
    if (!validPreview(input)) return fail('INVALID_REQUEST', 400);
    let completion: SQL<boolean> = sql<boolean>`false`;
    const select = () => withDevelopmentSpouseDocuments(headers, target, invitationId, false,
      async ({ transaction, viewer, intake, personBindingHash }) => {
        admitted.signal.throwIfAborted();
        const document = intake.documentReceipts?.find(file => file.versionId === input.versionId);
        if (!document || !own(document, intake.answers.guided?.joint?.spouseId) || !isGuidedDocumentRequested(intake, document)
          || hosted && !hostedSpouseW2(intake, document)) {
          throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        }
        await service.assertDocumentSubject(transaction, { taxFilingCaseId, userId: viewer.userId, document,
          spousePersonBindingHash: personBindingHash });
        const [safety] = await service.readDocumentSafety(transaction, taxFilingCaseId, [document]);
        if (!safety || safety.status !== 'safe' || safety.current !== true || safety.preview?.id !== input.previewId) {
          throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        }
        const derivative = await service.readDocumentDerivative(transaction, taxFilingCaseId, document, safety, input.page as number);
        if (hosted || derivative.custody) {
          if (!hostedSpouseW2(intake, document) || derivative.custody?.provider !== 's3-intake'
            || derivative.custody.storeId !== target.hostedSpouseStoreId) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
          if (hostedRead) await admittedHostedSpouseReceipt(transaction, target, intake, { id: invitationId, personBindingHash });
        }
        completion = service.documentSafetyPredicate(taxFilingCaseId, document, safety);
        return { derivative, selection: canonicalGuidedJson({ revision: intake.revision, document, safety }),
          authority: canonicalGuidedJson([viewer, invitationId, personBindingHash]) };
      }, () => completion);
    return readCheckedPreview(admitted.signal, select, runtime.storage);
  }
  if (hostedRead) return fail('FORBIDDEN', 403);
  const action = validatedUpload(input, true);
  if (action instanceof Response) return action;
  const { requestId, upload } = action;
  const hostedSlot = (intake: IntakeRecord, saved?: GuidedDocumentReceipt) => {
    const existing = (intake.documentReceipts ?? []).filter(file => file.owner === 'spouse');
    if (existing.length && (existing.length !== 1 || !saved
      || canonicalGuidedJson(existing[0]) !== canonicalGuidedJson(saved))) {
      throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' });
    }
    return existing[0]?.versionId;
  };
  const stageHosted = async () => {
    // Only local intent metadata is read while the invitation is locked.
    const before = await withDevelopmentSpouseDocuments(headers, target, invitationId, false,
      async ({ transaction, viewer, intake, personBindingHash }) => {
        admitted.signal.throwIfAborted();
        const native = { taxFilingCaseId, userId: viewer.userId };
        if (upload && (Object.hasOwn(upload, 'replacesVersionId') || !hostedSpouseW2(intake, upload))) {
          throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        }
        const previous = await storage.readIntent(requestId, native).catch(error => {
          if (object(error) && error.code === 'ENOENT') return undefined;
          throw error;
        });
        if (previous && (previous.replacesVersionId || previous.spousePersonBindingHash !== personBindingHash
          || previous.documentReceipt.uploadedBy !== 'spouse' || !hostedSpouseW2(intake, previous.documentReceipt)
          || !previous.pendingCustody && !matchingStore(previous))) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        const expected = hostedSlot(intake, previous?.documentReceipt);
        const originalSessionId = previous?.originalSessionId ?? viewer.sessionId;
        const candidate = upload ? { ...upload, ...native, sessionId: originalSessionId,
          spousePersonBindingHash: personBindingHash, spouseSelfUpload: true } : undefined;
        const documentId = candidate ? storage.validateReceive(candidate) : previous?.documentReceipt.receipt.documentId;
        if (!documentId) throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' });
        if (previous && upload && (documentId !== previous.documentReceipt.receipt.documentId
          || previous.documentReceipt.receipt.sha256 !== String(upload.sha256).toLowerCase()
          || previous.documentReceipt.receipt.sizeBytes !== upload.sizeBytes)) throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' });
        await service.assertDocumentWriteSlot(transaction, taxFilingCaseId, documentId, expected);
        return { viewer, originalSessionId, personBindingHash, native, candidate, documentId };
      });
    admitted.signal.throwIfAborted();
    const sealed = before.candidate ? await storage.stageReceive(before.candidate) : await storage.stageRetry(requestId, before.native);
    admitted.signal.throwIfAborted();
    return { ...before, sealed };
  };
  const staged = hosted ? await stageHosted() : undefined;
  const receiptAcknowledgement = await recordDevelopmentSpouseUpload(headers, runtime.guided, taxFilingCaseId,
    invitationId, requestId, async ({ transaction, viewer, intake, personBindingHash }) => {
      admitted.signal.throwIfAborted();
      const native = { taxFilingCaseId, userId: viewer.userId };
      const personId = intake.answers.guided?.joint?.spouseId;
      if (staged) {
        if (viewer.userId !== staged.viewer.userId || viewer.sessionId !== staged.viewer.sessionId
          || staged.personBindingHash !== personBindingHash) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
      } else if (upload) {
        if (!personId || upload.owner !== 'spouse' || !object(upload.source) || upload.source.personId !== personId) {
          throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        }
        const predecessor = typeof upload.replacesVersionId === 'string' ? upload.replacesVersionId : undefined;
        const replacement = predecessor ? await service.readReplacementDocument(transaction, { ...native, versionId: predecessor }) : undefined;
        if (replacement && !own(replacement, personId)) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        await runtime.storage.receive({ ...upload, ...native, sessionId: viewer.sessionId,
          spousePersonBindingHash: personBindingHash, spouseSelfUpload: true }, replacement, async documentId => {
          assertCurrentUploadSource(intake, { kind: upload.kind, source: upload.source } as Pick<GuidedDocumentReceipt, 'kind' | 'source'>);
          await service.assertDocumentWriteSlot(transaction, taxFilingCaseId, documentId, predecessor);
        });
      }
      const saved = await runtime.storage.readMetadata(requestId, native);
      if (!own(saved.documentReceipt, personId) || saved.spousePersonBindingHash !== personBindingHash) {
        throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
      }
      if (staged) {
        const { sealed } = staged;
        if (!matchingStore(sealed) || !matchingStore(saved) || saved.originalSessionId !== staged.originalSessionId
          || saved.uploadRequestId !== requestId || sealed.uploadRequestId !== requestId
          || !hostedSpouseW2(intake, saved.documentReceipt) || sealed.spousePersonBindingHash !== personBindingHash
          || saved.documentReceipt.receipt.documentId !== staged.documentId
          || canonicalGuidedJson(saved.documentReceipt) !== canonicalGuidedJson(sealed.documentReceipt)
          || canonicalGuidedJson(saved.custody) !== canonicalGuidedJson(sealed.custody)
          || upload && (saved.documentReceipt.receipt.sha256 !== String(upload.sha256).toLowerCase()
            || saved.documentReceipt.receipt.sizeBytes !== upload.sizeBytes)) {
          throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' });
        }
        await service.assertDocumentWriteSlot(transaction, taxFilingCaseId, staged.documentId, hostedSlot(intake, saved.documentReceipt));
      }
      assertCurrentUploadSource(intake, saved.documentReceipt);
      admitted.signal.throwIfAborted();
      await service.registerDocumentVersion(transaction, { taxFilingCaseId, uploaderUserId: viewer.userId,
        uploadRequestId: requestId, documentReceipt: saved.documentReceipt, spousePersonBindingHash: personBindingHash,
        ...(staged ? { custody: saved.custody } : {}),
        ...(saved.replacesVersionId ? { replacesVersionId: saved.replacesVersionId } : {}) });
      return saved.documentReceipt;
    });
  if (hosted) wakeAfterUpload?.('saved');
  else runtime.notifyDraftUpload?.(receiptAcknowledgement.documentReceipt.versionId);
  admitted.signal.throwIfAborted();
  return privateJson({ ...await snapshot(), receipt: receiptAcknowledgement.documentReceipt.receipt, receiptAcknowledgement });
}

async function handleIntakeDocumentsRequest(request: Request, getRuntime: PracticeDocumentRuntime,
  forOwnDraft?: OwnDraftDocumentRuntime, forOrdinaryFileRequest?: OrdinaryFileRequest, wakeAfterUpload?: DocumentWake,
  jointReplacement?: JointReplacementRuntime, resolveJointReplacement?: JointReplacement,
  getHostedSpouseRuntime?: HostedSpouseRuntime): Promise<Response> {
  if (!['GET', 'POST'].includes(request.method)) return fail('INVALID_REQUEST', 405);
  const admitted = validateResourceRequest(request);
  if (!admitted) return fail('FORBIDDEN', 403);
  const url = new URL(admitted.url), caseIds = url.searchParams.getAll('caseId');
  const replacementIds = url.searchParams.getAll('replacementRequestId');
  const fileRequestIds = url.searchParams.getAll('fileRequestId');
  const spouseIds = url.searchParams.getAll('spouseInvitationId');
  if (url.pathname !== '/api/account/intake/documents' || url.hash || caseIds.length !== 1
    || replacementIds.length + fileRequestIds.length + spouseIds.length > 1
    || [...replacementIds, ...fileRequestIds, ...spouseIds].some(id => !isUuidV4(id))
    || [...url.searchParams.keys()].some(key => key !== 'caseId' && key !== 'replacementRequestId' && key !== 'fileRequestId' && key !== 'spouseInvitationId')
    || !isUuidV4(caseIds[0])) return fail('INVALID_REQUEST', 400);
  try {
    admitted.signal.throwIfAborted();
    const taxFilingCaseId = caseIds[0], headers = new Headers(admitted.headers);
    if (replacementIds.length === 1) {
      const replacement = jointReplacement ?? await resolveJointReplacement?.(url.origin, taxFilingCaseId, admitted.signal);
      admitted.signal.throwIfAborted();
      if (replacement?.scope.taxFilingCaseId === taxFilingCaseId) {
        return await handleRequestedDocument(admitted, replacement.documents, taxFilingCaseId, replacementIds[0], replacement, wakeAfterUpload);
      }
    }
    const configured = await getRuntime(taxFilingCaseId);
    const practice = configured?.configuration.caseIds.includes(taxFilingCaseId) ? configured : undefined;
    if (spouseIds.length === 1) {
      if (practice) return await handleDevelopmentSpouseDocuments(admitted, practice, taxFilingCaseId, spouseIds[0]);
      const hosted = await getHostedSpouseRuntime?.(taxFilingCaseId, spouseIds[0]);
      admitted.signal.throwIfAborted();
      if (!hosted?.configuration.caseIds.includes(taxFilingCaseId)) return fail('FORBIDDEN', 403);
      return await handleDevelopmentSpouseDocuments(admitted, hosted, taxFilingCaseId, spouseIds[0], true, wakeAfterUpload);
    }
    if (fileRequestIds.length === 1) {
      const [requestId] = fileRequestIds;
      if (practice) {
        const { configuredPrivateFileRequestCaseId } = await import('./private-file-requests');
        if (!practice.documentSafety || configuredPrivateFileRequestCaseId(url.origin,
          getLocalAuthenticationOrigin(), practice.configuration.caseIds) !== taxFilingCaseId) return fail('FORBIDDEN', 403);
        return await handlePrivateCaseFileRequest(admitted, taxFilingCaseId, requestId, practice.storage);
      }
      const ordinary = await forOrdinaryFileRequest?.(url.origin, taxFilingCaseId);
      if (!ordinary || ordinary.policy.origin !== url.origin
        || ordinary.policy.reservedPracticeCaseIds.includes(taxFilingCaseId)) return fail('FORBIDDEN', 403);
      return await handlePrivateCaseFileRequest(admitted, taxFilingCaseId, requestId, ordinary.getStorage, ordinary.policy, wakeAfterUpload);
    }
    if (replacementIds.length === 1) {
      if (practice?.configuration.replacementReceipts !== true) return fail('FORBIDDEN', 403);
      return await handleRequestedDocument(admitted, practice, taxFilingCaseId, replacementIds[0]);
    }
    const draft = practice ? undefined : await forOwnDraft?.(headers, taxFilingCaseId, admitted.signal);
    const runtime = practice ?? draft?.runtime;
    admitted.signal.throwIfAborted();
    if (!runtime || !runtime.configuration.caseIds.includes(taxFilingCaseId)
      || !practice && !runtime.documentSafety) return fail('FORBIDDEN', 403);
    const developmentDraft = practice?.developmentDraft?.taxFilingCaseId === taxFilingCaseId ? practice.developmentDraft : undefined;
    if (developmentDraft && !('operatorUserId' in developmentDraft)) return fail('FORBIDDEN', 403);
    const policy = { guided: runtime.guided, developmentDraft };
    const documentSafety = runtime.documentSafety;
    let wakeScheduled = false;
    const wakeOrdinaryWorker = (reason: 'saved' | 'pending' = 'saved') => {
      if (!practice && !wakeScheduled) {
        wakeScheduled = true;
        if (draft?.developmentSocket) wakeAfterUpload?.(reason, 'development', draft.developmentSocket);
        else wakeAfterUpload?.(reason);
      }
    };
    if (request.method === 'GET') {
      const readState = () => withOwnIntakeRead(headers, taxFilingCaseId, policy, async ({ transaction, intake, userId }) => {
        admitted.signal.throwIfAborted();
        const stored = runtime.storage.cloudCustody || developmentDraft
          ? await runtime.listAdmittedStorage({ intake, userId, transaction })
          : await runtime.storage.listCase({ taxFilingCaseId, userId }, intake.documentReceipts ?? []);
        const state = projectIntakeDocumentState({ intake, userId, stored,
          onBehalfAllowed: await hasMockSpouseUploadPermission(transaction, intake, userId, developmentDraft),
          spouseBinding: mockSpousePersonBinding(intake) });
        return { ...state, completedUploads: documentSafety && state.complete
          ? stored.filter(row => row.documentReceipt.uploadedBy === 'primary' && isGuidedDocumentRequested(intake, row.documentReceipt)
            && state.snapshot.items.some(file => file.versionId === row.documentReceipt.versionId))
            .map(row => ({ uploadRequestId: row.uploadRequestId, documentReceipt: row.documentReceipt })) : [],
          snapshot: { ...state.snapshot, ...(documentSafety ? {
            safety: await documentSafety.readDocumentSafety(transaction, taxFilingCaseId, state.snapshot.items, developmentDraft) } : {}) } };
      });
      let state = await readState();
      const receiptAcknowledgements = [];
      const interrupted = new Set<string>();
      // The read transaction is finished before receipt recovery takes UPDATE.
      for (const file of state.pendingUploads) {
        // A concurrent S3 stage may produce more than one candidate for the
        // same empty/current slot. An explicit exact retry wins, never the
        // arbitrary order of local metadata enumeration.
        if (runtime.storage.cloudCustody && state.pendingUploads.filter(other =>
          other.documentReceipt.receipt.documentId === file.documentReceipt.receipt.documentId).length !== 1) continue;
        try {
          receiptAcknowledgements.push(await recordOwnIntakeUpload(headers, { taxFilingCaseId,
            uploadRequestId: file.uploadRequestId, requestId: file.uploadRequestId }, policy));
          if (developmentDraft) runtime.notifyDraftUpload?.(file.documentReceipt.versionId);
          wakeOrdinaryWorker();
        } catch (error) {
          if (isAPIError(error) && error.statusCode === 503) interrupted.add(file.uploadRequestId);
          else if (file.documentReceipt.owner !== 'spouse' || !isAPIError(error) || error.statusCode !== 403) throw error;
        }
      }
      if (state.pendingUploads.length) state = await readState();
      if (documentSafety && state.complete) {
        // Existing acknowledged files still need exact-version registration when
        // this capability is first composed. Reuse current upload admission and
        // its immutable ACK; never choose an old/new version by array order.
        const safety = state.snapshot.safety ?? [];
        const groups = new Map<string, typeof state.completedUploads>();
        for (const file of state.completedUploads) {
          const id = file.documentReceipt.receipt.documentId;
          groups.set(id, [...(groups.get(id) ?? []), file]);
        }
        let recovered = false;
        for (const [documentId, candidates] of groups) {
          if (candidates.length !== 1 || safety.some(file => file.documentId === documentId && file.current === true)) continue;
          const file = candidates[0];
          try {
            await recordOwnIntakeUpload(headers, { taxFilingCaseId,
              uploadRequestId: file.uploadRequestId, requestId: file.uploadRequestId }, policy);
            if (developmentDraft) runtime.notifyDraftUpload?.(file.documentReceipt.versionId);
            wakeOrdinaryWorker();
            recovered = true;
          } catch (error) {
            if (file.documentReceipt.owner !== 'spouse' || !isAPIError(error) || error.statusCode !== 403) throw error;
          }
        }
        if (recovered) state = await readState();
      }
      admitted.signal.throwIfAborted();
      const { actor, onBehalfAllowed, items, safety } = state.snapshot;
      if (safety?.some(file => file.current && file.status === 'pending')) wakeOrdinaryWorker('pending');
      // Offer the same retry only if a fresh authorized read still finds this
      // exact unacknowledged file. Its bytes never count as a received page.
      const outstanding = state.pendingUploads.find(file => interrupted.has(file.uploadRequestId));
      const failedUpload = outstanding ? unfinishedUpload(outstanding) : null;
      return privateJson({ actor, onBehalfAllowed, items, safety, failedUpload, receiptAcknowledgements });
    }
    // Resolve before the domain transaction, preserving the owning Auth lock order.
    const binding = await resolveCurrentSession(headers);
    const current = await readOwnMockSpousePermission(headers, taxFilingCaseId, policy);
    if (current.viewerUserId !== binding.userId) return fail('FORBIDDEN', 403);
    const context = { taxFilingCaseId, userId: binding.userId };
    const recorded = new Set((current.intake.documentReceipts ?? []).map(file => file.versionId));
    const spouseAllowed = (state: typeof current, source: unknown, retainedHash?: string) => state.onBehalfAllowed
      && state.binding !== null && object(source) && source.personId === state.binding.spousePersonId
      && (retainedHash === undefined || retainedHash === state.binding.personBindingHash)
      && getGuidedDocumentRequirements(state.intake.answers).some(requirement => requirement.source.personId === source.personId
        && requirement.source.type === source.type && requirement.source.id === source.id && requirement.source.record === source.record);
    const snapshot = async (failedUpload: unknown = null) => {
      const state = await readOwnMockSpousePermission(headers, taxFilingCaseId, policy);
      const rows = developmentDraft ? await withOwnIntakeRead(headers, taxFilingCaseId, policy,
        ({ transaction, intake, userId }) => runtime.listAdmittedStorage({ transaction, intake, userId }))
        : await runtime.storage.listCase(context, state.intake.documentReceipts ?? []);
      const items = rows
        .map(row => row.documentReceipt).filter(file => recorded.has(file.versionId));
      const safety = documentSafety ? await withOwnIntakeRead(headers, taxFilingCaseId, policy,
        ({ transaction }) => documentSafety.readDocumentSafety(transaction, taxFilingCaseId, items, developmentDraft)) : undefined;
      return { actor: 'primary', onBehalfAllowed: state.onBehalfAllowed, items, ...(safety ? { safety } : {}), failedUpload };
    };
    const response = async (value: Record<string, unknown>, status = 200) => {
      admitted.signal.throwIfAborted();
      const final = await readOwnMockSpousePermission(headers, taxFilingCaseId, policy);
      if (final.viewerUserId !== binding.userId) return fail('FORBIDDEN', 403);
      admitted.signal.throwIfAborted();
      return privateJson({ ...value, onBehalfAllowed: final.onBehalfAllowed }, status);
    };
    const input = await readDocumentInput(admitted);
    if (input instanceof Response) return input;
    if (input.operation === 'request-file-check') {
      if (!developmentDraft || binding.userId !== developmentDraft.primaryUserId) return fail('FORBIDDEN', 403);
      return await requestDraftCheck(runtime, input, await snapshot());
    }
    if (input.operation === 'preview') {
      if (!documentSafety) return fail('FORBIDDEN', 403);
      if (!validPreview(input)) return fail('INVALID_REQUEST', 400);
      let completion: SQL<boolean> = sql<boolean>`false`;
      const select = () => withOwnIntakeRead(headers, taxFilingCaseId, policy, async ({ transaction, intake, userId }) => {
        admitted.signal.throwIfAborted();
        if (userId !== binding.userId) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        const files = (intake.documentReceipts ?? []).filter(file => file.versionId === input.versionId);
        if (files.length !== 1) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        const document = files[0];
        if (document.uploadedBy !== 'primary') throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        if (document.source && !getGuidedDocumentRequirements(intake.answers).some(requirement =>
          canonicalGuidedJson(requirement.source) === canonicalGuidedJson(document.source))) {
          throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        }
        const spouse = document.owner === 'spouse' ? await readMockSpouseUploadAuthority(transaction, intake, userId, developmentDraft) : null;
        if (document.owner === 'spouse' && !spouse) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        await documentSafety.assertDocumentSubject(transaction, { taxFilingCaseId, userId, document,
          spousePersonBindingHash: spouse?.personBindingHash ?? null });
        const [safety] = await documentSafety.readDocumentSafety(transaction, taxFilingCaseId, [document]);
        if (!safety || safety.status !== 'safe' || safety.current !== true || safety.preview?.id !== input.previewId) {
          throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        }
        const derivative = await documentSafety.readDocumentDerivative(transaction, taxFilingCaseId, document, safety, input.page as number);
        completion = sql<boolean>`(${documentSafety.documentSafetyPredicate(taxFilingCaseId, document, safety)}) AND (${spouse?.predicate ?? sql<boolean>`true`})`;
        admitted.signal.throwIfAborted();
        return { derivative, selection: canonicalGuidedJson({ revision: intake.revision, answers: intake.answers, document, safety }),
          authority: canonicalGuidedJson({ userId, spouse: spouse ? [spouse.id, spouse.sequence, spouse.personBindingHash] : null }) };
      }, () => completion);
      return await readCheckedPreview(admitted.signal, select, runtime.storage);
    }
    const action = validatedUpload(input, Boolean(documentSafety));
    if (action instanceof Response) return action;
    const { requestId, upload } = action;
    const custody: { completed?: IntakeMockUploadReference } = {};
    try {
      if (runtime.storage.usesCloudCustody(taxFilingCaseId)) {
        if (!documentSafety) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        // The provider stage cannot hold a PostgreSQL transaction open. The
        // short native preflight admits the exact current source and reads
        // local sealed/pending metadata only. No provider call occurs here.
        const staged = await withOwnIntakeRead(headers, taxFilingCaseId, policy, async ({ transaction, intake, userId }) => {
          admitted.signal.throwIfAborted();
          if (userId !== binding.userId) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
          const native = { taxFilingCaseId, userId };
          const state = { viewerUserId: userId, intake, binding: mockSpousePersonBinding(intake),
            onBehalfAllowed: await hasMockSpouseUploadPermission(transaction, intake, userId, developmentDraft) };
          const previous = await runtime.storage.readIntent(requestId, native).catch(error => {
            if (object(error) && error.code === 'ENOENT') return null;
            throw error;
          });
          if (previous) {
            assertCurrentUploadSource(intake, previous.documentReceipt);
            if (previous.documentReceipt.owner === 'spouse' && (!previous.spousePersonBindingHash
              || !spouseAllowed(state, previous.documentReceipt.source, previous.spousePersonBindingHash))) {
              throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
            }
          }
          if (upload) {
            if (upload.owner === 'spouse' && !spouseAllowed(state, upload.source)) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
            const predecessor = typeof upload.replacesVersionId === 'string' ? upload.replacesVersionId : undefined;
            const replacement = predecessor ? await documentSafety.readReplacementDocument(transaction,
              { ...native, versionId: predecessor }) : undefined;
            const candidate = { ...upload, ...native, sessionId: previous?.originalSessionId ?? binding.sessionId,
              ...(upload.owner === 'spouse' ? { spousePersonBindingHash: state.binding!.personBindingHash } : {}) };
            const documentId = runtime.storage.validateReceive(candidate, replacement);
            assertCurrentUploadSource(intake, { kind: upload.kind, source: upload.source } as Pick<GuidedDocumentReceipt, 'kind' | 'source'>);
            if (!previous || previous.pendingCustody) await documentSafety.assertDocumentWriteSlot(transaction, taxFilingCaseId, documentId, predecessor);
            return { native, candidate, replacement };
          }
          if (!previous) throw new APIError('SERVICE_UNAVAILABLE', { code: 'INTAKE_UNAVAILABLE' });
          if (previous.pendingCustody) await documentSafety.assertDocumentWriteSlot(transaction, taxFilingCaseId,
            previous.documentReceipt.receipt.documentId, previous.replacesVersionId);
          return { native, candidate: null, replacement: undefined };
        });
        admitted.signal.throwIfAborted();
        custody.completed = staged.candidate ? await runtime.storage.stageReceive(staged.candidate, staged.replacement)
          : await runtime.storage.stageRetry(requestId, staged.native);
        admitted.signal.throwIfAborted();
      }
      const receiptAcknowledgement = await recordOwnIntakeUpload(headers, { taxFilingCaseId,
        uploadRequestId: requestId, requestId }, policy, async ({ transaction, intake, userId, sessionId }) => {
        // Re-admit all current authority after staging. Local custody still
        // uses its established atomic write; S3 reads only sealed metadata in
        // this Case UPDATE transaction, then records the exact version/job.
        admitted.signal.throwIfAborted();
        if (userId !== binding.userId) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        const nativeContext = { taxFilingCaseId, userId };
        const state = { viewerUserId: userId, intake, binding: mockSpousePersonBinding(intake),
          onBehalfAllowed: false };
        const admitSpouse = async (source: unknown, retainedHash?: string) => {
          state.onBehalfAllowed = await hasMockSpouseUploadPermission(transaction, intake, userId, developmentDraft);
          if (!spouseAllowed(state, source, retainedHash)) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        };
        try {
          if (upload) {
            if (upload.owner === 'spouse') await admitSpouse(upload.source);
            admitted.signal.throwIfAborted();
            const predecessor = typeof upload.replacesVersionId === 'string' ? upload.replacesVersionId : undefined;
            const replacement = documentSafety && predecessor ? await documentSafety.readReplacementDocument(transaction,
              { taxFilingCaseId, userId, versionId: predecessor }) : undefined;
            const candidate = upload;
            custody.completed = await runtime.storage.receive({ ...candidate, ...nativeContext, sessionId,
              ...(upload.owner === 'spouse' ? { spousePersonBindingHash: state.binding!.personBindingHash } : {}) }, replacement,
              async documentId => {
                // Storage validates the submitted selector before this callback.
                // Under the retained Case lock, reject an inactive source before custody.
                assertCurrentUploadSource(intake, { kind: candidate.kind, source: candidate.source } as Pick<GuidedDocumentReceipt, 'kind' | 'source'>);
                if (documentSafety) await documentSafety.assertDocumentWriteSlot(transaction, taxFilingCaseId, documentId, predecessor);
              });
            if (documentSafety) await documentSafety.registerDocumentVersion(transaction, { taxFilingCaseId, uploaderUserId: userId,
              uploadRequestId: requestId, documentReceipt: custody.completed.documentReceipt,
              ...(custody.completed.custody ? { custody: custody.completed.custody } : {}),
              ...(upload.owner === 'spouse' ? { spousePersonBindingHash: state.binding!.personBindingHash } : {}),
              ...(typeof upload.replacesVersionId === 'string' ? { replacesVersionId: upload.replacesVersionId } : {}) });
          } else {
            // Existing own-file metadata remains readable after revocation;
            // retry completion still requires the current permission below.
            const previous = await runtime.storage.readMetadata(requestId, nativeContext);
            if (previous.documentReceipt.owner === 'spouse') {
              if (!previous.spousePersonBindingHash) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
              await admitSpouse(previous.documentReceipt.source, previous.spousePersonBindingHash);
            }
            admitted.signal.throwIfAborted();
            custody.completed = await runtime.storage.retry(requestId, nativeContext);
            if (documentSafety) await documentSafety.registerDocumentVersion(transaction, { taxFilingCaseId, uploaderUserId: userId,
              uploadRequestId: requestId, documentReceipt: previous.documentReceipt,
              ...(previous.custody ? { custody: previous.custody } : {}),
              ...(previous.spousePersonBindingHash ? { spousePersonBindingHash: previous.spousePersonBindingHash } : {}),
              ...(previous.replacesVersionId ? { replacesVersionId: previous.replacesVersionId } : {}) });
          }
        } catch (error) {
          if (isAPIError(error) && error.statusCode === 409 && error.body?.code === 'DOCUMENT_VERSION_CHANGED') {
            throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' });
          }
          if (isAPIError(error)) throw error;
          if (object(error) && [400,403,409].includes(error.statusCode as number)) {
            throw new APIError(error.statusCode === 400 ? 'BAD_REQUEST' : error.statusCode === 403 ? 'FORBIDDEN' : 'CONFLICT',
              { code: error.statusCode === 400 ? 'INVALID_REQUEST' : error.statusCode === 403 ? 'FORBIDDEN' : 'INTAKE_CHANGED' });
          }
          throw error;
        }
        admitted.signal.throwIfAborted();
      });
      // The receipt and its queue job have committed, even if the connection
      // closes before the response or this exact upload is a replay.
      if (developmentDraft) runtime.notifyDraftUpload?.(receiptAcknowledgement.documentReceipt.versionId);
      wakeOrdinaryWorker();
      const completed = custody.completed;
      if (!completed) throw new APIError('SERVICE_UNAVAILABLE', { code: 'INTAKE_UNAVAILABLE' });
      recorded.add(receiptAcknowledgement.documentReceipt.versionId);
      admitted.signal.throwIfAborted();
      return await response({ ...await snapshot(), receipt: completed.documentReceipt.receipt, receiptAcknowledgement });
    } catch (error) {
      if (isAPIError(error) && [400,401,403,409].includes(error.statusCode)) throw error;
      const completed = custody.completed;
      if (!completed) throw error;
      return await response(await snapshot(unfinishedUpload(completed)), 503);
    }
  } catch (error) {
    if (isAPIError(error) && [400,401,403,409].includes(error.statusCode)) {
      return fail(error.statusCode === 401 ? 'UNAUTHORIZED' : error.statusCode === 403 ? 'FORBIDDEN'
        : error.statusCode === 409 ? 'INTAKE_CHANGED' : 'INVALID_REQUEST', error.statusCode);
    }
    if (error && typeof error === 'object' && 'statusCode' in error && [400,403,409].includes(error.statusCode as number)) {
      const status = error.statusCode as number;
      return fail(status === 403 ? 'FORBIDDEN' : status === 409 ? 'INTAKE_CHANGED' : 'INVALID_REQUEST', status);
    }
    return fail('INTAKE_UNAVAILABLE', 503);
  }
}
