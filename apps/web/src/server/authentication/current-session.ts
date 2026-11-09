import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import { and, eq, sql } from 'drizzle-orm';
import { session, user } from '../../database/authentication';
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
  const credentials = requestCredentials.get(binding);
  if (!credentials) {
    throw sessionRequired();
  }

  try {
    const matchesRequest = and(
      eq(session.id, credentials.sessionId),
      eq(session.userId, credentials.userId),
      eq(session.token, credentials.token),
    );
    const [current] = await transaction
      .select({
        userId: user.id,
        sessionId: session.id,
        expiresAt: session.expiresAt,
        emailVerified: user.emailVerified,
      })
      .from(session)
      .innerJoin(user, eq(user.id, session.userId))
      .where(matchesRequest)
      .for('share', { of: session });

    if (!current) {
      throw sessionRequired();
    }

    // SELECT expressions can be evaluated before a row-lock wait. Use a
    // separate statement after acquiring the lock and PostgreSQL wall time,
    // rather than the transaction-start time returned by now().
    const [expiry] = await transaction
      .select({ isLive: sql<boolean>`${session.expiresAt} > clock_timestamp()` })
      .from(session)
      .where(matchesRequest);

    if (expiry?.isLive !== true) {
      throw sessionRequired();
    }

    return current;
  } catch (error) {
    if (isAPIError(error)) {
      throw new APIError(error.status, error.body);
    }
    throw sessionUnavailable();
  }
}
