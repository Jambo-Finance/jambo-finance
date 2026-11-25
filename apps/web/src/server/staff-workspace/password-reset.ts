import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import { and, eq, sql } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { workspaceEvent, workspaceMembership } from '../../database/staff-workspace';
import type { StaffPasswordResetInput, StaffPasswordResetReceipt } from '../../features/staff-workspace/password-reset-contract';
import { resolveCurrentSession } from '../authentication/current-session';
import { runPasswordResetTransaction } from '../authentication/server';
import { membershipWriteLock, recheckWorkspaceMembership } from './access';
import { email, object, payloadHash, revision, text, uuid } from './validation';

const action = 'staff.password_reset_requested';

function changed(): never {
  throw new APIError('CONFLICT', { code: 'WORKSPACE_CHANGED' });
}
function inputValue(value: unknown): StaffPasswordResetInput {
  const input = object(value, ['viewer', 'targetUserId', 'expectedRevision', 'expectedEmail', 'requestId']);
  const viewer = object(input.viewer, ['userId', 'sessionId']);
  return {
    viewer: { userId: text(viewer.userId, 256), sessionId: text(viewer.sessionId, 256) },
    targetUserId: text(input.targetUserId, 256), expectedRevision: revision(input.expectedRevision),
    expectedEmail: email(input.expectedEmail), requestId: uuid(input.requestId),
  };
}

/** The request's email is an optimistic assertion only. A current locked Staff
 * membership and its Auth user row supply the native reset recipient. */
export async function requestStaffPasswordReset(headers: Headers, value: unknown, options: {
  origin: string; locale: 'en' | 'sw';
}): Promise<StaffPasswordResetReceipt> {
  const input = inputValue(value);
  try {
    const origin = new URL(options.origin);
    if (origin.origin !== options.origin || !['http:', 'https:'].includes(origin.protocol)
      || !['en', 'sw'].includes(options.locale)) throw new Error();
  } catch { throw new APIError('SERVICE_UNAVAILABLE', { code: 'WORKSPACE_UNAVAILABLE' }); }
  const binding = await resolveCurrentSession(new Headers(headers));
  if (binding.userId !== input.viewer.userId || binding.sessionId !== input.viewer.sessionId) {
    throw new APIError('UNAUTHORIZED', { code: 'SESSION_CHANGED' });
  }
  try {
    const receipt = await runPasswordResetTransaction(async (transaction, issue) => {
      await transaction.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await transaction.execute(sql`SET LOCAL statement_timeout = '10s'`);
      await transaction.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${membershipWriteLock}, 0))`);
      for (const id of [...new Set([binding.userId, input.targetUserId])].sort()) {
        await transaction.select({ id: user.id }).from(user).where(eq(user.id, id)).for('no key update');
      }
      await recheckWorkspaceMembership(transaction, binding, true);
      const [target] = await transaction.select({ userId: workspaceMembership.userId, role: workspaceMembership.role,
        state: workspaceMembership.state, revision: workspaceMembership.revision,
        email: user.email, emailVerified: user.emailVerified }).from(workspaceMembership)
        .innerJoin(user, eq(user.id, workspaceMembership.userId))
        .where(eq(workspaceMembership.userId, input.targetUserId)).for('share', { of: workspaceMembership });
      if (input.targetUserId === binding.userId || target?.role !== 'staff' || target.state !== 'active'
        || target.revision !== input.expectedRevision || target.email !== input.expectedEmail || target.emailVerified !== true) changed();

      const payload = { targetUserId: input.targetUserId, expectedRevision: input.expectedRevision, expectedEmail: input.expectedEmail };
      const [previous] = await transaction.select({ action: workspaceEvent.action, payloadHash: workspaceEvent.payloadHash })
        .from(workspaceEvent).where(and(eq(workspaceEvent.actorUserId, binding.userId), eq(workspaceEvent.requestId, input.requestId)));
      if (previous) {
        if (previous.action !== action || previous.payloadHash !== payloadHash(payload)) {
          throw new APIError('CONFLICT', { code: 'REQUEST_KEY_REUSED' });
        }
      } else {
        // Native completion updates the password and Drizzle's updated_at.
        // Do not issue a new link when this login cannot complete that flow.
        const rights = await transaction.execute(sql`SELECT
          has_column_privilege(current_user,'public.account','password','UPDATE') AS password_update,
          has_column_privilege(current_user,'public.account','updated_at','UPDATE') AS updated_at_update`);
        if (rights.rows[0]?.password_update !== true || rights.rows[0]?.updated_at_update !== true) {
          throw new APIError('SERVICE_UNAVAILABLE', { code: 'WORKSPACE_UNAVAILABLE' });
        }
        // The shared membership writer lock serializes this actor/target bound.
        // Replays do not consume another allowance or issue another native link.
        const result = await transaction.execute(sql`SELECT
          count(*) FILTER (WHERE actor_user_id=${binding.userId})::int AS actor_count,
          count(*) FILTER (WHERE target_user_id=${target.userId})::int AS target_count
          FROM staff_workspace_event WHERE action=${action}
            AND occurred_at>clock_timestamp()-interval '60 seconds'
            AND (actor_user_id=${binding.userId} OR target_user_id=${target.userId})`);
        if (Number(result.rows[0]?.actor_count) >= 3 || Number(result.rows[0]?.target_count) >= 3) {
          throw new APIError('TOO_MANY_REQUESTS', { code: 'STAFF_PASSWORD_RESET_RATE_LIMITED' });
        }
        await recheckWorkspaceMembership(transaction, binding, true);
        // Insert before native issuance: an unapplied action constraint fails
        // closed without generating a token or invoking the mail transport.
        await transaction.execute(sql`INSERT INTO staff_workspace_event
          (actor_user_id,actor_session_id,target_user_id,request_id,action,payload_hash,resource_id,revision)
          VALUES (${binding.userId},${binding.sessionId},${target.userId},${input.requestId},${action},
            ${payloadHash(payload)},${target.userId},${target.revision})`);
        await issue({ targetUserId: target.userId, email: target.email, headers: new Headers(headers),
          origin: options.origin, locale: options.locale });
      }
      await recheckWorkspaceMembership(transaction, binding, true);
      return { viewer: { userId: binding.userId, sessionId: binding.sessionId },
        requestId: input.requestId, targetUserId: input.targetUserId };
    });
    return { ...receipt.result, deliveryState: receipt.deliveryState };
  } catch (error) {
    if (isAPIError(error) && [400, 401, 403, 409, 429].includes(error.statusCode)) {
      const code = typeof error.body?.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.body.code)
        ? error.body.code : 'WORKSPACE_UNAVAILABLE';
      throw new APIError(error.status, { code });
    }
    throw new APIError('SERVICE_UNAVAILABLE', { code: 'WORKSPACE_UNAVAILABLE' });
  }
}
