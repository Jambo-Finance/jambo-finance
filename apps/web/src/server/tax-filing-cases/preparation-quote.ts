import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, exists, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { auditEvent } from '../../database/audit-events';
import { workspaceMembership } from '../../database/staff-workspace';
import { taxFilingCaseIntakeReviewGrant } from '../../database/tax-filing-case-intake-submissions';
import { ordinaryIntakeStaffHandoff } from '../../database/tax-filing-case-ordinary-intake-authority';
import { preparationQuoteEvent } from '../../database/tax-filing-case-preparation-quote';
import type { ReturnSourceBinding } from '../../features/tax-filing-cases/reviewed-return-contract';
import type { ReviewedReturnPolicy } from './reviewed-return';
import { preparationAction, preparationCase, preparationPickup } from '../../database/tax-filing-case-preparation';
import { taxFilingCase, taxFilingCaseClientAccess } from '../../database/tax-filing-cases';
import { selectAccountSessionPolicy } from '../authentication/account-session-policy';
import { lockResourceSessionAccess } from '../authentication/session-access';
import { retainedFounderEvidencePredicate } from '../staff-session/founder-evidence';
import { databaseNow, withWorkspaceActor, type WorkspaceContext } from '../staff-workspace/access';
import { canonicalGuidedJson } from './document-model';
import { currentSeniorPreparationQualification, ordinaryFounderCaseScope, preparationFactEligibilityPredicate,
  type OrdinaryPreparationPickupPolicy } from './preparation-pickup';
import { matchesPreparationQuote, readCurrentPreparationQuote, readPreparationQuoteDeployment,
  type PreparationQuoteReference, type PreparationStartReceipt } from './preparation-quote-model';
import { accessDenied, accountId, changed, inputObject, invalidInput, lockTaxFilingCase, revision, uuid,
  withTaxFilingCase, type TaxFilingCaseTransaction } from './transactions';

/** Explicit trusted policy for one Case. It does not select a deployed office,
 * publish terms, or give a Workspace Admin authority by role alone. */
export type PreparationQuotePolicy = Readonly<{
  caseId: string;
  founderUserId: string;
  terms: Readonly<{ termsId: string; termsText: string; termsSha256: string }>;
  ordinary: OrdinaryPreparationPickupPolicy;
  assertCurrent?: () => void;
}>;

export function getOrdinaryPreparationQuotePolicy(ordinary: OrdinaryPreparationPickupPolicy,
  caseId: unknown, deployment?: string): PreparationQuotePolicy | undefined {
  if (ordinary.developmentCaseId !== undefined && caseId !== ordinary.developmentCaseId) return;
  const read = () => readPreparationQuoteDeployment(deployment ?? process.env.JAMBO_PREPARATION_QUOTE_DEPLOYMENT, ordinary.approvalId);
  const profile = read();
  if (!profile) return;
  return Object.freeze({ ...profile, ordinary, caseId: uuid(caseId), assertCurrent() {
    const current = read();
    if (!current || current.founderUserId !== profile.founderUserId) accessDenied();
    if (current.terms.termsId !== profile.terms.termsId || current.terms.termsSha256 !== profile.terms.termsSha256) {
      changed('PREPARATION_QUOTE_CHANGED');
    }
  } });
}

type QuoteRow = typeof preparationQuoteEvent.$inferSelect;
type QuoteInsert = typeof preparationQuoteEvent.$inferInsert;
type Viewer = Readonly<{ userId: string; sessionId: string }>;
type Actor = Readonly<{ role: 'payer'; viewer: Viewer; membershipRevision?: never }
  | { role: 'senior' | 'founder'; viewer: Viewer; membershipRevision: number }>;
type QuoteCaseInput = Readonly<{ caseId: string; viewer: Viewer }>;
type QuoteInput = QuoteCaseInput & Readonly<{ submissionId: string }>;
type WorkspaceQuoteActor = Extract<Actor, { role: 'senior' | 'founder' }>;
type CaseTransaction = TaxFilingCaseTransaction;
type QuoteScope = Readonly<{
  caseId: string;
  submissionId: string;
  assignmentId: string;
  completenessRequestId: string;
  assignedSeniorUserId: string;
  preparerRole: 'admin' | 'staff';
  seniorMembershipRevision: number;
  payerUserId: string;
  payerAccessRevision: number;
}>;

const caseInputKeys = ['taxFilingCaseId', 'expectedViewerUserId', 'expectedViewerSessionId'] as const;
const inputKeys = [...caseInputKeys, 'submissionId'] as const;
const referenceKeys = ['quoteId', 'revision', 'amountCents', 'currency', 'termsId', 'termsSha256'] as const;
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

function quoteCaseInput(row: Record<string, unknown>): QuoteCaseInput {
  return { caseId: uuid(row.taxFilingCaseId),
    viewer: { userId: accountId(row.expectedViewerUserId), sessionId: accountId(row.expectedViewerSessionId) } };
}

function quoteInput(row: Record<string, unknown>): QuoteInput {
  return { ...quoteCaseInput(row), submissionId: uuid(row.submissionId) };
}

function amount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) invalidInput();
  return value;
}

function parseQuoteReference(value: unknown): PreparationQuoteReference {
  const row = inputObject(value, referenceKeys);
  if (row.currency !== 'USD' || typeof row.termsSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(row.termsSha256)) invalidInput();
  return { quoteId: uuid(row.quoteId), revision: revision(row.revision), amountCents: amount(row.amountCents),
    currency: row.currency, termsId: uuid(row.termsId), termsSha256: row.termsSha256 };
}

function readPolicy(input: QuoteCaseInput, policy?: PreparationQuotePolicy) {
  if (!policy || policy.caseId !== input.caseId
    || policy.ordinary.developmentCaseId !== undefined && policy.ordinary.developmentCaseId !== input.caseId) accessDenied();
  const { terms, founderUserId } = policy;
  uuid(terms.termsId);
  accountId(founderUserId);
  if (!terms.termsText.trim() || !terms.termsText.isWellFormed() || terms.termsText.includes('\0')
    || sha256(terms.termsText) !== terms.termsSha256) accessDenied();
  return Object.freeze({ ...policy, terms: Object.freeze({ ...terms }) });
}

function quoteScopeQuery(transaction: CaseTransaction, input: QuoteInput, policy: PreparationQuotePolicy, actor: Actor,
  exact?: QuoteScope, workflowState: 'READY_FOR_MANUAL_PREP' | 'PREP_IN_PROGRESS' = 'READY_FOR_MANUAL_PREP') {
  const reviewGrant = sql<boolean>`EXISTS (SELECT 1 FROM ${taxFilingCaseIntakeReviewGrant}
    WHERE ${taxFilingCaseIntakeReviewGrant.taxFilingCaseId} = ${taxFilingCase.id}
      AND ${taxFilingCaseIntakeReviewGrant.reviewerUserId} = ${preparationPickup.workerId}
      AND ${taxFilingCaseIntakeReviewGrant.membershipRevision} = ${preparationPickup.workerRevision}
      AND ${taxFilingCaseIntakeReviewGrant.grantedAt} <= clock_timestamp()
      AND ${taxFilingCaseIntakeReviewGrant.revokedAt} IS NULL)`;
  return transaction.select({ caseId: taxFilingCase.id, submissionId: preparationAction.inputId,
    assignmentId: preparationPickup.id, completenessRequestId: preparationAction.requestId,
    assignedSeniorUserId: preparationPickup.workerId, seniorMembershipRevision: preparationPickup.workerRevision,
    preparerRole: workspaceMembership.role,
    payerUserId: taxFilingCaseClientAccess.userId, payerAccessRevision: taxFilingCaseClientAccess.revision })
    .from(taxFilingCase)
    .innerJoin(preparationCase, eq(preparationCase.caseId, taxFilingCase.id))
    .innerJoin(preparationPickup, eq(preparationPickup.caseId, taxFilingCase.id))
    .innerJoin(workspaceMembership, and(eq(workspaceMembership.userId, preparationPickup.workerId),
      eq(workspaceMembership.revision, preparationPickup.workerRevision),
      eq(workspaceMembership.state, 'active')))
    .innerJoin(preparationAction, and(eq(preparationAction.pickupId, preparationPickup.id),
      eq(preparationAction.actorUserId, preparationPickup.workerId), eq(preparationAction.operation, 'confirmCompleteness'),
      eq(preparationAction.inputId, input.submissionId)))
    .innerJoin(taxFilingCaseClientAccess, and(eq(taxFilingCaseClientAccess.taxFilingCaseId, taxFilingCase.id),
      eq(taxFilingCaseClientAccess.userId, taxFilingCase.createdByUserId), isNull(taxFilingCaseClientAccess.revokedAt)))
    .where(and(eq(taxFilingCase.id, input.caseId), eq(taxFilingCase.workflowState, workflowState),
      eq(preparationPickup.state, 'assigned'), isNull(preparationPickup.endedAt),
      or(and(eq(workspaceMembership.role, 'admin'), ordinaryFounderCaseScope(sql`${preparationPickup.workerId}`)),
        and(eq(workspaceMembership.role, 'staff'),
          or(eq(preparationCase.primaryApproverId, policy.founderUserId), eq(preparationCase.backupApproverId, policy.founderUserId)),
          currentSeniorPreparationQualification(sql`${preparationPickup.workerId}`, sql`${preparationPickup.workerRevision}`,
            sql`${preparationCase.scopeKey}`))),
      policy.ordinary.currentCaseAuthority(transaction, input.caseId, input.submissionId), reviewGrant,
      actor.role === 'senior' ? and(eq(preparationPickup.workerId, actor.viewer.userId),
        eq(preparationPickup.workerRevision, actor.membershipRevision)) : undefined,
      actor.role === 'payer' ? eq(taxFilingCaseClientAccess.userId, actor.viewer.userId) : undefined,
      exact ? and(eq(workspaceMembership.role, exact.preparerRole),
        eq(preparationPickup.id, exact.assignmentId), eq(preparationPickup.workerId, exact.assignedSeniorUserId),
        eq(preparationPickup.workerRevision, exact.seniorMembershipRevision), eq(preparationAction.requestId, exact.completenessRequestId),
        eq(taxFilingCaseClientAccess.userId, exact.payerUserId), eq(taxFilingCaseClientAccess.revision, exact.payerAccessRevision)) : undefined)).limit(2);
}

type QuoteContext = Readonly<{ transaction: CaseTransaction; scope: QuoteScope; actor: Actor;
  policy: PreparationQuotePolicy; requireCurrent: (predicate: SQL<boolean>) => void }>;

function founderAuthority(founderUserId: string, membershipRevision?: number | SQL<unknown>): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${workspaceMembership}
    WHERE ${workspaceMembership.userId} = ${founderUserId} AND ${workspaceMembership.role} = 'admin'
      AND ${workspaceMembership.state} = 'active'
      ${membershipRevision === undefined ? sql`` : sql`AND ${workspaceMembership.revision} = ${membershipRevision}`})
    AND EXISTS (SELECT 1 FROM ${auditEvent} WHERE ${retainedFounderEvidencePredicate(founderUserId)})`;
}

async function lockedQuoteContext<T>(transaction: CaseTransaction, input: QuoteInput, policy: PreparationQuotePolicy, actor: Actor,
  work: (context: QuoteContext) => Promise<T>, finish: (predicate: SQL<boolean>) => Promise<void>,
  startState?: 'READY_FOR_MANUAL_PREP' | 'PREP_IN_PROGRESS'): Promise<T> {
  const rows = await quoteScopeQuery(transaction, input, policy, actor, undefined, startState);
  if (rows.length !== 1) accessDenied();
  const scope = rows[0];
  // The approval operations are only for another person's Staff proposal.
  const direct = scope.preparerRole === 'admin';
  if (scope.assignedSeniorUserId === scope.payerUserId || (direct ? actor.role === 'founder'
    : policy.founderUserId === scope.assignedSeniorUserId || policy.founderUserId === scope.payerUserId)) accessDenied();
  const founder = direct ? preparationFactEligibilityPredicate({ kind: 'admitted-admin', workerId: scope.assignedSeniorUserId,
    membershipRevision: scope.seniorMembershipRevision, scopeKey: null, qualificationId: null })
    : founderAuthority(policy.founderUserId, actor.role === 'founder' ? actor.membershipRevision : undefined);
  const finalScope = quoteScopeQuery(transaction, input, policy, actor, scope, startState ? 'PREP_IN_PROGRESS' : undefined);
  let proof = sql<boolean>`${exists(finalScope)} AND (${founder})`;
  const [admitted] = (await transaction.execute(sql`SELECT ${founder} AS admitted`)).rows;
  if (admitted?.admitted !== true) accessDenied();
  policy.assertCurrent?.();
  const result = await work({ transaction, scope, actor, policy, requireCurrent(predicate) {
    proof = sql<boolean>`(${proof}) AND (${predicate})`;
  } });
  policy.assertCurrent?.();
  await finish(proof);
  return result;
}

function withWorkspaceQuoteActor<T>(headers: Headers, input: QuoteCaseInput, policy: PreparationQuotePolicy,
  role: WorkspaceQuoteActor['role'], write: boolean, work: (transaction: CaseTransaction, actor: WorkspaceQuoteActor,
    finish: (proof: SQL<boolean>) => Promise<void>, locked: { context: WorkspaceContext;
      filing: Awaited<ReturnType<typeof lockTaxFilingCase>> }) => Promise<T>) {
  let completion: SQL<boolean> | undefined;
  return withWorkspaceActor(headers, { expectedViewer: input.viewer, admin: role === 'founder',
    async completionCheck() { if (!completion) accessDenied(); return completion; } }, async context => {
    const { binding, membership, transaction } = context;
    if (!membership || (role === 'founder' && binding.userId !== policy.founderUserId)) accessDenied();
    const filing = await lockTaxFilingCase(transaction, input.caseId, write);
    return work(transaction, { role, viewer: binding, membershipRevision: membership.revision },
      async proof => { completion = proof; }, { context, filing });
  });
}

function withQuoteActor<T>(headers: Headers, input: QuoteInput, supplied: PreparationQuotePolicy | undefined,
  role: Actor['role'], write: boolean, work: (context: QuoteContext) => Promise<T>): Promise<T> {
  const policy = readPolicy(input, supplied);
  if (role === 'payer') {
    let guard: Awaited<ReturnType<typeof lockResourceSessionAccess>> | undefined;
    return withTaxFilingCase(headers, input.caseId, { write, async recheckResourceAccess(transaction, binding) {
      guard ??= await lockResourceSessionAccess(transaction, binding, selectAccountSessionPolicy);
      await guard.assertCurrent();
    } }, async ({ actor, transaction }) => {
      if (!guard || actor.userId !== input.viewer.userId || actor.sessionId !== input.viewer.sessionId) accessDenied();
      const locked = guard;
      return lockedQuoteContext(transaction, input, policy, { role, viewer: actor }, work,
        async proof => { await locked.assertCurrent(proof); });
    });
  }
  return withWorkspaceQuoteActor(headers, input, policy, role, write,
    (transaction, actor, finish) => lockedQuoteContext(transaction, input, policy, actor, work, finish));
}

function proposalWithTerms(row: QuoteRow) {
  if ((row.kind !== 'proposal' && row.kind !== 'founder-offer') || row.amountCents === null || row.currency !== 'USD'
    || !row.termsId || !row.termsText || !row.termsSha256) return null;
  return { quoteId: row.id, revision: row.revision, amountCents: row.amountCents, currency: row.currency,
    termsId: row.termsId, termsText: row.termsText, termsSha256: row.termsSha256, proposerUserId: row.proposerUserId,
    scope: { caseId: row.caseId, submissionId: row.submissionId, assignmentId: row.assignmentId,
      completenessRequestId: row.completenessRequestId, assignedSeniorUserId: row.proposerUserId,
      payerUserId: row.payerUserId, payerAccessRevision: row.payerAccessRevision } };
}

async function latestProposal({ transaction, scope }: QuoteContext) {
  const [latest] = await transaction.select().from(preparationQuoteEvent).where(and(
    eq(preparationQuoteEvent.caseId, scope.caseId), inArray(preparationQuoteEvent.kind, ['proposal', 'founder-offer'])))
    .orderBy(desc(preparationQuoteEvent.revision)).limit(1);
  return latest ?? null;
}

function projectCurrentQuote({ scope, policy }: QuoteContext, latest: QuoteRow, approval?: QuoteRow, acceptance?: QuoteRow) {
  if (latest.authorityRevision !== scope.seniorMembershipRevision || latest.actorUserId !== scope.assignedSeniorUserId
    || latest.kind !== (scope.preparerRole === 'admin' ? 'founder-offer' : 'proposal')) return null;
  return readCurrentPreparationQuote({ scope, currentTerms: policy.terms,
    proposal: proposalWithTerms(latest),
    directFounderUserId: latest.kind === 'founder-offer' ? latest.actorUserId : undefined,
    approval: approval?.kind === 'approval' ? { id: approval.id, quoteId: latest.id, founderUserId: approval.actorUserId } : null,
    acceptance: acceptance ? { approvalId: acceptance.previousId!, payerUserId: acceptance.actorUserId,
      payerAccessRevision: acceptance.authorityRevision } : null });
}

async function latestQuote(context: QuoteContext) {
  const { transaction, scope, policy } = context;
  const latest = await latestProposal(context);
  if (!latest) return { latest: null, current: null, approval: null, acceptance: null };
  const [approval] = latest.kind === 'founder-offer' ? [latest] : await transaction.select().from(preparationQuoteEvent).where(and(
    eq(preparationQuoteEvent.previousId, latest.id), eq(preparationQuoteEvent.kind, 'approval'),
    eq(preparationQuoteEvent.caseId, scope.caseId), eq(preparationQuoteEvent.revision, latest.revision),
    eq(preparationQuoteEvent.actorUserId, policy.founderUserId),
    founderAuthority(policy.founderUserId, sql`${preparationQuoteEvent.authorityRevision}`))).limit(1);
  const [acceptance] = approval ? await transaction.select().from(preparationQuoteEvent).where(and(
    eq(preparationQuoteEvent.previousId, approval.id), eq(preparationQuoteEvent.kind, 'acceptance'),
    eq(preparationQuoteEvent.caseId, scope.caseId), eq(preparationQuoteEvent.revision, latest.revision))).limit(1) : [];
  const current = projectCurrentQuote(context, latest, approval, acceptance);
  if (approval?.kind === 'approval' && current && current.state !== 'proposed') {
    context.requireCurrent(founderAuthority(approval.actorUserId, approval.authorityRevision));
  }
  return { latest, current, approval: approval ?? null, acceptance: acceptance ?? null };
}

function decisionReceipt(row: Pick<QuoteRow, 'id' | 'kind' | 'revision' | 'recordedAt'>) {
  return { eventId: row.id, kind: row.kind, quoteRevision: row.revision, recordedAt: row.recordedAt.toISOString() };
}

async function exactQuoteReplay(context: QuoteContext, requestId: string, commandSha256: string) {
  const { transaction, actor, scope } = context;
  const [previous] = await transaction.select().from(preparationQuoteEvent).where(and(
    eq(preparationQuoteEvent.actorUserId, actor.viewer.userId), eq(preparationQuoteEvent.requestId, requestId))).limit(1);
  if (!previous) return null;
  if (previous.caseId !== scope.caseId || previous.submissionId !== scope.submissionId || previous.assignmentId !== scope.assignmentId
    || previous.completenessRequestId !== scope.completenessRequestId || previous.payerUserId !== scope.payerUserId
    || previous.payerAccessRevision !== scope.payerAccessRevision || previous.actorSessionId !== actor.viewer.sessionId
    || previous.authorityRevision !== (actor.membershipRevision ?? scope.payerAccessRevision)
    || previous.commandSha256 !== commandSha256) changed('REQUEST_KEY_REUSED');
  return decisionReceipt(previous);
}

async function appendQuoteEvent(context: QuoteContext, requestId: string, commandSha256: string,
  event: Pick<QuoteInsert, 'kind' | 'revision' | 'previousId' | 'previousKind'
    | 'amountCents' | 'currency' | 'termsId' | 'termsText' | 'termsSha256'>) {
  const { transaction, scope, actor } = context;
  const id = randomUUID();
  // Even DEFAULT requires INSERT permission. PostgreSQL owns the time and completeness operation.
  const { rows: [row] } = await transaction.execute<{ recorded_at: string | Date }>(sql`
    INSERT INTO ${preparationQuoteEvent}
      (id, case_id, submission_id, assignment_id, completeness_request_id, proposer_user_id,
       payer_user_id, payer_access_revision, actor_user_id, actor_session_id, authority_revision,
       request_id, command_sha256, kind, revision, previous_id, previous_kind,
       amount_cents, currency, terms_id, terms_text, terms_sha256)
    VALUES (${id}, ${scope.caseId}, ${scope.submissionId}, ${scope.assignmentId}, ${scope.completenessRequestId},
      ${scope.assignedSeniorUserId}, ${scope.payerUserId}, ${scope.payerAccessRevision}, ${actor.viewer.userId},
      ${actor.viewer.sessionId}, ${actor.membershipRevision ?? scope.payerAccessRevision}, ${requestId}, ${commandSha256},
      ${event.kind}, ${event.revision}, ${event.previousId ?? null}, ${event.previousKind ?? null},
      ${event.amountCents ?? null}, ${event.currency ?? null}, ${event.termsId ?? null}, ${event.termsText ?? null},
      ${event.termsSha256 ?? null})
    ON CONFLICT DO NOTHING RETURNING recorded_at`);
  if (!row) changed('PREPARATION_QUOTE_CHANGED');
  return decisionReceipt({ id, kind: event.kind, revision: event.revision, recordedAt: new Date(row.recorded_at) });
}

export function proposePreparationQuote(headers: Headers, value: unknown, policy?: PreparationQuotePolicy) {
  const row = inputObject(value, [...inputKeys, 'requestId', 'expectedLatestQuoteId', 'amountCents',
    'expectedTermsId', 'expectedTermsSha256']);
  const input = quoteInput(row), requestId = uuid(row.requestId), amountCents = amount(row.amountCents);
  const expectedTermsId = uuid(row.expectedTermsId), { expectedTermsSha256 } = row;
  if (typeof expectedTermsSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(expectedTermsSha256)) invalidInput();
  const expectedLatestQuoteId = row.expectedLatestQuoteId === null ? null : uuid(row.expectedLatestQuoteId);
  return withQuoteActor(headers, input, policy, 'senior', true, async context => {
    const terms = context.policy.terms;
    if (expectedTermsId !== terms.termsId || expectedTermsSha256 !== terms.termsSha256) changed('PREPARATION_QUOTE_CHANGED');
    const kind = context.scope.preparerRole === 'admin' ? 'founder-offer' : 'proposal';
    const commandSha256 = sha256(canonicalGuidedJson({ kind, input, expectedLatestQuoteId, amountCents,
      termsId: terms.termsId, termsSha256: terms.termsSha256 }));
    const previous = await exactQuoteReplay(context, requestId, commandSha256);
    if (previous) return previous;
    const latest = await latestProposal(context);
    if ((latest?.id ?? null) !== expectedLatestQuoteId) changed('PREPARATION_QUOTE_CHANGED');
    return appendQuoteEvent(context, requestId, commandSha256, { ...terms, kind,
      revision: revision((latest?.revision ?? 0) + 1), amountCents, currency: 'USD' });
  });
}

function readQuoteFor(headers: Headers, value: unknown, policy: PreparationQuotePolicy | undefined, role: Actor['role']) {
  const input = quoteInput(inputObject(value, inputKeys));
  return withQuoteActor(headers, input, policy, role, false, async context => {
    const { latest, current } = await latestQuote(context);
    const { termsId, termsText, termsSha256 } = context.policy.terms;
    return { latestQuoteId: latest?.id ?? null, quote: current,
      ...(role === 'senior' ? { currentTerms: { termsId, termsText, termsSha256 } } : {}) };
  });
}

export function readStaffPreparationQuote(headers: Headers, value: unknown, policy?: PreparationQuotePolicy) {
  return readQuoteFor(headers, value, policy, 'senior');
}

export function readFounderPreparationQuote(headers: Headers, value: unknown, policy?: PreparationQuotePolicy) {
  return readQuoteFor(headers, value, policy, 'founder');
}

/** The founder can start with a known case. Read its one saved Staff handoff
 * under the same case and actor checks as the subsequent approval. */
export function findFounderPreparationQuote(headers: Headers, value: unknown, supplied?: PreparationQuotePolicy) {
  const input = quoteCaseInput(inputObject(value, caseInputKeys));
  const policy = readPolicy(input, supplied);
  return withWorkspaceQuoteActor(headers, input, policy, 'founder', false, async (transaction, actor, finish) => {
    const [handoff] = await transaction.select({ submissionId: ordinaryIntakeStaffHandoff.submissionId }).from(ordinaryIntakeStaffHandoff)
      .where(eq(ordinaryIntakeStaffHandoff.taxFilingCaseId, input.caseId)).limit(1);
    if (!handoff) accessDenied();
    const { submissionId } = handoff;
    const pending = await lockedQuoteContext(transaction, { ...input, submissionId }, policy, actor, async context => {
      const latest = await latestProposal(context);
      if (!latest || !projectCurrentQuote(context, latest)) return null;
      // A prior approval occupies the event slot even after its authority changes.
      const approvals = transaction.select({ id: preparationQuoteEvent.id }).from(preparationQuoteEvent).where(and(
        eq(preparationQuoteEvent.caseId, input.caseId), eq(preparationQuoteEvent.revision, latest.revision),
        eq(preparationQuoteEvent.kind, 'approval'))).limit(1);
      if ((await approvals).length) return null;
      context.requireCurrent(sql<boolean>`NOT EXISTS (${approvals})`);
      return { submissionId, quoteId: latest.id, quoteRevision: latest.revision };
    }, finish);
    return { viewer: input.viewer, taxFilingCaseId: input.caseId, pending };
  });
}

export async function readOwnPreparationQuote(headers: Headers, value: unknown, policy?: PreparationQuotePolicy) {
  const { quote } = await readQuoteFor(headers, value, policy, 'payer');
  return quote && quote.state !== 'proposed' ? quote : null;
}

function decideQuote(headers: Headers, value: unknown, policy: PreparationQuotePolicy | undefined, kind: 'approval' | 'acceptance') {
  const row = inputObject(value, [...inputKeys, 'requestId', 'quote', 'confirmed']);
  if (row.confirmed !== true) invalidInput();
  const input = quoteInput(row), requestId = uuid(row.requestId), reference = parseQuoteReference(row.quote);
  const commandSha256 = sha256(canonicalGuidedJson({ kind, input, reference, confirmed: true }));
  return withQuoteActor(headers, input, policy, kind === 'approval' ? 'founder' : 'payer', true, async context => {
    const { current, approval } = await latestQuote(context);
    if (!current || !matchesPreparationQuote(reference, current.reference)) changed('PREPARATION_QUOTE_CHANGED');
    if (kind === 'acceptance' && (!approval || current.state === 'proposed')) accessDenied();
    const previous = await exactQuoteReplay(context, requestId, commandSha256);
    if (previous) return previous;
    if (kind === 'approval' ? current.state !== 'proposed' : current.state !== 'approved') changed('PREPARATION_QUOTE_CHANGED');
    return appendQuoteEvent(context, requestId, commandSha256, { kind, revision: current.reference.revision,
      previousId: kind === 'approval' ? reference.quoteId : approval!.id,
      previousKind: kind === 'approval' ? 'proposal' : approval?.kind === 'founder-offer' ? 'founder-offer' : 'approval' });
  });
}

export function approvePreparationQuote(headers: Headers, value: unknown, policy?: PreparationQuotePolicy) {
  return decideQuote(headers, value, policy, 'approval');
}

export function acceptOwnPreparationQuote(headers: Headers, value: unknown, policy?: PreparationQuotePolicy) {
  return decideQuote(headers, value, policy, 'acceptance');
}

async function acceptedStartOffer(context: QuoteContext, assignmentId: string, completenessRequestId: string,
  expected?: PreparationQuoteReference) {
  if (context.scope.assignmentId !== assignmentId || context.scope.completenessRequestId !== completenessRequestId) accessDenied();
  const { current, approval, acceptance } = await latestQuote(context);
  if (expected && (!current || !matchesPreparationQuote(expected, current.reference))) changed('PREPARATION_QUOTE_CHANGED');
  if (current?.state !== 'accepted' || !approval || !acceptance) return null;
  return { reference: current.reference, approval, acceptance };
}

/** Internal history only, with no price or permission to reuse it. The original
 * W-2 is no longer current. Check its exact sent successor instead, only for
 * this read and again when the assigned senior's session is rechecked. */
export async function readCorrectedPreparationHistory(headers: Headers,
  input: QuoteCaseInput & { assignmentId: string; source: ReturnSourceBinding },
  supplied: PreparationQuotePolicy, returns: ReviewedReturnPolicy) {
  const policy = readPolicy(input, supplied);
  const approvalId = policy.ordinary.approvalId;
  if (!approvalId) accessDenied();
  return withWorkspaceQuoteActor(headers, input, policy, 'senior', false, async (transaction, actor, finish, locked) => {
    const { readCorrectedPreparationSourceInTransaction } = await import('./reviewed-return');
    const { taxFilingCaseIntakePageRequest: request } = await import('../../database/tax-filing-case-intake-submissions');
    const parent = await readCorrectedPreparationSourceInTransaction(locked.context, locked.filing, approvalId, returns, input);
    const original = { ...input, submissionId: parent.submissionId };
    const history = { ...policy, ordinary: { approvalId, currentCaseAuthority: () => parent.proof } };
    return lockedQuoteContext(transaction, original, history, actor, async context => {
      const offer = await acceptedStartOffer(context, input.assignmentId, context.scope.completenessRequestId);
      if (!offer) accessDenied();
      const starts = await transaction.select({ requestId: preparationAction.requestId,
        matches: sql<boolean>`${preparationAction.actorUserId} = ${actor.viewer.userId}
          AND ${preparationAction.inputId} = ${offer.acceptance.id}
          AND ${preparationAction.occurredAt} <= ${request.requestedAt}` }).from(preparationAction)
        .innerJoin(request, eq(request.assignmentId, preparationAction.pickupId))
        .where(and(eq(request.id, parent.requestId), eq(preparationAction.operation, 'admitFacts'))).limit(2);
      if (starts.length !== 1 || !starts[0].matches) accessDenied();
      return { originalSubmissionId: parent.submissionId, correctedSubmissionId: input.source.sourceSubmissionId,
        quoteId: offer.reference.quoteId, founderApprovalId: offer.approval.id, acceptanceId: offer.acceptance.id,
        startRequestId: starts[0].requestId };
    }, finish, 'PREP_IN_PROGRESS');
  });
}

type AcceptedStartOffer = NonNullable<Awaited<ReturnType<typeof acceptedStartOffer>>>;
type StartEvidence = Readonly<{ assignmentId: string; requestId: string; expectedCaseRevision: number;
  completenessRequestId: string; reviewToken: string; requestedVersions: readonly string[] }>;

function startHash(input: QuoteInput, start: StartEvidence, { reference, approval, acceptance }: AcceptedStartOffer) {
  const { assignmentId, requestId, expectedCaseRevision, completenessRequestId, reviewToken, requestedVersions } = start;
  return sha256(canonicalGuidedJson({ kind: 'startPreparing', input,
    start: { assignmentId, requestId, expectedCaseRevision, completenessRequestId, reviewToken, requestedVersions },
    reference, approvalId: approval.id, acceptanceId: acceptance.id, acceptanceSha256: acceptance.commandSha256 }));
}

function startReceipt(input: QuoteInput, start: StartEvidence, admittedAt: Date, quoteId: string): PreparationStartReceipt {
  return { taxFilingCaseId: input.caseId, submissionId: input.submissionId, assignmentId: start.assignmentId,
    requestId: start.requestId, caseRevision: start.expectedCaseRevision + 1, workflowState: 'PREP_IN_PROGRESS',
    admittedAt: admittedAt.toISOString(), quoteId };
}

async function readSavedStart(transaction: CaseTransaction, input: QuoteInput, evidence: Omit<StartEvidence, 'requestId'>,
  offer: AcceptedStartOffer) {
  const rows = await transaction.select().from(preparationAction).where(and(
    eq(preparationAction.pickupId, evidence.assignmentId), eq(preparationAction.operation, 'admitFacts'))).limit(2);
  if (rows.length !== 1) accessDenied();
  const [row] = rows;
  if (row.actorUserId !== input.viewer.userId || row.inputId !== offer.acceptance.id) accessDenied();
  // The current session authorizes this read. Only the original session can reproduce the saved command.
  const original = { ...input, viewer: { userId: row.actorUserId, sessionId: row.actorSessionId } };
  const start = { ...evidence, requestId: row.requestId };
  if (row.payloadHash !== startHash(original, start, offer)) changed('PREPARATION_SOURCE_CHANGED');
  return startReceipt(input, start, row.occurredAt, offer.reference.quoteId);
}

export async function readOrdinaryPreparationEligibilityWithQuote(headers: Headers, value: unknown, supplied: PreparationQuotePolicy) {
  const { readOrdinaryPreparationEligibility } = await import('./preparation-facts');
  return readOrdinaryPreparationEligibility(headers, value, supplied.ordinary, async (workspace, selection, assignmentId, completenessRequestId, started) => {
    const { transaction, binding, membership } = workspace;
    if (!membership) accessDenied();
    const input = { caseId: selection.taxFilingCaseId, submissionId: selection.submissionId, viewer: binding };
    const policy = readPolicy(input, supplied);
    const actor = { role: 'senior' as const, viewer: binding, membershipRevision: membership.revision };
    let proof: SQL<boolean> | undefined;
    const offer = await lockedQuoteContext(transaction, input, policy, actor,
      context => acceptedStartOffer(context, assignmentId, completenessRequestId),
      async current => { proof = current; }, started ? 'PREP_IN_PROGRESS' : undefined);
    if (!proof) accessDenied();
    if (started) {
      if (!offer) accessDenied();
      const saved = await readSavedStart(transaction, input, { ...started, assignmentId, completenessRequestId }, offer);
      return { quote: null, proof, startReceipt: saved };
    }
    return { quote: offer?.reference ?? null, proof };
  });
}

/** The same locked transaction covers the checked package, human review,
 * exact accepted offer and the single transition. No payment is made here. */
export async function startOrdinaryPreparation(headers: Headers, value: unknown, supplied?: PreparationQuotePolicy) {
  const { quote, ...command } = inputObject(value, [...inputKeys, 'sourceId', 'documentVersionId', 'formNumber', 'assignmentId',
    'requestId', 'expectedCaseRevision', 'expectedReviewToken', 'confirmed', 'quote']);
  const input = quoteInput(command), policy = readPolicy(input, supplied), reference = parseQuoteReference(quote);
  const { withOrdinaryPreparationStart } = await import('./preparation-facts');
  return withOrdinaryPreparationStart(headers, command, policy.ordinary, async ({ transaction, binding, membership }, start) => {
    if (!membership) accessDenied();
    const { assignmentId, requestId, expectedCaseRevision, workflowState, completenessRequestId } = start;
    const actor = { role: 'senior' as const, viewer: binding, membershipRevision: membership.revision };
    const { caseId } = input;
    let completion: SQL<boolean> | undefined;
    const result = await lockedQuoteContext(transaction, input, policy, actor, async context => {
      const offer = await acceptedStartOffer(context, assignmentId, completenessRequestId, reference);
      if (!offer) accessDenied();
      const { acceptance } = offer;
      const payloadHash = startHash(input, start, offer);
      const [previous] = await transaction.select().from(preparationAction).where(and(
        eq(preparationAction.actorUserId, binding.userId), eq(preparationAction.requestId, requestId)));
      const caseRevision = expectedCaseRevision + 1;
      let admittedAt: Date;
      if (previous) {
        if (previous.operation !== 'admitFacts' || previous.actorSessionId !== binding.sessionId || previous.pickupId !== assignmentId
          || previous.inputId !== acceptance.id || previous.payloadHash !== payloadHash) changed('REQUEST_KEY_REUSED');
        if (workflowState !== 'PREP_IN_PROGRESS') changed('PREPARATION_FACTS_CHANGED');
        admittedAt = previous.occurredAt;
      } else {
        if (workflowState !== 'READY_FOR_MANUAL_PREP') changed('PREPARATION_FACTS_CHANGED');
        admittedAt = await databaseNow(transaction);
        const changedCase = await transaction.update(taxFilingCase).set({ workflowState: 'PREP_IN_PROGRESS',
          revision: caseRevision, updatedAt: admittedAt }).where(and(eq(taxFilingCase.id, caseId),
          eq(taxFilingCase.revision, expectedCaseRevision), eq(taxFilingCase.workflowState, workflowState)))
          .returning({ id: taxFilingCase.id });
        if (changedCase.length !== 1) changed('PREPARATION_FACTS_CHANGED');
        // Web may append only these columns. The acceptance identifies the full immutable quote chain.
        const inserted = await transaction.execute(sql`INSERT INTO ${preparationAction}
          (actor_user_id, actor_session_id, request_id, operation, input_id, pickup_id, payload_hash, occurred_at)
          VALUES (${binding.userId}, ${binding.sessionId}, ${requestId}, 'admitFacts', ${acceptance.id},
            ${assignmentId}, ${payloadHash}, ${admittedAt.toISOString()}) ON CONFLICT DO NOTHING RETURNING request_id`);
        if (inserted.rows.length !== 1) changed('REQUEST_KEY_REUSED');
      }
      return startReceipt(input, start, admittedAt, reference.quoteId);
    }, async proof => { completion = proof; }, workflowState);
    if (!completion) accessDenied();
    return { result, proof: completion };
  });
}
