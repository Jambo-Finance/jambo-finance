import { toNextJsHandler } from 'better-auth/next-js';
import { admitAuthenticationRequest } from '@/configuration/authentication-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function closed(): Response {
  return new Response(null, {
    status: 404,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}

async function handleAuthentication(request: Request): Promise<Response> {
  // Check admission before loading the runtime, opening a pool or reading secrets.
  const admittedRequest = admitAuthenticationRequest(request, 'native');
  if (!admittedRequest) return closed();
  const { getAuthentication } =
    await import('@/server/authentication/server');
  const handlers = toNextJsHandler(getAuthentication());
  const response = await (admittedRequest.method === 'GET'
    ? handlers.GET(admittedRequest)
    : handlers.POST(admittedRequest));
  response.headers.set('Cache-Control', 'private, no-store');
  if (new URL(admittedRequest.url).pathname.startsWith('/api/auth/reset-password/')) {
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
