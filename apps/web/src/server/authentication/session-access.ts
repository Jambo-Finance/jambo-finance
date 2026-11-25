import 'server-only';

import { randomUUID } from 'node:crypto';
import { APIError, isAPIError } from 'better-auth/api';
import { and, eq, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { passkey, session, twoFactor, user } from '../../database/authentication';
import { signInPolicy } from '../../database/sign-in-policy';
import { sessionReference } from '../../database/session-references';
import type { SessionActivityInput, SessionLockInput, SessionPolicyReason, SessionPolicyStatus } from '../../features/authentication/session-policy-contract';
import { getDatabase } from '../database';
import { selectAccountSessionPolicy } from './account-session-policy';
import { currentSessionLockQuery, readLockedSessionClock, readLockedSessionRows, readLockedSessionClockAndCheck, recheckCurrentSession, resolveCurrentSession, type CurrentSessionBinding } from './current-session';
import { selectApplicationSessionAuthority, selectApplicationSessionPolicy, sessionPolicyFromAuthority } from '../staff-session/policy-selection';
import { founderExportFreshnessSeconds, recoveryCodeRegenerationFreshnessSeconds, sessionLifetimeSeconds, sessionTiming } from './session-policy';
import type { AuthenticationTransaction } from './transaction-scope';

export type SessionPolicySelector = (
  transaction: AuthenticationTransaction,
  userId: string,
) => Promise<SessionPolicyStatus['policy']>;
// A trusted service may supply a selector, evaluated inside the user lock.
// Existing staff/client strings stay compatible; browsers never supply either.
export type SessionPolicySelection = SessionPolicyStatus['policy'] | SessionPolicySelector;
/** Server-owned read lock and synchronous schema decoder/admitter only. */
export type SessionResourceReadLockExecutor = <Result>(
  lockQuery: SQLWrapper,
  admit: (rows: readonly Record<string, unknown>[]) => Result,
) => Promise<Result>;

export type SessionAccessOptions = Readonly<{
  policy: SessionPolicySelection;
  action: 'resource' | 'founder-original-export' | 'recovery-code-regeneration';
}>;
type SignInPolicyLock = 'share' | 'key share' | 'no key update' | 'update';
type AccountLock = 'share' | 'no key update';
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

const sessionPolicyFactSelection = {
    signInId: signInPolicy.signInId, revision: signInPolicy.revision,
    signedInAt: signInPolicy.signedInAt, absoluteExpiresAt: signInPolicy.absoluteExpiresAt,
    lastActivityAt: signInPolicy.lastActivityAt, lockedAt: signInPolicy.lockedAt,
};
const sessionAccessFactSelection = {
    ...sessionPolicyFactSelection,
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
};

async function readSessionAccessFacts(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
  policyLock: SignInPolicyLock,
) {
  const [current] = await transaction.select(sessionAccessFactSelection).from(session).innerJoin(user, eq(user.id, session.userId))
    .innerJoin(sessionReference, and(eq(sessionReference.nativeSessionId, session.id), eq(sessionReference.userId, user.id)))
    .innerJoin(signInPolicy, and(eq(signInPolicy.signInId, sessionReference.signInId), eq(signInPolicy.userId, user.id)))
    .where(and(eq(session.id, binding.sessionId), eq(user.id, binding.userId)))
    .for(policyLock, { of: signInPolicy });
  return current;
}

type SerializedSessionAccessFacts = {
  [Key in keyof SessionAccessFacts]: SessionAccessFacts[Key] extends Date | null
    ? string | Extract<SessionAccessFacts[Key], null> : SessionAccessFacts[Key];
};
type SerializedSessionPolicyFacts = Pick<SerializedSessionAccessFacts, keyof typeof sessionPolicyFactSelection>;

function sessionAccessFactsSql(fields: Readonly<Record<string, SQLWrapper>> = sessionAccessFactSelection) {
  return sql`json_build_object(${sql.join(Object.entries(fields)
    .flatMap(([name, field]) => [sql`${name}::text`, sql`${field}`]), sql`, `)})`;
}

/** A fresh read-only comparison, including trigger writes on this transaction. */
function sessionAccessFactsMatch(transaction: AuthenticationTransaction, binding: CurrentSessionBinding,
  expected: SerializedSessionAccessFacts): SQL<boolean> {
  const ownsKey = expected.factorMethod !== 'passkey' ? sql`true` : sql`EXISTS (
    SELECT 1 FROM ${passkey} WHERE ${passkey.id} = ${expected.factorPasskeyId}
      AND ${passkey.userId} = ${binding.userId}
  )`;
  const unchanged = transaction.select({ value: sql`1` }).from(session)
    .innerJoin(user, eq(user.id, session.userId))
    .innerJoin(sessionReference, and(eq(sessionReference.nativeSessionId, session.id), eq(sessionReference.userId, user.id)))
    .innerJoin(signInPolicy, and(eq(signInPolicy.signInId, sessionReference.signInId), eq(signInPolicy.userId, user.id)))
    .where(and(eq(session.id, binding.sessionId), eq(user.id, binding.userId), ownsKey,
      sql<boolean>`${sessionAccessFactsSql()}::jsonb = ${JSON.stringify(expected)}::jsonb`));
  return sql<boolean>`EXISTS (${unchanged})`;
}

function sessionAccessDate(value: string): Date {
  if (typeof value !== 'string') throw unavailable();
  const date = session.expiresAt.mapFromDriverValue(value);
  if (!(date instanceof Date)) throw unavailable();
  milliseconds(date);
  return date;
}

/** The JSON projection keeps one fact selection; restore the column date decoder. */
function decodeSessionAccessFacts(value: SerializedSessionAccessFacts): SessionAccessFacts {
  return { ...value,
    signedInAt: sessionAccessDate(value.signedInAt),
    absoluteExpiresAt: sessionAccessDate(value.absoluteExpiresAt),
    lastActivityAt: sessionAccessDate(value.lastActivityAt),
    lockedAt: value.lockedAt === null ? null : sessionAccessDate(value.lockedAt),
    nativeExpiresAt: sessionAccessDate(value.nativeExpiresAt),
    factorVerifiedAt: value.factorVerifiedAt === null ? null : sessionAccessDate(value.factorVerifiedAt),
  };
}

/** Account reads use SHARE; activity retains its existing NO KEY UPDATE lock. */
async function lockAccountSessionAccessFacts(transaction: AuthenticationTransaction, binding: CurrentSessionBinding,
  policyLock: 'share' | 'no key update' = 'share') {
  // Activity retains its separate native read and stronger policy-lock path.
  const nativeSession = policyLock === 'share' ? currentSessionLockQuery(transaction, binding) : null;
  if (!nativeSession) await recheckCurrentSession(transaction, binding);
  const authority = selectApplicationSessionAuthority(transaction, binding.userId).as('application_session_authority');
  // The locking native CTE can yield a newer row after an actual lock wait.
  // Never re-read its session-owned proof from this statement's old snapshot.
  const nativeFacts = nativeSession ? {
    ...sessionAccessFactSelection,
    nativeExpiresAt: sql`resource_native_session.expires_at`,
    factorMethod: sql`resource_native_session.factor_method`,
    factorVerifiedAt: sql`resource_native_session.factor_verified_at`,
    factorAuthenticatorVersion: sql`resource_native_session.factor_authenticator_version`,
    factorRecoveryCodesVersion: sql`resource_native_session.factor_recovery_codes_version`,
    factorPasskeyId: sql`resource_native_session.factor_passkey_id`,
  } : sessionAccessFactSelection;
  const facts = sessionAccessFactsSql(nativeFacts).as('facts');
  const selectedFacts = transaction.select({ facts,
    staffUserId: authority.staffUserId, membershipUserId: authority.membershipUserId, admin: authority.admin,
  }).from(session);
  const exactFacts = nativeSession ? selectedFacts.innerJoin(sql`resource_native_session`,
    sql`${session.id} = resource_native_session.session_id AND ${session.userId} = resource_native_session.user_id`)
    : selectedFacts;
  const lockedFacts = exactFacts.innerJoin(user, eq(user.id, session.userId))
    .innerJoin(sessionReference, and(eq(sessionReference.nativeSessionId, session.id), eq(sessionReference.userId, user.id)))
    .innerJoin(signInPolicy, and(eq(signInPolicy.signInId, sessionReference.signInId), eq(signInPolicy.userId, user.id)))
    .innerJoin(authority, sql`true`)
    .where(and(eq(session.id, binding.sessionId), eq(user.id, binding.userId)))
    .for(policyLock, { of: signInPolicy });
  const { rows: [locked] } = await transaction.execute<{
    facts: SerializedSessionAccessFacts; staff_user_id: string | null;
    membership_user_id: string | null; admin: boolean; checked_at: string; native_current: boolean;
  }>(sql`
    WITH ${nativeSession ? sql`resource_native_session AS MATERIALIZED (${nativeSession}),` : sql``}
    locked_account_access AS MATERIALIZED (${lockedFacts}),
    timed_account_access AS MATERIALIZED (
      SELECT facts, staff_user_id, membership_user_id, admin, clock_timestamp() AS checked_at
      FROM locked_account_access
    )
    SELECT *, (facts->>'nativeExpiresAt')::timestamptz > checked_at AS native_current
    FROM timed_account_access
  `);
  if (!locked) {
    // Preserve the existing missing-policy and exact-native-session failures.
    const result = await lockSessionAccessFacts(transaction, binding,
      { policy: selectAccountSessionPolicy, action: 'resource' }, policyLock, 'acquire');
    return { ...result, serializedFacts: null,
      checkedAt: await readLockedSessionClock(transaction, binding, result.current?.signInId) };
  }
  const current = decodeSessionAccessFacts(locked.facts);
  const policy = sessionPolicyFromAuthority({ staffUserId: locked.staff_user_id,
    membershipUserId: locked.membership_user_id, admin: locked.admin });
  let checkedAt = sessionAccessDate(locked.checked_at);
  let ownsPasskey = false;
  if (current.factorMethod === 'passkey' && current.factorPasskeyId) {
    const [credential] = await transaction.select({ id: passkey.id }).from(passkey)
      .where(and(eq(passkey.id, current.factorPasskeyId), eq(passkey.userId, binding.userId))).for('share');
    ownsPasskey = Boolean(credential);
    checkedAt = await readLockedSessionClock(transaction, binding, current.signInId);
  } else if (locked.native_current !== true) {
    // Native expiry remains 401, rather than becoming a policy-expiry 403.
    await readLockedSessionClock(transaction, binding, current.signInId);
    throw unavailable();
  }
  return { policy, current, ownsPasskey, checkedAt, serializedFacts: locked.facts };
}

/** Inspect on the caller's connection, with private factor evidence for passkey changes. */
export async function inspectSessionAccessWithProof(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
  options: SessionAccessOptions,
  policyLock: 'share' | 'update' = 'share',
) {
  return inspectSessionAccessInTransaction(transaction, binding, options, policyLock, 'acquire');
}

async function lockSessionAccessFacts(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
  options: SessionAccessOptions,
  policyLock: SignInPolicyLock,
  nativeSessionLock: 'acquire' | 'held',
) {
  const policy = await selectPolicy(transaction, binding, options.policy);
  if (!['resource', 'founder-original-export', 'recovery-code-regeneration'].includes(options.action)
    || (policy === 'client' && options.action === 'founder-original-export')) throw unavailable();
  if (nativeSessionLock === 'acquire') await recheckCurrentSession(transaction, binding);
  const current = await readSessionAccessFacts(transaction, binding, policyLock);
  if (!current) {
    // A missing projection after the write can also mean that the native
    // session is gone. Preserve the exact-token denial in that case.
    if (nativeSessionLock === 'held') await readLockedSessionClock(transaction, binding);
    return { policy, current: null, ownsPasskey: false };
  }

  // Exact credential ownership must survive later case waits. Native key removal
  // cannot commit ahead of a protected operation already holding this row lock.
  let ownsPasskey = false;
  if (current.factorMethod === 'passkey' && current.factorPasskeyId) {
    const [credential] = await transaction.select({ id: passkey.id }).from(passkey)
      .where(and(eq(passkey.id, current.factorPasskeyId), eq(passkey.userId, binding.userId))).for('share');
    ownsPasskey = Boolean(credential);
  }
  return { policy, current, ownsPasskey };
}

async function inspectSessionAccessInTransaction(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
  options: SessionAccessOptions,
  policyLock: SignInPolicyLock,
  nativeSessionLock: 'acquire' | 'held',
) {
  const { policy, current, ownsPasskey } = await lockSessionAccessFacts(transaction, binding, options, policyLock, nativeSessionLock);
  if (!current) return { status: emptyStatus('reauthentication-required', 'SESSION_POLICY_REQUIRED', policy), proof: null };
  // The native session is already locked. Check its exact token and expiry
  // once more using the same PostgreSQL wall time as the policy and factor.
  const checkedAt = await readLockedSessionClock(transaction, binding);
  const status = evaluateSessionAccess(current, ownsPasskey, milliseconds(checkedAt), policy, options.action);
  return { status, proof: {
    checkedAt, signedInAt: current.signedInAt, verifiedAt: current.factorVerifiedAt,
    method: current.factorMethod, passkeyId: current.factorPasskeyId,
    authenticatorVersion: current.factorAuthenticatorVersion, recoveryVersion: current.factorRecoveryCodesVersion,
  } };
}

/** The resource holds the user lock and uses this guard on the same connection. */
export async function lockResourceSessionAccess(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
  selection: SessionPolicySelection,
) {
  const defaultFacts = selection === selectAccountSessionPolicy || selection === selectApplicationSessionPolicy
    ? await lockAccountSessionAccessFacts(transaction, binding)
    : null;
  const locked = defaultFacts ?? await lockSessionAccessFacts(transaction, binding,
    { policy: selection, action: 'resource' }, 'share', 'acquire');
  const { policy, current, ownsPasskey } = locked;

  // User, native session, policy and exact credential locks protect these facts.
  // Recheck the binding, retained sign-in and wall clock after each resource wait.
  const statusAt = (checkedAt: Date) => current
    ? evaluateSessionAccess(current, ownsPasskey, milliseconds(checkedAt), policy, 'resource')
    : emptyStatus('reauthentication-required', 'SESSION_POLICY_REQUIRED', policy);
  const readStatus = async () => statusAt(await readLockedSessionClock(transaction, binding, current?.signInId));
  const initialStatus = defaultFacts ? statusAt(defaultFacts.checkedAt) : undefined;
  const lockAndAssertCurrent: SessionResourceReadLockExecutor = async (lockQuery, admit) => {
    const lockedRows = await readLockedSessionRows(transaction, binding, current?.signInId, lockQuery);
    // Preserve the existing domain-absence error before the post-lock native
    // check. The callback must finish synchronously and cannot request a clock.
    const admitted = admit(lockedRows.rows);
    if (admitted && (typeof admitted === 'object' || typeof admitted === 'function')
      && typeof (admitted as { then?: unknown }).then === 'function') throw unavailable();
    const status = statusAt(lockedRows.assertCurrent());
    if (status.reason !== null) throw denial(status.reason);
    return admitted;
  };
  return { initialStatus, readStatus, lockAndAssertCurrent, async assertCurrent(check?: SQL<boolean>) {
    const checked = check === undefined ? null
      : await readLockedSessionClockAndCheck(transaction, binding, current?.signInId, check);
    const currentStatus = checked ? statusAt(checked.checkedAt) : await readStatus();
    if (currentStatus.reason !== null) throw denial(currentStatus.reason);
    if (checked && !checked.allowed) throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' });
    return currentStatus;
  } };
}

/** The draft savepoint uses the outer Dashboard connection and a guard for that retry. */
export async function lockDashboardSessionAccess(transaction: AuthenticationTransaction, binding: CurrentSessionBinding) {
  const guard = await lockResourceSessionAccess(transaction, binding, selectAccountSessionPolicy);
  const status = guard.initialStatus ?? await guard.readStatus();
  return { status, assertCurrent: status.reason === null ? guard.assertCurrent : null };
}

type SessionAccessFacts = NonNullable<Awaited<ReturnType<typeof readSessionAccessFacts>>>;

function evaluateSessionAccess(
  current: SessionAccessFacts,
  ownsPasskey: boolean,
  now: number,
  policy: SessionPolicyStatus['policy'],
  action: SessionAccessOptions['action'],
): SessionPolicyStatus {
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
  // Someone who lost their displayed batch must be able to issue a replacement
  // with fresh proof. Every protected resource still requires acknowledgement.
  const batchAdmitted = current.acknowledgedVersion === current.recoveryCodesVersion
    || (action === 'recovery-code-regeneration' && current.acknowledgedVersion === null);
  if (!current.emailVerified || current.twoFactorEnabled !== true || current.factorCount !== 1
    || current.verifiedFactorCount !== 1 || !uuid.test(current.authenticatorVersion ?? '')
    || !uuid.test(current.recoveryCodesVersion ?? '') || !batchAdmitted) {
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
  if (action === 'founder-original-export' && now - verified > founderExportFreshnessSeconds * 1_000) {
    return deny('reauthentication-required', 'STEP_UP_REQUIRED');
  }
  if (action === 'recovery-code-regeneration' && now - verified > recoveryCodeRegenerationFreshnessSeconds * 1_000) {
    return deny('reauthentication-required', 'STEP_UP_REQUIRED');
  }
  return { ...base, state: warning <= now ? 'warning' : 'active', reason: null };
}

async function inspectSessionAccess(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
  options: SessionAccessOptions,
  policyLock: SignInPolicyLock = 'share',
): Promise<SessionPolicyStatus> {
  return (await inspectSessionAccessInTransaction(transaction, binding, options, policyLock, 'acquire')).status;
}

/** Caller already holds all relevant users at final strength; call again after domain waits. */
export async function recheckSessionAccess(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
  options: SessionAccessOptions,
): Promise<SessionPolicyStatus> {
  return (await recheckSessionAccessWithProof(transaction, binding, options)).status;
}

export async function recheckSessionAccessWithProof(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
  options: SessionAccessOptions,
) {
  try {
    const inspection = await inspectSessionAccessWithProof(transaction, binding, options);
    if (inspection.status.reason) throw denial(inspection.status.reason);
    return inspection;
  } catch (error) {
    if (isAPIError(error)) throw new APIError(error.status, error.body);
    throw unavailable();
  }
}

/** Only the saved-passkey list uses a policy lock compatible with activity writes. */
export async function recheckSavedPasskeyListAccess(
  transaction: AuthenticationTransaction,
  binding: CurrentSessionBinding,
  policy: SessionPolicyStatus['policy'],
): Promise<void> {
  try {
    const options = { policy, action: 'resource' } as const;
    let status = await inspectSessionAccess(transaction, binding, options, 'key share');
    if (status.reason === 'SESSION_IDLE_EXPIRED') {
      // A heartbeat can still be committing its new idle deadline. Wait on
      // that write and check the exact session, proof and clock again once.
      status = await inspectSessionAccess(transaction, binding, options);
    }
    if (status.reason) throw denial(status.reason);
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

async function withPolicyWriter<Result>(
  headers: Headers,
  work: (transaction: AuthenticationTransaction, binding: CurrentSessionBinding) => Promise<Result>,
  accountLock: AccountLock = 'no key update',
) {
  const binding = await resolveCurrentSession(headers);
  try {
    return await getDatabase().transaction(async transaction => {
      await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId)).for(accountLock);
      return work(transaction, binding);
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    if (isAPIError(error)) throw new APIError(error.status, error.body);
    throw unavailable();
  }
}

export function recordSessionActivity(headers: Headers, input: SessionActivityInput, selection: SessionPolicySelection = selectApplicationSessionPolicy): Promise<SessionPolicyStatus> {
  return writeSessionActivity(headers, input, selection, 'no key update');
}

export function recordAccountSessionActivity(headers: Headers, input: SessionActivityInput): Promise<SessionPolicyStatus> {
  return writeSessionActivity(headers, input, selectAccountSessionPolicy, 'share');
}

async function writeSessionActivity(
  headers: Headers,
  input: SessionActivityInput,
  selection: SessionPolicySelection,
  accountLock: AccountLock,
): Promise<SessionPolicyStatus> {
  if (!uuid.test(input.signInId) || !uuid.test(input.revision)) throw denial('SESSION_POLICY_CHANGED');
  return withPolicyWriter(headers, async (transaction, binding) => {
    const accountFacts = selection === selectAccountSessionPolicy && accountLock === 'share'
      ? await lockAccountSessionAccessFacts(transaction, binding, 'no key update') : null;
    const policy = accountFacts?.policy ?? await selectPolicy(transaction, binding, selection);
    const policyLock = accountLock === 'share' ? 'no key update' : 'update';
    const before = accountFacts ? (accountFacts.current
      ? evaluateSessionAccess(accountFacts.current, accountFacts.ownsPasskey, milliseconds(accountFacts.checkedAt), policy, 'resource')
      : emptyStatus('reauthentication-required', 'SESSION_POLICY_REQUIRED', policy))
      : await inspectSessionAccess(transaction, binding, { policy, action: 'resource' }, policyLock);
    if (before.reason) throw denial(before.reason);
    if (before.signInId !== input.signInId || before.revision !== input.revision) throw denial('SESSION_POLICY_CHANGED');
    // One materialized PostgreSQL clock supplies both the predicate and value.
    // Multiple clock_timestamp() calls could cross expiry inside one statement.
    const returning = accountFacts
      ? sql`${sessionAccessFactsSql(sessionPolicyFactSelection)} AS policy_facts` : sql`${signInPolicy.signInId}`;
    const saved = await transaction.execute<{ policy_facts?: SerializedSessionPolicyFacts }>(sql`
      WITH policy_clock AS MATERIALIZED (SELECT clock_timestamp() AS checked_at)
      UPDATE ${signInPolicy}
      SET last_activity_at = policy_clock.checked_at, revision = ${randomUUID()}
      FROM policy_clock
      WHERE ${signInPolicy.signInId} = ${input.signInId}
        AND ${signInPolicy.userId} = ${binding.userId}
        AND ${signInPolicy.revision} = ${input.revision}
        AND ${signInPolicy.lockedAt} IS NULL
        AND ${signInPolicy.lastActivityAt} <= policy_clock.checked_at
        AND ${signInPolicy.lastActivityAt} + ${sessionTiming(policy).idleSeconds} * interval '1 second' > policy_clock.checked_at
        AND ${signInPolicy.absoluteExpiresAt} > policy_clock.checked_at
      RETURNING ${returning}
    `);
    if (saved.rowCount !== 1) throw denial('SESSION_POLICY_CHANGED');
    const returnedPolicy = saved.rows[0]?.policy_facts;
    if (accountFacts?.serializedFacts && returnedPolicy) {
      // Raw timestamps retain PostgreSQL precision. A trigger may change other
      // proof or policy rows despite our locks, so verify rather than assume.
      const expected = { ...accountFacts.serializedFacts, ...returnedPolicy };
      const checked = await readLockedSessionClockAndCheck(transaction, binding, expected.signInId,
        sessionAccessFactsMatch(transaction, binding, expected));
      if (checked.allowed) {
        const status = evaluateSessionAccess(decodeSessionAccessFacts(expected), accountFacts.ownsPasskey,
          milliseconds(checked.checkedAt), policy, 'resource');
        if (status.reason) throw denial(status.reason);
        return status;
      }
    }
    // Preflight locked this exact native session on this transaction. Reread
    // changed/uncaptured facts after UPDATE and sample the clock again.
    const { status } = await inspectSessionAccessInTransaction(
      transaction, binding, { policy, action: 'resource' }, policyLock === 'no key update' ? policyLock : 'share', 'held',
    );
    if (status.reason) throw denial(status.reason);
    return status;
  }, accountLock);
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
