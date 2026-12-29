import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import type { IntakeErrorCode, IntakeRecord, IntakeResult } from '../../features/client-account/intake-contracts';
import { guidedIntakeMaximumBytes } from '../../features/client-account/intake-contracts';
import { isSameOriginRequest, privateJson } from '../authentication/session-policy-handler';
import { admitOwnIntake } from './intake-admission';
import { createOrResumeOwnIntake, listOwnIntakeDrafts, openOwnIntake, readOwnIntake, readOwnIntakeSubmissionReceipt, recordOwnIntakeUpload, replayOwnOrdinaryIntakeSend, reviewOwnGuidedIntake, saveOwnIntake, sendOwnGuidedIntake, upgradeOwnConfiguredIntakeVersions,
  readOwnIntakeReplacement, reviewOwnIntakeReplacement, sendOwnIntakeReplacement } from './intake';
import type { IntakePolicy } from './intake';
import { isQuestionsOnlyGuidedIntakeAdapter, mockIntakeDocuments, mockIntakeReview, type GuidedIntakeAdapter } from './intake-guided';
import { readRequestBody } from './request';
import type { LocalIntakeVersionsAdapter } from './intake-versions';
import type { SpouseInvitationPolicy } from './intake-spouse-invitations';
import type { PreparationQuotePolicy } from './preparation-quote';

const operations = { list: listOwnIntakeDrafts, admit: admitOwnIntake, open: openOwnIntake, read: readOwnIntake,
  'create-or-resume': createOrResumeOwnIntake, 'upgrade-configured-versions': upgradeOwnConfiguredIntakeVersions,
  'read-submission-receipt': readOwnIntakeSubmissionReceipt, save: saveOwnIntake };
const conflictCodes: readonly IntakeErrorCode[] = ['INTAKE_SELECTION_REQUIRED', 'INTAKE_CHANGED', 'REQUEST_KEY_REUSED'];
const failure = (code: IntakeErrorCode, status: number) => privateJson({ code }, status);
const spouseOperations = {
  'read-spouse-invitation': 'readRecipientSpouseInvitation',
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
  localRehearsal?: IntakePolicy['localRehearsal']; replacementReceipts?: true;
  jointReplacement?: IntakePolicy['jointReplacement']; spouseInvitations?: SpouseInvitationPolicy;
  resolveJointReplacement?: (caseId: string, signal: AbortSignal) => Promise<IntakePolicy['jointReplacement']>;
  householdConfirmationCaseIds?: IntakePolicy['householdConfirmationCaseIds'];
  preparationQuote?: (caseId: unknown) => PreparationQuotePolicy | undefined | Promise<PreparationQuotePolicy | undefined>;
  forOwnReview?: (headers: Headers, caseId: string, signal: AbortSignal) => Promise<Readonly<{
    viewerUserId: string; guided: GuidedIntakeAdapter; ordinaryReview: NonNullable<IntakePolicy['ordinaryReview']>;
    publishStaffHandoff?: IntakePolicy['publishStaffHandoff'];
  }> | null | undefined>;
  readOwnJointReadiness?: (headers: Headers, caseId: string, signal: AbortSignal) => Promise<Readonly<{
    viewerUserId: string; taxFilingCaseId: string; revision: number; ready: boolean;
  }> | null>;
  readCheckedDocumentsViewer?: (headers: Headers, caseId: string, signal: AbortSignal) => Promise<string | null | undefined> }) {
  const location = new URL(options.origin);
  if (location.origin !== options.origin || !['http:', 'https:'].includes(location.protocol)) throw new Error('An exact origin is required.');
  const spouseInvitations = options.spouseInvitations?.caseIds.length
    ? { ...options.spouseInvitations, caseIds: [...options.spouseInvitations.caseIds] } : undefined;
  const maximumBodyBytes = options.guided || options.forOwnReview || options.suspendedGuidedCaseIds?.length || spouseInvitations
    ? guidedIntakeMaximumBytes : 2_048;
  const reviewOperations = options.forOwnReview
    || options.guided && (!isQuestionsOnlyGuidedIntakeAdapter(options.guided) || mockIntakeReview(options.guided))
    ? { review: reviewOwnGuidedIntake, 'send-review': sendOwnGuidedIntake } : {};
  const uploadOperations = mockIntakeDocuments(options.guided) ? { 'record-upload': recordOwnIntakeUpload } : {};
  const practiceReplacement = options.replacementReceipts === true && mockIntakeReview(options.guided)?.documentSafetyPredicate;
  const replacementOperations = options.jointReplacement || options.resolveJointReplacement || practiceReplacement
    ? { 'read-replacement': readOwnIntakeReplacement, 'review-replacement': reviewOwnIntakeReplacement,
      'send-replacement': sendOwnIntakeReplacement } : {};
  async function draftCapabilities({ intake, viewerUserId }: IntakeResult, headers: Headers, signal: AbortSignal): Promise<IntakeRecord> {
    if (intake.questionnaireMode !== 'questions-only') return intake;
    const caseId = intake.taxFilingCaseId;
    if (options.householdConfirmationCaseIds?.includes(caseId)) intake = { ...intake, householdConfirmationEnabled: true };
    if (options.mockCaseIds?.includes(caseId)) return intake;
    const review = await options.forOwnReview?.(headers, caseId, signal).catch(error => {
      if (isAPIError(error) && (error.statusCode === 401 || error.statusCode === 403)) throw error;
      return null;
    });
    signal.throwIfAborted();
    if (review) {
      if (review.viewerUserId !== viewerUserId) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
      return { ...intake, checkedDocumentsEnabled: true, ordinaryReviewEnabled: true };
    }
    if (!options.readCheckedDocumentsViewer) return intake;
    const checkedViewer = await options.readCheckedDocumentsViewer(headers, caseId, signal).catch(error => {
      if (isAPIError(error) && (error.statusCode === 401 || error.statusCode === 403)) throw error;
      return null;
    });
    signal.throwIfAborted();
    if (checkedViewer === null || checkedViewer === undefined) return intake;
    if (checkedViewer !== viewerUserId) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
    return { ...intake, checkedDocumentsEnabled: true };
  }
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
        if (spouseInvitations.developmentDraft?.invitationId && !['read-spouse-invitation',
          'read-spouse-intake'].includes(payload.operation)) return failure('FORBIDDEN', 403);
        const service = await import('./intake-spouse-invitations');
        const operation = spouseOperations[payload.operation as keyof typeof spouseOperations];
        const result = await service[operation](headers, payload.input, spouseInvitations);
        request.signal.throwIfAborted();
        return privateJson({ data: result });
      }
      const caseId = payload.input && typeof payload.input === 'object' && 'taxFilingCaseId' in payload.input
        ? (payload.input as { taxFilingCaseId?: unknown }).taxFilingCaseId : undefined;
      if (payload.operation === 'read-ordinary-joint-readiness') {
        if (typeof caseId !== 'string' || !payload.input || typeof payload.input !== 'object'
          || Object.keys(payload.input).length !== 1) return failure('INVALID_REQUEST', 400);
        if (!options.readOwnJointReadiness || options.mockCaseIds?.includes(caseId) || options.suspendedGuidedCaseIds?.includes(caseId)) {
          return failure('FORBIDDEN', 403);
        }
        const data = await options.readOwnJointReadiness(headers, caseId, request.signal);
        request.signal.throwIfAborted();
        return privateJson({ data });
      }
      if (payload.operation === 'read-preparation-quote' || payload.operation === 'accept-preparation-quote') {
        const policy = await options.preparationQuote?.(caseId);
        if (!policy || options.mockCaseIds?.includes(policy.caseId) || options.suspendedGuidedCaseIds?.includes(policy.caseId)) {
          return failure('FORBIDDEN', 403);
        }
        const { readOwnPreparationQuote, acceptOwnPreparationQuote } = await import('./preparation-quote');
        request.signal.throwIfAborted();
        const operation = payload.operation === 'read-preparation-quote' ? readOwnPreparationQuote : acceptOwnPreparationQuote;
        const data = await operation(headers, payload.input, policy);
        request.signal.throwIfAborted();
        return privateJson({ data });
      }
      if (payload.operation !== 'read-submission-receipt' && typeof caseId === 'string' && options.suspendedGuidedCaseIds?.includes(caseId)) {
        await readOwnIntake(headers, { taxFilingCaseId: caseId }, {
          ...(options.guided ? { guided: options.guided } : {}), suspendedGuidedCaseIds: options.suspendedGuidedCaseIds,
        });
        return failure('INTAKE_UNAVAILABLE', 503);
      }
      if (!Object.hasOwn(operations, payload.operation) && !Object.hasOwn(reviewOperations, payload.operation)
        && !Object.hasOwn(uploadOperations, payload.operation)
        && !Object.hasOwn(replacementOperations, payload.operation)) return failure('INVALID_REQUEST', 400);
      const guided = options.mockCaseIds && (typeof caseId !== 'string' || !options.mockCaseIds.includes(caseId))
        ? options.fallbackGuided : options.guided;
      const replacing = Object.hasOwn(replacementOperations, payload.operation);
      const replacement = replacing && typeof caseId === 'string' && !options.mockCaseIds?.includes(caseId)
        ? options.jointReplacement ?? await options.resolveJointReplacement?.(caseId, request.signal) : undefined;
      const joint = replacement?.scope.taxFilingCaseId === caseId ? replacement : undefined;
      if (replacing && !joint && !practiceReplacement) return failure('FORBIDDEN', 403);
      const reviewing = payload.operation === 'review' || payload.operation === 'send-review';
      const ordinaryRequest = reviewing && options.forOwnReview && typeof caseId === 'string' && !options.mockCaseIds?.includes(caseId)
        && (!guided || isQuestionsOnlyGuidedIntakeAdapter(guided) && !mockIntakeReview(guided))
        ? options.forOwnReview : undefined;
      const ordinary = ordinaryRequest && typeof caseId === 'string'
        ? await ordinaryRequest(headers, caseId, request.signal).catch(error => {
          // A committed release closes draft admission. Only the separate
          // exact retained Send path can answer that retry.
          if (payload.operation === 'send-review' && isAPIError(error) && error.statusCode === 403
            && error.body?.code === 'FORBIDDEN') return null;
          throw error;
        }) : null;
      request.signal.throwIfAborted();
      const policy = { ...(joint ? { guided: joint.documents.guided, jointReplacement: joint } : ordinary ? { guided: ordinary.guided, ordinaryReview: ordinary.ordinaryReview,
        publishStaffHandoff: ordinary.publishStaffHandoff }
          : guided ? { guided } : {}),
        ...(options.householdConfirmationCaseIds ? { householdConfirmationCaseIds: options.householdConfirmationCaseIds } : {}),
        ...(options.suspendedGuidedCaseIds ? { suspendedGuidedCaseIds: options.suspendedGuidedCaseIds } : {}),
        ...(options.intakeVersions ? { intakeVersions: options.intakeVersions } : {}),
        ...(payload.operation === 'create-or-resume' && options.localRehearsal ? { localRehearsal: options.localRehearsal } : {}) };
      if (payload.operation === 'admit') {
        const admitted = await admitOwnIntake(headers, payload.input, request.signal, options.guided, options.suspendedGuidedCaseIds);
        request.signal.throwIfAborted();
        const draft = admitted.draft;
        return privateJson({ data: draft?.kind === 'selected' ? {
          ...admitted, draft: { ...draft, intake: await draftCapabilities(draft, headers, request.signal) },
        } : admitted });
      }
      const result = payload.operation === 'send-review' && ordinaryRequest && !ordinary
        ? await replayOwnOrdinaryIntakeSend(headers, payload.input)
        : payload.operation === 'review' || payload.operation === 'send-review'
          ? await reviewOperations[payload.operation]!(headers, payload.input, policy)
          : payload.operation === 'record-upload'
            ? await uploadOperations[payload.operation]!(headers, payload.input, policy)
            : payload.operation === 'read-replacement' || payload.operation === 'review-replacement' || payload.operation === 'send-replacement'
              ? await replacementOperations[payload.operation]!(headers, payload.input, policy)
              : await operations[payload.operation as Exclude<keyof typeof operations, 'admit'>](headers, payload.input, policy);
      request.signal.throwIfAborted();
      const exposesDraft = ['open', 'read', 'create-or-resume', 'save'].includes(payload.operation);
      return privateJson({ data: exposesDraft && 'intake' in result
        ? { ...result, intake: await draftCapabilities(result, headers, request.signal) } : result });
    } catch (error) {
      if (isAPIError(error)) {
        if (error.statusCode === 401) return failure('UNAUTHORIZED', 401);
        if (error.statusCode === 403) return failure('FORBIDDEN', 403);
        if (error.statusCode === 400) return failure('INVALID_REQUEST', 400);
        if (error.statusCode === 409 && error.body?.code === 'PREPARATION_QUOTE_CHANGED'
          && payload.operation === 'accept-preparation-quote') return privateJson({ code: 'PREPARATION_QUOTE_CHANGED' }, 409);
        if (error.statusCode === 409 && conflictCodes.includes(error.body?.code as IntakeErrorCode)) {
          return failure(error.body?.code as IntakeErrorCode, 409);
        }
      }
      return failure('INTAKE_UNAVAILABLE', 503);
    }
  };
}
