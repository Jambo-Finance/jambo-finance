import 'server-only';

import { validateResourceRequest } from '@/configuration/authentication-access';

const conversationPath = '/api/tax-filing-cases/workspace';
const listPath = '/api/tax-filing-cases/inbox';

export function closeCaseRequest(): Response {
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
}

/** Select only implemented resources, then apply Auth ingress and service policy. */
export async function handleCaseRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== 'POST' || ![conversationPath, listPath].includes(url.pathname)
    || url.search || url.hash) return closeCaseRequest();
  try {
    const admitted = validateResourceRequest(request);
    if (!admitted) return closeCaseRequest();
    const origin = new URL(admitted.url).origin;
    const session = await import('./session-access');
    const lockStaffReadAccess = session.lockTaxFilingCaseStaffReadAccess;
    if (url.pathname === listPath) {
      const { createCaseListRequestHandler } = await import('./list-handler');
      return await createCaseListRequestHandler({ origin, lockStaffReadAccess })(admitted);
    }
    const [{ createCaseConversationRequestHandler }, { assertCurrentSupportStaff }] = await Promise.all([
      import('./conversation-handler'), import('../staff-session/support-eligibility'),
    ]);
    return await createCaseConversationRequestHandler({
      origin, lockStaffReadAccess, assertResourceAccess: assertCurrentSupportStaff,
      recheckResourceAccess: session.recheckTaxFilingCaseSessionAccess,
    })(admitted);
  } catch {
    return Response.json({ code: 'UNAVAILABLE' }, { status: 503, headers: {
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      Vary: 'Cookie, Origin, Sec-Fetch-Site',
    } });
  }
}
