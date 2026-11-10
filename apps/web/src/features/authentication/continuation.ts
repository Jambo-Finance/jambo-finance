const authenticationDestinations = [
  '/account', '/account/intake', '/account/support', '/staff', '/staff/account',
  '/staff/administration/members', '/staff/administration/invitations',
  '/staff/administration/removal-requests', '/staff/work/conversations', '/staff/work/general-support',
] as const;

export type AuthenticationContinuation = typeof authenticationDestinations[number]
  | `/staff/work/conversations/${string}` | `/staff/work/general-support/${string}` | `/account/support/${string}`;

/** Accept only implemented protected pages, with no query, fragment or URL decoding. */
export function authenticationContinuationForPathname(pathname: string): AuthenticationContinuation | null {
  const destination = authenticationDestinations.find(value => value === pathname);
  if (destination) return destination;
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

/** Build from a known Auth path, never from the current URL's token/query values. */
export function withAuthenticationContinuation(
  path: string,
  continuation: AuthenticationContinuation | null,
): string {
  if (!continuation) return path;
  return `${path}${path.includes('?') ? '&' : '?'}next=${encodeURIComponent(continuation)}`;
}
