import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { isAPIError } from 'better-auth/api';
import { and, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { user } from '../../database/authentication';
import { manualFilingEvidence as evidence, manualFilingEvent as events, manualFilingGrant as grants } from '../../database/tax-filing-case-manual-filing';
import { taxFilingCase, taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import type { ClientFilingSummary } from '../../features/tax-filing-cases/filing-attempt-contract';
import type { CurrentSessionBinding } from '../authentication/current-session';
import { lockResourceSessionAccess } from '../authentication/session-access';
import { selectApplicationSessionPolicy } from '../staff-session/policy-selection';
import { databaseNow, lockActiveMembershipForRead, withWorkspaceActor } from '../staff-workspace/access';
import { canonicalGuidedJson } from './document-model';
import { readApprovedReturnInTransaction, readCurrentReviewedReturnClientGrantInTransaction, reviewedReturnClientGrantPredicate,
  type ReviewedReturnPolicy } from './reviewed-return';
import { accessDenied, accountId, changed, inputObject, invalidInput, lockTaxFilingCase, revision, uuid,
  type TaxFilingCaseTransaction as Tx } from './transactions';

type Event = typeof events.$inferSelect;
const evidenceColumns = {
  id: evidence.id, caseId: evidence.caseId, officeId: evidence.officeId, lane: evidence.lane, jurisdiction: evidence.jurisdiction,
  returnVersionId: evidence.returnVersionId, reviewRevision: evidence.reviewRevision, kind: evidence.kind,
  packageEvidenceId: evidence.packageEvidenceId, outcome: evidence.outcome, artifactVersionId: evidence.artifactVersionId,
  artifactSha256: evidence.artifactSha256, authorizationReference: evidence.authorizationReference,
  transmissionBindingId: evidence.transmissionBindingId, occurredAt: evidence.occurredAt, verifiedAt: evidence.verifiedAt,
  providerReturnId: evidence.providerReturnId, providerTransmissionId: evidence.providerTransmissionId,
};
type Evidence = Pick<typeof evidence.$inferSelect, keyof typeof evidenceColumns>;
const grantColumns = {
  id: grants.id, caseId: grants.caseId, officeId: grants.officeId, lane: grants.lane, jurisdiction: grants.jurisdiction,
  userId: grants.userId, membershipRevision: grants.membershipRevision, scope: grants.scope,
};
type Grant = Pick<typeof grants.$inferSelect, keyof typeof grantColumns>;
type JurisdictionScope = Pick<Event, 'caseId' | 'officeId' | 'lane' | 'jurisdiction'>;
type FilingScope = Omit<JurisdictionScope, 'jurisdiction'>;
type Action = Event['action'];
type Approval = Awaited<ReturnType<typeof readApprovedReturnInTransaction>>;

/** Only a trusted server composition supplies the office and actual signer
 * authority. Rehearsal evidence and ordinary reviewed-return policy cannot
 * be consumed by an office composition. This service has no mounted route. */
export type ManualFilingPolicy = Readonly<{
  caseId: string;
  officeId: string;
  lane: Event['lane'];
  jurisdictions: readonly string[];
  reviewedReturn: ReviewedReturnPolicy;
  readSignerAuthority: (tx: Tx, selection: Readonly<{
    caseId: string; officeId: string; lane: Event['lane']; jurisdiction: string;
    returnVersionId: string; reviewRevision: number; authorizationReference: string;
    artifactVersionId: string; artifactSha256: string;
  }>, approval: Approval) => Promise<SQL<boolean>>;
}>;

export type ManualFilingDashboardPolicy = Pick<ManualFilingPolicy, 'caseId' | 'officeId' | 'jurisdictions' | 'reviewedReturn'>
  & Readonly<{ lane: 'office' }>;
type FilingEvidenceSelection = Readonly<{
  evidenceId: string; taxFilingCaseId: string; officeId: string; jurisdiction: string;
  returnVersionId: string; reviewRevision: number; kind: Evidence['kind']; sourceSha256: string;
}>;
type FilingEvidenceProof = FilingEvidenceSelection & Readonly<Pick<typeof evidence.$inferSelect,
  'custodyId' | 'occurredAt' | 'packageEvidenceId' | 'outcome' | 'artifactVersionId' | 'artifactSha256'
  | 'authorizationReference' | 'transmissionBindingId' | 'providerReturnId' | 'providerTransmissionId'
  | 'reasonCode' | 'followUpUserId' | 'dueAt'> & { attemptId: string | null }>;
export type OfficeManualFilingRegistrarPolicy = Readonly<
  Pick<ManualFilingPolicy, 'caseId' | 'officeId' | 'jurisdictions' | 'reviewedReturn'> & {
    registrar: Readonly<{ userId: string; role: 'admin' | 'staff'; membershipRevision: number; expiresAt: Date }>;
    readVerifiedEvidence(transaction: Tx, selection: FilingEvidenceSelection): Promise<Readonly<{
      proof: FilingEvidenceProof; current: SQL<boolean>;
    }> | null>;
  }>;
type VerifiedAgencyJurisdiction = ClientFilingSummary['jurisdictions'][number] & {
  transmission: Readonly<{ returnVersionId: string; reviewRevision: number; transmittedAt: string }> | null;
};

const viewerFields = ['taxFilingCaseId', 'jurisdiction', 'expectedViewerUserId', 'expectedViewerSessionId'] as const;
const entryFields = ['taxFilingCaseId', 'submissionId', 'expectedViewerUserId', 'expectedViewerSessionId'] as const;
const readFields = [...viewerFields, 'returnVersionId', 'reviewRevision'] as const;
const commandFields = [...viewerFields, 'expectedGrantId', 'expectedRevision', 'requestId', 'action', 'evidenceId',
  'attemptId', 'previousAttemptId'] as const;

function exact(value: unknown, keys: readonly string[]) {
  const row = inputObject(value, keys);
  if (Object.keys(row).length !== keys.length) invalidInput();
  return row;
}

function filingJurisdiction(value: unknown) {
  if (typeof value !== 'string' || value !== 'federal' && !/^[A-Z]{2}$/.test(value)) invalidInput();
  return value;
}

function selectedCase(caseId: string, policy: ManualFilingPolicy): FilingScope {
  if (caseId !== policy.caseId || (policy.lane === 'office') !== Boolean(policy.reviewedReturn.deployment)
    || policy.lane === 'office' && policy.reviewedReturn.officeFilingRelease?.officeId !== policy.officeId) accessDenied();
  return { caseId, officeId: policy.officeId, lane: policy.lane };
}

function selectedScope(row: Record<string, unknown>, policy: ManualFilingPolicy): JurisdictionScope {
  const jurisdiction = filingJurisdiction(row.jurisdiction);
  if (!policy.jurisdictions.includes(jurisdiction)) accessDenied();
  return { ...selectedCase(uuid(row.taxFilingCaseId), policy), jurisdiction };
}

function viewer(row: Record<string, unknown>) {
  return { userId: accountId(row.expectedViewerUserId), sessionId: accountId(row.expectedViewerSessionId) };
}

function parseCommand(row: Record<string, unknown>) {
  const { action, expectedRevision } = row;
  if (action !== 'confirm-check' && action !== 'record-transmission' && action !== 'record-acknowledgment'
    || typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision)
    || expectedRevision < 0 || expectedRevision >= 2_147_483_647) invalidInput();
  const attemptId = row.attemptId === null ? null : uuid(row.attemptId);
  const previousAttemptId = row.previousAttemptId === null ? null : uuid(row.previousAttemptId);
  if (action === 'confirm-check' && (attemptId || previousAttemptId)
    || action === 'record-acknowledgment' && !attemptId || attemptId && previousAttemptId) invalidInput();
  return { action, expectedRevision, attemptId, previousAttemptId, expectedGrantId: uuid(row.expectedGrantId),
    requestId: uuid(row.requestId), evidenceId: uuid(row.evidenceId) } as const;
}

function eventScope(scope: FilingScope) {
  return and(eq(events.caseId, scope.caseId), eq(events.officeId, scope.officeId), eq(events.lane, scope.lane));
}

function evidenceScope(scope: JurisdictionScope) {
  return and(eq(evidence.caseId, scope.caseId), eq(evidence.officeId, scope.officeId), eq(evidence.lane, scope.lane),
    eq(evidence.jurisdiction, scope.jurisdiction));
}

function currentGrant(scope: FilingScope & Partial<Pick<JurisdictionScope, 'jurisdiction'>>, userId: string, membershipRevision: number) {
  return and(eq(grants.caseId, scope.caseId), eq(grants.officeId, scope.officeId), eq(grants.lane, scope.lane),
    scope.jurisdiction === undefined ? undefined : eq(grants.jurisdiction, scope.jurisdiction),
    eq(grants.userId, userId), eq(grants.membershipRevision, membershipRevision),
    isNull(grants.revokedAt), sql`${grants.grantedAt} <= clock_timestamp() AND ${grants.expiresAt} > clock_timestamp()`);
}

function grantPredicate(grant: Grant) {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${grants} WHERE ${and(eq(grants.id, grant.id), eq(grants.scope, grant.scope),
    currentGrant(grant, grant.userId, grant.membershipRevision))})`;
}

function currentEvidence(scope: JurisdictionScope) {
  return and(evidenceScope(scope), isNull(evidence.revokedAt), sql`${evidence.verifiedAt} <= clock_timestamp()`);
}

function evidencePredicate(scope: JurisdictionScope, id: string) {
  return and(currentEvidence(scope), eq(evidence.id, id));
}

function retainedEvidence(scope: JurisdictionScope, id: string) {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${evidence} WHERE ${evidencePredicate(scope, id)})`;
}

async function readEvidence(tx: Tx, scope: JurisdictionScope, id: string) {
  const [row] = await tx.select(evidenceColumns).from(evidence).where(evidencePredicate(scope, id)).limit(1);
  if (!row) accessDenied();
  return row;
}

const kinds = {
  'confirm-check': 'release-package',
  'record-transmission': 'transmission',
  'record-acknowledgment': 'acknowledgment',
} as const satisfies Record<Action, Evidence['kind']>;

const grantScopes = {
  'confirm-check': ['check', 'release'],
  'record-transmission': ['release'],
  'record-acknowledgment': ['reconcile'],
} as const satisfies Record<Action, readonly Grant['scope'][]>;

async function authorizeNewCheckOrAttempt(tx: Tx, packet: Evidence, policy: ManualFilingPolicy, admitted?: Approval) {
  const { caseId, officeId, lane, jurisdiction, returnVersionId, reviewRevision, authorizationReference,
    artifactVersionId, artifactSha256 } = packet;
  if (packet.kind !== 'release-package' || !authorizationReference || !artifactVersionId || !artifactSha256) accessDenied();
  const approval = admitted ?? await readApprovedReturnInTransaction(tx, { taxFilingCaseId: caseId,
    returnVersionId, reviewRevision }, policy.reviewedReturn);
  if (approval.record.version.returnVersionId !== returnVersionId || approval.record.reviewRevision !== reviewRevision) accessDenied();
  const unsignedForm = approval.record.version.form8879;
  if (lane === 'office' && unsignedForm
    && (artifactVersionId === unsignedForm.artifactVersionId || artifactSha256 === unsignedForm.sha256)) accessDenied();
  if (!approval.record.version.results.some(result => (result.jurisdiction === 'federal' ? 'federal' : result.stateCode) === jurisdiction)) {
    accessDenied();
  }
  const signer = await policy.readSignerAuthority(tx, { caseId, officeId, lane, jurisdiction, returnVersionId, reviewRevision,
    authorizationReference, artifactVersionId, artifactSha256 }, approval);
  const completion = sql<boolean>`(${approval.currentSourcePredicate}) AND (${signer}) AND (${retainedEvidence(packet, packet.id)})`;
  await assertPredicate(tx, completion);
  return completion;
}

async function assertPredicate(tx: Tx, predicate: SQL<boolean>) {
  if ((await tx.execute(sql`SELECT ${predicate} AS admitted`)).rows[0]?.admitted !== true) accessDenied();
}

// The verified founder must have checked this package before transmission.
// An earlier Staff check can stay in the history but cannot stand in for it.
function releaseCheck(release: Grant, packageId: string, occurredAt: Date) {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${events}
    JOIN ${grants} ON ${grants.id} = ${events.grantId}
    WHERE ${eventScope(release)} AND ${events.jurisdiction} = ${release.jurisdiction}
      AND ${events.actorUserId} = ${release.userId} AND ${events.packageEvidenceId} = ${packageId}
      AND ${events.action} = 'confirm-check' AND ${events.recordedAt} <= ${occurredAt.toISOString()}::timestamptz
      AND ${currentGrant(release, release.userId, release.membershipRevision)}
      AND (${grants.scope} = 'check' OR (${grants.scope} = 'release' AND ${grants.id} = ${release.id})))`;
}

async function latestRevision(tx: Tx, scope: JurisdictionScope) {
  const [row] = await tx.select({ revision: events.revision }).from(events).where(eventScope(scope))
    .orderBy(desc(events.revision)).limit(1);
  return row?.revision ?? 0;
}

async function latestAttemptEvent(tx: Tx, scope: JurisdictionScope, attemptId?: string) {
  const [row] = await tx.select().from(events).where(and(eventScope(scope), eq(events.jurisdiction, scope.jurisdiction),
    attemptId ? eq(events.attemptId, attemptId) : sql`${events.attemptId} IS NOT NULL`))
    .orderBy(desc(events.attemptNumber), desc(events.revision)).limit(1);
  return row;
}

const evidenceRegistrationFields = ['evidenceId', 'taxFilingCaseId', 'officeId', 'jurisdiction',
  'returnVersionId', 'reviewRevision', 'kind', 'sourceSha256'] as const;

function evidenceRegistration(value: unknown): FilingEvidenceSelection {
  const row = exact(value, evidenceRegistrationFields);
  const { kind, sourceSha256 } = row;
  if (kind !== 'release-package' && kind !== 'transmission' && kind !== 'acknowledgment'
    || typeof sourceSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sourceSha256)) invalidInput();
  return { evidenceId: uuid(row.evidenceId), taxFilingCaseId: uuid(row.taxFilingCaseId), officeId: uuid(row.officeId),
    jurisdiction: filingJurisdiction(row.jurisdiction), returnVersionId: uuid(row.returnVersionId),
    reviewRevision: revision(row.reviewRevision), kind, sourceSha256 };
}

function isEvidenceDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function isProviderReference(value: unknown): boolean {
  return value === null || typeof value === 'string' && value.isWellFormed() && /\S/u.test(value)
    && !/\p{Cc}/u.test(value) && Buffer.byteLength(value) <= 256;
}

function verifiedEvidenceRow(selection: FilingEvidenceSelection, proof: FilingEvidenceProof, scope: JurisdictionScope,
  verifiedByUserId: string, now: Date) {
  if (evidenceRegistrationFields.some(key => selection[key] !== proof[key])
    || !isEvidenceDate(proof.occurredAt) || proof.occurredAt > now
    || !isProviderReference(proof.providerReturnId) || !isProviderReference(proof.providerTransmissionId)
    || proof.reasonCode !== null && (typeof proof.reasonCode !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(proof.reasonCode))
    || proof.dueAt !== null && (!isEvidenceDate(proof.dueAt) || proof.dueAt < proof.occurredAt)) accessDenied();
  const { kind, outcome, artifactSha256, occurredAt, providerReturnId, providerTransmissionId, reasonCode, dueAt } = proof;
  const packageEvidenceId = proof.packageEvidenceId === null ? null : uuid(proof.packageEvidenceId);
  const artifactVersionId = proof.artifactVersionId === null ? null : uuid(proof.artifactVersionId);
  const authorizationReference = proof.authorizationReference === null ? null : uuid(proof.authorizationReference);
  const transmissionBindingId = proof.transmissionBindingId === null ? null : uuid(proof.transmissionBindingId);
  const followUpUserId = proof.followUpUserId === null ? null : accountId(proof.followUpUserId);
  if (kind === 'release-package') {
    if (packageEvidenceId !== null || outcome !== null || !artifactVersionId || !authorizationReference
      || typeof artifactSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(artifactSha256) || transmissionBindingId !== null
      || proof.attemptId !== null || providerTransmissionId !== null) accessDenied();
  } else {
    if (!packageEvidenceId || packageEvidenceId === selection.evidenceId || !transmissionBindingId || artifactVersionId !== null
      || artifactSha256 !== null || authorizationReference !== null) accessDenied();
    if (kind === 'transmission'
      ? outcome !== 'NOT_TRANSMITTED' && outcome !== 'TRANSMISSION_UNCONFIRMED' && outcome !== 'SUBMITTED'
      : proof.attemptId === null || outcome !== 'ACCEPTED' && outcome !== 'REJECTED_RETRYABLE' && outcome !== 'REJECTED_FINAL') accessDenied();
    if ((outcome === 'NOT_TRANSMITTED' || outcome === 'REJECTED_RETRYABLE' || outcome === 'REJECTED_FINAL')
      && (!reasonCode || !followUpUserId || !dueAt)) accessDenied();
  }
  return { id: selection.evidenceId, ...scope, returnVersionId: selection.returnVersionId, reviewRevision: selection.reviewRevision,
    kind, packageEvidenceId, outcome, artifactVersionId, artifactSha256, authorizationReference, transmissionBindingId,
    sourceSha256: selection.sourceSha256, custodyId: uuid(proof.custodyId), occurredAt, verifiedByUserId, providerReturnId,
    providerTransmissionId, reasonCode, followUpUserId, dueAt };
}

function followsFilingEvidence(current: Pick<Evidence, 'occurredAt' | 'providerReturnId' | 'providerTransmissionId'>,
  prior: Pick<Evidence, 'occurredAt' | 'providerReturnId' | 'providerTransmissionId'>) {
  return current.occurredAt >= prior.occurredAt
    && (!current.providerReturnId || !prior.providerReturnId || current.providerReturnId === prior.providerReturnId)
    && (!current.providerTransmissionId || !prior.providerTransmissionId || current.providerTransmissionId === prior.providerTransmissionId);
}

async function admitFilingEvidenceSource(tx: Tx, scope: JurisdictionScope, row: ReturnType<typeof verifiedEvidenceRow>,
  attemptId: string | null, policy: ReviewedReturnPolicy) {
  const packet = row.packageEvidenceId ? await readEvidence(tx, scope, row.packageEvidenceId) : null;
  if (packet && (packet.kind !== 'release-package' || packet.returnVersionId !== row.returnVersionId
    || packet.reviewRevision !== row.reviewRevision || packet.verifiedAt > row.occurredAt
    || packet.providerReturnId && row.providerReturnId && packet.providerReturnId !== row.providerReturnId)) {
    changed('FILING_EVIDENCE_CHANGED');
  }
  if (attemptId) {
    // Historical evidence follows the original attempt, even if a new return was approved.
    const [previous] = await tx.select({ outcome: events.outcome, evidenceId: events.evidenceId,
      packageEvidenceId: events.packageEvidenceId, transmissionBindingId: events.transmissionBindingId,
      returnVersionId: events.returnVersionId, reviewRevision: events.reviewRevision }).from(events)
      .where(and(eventScope(scope), eq(events.jurisdiction, scope.jurisdiction), eq(events.attemptId, attemptId)))
      .orderBy(desc(events.revision)).limit(1);
    if (!packet || !previous || previous.packageEvidenceId !== packet.id || previous.transmissionBindingId !== row.transmissionBindingId
      || previous.returnVersionId !== row.returnVersionId || previous.reviewRevision !== row.reviewRevision
      || (row.kind === 'acknowledgment' ? previous.outcome !== 'SUBMITTED'
        : previous.outcome !== 'TRANSMISSION_UNCONFIRMED' || row.outcome === 'TRANSMISSION_UNCONFIRMED')) changed('FILING_EVIDENCE_CHANGED');
    const prior = await readEvidence(tx, scope, previous.evidenceId);
    if (!followsFilingEvidence(row, prior)) changed('FILING_EVIDENCE_CHANGED');
    return sql<boolean>`(${retainedEvidence(scope, packet.id)}) AND (${retainedEvidence(scope, prior.id)})`;
  }
  if (row.transmissionBindingId) {
    const [used] = await tx.select({ present: sql<number>`1` }).from(events)
      .where(and(eventScope(scope), eq(events.jurisdiction, scope.jurisdiction),
        eq(events.transmissionBindingId, row.transmissionBindingId))).limit(1);
    if (used) changed('FILING_EVIDENCE_CHANGED');
  }
  const approval = await readApprovedReturnInTransaction(tx, { taxFilingCaseId: scope.caseId,
    returnVersionId: row.returnVersionId, reviewRevision: row.reviewRevision }, policy);
  if (!approval.record.version.results.some(result => (result.jurisdiction === 'federal' ? 'federal' : result.stateCode) === scope.jurisdiction)) accessDenied();
  return packet ? sql<boolean>`(${approval.currentSourcePredicate}) AND (${retainedEvidence(scope, packet.id)})`
    : approval.currentSourcePredicate;
}

async function insertRegisteredFilingEvidence(tx: Tx, row: ReturnType<typeof verifiedEvidenceRow>, now: Date) {
  const inserted = await tx.execute(sql`INSERT INTO ${evidence}
    (id,case_id,office_id,lane,jurisdiction,return_version_id,review_revision,kind,package_evidence_id,outcome,
      artifact_version_id,artifact_sha256,authorization_reference,transmission_binding_id,source_sha256,custody_id,
      occurred_at,verified_at,verified_by_user_id,provider_return_id,provider_transmission_id,reason_code,follow_up_user_id,due_at)
    VALUES (${row.id},${row.caseId},${row.officeId},${row.lane},${row.jurisdiction},${row.returnVersionId},${row.reviewRevision},
      ${row.kind},${row.packageEvidenceId},${row.outcome},${row.artifactVersionId},${row.artifactSha256},${row.authorizationReference},
      ${row.transmissionBindingId},${row.sourceSha256},${row.custodyId},${row.occurredAt.toISOString()},${now.toISOString()},
      ${row.verifiedByUserId},${row.providerReturnId},${row.providerTransmissionId},${row.reasonCode},${row.followUpUserId},
      ${row.dueAt?.toISOString() ?? null}) ON CONFLICT DO NOTHING RETURNING id`);
  if (inserted.rows.length !== 1) changed('FILING_EVIDENCE_ALREADY_REGISTERED');
}

/** Private operator only. Resolve the native session before starting the
 * transaction. The independent reader verifies custody and provider facts.
 * This operation cannot authorize a signer, create a filing event or transmit. */
export async function registerOfficeManualFilingEvidenceInTransaction(transaction: Tx, binding: CurrentSessionBinding,
  value: unknown, policy?: OfficeManualFilingRegistrarPolicy) {
  const selection = evidenceRegistration(value);
  const registrar = policy?.registrar;
  if (!policy?.reviewedReturn.deployment || policy.reviewedReturn.officeFilingRelease?.officeId !== policy.officeId
    || selection.taxFilingCaseId !== policy.caseId || selection.officeId !== policy.officeId
    || !policy.jurisdictions.includes(selection.jurisdiction) || typeof policy.readVerifiedEvidence !== 'function'
    || registrar?.userId !== binding.userId || !isEvidenceDate(registrar.expiresAt)) accessDenied();
  const scope: JurisdictionScope = { caseId: selection.taxFilingCaseId, officeId: selection.officeId,
    jurisdiction: selection.jurisdiction, lane: 'office' };
  const [actor] = await transaction.select({ id: user.id }).from(user).where(eq(user.id, binding.userId)).for('share');
  if (!actor) accessDenied();
  const guard = await lockResourceSessionAccess(transaction, binding, selectApplicationSessionPolicy);
  await guard.assertCurrent();
  const membership = await lockActiveMembershipForRead(transaction, binding.userId, guard.lockAndAssertCurrent);
  if (membership.revision !== registrar.membershipRevision || membership.role !== registrar.role) accessDenied();
  await lockTaxFilingCase(transaction, scope.caseId, true);
  const authority = sql<boolean>`${registrar.expiresAt.toISOString()}::timestamptz > clock_timestamp()`;
  await guard.assertCurrent(authority);
  const verified = await policy.readVerifiedEvidence(transaction, selection);
  if (!verified?.proof || !verified.current) accessDenied();
  const now = await databaseNow(transaction);
  const row = verifiedEvidenceRow(selection, verified.proof, scope, binding.userId, now);
  const completion = sql<boolean>`(${authority}) AND (${verified.current})`;
  await guard.assertCurrent(completion);

  const [stored] = await transaction.select().from(evidence).where(eq(evidence.id, row.id)).limit(1);
  if (stored) {
    const { verifiedAt, revokedAt, ...saved } = stored;
    if (canonicalGuidedJson(saved) !== canonicalGuidedJson(row)) changed('REQUEST_KEY_REUSED');
    if (revokedAt !== null) accessDenied();
    await guard.assertCurrent(completion);
    return { evidenceId: row.id, kind: row.kind, verifiedAt: verifiedAt.toISOString() };
  }
  const [sameSource] = await transaction.select({ id: evidence.id }).from(evidence).where(and(evidenceScope(scope),
    eq(evidence.kind, row.kind), eq(evidence.custodyId, row.custodyId))).limit(1);
  if (sameSource) changed('FILING_EVIDENCE_ALREADY_REGISTERED');
  const source = await admitFilingEvidenceSource(transaction, scope, row,
    verified.proof.attemptId === null ? null : uuid(verified.proof.attemptId), policy.reviewedReturn);
  const current = sql<boolean>`(${completion}) AND (${source})`;
  await guard.assertCurrent(current);
  await insertRegisteredFilingEvidence(transaction, row, now);
  await guard.assertCurrent(current);
  return { evidenceId: row.id, kind: row.kind, verifiedAt: now.toISOString() };
}

function project(event: Event) {
  return { eventId: event.id, taxFilingCaseId: event.caseId, jurisdiction: event.jurisdiction, lane: event.lane,
    revision: event.revision, requestId: event.requestId, action: event.action, outcome: event.outcome,
    evidenceId: event.evidenceId, packageEvidenceId: event.packageEvidenceId,
    attemptId: event.attemptId, attemptNumber: event.attemptNumber, previousAttemptId: event.previousAttemptId,
    returnVersionId: event.returnVersionId, reviewRevision: event.reviewRevision, recordedAt: event.recordedAt.toISOString() };
}

/** Called inside the admitted Dashboard read. Rehearsal and uncertain evidence
 * never become a verified-agency status. Older jurisdiction history can stay
 * visible, but its transmission retains its own approved version. */
export async function readDashboardManualFilingInTransaction(tx: Tx, binding: CurrentSessionBinding,
  assertCurrent: (predicate?: SQL<boolean>) => Promise<unknown>,
  selection: { taxFilingCaseId: string; returnVersionId: string; reviewRevision: number }, policy?: ManualFilingDashboardPolicy) {
  const caseId = selection.taxFilingCaseId;
  if (!policy || policy.lane !== 'office' || !policy.reviewedReturn.deployment || policy.caseId !== caseId
    || policy.reviewedReturn.officeFilingRelease?.officeId !== policy.officeId) return undefined;
  const clientAccess = and(eq(taxFilingCase.id, caseId), eq(taxFilingCase.createdByUserId, binding.userId),
    eq(taxFilingCaseClientAccess.taxFilingCaseId, taxFilingCase.id), eq(taxFilingCaseClientAccess.userId, binding.userId),
    isNull(taxFilingCaseClientAccess.revokedAt));
  const [member] = await tx.select({ revision: taxFilingCaseClientAccess.revision }).from(taxFilingCase)
    .innerJoin(taxFilingCaseClientAccess, clientAccess).limit(1);
  const grantId = member && await readCurrentReviewedReturnClientGrantInTransaction(tx, caseId, binding.userId);
  if (!member || !grantId) return undefined;
  const approved = await readApprovedReturnInTransaction(tx, selection, policy.reviewedReturn);
  const scope = { caseId, officeId: policy.officeId, lane: policy.lane };
  const jurisdictions = approved.record.version.results.map(result => result.jurisdiction === 'federal' ? 'federal' : result.stateCode)
    .filter(jurisdiction => policy.jurisdictions.includes(jurisdiction));
  if (!jurisdictions.length) return undefined;
  const historical = await tx.selectDistinctOn([events.jurisdiction]).from(events).where(and(eventScope(scope),
    inArray(events.jurisdiction, jurisdictions), isNotNull(events.attemptId)))
    .orderBy(events.jurisdiction, desc(events.attemptNumber), desc(events.revision));
  const result: VerifiedAgencyJurisdiction[] = [];
  const currentProofs: SQL<boolean>[] = [];
  for (const row of historical) {
    if (!row.attemptId || !row.outcome || row.outcome === 'TRANSMISSION_UNCONFIRMED') continue;
    const [proof] = await tx.select({ id: evidence.id }).from(evidence)
      .where(evidencePredicate(row, row.evidenceId)).limit(1);
    if (!proof) continue;
    let transmission: VerifiedAgencyJurisdiction['transmission'] = null;
    if (row.outcome !== 'NOT_TRANSMITTED') {
      const [sent] = await tx.select({ id: evidence.id, occurredAt: evidence.occurredAt }).from(events)
        .innerJoin(evidence, eq(evidence.id, events.evidenceId)).where(and(eventScope(scope),
          eq(events.attemptId, row.attemptId), eq(events.jurisdiction, row.jurisdiction), eq(events.outcome, 'SUBMITTED'),
          currentEvidence(row))).orderBy(desc(events.revision)).limit(1);
      if (!sent) continue;
      transmission = { returnVersionId: row.returnVersionId, reviewRevision: row.reviewRevision, transmittedAt: sent.occurredAt.toISOString() };
      currentProofs.push(retainedEvidence(row, sent.id));
    }
    currentProofs.push(retainedEvidence(row, row.evidenceId));
    const status = row.outcome === 'NOT_TRANSMITTED' ? 'VALIDATION_FAILED' : row.outcome;
    result.push({ jurisdiction: row.jurisdiction === 'federal' ? { kind: 'federal' } : { kind: 'state', stateCode: row.jurisdiction },
      approval: { returnVersionId: row.returnVersionId, reviewRevision: row.reviewRevision },
      status, attemptNumber: row.attemptNumber, recordedAt: row.recordedAt.toISOString(), transmission,
      nextAction: status === 'SUBMITTED' ? 'await-acknowledgment'
        : ['REJECTED_RETRYABLE', 'VALIDATION_FAILED'].includes(status) ? 'staff-correction'
          : status === 'REJECTED_FINAL' ? 'staff-follow-up' : 'none' });
  }
  if (!result.length) return undefined;
  await assertCurrent(sql<boolean>`EXISTS (SELECT 1 FROM ${taxFilingCase} JOIN ${taxFilingCaseClientAccess}
    ON ${clientAccess} AND ${taxFilingCaseClientAccess.revision} = ${member.revision})
    AND (${reviewedReturnClientGrantPredicate(caseId, binding.userId, grantId)})
    AND (${sql.join([approved.currentSourcePredicate, ...currentProofs], sql`) AND (`)})`);
  result.sort((left, right) => left.jurisdiction.kind === right.jurisdiction.kind ? 0 : left.jurisdiction.kind === 'federal' ? -1 : 1);
  return { source: 'verified-agency' as const, taxFilingCaseId: caseId, jurisdictions: result };
}

function actionFor(kind: Evidence['kind']): Action {
  if (kind === 'release-package') return 'confirm-check';
  return kind === 'transmission' ? 'record-transmission' : 'record-acknowledgment';
}

type EvidenceCommand = Pick<ReturnType<typeof parseCommand>, 'action' | 'attemptId' | 'previousAttemptId'>;

async function stageEvidence(tx: Tx, scope: JurisdictionScope, record: Evidence, grant: Grant, command: EvidenceCommand,
  policy: ManualFilingPolicy, id: string, founder: boolean, admitted?: Approval) {
  const packageEvidenceId = record.kind === 'release-package' ? record.id : record.packageEvidenceId;
  if (!packageEvidenceId) accessDenied();

  let attemptId: string | null = null, attemptNumber: number | null = null, previousAttemptId: string | null = null;
  let completion = retainedEvidence(scope, record.id);
  if (command.action === 'confirm-check') {
    const [checked] = await tx.select({ id: events.id }).from(events).where(and(eq(events.packageEvidenceId, packageEvidenceId),
      eq(events.actorUserId, grant.userId), eq(events.action, 'confirm-check'))).limit(1);
    if (checked) changed('FILING_CHECK_ALREADY_RECORDED');
    completion = await authorizeNewCheckOrAttempt(tx, record, policy, admitted);
  } else if (command.attemptId) {
    const previous = await latestAttemptEvent(tx, scope, command.attemptId);
    const [start] = await tx.select().from(events).where(and(eventScope(scope), eq(events.jurisdiction, scope.jurisdiction),
      eq(events.id, command.attemptId), eq(events.attemptId, command.attemptId))).limit(1);
    if (!previous || !start || !start.attemptNumber || start.packageEvidenceId !== packageEvidenceId
      || start.transmissionBindingId !== record.transmissionBindingId || start.returnVersionId !== record.returnVersionId
      || start.reviewRevision !== record.reviewRevision) changed('FILING_EVIDENCE_CHANGED');
    if (command.action === 'record-acknowledgment' ? previous.outcome !== 'SUBMITTED'
      : previous.outcome !== 'TRANSMISSION_UNCONFIRMED' || record.outcome === 'TRANSMISSION_UNCONFIRMED') {
      changed('FILING_EVIDENCE_CHANGED');
    }
    const earlierProof = await readEvidence(tx, scope, previous.evidenceId);
    if (!followsFilingEvidence(record, earlierProof)) changed('FILING_EVIDENCE_CHANGED');
    const proofs = [completion, retainedEvidence(scope, packageEvidenceId), retainedEvidence(scope, previous.evidenceId)];
    if (start.id !== previous.id) proofs.push(retainedEvidence(scope, start.evidenceId));
    if (command.action === 'record-acknowledgment') {
      // An independent recorder needs only reconciliation access. A founder
      // recording their own transmission must retain both exact permissions.
      const releases = new Set([start, previous].filter(event => event.actorUserId === grant.userId).map(event => event.grantId));
      if (releases.size && !founder) accessDenied();
      for (const id of releases) proofs.push(grantPredicate({ ...grant, id, scope: 'release' }));
    }
    completion = sql<boolean>`(${sql.join(proofs, sql`) AND (`)})`;
    await assertPredicate(tx, completion);
    [attemptId, attemptNumber, previousAttemptId] = [start.id, start.attemptNumber, start.previousAttemptId];
  } else {
    const previous = await latestAttemptEvent(tx, scope);
    if ((previous?.attemptId ?? null) !== command.previousAttemptId || previous
      && (previous.outcome !== 'NOT_TRANSMITTED' && previous.outcome !== 'REJECTED_RETRYABLE'
        || previous.transmissionBindingId === record.transmissionBindingId
        || previous.outcome === 'REJECTED_RETRYABLE' && previous.reviewRevision >= record.reviewRevision)) changed('FILING_HISTORY_CHANGED');
    const packet = await readEvidence(tx, scope, packageEvidenceId);
    if (record.returnVersionId !== packet.returnVersionId || record.reviewRevision !== packet.reviewRevision
      || record.occurredAt < packet.verifiedAt) changed('FILING_EVIDENCE_CHANGED');
    const authority = await authorizeNewCheckOrAttempt(tx, packet, policy, admitted);
    const check = releaseCheck(grant, packageEvidenceId, record.occurredAt);
    completion = sql<boolean>`(${completion}) AND (${authority}) AND (${check})`;
    if (previous) completion = sql<boolean>`(${completion}) AND (${retainedEvidence(scope, previous.evidenceId)})`;
    await assertPredicate(tx, completion);
    [attemptId, attemptNumber, previousAttemptId] = [id, (previous?.attemptNumber ?? 0) + 1, previous?.attemptId ?? null];
  }
  return { completion, packageEvidenceId, attemptId, attemptNumber, previousAttemptId };
}

async function readOffers(tx: Tx, scope: JurisdictionScope, policy: ManualFilingPolicy, admitted: Approval,
  currentGrants: readonly Grant[], founder: boolean) {
  const latest = await latestAttemptEvent(tx, scope);
  const { returnVersionId } = admitted.record.version, { reviewRevision } = admitted.record;
  const allowed = Object.entries(grantScopes).filter(([, scopes]) => currentGrants.some(grant => [...scopes].includes(grant.scope)))
    .map(([action]) => kinds[action as Action]);
  const rows = await tx.select(evidenceColumns).from(evidence).where(and(evidenceScope(scope),
    isNull(evidence.revokedAt), sql`${evidence.verifiedAt} <= clock_timestamp()`, inArray(evidence.kind, allowed),
    or(and(eq(evidence.returnVersionId, returnVersionId), eq(evidence.reviewRevision, reviewRevision)),
      latest?.transmissionBindingId ? eq(evidence.transmissionBindingId, latest.transmissionBindingId) : undefined),
    or(eq(evidence.kind, 'release-package'), sql`NOT EXISTS (
      SELECT 1 FROM ${events} WHERE ${events.evidenceId} = ${evidence.id} AND ${events.action} <> 'confirm-check')`)))
    .orderBy(desc(evidence.verifiedAt), desc(evidence.id)).limit(12);
  const offers = new Map<Action, { offer: {
    action: Action; evidenceId: string; expectedGrantId: string; returnVersionId: string; reviewRevision: number;
    attemptId: string | null; previousAttemptId: string | null; outcome: Evidence['outcome'];
  }; completion: SQL<boolean> }>();
  for (const row of rows) {
    const action = actionFor(row.kind);
    if (offers.has(action)) continue;
    const grant = action === 'confirm-check'
      ? currentGrants.find(candidate => candidate.scope === 'release') ?? currentGrants.find(candidate => candidate.scope === 'check')
      : currentGrants.find(candidate => candidate.scope === (action === 'record-transmission' ? 'release' : 'reconcile'));
    if (!grant) continue;
    const attemptId = action !== 'confirm-check' && latest?.transmissionBindingId === row.transmissionBindingId
      ? latest?.attemptId ?? null : null;
    if (action === 'record-acknowledgment' && !attemptId) continue;
    const previousAttemptId = action === 'record-transmission' && !attemptId ? latest?.attemptId ?? null : null;
    try {
      const staged = await stageEvidence(tx, scope, row, grant, { action, attemptId, previousAttemptId }, policy, row.id, founder, admitted);
      offers.set(action, { offer: { action, evidenceId: row.id, expectedGrantId: grant.id, attemptId, previousAttemptId,
        returnVersionId: row.returnVersionId, reviewRevision: row.reviewRevision, outcome: row.outcome }, completion: staged.completion });
    } catch (error) {
      if (!isAPIError(error) || ![403, 409].includes(error.statusCode)) throw error;
    }
  }
  return [...offers.values()];
}

/** An exact approval pointer for filing staff. The jurisdiction read and
 * commands still evaluate the retained attempt and current signer authority. */
export function readStaffManualFilingEntry(headers: Headers, value: unknown, policy: ManualFilingPolicy) {
  const row = exact(value, entryFields), scope = selectedCase(uuid(row.taxFilingCaseId), policy);
  const submissionId = uuid(row.submissionId), expectedViewer = viewer(row);
  if (!policy.jurisdictions.length || policy.jurisdictions.length > 60) accessDenied();
  let completion: SQL<boolean> | undefined;
  return withWorkspaceActor(headers, { expectedViewer, async completionCheck() {
    if (!completion) accessDenied();
    return completion;
  } }, async ({ transaction: tx, binding, membership }) => {
    await lockTaxFilingCase(tx, scope.caseId, false);
    if (!membership) accessDenied();
    const active = await tx.select(grantColumns).from(grants).where(and(currentGrant(scope, binding.userId, membership.revision),
      inArray(grants.jurisdiction, [...policy.jurisdictions]),
      membership.role === 'admin' ? undefined : inArray(grants.scope, ['check', 'reconcile'])));
    if (!active.length) accessDenied();
    const { record, currentSourcePredicate } = await readApprovedReturnInTransaction(tx, {
      taxFilingCaseId: scope.caseId, sourceSubmissionId: submissionId,
    }, policy.reviewedReturn);
    const admitted = new Set(active.map(grant => grant.jurisdiction));
    const jurisdictions = record.version.results.map(result => result.jurisdiction === 'federal' ? 'federal' : result.stateCode)
      .filter(jurisdiction => admitted.has(jurisdiction));
    if (!jurisdictions.length) accessDenied();
    const retainedGrants = jurisdictions.map(jurisdiction => {
      const alternatives = active.filter(grant => grant.jurisdiction === jurisdiction).map(grantPredicate);
      return sql<boolean>`(${sql.join(alternatives, sql` OR `)})`;
    });
    completion = sql<boolean>`(${sql.join([currentSourcePredicate, ...retainedGrants], sql`) AND (`)})`;
    return { viewer: expectedViewer, taxFilingCaseId: scope.caseId, submissionId, returnVersionId: record.version.returnVersionId,
      reviewRevision: record.reviewRevision, jurisdictions };
  });
}

export function readStaffManualFiling(headers: Headers, value: unknown, policy: ManualFilingPolicy) {
  const row = exact(value, readFields), scope = selectedScope(row, policy), expectedViewer = viewer(row);
  const returnVersionId = uuid(row.returnVersionId);
  const reviewRevision = row.reviewRevision;
  if (typeof reviewRevision !== 'number' || !Number.isInteger(reviewRevision) || reviewRevision < 1 || reviewRevision > 2_147_483_647) invalidInput();
  let completion: SQL<boolean> | undefined;
  return withWorkspaceActor(headers, { expectedViewer, async completionCheck() {
    if (!completion) accessDenied();
    return completion;
  } }, async ({ transaction: tx, binding, membership }) => {
    await lockTaxFilingCase(tx, scope.caseId, false);
    if (!membership) accessDenied();
    const grantsForViewer = await tx.select(grantColumns).from(grants).where(and(currentGrant(scope, binding.userId, membership.revision),
      membership.role === 'admin' ? undefined : inArray(grants.scope, ['check', 'reconcile']))).limit(3);
    if (!grantsForViewer.length) accessDenied();
    const approval = await readApprovedReturnInTransaction(tx, { taxFilingCaseId: scope.caseId, returnVersionId, reviewRevision }, policy.reviewedReturn);
    const history = await tx.select().from(events).where(and(eventScope(scope), eq(events.jurisdiction, scope.jurisdiction)))
      .orderBy(desc(events.revision)).limit(50);
    const offers = await readOffers(tx, scope, policy, approval, grantsForViewer, membership.role === 'admin');
    completion = sql<boolean>`(${sql.join([approval.currentSourcePredicate, ...grantsForViewer.map(grantPredicate),
      ...offers.map(item => item.completion)], sql`) AND (`)})`;
    return { viewer: expectedViewer, taxFilingCaseId: scope.caseId, jurisdiction: scope.jurisdiction, lane: scope.lane,
      returnVersionId, reviewRevision, revision: await latestRevision(tx, scope), grants: grantsForViewer.map(({ id, scope }) => ({ id, scope })),
      history: history.map(project), offers: offers.map(item => item.offer) };
  });
}

/** Record only evidence admitted by the registry. A request body cannot
 * claim transmission, signer completion or an agency outcome. */
export function recordManualFilingEvidence(headers: Headers, value: unknown, policy: ManualFilingPolicy) {
  const row = exact(value, commandFields), scope = selectedScope(row, policy), command = parseCommand(row), expectedViewer = viewer(row);
  const hash = createHash('sha256').update(canonicalGuidedJson({ scope, ...command, expectedViewer })).digest('hex');
  let grant: Grant | undefined, completion: SQL<boolean> | undefined;
  return withWorkspaceActor(headers, { write: true, admin: command.action === 'record-transmission', expectedViewer, async completionCheck() {
    if (!grant) accessDenied();
    return completion ? sql<boolean>`(${grantPredicate(grant)}) AND (${completion})` : grantPredicate(grant);
  } }, async context => {
    const { transaction: tx, binding, membership } = context;
    await lockTaxFilingCase(tx, scope.caseId, true);
    await context.assertLive();
    if (!membership) accessDenied();
    [grant] = await tx.select(grantColumns).from(grants).where(and(currentGrant(scope, binding.userId, membership.revision),
      eq(grants.id, command.expectedGrantId), inArray(grants.scope, [...grantScopes[command.action]]))).limit(1);
    if (!grant || grant.scope === 'release' && membership.role !== 'admin') accessDenied();
    const replay = async () => {
      const [prior] = await tx.select().from(events).where(and(eq(events.actorUserId, binding.userId),
        eq(events.requestId, command.requestId))).limit(1);
      if (prior && (prior.caseId !== scope.caseId || prior.lane !== scope.lane || prior.officeId !== scope.officeId
        || prior.actorSessionId !== binding.sessionId || prior.payloadHash !== hash)) changed('REQUEST_KEY_REUSED');
      return prior;
    };
    const prior = await replay();
    if (prior) return project(prior);
    const revision = await latestRevision(tx, scope);
    if (revision !== command.expectedRevision) changed('FILING_HISTORY_CHANGED');
    const record = await readEvidence(tx, scope, command.evidenceId);
    if (record.kind !== kinds[command.action]) accessDenied();
    const id = randomUUID();
    const staged = await stageEvidence(tx, scope, record, grant, command, policy, id, membership.role === 'admin');
    const { packageEvidenceId, attemptId, attemptNumber, previousAttemptId } = staged;
    completion = staged.completion;
    const inserted = await tx.execute(sql`INSERT INTO ${events}
      (id,case_id,office_id,lane,jurisdiction,revision,package_evidence_id,evidence_id,return_version_id,review_revision,
       grant_id,action,outcome,attempt_id,attempt_number,previous_attempt_id,transmission_binding_id,actor_user_id,actor_session_id,request_id,payload_hash)
      VALUES (${id},${scope.caseId},${scope.officeId},${scope.lane},${scope.jurisdiction},${revision + 1},${packageEvidenceId},
       ${record.id},${record.returnVersionId},${record.reviewRevision},${grant.id},${command.action},${record.outcome},${attemptId},
       ${attemptNumber},${previousAttemptId},${record.transmissionBindingId},${binding.userId},${binding.sessionId},${command.requestId},${hash})
      ON CONFLICT DO NOTHING RETURNING id`);
    if (inserted.rows.length !== 1) changed('FILING_EVIDENCE_ALREADY_RECORDED');
    const [saved] = await tx.select().from(events).where(eq(events.id, id)).limit(1);
    if (!saved) changed('FILING_EVIDENCE_ALREADY_RECORDED');
    return project(saved);
  });
}
