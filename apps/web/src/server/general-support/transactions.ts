import 'server-only';

import { eq, sql } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { workspaceMembership } from '../../database/staff-workspace';
import { generalSupportStaffAccess, generalSupportTicket } from '../../database/general-support';
import { getDatabase } from '../database';
import { recheckCurrentSession, resolveCurrentSession, type CurrentSessionBinding } from '../authentication/current-session';
import { lockResourceSessionAccess, recheckSessionAccess } from '../authentication/session-access';
import { selectApplicationSessionPolicy } from '../staff-session/policy-selection';
import { membershipWriteLock, recheckWorkspaceMembership } from '../staff-workspace/access';
import { fail as failWorkspace } from '../staff-workspace/validation';
import { generalSupportAuthority } from './capabilities';
import type { AccountContext, AccountTicketContext, GuestTicketProofProvider, Membership, OperationContext, StaffAccess, StaffAuthority, TicketContext, UserActor } from './contracts';
import { accessDenied, operationFailed, uuid, verifiedEmail } from './validation';

export function requireStaff(context: AccountContext, expectedRevision?: number, expectedMembershipRevision?: number): StaffAuthority {
  const authority = context.authorities.get(context.actor.userId);
  if (!authority || (expectedRevision !== undefined && authority.revision !== expectedRevision)
    || (expectedMembershipRevision !== undefined && authority.membershipRevision !== expectedMembershipRevision)) accessDenied();
  return authority;
}
export function requireRequester(context: TicketContext): void {
  const owns = context.actor.kind === 'user'
    ? context.ticket.requesterUserId === context.actor.userId
    : context.ticket.requesterGuestId === context.actor.guestId;
  if (!owns) accessDenied();
}

type AccountOptions = { mode?: 'requester' | 'staff' | 'admin'; targetStaffUserId?: string;
  creation?: boolean; writeEligibility?: boolean; expectedViewerUserId?: string };

/** Eligibility writers share the Workspace advisory lock, then sorted Auth user
 * NO KEY UPDATE locks. Readers use user -> session/policy -> membership -> general
 * approval -> ticket. No default-connection session lookup occurs under locks. */
export async function withAccount<Result extends object>(headers: Headers, options: AccountOptions,
  work: (context: AccountContext) => Promise<Result>,
) {
  const requestHeaders = new Headers(headers);
  try {
    const binding = await resolveCurrentSession(requestHeaders);
    if (options.expectedViewerUserId !== undefined && options.expectedViewerUserId !== binding.userId) accessDenied();
    const userIds = [...new Set([binding.userId, ...(options.targetStaffUserId ? [options.targetStaffUserId] : [])])].sort();
    return await getDatabase().transaction(async transaction => {
      await transaction.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await transaction.execute(sql`SET LOCAL statement_timeout = '10s'`);
      if (options.writeEligibility) await transaction.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${membershipWriteLock},0))`);
      let email = '';
      for (const id of userIds) {
        const [account] = await transaction.select({ id: user.id, email: user.email }).from(user)
          .where(eq(user.id, id)).for(options.creation || options.writeEligibility ? 'no key update' : 'share');
        if (!account) accessDenied();
        if (id === binding.userId) email = verifiedEmail(account.email);
      }
      const assertAccess = async () => {
        const current = await recheckCurrentSession(transaction, binding);
        if (!current.emailVerified) accessDenied();
        await recheckSessionAccess(transaction, binding, { policy: selectApplicationSessionPolicy, action: 'resource' });
        if (options.mode === 'staff' || options.mode === 'admin') {
          await recheckWorkspaceMembership(transaction, binding, options.mode === 'admin');
        }
      };
      await assertAccess();
      const memberships = new Map<string, Membership>();
      for (const id of userIds) {
        const [membership] = await transaction.select().from(workspaceMembership)
          .where(eq(workspaceMembership.userId, id)).for('share');
        if (membership) memberships.set(id, membership);
      }
      const staff = new Map<string, StaffAccess>();
      for (const id of userIds) {
        const [approval] = await transaction.select().from(generalSupportStaffAccess)
          .where(eq(generalSupportStaffAccess.userId, id)).for(options.writeEligibility ? 'update' : 'share');
        if (approval) staff.set(id, approval);
      }
      const authorities = new Map<string, StaffAuthority>();
      for (const id of userIds) {
        const authority = await generalSupportAuthority(transaction, memberships.get(id), staff.get(id));
        if (authority) authorities.set(id, authority);
      }
      const context: AccountContext = { transaction, actor: { kind: 'user', ...binding }, binding,
        staff, memberships, authorities, email, assertAccess };
      if (options.mode === 'staff' || options.mode === 'admin') {
        const authority = requireStaff(context);
        if (options.mode === 'admin' && authority.role !== 'admin') accessDenied();
      }
      const result = await work(context);
      await assertAccess();
      return { ...result, viewerUserId: binding.userId, viewerSessionId: binding.sessionId };
    }, { isolationLevel: 'read committed' });
  } catch (error) { operationFailed(error); }
}

export function withAccountTicket<Result extends object>(headers: Headers, ticketId: string,
  options: AccountOptions & { write: boolean }, work: (context: AccountTicketContext) => Promise<Result>,
) {
  return withAccount(headers, options, async context => {
    const [ticket] = await context.transaction.select().from(generalSupportTicket)
      .where(eq(generalSupportTicket.id, ticketId)).for(options.write ? 'update' : 'share');
    if (!ticket) accessDenied();
    await context.assertAccess();
    return work({ ...context, ticket });
  });
}

type RequesterTicketContext = TicketContext & { actor: UserActor; requesterName: string };

export async function withRequesterTicket<Result extends object>(
  headers: Headers, ticketId: string, request: { write: false } | { write: true; expectedViewerUserId: string | undefined },
  work: (context: RequesterTicketContext) => Promise<Result>,
) {
  try {
    const binding = await resolveCurrentSession(new Headers(headers));
    if (request.write && request.expectedViewerUserId !== binding.userId) accessDenied();
    return await getDatabase().transaction(async transaction => {
      await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`);
      const [account] = await transaction.select({ email: user.email, emailVerified: user.emailVerified, name: user.name })
        .from(user).where(eq(user.id, binding.userId)).for('share');
      if (!account) accessDenied();
      const email = verifiedEmail(account.email);
      if (!account.emailVerified) {
        // Recheck the exact native session before returning an email denial.
        await recheckCurrentSession(transaction, binding);
        accessDenied();
      }
      const session = await lockResourceSessionAccess(transaction, binding, selectApplicationSessionPolicy);
      const assertAccess = async () => { await session.assertCurrent(); };
      await assertAccess();
      const [ticket] = await transaction.select().from(generalSupportTicket)
        .where(eq(generalSupportTicket.id, ticketId)).for(request.write ? 'update' : 'share');
      if (!ticket) accessDenied();
      await assertAccess();
      // This operation authorizes by ownership. Notice delivery checks the
      // assignee's current eligibility separately on writes.
      const context: RequesterTicketContext = { transaction, ticket, email, assertAccess,
        actor: { kind: 'user', ...binding }, requesterName: account.name };
      requireRequester(context);
      const result = await work(context);
      await assertAccess();
      return { ...result, viewerUserId: binding.userId, viewerSessionId: binding.sessionId };
    }, { isolationLevel: 'read committed' });
  } catch (error) { operationFailed(error); }
}

type StaffTicketReadContext = Pick<TicketContext, 'transaction' | 'assertAccess'> & {
  binding: CurrentSessionBinding;
  authority: StaffAuthority;
};

export async function withStaffTicketRead<Result extends object>(headers: Headers,
  read: (context: StaffTicketReadContext) => Promise<Result>,
) {
  try {
    const binding = await resolveCurrentSession(new Headers(headers));
    return await getDatabase().transaction(async transaction => {
      await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`);
      const [account] = await transaction.select({ email: user.email, emailVerified: user.emailVerified }).from(user)
        .where(eq(user.id, binding.userId)).for('share');
      if (!account) accessDenied();
      verifiedEmail(account.email);
      const session = await lockResourceSessionAccess(transaction, binding, selectApplicationSessionPolicy);
      if (!account.emailVerified) accessDenied();
      await session.assertCurrent();

      const [membership] = await transaction.select().from(workspaceMembership)
        .where(eq(workspaceMembership.userId, binding.userId)).for('share');
      if (membership?.state !== 'active') failWorkspace('WORKSPACE_REQUIRED');
      const [approval] = await transaction.select().from(generalSupportStaffAccess)
        .where(eq(generalSupportStaffAccess.userId, binding.userId)).for('share');
      const authority = await generalSupportAuthority(transaction, membership, approval);
      if (!authority && membership.role === 'admin') failWorkspace('WORKSPACE_REQUIRED');
      if (!authority) accessDenied();

      const result = await read({ transaction, binding, authority,
        async assertAccess() { await session.assertCurrent(); } });
      await session.assertCurrent();
      return { ...result, viewerUserId: binding.userId, viewerSessionId: binding.sessionId };
    }, { isolationLevel: 'read committed' });
  } catch (error) { operationFailed(error); }
}

export async function withGuest<Result>(headers: Headers, provider: GuestTicketProofProvider | undefined,
  ticketId: string | undefined, options: { write: boolean; creation?: boolean },
  work: (context: OperationContext & { ticketId: string; guestId: string; ticket?: TicketContext['ticket'] }) => Promise<Result>,
): Promise<Result> {
  try {
    if (!provider || typeof provider.resolve !== 'function' || typeof provider.recheck !== 'function') accessDenied();
    const resolved = await provider.resolve(new Headers(headers));
    const binding = Object.freeze({ ticketId: uuid(resolved.ticketId), guestId: uuid(resolved.guestId), proofId: uuid(resolved.proofId) });
    if (ticketId !== undefined && binding.ticketId !== ticketId) accessDenied();
    return await getDatabase().transaction(async transaction => {
      await transaction.execute(sql`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`);
      const [ticket] = await transaction.select().from(generalSupportTicket)
        .where(eq(generalSupportTicket.id, binding.ticketId)).for(options.write ? 'update' : 'share');
      if ((!ticket && !options.creation) || (ticket && ticket.requesterGuestId !== binding.guestId)) accessDenied();
      const lockedProof = ticket && await provider.lockExistingTicket?.(transaction, binding, ticket);
      let email = '';
      const assertAccess = lockedProof ? lockedProof.assertCurrent : async () => {
        const current = await provider.recheck(transaction, binding), checkedEmail = verifiedEmail(current.email);
        if (email && checkedEmail !== email) accessDenied();
        email = checkedEmail;
      };
      await assertAccess();
      if (lockedProof) email = verifiedEmail(lockedProof.email);
      const result = await work({ transaction, actor: { kind: 'guest', guestId: binding.guestId, proofId: binding.proofId },
        email, assertAccess, ticketId: binding.ticketId, guestId: binding.guestId, ticket });
      await assertAccess();
      return result;
    }, { isolationLevel: 'read committed' });
  } catch (error) { operationFailed(error); }
}
