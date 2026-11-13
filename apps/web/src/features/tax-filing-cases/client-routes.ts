import { isUuidV4 } from '../../lib/route-identifiers';

export const clientIntakePath = '/dashboard/intake';
export const legacyClientIntakePath = '/account/intake';

type ClientCasePage = 'intake' | 'conversation';
type ClientCaseRoute = { caseId: string; page: ClientCasePage };
export type ClientCasePath = `/dashboard/tax-filing-cases/${string}/${ClientCasePage}`;

export function clientCaseIntakePath(caseId: string): `/dashboard/tax-filing-cases/${string}/intake` {
  return `/dashboard/tax-filing-cases/${caseId.toLowerCase()}/intake`;
}

export function clientCaseConversationPath(caseId: string): `/dashboard/tax-filing-cases/${string}/conversation` {
  return `/dashboard/tax-filing-cases/${caseId.toLowerCase()}/conversation`;
}

/** Match the page shape before validating its identifier. Proxy uses it to reject malformed records. */
export function readClientCaseRouteSegments(pathname: string): ClientCaseRoute | null {
  const current = /^\/dashboard\/tax-filing-cases\/([^/]+)\/(intake|conversation)$/.exec(pathname);
  if (current?.[0] === pathname) return { caseId: current[1], page: current[2] === 'intake' ? 'intake' : 'conversation' };
  const legacy = /^\/account\/tax-filing-cases\/([^/]+)\/conversation$/.exec(pathname);
  return legacy?.[0] === pathname ? { caseId: legacy[1], page: 'conversation' } : null;
}

export function readClientCasePath(pathname: string): ClientCaseRoute | null {
  const route = readClientCaseRouteSegments(pathname);
  return route && isUuidV4(route.caseId) ? { caseId: route.caseId.toLowerCase(), page: route.page } : null;
}

export function readClientIntakePath(pathname: string): { caseId: string | null } | null {
  if (pathname === clientIntakePath || pathname === legacyClientIntakePath) return { caseId: null };
  const route = readClientCasePath(pathname);
  return route?.page === 'intake' ? { caseId: route.caseId } : null;
}
