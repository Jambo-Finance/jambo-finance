export const onboardingScreens = [
  'registration', 'email-verification', 'authenticator-setup',
  'recovery-codes', 'passkey-setup', 'setup-complete',
] as const;

export type AccountSetupScreen = (typeof onboardingScreens)[number];

export const onboardingRoutes: Record<AccountSetupScreen, string> = {
  registration: '/register',
  'email-verification': '/verify-email',
  'authenticator-setup': '/setup-authenticator',
  'recovery-codes': '/recovery-codes',
  'passkey-setup': '/setup-passkey',
  'setup-complete': '/setup-complete',
};

export const onboardingNamespaces: Record<AccountSetupScreen, string> = {
  registration: 'Registration', 'email-verification': 'EmailVerification',
  'authenticator-setup': 'AuthenticatorSetup', 'recovery-codes': 'RecoveryCodes',
  'passkey-setup': 'PasskeySetup', 'setup-complete': 'SetupComplete',
};

// UI progress is not a server authorization decision. Protected resources must
// still consume authoritative server session, factor and application policies.
export type AccountSetupProgress = Readonly<{
  email: string;
  registered: boolean;
  emailVerified: boolean;
  authenticatorVerified: boolean;
  recoveryVersion: string;
  acknowledgedVersion: string | null;
  passkey: 'not-chosen' | 'added' | 'skipped';
}>;

export function initialAccountSetupProgress(): AccountSetupProgress {
  return { email: '', registered: false, emailVerified: false,
    authenticatorVerified: false, recoveryVersion: '',
    acknowledgedVersion: null, passkey: 'not-chosen' };
}

export function canOpenAccountSetupScreen(screen: AccountSetupScreen, progress: AccountSetupProgress): boolean {
  if (screen === 'registration') return true;
  if (!progress.registered) return false;
  if (screen === 'email-verification') return true;
  if (!progress.emailVerified) return false;
  if (screen === 'authenticator-setup') return true;
  if (!progress.authenticatorVerified) return false;
  if (screen === 'recovery-codes') return true;
  if (progress.acknowledgedVersion !== progress.recoveryVersion) return false;
  return screen === 'passkey-setup' || progress.passkey !== 'not-chosen';
}

export type AccountSetupEvent =
  | { type: 'registered'; email: string }
  | { type: 'email-verified' }
  | { type: 'authenticator-verified'; recoveryVersion: string }
  | { type: 'recovery-regenerated'; version: string }
  | { type: 'recovery-acknowledged'; version: string }
  | { type: 'passkey-added' | 'passkey-skipped' };

function hasBatchId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function advanceAccountSetup(progress: AccountSetupProgress, event: AccountSetupEvent): AccountSetupProgress {
  if (event.type === 'registered') {
    return { ...initialAccountSetupProgress(), email: event.email, registered: true };
  }
  if (event.type === 'email-verified' && progress.registered) return { ...progress, emailVerified: true };
  if (event.type === 'authenticator-verified' && canOpenAccountSetupScreen('authenticator-setup', progress) && hasBatchId(event.recoveryVersion)) {
    return { ...progress, authenticatorVerified: true, recoveryVersion:event.recoveryVersion };
  }
  if (event.type === 'recovery-regenerated' && canOpenAccountSetupScreen('recovery-codes', progress) && hasBatchId(event.version) && event.version !== progress.recoveryVersion) {
    return { ...progress, recoveryVersion: event.version, acknowledgedVersion: null, passkey: 'not-chosen' };
  }
  if (event.type === 'recovery-acknowledged' && canOpenAccountSetupScreen('recovery-codes', progress)
    && event.version === progress.recoveryVersion) return { ...progress, acknowledgedVersion: event.version };
  if ((event.type === 'passkey-added' || event.type === 'passkey-skipped') && canOpenAccountSetupScreen('passkey-setup', progress)) {
    return { ...progress, passkey: event.type === 'passkey-added' ? 'added' : 'skipped' };
  }
  throw new Error('ONBOARDING_PROGRESS_REQUIRES_PREVIOUS_STEP');
}

export type RegistrationValues = { name: string; email: string; password: string; confirmPassword: string };

export function isValidSignupEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function validateRegistration(values: RegistrationValues): Partial<Record<keyof RegistrationValues, string>> {
  const errors: Partial<Record<keyof RegistrationValues, string>> = {};
  if (!values.name.trim()) errors.name = 'nameRequired';
  if (!isValidSignupEmail(values.email.trim())) errors.email = 'emailInvalid';
  if (values.password.length < 8) errors.password = 'passwordTooShort';
  else if (values.password.length > 128) errors.password = 'passwordTooLong';
  if (values.password !== values.confirmPassword) errors.confirmPassword = 'passwordMismatch';
  return errors;
}
