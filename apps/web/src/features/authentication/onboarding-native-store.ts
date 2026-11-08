import type { OnboardingResult } from './onboarding-context';
import type { NativeAuthenticationClient, NativeAuthenticationResult } from './onboarding-authentication-client';
import { mapNativeAuthenticationError } from './onboarding-authentication-client';
import type { NativeOnboardingMessage, NativeOnboardingScreen, OnboardingStatus } from './onboarding-native-contract';
import { initialOnboardingProgress, type OnboardingProgress, type RegistrationValues } from './onboarding-state';

type AuthenticatedStatus = Extract<OnboardingStatus, { state: 'authenticated' }>;
type RecoveryBatch = Readonly<{ accountId: string; version: string; codes: readonly string[] }>;
export type NativeOnboardingSnapshot = Readonly<{
  status: OnboardingStatus;
  screen: NativeOnboardingScreen;
  loading: boolean;
  unavailable: boolean;
  busy: boolean;
  logoutUnconfirmed: boolean;
  reauthenticating: boolean;
  challengePending: boolean;
  emailHint: string;
  totpURI: string;
  batch: RecoveryBatch | null;
  resendAvailableAt: number;
}>;

export const nativeServerSnapshot: NativeOnboardingSnapshot = Object.freeze({
  status: { state: 'signed-out' } as const, screen: 'registration', loading: true,
  unavailable: false, busy: false, logoutUnconfirmed: false, reauthenticating: false,
  challengePending: false, emailHint: '', totpURI: '', batch: null, resendAvailableAt: 0,
});

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const success: OnboardingResult = { ok: true };
const failed = (message: NativeOnboardingMessage): OnboardingResult => ({ ok: false, message });
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function text(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 512; }
function version(value: unknown): value is string | null { return value === null || (typeof value === 'string' && uuid.test(value)); }

/** Copy only public setup facts. Unexpected response fields (including tokens) are discarded. */
export function parseOnboardingStatus(value: unknown): OnboardingStatus {
  if (!record(value)) throw new Error('Invalid setup status.');
  if (value.state === 'signed-out') return { state: 'signed-out' };
  if (value.state !== 'authenticated' || !record(value.account) || !record(value.session)
    || !text(value.account.id) || !text(value.account.email) || typeof value.account.emailVerified !== 'boolean'
    || !text(value.session.id) || ![null, 'totp', 'passkey', 'recovery-code'].includes(value.session.factorMethod as null)
    || !['absent', 'pending', 'verified'].includes(value.authenticator as string)
    || !version(value.recoveryCodesVersion) || !version(value.recoveryCodesAcknowledgedVersion)
    || typeof value.hasPasskey !== 'boolean' || typeof value.setupComplete !== 'boolean') throw new Error('Invalid setup status.');
  const complete = value.account.emailVerified && value.authenticator === 'verified'
    && value.recoveryCodesVersion !== null && value.recoveryCodesVersion === value.recoveryCodesAcknowledgedVersion;
  if (complete !== value.setupComplete) throw new Error('Inconsistent setup status.');
  return {
    state: 'authenticated',
    account: { id: value.account.id, email: value.account.email, emailVerified: value.account.emailVerified },
    session: { id: value.session.id, factorMethod: value.session.factorMethod as AuthenticatedStatus['session']['factorMethod'] },
    authenticator: value.authenticator as AuthenticatedStatus['authenticator'],
    recoveryCodesVersion: value.recoveryCodesVersion,
    recoveryCodesAcknowledgedVersion: value.recoveryCodesAcknowledgedVersion,
    hasPasskey: value.hasPasskey, setupComplete: value.setupComplete,
  };
}

export function manualAuthenticatorKey(uri: string): string {
  const parsed = new URL(uri);
  const secret = parsed.searchParams.get('secret');
  if (parsed.protocol !== 'otpauth:' || parsed.hostname !== 'totp' || !secret || !/^[A-Z2-7]+=*$/.test(secret)) throw new Error('Invalid authenticator URI.');
  return secret;
}

function generation(value: unknown, needsURI: boolean) {
  if (!record(value) || !version(value.recoveryCodesVersion) || value.recoveryCodesVersion === null
    || !Array.isArray(value.backupCodes) || value.backupCodes.length === 0 || value.backupCodes.length > 100
    || !value.backupCodes.every(code => typeof code === 'string' && code.length > 0 && code.length <= 128)) throw new Error('Unconfirmed recovery batch.');
  const uri = needsURI && typeof value.totpURI === 'string' ? value.totpURI : '';
  if (needsURI) manualAuthenticatorKey(uri);
  return { version: value.recoveryCodesVersion, codes: Object.freeze([...value.backupCodes] as string[]), uri };
}

function nextScreen(status: AuthenticatedStatus): NativeOnboardingScreen {
  if (!status.account.emailVerified) return 'email-verification';
  if (status.authenticator !== 'verified') return 'authenticator-setup';
  if (!status.setupComplete) return 'recovery-codes';
  return 'setup-complete';
}

/** Ephemeral component state. Server rendering creates an empty instance only. */
export function createNativeOnboardingStore(options: {
  client: NativeAuthenticationClient;
  readStatus(): Promise<unknown>;
  acknowledge(version: string): Promise<NativeAuthenticationResult>;
  callbackURL: string;
  initialScreen?: 'registration' | 'sign-in' | 'email-verification' | 'challenge';
}) {
  // Anonymous URLs choose only an entry form. Native challenge verification is
  // still responsible for the signed cookie and current challenge generation.
  let snapshot: NativeOnboardingSnapshot = { ...nativeServerSnapshot,
    screen: options.initialScreen ?? 'registration', challengePending: options.initialScreen === 'challenge' };
  const listeners = new Set<() => void>();
  let revision = 0;
  let readRevision = 0;
  let reauthenticationSessionId: string | null = null;
  function update(patch: Partial<NativeOnboardingSnapshot>) {
    snapshot = Object.freeze({ ...snapshot, ...patch });
    for (const listener of listeners) listener();
  }
  function clearSecrets() { update({ totpURI: '', batch: null }); }
  type EnrollmentRotation = { accountId: string; sessionId: string; batchVersion: string | null };
  function reconcile(status: OnboardingStatus, rotation?: EnrollmentRotation) {
    const previous = snapshot.status;
    const sameAccount = status.state === 'authenticated' && previous.state === 'authenticated'
      && status.account.id === previous.account.id;
    const sameSession = sameAccount && previous.state === 'authenticated' && status.state === 'authenticated'
      && previous.session.id === status.session.id;
    // Only our own pending-enrollment verification may carry the visible batch
    // through native rotation. An unrelated same-user sign-in clears it.
    const expectedRotation = rotation && previous.state === 'authenticated' && status.state === 'authenticated'
      && previous.authenticator === 'pending' && previous.account.id === rotation.accountId
      && previous.session.id === rotation.sessionId && status.account.id === rotation.accountId
      && status.authenticator === 'verified' && status.session.factorMethod === 'totp'
      && status.recoveryCodesVersion === rotation.batchVersion;
    const keepsSecrets = sameSession || expectedRotation;
    const batch = keepsSecrets && status.state === 'authenticated' && snapshot.batch?.accountId === status.account.id
      && snapshot.batch.version === status.recoveryCodesVersion
      && status.recoveryCodesAcknowledgedVersion !== status.recoveryCodesVersion ? snapshot.batch : null;
    update({ status, batch, loading: false, unavailable: false,
      totpURI: sameSession && status.state === 'authenticated' && status.authenticator === 'pending'
        && previous.state === 'authenticated' && previous.recoveryCodesVersion === status.recoveryCodesVersion ? snapshot.totpURI : '',
      emailHint: status.state === 'authenticated' ? status.account.email : snapshot.emailHint,
      challengePending: status.state === 'authenticated' ? false : snapshot.challengePending,
    });
  }
  async function readCurrent(epoch = revision, rotation?: EnrollmentRotation): Promise<OnboardingStatus | undefined> {
    const ticket = ++readRevision;
    try {
      const status = parseOnboardingStatus(await options.readStatus());
      if (epoch !== revision || ticket !== readRevision) return undefined;
      reconcile(status, rotation);
      return status;
    } catch {
      if (epoch === revision && ticket === readRevision) {
        clearSecrets(); update({ loading: false, unavailable: true });
      }
      return undefined;
    }
  }
  function currentAccount(): AuthenticatedStatus | undefined {
    return !snapshot.unavailable && snapshot.status.state === 'authenticated' ? snapshot.status : undefined;
  }
  function nativeFailure(result: NativeAuthenticationResult, operation?: Parameters<typeof mapNativeAuthenticationError>[1]) {
    if (result.retryAfterSeconds !== undefined) update({ resendAvailableAt: Date.now() + result.retryAfterSeconds * 1000 });
    return failed(mapNativeAuthenticationError(result, operation));
  }
  async function awaitCurrent<Result>(epoch: number, operation: Promise<Result>): Promise<Result> {
    const result = await operation;
    // Invalidation cannot undo an issued HTTP write. It must prevent its late
    // response from changing a discarded flow or a newly mounted flow's state.
    if (epoch !== revision) throw new Error('Discarded onboarding operation.');
    return result;
  }
  async function exclusively(work: (epoch: number) => Promise<OnboardingResult>, operation: { logoutRetry?: boolean; reauthentication?: boolean } = {}): Promise<OnboardingResult> {
    if (snapshot.logoutUnconfirmed && !operation.logoutRetry) return failed('native.logoutUnconfirmed');
    if (snapshot.reauthenticating && !operation.reauthentication) return failed('native.signInRequired');
    if (snapshot.busy) return failed('native.requestError');
    const epoch = ++revision; readRevision++;
    update({ busy: true });
    try { return await work(epoch); }
    catch { if (epoch === revision) clearSecrets(); return failed('native.requestUnconfirmed'); }
    finally { if (epoch === revision) update({ busy: false }); }
  }
  function routeToCurrent() {
    const status = snapshot.status;
    if (status.state === 'authenticated') update({ screen: nextScreen(status) });
    else update({ screen: snapshot.challengePending ? 'challenge' : 'sign-in' });
  }
  function sameUser(status: OnboardingStatus | undefined, id: string): status is AuthenticatedStatus {
    return status?.state === 'authenticated' && status.account.id === id;
  }
  async function confirmedSignIn(epoch: number, result: NativeAuthenticationResult, factor?: 'totp' | 'passkey' | 'recovery-code') {
    if (result.error) return nativeFailure(result, factor === 'passkey' ? 'passkey' : factor ? 'challenge' : 'credentials');
    const status = await awaitCurrent(epoch, readCurrent(epoch));
    if (status?.state !== 'authenticated' || (factor && status.session.factorMethod !== factor)) return failed('native.requestUnconfirmed');
    if (snapshot.reauthenticating && reauthenticationSessionId === status.session.id) return failed('native.requestUnconfirmed');
    reauthenticationSessionId = null;
    update({ reauthenticating: false });
    routeToCurrent(); return success;
  }
  const store = {
    getSnapshot: () => snapshot,
    invalidate() {
      revision++; readRevision++;
      reauthenticationSessionId = null;
      const screen = snapshot.screen === 'registration' ? 'registration' : options.initialScreen ?? 'sign-in';
      update({ ...nativeServerSnapshot, screen, challengePending: screen === 'challenge' });
    },
    startReauthentication() {
      if (snapshot.logoutUnconfirmed) return;
      if (!snapshot.reauthenticating) reauthenticationSessionId = snapshot.status.state === 'authenticated' ? snapshot.status.session.id : null;
      revision++; readRevision++;
      // This is a screen intent, not logout or permission. The old cookie/group
      // remains subject to server policy while a new native sign-in is completed.
      update({ totpURI: '', batch: null, busy: false, loading: false, unavailable: false,
        reauthenticating: true, challengePending: false, screen: 'sign-in' });
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async refresh(): Promise<OnboardingResult> {
      if (snapshot.logoutUnconfirmed) return failed('native.logoutUnconfirmed');
      if (snapshot.busy) return failed('native.requestError');
      const previous = snapshot.status;
      const status = await readCurrent();
      if (!status) return failed('native.unavailable');
      if (previous.state === 'authenticated' && status.state === 'signed-out') {
        update({ challengePending: false, emailHint: '', screen: 'sign-in' });
      } else if (status.state === 'authenticated' && !snapshot.reauthenticating) {
        const expected = nextScreen(status);
        if (!(status.setupComplete && ['passkey-setup', 'setup-complete'].includes(snapshot.screen))) update({ screen: expected });
      }
      return success;
    },
    navigate(screen: NativeOnboardingScreen) {
      if (snapshot.busy || snapshot.logoutUnconfirmed || snapshot.unavailable) return;
      const status = snapshot.status;
      if (snapshot.reauthenticating) {
        if (screen === 'sign-in' || (screen === 'challenge' && snapshot.challengePending)) update({ screen });
        return;
      }
      if (status.state === 'signed-out') {
        if (screen === 'registration' || screen === 'sign-in' || (screen === 'email-verification' && snapshot.emailHint)
          || (screen === 'challenge' && snapshot.challengePending)) update({ screen });
      } else if ((screen === 'passkey-setup' || screen === 'setup-complete') && status.setupComplete) update({ screen });
      else if (screen === nextScreen(status)) update({ screen });
    },
    register(values: RegistrationValues, pageLanguage?: string) {
      return exclusively(async epoch => {
        const result = await awaitCurrent(epoch, options.client.signUp({ name: values.name.trim(), email: values.email.trim(), password: values.password, callbackURL: options.callbackURL }, pageLanguage));
        if (result.error) return nativeFailure(result);
        clearSecrets(); update({ status: { state: 'signed-out' }, challengePending: false, emailHint: values.email.trim(), screen: 'email-verification', loading: false });
        return success;
      });
    },
    resendEmail(pageLanguage?: string) {
      return exclusively(async epoch => {
        if (!snapshot.emailHint) return failed('native.signInRequired');
        const result = await awaitCurrent(epoch, options.client.resendVerification({ email: snapshot.emailHint, callbackURL: options.callbackURL }, pageLanguage));
        if (result.error) return nativeFailure(result);
        update({ resendAvailableAt: Date.now() + 30_000 }); return success;
      });
    },
    signIn(email: string, password: string) {
      return exclusively(async epoch => {
        clearSecrets(); update({ emailHint: email.trim(), challengePending: false });
        const result = await awaitCurrent(epoch, options.client.signIn({ email: email.trim(), password }));
        if (result.error) {
          // A fresh visit may have lost the email hint from registration. A
          // native unverified-email rejection restores only the explicit resend
          // screen; it neither sends mail nor establishes a session. An existing
          // account's reauthentication must remain on its sign-in boundary.
          if (result.error.code === 'EMAIL_NOT_VERIFIED' && snapshot.status.state === 'signed-out'
            && !snapshot.reauthenticating) update({ screen: 'email-verification' });
          return nativeFailure(result, 'credentials');
        }
        if (record(result.data) && result.data.twoFactorRedirect === true) {
          update({ status: { state: 'signed-out' }, loading: false, challengePending: true, screen: 'challenge' });
          return success;
        }
        return confirmedSignIn(epoch, result);
      }, { reauthentication: true });
    },
    verifyChallenge(code: string, method: 'totp' | 'recovery-code') {
      return exclusively(async epoch => {
        if (snapshot.screen === 'challenge' && !snapshot.challengePending) return failed('native.signInAttemptUnavailable');
        const result = await awaitCurrent(epoch, method === 'totp' ? options.client.verifyTotp(code) : options.client.verifyRecoveryCode(code));
        if (result.error) {
          const rejection = nativeFailure(result, 'challenge');
          if (!rejection.ok && ['native.challengeEnded', 'native.signInAttemptUnavailable', 'native.codeExpired'].includes(rejection.message)) {
            // Keep this panel mounted so its local error displays the restart
            // guidance. Its existing Back to sign-in action performs navigation.
            update({ challengePending: false });
          } else if (result.error.code === 'UNAUTHORIZED') {
            update({ challengePending: false, screen: 'sign-in' });
          }
          return rejection;
        }
        return confirmedSignIn(epoch, result, method);
      }, { reauthentication: true });
    },
    signInWithPasskey() {
      return exclusively(async epoch => {
        clearSecrets(); const result = await awaitCurrent(epoch, options.client.signInWithPasskey());
        if (result.error) return nativeFailure(result, 'passkey');
        return confirmedSignIn(epoch, result, 'passkey');
      }, { reauthentication: true });
    },
    initializeAuthenticator(password: string) {
      return exclusively(async epoch => {
        const before = await awaitCurrent(epoch, readCurrent(epoch));
        if (before?.state !== 'authenticated') return failed('native.signInRequired');
        if (!password) return failed('native.passwordRequired');
        if (before.authenticator === 'verified') return failed('native.setupChanged');
        const restoring = before.authenticator === 'pending';
        const result = await awaitCurrent(epoch, restoring ? options.client.restoreAuthenticator(password) : options.client.enableAuthenticator(password));
        if (result.error) {
          if (!restoring && (!result.error.status || result.error.status >= 500)) {
            clearSecrets(); await readCurrent(epoch); return failed('native.requestUnconfirmed');
          }
          return nativeFailure(result, 'password');
        }
        const after = await awaitCurrent(epoch, readCurrent(epoch));
        if (!sameUser(after, before.account.id) || after.authenticator !== 'pending') { clearSecrets(); return failed('native.setupChanged'); }
        if (restoring) {
          if (after.recoveryCodesVersion !== before.recoveryCodesVersion || !record(result.data) || typeof result.data.totpURI !== 'string') { clearSecrets(); return failed('native.setupChanged'); }
          manualAuthenticatorKey(result.data.totpURI);
          update({ totpURI: result.data.totpURI });
        } else {
          const batch = generation(result.data, true);
          if (after.recoveryCodesVersion !== batch.version) { clearSecrets(); return failed('native.setupChanged'); }
          update({ totpURI: batch.uri, batch: { accountId: after.account.id, version: batch.version, codes: batch.codes } });
        }
        return success;
      });
    },
    verifyAuthenticator(code: string) {
      return exclusively(async epoch => {
        const before = currentAccount();
        if (!before) return failed('native.signInRequired');
        if (before.authenticator !== 'pending') return failed('native.setupChanged');
        const rotation = { accountId: before.account.id, sessionId: before.session.id, batchVersion: before.recoveryCodesVersion };
        const result = await awaitCurrent(epoch, options.client.verifyTotp(code));
        if (result.error && result.error.status && result.error.status < 500) return nativeFailure(result, 'code');
        const after = await awaitCurrent(epoch, readCurrent(epoch, rotation));
        if (!sameUser(after, before.account.id) || after.authenticator !== 'verified' || after.session.factorMethod !== 'totp') return failed('native.requestUnconfirmed');
        if (result.error && after.session.id === before.session.id) return failed('native.requestUnconfirmed');
        update({ totpURI: '', screen: after.setupComplete ? 'setup-complete' : 'recovery-codes' }); return success;
      });
    },
    regenerateRecoveryCodes(password?: string) {
      return exclusively(async epoch => {
        const before = currentAccount();
        if (!before) return failed('native.signInRequired');
        if (!password) return failed('native.passwordRequired');
        if (before.authenticator !== 'verified') return failed('native.setupChanged');
        const result = await awaitCurrent(epoch, options.client.regenerateRecoveryCodes(password));
        if (result.error) {
          if (!result.error.status || result.error.status >= 500) { clearSecrets(); await readCurrent(epoch); return failed('native.requestUnconfirmed'); }
          return nativeFailure(result, 'password');
        }
        const after = await awaitCurrent(epoch, readCurrent(epoch));
        const batch = generation(result.data, false);
        if (!sameUser(after, before.account.id) || after.recoveryCodesVersion !== batch.version) { clearSecrets(); return failed('native.setupChanged'); }
        update({ batch: { accountId: after.account.id, version: batch.version, codes: batch.codes } });
        return success;
      });
    },
    acknowledgeRecoveryCodes(batchVersion: string) {
      return exclusively(async epoch => {
        const before = currentAccount(), batch = snapshot.batch;
        if (!before) return failed('native.signInRequired');
        if (before.authenticator !== 'verified' || !batch || batch.accountId !== before.account.id || batch.version !== batchVersion || before.recoveryCodesVersion !== batchVersion) return failed('native.setupChanged');
        const result = await awaitCurrent(epoch, options.acknowledge(batchVersion));
        const after = await awaitCurrent(epoch, readCurrent(epoch));
        if (sameUser(after, before.account.id) && after.setupComplete && after.recoveryCodesAcknowledgedVersion === batchVersion) return success;
        if (result.error) return nativeFailure(result);
        return failed('native.requestUnconfirmed');
      });
    },
    addPasskey(name: string) {
      return exclusively(async epoch => {
        const before = currentAccount();
        if (!before || !before.setupComplete) return failed('native.signInRequired');
        const result = await awaitCurrent(epoch, options.client.addPasskey(name));
        const after = await awaitCurrent(epoch, readCurrent(epoch));
        if (result.error) return nativeFailure(result, 'passkey');
        if (!record(result.data) || !text(result.data.id) || result.data.userId !== before.account.id) return failed('native.requestUnconfirmed');
        if (sameUser(after, before.account.id) && after.hasPasskey) return success;
        return failed('native.requestUnconfirmed');
      });
    },
    logout() {
      return exclusively(async epoch => {
        clearSecrets(); update({ logoutUnconfirmed: true });
        let result: NativeAuthenticationResult;
        try { result = await awaitCurrent(epoch, options.client.signOut()); }
        catch { return failed('native.logoutUnconfirmed'); }
        if (result.error || !record(result.data) || result.data.success !== true) return failed('native.logoutUnconfirmed');
        update({ ...nativeServerSnapshot, loading: false, screen: 'sign-in', busy: true });
        return success;
      }, { logoutRetry: true, reauthentication: true });
    },
    progress(): OnboardingProgress {
      const status = snapshot.status;
      if (status.state === 'signed-out') return { ...initialOnboardingProgress(), registered: Boolean(snapshot.emailHint), email: snapshot.emailHint };
      return { email: status.account.email, registered: true, emailVerified: status.account.emailVerified,
        authenticatorVerified: status.authenticator === 'verified', recoveryVersion: snapshot.batch?.version ?? status.recoveryCodesVersion ?? '',
        acknowledgedVersion: status.recoveryCodesAcknowledgedVersion, passkey: status.hasPasskey ? 'added' : 'skipped' };
    },
  };
  return store;
}

export type NativeOnboardingStore = ReturnType<typeof createNativeOnboardingStore>;
