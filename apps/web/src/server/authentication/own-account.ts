import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import { eq, sql } from 'drizzle-orm';
import { passkey, user } from '../../database/authentication';
import type { AccountProfile } from '../../features/authentication/account-contract';
import type { SessionActivityInput, SessionLockInput } from '../../features/authentication/session-policy-contract';
import { getDatabase } from '../database';
import { selectAccountSessionPolicy } from './account-session-policy';
import { recheckCurrentSession, resolveCurrentSession } from './current-session';
import { lockCurrentSignIn, readSessionPolicyStatus, recheckSessionAccess, recordSessionActivity } from './session-access';

function unavailable(): APIError {
  return new APIError('SERVICE_UNAVAILABLE', { code: 'ACCOUNT_UNAVAILABLE' });
}

/** Read-only own-account projection; no roles, credentials or identity decisions. */
export async function readOwnAccountProfile(headers: Headers): Promise<AccountProfile> {
  try {
    // Native resolution may clean expired sessions, so it precedes our locks.
    const binding = await resolveCurrentSession(new Headers(headers));
    return await getDatabase().transaction(async transaction => {
      const [locked] = await transaction.select({ id: user.id }).from(user)
        .where(eq(user.id, binding.userId)).for('share');
      if (!locked) throw new APIError('UNAUTHORIZED', { code: 'SESSION_REQUIRED' });
      await recheckCurrentSession(transaction, binding);
      const policy = await selectAccountSessionPolicy(transaction, binding.userId);
      await recheckSessionAccess(transaction, binding, { policy, action: 'resource' });

      const [account] = await transaction.select({
        id: user.id, name: user.name, email: user.email, emailVerified: user.emailVerified,
        // Bind the authenticated ID explicitly: Drizzle's select projection
        // unqualifies column references inside SQL, so an inner "id" would
        // otherwise resolve to passkey.id rather than the outer user.id.
        hasPasskey: sql<boolean>`EXISTS (SELECT 1 FROM ${passkey} WHERE ${passkey.userId} = ${binding.userId})`,
      }).from(user).where(eq(user.id, binding.userId));
      if (!account || account.emailVerified !== true) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });

      // Read and return only after a final current-session/proof/deadline check.
      // The user lock preserves membership, factor and recovery acknowledgement
      // writers; application policy is selected again on this same connection.
      const currentPolicy = await selectAccountSessionPolicy(transaction, binding.userId);
      const session = await recheckSessionAccess(transaction, binding, { policy: currentPolicy, action: 'resource' });
      return {
        viewer: { userId: binding.userId, sessionId: binding.sessionId },
        account: { id: account.id, name: account.name, email: account.email, emailVerified: true },
        security: { authenticator: 'verified', recoveryCodesSaved: true, hasPasskey: account.hasPasskey },
        session,
      };
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    if (isAPIError(error) && (error.statusCode === 401 || error.statusCode === 403)) {
      throw new APIError(error.status, error.body);
    }
    throw unavailable();
  }
}

/** Neutral session controls still select staff timing for any retained staff row. */
export async function readAccountSessionStatus(headers: Headers) {
  const status = await readSessionPolicyStatus(headers, selectAccountSessionPolicy);
  // The legacy reader exposes an unavailable DTO. This account API classifies
  // missing schema/ACL or selector failure as503, with no fallback deadlines.
  if (status.state === 'unavailable') throw new APIError('SERVICE_UNAVAILABLE', { code: 'SESSION_POLICY_UNAVAILABLE' });
  return status;
}
export const recordAccountSessionActivity = (headers: Headers, input: SessionActivityInput) => recordSessionActivity(headers, input, selectAccountSessionPolicy);
export const lockAccountSession = (headers: Headers, input: SessionLockInput) => lockCurrentSignIn(headers, input, selectAccountSessionPolicy);
