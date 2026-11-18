import 'server-only';

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { APIError } from 'better-auth/api';
import { and, eq } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { generalSupportGuestAccess, generalSupportGuestChallenge } from '../../database/general-support-access';
import { generalSupportTicket } from '../../database/general-support';
import type { GuestBinding, GuestErrorCode, GuestStatus } from '../../features/general-support/guest-contracts';
import type { getDatabase } from '../database';
import type { GuestTicketBinding, GuestTicketProofProvider, SupportTransaction } from './contracts';

export const guestPolicy = Object.freeze({ codeSeconds: 600, wrongAttempts: 5, resendSeconds: 60, accessSeconds: 1800,
  budgetWindowSeconds: 600, challengeEmailBudget: 3, challengeClientBudget: 20, challengeGlobalBudget: 200,
  verifyEmailBudget: 30, verifyClientBudget: 60, verifyGlobalBudget: 2000 });
export type GuestDatabase = ReturnType<typeof getDatabase>;
export type GuestAccess = typeof generalSupportGuestAccess.$inferSelect;

export function guestFailure(code: GuestErrorCode, status: 'BAD_REQUEST' | 'FORBIDDEN' | 'CONFLICT' | 'TOO_MANY_REQUESTS' | 'SERVICE_UNAVAILABLE' = 'FORBIDDEN'): never {
  throw new APIError(status, { code });
}
export function guestObject(value: unknown, keys: readonly string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) guestFailure('GENERAL_GUEST_INVALID_INPUT', 'BAD_REQUEST');
  return value as Record<string, unknown>;
}
export function guestUuid(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value)) guestFailure('GENERAL_GUEST_INVALID_INPUT', 'BAD_REQUEST');
  return value.toLowerCase();
}
export function guestExpectedBinding(value: unknown): GuestBinding {
  const input = guestObject(value, ['viewerId', 'ticketId', 'revision', 'expiresAt']);
  if (typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision) || input.revision < 1
    || typeof input.expiresAt !== 'string' || !Number.isFinite(Date.parse(input.expiresAt))
    || new Date(input.expiresAt).toISOString() !== input.expiresAt) guestFailure('GENERAL_GUEST_INVALID_INPUT', 'BAD_REQUEST');
  return { viewerId: guestUuid(input.viewerId), ticketId: guestUuid(input.ticketId), revision: input.revision, expiresAt: input.expiresAt };
}
export function proofHmac(key: string, purpose: string, value: string) {
  if (typeof key !== 'string' || key.length < 32) guestFailure('GENERAL_GUEST_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  return createHmac('sha256', key).update(`general-support:${purpose}:`).update(value).digest('hex');
}
export function sameDigest(a: string, b: string) {
  return /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
export const browserDigest = (nonce: string) => createHash('sha256').update(nonce).digest('hex');
export const browserNonce = () => randomBytes(32).toString('base64url');
export function guestCookieName(origin: string) {
  return new URL(origin).protocol === 'https:' ? '__Host-jambo-finance-general-support' : 'jambo-finance-general-support';
}
export function readBrowserNonce(headers: Headers, origin: string) {
  const name = guestCookieName(origin), parts = (headers.get('cookie') ?? '').split(';').map(part => part.trim())
    .filter(part => part.startsWith(`${name}=`));
  if (parts.length > 1) guestFailure('GENERAL_GUEST_BROWSER_REQUIRED');
  const value = parts[0]?.slice(name.length + 1);
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
}
export function guestCookie(origin: string, nonce: string, seconds: number = guestPolicy.accessSeconds) {
  const secure = new URL(origin).protocol === 'https:';
  return `${guestCookieName(origin)}=${nonce}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.max(0, Math.min(guestPolicy.accessSeconds, Math.floor(seconds)))}${secure ? '; Secure' : ''}`;
}
export async function guestNow(transaction: SupportTransaction) {
  const result = await transaction.execute(sql`SELECT clock_timestamp() AS now`);
  const value = result.rows[0]?.now;
  const now = value instanceof Date ? new Date(value.getTime()) : typeof value === 'string' ? new Date(value) : new Date(Number.NaN);
  if (!Number.isFinite(now.getTime())) guestFailure('GENERAL_GUEST_UNAVAILABLE', 'SERVICE_UNAVAILABLE');
  return now;
}
export function requiredGuestStatus(now: Date): GuestStatus {
  return { scope: 'general-support-guest', state: 'required', serverNow: now.toISOString(), binding: null, challenge: null, ticketCreated: false };
}
export function publicGuestBinding(access: GuestAccess): GuestBinding {
  if (!access.expiresAt) guestFailure('GENERAL_GUEST_ACCESS_REQUIRED');
  return { viewerId: access.viewerId, ticketId: access.ticketId, revision: access.revision, expiresAt: access.expiresAt.toISOString() };
}
export function assertGuestBinding(access: GuestAccess, expected?: GuestBinding) {
  if (expected && (expected.viewerId !== access.viewerId || expected.ticketId !== access.ticketId
    || expected.revision !== access.revision || expected.expiresAt !== access.expiresAt?.toISOString())) guestFailure('GENERAL_GUEST_CONTEXT_CHANGED', 'CONFLICT');
}
export function hasCurrentGuestProof(access: GuestAccess, now: Date) {
  return access.state === 'verified' && !!access.expiresAt && access.expiresAt > now;
}
export function activeGuestStatus(access: GuestAccess, now: Date, ticketCreated: boolean): GuestStatus {
  return { ...requiredGuestStatus(now), state: 'active', binding: publicGuestBinding(access), ticketCreated };
}
export async function guestStatus(transaction: SupportTransaction, access: GuestAccess, now: Date,
  challengeRequestId?: string): Promise<GuestStatus> {
  if (!challengeRequestId && hasCurrentGuestProof(access, now)) {
    const [ticket] = await transaction.select({ id: generalSupportTicket.id }).from(generalSupportTicket)
      .where(and(eq(generalSupportTicket.id, access.ticketId), eq(generalSupportTicket.requesterGuestId, access.guestId)));
    return activeGuestStatus(access, now, Boolean(ticket));
  }
  if (access.state === 'pending') {
    const [challenge] = await transaction.select().from(generalSupportGuestChallenge).where(and(
      eq(generalSupportGuestChallenge.accessId, access.id), eq(generalSupportGuestChallenge.generation, access.challengeGeneration)));
    if (challenge && (!challengeRequestId || (challenge.requestId === challengeRequestId && !challenge.supersededAt
      && !challenge.consumedAt && challenge.expiresAt > now && challenge.attempts < guestPolicy.wrongAttempts))) {
      return { ...requiredGuestStatus(now), state: 'challenge', challenge: { id: challenge.id,
        expiresAt: challenge.expiresAt.toISOString(), resendAt: new Date(challenge.createdAt.getTime() + guestPolicy.resendSeconds * 1000).toISOString() } };
    }
  }
  return requiredGuestStatus(now);
}

/** Resolution does no locked/default-connection Auth lookup. The service locks
 * its ticket first; this provider then locks/rechecks the exact browser proof on
 * that caller connection and captures the public binding there. */
export function createGuestProofProvider(database: GuestDatabase, origin: string, expected?: GuestBinding) {
  let digest: string | undefined, capture: GuestStatus | undefined;
  async function lockProof(transaction: SupportTransaction, binding: GuestTicketBinding) {
    if (!digest) guestFailure('GENERAL_GUEST_ACCESS_REQUIRED');
    const [access] = await transaction.select().from(generalSupportGuestAccess).where(and(
      eq(generalSupportGuestAccess.id, binding.proofId), eq(generalSupportGuestAccess.browserDigest, digest),
      eq(generalSupportGuestAccess.ticketId, binding.ticketId), eq(generalSupportGuestAccess.guestId, binding.guestId))).for('share');
    if (!access) guestFailure('GENERAL_GUEST_ACCESS_REQUIRED');
    return access;
  }
  async function requireCurrentProof(transaction: SupportTransaction, access: GuestAccess) {
    const now = await guestNow(transaction);
    if (!hasCurrentGuestProof(access, now)) guestFailure('GENERAL_GUEST_ACCESS_REQUIRED');
    assertGuestBinding(access, expected);
    return now;
  }
  const provider: GuestTicketProofProvider = {
    async resolve(headers) {
      const nonce = readBrowserNonce(headers, origin);
      if (!nonce) guestFailure('GENERAL_GUEST_BROWSER_REQUIRED');
      digest = browserDigest(nonce);
      const [access] = await database.select().from(generalSupportGuestAccess).where(and(
        eq(generalSupportGuestAccess.browserDigest, digest), eq(generalSupportGuestAccess.state, 'verified')));
      if (!access) guestFailure('GENERAL_GUEST_ACCESS_REQUIRED');
      assertGuestBinding(access, expected);
      return Object.freeze({ ticketId: access.ticketId, guestId: access.guestId, proofId: access.id });
    },
    async recheck(transaction, binding) {
      const access = await lockProof(transaction, binding);
      const now = await requireCurrentProof(transaction, access);
      capture = await guestStatus(transaction, access, now);
      return { email: access.email };
    },
    async lockExistingTicket(transaction, binding, ticket) {
      if (ticket.id !== binding.ticketId || ticket.requesterGuestId !== binding.guestId) guestFailure('GENERAL_GUEST_ACCESS_REQUIRED');
      const access = await lockProof(transaction, binding);
      // The ticket and exact proof stay locked, so only time can change during
      // this operation. Read it after waits and again at the response boundary.
      return { email: access.email, async assertCurrent() {
        const now = await requireCurrentProof(transaction, access);
        capture = activeGuestStatus(access, now, true);
      } };
    },
  };
  return { provider, status() { if (!capture) guestFailure('GENERAL_GUEST_UNAVAILABLE', 'SERVICE_UNAVAILABLE'); return capture; } };
}
