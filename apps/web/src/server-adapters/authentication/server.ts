import 'server-only';

import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { setRequestCookie } from 'better-auth/cookies/utils';
import { betterAuth } from 'better-auth/minimal';
import { nextCookies } from 'better-auth/next-js';
import { after } from 'next/server';
import * as authenticationSchema from '../../database/authentication';
import { getDatabase } from '../database';
import { serializeAuthenticatorOperations } from './authenticator';
import { sendVerificationEmail } from './email';
import { confirmLogout } from './logout';
import { authenticationOptions } from './options';
import { guardPasskeyCredentialWrites } from './passkey-credentials';
import { guardPasskeyOperations } from './passkey-authentication';
import { requirePasskeyUserVerificationOptions } from './passkey-options';
import { recoveryCodeTracking } from './recovery-codes';
import { recordSessionEvidence } from './session-evidence';
import { createSessionReferences } from './session-references';
import { createAuthenticationTransactions } from './transactions';

function createAuthentication() {
  if (!process.env.BETTER_AUTH_SECRET?.trim()) {
    throw new Error('BETTER_AUTH_SECRET is required for authentication.');
  }

  if (!process.env.BETTER_AUTH_URL?.trim()) {
    throw new Error('BETTER_AUTH_URL is required for authentication.');
  }

  const { authenticationDatabase, runAuthenticationTransaction } =
    createAuthenticationTransactions(getDatabase());
  const references = createSessionReferences(runAuthenticationTransaction);
  const { guardAuthenticatorOperations, bindSignInChallenge } =
    serializeAuthenticatorOperations(
      runAuthenticationTransaction,
      references.withPendingSignIn,
    );

  return betterAuth({
    ...authenticationOptions,

    database: references.wrapAdapter(
      guardPasskeyCredentialWrites(
        drizzleAdapter(authenticationDatabase, {
          provider: 'pg',
          schema: authenticationSchema,
          transaction: true,
        }),
      ),
    ),

    emailVerification: {
      ...authenticationOptions.emailVerification,
      sendVerificationEmail,
    },
    hooks: {
      before: createAuthMiddleware(async (requestContext) => {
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
      after: recordSessionEvidence,
    },

    databaseHooks: {
      verification: {
        create: {
          before: bindSignInChallenge,
        },
      },
    },

    advanced: {
      backgroundTasks: {
        handler: (promise) => after(promise),
      },
    },

    plugins: [
      references.sessionReferenceTracking(),
      ...authenticationOptions.plugins.map((plugin) =>
        plugin.id === 'two-factor' ? guardAuthenticatorOperations(plugin)
          : plugin.id === 'passkey' ? guardPasskeyOperations(
            plugin, runAuthenticationTransaction, async (headers) => {
              // Resolve outside the native transaction and avoid a module
              // initialization cycle through current-session → this server.
              const [{ resolveCurrentSession }, { recheckSessionAccess }, { selectApplicationSessionPolicy }] = await Promise.all([
                import('./current-session'), import('./resource-session'),
                import('../staff-session/profile'),
              ]);
              const binding = await resolveCurrentSession(headers);
              return {
                userId: binding.userId,
                async recheck(transaction) {
                  const policy = await selectApplicationSessionPolicy(transaction, binding.userId);
                  await recheckSessionAccess(transaction, binding, { policy, action: 'resource' });
                },
              };
            },
          ) : plugin,
      ),
      recoveryCodeTracking(),
      confirmLogout(authenticationDatabase, runAuthenticationTransaction),
      requirePasskeyUserVerificationOptions(),
      nextCookies(),
    ],
  });
}

type Authentication = ReturnType<typeof createAuthentication>;

let authentication: Authentication | undefined;

export function getAuthentication(): Authentication {
  authentication ??= createAuthentication();

  return authentication;
}
