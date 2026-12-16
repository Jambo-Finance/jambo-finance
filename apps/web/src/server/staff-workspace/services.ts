import 'server-only';

import { randomBytes } from 'node:crypto';
import { and, eq, gt, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { user } from '../../database/authentication';
import { auditEvent } from '../../database/audit-events';
import { staffAccess } from '../../database/staff-access';
import { workspaceMembership, workspaceInvitation, workspaceAdminRemoval, workspaceEvent } from '../../database/staff-workspace';
import { getDatabase } from '../database';
import { databaseNow, hasRetainedFounderEvidence, lockWorkspaceCaseEligibility, readOverviewCounts, readWorkspaceAdmission, readWorkspaceEntry, readWorkspaceMembersPage, readWorkspaceSummary, withWorkspaceActor, withWorkspaceRead, withWorkspaceSessionRead, type WorkspaceContext, type WorkspaceTransaction } from './access';
import type { AdminRemoval, Invitation, InvitationIssue, InvitationStatus, WorkspaceCaseStaffNoticePage, WorkspaceOverview, WorkspaceSummary } from './contracts';
import { email, fail, hash, object, payloadHash, revision, text, uuid } from './validation';

const invitationLifetimeMs = 48 * 60 * 60 * 1000;
type InviteRow = typeof workspaceInvitation.$inferSelect;
type RemovalRow = typeof workspaceAdminRemoval.$inferSelect;

function invitationDto(row: InviteRow, now: Date): Invitation {
  return { id: row.id, email: row.email, role: 'staff',
    state: row.state === 'pending' && row.expiresAt <= now ? 'expired' : row.state,
    canHandleCaseConversations: row.canHandleCaseConversations, invitedByUserId: row.invitedByUserId,
    acceptedByUserId: row.acceptedByUserId, revision: row.revision,
    expiresAt: row.expiresAt.toISOString(), createdAt: row.createdAt.toISOString() };
}
type Identity = { userId: string; fullName: string; email: string };
function identityDto(person: Identity) { return { ...person, fullName: person.fullName.trim() || null }; }
function removalDto(row: RemovalRow, requestedBy: Identity, target: Identity): AdminRemoval {
  return { ...row, createdAt: row.createdAt.toISOString(), respondedAt: row.respondedAt?.toISOString() ?? null,
    requestedBy: identityDto(requestedBy), target: identityDto(target) };
}
async function removalProjection(transaction: WorkspaceTransaction, row: RemovalRow): Promise<AdminRemoval> {
  const people = await transaction.select({ userId: user.id, fullName: user.name, email: user.email })
    .from(user).where(inArray(user.id, [row.requestedByUserId, row.targetUserId]));
  const requestedBy = people.find(person => person.userId === row.requestedByUserId);
  const target = people.find(person => person.userId === row.targetUserId);
  if (!requestedBy || !target) fail('WORKSPACE_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  return removalDto(row, requestedBy, target);
}
function page(value: unknown, ids = false) {
  const input = object(value ?? {}, ['after', 'limit']);
  const limit = input.limit ?? 25;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50) fail('INVALID_REQUEST', 'BAD_REQUEST');
  return { limit, after: input.after === undefined ? undefined : ids ? uuid(input.after) : text(input.after, 256) };
}
function invitationToken(value: unknown) {
  const token = text(value, 43);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) fail('INVITATION_INVALID');
  return token;
}
type StaffInvitationStart =
  | { state: 'pending'; screen: 'sign-in' | 'registration'; email: string }
  | { state: 'accepted' }
  | { state: 'unavailable' };

/** Only a current pending invitation supplies a recipient address. */
export async function readStaffInvitationStart(token: string): Promise<StaffInvitationStart> {
  if (token.length !== 43 || !/^[A-Za-z0-9_-]{43}$/.test(token)) return { state: 'unavailable' };
  const inviter = alias(workspaceMembership, 'invitation_admin');
  const acceptedMembership = alias(workspaceMembership, 'invitation_recipient');
  const [invitation] = await getDatabase().select({
    state: workspaceInvitation.state, email: workspaceInvitation.email, hasAccount: sql<boolean>`${user.id} IS NOT NULL`,
  })
    .from(workspaceInvitation)
    .leftJoin(inviter, and(eq(inviter.userId, workspaceInvitation.invitedByUserId),
      eq(inviter.role, 'admin'), eq(inviter.state, 'active')))
    .leftJoin(acceptedMembership, and(eq(acceptedMembership.userId, workspaceInvitation.acceptedByUserId),
      eq(acceptedMembership.role, 'staff'), eq(acceptedMembership.state, 'active')))
    .leftJoin(user, eq(user.email, workspaceInvitation.email))
    .where(and(eq(workspaceInvitation.tokenHash, hash(token)), or(
      and(eq(workspaceInvitation.state, 'pending'), isNotNull(inviter.userId), gt(workspaceInvitation.expiresAt, sql`clock_timestamp()`)),
      and(eq(workspaceInvitation.state, 'accepted'), isNotNull(acceptedMembership.userId)),
    )));
  if (invitation?.state === 'pending') {
    return { state: 'pending', screen: invitation.hasAccount ? 'sign-in' : 'registration', email: invitation.email };
  }
  return { state: invitation?.state === 'accepted' ? 'accepted' : 'unavailable' };
}

async function invitationById(transaction: WorkspaceTransaction, id: string, lock = false): Promise<InviteRow> {
  const query = transaction.select().from(workspaceInvitation).where(eq(workspaceInvitation.id, id));
  const [row] = lock ? await query.for('update') : await query;
  if (!row) fail('INVITATION_INVALID');
  return row;
}
async function removalById(transaction: WorkspaceTransaction, id: string, lock = false): Promise<RemovalRow> {
  const query = transaction.select().from(workspaceAdminRemoval).where(eq(workspaceAdminRemoval.id, id));
  const [row] = lock ? await query.for('update') : await query;
  if (!row) fail('WORKSPACE_CHANGED', 'CONFLICT');
  return row;
}
async function previous(context: WorkspaceContext, requestId: string, action: string, payload: unknown) {
  const [event] = await context.transaction.select().from(workspaceEvent).where(and(
    eq(workspaceEvent.actorUserId, context.binding.userId), eq(workspaceEvent.requestId, requestId)));
  if (event && (event.action !== action || event.payloadHash !== payloadHash(payload))) fail('REQUEST_KEY_REUSED', 'CONFLICT');
  return event;
}
async function record(context: WorkspaceContext, input: {
  requestId: string; action: string; payload: unknown; resourceId: string; revision: number; targetUserId?: string; reason?: string;
}) {
  // Omit operator provenance columns: the normal web role cannot insert them.
  await context.transaction.execute(sql`INSERT INTO staff_workspace_event
    (actor_user_id,actor_session_id,target_user_id,request_id,action,payload_hash,resource_id,revision,reason)
    VALUES (${context.binding.userId},${context.binding.sessionId},${input.targetUserId ?? null},
      ${input.requestId},${input.action},${payloadHash(input.payload)},${input.resourceId},${input.revision},${input.reason ?? null})`);
}
async function suspendCaseEligibility(context: WorkspaceContext, targetUserId: string, requestId: string) {
  const [current] = await context.transaction.select().from(staffAccess).where(eq(staffAccess.userId, targetUserId)).for('update');
  if (!current || current.status === 'suspended') return;
  if (current.revision >= 2147483647) fail('WORKSPACE_CHANGED', 'CONFLICT');
  await context.transaction.update(staffAccess).set({ status: 'suspended', revision: current.revision + 1,
    updatedAt: sql`clock_timestamp()` }).where(eq(staffAccess.userId, targetUserId));
  await context.transaction.insert(auditEvent).values({ actorKind: 'user', actorUserId: context.binding.userId,
    actorSessionId: context.binding.sessionId, subjectUserId: targetUserId, action: 'staff.suspended', requestId,
    previousRevision: current.revision, revision: current.revision + 1, staffStatus: 'suspended',
    canHandleSupport: current.canHandleSupport, canManageSupport: current.canManageSupport });
}
async function revokeMembership(context: WorkspaceContext, targetUserId: string, expected: number, requestId: string) {
  const [membership] = await context.transaction.select().from(workspaceMembership)
    .where(eq(workspaceMembership.userId, targetUserId)).for('update');
  if (!membership || membership.state !== 'active' || membership.revision !== expected) fail('WORKSPACE_CHANGED', 'CONFLICT');
  await context.assertLive();
  await suspendCaseEligibility(context, targetUserId, requestId);
  await context.transaction.update(workspaceMembership).set({ state: 'revoked', revision: expected + 1,
    updatedAt: sql`clock_timestamp()` }).where(eq(workspaceMembership.userId, targetUserId));
  return { userId: targetUserId, state: 'revoked' as const, revision: expected + 1 };
}

export function createStaffWorkspaceServices() {
  return {
    admission: readWorkspaceAdmission,
    entry: readWorkspaceEntry,

    async overview(headers: Headers): Promise<WorkspaceOverview> {
      return withWorkspaceActor(headers, { admin: true }, ({ transaction }) => readOverviewCounts(transaction));
    },

    async summary(headers: Headers): Promise<WorkspaceSummary> {
      return withWorkspaceRead(headers, async ({ transaction, binding, membership, session }) => {
        await session.assertCurrent();
        const eligibility = await lockWorkspaceCaseEligibility(transaction, binding.userId);
        const summary = await readWorkspaceSummary(transaction, binding, membership, eligibility, session.assertCurrent);
        await session.assertCurrent();
        return summary;
      });
    },

    async listCaseStaffNotices(headers: Headers, value: unknown = {}): Promise<WorkspaceCaseStaffNoticePage> {
      const input = object(value, ['afterId', 'limit']);
      const limit = input.limit === undefined ? 10 : input.limit;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 25) fail('INVALID_REQUEST', 'BAD_REQUEST');
      const afterId = input.afterId === undefined ? undefined : uuid(input.afterId);
      return withWorkspaceRead(headers, async ({ transaction, binding, membership, session }) => {
        await session.assertCurrent();
        const eligibility = await lockWorkspaceCaseEligibility(transaction, binding.userId);
        if (!eligibility) fail('WORKSPACE_REQUIRED');
        const { readWorkspaceCaseStaffNotices } = await import('../tax-filing-cases/staff-notices');
        const result = await readWorkspaceCaseStaffNotices({
          transaction, actor: binding,
          async assertSessionAccess() { await session.assertCurrent(); },
        }, eligibility, { role: membership.role, revision: membership.revision }, {
          limit, ...(afterId ? { afterId } : {}),
        });
        await session.assertCurrent();
        return result;
      });
    },

    async listMembers(headers: Headers, value: unknown = {}) {
      const input = page(value);
      return withWorkspaceRead(headers, async ({ transaction, binding, membership, session }) => {
        await session.assertCurrent();
        if (membership.role !== 'admin') fail('WORKSPACE_ADMIN_REQUIRED');
        const result = await readWorkspaceMembersPage(transaction, binding, input);
        await session.assertCurrent();
        return result;
      });
    },

    async listInvitations(headers: Headers, value: unknown = {}) {
      const input = page(value, true);
      return withWorkspaceActor(headers, { admin: true }, async context => {
        const rows = await context.transaction.select().from(workspaceInvitation)
          .where(input.after ? gt(workspaceInvitation.id, input.after) : undefined)
          .orderBy(workspaceInvitation.id).limit(input.limit + 1);
        const now = await databaseNow(context.transaction);
        const invitations = rows.slice(0, input.limit).map(row => invitationDto(row, now));
        return { invitations, nextAfter: rows.length > input.limit ? invitations.at(-1)!.id : null };
      });
    },

    async invite(headers: Headers, value: unknown): Promise<InvitationIssue> {
      const input = object(value, ['email', 'canHandleCaseConversations', 'requestId']);
      const recipient = email(input.email), requestId = uuid(input.requestId);
      if (input.canHandleCaseConversations !== undefined && typeof input.canHandleCaseConversations !== 'boolean') fail('INVALID_REQUEST', 'BAD_REQUEST');
      const permission = input.canHandleCaseConversations === true;
      const payload = { email: recipient, canHandleCaseConversations: permission };
      return withWorkspaceActor(headers, { write: true, admin: true }, async context => {
        const retry = await previous(context, requestId, 'invitation.created', payload);
        if (retry) return { invitation: invitationDto(await invitationById(context.transaction, retry.resourceId), await databaseNow(context.transaction)), delivery: null, replayed: true };
        const [account] = await context.transaction.select({ id: user.id }).from(user).where(eq(user.email, recipient));
        if (account) {
          const [member] = await context.transaction.select().from(workspaceMembership).where(eq(workspaceMembership.userId, account.id));
          if (member?.state === 'active' || await hasRetainedFounderEvidence(context.transaction, account.id)) fail('MEMBERSHIP_ALREADY_ACTIVE', 'CONFLICT');
        }
        const [pending] = await context.transaction.select().from(workspaceInvitation)
          .where(and(eq(workspaceInvitation.email, recipient), eq(workspaceInvitation.state, 'pending')));
        if (pending) fail(pending.expiresAt <= await databaseNow(context.transaction) ? 'INVITATION_EXPIRED' : 'INVITATION_ALREADY_PENDING', 'CONFLICT');
        const token = randomBytes(32).toString('base64url'), now = await databaseNow(context.transaction);
        await context.assertLive();
        const [created] = await context.transaction.insert(workspaceInvitation).values({ email: recipient,
          tokenHash: hash(token), canHandleCaseConversations: permission, invitedByUserId: context.binding.userId,
          expiresAt: new Date(now.getTime() + invitationLifetimeMs) }).returning();
        await record(context, { requestId, action: 'invitation.created', payload, resourceId: created.id, revision: 1 });
        return { invitation: invitationDto(created, now), replayed: false, delivery: { token, email: recipient, invitationId: created.id, expiresAt: created.expiresAt.toISOString() } };
      });
    },

    async resendInvitation(headers: Headers, value: unknown): Promise<InvitationIssue> {
      const input = object(value, ['invitationId', 'expectedRevision', 'requestId']);
      const id = uuid(input.invitationId), expected = revision(input.expectedRevision), requestId = uuid(input.requestId);
      const payload = { invitationId: id, expectedRevision: expected };
      return withWorkspaceActor(headers, { write: true, admin: true }, async context => {
        const retry = await previous(context, requestId, 'invitation.resent', payload);
        const row = await invitationById(context.transaction, id, true), now = await databaseNow(context.transaction);
        if (retry) return { invitation: invitationDto(row, now), delivery: null, replayed: true };
        if (row.state !== 'pending' || row.revision !== expected) fail('WORKSPACE_CHANGED', 'CONFLICT');
        const token = randomBytes(32).toString('base64url');
        await context.assertLive();
        const [changed] = await context.transaction.update(workspaceInvitation).set({ tokenHash: hash(token),
          expiresAt: new Date(now.getTime() + invitationLifetimeMs), revision: expected + 1,
          updatedAt: sql`clock_timestamp()` }).where(eq(workspaceInvitation.id, id)).returning();
        await record(context, { requestId, action: 'invitation.resent', payload, resourceId: id, revision: changed.revision });
        return { invitation: invitationDto(changed, now), replayed: false, delivery: { token, email: changed.email, invitationId: id, expiresAt: changed.expiresAt.toISOString() } };
      });
    },

    async cancelInvitation(headers: Headers, value: unknown) {
      const input = object(value, ['invitationId', 'expectedRevision', 'requestId']);
      const id = uuid(input.invitationId), expected = revision(input.expectedRevision), requestId = uuid(input.requestId);
      const payload = { invitationId: id, expectedRevision: expected };
      return withWorkspaceActor(headers, { write: true, admin: true }, async context => {
        const retry = await previous(context, requestId, 'invitation.cancelled', payload);
        const row = await invitationById(context.transaction, id, true);
        if (retry) return invitationDto(row, await databaseNow(context.transaction));
        if (row.state !== 'pending' || row.revision !== expected) fail('WORKSPACE_CHANGED', 'CONFLICT');
        await context.assertLive();
        const [changed] = await context.transaction.update(workspaceInvitation).set({ state: 'cancelled',
          revision: expected + 1, updatedAt: sql`clock_timestamp()` }).where(eq(workspaceInvitation.id, id)).returning();
        await record(context, { requestId, action: 'invitation.cancelled', payload, resourceId: id, revision: changed.revision });
        return invitationDto(changed, await databaseNow(context.transaction));
      });
    },

    async invitationStatus(headers: Headers, value: unknown): Promise<InvitationStatus> {
      const input = object(value, ['token']);
      const tokenHash = hash(invitationToken(input.token));
      return withWorkspaceSessionRead(headers, async ({ transaction, binding, session }) => {
        const viewer = { userId: binding.userId, sessionId: binding.sessionId };
        const [account] = await transaction.select({ email: user.email, emailVerified: user.emailVerified })
          .from(user).where(eq(user.id, viewer.userId));
        if (!account?.emailVerified) {
          await session.readStatus();
          return { state: 'setup-required', viewer };
        }
        const [membership] = await transaction.select().from(workspaceMembership)
          .where(eq(workspaceMembership.userId, viewer.userId)).for('share');
        // A missing/replaced token and another recipient's token must produce
        // the same result for this viewer. No recipient metadata leaves here.
        const [invite] = await transaction.select({ state: workspaceInvitation.state,
          expiresAt: workspaceInvitation.expiresAt, acceptedByUserId: workspaceInvitation.acceptedByUserId,
          invitedByUserId: workspaceInvitation.invitedByUserId }).from(workspaceInvitation)
          .where(and(eq(workspaceInvitation.tokenHash, tokenHash), eq(workspaceInvitation.email, account.email.toLowerCase())))
          .for('share');
        if (!invite) {
          await session.readStatus();
          return { state: 'different-account', viewer };
        }
        let state: InvitationStatus['state'] = 'unavailable';
        if (invite.state === 'accepted' && invite.acceptedByUserId === viewer.userId
          && membership?.role === 'staff' && membership.state === 'active') {
          state = 'accepted';
        } else if (invite.state === 'pending' && membership?.state !== 'active' && membership?.role !== 'admin'
          && !await hasRetainedFounderEvidence(transaction, viewer.userId)) {
          const [inviter] = await transaction.select().from(workspaceMembership)
            .where(eq(workspaceMembership.userId, invite.invitedByUserId)).for('share');
          const [eligibility] = await transaction.select().from(staffAccess)
            .where(eq(staffAccess.userId, viewer.userId)).for('share');
          if (inviter?.state === 'active' && inviter.role === 'admin' && !eligibility?.canManageSupport
            && (membership?.revision ?? 0) < 2147483646 && (eligibility?.revision ?? 0) < 2147483646) state = 'eligible';
        }
        const current = await session.readStatus();
        if (state === 'eligible' && current.serverNow && invite.expiresAt <= new Date(current.serverNow)) {
          state = 'unavailable';
        }
        if (state !== 'unavailable' && current.reason !== null) {
          state = current.state === 'setup-required' ? 'setup-required' : 'sign-in-required';
        }
        return { state, viewer };
      });
    },

    async acceptInvitation(headers: Headers, value: unknown) {
      const input = object(value, ['token', 'requestId', 'viewer']);
      const requestId = uuid(input.requestId), tokenHash = hash(invitationToken(input.token)), payload = { tokenHash };
      const expected = input.viewer === undefined ? null : object(input.viewer, ['userId', 'sessionId']);
      if (expected && (text(expected.userId, 256) !== expected.userId || text(expected.sessionId, 256) !== expected.sessionId)) {
        fail('INVALID_REQUEST', 'BAD_REQUEST');
      }
      return withWorkspaceActor(headers, { write: true, allowUnenrolled: true,
        async discoverUsers(transaction) {
          const [invitation] = await transaction.select().from(workspaceInvitation).where(eq(workspaceInvitation.tokenHash, tokenHash));
          return invitation ? [invitation.invitedByUserId] : [];
        } }, async context => {
        if (expected && (expected.userId !== context.binding.userId || expected.sessionId !== context.binding.sessionId)) {
          fail('WORKSPACE_CHANGED', 'CONFLICT');
        }
        const retry = await previous(context, requestId, 'invitation.accepted', payload);
        const [row] = await context.transaction.select().from(workspaceInvitation)
          .where(eq(workspaceInvitation.tokenHash, tokenHash)).for('update');
        if (!row) fail('INVITATION_INVALID');
        const [account] = await context.transaction.select().from(user).where(eq(user.id, context.binding.userId));
        if (!account || account.email.toLowerCase() !== row.email) fail('INVITATION_RECIPIENT_MISMATCH');
        if (retry) {
          if (row.state !== 'accepted' || row.acceptedByUserId !== account.id || context.membership?.state !== 'active'
            || context.membership.role !== 'staff') fail('WORKSPACE_REQUIRED');
          return { userId: account.id, sessionId: context.binding.sessionId, role: 'staff' as const,
            state: 'active' as const, revision: context.membership.revision, replayed: true };
        }
        if (row.state !== 'pending') fail('INVITATION_INVALID');
        const now = await databaseNow(context.transaction);
        if (row.expiresAt <= now) fail('INVITATION_EXPIRED');
        const [inviter] = await context.transaction.select().from(workspaceMembership)
          .where(eq(workspaceMembership.userId, row.invitedByUserId)).for('share');
        if (inviter?.state !== 'active' || inviter.role !== 'admin') fail('INVITATION_INVALID');
        if (context.membership?.state === 'active' || context.membership?.role === 'admin'
          || await hasRetainedFounderEvidence(context.transaction, account.id)) fail('MEMBERSHIP_ALREADY_ACTIVE', 'CONFLICT');
        const nextRevision = (context.membership?.revision ?? 0) + 1;
        if (nextRevision >= 2147483647) fail('WORKSPACE_CHANGED', 'CONFLICT');
        const [eligibility] = await context.transaction.select().from(staffAccess).where(eq(staffAccess.userId, account.id)).for('update');
        if (eligibility?.canManageSupport) fail('MEMBERSHIP_ALREADY_ACTIVE', 'CONFLICT');
        const eligibilityRevision = (eligibility?.revision ?? 0) + 1;
        if (eligibilityRevision >= 2147483647) fail('WORKSPACE_CHANGED', 'CONFLICT');
        await context.assertLive();
        if (row.expiresAt <= await databaseNow(context.transaction)) fail('INVITATION_EXPIRED');
        // The row also selects staff timing. Only the explicitly invited ordinary
        // conversation capability is granted; management and tax powers are absent.
        // Omit protected management/role columns entirely. The reviewed runtime
        // can use default ordinary values without INSERT/UPDATE rights on them.
        await context.transaction.execute(sql`INSERT INTO staff_access(user_id,status,can_handle_support,revision)
          VALUES(${account.id},'active',${row.canHandleCaseConversations},${eligibilityRevision})
          ON CONFLICT(user_id) DO UPDATE SET status='active',can_handle_support=EXCLUDED.can_handle_support,
          revision=EXCLUDED.revision,updated_at=clock_timestamp()`);
        await context.transaction.insert(auditEvent).values({ actorKind: 'user', actorUserId: account.id,
          actorSessionId: context.binding.sessionId, subjectUserId: account.id, action: 'staff.approved', requestId,
          previousRevision: eligibility?.revision, revision: eligibilityRevision, staffStatus: 'active',
          canHandleSupport: row.canHandleCaseConversations, canManageSupport: false });
        await context.transaction.execute(sql`INSERT INTO staff_workspace_membership(user_id,state,revision)
          VALUES(${account.id},'active',${nextRevision}) ON CONFLICT(user_id) DO UPDATE
          SET state='active',revision=EXCLUDED.revision,updated_at=clock_timestamp()`);
        await context.transaction.update(workspaceInvitation).set({ state: 'accepted', acceptedByUserId: account.id,
          revision: row.revision + 1, updatedAt: sql`clock_timestamp()` }).where(eq(workspaceInvitation.id, row.id));
        await record(context, { requestId, action: 'invitation.accepted', payload, resourceId: row.id,
          revision: nextRevision, targetUserId: account.id });
        return { userId: account.id, sessionId: context.binding.sessionId, role: 'staff' as const,
          state: 'active' as const, revision: nextRevision, replayed: false };
      });
    },

    async revokeStaff(headers: Headers, value: unknown) {
      const input = object(value, ['targetUserId', 'expectedRevision', 'reason', 'requestId']);
      const target = text(input.targetUserId, 256), expected = revision(input.expectedRevision), reason = text(input.reason), requestId = uuid(input.requestId);
      const payload = { targetUserId: target, expectedRevision: expected, reason };
      return withWorkspaceActor(headers, { write: true, admin: true, discoverUsers: async () => [target] }, async context => {
        const retry = await previous(context, requestId, 'staff.revoked', payload);
        if (retry) return { userId: target, state: 'revoked' as const, revision: retry.revision };
        const [member] = await context.transaction.select().from(workspaceMembership).where(eq(workspaceMembership.userId, target));
        if (member?.role !== 'staff') fail('WORKSPACE_CHANGED', 'CONFLICT');
        const result = await revokeMembership(context, target, expected, requestId);
        await record(context, { requestId, action: 'staff.revoked', payload, resourceId: target, revision: result.revision, targetUserId: target, reason });
        return result;
      });
    },

    async listAdminRemovalRequests(headers: Headers, value: unknown = {}) {
      const input = page(value, true);
      return withWorkspaceActor(headers, { admin: true }, async context => {
        const requester = alias(user, 'workspace_requester'), target = alias(user, 'workspace_target');
        const rows = await context.transaction.select({ request: workspaceAdminRemoval,
          requestedBy: { userId: requester.id, fullName: requester.name, email: requester.email },
          target: { userId: target.id, fullName: target.name, email: target.email } }).from(workspaceAdminRemoval)
          .innerJoin(requester, eq(requester.id, workspaceAdminRemoval.requestedByUserId))
          .innerJoin(target, eq(target.id, workspaceAdminRemoval.targetUserId))
          .where(input.after ? gt(workspaceAdminRemoval.id, input.after) : undefined)
          .orderBy(workspaceAdminRemoval.id).limit(input.limit + 1);
        const requests = rows.slice(0, input.limit).map(row => removalDto(row.request, row.requestedBy, row.target));
        return { requests, nextAfter: rows.length > input.limit ? requests.at(-1)!.id : null };
      });
    },

    async requestAdminRemoval(headers: Headers, value: unknown) {
      const input = object(value, ['targetUserId', 'expectedRevision', 'reason', 'requestId']);
      const target = text(input.targetUserId, 256), expected = revision(input.expectedRevision), reason = text(input.reason), requestId = uuid(input.requestId);
      const payload = { targetUserId: target, expectedRevision: expected, reason };
      return withWorkspaceActor(headers, { write: true, admin: true, discoverUsers: async () => [target] }, async context => {
        if (target === context.binding.userId) fail('ADMIN_SELF_REMOVAL', 'BAD_REQUEST');
        const retry = await previous(context, requestId, 'admin.removal_requested', payload);
        if (retry) return removalProjection(context.transaction, await removalById(context.transaction, retry.resourceId));
        const [member] = await context.transaction.select().from(workspaceMembership).where(eq(workspaceMembership.userId, target)).for('share');
        if (member?.role !== 'admin' || member.state !== 'active' || member.revision !== expected) fail('WORKSPACE_CHANGED', 'CONFLICT');
        const [pending] = await context.transaction.select({ id: workspaceAdminRemoval.id }).from(workspaceAdminRemoval)
          .where(and(eq(workspaceAdminRemoval.requestedByUserId, context.binding.userId), eq(workspaceAdminRemoval.targetUserId, target), eq(workspaceAdminRemoval.state, 'pending')));
        if (pending) fail('WORKSPACE_CHANGED', 'CONFLICT');
        await context.assertLive();
        const [created] = await context.transaction.insert(workspaceAdminRemoval).values({ requestedByUserId: context.binding.userId,
          targetUserId: target, targetMembershipRevision: expected, reason }).returning();
        await record(context, { requestId, action: 'admin.removal_requested', payload, resourceId: created.id, revision: 1, targetUserId: target });
        return removalProjection(context.transaction, created);
      });
    },

    async respondToAdminRemoval(headers: Headers, value: unknown) {
      const input = object(value, ['removalRequestId', 'expectedRevision', 'consent', 'requestId']);
      const id = uuid(input.removalRequestId), expected = revision(input.expectedRevision), requestId = uuid(input.requestId);
      if (typeof input.consent !== 'boolean') fail('INVALID_REQUEST', 'BAD_REQUEST');
      const consent = input.consent, action = consent ? 'admin.removal_accepted' : 'admin.removal_rejected';
      const payload = { removalRequestId: id, expectedRevision: expected, consent };
      return withWorkspaceActor(headers, { write: true, admin: true,
        allowSelfRemovalCompletion: consent,
        async discoverUsers(transaction) { const row = await removalById(transaction, id); return [row.requestedByUserId, row.targetUserId]; } }, async context => {
        const retry = await previous(context, requestId, action, payload);
        const row = await removalById(context.transaction, id, true);
        if (row.targetUserId !== context.binding.userId) fail('WORKSPACE_ADMIN_REQUIRED');
        if (retry) return removalProjection(context.transaction, row);
        if (row.state !== 'pending' || row.revision !== expected) fail('WORKSPACE_CHANGED', 'CONFLICT');
        if (consent) {
          const [requester] = await context.transaction.select().from(workspaceMembership)
            .where(eq(workspaceMembership.userId, row.requestedByUserId)).for('share');
          if (requester?.role !== 'admin' || requester.state !== 'active') fail('WORKSPACE_CHANGED', 'CONFLICT');
          const admins = await context.transaction.select({ id: workspaceMembership.userId }).from(workspaceMembership)
            .where(and(eq(workspaceMembership.role, 'admin'), eq(workspaceMembership.state, 'active')));
          if (admins.length <= 1) fail('LAST_ADMIN', 'CONFLICT');
          await revokeMembership(context, row.targetUserId, row.targetMembershipRevision, requestId);
        } else await context.assertLive();
        const [changed] = await context.transaction.update(workspaceAdminRemoval).set({ state: consent ? 'accepted' : 'rejected',
          revision: expected + 1, respondedAt: sql`clock_timestamp()` }).where(eq(workspaceAdminRemoval.id, id)).returning();
        await record(context, { requestId, action, payload, resourceId: id, revision: changed.revision, targetUserId: row.targetUserId });
        return removalProjection(context.transaction, changed);
      });
    },
  };
}

export type StaffWorkspaceServices = ReturnType<typeof createStaffWorkspaceServices>;
