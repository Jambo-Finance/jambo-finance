import 'server-only';

import type { Auth } from 'better-auth';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { setRequestCookie } from 'better-auth/cookies/utils';
import type { twoFactor } from 'better-auth/plugins/two-factor';
import { eq } from 'drizzle-orm';
import { twoFactor as authenticator, user } from '../../database/authentication';
import {
  createChallengeIssuanceGuard,
  type AuthenticatorUserState,
} from './challenge-issuance';
import {
  addSignInAccountSetupStatus,
  requestsSignInAccountSetupStatus,
  saveAuthenticatorVerificationEvidence,
  type AuthenticatorVerificationPath,
} from './factor-evidence';
import {
  canBatchSignInVerification,
  challengeUnavailable,
  consumeSignInVerification,
  isExpectedChallengeRejection,
  lockSignInChallengeAccount,
  readSignInChallengeIdentifier,
  requireCurrentSignInChallenge,
  withVerifiedAuthenticatorRead,
} from './sign-in-challenge';
import type {
  AuthenticationTransaction as Transaction,
  RunAuthenticationTransaction,
  WithFreshSignInAccount,
} from './transaction-scope';

type AuthContext = Awaited<Auth['$context']>;
type AccountSession = NonNullable<AuthContext['session']>;
type TwoFactorPlugin = ReturnType<typeof twoFactor>;
type VerifyTOTP = TwoFactorPlugin['endpoints']['verifyTOTP'];
type VerifyBackupCode = TwoFactorPlugin['endpoints']['verifyBackupCode'];
type DisableTwoFactor = TwoFactorPlugin['endpoints']['disableTwoFactor'];
type GetTOTPURI = TwoFactorPlugin['endpoints']['getTOTPURI'];
type GenerateBackupCodes = TwoFactorPlugin['endpoints']['generateBackupCodes'];
type VerificationInput = NonNullable<Parameters<VerifyBackupCode>[0]>;
type VerificationResult = {
  headers: Headers;
  status: number;
  response: unknown;
};
type VerifyFactor = (
  input: VerificationInput & {
    asResponse: false;
    returnHeaders: true;
    returnStatus: true;
  },
) => Promise<VerificationResult>;
type ChallengeOutcome =
  | { accepted: true; result: VerificationResult }
  | { accepted: false; error: APIError };

const readSessionToken = createAuthMiddleware((request) =>
  request.getSignedCookie(
    request.context.authCookies.sessionToken.name,
    request.context.secret,
  ),
);

function sessionIsLive(
  session: AuthContext['session'],
): session is NonNullable<AuthContext['session']> {
  return Boolean(session && session.session.expiresAt.getTime() > Date.now());
}

function verificationUnavailable(): APIError {
  return new APIError('INTERNAL_SERVER_ERROR', {
    code: 'AUTHENTICATOR_VERIFICATION_NOT_SAVED',
    message: 'Authenticator verification could not be saved. Please try again.',
  });
}

function removalUnavailable(): APIError {
  return new APIError('INTERNAL_SERVER_ERROR', {
    code: 'AUTHENTICATOR_REMOVAL_NOT_SAVED',
    message: 'Authenticator removal could not be saved. Please try again.',
  });
}

function sessionRequired(): APIError {
  return new APIError('UNAUTHORIZED', {
    code: 'UNAUTHORIZED',
    message: 'Please sign in to manage your authenticator.',
  });
}

export function serializeAuthenticatorOperations(
  runAuthenticationTransaction: RunAuthenticationTransaction,
  withPendingSignIn: <Result>(
    userId: string,
    work: () => Promise<Result>,
  ) => Promise<Result>,
  withFreshSignInAccount?: WithFreshSignInAccount,
) {
  async function withUserLock<Result>(
    userId: string,
    work: (
      transaction: Transaction,
      account: AuthenticatorUserState | undefined,
    ) => Promise<Result>,
  ): Promise<Result> {
    return runAuthenticationTransaction(async (transaction) => {
      // Generation's version update also locks this user row before its
      // guarded factor write. Verification and removal use the same lock.
      const [account] = await transaction
        .select({
          id: user.id,
          twoFactorEnabled: user.twoFactorEnabled,
          authenticatorVersion: user.authenticatorVersion,
        })
        .from(user)
        .where(eq(user.id, userId))
        .for('no key update');

      return work(transaction, account);
    });
  }

  const { bindSignInChallenge, guardChallengeIssuance } =
    createChallengeIssuanceGuard(withUserLock);

  async function withAccountSession<Result>(
    sessionToken: string,
    originalSession: AccountSession,
    context: AuthContext,
    work: (
      transaction: Transaction,
      account: AuthenticatorUserState,
    ) => Promise<Result>,
  ): Promise<Result> {
    const userId = originalSession.user.id;

    return withUserLock(userId, async (transaction, account) => {
      const currentSession = account
        ? await context.internalAdapter.findSession(sessionToken)
        : null;

      if (
        !account ||
        !sessionIsLive(currentSession) ||
        currentSession.user.id !== userId ||
        currentSession.session.id !== originalSession.session.id
      ) {
        throw new APIError('UNAUTHORIZED', {
          code: 'AUTHENTICATOR_SESSION_CHANGED',
          message: 'Your session changed. Please sign in again.',
        });
      }

      context.session = currentSession;
      return work(transaction, account);
    });
  }

  function guardAuthenticatorOperations(
    plugin: TwoFactorPlugin,
  ): TwoFactorPlugin {
    const verifyTOTP = plugin.endpoints.verifyTOTP;
    const verifyBackupCode = plugin.endpoints.verifyBackupCode;
    const disableTwoFactor = plugin.endpoints.disableTwoFactor;
    const getTOTPURI = plugin.endpoints.getTOTPURI;
    const generateBackupCodes = plugin.endpoints.generateBackupCodes;

    async function restorePendingSetup(input?: Parameters<GetTOTPURI>[0]) {
      if (!input?.context || input.asResponse !== false
        || input.returnHeaders !== true || input.returnStatus !== true) {
        throw verificationUnavailable();
      }
      const context = input.context as AuthContext;
      const sessionRequest = { context, headers: input.headers, request: input.request };
      const token = await readSessionToken(sessionRequest);
      context.session = null;
      if (!token) throw sessionRequired();
      try {
        const original = await context.internalAdapter.findSession(token);
        if (!sessionIsLive(original)) throw sessionRequired();
        return await withAccountSession(token, original, context, async (transaction, account) => {
          const factors = await transaction.select({ verified: authenticator.verified })
            .from(authenticator).where(eq(authenticator.userId, account.id)).limit(2);
          if (!account.authenticatorVersion?.trim() || account.twoFactorEnabled !== false
            || factors.length !== 1 || factors[0].verified !== false) {
            // Password/recovery access must not reveal an active TOTP secret
            // and turn a recovery session into fresh authenticator possession.
            throw new APIError('FORBIDDEN', { code: 'AUTHENTICATOR_SECRET_NOT_AVAILABLE' });
          }
          return getTOTPURI({ ...input, asResponse: false, returnHeaders: true, returnStatus: true });
        });
      } catch (error) {
        if (isAPIError(error)) throw new APIError(error.status, error.body);
        throw verificationUnavailable();
      }
    }

    async function verifyPendingChallenge(
      input: VerificationInput,
      context: AuthContext,
      path: AuthenticatorVerificationPath,
      verify: VerifyFactor,
    ): Promise<VerificationResult> {
      const headers = new Headers(input.headers ?? input.request?.headers);
      // Force the native challenge branch, including when a stale session
      // cookie accompanied the challenge. It cannot switch identity mid-call.
      setRequestCookie(headers, context.authCookies.sessionToken.name, '');
      context.session = null;
      const challengeRequest = { context, headers, request: input.request };
      const identifier = await readSignInChallengeIdentifier(challengeRequest);

      const outcome = await runAuthenticationTransaction<ChallengeOutcome>(
        async (transaction) => {
          const account = await lockSignInChallengeAccount(transaction, identifier);
          if (account?.twoFactorEnabled !== true) throw challengeUnavailable();
          const challenge = { identifier, accountId: account.id };
          const { current: currentChallenge, factor, checkedAt } = await requireCurrentSignInChallenge(
            transaction,
            challenge,
            account.authenticatorVersion,
          );

          const internalAdapter = context.internalAdapter;
          const attemptIdentifier = `2fa-attempts-${identifier}`;
          // Better Auth still verifies the factor and owns counters and cookie
          // creation. Serve its exact locked reads and atomic consumes on the
          // same connection. No other verification identifiers are intercepted.
          const nativeContext: AuthContext = canBatchSignInVerification(context.options)
            ? {
              ...context,
              setNewSession(value) {
                this.newSession = value;
                context.setNewSession(value);
              },
              adapter: {
                ...context.adapter,
                findOne: withVerifiedAuthenticatorRead(context.adapter.findOne, factor),
              },
              internalAdapter: {
                ...internalAdapter,
                findVerificationValue: (value) => value === identifier
                  ? Promise.resolve(currentChallenge) : internalAdapter.findVerificationValue(value),
                findUserById: (value) => value === account.id
                  ? Promise.resolve(account) : internalAdapter.findUserById(value),
                consumeVerificationValue: (value) => value === identifier || value === attemptIdentifier
                  ? consumeSignInVerification(transaction, value) : internalAdapter.consumeVerificationValue(value),
              },
            }
            : context;

          let result: VerificationResult;
          try {
            const verifyChallenge = () => withPendingSignIn(challenge.accountId, () =>
              verify({
                ...input,
                context: nativeContext,
                headers,
                asResponse: false,
                returnHeaders: true,
                returnStatus: true,
              }),
            );
            result = await (withFreshSignInAccount
              ? withFreshSignInAccount(transaction, account.id, checkedAt, verifyChallenge)
              : verifyChallenge());
          } catch (error) {
            if (!context.newSession && isExpectedChallengeRejection(error)) {
              // Return instead of throwing so native defensive counter writes
              // commit. The HTTP/API rejection is raised only after commit.
              return {
                accepted: false,
                error: new APIError(error.status, error.body),
              };
            }

            throw error;
          }

          await saveAuthenticatorVerificationEvidence(
            transaction,
            path,
            input.body,
            result.response,
            context,
          );
          if (path === '/two-factor/verify-totp') {
            result = { ...result, response: await addSignInAccountSetupStatus(
              result.response, context, transaction, input.request, 'totp',
            ) };
          }
          return { accepted: true, result };
        },
        { requireOutermostTransaction: path === '/two-factor/verify-totp'
          && requestsSignInAccountSetupStatus(input.request) },
      );

      if (!outcome.accepted) {
        throw outcome.error;
      }

      return outcome.result;
    }

    async function verifyWithUserLock(
      input: VerificationInput | undefined,
      path: AuthenticatorVerificationPath,
      verify: VerifyFactor,
    ) {
      // The Better Auth dispatcher normalizes direct and HTTP calls to this
      // result shape before running the raw endpoint.
      if (
        !input?.context ||
        input.asResponse !== false ||
        input.returnHeaders !== true ||
        input.returnStatus !== true
      ) {
        throw verificationUnavailable();
      }

      // Better Auth dispatches the original endpoint with a resolved AuthContext.
      const context = input.context as AuthContext;
      const sessionRequest = {
        context,
        headers: input.headers,
        request: input.request,
      };
      const sessionToken = await readSessionToken(sessionRequest);
      context.session = null;

      try {
        const originalSession = sessionToken
          ? await context.internalAdapter.findSession(sessionToken)
          : null;

        if (!sessionToken || !sessionIsLive(originalSession)) {
          return await verifyPendingChallenge(input, context, path, verify);
        }

        return await withAccountSession(
          sessionToken,
          originalSession,
          context,
          async (transaction, account) => {
            const factors = await transaction.select({ verified: authenticator.verified })
              .from(authenticator).where(eq(authenticator.userId, account.id)).limit(2);
            if (factors.length === 0 && account.twoFactorEnabled === false
              && account.authenticatorVersion === null) {
              // Another valid session may have cancelled the pending setup
              // while this request waited. Preserve its precise absence error.
              throw new APIError('BAD_REQUEST', { code: path === '/two-factor/verify-totp'
                ? 'TOTP_NOT_ENABLED' : 'BACKUP_CODES_NOT_ENABLED' });
            }
            if (path !== '/two-factor/verify-totp' || account.twoFactorEnabled !== false
              || !account.authenticatorVersion?.trim()
              || factors.length !== 1 || factors[0].verified !== false) {
              // Established sessions must use full native sign-in, including
              // its challenge failure budget, instead of refreshing assurance
              // through the native authenticated-session verification branch.
              throw new APIError('FORBIDDEN', { code: 'FRESH_SIGN_IN_REQUIRED' });
            }
            const result = await verify({
              ...input,
              asResponse: false,
              returnHeaders: true,
              returnStatus: true,
            });

            // Save proof before allowing Better Auth to publish its cookie.
            await saveAuthenticatorVerificationEvidence(
              transaction,
              path,
              input.body,
              result.response,
              context,
            );

            return result;
          },
        );
      } catch (error) {
        // Rebuild library errors without headers: a failed transaction must
        // never publish the replacement session cookie it staged.
        if (isAPIError(error)) {
          throw new APIError(error.status, error.body);
        }

        throw verificationUnavailable();
      }
    }

    async function cancelPendingSetupWithUserLock(
      input?: Parameters<DisableTwoFactor>[0],
    ) {
      if (
        !input?.context ||
        input.asResponse !== false ||
        input.returnHeaders !== true ||
        input.returnStatus !== true
      ) {
        throw removalUnavailable();
      }

      const context = input.context as AuthContext;
      const sessionRequest = {
        context,
        headers: input.headers,
        request: input.request,
      };
      const sessionToken = await readSessionToken(sessionRequest);
      context.session = null;

      // Cancellation requires an existing authenticated session, never a pending
      // sign-in challenge. The native password schema and check still apply.
      if (!sessionToken) {
        throw sessionRequired();
      }

      try {
        const originalSession =
          await context.internalAdapter.findSession(sessionToken);

        if (!sessionIsLive(originalSession)) {
          throw sessionRequired();
        }

        return await withAccountSession(
          sessionToken,
          originalSession,
          context,
          async (transaction, account) => {
            const factors = await transaction
              .select({
                id: authenticator.id,
                verified: authenticator.verified,
              })
              .from(authenticator)
              .where(eq(authenticator.userId, originalSession.user.id))
              .limit(2);

            if (factors.length === 0) {
              // Reject a no-op removal: an initial setup with a null version
              // could otherwise finish after the session has been rotated.
              throw new APIError('BAD_REQUEST', {
                code: 'TOTP_NOT_ENABLED',
                message: 'No authenticator is configured.',
              });
            }

            if (factors.length !== 1) {
              throw new APIError('CONFLICT', {
                code: 'AUTHENTICATOR_STATE_CHANGED',
                message: 'Your authenticator setup needs review.',
              });
            }

            const [factor] = factors;
            const hasAuthenticatorVersion = Boolean(
              account.authenticatorVersion?.trim(),
            );

            if (
              hasAuthenticatorVersion &&
              account.twoFactorEnabled === true &&
              factor.verified === true
            ) {
              throw new APIError('FORBIDDEN', {
                code: 'AUTHENTICATOR_REPLACEMENT_REQUIRED',
                message: 'Replace your active authenticator instead of removing it.',
              });
            }

            // Only a consistently unverified enrollment can be cancelled. Read
            // both records after the account lock: verification may have won
            // while this request waited. Null or contradictory state is unsafe.
            if (
              !hasAuthenticatorVersion ||
              account.twoFactorEnabled !== false ||
              factor.verified !== false
            ) {
              throw new APIError('CONFLICT', {
                code: 'AUTHENTICATOR_STATE_CHANGED',
                message: 'Your authenticator setup needs review.',
              });
            }

            const result = await disableTwoFactor({
              ...input,
              asResponse: false,
              returnHeaders: true,
              returnStatus: true,
            });

            if (result.response.status !== true) {
              throw removalUnavailable();
            }

            const [updatedAccount] = await transaction
              .update(user)
              .set({
                authenticatorVersion: null,
                recoveryCodesVersion: null,
                recoveryCodesAcknowledgedVersion: null,
              })
              .where(eq(user.id, originalSession.user.id))
              .returning({ id: user.id });

            if (!updatedAccount) {
              throw removalUnavailable();
            }

            return result;
          },
        );
      } catch (error) {
        // A failure after native session rotation must roll back every write
        // and discard staged cookies, just like failed verification.
        if (isAPIError(error)) {
          throw new APIError(error.status, error.body);
        }

        throw removalUnavailable();
      }
    }

    return guardChallengeIssuance({
      ...plugin,
      endpoints: {
        ...plugin.endpoints,
        // Keep the native schema and route metadata on the guarded endpoint.
        verifyTOTP: Object.assign(
          (input?: Parameters<VerifyTOTP>[0]) =>
            verifyWithUserLock(input, '/two-factor/verify-totp', verifyTOTP),
          { path: verifyTOTP.path, options: verifyTOTP.options },
        ) as VerifyTOTP,
        verifyBackupCode: Object.assign(
          (input?: Parameters<VerifyBackupCode>[0]) =>
            verifyWithUserLock(
              input,
              '/two-factor/verify-backup-code',
              verifyBackupCode,
            ),
          { path: verifyBackupCode.path, options: verifyBackupCode.options },
        ) as VerifyBackupCode,
        disableTwoFactor: Object.assign(cancelPendingSetupWithUserLock, {
          path: disableTwoFactor.path,
          options: disableTwoFactor.options,
        }) as DisableTwoFactor,
        getTOTPURI: Object.assign(restorePendingSetup, {
          path: getTOTPURI.path, options: getTOTPURI.options,
        }) as GetTOTPURI,
        generateBackupCodes: Object.assign(
          async (input?: Parameters<GenerateBackupCodes>[0]) => {
            const { regenerateRecoveryCodes } = await import('./recovery-code-regeneration');
            return regenerateRecoveryCodes(runAuthenticationTransaction, generateBackupCodes, input);
          },
          { path: generateBackupCodes.path, options: generateBackupCodes.options },
        ) as GenerateBackupCodes,
      },
    });
  }

  return {
    guardAuthenticatorOperations,
    bindSignInChallenge,
  };
}
