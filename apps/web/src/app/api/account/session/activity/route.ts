import { validateResourceRequest } from '@/configuration/authentication-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function closeRequest(): Response {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}

async function handleRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== 'POST' || url.pathname !== '/api/account/session/activity' || url.search || url.hash) return closeRequest();
  try {
    const admitted = validateResourceRequest(request);
    if (!admitted) return closeRequest();
    // Configuration admission runs before any private Auth/database import.
    const { handleAccountRequest } = await import('@/server/authentication/account-handler');
    return await handleAccountRequest(admitted, { origin: new URL(admitted.url).origin });
  } catch {
    return Response.json({ code: 'SESSION_POLICY_UNAVAILABLE' }, { status: 503, headers: {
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
