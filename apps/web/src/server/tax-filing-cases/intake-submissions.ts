import 'server-only';

import { APIError } from 'better-auth/api';
import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { taxFilingCaseGuidedIntakeHandoff } from '../../database/tax-filing-case-guided-intake';
import { taxFilingCaseIntakeReviewGrant, taxFilingCaseIntakeSubmissionVersions } from '../../database/tax-filing-case-intake-submissions';
import { taxFilingCaseIntakeRuleSelection } from '../../database/tax-filing-case-intake-versions';
import { taxFilingCase } from '../../database/tax-filing-cases';
import type { IntakeReview, StaffIntakeSubmissionDetail, StaffIntakeSubmissionList } from '../../features/client-account/intake-contracts';
import { isGuidedDocumentReceipts, isGuidedIntakeAnswers, isGuidedIntakeReviewFacts } from '../../features/client-account/intake-contracts';
import { lockActiveMembershipForRead, withWorkspaceActor, withWorkspaceSessionRead, type WorkspaceContext } from '../staff-workspace/access';
import { object, uuid } from '../staff-workspace/validation';
import { lockTaxFilingCase } from './transactions';
import { canonicalGuidedJson, projectIntakeHandoffConfirmation, projectIntakeReviewVersions } from './intake-guided';
import { assertSelectedIntakeAnswers, projectIntakeRuleSelection } from './intake-versions';

export type StaffIntakeSubmissionPolicy = Readonly<{ mockCaseIds: readonly string[] }>;
function unavailable(): never { throw new APIError('SERVICE_UNAVAILABLE', { code: 'WORKSPACE_UNAVAILABLE' }); }
function forbidden(): never { throw new APIError('FORBIDDEN', { code: 'FORBIDDEN' }); }
const joinedColumns = { handoff: taxFilingCaseGuidedIntakeHandoff, versions: taxFilingCaseIntakeSubmissionVersions,
  selection: taxFilingCaseIntakeRuleSelection };

function configuredCases(policy: StaffIntakeSubmissionPolicy | undefined): readonly string[] {
  if (!policy || !Array.isArray(policy.mockCaseIds) || policy.mockCaseIds.length < 1 || policy.mockCaseIds.length > 50) forbidden();
  const ids = policy.mockCaseIds.map(uuid);
  if (new Set(ids).size !== ids.length) forbidden();
  return ids;
}

/** Conversation grants and an Admin title cannot substitute for an explicit
 * intake-review grant. This grants no preparation, download or signing rights. */
function staffScope(context: Pick<WorkspaceContext, 'binding' | 'membership'>): SQL<boolean> {
  const { binding, membership } = context;
  if (!membership || membership.state !== 'active') forbidden();
  const userId = binding.userId;
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${taxFilingCaseIntakeReviewGrant}
    WHERE ${taxFilingCaseIntakeReviewGrant.taxFilingCaseId} = ${taxFilingCase.id}
      AND ${taxFilingCaseIntakeReviewGrant.reviewerUserId} = ${userId}
      AND ${taxFilingCaseIntakeReviewGrant.membershipRevision} = ${membership.revision}
      AND ${taxFilingCaseIntakeReviewGrant.revokedAt} IS NULL
  )`;
}

/** Operator grant/revoke must take this same case row FOR UPDATE first. This
 * service retains its case SHARE lock and has SELECT-only grant privileges. */
function intakeReviewGrantQuery(context: Pick<WorkspaceContext, 'transaction' | 'binding' | 'membership'>, caseIds: readonly string[]) {
  if (!context.membership || context.membership.state !== 'active') forbidden();
  return context.transaction.select({ caseId: taxFilingCaseIntakeReviewGrant.taxFilingCaseId })
    .from(taxFilingCaseIntakeReviewGrant).where(and(inArray(taxFilingCaseIntakeReviewGrant.taxFilingCaseId, [...caseIds]),
      eq(taxFilingCaseIntakeReviewGrant.reviewerUserId, context.binding.userId),
      eq(taxFilingCaseIntakeReviewGrant.membershipRevision, context.membership.revision),
      isNull(taxFilingCaseIntakeReviewGrant.revokedAt)))
    .orderBy(asc(taxFilingCaseIntakeReviewGrant.taxFilingCaseId), asc(taxFilingCaseIntakeReviewGrant.id));
}

export async function assertIntakeReviewGrant(context: Pick<WorkspaceContext, 'transaction' | 'binding' | 'membership'>, caseIds: readonly string[]) {
  const grants = await intakeReviewGrantQuery(context, caseIds);
  if (grants.length !== caseIds.length || grants.some((row, index) => row.caseId !== caseIds[index])) forbidden();
}

function submissionQuery(context: Pick<WorkspaceContext, 'transaction'>, scope: SQL) {
  return context.transaction.select(joinedColumns).from(taxFilingCaseGuidedIntakeHandoff)
    .innerJoin(taxFilingCaseIntakeSubmissionVersions,
      eq(taxFilingCaseIntakeSubmissionVersions.handoffId, taxFilingCaseGuidedIntakeHandoff.id))
    .innerJoin(taxFilingCaseIntakeRuleSelection,
      eq(taxFilingCaseIntakeRuleSelection.id, taxFilingCaseIntakeSubmissionVersions.ruleSelectionId))
    .innerJoin(taxFilingCase, eq(taxFilingCase.id, taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId))
    .where(scope);
}
type SubmissionRow = Awaited<ReturnType<typeof submissionQuery>>[number];

function projectSubmission(row: SubmissionRow): StaffIntakeSubmissionDetail['submission'] {
  const selected = projectIntakeRuleSelection(row.selection);
  if (row.versions.taxFilingCaseId !== row.handoff.taxFilingCaseId
    || row.versions.ruleSelectionId !== selected.id || row.versions.ruleSetVersionId !== selected.ruleSetVersionId
    || row.versions.taxSlayerMappingVersionId !== selected.taxSlayerMappingVersionId
    || canonicalGuidedJson(row.versions.versionSnapshot) !== canonicalGuidedJson(selected.snapshot)) unavailable();
  const stored = row.handoff.snapshot as Omit<IntakeReview, 'viewerUserId' | 'confirmation'>;
  if (!stored || stored.taxFilingCaseId !== row.handoff.taxFilingCaseId || stored.taxYear !== 2026
    || stored.revision !== row.handoff.revision || stored.reviewToken !== row.handoff.reviewToken
    || !stored.versionSelection || Object.keys(stored).sort().join(',') !== [
      'taxFilingCaseId','taxYear','revision','answers','files','checklistVersion','requirements','questions','gates','versionSelection','reviewToken',
    ].sort().join(',') || !stored.answers || Object.keys(stored.answers).sort().join(',') !== [
      'filingStatus','residenceState','dependentCount','guided',
    ].sort().join(',') || stored.answers.dependentCount !== null && (typeof stored.answers.dependentCount !== 'number'
      || !Number.isInteger(stored.answers.dependentCount) || stored.answers.dependentCount < 0 || stored.answers.dependentCount > 99)
    || !isGuidedIntakeAnswers(stored.answers.guided)
    || !isGuidedDocumentReceipts(stored.files) || !isGuidedIntakeReviewFacts({ checklistVersion: stored.checklistVersion,
      requirements: stored.requirements, questions: stored.questions, gates: stored.gates }, stored.files)
    || canonicalGuidedJson(stored.versionSelection) !== canonicalGuidedJson(projectIntakeReviewVersions(selected))) unavailable();
  try {
    assertSelectedIntakeAnswers(selected, { taxFilingCaseId: stored.taxFilingCaseId, taxYear: stored.taxYear,
      revision: stored.revision, updatedAt: row.handoff.createdAt.toISOString(), answers: stored.answers,
      documentReceipts: stored.files });
  } catch { unavailable(); }
  const confirmation = projectIntakeHandoffConfirmation(row.handoff);
  return { confirmation, review: { ...stored, viewerUserId: row.handoff.actorUserId, confirmation } };
}

/** The caller supplies only server-configured mock case IDs. Ordinary public
 * routes have no implicit capability; missing draft tables fail unavailable. */
export function listStaffIntakeSubmissions(headers: Headers, value: unknown,
  policy?: StaffIntakeSubmissionPolicy): Promise<StaffIntakeSubmissionList> {
  object(value ?? {}, []);
  const caseIds = configuredCases(policy);
  return withWorkspaceActor(headers, {}, async context => {
    const allowed = staffScope(context);
    const candidate = await context.transaction.select({ caseId: taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId })
      .from(taxFilingCaseGuidedIntakeHandoff).innerJoin(taxFilingCaseIntakeSubmissionVersions,
        eq(taxFilingCaseIntakeSubmissionVersions.handoffId, taxFilingCaseGuidedIntakeHandoff.id))
      .innerJoin(taxFilingCase, eq(taxFilingCase.id, taxFilingCaseGuidedIntakeHandoff.taxFilingCaseId))
      .where(and(inArray(taxFilingCase.id, caseIds), allowed))
      .orderBy(desc(taxFilingCaseGuidedIntakeHandoff.createdAt), desc(taxFilingCaseGuidedIntakeHandoff.id)).limit(25);
    const ids = [...new Set(candidate.map(row => row.caseId))].sort();
    if (ids.length) {
      // The existing single-case lock helper cannot lock a list in one round
      // trip. Keep its same case-row SHARE lock and stable ID lock order.
      const locked = await context.transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
        .where(inArray(taxFilingCase.id, ids)).orderBy(asc(taxFilingCase.id)).for('share');
      if (locked.length !== ids.length || locked.some((row, index) => row.id !== ids[index])) forbidden();
      await assertIntakeReviewGrant(context, ids);
    }
    await context.assertLive();
    const rows = ids.length ? await submissionQuery(context, and(inArray(taxFilingCase.id, ids), allowed)!)
      .orderBy(desc(taxFilingCaseGuidedIntakeHandoff.createdAt), desc(taxFilingCaseGuidedIntakeHandoff.id)).limit(25) : [];
    const submissions = rows.map(row => {
      const submission = projectSubmission(row);
      return { id: row.handoff.id, taxFilingCaseId: row.handoff.taxFilingCaseId, taxYear: 2026 as const,
        revision: row.handoff.revision, sentAt: submission.confirmation.sentAt, mode: 'local-rehearsal' as const,
        ruleSetVersionId: row.versions.ruleSetVersionId, taxSlayerMappingVersionId: row.versions.taxSlayerMappingVersionId };
    });
    await context.assertLive();
    if (ids.length) {
      const retained = await context.transaction.select({ id: taxFilingCase.id }).from(taxFilingCase)
        .where(and(inArray(taxFilingCase.id, ids), allowed));
      const authorized = new Set(retained.map(row => row.id));
      if (submissions.some(row => !authorized.has(row.taxFilingCaseId))) forbidden();
    }
    return { viewer: { userId: context.binding.userId, sessionId: context.binding.sessionId }, submissions };
  });
}

export function readStaffIntakeSubmission(headers: Headers, value: unknown,
  policy?: StaffIntakeSubmissionPolicy): Promise<StaffIntakeSubmissionDetail> {
  const input = object(value, ['taxFilingCaseId', 'submissionId']);
  const taxFilingCaseId = uuid(input.taxFilingCaseId);
  const submissionId = input.submissionId === undefined ? undefined : uuid(input.submissionId);
  if (!configuredCases(policy).includes(taxFilingCaseId)) forbidden();
  return withWorkspaceSessionRead(headers, async ({ transaction, binding, session }) => {
    const initial = session.initialStatus;
    if (!initial || initial.reason !== null || (initial.state !== 'active' && initial.state !== 'warning')) {
      await session.assertCurrent();
    }
    const membership = await lockActiveMembershipForRead(transaction, binding.userId, session.lockAndAssertCurrent);
    const context = { transaction, binding, membership };
    const filing = await lockTaxFilingCase(transaction, taxFilingCaseId, false, session.lockAndAssertCurrent);
    if (filing.taxYear !== 2026) forbidden();
    const grants = intakeReviewGrantQuery(context, [taxFilingCaseId]);
    const exactGrant = sql<boolean>`(SELECT count(*) FROM (${grants}) AS ${sql.identifier('selected_intake_review_grants')}) = 1`;
    const rows = await submissionQuery(context, and(eq(taxFilingCase.id, taxFilingCaseId), staffScope(context), exactGrant,
      submissionId ? eq(taxFilingCaseGuidedIntakeHandoff.id, submissionId) : undefined)!)
      .orderBy(desc(taxFilingCaseGuidedIntakeHandoff.createdAt), desc(taxFilingCaseGuidedIntakeHandoff.id)).limit(1);
    if (!rows[0]) forbidden();
    const submission = projectSubmission(rows[0]);
    await session.assertCurrent(sql<boolean>`EXISTS (
      SELECT 1 FROM ${taxFilingCase}
      WHERE ${and(eq(taxFilingCase.id, taxFilingCaseId), eq(taxFilingCase.taxYear, 2026), staffScope(context))}
    )`);
    return { viewer: { userId: context.binding.userId, sessionId: context.binding.sessionId }, submission };
  });
}
