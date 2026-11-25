import 'server-only';

import { eq, sql } from 'drizzle-orm';
import { auditEvent } from '../../database/audit-events';
import { user } from '../../database/authentication';
import { staffAccess } from '../../database/staff-access';
import { workspaceMembership } from '../../database/staff-workspace';
import type { SessionPolicyStatus } from '../../features/authentication/session-policy-contract';
import type { AuthenticationTransaction } from '../authentication/transaction-scope';
import { retainedFounderEvidencePredicate } from './founder-evidence';

/** Call while holding this user's lock. Staff eligibility writers acquire user
 * NO KEY UPDATE before staff changes, serializing even an absent-row promotion.
 * Retained staff/membership presence keeps five-minute timing after revocation.
 * Admin timing requires current independent founder or Workspace Admin authority
 * plus controlled provenance; it never grants admission or a resource permission.
 * Current schema0009 and SELECT rights are mandatory; missing setup fails closed. */
export function selectApplicationSessionAuthority(
  transaction: AuthenticationTransaction,
  userId: string,
) {
  return transaction.select({
    staffUserId: sql<string | null>`${staffAccess.userId}`.as('staff_user_id'),
    membershipUserId: sql<string | null>`${workspaceMembership.userId}`.as('membership_user_id'),
    admin: sql<boolean>`CASE WHEN (
      (${staffAccess.status} = 'active' AND ${staffAccess.canHandleSupport} IS TRUE AND ${staffAccess.canManageSupport} IS TRUE)
      OR (${workspaceMembership.state} = 'active' AND ${workspaceMembership.role} = 'admin')
    ) THEN EXISTS (SELECT 1 FROM ${auditEvent} WHERE ${retainedFounderEvidencePredicate(userId)}) ELSE false END`.as('admin'),
  }).from(user).leftJoin(staffAccess, eq(staffAccess.userId, user.id))
    .leftJoin(workspaceMembership, eq(workspaceMembership.userId, user.id)).where(eq(user.id, userId));
}

export function sessionPolicyFromAuthority(authority: {
  staffUserId: string | null; membershipUserId: string | null; admin: boolean;
} | undefined): SessionPolicyStatus['policy'] {
  if (authority?.admin === true) return 'admin';
  return authority?.staffUserId || authority?.membershipUserId ? 'staff' : 'client';
}

export async function selectApplicationSessionPolicy(
  transaction: AuthenticationTransaction,
  userId: string,
): Promise<SessionPolicyStatus['policy']> {
  const [authority] = await selectApplicationSessionAuthority(transaction, userId);
  return sessionPolicyFromAuthority(authority);
}
