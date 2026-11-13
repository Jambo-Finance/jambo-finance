import 'server-only';

import type { Auth, BetterAuthPlugin } from 'better-auth';
import { APIError, isAPIError, resetPassword, signInEmail } from 'better-auth/api';
import { and, desc, eq, like, notLike, sql } from 'drizzle-orm';
import { account, session, user, verification } from '../../database/authentication';
import type { RunAuthenticationTransaction, WithFreshSignInAccount } from './transaction-scope';

type PasswordContext = Awaited<Auth['$context']> & {
  returned?: unknown;
  responseHeaders?: Headers;
};

function invalidCredentials(): APIError {
  return new APIError('UNAUTHORIZED', { code: 'INVALID_EMAIL_OR_PASSWORD', message: 'Invalid email or password.' });
}

function invalidResetToken(): APIError {
  return new APIError('BAD_REQUEST', { code: 'INVALID_TOKEN', message: 'Invalid reset token.' });
}

function unavailable(): APIError {
  return new APIError('SERVICE_UNAVAILABLE', {
    code: 'PASSWORD_OPERATION_UNAVAILABLE',
    message: 'The password operation could not be completed. Please try again.',
  });
}

function discardResponse(context: PasswordContext, stagedHeaders?: Headers): void {
  stagedHeaders?.delete('set-cookie');
  stagedHeaders?.delete('location');
  context.responseHeaders?.delete('set-cookie');
  context.responseHeaders?.delete('location');
  context.newSession = null;
  context.returned = undefined;
}

function safeFailure(error: unknown): APIError {
  if (isAPIError(error) && error.statusCode >= 400 && error.statusCode < 500) {
    return new APIError(error.status, error.body);
  }
  // Driver errors may contain parameters. Keep them out of the native logger.
  return unavailable();
}

function nativePasswordContext(context: PasswordContext): PasswordContext {
  return {
    ...context,
    logger: {
      ...context.logger,
      error: () => context.logger.error('Password operation could not finish.'),
    },
    setNewSession(value) {
      // Native endpoints receive a request-local context copy. Publish their
      // session to the outer dispatcher too, so its MFA after-hook sees it.
      this.newSession = value;
      context.setNewSession(value);
    },
  };
}

/** Keep native password verification/reset inside the same user-first lock order. */
export function guardPasswordOperations(
  runTransaction: RunAuthenticationTransaction,
  withFreshSignInAccount?: WithFreshSignInAccount,
) {
  const nativeSignIn = signInEmail();

  async function guardedSignIn(input?: Parameters<typeof nativeSignIn>[0]) {
    if (!input?.context || input.asResponse !== false
      || input.returnHeaders !== true || input.returnStatus !== true) throw unavailable();
    const context = input.context as PasswordContext;
    const request = input;
    let stagedHeaders: Headers | undefined;

    try {
      return await runTransaction(async (transaction) => {
        const email = typeof request.body?.email === 'string' ? request.body.email.toLowerCase() : '';
        // Discovery captures the credential version seen when this sign-in began.
        // Native hashing and password verification still run below.
        const candidate = email
          ? await context.internalAdapter.findUserByEmail(email, { includeAccounts: true })
          : null;
        const credential = candidate?.accounts.find(account =>
          account.providerId === 'credential' && account.accountId === candidate.user.id);
        const nativeContext = nativePasswordContext(context);
        let checkedAt: Date | undefined;

        if (candidate) {
          const rawVersion: unknown = 'authenticatorVersion' in candidate.user
            ? candidate.user.authenticatorVersion : null;
          const authenticatorVersion = rawVersion ?? null;
          const twoFactorEnabled = 'twoFactorEnabled' in candidate.user
            && candidate.user.twoFactorEnabled === true;
          const [current] = await transaction.select()
            .from(user).where(eq(user.id, candidate.user.id)).for('no key update');
          const [credentialSnapshot] = current ? await transaction.select({
            checkedAt: sql<Date>`clock_timestamp()`.mapWith(session.expiresAt),
            credentialId: account.id,
            password: account.password,
          }).from(user).leftJoin(account, and(eq(account.userId, user.id), eq(account.accountId, user.id),
            eq(account.providerId, 'credential'))).where(eq(user.id, current.id)).limit(1) : [];
          // A reset or factor change that won the lock invalidates this snapshot.
          // Do not restart old work against new credential/factor state.
          if (!current || current.email !== email
            || (authenticatorVersion !== null && (typeof authenticatorVersion !== 'string' || authenticatorVersion.length === 0))
            || current.authenticatorVersion !== authenticatorVersion
            || (current.twoFactorEnabled === true) !== twoFactorEnabled
            || (credentialSnapshot?.credentialId ?? undefined) !== credential?.id
            || (credentialSnapshot?.credentialId ? credentialSnapshot.password : undefined) !== credential?.password) throw invalidCredentials();
          checkedAt = credentialSnapshot?.checkedAt;

          // Native verification can use the same credential whose ID and hash
          // just matched the post-lock read. It still performs its own hashing.
          const adapter = nativeContext.internalAdapter;
          nativeContext.internalAdapter = { ...adapter,
            findUserByEmail: (address, options) => address === email && options?.includeAccounts === true
              ? Promise.resolve({ user: current, accounts: candidate.accounts }) : adapter.findUserByEmail(address, options),
          };
        }

        const verify = () => nativeSignIn({ ...request, context: nativeContext,
          asResponse: false, returnHeaders: true, returnStatus: true });
        const result = await (candidate && withFreshSignInAccount && checkedAt
          ? withFreshSignInAccount(transaction, candidate.user.id, checkedAt, verify) : verify());
        stagedHeaders = result.headers;
        // An account created after an initially missing lookup must not publish
        // a session that skipped this operation's owner/credential snapshot.
        if (!candidate || !credential?.password
          || context.newSession?.user.id !== candidate.user.id) throw invalidCredentials();
        return result;
      }, { requireOutermostTransaction: true });
    } catch (error) {
      discardResponse(context, stagedHeaders);
      throw safeFailure(error);
    }
  }

  async function guardedReset(input?: Parameters<typeof resetPassword>[0]) {
    if (!input?.context || input.asResponse !== false
      || input.returnHeaders !== true || input.returnStatus !== true) throw unavailable();
    const context = input.context as PasswordContext;
    const request = input;
    let stagedHeaders: Headers | undefined;

    try {
      return await runTransaction(async (transaction) => {
        if (context.options.emailAndPassword?.revokeSessionsOnPasswordReset !== true) throw unavailable();
        const token = request.body?.token || request.query?.token;
        if (!token) throw invalidResetToken();
        const identifier = `reset-password:${token}`;
        // Native lookup also deletes expired verification rows. Before the user
        // lock, use a plain discovery read so those cleanup locks cannot invert
        // the user-first order used by pending MFA verification and rotation.
        const [candidate] = await transaction.select({ id: verification.id, userId: verification.value })
          .from(verification).where(eq(verification.identifier, identifier))
          .orderBy(desc(verification.createdAt)).limit(1);
        if (!candidate?.userId) throw invalidResetToken();
        const [current] = await transaction.select({ id: user.id })
          .from(user).where(eq(user.id, candidate.userId)).for('no key update');
        if (!current) throw invalidResetToken();
        const [currentToken] = await transaction.select({ id: verification.id, userId: verification.value })
          .from(verification).where(eq(verification.identifier, identifier))
          .orderBy(desc(verification.createdAt)).limit(1);
        if (currentToken?.id !== candidate.id || currentToken.userId !== current.id) throw invalidResetToken();

        // Native reset atomically consumes its token, revokes sessions and writes
        // the maintained password hash. Its nested transaction uses this connection.
        const result = await resetPassword({ ...request, context: nativePasswordContext(context),
          asResponse: false, returnHeaders: true, returnStatus: true });
        stagedHeaders = result.headers;
        if ((result.status !== undefined && result.status !== 200) || result.response.status !== true) throw unavailable();

        // The pinned two-factor plugin owns these literal challenge namespaces.
        // Remove only this user's pending challenges and their paired counters;
        // factor secrets, recovery-code batches and passkeys stay unchanged.
        const pendingForUser = and(eq(verification.value, current.id),
          like(verification.identifier, '2fa-%'), notLike(verification.identifier, '2fa-attempts-%'));
        const pending = await transaction.select({ identifier: verification.identifier })
          .from(verification).where(pendingForUser);
        for (const identifier of new Set(pending.map(record => record.identifier))) {
          await context.internalAdapter.deleteVerificationByIdentifier(identifier);
          await context.internalAdapter.deleteVerificationByIdentifier(`2fa-attempts-${identifier}`);
        }
        const [remainingSession] = await transaction.select({ id: session.id })
          .from(session).where(eq(session.userId, current.id)).limit(1);
        const [remainingChallenge] = await transaction.select({ id: verification.id })
          .from(verification).where(pendingForUser).limit(1);
        if (remainingSession || remainingChallenge) throw unavailable();
        return result;
      }, { requireOutermostTransaction: true });
    } catch (error) {
      discardResponse(context, stagedHeaders);
      throw safeFailure(error);
    }
  }

  return {
    id: 'password-operation-guard',
    endpoints: {
      signInEmail: Object.assign(guardedSignIn, { path: nativeSignIn.path, options: nativeSignIn.options }) as typeof nativeSignIn,
      resetPassword: Object.assign(guardedReset, { path: resetPassword.path, options: resetPassword.options }) as typeof resetPassword,
    },
  } satisfies BetterAuthPlugin;
}
