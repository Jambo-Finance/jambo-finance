import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import { and, eq, exists, gt, isNull, ne, sql } from 'drizzle-orm';
import type { RecoveryCodeAcknowledgement } from '../../features/authentication/contracts';
import { session, twoFactor, user } from '../../database/authentication';
import { getDatabase } from '../database';
import { accountAuthenticatorSelection, resolveAccountAuthenticator } from './account-setup';
import {
  recheckCurrentSession,
  resolveCurrentSession,
} from './current-session';

const recoveryCodesVersionPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function acknowledgeRecoveryCodes(
  headers: Headers,
  recoveryCodesVersion: unknown,
): Promise<RecoveryCodeAcknowledgement | undefined> {
  if (
    typeof recoveryCodesVersion !== 'string' ||
    recoveryCodesVersion.length !== 36 ||
    !recoveryCodesVersionPattern.test(recoveryCodesVersion)
  ) {
    throw new APIError('BAD_REQUEST', {
      code: 'INVALID_RECOVERY_CODES_VERSION',
      message: 'A valid recovery-code batch identifier is required.',
    });
  }

  try {
    const requestSession = await resolveCurrentSession(headers);
    const database = getDatabase();

    return await database.transaction(
      async (transaction) => {
        // This operation writes the user. Take the required lock immediately;
        // upgrading a shared user lock later could deadlock competing requests.
        const [account] = await transaction
          .select({ id: user.id })
          .from(user)
          .where(eq(user.id, requestSession.userId))
          .for('no key update');

        if (!account) {
          throw new APIError('UNAUTHORIZED', {
            code: 'UNAUTHORIZED',
            message: 'Please sign in again to acknowledge recovery codes.',
          });
        }

        const current = await recheckCurrentSession(
          transaction,
          requestSession,
        );
        const liveSession = exists(
          transaction.select({ id: session.id }).from(session).where(and(
            eq(session.id, current.sessionId),
            eq(session.userId, current.userId),
            gt(session.expiresAt, sql`clock_timestamp()`),
          )),
        );
        // Acknowledging enrollment codes requires a current session, not completed
        // MFA. This marker alone never grants protected application access.
        const currentBatch = and(
          eq(user.id, current.userId),
          eq(user.recoveryCodesVersion, recoveryCodesVersion),
          // Support recovery leaves an empty batch marked with the new
          // authenticator generation. Only native regeneration can replace it.
          ne(user.authenticatorVersion, user.recoveryCodesVersion),
          exists(
            transaction
              .select({ id: twoFactor.id })
              .from(twoFactor)
              .where(eq(twoFactor.userId, user.id)),
          ),
          liveSession,
        );
        const completionSelection = {
          ...accountAuthenticatorSelection,
          emailVerified: user.emailVerified,
          // A successful write can outlast the session; only return a receipt
          // if the locked session is still live when projecting the result.
          sessionCurrent: sql<boolean>`${liveSession}`,
        };

        // The version guard is part of the write, so it cannot acknowledge a
        // replacement batch generated after the session lookup.
        const [written] = await transaction
          .update(user)
          .set({ recoveryCodesAcknowledgedVersion: recoveryCodesVersion })
          .where(
            and(currentBatch, isNull(user.recoveryCodesAcknowledgedVersion)),
          )
          .returning(completionSelection);

        let acknowledged = written;
        if (!acknowledged) {
          // A repeat of the current acknowledgement succeeds without another write.
          [acknowledged] = await transaction
            .select(completionSelection)
            .from(user)
            .where(and(
              currentBatch,
              eq(user.recoveryCodesAcknowledgedVersion, recoveryCodesVersion),
            ))
            .limit(1);
        }
        if (!acknowledged) {
          // Distinguish expiry from a changed batch without invoking Better Auth's
          // potentially writing session API inside the locked transaction.
          await recheckCurrentSession(transaction, requestSession);
          throw new APIError('CONFLICT', {
            code: 'RECOVERY_CODES_CHANGED',
            message: 'These recovery codes are no longer current.',
          });
        }
        if (!acknowledged.sessionCurrent || !acknowledged.emailVerified ||
          acknowledged.recoveryCodesVersion !== recoveryCodesVersion ||
          acknowledged.recoveryCodesAcknowledgedVersion !== recoveryCodesVersion ||
          resolveAccountAuthenticator(acknowledged) !== 'verified') return undefined;
        return { accountId: current.userId, sessionId: current.sessionId, recoveryCodesVersion };
      },
      { isolationLevel: 'read committed' },
    );
  } catch (error) {
    if (isAPIError(error)) {
      throw error;
    }

    throw new APIError('INTERNAL_SERVER_ERROR', {
      code: 'RECOVERY_CODES_ACKNOWLEDGEMENT_NOT_SAVED',
      message: 'The recovery-code acknowledgement could not be saved.',
    });
  }
}
