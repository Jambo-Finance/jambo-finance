import 'server-only';

import type { Auth } from 'better-auth';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { and, eq, gt, sql } from 'drizzle-orm';
import { session, twoFactor, user } from '../../database/authentication';
import type { getDatabase } from '../database';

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
  // The database is the policy clock, including when Node and Neon run on
  // different machines. Read it after native verification and its lock waits.
  const [clock] = await database.select({
    checkedAt: sql<Date>`clock_timestamp()`.mapWith(session.expiresAt),
  }).from(user).where(eq(user.id, result.user.id));
  const verifiedAt = clock?.checkedAt;
  if (!(verifiedAt instanceof Date) || !Number.isFinite(verifiedAt.getTime())) {
    throw new APIError('UNAUTHORIZED', { code: 'FACTOR_SESSION_NOT_AVAILABLE' });
  }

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
    verifiedSession.expiresAt <= verifiedAt ||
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

  // An overlapping request must not replace newer proof with an older pair.
  const verificationTimestamp = sql`${verifiedAt.toISOString()}::timestamptz`;
  const hasNewerEvidence = sql`${session.factorVerifiedAt} > ${verificationTimestamp}`;
  const connection = database;
  let authenticatorVersion: string | null = null;
  let recoveryCodesVersion: string | null = null;
  if (verificationMethod === 'passkey') {
    // Only the native passkey transaction wrapper knows which exact locked
    // credential produced this result. A response ID alone is not that proof.
    if (!verifiedPasskeyId?.trim()) {
      throw new APIError('INTERNAL_SERVER_ERROR', { code: 'FACTOR_EVIDENCE_NOT_SAVED' });
    }
  } else {
    const [account] = await connection.select({
      version: user.authenticatorVersion,
      recoveryVersion: user.recoveryCodesVersion,
      enabled: user.twoFactorEnabled,
    }).from(user).where(eq(user.id, result.user.id));
    const factors = await connection.select({ verified: twoFactor.verified })
      .from(twoFactor).where(eq(twoFactor.userId, result.user.id)).limit(2);
    if (!account?.version?.trim() || account.enabled !== true
      || factors.length !== 1 || factors[0].verified !== true
      || (verificationMethod === 'recovery-code' && !account.recoveryVersion?.trim())) {
      throw new APIError('UNAUTHORIZED', { code: 'FACTOR_SESSION_NOT_AVAILABLE' });
    }
    authenticatorVersion = account.version;
    recoveryCodesVersion = verificationMethod === 'recovery-code' ? account.recoveryVersion : null;
  }
  const [evidence] = await connection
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
    })
    .where(
      and(
        eq(session.id, verifiedSession.id),
        eq(session.token, verifiedSession.token),
        eq(session.userId, result.user.id),
        gt(session.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .returning({
      factorMethod: session.factorMethod,
      factorVerifiedAt: session.factorVerifiedAt,
    })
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
