import 'server-only';

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Auth } from 'better-auth';
import type { twoFactor } from 'better-auth/plugins/two-factor';
import { and, eq, gt, sql } from 'drizzle-orm';
import { session } from '../../database/authentication';
import type { getDatabase } from '../database';
import {
  readAuthenticatorRows,
  selectAuthenticatorSnapshot,
  withVerifiedAuthenticatorRead,
} from './sign-in-challenge';

type AuthContext = Awaited<Auth['$context']>;
type Transaction = Parameters<
  Parameters<ReturnType<typeof getDatabase>['transaction']>[0]
>[0];
type TwoFactorPlugin = ReturnType<typeof twoFactor>;
type IssuanceContext = AuthContext & {
  returned?: unknown;
  responseHeaders?: Headers;
};

export type AuthenticatorUserState = {
  id: string;
  twoFactorEnabled: boolean | null;
  authenticatorVersion: string | null;
};

type WithUserLock = <Result>(
  userId: string,
  work: (
    transaction: Transaction,
    account: AuthenticatorUserState | undefined,
  ) => Promise<Result>,
) => Promise<Result>;

type Issuance = {
  accountId: string;
  version: string | null;
  challengeIdentifier?: string;
  attemptCounterCreated: boolean;
};

function issuanceFailed(): Error {
  // A plain Error aborts the pinned dispatcher. An after-hook APIError can
  // retain the credential endpoint's original success status and cookies.
  return new Error(
    'Authentication changed or sign-in could not finish. Please sign in again.',
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

export function createChallengeIssuanceGuard(withUserLock: WithUserLock) {
  const issuanceScope = new AsyncLocalStorage<Issuance>();

  async function bindSignInChallenge(record: {
    identifier: string;
    value: string;
  }) {
    if (!record.identifier.startsWith('2fa-')) {
      return;
    }

    const issuance = issuanceScope.getStore();

    if (record.identifier.startsWith('2fa-attempts-')) {
      // The native verifier also rewrites counters after incorrect codes.
      // Only their initial creation belongs to this issuance scope.
      if (!issuance) {
        return;
      }

      if (
        record.identifier !== `2fa-attempts-${issuance.challengeIdentifier}` ||
        record.value !== '0' ||
        issuance.attemptCounterCreated
      ) {
        throw issuanceFailed();
      }

      issuance.attemptCounterCreated = true;
      return;
    }

    if (!issuance?.version) {
      throw issuanceFailed();
    }

    if (record.value !== issuance.accountId || issuance.challengeIdentifier) {
      throw issuanceFailed();
    }

    issuance.challengeIdentifier = record.identifier;
    return { data: { authenticatorVersion: issuance.version } };
  }

  function guardChallengeIssuance(plugin: TwoFactorPlugin): TwoFactorPlugin {
    return {
      ...plugin,
      hooks: {
        ...plugin.hooks,
        after: plugin.hooks.after.map((hook) => {
          const issue = hook.handler;

          const handler = Object.assign(
            async (input: Parameters<typeof issue>[0]) => {
              const request = input as typeof input & {
                context: IssuanceContext;
              };
              const context = request.context;
              const provisional = context.newSession;

              if (!provisional) {
                return issue(input);
              }

              const rawVersion: unknown =
                'authenticatorVersion' in provisional.user
                  ? provisional.user.authenticatorVersion
                  : null;
              const version = rawVersion ?? null;
              const enabled =
                'twoFactorEnabled' in provisional.user &&
                provisional.user.twoFactorEnabled === true;

              try {
                if (
                  version !== null &&
                  (typeof version !== 'string' || version.length === 0)
                ) {
                  throw issuanceFailed();
                }

                return await withUserLock(
                  provisional.user.id,
                  async (transaction, account) => {
                    // Check even the no-MFA branch: a stale false flag must
                    // never release a password session after MFA activation.
                    if (
                      !account ||
                      account.authenticatorVersion !== version ||
                      (account.twoFactorEnabled === true) !== enabled
                    ) {
                      throw issuanceFailed();
                    }

                    // Password reset may revoke the provisional session between
                    // credential verification and this after-hook's user lock.
                    // Such a response must not mint a new pending challenge.
                    const sessionMatches = and(
                      eq(session.id, provisional.session.id),
                      eq(session.token, provisional.session.token),
                      eq(session.userId, account.id),
                      gt(session.expiresAt, sql`clock_timestamp()`),
                    );
                    let nativeContext = context;
                    if (enabled) {
                      const authenticator = readAuthenticatorRows(transaction, account.id);
                      const [current] = await transaction.select({
                        authenticator: selectAuthenticatorSnapshot(authenticator),
                        factorCount: authenticator.factorCount,
                      })
                        .from(session).innerJoin(authenticator, eq(authenticator.userId, session.userId))
                        .where(sessionMatches).limit(1);
                      if (!version || current?.factorCount !== 1
                        || current.authenticator.verified !== true) throw issuanceFailed();
                      nativeContext = {
                        ...context,
                        setNewSession(value) {
                          this.newSession = value;
                          context.setNewSession(value);
                        },
                        adapter: {
                          ...context.adapter,
                          findOne: withVerifiedAuthenticatorRead(context.adapter.findOne, current.authenticator),
                        },
                      };
                    } else {
                      const [current] = await transaction.select({ id: session.id })
                        .from(session).where(sessionMatches);
                      if (!current) throw issuanceFailed();
                    }

                    const issuance: Issuance = {
                      accountId: account.id,
                      version,
                      attemptCounterCreated: false,
                    };
                    // The dispatcher requests the middleware's headers/body
                    // envelope; validate that runtime envelope explicitly.
                    const nativeInput = { ...input, context: nativeContext, returnHeaders: true };
                    const result: unknown = await issuanceScope.run(issuance, () => issue(nativeInput));

                    if (
                      enabled &&
                      (!issuance.challengeIdentifier ||
                        !issuance.attemptCounterCreated ||
                        context.newSession !== null ||
                        !isRecord(result) ||
                        !isRecord(result.response) ||
                        result.response.twoFactorRedirect !== true ||
                        Object.hasOwn(result.response, 'token'))
                    ) {
                      throw issuanceFailed();
                    }

                    return result;
                  },
                );
              } catch {
                // The credential endpoint created this row before its after
                // hook. Delete it outside the rolled-back issuance transaction.
                context.newSession = null;
                context.returned = undefined;
                context.responseHeaders?.delete('set-cookie');
                context.responseHeaders?.delete('location');
                try {
                  await context.internalAdapter.deleteSession(
                    provisional.session.token,
                  );
                } catch {
                  context.logger.error(
                    'Could not discard a provisional sign-in session.',
                  );
                }

                // No later hook, including nextCookies, may publish success.
                throw issuanceFailed();
              }
            },
            { options: issue.options },
          ) as typeof issue;

          return { ...hook, handler };
        }),
      },
    };
  }

  return { bindSignInChallenge, guardChallengeIssuance };
}
