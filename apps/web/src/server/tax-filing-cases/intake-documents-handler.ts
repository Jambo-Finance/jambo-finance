import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import { validateResourceRequest } from '../../configuration/authentication-access';
import { isUuidV4 } from '../../lib/route-identifiers';
import { resolveCurrentSession } from '../authentication/current-session';
import { privateJson } from '../authentication/session-policy-handler';
import { getIntakeMockRuntime } from './intake-mock-runtime';
import { getGuidedDocumentRequirements } from '../../features/client-account/intake-review-model';
import { recordOwnIntakeUpload, withOwnIntakeRead } from './intake';
import { projectIntakeDocumentState } from './intake-guided';
import { hasMockSpouseUploadPermission, mockSpousePersonBinding, readOwnMockSpousePermission } from './intake-spouse-permissions';
import { readRequestBody } from './request';
import type { GuidedDocumentReceipt } from '../../features/client-account/intake-contracts';

const fail = (code: string, status: number) => privateJson({ code }, status);
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Normal Auth and case ownership apply to every request. No practice controls,
 * role switching, check approvals or file-download operation is exposed. */
export async function handleIntakeDocuments(request: Request): Promise<Response> {
  if (!['GET', 'POST'].includes(request.method)) return fail('INVALID_REQUEST', 405);
  const admitted = validateResourceRequest(request);
  if (!admitted) return fail('FORBIDDEN', 403);
  const url = new URL(admitted.url), caseIds = url.searchParams.getAll('caseId');
  if (url.pathname !== '/api/account/intake/documents' || url.hash || caseIds.length !== 1
    || [...url.searchParams.keys()].some(key => key !== 'caseId') || !isUuidV4(caseIds[0])) return fail('INVALID_REQUEST', 400);
  try {
    admitted.signal.throwIfAborted();
    const runtime = await getIntakeMockRuntime();
    if (!runtime || !runtime.configuration.caseIds.includes(caseIds[0])) return fail('FORBIDDEN', 403);
    const taxFilingCaseId = caseIds[0], headers = new Headers(admitted.headers);
    const policy = { guided: runtime.guided };
    if (request.method === 'GET') {
      const readState = () => withOwnIntakeRead(headers, taxFilingCaseId, policy, async ({ transaction, intake, userId }) => {
        admitted.signal.throwIfAborted();
        return projectIntakeDocumentState({ intake, userId,
          stored: await runtime.storage.listCase({ taxFilingCaseId, userId }),
          onBehalfAllowed: await hasMockSpouseUploadPermission(transaction, intake, userId),
          spouseBinding: mockSpousePersonBinding(intake) });
      });
      let state = await readState();
      const receiptAcknowledgements = [];
      // The read transaction is finished before receipt recovery takes UPDATE.
      for (const file of state.pendingUploads) {
        try {
          receiptAcknowledgements.push(await recordOwnIntakeUpload(headers, { taxFilingCaseId,
            uploadRequestId: file.uploadRequestId, requestId: file.uploadRequestId }, policy));
        } catch (error) {
          if (file.documentReceipt.owner !== 'spouse' || !isAPIError(error) || error.statusCode !== 403) throw error;
        }
      }
      if (state.pendingUploads.length) state = await readState();
      admitted.signal.throwIfAborted();
      const { actor, onBehalfAllowed, items, failedUpload } = state.snapshot;
      return privateJson({ actor, onBehalfAllowed, items, failedUpload, receiptAcknowledgements });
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
      return { actor: 'primary', onBehalfAllowed: state.onBehalfAllowed,
        items: (await runtime.storage.listCase(context)).map(row => row.documentReceipt).filter(file => recorded.has(file.versionId)), failedUpload };
    };
    const response = async (value: Record<string, unknown>, status = 200) => {
      admitted.signal.throwIfAborted();
      const final = await readOwnMockSpousePermission(headers, taxFilingCaseId, policy);
      if (final.viewerUserId !== binding.userId) return fail('FORBIDDEN', 403);
      admitted.signal.throwIfAborted();
      return privateJson({ ...value, onBehalfAllowed: final.onBehalfAllowed }, status);
    };
    if (admitted.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (admitted.headers.get('content-encoding') ?? 'identity') !== 'identity') return fail('INVALID_REQUEST', 415);
    const length = admitted.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > 360_000)) return fail('INVALID_REQUEST', 413);
    const input = await readRequestBody(admitted, 360_000);
    if (!object(input) || typeof input.requestId !== 'string' || !isUuidV4(input.requestId)) return fail('INVALID_REQUEST', 400);
    let upload: Record<string, unknown> | undefined;
    if (input.operation === 'retry-upload') {
      if (Object.keys(input).sort().join(',') !== 'operation,requestId') return fail('INVALID_REQUEST', 400);
    } else if (input.operation === 'upload') {
      const keys = ['operation','requestId','kind','owner','caption','formNumber','part','contentType','sizeBytes','sha256','fileData'];
      if (Object.hasOwn(input, 'source')) keys.push('source');
      if (Object.keys(input).length !== keys.length || keys.some(key => !Object.hasOwn(input, key))
        || !['primary', 'spouse'].includes(input.owner as string)) return fail('INVALID_REQUEST', 400);
      upload = Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'operation'));
    } else return fail('INVALID_REQUEST', 400);
    const requestId = input.requestId;
    const custody: { completed?: { uploadRequestId: string; documentReceipt: GuidedDocumentReceipt } } = {};
    try {
      const receiptAcknowledgement = await recordOwnIntakeUpload(headers, { taxFilingCaseId,
        uploadRequestId: requestId, requestId }, policy, async ({ transaction, intake, userId, sessionId }) => {
        // The owning service holds the same current native case UPDATE lock
        // through custody, immutable-receipt admission and transaction completion.
        // Grant/revoke and answer changes cannot commit in between these steps.
        admitted.signal.throwIfAborted();
        if (userId !== binding.userId) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        const nativeContext = { taxFilingCaseId, userId };
        const state = { viewerUserId: userId, intake, binding: mockSpousePersonBinding(intake),
          onBehalfAllowed: false };
        const admitSpouse = async (source: unknown, retainedHash?: string) => {
          state.onBehalfAllowed = await hasMockSpouseUploadPermission(transaction, intake, userId);
          if (!spouseAllowed(state, source, retainedHash)) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
        };
        try {
          if (upload) {
            if (upload.owner === 'spouse') await admitSpouse(upload.source);
            admitted.signal.throwIfAborted();
            custody.completed = await runtime.storage.receive({ ...upload, ...nativeContext, sessionId,
              ...(upload.owner === 'spouse' ? { spousePersonBindingHash: state.binding!.personBindingHash } : {}) });
          } else {
            // Existing own-file metadata remains readable after revocation;
            // retry completion still requires the current permission below.
            const previous = await runtime.storage.read(requestId, nativeContext);
            if (previous.documentReceipt.owner === 'spouse') {
              if (!previous.spousePersonBindingHash) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
              await admitSpouse(previous.documentReceipt.source, previous.spousePersonBindingHash);
            }
            admitted.signal.throwIfAborted();
            custody.completed = await runtime.storage.retry(requestId, nativeContext);
          }
        } catch (error) {
          if (isAPIError(error)) throw error;
          if (object(error) && [400,403,409].includes(error.statusCode as number)) {
            throw new APIError(error.statusCode === 400 ? 'BAD_REQUEST' : error.statusCode === 403 ? 'FORBIDDEN' : 'CONFLICT',
              { code: error.statusCode === 400 ? 'INVALID_REQUEST' : error.statusCode === 403 ? 'FORBIDDEN' : 'INTAKE_CHANGED' });
          }
          throw error;
        }
        admitted.signal.throwIfAborted();
      });
      const completed = custody.completed;
      if (!completed) throw new APIError('SERVICE_UNAVAILABLE', { code: 'INTAKE_UNAVAILABLE' });
      recorded.add(receiptAcknowledgement.documentReceipt.versionId);
      admitted.signal.throwIfAborted();
      return await response({ ...await snapshot(), receipt: completed.documentReceipt.receipt, receiptAcknowledgement });
    } catch (error) {
      if (isAPIError(error) && [400,401,403,409].includes(error.statusCode)) throw error;
      const completed = custody.completed;
      if (!completed) throw error;
      const file = completed.documentReceipt;
      return await response({ ...await snapshot({ requestId: completed.uploadRequestId, kind: file.kind, owner: file.owner,
        formNumber: file.formNumber, part: file.part, contentType: file.contentType, ...(file.source ? { source: file.source } : {}) }) }, 503);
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
