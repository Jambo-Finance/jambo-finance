import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { passkey, session, twoFactor, user } from '../../database/authentication';
import type { AccountSetupStatus } from '../../features/authentication/contracts';
import { getDatabase } from '../database';
import { lockCurrentSessionRow, readLockedSessionClock, resolveCurrentSession } from './current-session';
import type { AuthenticationTransaction } from './transaction-scope';

function unavailable(): APIError {
  // Internal transport classification; browser wording belongs to its catalog.
  return new APIError('INTERNAL_SERVER_ERROR', { code: 'ONBOARDING_STATUS_UNAVAILABLE' });
}

export const accountAuthenticatorSelection = {
  twoFactorEnabled: user.twoFactorEnabled,
  authenticatorVersion: user.authenticatorVersion,
  recoveryCodesVersion: user.recoveryCodesVersion,
  recoveryCodesAcknowledgedVersion: user.recoveryCodesAcknowledgedVersion,
  // Keep the outer user reference qualified for the single-table UPDATE RETURNING too.
  authenticatorCount: sql<number>`(${sql`SELECT count(*)::int FROM ${twoFactor}
    WHERE ${twoFactor.userId} = ${user.id}`})`,
  verifiedAuthenticatorCount: sql<number>`(${sql`SELECT count(*)::int FROM ${twoFactor}
    WHERE ${twoFactor.userId} = ${user.id} AND ${twoFactor.verified} = true`})`,
  pendingAuthenticatorCount: sql<number>`(${sql`SELECT count(*)::int FROM ${twoFactor}
    WHERE ${twoFactor.userId} = ${user.id} AND ${twoFactor.verified} = false`})`,
};

export function resolveAccountAuthenticator(current: {
  twoFactorEnabled: boolean | null;
  authenticatorVersion: string | null;
  recoveryCodesVersion: string | null;
  recoveryCodesAcknowledgedVersion: string | null;
  authenticatorCount: number;
  verifiedAuthenticatorCount: number;
  pendingAuthenticatorCount: number;
}): 'absent' | 'pending' | 'verified' | undefined {
  if (current.authenticatorCount === 0 && current.twoFactorEnabled !== true
    && current.authenticatorVersion === null && current.recoveryCodesVersion === null
    && current.recoveryCodesAcknowledgedVersion === null) return 'absent';
  if (current.authenticatorCount !== 1 || !current.authenticatorVersion?.trim()
    || !current.recoveryCodesVersion?.trim()) return undefined;
  if (current.verifiedAuthenticatorCount === 1 && current.twoFactorEnabled === true) return 'verified';
  if (current.pendingAuthenticatorCount === 1 && current.twoFactorEnabled === false) return 'pending';
  return undefined;
}

/** Called with the account and exact session already locked by the caller. */
async function readLockedAccountSetupStatus(
  transaction: AuthenticationTransaction,
  binding: { userId: string; sessionId: string },
  evidence?: SQL,
): Promise<AccountSetupStatus | undefined> {
  // Use the same projection for status recovery and freshly verified sign-in.
  const [current] = await transaction.select({
    accountId: user.id,
    email: user.email,
    emailVerified: user.emailVerified,
    ...accountAuthenticatorSelection,
    sessionId: session.id,
    factorMethod: session.factorMethod,
    hasPasskey: sql<boolean>`EXISTS (SELECT 1 FROM ${passkey}
      WHERE ${passkey.userId} = ${user.id})`,
  }).from(user).innerJoin(session, eq(session.userId, user.id)).where(and(
    eq(user.id, binding.userId), eq(session.id, binding.sessionId),
    sql`${session.expiresAt} > clock_timestamp()`, evidence,
  ));
  if (!current) return { state: 'signed-out' } as const;

  const authenticator = resolveAccountAuthenticator(current);
  if (!authenticator) return undefined;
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
}

export async function readVerifiedSignInSetupStatus(
  transaction: AuthenticationTransaction,
  verifiedSession: { userId: string; id: string; token: string },
  factor: 'totp' | 'passkey',
): Promise<AccountSetupStatus | undefined> {
  const status = await readLockedAccountSetupStatus(transaction, {
    userId: verifiedSession.userId,
    sessionId: verifiedSession.id,
  }, and(eq(session.token, verifiedSession.token), eq(session.factorMethod, factor)));
  return status?.state === 'authenticated' ? status : undefined;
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
      await lockCurrentSessionRow(transaction, binding);
      const status = await readLockedAccountSetupStatus(transaction, binding);
      if (!status) throw unavailable();
      if (status.state === 'signed-out') return status;
      // Recheck exact identity and expiry against the clock after the DTO read.
      await readLockedSessionClock(transaction, binding);
      return status;
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    if (isAPIError(error) && error.statusCode === 401) return { state: 'signed-out' };
    throw unavailable();
  }
}
