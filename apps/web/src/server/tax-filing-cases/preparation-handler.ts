import 'server-only';

import { createHash } from 'node:crypto';
import { isAPIError } from 'better-auth/api';
import type { MeasureProtectedFile } from '../authentication/database-trace';
import { isGuidedW2FormNumber } from '../../features/client-account/intake-contracts';
import { approvePreparationMemberAccess, mutatePreparationPickup, pickupOrdinaryPreparation, preparationOperations,
  readOrdinaryPreparationQueue, readPreparationMemberAccess, readPreparationQueue, readPreparationTransferCandidates,
  type OrdinaryPreparationPickupPolicy, type PreparationOperation } from './preparation-pickup';
import type { PreparationQuotePolicy } from './preparation-quote';
import { readRequestBody } from './request';
import { readPreparationFacts, recordPreparationFactReview, createPreparationDocumentPreviewAdmission,
  readPreparationFactsAdmission, readOrdinaryPreparationEligibility, confirmOrdinaryPreparationCompleteness, admitPreparationFacts,
  requestPreparationFactReplacement, requestOrdinaryPreparationReplacement, listPreparationAttachments,
  readPreparationAttachmentPreviewMetadata,
  readSubmitted1099, readSubmitted1099PreviewMetadata, type PreparationFactsPolicy } from './preparation-facts';
import { getConfiguredIntakeMockCaseIds, getIntakeMockRuntime } from './intake-mock-runtime';
import type { getOrdinaryIntakePreviewStorage, JointReplacementRuntime } from './intake-document-runtime';
import { canonicalGuidedJson } from './intake-guided';
import { uuid } from './document-model';

const maximumBytes = 4_096;
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
  Vary: 'Cookie, Origin, Sec-Fetch-Site' };
const failure = (code: string, status: number) => Response.json({ code }, { status, headers });
type PreviewStorage = NonNullable<Awaited<ReturnType<typeof getOrdinaryIntakePreviewStorage>>>;
type PreviewAdmission = () => ReturnType<typeof readPreparationAttachmentPreviewMetadata>;
const originalExtensions = new Map([
  ['application/pdf', 'pdf'],
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
]);

export function configuredJointPrimaryW2(origin: string, localOrigin: string | undefined, practiceCaseId: string | undefined,
  environment = process.env): PreparationFactsPolicy['jointPrimaryW2'] {
  const raw = environment.JAMBO_LOCAL_JOINT_PREPARATION_W2;
  if (environment.NODE_ENV !== 'development' || !practiceCaseId || localOrigin !== origin || !raw || raw.length > 512) return;
  try {
    const local = new URL(origin);
    if (local.origin !== origin || local.protocol !== 'http:' || local.hostname !== 'localhost' || !local.port) return;
    const setting: unknown = JSON.parse(raw);
    if (!setting || typeof setting !== 'object' || Array.isArray(setting)
      || Object.keys(setting).sort().join(',') !== 'documentVersionId,formNumber,sourceId,submissionId,taxFilingCaseId') return;
    const row = setting as Record<string, unknown>;
    const identifiers = { taxFilingCaseId: uuid(row.taxFilingCaseId), submissionId: uuid(row.submissionId),
      sourceId: uuid(row.sourceId), documentVersionId: uuid(row.documentVersionId) };
    if (identifiers.taxFilingCaseId === practiceCaseId && Object.values(identifiers).every(value => value.length === 36)
      && isGuidedW2FormNumber(row.formNumber)) return { ...identifiers, formNumber: row.formNumber };
  } catch { return; }
}

function configuredLocalPracticeCaseId(origin: string, localOrigin: string | undefined, practiceCaseIds: readonly string[],
  caseId: string | undefined, environment: NodeJS.ProcessEnv): string | undefined {
  if (environment.NODE_ENV !== 'development' || origin !== localOrigin || !caseId || !practiceCaseIds.includes(caseId)) return;
  try {
    const local = new URL(origin);
    if (local.origin === origin && local.protocol === 'http:' && local.hostname === 'localhost' && local.port
      && uuid(caseId) === caseId) return caseId;
  } catch { return; }
}

export function configuredOriginalDocumentExportCaseId(origin: string, localOrigin: string | undefined,
  practiceCaseIds: readonly string[] = [], environment = process.env): string | undefined {
  return configuredLocalPracticeCaseId(origin, localOrigin, practiceCaseIds,
    environment.JAMBO_LOCAL_ORIGINAL_DOCUMENT_EXPORT_CASE_ID, environment);
}

export function configuredCaliforniaPrimaryW2CaseId(origin: string, localOrigin: string | undefined,
  secondPracticeCaseId: string | undefined, environment = process.env): string | undefined {
  if (!secondPracticeCaseId) return;
  return configuredLocalPracticeCaseId(origin, localOrigin, [secondPracticeCaseId],
    environment.JAMBO_LOCAL_CALIFORNIA_PREPARATION_W2_CASE_ID, environment);
}

export function createPreparationRequestHandler({ origin, getIntakeRuntime = getIntakeMockRuntime,
  operationScope = 'preparation', ordinaryPickup, replacementNotice, jointPrimaryW2, californiaPrimaryW2CaseId, originalDocumentExportCaseId,
  readRequestedAttachments, requestFiles, readNoticeIssues, getOrdinaryPreviewStorage, preparationQuote, jointReplacement,
  measureProtectedFile = (_phase, work) => work() }: {
  origin: string; getIntakeRuntime?: typeof getIntakeMockRuntime; operationScope?: 'preparation' | 'facts-only';
  ordinaryPickup?: OrdinaryPreparationPickupPolicy;
  jointReplacement?: JointReplacementRuntime;
  preparationQuote?: (caseId: unknown) => PreparationQuotePolicy | undefined | Promise<PreparationQuotePolicy | undefined>;
  getOrdinaryPreviewStorage?: () => Promise<PreviewStorage | undefined>;
  replacementNotice?: PreparationFactsPolicy['replacementNotice'];
  jointPrimaryW2?: PreparationFactsPolicy['jointPrimaryW2'];
  californiaPrimaryW2CaseId?: PreparationFactsPolicy['californiaPrimaryW2CaseId'];
  originalDocumentExportCaseId?: string;
  readRequestedAttachments?: PreparationFactsPolicy['readRequestedAttachments'];
  requestFiles?: (headers: Headers, input: unknown) => Promise<unknown>;
  readNoticeIssues?: (headers: Headers, input: unknown) => Promise<unknown>;
  measureProtectedFile?: MeasureProtectedFile;
}) {
  if (new URL(origin).origin !== origin) throw new Error('Exact preparation origin required');
  if (operationScope !== 'preparation' && operationScope !== 'facts-only') throw new Error('Exact preparation scope required');
  async function selectedQuotePolicy(caseId: unknown) {
    if (!ordinaryPickup || !preparationQuote) return;
    const policy = await preparationQuote(caseId);
    if (policy?.ordinary === ordinaryPickup && (process.env.JAMBO_INTAKE_MOCK_CASE_IDS === undefined
      || getConfiguredIntakeMockCaseIds()?.includes(policy.caseId) === false)) return policy;
  }
  async function previewResponse(request: Request, admit: PreviewAdmission, getStorage: () => Promise<PreviewStorage | undefined>) {
    let loaded: Awaited<ReturnType<PreviewStorage['readDerivative']>> | undefined;
    try {
      const before = await measureProtectedFile('initial_admission', admit);
      request.signal.throwIfAborted();
      // No Case/Auth transaction is held during the bounded private byte read.
      loaded = await measureProtectedFile('private_file_read', async () => {
        const storage = await getStorage();
        request.signal.throwIfAborted();
        return storage?.readDerivative(before.derivative.id);
      });
      if (!loaded) return failure('FORBIDDEN', 403);
      request.signal.throwIfAborted();
      const after = await measureProtectedFile('final_admission', admit);
      const descriptor = canonicalGuidedJson(after.derivative);
      if (!before.authorityToken || after.authorityToken !== before.authorityToken || after.documentToken !== before.documentToken
        || descriptor !== canonicalGuidedJson(before.derivative) || descriptor !== canonicalGuidedJson(loaded.receipt)
        || loaded.bytes.length !== after.derivative.sizeBytes
        || createHash('sha256').update(loaded.bytes).digest('hex') !== after.derivative.sha256) return failure('FORBIDDEN', 403);
      request.signal.throwIfAborted();
      // Only two complete admissions of the same page can prove a source-only change.
      if (!before.sourceToken || !after.sourceToken) return failure('FORBIDDEN', 403);
      if (after.sourceToken !== before.sourceToken) {
        return before.documentToken ? failure('PREPARATION_SOURCE_CHANGED', 409) : failure('FORBIDDEN', 403);
      }
      const byteLength = String(loaded.bytes.length);
      return new Response(new Uint8Array(loaded.bytes), { headers: { ...headers,
        'Content-Type': 'image/png', 'Content-Length': byteLength, 'X-Jambo-Finance-Preview-Length': byteLength,
        'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; sandbox" } });
    } catch (error) {
      // An interrupted admission cannot prove the viewer still has the same authority.
      if (isAPIError(error) && error.statusCode === 409) return failure('FORBIDDEN', 403);
      throw error;
    } finally { loaded?.bytes.fill(0); }
  }
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin !== origin || request.headers.get('origin') !== origin
      || request.headers.get('host') !== url.host
      || (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')) {
      return failure('FORBIDDEN', 403);
    }
    if (request.method !== 'POST') return failure('INVALID_REQUEST', 405);
    if (url.search || url.hash) return failure('INVALID_REQUEST', 400);
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure('INVALID_REQUEST', 415);
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBytes)) return failure('INVALID_REQUEST', 413);
    let payload: unknown;
    try { payload = await readRequestBody(request, maximumBytes); }
    catch { return failure('INVALID_REQUEST', 400); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return failure('INVALID_REQUEST', 400);
    const { operation, input, ...extra } = payload as Record<string, unknown>;
    const originalExport = operation === 'readOriginalExportOptions' || operation === 'exportOriginal';
    const attachmentOperation = operation === 'listAttachments' || operation === 'previewAttachment';
    const scopedAction = operation === 'requestFiles' || operation === 'readNoticeIssues';
    const completeness = operation === 'confirmCompleteness';
    const quoteAction = operation === 'startPreparing' ? 'startOrdinaryPreparation'
      : operation === 'readStaffPreparationQuote' || operation === 'proposePreparationQuote'
        || operation === 'findFounderPreparationQuote' || operation === 'readFounderPreparationQuote'
        || operation === 'approvePreparationQuote' ? operation : undefined;
    if (Object.keys(extra).length ||
      (operation === 'read' ? input !== undefined && (!input || typeof input !== 'object'
        || Array.isArray(input) || Object.keys(input).length > 0)
        : operation !== 'transferCandidates' && operation !== 'memberAccess' && operation !== 'approveMemberAccess'
          && operation !== 'readFacts' && operation !== 'recordFacts' && operation !== 'previewDocument'
          && operation !== 'readFactsAdmission' && operation !== 'admitFacts' && operation !== 'requestReplacement'
          && operation !== 'readSubmitted1099' && operation !== 'previewSubmitted1099'
          && !originalExport && !attachmentOperation && !scopedAction && !completeness && !quoteAction
          && !preparationOperations.includes(operation as PreparationOperation))) {
      return failure('INVALID_REQUEST', 400);
    }
    if (operationScope === 'facts-only' && !originalExport && !attachmentOperation && !scopedAction
      && operation !== 'readFacts' && operation !== 'recordFacts'
      && operation !== 'previewDocument' && operation !== 'readFactsAdmission' && operation !== 'admitFacts' && operation !== 'requestReplacement'
      && operation !== 'readSubmitted1099' && operation !== 'previewSubmitted1099') return failure('FORBIDDEN', 403);
    try {
      request.signal.throwIfAborted();
      if (process.env.JAMBO_LOCAL_JOINT_W2_REPLACEMENT !== undefined
        && (!jointReplacement || !ordinaryPickup || !attachmentOperation && operation !== 'requestReplacement')) {
        return failure('FORBIDDEN', 403);
      }
      // The isolated joint worksheet can read only the linked, granted copy.
      // Its directory is derived from the owned database socket, never a URL.
      if (!ordinaryPickup && process.env.JAMBO_LOCAL_JOINT_W2_PREVIEW !== undefined) {
        if (!attachmentOperation) return failure('FORBIDDEN', 403);
        const { getLocalJointPreviewPolicy } = await import('./staff-intake-submission-policy');
        const local = getLocalJointPreviewPolicy(origin);
        if (!local || !input || typeof input !== 'object' || !('taxFilingCaseId' in input)
          || input.taxFilingCaseId !== local.scope.taxFilingCaseId || !('submissionId' in input)
          || input.submissionId !== local.childId) return failure('FORBIDDEN', 403);
        const policy: OrdinaryPreparationPickupPolicy = { approvalId: local.approvalId,
          currentCaseAuthority: () => local.authority(local.scope.taxFilingCaseId, local.childId) };
        if (operation === 'previewAttachment') return await previewResponse(request,
          () => readPreparationAttachmentPreviewMetadata(request.headers, input, policy), async () => {
            const { createIntakeDocumentStorage } = await import('./intake-document-storage');
            return createIntakeDocumentStorage(local.storageRoot);
          });
        const data = await listPreparationAttachments(request.headers, input, policy);
        request.signal.throwIfAborted();
        return Response.json({ data }, { headers });
      }
      if (quoteAction) {
        if (!ordinaryPickup || !preparationQuote) return failure('FORBIDDEN', 403);
        if (!input || typeof input !== 'object' || !('taxFilingCaseId' in input)) return failure('INVALID_REQUEST', 400);
        const policy = await selectedQuotePolicy(input.taxFilingCaseId);
        if (!policy) return failure('FORBIDDEN', 403);
        const service = await import('./preparation-quote');
        request.signal.throwIfAborted();
        const data = await service[quoteAction](request.headers, input, policy);
        request.signal.throwIfAborted();
        return Response.json({ data }, { headers });
      }
      if (ordinaryPickup) {
        if (operation === 'requestReplacement') {
          if (!jointReplacement) return failure('FORBIDDEN', 403);
          const data = await requestOrdinaryPreparationReplacement(request.headers, input, ordinaryPickup,
            jointReplacement, replacementNotice);
          request.signal.throwIfAborted();
          return Response.json({ data }, { headers });
        }
        if (operation === 'requestFiles') {
          if (!requestFiles) return failure('FORBIDDEN', 403);
          const data = await requestFiles(request.headers, input);
          request.signal.throwIfAborted();
          return Response.json({ data }, { headers });
        }
        if (attachmentOperation && getOrdinaryPreviewStorage) {
          const attachmentPolicy = { ...ordinaryPickup, readRequestedAttachments, jointReplacement };
          if (operation === 'previewAttachment') return await previewResponse(request,
            () => readPreparationAttachmentPreviewMetadata(request.headers, input, attachmentPolicy), getOrdinaryPreviewStorage);
          const data = await listPreparationAttachments(request.headers, input, attachmentPolicy);
          if (data.attachments.some(file => file.canPreview) && !await getOrdinaryPreviewStorage()) return failure('FORBIDDEN', 403);
          request.signal.throwIfAborted();
          return Response.json({ data }, { headers });
        }
        if (completeness) {
          const data = await confirmOrdinaryPreparationCompleteness(request.headers, input, ordinaryPickup);
          request.signal.throwIfAborted();
          return Response.json({ data }, { headers });
        }
        if (operation !== 'read' && operation !== 'pickup' && operation !== 'readFactsAdmission') return failure('FORBIDDEN', 403);
        const quotePolicy = operation === 'readFactsAdmission' && input && typeof input === 'object' && 'taxFilingCaseId' in input
          ? await selectedQuotePolicy(input.taxFilingCaseId) : undefined;
        request.signal.throwIfAborted();
        const data = operation === 'read' ? await readOrdinaryPreparationQueue(request.headers, ordinaryPickup)
          : operation === 'pickup' ? await pickupOrdinaryPreparation(request.headers, input, ordinaryPickup)
          : quotePolicy ? await (await import('./preparation-quote')).readOrdinaryPreparationEligibilityWithQuote(request.headers, input, quotePolicy)
            : await readOrdinaryPreparationEligibility(request.headers, input, ordinaryPickup);
        request.signal.throwIfAborted();
        return Response.json({ data }, { headers });
      }
      if (completeness) return failure('FORBIDDEN', 403);
      if (originalExport) {
        if (!originalDocumentExportCaseId) return failure('FORBIDDEN', 403);
        const runtime = await getIntakeRuntime();
        if (!runtime?.documentSafety || !runtime.configuration.caseIds.includes(originalDocumentExportCaseId)) {
          return failure('FORBIDDEN', 403);
        }
        const policy = { caseIds: [originalDocumentExportCaseId] };
        const { readOriginalDocumentExportOptions, authorizeOriginalDocumentExport } = await import('./document-original-export');
        if (operation === 'readOriginalExportOptions') {
          const data = await readOriginalDocumentExportOptions(request.headers, input, policy);
          request.signal.throwIfAborted();
          return Response.json({ data }, { headers });
        }
        const result = await authorizeOriginalDocumentExport(request.headers, input, policy, runtime.storage, request.signal);
        try {
          request.signal.throwIfAborted();
          const extension = originalExtensions.get(result.contentType);
          if (!extension) return failure('WORKSPACE_UNAVAILABLE', 503);
          const byteLength = String(result.bytes.length);
          return new Response(new Uint8Array(result.bytes), { headers: { ...headers,
            'Content-Type': result.contentType, 'Content-Length': byteLength, 'X-Jambo-Finance-Export-Length': byteLength,
            'Content-Disposition': `attachment; filename="original-document.${extension}"`,
            'X-Jambo-Finance-Export-Id': result.authorizationId,
            'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; sandbox" } });
        } finally { result.bytes.fill(0); }
      }
      if (operation === 'readFacts' || operation === 'recordFacts' || operation === 'previewDocument'
        || operation === 'readFactsAdmission' || operation === 'admitFacts' || operation === 'requestReplacement'
        || operation === 'readSubmitted1099' || operation === 'previewSubmitted1099' || attachmentOperation || scopedAction) {
        const scopedHandler = operation === 'requestFiles' ? requestFiles : readNoticeIssues;
        if (scopedAction && !scopedHandler) return failure('FORBIDDEN', 403);
        const runtime = await getIntakeRuntime();
        if (!runtime?.documentSafety) return failure('FORBIDDEN', 403);
        if (operation === 'requestReplacement' && runtime.configuration.replacementReceipts !== true) return failure('FORBIDDEN', 403);
        if (scopedAction && scopedHandler) {
          const data = await scopedHandler(request.headers, input);
          request.signal.throwIfAborted();
          return Response.json({ data }, { headers });
        }
        const policy = { mockCaseIds: runtime.configuration.caseIds, replacementReceipts: runtime.configuration.replacementReceipts,
          ...(jointPrimaryW2 ? { jointPrimaryW2 } : {}),
          ...(californiaPrimaryW2CaseId && runtime.configuration.secondPractice?.caseId === californiaPrimaryW2CaseId
            ? { californiaPrimaryW2CaseId } : {}),
          ...(operation === 'requestReplacement' && replacementNotice ? { replacementNotice } : {}),
          ...(attachmentOperation && readRequestedAttachments ? { readRequestedAttachments } : {}) };
        if (operation !== 'previewDocument' && operation !== 'previewSubmitted1099' && operation !== 'previewAttachment') {
          const data = operation === 'readFacts' ? await readPreparationFacts(request.headers, input, policy)
            : operation === 'readFactsAdmission' ? await readPreparationFactsAdmission(request.headers, input, policy)
            : operation === 'admitFacts' ? await admitPreparationFacts(request.headers, input, policy)
            : operation === 'requestReplacement' ? await requestPreparationFactReplacement(request.headers, input, policy)
            : operation === 'readSubmitted1099' ? await readSubmitted1099(request.headers, input, policy)
            : operation === 'listAttachments' ? await listPreparationAttachments(request.headers, input, policy)
            : await recordPreparationFactReview(request.headers, input, policy);
          request.signal.throwIfAborted();
          return Response.json({ data }, { headers });
        }
        const admitPreview = operation === 'previewSubmitted1099' ? () => readSubmitted1099PreviewMetadata(request.headers, input, policy)
          : operation === 'previewAttachment' ? () => readPreparationAttachmentPreviewMetadata(request.headers, input, policy)
            : createPreparationDocumentPreviewAdmission(request.headers, input, policy);
        return await previewResponse(request, admitPreview, async () => runtime.storage);
      }
      const data = operation === 'read' ? await readPreparationQueue(request.headers)
        : operation === 'transferCandidates' ? await readPreparationTransferCandidates(request.headers, input)
        : operation === 'memberAccess' ? await readPreparationMemberAccess(request.headers, input)
        : operation === 'approveMemberAccess' ? await approvePreparationMemberAccess(request.headers, input)
        : await mutatePreparationPickup(request.headers, operation as PreparationOperation, input);
      return Response.json({ data }, { headers });
    } catch (error) {
      if (isAPIError(error) && [400, 401, 403, 409, 429].includes(error.statusCode)) {
        const code = typeof error.body?.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.body.code)
          ? error.body.code : 'WORKSPACE_UNAVAILABLE';
        return failure(code, error.statusCode);
      }
      return failure('WORKSPACE_UNAVAILABLE', 503);
    }
  };
}
