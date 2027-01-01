import 'server-only';

import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { APIError } from 'better-auth/api';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { and, eq, sql } from 'drizzle-orm';
import { account, user, verification } from '../../database/authentication';
import { generalSupportStaffAccess } from '../../database/general-support';
import { signInPolicy } from '../../database/sign-in-policy';
import { getDatabase } from '../database';
import { selectApplicationSessionPolicy } from '../staff-session/policy-selection';
import { resolveCurrentSession, type CurrentSessionBinding } from './current-session';
import { sendSelfRecoveryEmail } from './email';
import { getAuthentication } from './server';
import { inspectSessionAccessWithProof } from './session-access';
import { lockSignInChallengeAccount, readSignInChallengeIdentifier, requireCurrentSignInChallenge } from './sign-in-challenge';
import { runSelfRecovery } from './support-recovery';
import type { AuthenticationTransaction } from './transaction-scope';

const minute = 60_000;
const windowMs = 15 * minute;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digits = /^[0-9]{6}$/;
type Command = { locale: 'en' | 'sw'; viewer?: CurrentSessionBinding } & (
  | { action: 'send' }
  | { action: 'begin'; challengeId: string; emailCode: string; password: string }
  | { action: 'confirm'; challengeId: string; attemptId: string; code: string }
);
type Proof = { identifier: string } | { session: CurrentSessionBinding };
type Challenge = {
  id: string; binding: string; digest: string | null; attemptId: string | null;
  expires: number; resend: number; failures: number; sends: number;
};
type Mail = Parameters<typeof sendSelfRecoveryEmail>[0];

function deny(): never {
  throw new APIError('FORBIDDEN', { code: 'RECOVERY_UNAVAILABLE' });
}
function invalid(): never {
  throw new APIError('BAD_REQUEST', { code: 'INVALID_REQUEST' });
}
function parseCommand(value: unknown): Command {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const input = value as Record<string, unknown>;
  const { action, locale, challengeId, attemptId, code, password, emailCode } = input;
  if (locale !== 'en' && locale !== 'sw') invalid();
  const original = input.mode === 'original-password';
  let viewer: CurrentSessionBinding | undefined;
  if (!original) {
    const v = input.expectedViewer;
    if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length !== 2
      || !('userId' in v) || typeof v.userId !== 'string' || !v.userId
      || !('sessionId' in v) || typeof v.sessionId !== 'string' || !v.sessionId) invalid();
    viewer = { userId: v.userId, sessionId: v.sessionId };
  }
  const fields = ['action', 'locale', original ? 'mode' : 'expectedViewer'];
  if (action === 'begin') fields.push('challengeId', 'emailCode', 'password');
  if (action === 'confirm') fields.push('challengeId', 'attemptId', 'code');
  if (Object.keys(input).some(k => !fields.includes(k))) invalid();
  if (action === 'send') return { action, locale, viewer };
  if (typeof challengeId !== 'string' || !uuid.test(challengeId)) invalid();
  if (action === 'begin' && typeof password === 'string' && password.length > 0 && password.length <= 128
    && typeof emailCode === 'string' && digits.test(emailCode)) return { action, locale, viewer, challengeId, emailCode, password };
  if (action === 'confirm' && typeof attemptId === 'string' && uuid.test(attemptId)
    && typeof code === 'string' && digits.test(code)) return { action, locale, viewer, challengeId, attemptId, code };
  return invalid();
}

function digest(parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

// No account identifier or recipient is accepted in place of native proof.
// An unconsumed password challenge grants no session or access to any case.
async function lockProof(tx: AuthenticationTransaction, proof: Proof) {
  const person = 'identifier' in proof
    ? await lockSignInChallengeAccount(tx, proof.identifier)
    : (await tx.select().from(user).where(eq(user.id, proof.session.userId)).for('no key update'))[0];
  if (!person?.emailVerified || !person.twoFactorEnabled || !person.authenticatorVersion || !person.recoveryCodesVersion
    || person.recoveryCodesAcknowledgedVersion !== person.recoveryCodesVersion
    || await selectApplicationSessionPolicy(tx, person.id) !== 'client') deny();
  const [staff] = await tx.select({ id: generalSupportStaffAccess.userId }).from(generalSupportStaffAccess)
    .where(eq(generalSupportStaffAccess.userId, person.id)).limit(1);
  if (staff) deny();
  const [credential, duplicate] = await tx.select({
    id: account.id, owner: account.accountId, hash: account.password,
    // A credential created by a password reset can also have equal creation
    // and update times. Require it to predate the first retained sign-in.
    // A missing history, ambiguous ordering or later reset never qualifies.
    predatesSignIn: sql<boolean>`isfinite(${account.createdAt})
      AND ${account.createdAt} <= ${account.updatedAt}
      AND ${account.updatedAt} < (
        SELECT min(${signInPolicy.signedInAt}) FROM ${signInPolicy}
        WHERE ${signInPolicy.userId} = ${person.id}
      )`,
  }).from(account).where(and(eq(account.userId, person.id), eq(account.providerId, 'credential'))).limit(2);
  if (!credential?.hash || duplicate || credential.owner !== person.id) deny();
  const common = { userId: person.id, email: person.email, version: person.authenticatorVersion,
    credential: digest([credential.id, credential.hash, person.recoveryCodesVersion]) };
  if ('identifier' in proof) {
    // A reset through the mailbox cannot supply the independent password.
    // An ambiguous or changed credential requires a different recovery method.
    if (credential.predatesSignIn !== true) deny();
    const { current, checkedAt, factor } = await requireCurrentSignInChallenge(tx,
      { identifier: proof.identifier, accountId: person.id }, person.authenticatorVersion);
    if (factor.lockedUntil && factor.lockedUntil > checkedAt) deny();
    return { ...common, sessionId: current.id, signInId: digest(['password', current.identifier]),
      until: current.expiresAt.getTime() };
  }
  const { status, proof: evidence } = await inspectSessionAccessWithProof(tx, proof.session,
    { action: 'resource', policy: 'client' });
  if (status.state !== 'recovery-restricted' || status.reason !== 'RECOVERY_SESSION_RESTRICTED'
    || !status.signInId || !status.idleExpiresAt || !status.absoluteExpiresAt
    || evidence?.method !== 'recovery-code' || !evidence.verifiedAt) deny();
  return { ...common, sessionId: proof.session.sessionId, signInId: status.signInId,
    until: Math.min(evidence.verifiedAt.getTime() + windowMs, Date.parse(status.idleExpiresAt), Date.parse(status.absoluteExpiresAt)) };
}

async function clock(tx: AuthenticationTransaction) {
  const result = await tx.execute<{ now: string }>(sql`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now`);
  const now = Number(result.rows[0]?.now);
  if (!Number.isSafeInteger(now)) deny();
  return now;
}

export async function handleSelfRecovery(headers: Headers, input: unknown) {
  const command = parseCommand(input);
  const context = await getAuthentication().$context;
  const challengeRequest = { context, headers };
  const proof: Proof = command.viewer ? { session: await resolveCurrentSession(headers) }
    : { identifier: await readSignInChallengeIdentifier(challengeRequest) };
  if ('session' in proof && (proof.session.userId !== command.viewer?.userId
    || proof.session.sessionId !== command.viewer?.sessionId)) deny();

  // Under the user lock the three send and five answer budgets are shared
  // across resends, new sign-in attempts, both methods and all browser tabs.
  const key = context.secretConfig;
  const outcome = await getDatabase().transaction(async tx => {
    const owner = await lockProof(tx, proof);
    const identifier = `recovery-email:${owner.userId}`;
    const binding = digest([identifier, owner.email, owner.credential, owner.version, owner.sessionId, owner.signInId]);
    const [row, duplicate] = await tx.select().from(verification).where(eq(verification.identifier, identifier)).limit(2);
    if (duplicate) deny();
    const now = await clock(tx);
    if (!Number.isFinite(owner.until) || now >= owner.until) deny();
    const previous: Challenge | undefined = row && row.expiresAt.getTime() > now
      ? JSON.parse(await symmetricDecrypt({ key, data: row.value })) : undefined;
    if (previous && (!uuid.test(previous.id) || !Number.isSafeInteger(previous.expires)
      || !Number.isSafeInteger(previous.resend) || !Number.isSafeInteger(previous.sends)
      || !Number.isSafeInteger(previous.failures))) deny();
    const windowEnd = previous ? row.expiresAt : new Date(now + windowMs);
    let deadline = owner.until;
    async function assertAccess(revoked = false) {
      if (!revoked && 'session' in proof) {
        const check = await inspectSessionAccessWithProof(tx, proof.session, { action: 'resource', policy: 'client' });
        if (check.status.reason !== 'RECOVERY_SESSION_RESTRICTED' || check.status.signInId !== owner.signInId) deny();
      }
      if (await clock(tx) >= deadline) deny();
    }
    async function store(value?: Challenge) {
      if (row) {
        const [removed] = await tx.delete(verification).where(and(eq(verification.id, row.id),
          eq(verification.identifier, identifier), eq(verification.value, row.value))).returning({ id: verification.id });
        if (!removed) deny();
      }
      if (value) {
        const encrypted = await symmetricEncrypt({ key, data: JSON.stringify(value) });
        await tx.insert(verification).values({ id: randomUUID(), identifier, value: encrypted,
          authenticatorVersion: owner.version, expiresAt: windowEnd });
      }
    }
    const contact = { email: owner.email, locale: command.locale };
    if (command.action === 'send') {
      if (previous && (previous.resend > now || previous.sends >= 3 || previous.failures >= 5)) {
        throw new APIError('TOO_MANY_REQUESTS', { code: 'RECOVERY_LIMIT' });
      }
      const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
      const id = randomUUID();
      deadline = Math.min(owner.until, now + 10 * minute, windowEnd.getTime());
      const challenge: Challenge = { id, binding, digest: digest([id, code]), attemptId: null,
        expires: deadline, resend: now + minute, failures: previous?.failures ?? 0, sends: (previous?.sends ?? 0) + 1 };
      await store(challenge);
      await assertAccess();
      return { result: { state: 'sent', challengeId: id, expiresAt: new Date(deadline).toISOString(),
        resendAt: new Date(challenge.resend).toISOString() }, mail: { ...contact, kind: 'code', code } satisfies Mail };
    }

    if (!previous || previous.id !== command.challengeId || previous.binding !== binding
      || previous.expires <= now || previous.failures >= 5 || row.authenticatorVersion !== owner.version) {
      return { result: { state: 'expired' } };
    }
    deadline = Math.min(owner.until, previous.expires);
    const failed = async () => {
      const failures = previous.failures + 1;
      await store({ ...previous, failures });
      await assertAccess();
      return { result: { state: failures >= 5 ? 'expired' : 'incorrect' } };
    };
    if (command.action === 'begin') {
      if (!previous.digest || previous.attemptId) return { result: { state: 'expired' } };
      if (!timingSafeEqual(Buffer.from(previous.digest), Buffer.from(digest([previous.id, command.emailCode])))) {
        return failed();
      }
    } else if (previous.digest !== null || previous.attemptId !== command.attemptId) {
      return { result: { state: 'expired' } };
    }
    const result = await runSelfRecovery(tx, { ...owner, challengeId: previous.id,
      expiresAt: new Date(deadline), assertAccess, registerDeadline(end) {
        if (end.getTime() !== deadline) deny();
      } }, command);
    if (result.state === 'incorrect') return failed();
    if (result.state === 'setup') {
      await store({ ...previous, digest: null, attemptId: result.attemptId });
      await assertAccess();
    }
    if (result.state === 'completed') {
      await store();
      await assertAccess(true);
      return { result, mail: { ...contact, kind: 'completed' } satisfies Mail };
    }
    return { result };
  }, { isolationLevel: 'read committed' });

  // Do not hold an account lock across a network call or send for rolled-back work.
  if (outcome.mail?.kind === 'code') await sendSelfRecoveryEmail(outcome.mail);
  if (outcome.mail?.kind === 'completed') {
    try { await sendSelfRecoveryEmail(outcome.mail); }
    catch { console.warn('Authenticator changed. Security notification delivery unconfirmed.'); }
  }
  return outcome.result;
}
