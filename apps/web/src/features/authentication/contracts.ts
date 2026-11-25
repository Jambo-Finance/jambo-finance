// Safe account-setup facts shared by the server facade and browser controller.
// This DTO never grants case, document, staff or signing permission.
export type AccountSetupStatus =
  | { state: 'signed-out' }
  | {
    state: 'authenticated';
    account: { id: string; email: string; emailVerified: boolean };
    session: { id: string; factorMethod: 'totp' | 'passkey' | 'recovery-code' | null };
    authenticator: 'absent' | 'pending' | 'verified';
    recoveryCodesVersion: string | null;
    recoveryCodesAcknowledgedVersion: string | null;
    hasPasskey: boolean;
    setupComplete: boolean;
  };

export type RecoveryCodeAcknowledgement = Readonly<{
  accountId: string;
  sessionId: string;
  recoveryCodesVersion: string;
}>;

export type AuthenticationScreen =
  | 'registration' | 'email-verification' | 'sign-in' | 'challenge'
  | 'authenticator-setup' | 'recovery-codes' | 'passkey-setup' | 'setup-complete';

export type PasskeySignInOptions = Readonly<{ preferNearbyDevice?: boolean }>;

export const onboardingStatusRequestHeader = 'x-jambo-finance-onboarding-status';
export const emailVerificationResendCooldownSeconds = 30;

export type AuthenticationMessage =
  | 'native.requestError' | 'native.registrationRestricted' | 'native.invalidCredentials' | 'native.passwordRequired'
  | 'native.passwordInvalid'
  | 'native.signInRequired' | 'native.emailUnverified' | 'native.codeInvalid'
  | 'native.codeExpired' | 'native.rateLimited' | 'native.setupChanged'
  | 'native.challengeEnded' | 'native.signInAttemptUnavailable' | 'native.passkeyRequestUnconfirmed'
  | 'native.requestUnconfirmed' | 'native.signInUnconfirmed' | 'native.unavailable' | 'native.passkeyCancelled'
  | 'native.passkeyUnavailable' | 'native.passkeyNotRecognized' | 'native.passkeyDuplicate' | 'native.logoutUnconfirmed'
  | 'native.emailCodeInvalid' | 'native.emailCodeExpired' | 'native.emailVerificationUnconfirmed'
  | 'native.emailCodeUnconfirmed' | 'native.emailCodeDeliveryUnavailable';

export type OnboardingHttpErrorCode =
  | 'UNAUTHORIZED' | 'FORBIDDEN' | 'INVALID_REQUEST'
  | 'RECOVERY_CODES_CHANGED' | 'UNAVAILABLE';
