import 'server-only';

import { validateResourceRequest } from '@/configuration/authentication-access';

export function closeGeneralSupportRequest() {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}

export async function handleGeneralSupportRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== '/api/general-support' || request.method !== 'POST' || url.search || url.hash) return closeGeneralSupportRequest();
  try {
    const admitted = validateResourceRequest(request);
    if (!admitted) return closeGeneralSupportRequest();
    const { createGeneralSupportRequestHandler } = await import('./http-handler');
    return await createGeneralSupportRequestHandler({ origin: new URL(admitted.url).origin })(admitted);
  } catch {
    return Response.json({ code: 'GENERAL_SUPPORT_UNAVAILABLE' }, { status: 503, headers: {
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Cookie, Origin, Sec-Fetch-Site',
    } });
  }
}
