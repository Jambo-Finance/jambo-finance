import 'server-only';

import { validateResourceRequest } from '@/configuration/authentication-access';

export function closeStaffSessionRequest(): Response {
  return new Response(null, {
    status: 404,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}

/** Selected session controls only; the existing facade owns staff and session checks. */
export async function handleStaffSessionRequest(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  const method = pathname === '/api/session-policy/status' ? 'GET'
    : pathname === '/api/session-policy/activity' || pathname === '/api/session-policy/lock' ? 'POST'
      : undefined;
  if (!method || request.method !== method) return closeStaffSessionRequest();

  try {
    const admittedRequest = validateResourceRequest(request);
    if (!admittedRequest) return closeStaffSessionRequest();

    // Keep database/Auth modules outside rejected requests and the static route import.
    const [{ createStaffSessionRequestHandler }, { assertCurrentSupportStaff }] = await Promise.all([
      import('./http-handler'),
      import('./support-eligibility'),
    ]);
    const handle = createStaffSessionRequestHandler({
      origin: new URL(admittedRequest.url).origin,
      assertStaff: assertCurrentSupportStaff,
    });
    return await handle(admittedRequest);
  } catch {
    // Module initialization can fail before the facade's own safe-error boundary.
    return Response.json({ code: 'SESSION_POLICY_UNAVAILABLE' }, {
      status: 503,
      headers: {
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        Vary: 'Cookie, Origin, Sec-Fetch-Site',
      },
    });
  }
}
