import { toNextJsHandler } from 'better-auth/next-js';
import { isAllowedLocalAuthenticationEndpoint } from '@/configuration/local-authentication';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function closed(): Response {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}

async function handleAuthentication(request: Request): Promise<Response> {
  // Check admission before loading the runtime, opening a pool or reading secrets.
  if (!isAllowedLocalAuthenticationEndpoint(request)) return closed();
  const { getAuthentication } = await import('@/server-adapters/authentication/server');
  const handlers = toNextJsHandler(getAuthentication());
  const response = await (request.method === 'GET' ? handlers.GET(request) : handlers.POST(request));
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

export { handleAuthentication as GET, handleAuthentication as POST };
// Avoid Next's automatic HEAD/OPTIONS behavior implying an open Auth endpoint.
export { closed as HEAD, closed as OPTIONS, closed as PUT, closed as PATCH, closed as DELETE };
