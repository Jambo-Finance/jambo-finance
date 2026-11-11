export const authenticatorReplacementPath = '/replace-authenticator';
export const authenticatorReplacementApi = '/api/auth/authenticator-replacement';

export type AuthenticatorReplacementViewer = Readonly<{ userId: string; sessionId: string }>;
export type AuthenticatorReplacementAttempt = Readonly<{ attemptId: string; totpURI: string; expiresAt: string }>;
