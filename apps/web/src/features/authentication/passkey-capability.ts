/** UI guidance only. Server-verified user verification still decides access. */
export type PasskeyAvailability = 'available' | 'no-platform' | 'unsupported' | 'unknown';

type PasskeyEnvironment = {
  isSecureContext: boolean;
  PublicKeyCredential?: {
    isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean>;
  };
  navigator: { credentials?: { create?: unknown; get?: unknown } };
};

export async function inspectPasskeyAvailability(
  environment: PasskeyEnvironment | undefined = typeof window === 'undefined' ? undefined : window,
): Promise<PasskeyAvailability> {
  if (!environment) return 'unknown';
  const credential = environment.PublicKeyCredential;
  const credentials = environment.navigator.credentials;
  if (!environment.isSecureContext || !credential
    || typeof credentials?.create !== 'function' || typeof credentials?.get !== 'function') return 'unsupported';
  // False describes the built-in authenticator only. A security key or a nearby
  // phone may still work through the browser's native chooser.
  if (typeof credential.isUserVerifyingPlatformAuthenticatorAvailable !== 'function') return 'unknown';
  try {
    return await credential.isUserVerifyingPlatformAuthenticatorAvailable() ? 'available' : 'no-platform';
  } catch { return 'unknown'; }
}
