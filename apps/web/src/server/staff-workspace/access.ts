import 'server-only';

import { isAPIError } from 'better-auth/api';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { auditEvent } from '../../database/audit-events';
import { workspaceMembership } from '../../database/staff-workspace';
import { staffAccess } from '../../database/staff-access';
import { recheckCurrentSession, resolveCurrentSession, type CurrentSessionBinding } from '../authentication/current-session';
import { lockResourceSessionAccess, recheckSessionAccess } from '../authentication/session-access';
import { selectApplicationSessionPolicy } from '../staff-session/policy-selection';
import { hasRetainedFounderEvidence, retainedFounderEvidencePredicate } from '../staff-session/founder-evidence';
import { readGeneralSupportCapabilities } from '../general-support/capabilities';
import type { AuthenticationTransaction } from '../authentication/transaction-scope';
import { getDatabase } from '../database';
import type { SessionPolicyStatus } from '../../features/authentication/session-policy-contract';
import type { PageInput, WorkspaceAdmission, WorkspaceEntry, WorkspaceMember, WorkspaceMembersPage } from './contracts';
import { fail, object } from './validation';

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

async function lockActiveMembership(transaction: WorkspaceTransaction, userId: string): Promise<Membership> {
  const [membership] = await transaction.select().from(workspaceMembership)
    .where(eq(workspaceMembership.userId, userId)).for('share');
  if (!membership || membership.state !== 'active') fail('WORKSPACE_REQUIRED');
  if (membership.role === 'admin' && !await hasRetainedFounderEvidence(transaction, userId)) fail('WORKSPACE_REQUIRED');
  return membership;
}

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
  const membership = await lockActiveMembership(transaction, binding.userId);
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

export async function lockWorkspaceCaseEligibility(transaction: WorkspaceTransaction, userId: string) {
  const [eligibility] = await transaction.select().from(staffAccess).where(eq(staffAccess.userId, userId)).for('share');
  return eligibility?.status === 'active' && eligibility.canHandleSupport ? eligibility : null;
}

async function readAdmission(
  transaction: WorkspaceTransaction,
  binding: CurrentSessionBinding,
  membership: Membership,
): Promise<Omit<WorkspaceAdmission, 'sessionPolicy'>> {
  const [viewer] = await transaction.select({ userId: user.id, fullName: user.name, email: user.email })
    .from(user).where(eq(user.id, binding.userId));
  if (!viewer) fail('WORKSPACE_REQUIRED');
  const eligibility = await lockWorkspaceCaseEligibility(transaction, binding.userId);
  const generalSupport = await readGeneralSupportCapabilities(transaction, membership);
  return { viewer: { ...viewer, sessionId: binding.sessionId, fullName: viewer.fullName.trim() || null },
    membership: { role: membership.role, state: 'active', revision: membership.revision },
    capabilities: { ...generalSupport, caseConversations: eligibility !== null,
      manageCaseConversations: eligibility?.canManageSupport === true && membership.role === 'admin' } };
}

export async function readWorkspaceAdmission(headers: Headers): Promise<WorkspaceAdmission> {
  return withWorkspaceActor(headers, {}, async context => {
    if (!context.membership) fail('WORKSPACE_REQUIRED');
    const admission = await readAdmission(context.transaction, context.binding, context.membership);
    await context.assertLive();
    return { ...admission, sessionPolicy: context.sessionPolicy };
  });
}

type WorkspaceSessionReadContext = {
  transaction: WorkspaceTransaction;
  binding: CurrentSessionBinding;
  session: Awaited<ReturnType<typeof lockResourceSessionAccess>>;
};

/** Holds the exact native session, current policy and factor facts for one read. */
export async function withWorkspaceSessionRead<Result>(
  headers: Headers,
  read: (context: WorkspaceSessionReadContext) => Promise<Result>,
): Promise<Result> {
  const binding = await resolveCurrentSession(new Headers(headers));
  try {
    return await getDatabase().transaction(async transaction => {
      await transaction.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await transaction.execute(sql`SET LOCAL statement_timeout = '10s'`);
      await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId)).for('share');
      const session = await lockResourceSessionAccess(transaction, binding, selectApplicationSessionPolicy);
      return read({ transaction, binding, session });
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    if (isAPIError(error)) throw error;
    fail('WORKSPACE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  }
}

export function withWorkspaceRead<Result>(
  headers: Headers,
  read: (context: WorkspaceSessionReadContext & { membership: Membership }) => Promise<Result>,
): Promise<Result> {
  return withWorkspaceSessionRead(headers, async context => {
    const membership = await lockActiveMembership(context.transaction, context.binding.userId);
    return read({ ...context, membership });
  });
}

export async function readWorkspaceMembersPage(transaction: WorkspaceTransaction, binding: CurrentSessionBinding,
  input: PageInput & { limit: number }): Promise<WorkspaceMembersPage> {
  const rows = await transaction.select({ userId: workspaceMembership.userId, role: workspaceMembership.role,
    state: workspaceMembership.state, revision: workspaceMembership.revision,
    fullName: user.name, email: user.email, emailVerified: user.emailVerified,
    canHandleCaseConversations: sql<boolean>`coalesce(${workspaceMembership.state}='active' AND ${staffAccess.status}='active' AND ${staffAccess.canHandleSupport},false)` }).from(workspaceMembership)
    .innerJoin(user, eq(user.id, workspaceMembership.userId))
    .leftJoin(staffAccess, eq(staffAccess.userId, workspaceMembership.userId))
    .where(input.after ? gt(workspaceMembership.userId, input.after) : undefined)
    .orderBy(asc(workspaceMembership.userId)).limit(input.limit + 1);
  const members: WorkspaceMember[] = rows.slice(0, input.limit).map(row => ({ ...row, fullName: row.fullName.trim() || null }));
  return { viewer: { userId: binding.userId, sessionId: binding.sessionId }, members,
    nextAfter: rows.length > input.limit ? members.at(-1)!.userId : null };
}

export async function readWorkspaceEntry(headers: Headers, value: unknown = {}): Promise<WorkspaceEntry> {
  const input = object(value, ['members']);
  if (Object.hasOwn(input, 'members') && input.members !== true) fail('INVALID_REQUEST', 'BAD_REQUEST');
  const includeMembers = input.members === true;
  return withWorkspaceRead(headers, async ({ transaction, binding, membership, session }) => {
    const initial = await session.readStatus();
    if (initial.reason !== null) return { sessionPolicy: initial, admission: null };
    const admission = await readAdmission(transaction, binding, membership);
    let membersPage: WorkspaceMembersPage | undefined;
    if (includeMembers && membership.role === 'admin') {
      const beforePage = await session.readStatus();
      if (beforePage.reason !== null) return { sessionPolicy: beforePage, admission: null };
      try {
        membersPage = await transaction.transaction(savepoint =>
          readWorkspaceMembersPage(savepoint, binding, { limit: 50 }));
      } catch {
        // Keep the shell admitted if the optional directory read fails. The
        // Members page can retry through the independently guarded endpoint.
      }
    }
    const sessionPolicy = await session.readStatus();
    if (sessionPolicy.reason !== null) return { sessionPolicy, admission: null };
    const entry = { sessionPolicy, admission: { ...admission, sessionPolicy } };
    if (membersPage) {
      const combined = { ...entry, membersPage };
      // Preserve the Workspace client's default response budget for the bundle.
      if (new TextEncoder().encode(JSON.stringify({ data: combined })).byteLength <= 262_144) return combined;
    }
    return entry;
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
      await lockActiveMembership(transaction, binding.userId);
      await recheckCurrentSession(transaction, binding);
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    if (isAPIError(error)) throw error;
    fail('WORKSPACE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  }
}
