import { mapNativeAuthenticationError, type AuthenticationClient } from './authentication-client';
import type { AuthenticationMessage } from './contracts';
import type { PasskeyEnrollmentViewer } from './passkey-enrollment-contract';

export type { PasskeyEnrollmentViewer } from './passkey-enrollment-contract';
export type PasskeyEnrollmentOutcome =
  | { state: 'added' | 'discarded' }
  | { state: 'notice' | 'error' | 'reauthenticate'; message: AuthenticationMessage };

/** Native credentials stay owned by Better Auth; this selects safe UI outcomes. */
export async function enrollAccountPasskey(options: {
  client: Pick<AuthenticationClient, 'addPasskey'>;
  name: string;
  expectedViewer: PasskeyEnrollmentViewer;
  isCurrent(): boolean;
  /** Re-read own-account facts and confirm the same expected user AND session. */
  onEnrolled(): Promise<boolean>;
}): Promise<PasskeyEnrollmentOutcome> {
  if (!options.isCurrent()) return { state: 'discarded' };
  try {
    const result = await options.client.addPasskey(options.name, {
      userId: options.expectedViewer.userId,
      sessionId: options.expectedViewer.sessionId,
    });
    if (!options.isCurrent()) return { state: 'discarded' };
    if (result.error) {
      if (result.error.status === 401 || ['FRESH_SIGN_IN_REQUIRED', 'SESSION_NOT_FRESH'].includes(result.error.code)) {
        return { state: 'reauthenticate', message: 'native.signInRequired' };
      }
      const message = mapNativeAuthenticationError(result, 'passkey');
      return { state: ['native.passkeyCancelled', 'native.passkeyUnavailable'].includes(message) ? 'notice' : 'error', message };
    }
    const receipt = result.data;
    if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt)
      || !('id' in receipt) || typeof receipt.id !== 'string' || receipt.id.length === 0 || receipt.id.length > 512
      || !('userId' in receipt) || receipt.userId !== options.expectedViewer.userId) {
      return { state: 'error', message: 'native.requestUnconfirmed' };
    }
    // A previous hasPasskey=true is insufficient: only this native saved-key
    // receipt reaches the authoritative host reload. It must recheck identity.
    const confirmed = await options.onEnrolled();
    if (!options.isCurrent()) return { state: 'discarded' };
    return confirmed ? { state: 'added' } : { state: 'error', message: 'native.requestUnconfirmed' };
  } catch {
    return options.isCurrent() ? { state: 'error', message: 'native.requestUnconfirmed' } : { state: 'discarded' };
  }
}
