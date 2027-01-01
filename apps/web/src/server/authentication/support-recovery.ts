import 'server-only';

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { APIError } from 'better-auth/api';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { and, eq, inArray, like, notLike, or, sql } from 'drizzle-orm';
import { account, passkey, session, twoFactor, user, verification } from '../../database/authentication';
import { authenticatorOptions } from './options';
import { getAuthentication } from './server';
import type { AuthenticationTransaction } from './transaction-scope';

type RecoveryAccount = {
  userId: string;
  email: string;
  registerDeadline: (expiresAt: Date) => void;
};
type Binding = RecoveryAccount & {
  ticketId: string;
  guestProofId: string;
  revision: number;
  founderId: string;
  founderRevision: number;
  membershipRevision: number;
  assertAccess: () => Promise<void>;
};
type SelfBinding = RecoveryAccount & {
  sessionId: string;
  signInId: string;
  challengeId: string;
  expiresAt: Date;
  assertAccess: (sessionsRevoked?: boolean) => Promise<void>;
};
type SetupCommand = { action: 'begin'; password: string }
  | { action: 'confirm'; attemptId: string; code: string };
type Command = { action: 'approve' | 'status' } | SetupCommand;
type Result = { state: 'approved' | 'waiting' | 'expired' | 'incorrect' | 'completed' }
  | { state: 'setup'; attemptId: string; totpURI: string; expiresAt: string };
type Approval = ({ ticketId: string; revision: number } | { challengeId: string }) & {
  binding: string;
  expiresAt: string;
  failures: number;
  starts: number;
  setup?: { attemptId: string; seed: string };
};

const lifetimeMs = 10 * 60_000;
const attemptLimit = 5;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function changed(): never {
  throw new APIError('CONFLICT', { code: 'SUPPORT_RECOVERY_CHANGED' });
}

async function invalidateOldAccess(transaction: AuthenticationTransaction, userId: string) {
  await transaction.delete(session).where(eq(session.userId, userId));
  // Native challenges reference the account. Their counters reference only
  // the challenge ID. Leave unrelated verification rows and sign-in history.
  const removed = await transaction.delete(verification).where(or(
    eq(verification.identifier, `authenticator-replacement:${userId}`),
    eq(verification.identifier, `support-recovery:${userId}`),
    eq(verification.identifier, `self-recovery:${userId}`),
    and(eq(verification.value, userId), or(
      and(like(verification.identifier, '2fa-%'), notLike(verification.identifier, '2fa-attempts-%')),
      like(verification.identifier, 'trust-device-%'),
      like(verification.identifier, 'reset-password:%'),
    )),
  )).returning({ identifier: verification.identifier });
  const counters = removed.filter(row => row.identifier.startsWith('2fa-'))
    .map(row => `2fa-attempts-${row.identifier}`);
  if (counters.length) await transaction.delete(verification).where(inArray(verification.identifier, counters));
  const [remaining] = await transaction.select({ id: session.id }).from(session).where(eq(session.userId, userId)).limit(1);
  if (remaining) changed();
}

/** Support owns the selected development ticket, ordered user locks, current
 * founder and guest proof checks, and atomic receipts. This never signs in.
 * Incorrect answers must commit so retries cannot reset the attempt budget. */
export async function runSupportRecovery(
  transaction: AuthenticationTransaction,
  bound: Binding,
  command: Command,
): Promise<Result> {
  if (process.env.NODE_ENV !== 'development' || !bound.userId || !bound.email || !bound.ticketId
    || !bound.guestProofId || !bound.founderId || bound.founderId === bound.userId
    || ![bound.revision, bound.founderRevision, bound.membershipRevision].every(n => Number.isSafeInteger(n) && n > 0)) changed();
  return replaceAuthenticator(transaction, { ...bound, kind: 'support' }, command);
}

/** Caller binds a fresh password challenge or restricted recovery-code
 * session under the account lock to its own verified email challenge. It
 * must commit incorrect answers and check the original deadline at exit. */
export async function runSelfRecovery(
  transaction: AuthenticationTransaction,
  bound: SelfBinding,
  command: SetupCommand,
): Promise<Result> {
  if (!bound.userId || !bound.email || !bound.sessionId || !bound.signInId || !bound.challengeId
    || !(bound.expiresAt instanceof Date) || !Number.isFinite(bound.expiresAt.getTime())
    || (command.action !== 'begin' && command.action !== 'confirm')) changed();
  return replaceAuthenticator(transaction, { ...bound, kind: 'self' }, command);
}

async function replaceAuthenticator(
  transaction: AuthenticationTransaction,
  bound: (Binding & { kind: 'support' }) | (SelfBinding & { kind: 'self' }),
  command: Command,
): Promise<Result> {
  const self = bound.kind === 'self';
  await bound.assertAccess();
  const [current, extra] = await transaction.select({
    email: user.email, verified: user.emailVerified, enabled: user.twoFactorEnabled,
    version: user.authenticatorVersion, batch: user.recoveryCodesVersion,
    credentialId: account.id, hash: account.password, factorId: twoFactor.id, active: twoFactor.verified,
    hasPasskey: sql<boolean>`EXISTS (SELECT 1 FROM ${passkey} WHERE ${passkey.userId} = ${user.id})`,
    unlocked: sql<boolean>`${twoFactor.lockedUntil} IS NULL OR ${twoFactor.lockedUntil} <= clock_timestamp()`,
    now: sql<Date>`clock_timestamp()`.mapWith(verification.expiresAt),
    credentialOwner: account.accountId,
  }).from(user).innerJoin(account, and(eq(account.userId, user.id), eq(account.providerId, 'credential')))
    .innerJoin(twoFactor, eq(twoFactor.userId, user.id))
    .where(eq(user.id, bound.userId)).limit(2).for('no key update', { of: twoFactor });
  if (!current || extra || current.credentialOwner !== bound.userId
    || !current.verified || current.email !== bound.email || (!self && current.hasPasskey !== false)
    || (self && bound.expiresAt <= current.now)
    || !current.enabled || !current.active || !current.unlocked || !current.hash
    || !current.version || !uuid.test(current.version) || !current.batch || !uuid.test(current.batch)) {
    if (command.action === 'approve') changed();
    return { state: 'expired' };
  }
  const version = current.version;
  const identifier = `${bound.kind}-recovery:${bound.userId}`;
  const evidence = self
    ? [bound.sessionId, bound.signInId, bound.challengeId, bound.expiresAt.toISOString()]
    : [bound.ticketId, bound.guestProofId, bound.revision, bound.founderId, bound.founderRevision, bound.membershipRevision];
  const binding = createHash('sha256').update(JSON.stringify([
    identifier, current.email, current.credentialId, current.hash, current.factorId, version, current.batch, ...evidence,
  ])).digest('hex');
  const [row, duplicate] = await transaction.select().from(verification)
    .where(eq(verification.identifier, identifier)).limit(2);
  if (duplicate) changed();
  const auth = await getAuthentication().$context;
  const key = auth.secretConfig;
  let pending: Approval | undefined = row
    ? JSON.parse(await symmetricDecrypt({ key, data: row.value })) : undefined;
  if (row && (!pending || typeof pending.binding !== 'string'
    || (self ? !('challengeId' in pending) || !pending.challengeId
      : !('ticketId' in pending) || !pending.ticketId || !Number.isSafeInteger(pending.revision))
    || pending.expiresAt !== row.expiresAt.toISOString()
    || ![pending.failures, pending.starts].every(n => Number.isSafeInteger(n) && n >= 0 && n <= attemptLimit)
    || (pending.setup && (!uuid.test(pending.setup.attemptId) || !/^[A-Z2-7]{32}$/.test(pending.setup.seed))))) changed();

  async function consume() {
    if (!row) changed();
    const [consumed] = await transaction.delete(verification).where(and(
      eq(verification.id, row.id), eq(verification.identifier, identifier), eq(verification.value, row.value),
    )).returning({ id: verification.id });
    if (!consumed) changed();
  }
  async function store(value: Approval) {
    // The restricted runtime can insert and delete verification rows only.
    if (row) await consume();
    const encrypted = await symmetricEncrypt({ key, data: JSON.stringify(value) });
    const [saved] = await transaction.insert(verification).values({
      id: randomUUID(), identifier, value: encrypted, authenticatorVersion: version, expiresAt: new Date(value.expiresAt),
    }).returning({ id: verification.id });
    if (!saved) changed();
  }
  async function finish(expiresAt: string, result: Result): Promise<Result> {
    // The original deadline still applies during any subsequent receipt write.
    bound.registerDeadline(new Date(expiresAt));
    if (self && result.state === 'completed') await bound.assertAccess(true);
    else await bound.assertAccess();
    const clock = await transaction.execute<{ live: boolean }>(
      sql`SELECT clock_timestamp() < ${expiresAt}::timestamptz AS live`,
    );
    if (clock.rows[0]?.live !== true) changed();
    return result;
  }

  if (!pending || pending.binding !== binding || row?.authenticatorVersion !== version) {
    if (self) {
      // Only a newly verified challenge may start another attempt. The same
      // challenge cannot refresh its expiry or follow a credential change.
      if (command.action !== 'begin' || (pending && 'challengeId' in pending && pending.challengeId === bound.challengeId)) {
        return { state: 'expired' };
      }
      pending = { binding, challengeId: bound.challengeId, expiresAt: bound.expiresAt.toISOString(), failures: 0, starts: 0 };
    } else {
      if (command.action !== 'approve') return { state: !row && command.action === 'status' ? 'waiting' : 'expired' };
      if (pending && 'ticketId' in pending && pending.ticketId === bound.ticketId && pending.revision >= bound.revision) {
        return { state: 'expired' };
      }
      const expiresAt = new Date(current.now.getTime() + lifetimeMs).toISOString();
      await store({ binding, ticketId: bound.ticketId, revision: bound.revision, expiresAt, failures: 0, starts: 0 });
      return finish(expiresAt, { state: 'approved' });
    }
  }
  if (new Date(pending.expiresAt) <= current.now || pending.failures >= attemptLimit) return { state: 'expired' };
  const { expiresAt } = pending;
  if (command.action === 'approve' || command.action === 'status') return finish(expiresAt, { state: 'approved' });

  async function incorrect(approval: Approval): Promise<Result> {
    const failures = approval.failures + 1;
    const exhausted = failures >= attemptLimit;
    await store({ ...approval, failures, ...(exhausted ? { setup: undefined } : {}) });
    // Self-service counts this miss against the shared email/password/app
    // budget even when this attempt has also exhausted the local counter.
    return finish(expiresAt, { state: exhausted && !self ? 'expired' : 'incorrect' });
  }
  if (command.action === 'begin') {
    if (pending.starts >= attemptLimit) {
      await store({ ...pending, failures: attemptLimit, setup: undefined });
      return finish(expiresAt, { state: 'expired' });
    }
    if (typeof command.password !== 'string' || !command.password || command.password.length > auth.password.config.maxPasswordLength
      || !await auth.password.verify({ hash: current.hash, password: command.password })) return incorrect(pending);
    const setup = pending.setup ?? { attemptId: randomUUID(), seed: base32.encode(randomBytes(20), { padding: false }) };
    await store({ ...pending, starts: pending.starts + 1, setup });
    const totpURI = createOTP(base32.decode(setup.seed), authenticatorOptions.totpOptions)
      .url(authenticatorOptions.issuer, `Recovery ${setup.attemptId.slice(0, 8)}`);
    return finish(expiresAt, { state: 'setup', attemptId: setup.attemptId, totpURI, expiresAt });
  }
  const { setup } = pending;
  if (command.action !== 'confirm' || !setup || setup.attemptId !== command.attemptId
    || typeof command.code !== 'string' || !/^\d{6}$/.test(command.code)
    || !await createOTP(base32.decode(setup.seed), authenticatorOptions.totpOptions).verify(command.code)) {
    return incorrect(pending);
  }

  // Keep the verified factor active throughout. Its new generation is also
  // the empty-batch marker until native regeneration creates a distinct UUID.
  await consume();
  const secret = await symmetricEncrypt({ key, data: `base32:${setup.seed}` });
  const backupCodes = await symmetricEncrypt({ key, data: '[]' });
  const [factor] = await transaction.update(twoFactor).set({
    secret, backupCodes, failedVerificationCount: 0, lockedUntil: null,
  }).where(and(eq(twoFactor.id, current.factorId), eq(twoFactor.userId, bound.userId), eq(twoFactor.verified, true)))
    .returning({ id: twoFactor.id });
  if (!factor) changed();
  const next = randomUUID();
  const [advanced] = await transaction.update(user).set({
    authenticatorVersion: next, recoveryCodesVersion: next, recoveryCodesAcknowledgedVersion: null,
  }).where(and(eq(user.id, bound.userId), eq(user.authenticatorVersion, version), eq(user.recoveryCodesVersion, current.batch)))
    .returning({ id: user.id });
  if (!advanced) changed();
  await invalidateOldAccess(transaction, bound.userId);
  return finish(expiresAt, { state: 'completed' });
}
