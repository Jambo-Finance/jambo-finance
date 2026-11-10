/** An assertion of the account/session the form displayed, never authority. */
export type PasskeyEnrollmentViewer = Readonly<{ userId: string; sessionId: string }>;

export const passkeyEnrollmentHeaders = {
  userId: 'x-jambo-finance-enrollment-user',
  sessionId: 'x-jambo-finance-enrollment-session',
} as const;
