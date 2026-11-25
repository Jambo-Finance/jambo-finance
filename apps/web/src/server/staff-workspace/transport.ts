import 'server-only';

import { validateResourceRequest } from '@/configuration/authentication-access';

export function closeWorkspaceRequest() {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}
function unavailable() {
  return Response.json({ code: 'WORKSPACE_UNAVAILABLE' }, { status: 503, headers: {
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Cookie, Origin, Sec-Fetch-Site',
  } });
}

export async function handleWorkspaceRequest(request: Request): Promise<Response> {
  const timing = process.env.NODE_ENV === 'development' ? { enteredAt: performance.now() } : undefined;
  const url = new URL(request.url);
  if (url.pathname !== '/api/staff-workspace' || request.method !== 'POST' || url.search || url.hash) return closeWorkspaceRequest();
  try {
    const admitted = validateResourceRequest(request);
    if (!admitted) return closeWorkspaceRequest();
    const respond = async () => {
      const { createStaffWorkspaceRequestHandler } = await import('./http-handler');
      const origin = new URL(admitted.url).origin;
      return await createStaffWorkspaceRequestHandler({ origin,
        async deliverInvitation(delivery, locale) {
          const { deliverStaffInvitation } = await import('./invitation-email');
          await deliverStaffInvitation(delivery, locale, origin);
        },
      })(admitted);
    };
    if (process.env.NODE_ENV === 'development') {
      const { traceAuthRequest } = await import('../authentication/database-trace');
      return await traceAuthRequest('staff_workspace', respond, timing);
    }
    return await respond();
  } catch { return unavailable(); }
}

const paths = { status: '/api/staff-workspace/session/status',
  activity: '/api/staff-workspace/session/activity', lock: '/api/staff-workspace/session/lock' } as const;

export async function handleWorkspaceSessionRequest(request: Request): Promise<Response> {
  const timing = process.env.NODE_ENV === 'development' ? { enteredAt: performance.now() } : undefined;
  const url = new URL(request.url), pathname = url.pathname;
  const method = pathname === paths.status ? 'GET' : pathname === paths.activity || pathname === paths.lock ? 'POST' : null;
  if (!method || request.method !== method || url.search || url.hash) return closeWorkspaceRequest();
  try {
    const admitted = validateResourceRequest(request);
    if (!admitted) return closeWorkspaceRequest();
    const respond = async () => {
      const [{ createStaffSessionRequestHandler }, { assertCurrentWorkspaceStaff }] = await Promise.all([
        import('../staff-session/http-handler'), import('./access'),
      ]);
      return await createStaffSessionRequestHandler({ origin: new URL(admitted.url).origin,
        assertStaff: assertCurrentWorkspaceStaff, paths,
      })(admitted);
    };
    if (process.env.NODE_ENV === 'development' && pathname === paths.activity) {
      const { traceAuthRequest } = await import('../authentication/database-trace');
      return await traceAuthRequest('staff_activity', respond, timing);
    }
    return await respond();
  } catch { return unavailable(); }
}
