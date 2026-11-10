import type { AccountSessionSnapshot } from '../staff-session/controller';

export type SessionRedirectReason = 'session-ended' | 'sign-in-required';

/** Only current server-confirmed termination selects automatic navigation. */
export function sessionRedirectReason(
  snapshot: AccountSessionSnapshot,
  hadAuthenticatedSession: boolean,
): SessionRedirectReason | null {
  if (snapshot.phase === 'locked' && snapshot.status?.state === 'locked'
    && snapshot.status.reason === 'SESSION_IDLE_EXPIRED') return 'session-ended';
  if (snapshot.phase !== 'reauthenticate') return null;
  if (snapshot.status?.state === 'reauthentication-required'
    && snapshot.status.reason === 'SESSION_ABSOLUTE_EXPIRED') return 'session-ended';
  if (snapshot.sessionRequired) return hadAuthenticatedSession ? 'session-ended' : 'sign-in-required';
  return null;
}
