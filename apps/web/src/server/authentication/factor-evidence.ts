import 'server-only';

import type { Auth } from 'better-auth';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { and, eq, gt, sql } from 'drizzle-orm';
import { session, twoFactor, user } from '../../database/authentication';
import { onboardingStatusRequestHeader } from '../../features/authentication/contracts';
import type { getDatabase } from '../database';
import { readVerifiedSignInSetupStatus } from './account-setup';
import type { AuthenticationTransaction } from './transaction-scope';

export const factorVerificationMethods = {
  '/two-factor/verify-totp': 'totp',
  '/two-factor/verify-backup-code': 'recovery-code',
  '/passkey/verify-authentication': 'passkey',
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

type EvidenceDatabase = Pick<ReturnType<typeof getDatabase>, 'select' | 'update'>;
type VerificationContext = Pick<Awaited<Auth['$context']>, 'session' | 'newSession'>;

export type AuthenticatorVerificationPath =
  | '/two-factor/verify-totp'
  | '/two-factor/verify-backup-code';

const recordedAuthenticatorRequests = new WeakMap<
  VerificationContext,
  string
>();

export function requestsSignInAccountSetupStatus(request: Request | undefined): boolean {
  return request?.method === 'POST' && request.headers.get(onboardingStatusRequestHeader) === '1';
}

export async function addSignInAccountSetupStatus(
  result: unknown,
  context: VerificationContext,
  transaction: AuthenticationTransaction,
  request: Request | undefined,
  factor: 'totp' | 'passkey',
): Promise<unknown> {
  // Only the native sign-in wrappers call this, after writing factor evidence
  // for the new session. They publish the envelope only after outer commit.
  if (!requestsSignInAccountSetupStatus(request) || !isRecord(result)) return result;
  const verifiedSession = context.newSession?.session;
  if (!verifiedSession || verifiedSession.factorMethod !== factor
    || !isRecord(result.user) || result.user.id !== verifiedSession.userId) return result;

  const onboardingStatus = await readVerifiedSignInSetupStatus(transaction, verifiedSession, factor);
  return onboardingStatus ? { ...result, onboardingStatus } : result;
}

async function saveSessionEvidence(
  path: string,
  body: unknown,
  result: unknown,
  context: VerificationContext,
  database: EvidenceDatabase,
  verifiedPasskeyId?: string,
): Promise<void> {
  if (!Object.hasOwn(factorVerificationMethods, path)) {
    return;
  }

  const verificationMethod =
    factorVerificationMethods[path as keyof typeof factorVerificationMethods];

  if (isAPIError(result)) {
    return;
  }

  if (
    verificationMethod === 'recovery-code' &&
    isRecord(body) &&
    body.disableSession === true
  ) {
    return;
  }

  if (
    !isRecord(result) ||
    !isRecord(result.user) ||
    typeof result.user.id !== 'string' ||
    !result.user.id
  ) {
    throw new APIError('INTERNAL_SERVER_ERROR', {
      code: 'INVALID_FACTOR_VERIFICATION_RESULT',
      message: 'Authentication verification could not be confirmed.',
    });
  }

  const responseSession = isRecord(result.session) ? result.session : undefined;
  const responseToken =
    verificationMethod === 'passkey' ? responseSession?.token : result.token;
  const previousSession = context.session?.session;

  // Initial TOTP enrollment rotates the session but returns its previous token.
  const verifiedSession =
    context.newSession?.session ??
    (verificationMethod !== 'passkey' ? previousSession : undefined);
  if (
    !verifiedSession ||
    typeof responseToken !== 'string' ||
    !responseToken ||
    verifiedSession.userId !== result.user.id ||
    (verificationMethod === 'passkey' &&
      (responseSession?.id !== verifiedSession.id ||
        responseSession?.userId !== verifiedSession.userId)) ||
    !(verifiedSession.expiresAt instanceof Date) ||
    !Number.isFinite(verifiedSession.expiresAt.getTime()) ||
    (responseToken !== verifiedSession.token &&
      !(
        verificationMethod === 'totp' &&
        context.newSession &&
        previousSession?.userId === result.user.id &&
        responseToken === previousSession.token
      ))
  ) {
    throw new APIError('UNAUTHORIZED', {
      code: 'FACTOR_SESSION_NOT_AVAILABLE',
      message: 'Please sign in again to complete verification.',
    });
  }

  // Sample the PostgreSQL clock after native verification and its lock waits.
  // In the passkey path the verifier just created this session on our locked
  // transaction. The volatile clock in this subquery is evaluated once per row.
  const passkeyClock = database.select({ checkedAt: sql<Date>`clock_timestamp()`.as('checked_at') })
    .from(user).where(eq(user.id, result.user.id)).as('factor_clock');
  let verificationTimestamp = sql`date_trunc('milliseconds', ${passkeyClock.checkedAt})`;
  let authenticatorVersion: string | null = null;
  let recoveryCodesVersion: string | null = null;
  if (verificationMethod === 'passkey') {
    // Only the native passkey transaction wrapper knows which exact locked
    // credential produced this result. A response ID alone is not that proof.
    if (!verifiedPasskeyId?.trim()) {
      throw new APIError('INTERNAL_SERVER_ERROR', { code: 'FACTOR_EVIDENCE_NOT_SAVED' });
    }
  } else {
    // Read the post-verification state, including TOTP enrollment changes, in
    // one snapshot. A second row invalidates the proof even if it is pending.
    const [account] = await database.select({
      checkedAt: sql<Date>`clock_timestamp()`.mapWith(session.expiresAt),
      version: user.authenticatorVersion,
      recoveryVersion: user.recoveryCodesVersion,
      enabled: user.twoFactorEnabled,
      hasOneVerifiedFactor: sql<boolean>`(
        SELECT count(*) = 1 AND bool_and(factors.verified IS TRUE)
        FROM (
          SELECT ${twoFactor.verified} AS verified FROM ${twoFactor}
          WHERE ${twoFactor.userId} = ${result.user.id} LIMIT 2
        ) AS factors
      )`,
    }).from(user).where(eq(user.id, result.user.id));
    const verifiedAt = account?.checkedAt;
    if (!account?.version?.trim() || account.enabled !== true
      || account.hasOneVerifiedFactor !== true
      || !(verifiedAt instanceof Date) || !Number.isFinite(verifiedAt.getTime())
      || verifiedSession.expiresAt <= verifiedAt
      || (verificationMethod === 'recovery-code' && !account.recoveryVersion?.trim())) {
      throw new APIError('UNAUTHORIZED', { code: 'FACTOR_SESSION_NOT_AVAILABLE' });
    }
    verificationTimestamp = sql`${verifiedAt.toISOString()}::timestamptz`;
    authenticatorVersion = account.version;
    recoveryCodesVersion = verificationMethod === 'recovery-code' ? account.recoveryVersion : null;
  }
  // Keep the entire tuple when an overlapping request has saved newer proof.
  const hasNewerEvidence = sql`${session.factorVerifiedAt} > ${verificationTimestamp}`;
  const currentSession = and(
    eq(session.id, verifiedSession.id),
    eq(session.token, verifiedSession.token),
    eq(session.userId, result.user.id),
    gt(session.expiresAt, sql`clock_timestamp()`),
  );
  const write = database
    .update(session)
    .set({
      factorMethod: sql`CASE WHEN ${hasNewerEvidence}
        THEN ${session.factorMethod} ELSE ${verificationMethod} END`,
      factorVerifiedAt: sql`CASE WHEN ${hasNewerEvidence}
        THEN ${session.factorVerifiedAt} ELSE ${verificationTimestamp} END`,
      factorAuthenticatorVersion: sql`CASE WHEN ${hasNewerEvidence}
        THEN ${session.factorAuthenticatorVersion} ELSE ${authenticatorVersion} END`,
      factorRecoveryCodesVersion: sql`CASE WHEN ${hasNewerEvidence}
        THEN ${session.factorRecoveryCodesVersion} ELSE ${recoveryCodesVersion} END`,
      factorPasskeyId: sql`CASE WHEN ${hasNewerEvidence}
        THEN ${session.factorPasskeyId} ELSE ${verifiedPasskeyId ?? null} END`,
    });
  const proofFields = { factorMethod: session.factorMethod, factorVerifiedAt: session.factorVerifiedAt };
  const guardedWrite = verificationMethod === 'passkey'
    ? write.from(passkeyClock).where(and(currentSession,
      sql`${verifiedSession.expiresAt.toISOString()}::timestamptz > ${verificationTimestamp}`)).returning(proofFields)
    : write.where(currentSession).returning(proofFields);
  const [evidence] = await guardedWrite
    .catch(() => {
      throw new APIError('INTERNAL_SERVER_ERROR', {
        code: 'FACTOR_EVIDENCE_NOT_SAVED',
        message: 'Authentication verification could not be saved. Please try again.',
      });
    });

  if (!evidence) {
    throw new APIError('UNAUTHORIZED', {
      code: 'FACTOR_SESSION_NOT_AVAILABLE',
      message: 'Please sign in again to complete verification.',
    });
  }

  Object.assign(verifiedSession, evidence);
}

export async function saveAuthenticatorVerificationEvidence(
  database: EvidenceDatabase,
  path: AuthenticatorVerificationPath,
  body: unknown,
  result: unknown,
  context: VerificationContext,
): Promise<void> {
  await saveSessionEvidence(path, body, result, context, database);
  recordedAuthenticatorRequests.set(context, path);
}

export async function savePasskeyVerificationEvidence(
  database: EvidenceDatabase,
  result: unknown,
  context: VerificationContext,
  verifiedPasskeyId: string,
): Promise<void> {
  const path = '/passkey/verify-authentication';
  await saveSessionEvidence(path, undefined, result, context, database, verifiedPasskeyId);
  recordedAuthenticatorRequests.set(context, path);
}

export const requireRecordedFactorEvidence = createAuthMiddleware(async (request) => {
  // Guarded authenticator verification already saved proof in its transaction.
  if (recordedAuthenticatorRequests.get(request.context) === request.path) {
    return;
  }

  if (!Object.hasOwn(factorVerificationMethods, request.path)
    || isAPIError(request.context.returned)) return;
  // A successful factor must have committed its proof before publishing a
  // cookie. Never reconstruct its generation on another pooled connection.
  // A plain error aborts the pinned dispatcher rather than retaining the
  // original endpoint's successful status/headers after an after-hook error.
  throw new Error('Authentication verification could not be confirmed.');
});
