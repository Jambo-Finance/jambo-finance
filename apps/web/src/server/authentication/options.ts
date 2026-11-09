import { passkey } from '@better-auth/passkey';
import type { BetterAuthOptions } from 'better-auth';
import { APIError } from 'better-auth/api';
import { twoFactor } from 'better-auth/plugins/two-factor';
import { sessionLifetimeSeconds } from './session-policy';

function requireVerifiedPasskey(userVerified: boolean | undefined): void {
  if (userVerified !== true) {
    throw new APIError('FORBIDDEN', {
      code: 'PASSKEY_USER_VERIFICATION_REQUIRED',
      message: 'Device verification is required to use a passkey.',
    });
  }
}

export const authenticationOptions = {
  appName: 'Jambo Finance',

  user: {
    additionalFields: {
      authenticatorVersion: {
        type: 'string',
        required: false,
        input: false,
        returned: false,
      },
      recoveryCodesVersion: {
        type: 'string',
        required: false,
        input: false,
      },
      recoveryCodesAcknowledgedVersion: {
        type: 'string',
        required: false,
        input: false,
      },
    },
  },

  emailAndPassword: {
    enabled: true,
    requireEmailVerification: true,
    revokeSessionsOnPasswordReset: true,
  },

  emailVerification: {
    sendOnSignUp: true,
  },

  session: {
    additionalFields: {
      factorMethod: {
        type: ['totp', 'passkey', 'recovery-code'],
        required: false,
        input: false,
      },
      factorVerifiedAt: {
        type: 'date',
        required: false,
        input: false,
      },
      factorAuthenticatorVersion: {
        type: 'string',
        required: false,
        input: false,
        returned: false,
      },
      factorRecoveryCodesVersion: {
        type: 'string',
        required: false,
        input: false,
        returned: false,
      },
      factorPasskeyId: {
        type: 'string',
        required: false,
        input: false,
        returned: false,
      },
    },

    expiresIn: sessionLifetimeSeconds,
    disableSessionRefresh: true,
    cookieCache: {
      enabled: false,
    },
  },

  rateLimit: {
    enabled: true,
    storage: 'database',
  },

  plugins: [
    {
      id: 'authenticator-version-schema' as const,
      schema: {
        verification: {
          fields: {
            authenticatorVersion: {
              type: 'string',
              required: false,
              input: false,
              returned: false,
            },
          },
        },
      },
    },

    twoFactor({
      issuer: 'JamboFinance',
    }),

    passkey({
      authenticatorSelection: {
        userVerification: 'required',
      },

      registration: {
        afterVerification({ verification }) {
          requireVerifiedPasskey(verification.registrationInfo?.userVerified);
        },
      },

      authentication: {
        afterVerification({ verification }) {
          requireVerifiedPasskey(verification.authenticationInfo.userVerified);
        },
      },
    }),
  ],
} satisfies BetterAuthOptions;
