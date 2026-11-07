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
import { recoveryCodeTracking } from './recovery-codes';
import { recordSessionEvidence } from './session-evidence';

function getSessionExpiryTime(expiresAt: unknown): number {
  if (!(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime())) {
    throw new APIError('INTERNAL_SERVER_ERROR', {
      code: 'INVALID_SESSION_EXPIRY',
      message: 'A valid session expiry is required.',
    });
  }

  return expiresAt.getTime();
}

function createAuthentication() {
  if (!process.env.BETTER_AUTH_SECRET?.trim()) {
    throw new Error('BETTER_AUTH_SECRET is required for authentication.');
  }

  if (!process.env.BETTER_AUTH_URL?.trim()) {
    throw new Error('BETTER_AUTH_URL is required for authentication.');
  }

  const {
    authenticationDatabase,
    guardAuthenticatorOperations,
    bindSignInChallenge,
  } = serializeAuthenticatorOperations(getDatabase());

  return betterAuth({
    ...authenticationOptions,

    database: drizzleAdapter(authenticationDatabase, {
      provider: 'pg',
      schema: authenticationSchema,
      transaction: true,
    }),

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
      session: {
        create: {
          async before(session, context) {
            const now = Date.now();
            const maximumExpiry =
              now + authenticationOptions.session.expiresIn * 1_000;
            let expiresAt = Math.min(
              getSessionExpiryTime(session.expiresAt),
              maximumExpiry,
            );
            const currentSession = context?.context.session?.session;
            const isFreshSignIn =
              context?.path === '/sign-in/email' ||
              context?.path === '/passkey/verify-authentication';

            // Factor-management replacements must not restart the login window.
            if (!isFreshSignIn && currentSession?.userId === session.userId) {
              expiresAt = Math.min(
                expiresAt,
                getSessionExpiryTime(currentSession.expiresAt),
              );
            }

            if (expiresAt <= now) {
              throw new APIError('UNAUTHORIZED', {
                code: 'SESSION_EXPIRED',
                message: 'Your session has expired. Please sign in again.',
              });
            }

            return {
              data: {
                expiresAt: new Date(expiresAt),
                factorMethod: null,
                factorVerifiedAt: null,
              },
            };
          },
        },
      },
    },

    advanced: {
      backgroundTasks: {
        handler: (promise) => after(promise),
      },
    },

    plugins: [
      ...authenticationOptions.plugins.map((plugin) =>
        plugin.id === 'two-factor' ? guardAuthenticatorOperations(plugin) : plugin,
      ),
      recoveryCodeTracking(),
      confirmLogout(getDatabase()),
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
