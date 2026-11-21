import { createStore } from 'zustand/vanilla';
import type { OnboardingResult } from './flow-context';
import type {
  AuthenticationClient,
  AuthenticationRequestResult,
} from './authentication-client';
import { mapNativeAuthenticationError } from './authentication-client';
import {
  emailVerificationResendCooldownSeconds,
  type AuthenticationMessage,
  type AuthenticationScreen,
  type AccountSetupStatus,
  type PasskeySignInOptions,
} from './contracts';
import {
  initialAccountSetupProgress,
  isValidSignupEmail,
  type AccountSetupProgress,
  type RegistrationValues,
} from './setup-state';

type AuthenticatedStatus = Extract<
  AccountSetupStatus,
  { state: 'authenticated' }
>;
type RecoveryBatch = Readonly<{
  accountId: string;
  version: string;
  codes: readonly string[];
}>;
export type AuthenticationFlowSnapshot = Readonly<{
  status: AccountSetupStatus;
  screen: AuthenticationScreen;
  loading: boolean;
  unavailable: boolean;
  busy: boolean;
  logoutUnconfirmed: boolean;
  reauthenticating: boolean;
  challengePending: boolean;
  challengeRetryAvailableAt: number;
  emailVerification: 'not-requested' | 'requested' | 'sent' | 'unconfirmed' | 'delivery-unavailable' | 'verified-pending-status' | 'verified';
  emailHint: string;
  totpURI: string;
  batch: RecoveryBatch | null;
  resendAvailableAt: number;
}>;

export const authenticationServerSnapshot: AuthenticationFlowSnapshot = Object.freeze({
  status: { state: 'signed-out' } as const,
  screen: 'registration',
  loading: true,
  unavailable: false,
  busy: false,
  logoutUnconfirmed: false,
  reauthenticating: false,
  challengePending: false,
  challengeRetryAvailableAt: 0,
  emailVerification: 'not-requested',
  emailHint: '',
  totpURI: '',
  batch: null,
  resendAvailableAt: 0,
});

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const success: OnboardingResult = { ok: true };
const emailVerificationResendCooldownMilliseconds = emailVerificationResendCooldownSeconds * 1000;
const failed = (message: AuthenticationMessage): OnboardingResult => ({
  ok: false,
  message,
});
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}
function version(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && uuid.test(value));
}

/** Copy only public setup facts. Unexpected response fields (including tokens) are discarded. */
export function parseOnboardingStatus(value: unknown): AccountSetupStatus {
  if (!record(value)) throw new Error('Invalid setup status.');
  if (value.state === 'signed-out') return { state: 'signed-out' };
  if (
    value.state !== 'authenticated' ||
    !record(value.account) ||
    !record(value.session) ||
    !text(value.account.id) ||
    !text(value.account.email) ||
    typeof value.account.emailVerified !== 'boolean' ||
    !text(value.session.id) ||
    ![null, 'totp', 'passkey', 'recovery-code'].includes(
      value.session.factorMethod as null,
    ) ||
    !['absent', 'pending', 'verified'].includes(
      value.authenticator as string,
    ) ||
    !version(value.recoveryCodesVersion) ||
    !version(value.recoveryCodesAcknowledgedVersion) ||
    typeof value.hasPasskey !== 'boolean' ||
    typeof value.setupComplete !== 'boolean'
  )
    throw new Error('Invalid setup status.');
  const complete =
    value.account.emailVerified &&
    value.authenticator === 'verified' &&
    value.recoveryCodesVersion !== null &&
    value.recoveryCodesVersion === value.recoveryCodesAcknowledgedVersion;
  if (complete !== value.setupComplete)
    throw new Error('Inconsistent setup status.');
  return {
    state: 'authenticated',
    account: {
      id: value.account.id,
      email: value.account.email,
      emailVerified: value.account.emailVerified,
    },
    session: {
      id: value.session.id,
      factorMethod: value.session
        .factorMethod as AuthenticatedStatus['session']['factorMethod'],
    },
    authenticator: value.authenticator as AuthenticatedStatus['authenticator'],
    recoveryCodesVersion: value.recoveryCodesVersion,
    recoveryCodesAcknowledgedVersion: value.recoveryCodesAcknowledgedVersion,
    hasPasskey: value.hasPasskey,
    setupComplete: value.setupComplete,
  };
}

function parseSignInStatusReceipt(
  response: unknown,
  factor: 'totp' | 'passkey',
  expectedEmail?: string,
): AuthenticatedStatus | undefined {
  if (!record(response) || !record(response.user)) return undefined;
  try {
    const status = parseOnboardingStatus(response.onboardingStatus);
    if (status.state !== 'authenticated' || status.session.factorMethod !== factor
      || status.account.id !== response.user.id || status.account.email !== response.user.email
      || (expectedEmail && status.account.email.toLowerCase() !== expectedEmail.toLowerCase())) return undefined;
    // Passkey verification returns the native session. Pending TOTP returns
    // only its token and user, so its status session ID comes from the server.
    if (factor === 'passkey' && (!record(response.session)
      || response.session.id !== status.session.id || response.session.userId !== status.account.id)) return undefined;
    return status;
  } catch {
    return undefined;
  }
}

function matchesSignInStatus(
  status: AccountSetupStatus,
  response: unknown,
  factor: 'totp' | 'passkey',
  expectedEmail?: string,
): status is AuthenticatedStatus {
  if (status.state !== 'authenticated' || status.session.factorMethod !== factor
    || (expectedEmail && status.account.email.toLowerCase() !== expectedEmail.toLowerCase())) return false;
  if (!record(response)) return true;
  return (!record(response.user) || !text(response.user.id) || response.user.id === status.account.id)
    && (!record(response.session) || !text(response.session.id) || response.session.id === status.session.id);
}

export function manualAuthenticatorKey(uri: string): string {
  const parsed = new URL(uri);
  const secret = parsed.searchParams.get('secret');
  if (
    parsed.protocol !== 'otpauth:' ||
    parsed.hostname !== 'totp' ||
    !secret ||
    !/^[A-Z2-7]+=*$/.test(secret)
  )
    throw new Error('Invalid authenticator URI.');
  return secret;
}

function generation(value: unknown, needsURI: boolean) {
  if (
    !record(value) ||
    !version(value.recoveryCodesVersion) ||
    value.recoveryCodesVersion === null ||
    !Array.isArray(value.backupCodes) ||
    value.backupCodes.length === 0 ||
    value.backupCodes.length > 100 ||
    !value.backupCodes.every(
      (code) =>
        typeof code === 'string' && code.length > 0 && code.length <= 128,
    )
  )
    throw new Error('Unconfirmed recovery batch.');
  const uri =
    needsURI && typeof value.totpURI === 'string' ? value.totpURI : '';
  if (needsURI) manualAuthenticatorKey(uri);
  return {
    version: value.recoveryCodesVersion,
    codes: Object.freeze([...value.backupCodes] as string[]),
    uri,
  };
}

function nextScreen(status: AuthenticatedStatus): AuthenticationScreen {
  if (!status.account.emailVerified) return 'email-verification';
  if (status.authenticator !== 'verified') return 'authenticator-setup';
  if (!status.setupComplete) return 'recovery-codes';
  return 'setup-complete';
}

/** Ephemeral component state. Server rendering creates an empty instance only. */
export function createAuthenticationFlowStore(options: {
  client: AuthenticationClient;
  readStatus(): Promise<unknown>;
  acknowledge(version: string): Promise<AuthenticationRequestResult>;
  onVerifiedSignIn?(): void;
  callbackURL: string;
  initialStatus?: AccountSetupStatus;
  preferSignInStatusReceipt?: boolean;
  initialScreen?:
    | 'registration'
    | 'sign-in'
    | 'email-verification'
    | 'challenge';
}) {
  // Anonymous URLs choose only an entry form. Native challenge verification is
  // still responsible for the signed cookie and current challenge generation.
  const initialSession = options.initialStatus ? { status: options.initialStatus, loading: false } : {};
  const flowState = createStore<AuthenticationFlowSnapshot>(() =>
    Object.freeze({
      ...authenticationServerSnapshot,
      ...initialSession,
      screen: options.initialScreen ?? 'registration',
      challengePending: options.initialScreen === 'challenge',
    }),
  );
  const getSnapshot = flowState.getState;
  let revision = 0;
  let readRevision = 0;
  let reauthenticationSessionId: string | null = null;
  function update(patch: Partial<AuthenticationFlowSnapshot>) {
    // Replace once so React receives the same frozen snapshot Zustand owns.
    flowState.setState(
      (current) => Object.freeze({ ...current, ...patch }),
      true,
    );
  }
  function clearSecrets() {
    update({ totpURI: '', batch: null });
  }
  type EnrollmentRotation = {
    accountId: string;
    sessionId: string;
    batchVersion: string | null;
  };
  type StatusReadPurpose = 'operation' | 'refresh' | 'sign-in' | 'email-verification';
  function reconcile(
    status: AccountSetupStatus,
    rotation: EnrollmentRotation | undefined,
    purpose: StatusReadPurpose,
  ) {
    const snapshot = getSnapshot();
    const previous = snapshot.status;
    const sameAccount =
      status.state === 'authenticated' &&
      previous.state === 'authenticated' &&
      status.account.id === previous.account.id;
    const sameSession =
      sameAccount &&
      previous.state === 'authenticated' &&
      status.state === 'authenticated' &&
      previous.session.id === status.session.id;
    // Only our own pending-enrollment verification may carry the visible batch
    // through native rotation. An unrelated same-user sign-in clears it.
    const expectedRotation =
      rotation &&
      previous.state === 'authenticated' &&
      status.state === 'authenticated' &&
      previous.authenticator === 'pending' &&
      previous.account.id === rotation.accountId &&
      previous.session.id === rotation.sessionId &&
      status.account.id === rotation.accountId &&
      status.authenticator === 'verified' &&
      status.session.factorMethod === 'totp' &&
      status.recoveryCodesVersion === rotation.batchVersion;
    const keepsSecrets = sameSession || expectedRotation;
    const batch =
      keepsSecrets &&
      status.state === 'authenticated' &&
      snapshot.batch?.accountId === status.account.id &&
      snapshot.batch.version === status.recoveryCodesVersion &&
      status.recoveryCodesAcknowledgedVersion !== status.recoveryCodesVersion
        ? snapshot.batch
        : null;
    let screen = snapshot.screen;
    let emailVerification = snapshot.emailVerification;
    const pendingVerification = snapshot.emailVerification === 'verified-pending-status'
      && snapshot.screen === 'email-verification' && snapshot.status.state === 'signed-out'
      && isValidSignupEmail(snapshot.emailHint);
    // A foreground read can still see the cookie from before this native
    // challenge. It neither completes nor cancels the pending reauthentication.
    const preserveChallenge = purpose === 'refresh' && snapshot.reauthenticating
      && screen === 'challenge' && snapshot.challengePending;
    let emailHint =
      status.state === 'authenticated' && !preserveChallenge
        ? status.account.email
        : snapshot.emailHint;
    let challengePending =
      preserveChallenge || (status.state === 'authenticated' ? false : snapshot.challengePending);
    if (purpose === 'refresh') {
      if (previous.state === 'authenticated' && status.state === 'signed-out' && !preserveChallenge) {
        screen = 'sign-in';
        emailHint = '';
        challengePending = false;
      } else if (
        status.state === 'authenticated' &&
        !snapshot.reauthenticating &&
        !(
          status.setupComplete &&
          ['passkey-setup', 'setup-complete'].includes(screen)
        )
      ) {
        screen = nextScreen(status);
      }
    }
    if (purpose === 'sign-in' && status.state === 'authenticated') screen = nextScreen(status);
    if (emailVerification === 'verified-pending-status') {
      if (status.state === 'authenticated') emailVerification = 'not-requested';
      else if (pendingVerification && (purpose === 'refresh' || purpose === 'email-verification')) {
        screen = 'sign-in';
        emailVerification = 'verified';
        challengePending = false;
      }
    }
    // Publish current facts and their refresh-selected screen together. A
    // subscriber's newer navigation must not face a later old routing update.
    update({
      status,
      screen,
      emailHint,
      emailVerification,
      challengePending,
      challengeRetryAvailableAt: challengePending ? snapshot.challengeRetryAvailableAt : 0,
      ...(purpose === 'sign-in' ? { reauthenticating: false } : {}),
      batch,
      loading: false,
      unavailable: false,
      totpURI:
        sameSession &&
        status.state === 'authenticated' &&
        status.authenticator === 'pending' &&
        previous.state === 'authenticated' &&
        previous.recoveryCodesVersion === status.recoveryCodesVersion
          ? snapshot.totpURI
          : '',
    });
  }
  async function readCurrent(
    epoch = revision,
    rotation?: EnrollmentRotation,
    purpose: StatusReadPurpose = 'operation',
    acceptsStatus?: (status: AccountSetupStatus) => boolean,
  ): Promise<AccountSetupStatus | undefined> {
    const ticket = ++readRevision;
    try {
      const status = parseOnboardingStatus(await options.readStatus());
      if (epoch !== revision || ticket !== readRevision) return undefined;
      if (acceptsStatus && !acceptsStatus(status)) return undefined;
      reconcile(status, rotation, purpose);
      return status;
    } catch {
      if (epoch === revision && ticket === readRevision) {
        clearSecrets();
        update({ loading: false, unavailable: true });
      }
      return undefined;
    }
  }
  function getAuthenticatedSetupStatus(): AuthenticatedStatus | undefined {
    const snapshot = getSnapshot();
    return !snapshot.unavailable && snapshot.status.state === 'authenticated'
      ? snapshot.status
      : undefined;
  }
  function nativeFailure(
    result: AuthenticationRequestResult,
    operation?: Parameters<typeof mapNativeAuthenticationError>[1],
  ) {
    const message = mapNativeAuthenticationError(result, operation);
    const retryAfterSeconds = result.retryAfterSeconds;
    if (operation === 'challenge') {
      // A challenge wait belongs to both code methods, not the email resend
      // timer. A terminal native error takes precedence over an HTTP429 wait.
      update({
        challengeRetryAvailableAt: message === 'native.rateLimited'
          && retryAfterSeconds !== undefined && Number.isSafeInteger(retryAfterSeconds)
          && retryAfterSeconds > 0
          ? Date.now() + retryAfterSeconds * 1000
          : 0,
      });
    } else if (retryAfterSeconds !== undefined)
      update({
        resendAvailableAt: Date.now() + retryAfterSeconds * 1000,
      });
    return failed(message);
  }
  async function awaitCurrent<Result>(
    epoch: number,
    operation: Promise<Result>,
  ): Promise<Result> {
    const result = await operation;
    // Invalidation cannot undo an issued HTTP write. It must prevent its late
    // response from changing a discarded flow or a newly mounted flow's state.
    if (epoch !== revision) throw new Error('Discarded onboarding operation.');
    return result;
  }
  async function exclusively(
    work: (epoch: number) => Promise<OnboardingResult>,
    operation: { logoutRetry?: boolean; reauthentication?: boolean } = {},
  ): Promise<OnboardingResult> {
    if (getSnapshot().logoutUnconfirmed && !operation.logoutRetry)
      return failed('native.logoutUnconfirmed');
    if (getSnapshot().reauthenticating && !operation.reauthentication)
      return failed('native.signInRequired');
    if (getSnapshot().busy) return failed('native.requestError');
    const epoch = ++revision;
    readRevision++;
    update({ busy: true });
    try {
      return await work(epoch);
    } catch {
      if (epoch === revision) clearSecrets();
      return failed('native.requestUnconfirmed');
    } finally {
      if (epoch === revision) update({ busy: false });
    }
  }
  function routeToCurrent() {
    const status = getSnapshot().status;
    if (status.state === 'authenticated')
      update({ screen: nextScreen(status) });
    else
      update({ screen: getSnapshot().challengePending ? 'challenge' : 'sign-in' });
  }
  function sameUser(
    status: AccountSetupStatus | undefined,
    id: string,
  ): status is AuthenticatedStatus {
    return status?.state === 'authenticated' && status.account.id === id;
  }
  function signInStatusReceiptOptions() {
    return options.preferSignInStatusReceipt && !getSnapshot().reauthenticating
      ? { preferSignInStatusReceipt: true } as const
      : undefined;
  }
  async function confirmedSignIn(
    epoch: number,
    result: AuthenticationRequestResult,
    factor?: 'totp' | 'passkey' | 'recovery-code',
  ) {
    if (epoch !== revision) return failed('native.requestUnconfirmed');
    if (result.error)
      return nativeFailure(
        result,
        factor === 'passkey' ? 'passkey-sign-in' : factor ? 'challenge' : 'credentials',
      );
    const usedAuthenticatorOrPasskey = factor === 'totp' || factor === 'passkey';
    if (signInStatusReceiptOptions() && usedAuthenticatorOrPasskey) {
      const expectedEmail = factor === 'totp' ? getSnapshot().emailHint : undefined;
      const receipt = parseSignInStatusReceipt(result.data, factor, expectedEmail);
      if (receipt) {
        reconcile(receipt, undefined, 'sign-in');
      } else {
        const status = await awaitCurrent(epoch, readCurrent(epoch, undefined, 'sign-in',
          status => matchesSignInStatus(status, result.data, factor, expectedEmail)));
        if (!status) return failed('native.requestUnconfirmed');
      }
      options.onVerifiedSignIn?.();
      return success;
    }
    const status = await awaitCurrent(epoch, readCurrent(epoch));
    if (
      status?.state !== 'authenticated' ||
      (factor && status.session.factorMethod !== factor)
    )
      return failed('native.requestUnconfirmed');
    if (
      getSnapshot().reauthenticating &&
      reauthenticationSessionId === status.session.id
    )
      return failed('native.requestUnconfirmed');
    reauthenticationSessionId = null;
    update({ reauthenticating: false, challengePending: false, challengeRetryAvailableAt: 0 });
    routeToCurrent();
    if (usedAuthenticatorOrPasskey) options.onVerifiedSignIn?.();
    return success;
  }
  const store = {
    getSnapshot,
    getInitialSnapshot: flowState.getInitialState,
    invalidate() {
      revision++;
      readRevision++;
      reauthenticationSessionId = null;
      const screen =
        getSnapshot().screen === 'registration'
          ? 'registration'
          : (options.initialScreen ?? 'sign-in');
      update({
        ...authenticationServerSnapshot,
        ...initialSession,
        screen,
        challengePending: screen === 'challenge',
      });
    },
    startReauthentication() {
      const snapshot = getSnapshot();
      if (snapshot.logoutUnconfirmed) return;
      if (!snapshot.reauthenticating)
        reauthenticationSessionId =
          snapshot.status.state === 'authenticated'
            ? snapshot.status.session.id
            : null;
      revision++;
      readRevision++;
      // This is a screen intent, not logout or permission. The old cookie/group
      // remains subject to server policy while a new native sign-in is completed.
      update({
        totpURI: '',
        batch: null,
        busy: false,
        loading: false,
        unavailable: false,
        reauthenticating: true,
        ...(snapshot.emailVerification === 'verified-pending-status'
          ? { emailVerification: 'not-requested' as const } : {}),
        challengePending: false,
        challengeRetryAvailableAt: 0,
        screen: 'sign-in',
      });
    },
    subscribe(listener: () => void) {
      return flowState.subscribe(listener);
    },
    async refresh(): Promise<OnboardingResult> {
      if (getSnapshot().logoutUnconfirmed) return failed('native.logoutUnconfirmed');
      if (getSnapshot().busy) return failed('native.requestError');
      if (getSnapshot().emailVerification === 'verified-pending-status') {
        return exclusively(async epoch => {
          const status = await awaitCurrent(epoch, readCurrent(epoch, undefined, 'refresh'));
          return status ? success : failed('native.unavailable');
        });
      }
      const status = await readCurrent(revision, undefined, 'refresh');
      if (!status) return failed('native.unavailable');
      return success;
    },
    navigate(screen: AuthenticationScreen) {
      if (getSnapshot().busy || getSnapshot().logoutUnconfirmed || getSnapshot().unavailable)
        return;
      const status = getSnapshot().status;
      const challengeReset = screen === 'challenge' ? {} : {
        challengePending: false, challengeRetryAvailableAt: 0,
      };
      if (getSnapshot().reauthenticating) {
        if (
          screen === 'sign-in' ||
          (screen === 'challenge' && getSnapshot().challengePending)
        )
          update({ screen, ...challengeReset });
        return;
      }
      if (status.state === 'signed-out') {
        if (
          screen === 'registration' ||
          screen === 'sign-in' ||
          (screen === 'email-verification' && getSnapshot().emailHint) ||
          (screen === 'challenge' && getSnapshot().challengePending)
        )
          update({ screen, ...challengeReset, ...((screen === 'registration'
            || (screen !== 'email-verification' && getSnapshot().emailVerification === 'verified-pending-status'))
            ? { emailVerification: 'not-requested' as const } : {}) });
      } else if (
        (screen === 'passkey-setup' || screen === 'setup-complete') &&
        status.setupComplete
      )
        update({ screen });
      else if (screen === nextScreen(status)) update({ screen });
    },
    register(values: RegistrationValues, pageLanguage?: string) {
      return exclusively(async (epoch) => {
        if (getSnapshot().emailVerification === 'verified-pending-status') update({ emailVerification: 'not-requested' });
        const result = await awaitCurrent(
          epoch,
          options.client.signUp(
            {
              name: values.name.trim(),
              email: values.email.trim(),
              password: values.password,
              callbackURL: options.callbackURL,
            },
            pageLanguage,
          ),
        );
        if (result.error) return nativeFailure(result);
        const receipt = record(result.data) ? result.data.emailVerification : undefined;
        clearSecrets();
        update({
          status: { state: 'signed-out' },
          challengePending: false,
          challengeRetryAvailableAt: 0,
          emailHint: values.email.trim(),
          // The server distinguishes a known delivery failure from an accepted
          // request. Missing receipts stay unconfirmed; none proves inbox delivery.
          emailVerification: receipt === 'requested' || receipt === 'delivery-unavailable' ? receipt : 'unconfirmed',
          resendAvailableAt: Date.now() + emailVerificationResendCooldownMilliseconds,
          screen: 'email-verification',
          loading: false,
        });
        return success;
      });
    },
    resendEmail(pageLanguage?: string, signupEmail?: string) {
      if (getSnapshot().emailVerification === 'verified-pending-status') return Promise.resolve(failed('native.requestUnconfirmed'));
      return exclusively(async (epoch) => {
        const { emailHint, resendAvailableAt, screen, status } = getSnapshot();
        if (screen !== 'email-verification' || status.state !== 'signed-out') return failed('native.signInRequired');
        const email = emailHint || signupEmail?.trim() || '';
        if (!isValidSignupEmail(email)) return { ok: false, message: 'emailInvalid' };
        if (Date.now() < resendAvailableAt) return failed('native.rateLimited');
        update({ resendAvailableAt: Date.now() + emailVerificationResendCooldownMilliseconds });
        const result = await awaitCurrent(
          epoch,
          options.client.resendVerification(
            { email },
            pageLanguage,
          ),
        );
        if (result.retryAfterSeconds === undefined) {
          update({ resendAvailableAt: Date.now() + emailVerificationResendCooldownMilliseconds });
        }
        if (result.error) {
          // A known delivery failure replaces any earlier requested/sent notice.
          // Throttling preserves it; ambiguous transport results stay unconfirmed.
          if (result.error.code === 'EMAIL_VERIFICATION_DELIVERY_UNAVAILABLE' && result.error.status !== 429) {
            update({ emailVerification: 'delivery-unavailable' });
          } else if (['REQUEST_UNCONFIRMED', 'UNKNOWN_ERROR'].includes(result.error.code)
            || (result.error.status !== undefined && result.error.status >= 500)) {
            update({ emailVerification: 'unconfirmed' });
          }
          return nativeFailure(result, 'request-email-code');
        }
        if (!record(result.data) || result.data.success !== true) {
          update({ emailVerification: 'unconfirmed' });
          return failed('native.emailCodeUnconfirmed');
        }
        update({ emailVerification: 'sent' });
        return success;
      });
    },
    verifyEmailCode(code: string, pageLanguage?: string, signupEmail?: string) {
      if (getSnapshot().emailVerification === 'verified-pending-status') return Promise.resolve(failed('native.requestUnconfirmed'));
      return exclusively(async (epoch) => {
        const { emailHint, screen, status: currentStatus } = getSnapshot();
        if (screen !== 'email-verification' || currentStatus.state !== 'signed-out') return failed('native.signInRequired');
        const email = emailHint || signupEmail?.trim() || '';
        if (!isValidSignupEmail(email)) return { ok: false, message: 'emailInvalid' };
        if (!/^\d{6}$/.test(code)) return failed('native.emailCodeInvalid');
        const result = await awaitCurrent(epoch, options.client.verifyEmail({ email, otp: code }, pageLanguage));
        if (result.error) return nativeFailure(result, 'verify-email-code');
        // Email ownership is not a sign-in factor or authenticated session. The
        // selected native endpoint must acknowledge verification without a token.
        if (!record(result.data) || result.data.status !== true || result.data.token !== null) {
          return failed('native.emailVerificationUnconfirmed');
        }
        // This is email ownership, not a session or factor proof. Keep only the
        // acknowledged email while its current-session check is recoverable.
        update({ emailHint: email, emailVerification: 'verified-pending-status', totpURI: '', batch: null,
          challengePending: false, challengeRetryAvailableAt: 0 });
        const status = await awaitCurrent(epoch, readCurrent(epoch, undefined, 'email-verification'));
        if (status?.state !== 'signed-out' || getSnapshot().emailVerification !== 'verified') return failed('native.requestUnconfirmed');
        return success;
      });
    },
    signIn(email: string, password: string) {
      return exclusively(
        async (epoch) => {
          clearSecrets();
          update({ emailHint: email.trim(), challengePending: false, challengeRetryAvailableAt: 0,
            ...(getSnapshot().emailVerification === 'verified-pending-status'
              ? { emailVerification: 'not-requested' as const } : {}),
            ...(getSnapshot().emailHint.toLowerCase() !== email.trim().toLowerCase()
              ? { emailVerification: 'not-requested' as const, resendAvailableAt: 0 } : {}) });
          const result = await awaitCurrent(
            epoch,
            options.client.signIn({ email: email.trim(), password }),
          );
          if (result.error) {
            // A fresh visit may have lost the email hint from registration. A
            // native unverified-email rejection restores only the explicit resend
            // screen; it neither sends mail nor establishes a session. An existing
            // account's reauthentication must remain on its sign-in boundary.
            if (
              result.error.code === 'EMAIL_NOT_VERIFIED' &&
              getSnapshot().status.state === 'signed-out' &&
              !getSnapshot().reauthenticating
            )
              update({ screen: 'email-verification', emailVerification: 'not-requested' });
            return nativeFailure(result, 'credentials');
          }
          if (record(result.data) && result.data.twoFactorRedirect === true) {
            update({
              status: { state: 'signed-out' },
              loading: false,
              challengePending: true,
              screen: 'challenge',
            });
            return success;
          }
          return confirmedSignIn(epoch, result);
        },
        { reauthentication: true },
      );
    },
    verifyChallenge(code: string, method: 'totp' | 'recovery-code') {
      return exclusively(
        async (epoch) => {
          if (getSnapshot().screen === 'challenge' && !getSnapshot().challengePending)
            return failed('native.signInAttemptUnavailable');
          if (Date.now() < getSnapshot().challengeRetryAvailableAt)
            return failed('native.rateLimited');
          const result = await awaitCurrent(
            epoch,
            method === 'totp'
              ? options.client.verifyTotp(code, signInStatusReceiptOptions())
              : options.client.verifyRecoveryCode(code),
          );
          if (result.error) {
            const rejection = nativeFailure(result, 'challenge');
            if (
              !rejection.ok &&
              [
                'native.challengeEnded',
                'native.signInAttemptUnavailable',
                'native.codeExpired',
              ].includes(rejection.message)
            ) {
              // The UI may replace code entry with restart guidance. Keeping
              // the ended state prevents either method from resending it.
              update({ challengePending: false, challengeRetryAvailableAt: 0 });
            } else if (result.error.code === 'UNAUTHORIZED') {
              update({ challengePending: false, challengeRetryAvailableAt: 0, screen: 'sign-in' });
            }
            return rejection;
          }
          update({ challengeRetryAvailableAt: 0 });
          return confirmedSignIn(epoch, result, method);
        },
        { reauthentication: true },
      );
    },
    signInWithPasskey(preference?: PasskeySignInOptions) {
      return exclusively(
        async (epoch) => {
          clearSecrets();
          const result = await awaitCurrent(
            epoch,
            options.client.signInWithPasskey(preference, signInStatusReceiptOptions()),
          );
          return confirmedSignIn(epoch, result, 'passkey');
        },
        { reauthentication: true },
      );
    },
    initializeAuthenticator(password: string) {
      return exclusively(async (epoch) => {
        const before = await awaitCurrent(epoch, readCurrent(epoch));
        if (before?.state !== 'authenticated')
          return failed('native.signInRequired');
        if (!password) return failed('native.passwordRequired');
        if (before.authenticator === 'verified')
          return failed('native.setupChanged');
        const restoring = before.authenticator === 'pending';
        const result = await awaitCurrent(
          epoch,
          restoring
            ? options.client.restoreAuthenticator(password)
            : options.client.enableAuthenticator(password),
        );
        if (result.error) {
          if (
            !restoring &&
            (!result.error.status || result.error.status >= 500)
          ) {
            clearSecrets();
            await readCurrent(epoch);
            return failed('native.requestUnconfirmed');
          }
          return nativeFailure(result, 'password');
        }
        const after = await awaitCurrent(epoch, readCurrent(epoch));
        if (
          !sameUser(after, before.account.id) ||
          after.authenticator !== 'pending'
        ) {
          clearSecrets();
          return failed('native.setupChanged');
        }
        if (restoring) {
          if (
            after.recoveryCodesVersion !== before.recoveryCodesVersion ||
            !record(result.data) ||
            typeof result.data.totpURI !== 'string'
          ) {
            clearSecrets();
            return failed('native.setupChanged');
          }
          manualAuthenticatorKey(result.data.totpURI);
          update({ totpURI: result.data.totpURI });
        } else {
          const batch = generation(result.data, true);
          if (after.recoveryCodesVersion !== batch.version) {
            clearSecrets();
            return failed('native.setupChanged');
          }
          update({
            totpURI: batch.uri,
            batch: {
              accountId: after.account.id,
              version: batch.version,
              codes: batch.codes,
            },
          });
        }
        return success;
      });
    },
    verifyAuthenticator(code: string) {
      return exclusively(async (epoch) => {
        const before = getAuthenticatedSetupStatus();
        if (!before) return failed('native.signInRequired');
        if (before.authenticator !== 'pending')
          return failed('native.setupChanged');
        const rotation = {
          accountId: before.account.id,
          sessionId: before.session.id,
          batchVersion: before.recoveryCodesVersion,
        };
        const result = await awaitCurrent(
          epoch,
          options.client.verifyTotp(code),
        );
        if (result.error && result.error.status && result.error.status < 500)
          return nativeFailure(result, 'code');
        const after = await awaitCurrent(epoch, readCurrent(epoch, rotation));
        if (
          !sameUser(after, before.account.id) ||
          after.authenticator !== 'verified' ||
          after.session.factorMethod !== 'totp'
        )
          return failed('native.requestUnconfirmed');
        if (result.error && after.session.id === before.session.id)
          return failed('native.requestUnconfirmed');
        update({
          totpURI: '',
          screen: after.setupComplete ? 'setup-complete' : 'recovery-codes',
        });
        return success;
      });
    },
    regenerateRecoveryCodes(password?: string) {
      return exclusively(async (epoch) => {
        const before = getAuthenticatedSetupStatus();
        if (!before) return failed('native.signInRequired');
        if (!password) return failed('native.passwordRequired');
        if (before.authenticator !== 'verified')
          return failed('native.setupChanged');
        const result = await awaitCurrent(
          epoch,
          options.client.regenerateRecoveryCodes(password),
        );
        if (result.error) {
          if (!result.error.status || result.error.status >= 500) {
            clearSecrets();
            await readCurrent(epoch);
            return failed('native.requestUnconfirmed');
          }
          return nativeFailure(result, 'password');
        }
        const after = await awaitCurrent(epoch, readCurrent(epoch));
        const batch = generation(result.data, false);
        if (
          !sameUser(after, before.account.id) ||
          after.recoveryCodesVersion !== batch.version
        ) {
          clearSecrets();
          return failed('native.setupChanged');
        }
        update({
          batch: {
            accountId: after.account.id,
            version: batch.version,
            codes: batch.codes,
          },
        });
        return success;
      });
    },
    acknowledgeRecoveryCodes(batchVersion: string) {
      return exclusively(async (epoch) => {
        const before = getAuthenticatedSetupStatus(),
          batch = getSnapshot().batch;
        if (!before) return failed('native.signInRequired');
        if (
          before.authenticator !== 'verified' ||
          !batch ||
          batch.accountId !== before.account.id ||
          batch.version !== batchVersion ||
          before.recoveryCodesVersion !== batchVersion
        )
          return failed('native.setupChanged');
        const result = await awaitCurrent(
          epoch,
          options.acknowledge(batchVersion),
        );
        const current = getAuthenticatedSetupStatus();
        if (!result.error && record(result.data) && result.data.ok === true &&
          record(result.data.acknowledgement) &&
          result.data.acknowledgement.accountId === before.account.id &&
          result.data.acknowledgement.sessionId === before.session.id &&
          result.data.acknowledgement.recoveryCodesVersion === batchVersion &&
          sameUser(current, before.account.id) && current.session.id === before.session.id &&
          current.account.emailVerified && current.authenticator === 'verified' &&
          current.recoveryCodesVersion === batchVersion && getSnapshot().batch === batch) {
          reconcile({ ...current, setupComplete: true, recoveryCodesAcknowledgedVersion: batchVersion }, undefined, 'operation');
          return success;
        }
        const after = await awaitCurrent(epoch, readCurrent(epoch));
        if (
          sameUser(after, before.account.id) &&
          after.session.id === before.session.id &&
          after.setupComplete &&
          after.recoveryCodesAcknowledgedVersion === batchVersion
        )
          return success;
        if (result.error) return nativeFailure(result);
        return failed('native.requestUnconfirmed');
      });
    },
    addPasskey(name: string) {
      return exclusively(async (epoch) => {
        const before = getAuthenticatedSetupStatus();
        if (!before || !before.setupComplete)
          return failed('native.signInRequired');
        const result = await awaitCurrent(
          epoch,
          options.client.addPasskey(name),
        );
        const after = await awaitCurrent(epoch, readCurrent(epoch));
        if (result.error) return nativeFailure(result, 'passkey');
        if (
          !record(result.data) ||
          !text(result.data.id) ||
          result.data.userId !== before.account.id
        )
          return failed('native.requestUnconfirmed');
        if (sameUser(after, before.account.id) && after.hasPasskey)
          return success;
        return failed('native.requestUnconfirmed');
      });
    },
    logout() {
      return exclusively(
        async (epoch) => {
          clearSecrets();
          update({ logoutUnconfirmed: true });
          let result: AuthenticationRequestResult;
          try {
            result = await awaitCurrent(epoch, options.client.signOut());
          } catch {
            return failed('native.logoutUnconfirmed');
          }
          if (
            result.error ||
            !record(result.data) ||
            result.data.success !== true
          )
            return failed('native.logoutUnconfirmed');
          update({
            ...authenticationServerSnapshot,
            loading: false,
            screen: 'sign-in',
            busy: true,
          });
          return success;
        },
        { logoutRetry: true, reauthentication: true },
      );
    },
    progress(): AccountSetupProgress {
      const status = getSnapshot().status;
      if (status.state === 'signed-out')
        return {
          ...initialAccountSetupProgress(),
          registered: Boolean(getSnapshot().emailHint),
          email: getSnapshot().emailHint,
        };
      return {
        email: status.account.email,
        registered: true,
        emailVerified: status.account.emailVerified,
        authenticatorVerified: status.authenticator === 'verified',
        recoveryVersion:
          getSnapshot().batch?.version ?? status.recoveryCodesVersion ?? '',
        acknowledgedVersion: status.recoveryCodesAcknowledgedVersion,
        passkey: status.hasPasskey ? 'added' : 'skipped',
      };
    },
  };
  return store;
}

export type AuthenticationFlowStore = ReturnType<
  typeof createAuthenticationFlowStore
>;
