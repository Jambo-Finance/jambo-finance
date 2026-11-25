'use client';

import { passkeyClient } from '@better-auth/passkey/client';
import { emailOTPClient, twoFactorClient } from 'better-auth/client/plugins';
import { createAuthClient } from 'better-auth/react';
import { onboardingStatusRequestHeader, type AuthenticationMessage, type PasskeySignInOptions } from './contracts';
import { passkeyEnrollmentHeaders, type PasskeyEnrollmentViewer } from './passkey-enrollment-contract';

export interface AuthenticationRequestResult {
  data?: unknown;
  error?: { code: string; status?: number };
  retryAfterSeconds?: number;
}

type SignInStatusReceiptOptions = Readonly<{ preferSignInStatusReceipt: true }>;

export interface AuthenticationClient {
  signUp(input: { name: string; email: string; password: string; callbackURL: string }, pageLanguage?: string): Promise<AuthenticationRequestResult>;
  resendVerification(input: { email: string }, pageLanguage?: string): Promise<AuthenticationRequestResult>;
  verifyEmail(input: { email: string; otp: string }, pageLanguage?: string): Promise<AuthenticationRequestResult>;
  signIn(input: { email: string; password: string }): Promise<AuthenticationRequestResult>;
  verifyTotp(code: string, status?: SignInStatusReceiptOptions): Promise<AuthenticationRequestResult>;
  verifyRecoveryCode(code: string): Promise<AuthenticationRequestResult>;
  enableAuthenticator(password: string): Promise<AuthenticationRequestResult>;
  restoreAuthenticator(password: string): Promise<AuthenticationRequestResult>;
  regenerateRecoveryCodes(password: string): Promise<AuthenticationRequestResult>;
  addPasskey(name: string, expectedViewer?: PasskeyEnrollmentViewer): Promise<AuthenticationRequestResult>;
  signInWithPasskey(options?: PasskeySignInOptions, status?: SignInStatusReceiptOptions): Promise<AuthenticationRequestResult>;
  signOut(): Promise<AuthenticationRequestResult>;
}

export interface PasswordResetClient {
  requestPasswordReset(input: { email: string; redirectTo: string }, pageLanguage?: string): Promise<AuthenticationRequestResult>;
  resetPassword(input: { newPassword: string; token: string }, pageLanguage?: string): Promise<AuthenticationRequestResult>;
}

/** HTTP delta-seconds or the modern HTTP-date form; malformed values are ignored. */
export function parseAuthenticationRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  if (!/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) return undefined;
  const deadline = Date.parse(text);
  return Number.isFinite(deadline) ? Math.max(0, Math.ceil((deadline - now) / 1000)) : undefined;
}

function requireAuthenticationOrigin(value: string): string {
  let origin: URL;
  try { origin = new URL(value); } catch { throw new Error('INVALID_AUTHENTICATION_ORIGIN'); }
  const allowedProtocol = origin.protocol === 'https:'
    || (origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname));
  if (!allowedProtocol || value !== origin.origin || origin.username || origin.password) {
    throw new Error('INVALID_AUTHENTICATION_ORIGIN');
  }
  return origin.origin;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

type AuthenticationOperation = 'http' | 'passkey';
const authenticationHttpTimeoutMilliseconds = 15_000;

function safeAuthenticationError(value: unknown, responseStatus?: number, operation: AuthenticationOperation = 'http'): { code: string; status?: number } {
  const error = object(value);
  const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
    ? error.code
    : operation === 'passkey' && ['AbortError', 'NotAllowedError'].includes(String(error?.name)) ? 'AUTH_CANCELLED'
    : operation === 'passkey' && error?.name === 'NotSupportedError' ? 'PASSKEY_UNAVAILABLE' : 'REQUEST_UNCONFIRMED';
  const status = typeof error?.status === 'number' ? error.status : responseStatus;
  return { code, ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}) };
}

type AuthenticationHttpRequest = { signal?: AbortSignal | null; method?: string };

/** A request finishes after its body is read, not when its headers arrive. */
function createAuthenticationHttpLifecycle(onRequest: () => void) {
  const pending = new Map<AuthenticationHttpRequest, {
    controller: AbortController;
    expiresAt: number;
    cleanup(): void;
  }>();
  let interrupted = false;
  return {
    begin(request: AuthenticationHttpRequest) {
      onRequest();
      const controller = new AbortController();
      const source = request.signal;
      const abort = () => { interrupted = true; controller.abort(); };
      const expiresAt = Date.now() + authenticationHttpTimeoutMilliseconds;
      const timer = setTimeout(abort, authenticationHttpTimeoutMilliseconds);
      pending.set(request, { controller, expiresAt, cleanup() {
        clearTimeout(timer);
        source?.removeEventListener('abort', abort);
      } });
      source?.addEventListener('abort', abort, { once: true });
      request.signal = controller.signal;
      if (source?.aborted) abort();
    },
    complete(request: AuthenticationHttpRequest) {
      const current = pending.get(request);
      if (!current) return;
      if (current.controller.signal.aborted || Date.now() >= current.expiresAt) interrupted = true;
      current.cleanup();
      pending.delete(request);
    },
    unconfirmed() { return interrupted || pending.size > 0; },
    dispose() {
      for (const request of pending.values()) {
        request.cleanup();
        request.controller.abort();
      }
      pending.clear();
    },
  };
}

function createMaintainedClient(origin: string, lifecycle: ReturnType<typeof createAuthenticationHttpLifecycle>,
  observeResponse: (response: Response) => void, headers?: Record<string, string>) {
  return createAuthClient({
    baseURL: origin,
    plugins: [twoFactorClient(), passkeyClient(), emailOTPClient()],
    fetchOptions: {
      credentials: 'include',
      cache: 'no-store',
      throw: false,
      retry: 0,
      ...(headers === undefined ? {} : { headers }),
      onRequest: request => { lifecycle.begin(request); },
      onResponse: ({ response, request }) => {
        observeResponse(response);
        if (request?.method === 'HEAD' && response.ok) lifecycle.complete(request);
      },
      onSuccess: ({ request }) => { lifecycle.complete(request); },
      onError: ({ request }) => { lifecycle.complete(request); },
    },
  });
}

function languageOptions(pageLanguage?: string) {
  return { headers: { 'x-jambo-finance-locale': pageLanguage === 'sw' ? 'sw' : 'en' } };
}

function createAuthenticationRequestExecutor(origin: string) {
  const trustedOrigin = requireAuthenticationOrigin(origin);

  return async function execute(action: (client: ReturnType<typeof createMaintainedClient>) => Promise<unknown>,
    headers?: Record<string, string>, operation: AuthenticationOperation = 'http'): Promise<AuthenticationRequestResult> {
    let retryAfterSeconds: number | undefined;
    let responseStatus: number | undefined;
    const lifecycle = createAuthenticationHttpLifecycle(() => {
      retryAfterSeconds = undefined;
      responseStatus = undefined;
    });
    // The maintained passkey plugin makes an options GET and a verification POST.
    // Its options GET omits call-level hooks, so each operation gets its own
    // client-level observer. Concurrent operations cannot share a retry counter.
    const client = createMaintainedClient(trustedOrigin, lifecycle, (response) => {
      responseStatus = response.status;
      const retryAfter = parseAuthenticationRetryAfter(response.headers.get('retry-after'))
        ?? parseAuthenticationRetryAfter(response.headers.get('x-retry-after'));
      if (retryAfter !== undefined) retryAfterSeconds = retryAfter;
    }, headers);
    try {
      const result = object(await action(client));
      // The passkey plugin can turn a thrown verification-HTTP failure into
      // AUTH_CANCELLED. An unsettled request establishes uncertainty instead.
      if (lifecycle.unconfirmed()) return { error: { code: 'REQUEST_UNCONFIRMED' } };
      const retry = retryAfterSeconds === undefined ? {} : { retryAfterSeconds };
      if (!result) return { error: { code: 'REQUEST_UNCONFIRMED' }, ...retry };
      if (result.error !== undefined && result.error !== null) {
        return { error: safeAuthenticationError(result.error, responseStatus, operation), ...retry };
      }
      // Native data is transient. The controller selects setup facts and clears
      // passwords, TOTP material and recovery codes rather than persisting it.
      return { data: result.data, ...retry };
    } catch (error: unknown) {
      if (lifecycle.unconfirmed()) return { error: { code: 'REQUEST_UNCONFIRMED' } };
      return { error: safeAuthenticationError(error, responseStatus, operation),
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) };
    } finally {
      lifecycle.dispose();
    }
  };
}

export function createAuthenticationClient(origin: string): AuthenticationClient {
  const execute = createAuthenticationRequestExecutor(origin);
  const signInStatusHeaders = { [onboardingStatusRequestHeader]: '1' };

  return {
    signUp: (input, pageLanguage) => execute((client) => client.signUp.email(input, languageOptions(pageLanguage))),
    resendVerification: (input, pageLanguage) => execute((client) => client.emailOtp.sendVerificationOtp({ email: input.email, type: 'email-verification' }, languageOptions(pageLanguage))),
    verifyEmail: (input, pageLanguage) => execute((client) => client.emailOtp.verifyEmail(input, languageOptions(pageLanguage))),
    signIn: (input) => execute((client) => client.signIn.email(input)),
    verifyTotp: (code, status) => execute((client) => client.twoFactor.verifyTotp({ code, trustDevice: false }),
      status?.preferSignInStatusReceipt ? signInStatusHeaders : undefined),
    verifyRecoveryCode: (code) => execute((client) => client.twoFactor.verifyBackupCode({ code, trustDevice: false })),
    enableAuthenticator: (password) => execute((client) => client.twoFactor.enable({ password })),
    restoreAuthenticator: (password) => execute((client) => client.twoFactor.getTotpUri({ password })),
    regenerateRecoveryCodes: (password) => execute((client) => client.twoFactor.generateBackupCodes({ password })),
    addPasskey: (name, expectedViewer) => execute((client) => client.passkey.addPasskey({ name }),
      // Client-level headers reach BOTH native requests in the maintained plugin;
      // its options GET does not forward per-call fetchOptions.
      expectedViewer === undefined ? undefined : {
        [passkeyEnrollmentHeaders.userId]: expectedViewer.userId,
        [passkeyEnrollmentHeaders.sessionId]: expectedViewer.sessionId,
      }, 'passkey'),
    signInWithPasskey: (options, status) => {
      const headers = status?.preferSignInStatusReceipt ? signInStatusHeaders : undefined;
      return execute((client) => client.signIn.passkey(),
        options?.preferNearbyDevice ? { ...headers, 'x-jambo-finance-passkey-device': 'nearby' } : headers, 'passkey');
    },
    signOut: () => execute((client) => client.signOut()),
  };
}

/** Reset pages use maintained endpoints without creating an account-setup store. */
export function createPasswordResetClient(origin: string): PasswordResetClient {
  const execute = createAuthenticationRequestExecutor(origin);
  async function confirmed(action: (client: ReturnType<typeof createMaintainedClient>) => Promise<unknown>) {
    const result = await execute(action);
    if (result.error) return result;
    // A successful HTTP response without the native acknowledgement cannot prove
    // that a reset request or password change completed. Discard unrelated data.
    if (object(result.data)?.status !== true) return {
      error: { code: 'REQUEST_UNCONFIRMED' },
      ...(result.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: result.retryAfterSeconds }),
    };
    return { data: { status: true } };
  }
  return {
    requestPasswordReset: (input, pageLanguage) => confirmed(client => client.requestPasswordReset(input, languageOptions(pageLanguage))),
    resetPassword: (input, pageLanguage) => confirmed(client => client.resetPassword(input, languageOptions(pageLanguage))),
  };
}

export function mapNativeAuthenticationError(
  result: AuthenticationRequestResult,
  operation?: 'credentials' | 'password' | 'code' | 'challenge' | 'request-email-code' | 'verify-email-code' | 'passkey' | 'passkey-sign-in' | 'logout',
): AuthenticationMessage {
  if (operation === 'logout') return 'native.logoutUnconfirmed';
  const code = result.error?.code;
  const isPasskeyOperation = operation === 'passkey' || operation === 'passkey-sign-in';
  if (code === 'DEVELOPMENT_SIGNUP_RESTRICTED') return 'native.registrationRestricted';
  // This native error consumes the sign-in challenge; a temporary HTTP limit
  // cannot turn it back into an attempt that can be resumed by waiting.
  if (code === 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE') return 'native.challengeEnded';
  if (result.error?.status === 429 || ['TOO_MANY_REQUESTS', 'ACCOUNT_TEMPORARILY_LOCKED'].includes(code ?? '')) return 'native.rateLimited';
  if (operation === 'request-email-code') {
    if (code === 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE') return 'native.emailCodeDeliveryUnavailable';
    if (['REQUEST_UNCONFIRMED', 'UNKNOWN_ERROR'].includes(code ?? '')) return 'native.emailCodeUnconfirmed';
  }
  const status = result.error?.status;
  const serverError = status !== undefined && Number.isInteger(status) && status >= 500 && status <= 599;
  if (operation === 'verify-email-code') {
    if (['INVALID_OTP', 'INVALID_CODE'].includes(code ?? '')) return 'native.emailCodeInvalid';
    if (['OTP_EXPIRED', 'OTP_HAS_EXPIRED', 'OTP_NOT_FOUND', 'TOO_MANY_ATTEMPTS'].includes(code ?? '')) return 'native.emailCodeExpired';
    if (serverError || ['REQUEST_UNCONFIRMED', 'UNKNOWN_ERROR'].includes(code ?? '')) return 'native.emailVerificationUnconfirmed';
  }
  if (code === 'EMAIL_NOT_VERIFIED') return 'native.emailUnverified';
  if (operation === 'passkey-sign-in' && code === 'PASSKEY_NOT_FOUND' && result.error?.status === 401) {
    return 'native.passkeyNotRecognized';
  }
  if (isPasskeyOperation && (code === 'AUTHENTICATION_FAILED' || code === 'FAILED_TO_VERIFY_REGISTRATION')) {
    return 'native.passkeyRequestUnconfirmed';
  }
  if (['INVALID_EMAIL_OR_PASSWORD', 'USER_NOT_FOUND', 'AUTHENTICATION_FAILED'].includes(code ?? '')) return 'native.invalidCredentials';
  if (code === 'INVALID_PASSWORD') {
    if (operation === 'credentials') return 'native.invalidCredentials';
    return operation === 'password' ? 'native.passwordInvalid' : 'native.passwordRequired';
  }
  if (['INVALID_CODE', 'INVALID_BACKUP_CODE'].includes(code ?? '')) return 'native.codeInvalid';
  if (['OTP_HAS_EXPIRED', 'INVALID_TWO_FACTOR_COOKIE', 'TWO_FACTOR_COOKIE_NOT_FOUND', 'CHALLENGE_NOT_FOUND'].includes(code ?? '')) {
    if (isPasskeyOperation) return 'native.passkeyRequestUnconfirmed';
    if (operation === 'challenge') return code === 'OTP_HAS_EXPIRED' ? 'native.codeExpired' : 'native.signInAttemptUnavailable';
    // Enrollment verification has an existing session. A missing ceremony does
    // not establish expiry or that restarting sign-in is its recovery action.
    return 'native.requestUnconfirmed';
  }
  if (['UNAUTHORIZED', 'SESSION_EXPIRED', 'SESSION_REQUIRED', 'FRESH_SIGN_IN_REQUIRED', 'AUTHENTICATOR_SESSION_CHANGED'].includes(code ?? '')) return 'native.signInRequired';
  if (['AUTHENTICATOR_STATE_CHANGED', 'RECOVERY_CODES_CHANGED', 'TOTP_ALREADY_ENABLED', 'TOTP_NOT_ENABLED'].includes(code ?? '')) return 'native.setupChanged';
  if (['AUTH_CANCELLED', 'REGISTRATION_CANCELLED', 'ERROR_CEREMONY_ABORTED'].includes(code ?? '')) {
    return isPasskeyOperation && !serverError ? 'native.passkeyCancelled' : 'native.requestUnconfirmed';
  }
  // The browser deliberately does not distinguish every cancellation, timeout
  // or refusal. This local ceremony code is not a server/network failure, nor
  // does it prove that a device lacks an authenticator.
  if (isPasskeyOperation && code === 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY'
    && (result.error?.status === undefined || result.error.status < 500)) return 'native.passkeyCancelled';
  if (['PASSKEY_UNAVAILABLE', 'PASSKEY_NOT_FOUND', 'ERROR_AUTHENTICATOR_MISSING_USER_VERIFICATION_SUPPORT', 'ERROR_AUTHENTICATOR_MISSING_DISCOVERABLE_CREDENTIAL_SUPPORT', 'ERROR_AUTHENTICATOR_NO_SUPPORTED_PUBKEYCREDPARAMS_ALG'].includes(code ?? '')) return 'native.passkeyUnavailable';
  if (['PASSKEY_ALREADY_REGISTERED', 'PREVIOUSLY_REGISTERED', 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED'].includes(code ?? '')) return 'native.passkeyDuplicate';
  if (code === 'UNAVAILABLE') return 'native.unavailable';
  if (['REQUEST_UNCONFIRMED', 'LOGOUT_NOT_CONFIRMED', 'RECOVERY_CODES_NOT_SAVED', 'AUTHENTICATOR_VERIFICATION_NOT_SAVED', 'PASSKEY_REGISTRATION_NOT_SAVED'].includes(code ?? '')) {
    if (code === 'REQUEST_UNCONFIRMED' && (operation === 'credentials' || operation === 'challenge')) return 'native.signInUnconfirmed';
    if (code === 'REQUEST_UNCONFIRMED' && isPasskeyOperation) return 'native.passkeyRequestUnconfirmed';
    return 'native.requestUnconfirmed';
  }
  // An unrecognized server failure cannot establish whether the write completed.
  if (serverError) return 'native.requestUnconfirmed';
  return 'native.requestError';
}
