import { getLocalAuthenticationOrigin, validateResourceRequest } from '@/configuration/authentication-access';
import { closeWorkspaceRequest } from '@/server/staff-workspace/transport';
import { isLocalPreparationPilotEnabled } from '@/server/tax-filing-cases/preparation-pilot';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  const enteredAt = performance.now();
  const url = new URL(request.url);
  const release = process.env.JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID !== undefined;
  const pilot = !release && isLocalPreparationPilotEnabled();
  if ((!release && !pilot && process.env.JAMBO_DOCUMENT_PROCESSOR_PROFILE === undefined)
    || url.pathname !== '/api/staff-workspace/preparation' || url.search || url.hash) return closeWorkspaceRequest();
  const admitted = validateResourceRequest(request);
  if (!admitted) return closeWorkspaceRequest();
  try {
    const trace = process.env.NODE_ENV === 'development' ? await import('@/server/authentication/database-trace') : undefined;
    const respond = async () => {
      const origin = new URL(admitted.url).origin;
      if (!release && process.env.JAMBO_LOCAL_JOINT_W2_REPLACEMENT !== undefined) {
        const { getLocalJointReplacementRuntime } = await import('@/server/tax-filing-cases/intake-document-runtime');
        const jointReplacement = await getLocalJointReplacementRuntime(origin);
        if (!jointReplacement) return closeWorkspaceRequest();
        const { createPreparationRequestHandler } = await import('@/server/tax-filing-cases/preparation-handler');
        return await createPreparationRequestHandler({ origin, jointReplacement, operationScope: 'facts-only',
          ordinaryPickup: jointReplacement.ordinaryPickup, getOrdinaryPreviewStorage: jointReplacement.getOrdinaryPreviewStorage,
          measureProtectedFile: trace?.measureProtectedFile })(admitted);
      }
      if (release) {
        const { getOrdinaryPreparationPickupPolicy } = await import('@/server/tax-filing-cases/ordinary-intake-review-runtime');
        const ordinaryPickup = await getOrdinaryPreparationPickupPolicy(origin);
        if (!ordinaryPickup) return closeWorkspaceRequest();
        const privateRequests = process.env.JAMBO_DOCUMENT_REQUEST_MAIL_ENABLED === 'true'
          ? await import('@/server/tax-filing-cases/private-file-requests') : undefined;
        const fileRequestPolicy = await privateRequests?.getOrdinaryPrivateFileRequestPolicy(origin);
        const { createPreparationRequestHandler } = await import('@/server/tax-filing-cases/preparation-handler');
        return await createPreparationRequestHandler({ origin, ordinaryPickup, measureProtectedFile: trace?.measureProtectedFile,
          ...(process.env.JAMBO_PREPARATION_QUOTE_DEPLOYMENT ? {
            async preparationQuote(caseId: unknown) {
              const { getOrdinaryPreparationQuotePolicy } = await import('@/server/tax-filing-cases/preparation-quote');
              return getOrdinaryPreparationQuotePolicy(ordinaryPickup, caseId);
            },
          } : {}),
          ...(privateRequests && fileRequestPolicy?.canCreate ? {
            requestFiles: (headers, input) => privateRequests.requestPrivateCaseFiles(headers, input, fileRequestPolicy),
          } : {}),
          async readRequestedAttachments(transaction, scope) {
            const requests = privateRequests ?? await import('@/server/tax-filing-cases/private-file-requests');
            const policy = fileRequestPolicy ?? await requests.getOrdinaryPrivateFileRequestPolicy(origin);
            return policy ? requests.readRequestedAttachmentsInTransaction(transaction, scope, policy) : null;
          },
          getOrdinaryPreviewStorage: async () => {
            const { getOrdinaryIntakePreviewStorage } = await import('@/server/tax-filing-cases/intake-document-runtime');
            return getOrdinaryIntakePreviewStorage(origin);
          },
        })(admitted);
      }
      const { getIntakeDocumentRuntime } = await import('@/server/tax-filing-cases/intake-document-runtime');
      const intake = await getIntakeDocumentRuntime();
      if (!pilot && !intake?.documentSafety) return closeWorkspaceRequest();
      const replacementNotice = process.env.JAMBO_LOCAL_REPLACEMENT_NOTICE_CAPTURE_CASE_ID
        ? (await import('@/server/tax-filing-cases/replacement-notices')).localReplacementNoticeCapture(
          intake?.configuration, origin, getLocalAuthenticationOrigin()) : undefined;
      const { configuredCaliforniaPrimaryW2CaseId, configuredJointPrimaryW2, configuredOriginalDocumentExportCaseId, createPreparationRequestHandler } =
        await import('@/server/tax-filing-cases/preparation-handler');
      const localOrigin = getLocalAuthenticationOrigin();
      const secondPracticeCaseId = intake?.configuration.secondPractice?.caseId;
      const jointPrimaryW2 = process.env.JAMBO_LOCAL_JOINT_PREPARATION_W2
        ? configuredJointPrimaryW2(origin, localOrigin, secondPracticeCaseId) : undefined;
      const californiaPrimaryW2CaseId = configuredCaliforniaPrimaryW2CaseId(origin, localOrigin, secondPracticeCaseId);
      const originalDocumentExportCaseId = configuredOriginalDocumentExportCaseId(origin, localOrigin, intake?.configuration.caseIds);
      const privateRequests = process.env.JAMBO_LOCAL_PRIVATE_FILE_REQUEST_CASE_ID && intake?.documentSafety
        ? await import('@/server/tax-filing-cases/private-file-requests') : undefined;
      const fileRequestCaseId = privateRequests?.configuredPrivateFileRequestCaseId(origin, localOrigin, intake?.configuration.caseIds ?? []);
      const documentRequestNotice = fileRequestCaseId
        ? privateRequests?.localDocumentRequestNoticeCapture(intake?.configuration, fileRequestCaseId, origin, localOrigin) : undefined;
      const noticeCaseId = process.env.JAMBO_LOCAL_PREPARATION_NOTICE_CASE_ID;
      const noticeIssuesEnabled = process.env.NODE_ENV === 'development' && localOrigin === origin && noticeCaseId
        && intake?.documentSafety && intake.configuration.caseIds.includes(noticeCaseId);
      return await createPreparationRequestHandler({ origin, replacementNotice, jointPrimaryW2, californiaPrimaryW2CaseId, originalDocumentExportCaseId,
        ...(fileRequestCaseId && privateRequests ? {
          readRequestedAttachments: (transaction, scope) => scope.taxFilingCaseId === fileRequestCaseId
            ? privateRequests.readRequestedAttachmentsInTransaction(transaction, scope) : Promise.resolve(null),
          requestFiles: (headers, input) => privateRequests.requestPrivateCaseFiles(headers, input, fileRequestCaseId, documentRequestNotice),
        } : {}),
        ...(noticeIssuesEnabled ? { readNoticeIssues: async (headers, input) => {
          const [{ readPreparationNoticeIssues }, { reviewedReturnStaffReadGrantPredicate }] = await Promise.all([
            import('@/server/tax-filing-cases/preparation-notice-issues'), import('@/server/tax-filing-cases/reviewed-return'),
          ]);
          return readPreparationNoticeIssues(headers, input, { taxFilingCaseId: noticeCaseId,
            reviewedReturnStaffRead: reviewedReturnStaffReadGrantPredicate,
            ...(pilot && process.env.JAMBO_LOCAL_PRACTICE_FILING_ENABLED === 'true' ? { filingPracticeEnabled: true } : {}) });
        } } : {}),
        measureProtectedFile: trace?.measureProtectedFile,
        getIntakeRuntime: async () => intake, operationScope: pilot ? 'preparation' : 'facts-only' })(admitted);
    };
    return await (trace ? trace.traceAuthRequest('staff_preparation', respond, { enteredAt }) : respond());
  } catch {
    return Response.json({ code: 'WORKSPACE_UNAVAILABLE' }, { status: 503, headers: {
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      Vary: 'Cookie, Origin, Sec-Fetch-Site',
    } });
  }
}

export const GET = closeWorkspaceRequest;
export const HEAD = closeWorkspaceRequest;
export const OPTIONS = closeWorkspaceRequest;
export const PUT = closeWorkspaceRequest;
export const PATCH = closeWorkspaceRequest;
export const DELETE = closeWorkspaceRequest;
