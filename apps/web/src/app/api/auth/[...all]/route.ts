import { toNextJsHandler } from 'better-auth/next-js';
import { admitAuthenticationRequest } from '@/configuration/authentication-access';
import { readCustomerRegistrationPolicy } from '@/configuration/customer-release';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function closed(): Response {
  return new Response(null, {
    status: 404,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}

async function loadAuthenticationHandlers() {
  const { getAuthentication } = await import('@/server/authentication/server');
  const authentication = getAuthentication();
  // Better Auth initializes its context asynchronously, before native request work.
  await authentication.$context;
  return toNextJsHandler(authentication);
}

async function handleAuthentication(request: Request): Promise<Response> {
  // Check admission before loading the runtime, opening a pool or reading secrets.
  const admittedRequest = admitAuthenticationRequest(request, 'native');
  if (!admittedRequest) return closed();
  const pathname = new URL(admittedRequest.url).pathname;
  if (admittedRequest.method === 'POST' && pathname === '/api/auth/sign-up/email') {
    const registration = readCustomerRegistrationPolicy();
    if (registration.state === 'blocked') {
      return Response.json({ code: registration.code }, { status: 503, headers: { 'Cache-Control': 'private, no-store' } });
    }
  }
  const handlers = await loadAuthenticationHandlers().catch(() => undefined);
  const response = handlers
    ? await handlers[admittedRequest.method === 'GET' ? 'GET' : 'POST'](admittedRequest)
    : Response.json({ code: 'AUTHENTICATION_UNAVAILABLE' }, { status: 503 });
  response.headers.set('Cache-Control', 'private, no-store');
  if (pathname.startsWith('/api/auth/reset-password/')) {
    response.headers.set('Referrer-Policy', 'no-referrer');
  }
  return response;
}

export { handleAuthentication as GET, handleAuthentication as POST };
// Avoid Next's automatic HEAD/OPTIONS behavior implying an open Auth endpoint.
export {
  closed as HEAD,
  closed as OPTIONS,
  closed as PUT,
  closed as PATCH,
  closed as DELETE,
};
