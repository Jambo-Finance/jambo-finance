import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import { and, eq, sql } from 'drizzle-orm';
import { session } from '../../database/authentication';
import { signInPolicy } from '../../database/sign-in-policy';
import { sessionReference } from '../../database/session-references';
import { passkeyEnrollmentHeaders, type PasskeyEnrollmentViewer } from '../../features/authentication/passkey-enrollment-contract';
import { selectAccountSessionPolicy } from './account-session-policy';
import { resolveCurrentSession, type CurrentSessionBinding } from './current-session';
import { recheckSessionAccess } from './session-access';
import { passkeyEnrollmentFreshnessSeconds } from './session-policy';
import type { AuthenticationTransaction } from './transaction-scope';

function unavailable(): APIError {
  return new APIError('SERVICE_UNAVAILABLE', { code: 'PASSKEY_ENROLLMENT_UNAVAILABLE' });
}

function milliseconds(value: Date | null | undefined): number {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw unavailable();
  return value.getTime();
}

function expectedEnrollmentViewer(headers: Headers): PasskeyEnrollmentViewer | undefined {
  const userId = headers.get(passkeyEnrollmentHeaders.userId);
  const sessionId = headers.get(passkeyEnrollmentHeaders.sessionId);
  // Existing onboarding/native clients retain their headerless behavior. A
  // settings assertion can never silently degrade to that legacy branch.
  if (userId === null && sessionId === null) return undefined;
  if (!userId || !sessionId || userId.length > 512 || sessionId.length > 512) {
    throw new APIError('BAD_REQUEST', { code: 'INVALID_PASSKEY_ENROLLMENT' });
  }
  return Object.freeze({ userId, sessionId });
}

function requireExpectedViewer(binding: CurrentSessionBinding, expected: PasskeyEnrollmentViewer | undefined): void {
  if (expected && (expected.userId !== binding.userId || expected.sessionId !== binding.sessionId)) {
    throw new APIError('UNAUTHORIZED', { code: 'SESSION_CHANGED' });
  }
}

/** Caller holds the Auth user at final strength. Repeat after later waits. */
export async function recheckPasskeyEnrollmentAccess(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
): Promise<void> {
  try {
    const policy = await selectAccountSessionPolicy(transaction, binding.userId);
    // Includes current cookie, verified email, current factor, saved recovery
    // batch, group lock and deadlines. Recovery-code sessions cannot pass.
    await recheckSessionAccess(transaction, binding, { policy, action: 'resource' });

    // Resource admission already holds the session/policy rows. This separate
    // statement reads wall time AFTER those waits, never transaction-start time.
    const [proof] = await transaction.select({
      signedInAt: signInPolicy.signedInAt,
      verifiedAt: session.factorVerifiedAt,
      checkedAt: sql<Date>`clock_timestamp()`.mapWith(session.expiresAt),
    }).from(session)
      .innerJoin(sessionReference, and(eq(sessionReference.nativeSessionId, session.id), eq(sessionReference.userId, session.userId)))
      .innerJoin(signInPolicy, and(eq(signInPolicy.signInId, sessionReference.signInId), eq(signInPolicy.userId, session.userId)))
      .where(and(eq(session.id, binding.sessionId), eq(session.userId, binding.userId)));
    const signedIn = milliseconds(proof?.signedInAt);
    const verified = milliseconds(proof?.verifiedAt);
    const checked = milliseconds(proof?.checkedAt);
    if (signedIn > verified || verified > checked) throw unavailable();
    const oldest = checked - passkeyEnrollmentFreshnessSeconds * 1_000;
    if (signedIn < oldest || verified < oldest) {
      throw new APIError('UNAUTHORIZED', { code: 'FRESH_SIGN_IN_REQUIRED' });
    }
  } catch (error) {
    if (isAPIError(error)) throw new APIError(error.status, error.body);
    throw unavailable();
  }
}

/** Resolve native credentials before opening the caller's transaction. */
export async function preparePasskeyEnrollment(headers: Headers) {
  const expected = expectedEnrollmentViewer(headers);
  const binding = await resolveCurrentSession(headers);
  requireExpectedViewer(binding, expected);
  return {
    userId: binding.userId,
    recheck: (transaction: AuthenticationTransaction) => {
      requireExpectedViewer(binding, expected);
      return recheckPasskeyEnrollmentAccess(transaction, binding);
    },
  };
}
