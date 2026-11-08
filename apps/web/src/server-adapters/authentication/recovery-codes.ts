import 'server-only';

import { randomUUID } from 'node:crypto';
import type {
  BetterAuthPlugin,
  DBAdapter,
  DBTransactionAdapter,
  Where,
} from 'better-auth';
import {
  APIError,
  createAuthMiddleware,
  getAuthoritativeSessionFromCtx,
  isAPIError,
} from 'better-auth/api';

export const recoveryCodeGenerationOperations = {
  '/two-factor/enable': 'enrollment',
  '/two-factor/generate-backup-codes': 'regeneration',
} as const;

type GenerationOperation =
  (typeof recoveryCodeGenerationOperations)[keyof typeof recoveryCodeGenerationOperations];

type RecoveryCodeAccount = {
  id: string;
  version: string | null;
};

type Authenticator = {
  id: string;
  userId: string;
  verified: boolean;
};

type RunBatchTransaction = <Result>(
  work: (transaction: DBTransactionAdapter) => Promise<{
    result: Result;
    version: string;
  }>,
) => Promise<Result>;

function matchesGeneration({ path }: { path?: string }): boolean {
  return (
    typeof path === 'string' &&
    Object.hasOwn(recoveryCodeGenerationOperations, path)
  );
}

function generationConflict(): APIError {
  return new APIError('CONFLICT', {
    code: 'RECOVERY_CODES_CHANGED',
    message: 'Your authentication setup changed. Please try again.',
  });
}

function requireCiphertext(value: unknown): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new APIError('INTERNAL_SERVER_ERROR', {
      code: 'INVALID_RECOVERY_CODE_WRITE',
      message: 'A valid encrypted recovery-code batch is required.',
    });
  }
}

function getAuthenticatorId(where: Where[]): string {
  const condition = where[0];

  // Fail closed if an upstream update stops targeting one explicit factor ID.
  if (
    where.length !== 1 ||
    condition.field !== 'id' ||
    (condition.operator ?? 'eq') !== 'eq' ||
    typeof condition.value !== 'string' ||
    condition.value.length === 0
  ) {
    throw new APIError('INTERNAL_SERVER_ERROR', {
      code: 'INVALID_RECOVERY_CODE_TARGET',
      message: 'A single authenticator is required to replace recovery codes.',
    });
  }

  return condition.value;
}

function trackGeneration(
  adapter: DBAdapter,
  account: RecoveryCodeAccount,
  operation: GenerationOperation,
) {
  let committedVersion: string | undefined;

  async function saveBatch<Result>(
    runTransaction: RunBatchTransaction,
    write: (
      transaction: DBTransactionAdapter,
      authenticators: Authenticator[],
    ) => Promise<Result>,
  ): Promise<Result> {
    try {
      return await runTransaction(async (transaction) => {
        const version = randomUUID();
        // The predicate is also a concurrency guard: only one request can
        // replace the version it originally read. A lost race changes nothing.
        const updatedAccount = await transaction.incrementOne({
          model: 'user',
          where: [
            { field: 'id', value: account.id },
            { field: 'recoveryCodesVersion', value: account.version },
          ],
          increment: {},
          set: {
            ...(operation === 'enrollment'
              ? { authenticatorVersion: randomUUID() }
              : {}),
            recoveryCodesVersion: version,
            recoveryCodesAcknowledgedVersion: null,
          },
        });

        if (!updatedAccount) {
          throw generationConflict();
        }

        const authenticators = await transaction.findMany<Authenticator>({
          model: 'twoFactor',
          where: [{ field: 'userId', value: account.id }],
          limit: 2,
        });
        const result = await write(transaction, authenticators);

        if (!result) {
          throw generationConflict();
        }

        return { result, version };
      });
    } catch (error) {
      if (isAPIError(error)) {
        throw error;
      }

      // Database errors can contain SQL parameters, including ciphertext.
      // Return a controlled error without exposing those parameters.
      throw new APIError('INTERNAL_SERVER_ERROR', {
        code: 'RECOVERY_CODES_NOT_SAVED',
        message: 'Recovery codes could not be saved. Please try again.',
      });
    }
  }

  function wrapWrites(
    currentAdapter: DBTransactionAdapter,
    runTransaction: RunBatchTransaction,
  ): DBTransactionAdapter {
    const create: DBTransactionAdapter['create'] = async (request) => {
      if (
        request.model !== 'twoFactor' ||
        !Object.hasOwn(request.data, 'backupCodes')
      ) {
        return currentAdapter.create(request);
      }

      requireCiphertext(request.data.backupCodes);
      requireCiphertext(request.data.secret);

      if (
        operation !== 'enrollment' ||
        request.data.userId !== account.id ||
        request.data.verified !== false
      ) {
        throw generationConflict();
      }

      return saveBatch(runTransaction, async (transaction, authenticators) => {
        if (authenticators.length !== 0) {
          throw generationConflict();
        }

        return transaction.create(request);
      });
    };

    const update: DBTransactionAdapter['update'] = async (request) => {
      if (
        request.model !== 'twoFactor' ||
        !Object.hasOwn(request.update, 'backupCodes')
      ) {
        return currentAdapter.update(request);
      }

      requireCiphertext(request.update.backupCodes);
      const authenticatorId = getAuthenticatorId(request.where);

      if (operation === 'enrollment') {
        requireCiphertext(request.update.secret);

        if (request.update.verified !== false) {
          throw generationConflict();
        }
      }

      return saveBatch(runTransaction, async (transaction, authenticators) => {
        if (
          authenticators.length !== 1 ||
          authenticators[0].id !== authenticatorId
        ) {
          throw generationConflict();
        }

        const where: Where[] = [
          { field: 'id', value: authenticatorId },
          { field: 'userId', value: account.id },
        ];

        if (operation === 'enrollment') {
          where.push({ field: 'verified', value: false });
        }

        // Unlike generic update, incrementOne keeps every predicate in the
        // atomic write. An empty increment with set performs a guarded replace.
        return transaction.incrementOne({
          model: 'twoFactor',
          where,
          increment: {},
          set: request.update,
        });
      });
    };

    return { ...currentAdapter, create, update };
  }

  const requestAdapter: DBAdapter = {
    ...wrapWrites(adapter, async (work) => {
      const batch = await adapter.transaction(work);
      committedVersion = batch.version;
      return batch.result;
    }),
    transaction: async (work) => {
      let pendingVersion: string | undefined;
      const result = await adapter.transaction(async (transaction) => {
        let generationFailed = false;
        const result = await work(
          wrapWrites(transaction, async (write) => {
            try {
              const batch = await write(transaction);
              pendingVersion = batch.version;
              return batch.result;
            } catch (error) {
              generationFailed = true;
              throw error;
            }
          }),
        );

        // Joined writes have no savepoint. Even if the caller catches a failed
        // generation, the outer transaction must roll back its partial writes.
        if (generationFailed) {
          throw generationConflict();
        }

        return result;
      });

      if (pendingVersion !== undefined) {
        committedVersion = pendingVersion;
      }

      return result;
    },
  };

  return {
    adapter: requestAdapter,
    // Better Auth merges context objects; the reader retains this request's
    // state without depending on the identity of a merged context object.
    readCommittedRecoveryCodesVersion: () => committedVersion,
  };
}

export function recoveryCodeTracking(): BetterAuthPlugin {
  return {
    id: 'recovery-code-tracking',
    hooks: {
      before: [
        {
          matcher: matchesGeneration,
          handler: createAuthMiddleware(async (context) => {
            const session = await getAuthoritativeSessionFromCtx(context);

            if (!session) {
              throw new APIError('UNAUTHORIZED', {
                code: 'UNAUTHORIZED',
                message: 'Please sign in to manage recovery codes.',
              });
            }

            const version: unknown = session.user.recoveryCodesVersion;

            if (version != null && (typeof version !== 'string' || !version)) {
              throw generationConflict();
            }

            const operation =
              recoveryCodeGenerationOperations[
                context.path as keyof typeof recoveryCodeGenerationOperations
              ];

            return {
              // The outer context overrides endpoint inputs; the inner one
              // holds Better Auth's per-request services, including adapter.
              context: {
                context: trackGeneration(
                  context.context.adapter,
                  { id: session.user.id, version: version ?? null },
                  operation,
                ),
              },
            };
          }),
        },
      ],
      after: [
        {
          matcher: matchesGeneration,
          handler: createAuthMiddleware(async (context) => {
            const response: unknown = context.context.returned;

            if (isAPIError(response)) {
              return;
            }

            // The library can also enroll OTP without issuing recovery codes.
            if (
              typeof response === 'object' &&
              response !== null &&
              'method' in response &&
              response.method === 'otp' &&
              !('backupCodes' in response)
            ) {
              return;
            }

            const readVersion =
              'readCommittedRecoveryCodesVersion' in context.context
                ? context.context.readCommittedRecoveryCodesVersion
                : undefined;
            const version: unknown =
              typeof readVersion === 'function' ? readVersion() : undefined;

            if (
              typeof version !== 'string' ||
              typeof response !== 'object' ||
              response === null ||
              !('backupCodes' in response) ||
              !Array.isArray(response.backupCodes) ||
              response.backupCodes.length === 0 ||
              !response.backupCodes.every(
                (code: unknown) => typeof code === 'string' && code.length > 0,
              )
            ) {
              // The pinned dispatcher retains the original success status for
              // APIErrors from after hooks. An invariant failure must abort it.
              throw new Error(
                'The recovery-code batch could not be confirmed.',
              );
            }

            context.setHeader('Cache-Control', 'no-store');
            return context.json({ ...response, recoveryCodesVersion: version });
          }),
        },
      ],
    },
  };
}
