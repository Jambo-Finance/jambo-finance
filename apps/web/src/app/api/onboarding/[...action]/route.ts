import { admitAuthenticationRequest, getAuthenticationOrigin } from '@/configuration/authentication-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function closed(): Response {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}

async function handleOnboarding(request: Request): Promise<Response> {
  const admittedRequest = admitAuthenticationRequest(request, 'onboarding');
  if (!admittedRequest) return closed();
  const origin = getAuthenticationOrigin();
  if (!origin) return closed();
  const { handleAccountSetupRequest } = await import('@/server/authentication/account-setup-handler');
  return handleAccountSetupRequest(admittedRequest, { origin });
}

export { handleOnboarding as GET, handleOnboarding as POST };
export { closed as HEAD, closed as OPTIONS, closed as PUT, closed as PATCH, closed as DELETE };
