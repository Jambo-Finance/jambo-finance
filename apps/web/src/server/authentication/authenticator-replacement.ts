import 'server-only';

import { randomBytes, randomUUID } from 'node:crypto';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { APIError, isAPIError } from 'better-auth/api';
import { symmetricDecrypt, symmetricEncrypt, type SecretConfig } from 'better-auth/crypto';
import { and, eq, sql } from 'drizzle-orm';
import { account, session, twoFactor, user, verification } from '../../database/authentication';
import type { AuthenticatorReplacementViewer } from '../../features/authentication/authenticator-replacement-contract';
import { getDatabase } from '../database';
import { selectAccountSessionPolicy } from './account-session-policy';
import { resolveCurrentSession } from './current-session';
import { authenticatorOptions } from './options';
import { getAuthentication } from './server';
import { inspectSessionAccessWithProof } from './session-access';
import type { AuthenticationTransaction } from './transaction-scope';

const proofLifetimeMs = 5 * 60_000;
const attemptLimit = 5;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const seedFormat = /^[A-Z2-7]{32}$/;
type PendingAttempt = { sessionId: string; seed: string; failures: number };

function unavailable() {
  return new APIError('INTERNAL_SERVER_ERROR', { code: 'AUTHENTICATOR_REPLACEMENT_UNAVAILABLE' });
}
function changed() {
  return new APIError('CONFLICT', { code: 'AUTHENTICATOR_REPLACEMENT_CHANGED' });
}
function freshSignInRequired() {
  return new APIError('FORBIDDEN', { code: 'FRESH_SIGN_IN_REQUIRED' });
}

async function withReplacementAccess<Result>(
  headers: Headers,
  work: (access: {
    transaction: AuthenticationTransaction;
    binding: Awaited<ReturnType<typeof resolveCurrentSession>>;
    current: { email: string; version: string };
    identifier: string;
    auth: Awaited<ReturnType<typeof getAuthentication>['$context']>;
    checkedAt: Date;
    expiresAt: Date;
    recheck(): Promise<{ checkedAt: Date; expiresAt: Date }>;
  }) => Promise<Result>,
  expectedViewer?: AuthenticatorReplacementViewer,
): Promise<Result> {
  try {
    const binding = await resolveCurrentSession(headers);
    if (expectedViewer && (binding.userId !== expectedViewer.userId || binding.sessionId !== expectedViewer.sessionId)) {
      throw new APIError('CONFLICT', { code: 'SESSION_CHANGED' });
    }
    const auth = await getAuthentication().$context;
    return await getDatabase().transaction(async transaction => {
      const [current] = await transaction.select({ email: user.email, version: user.authenticatorVersion })
        .from(user).where(eq(user.id, binding.userId)).for('no key update');
      if (!current?.version) throw freshSignInRequired();
      const policy = await selectAccountSessionPolicy(transaction, binding.userId);
      async function recheck() {
        const { status, proof } = await inspectSessionAccessWithProof(transaction, binding, { policy, action: 'resource' });
        if (status.reason || !proof?.verifiedAt || !status.idleExpiresAt
          || (proof.method !== 'totp' && proof.method !== 'passkey')) throw freshSignInRequired();
        const expiresAt = new Date(Math.min(
          proof.verifiedAt.getTime() + proofLifetimeMs, Date.parse(status.idleExpiresAt),
        ));
        if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= proof.checkedAt) throw freshSignInRequired();
        return { checkedAt: proof.checkedAt, expiresAt };
      }
      const { checkedAt, expiresAt } = await recheck();
      return work({ transaction, binding, current: { email: current.email, version: current.version },
        identifier: `authenticator-replacement:${binding.userId}`, auth, checkedAt, expiresAt, recheck });
    }, { isolationLevel: 'read committed' });
  } catch (error) {
    if (isAPIError(error)) throw new APIError(error.status, error.body);
    throw unavailable();
  }
}

async function readPendingAttempt(
  transaction: AuthenticationTransaction, identifier: string, attemptId: string, version: string,
  sessionId: string, checkedAt: Date, key: string | SecretConfig,
) {
  const [row] = await transaction.select().from(verification).where(and(
    eq(verification.id, attemptId), eq(verification.identifier, identifier), eq(verification.authenticatorVersion, version),
  ));
  if (!row || row.expiresAt <= checkedAt) throw changed();
  const pending: PendingAttempt = JSON.parse(await symmetricDecrypt({ key, data: row.value }));
  if (pending?.sessionId !== sessionId || typeof pending.seed !== 'string' || !seedFormat.test(pending.seed)
    || !Number.isInteger(pending.failures) || pending.failures < 0 || pending.failures >= attemptLimit) throw changed();
  return { row, pending };
}

async function requireBeforeDeadline(transaction: AuthenticationTransaction, deadline: Date): Promise<void> {
  const result = await transaction.execute<{ live: boolean }>(
    sql`SELECT clock_timestamp() < ${deadline.toISOString()}::timestamptz AS live`,
  );
  if (result.rows[0]?.live !== true) throw changed();
}

export function beginAuthenticatorReplacement(headers: Headers, password: string, expectedViewer?: AuthenticatorReplacementViewer) {
  return withReplacementAccess(headers, async ({ transaction, binding, current, identifier, auth, expiresAt }) => {
    const [credential, extra] = await transaction.select({ hash: account.password }).from(account)
      .where(and(eq(account.userId, binding.userId), eq(account.providerId, 'credential'))).limit(2);
    if (typeof password !== 'string' || !password || password.length > auth.password.config.maxPasswordLength
      || !credential?.hash || extra || !await auth.password.verify({ hash: credential.hash, password })) {
      throw new APIError('BAD_REQUEST', { code: 'INVALID_PASSWORD' });
    }
    const seed = base32.encode(randomBytes(20), { padding: false });
    const attemptId = randomUUID();
    const pending: PendingAttempt = { sessionId: binding.sessionId, seed, failures: 0 };
    const value = await symmetricEncrypt({ key: auth.secretConfig, data: JSON.stringify(pending) });
    // Replacing a pending request lets the same authorized account recover
    // from a lost setup response. The active two-factor row is untouched.
    await transaction.delete(verification).where(eq(verification.identifier, identifier));
    const [staged] = await transaction.insert(verification).values({
      id: attemptId, identifier, value, authenticatorVersion: current.version, expiresAt,
    }).returning({ id: verification.id });
    if (!staged) throw unavailable();
    // A wait during staging must not publish a QR code that is already expired.
    await requireBeforeDeadline(transaction, expiresAt);
    const totpURI = createOTP(base32.decode(seed), authenticatorOptions.totpOptions)
      .url(authenticatorOptions.issuer, `${current.email} (${attemptId.slice(0, 8)})`);
    return { attemptId, totpURI, expiresAt: expiresAt.toISOString() };
  }, expectedViewer);
}

export async function confirmAuthenticatorReplacement(headers: Headers, attemptId: string, code: string): Promise<void> {
  if (typeof attemptId !== 'string' || !uuid.test(attemptId)) throw changed();
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) {
    throw new APIError('BAD_REQUEST', { code: 'AUTHENTICATOR_REPLACEMENT_CODE_INVALID' });
  }

  const accepted = await withReplacementAccess(headers, async ({ transaction, binding, current, identifier, auth, checkedAt, recheck }) => {
    const { row, pending } = await readPendingAttempt(
      transaction, identifier, attemptId, current.version, binding.sessionId, checkedAt, auth.secretConfig,
    );
    const matchesAttempt = and(eq(verification.id, attemptId), eq(verification.identifier, identifier));
    const correct = await createOTP(base32.decode(pending.seed), authenticatorOptions.totpOptions).verify(code);
    if (!correct) {
      // The restricted runtime can insert/delete verification rows. Keep the
      // same attempt and expiry while recording its failure under the user lock.
      const [removed] = await transaction.delete(verification).where(matchesAttempt).returning({ id: verification.id });
      if (!removed) throw changed();
      if (++pending.failures < attemptLimit) {
        const value = await symmetricEncrypt({ key: auth.secretConfig, data: JSON.stringify(pending) });
        const [retained] = await transaction.insert(verification).values({ ...row, value }).returning({ id: verification.id });
        if (!retained) throw unavailable();
      }
      return false;
    }

    const [active, extra] = await transaction.select({ id: twoFactor.id }).from(twoFactor)
      .where(eq(twoFactor.userId, binding.userId)).limit(2).for('no key update');
    if (!active || extra) throw changed();
    const secret = await symmetricEncrypt({ key: auth.secretConfig, data: `base32:${pending.seed}` });
    const [installed] = await transaction.update(twoFactor).set({ secret, failedVerificationCount: 0, lockedUntil: null })
      .where(and(eq(twoFactor.id, active.id), eq(twoFactor.userId, binding.userId), eq(twoFactor.verified, true)))
      .returning({ secret: twoFactor.secret });
    if (installed?.secret !== secret) throw unavailable();

    // The old generation still authorizes this transaction. Once it is
    // advanced and the session is intentionally deleted, use the saved deadline.
    const latest = await recheck();
    if (row.expiresAt <= latest.checkedAt) throw changed();
    const nextVersion = randomUUID();
    const [advanced] = await transaction.update(user).set({ authenticatorVersion: nextVersion })
      .where(and(eq(user.id, binding.userId), eq(user.authenticatorVersion, current.version)))
      .returning({ version: user.authenticatorVersion });
    if (advanced?.version !== nextVersion) throw changed();
    const revoked = await transaction.delete(session).where(eq(session.userId, binding.userId));
    const [remaining] = await transaction.select({ id: session.id }).from(session).where(eq(session.userId, binding.userId)).limit(1);
    if (!revoked.rowCount || remaining) throw unavailable();
    const [consumed] = await transaction.delete(verification).where(matchesAttempt).returning({ id: verification.id });
    if (!consumed) throw changed();
    const deadline = new Date(Math.min(row.expiresAt.getTime(), latest.expiresAt.getTime()));
    await requireBeforeDeadline(transaction, deadline);
    return true;
  });
  if (!accepted) throw new APIError('BAD_REQUEST', { code: 'AUTHENTICATOR_REPLACEMENT_CODE_INVALID' });
}

export function cancelAuthenticatorReplacement(headers: Headers, attemptId: string): Promise<void> {
  if (typeof attemptId !== 'string' || !uuid.test(attemptId)) return Promise.reject(changed());
  return withReplacementAccess(headers, async ({ transaction, binding, current, identifier, auth, checkedAt }) => {
    await readPendingAttempt(transaction, identifier, attemptId, current.version, binding.sessionId, checkedAt, auth.secretConfig);
    const [removed] = await transaction.delete(verification)
      .where(and(eq(verification.id, attemptId), eq(verification.identifier, identifier))).returning({ id: verification.id });
    if (!removed) throw changed();
  });
}
