import { validateResourceRequest } from '@/configuration/authentication-access';
import { closeCaseRequest } from '@/server/tax-filing-cases/route-handler';
import { isLocalPreparationPilotEnabled } from '@/server/tax-filing-cases/preparation-pilot';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handleRequest(request: Request): Promise<Response> {
  const enteredAt = performance.now();
  const url = new URL(request.url);
  const pilot = isLocalPreparationPilotEnabled();
  if ((!pilot && !process.env.JAMBO_LOCAL_REVIEWED_RETURN_CAPTURE_CASE_ID && !process.env.JAMBO_REVIEWED_RETURN_DEPLOYMENT)
    || url.pathname !== '/api/tax-filing-cases/reviewed-return' || url.hash
    || !['GET', 'POST'].includes(request.method) || (request.method === 'POST' && url.search)) return closeCaseRequest();
  const admitted = validateResourceRequest(request);
  if (!admitted) return closeCaseRequest();
  try {
    const trace = request.method === 'GET' && process.env.NODE_ENV === 'development'
      ? await import('@/server/authentication/database-trace') : undefined;
    const respond = async () => {
      const { getReviewedReturnRuntime,
        createReviewedReturnRequestHandler } = await import('@/server/tax-filing-cases/reviewed-return-handler');
      const origin = new URL(admitted.url).origin;
      const configuration = await getReviewedReturnRuntime(origin);
      if (!configuration) return closeCaseRequest();
      return await createReviewedReturnRequestHandler({ ...configuration, origin, measureProtectedFile: trace?.measureProtectedFile })(admitted);
    };
    return await (trace ? trace.traceAuthRequest('approved_return_pdf', respond, { enteredAt }) : respond());
  } catch {
    return Response.json({ code: 'REVIEWED_RETURN_UNAVAILABLE' }, { status: 503, headers: {
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Cookie, Origin, Sec-Fetch-Site',
    } });
  }
}

export { handleRequest as GET, handleRequest as POST };
export { closeCaseRequest as HEAD, closeCaseRequest as OPTIONS, closeCaseRequest as PUT,
  closeCaseRequest as PATCH, closeCaseRequest as DELETE };
