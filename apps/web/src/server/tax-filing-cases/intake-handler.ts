import 'server-only';

import { isAPIError } from 'better-auth/api';
import type { IntakeErrorCode } from '../../features/client-account/intake-contracts';
import { guidedIntakeMaximumBytes } from '../../features/client-account/intake-contracts';
import { isSameOriginRequest, privateJson } from '../authentication/session-policy-handler';
import { admitOwnIntake } from './intake-admission';
import { createOrResumeOwnIntake, listOwnIntakeDrafts, openOwnIntake, readOwnIntake, readOwnIntakeSubmissionReceipt, recordOwnIntakeUpload, reviewOwnGuidedIntake, saveOwnIntake, sendOwnGuidedIntake, upgradeOwnConfiguredIntakeVersions } from './intake';
import { isQuestionsOnlyGuidedIntakeAdapter, mockIntakeDocuments, mockIntakeReview, type GuidedIntakeAdapter } from './intake-guided';
import { readRequestBody } from './request';
import type { LocalIntakeVersionsAdapter } from './intake-versions';
import type { SpouseInvitationPolicy } from './intake-spouse-invitations';

const operations = { list: listOwnIntakeDrafts, admit: admitOwnIntake, open: openOwnIntake, read: readOwnIntake,
  'create-or-resume': createOrResumeOwnIntake, 'upgrade-configured-versions': upgradeOwnConfiguredIntakeVersions,
  'read-submission-receipt': readOwnIntakeSubmissionReceipt, save: saveOwnIntake };
const conflictCodes: readonly IntakeErrorCode[] = ['INTAKE_SELECTION_REQUIRED', 'INTAKE_CHANGED', 'REQUEST_KEY_REUSED'];
const failure = (code: IntakeErrorCode, status: number) => privateJson({ code }, status);
const spouseOperations = {
  'issue-spouse-invitation': 'issueSpouseInvitation',
  'spouse-invitation-status': 'readSpouseInvitationStatus',
  'accept-spouse-invitation': 'acceptSpouseInvitation',
  'revoke-spouse-invitation': 'revokeSpouseInvitation',
  'read-spouse-intake': 'readSpouseIntake',
  'save-spouse-intake': 'saveSpouseIntake',
} as const;

/** The mounted route admits the configured public origin before importing this
 * private transport. Services own every native-identity and resource decision. */
export function createIntakeRequestHandler(options: { origin: string; guided?: GuidedIntakeAdapter; intakeVersions?: LocalIntakeVersionsAdapter;
  mockCaseIds?: readonly string[]; fallbackGuided?: GuidedIntakeAdapter; suspendedGuidedCaseIds?: readonly string[];
  spouseInvitations?: SpouseInvitationPolicy }) {
  const location = new URL(options.origin);
  if (location.origin !== options.origin || !['http:', 'https:'].includes(location.protocol)) throw new Error('An exact origin is required.');
  const spouseInvitations = options.spouseInvitations?.caseIds.length
    ? { caseIds: [...options.spouseInvitations.caseIds] } : undefined;
  const maximumBodyBytes = options.guided || options.suspendedGuidedCaseIds?.length || spouseInvitations ? guidedIntakeMaximumBytes : 2_048;
  const reviewOperations = options.guided && (!isQuestionsOnlyGuidedIntakeAdapter(options.guided) || mockIntakeReview(options.guided))
    ? { review: reviewOwnGuidedIntake, 'send-review': sendOwnGuidedIntake } : {};
  const uploadOperations = mockIntakeDocuments(options.guided) ? { 'record-upload': recordOwnIntakeUpload } : {};
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (!isSameOriginRequest(request, location)) return failure('FORBIDDEN', 403);
    if (url.pathname !== '/api/account/intake') return failure('INVALID_REQUEST', 404);
    if (url.search || url.hash) return failure('INVALID_REQUEST', 400);
    if (request.method !== 'POST') return failure('INVALID_REQUEST', 405);
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
      || (request.headers.get('content-encoding') ?? 'identity') !== 'identity') return failure('INVALID_REQUEST', 415);
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximumBodyBytes)) return failure('INVALID_REQUEST', 413);
    let value: unknown;
    try { value = await readRequestBody(request, maximumBodyBytes); } catch { return failure('INVALID_REQUEST', 400); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return failure('INVALID_REQUEST', 400);
    const payload = value as Record<string, unknown>;
    if (Object.keys(payload).length !== 2 || !Object.hasOwn(payload, 'operation') || !Object.hasOwn(payload, 'input')
      || typeof payload.operation !== 'string') return failure('INVALID_REQUEST', 400);
    try {
      request.signal.throwIfAborted();
      const headers = new Headers(request.headers);
      if (spouseInvitations && Object.hasOwn(spouseOperations, payload.operation)) {
        const service = await import('./intake-spouse-invitations');
        const operation = spouseOperations[payload.operation as keyof typeof spouseOperations];
        const result = await service[operation](headers, payload.input, spouseInvitations);
        request.signal.throwIfAborted();
        return privateJson({ data: result });
      }
      const caseId = payload.input && typeof payload.input === 'object' && 'taxFilingCaseId' in payload.input
        ? (payload.input as { taxFilingCaseId?: unknown }).taxFilingCaseId : undefined;
      if (payload.operation !== 'read-submission-receipt' && typeof caseId === 'string' && options.suspendedGuidedCaseIds?.includes(caseId)) {
        await readOwnIntake(headers, { taxFilingCaseId: caseId }, {
          ...(options.guided ? { guided: options.guided } : {}), suspendedGuidedCaseIds: options.suspendedGuidedCaseIds,
        });
        return failure('INTAKE_UNAVAILABLE', 503);
      }
      if (!Object.hasOwn(operations, payload.operation) && !Object.hasOwn(reviewOperations, payload.operation)
        && !Object.hasOwn(uploadOperations, payload.operation)) return failure('INVALID_REQUEST', 400);
      const guided = options.mockCaseIds && (typeof caseId !== 'string' || !options.mockCaseIds.includes(caseId))
        ? options.fallbackGuided : options.guided;
      const policy = { ...(guided ? { guided } : {}),
        ...(options.suspendedGuidedCaseIds ? { suspendedGuidedCaseIds: options.suspendedGuidedCaseIds } : {}),
        ...(options.intakeVersions ? { intakeVersions: options.intakeVersions } : {}) };
      const result = payload.operation === 'admit'
        ? await admitOwnIntake(headers, payload.input, request.signal, options.guided, options.suspendedGuidedCaseIds)
        : payload.operation === 'review' || payload.operation === 'send-review'
          ? await reviewOperations[payload.operation]!(headers, payload.input, policy)
          : payload.operation === 'record-upload'
            ? await uploadOperations[payload.operation]!(headers, payload.input, policy)
            : await operations[payload.operation as Exclude<keyof typeof operations, 'admit'>](headers, payload.input, policy);
      request.signal.throwIfAborted();
      return privateJson({ data: result });
    } catch (error) {
      if (isAPIError(error)) {
        if (error.statusCode === 401) return failure('UNAUTHORIZED', 401);
        if (error.statusCode === 403) return failure('FORBIDDEN', 403);
        if (error.statusCode === 400) return failure('INVALID_REQUEST', 400);
        if (error.statusCode === 409 && conflictCodes.includes(error.body?.code as IntakeErrorCode)) {
          return failure(error.body?.code as IntakeErrorCode, 409);
        }
      }
      return failure('INTAKE_UNAVAILABLE', 503);
    }
  };
}
