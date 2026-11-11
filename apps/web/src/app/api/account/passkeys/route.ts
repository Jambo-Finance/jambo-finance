import { validateResourceRequest } from '@/configuration/authentication-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function closed(): Response {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}

async function handleRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.pathname !== '/api/account/passkeys' || url.hash) return closed();
  try {
    const admitted = validateResourceRequest(request);
    if (!admitted) return closed();
    // Private Auth/database modules load only after configured-origin admission.
    const { handlePasskeyManagementRequest } = await import('@/server/authentication/passkey-management-handler');
    return await handlePasskeyManagementRequest(admitted, { origin: new URL(admitted.url).origin });
  } catch {
    return Response.json({ code: 'PASSKEY_MANAGEMENT_UNAVAILABLE' }, { status: 503, headers: {
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Cookie, Origin, Sec-Fetch-Site',
    } });
  }
}

export { handleRequest as GET };
export { closed as POST, closed as HEAD, closed as OPTIONS, closed as PUT, closed as PATCH, closed as DELETE };
