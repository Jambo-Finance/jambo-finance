import { validateResourceRequest } from '@/configuration/authentication-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function closeRequest(): Response {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}
async function handleRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (!['GET', 'POST'].includes(request.method) || url.pathname !== '/api/account/identity-review' || url.hash) return closeRequest();
  try {
    const admitted = validateResourceRequest(request);
    if (!admitted) return closeRequest();
    const { createIdentityRequestHandler } = await import('@/server/identity-review/handler');
    return await createIdentityRequestHandler({ origin: new URL(admitted.url).origin, audience: 'client',
      async getPracticeServices() {
        const { getLocalReviewedReturnRuntime } = await import('@/server/tax-filing-cases/reviewed-return-handler');
        const local = await getLocalReviewedReturnRuntime();
        if (!local) return;
        const { createPracticeAuthorizationService } = await import('@/server/identity-review/practice-authorization');
        const { createPracticeReviewedReturnReader } = await import('@/server/identity-review/practice-reviewed-return');
        const verification = await import('@/server/identity-review/form-8879-verification');
        return createPracticeAuthorizationService(createPracticeReviewedReturnReader(local.policy), verification.localPracticeVerification());
      } })(admitted);
  } catch {
    return Response.json({ code: 'IDENTITY_UNAVAILABLE' }, { status: 503, headers: {
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Cookie, Origin, Sec-Fetch-Site',
    } });
  }
}
export { handleRequest as GET, handleRequest as POST };
export { closeRequest as HEAD, closeRequest as OPTIONS, closeRequest as PUT, closeRequest as PATCH, closeRequest as DELETE };
