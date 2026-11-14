import type { AccountSetupStatus } from './contracts';

export type ReauthenticationResult = 'resumed' | 'account-changed' | 'dashboard' | 'unavailable' | 'forbidden' | 'ignored';
export type ReauthenticationBinding = Readonly<{ userId: string; signInId: string; sessionId?: string }>;

export function hasRecoveryCodeSession(status: AccountSetupStatus | undefined): boolean {
  return status?.state === 'authenticated' && status.session.factorMethod === 'recovery-code';
}

/** Presentation evidence from the maintained sign-in flow; resource reads still
 * recheck the native cookie, factor, sign-in group and current permissions. */
export function reauthenticationProof(status: AccountSetupStatus): Readonly<{ userId: string; sessionId: string }> | null {
  return status.state === 'authenticated' && status.setupComplete
    && (status.session.factorMethod === 'totp' || status.session.factorMethod === 'passkey')
    ? { userId: status.account.id, sessionId: status.session.id } : null;
}
