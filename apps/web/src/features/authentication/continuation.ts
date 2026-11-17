import { clientCaseConversationPath, clientCaseIntakePath, clientIntakePath, legacyClientIntakePath,
  readClientCasePath, type ClientCasePath } from '../tax-filing-cases/client-routes';

export const defaultAuthenticationContinuation = '/dashboard';
const authenticationDestinations = [
  defaultAuthenticationContinuation, clientIntakePath, '/account', '/account/support', '/staff', '/staff/account',
  '/staff/administration/members', '/staff/administration/invitations',
  '/staff/administration/removal-requests', '/staff/work/conversations', '/staff/work/general-support', '/staff/work/preparation',
] as const;

export type AuthenticationContinuation = typeof authenticationDestinations[number]
  | `/staff/work/conversations/${string}` | `/staff/work/general-support/${string}` | `/account/support/${string}`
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
  return /^\/(?:staff\/work\/(?:conversations|general-support)|account\/support)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pathname)
    ? pathname as AuthenticationContinuation : null;
}

/** A continuation selects a destination only; that page still authorizes its own access. */
export function readAuthenticationContinuation(
  parameters: Pick<URLSearchParams, 'getAll'>,
): AuthenticationContinuation | null {
  const values = parameters.getAll('next');
  if (values.length !== 1) return null;
  return authenticationContinuationForPathname(values[0]);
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
