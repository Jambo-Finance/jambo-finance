import { clientCaseConversationPath, clientCaseIntakePath, clientIntakePath, legacyClientIntakePath,
  readClientCasePath, type ClientCasePath } from '../tax-filing-cases/client-routes';
import { isUuidV4 } from '../../lib/route-identifiers';

export const defaultAuthenticationContinuation = '/dashboard';
const authenticationDestinations = [
  defaultAuthenticationContinuation, clientIntakePath, '/account', '/account/support', '/staff', '/staff/account', '/staff/work',
  '/staff/administration/members', '/staff/administration/invitations', '/staff/administration/case-email',
  '/staff/administration/removal-requests', '/staff/work/conversations', '/staff/work/general-support', '/staff/work/preparation',
  '/staff/work/intake',
] as const;

export type AuthenticationContinuation = typeof authenticationDestinations[number]
  | `/staff/work/conversations/${string}` | `/staff/work/general-support/${string}` | `/account/support/${string}`
  | `/staff/work/intake/${string}`
  | `/staff/work/intake/${string}/spouse-permission`
  | ClientCasePath;

/** Accept only implemented protected pages, with no query, fragment or URL decoding. */
export function authenticationContinuationForPathname(pathname: string): AuthenticationContinuation | null {
  if (pathname === legacyClientIntakePath) return clientIntakePath;
  const destination = authenticationDestinations.find(value => value === pathname);
  if (destination) return destination;
  // This destination selects a client screen, never case participation. Require
  // the complete selected path as well as the exact identifier shape.
  const clientCase = readClientCasePath(pathname);
  if (clientCase) return clientCase.page === 'intake'
    ? clientCaseIntakePath(clientCase.caseId) : clientCaseConversationPath(clientCase.caseId);
  const intake = /^\/staff\/work\/intake\/([^/]+)$/.exec(pathname);
  if (intake?.[0] === pathname && isUuidV4(intake[1])) return pathname as AuthenticationContinuation;
  const spousePermission = /^\/staff\/work\/intake\/([^/]+)\/spouse-permission$/.exec(pathname);
  if (spousePermission?.[0] === pathname && isUuidV4(spousePermission[1])) return pathname as AuthenticationContinuation;
  return /^\/(?:staff\/work\/(?:conversations|general-support)|account\/support)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pathname)
    ? pathname as AuthenticationContinuation : null;
}

/** Only the Staff saved-submission view carries a selected record through sign-in. */
export function authenticationContinuationForLocation(
  pathname: string,
  parameters: Pick<URLSearchParams, 'getAll' | 'keys'>,
): AuthenticationContinuation | null {
  const destination = authenticationContinuationForPathname(pathname);
  if (!destination || !/^\/staff\/work\/intake\/[^/]+$/.test(pathname)) return destination;
  if ([...parameters.keys()].some(key => key !== 'submissionId')) return null;
  const values = parameters.getAll('submissionId');
  if (values.length === 0) return destination;
  return values.length === 1 && isUuidV4(values[0])
    ? `${destination}?submissionId=${values[0]}` as AuthenticationContinuation : null;
}

/** A continuation selects a destination only; that page still authorizes its own access. */
export function readAuthenticationContinuation(
  parameters: Pick<URLSearchParams, 'getAll'>,
): AuthenticationContinuation | null {
  const values = parameters.getAll('next');
  if (values.length !== 1) return null;
  const destination = authenticationContinuationForPathname(values[0]);
  if (destination) return destination;
  // Match the canonical form without decoding or carrying any other query/hash.
  const submission = /^(\/staff\/work\/intake\/([^/?#]+))\?submissionId=([^/?&#]+)$/.exec(values[0]);
  return submission?.[0] === values[0] && isUuidV4(submission[2]) && isUuidV4(submission[3])
    ? values[0] as AuthenticationContinuation : null;
}

export function hasSessionEndNotice(parameters: Pick<URLSearchParams, 'getAll'>): boolean {
  const values = parameters.getAll('notice');
  return values.length === 1 && values[0] === 'session-ended';
}

export function hasClientRecovery(parameters: Pick<URLSearchParams, 'getAll'>): boolean {
  const values = parameters.getAll('resume');
  return values.length === 1 && values[0] === '1';
}

/** An implicit settings landing is not a work destination. */
export function sessionRecoveryContinuation(pathname: AuthenticationContinuation): AuthenticationContinuation {
  return pathname === '/account' ? defaultAuthenticationContinuation : pathname;
}

/** The recovery flag carries no path, account or draft identifiers. */
export function withClientRecovery(path: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}resume=1`;
}

/** Build from a known Auth path, never from the current URL's token/query values. */
export function withAuthenticationContinuation(
  path: string,
  continuation: AuthenticationContinuation | null,
): string {
  if (!continuation) return path;
  return `${path}${path.includes('?') ? '&' : '?'}next=${encodeURIComponent(continuation)}`;
}
