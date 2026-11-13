import 'server-only';

import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware, isAPIError } from 'better-auth/api';

// Better Auth1.7.11 advertises preferred UV for authentication even when the
// application's verification hook requires it. Keep negotiation and acceptance
// aligned without replacing the native challenge or verification endpoints.
export function requirePasskeyUserVerificationOptions(): BetterAuthPlugin {
  return {
    id: 'passkey-user-verification-options',
    hooks: {
      after: [{
        matcher: ({ path }) => path === '/passkey/generate-authenticate-options',
        handler: createAuthMiddleware(async (context) => {
          const response: unknown = context.context.returned;
          if (isAPIError(response)) {
            return;
          }

          if (
            typeof response !== 'object' ||
            response === null ||
            Array.isArray(response) ||
            !('challenge' in response) ||
            typeof response.challenge !== 'string' ||
            !response.challenge.trim() ||
            !('rpId' in response) ||
            typeof response.rpId !== 'string' ||
            !response.rpId.trim()
          ) {
            // The pinned dispatcher retains the original success status for
            // after-hook APIErrors. Abort malformed success instead, without
            // putting challenge values or cookie credentials in diagnostics.
            throw new Error('Passkey authentication options could not be confirmed.');
          }

          // This preference only changes the native chooser. Keep the
          // challenge, RP ID and eligible credentials exactly as issued.
          const preferNearbyDevice = context.headers?.get('x-jambo-finance-passkey-device') === 'nearby';
          return context.json({ ...response, userVerification: 'required',
            ...(preferNearbyDevice ? { hints: ['hybrid'] } : {}) });
        }),
      }],
    },
  };
}
