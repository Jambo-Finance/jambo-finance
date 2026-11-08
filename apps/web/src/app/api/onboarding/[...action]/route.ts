import { admitLocalAuthenticationRequest, getLocalAuthenticationOrigin } from '@/configuration/local-authentication';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function closed(): Response {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}

async function handleOnboarding(request: Request): Promise<Response> {
  const admittedRequest = admitLocalAuthenticationRequest(request, 'onboarding');
  if (!admittedRequest) return closed();
  const origin = getLocalAuthenticationOrigin();
  if (!origin) return closed();
  const { handleOnboardingRequest } = await import('@/server-adapters/authentication/onboarding-http');
  return handleOnboardingRequest(admittedRequest, { origin });
}

export { handleOnboarding as GET, handleOnboarding as POST };
export { closed as HEAD, closed as OPTIONS, closed as PUT, closed as PATCH, closed as DELETE };
