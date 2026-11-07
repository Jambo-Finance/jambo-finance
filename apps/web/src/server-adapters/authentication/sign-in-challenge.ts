import 'server-only';

import type { Auth } from 'better-auth';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';

type AuthContext = Awaited<Auth['$context']>;

export type SignInChallenge = {
  identifier: string;
  accountId: string;
};

export function challengeUnavailable(): APIError {
  return new APIError('UNAUTHORIZED', {
    code: 'INVALID_TWO_FACTOR_COOKIE',
    message: 'Your sign-in request is no longer available. Please sign in again.',
  });
}

export async function requireCurrentSignInChallenge(
  context: AuthContext,
  challenge: SignInChallenge,
  authenticatorVersion: string | null | undefined,
): Promise<void> {
  const current = await context.internalAdapter.findVerificationValue(
    challenge.identifier,
  );

  if (
    !current ||
    current.value !== challenge.accountId ||
    !authenticatorVersion ||
    !('authenticatorVersion' in current) ||
    current.authenticatorVersion !== authenticatorVersion ||
    !(current.expiresAt instanceof Date) ||
    !Number.isFinite(current.expiresAt.getTime()) ||
    current.expiresAt.getTime() <= Date.now()
  ) {
    throw challengeUnavailable();
  }
}

export const readSignInChallenge = createAuthMiddleware(async (request) => {
  // The cookie name and lookup are owned by the pinned two-factor plugin.
  const cookie = request.context.createAuthCookie('two_factor');
  const identifier = await request.getSignedCookie(
    cookie.name,
    request.context.secret,
  );

  if (!identifier) {
    throw challengeUnavailable();
  }

  const current = await request.context.internalAdapter.findVerificationValue(
    identifier,
  );

  if (
    !current ||
    typeof current.value !== 'string' ||
    current.value.length === 0
  ) {
    throw challengeUnavailable();
  }

  // This first read only identifies which account to lock. Owner and expiry
  // are checked again inside that lock before the library can accept a code.
  return { identifier, accountId: current.value } satisfies SignInChallenge;
});

const challengeRejectionStatuses: Readonly<Record<string, number>> = {
  INVALID_CODE: 401,
  INVALID_BACKUP_CODE: 401,
  TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE: 400,
  ACCOUNT_TEMPORARILY_LOCKED: 429,
};

export function isExpectedChallengeRejection(error: unknown): error is APIError {
  if (!isAPIError(error) || typeof error.body?.code !== 'string') {
    return false;
  }

  // INVALID_TWO_FACTOR_COOKIE is deliberately absent: it can happen after a
  // recovery code was consumed, so that error must roll back the code write.
  return (
    Object.hasOwn(challengeRejectionStatuses, error.body.code) &&
    challengeRejectionStatuses[error.body.code] === error.statusCode
  );
}
