import type { PasskeyEnrollmentViewer } from './passkey-enrollment-contract';

/** Reuses the existing displayed-account/session assertion; it never grants access. */
export type PasskeyManagementViewer = PasskeyEnrollmentViewer;

export const maximumPasskeyNameLength = 80;
export const passkeyPageSize = 25;
export const passkeyRemovalSignalHeader = 'x-jambo-finance-passkey-signal';
export const passkeyRemovalSignalRequest = 'unknown-credential';

export function isPasskeyId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(value);
}

export function isWebAuthnCredentialId(value: unknown): value is string {
  return typeof value === 'string' && value.length % 4 !== 1 && /^[A-Za-z0-9_-]{2,4096}$/.test(value);
}

export type SavedPasskey = Readonly<{
  id: string;
  name: string | null;
  createdAt: string | null;
}>;

/** List only information displayed in Account Security. */
export type PasskeyPage = Readonly<{
  viewer: PasskeyManagementViewer;
  passkeys: readonly SavedPasskey[];
  nextCursor: string | null;
}>;

export type PasskeyRemovalSignal = Readonly<{ rpId: string; credentialId: string }>;

export type PasskeyMutationReceipt = Readonly<{
  viewer: PasskeyManagementViewer;
  passkeyId: string;
  operation: 'rename' | 'remove';
  confirmed: true;
  credentialSignal?: PasskeyRemovalSignal;
}>;
