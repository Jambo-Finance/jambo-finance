import 'server-only';

import { eq } from 'drizzle-orm';
import { generalSupportStaffAccess } from '../../database/general-support';
import { hasRetainedFounderEvidence } from '../staff-session/founder-evidence';
import type { Membership, StaffAccess, StaffAuthority, SupportTransaction } from './contracts';

export type GeneralSupportApproval = Pick<StaffAccess, 'userId' | 'status' | 'membershipRevision'>;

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

/** Workspace admission has already checked native assurance, locked membership,
 * and established retained founder evidence for an Admin. General Support
 * operations use generalSupportAuthority to check their own permissions.
 * Null records that Workspace already attempted to lock this user’s absent approval. */
export async function readGeneralSupportCapabilities(transaction: SupportTransaction, membership: Membership,
  lockedApproval?: GeneralSupportApproval | null) {
  if (membership.state !== 'active') return { generalSupport: false, manageGeneralSupport: false };
  if (membership.role === 'admin') return { generalSupport: true, manageGeneralSupport: true };
  const approval = lockedApproval !== undefined ? lockedApproval : (await transaction.select().from(generalSupportStaffAccess)
    .where(eq(generalSupportStaffAccess.userId, membership.userId)).for('share'))[0];
  const allowed = approval?.userId === membership.userId && approval.status === 'active'
    && approval.membershipRevision === membership.revision;
  return { generalSupport: allowed, manageGeneralSupport: false };
}
