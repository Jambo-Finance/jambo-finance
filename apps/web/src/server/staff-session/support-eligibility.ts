import 'server-only';

import { APIError } from 'better-auth/api';
import { eq } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { staffAccess } from '../../database/staff-access';
import { recheckCurrentSession, resolveCurrentSession } from '../authentication/current-session';
import { getDatabase } from '../database';

/** Application eligibility only; Auth and each resource recheck their own boundary. */
export async function assertCurrentSupportStaff(headers: Headers): Promise<void> {
  const binding = await resolveCurrentSession(headers);
  await getDatabase().transaction(async transaction => {
    await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId)).for('share');
    await recheckCurrentSession(transaction, binding);
    const [staff] = await transaction.select({ status: staffAccess.status, handles: staffAccess.canHandleSupport })
      .from(staffAccess).where(eq(staffAccess.userId, binding.userId)).for('share');
    await recheckCurrentSession(transaction, binding);
    if (staff?.status !== 'active' || !staff.handles) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
  }, { isolationLevel: 'read committed' });
}
