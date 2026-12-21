import 'server-only';

import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { setRequestCookie } from 'better-auth/cookies/utils';
import { betterAuth } from 'better-auth/minimal';
import { nextCookies } from 'better-auth/next-js';
import { after } from 'next/server';
import { readCustomerReleaseStatus } from '../../configuration/customer-release';
import * as authenticationSchema from '../../database/authentication';
import { getDatabase } from '../database';
import { serializeAuthenticatorOperations } from './authenticator';
import { authenticatorReplacementPlugin } from './authenticator-replacement-plugin';
import { requireDevelopmentSignupEmail } from './development-signup-policy';
import { sendPasswordResetEmail, sendVerificationEmail } from './email';
import { createEmailVerificationOTP, requireEmailVerificationOTPPurpose } from './email-verification-otp';
import { confirmLogout } from './logout';
import { authenticationOptions } from './options';
import { guardPasskeyCredentialWrites } from './passkey-credentials';
import { guardPasskeyOperations } from './passkey-operations';
import { guardPasswordOperations } from './password-operations';
import { createPasswordResetBridge, type PasswordResetWork } from './password-reset-bridge';
import { requirePasskeyUserVerificationOptions } from './passkey-user-verification';
import { createAuthenticationRateLimitStorage } from './rate-limit-storage';
import { recoveryCodeTracking } from './recovery-codes';
import { requireRecordedFactorEvidence } from './factor-evidence';
import { createSessionReferences } from './session-references';
import { createAuthenticationTransactionScope } from './transaction-scope';

function createAuthentication() {
  // Refuse an explicitly selected customer target that does not match the
  // running settings before opening the shared Auth database.
  if (readCustomerReleaseStatus() === 'unavailable') {
    throw new Error('Customer authentication target is unavailable.');
  }

  if (!process.env.BETTER_AUTH_SECRET?.trim()) {
    throw new Error('BETTER_AUTH_SECRET is required for authentication.');
  }

  if (!process.env.BETTER_AUTH_URL?.trim()) {
    throw new Error('BETTER_AUTH_URL is required for authentication.');
  }

  const database = getDatabase();
  const { databaseWithTransactionScope, runAuthenticationTransaction, withFreshSignInAccount, readFreshSignInAccountClock } =
    createAuthenticationTransactionScope(database);
  const resetBridge = createPasswordResetBridge({
    runTransaction: runAuthenticationTransaction,
    handler: request => getAuthentication().handler(request),
    deliver: sendPasswordResetEmail,
    backgroundTask: promise => after(promise),
  });
  passwordResetBridge = resetBridge;
  const references = createSessionReferences(runAuthenticationTransaction, readFreshSignInAccountClock);
  const { guardAuthenticatorOperations, bindSignInChallenge } =
    serializeAuthenticatorOperations(
      runAuthenticationTransaction,
      references.withPendingSignIn,
      withFreshSignInAccount,
    );

  return betterAuth({
    ...authenticationOptions,

    rateLimit: {
      ...authenticationOptions.rateLimit,
      customStorage: createAuthenticationRateLimitStorage(databaseWithTransactionScope, work => after(work)),
    },

    database: references.wrapAdapter(
      guardPasskeyCredentialWrites(
        drizzleAdapter(databaseWithTransactionScope, {
          provider: 'pg',
          schema: authenticationSchema,
          transaction: true,
        }),
      ),
    ),

    emailAndPassword: {
      ...authenticationOptions.emailAndPassword,
      sendResetPassword: resetBridge.sendResetPassword,
    },

    emailVerification: {
      ...authenticationOptions.emailVerification,
      sendVerificationEmail,
    },
    hooks: {
      before: createAuthMiddleware(async (requestContext) => {
        requireDevelopmentSignupEmail(requestContext.path, requestContext.body);
        requireEmailVerificationOTPPurpose(requestContext.path, requestContext.body);

        if (
          requestContext.path.startsWith('/two-factor/') &&
          requestContext.body?.trustDevice === true
        ) {
          throw new APIError('BAD_REQUEST', {
            code: 'DEVICE_TRUST_NOT_ALLOWED',
            message: 'Remembered-device authentication is not available.',
          });
        }

        if (requestContext.path !== '/sign-in/email') {
          return;
        }

        const requestHeaders = new Headers(
          requestContext.headers ?? requestContext.request?.headers,
        );

        const trustedDeviceCookie =
          requestContext.context.createAuthCookie('trust_device');

        setRequestCookie(requestHeaders, trustedDeviceCookie.name, '');

        return {
          context: {
            headers: requestHeaders,
          },
        };
      }),
      after: requireRecordedFactorEvidence,
    },

    databaseHooks: {
      verification: {
        create: {
          before: bindSignInChallenge,
        },
      },
    },

    advanced: {
      // The application pool always has the Auth schema. Injected fixture
      // adapters without relational metadata retain Better Auth's separate reads.
      database: { joins: Boolean(database.query?.user && database.query?.session && database.query?.account) },
      backgroundTasks: {
        handler: resetBridge.backgroundTask,
      },
    },

    plugins: [
      references.sessionReferenceTracking(),
      authenticatorReplacementPlugin(),
      guardPasswordOperations(runAuthenticationTransaction, withFreshSignInAccount),
      resetBridge.plugin,
      createEmailVerificationOTP(runAuthenticationTransaction),
      ...authenticationOptions.plugins.map((plugin) =>
        plugin.id === 'two-factor' ? guardAuthenticatorOperations(plugin)
          : plugin.id === 'passkey' ? guardPasskeyOperations(
            plugin, runAuthenticationTransaction, async (headers) => {
              // Resolve outside the native transaction and avoid a module
              // initialization cycle through current-session → this server.
              const { preparePasskeyEnrollment } = await import('./passkey-enrollment-access');
              return preparePasskeyEnrollment(headers);
            }, withFreshSignInAccount,
          ) : plugin,
      ),
      recoveryCodeTracking(),
      confirmLogout(databaseWithTransactionScope, runAuthenticationTransaction),
      requirePasskeyUserVerificationOptions(),
      nextCookies(),
    ],
  });
}

type Authentication = ReturnType<typeof createAuthentication>;

let authentication: Authentication | undefined;
let passwordResetBridge: ReturnType<typeof createPasswordResetBridge> | undefined;

export function getAuthentication(): Authentication {
  authentication ??= createAuthentication();

  return authentication;
}

/** Only the authorized Workspace service supplies work; native writes and its
 * audit share the configured Auth adapter's connection. */
export async function runPasswordResetTransaction<Result>(work: PasswordResetWork<Result>) {
  getAuthentication();
  if (!passwordResetBridge) throw new APIError('SERVICE_UNAVAILABLE', { code: 'WORKSPACE_UNAVAILABLE' });
  return passwordResetBridge.run(work);
}
