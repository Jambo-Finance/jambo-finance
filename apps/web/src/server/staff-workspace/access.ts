import 'server-only';

import { isAPIError } from 'better-auth/api';
import { and, eq, sql } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { auditEvent } from '../../database/audit-events';
import { workspaceMembership } from '../../database/staff-workspace';
import { staffAccess } from '../../database/staff-access';
import { recheckCurrentSession, resolveCurrentSession, type CurrentSessionBinding } from '../authentication/current-session';
import { recheckSessionAccess } from '../authentication/session-access';
import { selectApplicationSessionPolicy } from '../staff-session/policy-selection';
import { hasRetainedFounderEvidence, retainedFounderEvidencePredicate } from '../staff-session/founder-evidence';
import { readGeneralSupportCapabilities } from '../general-support/capabilities';
import type { AuthenticationTransaction } from '../authentication/transaction-scope';
import { getDatabase } from '../database';
import type { SessionPolicyStatus } from '../../features/authentication/session-policy-contract';
import type { WorkspaceAdmission } from './contracts';
import { fail } from './validation';

export const membershipWriteLock = 'jambo-finance.staff-workspace-membership.v1';
export type WorkspaceTransaction = AuthenticationTransaction;
export type Membership = typeof workspaceMembership.$inferSelect;
export type WorkspaceContext = {
  transaction: WorkspaceTransaction; binding: CurrentSessionBinding;
  membership: Membership | null; sessionPolicy: SessionPolicyStatus;
  assertLive(): Promise<void>;
};

export async function databaseNow(transaction: WorkspaceTransaction): Promise<Date> {
  const result = await transaction.execute(sql`SELECT clock_timestamp() AS now`);
  const now = new Date(String(result.rows[0]?.now));
  if (!Number.isFinite(now.getTime())) fail('WORKSPACE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  return now;
}

export { hasRetainedFounderEvidence } from '../staff-session/founder-evidence';

/** Dashboard has already admitted this binding and holds the session locks.
 * It rechecks the session after the membership wait before publishing any data. */
export async function lockWorkspaceMembershipForAdmittedDashboard(
  transaction: WorkspaceTransaction,
  binding: CurrentSessionBinding,
): Promise<void> {
  // The user lock serializes membership changes, and bootstrap evidence is retained.
  const [membership] = await transaction.select({
    allowed: sql<boolean>`CASE WHEN ${workspaceMembership.role} = 'admin' THEN EXISTS (
      SELECT 1 FROM ${auditEvent} WHERE ${retainedFounderEvidencePredicate(binding.userId)}
    ) ELSE true END`,
  }).from(workspaceMembership)
    .where(and(eq(workspaceMembership.userId, binding.userId), eq(workspaceMembership.state, 'active')))
    .for('share');
  if (membership?.allowed !== true) fail('WORKSPACE_REQUIRED');
}

/** Caller already holds the Auth user lock. No cookie/session lookup runs here. */
export async function recheckWorkspaceMembership(transaction: WorkspaceTransaction, binding: CurrentSessionBinding, admin = false): Promise<Membership> {
  await recheckSessionAccess(transaction, binding, { policy: selectApplicationSessionPolicy, action: 'resource' });
  const [membership] = await transaction.select().from(workspaceMembership)
    .where(eq(workspaceMembership.userId, binding.userId)).for('share');
  if (!membership || membership.state !== 'active') fail('WORKSPACE_REQUIRED');
  if (membership.role === 'admin' && !await hasRetainedFounderEvidence(transaction, binding.userId)) fail('WORKSPACE_REQUIRED');
  if (admin && membership.role !== 'admin') fail('WORKSPACE_ADMIN_REQUIRED');
  return membership;
}

export async function withWorkspaceActor<Result>(headers: Headers, options: {
  write?: boolean; admin?: boolean; allowUnenrolled?: boolean;
  allowSelfRemovalCompletion?: boolean;
  discoverUsers?: (transaction: WorkspaceTransaction) => Promise<string[]>;
}, work: (context: WorkspaceContext) => Promise<Result>): Promise<Result> {
  const binding = await resolveCurrentSession(new Headers(headers));
  try {
    return await getDatabase().transaction(async transaction => {
      await transaction.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await transaction.execute(sql`SET LOCAL statement_timeout = '10s'`);
      // All membership writers, including the separate operator bootstrap, use
      // this lock. Readers never take it; user -> native session -> member order
      // stays compatible with case and Auth transactions.
      if (options.write) await transaction.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${membershipWriteLock}, 0))`);
      const users = [...new Set([binding.userId, ...(await options.discoverUsers?.(transaction) ?? [])])].sort();
      for (const id of users) await transaction.select({ id: user.id }).from(user)
        .where(eq(user.id, id)).for(options.write ? 'no key update' : 'share');
      const sessionPolicy = await recheckSessionAccess(transaction, binding, { policy: selectApplicationSessionPolicy, action: 'resource' });
      const [membership] = await transaction.select().from(workspaceMembership)
        .where(eq(workspaceMembership.userId, binding.userId)).for('share');
      if (!options.allowUnenrolled && (!membership || membership.state !== 'active')) fail('WORKSPACE_REQUIRED');
      if (membership?.role === 'admin' && membership.state === 'active'
        && !await hasRetainedFounderEvidence(transaction, binding.userId)) fail('WORKSPACE_REQUIRED');
      if (options.admin && (membership?.state !== 'active' || membership.role !== 'admin')) fail('WORKSPACE_ADMIN_REQUIRED');
      const context: WorkspaceContext = {
        transaction, binding, membership: membership ?? null, sessionPolicy,
        async assertLive() {
          if (options.allowUnenrolled) await recheckSessionAccess(transaction, binding, { policy: selectApplicationSessionPolicy, action: 'resource' });
          else await recheckWorkspaceMembership(transaction, binding, options.admin);
        },
      };
      const result = await work(context);
      // A target Admin legitimately consents to their own removal during work.
      // Only that controlled writer may finish within its originally authorized
      // window after its own role loss would immediately tighten idle timing.
      // Native proof, explicit lock, original30min idle and8h absolute still
      // recheck here. Later requests use the current (now stricter) selection.
      if (options.allowSelfRemovalCompletion && options.write && options.admin
        && membership?.role === 'admin' && membership.state === 'active' && sessionPolicy.policy === 'admin') {
        const [removed] = await transaction.select().from(workspaceMembership)
          .where(eq(workspaceMembership.userId, binding.userId));
        const [eligibility] = await transaction.select().from(staffAccess)
          .where(eq(staffAccess.userId, binding.userId));
        if (removed?.role !== 'admin' || removed.state !== 'revoked'
          || removed.revision !== membership.revision + 1 || eligibility?.status !== 'suspended') fail('WORKSPACE_CHANGED', 'CONFLICT');
        await recheckSessionAccess(transaction, binding, { policy: sessionPolicy.policy, action: 'resource' });
      } else {
        await recheckSessionAccess(transaction, binding, { policy: selectApplicationSessionPolicy, action: 'resource' });
      }
      return result;
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    if (isAPIError(error)) throw error;
    fail('WORKSPACE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  }
}

export async function readWorkspaceAdmission(headers: Headers): Promise<WorkspaceAdmission> {
  return withWorkspaceActor(headers, {}, async context => {
    const [viewer] = await context.transaction.select({ userId: user.id, fullName: user.name, email: user.email })
      .from(user).where(eq(user.id, context.binding.userId));
    if (!viewer || !context.membership) fail('WORKSPACE_REQUIRED');
    const [eligibility] = await context.transaction.select().from(staffAccess)
      .where(eq(staffAccess.userId, context.binding.userId)).for('share');
    const generalSupport = await readGeneralSupportCapabilities(context.transaction, context.membership);
    await context.assertLive();
    const caseConversations = eligibility?.status === 'active' && eligibility.canHandleSupport === true;
    return { viewer: { ...viewer, sessionId: context.binding.sessionId, fullName: viewer.fullName.trim() || null },
      membership: { role: context.membership.role, state: 'active', revision: context.membership.revision },
      sessionPolicy: context.sessionPolicy,
      capabilities: { ...generalSupport, caseConversations,
        manageCaseConversations: caseConversations && eligibility?.canManageSupport === true && context.membership.role === 'admin' } };
  });
}

/** Eligibility callback for the native policy status/activity/lock facade. It must
 * allow safe locked/setup-required status reads, not authorize protected content. */
export async function assertCurrentWorkspaceStaff(headers: Headers): Promise<void> {
  const binding = await resolveCurrentSession(new Headers(headers));
  try {
    await getDatabase().transaction(async transaction => {
      await transaction.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await transaction.execute(sql`SET LOCAL statement_timeout = '10s'`);
      await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId)).for('share');
      await recheckCurrentSession(transaction, binding);
      const [membership] = await transaction.select().from(workspaceMembership)
        .where(eq(workspaceMembership.userId, binding.userId)).for('share');
      if (!membership || membership.state !== 'active'
        || (membership.role === 'admin' && !await hasRetainedFounderEvidence(transaction, binding.userId))) fail('WORKSPACE_REQUIRED');
      await recheckCurrentSession(transaction, binding);
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    if (isAPIError(error)) throw error;
    fail('WORKSPACE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  }
}
