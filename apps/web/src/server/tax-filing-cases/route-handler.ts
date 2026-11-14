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
    const [{ assertCurrentSupportStaff }, { recheckTaxFilingCaseSessionAccess, lockTaxFilingCaseStaffReadAccess }] = await Promise.all([
      import('../staff-session/support-eligibility'), import('./session-access'),
    ]);
    const options = {
      origin: new URL(admitted.url).origin,
      assertResourceAccess: assertCurrentSupportStaff,
      recheckResourceAccess: recheckTaxFilingCaseSessionAccess,
    };
    const handle = url.pathname === conversationPath
      ? (await import('./conversation-handler')).createCaseConversationRequestHandler({ ...options, lockStaffReadAccess: lockTaxFilingCaseStaffReadAccess })
      : (await import('./list-handler')).createCaseListRequestHandler(options);
    return await handle(admitted);
  } catch {
    return Response.json({ code: 'UNAVAILABLE' }, { status: 503, headers: {
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      Vary: 'Cookie, Origin, Sec-Fetch-Site',
    } });
  }
}
