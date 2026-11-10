import 'server-only';

import { randomUUID } from 'node:crypto';
import { APIError, isAPIError } from 'better-auth/api';
import { and, eq, sql } from 'drizzle-orm';
import { passkey, session, twoFactor, user } from '../../database/authentication';
import { signInPolicy } from '../../database/sign-in-policy';
import { sessionReference } from '../../database/session-references';
import type { SessionActivityInput, SessionLockInput, SessionPolicyReason, SessionPolicyStatus } from '../../features/authentication/session-policy-contract';
import { getDatabase } from '../database';
import { recheckCurrentSession, resolveCurrentSession, type CurrentSessionBinding } from './current-session';
import { selectApplicationSessionPolicy } from '../staff-session/policy-selection';
import { founderExportFreshnessSeconds, sessionLifetimeSeconds, sessionTiming } from './session-policy';
import type { AuthenticationTransaction } from './transaction-scope';

export type SessionPolicySelector = (
  transaction: AuthenticationTransaction,
  userId: string,
) => Promise<SessionPolicyStatus['policy']>;
// A trusted service may supply a selector, evaluated inside the user lock.
// Existing staff/client strings stay compatible; browsers never supply either.
export type SessionPolicySelection = SessionPolicyStatus['policy'] | SessionPolicySelector;
export type SessionAccessOptions = Readonly<{
  policy: SessionPolicySelection;
  action: 'resource' | 'founder-original-export';
}>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function unavailable(): APIError {
  return new APIError('SERVICE_UNAVAILABLE', { code: 'SESSION_POLICY_UNAVAILABLE' });
}
function denial(reason: SessionPolicyReason): APIError {
  return new APIError(reason === 'SESSION_REQUIRED' ? 'UNAUTHORIZED'
    : reason === 'SESSION_POLICY_CHANGED' ? 'CONFLICT' : 'FORBIDDEN', { code: reason });
}
function emptyStatus(state: 'signed-out' | 'unavailable' | 'reauthentication-required', reason: SessionPolicyReason, policy: SessionPolicyStatus['policy'] = 'client'): SessionPolicyStatus {
  return { state, policy, reason, signInId: null, revision: null,
    serverNow: null, warningAt: null, idleExpiresAt: null, absoluteExpiresAt: null };
}
function milliseconds(value: Date | null): number {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw unavailable();
  return value.getTime();
}

async function inspectSessionAccess(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
  options: SessionAccessOptions,
  policyLock: 'share' | 'update' = 'share',
): Promise<SessionPolicyStatus> {
  const policy = await selectPolicy(transaction, binding, options.policy);
  if (!['resource', 'founder-original-export'].includes(options.action)
    || (policy === 'client' && options.action === 'founder-original-export')) throw unavailable();
  await recheckCurrentSession(transaction, binding);
  const [current] = await transaction.select({
    signInId: signInPolicy.signInId, revision: signInPolicy.revision,
    signedInAt: signInPolicy.signedInAt, absoluteExpiresAt: signInPolicy.absoluteExpiresAt,
    lastActivityAt: signInPolicy.lastActivityAt, lockedAt: signInPolicy.lockedAt,
    nativeExpiresAt: session.expiresAt,
    factorMethod: session.factorMethod, factorVerifiedAt: session.factorVerifiedAt,
    factorAuthenticatorVersion: session.factorAuthenticatorVersion,
    factorRecoveryCodesVersion: session.factorRecoveryCodesVersion,
    factorPasskeyId: session.factorPasskeyId,
    emailVerified: user.emailVerified, twoFactorEnabled: user.twoFactorEnabled,
    authenticatorVersion: user.authenticatorVersion, recoveryCodesVersion: user.recoveryCodesVersion,
    acknowledgedVersion: user.recoveryCodesAcknowledgedVersion,
    verifiedFactorCount: sql<number>`(SELECT count(*)::int FROM ${twoFactor}
      WHERE ${twoFactor.userId} = ${user.id} AND ${twoFactor.verified} = true)`,
    factorCount: sql<number>`(SELECT count(*)::int FROM ${twoFactor} WHERE ${twoFactor.userId} = ${user.id})`,
  }).from(session).innerJoin(user, eq(user.id, session.userId))
    .innerJoin(sessionReference, and(eq(sessionReference.nativeSessionId, session.id), eq(sessionReference.userId, user.id)))
    .innerJoin(signInPolicy, and(eq(signInPolicy.signInId, sessionReference.signInId), eq(signInPolicy.userId, user.id)))
    .where(and(eq(session.id, binding.sessionId), eq(user.id, binding.userId)))
    .for(policyLock, { of: signInPolicy });
  if (!current) return emptyStatus('reauthentication-required', 'SESSION_POLICY_REQUIRED', policy);

  // Exact credential ownership must survive later case waits. Native key removal
  // cannot commit ahead of a protected operation already holding this row lock.
  let ownsPasskey = false;
  if (current.factorMethod === 'passkey' && current.factorPasskeyId) {
    const [credential] = await transaction.select({ id: passkey.id }).from(passkey)
      .where(and(eq(passkey.id, current.factorPasskeyId), eq(passkey.userId, binding.userId))).for('share');
    ownsPasskey = Boolean(credential);
  }
  await recheckCurrentSession(transaction, binding);
  const [clock] = await transaction.select({
    now: sql<Date>`clock_timestamp()`.mapWith(session.expiresAt),
  }).from(user).where(eq(user.id, binding.userId));
  const now = milliseconds(clock?.now ?? null);
  const signedIn = milliseconds(current.signedInAt);
  const lastActivity = milliseconds(current.lastActivityAt);
  const absolute = Math.min(milliseconds(current.absoluteExpiresAt), milliseconds(current.nativeExpiresAt));
  if (!uuid.test(current.signInId) || !uuid.test(current.revision) || signedIn > now
    || lastActivity < signedIn || lastActivity > now
    || absolute > signedIn + sessionLifetimeSeconds * 1_000 || absolute <= signedIn) throw unavailable();
  const { idleSeconds, warningSeconds } = sessionTiming(policy);
  const idle = Math.min(lastActivity + idleSeconds * 1_000, absolute);
  const warning = Math.max(signedIn, idle - warningSeconds * 1_000);
  const base = { policy, signInId: current.signInId, revision: current.revision,
    serverNow: new Date(now).toISOString(), warningAt: new Date(warning).toISOString(),
    idleExpiresAt: new Date(idle).toISOString(), absoluteExpiresAt: new Date(absolute).toISOString() };
  const deny = (state: SessionPolicyStatus['state'], reason: SessionPolicyReason): SessionPolicyStatus => ({ ...base, state, reason });
  if (absolute <= now) return deny('reauthentication-required', 'SESSION_ABSOLUTE_EXPIRED');
  if (current.lockedAt !== null) {
    if (milliseconds(current.lockedAt) > now) throw unavailable();
    return deny('locked', 'SESSION_LOCKED');
  }
  if (idle <= now) return deny('locked', 'SESSION_IDLE_EXPIRED');
  if (!current.emailVerified || current.twoFactorEnabled !== true || current.factorCount !== 1
    || current.verifiedFactorCount !== 1 || !uuid.test(current.authenticatorVersion ?? '')
    || !uuid.test(current.recoveryCodesVersion ?? '') || current.acknowledgedVersion !== current.recoveryCodesVersion) {
    return deny('setup-required', 'ACCOUNT_SETUP_REQUIRED');
  }
  if (!current.factorMethod || !current.factorVerifiedAt) return deny('reauthentication-required', 'SESSION_FACTOR_REQUIRED');
  const verified = milliseconds(current.factorVerifiedAt);
  if (verified < signedIn || verified > now) return deny('reauthentication-required', 'SESSION_FACTOR_CHANGED');
  if (current.factorMethod === 'recovery-code') {
    if (current.factorAuthenticatorVersion !== current.authenticatorVersion
      || current.factorRecoveryCodesVersion !== current.recoveryCodesVersion || current.factorPasskeyId !== null) {
      return deny('reauthentication-required', 'SESSION_FACTOR_CHANGED');
    }
    return deny('recovery-restricted', 'RECOVERY_SESSION_RESTRICTED');
  }
  if (current.factorMethod === 'totp') {
    if (current.factorAuthenticatorVersion !== current.authenticatorVersion
      || current.factorRecoveryCodesVersion !== null || current.factorPasskeyId !== null) {
      return deny('reauthentication-required', 'SESSION_FACTOR_CHANGED');
    }
  } else if (current.factorMethod !== 'passkey' || !ownsPasskey
    || current.factorAuthenticatorVersion !== null || current.factorRecoveryCodesVersion !== null) {
    return deny('reauthentication-required', 'SESSION_FACTOR_CHANGED');
  }
  if (options.action === 'founder-original-export' && now - verified > founderExportFreshnessSeconds * 1_000) {
    return deny('reauthentication-required', 'STEP_UP_REQUIRED');
  }
  return { ...base, state: warning <= now ? 'warning' : 'active', reason: null };
}

/** Caller already holds all relevant users at final strength; call again after domain waits. */
export async function recheckSessionAccess(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
  options: SessionAccessOptions,
): Promise<SessionPolicyStatus> {
  try {
    const status = await inspectSessionAccess(transaction, binding, options);
    if (status.reason) throw denial(status.reason);
    return status;
  } catch (error) {
    if (isAPIError(error)) throw new APIError(error.status, error.body);
    throw unavailable();
  }
}

async function selectPolicy(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
  selection: SessionPolicySelection,
): Promise<SessionPolicyStatus['policy']> {
  const policy = typeof selection === 'function' ? await selection(transaction, binding.userId) : selection;
  if (policy !== 'admin' && policy !== 'staff' && policy !== 'client') throw unavailable();
  return policy;
}

export async function readSessionPolicyStatus(headers: Headers, selection: SessionPolicySelection = selectApplicationSessionPolicy): Promise<SessionPolicyStatus> {
  let policy: SessionPolicyStatus['policy'] = typeof selection === 'function' ? 'client' : selection;
  try {
    const binding = await resolveCurrentSession(headers);
    return await getDatabase().transaction(async transaction => {
      await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId)).for('share');
      policy = await selectPolicy(transaction, binding, selection);
      return inspectSessionAccess(transaction, binding, { policy, action: 'resource' });
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    if (isAPIError(error) && error.statusCode === 401) return emptyStatus('signed-out', 'SESSION_REQUIRED', policy);
    return emptyStatus('unavailable', 'SESSION_POLICY_UNAVAILABLE', policy);
  }
}

async function withPolicyWriter<Result>(headers: Headers, work: (transaction: AuthenticationTransaction, binding: CurrentSessionBinding) => Promise<Result>) {
  const binding = await resolveCurrentSession(headers);
  try {
    return await getDatabase().transaction(async transaction => {
      await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId)).for('no key update');
      return work(transaction, binding);
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    if (isAPIError(error)) throw new APIError(error.status, error.body);
    throw unavailable();
  }
}

export async function recordSessionActivity(headers: Headers, input: SessionActivityInput, selection: SessionPolicySelection = selectApplicationSessionPolicy): Promise<SessionPolicyStatus> {
  if (!uuid.test(input.signInId) || !uuid.test(input.revision)) throw denial('SESSION_POLICY_CHANGED');
  return withPolicyWriter(headers, async (transaction, binding) => {
    const policy = await selectPolicy(transaction, binding, selection);
    const before = await inspectSessionAccess(transaction, binding, { policy, action: 'resource' }, 'update');
    if (before.reason) throw denial(before.reason);
    if (before.signInId !== input.signInId || before.revision !== input.revision) throw denial('SESSION_POLICY_CHANGED');
    // One materialized PostgreSQL clock supplies both the predicate and value.
    // Multiple clock_timestamp() calls could cross expiry inside one statement.
    const saved = await transaction.execute(sql`
      WITH policy_clock AS MATERIALIZED (SELECT clock_timestamp() AS checked_at)
      UPDATE ${signInPolicy}
      SET last_activity_at = policy_clock.checked_at, revision = ${randomUUID()}
      FROM policy_clock
      WHERE ${signInPolicy.signInId} = ${input.signInId}
        AND ${signInPolicy.userId} = ${binding.userId}
        AND ${signInPolicy.revision} = ${input.revision}
        AND ${signInPolicy.lockedAt} IS NULL
        AND ${signInPolicy.lastActivityAt} + ${sessionTiming(policy).idleSeconds} * interval '1 second' > policy_clock.checked_at
        AND ${signInPolicy.absoluteExpiresAt} > policy_clock.checked_at
      RETURNING ${signInPolicy.signInId}
    `);
    if (saved.rowCount !== 1) throw denial('SESSION_POLICY_CHANGED');
    return recheckSessionAccess(transaction, binding, { policy, action: 'resource' });
  });
}

export async function lockCurrentSignIn(headers: Headers, input: SessionLockInput, selection: SessionPolicySelection = selectApplicationSessionPolicy): Promise<SessionPolicyStatus> {
  if (!uuid.test(input.signInId)) throw denial('SESSION_POLICY_CHANGED');
  return withPolicyWriter(headers, async (transaction, binding) => {
    const policy = await selectPolicy(transaction, binding, selection);
    // Lock also works during an idle expiry: it never supplies admission or
    // clears a lock. The supported current-session binding still has to exist.
    const before = await inspectSessionAccess(transaction, binding, { policy, action: 'resource' }, 'update');
    if (before.signInId !== input.signInId) throw denial('SESSION_POLICY_CHANGED');
    if (before.reason === 'SESSION_ABSOLUTE_EXPIRED') return before;
    await transaction.execute(sql`
      WITH policy_clock AS MATERIALIZED (SELECT clock_timestamp() AS checked_at)
      UPDATE ${signInPolicy}
      SET locked_at = COALESCE(${signInPolicy.lockedAt}, policy_clock.checked_at), revision = ${randomUUID()}
      FROM policy_clock
      WHERE ${signInPolicy.signInId} = ${input.signInId}
        AND ${signInPolicy.userId} = ${binding.userId}
        AND ${signInPolicy.absoluteExpiresAt} > policy_clock.checked_at
    `);
    return inspectSessionAccess(transaction, binding, { policy, action: 'resource' });
  });
}
