import type { PasskeyEnrollmentViewer } from './passkey-enrollment-contract';

/** Reuses the existing displayed-account/session assertion; it never grants access. */
export type PasskeyManagementViewer = PasskeyEnrollmentViewer;

export const maximumPasskeyNameLength = 80;
export const passkeyPageSize = 25;

export function isPasskeyId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(value);
}

export type SavedPasskey = Readonly<{
  id: string;
  name: string | null;
  createdAt: string | null;
}>;

/** No credential IDs, public keys, counters or authenticator fingerprints leave this facade. */
export type PasskeyPage = Readonly<{
  viewer: PasskeyManagementViewer;
  passkeys: readonly SavedPasskey[];
  nextCursor: string | null;
}>;

export type PasskeyMutationReceipt = Readonly<{
  viewer: PasskeyManagementViewer;
  passkeyId: string;
  operation: 'rename' | 'remove';
  confirmed: true;
}>;
