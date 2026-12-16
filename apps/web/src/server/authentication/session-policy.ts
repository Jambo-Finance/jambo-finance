// Cookie lifetime follows Better Auth's expiresIn. Reference retention is a
// separate cleanup policy and never grants another period of access.
export const sessionLifetimeSeconds = 8 * 60 * 60;
export const sessionReferenceRetryWindowSeconds = 5 * 60;

// Server-selected idle policy. Request bodies never choose their own audience,
// deadlines or factor freshness.
export const staffIdleSeconds = 15 * 60;
export const staffWarningSeconds = 2 * 60;
// Current founders/Workspace Admins retain the thirty-minute idle limit.
export const adminIdleSeconds = 30 * 60;
export const adminWarningSeconds = 2 * 60;
export const founderExportFreshnessSeconds = 15 * 60;
// Independently selected credential-add policy; no document/export authority.
export const passkeyEnrollmentFreshnessSeconds = 5 * 60;
export const recoveryCodeRegenerationFreshnessSeconds = 5 * 60;
// Client warning at twenty-eight minutes, lock at thirty, same eight-hour absolute.
export const clientIdleSeconds = 30 * 60;
export const clientWarningSeconds = 2 * 60;
import type { SessionPolicyStatus } from '../../features/authentication/session-policy-contract';


/** Shared by status/resource inspection and the atomic activity SQL predicate. */
export function sessionTiming(policy: SessionPolicyStatus['policy']) {
  if (policy === 'admin') return { idleSeconds: adminIdleSeconds, warningSeconds: adminWarningSeconds };
  if (policy === 'staff') return { idleSeconds: staffIdleSeconds, warningSeconds: staffWarningSeconds };
  return { idleSeconds: clientIdleSeconds, warningSeconds: clientWarningSeconds };
}
