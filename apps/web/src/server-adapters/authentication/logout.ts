import 'server-only';

import type { Auth, BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware, isAPIError, signOut } from 'better-auth/api';
import { eq } from 'drizzle-orm';
import { session } from '../../database/authentication';
import type { getDatabase } from '../database';

type LogoutContext = Awaited<Auth['$context']> & {
  returned?: unknown;
  responseHeaders?: Headers;
};

const readSessionToken = createAuthMiddleware((request) =>
  request.getSignedCookie(
    request.context.authCookies.sessionToken.name,
    request.context.secret,
  ),
);

function logoutNotConfirmed(): APIError {
  return new APIError('SERVICE_UNAVAILABLE', {
    code: 'LOGOUT_NOT_CONFIRMED',
    message: 'Sign-out could not be confirmed. Please retry.',
  });
}

export function confirmLogout(database: ReturnType<typeof getDatabase>) {
  async function confirmedSignOut(input?: Parameters<typeof signOut>[0]) {
    // Match the canonical dispatcher used by both HTTP and direct API calls.
    if (
      !input?.context ||
      input.asResponse !== false ||
      input.returnHeaders !== true ||
      input.returnStatus !== true
    ) {
      throw logoutNotConfirmed();
    }

    const context = input.context as LogoutContext;
    let stagedHeaders: Headers | undefined;

    try {
      // Logout must also work for expired sessions; do not require a live
      // current-session binding or invoke getSession's expiry cleanup first.
      const sessionRequest = {
        context,
        headers: input.headers,
        request: input.request,
      };
      const token = await readSessionToken(sessionRequest);
      const result = await signOut({
        ...input,
        context: {
          ...context,
          logger: {
            ...context.logger,
            // Native logout logs caught database exceptions. Their query
            // parameters can include this session's bearer credential.
            error: () => {
              context.logger.error('Authentication sign-out operation failed.');
            },
          },
        },
        asResponse: false,
        returnHeaders: true,
        returnStatus: true,
      });
      stagedHeaders = result.headers;

      // Better Call leaves an ordinary 200 response's status unset here.
      if (
        (result.status !== undefined && result.status !== 200) ||
        result.response.success !== true
      ) {
        throw logoutNotConfirmed();
      }

      if (token) {
        // The native handler catches deletion errors. Confirm against the
        // current database, including expired rows, before publishing success.
        const [remaining] = await database
          .select({ id: session.id })
          .from(session)
          .where(eq(session.token, token))
          .limit(1);

        if (remaining) {
          throw logoutNotConfirmed();
        }
      }

      return result;
    } catch (error) {
      // Preserve the browser's original cookie for retry. Never release native
      // success/redirect/cookie clearing when revocation remains uncertain.
      stagedHeaders?.delete('set-cookie');
      stagedHeaders?.delete('location');
      context.responseHeaders?.delete('set-cookie');
      context.responseHeaders?.delete('location');
      context.returned = undefined;
      // Preserve native input-validation errors; retrying malformed input is
      // different from retrying an uncertain server-side revocation.
      if (
        isAPIError(error) &&
        error.statusCode === 400 &&
        error.body?.code === 'VALIDATION_ERROR'
      ) {
        throw new APIError(error.status, error.body);
      }
      throw logoutNotConfirmed();
    }
  }

  return {
    id: 'logout-confirmation',
    endpoints: {
      signOut: Object.assign(confirmedSignOut, {
        path: signOut.path,
        options: signOut.options,
      }) as typeof signOut,
    },
  } satisfies BetterAuthPlugin;
}
