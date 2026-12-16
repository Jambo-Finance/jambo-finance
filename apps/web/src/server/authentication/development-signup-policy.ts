import 'server-only';

import { APIError } from 'better-auth/api';
import { getLocalAuthenticationOrigin } from '../../configuration/authentication-access';
import { readCustomerRegistrationPolicy } from '../../configuration/customer-release';

// Temporary server-owned registration policy. These email addresses permit
// signup only; they do not assign founder, staff or application capabilities.
// The separate customer release uses native email and password registration.
const developmentSignupEmails = new Set([
  'codex+founder1@placeq.com',
  'codex+founder2@placeq.com',
  'codex+user@placeq.com',
  'codex+user1@placeq.com',
  'codex+user2@placeq.com',
  'codex+user3@placeq.com',
  'codex+staff@placeq.com',
]);
const localStaffRehearsalSignupEmail = 'codex+staff1@placeq.com';

export function requireDevelopmentSignupEmail(path: string, body: unknown): void {
  if (path !== '/sign-up/email') return;
  const registration = readCustomerRegistrationPolicy();
  if (registration.state === 'open') return;
  if (registration.state === 'blocked') throw new APIError('SERVICE_UNAVAILABLE', {
    code: registration.code,
    message: 'Registration is temporarily unavailable.',
  });

  const email = body !== null && typeof body === 'object' && !Array.isArray(body)
    && 'email' in body ? body.email : undefined;

  // Better Auth lowercases email but neither trims it nor removes plus
  // aliases. Exact membership therefore has the same normalization boundary.
  const normalizedEmail = typeof email === 'string' ? email.toLowerCase() : undefined;
  if (normalizedEmail && (developmentSignupEmails.has(normalizedEmail)
    || (normalizedEmail === localStaffRehearsalSignupEmail && getLocalAuthenticationOrigin()))) return;

  throw new APIError('FORBIDDEN', {
    code: 'DEVELOPMENT_SIGNUP_RESTRICTED',
    message: 'Registration is temporarily limited to approved test accounts.',
  });
}
