import { passkey } from '@better-auth/passkey';
import type { BetterAuthOptions } from 'better-auth';
import { APIError } from 'better-auth/api';
import { twoFactor } from 'better-auth/plugins/two-factor';
import { sessionLifetimeSeconds } from './session-policy';

export const authenticatorOptions = {
  issuer: 'JamboFinance',
  totpOptions: { digits: 6, period: 30 },
} as const;

export const emailVerificationOTPOptions = {
  otpLength: 6,
  expiresIn: 300,
  allowedAttempts: 3,
  storeOTP: 'hashed',
  resendStrategy: 'rotate',
  disableSignUp: true,
  sendVerificationOnSignUp: true,
  overrideDefaultEmailVerification: false,
  rateLimit: { window: 60, max: 3 },
} as const;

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
    // The OTP plugin issues its code after the native signup transaction.
    // Existing verification links remain valid until their normal expiry.
    sendOnSignUp: false,
    autoSignInAfterVerification: false,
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

    twoFactor(authenticatorOptions),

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
