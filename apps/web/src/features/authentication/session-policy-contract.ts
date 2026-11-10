/** Safe account/session policy facts. Admin names a timing/resume profile only;
 * it grants no workspace, case, identity or signing permission. */
export type SessionPolicyReason =
  | 'SESSION_REQUIRED'
  | 'SESSION_POLICY_REQUIRED'
  | 'SESSION_LOCKED'
  | 'SESSION_IDLE_EXPIRED'
  | 'SESSION_ABSOLUTE_EXPIRED'
  | 'ACCOUNT_SETUP_REQUIRED'
  | 'SESSION_FACTOR_REQUIRED'
  | 'SESSION_FACTOR_CHANGED'
  | 'RECOVERY_SESSION_RESTRICTED'
  | 'STEP_UP_REQUIRED'
  | 'SESSION_POLICY_CHANGED'
  | 'SESSION_POLICY_UNAVAILABLE';

export type SessionPolicyStatus = Readonly<{
  state: 'signed-out' | 'unavailable' | 'setup-required' | 'recovery-restricted'
    | 'reauthentication-required' | 'locked' | 'active' | 'warning';
  policy: 'admin' | 'staff' | 'client';
  reason: SessionPolicyReason | null;
  signInId: string | null;
  revision: string | null;
  serverNow: string | null;
  warningAt: string | null;
  idleExpiresAt: string | null;
  absoluteExpiresAt: string | null;
}>;

export type SessionActivityInput = Readonly<{ signInId: string; revision: string }>;
export type SessionLockInput = Readonly<{ signInId: string }>;
