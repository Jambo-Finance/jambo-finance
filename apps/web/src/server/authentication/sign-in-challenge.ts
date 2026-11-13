import 'server-only';

import type { Auth } from 'better-auth';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { desc, eq, getTableColumns, sql } from 'drizzle-orm';
import { twoFactor, user, verification } from '../../database/authentication';
import type { AuthenticationTransaction } from './transaction-scope';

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

export function readAuthenticatorRows(
  transaction: AuthenticationTransaction,
  accountId: string,
) {
  return transaction.select({
    ...getTableColumns(twoFactor),
    factorCount: sql<number>`count(*) over()::int`.as('factor_count'),
  }).from(twoFactor).where(eq(twoFactor.userId, accountId)).limit(2)
    .as('current_authenticator');
}

export function selectAuthenticatorSnapshot(source: ReturnType<typeof readAuthenticatorRows>) {
  return {
    id: source.id,
    secret: source.secret,
    backupCodes: source.backupCodes,
    userId: source.userId,
    verified: source.verified,
    failedVerificationCount: source.failedVerificationCount,
    lockedUntil: source.lockedUntil,
  } satisfies Record<keyof typeof twoFactor.$inferSelect, unknown>;
}

type FindOne = Awaited<Auth['$context']>['adapter']['findOne'];

export function withVerifiedAuthenticatorRead(
  findOne: FindOne,
  factor: typeof twoFactor.$inferSelect,
): FindOne {
  return function findVerifiedAuthenticator<Result>(query: Parameters<FindOne>[0]) {
    const [condition] = query.where;
    if (query.model === 'twoFactor' && query.where.length === 1
      && condition.field === 'userId' && condition.value === factor.userId
      && (condition.operator === undefined || condition.operator === 'eq')
      && (condition.mode === undefined || condition.mode === 'sensitive')
      && query.select === undefined && query.join === undefined) {
      // Better Auth's generic adapter method does not map its model to a
      // return type. This exact query returns the full native twoFactor row.
      return Promise.resolve(factor as Result);
    }
    return findOne<Result>(query);
  };
}

export async function lockSignInChallengeAccount(
  transaction: AuthenticationTransaction,
  identifier: string,
) {
  // Discover the owner and take only its account lock in one round trip. A
  // challenge may have changed while this statement was waiting for the user.
  const owners = transaction.select({ accountId: verification.value }).from(verification)
    .where(eq(verification.identifier, identifier)).limit(2).as('challenge_owners');
  const [account] = await transaction.select().from(user).where(sql`${user.id} = (
    SELECT min(${owners.accountId}) FROM ${owners} HAVING count(*) = 1
  )`).for('no key update');
  return account;
}

export async function requireCurrentSignInChallenge(
  transaction: AuthenticationTransaction,
  challenge: SignInChallenge,
  authenticatorVersion: string | null | undefined,
): Promise<{
  current: typeof verification.$inferSelect;
  factor: typeof twoFactor.$inferSelect;
  checkedAt: Date;
}> {
  // Inspect the exact pending challenge and native factor row on a fresh
  // snapshot after taking the account lock. Better Auth still verifies the code.
  const authenticator = readAuthenticatorRows(transaction, challenge.accountId);
  const rows = await transaction.select({
    current: getTableColumns(verification),
    authenticator: selectAuthenticatorSnapshot(authenticator),
    factorCount: authenticator.factorCount,
    checkedAt: sql<Date>`clock_timestamp()`.mapWith(verification.expiresAt),
    live: sql<boolean>`isfinite(${verification.expiresAt}) AND ${verification.expiresAt} > clock_timestamp()`,
  }).from(verification).innerJoin(authenticator, eq(authenticator.userId, verification.value))
    .where(eq(verification.identifier, challenge.identifier)).limit(2);
  if (rows.length !== 1) throw challengeUnavailable();
  const [{ live, checkedAt, authenticator: factor, factorCount, current }] = rows;

  if (
    current.value !== challenge.accountId ||
    !authenticatorVersion ||
    current.authenticatorVersion !== authenticatorVersion ||
    live !== true ||
    factorCount !== 1 || factor.verified !== true
  ) {
    throw challengeUnavailable();
  }
  return { current, factor, checkedAt };
}

export const readSignInChallengeIdentifier = createAuthMiddleware(async (request) => {
  // The signed cookie name is owned by the pinned two-factor plugin.
  const cookie = request.context.createAuthCookie('two_factor');
  const identifier = await request.getSignedCookie(
    cookie.name,
    request.context.secret,
  );

  if (typeof identifier !== 'string' || !identifier.startsWith('2fa-') || identifier.startsWith('2fa-attempts-')) {
    throw challengeUnavailable();
  }
  return identifier;
});

export function canBatchSignInVerification(options: Awaited<Auth['$context']>['options']) {
  const identifierStorage = options.verification?.storeIdentifier;
  // The shortcut is for the currently installed SQL-only verification model.
  // Fall back if app-configured deletion hooks or alternate storage are added.
  return !options.secondaryStorage && (!identifierStorage || identifierStorage === 'plain')
    && !options.databaseHooks?.verification?.delete;
}

export async function consumeSignInVerification(
  transaction: AuthenticationTransaction,
  identifier: string,
): Promise<typeof verification.$inferSelect | null> {
  // Consume the exact signed identifier, including any older siblings. Only
  // a caller whose DELETE actually removed the newest row can use its value.
  const latest = transaction.$with('latest_sign_in_verification').as(
    transaction.select({ id: verification.id }).from(verification)
      .where(eq(verification.identifier, identifier))
      .orderBy(desc(verification.createdAt), desc(verification.id)).limit(1),
  );
  const consumed = transaction.$with('consumed_sign_in_verification').as(
    transaction.delete(verification).where(eq(verification.identifier, identifier))
      .returning(getTableColumns(verification)),
  );
  const [current] = await transaction.with(latest, consumed).select({
    id: consumed.id,
    identifier: consumed.identifier,
    value: consumed.value,
    authenticatorVersion: consumed.authenticatorVersion,
    expiresAt: consumed.expiresAt,
    createdAt: consumed.createdAt,
    updatedAt: consumed.updatedAt,
    live: sql<boolean>`isfinite(${consumed.expiresAt}) AND ${consumed.expiresAt} > clock_timestamp()`,
  }).from(consumed).innerJoin(latest, eq(consumed.id, latest.id));
  if (!current?.live) return null;
  const { live, ...verificationRow } = current;
  void live;
  return verificationRow;
}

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
