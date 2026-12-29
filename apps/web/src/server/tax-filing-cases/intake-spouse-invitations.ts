import 'server-only';

import { randomBytes, randomUUID } from 'node:crypto';
import { APIError, isAPIError } from 'better-auth/api';
import { and, eq, gt, isNull, sql, type SQL } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { taxFilingCaseClientAccess as client } from '../../database/tax-filing-cases';
import { taxFilingCaseGuidedIntake as guided, taxFilingCaseGuidedIntakeCommand as guidedSave } from '../../database/tax-filing-case-guided-intake';
import { taxFilingCaseIntake as draft, taxFilingCaseIntakeCommand as primarySave } from '../../database/tax-filing-case-intake';
import { taxFilingCaseIntakeSpouseInvitation as invitations,
  taxFilingCaseIntakeSpouseInvitationCommand as commands } from '../../database/tax-filing-case-intake-spouse-invitations';
import { guidedIntakeMaximumBytes, type IntakeRecord } from '../../features/client-account/intake-contracts';
import { getJointSpouseBinding, getStaffReadPrinted1099Choices } from '../../features/client-account/intake-review-model';
import type { SpouseIntakeSection, SpouseIntakeViewer, SpouseInvitationAcceptance,
  SpouseInvitationIssue, SpouseInvitationIssuedStatus, SpouseInvitationStatus } from '../../features/client-account/intake-spouse-invitation-contract';
import { resolveCurrentSession } from '../authentication/current-session';
import { lockDashboardSessionAccess } from '../authentication/session-access';
import { getDatabase } from '../database';
import { email, hash, revision, uuid } from '../staff-workspace/validation';
import { lockIntakeAccount, ownIntakeDraftAccess, readPreparationIntakeInTransaction } from './intake';
import { canonicalGuidedJson, parseGuidedIntakeAnswers } from './intake-guided';
import { assertPinnedIntakeAnswers } from './intake-versions';
import { lockTaxFilingCase, type TaxFilingCaseTransaction } from './transactions';

type Invitation = typeof invitations.$inferSelect;
type Command = typeof commands.$inferSelect;
type Actor = Readonly<{ transaction: TaxFilingCaseTransaction; viewer: SpouseIntakeViewer; assertCurrent: () => Promise<unknown> }>;
export type DevelopmentDraft = Readonly<{ invitationId?: string; taxFilingCaseId: string; primaryUserId: string; spouseUserId: string }>;
export type SpouseInvitationPolicy = Readonly<{ caseIds: readonly string[]; developmentDraft?: DevelopmentDraft }>;
const reauthenticate = new Set(['SESSION_REQUIRED', 'SESSION_POLICY_REQUIRED', 'SESSION_LOCKED', 'SESSION_IDLE_EXPIRED',
  'SESSION_ABSOLUTE_EXPIRED', 'SESSION_FACTOR_REQUIRED', 'SESSION_FACTOR_CHANGED']);
// Match String.trim() in the owning spouse binding when comparing saved names in SQL.
const nameWhitespace = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

function invalid(): never { throw new APIError('BAD_REQUEST', { code: 'INVALID_REQUEST' }); }
function denied(): never { throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' }); }
function changed(): never { throw new APIError('CONFLICT', { code: 'INTAKE_CHANGED' }); }
function sessionRequired(): never { throw new APIError('UNAUTHORIZED', { code: 'UNAUTHORIZED' }); }

function input(value: unknown, ...keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) invalid();
  return value as Record<string, unknown>;
}

function tokenHash(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)
    || Buffer.from(value, 'base64url').toString('base64url') !== value) invalid();
  return hash(value);
}

async function withActor<T>(headers: Headers, write: boolean, work: (actor: Actor) => Promise<T>,
  completion?: (result: T) => SQL<boolean> | undefined) {
  const binding = await resolveCurrentSession(headers);
  return getDatabase().transaction(async transaction => {
    await lockIntakeAccount(transaction, binding, write);
    const { status, assertCurrent } = await lockDashboardSessionAccess(transaction, binding);
    if (status.reason && reauthenticate.has(status.reason)) sessionRequired();
    if (!assertCurrent) denied();
    const viewer = { userId: binding.userId, sessionId: binding.sessionId };
    const check = async (proof?: SQL<boolean>) => {
      try { await assertCurrent(proof); }
      catch (error) {
        if (isAPIError(error) && reauthenticate.has(error.body?.code ?? '')) sessionRequired();
        throw error;
      }
    };
    const result = await work({ transaction, viewer, assertCurrent: check });
    await check(completion?.(result));
    return result;
  });
}

async function lockDraft(actor: Actor, caseId: string, policy: SpouseInvitationPolicy, write: boolean) {
  if (!policy.caseIds.includes(caseId)) denied();
  await lockInvitationDraft(actor.transaction, caseId, write);
}

async function lockInvitationDraft(transaction: TaxFilingCaseTransaction, caseId: string, write: boolean) {
  const filing = await lockTaxFilingCase(transaction, caseId, write);
  if (filing.taxYear !== 2026 || filing.workflowState !== 'DRAFT') denied();
}

async function issuerAccess(actor: Pick<Actor, 'transaction'>, caseId: string, issuer: string) {
  const [allowed] = await actor.transaction.select({ revision: client.revision }).from(client)
    .where(and(eq(client.taxFilingCaseId, caseId), eq(client.userId, issuer), isNull(client.revokedAt), ownIntakeDraftAccess(issuer, caseId)));
  return allowed?.revision;
}

async function spouseDraft(actor: Pick<Actor, 'transaction'>, caseId: string) {
  const intake = await readPreparationIntakeInTransaction(actor.transaction, caseId);
  const represented = getJointSpouseBinding(intake);
  const joint = intake.answers.guided?.joint;
  if (!represented || !joint || joint.agreement !== 'yes') denied();
  return { intake, joint, represented, personBindingHash: hash(represented.personBindingValue) };
}

async function assertNoCarriedSpouseAnswers(actor: Actor, scope: Awaited<ReturnType<typeof spouseDraft>>) {
  if (!Object.keys(scope.joint.spouseIncome ?? {}).length) return;
  const history = await actor.transaction.execute<{ hasOtherPersonAnswers: boolean }>(sql`
    SELECT (EXISTS (SELECT 1 FROM ${primarySave} JOIN ${guidedSave} ON
      ${guidedSave.actorUserId} = ${primarySave.actorUserId} AND ${guidedSave.requestId} = ${primarySave.requestId}
      WHERE ${primarySave.taxFilingCaseId} = ${scope.intake.taxFilingCaseId}
        AND COALESCE(${guidedSave.guidedAnswers}#>'{joint,spouseIncome}', '{}'::jsonb) <> '{}'::jsonb
        AND (lower(${guidedSave.guidedAnswers}#>>'{joint,spouseId}') IS DISTINCT FROM ${scope.represented.spousePersonId.toLowerCase()}
          OR btrim(${guidedSave.guidedAnswers}#>>'{joint,spouseName}', ${nameWhitespace}) IS DISTINCT FROM ${scope.joint.spouseName?.trim()}))
    OR EXISTS (SELECT 1 FROM ${invitations} JOIN ${commands} ON ${commands.invitationId} = ${invitations.id}
      AND ${commands.taxFilingCaseId} = ${invitations.taxFilingCaseId}
      WHERE ${invitations.taxFilingCaseId} = ${scope.intake.taxFilingCaseId} AND ${commands.operation} = 'save'
        AND ${invitations.personBindingHash} <> ${scope.personBindingHash}
        AND ${commands.outcome}->'spouseIncome' <> '{}'::jsonb)) AS "hasOtherPersonAnswers"
  `);
  if (history.rows[0]?.hasOtherPersonAnswers !== false) changed();
}

async function currentSpouse(actor: Pick<Actor, 'transaction'>, invite: Invitation, recipientUserId: string) {
  if (invite.revokedAt || invite.issuedByUserId === recipientUserId
    || invite.intendedUserId && invite.intendedUserId !== recipientUserId
    || invite.acceptedByUserId && invite.acceptedByUserId !== recipientUserId
    || await issuerAccess(actor, invite.taxFilingCaseId, invite.issuedByUserId) !== invite.issuedClientAccessRevision) denied();
  const [account] = await actor.transaction.select({ email: user.email }).from(user)
    .where(and(eq(user.id, recipientUserId), eq(user.emailVerified, true), sql`lower(${user.email}) = ${invite.intendedEmail}`));
  if (!account) denied();
  const scope = await spouseDraft(actor, invite.taxFilingCaseId);
  if (scope.represented.spousePersonId.toLowerCase() !== invite.spousePersonId || scope.personBindingHash !== invite.personBindingHash
    || scope.intake.revision < invite.issuedIntakeRevision) denied();

  // A saved change of person or agreement invalidates this invitation even
  // when a later primary save restores the same displayed answers.
  const [interruption] = await actor.transaction.select({ requestId: primarySave.requestId }).from(primarySave)
    .leftJoin(guidedSave, and(eq(guidedSave.actorUserId, primarySave.actorUserId), eq(guidedSave.requestId, primarySave.requestId)))
    .where(and(eq(primarySave.taxFilingCaseId, invite.taxFilingCaseId), gt(primarySave.resultRevision, invite.issuedIntakeRevision), sql`(
      ${primarySave.resultFilingStatus} IS DISTINCT FROM 'marriedFilingJointly'
      OR ${guidedSave.guidedAnswers}->>'questionnaireVersion' IS DISTINCT FROM '3'
      OR lower(${guidedSave.guidedAnswers}#>>'{joint,spouseId}') IS DISTINCT FROM ${invite.spousePersonId}
      OR btrim(${guidedSave.guidedAnswers}#>>'{joint,spouseName}', ${nameWhitespace}) IS DISTINCT FROM ${scope.joint.spouseName?.trim()}
      OR ${guidedSave.guidedAnswers}#>>'{joint,agreement}' IS DISTINCT FROM 'yes'
    )`)).limit(1);
  if (interruption) denied();
  return scope;
}

// This selection comes from the server. Neither the case link nor an invitation ID grants access.
async function namedInvitation(transaction: TaxFilingCaseTransaction, target: DevelopmentDraft) {
  const [invite] = await transaction.select().from(invitations).where(and(
    eq(invitations.taxFilingCaseId, target.taxFilingCaseId), eq(invitations.issuedByUserId, target.primaryUserId),
    eq(invitations.intendedUserId, target.spouseUserId), isNull(invitations.revokedAt),
    sql`${invitations.issuedAt} <= clock_timestamp() AND ${invitations.expiresAt} > clock_timestamp()`,
    sql`EXISTS (SELECT 1 FROM ${user} WHERE ${user.id} = ${target.primaryUserId} AND ${user.emailVerified})`));
  if (!invite || target.invitationId !== undefined && invite.id !== target.invitationId) denied();
  return invite;
}

function issueDigest(caseId: string, spousePersonId: string, intakeRevision: number, intendedEmail: string) {
  return hash(canonicalGuidedJson([caseId, spousePersonId, intakeRevision, intendedEmail]));
}

function acceptanceDigest(invitationId: string, userId: string) {
  return hash(canonicalGuidedJson([invitationId, userId]));
}

async function requireInvitationCommand(transaction: TaxFilingCaseTransaction, invite: Invitation, target: DevelopmentDraft,
  operation: 'issue' | 'accept') {
  const issuing = operation === 'issue';
  const digest = issuing ? issueDigest(invite.taxFilingCaseId, invite.spousePersonId, invite.issuedIntakeRevision, invite.intendedEmail)
    : acceptanceDigest(invite.id, target.spouseUserId);
  const [receipt] = await transaction.select({ id: commands.invitationId }).from(commands)
    .innerJoin(invitations, eq(invitations.id, commands.invitationId)).where(and(
      eq(commands.taxFilingCaseId, target.taxFilingCaseId), eq(commands.invitationId, invite.id),
      eq(commands.actorUserId, issuing ? target.primaryUserId : target.spouseUserId),
      eq(commands.operation, operation), eq(commands.payloadHash, digest),
      issuing ? isNull(invitations.acceptedAt) : eq(invitations.acceptedByUserId, target.spouseUserId),
      isNull(invitations.revokedAt), sql`${invitations.expiresAt} > clock_timestamp()`));
  if (!receipt) denied();
}

/** The private mail operator verifies its own admission and supplies its selected draft. */
export async function readPendingDevelopmentSpouseInvitationInTransaction(transaction: TaxFilingCaseTransaction,
  target: DevelopmentDraft, invitationId: string) {
  const id = uuid(invitationId);
  await lockInvitationDraft(transaction, target.taxFilingCaseId, false);
  const invite = await namedInvitation(transaction, target);
  if (invite.id !== id || invite.acceptedAt) denied();
  await currentSpouse({ transaction }, invite, target.spouseUserId);
  await requireInvitationCommand(transaction, invite, target, 'issue');
  return { taxFilingCaseId: target.taxFilingCaseId, invitationId: invite.id, recipientUserId: target.spouseUserId,
    recipientEmail: invite.intendedEmail, expiresAt: invite.expiresAt.toISOString() };
}

/** Called under the primary filer's draft lock. This does not grant general case access. */
export async function readAcceptedDevelopmentSpouseInTransaction(transaction: TaxFilingCaseTransaction, target: DevelopmentDraft) {
  const invite = await namedInvitation(transaction, target);
  if (!invite.acceptedAt || invite.acceptedByUserId !== target.spouseUserId) denied();
  await currentSpouse({ transaction }, invite, target.spouseUserId);
  await requireInvitationCommand(transaction, invite, target, 'accept');
  return { invitationId: invite.id, spousePersonId: invite.spousePersonId, clientAccessRevision: invite.issuedClientAccessRevision };
}

/** Recheck the exact acceptance at the final session clock, including after
 * lock waits. A saved Send uses its own historical acceptance check. */
export function currentDevelopmentInvitation(target: DevelopmentDraft, invitationId: string) {
  if (target.invitationId !== undefined && invitationId !== target.invitationId) return sql<boolean>`false`;
  const { taxFilingCaseId, primaryUserId, spouseUserId } = target;
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${invitations}
    JOIN ${user} ON ${user.id}=${invitations.acceptedByUserId}
    JOIN ${client} ON ${client.taxFilingCaseId}=${invitations.taxFilingCaseId}
      AND ${client.userId}=${invitations.issuedByUserId} AND ${client.revision}=${invitations.issuedClientAccessRevision}
    WHERE ${invitations.taxFilingCaseId}=${taxFilingCaseId} AND ${invitations.id}=${invitationId}
      AND ${invitations.issuedByUserId}=${primaryUserId} AND ${invitations.intendedUserId}=${spouseUserId}
      AND ${user.id}=${spouseUserId} AND ${user.emailVerified} AND lower(${user.email})=${invitations.intendedEmail}
      AND ${client.revokedAt} IS NULL AND ${invitations.revokedAt} IS NULL
      AND ${invitations.issuedAt} <= ${invitations.acceptedAt} AND ${invitations.acceptedAt} <= clock_timestamp()
      AND ${invitations.acceptedAt} < ${invitations.expiresAt} AND ${invitations.expiresAt} > clock_timestamp()
      AND EXISTS (SELECT 1 FROM ${user} p WHERE p.id=${primaryUserId} AND p.email_verified))`;
}

function acceptedDraftAccess(policy: SpouseInvitationPolicy) {
  return ({ taxFilingCaseId, invitationId }: Pick<SpouseIntakeSection, 'taxFilingCaseId' | 'invitationId'>) => {
    const target = policy.developmentDraft;
    if (target?.taxFilingCaseId !== taxFilingCaseId) return;
    return sql<boolean>`(${ownIntakeDraftAccess(target.primaryUserId, taxFilingCaseId)})
      AND (${currentDevelopmentInvitation(target, invitationId)})`;
  };
}

/** The uploader needs the selected channel in addition to a current invitation. */
export async function developmentDocumentAccess(transaction: TaxFilingCaseTransaction, target: DevelopmentDraft,
  channel: 'primary' | 'spouse') {
  const invite = await namedInvitation(transaction, target);
  if (!invite.acceptedAt || invite.acceptedByUserId !== target.spouseUserId) denied();
  const { intake, joint, personBindingHash } = await currentSpouse({ transaction }, invite, target.spouseUserId);
  if (joint.uploadChoice !== channel || intake.answers.residenceState !== 'CA') denied();
  await requireInvitationCommand(transaction, invite, target, 'accept');
  const invitationPredicate = currentDevelopmentInvitation(target, invite.id);
  const predicate = sql<boolean>`(${ownIntakeDraftAccess(target.primaryUserId, target.taxFilingCaseId)}) AND (${invitationPredicate})`;
  return { intake, id: invite.id, sequence: invite.issuedIntakeRevision, personBindingHash, predicate, invitationPredicate };
}

export async function withDevelopmentSpouseDocuments<T>(headers: Headers, target: DevelopmentDraft, invitationId: string,
  write: boolean, work: (context: { transaction: TaxFilingCaseTransaction; viewer: SpouseIntakeViewer;
    intake: IntakeRecord; personBindingHash: string }) => Promise<T>, completion?: () => SQL<boolean>) {
  let authority: SQL<boolean> = sql`false`;
  return withActor(headers, write, async ({ transaction, viewer }) => {
    if (viewer.userId !== target.spouseUserId) denied();
    await lockInvitationDraft(transaction, target.taxFilingCaseId, write);
    const access = await developmentDocumentAccess(transaction, target, 'spouse');
    if (access.id !== invitationId) denied();
    authority = access.predicate;
    return work({ transaction, viewer, intake: access.intake, personBindingHash: access.personBindingHash });
  }, () => completion ? sql<boolean>`(${authority}) AND (${completion()})` : authority);
}

async function findInvite(actor: Actor, selector: 'token' | 'current' | 'recipient', id: string,
  policy: SpouseInvitationPolicy, write: boolean) {
  const target = policy.developmentDraft;
  if (selector === 'recipient' || (selector === 'current' && target?.taxFilingCaseId === id)) {
    if (!target || target.taxFilingCaseId !== id || actor.viewer.userId !== target.spouseUserId) denied();
    await lockDraft(actor, id, policy, write);
    const invite = await namedInvitation(actor.transaction, target);
    if (selector === 'current' && invite.acceptedByUserId !== actor.viewer.userId) denied();
    return invite;
  }
  const bind = selector === 'token' ? eq(invitations.tokenHash, id)
    : and(eq(invitations.taxFilingCaseId, id), eq(invitations.acceptedByUserId, actor.viewer.userId), isNull(invitations.revokedAt));
  const [candidate] = await actor.transaction.select({ caseId: invitations.taxFilingCaseId }).from(invitations).where(bind);
  if (!candidate || candidate.caseId === target?.taxFilingCaseId) denied();
  await lockDraft(actor, candidate.caseId, policy, write);
  const [invite] = await actor.transaction.select().from(invitations).where(bind);
  if (!invite || invite.taxFilingCaseId !== candidate.caseId) denied();
  return invite;
}

async function previousCommand(actor: Actor, requestId: string, operation: Command['operation'], payloadHash: string) {
  const [previous] = await actor.transaction.select().from(commands)
    .where(and(eq(commands.actorUserId, actor.viewer.userId), eq(commands.requestId, requestId)));
  if (previous && (previous.operation !== operation || previous.payloadHash !== payloadHash)) {
    throw new APIError('CONFLICT', { code: 'REQUEST_KEY_REUSED' });
  }
  return previous;
}

async function saveCommand(actor: Actor, invite: Invitation, requestId: string, operation: Command['operation'],
  payloadHash: string, outcome: Command['outcome'] = null) {
  await actor.transaction.insert(commands).values({ actorUserId: actor.viewer.userId, actorSessionId: actor.viewer.sessionId,
    requestId, operation, invitationId: invite.id, taxFilingCaseId: invite.taxFilingCaseId, payloadHash, outcome });
}

function returnPath(caseId: string) { return `/dashboard/tax-filing-cases/${caseId}/intake?participant=spouse`; }

export async function issueSpouseInvitation(headers: Headers, value: unknown, policy: SpouseInvitationPolicy):
  Promise<SpouseInvitationIssue | (Omit<SpouseInvitationIssue, 'token'> & { replayed: false })> {
  const request = input(value, 'taxFilingCaseId', 'spousePersonId', 'expectedRevision', 'recipientEmail', 'requestId');
  const caseId = uuid(request.taxFilingCaseId), spousePersonId = uuid(request.spousePersonId), requestId = uuid(request.requestId);
  const expectedRevision = revision(request.expectedRevision), intendedEmail = email(request.recipientEmail);
  const payload = issueDigest(caseId, spousePersonId, expectedRevision, intendedEmail);
  return withActor(headers, true, async actor => {
    await lockDraft(actor, caseId, policy, true);
    const target = policy.developmentDraft?.taxFilingCaseId === caseId ? policy.developmentDraft : undefined;
    if (target && actor.viewer.userId !== target.primaryUserId) denied();
    const issuedClientAccessRevision = await issuerAccess(actor, caseId, actor.viewer.userId);
    if (!issuedClientAccessRevision) denied();
    const previous = await previousCommand(actor, requestId, 'issue', payload);
    if (previous) {
      const [saved] = target ? [await namedInvitation(actor.transaction, target)] : await actor.transaction.select().from(invitations)
        .where(and(eq(invitations.id, previous.invitationId), eq(invitations.taxFilingCaseId, caseId)));
      if (!saved || saved.id !== previous.invitationId) changed();
      if (target) await currentSpouse(actor, saved, target.spouseUserId);
      return { viewer: actor.viewer, taxFilingCaseId: caseId, spousePersonId, requestId,
        invitationId: previous.invitationId, expiresAt: saved.expiresAt.toISOString(), replayed: true };
    }
    const scope = await spouseDraft(actor, caseId);
    if (scope.intake.revision !== expectedRevision || scope.represented.spousePersonId.toLowerCase() !== spousePersonId) changed();
    await assertNoCarriedSpouseAnswers(actor, scope);
    const [open] = await actor.transaction.select({ id: invitations.id }).from(invitations)
      .where(and(eq(invitations.taxFilingCaseId, caseId), isNull(invitations.revokedAt)));
    if (open) changed();
    const intended = await actor.transaction.select({ id: user.id }).from(user).where(sql`lower(${user.email}) = ${intendedEmail}`).limit(2);
    if (target && intended[0]?.id !== target.spouseUserId) denied();
    if (intended.length > 1 || intended[0]?.id === actor.viewer.userId) invalid();
    const token = randomBytes(32).toString('base64url');
    const [saved] = await actor.transaction.insert(invitations).values({ id: randomUUID(), taxFilingCaseId: caseId,
      spousePersonId, personBindingHash: scope.personBindingHash, issuedIntakeRevision: expectedRevision, issuedClientAccessRevision,
      intendedEmail, intendedUserId: intended[0]?.id, tokenHash: tokenHash(token), issuedByUserId: actor.viewer.userId,
      issuedAt: sql`statement_timestamp()`, expiresAt: sql`statement_timestamp() + interval '48 hours'` }).returning();
    await saveCommand(actor, saved, requestId, 'issue', payload);
    if (target) await currentSpouse(actor, await namedInvitation(actor.transaction, target), target.spouseUserId);
    return { viewer: actor.viewer, taxFilingCaseId: caseId, spousePersonId, requestId,
      invitationId: saved.id, expiresAt: saved.expiresAt.toISOString(), replayed: false, ...(target ? {} : { token }) };
  });
}

async function issuerStatus(headers: Headers, caseId: string, policy: SpouseInvitationPolicy): Promise<SpouseInvitationIssuedStatus> {
  return withActor(headers, false, async actor => {
    await lockDraft(actor, caseId, policy, false);
    if (!await issuerAccess(actor, caseId, actor.viewer.userId)) denied();
    const [invite] = await actor.transaction.select({ invitationId: invitations.id, expiresAt: invitations.expiresAt,
      state: sql<'pending' | 'accepted' | 'expired'>`CASE WHEN ${invitations.acceptedAt} IS NOT NULL THEN 'accepted'
        WHEN ${invitations.expiresAt} <= clock_timestamp() THEN 'expired' ELSE 'pending' END` })
      .from(invitations).where(and(eq(invitations.taxFilingCaseId, caseId), eq(invitations.issuedByUserId, actor.viewer.userId),
        isNull(invitations.revokedAt)));
    return { viewer: actor.viewer, taxFilingCaseId: caseId,
      invitation: invite ? { ...invite, expiresAt: invite.expiresAt.toISOString() } : null };
  });
}

export async function readSpouseInvitationStatus(headers: Headers, value: unknown,
  policy: SpouseInvitationPolicy): Promise<SpouseInvitationStatus | SpouseInvitationIssuedStatus> {
  if (value && typeof value === 'object' && Object.hasOwn(value, 'taxFilingCaseId')) {
    return issuerStatus(headers, uuid(input(value, 'taxFilingCaseId').taxFilingCaseId), policy);
  }
  return recipientStatus(headers, policy, 'token', tokenHash(input(value, 'token').token));
}

export async function readRecipientSpouseInvitation(headers: Headers, value: unknown, policy: SpouseInvitationPolicy) {
  return recipientStatus(headers, policy, 'recipient', uuid(input(value, 'taxFilingCaseId').taxFilingCaseId));
}

async function recipientStatus(headers: Headers, policy: SpouseInvitationPolicy, selector: 'token' | 'recipient',
  id: string): Promise<SpouseInvitationStatus & { invitationId?: string }> {
  return withActor(headers, false, async actor => {
    try {
      const invite = await findInvite(actor, selector, id, policy, false);
      const { joint } = await currentSpouse(actor, invite, actor.viewer.userId);
      await actor.assertCurrent();
      const [eligible] = await actor.transaction.select({ id: invitations.id }).from(invitations)
        .where(and(eq(invitations.id, invite.id), sql`${invitations.expiresAt} > clock_timestamp()`));
      if (eligible && invite.acceptedAt) return { viewer: actor.viewer, state: 'accepted', href: returnPath(invite.taxFilingCaseId) };
      if (eligible && selector === 'recipient') return { viewer: actor.viewer, state: 'eligible', invitationId: invite.id,
        ...(joint.uploadChoice ? { uploadChoice: joint.uploadChoice } : {}) };
      return { viewer: actor.viewer, state: eligible ? 'eligible' : 'unavailable' };
    } catch (error) {
      if (isAPIError(error) && error.statusCode === 403) return { viewer: actor.viewer, state: 'unavailable' };
      throw error;
    }
  });
}

export async function acceptSpouseInvitation(headers: Headers, value: unknown, policy: SpouseInvitationPolicy): Promise<SpouseInvitationAcceptance> {
  const recipient = value && typeof value === 'object' && Object.hasOwn(value, 'taxFilingCaseId');
  const request = recipient ? input(value, 'taxFilingCaseId', 'invitationId', 'requestId', 'expectedViewer')
    : input(value, 'token', 'requestId', 'expectedViewer');
  const id = recipient ? uuid(request.taxFilingCaseId) : tokenHash(request.token), requestId = uuid(request.requestId);
  const expectedInvitationId = recipient ? uuid(request.invitationId) : undefined;
  const expected = input(request.expectedViewer, 'userId', 'sessionId');
  return withActor(headers, true, async actor => {
    if (expected.userId !== actor.viewer.userId || expected.sessionId !== actor.viewer.sessionId) denied();
    const invite = await findInvite(actor, recipient ? 'recipient' : 'token', id, policy, true);
    if (expectedInvitationId && invite.id !== expectedInvitationId) changed();
    await currentSpouse(actor, invite, actor.viewer.userId);
    const payload = acceptanceDigest(invite.id, actor.viewer.userId);
    const previous = await previousCommand(actor, requestId, 'accept', payload);
    if (Boolean(previous) !== Boolean(invite.acceptedAt) || previous && previous.invitationId !== invite.id) changed();
    if (!invite.acceptedAt) {
      const [saved] = await actor.transaction.update(invitations)
        .set({ acceptedByUserId: actor.viewer.userId, acceptedAt: sql`statement_timestamp()` })
        .where(and(eq(invitations.id, invite.id), isNull(invitations.acceptedAt), isNull(invitations.revokedAt),
          sql`${invitations.expiresAt} > statement_timestamp()`)).returning();
      if (!saved) denied();
      await saveCommand(actor, saved, requestId, 'accept', payload);
    }
    return { viewer: actor.viewer, taxFilingCaseId: invite.taxFilingCaseId, spousePersonId: invite.spousePersonId,
      invitationId: invite.id, href: returnPath(invite.taxFilingCaseId), replayed: invite.acceptedAt !== null };
  }, acceptedDraftAccess(policy));
}

export async function revokeSpouseInvitation(headers: Headers, value: unknown, policy: SpouseInvitationPolicy) {
  const request = input(value, 'taxFilingCaseId', 'invitationId', 'requestId');
  const caseId = uuid(request.taxFilingCaseId), invitationId = uuid(request.invitationId), requestId = uuid(request.requestId);
  const payload = hash(canonicalGuidedJson([caseId, invitationId]));
  return withActor(headers, true, async actor => {
    await lockDraft(actor, caseId, policy, true);
    if (!await issuerAccess(actor, caseId, actor.viewer.userId)) denied();
    const previous = await previousCommand(actor, requestId, 'revoke', payload);
    const [invite] = await actor.transaction.select().from(invitations).where(and(eq(invitations.id, invitationId),
      eq(invitations.taxFilingCaseId, caseId), eq(invitations.issuedByUserId, actor.viewer.userId)));
    if (!invite) denied();
    if (Boolean(previous) !== Boolean(invite.revokedAt)) changed();
    const [saved] = previous ? [invite] : await actor.transaction.update(invitations)
      .set({ revokedByUserId: actor.viewer.userId, revokedAt: sql`clock_timestamp()` })
      .where(and(eq(invitations.id, invitationId), isNull(invitations.revokedAt))).returning();
    if (!saved?.revokedAt) changed();
    if (!previous) await saveCommand(actor, saved, requestId, 'revoke', payload);
    return { viewer: actor.viewer, taxFilingCaseId: caseId, invitationId, requestId,
      revokedAt: saved.revokedAt.toISOString(), replayed: Boolean(previous) };
  });
}

function section(actor: Actor, invite: Invitation, result: NonNullable<Command['outcome']>,
  uploadChoice?: SpouseIntakeSection['uploadChoice']): SpouseIntakeSection {
  return { viewer: actor.viewer, invitationId: invite.id, taxFilingCaseId: invite.taxFilingCaseId,
    spousePersonId: invite.spousePersonId, ...result, ...(uploadChoice ? { uploadChoice } : {}) };
}

export async function readSpouseIntake(headers: Headers, value: unknown, policy: SpouseInvitationPolicy): Promise<SpouseIntakeSection> {
  const caseId = uuid(input(value, 'taxFilingCaseId').taxFilingCaseId);
  return withActor(headers, false, async actor => {
    const invite = await findInvite(actor, 'current', caseId, policy, false);
    const { intake, joint } = await currentSpouse(actor, invite, actor.viewer.userId);
    return section(actor, invite, { revision: intake.revision, updatedAt: intake.updatedAt, spouseIncome: joint.spouseIncome ?? {} },
      policy.developmentDraft?.taxFilingCaseId === caseId ? joint.uploadChoice : undefined);
  }, acceptedDraftAccess(policy));
}

export async function saveSpouseIntake(headers: Headers, value: unknown, policy: SpouseInvitationPolicy): Promise<SpouseIntakeSection> {
  const request = input(value, 'taxFilingCaseId', 'spousePersonId', 'expectedInvitationId', 'expectedRevision', 'spouseIncome', 'requestId');
  const caseId = uuid(request.taxFilingCaseId), spousePersonId = uuid(request.spousePersonId);
  const expectedInvitationId = uuid(request.expectedInvitationId), requestId = uuid(request.requestId), expectedRevision = revision(request.expectedRevision);
  if (!request.spouseIncome || typeof request.spouseIncome !== 'object' || Array.isArray(request.spouseIncome)) invalid();
  return withActor(headers, true, async actor => {
    const invite = await findInvite(actor, 'current', caseId, policy, true);
    const { intake, joint } = await currentSpouse(actor, invite, actor.viewer.userId);
    if (invite.id !== expectedInvitationId || invite.spousePersonId !== spousePersonId) changed();
    const uploadChoice = policy.developmentDraft?.taxFilingCaseId === caseId ? joint.uploadChoice : undefined;
    const next = parseGuidedIntakeAnswers({ ...intake.answers.guided, joint: { ...joint, spouseIncome: request.spouseIncome } });
    const spouseIncome = next.joint?.spouseIncome;
    if (!spouseIncome) invalid();
    const payload = hash(canonicalGuidedJson([caseId, spousePersonId, expectedInvitationId, expectedRevision, spouseIncome]));
    const previous = await previousCommand(actor, requestId, 'save', payload);
    if (previous) {
      if (previous.invitationId !== invite.id || !previous.outcome) changed();
      return section(actor, invite, previous.outcome, uploadChoice);
    }
    if (intake.revision !== expectedRevision) changed();
    // This editor has no document-write grant. Only the existing file-bound
    // choice may be retained, for the same form and its existing job match.
    const beforeForms = new Map(joint.spouseIncome?.forms1099?.map(form => [form.id, form]));
    for (const form of spouseIncome.forms1099 ?? []) {
      if (form.staffReadPrintedDetailsVersionId && canonicalGuidedJson(form) !== canonicalGuidedJson(beforeForms.get(form.id) ?? null)) changed();
    }
    const nextAnswers: IntakeRecord['answers'] = { ...intake.answers, guided: next };
    const activeBefore = new Set(getStaffReadPrinted1099Choices(intake.answers)
      .filter(choice => choice.active).map(choice => canonicalGuidedJson([choice.source, choice.versionId])));
    if (getStaffReadPrinted1099Choices(nextAnswers).some(choice => choice.source.personId && choice.active
      && !activeBefore.has(canonicalGuidedJson([choice.source, choice.versionId])))) changed();
    if (Buffer.byteLength(canonicalGuidedJson({ ...intake, answers: nextAnswers })) > guidedIntakeMaximumBytes - 2048) invalid();
    await assertPinnedIntakeAnswers(actor.transaction, intake, nextAnswers);
    await actor.assertCurrent();
    const [saved] = await actor.transaction.update(draft).set({ revision: expectedRevision + 1, updatedAt: sql`clock_timestamp()` })
      .where(and(eq(draft.taxFilingCaseId, caseId), eq(draft.revision, expectedRevision)))
      .returning({ revision: draft.revision, updatedAt: draft.updatedAt });
    if (!saved) changed();
    const [companion] = await actor.transaction.update(guided).set({ guidedAnswers: next }).where(eq(guided.taxFilingCaseId, caseId))
      .returning({ id: guided.taxFilingCaseId });
    if (!companion) changed();
    const result = { revision: saved.revision, updatedAt: saved.updatedAt.toISOString(), spouseIncome };
    await saveCommand(actor, invite, requestId, 'save', payload, result);
    return section(actor, invite, result, uploadChoice);
  }, acceptedDraftAccess(policy));
}
