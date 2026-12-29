import { getLocalAuthenticationOrigin, validateResourceRequest } from '@/configuration/authentication-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function closeRequest(): Response {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}

async function createIntakeResponse(admitted: Request): Promise<Response> {
  if (process.env.JAMBO_DEVELOPMENT_UPLOAD_TARGET !== undefined
    && (process.env.JAMBO_INTAKE_MOCK_ENABLED === 'true' || process.env.JAMBO_INTAKE_MOCK_CASE_IDS !== undefined
      || process.env.JAMBO_LOCAL_JOINT_W2_REPLACEMENT !== undefined)) return closeRequest();
  const { createIntakeRequestHandler } = await import('@/server/tax-filing-cases/intake-handler');
  const fallbackGuided = process.env.JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED === 'true'
    ? (await import('@/server/tax-filing-cases/intake-guided')).createQuestionsOnlyGuidedIntakeAdapter(process.env) : undefined;
  const mockRuntime = process.env.JAMBO_INTAKE_MOCK_ENABLED === 'true' || process.env.JAMBO_INTAKE_MOCK_CASE_IDS !== undefined
    ? await import('@/server/tax-filing-cases/intake-mock-runtime') : undefined;
  const mock = process.env.JAMBO_INTAKE_MOCK_ENABLED === 'true'
    ? await (await import('@/server/tax-filing-cases/intake-document-runtime')).getIntakeDocumentRuntime() : undefined;
  const guided = mock?.guided ?? fallbackGuided;
  const origin = new URL(admitted.url).origin;
  const ordinary = process.env.JAMBO_ORDINARY_INTAKE_RELEASE_APPROVAL_ID !== undefined
    ? await import('@/server/tax-filing-cases/ordinary-intake-review-runtime') : undefined;
  const ordinaryReview = await ordinary?.getOrdinaryIntakeReviewRuntime(origin);
  const rehearsalCaseId = process.env.JAMBO_INTAKE_REHEARSAL_CASE_ID;
  const localRehearsal = mock && rehearsalCaseId && getLocalAuthenticationOrigin() === origin
    && mock.configuration.caseIds.includes(rehearsalCaseId)
    ? { taxFilingCaseId: rehearsalCaseId, guided: mock.guided } : undefined;
  const hostedSpouse = process.env.JAMBO_DEVELOPMENT_UPLOAD_TARGET !== undefined
    ? (await import('@/configuration/customer-release')).readHostedSpouseTarget(origin) : undefined;
  const spouseCaseIds = hostedSpouse ? [hostedSpouse.taxFilingCaseId] : process.env.NODE_ENV === 'development' && process.env.JAMBO_INTAKE_SPOUSE_INVITATIONS_ENABLED === 'true'
    && mock && getLocalAuthenticationOrigin() === origin
    ? (await import('@/server/tax-filing-cases/intake-spouse-configuration'))
      .configuredSpouseIntakeCaseIds(process.env, mock.configuration.caseIds) : [];
  const householdCaseId = process.env.JAMBO_LOCAL_HOUSEHOLD_CONFIRMATION_CASE_ID;
  const householdConfirmationCaseIds = process.env.NODE_ENV === 'development' && householdCaseId
    && getLocalAuthenticationOrigin() === origin && mock?.configuration.caseIds.includes(householdCaseId)
    ? [householdCaseId] : undefined;
  return await createIntakeRequestHandler({ origin, ...(guided ? { guided } : {}),
    ...(ordinaryReview ? { forOwnReview: ordinaryReview.forOwnReview, readOwnJointReadiness: ordinaryReview.readOwnJointReadiness } : {}),
    ...(process.env.JAMBO_LOCAL_JOINT_W2_REPLACEMENT !== undefined ? {
      async resolveJointReplacement(caseId: string, signal: AbortSignal) {
        const { getLocalJointReplacementRuntime } = await import('@/server/tax-filing-cases/intake-document-runtime');
        signal.throwIfAborted();
        return getLocalJointReplacementRuntime(origin, caseId);
      },
    } : {}),
    ...(ordinary && ordinaryReview && process.env.JAMBO_PREPARATION_QUOTE_DEPLOYMENT ? {
      async preparationQuote(caseId: unknown) {
        const pickup = await ordinary.getOrdinaryPreparationPickupPolicy(origin);
        if (!pickup) return;
        const { getOrdinaryPreparationQuotePolicy } = await import('@/server/tax-filing-cases/preparation-quote');
        return getOrdinaryPreparationQuotePolicy(pickup, caseId);
      },
    } : {}),
    ...(process.env.JAMBO_INTAKE_DOCUMENT_DEPLOYMENT ? {
      async readCheckedDocumentsViewer(headers: Headers, caseId: string, signal: AbortSignal) {
        const { getOrdinaryIntakeDocumentRuntime } = await import('@/server/tax-filing-cases/intake-document-runtime');
        const runtime = await getOrdinaryIntakeDocumentRuntime(origin, caseId);
        return (await runtime?.forOwnDraft(headers, caseId, signal))?.viewerUserId;
      },
    } : {}),
    ...(householdConfirmationCaseIds ? { householdConfirmationCaseIds } : {}),
    ...(spouseCaseIds.length ? { spouseInvitations: { caseIds: spouseCaseIds, developmentDraft: hostedSpouse } } : {}),
    ...(mock ? { mockCaseIds: mock.configuration.caseIds, fallbackGuided, localRehearsal,
      replacementReceipts: mock.configuration.replacementReceipts }
      : { suspendedGuidedCaseIds: hostedSpouse ? [hostedSpouse.taxFilingCaseId] : mockRuntime?.getConfiguredIntakeMockCaseIds() }) })(admitted);
}

async function handleRequest(request: Request): Promise<Response> {
  const timing = process.env.NODE_ENV === 'development' ? { enteredAt: performance.now() } : undefined;
  const url = new URL(request.url);
  if (request.method !== 'POST' || url.pathname !== '/api/account/intake' || url.search || url.hash) return closeRequest();
  try {
    const admitted = validateResourceRequest(request);
    if (!admitted) return closeRequest();
    if (process.env.NODE_ENV === 'development') {
      const { traceAuthRequest } = await import('@/server/authentication/database-trace');
      return await traceAuthRequest('intake', () => createIntakeResponse(admitted), timing);
    }
    return await createIntakeResponse(admitted);
  } catch {
    return Response.json({ code: 'INTAKE_UNAVAILABLE' }, { status: 503, headers: {
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      Vary: 'Cookie, Origin, Sec-Fetch-Site',
    } });
  }
}

export { handleRequest as POST };
export {
  closeRequest as GET,
  closeRequest as HEAD,
  closeRequest as OPTIONS,
  closeRequest as PUT,
  closeRequest as PATCH,
  closeRequest as DELETE,
};
