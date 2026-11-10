import 'server-only';

import { eq } from 'drizzle-orm';
import { generalSupportStaffAccess } from '../../database/general-support';
import { hasRetainedFounderEvidence } from '../staff-session/founder-evidence';
import type { Membership, StaffAccess, StaffAuthority, SupportTransaction } from './contracts';

/** Caller holds this user's lock and the current membership row. Workspace Admin
 * is the sole founder authority; a general approval can never promote an Admin. */
export async function generalSupportAuthority(transaction: SupportTransaction,
  membership: Membership | undefined, approval: StaffAccess | undefined,
): Promise<StaffAuthority | undefined> {
  if (!membership || membership.state !== 'active') return;
  if (membership.role === 'admin') {
    if (!await hasRetainedFounderEvidence(transaction, membership.userId)) return;
    return { role: 'admin', revision: membership.revision, membershipRevision: membership.revision };
  }
  if (approval?.status !== 'active' || approval.membershipRevision !== membership.revision) return;
  return { role: 'staff', revision: approval.revision, membershipRevision: membership.revision };
}

/** Shared admission projection only. The caller has already checked native
 * assurance/current membership; every module operation authorizes again. */
export async function readGeneralSupportCapabilities(transaction: SupportTransaction, membership: Membership) {
  if (membership.state !== 'active') return { generalSupport: false, manageGeneralSupport: false };
  if (membership.role === 'admin') {
    const allowed = await hasRetainedFounderEvidence(transaction, membership.userId);
    return { generalSupport: allowed, manageGeneralSupport: allowed };
  }
  const [approval] = await transaction.select().from(generalSupportStaffAccess)
    .where(eq(generalSupportStaffAccess.userId, membership.userId)).for('share');
  const allowed = approval?.status === 'active' && approval.membershipRevision === membership.revision;
  return { generalSupport: allowed, manageGeneralSupport: false };
}
