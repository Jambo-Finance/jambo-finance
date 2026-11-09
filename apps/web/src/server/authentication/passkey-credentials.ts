import 'server-only';

import type {
  DBAdapter,
  DBAdapterInstance,
  DBTransactionAdapter,
} from 'better-auth';
import { APIError, isAPIError } from 'better-auth/api';

const credentialIdConstraint = 'passkey_credential_id_unique';
const maximumCauseDepth = 8;

function registrationError(error: unknown): APIError {
  try {
    if (isAPIError(error)) {
      return error;
    }

    // Drizzle wraps the PostgreSQL error in cause. Inspect only identifiers;
    // SQL messages, parameters and original causes must not reach native logs.
    const visited = new Set<object>();
    let cause = error;
    for (let depth = 0; depth < maximumCauseDepth; depth++) {
      if (typeof cause !== 'object' || cause === null || visited.has(cause)) {
        break;
      }
      visited.add(cause);
      const details = cause as {
        code?: unknown;
        constraint?: unknown;
        cause?: unknown;
      };
      if (
        details.code === '23505' &&
        details.constraint === credentialIdConstraint
      ) {
        return new APIError('CONFLICT', {
          code: 'PASSKEY_ALREADY_REGISTERED',
          message: 'This passkey is already registered.',
        });
      }
      cause = details.cause;
    }
  } catch {
    // An unreadable error property is an unknown write failure, not evidence
    // that a credential ID conflicted. Never forward that inspection error.
  }

  return new APIError('INTERNAL_SERVER_ERROR', {
    code: 'PASSKEY_REGISTRATION_NOT_SAVED',
    message: 'Passkey registration could not be saved. Please try again.',
  });
}

function protectWrites(adapter: DBTransactionAdapter): DBTransactionAdapter {
  const create: DBTransactionAdapter['create'] = async <
    Input extends Record<string, unknown>,
    Result = Input,
  >(request: {
    model: string;
    data: Omit<Input, 'id'>;
    select?: string[];
    forceAllowId?: boolean;
  }): Promise<Result> => {
    if (request.model !== 'passkey') {
      return adapter.create<Input, Result>(request);
    }

    try {
      return await adapter.create<Input, Result>(request);
    } catch (error) {
      // Convert before Better Auth's registration handler can log a raw driver
      // error. The database's unique constraint owns concurrency protection.
      throw registrationError(error);
    }
  };

  return { ...adapter, create };
}

export function guardPasskeyCredentialWrites(
  factory: DBAdapterInstance,
): DBAdapterInstance {
  return (options) => {
    const adapter = factory(options);
    return {
      ...protectWrites(adapter),
      transaction: (work) => adapter.transaction((transaction) =>
        work(protectWrites(transaction)),
      ),
    } satisfies DBAdapter;
  };
}
