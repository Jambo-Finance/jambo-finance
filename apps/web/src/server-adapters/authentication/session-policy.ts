// Cookie lifetime follows Better Auth's expiresIn. Reference retention is a
// separate cleanup policy and never grants another period of access.
export const sessionLifetimeSeconds = 8 * 60 * 60;
export const sessionReferenceRetryWindowSeconds = 5 * 60;
