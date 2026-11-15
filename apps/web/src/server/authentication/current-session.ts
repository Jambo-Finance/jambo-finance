import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { session, user } from '../../database/authentication';
import { sessionReference } from '../../database/session-references';
import type { getDatabase } from '../database';
import { getAuthentication } from './server';

type Database = ReturnType<typeof getDatabase>;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export type CurrentSessionBinding = Readonly<{
  userId: string;
  sessionId: string;
}>;

type PrivateSessionBinding = CurrentSessionBinding & { token: string };

// Request-scoped credentials stay off the returned object and are collected
// when its binding is no longer used. A copied or forged object cannot resolve.
const requestCredentials = new WeakMap<
  CurrentSessionBinding,
  PrivateSessionBinding
>();

function matchesCurrentSession(binding: CurrentSessionBinding) {
  const credentials = requestCredentials.get(binding);
  if (!credentials) throw sessionRequired();
  return and(
    eq(session.id, credentials.sessionId),
    eq(session.userId, credentials.userId),
    eq(session.token, credentials.token),
  );
}

function sessionRequired(): APIError {
  return new APIError('UNAUTHORIZED', {
    code: 'UNAUTHORIZED',
    message: 'Please sign in again to continue.',
  });
}

function sessionUnavailable(): APIError {
  return new APIError('INTERNAL_SERVER_ERROR', {
    code: 'CURRENT_SESSION_NOT_AVAILABLE',
    message: 'Your current session could not be checked. Please try again.',
  });
}

// Call before opening the caller's transaction: Better Auth may delete expired
// sessions even with refresh disabled, which must not wait on our own row lock.
export async function resolveCurrentSession(
  headers: Headers,
): Promise<CurrentSessionBinding> {
  try {
    const current = await getAuthentication().api.getSession({
      headers,
      query: { disableCookieCache: true, disableRefresh: true },
    });

    if (
      !current ||
      !current.user.id ||
      !current.session.id ||
      !current.session.token ||
      current.session.userId !== current.user.id
    ) {
      throw sessionRequired();
    }

    const binding = Object.freeze({
      userId: current.user.id,
      sessionId: current.session.id,
    });
    requestCredentials.set(binding, {
      ...binding,
      token: current.session.token,
    });
    return binding;
  } catch (error) {
    if (isAPIError(error)) {
      throw new APIError(error.status, error.body);
    }
    throw sessionUnavailable();
  }
}

// The caller acquires its Auth user locks first, in stable order and with the
// final required strength. Recheck again after any later domain-lock waits.
// These are account/session facts, not MFA, idle-lock or signing authorization.
export async function recheckCurrentSession(
  transaction: Transaction,
  binding: CurrentSessionBinding,
) {
  try {
    const lockedSession = selectCurrentSessionForShare(transaction, binding);
    // The outer scan checks wall time only after the locking query yields
    // the exact session. Keep the predicate outside the materialized lock.
    const { rows: [current] } = await transaction.execute<{
      user_id: string; session_id: string; expires_at: string; email_verified: boolean;
    }>(sql`
      WITH locked_session (user_id, session_id, expires_at, email_verified) AS MATERIALIZED (
        ${lockedSession}
      )
      SELECT user_id, session_id, expires_at, email_verified
      FROM locked_session WHERE expires_at > clock_timestamp()
    `);
    if (!current) throw sessionRequired();
    return {
      userId: current.user_id,
      sessionId: current.session_id,
      expiresAt: session.expiresAt.mapFromDriverValue(current.expires_at),
      emailVerified: current.email_verified,
    };
  } catch (error) {
    if (isAPIError(error)) {
      throw new APIError(error.status, error.body);
    }
    throw sessionUnavailable();
  }
}

function selectCurrentSessionForShare(transaction: Transaction, binding: CurrentSessionBinding) {
  const matchesRequest = matchesCurrentSession(binding);
  return transaction.select({
    userId: user.id,
    sessionId: session.id,
    expiresAt: session.expiresAt,
    emailVerified: user.emailVerified,
  }).from(session).innerJoin(user, eq(user.id, session.userId))
    .where(matchesRequest).for('share', { of: session });
}

/** Use only when the caller checks expiry in a separate post-lock statement. */
export async function lockCurrentSessionRow(transaction: Transaction, binding: CurrentSessionBinding) {
  const [current] = await selectCurrentSessionForShare(transaction, binding);
  if (!current) throw sessionRequired();
  return current;
}

/** Read after the caller has locked this native session and any dependent rows. */
export async function readLockedSessionClock(
  transaction: Transaction,
  binding: CurrentSessionBinding,
  expectedSignInId?: string,
): Promise<Date> {
  return (await readLockedSessionClockAndCheck(transaction, binding, expectedSignInId)).checkedAt;
}

/** Run a server-supplied read-only predicate on the fresh post-lock snapshot. */
export async function readLockedSessionClockAndCheck(
  transaction: Transaction,
  binding: CurrentSessionBinding,
  expectedSignInId: string | undefined,
  check?: SQL<boolean>,
): Promise<{ checkedAt: Date; allowed: boolean }> {
  try {
    const retainedSignIn = expectedSignInId === undefined ? undefined : sql`EXISTS (
      SELECT 1 FROM ${sessionReference}
      WHERE ${sessionReference.nativeSessionId} = ${session.id}
        AND ${sessionReference.userId} = ${session.userId}
        AND ${sessionReference.signInId} = ${expectedSignInId}
    )`;
    const result = await transaction.execute<{ checked_at: string; allowed?: boolean }>(sql`
      WITH session_clock AS MATERIALIZED (SELECT clock_timestamp() AS checked_at)
      SELECT session_clock.checked_at${check ? sql`, (${check}) AS allowed` : sql``}
      FROM ${session} CROSS JOIN session_clock
      WHERE ${and(matchesCurrentSession(binding), retainedSignIn)}
        AND ${session.expiresAt} > session_clock.checked_at
    `);
    const [current] = result.rows;
    if (!current) throw sessionRequired();
    const checkedAt = session.expiresAt.mapFromDriverValue(current.checked_at);
    if (!(checkedAt instanceof Date) || !Number.isFinite(checkedAt.getTime())) throw sessionUnavailable();
    return { checkedAt, allowed: check === undefined || current.allowed === true };
  } catch (error) {
    if (isAPIError(error)) throw new APIError(error.status, error.body);
    throw sessionUnavailable();
  }
}
