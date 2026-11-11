// Cookie lifetime follows Better Auth's expiresIn. Reference retention is a
// separate cleanup policy and never grants another period of access.
export const sessionLifetimeSeconds = 8 * 60 * 60;
export const sessionReferenceRetryWindowSeconds = 5 * 60;

// Server-selected staff policy. Request bodies never choose their own audience,
// deadlines or factor freshness. Client policy has a separate integration scope.
export const staffIdleSeconds = 5 * 60;
export const staffWarningSeconds = 60;
// Current founders/Workspace Admins: warn after29min, lock after30min.
export const adminIdleSeconds = 30 * 60;
export const adminWarningSeconds = 60;
export const founderExportFreshnessSeconds = 5 * 60;
// Independently selected credential-add policy; no document/export authority.
export const passkeyEnrollmentFreshnessSeconds = 5 * 60;
export const recoveryCodeRegenerationFreshnessSeconds = 5 * 60;
// Direct owner selection: client warning at14min, lock at15min, same8h absolute.
export const clientIdleSeconds = 15 * 60;
export const clientWarningSeconds = 60;
import type { SessionPolicyStatus } from '../../features/authentication/session-policy-contract';


/** Shared by status/resource inspection and the atomic activity SQL predicate. */
export function sessionTiming(policy: SessionPolicyStatus['policy']) {
  if (policy === 'admin') return { idleSeconds: adminIdleSeconds, warningSeconds: adminWarningSeconds };
  if (policy === 'staff') return { idleSeconds: staffIdleSeconds, warningSeconds: staffWarningSeconds };
  return { idleSeconds: clientIdleSeconds, warningSeconds: clientWarningSeconds };
}
