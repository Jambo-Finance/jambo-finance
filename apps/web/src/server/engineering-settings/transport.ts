import 'server-only';

import { validateResourceRequest } from '@/configuration/authentication-access';

const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
  Vary: 'Cookie, Origin, Sec-Fetch-Site' };

export function closeEngineeringSettingsRequest(): Response {
  return new Response(null, { status: 404, headers });
}

export async function handleEngineeringSettingsRequest(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (url.pathname !== '/api/staff-workspace/engineering-settings' || request.method !== 'POST'
      || url.search || url.hash) return closeEngineeringSettingsRequest();
    const admitted = validateResourceRequest(request);
    if (!admitted) return closeEngineeringSettingsRequest();
    const { createEngineeringSettingsRequestHandler } = await import('./http-handler');
    return await createEngineeringSettingsRequestHandler({ origin: new URL(admitted.url).origin })(admitted);
  } catch {
    return Response.json({ code: 'ENGINEERING_SETTINGS_UNAVAILABLE' }, { status: 503, headers });
  }
}
