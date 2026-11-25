import 'server-only';

import { isAPIError } from 'better-auth/api';
import { eq, sql } from 'drizzle-orm';
import { user } from '../../database/authentication';
import type { SessionPolicyStatus } from '../../features/authentication/session-policy-contract';
import type { DashboardAdmission } from '../../features/client-dashboard/dashboard-contract';
import { getDatabase } from '../database';
import { lockWorkspaceMembershipForAdmittedDashboard } from '../staff-workspace/access';
import { listOwnDashboardDrafts } from '../tax-filing-cases/intake';
import { createQuestionsOnlyGuidedIntakeAdapter } from '../tax-filing-cases/intake-guided';
import { resolveCurrentSession, type CurrentSessionBinding } from './current-session';
import { readAccountSessionStatus, readOwnAccountProfileInTransaction } from './own-account';
import { lockDashboardSessionAccess } from './session-access';

type DashboardProjections = { staffAccess: boolean; drafts: boolean };

class DashboardProjectionError extends Error {
  constructor(readonly projection: keyof DashboardProjections, cause: unknown) {
    super('Dashboard projection failed.', { cause });
  }
}

function concealedDashboard(session: SessionPolicyStatus): DashboardAdmission {
  return { session, profile: null, drafts: null, staffAccess: false };
}

function lockTimedOut(error: unknown): boolean {
  const failure = error as { code?: unknown; cause?: { code?: unknown } } | null | undefined;
  return (failure?.cause?.code ?? failure?.code) === '55P03';
}

async function readDashboard(binding: CurrentSessionBinding, projections: DashboardProjections): Promise<DashboardAdmission> {
  return getDatabase().transaction(async transaction => {
    await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`);
    await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId)).for('share');
    const { status, assertCurrent } = await lockDashboardSessionAccess(transaction, binding);
    if (!assertCurrent) return concealedDashboard(status);

    // The draft entry check and the final profile check still run after the
    // membership wait. A normal membership denial needs no rollback.
    const staffAccess = projections.staffAccess && status.policy !== 'client'
      && await lockWorkspaceMembershipForAdmittedDashboard(transaction, binding).then(() => true, error => {
        if (isAPIError(error) && error.statusCode === 403 && error.body?.code === 'WORKSPACE_REQUIRED') return false;
        throw new DashboardProjectionError('staffAccess', error);
      });
    const drafts = projections.drafts
      ? await listOwnDashboardDrafts(transaction, binding, assertCurrent,
        createQuestionsOnlyGuidedIntakeAdapter(process.env)).catch(error => {
        throw new DashboardProjectionError('drafts', error);
      })
      : null;
    const profile = await readOwnAccountProfileInTransaction(transaction, binding, assertCurrent);
    return { session: profile.session, profile, drafts, staffAccess };
  }, { isolationLevel: 'read committed' });
}

export async function readOwnDashboard(headers: Headers, signal: AbortSignal): Promise<DashboardAdmission> {
  try {
    // Native lookup can clean expired sessions. Resolve once before taking any locks.
    const binding = await resolveCurrentSession(headers);
    const projections: DashboardProjections = { staffAccess: true, drafts: true };
    let retryOnLockTimeout = true;
    for (;;) {
      signal.throwIfAborted();
      try {
        return await readDashboard(binding, projections);
      } catch (error) {
        const optional = error instanceof DashboardProjectionError ? error : null;
        if (retryOnLockTimeout && optional?.projection !== 'staffAccess' && lockTimedOut(optional ? optional.cause : error)) {
          retryOnLockTimeout = false;
          continue;
        }
        if (!optional) throw error;
        // The failed transaction has rolled back. Re-admit the same binding
        // before serving the unaffected projections and the safe fallback.
        projections[optional.projection] = false;
      }
    }
  } catch (error) {
    if (isAPIError(error) && (error.statusCode === 401 || error.statusCode === 403)) {
      // Reclassify a session that expired or was revoked during a resource wait.
      // The original transaction has already released its locks.
      signal.throwIfAborted();
      const status = await readAccountSessionStatus(headers);
      if (status.reason !== null) return concealedDashboard(status);
    }
    throw error;
  }
}
