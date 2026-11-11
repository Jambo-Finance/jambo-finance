import { validateResourceRequest } from '@/configuration/authentication-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function closed(): Response {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}

async function handleRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (!['PATCH', 'DELETE'].includes(request.method) || !/^\/api\/account\/passkeys\/[A-Za-z0-9_-]{1,512}$/.test(url.pathname)
    || url.search || url.hash) return closed();
  try {
    const admitted = validateResourceRequest(request);
    if (!admitted) return closed();
    const { handlePasskeyManagementRequest } = await import('@/server/authentication/passkey-management-handler');
    return await handlePasskeyManagementRequest(admitted, { origin: new URL(admitted.url).origin });
  } catch {
    return Response.json({ code: 'PASSKEY_MANAGEMENT_UNAVAILABLE' }, { status: 503, headers: {
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Cookie, Origin, Sec-Fetch-Site',
    } });
  }
}

export { handleRequest as PATCH, handleRequest as DELETE };
export { closed as GET, closed as POST, closed as HEAD, closed as OPTIONS, closed as PUT };
