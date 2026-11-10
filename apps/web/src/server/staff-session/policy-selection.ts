import 'server-only';

import { eq } from 'drizzle-orm';
import { staffAccess } from '../../database/staff-access';
import { workspaceMembership } from '../../database/staff-workspace';
import type { SessionPolicyStatus } from '../../features/authentication/session-policy-contract';
import type { AuthenticationTransaction } from '../authentication/transaction-scope';
import { hasRetainedFounderEvidence } from './founder-evidence';

/** Call while holding this user's lock. Staff eligibility writers acquire user
 * NO KEY UPDATE before staff changes, serializing even an absent-row promotion.
 * Retained staff/membership presence keeps five-minute timing after revocation.
 * Admin timing requires current independent founder or Workspace Admin authority
 * plus controlled provenance; it never grants admission or a resource permission.
 * Current schema0009 and SELECT rights are mandatory; missing setup fails closed. */
export async function selectApplicationSessionPolicy(
  transaction: AuthenticationTransaction,
  userId: string,
): Promise<SessionPolicyStatus['policy']> {
  const [staff] = await transaction.select({ status: staffAccess.status,
    canHandleSupport: staffAccess.canHandleSupport, canManageSupport: staffAccess.canManageSupport }).from(staffAccess)
    .where(eq(staffAccess.userId, userId));
  const [membership] = await transaction.select({ role: workspaceMembership.role, state: workspaceMembership.state }).from(workspaceMembership)
    .where(eq(workspaceMembership.userId, userId));
  const currentFounder = staff?.status === 'active' && staff.canHandleSupport === true && staff.canManageSupport === true;
  const currentAdmin = membership?.state === 'active' && membership.role === 'admin';
  if ((currentFounder || currentAdmin) && await hasRetainedFounderEvidence(transaction, userId)) return 'admin';
  return staff || membership ? 'staff' : 'client';
}
