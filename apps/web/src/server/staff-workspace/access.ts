import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import { and, asc, eq, getTableColumns, gt, sql, type SQL } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { auditEvent } from '../../database/audit-events';
import { generalSupportStaffAccess } from '../../database/general-support';
import { sessionReference } from '../../database/session-references';
import { workspaceMembership } from '../../database/staff-workspace';
import { staffAccess } from '../../database/staff-access';
import { taxFilingCase } from '../../database/tax-filing-cases';
import { currentSessionLockQuery, recheckCurrentSession, resolveCurrentSession, type CurrentSessionBinding } from '../authentication/current-session';
import { lockResourceSessionAccess, recheckSessionAccess, type SessionResourceReadLockExecutor } from '../authentication/session-access';
import { selectApplicationSessionPolicy } from '../staff-session/policy-selection';
import { hasRetainedFounderEvidence, retainedFounderEvidencePredicate } from '../staff-session/founder-evidence';
import { readGeneralSupportCapabilities, type GeneralSupportApproval } from '../general-support/capabilities';
import { countStaffCasePage } from '../tax-filing-cases/case-lists';
import { accessDenied } from '../tax-filing-cases/document-model';
import type { ActorContext, StaffAccess } from '../tax-filing-cases/transactions';
import type { AuthenticationTransaction } from '../authentication/transaction-scope';
import { getDatabase } from '../database';
import type { SessionPolicyStatus } from '../../features/authentication/session-policy-contract';
import type { PageInput, WorkspaceAdmission, WorkspaceEntry, WorkspaceEntryCase, WorkspaceMember, WorkspaceMembersPage, WorkspaceOverview, WorkspaceSummary } from './contracts';
import { fail, object, uuid } from './validation';

export const membershipWriteLock = 'jambo-finance.staff-workspace-membership.v1';
export type WorkspaceTransaction = AuthenticationTransaction;
export type Membership = typeof workspaceMembership.$inferSelect;
export type WorkspaceContext = {
  transaction: WorkspaceTransaction; binding: CurrentSessionBinding;
  membership: Membership | null; sessionPolicy: SessionPolicyStatus;
  assertLive(): Promise<void>;
};
type ViewerIdentity = Pick<WorkspaceAdmission['viewer'], 'userId' | 'email'> & { fullName: string };
const viewerIdentityColumns = { userId: user.id, fullName: user.name, email: user.email };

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

function activeMembershipReadLock(transaction: WorkspaceTransaction, userId: string) {
  return transaction.select({ membership: getTableColumns(workspaceMembership),
    allowed: activeMembershipAuthority(userId).as('allowed'),
  }).from(workspaceMembership)
    .where(and(eq(workspaceMembership.userId, userId), eq(workspaceMembership.state, 'active')))
    .for('share', { of: workspaceMembership });
}

function decodeLockedActiveMembership(rows: readonly Record<string, unknown>[]): Membership {
  const row = rows[0];
  // Admit the domain row first, preserving WORKSPACE_REQUIRED before the
  // post-membership native/policy denial. Credentials stay in Auth's guard.
  if (rows.length !== 1 || row?.allowed !== true) fail('WORKSPACE_REQUIRED');
  if (typeof row.user_id !== 'string' || (row.role !== 'admin' && row.role !== 'staff')
    || row.state !== 'active' || typeof row.revision !== 'number'
    || typeof row.created_at !== 'string' || typeof row.updated_at !== 'string') {
    fail('WORKSPACE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  }
  const decodedUserId = workspaceMembership.userId.mapFromDriverValue(row.user_id);
  const role = workspaceMembership.role.mapFromDriverValue(row.role);
  const state = workspaceMembership.state.mapFromDriverValue(row.state);
  const revision = workspaceMembership.revision.mapFromDriverValue(row.revision);
  const createdAt = workspaceMembership.createdAt.mapFromDriverValue(row.created_at);
  const updatedAt = workspaceMembership.updatedAt.mapFromDriverValue(row.updated_at);
  if (typeof decodedUserId !== 'string' || (role !== 'admin' && role !== 'staff')
    || state !== 'active' || typeof revision !== 'number' || !Number.isSafeInteger(revision)
    || !(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime())
    || !(updatedAt instanceof Date) || !Number.isFinite(updatedAt.getTime())) {
    return fail('WORKSPACE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  }
  return { userId: decodedUserId, role, state, revision, createdAt, updatedAt };
}

export async function lockActiveMembershipForRead(transaction: WorkspaceTransaction, userId: string,
  executeReadLock?: SessionResourceReadLockExecutor): Promise<Membership> {
  const query = activeMembershipReadLock(transaction, userId);
  if (executeReadLock) return executeReadLock(query, decodeLockedActiveMembership);
  const [result] = await query;
  if (result?.allowed !== true) fail('WORKSPACE_REQUIRED');
  return result.membership;
}

/** Preview Admins prove founder evidence at the membership lock. Their Case
 * lock waits for a fresh native and policy deadline check on the same statement.
 * Staff still need a separate qualification read before locking the Case. */
export async function lockPreviewMembershipAndAdminCaseForRead(transaction: WorkspaceTransaction,
  binding: CurrentSessionBinding, caseId: string, status: SessionPolicyStatus,
  executeReadLock: SessionResourceReadLockExecutor): Promise<Membership> {
  const { signInId, idleExpiresAt, absoluteExpiresAt, serverNow } = status;
  if (status.reason !== null || (status.state !== 'active' && status.state !== 'warning')
    || !signInId || !idleExpiresAt || !absoluteExpiresAt || !serverNow) fail('WORKSPACE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  const query = sql`
    WITH preview_membership AS MATERIALIZED (${activeMembershipReadLock(transaction, binding.userId)}),
    preview_admin_native AS MATERIALIZED (
      SELECT native.expires_at FROM preview_membership AS membership
      CROSS JOIN LATERAL (
        SELECT current_native.expires_at FROM (${currentSessionLockQuery(transaction, binding)}) AS current_native
        WHERE current_native.user_id = membership.user_id AND EXISTS (
          SELECT 1 FROM ${sessionReference}
          WHERE ${sessionReference.nativeSessionId} = current_native.session_id
            AND ${sessionReference.userId} = current_native.user_id AND ${sessionReference.signInId} = ${signInId}
        )
      ) AS native
      WHERE membership.role = 'admin' AND membership.allowed IS TRUE
    ), preview_admin_clock AS MATERIALIZED (
      SELECT count(*) AS native_count, min(expires_at) AS native_expires_at, clock_timestamp() AS checked_at
      FROM preview_admin_native
    ), preview_admin_admission AS MATERIALIZED (
      SELECT native_count = 1 AND native_expires_at > checked_at
        AND checked_at >= ${serverNow}::timestamptz AND checked_at < ${idleExpiresAt}::timestamptz
        AND checked_at < ${absoluteExpiresAt}::timestamptz AS allowed
      FROM preview_admin_clock
    ), preview_admin_case AS MATERIALIZED (
      SELECT ${taxFilingCase.id} FROM ${taxFilingCase}
      WHERE ${taxFilingCase.id} = ${caseId}
        AND EXISTS (SELECT 1 FROM preview_admin_admission WHERE allowed IS TRUE)
      FOR SHARE OF ${taxFilingCase}
    )
    SELECT preview_membership.*,
      EXISTS (SELECT 1 FROM preview_admin_admission WHERE allowed IS TRUE) AS admin_case_admitted,
      (SELECT count(*) FROM preview_admin_case) = 1 AS admin_case_locked
    FROM preview_membership
  `;
  const { membership, adminCaseLocked } = await executeReadLock(query, rows => {
    const membership = decodeLockedActiveMembership(rows);
    if (membership.role === 'staff') return { membership, adminCaseLocked: false };
    const row = rows[0];
    // A deadline reached before the Case lock goes through Auth's denial.
    if (row.admin_case_admitted === true && row.admin_case_locked !== true) accessDenied();
    return { membership, adminCaseLocked: row.admin_case_locked === true };
  });
  if (membership.role === 'admin' && !adminCaseLocked) accessDenied();
  return membership;
}

function activeMembershipAuthority(userId: string) {
  return sql<boolean>`CASE WHEN ${workspaceMembership.role} = 'admin' THEN EXISTS (
    SELECT 1 FROM ${auditEvent} WHERE ${retainedFounderEvidencePredicate(userId)}
  ) ELSE true END`;
}

/** Dashboard has already admitted this binding and holds the session locks.
 * It rechecks the session after the membership wait before publishing any data. */
export async function lockWorkspaceMembershipForAdmittedDashboard(
  transaction: WorkspaceTransaction,
  binding: CurrentSessionBinding,
): Promise<void> {
  // The user lock serializes membership changes, and bootstrap evidence is retained.
  const [membership] = await transaction.select({
    allowed: activeMembershipAuthority(binding.userId),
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
  expectedViewer?: Pick<CurrentSessionBinding, 'userId' | 'sessionId'>;
  discoverUsers?: (transaction: WorkspaceTransaction) => Promise<string[]>;
  /** Read-only domain preparation after native completion. Return the final
   * resource predicate for the same-connection joint session/domain check.
   * Opted-in work and its triggers must preserve Auth/session/role facts;
   * this guard is for enrolled operations without self-removal. */
  completionCheck?: (context: WorkspaceContext) => Promise<SQL<boolean>>;
}, work: (context: WorkspaceContext) => Promise<Result>): Promise<Result> {
  const completionCheck = options.completionCheck;
  if (completionCheck && (options.allowUnenrolled || options.allowSelfRemovalCompletion)) {
    fail('WORKSPACE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  }
  const binding = await resolveCurrentSession(new Headers(headers));
  const expected = options.expectedViewer;
  if (expected && (binding.userId !== expected.userId || binding.sessionId !== expected.sessionId)) {
    fail('WORKSPACE_CHANGED', 'CONFLICT');
  }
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
      const completionGuard = completionCheck
        ? await lockResourceSessionAccess(transaction, binding, selectApplicationSessionPolicy) : null;
      const sessionPolicy = completionGuard ? await completionGuard.assertCurrent()
        : await recheckSessionAccess(transaction, binding, { policy: selectApplicationSessionPolicy, action: 'resource' });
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
      if (completionGuard && completionCheck) {
        const predicate = await completionCheck(context);
        if (!predicate) fail('WORKSPACE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
        await completionGuard.assertCurrent(predicate);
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
  return activeCaseEligibility(eligibility);
}

function activeCaseEligibility(eligibility: StaffAccess | undefined) {
  return eligibility?.status === 'active' && eligibility.canHandleSupport ? eligibility : null;
}

type CaseEligibilityRow = Omit<StaffAccess, 'createdAt' | 'updatedAt'> & {
  createdAt: string; updatedAt: string;
};

async function lockStaffCaseEntryEligibility(transaction: WorkspaceTransaction, userId: string) {
  // Workspace already holds the shared user and membership locks. Eligibility
  // writers take the conflicting user lock before either eligibility row. Match
  // each row by identity only so FOR SHARE reprojects a concurrently updated row.
  // The approval's scalar lookup waits on the Case row first, even if the Case
  // row is absent. Absence still allows an independent General Support approval.
  const { rows: [row] } = await transaction.execute<
    (CaseEligibilityRow | { userId: null }) & { generalApproval: GeneralSupportApproval | null }
  >(sql`
    WITH case_eligibility AS MATERIALIZED (
      SELECT ${staffAccess.userId} AS "userId", ${staffAccess.status} AS status,
        ${staffAccess.canHandleSupport} AS "canHandleSupport", ${staffAccess.canManageSupport} AS "canManageSupport",
        ${staffAccess.revision} AS revision, ${staffAccess.createdAt} AS "createdAt", ${staffAccess.updatedAt} AS "updatedAt"
      FROM ${staffAccess} WHERE ${staffAccess.userId}=${userId} FOR SHARE
    ), general_approval AS MATERIALIZED (
      SELECT ${generalSupportStaffAccess.userId} AS user_id, ${generalSupportStaffAccess.status} AS status,
        ${generalSupportStaffAccess.membershipRevision} AS membership_revision
      FROM ${generalSupportStaffAccess}
      WHERE ${generalSupportStaffAccess.userId}=coalesce((SELECT "userId" FROM case_eligibility), ${userId})
      FOR SHARE
    )
    SELECT case_eligibility.*, (SELECT jsonb_build_object('userId', user_id, 'status', status,
      'membershipRevision', membership_revision) FROM general_approval) AS "generalApproval"
    FROM (VALUES (true)) AS anchor(present) LEFT JOIN case_eligibility ON true
  `);
  if (row.userId === null) return { eligibility: null, generalApproval: row.generalApproval };
  // Raw Drizzle execution returns the PostgreSQL timestamp representations.
  const { generalApproval, createdAt, updatedAt, ...eligibility } = row;
  return { eligibility: activeCaseEligibility({ ...eligibility,
    createdAt: new Date(createdAt), updatedAt: new Date(updatedAt),
  }), generalApproval };
}

async function readAdmission(
  transaction: WorkspaceTransaction,
  binding: CurrentSessionBinding,
  membership: Membership,
  lockedViewer?: ViewerIdentity,
  caseEntry = false,
) {
  const viewer = lockedViewer ?? (await transaction.select(viewerIdentityColumns)
    .from(user).where(eq(user.id, binding.userId)))[0];
  if (!viewer) fail('WORKSPACE_REQUIRED');
  const locked = caseEntry && membership.role === 'staff'
    ? await lockStaffCaseEntryEligibility(transaction, binding.userId) : undefined;
  const eligibility = locked ? locked.eligibility : await lockWorkspaceCaseEligibility(transaction, binding.userId);
  const generalSupport = await readGeneralSupportCapabilities(transaction, membership, locked?.generalApproval);
  const admission: Omit<WorkspaceAdmission, 'sessionPolicy'> = {
    viewer: { ...viewer, sessionId: binding.sessionId, fullName: viewer.fullName.trim() || null },
    membership: { role: membership.role, state: 'active', revision: membership.revision },
    capabilities: { ...generalSupport, caseConversations: eligibility !== null,
      manageCaseConversations: eligibility?.canManageSupport === true && membership.role === 'admin' },
  };
  return { admission, eligibility };
}

export async function readWorkspaceAdmission(headers: Headers): Promise<WorkspaceAdmission> {
  return withWorkspaceActor(headers, {}, async context => {
    if (!context.membership) fail('WORKSPACE_REQUIRED');
    const { admission } = await readAdmission(context.transaction, context.binding, context.membership);
    await context.assertLive();
    return { ...admission, sessionPolicy: context.sessionPolicy };
  });
}

type WorkspaceSessionReadContext = {
  transaction: WorkspaceTransaction;
  binding: CurrentSessionBinding;
  viewer: ViewerIdentity;
  session: Awaited<ReturnType<typeof lockResourceSessionAccess>>;
};

/** Holds the exact native session, current policy and factor facts for one read. */
export async function withWorkspaceSessionRead<Result>(
  headers: Headers,
  read: (context: WorkspaceSessionReadContext) => Promise<Result>,
): Promise<Result> {
  const binding = await resolveCurrentSession(new Headers(headers));
  return withBoundWorkspaceSessionRead(binding, read);
}

/** The native binding may be reused within one request. Each call locks and
 * rechecks the current session, policy and factor on its own transaction. */
export async function withBoundWorkspaceSessionRead<Result>(
  binding: CurrentSessionBinding,
  read: (context: WorkspaceSessionReadContext) => Promise<Result>,
  expectedViewer?: Pick<CurrentSessionBinding, 'userId' | 'sessionId'>,
): Promise<Result> {
  if (expectedViewer && (binding.userId !== expectedViewer.userId || binding.sessionId !== expectedViewer.sessionId)) {
    fail('WORKSPACE_CHANGED', 'CONFLICT');
  }
  try {
    return await getDatabase().transaction(async transaction => {
      await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true),
        set_config('statement_timeout', '10s', true)`);
      const [viewer] = await transaction.select(viewerIdentityColumns).from(user).where(eq(user.id, binding.userId)).for('share');
      const session = await lockResourceSessionAccess(transaction, binding, selectApplicationSessionPolicy);
      if (!viewer) fail('WORKSPACE_REQUIRED');
      return read({ transaction, binding, viewer, session });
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
    const membership = await lockActiveMembershipForRead(context.transaction, context.binding.userId);
    return read({ ...context, membership });
  });
}

export async function readOverviewCounts(transaction: WorkspaceTransaction): Promise<WorkspaceOverview> {
  const result = await transaction.execute(sql`SELECT
    (SELECT count(*)::int FROM staff_workspace_membership WHERE state='active') AS active_members,
    (SELECT count(*)::int FROM staff_workspace_invitation WHERE state='pending' AND expires_at>clock_timestamp()) AS pending_invitations`);
  const row = result.rows[0];
  return { activeMembers: Number(row.active_members), pendingInvitations: Number(row.pending_invitations) };
}

export async function readWorkspaceSummary(transaction: WorkspaceTransaction, binding: CurrentSessionBinding,
  membership: Membership, eligibility: StaffAccess | null, assertSessionAccess: () => Promise<unknown>): Promise<WorkspaceSummary> {
  const admin = membership.role === 'admin';
  const scope = admin && eligibility?.canManageSupport ? 'manager' : 'staff';
  const conversationsShown = eligibility ? await countStaffCasePage(transaction, eligibility, scope, assertSessionAccess) : null;
  const counts = admin ? await readOverviewCounts(transaction) : { activeMembers: null, pendingInvitations: null };
  return { viewer: { userId: binding.userId, sessionId: binding.sessionId }, ...counts, conversationsShown };
}

export async function readWorkspaceMembersPage(transaction: WorkspaceTransaction, binding: CurrentSessionBinding,
  input: PageInput & { limit: number }, onQueryError?: (error: unknown) => never): Promise<WorkspaceMembersPage> {
  const query = transaction.select({ userId: workspaceMembership.userId, role: workspaceMembership.role,
    state: workspaceMembership.state, revision: workspaceMembership.revision,
    fullName: user.name, email: user.email, emailVerified: user.emailVerified,
    canHandleCaseConversations: sql<boolean>`coalesce(${workspaceMembership.state}='active' AND ${staffAccess.status}='active' AND ${staffAccess.canHandleSupport},false)` }).from(workspaceMembership)
    .innerJoin(user, eq(user.id, workspaceMembership.userId))
    .leftJoin(staffAccess, eq(staffAccess.userId, workspaceMembership.userId))
    .where(input.after ? gt(workspaceMembership.userId, input.after) : undefined)
    .orderBy(asc(workspaceMembership.userId)).limit(input.limit + 1);
  const rows = await (onQueryError ? query.catch(onQueryError) : query);
  const members: WorkspaceMember[] = rows.slice(0, input.limit).map(row => ({ ...row, fullName: row.fullName.trim() || null }));
  return { viewer: { userId: binding.userId, sessionId: binding.sessionId }, members,
    nextAfter: rows.length > input.limit ? members.at(-1)!.userId : null };
}

class MembersPageReadError extends APIError {
  constructor() {
    super('SERVICE_UNAVAILABLE', { code: 'WORKSPACE_UNAVAILABLE' });
  }
}

export async function readWorkspaceEntry(headers: Headers, value: unknown = {}): Promise<WorkspaceEntry> {
  const input = object(value, ['case', 'members', 'overview']);
  const includeMembers = input.members === true;
  const includeOverview = input.overview === true;
  if (Object.keys(input).length > 1 || (Object.hasOwn(input, 'members') && !includeMembers)
    || (Object.hasOwn(input, 'overview') && !includeOverview)) fail('INVALID_REQUEST', 'BAD_REQUEST');
  const caseInput = input.case === undefined ? undefined : object(input.case, ['taxFilingCaseId']);
  const taxFilingCaseId = caseInput?.taxFilingCaseId === undefined ? undefined : uuid(caseInput.taxFilingCaseId);
  const readCase = caseInput === undefined ? undefined : await loadEntryCaseReader(taxFilingCaseId ?? null);
  return withWorkspaceRead(headers, async ({ transaction, binding, viewer, membership, session }) => {
    const initial = await session.readStatus();
    if (initial.reason !== null) return { sessionPolicy: initial, admission: null };
    const { admission, eligibility } = await readAdmission(transaction, binding, membership, viewer, readCase !== undefined);
    const caseRead = !readCase || !eligibility ? undefined : await readEntryCase(readCase, { transaction, actor: binding,
      async assertSessionAccess() { await session.assertCurrent(); },
    }, eligibility, admission.capabilities.manageCaseConversations ? 'manager' : 'staff');
    let membersPage: WorkspaceMembersPage | undefined;
    if (includeMembers && membership.role === 'admin') {
      const beforePage = await session.readStatus();
      if (beforePage.reason !== null) return { sessionPolicy: beforePage, admission: null };
      membersPage = await readWorkspaceMembersPage(transaction, binding, { limit: 50 }, () => {
        throw new MembersPageReadError();
      });
    }
    let overviewSummary: WorkspaceSummary | undefined;
    if (includeOverview && (membership.role === 'admin' || eligibility)) {
      const beforeSummary = await session.readStatus();
      if (beforeSummary.reason !== null) return { sessionPolicy: beforeSummary, admission: null };
      try {
        overviewSummary = await transaction.transaction(savepoint =>
          readWorkspaceSummary(savepoint, binding, membership, eligibility, session.assertCurrent));
      } catch {
        // Overview can retry its summary independently of Workspace admission.
      }
    }
    const sessionPolicy = await session.readStatus();
    if (sessionPolicy.reason !== null) return { sessionPolicy, admission: null };
    const entry = { sessionPolicy, admission: { ...admission, sessionPolicy }, ...(caseRead ? { case: caseRead } : {}),
      ...(overviewSummary ? { overviewSummary } : {}) };
    if (membersPage) {
      const combined = { ...entry, membersPage };
      // Preserve the Workspace client's default response budget for the bundle.
      if (new TextEncoder().encode(JSON.stringify({ data: combined })).byteLength <= 262_144) return combined;
    }
    return entry;
  }).catch(error => {
    if (!(error instanceof MembersPageReadError)) throw error;
    // The failed query rolled back. Admit the shell using fresh native and
    // Workspace checks before the Members page tries its guarded endpoint.
    return readWorkspaceEntry(headers);
  });
}

type EntryCaseReader = {
  kind: WorkspaceEntryCase['kind'];
  read(actor: ActorContext, eligibility: StaffAccess, scope: 'staff' | 'manager'): Promise<WorkspaceEntryCase>;
};

async function loadEntryCaseReader(taxFilingCaseId: string | null): Promise<EntryCaseReader> {
  if (taxFilingCaseId === null) {
    const { readWorkspaceCaseInbox } = await import('../tax-filing-cases/case-lists');
    return { kind: 'inbox', async read(actor, eligibility, scope) {
      return { kind: 'inbox', data: await readWorkspaceCaseInbox(actor, eligibility, scope) };
    } };
  }
  const { readWorkspaceCaseConversation } = await import('../tax-filing-cases/conversations');
  return { kind: 'conversation', async read(actor, eligibility, scope) {
    const workspace = await readWorkspaceCaseConversation(actor, eligibility, scope, taxFilingCaseId);
    return { kind: 'conversation', data: { viewerUserId: actor.actor.userId, workspace } };
  } };
}

async function readEntryCase(reader: EntryCaseReader, actor: ActorContext, eligibility: StaffAccess,
  scope: 'staff' | 'manager'): Promise<WorkspaceEntryCase | undefined> {
  try {
    return await reader.read(actor, eligibility, scope);
  } catch (error) {
    // Domain denials and conflicts leave this transaction usable. If the
    // policy timer elapsed, let the final status read drive the lock screen.
    if (isAPIError(error)) {
      if (error.body?.code === 'TAX_FILING_CASE_ACCESS_DENIED') return { kind: reader.kind, status: 403 };
      if (error.body?.code === 'TAX_FILING_CASE_ACCESS_CHANGED') return { kind: reader.kind, status: 409 };
      if (error.body?.code === 'SESSION_IDLE_EXPIRED' || error.body?.code === 'SESSION_ABSOLUTE_EXPIRED') return;
    }
    throw error;
  }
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
