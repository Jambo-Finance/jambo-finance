import type { AuthenticationRequestResult } from './authentication-client';

export type PasswordResetPage = 'forgot-password' | 'reset-password';

export const passwordResetRoutes: Record<PasswordResetPage, string> = {
  'forgot-password': '/forgot-password',
  'reset-password': '/reset-password',
};

export function isPasswordResetPathname(pathname: string): boolean {
  return Object.values(passwordResetRoutes).some(path => path === pathname);
}

export type PasswordResetParameters = {
  token?: string | string[];
  error?: string | string[];
};

/** Reject ambiguous duplicate parameters; the native endpoint remains the verifier. */
export function readPasswordResetToken(parameters: PasswordResetParameters): string | null {
  const token = parameters.token;
  if (parameters.error !== undefined || typeof token !== 'string'
    || !/^[A-Za-z0-9_-]{1,512}$/.test(token)) return null;
  return token;
}

export function validPasswordResetEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export type PasswordResetValidation = Partial<Record<'password' | 'confirmation',
  'passwordTooShort' | 'passwordTooLong' | 'passwordMismatch'>>;

export function validateResetPassword(password: string, confirmation: string): PasswordResetValidation {
  const errors: PasswordResetValidation = {};
  if (password.length < 8) errors.password = 'passwordTooShort';
  else if (password.length > 128) errors.password = 'passwordTooLong';
  if (confirmation !== password) errors.confirmation = 'passwordMismatch';
  return errors;
}

export type PasswordResetFailure = 'rateLimited' | 'requestError' | 'requestUnconfirmed'
  | 'resetUnconfirmed' | 'invalidLink' | 'passwordTooShort' | 'passwordTooLong';

export function passwordResetFailure(result: AuthenticationRequestResult,
  operation: 'request' | 'reset'): PasswordResetFailure {
  const code = result.error?.code;
  if (result.error?.status === 429 || code === 'TOO_MANY_REQUESTS') return 'rateLimited';
  if (operation === 'reset') {
    if (code === 'INVALID_TOKEN') return 'invalidLink';
    if (code === 'PASSWORD_TOO_SHORT') return 'passwordTooShort';
    if (code === 'PASSWORD_TOO_LONG') return 'passwordTooLong';
    // A transport error may follow a committed password change. Never claim that
    // the password stayed unchanged or silently submit the consumed token again.
    return 'resetUnconfirmed';
  }
  const status = result.error?.status;
  return code === 'REQUEST_UNCONFIRMED' || status === undefined || status >= 500
    ? 'requestUnconfirmed' : 'requestError';
}
