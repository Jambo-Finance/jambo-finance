import 'server-only';

import { validateResourceRequest } from '@/configuration/authentication-access';

export function closeGuestRequest() {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}
export async function handleGuestRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== '/api/general-support/guest' || request.method !== 'POST' || url.search || url.hash) return closeGuestRequest();
  try {
    const admitted = validateResourceRequest(request);
    if (!admitted) return closeGuestRequest();
    const [{ createGuestRequestHandler }, { createGuestRuntime }] = await Promise.all([import('./guest-handler'), import('./guest-runtime')]);
    return await createGuestRequestHandler({ origin: new URL(admitted.url).origin, services: await createGuestRuntime() })(admitted);
  } catch {
    return Response.json({ code: 'GENERAL_GUEST_UNAVAILABLE' }, { status: 503, headers: {
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Cookie, Origin, Sec-Fetch-Site',
    } });
  }
}
