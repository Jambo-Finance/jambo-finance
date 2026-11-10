import type { SessionPolicyStatus } from './session-policy-contract';

/** Own-account presentation only; this is neither a role nor an identity decision. */
export type AccountProfile = Readonly<{
  viewer: Readonly<{ userId: string; sessionId: string }>;
  account: Readonly<{ id: string; name: string; email: string; emailVerified: true }>;
  security: Readonly<{
    authenticator: 'verified';
    recoveryCodesSaved: true;
    hasPasskey: boolean;
  }>;
  // policy describes timing only, including retained revoked/suspended staff;
  // it grants no Staff Workspace admission, role or navigation permission.
  session: SessionPolicyStatus;
}>;
