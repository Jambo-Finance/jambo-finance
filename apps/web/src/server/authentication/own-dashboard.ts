import 'server-only';

import { isAPIError } from 'better-auth/api';
import { eq, sql } from 'drizzle-orm';
import { user } from '../../database/authentication';
import type { SessionPolicyStatus } from '../../features/authentication/session-policy-contract';
import type { DashboardAdmission } from '../../features/client-dashboard/dashboard-contract';
import { getDatabase } from '../database';
import { recheckWorkspaceMembership } from '../staff-workspace/access';
import { listOwnDashboardDrafts } from '../tax-filing-cases/intake';
import { selectAccountSessionPolicy } from './account-session-policy';
import { resolveCurrentSession, type CurrentSessionBinding } from './current-session';
import { readAccountSessionStatus, readOwnAccountProfileInTransaction } from './own-account';
import { inspectSessionAccessWithProof } from './session-access';

function concealedDashboard(session: SessionPolicyStatus): DashboardAdmission {
  return { session, profile: null, drafts: null, staffAccess: false };
}

function lockTimedOut(error: unknown): boolean {
  const failure = error as { code?: unknown; cause?: { code?: unknown } } | null | undefined;
  return (failure?.cause?.code ?? failure?.code) === '55P03';
}

async function readDashboard(binding: CurrentSessionBinding, retryOnLockTimeout: boolean): Promise<DashboardAdmission> {
  return getDatabase().transaction(async transaction => {
    await transaction.execute(sql`SET LOCAL lock_timeout = '5s'`);
    await transaction.execute(sql`SET LOCAL statement_timeout = '10s'`);
    await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId)).for('share');
    const { status } = await inspectSessionAccessWithProof(transaction, binding, {
      policy: selectAccountSessionPolicy, action: 'resource',
    });
    if (status.reason !== null) return concealedDashboard(status);

    // Workspace eligibility is independent and uses the same native binding.
    // Its savepoint runs before case locks and lets an eligibility failure hide only the link.
    const staffAccess = status.policy !== 'client' && await transaction
      .transaction(savepoint => recheckWorkspaceMembership(savepoint, binding))
      .then(() => true, () => false);

    // A valid account can still see the draft retry state after a failed read.
    const drafts = await transaction.transaction(savepoint => listOwnDashboardDrafts(savepoint, binding)).catch(error => {
      if (retryOnLockTimeout && lockTimedOut(error)) throw error;
      return null;
    });
    const profile = await readOwnAccountProfileInTransaction(transaction, binding);
    return { session: profile.session, profile, drafts, staffAccess };
  }, { isolationLevel: 'read committed' });
}

export async function readOwnDashboard(headers: Headers, signal: AbortSignal): Promise<DashboardAdmission> {
  try {
    // Native lookup can clean expired sessions. Resolve once before taking any locks.
    const binding = await resolveCurrentSession(headers);
    signal.throwIfAborted();
    try {
      return await readDashboard(binding, true);
    } catch (error) {
      if (!lockTimedOut(error)) throw error;
      signal.throwIfAborted();
      // Start from current access again once rollback has released every lock.
      return await readDashboard(binding, false);
    }
  } catch (error) {
    if (isAPIError(error) && (error.statusCode === 401 || error.statusCode === 403)) {
      // Reclassify a session that expired or was revoked during a resource wait.
      // The original transaction has already released its locks.
      const status = await readAccountSessionStatus(headers);
      if (status.reason !== null) return concealedDashboard(status);
    }
    throw error;
  }
}
