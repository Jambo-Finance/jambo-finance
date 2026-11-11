import 'server-only';

import { APIError, isAPIError } from 'better-auth/api';
import { and, eq } from 'drizzle-orm';
import { passkey } from '../../database/authentication';
import { passkeyEnrollmentHeaders, type PasskeyEnrollmentViewer } from '../../features/authentication/passkey-enrollment-contract';
import { selectAccountSessionPolicy } from './account-session-policy';
import { resolveCurrentSession, type CurrentSessionBinding } from './current-session';
import { inspectSessionAccessWithProof, recheckSessionAccessWithProof } from './session-access';
import { passkeyEnrollmentFreshnessSeconds } from './session-policy';
import type { AuthenticationTransaction } from './transaction-scope';

type SessionTimingPolicy = Awaited<ReturnType<typeof selectAccountSessionPolicy>>;

function unavailable(): APIError {
  return new APIError('SERVICE_UNAVAILABLE', { code: 'PASSKEY_ENROLLMENT_UNAVAILABLE' });
}

function milliseconds(value: Date | null | undefined): number {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw unavailable();
  return value.getTime();
}

function requireFreshProof(signedInAt: Date | null | undefined, verifiedAt: Date | null | undefined, checkedAt: Date | null | undefined): void {
  const signedIn = milliseconds(signedInAt);
  const verified = milliseconds(verifiedAt);
  const checked = milliseconds(checkedAt);
  if (signedIn > verified || verified > checked) throw unavailable();
  const oldest = checked - passkeyEnrollmentFreshnessSeconds * 1_000;
  if (signedIn < oldest || verified < oldest) {
    throw new APIError('UNAUTHORIZED', { code: 'FRESH_SIGN_IN_REQUIRED' });
  }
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
export function recheckPasskeyEnrollmentAccess(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
): Promise<void> {
  return recheckPasskeyProof(transaction, binding);
}

async function recheckPasskeyProof(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
  lockedTimingPolicy?: SessionTimingPolicy,
): Promise<void> {
  try {
    const policy = lockedTimingPolicy ?? await selectAccountSessionPolicy(transaction, binding.userId);
    // Includes current cookie, verified email, current factor, saved recovery
    // batch, group lock and deadlines. Recovery-code sessions cannot pass.
    const { proof } = await recheckSessionAccessWithProof(transaction, binding, { policy, action: 'resource' });
    requireFreshProof(proof?.signedInAt, proof?.verifiedAt, proof?.checkedAt);
  } catch (error) {
    if (isAPIError(error)) throw new APIError(error.status, error.body);
    throw unavailable();
  }
}

/**
 * Completion of an already-authorized exact native removal, not resource admission.
 * User/session/policy and target-key locks are already held by the native wrapper.
 */
async function recheckAfterPasskeyRemoval(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
  removedId: string,
  timingPolicy: SessionTimingPolicy,
): Promise<void> {
  try {
    const [remaining] = await transaction.select({ id: passkey.id }).from(passkey)
      .where(and(eq(passkey.id, removedId), eq(passkey.userId, binding.userId)));
    if (remaining) throw unavailable();

    // Inspect current identity, setup, sign-in policy and proof after DELETE.
    const { status, proof } = await inspectSessionAccessWithProof(transaction, binding, {
      policy: timingPolicy, action: 'resource',
    });
    const intentionalProofRemoval = status.reason === 'SESSION_FACTOR_CHANGED'
      && proof?.method === 'passkey' && proof.passkeyId === removedId
      && proof.authenticatorVersion === null && proof.recoveryVersion === null;
    if (status.reason && !intentionalProofRemoval) {
      throw new APIError(status.reason === 'SESSION_REQUIRED' ? 'UNAUTHORIZED'
        : status.reason === 'SESSION_POLICY_CHANGED' ? 'CONFLICT' : 'FORBIDDEN', { code: status.reason });
    }
    if (!intentionalProofRemoval && status.state !== 'active' && status.state !== 'warning') throw unavailable();
    // Even intentional current-key invalidation cannot excuse freshness expiry
    // while DELETE was waiting. This uses the inspector's final PostgreSQL clock.
    requireFreshProof(proof?.signedInAt, proof?.verifiedAt, proof?.checkedAt);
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
  const authorizedTransactions = new WeakSet<AuthenticationTransaction>();

  async function recheck(transaction: AuthenticationTransaction, timingPolicy?: SessionTimingPolicy) {
    authorizedTransactions.delete(transaction);
    requireExpectedViewer(binding, expected);
    await recheckPasskeyProof(transaction, binding, timingPolicy);
    authorizedTransactions.add(transaction);
  }

  return {
    userId: binding.userId,
    recheck: (transaction: AuthenticationTransaction) => recheck(transaction),
    async prepareSavedPasskeyChecks(transaction: AuthenticationTransaction) {
      try {
        // The caller already holds the user lock. Role and provenance writers
        // acquire that lock first, so only the timing class can be reused here.
        const timingPolicy = await selectAccountSessionPolicy(transaction, binding.userId);
        return {
          recheck: () => recheck(transaction, timingPolicy),
          recheckAfterRemoval: async (removedId: string) => {
            // Completion is only available after admission on this transaction.
            if (!authorizedTransactions.delete(transaction)) throw unavailable();
            requireExpectedViewer(binding, expected);
            await recheckAfterPasskeyRemoval(transaction, binding, removedId, timingPolicy);
          },
        };
      } catch (error) {
        if (isAPIError(error)) throw new APIError(error.status, error.body);
        throw unavailable();
      }
    },
  };
}
