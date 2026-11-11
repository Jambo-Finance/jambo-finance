import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import { and, eq, sql } from 'drizzle-orm';
import { passkey, session, twoFactor, user } from '../../database/authentication';
import type { AccountSetupStatus } from '../../features/authentication/contracts';
import { getDatabase } from '../database';
import { readLockedSessionClock, recheckCurrentSession, resolveCurrentSession } from './current-session';

function unavailable(): APIError {
  // Internal transport classification; browser wording belongs to its catalog.
  return new APIError('INTERNAL_SERVER_ERROR', { code: 'ONBOARDING_STATUS_UNAVAILABLE' });
}

/** Account-setup facts only. This result grants no staff, resource or signing access. */
export async function readAccountSetupStatus(headers: Headers): Promise<AccountSetupStatus> {
  try {
    // The supported resolver can clean up expired sessions. Run it before taking
    // caller locks so its default connection never waits on our own transaction.
    const binding = await resolveCurrentSession(headers);
    return await getDatabase().transaction(async (transaction) => {
      const [account] = await transaction.select({ id: user.id }).from(user)
        .where(eq(user.id, binding.userId)).for('share');
      if (!account) return { state: 'signed-out' } as const;
      await recheckCurrentSession(transaction, binding);

      // One statement reads the DTO facts. The account/session locks preserve
      // identity and serialize the existing factor, batch and acknowledgement
      // writers. Passkey presence is an observation at this statement's snapshot.
      const [current] = await transaction.select({
        accountId: user.id,
        email: user.email,
        emailVerified: user.emailVerified,
        twoFactorEnabled: user.twoFactorEnabled,
        authenticatorVersion: user.authenticatorVersion,
        recoveryCodesVersion: user.recoveryCodesVersion,
        recoveryCodesAcknowledgedVersion: user.recoveryCodesAcknowledgedVersion,
        sessionId: session.id,
        factorMethod: session.factorMethod,
        authenticatorCount: sql<number>`(SELECT count(*)::int FROM ${twoFactor}
          WHERE ${twoFactor.userId} = ${user.id})`,
        verifiedAuthenticatorCount: sql<number>`(SELECT count(*)::int FROM ${twoFactor}
          WHERE ${twoFactor.userId} = ${user.id} AND ${twoFactor.verified} = true)`,
        pendingAuthenticatorCount: sql<number>`(SELECT count(*)::int FROM ${twoFactor}
          WHERE ${twoFactor.userId} = ${user.id} AND ${twoFactor.verified} = false)`,
        hasPasskey: sql<boolean>`EXISTS (SELECT 1 FROM ${passkey}
          WHERE ${passkey.userId} = ${user.id})`,
      }).from(user).innerJoin(session, eq(session.userId, user.id)).where(and(
        eq(user.id, binding.userId), eq(session.id, binding.sessionId),
      ));
      if (!current) return { state: 'signed-out' } as const;

      let authenticator: 'absent' | 'pending' | 'verified';
      if (current.authenticatorCount === 0 && current.twoFactorEnabled !== true
        && current.authenticatorVersion === null && current.recoveryCodesVersion === null
        && current.recoveryCodesAcknowledgedVersion === null) {
        authenticator = 'absent';
      } else if (current.authenticatorCount === 1 && current.authenticatorVersion?.trim()
        && current.recoveryCodesVersion?.trim()) {
        if (current.verifiedAuthenticatorCount === 1 && current.twoFactorEnabled === true) {
          authenticator = 'verified';
        } else if (current.pendingAuthenticatorCount === 1 && current.twoFactorEnabled === false) {
          authenticator = 'pending';
        } else throw unavailable();
      } else throw unavailable();

      // This transaction still holds the exact session row lock. Recheck its
      // identity and expiry against the database clock after the DTO read.
      await readLockedSessionClock(transaction, binding);
      return {
        state: 'authenticated',
        account: { id: current.accountId, email: current.email, emailVerified: current.emailVerified },
        session: { id: current.sessionId, factorMethod: current.factorMethod },
        authenticator,
        recoveryCodesVersion: current.recoveryCodesVersion,
        recoveryCodesAcknowledgedVersion: current.recoveryCodesAcknowledgedVersion,
        hasPasskey: current.hasPasskey,
        // Account completion is deliberately independent of this session's
        // action assurance, idle lock, staff eligibility and case permissions.
        setupComplete: current.emailVerified && authenticator === 'verified'
          && current.recoveryCodesVersion !== null
          && current.recoveryCodesAcknowledgedVersion === current.recoveryCodesVersion,
      };
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    if (isAPIError(error) && error.statusCode === 401) return { state: 'signed-out' };
    throw unavailable();
  }
}
