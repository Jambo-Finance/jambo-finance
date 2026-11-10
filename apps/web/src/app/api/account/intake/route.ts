import { validateResourceRequest } from '@/configuration/authentication-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function closeRequest(): Response {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}

async function handleRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== 'POST' || url.pathname !== '/api/account/intake' || url.search || url.hash) return closeRequest();
  try {
    const admitted = validateResourceRequest(request);
    if (!admitted) return closeRequest();
    const { createIntakeRequestHandler } = await import('@/server/tax-filing-cases/intake-handler');
    return await createIntakeRequestHandler({ origin: new URL(admitted.url).origin })(admitted);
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
