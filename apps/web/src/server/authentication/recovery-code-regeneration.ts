import 'server-only';

import type { Auth } from 'better-auth';
import { APIError, isAPIError } from 'better-auth/api';
import type { twoFactor } from 'better-auth/plugins/two-factor';
import { eq } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { recheckCurrentSession, resolveCurrentSession } from './current-session';
import { inspectSessionAccessWithProof, type SessionAccessOptions } from './session-access';
import { selectAccountSessionPolicy } from './account-session-policy';
import type { RunAuthenticationTransaction } from './transaction-scope';

type GenerateBackupCodes = ReturnType<typeof twoFactor>['endpoints']['generateBackupCodes'];
type AuthContext = Awaited<Auth['$context']>;

function unavailable(): APIError {
  return new APIError('INTERNAL_SERVER_ERROR', { code: 'RECOVERY_CODES_NOT_SAVED' });
}

export async function regenerateRecoveryCodes(
  runTransaction: RunAuthenticationTransaction,
  generate: GenerateBackupCodes,
  input?: Parameters<GenerateBackupCodes>[0],
) {
  if (!input?.context || input.asResponse !== false
    || input.returnHeaders !== true || input.returnStatus !== true) throw unavailable();

  try {
    const context = input.context as AuthContext;
    const headers = new Headers(input.headers ?? input.request?.headers);
    const binding = await resolveCurrentSession(headers);
    // The batch-tracking hook has already obtained an authoritative session
    // and captured that session's batch version. Keep the two reads bound.
    const observed = context.session;
    if (observed?.session.id !== binding.sessionId || observed.user.id !== binding.userId) {
      throw new APIError('UNAUTHORIZED', { code: 'UNAUTHORIZED' });
    }

    return await runTransaction(async transaction => {
      const [account] = await transaction.select({ enabled: user.twoFactorEnabled })
        .from(user).where(eq(user.id, binding.userId)).for('no key update');
      if (!account) throw new APIError('UNAUTHORIZED', { code: 'UNAUTHORIZED' });
      if (account.enabled !== true) {
        await recheckCurrentSession(transaction, binding);
        throw new APIError('BAD_REQUEST', { code: 'TWO_FACTOR_NOT_ENABLED' });
      }

      const policy = await selectAccountSessionPolicy(transaction, binding.userId);
      const access: SessionAccessOptions = { policy, action: 'recovery-code-regeneration' };
      async function recheck() {
        const { status } = await inspectSessionAccessWithProof(transaction, binding, access);
        if (status.reason === 'ACCOUNT_SETUP_REQUIRED') {
          throw new APIError('CONFLICT', { code: 'RECOVERY_CODES_CHANGED' });
        }
        if (status.reason) throw new APIError('FORBIDDEN', { code: 'FRESH_SIGN_IN_REQUIRED' });
      }

      await recheck();
      // Native password validation and the versioned ciphertext write share
      // this transaction. The pinned session middleware reuses this context.
      context.session = observed;
      const result = await generate({ ...input, headers, asResponse: false, returnHeaders: true, returnStatus: true });
      await recheck();
      return result;
    }, { requireOutermostTransaction: true });
  } catch (error) {
    // Drop any native response headers and never publish codes on rollback.
    if (isAPIError(error)) throw new APIError(error.status, error.body);
    throw unavailable();
  }
}
