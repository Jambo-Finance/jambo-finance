import 'server-only';

import { APIError } from 'better-auth/api';

// Temporary server-owned registration policy. These email addresses permit
// signup only; they do not assign founder, staff or application capabilities.
// Replace this policy deliberately when registration is opened more widely.
const developmentSignupEmails = new Set([
  'codex+founder1@placeq.com',
  'codex+founder2@placeq.com',
  'codex+user@placeq.com',
  'codex+user1@placeq.com',
  'codex+user2@placeq.com',
  'codex+user3@placeq.com',
  'codex+staff@placeq.com',
]);

export function requireDevelopmentSignupEmail(path: string, body: unknown): void {
  if (path !== '/sign-up/email') return;

  const email = body !== null && typeof body === 'object' && !Array.isArray(body)
    && 'email' in body ? body.email : undefined;

  // Better Auth lowercases email but neither trims it nor removes plus
  // aliases. Exact membership therefore has the same normalization boundary.
  if (typeof email === 'string' && developmentSignupEmails.has(email.toLowerCase())) return;

  throw new APIError('FORBIDDEN', {
    code: 'DEVELOPMENT_SIGNUP_RESTRICTED',
    message: 'Registration is temporarily limited to approved test accounts.',
  });
}
