import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { isAPIError } from 'better-auth/api';
import { and, desc, eq, inArray, isNull, lt, ne, notExists, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { filingPracticeArtifact, filingPracticeEvent, filingPracticeGrant } from '../../database/tax-filing-case-filing';
import { reviewedReturnEvent } from '../../database/tax-filing-case-reviewed-return';
import { taxFilingCase, taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import type { CurrentSessionBinding } from '../authentication/current-session';
import type { lockDashboardSessionAccess } from '../authentication/session-access';
import { withWorkspaceActor } from '../staff-workspace/access';
import type { ClientFilingSummary, FilingJurisdiction, FilingNextAction, FilingObservationOption, FilingReleaseOption, FilingViewer,
  PracticeFilingCommand, PracticeFilingReceipt, StaffFilingHistory } from '../../features/tax-filing-cases/filing-attempt-contract';
import { canonicalGuidedJson } from './intake-guided';
import { readApprovedReturnInTransaction, readCurrentReviewedReturnClientGrantInTransaction, reviewedReturnClientGrantPredicate,
  type ReviewedReturnPolicy } from './reviewed-return';
import { accessDenied, changed, invalidInput, lockTaxFilingCase, uuid, type TaxFilingCaseTransaction } from './transactions';

type Tx = TaxFilingCaseTransaction;
type Grant = typeof filingPracticeGrant.$inferSelect;
type Artifact = typeof filingPracticeArtifact.$inferSelect;
type Event = typeof filingPracticeEvent.$inferSelect;
type NewEvent = typeof filingPracticeEvent.$inferInsert;
type ClientGuard = NonNullable<Awaited<ReturnType<typeof lockDashboardSessionAccess>>['assertCurrent']>;
export type PracticeFilingPolicy = Pick<ReviewedReturnPolicy, 'practiceCases' | 'filingPracticeEnabled' | 'filingUpdateNotice'>;
export type FilingUpdatePublication = Readonly<{
  filingEventId: string;
  taxFilingCaseId: string;
  clientGrantId: string;
  recipientUserId: string;
  membershipRevision: number;
  recipientEmail: string;
  locale: 'en' | 'sw';
  origin: string;
}>;
const historyPageSize = 40;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidInput();
  return value as Record<string, unknown>;
}

function exact(row: Record<string, unknown>, keys: readonly string[]) {
  if (Object.keys(row).length !== keys.length || !keys.every(key => Object.hasOwn(row, key))) invalidInput();
}

function opaque(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value || value.length > max || value.trim() !== value || !value.isWellFormed()
    || /\p{Cc}/u.test(value)) invalidInput();
  return value;
}

function revision(value: unknown, minimum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > 2_147_483_647) invalidInput();
  return value;
}

function isoTime(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) invalidInput();
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) invalidInput();
  return value;
}

const viewerKeys = ['taxFilingCaseId', 'expectedViewerUserId', 'expectedViewerSessionId'] as const;
function viewer(row: Record<string, unknown>): FilingViewer {
  return { taxFilingCaseId: uuid(row.taxFilingCaseId), expectedViewerUserId: opaque(row.expectedViewerUserId, 256),
    expectedViewerSessionId: opaque(row.expectedViewerSessionId, 256) };
}

function jurisdiction(value: unknown): FilingJurisdiction {
  const row = object(value);
  if (row.kind === 'federal') { exact(row, ['kind']); return { kind: 'federal' }; }
  exact(row, ['kind', 'stateCode']);
  if (row.kind !== 'state' || typeof row.stateCode !== 'string' || !/^[A-Z]{2}$/.test(row.stateCode)) invalidInput();
  return { kind: 'state', stateCode: row.stateCode };
}

function parseCommand(value: unknown): PracticeFilingCommand {
  const row = object(value), common = [...viewerKeys, 'requestId', 'expectedRevision', 'expectedGrantId', 'jurisdiction', 'action'];
  const base = { ...viewer(row), requestId: uuid(row.requestId), expectedRevision: revision(row.expectedRevision, 0),
    expectedGrantId: uuid(row.expectedGrantId), jurisdiction: jurisdiction(row.jurisdiction) };
  const followUp = () => {
    const reason = opaque(row.reason, 500);
    if (Buffer.byteLength(reason) > 1024) invalidInput();
    return { reason, practiceDueAt: isoTime(row.practiceDueAt) };
  };
  if (row.action === 'observe') {
    const keys = [...common, 'attemptId', 'evidenceReference', 'occurredAt', 'outcome'];
    const observed = { ...base, action: 'observe' as const, attemptId: uuid(row.attemptId),
      evidenceReference: uuid(row.evidenceReference), occurredAt: isoTime(row.occurredAt) };
    if (row.outcome === 'ACCEPTED') { exact(row, keys); return { ...observed, outcome: row.outcome }; }
    if (row.outcome !== 'REJECTED_RETRYABLE' && row.outcome !== 'REJECTED_FINAL') invalidInput();
    exact(row, [...keys, 'reason', 'practiceDueAt']);
    return { ...observed, outcome: row.outcome, ...followUp() };
  }
  if (row.action !== 'release' && row.action !== 'validation-failed') invalidInput();
  const keys = [...common, 'returnVersionId', 'reviewRevision', 'artifactVersionId', 'previousAttemptId'];
  exact(row, row.action === 'release' ? keys : [...keys, 'reason', 'practiceDueAt']);
  const start = { ...base, returnVersionId: uuid(row.returnVersionId), reviewRevision: revision(row.reviewRevision, 1),
    artifactVersionId: uuid(row.artifactVersionId), previousAttemptId: row.previousAttemptId === null ? null : uuid(row.previousAttemptId) };
  return row.action === 'release' ? { ...start, action: row.action } : { ...start, action: row.action, ...followUp() };
}

const key = (value: FilingJurisdiction) => value.kind === 'federal' ? 'federal' : value.stateCode;
const projectJurisdiction = (value: string): FilingJurisdiction => value === 'federal' ? { kind: 'federal' } : { kind: 'state', stateCode: value };
function practiceJurisdictions(policy: PracticeFilingPolicy, caseId: string): string[] | undefined {
  if (policy.filingPracticeEnabled !== true) return;
  const selected = policy.practiceCases.filter(entry => entry.taxFilingCaseId === caseId);
  if (selected.length !== 1) return;
  return ['federal', ...selected[0].requiredStateCodes];
}

function activeGrant(caseId: string, userId: string, membershipRevision: number, scopes: Grant['scope'][]) {
  return and(eq(filingPracticeGrant.caseId, caseId), eq(filingPracticeGrant.userId, userId),
    eq(filingPracticeGrant.membershipRevision, membershipRevision), inArray(filingPracticeGrant.scope, scopes),
    isNull(filingPracticeGrant.revokedAt), sql`${filingPracticeGrant.grantedAt} <= clock_timestamp()
      AND ${filingPracticeGrant.expiresAt} > clock_timestamp()`);
}

export function filingHistoryStaffGrantPredicate(caseId: string, userId: string, membershipRevision: number,
  role: 'admin' | 'staff'): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${filingPracticeGrant} WHERE ${activeGrant(caseId, userId, membershipRevision,
    role === 'admin' ? ['release', 'reconcile'] : ['reconcile'])})`;
}

async function grants(tx: Tx, caseId: string, userId: string, membershipRevision: number, scopes: Grant['scope'][]) {
  const rows = await tx.select().from(filingPracticeGrant).where(activeGrant(caseId, userId, membershipRevision, scopes)).limit(3);
  if (!rows.length || new Set(rows.map(row => row.scope)).size !== rows.length) accessDenied();
  return rows;
}

function grantPredicate(grant: Grant): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${filingPracticeGrant} WHERE ${and(eq(filingPracticeGrant.id, grant.id),
    activeGrant(grant.caseId, grant.userId, grant.membershipRevision, [grant.scope]))})`;
}

function artifactReadiness() {
  return and(isNull(filingPracticeArtifact.revokedAt),
    sql`${filingPracticeArtifact.checkedAt} <= clock_timestamp() AND ${filingPracticeArtifact.expiresAt} > clock_timestamp()`);
}

export function readyPracticeFilingArtifact(artifact: Pick<Artifact, 'artifactVersionId' | 'caseId' | 'jurisdiction'
  | 'returnVersionId' | 'reviewRevision' | 'sha256' | 'authorizationReference'>): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${filingPracticeArtifact} WHERE ${and(
    eq(filingPracticeArtifact.artifactVersionId, artifact.artifactVersionId), eq(filingPracticeArtifact.caseId, artifact.caseId),
    eq(filingPracticeArtifact.jurisdiction, artifact.jurisdiction), eq(filingPracticeArtifact.returnVersionId, artifact.returnVersionId),
    eq(filingPracticeArtifact.reviewRevision, artifact.reviewRevision), eq(filingPracticeArtifact.sha256, artifact.sha256),
    eq(filingPracticeArtifact.authorizationReference, artifact.authorizationReference), artifactReadiness())})`;
}

function nextAction(event: Pick<Event, 'action' | 'status'>): FilingNextAction {
  if (event.action === 'evidence-conflict') return 'staff-follow-up';
  if (event.status === 'SUBMITTED') return 'await-acknowledgment';
  if (event.status === 'VALIDATION_FAILED' || event.status === 'REJECTED_RETRYABLE') return 'staff-correction';
  return event.status === 'REJECTED_FINAL' ? 'staff-follow-up' : 'none';
}

function receipt(event: Event, artifact: Artifact): PracticeFilingReceipt {
  return { eventId: event.id, requestId: event.requestId, taxFilingCaseId: event.caseId, revision: event.revision,
    jurisdiction: projectJurisdiction(event.jurisdiction), attemptId: event.attemptId, attemptNumber: event.attemptNumber,
    previousAttemptId: event.previousAttemptId, returnVersionId: artifact.returnVersionId, reviewRevision: artifact.reviewRevision,
    artifactVersionId: artifact.artifactVersionId, artifactSha256: artifact.sha256, action: event.action, status: event.status,
    reportedStatus: event.reportedStatus, reason: event.reason, evidenceReference: event.evidenceReference,
    practiceDueAt: event.practiceDueAt?.toISOString() ?? null, occurredAt: event.occurredAt.toISOString(),
    recordedAt: event.recordedAt.toISOString(), actorUserId: event.actorUserId, nextAction: nextAction(event) };
}

function joinArtifact() {
  return and(eq(filingPracticeArtifact.caseId, filingPracticeEvent.caseId), eq(filingPracticeArtifact.jurisdiction, filingPracticeEvent.jurisdiction),
    eq(filingPracticeArtifact.artifactVersionId, filingPracticeEvent.artifactVersionId));
}

async function latestRevision(tx: Tx, caseId: string) {
  const [latest] = await tx.select({ revision: filingPracticeEvent.revision }).from(filingPracticeEvent)
    .where(eq(filingPracticeEvent.caseId, caseId)).orderBy(desc(filingPracticeEvent.revision)).limit(1);
  return latest?.revision ?? 0;
}

async function summary(tx: Tx, caseId: string, scopes: string[], includeApproval = false): Promise<ClientFilingSummary | null> {
  const rows = await tx.selectDistinctOn([filingPracticeEvent.jurisdiction], { jurisdiction: filingPracticeEvent.jurisdiction,
    returnVersionId: filingPracticeEvent.returnVersionId, reviewRevision: filingPracticeEvent.reviewRevision,
    attemptNumber: filingPracticeEvent.attemptNumber, status: filingPracticeEvent.status,
    action: filingPracticeEvent.action, recordedAt: filingPracticeEvent.recordedAt }).from(filingPracticeEvent)
    .where(and(eq(filingPracticeEvent.caseId, caseId), inArray(filingPracticeEvent.jurisdiction, scopes)))
    .orderBy(filingPracticeEvent.jurisdiction, desc(filingPracticeEvent.attemptNumber), desc(filingPracticeEvent.revision));
  if (!rows.length) return null;
  return { taxFilingCaseId: caseId, jurisdictions: scopes.map(scope => {
    const row = rows.find(entry => entry.jurisdiction === scope);
    return { jurisdiction: projectJurisdiction(scope), status: row?.status ?? 'NOT_CREATED', attemptNumber: row?.attemptNumber ?? null,
      ...(includeApproval && row ? { approval: { returnVersionId: row.returnVersionId, reviewRevision: row.reviewRevision } } : {}),
      recordedAt: row?.recordedAt.toISOString() ?? null, nextAction: row ? nextAction(row) : 'none' };
  }) };
}

function canStartAfter(previous?: Pick<Event, 'action' | 'status'>) {
  return !previous || previous.action !== 'evidence-conflict'
    && (previous.status === 'VALIDATION_FAILED' || previous.status === 'REJECTED_RETRYABLE');
}

function correctedArtifact(artifact: Artifact, rejected?: Artifact) {
  return !rejected || rejected.returnVersionId !== artifact.returnVersionId
    && rejected.artifactVersionId !== artifact.artifactVersionId && rejected.sha256 !== artifact.sha256
    && rejected.authorizationReference !== artifact.authorizationReference;
}

async function currentReleaseOptions(tx: Tx, caseId: string, scopes: string[], policy: PracticeFilingPolicy) {
  const empty: { options: FilingReleaseOption[]; predicate?: SQL<boolean> } = { options: [] };
  const [latest] = await tx.select({ returnVersionId: reviewedReturnEvent.returnVersionId,
    reviewRevision: reviewedReturnEvent.reviewRevision, phase: reviewedReturnEvent.phase }).from(reviewedReturnEvent)
    .where(eq(reviewedReturnEvent.caseId, caseId)).orderBy(desc(reviewedReturnEvent.reviewRevision)).limit(1);
  if (latest?.phase !== 'approved') return empty;
  const approved = await readApprovedReturnInTransaction(tx, { taxFilingCaseId: caseId, ...latest }, policy).catch(error => {
    if (isAPIError(error) && [403, 409].includes(error.statusCode)) return null;
    throw error;
  });
  if (!approved) return empty;

  const scopeCondition = and(eq(filingPracticeEvent.caseId, caseId), inArray(filingPracticeEvent.jurisdiction, scopes));
  const previous = await tx.selectDistinctOn([filingPracticeEvent.jurisdiction], { event: filingPracticeEvent, artifact: filingPracticeArtifact })
    .from(filingPracticeEvent).innerJoin(filingPracticeArtifact, joinArtifact()).where(scopeCondition)
    .orderBy(filingPracticeEvent.jurisdiction, desc(filingPracticeEvent.attemptNumber), desc(filingPracticeEvent.revision));
  const eligibleScopes = scopes.filter(scope => canStartAfter(previous.find(row => row.event.jurisdiction === scope)?.event));
  if (!eligibleScopes.length) return empty;
  const retryable = previous.filter(row => row.event.status === 'VALIDATION_FAILED').map(row => row.event.jurisdiction);
  const earlierRejections = retryable.length ? await tx.selectDistinctOn([filingPracticeEvent.jurisdiction], { artifact: filingPracticeArtifact })
    .from(filingPracticeEvent).innerJoin(filingPracticeArtifact, joinArtifact()).where(and(scopeCondition,
      inArray(filingPracticeEvent.jurisdiction, retryable), eq(filingPracticeEvent.action, 'observe'), eq(filingPracticeEvent.status, 'REJECTED_RETRYABLE')))
    .orderBy(filingPracticeEvent.jurisdiction, desc(filingPracticeEvent.attemptNumber)) : [];
  const artifacts = await tx.select().from(filingPracticeArtifact).where(and(eq(filingPracticeArtifact.caseId, caseId),
    inArray(filingPracticeArtifact.jurisdiction, eligibleScopes), eq(filingPracticeArtifact.returnVersionId, latest.returnVersionId),
    eq(filingPracticeArtifact.reviewRevision, latest.reviewRevision), artifactReadiness()))
    .orderBy(filingPracticeArtifact.jurisdiction, desc(filingPracticeArtifact.checkedAt), filingPracticeArtifact.artifactVersionId).limit(101);
  if (artifacts.length > 100) return empty;
  const options: FilingReleaseOption[] = [], predicates: SQL<boolean>[] = [];
  for (const artifact of artifacts) {
    const prior = previous.find(row => row.event.jurisdiction === artifact.jurisdiction);
    if (!canStartAfter(prior?.event)) continue;
    const rejected = prior?.event.status === 'REJECTED_RETRYABLE' ? prior.artifact
      : earlierRejections.find(row => row.artifact.jurisdiction === artifact.jurisdiction)?.artifact;
    if (!correctedArtifact(artifact, rejected)) continue;
    options.push({ jurisdiction: projectJurisdiction(artifact.jurisdiction), returnVersionId: artifact.returnVersionId,
      reviewRevision: artifact.reviewRevision, artifactVersionId: artifact.artifactVersionId,
      artifactSha256: artifact.sha256, previousAttemptId: prior?.event.attemptId ?? null });
    predicates.push(readyPracticeFilingArtifact(artifact));
  }
  return options.length ? { options, predicate: sql<boolean>`(${approved.currentSourcePredicate}) AND (${sql.join(predicates, sql` AND `)})` } : empty;
}

async function currentObservationOptions(tx: Tx, caseId: string, scopes: string[], userId: string): Promise<FilingObservationOption[]> {
  const outcome = alias(filingPracticeEvent, 'filing_observed_outcome');
  const rows = await tx.select({ jurisdiction: filingPracticeEvent.jurisdiction, attemptId: filingPracticeEvent.attemptId,
    attemptNumber: filingPracticeEvent.attemptNumber, occurredAt: filingPracticeEvent.occurredAt }).from(filingPracticeEvent)
    .where(and(eq(filingPracticeEvent.caseId, caseId), inArray(filingPracticeEvent.jurisdiction, scopes),
      eq(filingPracticeEvent.action, 'release'), ne(filingPracticeEvent.actorUserId, userId),
      notExists(tx.select({ id: outcome.id }).from(outcome).where(and(eq(outcome.caseId, filingPracticeEvent.caseId),
        eq(outcome.attemptId, filingPracticeEvent.attemptId), eq(outcome.action, 'observe'))))))
    .orderBy(filingPracticeEvent.jurisdiction, filingPracticeEvent.attemptNumber).limit(scopes.length);
  return rows.map(row => ({ ...row, jurisdiction: projectJurisdiction(row.jurisdiction), occurredAt: row.occurredAt.toISOString() }));
}

export async function readClientFilingSummaryInTransaction(tx: Tx, binding: CurrentSessionBinding, assertCurrent: ClientGuard,
  taxFilingCaseId: string, policy: PracticeFilingPolicy): Promise<ClientFilingSummary | null> {
  const caseId = uuid(taxFilingCaseId), scopes = practiceJurisdictions(policy, caseId);
  if (!scopes) return null;
  await lockTaxFilingCase(tx, caseId, false);
  const caseOwner = and(eq(taxFilingCase.id, taxFilingCaseClientAccess.taxFilingCaseId), eq(taxFilingCase.createdByUserId, binding.userId));
  const currentAccess = and(eq(taxFilingCaseClientAccess.taxFilingCaseId, caseId),
    eq(taxFilingCaseClientAccess.userId, binding.userId), isNull(taxFilingCaseClientAccess.revokedAt));
  const [access] = await tx.select({ revision: taxFilingCaseClientAccess.revision }).from(taxFilingCaseClientAccess)
    .innerJoin(taxFilingCase, caseOwner).where(currentAccess);
  if (!access) return null;
  const result = await summary(tx, caseId, scopes, true);
  await assertCurrent(sql<boolean>`EXISTS (SELECT 1 FROM ${taxFilingCaseClientAccess} JOIN ${taxFilingCase} ON ${caseOwner} WHERE ${and(currentAccess,
    eq(taxFilingCaseClientAccess.revision, access.revision))})`);
  return result;
}

export function readStaffFilingHistory(headers: Headers, value: unknown, policy: PracticeFilingPolicy): Promise<StaffFilingHistory> {
  const row = object(value);
  exact(row, [...viewerKeys, 'beforeRevision']);
  const { taxFilingCaseId: caseId, expectedViewerUserId, expectedViewerSessionId } = viewer(row);
  const before = row.beforeRevision === null ? null : revision(row.beforeRevision, 1);
  const scopes = practiceJurisdictions(policy, caseId);
  if (!scopes) accessDenied();
  let active: Grant[] | undefined, releaseOptionsPredicate: SQL<boolean> | undefined;
  return withWorkspaceActor(headers, { expectedViewer: { userId: expectedViewerUserId, sessionId: expectedViewerSessionId },
    async completionCheck() {
      if (!active) accessDenied();
      const predicates = active.map(grantPredicate);
      if (releaseOptionsPredicate) predicates.push(releaseOptionsPredicate);
      return sql<boolean>`${sql.join(predicates, sql` AND `)}`;
    } }, async context => {
    const tx = context.transaction;
    await lockTaxFilingCase(tx, caseId, false);
    await context.assertLive();
    if (!context.membership) accessDenied();
    active = await grants(tx, caseId, context.binding.userId, context.membership.revision,
      context.membership.role === 'admin' ? ['release', 'reconcile'] : ['reconcile']);
    const available = before === null && active.some(grant => grant.scope === 'release')
      ? await currentReleaseOptions(tx, caseId, scopes, policy) : { options: [] };
    const observationOptions = before === null && active.some(grant => grant.scope === 'reconcile')
      ? await currentObservationOptions(tx, caseId, scopes, context.binding.userId) : [];
    releaseOptionsPredicate = 'predicate' in available ? available.predicate : undefined;
    const condition = and(eq(filingPracticeEvent.caseId, caseId), inArray(filingPracticeEvent.jurisdiction, scopes),
      before === null ? undefined : lt(filingPracticeEvent.revision, before));
    const rows = await tx.select({ event: filingPracticeEvent, artifact: filingPracticeArtifact }).from(filingPracticeEvent)
      .innerJoin(filingPracticeArtifact, joinArtifact()).where(condition).orderBy(desc(filingPracticeEvent.revision)).limit(historyPageSize + 1);
    const entries = rows.slice(0, historyPageSize).map(item => receipt(item.event, item.artifact));
    const current = await summary(tx, caseId, scopes);
    return { ...(current ?? { taxFilingCaseId: caseId, jurisdictions: [] }), revision: await latestRevision(tx, caseId),
      permissions: active.map(grant => grant.scope), grantIds: Object.fromEntries(active.map(grant => [grant.scope, grant.id])),
      releaseOptions: available.options, observationOptions,
      entries, beforeRevision: rows.length > historyPageSize ? entries.at(-1)!.revision : null };
  });
}

type StartCommand = Exclude<PracticeFilingCommand, { action: 'observe' }>;
type ObserveCommand = Extract<PracticeFilingCommand, { action: 'observe' }>;
type AttemptEvent = Omit<NewEvent, 'caseId' | 'jurisdiction' | 'revision' | 'requestId' | 'payloadHash' | 'actorUserId' | 'actorSessionId'
  | 'returnVersionId' | 'reviewRevision' | 'artifactSha256' | 'authorizationReference'>;

async function startAttempt(tx: Tx, command: StartCommand, scope: string, now: Date, policy: PracticeFilingPolicy) {
  const scopeCondition = and(eq(filingPracticeEvent.caseId, command.taxFilingCaseId), eq(filingPracticeEvent.jurisdiction, scope));
  const previous = (await tx.select({ event: filingPracticeEvent, artifact: filingPracticeArtifact }).from(filingPracticeEvent)
    .innerJoin(filingPracticeArtifact, joinArtifact()).where(scopeCondition)
    .orderBy(desc(filingPracticeEvent.attemptNumber), desc(filingPracticeEvent.revision)).limit(1))[0];
  if (previous?.event.action === 'evidence-conflict') changed('FILING_EVIDENCE_CONFLICT');
  if ((previous?.event.attemptId ?? null) !== command.previousAttemptId || !canStartAfter(previous?.event)) changed('FILING_ATTEMPT_CHANGED');
  const approved = await readApprovedReturnInTransaction(tx, command, policy);
  const [artifact] = await tx.select().from(filingPracticeArtifact).where(and(
    eq(filingPracticeArtifact.caseId, command.taxFilingCaseId), eq(filingPracticeArtifact.jurisdiction, scope),
    eq(filingPracticeArtifact.artifactVersionId, command.artifactVersionId), eq(filingPracticeArtifact.returnVersionId, command.returnVersionId),
    eq(filingPracticeArtifact.reviewRevision, command.reviewRevision), artifactReadiness()));
  if (!artifact) changed('FILING_ARTIFACT_UNAVAILABLE');
  const rejected = previous?.event.status === 'REJECTED_RETRYABLE' ? previous : previous?.event.status === 'VALIDATION_FAILED'
    ? (await tx.select({ artifact: filingPracticeArtifact }).from(filingPracticeEvent).innerJoin(filingPracticeArtifact, joinArtifact())
      .where(and(scopeCondition, eq(filingPracticeEvent.action, 'observe'), eq(filingPracticeEvent.status, 'REJECTED_RETRYABLE')))
      .orderBy(desc(filingPracticeEvent.attemptNumber)).limit(1))[0] : undefined;
  if (!correctedArtifact(artifact, rejected?.artifact)) changed('FILING_CORRECTION_REQUIRED');
  const id = randomUUID(), failed = command.action === 'validation-failed';
  const practiceDueAt = failed ? new Date(command.practiceDueAt) : null;
  if (practiceDueAt && practiceDueAt < now) invalidInput();
  const event: AttemptEvent = { id, attemptId: id, attemptNumber: (previous?.event.attemptNumber ?? 0) + 1,
    previousAttemptId: command.previousAttemptId, artifactVersionId: artifact.artifactVersionId, action: command.action,
    status: failed ? 'VALIDATION_FAILED' : 'SUBMITTED', reason: failed ? command.reason : null,
    practiceDueAt, occurredAt: now };
  return { event, artifact, releasePredicate: sql<boolean>`(${approved.currentSourcePredicate}) AND (${readyPracticeFilingArtifact(artifact)})` };
}

async function observeAttempt(tx: Tx, command: ObserveCommand, scope: string, now: Date, actor: string) {
  const query = and(eq(filingPracticeEvent.caseId, command.taxFilingCaseId), eq(filingPracticeEvent.jurisdiction, scope),
    eq(filingPracticeEvent.attemptId, command.attemptId));
  const [start] = await tx.select({ event: filingPracticeEvent, artifact: filingPracticeArtifact }).from(filingPracticeEvent)
    .innerJoin(filingPracticeArtifact, joinArtifact()).where(and(query, eq(filingPracticeEvent.id, command.attemptId)));
  if (!start || start.event.action !== 'release') changed('FILING_ATTEMPT_UNAVAILABLE');
  if (start.event.actorUserId === actor) accessDenied();
  const occurredAt = new Date(command.occurredAt), rejected = command.outcome !== 'ACCEPTED';
  const practiceDueAt = rejected ? new Date(command.practiceDueAt) : null;
  if (occurredAt < start.event.occurredAt || occurredAt > now || practiceDueAt && practiceDueAt < occurredAt) invalidInput();
  const [evidence] = await tx.select({ id: filingPracticeEvent.id }).from(filingPracticeEvent)
    .where(and(eq(filingPracticeEvent.caseId, command.taxFilingCaseId), eq(filingPracticeEvent.evidenceReference, command.evidenceReference))).limit(1);
  if (evidence) changed('FILING_EVIDENCE_ALREADY_RECORDED');
  const [outcome] = await tx.select().from(filingPracticeEvent).where(and(query, eq(filingPracticeEvent.action, 'observe')))
    .orderBy(desc(filingPracticeEvent.revision)).limit(1);
  if (outcome?.status === command.outcome) changed('FILING_OUTCOME_ALREADY_RECORDED');
  const event: AttemptEvent = { id: randomUUID(), attemptId: command.attemptId, attemptNumber: start.event.attemptNumber,
    previousAttemptId: start.event.previousAttemptId, artifactVersionId: start.artifact.artifactVersionId,
    action: outcome ? 'evidence-conflict' : 'observe', status: outcome?.status ?? command.outcome,
    reportedStatus: outcome ? command.outcome : null, evidenceReference: command.evidenceReference,
    reason: rejected ? command.reason : outcome ? 'Conflicting practice acknowledgment' : null, practiceDueAt, occurredAt };
  return { event, artifact: start.artifact, releasePredicate: undefined };
}

async function filingNoticePublication(tx: Tx, event: Event, origin: string, expectedRecipient?: string): Promise<FilingUpdatePublication | null> {
  const { readPrimaryCaseNoticeRecipientInTransaction } = await import('./replacement-notices');
  const recipient = await readPrimaryCaseNoticeRecipientInTransaction(tx, event.caseId, expectedRecipient);
  if (!recipient) return null;
  const clientGrantId = await readCurrentReviewedReturnClientGrantInTransaction(tx, event.caseId, recipient.recipientUserId);
  if (!clientGrantId) return null;
  const current = await readPrimaryCaseNoticeRecipientInTransaction(tx, event.caseId, recipient.recipientUserId,
    reviewedReturnClientGrantPredicate(event.caseId, recipient.recipientUserId, clientGrantId));
  return current && { filingEventId: event.id, taxFilingCaseId: event.caseId, clientGrantId, ...current, origin };
}

/** The capture worker separately checks its exact delivery and attempt lease.
 * Compare only federal history so a new state outcome leaves it untouched. */
export async function readFilingUpdateLinkInTransaction(tx: Tx, expected: FilingUpdatePublication,
  policy: PracticeFilingPolicy): Promise<string | null> {
  const { taxFilingCaseId: caseId, origin } = expected;
  if (policy.filingUpdateNotice?.origin !== origin || !practiceJurisdictions(policy, caseId)?.includes('federal')) return null;
  try {
    const filing = await lockTaxFilingCase(tx, caseId, false);
    if (filing.workflowState !== 'PREP_IN_PROGRESS') return null;
    const federal = and(eq(filingPracticeEvent.caseId, caseId), eq(filingPracticeEvent.jurisdiction, 'federal'));
    const [current] = await tx.select().from(filingPracticeEvent).where(federal)
      .orderBy(desc(filingPracticeEvent.attemptNumber), desc(filingPracticeEvent.revision)).limit(1);
    if (!current || current.id !== expected.filingEventId || current.action !== 'observe' || current.status !== 'ACCEPTED'
      || !current.evidenceReference) return null;
    const [release] = await tx.select({ id: filingPracticeEvent.id }).from(filingPracticeEvent)
      .innerJoin(filingPracticeArtifact, joinArtifact()).where(and(federal, eq(filingPracticeEvent.id, current.attemptId),
        eq(filingPracticeEvent.action, 'release'), eq(filingPracticeEvent.attemptNumber, current.attemptNumber),
        eq(filingPracticeArtifact.artifactVersionId, current.artifactVersionId), eq(filingPracticeArtifact.returnVersionId, current.returnVersionId),
        eq(filingPracticeArtifact.reviewRevision, current.reviewRevision), eq(filingPracticeArtifact.sha256, current.artifactSha256),
        eq(filingPracticeArtifact.authorizationReference, current.authorizationReference))).limit(1);
    if (!release) return null;
    const { readPrimaryCaseNoticeRecipientInTransaction } = await import('./replacement-notices');
    const recipient = await readPrimaryCaseNoticeRecipientInTransaction(tx, caseId, expected.recipientUserId,
      reviewedReturnClientGrantPredicate(caseId, expected.recipientUserId, expected.clientGrantId));
    if (!recipient || recipient.recipientUserId !== expected.recipientUserId || recipient.membershipRevision !== expected.membershipRevision
      || recipient.recipientEmail !== expected.recipientEmail || recipient.locale !== expected.locale) return null;
    const { clientCaseConversationPath } = await import('../../features/tax-filing-cases/client-routes');
    return new URL(`/${recipient.locale}${clientCaseConversationPath(caseId)}`, origin).href;
  } catch (error) {
    if (isAPIError(error) && (error.statusCode === 403 || error.statusCode === 409)) return null;
    throw error;
  }
}

/** This records practice events only. There is no transport or production policy. */
export function recordPracticeFilingEvent(headers: Headers, value: unknown, policy: PracticeFilingPolicy): Promise<PracticeFilingReceipt> {
  const command = parseCommand(value), caseId = command.taxFilingCaseId, scope = key(command.jurisdiction);
  if (!practiceJurisdictions(policy, caseId)?.includes(scope)) accessDenied();
  const isObservation = command.action === 'observe';
  const payloadHash = createHash('sha256').update(canonicalGuidedJson(command)).digest('hex');
  let grant: Grant | undefined, releasePredicate: SQL<boolean> | undefined;
  return withWorkspaceActor(headers, { admin: !isObservation,
    expectedViewer: { userId: command.expectedViewerUserId, sessionId: command.expectedViewerSessionId },
    async completionCheck() {
      if (!grant) accessDenied();
      return releasePredicate ? sql<boolean>`(${grantPredicate(grant)}) AND (${releasePredicate})` : grantPredicate(grant);
    } }, async context => {
    const tx = context.transaction;
    const filing = await lockTaxFilingCase(tx, caseId, true);
    await context.assertLive();
    if (!context.membership) accessDenied();
    [grant] = await grants(tx, caseId, context.binding.userId, context.membership.revision, [isObservation ? 'reconcile' : 'release']);
    if (grant.id !== command.expectedGrantId) changed('FILING_GRANT_CHANGED');
    const replay = async () => {
      const [prior] = await tx.select({ event: filingPracticeEvent, artifact: filingPracticeArtifact }).from(filingPracticeEvent)
        .innerJoin(filingPracticeArtifact, joinArtifact()).where(and(eq(filingPracticeEvent.actorUserId, context.binding.userId),
          eq(filingPracticeEvent.requestId, command.requestId)));
      if (!prior) return;
      if (prior.event.caseId !== caseId || prior.event.actorSessionId !== context.binding.sessionId
        || prior.event.payloadHash !== payloadHash) changed('REQUEST_KEY_REUSED');
      return receipt(prior.event, prior.artifact);
    };
    const prior = await replay();
    if (prior) return prior;
    const current = await latestRevision(tx, caseId);
    if (current !== command.expectedRevision) changed('FILING_HISTORY_CHANGED');
    const { rows: [clock] } = await tx.execute<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`);
    const now = new Date(clock.now);
    const staged = command.action === 'observe' ? await observeAttempt(tx, command, scope, now, context.binding.userId)
      : await startAttempt(tx, command, scope, now, policy);
    releasePredicate = staged.releasePredicate;
    const [saved] = await tx.insert(filingPracticeEvent).values({ ...staged.event, caseId, jurisdiction: scope, revision: current + 1,
      returnVersionId: staged.artifact.returnVersionId, reviewRevision: staged.artifact.reviewRevision,
      artifactSha256: staged.artifact.sha256, authorizationReference: staged.artifact.authorizationReference,
      requestId: command.requestId, payloadHash, actorUserId: context.binding.userId, actorSessionId: context.binding.sessionId })
      .onConflictDoNothing({ target: [filingPracticeEvent.actorUserId, filingPracticeEvent.requestId] }).returning();
    if (!saved) {
      releasePredicate = undefined;
      const raced = await replay();
      if (!raced) changed('REQUEST_KEY_REUSED');
      return raced;
    }
    const notice = policy.filingUpdateNotice;
    if (notice && filing.workflowState === 'PREP_IN_PROGRESS'
      && saved.jurisdiction === 'federal' && saved.action === 'observe' && saved.status === 'ACCEPTED') {
      const publication = await filingNoticePublication(tx, saved, notice.origin);
      if (publication) {
        await notice.enqueue(tx, publication);
        const current = await filingNoticePublication(tx, saved, notice.origin, publication.recipientUserId);
        if (canonicalGuidedJson(current) !== canonicalGuidedJson(publication)) changed('FILING_NOTICE_RECIPIENT_CHANGED');
      }
    }
    return receipt(saved, staged.artifact);
  });
}
