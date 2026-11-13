import 'server-only';

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type {
  Auth,
  BetterAuthPlugin,
  DBAdapter,
  DBAdapterInstance,
  DBTransactionAdapter,
} from 'better-auth';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { and, eq, sql } from 'drizzle-orm';
import { session, user } from '../../database/authentication';
import { sessionReference } from '../../database/session-references';
import { signInPolicy } from '../../database/sign-in-policy';
import {
  sessionLifetimeSeconds,
  sessionReferenceRetryWindowSeconds,
} from './session-policy';
import type { RunAuthenticationTransaction } from './transaction-scope';
type InternalAdapter = Awaited<Auth['$context']>['internalAdapter'];
type ParentSession = { id: string; userId: string; token: string };
type CreationIntent = {
  userId: string;
  parent?: ParentSession;
  used: boolean;
};

function sessionChanged(): APIError {
  return new APIError('UNAUTHORIZED', {
    code: 'SESSION_REFERENCE_REQUIRED',
    message: 'Your sign-in changed. Please sign in again.',
  });
}

function creationUnavailable(): APIError {
  return new APIError('INTERNAL_SERVER_ERROR', {
    code: 'SESSION_REFERENCE_NOT_SAVED',
    message: 'Your sign-in could not be saved. Please try again.',
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function requireText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw sessionChanged();
  }
  return value;
}

function requireTimestamp(value: unknown): number {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw creationUnavailable();
  }
  return value.getTime();
}

export function fingerprintSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function createSessionReferences(
  runTransaction: RunAuthenticationTransaction,
  readFreshSignInAccountClock?: (accountId: string) => Date | undefined,
) {
  const creationScope = new AsyncLocalStorage<CreationIntent>();
  const pendingSignInScope = new AsyncLocalStorage<string>();
  const lifetimeMilliseconds = sessionLifetimeSeconds * 1_000;
  const retentionAfterExpiryMilliseconds =
    (sessionLifetimeSeconds + sessionReferenceRetryWindowSeconds) * 1_000;

  function prepareIntent(
    path: string | undefined,
    userId: string,
    parent: unknown,
    signedToken: string | null,
  ): CreationIntent {
    requireText(userId);

    // A new credential verification starts its own sign-in even if this
    // browser supplied an unrelated, previously authenticated cookie.
    if (
      path === '/sign-in/email' ||
      path === '/passkey/verify-authentication'
    ) {
      return { userId, used: false };
    }

    const verifiesAuthenticator =
      path === '/two-factor/verify-totp' ||
      path === '/two-factor/verify-backup-code';

    // Only the challenge guard can mark this branch, after checking its
    // account/version/factor inside the account transaction. Null context
    // or an expired browser cookie alone must never imply fresh sign-in.
    if (verifiesAuthenticator && pendingSignInScope.getStore() === userId) {
      if (parent !== undefined) {
        throw sessionChanged();
      }
      return { userId, used: false };
    }

    // Native enrollment verification and pending cancellation provide the
    // server-resolved parent as createSession's third argument.
    if (
      (path === '/two-factor/verify-totp' || path === '/two-factor/disable') &&
      isRecord(parent) &&
      parent.userId === userId &&
      signedToken &&
      parent.token === signedToken
    ) {
      return {
        userId,
        parent: {
          id: requireText(parent.id),
          userId,
          token: signedToken,
        },
        used: false,
      };
    }

    // Unselected auto-login, OTP, registration and unknown server/plugin
    // creators must not silently become another fresh-authentication path.
    throw sessionChanged();
  }

  function wrapWrites(adapter: DBTransactionAdapter): DBTransactionAdapter {
    const create: DBTransactionAdapter['create'] = async <
      Input extends Record<string, unknown>,
      Result = Input,
    >(request: {
      model: string;
      data: Omit<Input, 'id'>;
      select?: string[];
      forceAllowId?: boolean;
    }): Promise<Result> => {
      if (request.model !== 'session') {
        return adapter.create<Input, Result>(request);
      }

      const intent = creationScope.getStore();
      if (!intent || intent.used || request.data.userId !== intent.userId) {
        throw sessionChanged();
      }
      intent.used = true;
      // The caller's explicit marker identifies the same outer transaction.
      // Capture it before opening the rollback-protecting savepoint below.
      const lockedAccountClock = intent.parent ? undefined : readFreshSignInAccountClock?.(intent.userId);

      try {
        // Always use a real transaction/savepoint. If a caller catches a
        // reference error, it still cannot commit an untracked native row.
        return await runTransaction(async (transaction) => {
          if (!lockedAccountClock) {
            const [account] = await transaction
              .select({ id: user.id })
              .from(user)
              .where(eq(user.id, intent.userId))
              .for('no key update');
            if (!account) throw sessionChanged();
          }

          let parent:
            | {
                expiresAt: Date;
                signInId: string;
                retainUntil: Date;
              }
            | undefined;
          let parentPolicy:
            | { absoluteExpiresAt: Date }
            | undefined;

          if (intent.parent) {
            [parent] = await transaction
              .select({
                expiresAt: session.expiresAt,
                signInId: sessionReference.signInId,
                retainUntil: sessionReference.retainUntil,
              })
              .from(session)
              .innerJoin(
                sessionReference,
                and(
                  eq(sessionReference.nativeSessionId, session.id),
                  eq(sessionReference.userId, session.userId),
                  eq(sessionReference.tokenFingerprint, fingerprintSessionToken(intent.parent.token)),
                ),
              )
              .where(
                and(
                  eq(session.id, intent.parent.id),
                  eq(session.userId, intent.userId),
                  eq(session.token, intent.parent.token),
                ),
              )
              // Native factor management deletes this parent afterward.
              // Acquire its final lock strength rather than upgrading SHARE.
              .for('update', { of: session });
            if (!parent) {
              throw sessionChanged();
            }
            [parentPolicy] = await transaction.select({
              absoluteExpiresAt: signInPolicy.absoluteExpiresAt,
            }).from(signInPolicy).where(and(
              eq(signInPolicy.signInId, parent.signInId),
              eq(signInPolicy.userId, intent.userId),
            )).for('update');
            if (!parentPolicy) {
              // Legacy or incomplete reference metadata cannot mint a new
              // activity/absolute window by replacing its native session.
              throw sessionChanged();
            }
          }

          // Fresh sign-ins can reuse the database clock sampled after their
          // account lock. An earlier clock only shortens their maximum window.
          // Parent rotations still sample after their own session/policy waits.
          const clock = lockedAccountClock ?? (await transaction
            .select({ checkedAt: sql<Date>`clock_timestamp()`.mapWith(session.expiresAt) })
            .from(user).where(eq(user.id, intent.userId)))[0]?.checkedAt;
          const checkedAt = requireTimestamp(clock);
          let expiresAt = Math.min(
            requireTimestamp(request.data.expiresAt),
            checkedAt + lifetimeMilliseconds,
          );
          if (parent) {
            const parentExpiry = requireTimestamp(parent.expiresAt);
            const retentionDeadline = requireTimestamp(parent.retainUntil);
            if (
              parentExpiry <= checkedAt ||
              retentionDeadline < parentExpiry + retentionAfterExpiryMilliseconds ||
              !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parent.signInId)
            ) {
              throw sessionChanged();
            }
            expiresAt = Math.min(expiresAt, parentExpiry,
              requireTimestamp(parentPolicy?.absoluteExpiresAt));
          }
          if (expiresAt <= checkedAt) {
            throw sessionChanged();
          }

          const created = await adapter.create<Input, Result>({
            ...request,
            data: {
              ...request.data,
              expiresAt: new Date(expiresAt),
              factorMethod: null,
              factorVerifiedAt: null,
              factorAuthenticatorVersion: null,
              factorRecoveryCodesVersion: null,
              factorPasskeyId: null,
            },
          });
          if (
            !isRecord(created) ||
            created.userId !== intent.userId ||
            created.token !== request.data.token ||
            requireTimestamp(created.expiresAt) !== expiresAt
          ) {
            throw creationUnavailable();
          }

          const id = requireText(created.id);
          const token = requireText(created.token);
          const retainUntil = parent?.retainUntil ??
            new Date(expiresAt + retentionAfterExpiryMilliseconds);
          requireTimestamp(retainUntil);
          const signInId = parent?.signInId ?? randomUUID();
          const tokenFingerprint = fingerprintSessionToken(token);
          if (!parent) {
            // Only a complete new native sign-in creates this window. Parent
            // rotations reuse it without changing activity, lock or revision.
            const newSignIn = transaction.$with('new_sign_in').as(transaction.insert(signInPolicy).values({
              signInId,
              userId: intent.userId,
              signedInAt: new Date(checkedAt),
              absoluteExpiresAt: new Date(expiresAt),
              lastActivityAt: new Date(checkedAt),
              lockedAt: null,
              revision: randomUUID(),
            }).returning({ signInId: signInPolicy.signInId }));
            const reference = await transaction.with(newSignIn).insert(sessionReference).select(sql`
              SELECT ${tokenFingerprint}, ${id}, ${intent.userId}, ${newSignIn.signInId}, ${retainUntil.toISOString()}::timestamptz
              FROM ${newSignIn}
            `);
            if (reference.rowCount !== 1) throw creationUnavailable();
          } else {
            await transaction.insert(sessionReference).values({
              tokenFingerprint,
              nativeSessionId: id,
              userId: intent.userId,
              signInId,
              retainUntil,
            });
          }

          return created;
        });
      } catch (error) {
        if (isAPIError(error)) {
          throw new APIError(error.status, error.body);
        }
        // Driver failures can include SQL parameters containing bearer tokens.
        // Sanitize before the native endpoint has a chance to log them.
        throw creationUnavailable();
      }
    };
    return { ...adapter, create };
  }

  function wrapAdapter(factory: DBAdapterInstance): DBAdapterInstance {
    return (options) => {
      const adapter = factory(options);
      return {
        ...wrapWrites(adapter),
        transaction: (work) => adapter.transaction((transaction) =>
          work(wrapWrites(transaction)),
        ),
      } satisfies DBAdapter;
    };
  }

  function sessionReferenceTracking(): BetterAuthPlugin {
    return {
      id: 'session-reference-tracking',
      hooks: {
        before: [{
          matcher: () => true,
          handler: createAuthMiddleware(async (request) => {
            if (
              (request.path === '/change-password' && request.body?.revokeOtherSessions === true) ||
              (request.path === '/passkey/verify-registration' && request.body?.createSession === true)
            ) {
              // These optional paths need a guard before their destructive
              // native work; a create-only lock would be too late.
              throw new APIError('FORBIDDEN', {
                code: 'SESSION_ROTATION_NOT_AVAILABLE',
                message: 'This session replacement is not available yet.',
              });
            }

            const signedToken = await request.getSignedCookie(
              request.context.authCookies.sessionToken.name,
              request.context.secret,
            );
            const internalAdapter = request.context.internalAdapter;
            const nativeCreate = internalAdapter.createSession.bind(internalAdapter);
            const createSession: InternalAdapter['createSession'] =
              (userId, ...arguments_) => creationScope.run(
                prepareIntent(
                  request.path,
                  userId,
                  arguments_[1],
                  typeof signedToken === 'string' ? signedToken : null,
                ),
                () => nativeCreate(userId, ...arguments_),
              );

            return {
              context: {
                context: {
                  internalAdapter: { ...internalAdapter, createSession },
                },
              },
            };
          }),
        }],
      },
    };
  }

  return {
    wrapAdapter,
    sessionReferenceTracking,
    withPendingSignIn<Result>(accountId: string, work: () => Promise<Result>) {
      return pendingSignInScope.run(requireText(accountId), work);
    },
  };
}
