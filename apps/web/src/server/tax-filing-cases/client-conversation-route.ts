import 'server-only';

import { validateResourceRequest } from '@/configuration/authentication-access';

export function closeClientCaseConversationRequest(): Response {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}

/** Apply the same configured local/tunnel/deployed ingress as Account before
 * importing the protected service. Runtime mode never substitutes for access. */
export async function handleClientCaseConversationRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== 'POST' || url.pathname !== '/api/tax-filing-cases/conversation'
    || url.search || url.hash) return closeClientCaseConversationRequest();
  try {
    const admitted = validateResourceRequest(request);
    if (!admitted) return closeClientCaseConversationRequest();
    const { createClientCaseConversationRequestHandler } = await import('./client-conversation-handler');
    return await createClientCaseConversationRequestHandler({ origin: new URL(admitted.url).origin })(admitted);
  } catch {
    return Response.json({ code: 'UNAVAILABLE' }, { status: 503, headers: {
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      Vary: 'Cookie, Origin, Sec-Fetch-Site',
    } });
  }
}
