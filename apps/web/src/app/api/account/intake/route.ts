import { getLocalAuthenticationOrigin, validateResourceRequest } from '@/configuration/authentication-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function closeRequest(): Response {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}

async function createIntakeResponse(admitted: Request): Promise<Response> {
  const { createIntakeRequestHandler } = await import('@/server/tax-filing-cases/intake-handler');
  const fallbackGuided = process.env.JAMBO_GUIDED_INTAKE_QUESTIONS_ENABLED === 'true'
    ? (await import('@/server/tax-filing-cases/intake-guided')).createQuestionsOnlyGuidedIntakeAdapter(process.env) : undefined;
  const mockRuntime = process.env.JAMBO_INTAKE_MOCK_ENABLED === 'true' || process.env.JAMBO_INTAKE_MOCK_CASE_IDS !== undefined
    ? await import('@/server/tax-filing-cases/intake-mock-runtime') : undefined;
  const mock = process.env.JAMBO_INTAKE_MOCK_ENABLED === 'true'
    ? await mockRuntime?.getIntakeMockRuntime() : undefined;
  const guided = mock?.guided ?? fallbackGuided;
  const origin = new URL(admitted.url).origin;
  const spouseCaseIds = process.env.NODE_ENV === 'development' && process.env.JAMBO_INTAKE_SPOUSE_INVITATIONS_ENABLED === 'true'
    && mock && getLocalAuthenticationOrigin() === origin
    ? (await import('@/server/tax-filing-cases/intake-spouse-configuration'))
      .configuredSpouseIntakeCaseIds(process.env, mock.configuration.caseIds) : [];
  return await createIntakeRequestHandler({ origin, ...(guided ? { guided } : {}),
    ...(spouseCaseIds.length ? { spouseInvitations: { caseIds: spouseCaseIds } } : {}),
    ...(mock ? { mockCaseIds: mock.configuration.caseIds, fallbackGuided }
      : { suspendedGuidedCaseIds: mockRuntime?.getConfiguredIntakeMockCaseIds() }) })(admitted);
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
