import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import { and, eq, exists, gt, isNull, sql } from 'drizzle-orm';
import { session, twoFactor, user } from '../../database/authentication';
import { getDatabase } from '../database';
import {
  recheckCurrentSession,
  resolveCurrentSession,
} from './current-session';

const recoveryCodesVersionPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function acknowledgeRecoveryCodes(
  headers: Headers,
  recoveryCodesVersion: unknown,
): Promise<void> {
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

    await database.transaction(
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
        // Acknowledging enrollment codes requires a current session, not completed
        // MFA. This marker alone never grants protected application access.
        const currentBatch = and(
          eq(user.id, current.userId),
          eq(user.recoveryCodesVersion, recoveryCodesVersion),
          exists(
            transaction
              .select({ id: twoFactor.id })
              .from(twoFactor)
              .where(eq(twoFactor.userId, user.id)),
          ),
          // Check wall-clock expiry at each write/read of the acknowledgement too.
          exists(
            transaction
              .select({ id: session.id })
              .from(session)
              .where(
                and(
                  eq(session.id, current.sessionId),
                  eq(session.userId, current.userId),
                  gt(session.expiresAt, sql`clock_timestamp()`),
                ),
              ),
          ),
        );

        // The version guard is part of the write, so it cannot acknowledge a
        // replacement batch generated after the session lookup.
        const [acknowledged] = await transaction
          .update(user)
          .set({ recoveryCodesAcknowledgedVersion: recoveryCodesVersion })
          .where(
            and(currentBatch, isNull(user.recoveryCodesAcknowledgedVersion)),
          )
          .returning({ id: user.id });

        if (acknowledged) {
          return;
        }

        // A repeat of the current acknowledgement succeeds without another write.
        const [alreadyAcknowledged] = await transaction
          .select({ id: user.id })
          .from(user)
          .where(
            and(
              currentBatch,
              eq(user.recoveryCodesAcknowledgedVersion, recoveryCodesVersion),
            ),
          )
          .limit(1);

        if (!alreadyAcknowledged) {
          // Distinguish expiry from a changed batch without invoking Better Auth's
          // potentially writing session API inside the locked transaction.
          await recheckCurrentSession(transaction, requestSession);
          throw new APIError('CONFLICT', {
            code: 'RECOVERY_CODES_CHANGED',
            message: 'These recovery codes are no longer current.',
          });
        }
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
