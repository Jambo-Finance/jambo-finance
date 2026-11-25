import { validateResourceRequest } from '@/configuration/authentication-access';

export async function POST(request: Request) {
  const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Cookie, Origin, Sec-Fetch-Site' };
  try {
    const admitted = validateResourceRequest(request);
    if (!admitted) return new Response(null, { status: 404, headers });
    const { handleStaffDesktopNotification } = await import('@/server/general-support/staff-push-handler');
    return await handleStaffDesktopNotification(admitted);
  } catch {
    return Response.json({ code: 'STAFF_PUSH_UNAVAILABLE' }, { status: 503, headers });
  }
}
