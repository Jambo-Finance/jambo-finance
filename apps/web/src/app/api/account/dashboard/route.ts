import { validateResourceRequest } from '@/configuration/authentication-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function closeRequest(): Response {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}

async function handleRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.pathname !== '/api/account/dashboard' || url.search || url.hash) return closeRequest();
  try {
    const admitted = validateResourceRequest(request);
    if (!admitted) return closeRequest();
    const { handleDashboardRequest } = await import('@/server/authentication/dashboard-handler');
    return await handleDashboardRequest(admitted, { origin: new URL(admitted.url).origin });
  } catch {
    return Response.json({ code: 'ACCOUNT_UNAVAILABLE' }, { status: 503, headers: {
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      Vary: 'Cookie, Origin, Sec-Fetch-Site',
    } });
  }
}

export { handleRequest as GET };
export {
  closeRequest as POST,
  closeRequest as HEAD,
  closeRequest as OPTIONS,
  closeRequest as PUT,
  closeRequest as PATCH,
  closeRequest as DELETE,
};
