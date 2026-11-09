import 'server-only';

import { eq } from 'drizzle-orm';
import { staffAccess } from '../../database/staff-access';
import type { AuthenticationTransaction } from '../authentication/transaction-scope';

/** Call while holding this user's lock. Staff eligibility writers acquire user
 * NO KEY UPDATE before staff changes, serializing even an absent-row promotion.
 * Presence selects the stricter timing profile; it never grants staff authority. */
export async function selectApplicationSessionPolicy(
  transaction: AuthenticationTransaction,
  userId: string,
): Promise<'staff' | 'client'> {
  const [staff] = await transaction.select({ userId: staffAccess.userId }).from(staffAccess)
    .where(eq(staffAccess.userId, userId));
  return staff ? 'staff' : 'client';
}
